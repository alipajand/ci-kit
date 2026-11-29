/**
 * The commands, shared by the actions (`plan/`, `result/`, `merge-conflict/`, `lint/`) and the
 * `ci-kit` CLI (which also has `settings` and `discover`). Each returns an exit code; any thrown error fails the step, which is always
 * the safe direction (a failed plan makes the judge require every job).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG_PATH, knownJobs, loadConfig, repositoryPath } from "./config.mjs";
import { describeSource, resolveConfig } from "./config-source.mjs";
import { discoverRepository } from "./discover.mjs";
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
  errorText,
  escapeData,
  escapeProperty,
  isPlainBranch,
  readFileAtCommit,
  readSettings,
  revParse,
  runContext,
  setOutputs,
  summary,
} from "./github.mjs";
import { lintRepository } from "./lint.mjs";
import { checkMergeConflict } from "./merge-conflict.mjs";
import { isAgentInstruction, planJobs } from "./plan.mjs";
import { verifyAllSucceeded, verifyResults } from "./result.mjs";
import { assessSettings } from "./settings.mjs";
import { needsList, readWorkflow, unreadableJob } from "./workflow.mjs";
import { mergeComponentGraphs, readComponentsAtCommit, readComponentsInCheckout } from "./adapters/index.mjs";
import { mergeWorkspaces, readWorkspaces, readWorkspacesAtCommit } from "./workspaces.mjs";

const log = (line) => process.stdout.write(`${line}\n`);

/** How CI result treats a bootstrap with no trusted job inventory: note it, or fail. */
export const BOOTSTRAP = ["allow", "require-inventory"];

const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;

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
 */
export async function computePlan({
  root,
  config,
  untrusted = "",
  context,
  payload,
  token,
  checkConflict = true,
  say = log,
}) {
  let conflict = false;
  if (checkConflict && context.event === "pull_request" && !context.draft) {
    const found = await conflictOf(context, token);
    conflict = found.conflict;
    if (!found.known) {
      say(
        `::warning::Couldn't tell whether the pull request conflicts (${escapeData(found.detail)}); planning as usual.`
      );
    }
  }

  let changedFiles = null;
  let compared = null;
  let workspaces = readWorkspaces(root, config.workspaces);
  const adapters = config.components ?? [];
  let components = adapters.length > 0 ? readComponentsInCheckout(root, adapters) : { components: [], unknown: [] };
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
  }

  const plan = planJobs(config, {
    event: context.event,
    baseRef: context.baseRef,
    draft: context.draft,
    conflict,
    changedFiles,
    workspaces: [...workspaces, ...components.components],
    unknown: components.unknown,
    labels: context.labels,
    untrusted,
  });
  return { plan, changedFiles, compared, checkout: revParse(root, "HEAD") };
}

export async function runPlan({ root, configPath, configSource = "workspace", token, payload, env = process.env }) {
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
  log(sourceLine);
  // Bootstrap: the checkout's config only names the jobs; the plan runs all of them.
  const config = source.config ?? loadConfig(root, configPath);
  const untrusted = source.origin === "bootstrap" ? `no trusted config: ${source.path} isn't on the base yet` : "";
  if (source.origin === "base" && source.changed) {
    log(
      `::notice::This pull request changes ${source.path}. The plan uses the base's copy; the change applies once it's merged.`
    );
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
    context,
    payload,
    token,
  });
  const evidence = evidenceOutputs(
    buildEvidence({ plan, source, context, payload, env, checkout, compared, changedFiles })
  );
  setOutputs({ mode: plan.mode, reason: plan.reason, jobs: JSON.stringify(plan.jobs), ...evidence });
  const rows = Object.entries(plan.jobs).map(([job, run]) => `| ${job} | ${run ? "runs" : "skipped"} |`);
  summary(
    [
      `### ci-kit plan: \`${plan.mode}\``,
      "",
      plan.reason,
      "",
      sourceLine,
      "",
      `Evidence: \`${evidence["evidence-digest"]}\``,
      "",
      "| Job | Plan |",
      "| --- | --- |",
      ...rows,
    ].join("\n")
  );
  log(`mode=${plan.mode} (${plan.reason})`);
  log(`evidence ${evidence["evidence-digest"]}`);
  return 0;
}

/**
 * Problems with the plan's evidence under `plan-evidence: verify` or `recompute`: none means the
 * plan job's outputs are consistent with this run and config (and, with `recompute`, cover the
 * judge's own plan). Returns `{ problems, lines }`; any problem makes the plan unusable.
 */
