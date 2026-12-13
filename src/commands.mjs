/**
 * The commands, shared by the actions (`plan/`, `result/`, `merge-conflict/`, `lint/`, `verify/`,
 * `policy/`) and the `ci-kit` CLI (which also has `settings`, `discover` and `release`). Each returns an exit code; any
 * thrown error fails the step, which is always the safe direction (a failed plan makes the judge
 * require every job).
 */

import { existsSync, readdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { PLAN_AUTHENTICITY, authenticityProblems, producerProblem } from "./authenticity.mjs";
import {
  DEFAULT_CONFIG_PATH,
  LEGACY_CONFIG_NOTICE,
  isLegacyConfig,
  knownJobs,
  loadConfig,
  repositoryPath,
  workflowPath,
} from "./config.mjs";
import { describeSource, resolveConfig } from "./config-source.mjs";
import { diagnoseRun, diagnosesMarkdown, diagnosesWithin } from "./diagnose.mjs";
import { discoverRepository } from "./discover.mjs";
import { commandData, jsonText, markdownText, plainText, workflowCommand } from "./encode.mjs";
import {
  PLAN_EVIDENCE,
  buildEvidence,
  changesOf,
  coverageProblems,
  evidenceOutputs,
  evidenceProblems,
  parseEvidence,
} from "./evidence.mjs";
import {
  api,
  changedFilesBetween,
  codeBlock,
  errorText,
  escapeData,
  isPlainBranch,
  readFileAtCommit,
  readSettings,
  revParse,
  runContext,
  setOutputs,
  summary,
  summarySize,
  verifierApi,
} from "./github.mjs";
import { lintRepository } from "./lint.mjs";
import { checkMergeConflict } from "./merge-conflict.mjs";
import { isAgentInstruction, mergeQueuePlan, planJobs } from "./plan.mjs";
import {
  CHECKS,
  RELEASE_FILE_BYTES,
  RELEASE_USAGE,
  SIGNERS_PATH,
  isReleaseTag,
  loadSigners,
  oneLine,
  parseReleaseArgs,
  releaseCheck,
  renderReleaseCheck,
  renderReport,
  repositoryOf,
  verdictOf,
} from "./release.mjs";
import { releaseVerify, remoteDeps, upgradeVerify } from "./release-verify.mjs";
import { verifyAllSucceeded, verifyResults } from "./result.mjs";
import { policyLines, runPolicy } from "./policy.mjs";
import {
  EVIDENCE_FILE,
  RUN_EVIDENCE,
  buildRunEvidence,
  configBindingProblems,
  gitBlobId,
  runOf,
  sealEvidence,
  writeEvidenceFile,
} from "./run-evidence.mjs";
import { assessSettings } from "./settings.mjs";
import { DEFAULT_CHECK_NAME, printable, verifiedBaseId, verifyRun } from "./verify.mjs";
import { verifierImplementation } from "./implementation.mjs";
import { needsList, readWorkflow, unreadableJob } from "./workflow.mjs";
import { mergeComponentGraphs, readComponents, readComponentsAtCommit } from "./adapters/index.mjs";
import { MAX_MANIFEST_BYTES, checkoutReader, commitReader, readCheckoutFile } from "./adapters/reader.mjs";
import { mergeWorkspaces, readWorkspacesAtCommit, workspacesOf } from "./workspaces.mjs";

const log = (line) => process.stdout.write(`${line}\n`);

/** How CI result treats a bootstrap with no trusted job inventory: note it, or fail. */
export const BOOTSTRAP = ["allow", "require-inventory"];

const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** GitHub's limit on one step's job summary: past it, none of the summary is shown. */
const SUMMARY_BYTES = 1024 * 1024;

/**
 * The running workflow's path, from `GITHUB_WORKFLOW_REF` (`<owner>/<repo>/<path>@<ref>`, which
 * GitHub sets), or "" when it isn't a plain workflow path of this repository.
 */
export function workflowPathOf(ref = "", repository = "") {
  const prefix = `${repository}/`;
  if (!repository || !ref.startsWith(prefix)) {
    return "";
  }
  const path = ref.slice(prefix.length).split("@")[0];
  return WORKFLOW_PATH.test(path) ? path : "";
}

/**
 * The job inventories for a bootstrap verdict (verifyAllSucceeded). `trusted` is the \`needs\` of
 * this same job (GITHUB_JOB) in the base's copy of this workflow (GITHUB_WORKFLOW_REF): both names
 * come from GitHub, and the file from the base, so the pull request can't shorten the list. An
 * error reading the base throws, which fails CI result. `declared` is what the checkout's config
 * names, when the checkout has one.
 */
export async function bootstrapInventory({
  root,
  configPath,
  source,
  env,
  repository,
  token,
  readAt = readFileAtCommit,
}) {
  let declared = null;
  // No config in this job's checkout: nothing self-declared to compare. One that is there but
  // doesn't load throws, which fails CI result: a broken config can't drop the jobs it names.
  if (existsSync(join(root, configPath))) {
    const own = loadConfig(root, configPath);
    declared = {
      where: `${configPath} in the checkout`,
      jobs: knownJobs(own).filter((job) => job !== own.resultJob && job !== env.GITHUB_JOB),
    };
  }
  const path = workflowPathOf(env.GITHUB_WORKFLOW_REF, repository);
  const job = env.GITHUB_JOB ?? "";
  if (!path || !JOB_ID.test(job)) {
    return { declared, trusted: null, untrusted: "the run doesn't name its workflow file and job" };
  }
  const found = await readAt({ root, sha: source.sha, path, repository, token });
  if (found === null) {
    return { declared, trusted: null, untrusted: `${path} isn't on the base` };
  }
  const wf = readWorkflow(found.text);
  const base = wf.jobs.find((entry) => entry.id === job);
  if (!base) {
    return { declared, trusted: null, untrusted: `the base's ${path} has no job \`${job}\`` };
  }
  const unreadable = unreadableJob(wf, base);
  if (unreadable) {
    return { declared, trusted: null, untrusted: `in the base's ${path}, ${unreadable}` };
  }
  return {
    declared,
    trusted: {
      where: `${path} at the base commit ${source.sha.slice(0, 9)}`,
      jobs: needsList(base.keys.get("needs")),
    },
  };
}

async function conflictOf(context, token, attempts = 20, intervalMs = 3000) {
  if (context.event !== "pull_request" || !context.prNumber || !context.repository) {
    return { conflict: false, known: false, detail: "not a pull request" };
  }
  return checkMergeConflict({
    attempts,
    intervalMs,
    fetchPull: () => api(`/repos/${context.repository}/pulls/${context.prNumber}`, token),
  });
}

/** The comparison for a pull request: base, head and the pull request's own head commit. */
function pullRequestRange(root, payload) {
  const head = revParse(root, "HEAD");
  const second = revParse(root, "HEAD^2");
  const prHead = payload.pull_request?.head?.sha ?? "";
  if (second && (!prHead || second === prHead)) {
    // The default checkout: GitHub's merge of the head into the base branch's current tip.
    return { base: revParse(root, "HEAD^1"), head, prHead: second, threeDot: false };
  }
  // A checkout of the head itself: compare from the merge base with the base branch.
  return { base: payload.pull_request?.base?.sha ?? "", head, prHead: "", threeDot: true };
}

/**
 * The plan for this run under `config`: the comparison, the changed files, the workspaces, the
 * conflict lookup and `planJobs`. Shared by the plan and by the judge when it
 * recomputes the plan (`plan-evidence: recompute`), so both run the same code on the same inputs.
 * `checkConflict: false` skips the merge-conflict lookup (the judge fails a conflict anyway).
 * `configOrigin` is where `config` came from (config-source.mjs): a merge group is planned from
 * its changes only with the base commit's config (`mergeQueuePlan`).
 *
 * `headSource` is where the head's graph (its workspace and component manifests) is read from.
 * `"commit"`, what the plan and result actions pass, reads the checkout's HEAD commit through git
 * (`commitReader`, with the checkout reader's 1 MiB limit on a file), so nothing in the working
 * tree (a link, a junction, a FIFO, a file changed or added after the checkout, or one changed
 * while the plan reads) changes what is read (#106, P1). A checkout with no HEAD commit is read
 * from the working tree, as before; it has no comparison, so no plan narrows by its graph.
 * `"checkout"`, the default and what `ci-kit plan` and `ci-kit result` pass, reads the working
 * tree with the checkout reader, local changes included.
 */
export async function computePlan({
  root,
  config,
  untrusted = "",
  configOrigin = "",
  context,
  payload,
  token,
  checkConflict = true,
  say = log,
  headSource = "checkout",
}) {
  let conflict = false;
  if (checkConflict && context.event === "pull_request" && !context.draft) {
    const found = await conflictOf(context, token);
    conflict = found.conflict;
    if (!found.known) {
      say(
        `::warning::Couldn't tell whether the pull request conflicts (${commandData(found.detail)}); planning as usual.`
      );
    }
  }

  let changedFiles = null;
  let compared = null;
  let queue = mergeQueuePlan(config, { ...context, configOrigin });
  const checkout = revParse(root, "HEAD");
  const headReader =
    headSource === "commit" && checkout
      ? commitReader(root, checkout, { maxBytes: MAX_MANIFEST_BYTES })
      : checkoutReader(root);
  let workspaces = workspacesOf(headReader, config.workspaces);
  const adapters = config.components ?? [];
  let components = adapters.length > 0 ? readComponents(headReader, adapters) : { components: [], unknown: [] };
  if (context.event === "pull_request") {
    const range = pullRequestRange(root, payload);
    compared = { base: range.base, head: range.head };
    changedFiles = changedFilesBetween(root, range.base, range.head, { threeDot: range.threeDot });
    if (changedFiles !== null && config.workspaces.length > 0) {
      // The checkout's manifests are the pull request's own: plan with the base's graph too, so a
      // pull request's manifests can only add to the change's impact.
      workspaces = mergeWorkspaces(readWorkspacesAtCommit(root, range.base, config.workspaces), workspaces);
    }
    if (changedFiles !== null && adapters.length > 0) {
      // The same for the ecosystem adapters' components; one only the pull request declares
      // adds impact but places no file (mergeComponentGraphs).
      components = mergeComponentGraphs(readComponentsAtCommit(root, range.base, adapters), components);
    }
  } else if (context.event === "push") {
    compared = { base: context.before, head: context.after };
    changedFiles = changedFilesBetween(root, context.before, context.after);
  } else if (queue.impact) {
    // A merge group: everything between the target branch's tip and the group's commit, which
    // holds every pull request queued ahead of this one as well as its own. A two-dot diff
    // compares the two trees, whatever the history between them.
    const head = revParse(root, "HEAD");
    if (head !== context.mergeGroup.headSha) {
      queue = { impact: false, why: "the checkout isn't the merge group's head commit" };
    } else {
      const base = context.mergeGroup.baseSha;
      compared = { base, head };
      changedFiles = changedFilesBetween(root, base, head);
      if (changedFiles !== null && config.workspaces.length > 0) {
        // As on a pull request: the base's graph too, so the group's manifests only add impact.
        workspaces = mergeWorkspaces(readWorkspacesAtCommit(root, base, config.workspaces), workspaces);
      }
      if (changedFiles !== null && adapters.length > 0) {
        components = mergeComponentGraphs(readComponentsAtCommit(root, base, adapters), components);
      }
    }
  }

  // A submodule the head's discovery listings met is a component ci-kit can't read at a commit:
  // any change may reach what it holds, so it plans every job (#140 review).
  const submodules = typeof headReader.submodules === "function" ? headReader.submodules() : [];
  const unknown = [
    ...components.unknown,
    ...submodules.map((path) => ({
      ecosystem: "submodule",
      dir: "",
      manifest: path,
      reason: "a submodule, which ci-kit doesn't read at a commit",
    })),
  ];
  const plan = planJobs(config, {
    event: context.event,
    baseRef: context.baseRef,
    draft: context.draft,
    conflict,
    changedFiles,
    workspaces: [...workspaces, ...components.components],
    unknown,
    labels: context.labels,
    untrusted,
    queue,
  });
  return { plan, changedFiles, compared, checkout };
}

/** The plan step. `headSource` is computePlan's: `"commit"` from the action, `"checkout"` from the CLI. */
export async function runPlan({
  root,
  configPath,
  configSource = "workspace",
  token,
  payload,
  env = process.env,
  headSource = "checkout",
}) {
  const context = runContext(env, payload);
  const source = await resolveConfig({
    root,
    configPath,
    source: configSource,
    event: context.event,
    payload,
    repository: context.repository,
    token,
  });
  const sourceLine = describeSource(source);
  log(plainText(sourceLine));
  // Bootstrap: the checkout's config only names the jobs; the plan runs all of them.
  const config = source.config ?? loadConfig(root, configPath);
  const untrusted = source.origin === "bootstrap" ? `no trusted config: ${source.path} isn't on the base yet` : "";
  if (source.origin === "base" && source.changed) {
    const what = context.event === "merge_group" ? "merge group" : "pull request";
    log(
      workflowCommand(
        "notice",
        `This ${what} changes ${source.path}. The plan uses the base's copy; the change applies once it's merged.`
      )
    );
  }
  if (source.origin === "base" && source.unreadable) {
    log(
      workflowCommand(
        "warning",
        `The checkout's ${source.path} ${source.unreadable.replace(/^cannot read \S+ /, "can't be read ")}. ` +
          "The plan uses the base's copy, but once this merges, a plan, result or lint that reads the checkout fails on it."
      )
    );
  }
  if (isLegacyConfig(config)) {
    // The 1.x deprecation notice (#44): a notice, never a failure, and the plan is unchanged.
    // Read from the base, the notice is about the base's copy: a change adding "version" applies once merged.
    const where =
      source.origin === "base"
        ? ` The plan reads the base's copy of ${source.path}, so "version" added by this change applies once it's merged.`
        : "";
    log(workflowCommand("notice", `${LEGACY_CONFIG_NOTICE}${where}`));
  }
  if (config.remerge) {
    // GHSA-6w26-j475-gv7x: an earlier passing run doesn't verify the merge candidate, so the key
    // is accepted and ignored, and every pull request is planned from its own diff.
    log(
      '::warning::"remerge" is disabled since ci-kit 1.3.2 (GHSA-6w26-j475-gv7x): every merge candidate is planned from its own changes. Remove the key from the ci-kit config.'
    );
  }
  const { plan, changedFiles, compared, checkout } = await computePlan({
    root,
    config,
    untrusted,
    configOrigin: source.origin,
    context,
    payload,
    token,
    headSource,
  });
  const evidence = evidenceOutputs(
    buildEvidence({ plan, source, context, payload, env, checkout, compared, changedFiles })
  );
  // The reason output is one line of plain text, as it has always been documented: a workflow that
  // echoes it into its own $GITHUB_OUTPUT or a log gets no line break, control or command marker
  // from a changed path. It is for reading; the jobs and the evidence carry the exact names.
  setOutputs({ mode: plan.mode, reason: plainText(plan.reason), jobs: JSON.stringify(plan.jobs), ...evidence });
  // The summary is Markdown: the reason holds changed paths and manifest names, so it is escaped
  // there, as it is plain text in the log. The evidence keeps it as it is.
  const rows = Object.entries(plan.jobs).map(([job, run]) => `| ${markdownText(job)} | ${run ? "runs" : "skipped"} |`);
  summary(
    [
      `### ci-kit plan: \`${plan.mode}\``,
      "",
      markdownText(plan.reason),
      "",
      markdownText(sourceLine),
      "",
      `Evidence: \`${evidence["evidence-digest"]}\``,
      "",
      "| Job | Plan |",
      "| --- | --- |",
      ...rows,
    ].join("\n")
  );
  log(plainText(`mode=${plan.mode} (${plan.reason})`));
  log(`evidence ${evidence["evidence-digest"]}`);
  return 0;
}

/**
 * The run's jobs (`filter=latest`, every page) through the API, for the authenticity check.
 * `runId` is `GITHUB_RUN_ID` as the runner gives it, a string; the API client takes a number.
 */
export async function readRunJobs({ repository, runId, token, get }) {
  if (!ID.test(runId ?? "")) {
    throw new Error("the run doesn't name its id (GITHUB_RUN_ID)");
  }
  return verifierApi({ repository, token, ...(get ? { get } : {}) }).jobs(Number(runId));
}

/**
 * What the authenticity check reads (src/authenticity.mjs): the workflow the run executed, at
 * `GITHUB_WORKFLOW_SHA` (the checkout's git, else the API), and the run's jobs. A read that fails
 * is reported as such, never thrown: the check then finds the evidence unverifiable.
 */
async function authenticityInputs({ root, env, repository, token, readAt, readJobs }) {
  const path = workflowPathOf(env.GITHUB_WORKFLOW_REF, repository);
  const sha = env.GITHUB_WORKFLOW_SHA ?? "";
  let workflow;
  if (!path || !/^[0-9a-f]{40,64}$/.test(sha)) {
    workflow = { path, text: null, error: "the run doesn't name its workflow file and commit" };
  } else {
    try {
      const found = await readAt({ root, sha, path, repository, token });
      workflow = { path, text: found?.text ?? null };
    } catch (error) {
      workflow = { path, text: null, error: printable(error?.message ?? String(error), 120) };
    }
  }
  let jobs;
  try {
    jobs = await readJobs({ repository, runId: env.GITHUB_RUN_ID ?? "", token });
  } catch (error) {
    jobs = { error: printable(error?.message ?? String(error), 120) };
  }
  return { workflow, jobs };
}

/**
 * Problems with the plan's evidence under `plan-evidence: verify` or `recompute`: none means the
 * plan job's outputs are consistent with this run and config (with `authenticity: "api"`, that
 * they came from the plan step of this run's plan job; with `recompute`, that they cover the
 * judge's own plan). Returns `{ problems, lines }`; any problem makes the plan unusable.
 */
export async function planEvidenceProblems({
  mode,
  authenticity = "off",
  root,
  source,
  needs,
  context,
  payload,
  token,
  env,
  readAt = readFileAtCommit,
  readJobs = readRunJobs,
  headSource = "checkout",
}) {
  const config = source.config;
  const planJob = needs?.[config.planJob];
  if (planJob?.result !== "success" || !planJob.outputs || typeof planJob.outputs !== "object") {
    return { problems: [], lines: [] };
  }
  const parsed = parseEvidence(planJob.outputs.evidence);
  if (parsed.problem) {
    return { problems: [parsed.problem], lines: [] };
  }
  const { evidence, digest } = parsed;
  const problems = evidenceProblems(evidence, { config, outputs: planJob.outputs, source, context, payload, env });
  const lines = [`Evidence: ${digest} (${mode}).`];
  if (problems.length > 0) {
    return { problems, lines };
  }
  if (authenticity === "api") {
    // Evidence that names no producer can't be checked: unusable, never judged as if `off`, and
    // nothing is read for it.
    const unnamed = producerProblem(evidence);
    if (unnamed) {
      return { problems: [unnamed], lines };
    }
    const seen = await authenticityInputs({ root, env, repository: context.repository, token, readAt, readJobs });
    const authentic = authenticityProblems(evidence, { config, ...seen, env });
    lines.push(...authentic.lines);
    if (authentic.problems.length > 0) {
      return { problems: authentic.problems, lines };
    }
  }
  if (mode !== "recompute") {
    return { problems, lines };
  }
  const quiet = () => {};
  let own;
  try {
    own = await computePlan({
      root,
      config,
      configOrigin: source.origin,
      context,
      payload,
      token,
      checkConflict: false,
      say: quiet,
      headSource,
    });
  } catch (error) {
    return { problems: [`the judge couldn't recompute the plan (${error.message})`], lines };
  }
  if (context.event === "pull_request" && own.changedFiles === null) {
    return {
      problems: ["the judge couldn't recompute the plan: its checkout has no comparison base (fetch-depth: 2 or more)"],
      lines,
    };
  }
  if (own.checkout !== evidence.checkout) {
    return {
      problems: [`the judge's checkout is ${own.checkout || "missing"}, the plan's is ${evidence.checkout}`],
      lines,
    };
  }
  const covered = coverageProblems(own.plan, planJob.outputs, evidence, changesOf(own.changedFiles));
  if (covered.length === 0) {
    lines.push(`Recomputed: ${own.plan.mode}; the plan covers it.`);
  }
  return { problems: covered, lines };
}

/**
 * Writes the run evidence (`ci-kit.evidence/v1`, src/run-evidence.mjs) for a verdict: the file,
 * and the `run-evidence`, `run-evidence-digest` and `run-evidence-path` outputs. Returns `{ digest, path }`,
 * or `{ problem }` when the run can't be named or its workflow file can't be read; nothing is
 * written then.
 */
async function writeRunEvidence({
  root,
  env,
  context,
  payload,
  source,
  needs,
  verdict,
  path: wanted,
  readAt,
  token,
  json,
}) {
  const identity = runOf(env);
  if (identity.problem) {
    return { problem: identity.problem };
  }
  const path = workflowPathOf(env.GITHUB_WORKFLOW_REF ?? "", identity.repository.name);
  if (!path) {
    return { problem: "the run doesn't name its workflow file (GITHUB_WORKFLOW_REF)" };
  }
  const commit = env.GITHUB_WORKFLOW_SHA;
  let found;
  try {
    found = await readAt({ root, sha: commit, path, repository: identity.repository.name, token });
  } catch (error) {
    return { problem: `the workflow file can't be read (${printable(error?.message ?? String(error), 120)})` };
  }
  if (!found || typeof found.text !== "string") {
    return { problem: `${path} isn't at ${commit.slice(0, 9)}` };
  }
  const blob = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(found.blob ?? "") ? found.blob : gitBlobId(found.text, commit);
  const body = buildRunEvidence({
    identity,
    context,
    payload,
    env,
    workflow: { path, ref: env.GITHUB_WORKFLOW_REF, commit, blob },
    source,
    config: source.config,
    needs,
    verdict,
  });
  const { text, digest } = sealEvidence(body);
  const fallback = env.RUNNER_TEMP ? join(env.RUNNER_TEMP, EVIDENCE_FILE) : join(root, EVIDENCE_FILE);
  const file = wanted ? (isAbsolute(wanted) ? wanted : resolve(root, wanted)) : fallback;
  try {
    writeEvidenceFile(file, text);
  } catch (error) {
    return { problem: `the evidence file can't be written (${error?.code ?? "error"})` };
  }
  // Outside Actions setOutputs prints the outputs; with --json, stdout holds the verdict document alone.
  if (process.env.GITHUB_OUTPUT || !json) {
    setOutputs({ "run-evidence": text, "run-evidence-digest": digest, "run-evidence-path": file });
  }
  return { digest, path: file };
}

export async function runResult({
  diagnose = diagnoseRun,
  root,
  configPath,
  configSource = "workspace",
  token,
  needsJson,
  sha,
  payload,
  planEvidence = "off",
  planAuthenticity = "off",
  bootstrap = "allow",
  runEvidence = "off",
  runEvidencePath = "",
  json = false,
  env = process.env,
  readAt = readFileAtCommit,
  readJobs = readRunJobs,
  headSource = "checkout",
}) {
  if (!RUN_EVIDENCE.includes(runEvidence)) {
    throw new Error(`ci-kit: run-evidence must be ${RUN_EVIDENCE.join(" or ")}`);
  }
  if (!PLAN_EVIDENCE.includes(planEvidence)) {
    throw new Error(`ci-kit: plan-evidence must be ${PLAN_EVIDENCE.join(", ")}`);
  }
  if (!PLAN_AUTHENTICITY.includes(planAuthenticity)) {
    throw new Error(`ci-kit: plan-authenticity must be ${PLAN_AUTHENTICITY.join(" or ")}`);
  }
  if (planAuthenticity !== "off" && planEvidence === "off") {
    // Authenticity is a check of the evidence: without one, nothing would be checked.
    throw new Error("ci-kit: plan-authenticity needs plan-evidence verify or recompute");
  }
  if (!BOOTSTRAP.includes(bootstrap)) {
    throw new Error(`ci-kit: bootstrap must be ${BOOTSTRAP.join(" or ")}`);
  }
  const context = runContext(env, payload);
  const source = await resolveConfig({
    root,
    configPath,
    source: configSource,
    event: context.event,
    payload,
    repository: context.repository,
    token,
  });
  // With `json`, the verdict is the `ci-kit.result/v1` document (schema/ci-kit.result.v1.json),
  // alone on stdout; the verdict and the exit code are the same either way.
  const report = (ok, lines) => {
    if (json) {
      log(jsonText({ version: "ci-kit.result/v1", ok, lines }));
    } else {
      // One log line per verdict line: a line break inside one can't start a workflow command.
      // The lines hold the plan's reason and job names from the run: plain text, one line each.
      for (const line of lines.map(plainText)) log(line);
    }
    return ok ? 0 : 1;
  };
  let needs;
  try {
    needs = JSON.parse(needsJson ?? "");
  } catch {
    return report(false, ["FAIL the job results (needs) are not valid JSON."]);
  }
  let checked = { problems: [], lines: [] };
  if (source.config && planEvidence !== "off") {
    checked = await planEvidenceProblems({
      mode: planEvidence,
      authenticity: planAuthenticity,
      root,
      source,
      needs,
      context,
      payload,
      token,
      env,
      readAt,
      readJobs,
      headSource,
    });
  }
  if (source.config && runEvidence === "write" && planEvidence === "off") {
    // Run evidence binds the verdict to the config the plan used: with plan-evidence on, its own
    // checks already compare the digests; with it off, this does, and absent or other digests make
    // the plan unusable, so every planned job must have succeeded.
    checked = { ...checked, problems: [...checked.problems, ...configBindingProblems(needs, source.config, source)] };
  }
  let verdict;
  let inventory = {};
  if (source.config) {
    verdict = verifyResults(
      source.config,
      needs,
      { ...context, sha, configOrigin: source.origin },
      { planProblems: checked.problems }
    );
  } else {
    inventory = await bootstrapInventory({
      root,
      configPath,
      source,
      env,
      repository: context.repository,
      token,
    });
    verdict = verifyAllSucceeded(needs, context, describeSource(source), {
      ...inventory,
      requireTrusted: bootstrap === "require-inventory",
    });
  }
  const result = source.config
    ? { ...verdict, lines: [describeSource(source), ...checked.lines, ...verdict.lines] }
    : { ...verdict };
  if (runEvidence === "write") {
    const written = await writeRunEvidence({
      root,
      env,
      context,
      payload,
      source,
      needs,
      verdict,
      path: runEvidencePath,
      json,
      readAt,
      token,
    });
    if (written.problem) {
      // No evidence, no pass: a verdict that can't be recorded fails.
      result.ok = false;
      result.lines = [...result.lines, `FAIL evidence: ${written.problem}; none was written.`];
    } else {
      result.lines = [...result.lines, `Evidence: ${written.digest} (${written.path}).`];
    }
  }
  // Diagnostics come after the verdict and never change it: an error in them is a note.
  let diagnostics;
  try {
    const found = diagnose(
      source.config,
      needs,
      { ...context, sha, configOrigin: source.origin },
      source.config
        ? { planProblems: checked.problems }
        : { inventory: { ...inventory, requireTrusted: bootstrap === "require-inventory" } }
    );
    diagnostics = diagnosesMarkdown(found, markdownText);
  } catch {
    diagnostics = [
      "",
      "#### Diagnostics",
      "",
      "- Note: the diagnostics couldn't be worked out; the verdict above stands.",
    ];
  }
  const verdictBlock = [
    `### ci-kit result: ${result.ok ? "pass" : "fail"}`,
    "",
    ...codeBlock(result.lines.map(plainText)),
  ];
  // GitHub drops a step's whole summary past 1 MiB. The verdict is written first, as it was
  // before diagnostics existed; the diagnostics then get only the room the file has left, measured
  // after that write, and none when it can't be measured, so they can't push the verdict out.
  summary(verdictBlock.join("\n"));
  try {
    const size = summarySize();
    const fitting = size === null ? [] : diagnosesWithin(diagnostics, SUMMARY_BYTES - size);
    if (fitting.length > 0) summary(fitting.join("\n"));
  } catch {
    // The verdict is written and stands: diagnostics that can't be appended are left out, and the
    // verdict is reported as it was before diagnostics existed.
  }
  return report(result.ok, result.lines);
}

export async function runMergeConflict({ token, fail, payload, env = process.env, attempts, intervalMs }) {
  const context = runContext(env, payload);
  if (context.event !== "pull_request") {
    setOutputs({ conflict: "false" });
    return 0;
  }
  const found = await conflictOf(context, token, attempts, intervalMs);
  if (found.conflict) {
    log(
      workflowCommand(
        fail ? "error" : "notice",
        `Pull request #${context.prNumber} has a merge conflict (${found.detail}). ` +
          "Push the resolution, or re-run this workflow if the base branch cleared it."
      )
    );
  } else if (!found.known) {
    log(`::warning::Couldn't tell whether #${context.prNumber} conflicts (${commandData(found.detail)}); continuing.`);
  }
  setOutputs({ conflict: String(found.conflict) });
  return found.conflict && fail ? 1 : 0;
}

/**
 * `ci-kit lint`: one `::error` line per finding and a summary table. With `json`, the
 * `ci-kit.lint/v1` document (schema/ci-kit.lint.v1.json) instead, alone on stdout, with the same
 * exit code: 0 no finding, 1 findings or an error.
 */
export function runLint({ root, configPath, json = false, out = log }) {
  if (json) {
    let findings;
    try {
      findings = lintRepository(root, configPath);
    } catch (error) {
      out(jsonText({ version: "ci-kit.lint/v1", ok: false, error: String(error?.message ?? error) }));
      return 1;
    }
    const listed = findings.map(({ rule, file, line, message }) => ({ rule, file, line: line || null, message }));
    out(jsonText({ version: "ci-kit.lint/v1", ok: findings.length === 0, findings: listed }));
    return findings.length === 0 ? 0 : 1;
  }
  const findings = lintRepository(root, configPath);
  for (const f of findings) {
    log(workflowCommand("error", f.message, { file: f.file, line: f.line || undefined, title: `ci-kit ${f.rule}` }));
  }
  if (findings.length === 0) {
    log("ci-kit lint: no findings.");
  } else {
    summary(
      [
        `### ci-kit lint: ${findings.length} finding${findings.length === 1 ? "" : "s"}`,
        "",
        "| Rule | File | Finding |",
        "| --- | --- | --- |",
        // A finding quotes the workflow (job names, step text): escaped, so it can't break the table.
        ...findings.map(
          (f) =>
            `| ${f.rule} | ${markdownText(`${f.file}${f.line ? `:${f.line}` : ""}`)} | ${markdownText(f.message)} |`
        ),
      ].join("\n")
    );
  }
  return findings.length === 0 ? 0 : 1;
}

export const CHECK_NAME = /^[A-Za-z0-9 _.:()/-]{1,100}$/;
const ROOT_AGENT_FILES = ["AGENTS.md", "AGENT.md", "CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md"];

/**
 * The name GitHub gives the result job's check: its `name:`, or its id when it has none. A `name:`
 * with an expression is only known at run time, so it gives null: the caller must ask for --check.
 */
export function resultCheckName(root, config) {
  // Read as lint reads a workflow (#106, P3): a link or an oversized file throws.
  const text = readCheckoutFile(root, workflowPath(config.workflow), { maxBytes: MAX_MANIFEST_BYTES });
  if (text === null) {
    return config.resultJob;
  }
  const job = readWorkflow(text).jobs.find((entry) => entry.id === config.resultJob);
  const name = job?.keys.get("name")?.inline?.replace(/^["']|["']$/g, "");
  if (name?.includes("${{")) {
    return null;
  }
  return name || config.resultJob;
}

/**
 * A read-only report of the repository settings CI result relies on (#40). Exits 0 only when
 * every required setting was read and holds; a setting the token can't read is unknown, and an
 * unknown keeps the report from passing.
 */
export async function runSettings({
  root,
  configPath = DEFAULT_CONFIG_PATH,
  repository,
  branch,
  check,
  token,
  get,
  json = false,
  out = log,
}) {
  // With `json`, a stop is the document's error, and nothing else reaches stdout.
  const stop = (message, code = 2) => {
    out(
      json
        ? jsonText({ version: "ci-kit.settings/v1", ok: false, error: message })
        : `::error::${escapeData(errorText(message))}`
    );
    return code;
  };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "")) {
    return stop("ci-kit settings needs --repository owner/name (or GITHUB_REPOSITORY).");
  }
  if (!isPlainBranch(branch)) {
    return stop("ci-kit settings: --branch isn't a plain branch name.");
  }
  let config;
  let configFile;
  let workflowFile;
  try {
    config = loadConfig(root, configPath);
    configFile = repositoryPath(configPath);
  } catch (error) {
    return stop(error.message);
  }
  try {
    // The report names it, CODEOWNERS is matched against it and the API path is built from it.
    workflowFile = repositoryPath(config.workflow);
  } catch {
    return stop("ci-kit settings: the config's workflow isn't a plain path inside the repository.");
  }
  // A refused checkout read (a link, an oversized file) is reported like any other refusal, so
  // --json still prints its document (#134 review).
  let expected;
  try {
    expected = check || resultCheckName(root, config);
  } catch (error) {
    return stop(`ci-kit settings: ${error.message}`);
  }
  if (!expected) {
    return stop("ci-kit settings: the result job's name is an expression; pass --check with its check name.");
  }
  if (!CHECK_NAME.test(expected)) {
    return stop("ci-kit settings: the required check name has unexpected characters; pass --check.");
  }
  // Every root agent file, whether or not the checkout has it (a pull request can add one), and
  // each one the checkout has under another case, as it is named on disk: agents read `agents.md`
  // as `AGENTS.md` (isAgentInstruction), but CODEOWNERS matches case.
  const entries = (dir) => {
    try {
      return readdirSync(join(root, dir)).map((name) => (dir ? `${dir}/${name}` : name));
    } catch {
      return [];
    }
  };
  const present = [...entries(""), ...entries(".github")].filter((path) => isAgentInstruction(path));
  const policyPaths = [...new Set([workflowFile, configFile, ...ROOT_AGENT_FILES, ...present])];
  // The report names the workflow, the config and the check from the checkout, so the checkout
  // must hold the branch's copies of them: readSettings reads the branch's, and they're compared.
  // Read as lint reads them (#106, P3): absent is null; a link or an oversized file throws.
  const local = (path) => readCheckoutFile(root, path, { maxBytes: MAX_MANIFEST_BYTES });
  let files;
  try {
    files = Object.fromEntries([configFile, workflowFile].map((path) => [path, local(path)]));
  } catch (error) {
    return stop(`ci-kit settings: ${error.message}`);
  }
  const settings = await readSettings({ repository, branch, token, get, files: Object.keys(files) });
  const report = assessSettings(settings, { branch, check: expected, policyPaths, files });
  if (json) {
    out(
      jsonText({
        version: "ci-kit.settings/v1",
        ok: report.compliant,
        repository,
        branch,
        check: expected,
        findings: report.findings.map(({ id, level, status, detail }) => ({ id, level, status, detail })),
        failed: report.failed,
        unknown: report.unknown,
      })
    );
    return report.compliant ? 0 : 1;
  }
  const mark = { pass: "ok  ", fail: "FAIL", unknown: "????", note: "note" };
  // One line each: a detail can hold a path or text from the repository, and a line break in it
  // would start a line the runner reads as a workflow command.
  const lines = report.findings.map((finding) =>
    plainText(
      `${mark[finding.status]} ${finding.id}${finding.level === "recommended" ? " (recommended)" : ""}: ${finding.detail}`
    )
  );
  const verdict = report.compliant
    ? `Compliant: every required setting of ${repository}@${branch} was read and holds.`
    : `Not shown compliant: ${report.failed} required setting(s) failed, ${report.unknown} couldn't be read.`;
  for (const line of [...lines, verdict]) {
    out(line);
  }
  summary(
    [
      `### ci-kit settings: ${report.compliant ? "compliant" : "not shown compliant"}`,
      "",
      ...codeBlock(lines),
      "",
      verdict,
    ].join("\n")
  );
  return report.compliant ? 0 : 1;
}

/**
 * The `policy` action (#24): `ci-kit policy check` (src/policy.mjs) with the action's inputs and
 * the run's token. The report goes to the log, the job summary and the `ok` and `report` outputs,
 * and the step fails unless every required check was read and passes: a check the token couldn't
 * read is unknown, never pass. It reads through GET requests only and changes no setting. An empty
 * `branch` is the event's repository's default branch, then `main`.
 *
 * `details: verdict` (#107) writes only the verdict line, with the counts, to the log and the
 * summary, sets `ok` and leaves `report` unset, so no workflow path, secret name or CODEOWNERS
 * path reaches whoever can see the run. A report that couldn't be made says only that. The exit
 * code is the same as with `full`.
 */
export async function runPolicyStep({
  token,
  repository = "",
  branch = "",
  configPath = DEFAULT_CONFIG_PATH,
  check = "",
  policyPath = "",
  policyRepository = "",
  policyRef = "",
  details = "full",
  payload = {},
  env = process.env,
  get,
  out = log,
}) {
  // Checked before anything is read or printed, and never echoed.
  if (details !== "full" && details !== "verdict") {
    out(workflowCommand("error", "ci-kit policy: details must be full or verdict"));
    return 2;
  }
  const verdict = details === "verdict";
  const defaultBranch = payload?.repository?.default_branch;
  const argv = ["check", "--json"];
  for (const [name, value] of [
    ["repository", repository],
    ["branch", branch || (typeof defaultBranch === "string" ? defaultBranch : "")],
    ["config", configPath],
    ["check", check],
    ["policy", policyPath],
    ["policy-repository", policyRepository],
    ["policy-ref", policyRef],
  ]) {
    if (value) argv.push(`--${name}`, value);
  }
  const printed = [];
  const problems = [];
  const code = await runPolicy({
    argv,
    env: { GITHUB_REPOSITORY: env.GITHUB_REPOSITORY ?? "", GITHUB_TOKEN: token ?? "" },
    out: (text) => printed.push(text),
    err: (text) => problems.push(text),
    ...(get ? { get } : {}),
  });
  if (printed.length === 0) {
    // A usage error: runPolicy wrote the message, then the usage line.
    out(workflowCommand("error", problems[0] ?? "ci-kit policy: no report"));
    return code === 0 ? 1 : code;
  }
  const report = JSON.parse(printed.join("\n"));
  if (verdict) {
    setOutputs({ ok: String(report.ok === true) });
    if (report.error !== undefined) {
      const line = "ci-kit policy: not shown compliant. The check couldn't complete; details: verdict withholds why.";
      out(workflowCommand("error", line));
      summary(`### ci-kit policy: not shown compliant\n\n${markdownText(line)}`);
      return code === 0 ? 1 : code;
    }
    const line = policyLines(report).at(-1);
    out(line);
    if (!report.ok) out(workflowCommand("error", line));
    summary(
      [`### ci-kit policy: ${report.ok ? "compliant" : "not shown compliant"}`, "", ...codeBlock([line])].join("\n")
    );
    return code;
  }
  setOutputs({ ok: String(report.ok === true), report: jsonText(report, 0) });
  if (report.error !== undefined) {
    out(workflowCommand("error", `ci-kit policy: ${report.error}`));
    summary(`### ci-kit policy: not shown compliant\n\n${markdownText(report.error)}`);
    return code === 0 ? 1 : code;
  }
  const lines = policyLines(report);
  for (const line of lines) out(line);
  if (!report.ok) out(workflowCommand("error", lines.at(-1)));
  summary(
    [`### ci-kit policy: ${report.ok ? "compliant" : "not shown compliant"}`, "", ...codeBlock(lines)].join("\n")
  );
  return code;
}

/**
 * `ci-kit release check | verify | verify-upgrade` (src/release.mjs, src/release-verify.mjs).
 *
 * - `check`: local readiness, a dry run with local git and npm only.
 * - `verify`: remote availability of a published release, read-only (GET requests and
 *   `gh attestation verify`).
 * - `verify-upgrade --from <sha> --to <sha>`: upgrade provenance, read-only.
 *
 * Exits 0 when every check passes, 1 when one fails, 3 when none failed but some couldn't be
 * verified, and 2 on a usage error. Nothing here creates a tag, a ref, a release, an asset or a
 * commit, pushes or publishes. In Actions it writes an `::error::` line per failure, a
 * `::warning::` line per check it couldn't verify, and the table to the job summary. `checks` and
 * `remote` inject the local and remote dependencies for tests.
 */
export async function runRelease({
  argv,
  root: defaultRoot,
  env = process.env,
  out = log,
  writeSummary = summary,
  checks = {},
  remote,
}) {
  const { command, options, error } = parseReleaseArgs(argv);
  const usage = (message) => {
    out(`ci-kit release: ${message}`);
    out(RELEASE_USAGE);
    return 2;
  };
  if (error) return usage(error);
  const root = options.root === undefined ? defaultRoot : resolve(defaultRoot, options.root);

  let report;
  if (command === "check") {
    const only = options.only ?? CHECKS.map(([id]) => id);
    const checked = releaseCheck({
      root,
      tag: options.tag,
      branch: options.branch,
      commit: options.commit,
      only,
      signersFile: options.signers,
      sbomFile: options.sbom,
      tarballFile: options.tarball,
      noRuntimeDependencies: options["no-runtime-deps"] === true,
      ...checks,
    });
    report = renderReleaseCheck(checked, { skipped: CHECKS.length - checked.results.length });
    report.results = checked.results;
    if (report.failed === 0 && options.only === undefined && checked.tag && checked.head) {
      // The tag names its commit: a tag made from whatever HEAD is wherever it runs is how v1.7.0
      // came to tag a pull request's head (#110).
      report.lines.push(
        `Tagging is yours: git tag -s ${checked.tag} -m ${checked.tag} ${checked.head}, then git push origin ${checked.tag}.`
      );
      if (options.commit === undefined) {
        report.lines.push(`Tag only the commit you accepted: rerun with --commit <sha> to check HEAD is that commit.`);
      }
    }
  } else {
    let pkg;
    try {
      // Through the bounded checkout reader (#106, P3): no link, nothing but a regular file, and the
      // same 16 MiB `release check` reads it with, so a manifest that passed readiness names the
      // repository here too (#134 review).
      pkg = JSON.parse(readCheckoutFile(root, "package.json", { maxBytes: RELEASE_FILE_BYTES }) ?? "");
    } catch {
      pkg = undefined;
    }
    const fromEnv = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? "")
      ? env.GITHUB_REPOSITORY
      : undefined;
    const repository = options.repository ?? fromEnv ?? repositoryOf(pkg);
    if (!repository) return usage("no repository: pass --repository <owner/name>");
    const deps = remote ?? remoteDeps({ token: env.GITHUB_TOKEN, root });
    let signers;
    if (options.signers !== undefined || command === "verify") {
      try {
        signers = loadSigners(root, options.signers);
      } catch (problem) {
        signers = new Error(`the expected signers can't be read (${oneLine(String(problem?.message ?? problem))})`);
      }
    }
    if (command === "verify") {
      const tag = options.tag ?? (typeof pkg?.version === "string" ? `v${pkg.version}` : undefined);
      if (!isReleaseTag(tag)) return usage("no release tag: pass --tag vX.Y.Z");
      const verified = await releaseVerify({ repository, tag, branch: options.branch, signers, deps });
      report = renderReport({
        heading: `ci-kit release verify ${tag} of ${repository}: remote availability (read-only)`,
        results: verified.results,
      });
      report.results = verified.results;
    } else {
      const upgraded = await upgradeVerify({
        repository,
        from: options.from,
        to: options.to,
        branch: options.branch,
        signers,
        signersPath: SIGNERS_PATH,
        deps,
      });
      report = renderReport({
        heading:
          `ci-kit release verify-upgrade ${options.from.slice(0, 12)} → ${options.to.slice(0, 12)} ` +
          `of ${repository}: upgrade provenance (read-only)`,
        results: upgraded.results,
      });
      report.results = upgraded.results;
    }
  }

  const verdict = verdictOf(report.results);
  if (options.json) {
    // The job summary first: a summary that can't be written then fails the command before any
    // document is printed, never after a document that says ok.
    writeSummary(report.lines.join("\n"));
    // One document on stdout, nothing else: the workflow commands and the table stay out of it.
    out(
      jsonText({
        version: "ci-kit.release/v1",
        ok: verdict.code === 0,
        command,
        results: report.results.map(({ id, status, detail }) => ({ id, status, detail })),
        failed: verdict.failed,
        unknown: verdict.unknown,
      })
    );
    return verdict.code;
  }
  if (env.GITHUB_ACTIONS === "true") {
    for (const result of report.results) {
      // The detail can quote the API (a tag's message, an asset name): escaped like any message.
      const title = `ci-kit release ${command}`;
      if (result.status === "fail") out(workflowCommand("error", `${result.id}: ${result.detail}`, { title }));
      if (result.status === "unknown") out(workflowCommand("warning", `${result.id}: ${result.detail}`, { title }));
    }
  }
  for (const line of report.lines) {
    out(plainText(line));
  }
  writeSummary(report.lines.join("\n"));
  return verdict.code;
}