export async function planEvidenceProblems({ mode, root, source, needs, context, payload, token, env }) {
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
  if (mode !== "recompute" || problems.length > 0) {
    return { problems, lines };
  }
  const quiet = () => {};
  let own;
  try {
    own = await computePlan({ root, config, context, payload, token, checkConflict: false, say: quiet });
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

export async function runResult({
  root,
  configPath,
  configSource = "workspace",
  token,
  needsJson,
  sha,
  payload,
  planEvidence = "off",
  bootstrap = "allow",
  env = process.env,
}) {
  if (!PLAN_EVIDENCE.includes(planEvidence)) {
    throw new Error(`ci-kit: plan-evidence must be ${PLAN_EVIDENCE.join(", ")}`);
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
  let needs;
  try {
    needs = JSON.parse(needsJson ?? "");
  } catch {
    log("FAIL the job results (needs) are not valid JSON.");
    return 1;
  }
  let checked = { problems: [], lines: [] };
  if (source.config && planEvidence !== "off") {
    checked = await planEvidenceProblems({ mode: planEvidence, root, source, needs, context, payload, token, env });
  }
  let verdict;
  if (source.config) {
    verdict = verifyResults(source.config, needs, { ...context, sha }, { planProblems: checked.problems });
  } else {
    const inventory = await bootstrapInventory({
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
    : verdict;
  for (const line of result.lines) {
    log(line);
  }
  summary([`### ci-kit result: ${result.ok ? "pass" : "fail"}`, "", "```", ...result.lines, "```"].join("\n"));
  return result.ok ? 0 : 1;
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
      `::${fail ? "error" : "notice"}::Pull request #${context.prNumber} has a merge conflict (${found.detail}). ` +
        "Push the resolution, or re-run this workflow if the base branch cleared it."
    );
  } else if (!found.known) {
    log(`::warning::Couldn't tell whether #${context.prNumber} conflicts (${escapeData(found.detail)}); continuing.`);
  }
  setOutputs({ conflict: String(found.conflict) });
  return found.conflict && fail ? 1 : 0;
}

export function runLint({ root, configPath }) {
  const findings = lintRepository(root, configPath);
  for (const f of findings) {
    log(
      `::error file=${escapeProperty(f.file)}${f.line ? `,line=${f.line}` : ""},title=ci-kit ${f.rule}::${escapeData(f.message)}`
    );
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
        ...findings.map((f) => `| ${f.rule} | ${f.file}${f.line ? `:${f.line}` : ""} | ${f.message} |`),
      ].join("\n")
    );
  }
  return findings.length === 0 ? 0 : 1;
}

const CHECK_NAME = /^[A-Za-z0-9 _.:()/-]{1,100}$/;
const ROOT_AGENT_FILES = ["AGENTS.md", "AGENT.md", "CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md"];

/**
 * The name GitHub gives the result job's check: its `name:`, or its id when it has none. A `name:`
 * with an expression is only known at run time, so it gives null: the caller must ask for --check.
 */
export function resultCheckName(root, config) {
  const path = join(root, config.workflow);
  if (!existsSync(path)) {
    return config.resultJob;
  }
  const job = readWorkflow(readFileSync(path, "utf8")).jobs.find((entry) => entry.id === config.resultJob);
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
  out = log,
}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "")) {
    out("::error::ci-kit settings needs --repository owner/name (or GITHUB_REPOSITORY).");
    return 2;
  }
  if (!isPlainBranch(branch)) {
    out("::error::ci-kit settings: --branch isn't a plain branch name.");
    return 2;
  }
  let config;
  let configFile;
  let workflowFile;
  try {
    config = loadConfig(root, configPath);
    configFile = repositoryPath(configPath);
  } catch (error) {
    out(`::error::${escapeData(errorText(error.message))}`);
    return 2;
  }
  try {
    // The report names it, CODEOWNERS is matched against it and the API path is built from it.
    workflowFile = repositoryPath(config.workflow);
  } catch {
    out("::error::ci-kit settings: the config's workflow isn't a plain path inside the repository.");
    return 2;
  }
  const expected = check || resultCheckName(root, config);
  if (!expected) {
    out("::error::ci-kit settings: the result job's name is an expression; pass --check with its check name.");
    return 2;
  }
  if (!CHECK_NAME.test(expected)) {
    out("::error::ci-kit settings: the required check name has unexpected characters; pass --check.");
    return 2;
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
  const local = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  const files = Object.fromEntries([configFile, workflowFile].map((path) => [path, local(path)]));
  const settings = await readSettings({ repository, branch, token, get, files: Object.keys(files) });
  const report = assessSettings(settings, { branch, check: expected, policyPaths, files });
  const mark = { pass: "ok  ", fail: "FAIL", unknown: "????", note: "note" };
  // One line each: a detail can hold a path or text from the repository, and a line break in it
  // would start a line the runner reads as a workflow command.
  const lines = report.findings.map((finding) =>
    `${mark[finding.status]} ${finding.id}${finding.level === "recommended" ? " (recommended)" : ""}: ${finding.detail}`.replace(
      /[\r\n]+/g,
      " "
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
      "```",
      ...lines,
      "```",
      "",
      verdict,
    ].join("\n")
  );
  return report.compliant ? 0 : 1;
}

/**
 * Control characters (and Unicode line separators) shown as `?` in a human-readable line, and
 * the runner's legacy `##[` command marker, which it matches anywhere in a line, broken up.
 */
const printable = (value) =>
  String(value)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?")
    .replace(/##\[/g, "#?[");

/** JSON with each `##[` written `\u0023#[`: the same value to a parser, no command marker in a line. */
const jsonWithoutMarkers = (value) => JSON.stringify(value, null, 2).replace(/##\[/g, "\\u0023#[");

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
      `::error::ci-kit discover: can't read the root directory (${escapeData(printable(error.code ?? "not a directory"))}).`
    );
    return 2;
  }
  if (json) {
    out(jsonWithoutMarkers(document));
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
        `component ${item.ecosystem} ${printable(item.dir)}${item.name === null ? "" : ` ${printable(item.name)}`}`
    ),
    ...document.workspaces.map(
      (item) => `workspace ${item.ecosystem} ${printable(item.manifest)}: ${count(item.members.length, "member")}`
    ),
    ...document.workflows.map((item) => `workflow ${printable(item.path)}: ${count(item.jobs.length, "job")}`),
    `config ${document.config.path}: ${document.config.status}`,
    document.suggestion.workspaces === null
      ? `suggest workspaces: unknown (${printable(document.suggestion.basis)})`
      : `suggest workspaces: ${printable(JSON.stringify(document.suggestion.workspaces))}`,
    ...document.unknown.map((item) => `unknown ${printable(item.path)}: ${printable(item.reason)}`),
  ];
  for (const line of lines) {
    out(line);
  }
  return 0;
}