/**
 * The read-only static discovery report (#17): with `json`, the `ci-kit.discovery/v1` document;
 * otherwise one line per finding, each starting with a fixed word so no manifest value can start
 * a line (and so a `::` workflow command). Neither form prints a `##[` marker from a manifest.
 * Exits 0 when the scan ran, 2 when the root can't be read.
 */
export function runDiscover({ root, json = false, limits, out = log }) {
  let document;
  try {
    document = discoverRepository(root, limits ? { limits } : {});
  } catch (error) {
    out(
      `::error::ci-kit discover: can't read the root directory (${escapeData(plainText(error.code ?? "not a directory"))}).`
    );
    return 2;
  }
  if (json) {
    out(jsonText(document));
    return 0;
  }
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const lines = [
    `discover: ${count(document.ecosystems.length, "ecosystem")}, ${count(document.components.length, "component")}, ` +
      `${count(document.workspaces.length, "workspace")}, ${count(document.workflows.length, "workflow")}, ` +
      `${count(document.unknown.length, "unknown")} (${count(document.scan.files, "file")} scanned)`,
    ...document.ecosystems.map(
      (item) => `ecosystem ${item.id} (${item.confidence}): ${item.tools.join(", ") || "no tool known"}`
    ),
    ...document.components.map(
      (item) =>
        `component ${item.ecosystem} ${plainText(item.dir)}${item.name === null ? "" : ` ${plainText(item.name)}`}`
    ),
    ...document.workspaces.map(
      (item) => `workspace ${item.ecosystem} ${plainText(item.manifest)}: ${count(item.members.length, "member")}`
    ),
    ...document.workflows.map((item) => `workflow ${plainText(item.path)}: ${count(item.jobs.length, "job")}`),
    `config ${document.config.path}: ${document.config.status}`,
    document.suggestion.workspaces === null
      ? `suggest workspaces: unknown (${plainText(document.suggestion.basis)})`
      : `suggest workspaces: ${plainText(JSON.stringify(document.suggestion.workspaces))}`,
    ...document.unknown.map((item) => `unknown ${plainText(item.path)}: ${plainText(item.reason)}`),
  ];
  for (const line of lines) {
    out(line);
  }
  return 0;
}

/** The URL of this run, for the commit status, or "" when the environment doesn't name it. */
export function runUrl(env = process.env, repository = "") {
  let server;
  try {
    server = new URL(env.GITHUB_SERVER_URL || "https://github.com");
  } catch {
    return "";
  }
  const id = env.GITHUB_RUN_ID ?? "";
  if (server.protocol !== "https:" || !/^[1-9][0-9]{0,19}$/.test(id) || !repository) {
    return "";
  }
  return `${server.origin}${server.pathname.replace(/\/$/, "")}/${repository}/actions/runs/${id}`;
}

/** The github-actions App: every `GITHUB_TOKEN` posts as it, so its check runs prove nothing. */
export const GITHUB_ACTIONS_APP_ID = 15368;

// A login: letters, digits and hyphens, an underscore for a managed user's shortcode (`mona_octo`),
// and `[bot]` for an App.
const ACTOR = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})(?:\[bot\])?$/;
export const ID = /^[1-9][0-9]{0,15}$/;

/** The verdict as a check run's title, summary and text. */
function checkOutput(result, { unpinned, approval, problems = [] }) {
  const ok = result.ok && problems.length === 0;
  const why = problems[0] ?? result.summary;
  const title = `${unpinned ? "UNPINNED: " : ""}${ok ? "pass" : "fail"}: ${printable(why, 150)}`;
  const notes = [
    unpinned
      ? "**Not independently trusted.** This check wasn't posted by a pinned verifier App, so any workflow with " +
        "the same token could post one of this name. See docs/VERIFIER_SETUP.md."
      : "Posted by the verifier App. It is trusted only as far as the ruleset pins the required check to this App " +
        "(docs/VERIFIER_SETUP.md); the verifier doesn't read the ruleset, so this check doesn't show the pin exists.",
    ...(approval ? [`Policy-change approval dispatched by ${approval.actor}, through the protected environment.`] : []),
    ...problems.map((problem) => `FAIL ${problem}`),
  ];
  return {
    conclusion: ok ? "success" : "failure",
    title,
    summary: notes.join("\n\n"),
    text: codeBlock([...result.lines, ...problems.map((problem) => `FAIL ${problem}`)]).join("\n"),
    // The base whose policy was judged (#112), when the run got that far.
    ...(/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(result.base ?? "") ? { externalId: verifiedBaseId(result.base) } : {}),
  };
}

/**
 * The protected verifier (verify.mjs): judges the completed pull request run this `workflow_run`
 * event names (or `runId`), from the base's policy, and posts the verdict as the `checkName` check
 * run on the run's head. Any error is a failure, posted as one when the head is known.
 *
 * The check is created in progress. The verifier then reads back the App that posted it and every
 * check run of the same name on the head: an App other than `appId`, or a check of that name from
 * any other App, fails the verdict, since the required check can't be told from a forgery. Only
 * then is the check completed with the verdict; if that write fails it stays in progress.
 * Without `appId`, or when the App is github-actions, the check says it is UNPINNED and not
 * independently trusted.
 *
 * `approve` (a pull request number) with `headSha` is the policy-change approval: run from a
 * `workflow_dispatch` on the default branch, in a protected environment whose reviewers approve
 * it. `check: false` only prints (a local dry run). `get`, `post` and `patch` are the API calls.
 */
export async function runVerify({
  configPath = DEFAULT_CONFIG_PATH,
  token,
  payload,
  runId,
  checkName = DEFAULT_CHECK_NAME,
  appId = "",
  approve = "",
  headSha = "",
  check = true,
  env = process.env,
  get,
  post,
  patch,
  conflictAttempts,
  conflictIntervalMs,
  // Not an action input or a CLI option: only the tests set it, until the reconstruction is on
  // by default (#26, src/verify-graph.mjs).
  componentGraph,
  graphLimits,
  // The verifier's own ci-kit, by commit (src/implementation.mjs): the runner's record of this
  // action's `uses:`. The reconstruction is read only when the run's planner is pinned to it.
  implementation = verifierImplementation(env),
  out = log,
}) {
  const repository = runContext(env, payload).repository;
  if (!repository) {
    out("::error::ci-kit verify needs GITHUB_REPOSITORY (owner/name).");
    return 2;
  }
  if (!CHECK_NAME.test(checkName ?? "")) {
    out("::error::ci-kit verify: the check name has unexpected characters.");
    return 2;
  }
  const pinned = String(appId ?? "");
  if (pinned !== "" && !ID.test(pinned)) {
    out("::error::ci-kit verify: app-id isn't a positive integer.");
    return 2;
  }
  const expectedApp = pinned === "" ? 0 : Number(pinned);
  if (expectedApp === GITHUB_ACTIONS_APP_ID) {
    out(
      "::error::ci-kit verify: app-id is github-actions, which every GITHUB_TOKEN posts as; use the verifier's own App."
    );
    return 2;
  }
  let approval = null;
  let id = 0;
  if (String(approve ?? "") !== "") {
    const actor = env.GITHUB_TRIGGERING_ACTOR || env.GITHUB_ACTOR || "";
    if (!ID.test(String(approve)) || !/^[0-9a-f]{40,64}$/.test(headSha ?? "")) {
      out("::error::ci-kit verify: an approval needs a pull request number and the full head SHA it approves.");
      return 2;
    }
    if (!ACTOR.test(actor)) {
      out("::error::ci-kit verify: an approval needs the dispatching actor (GITHUB_TRIGGERING_ACTOR).");
      return 2;
    }
    if (check) {
      const defaultBranch = payload?.repository?.default_branch ?? "";
      if (
        env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
        !defaultBranch ||
        env.GITHUB_REF !== `refs/heads/${defaultBranch}`
      ) {
        out(
          "::error::ci-kit verify: a policy-change approval runs only from a workflow_dispatch on the default branch."
        );
        return 2;
      }
    }
    approval = { number: Number(approve), headSha, actor };
  } else {
    const given = String(runId ?? "");
    id = given === "" ? payload?.workflow_run?.id : ID.test(given) ? Number(given) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) {
      out("::error::ci-kit verify needs a workflow_run event, or --run-id <id>.");
      return 2;
    }
  }
  const eventRun = !approval && payload?.workflow_run?.id === id ? payload.workflow_run : null;
  const api = verifierApi({ repository, token, get, post, patch });
  // The head the verdict belongs to, once verifyRun knows it: a later error is posted there, and
  // never on the event's head when `runId` names another run.
  const progress = {};
  let result;
  try {
    result = await verifyRun({
      api,
      repository,
      runId: id,
      eventRun,
      approval,
      configPath,
      conflictAttempts,
      conflictIntervalMs,
      componentGraph,
      graphLimits,
      implementation,
      progress,
    });
  } catch (error) {
    const why = `couldn't verify the run (${printable(error instanceof Error ? error.message : String(error), 160)})`;
    const head = progress.sha || (approval ? approval.headSha : eventRun?.head_sha);
    result = {
      ok: false,
      lines: [`FAIL ${why}`],
      sha: /^[0-9a-f]{40,64}$/.test(head ?? "") ? head : "",
      summary: why,
      // A step that threw after the base's policy loaded still failed against that base (#112).
      ...(progress.base ? { base: progress.base } : {}),
    };
  }
  result = { ...result, lines: result.lines.map((line) => printable(line, 400)) };
  for (const line of result.lines) {
    out(line);
  }
  let ok = result.ok;
  let posted = "";
  if (check && result.sha) {
    const detailsUrl = runUrl(env, repository);
    // The check is created in progress, to learn its id and the App it was posted as, and it is
    // completed with the verdict only after both are checked. A write that fails leaves it in
    // progress, which never satisfies a required check.
    let created;
    try {
      created = await api.createCheck(result.sha, {
        name: checkName,
        detailsUrl,
        title: "Verifying",
        summary:
          "ci-kit verify is checking who posted this check run before it completes it with the verdict. " +
          "A check left in progress didn't pass.",
      });
    } catch (error) {
      out(workflowCommand("error", `ci-kit verify: couldn't post the check run (${printable(error.message, 160)}).`));
      return 1;
    }
    const checkId = created?.id;
    if (!Number.isSafeInteger(checkId) || checkId <= 0) {
      out("::error::ci-kit verify: the API didn't return the check run's id, so it can't be completed.");
      return 1;
    }
    const ownApp = Number.isSafeInteger(created?.app?.id) ? created.app.id : 0;
    const problems = [];
    if (expectedApp !== 0 && ownApp !== expectedApp) {
      problems.push(
        `the check was posted as App ${ownApp || "unknown"}, not the verifier App ${expectedApp}: the token isn't the verifier's`
      );
    }
    try {
      const listed = await api.checks(result.sha, checkName);
      const foreign = listed.items.filter((entry) => !ownApp || entry?.app?.id !== ownApp);
      if (!listed.complete || listed.total === null || listed.items.length !== listed.total) {
        problems.push(`the API didn't list every check run named ${checkName} on the head`);
      }
      if (foreign.length > 0) {
        const apps = [
          ...new Set(foreign.map((entry) => (Number.isSafeInteger(entry?.app?.id) ? entry.app.id : "unknown"))),
        ];
        problems.push(
          `${foreign.length} other check run(s) named ${checkName} on the head come from App ${apps.slice(0, 5).join(", ")}: ` +
            "a check of this name must come from the verifier only, so this is ambiguous"
        );
      }
    } catch (error) {
      problems.push(`couldn't list the check runs named ${checkName} (${printable(error.message, 120)})`);
    }
    if (ok && problems.length === 0 && result.run) {
      // A passing verdict is the attempt it judged: read the run once more right before recording
      // it, so a re-run started meanwhile isn't passed. The write itself can't be conditional, so a
      // re-run after this read is left to that attempt's own verification.
      try {
        const now = await api.run(result.run.id);
        if (
          now?.id !== result.run.id ||
          now.run_attempt !== result.run.attempt ||
          now.status !== "completed" ||
          now.conclusion !== result.run.conclusion ||
          now.head_sha !== result.run.sha
        ) {
          problems.push(
            "the run was re-run before its verdict was recorded: the verdict would be an earlier attempt's"
          );
        }
      } catch (error) {
        problems.push(`couldn't read the run again before recording the verdict (${printable(error.message, 120)})`);
      }
    }
    const unpinned = expectedApp === 0 || ownApp === GITHUB_ACTIONS_APP_ID;
    if (problems.length > 0) {
      ok = false;
      for (const problem of problems) {
        out(`FAIL ${printable(problem, 400)}`);
      }
    }
    try {
      await api.updateCheck(checkId, {
        detailsUrl,
        ...checkOutput({ ...result, ok }, { unpinned, approval, problems }),
      });
    } catch (error) {
      out(
        workflowCommand(
          "error",
          `ci-kit verify: couldn't complete the check run (${printable(error.message, 160)}); ` +
            "it stays in progress, which doesn't pass."
        )
      );
      return 1;
    }
    posted =
      `Check: ${checkName} = ${ok ? "success" : "failure"} on ${result.sha}` +
      (unpinned ? " (UNPINNED: not independently trusted)." : ` (App ${ownApp}).`);
    out(posted);
  } else if (check) {
    out("::error::ci-kit verify: no head commit to post the check on.");
  }
  summary(
    [
      `### ci-kit verify: ${ok ? "pass" : "fail"}`,
      "",
      ...codeBlock([...result.lines, ...(posted ? [posted] : [])]),
    ].join("\n")
  );
  return ok ? 0 : 1;
}
