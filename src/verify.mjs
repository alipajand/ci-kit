/**
 * The protected verifier (#40): a second judge of a pull request's CI run that the pull request
 * can't edit.
 *
 * Under `pull_request`, GitHub runs the pull request's own copy of the workflow, so CI result is a
 * step the pull request can rewrite. The verifier runs instead from a `workflow_run` workflow on
 * the default branch, with ci-kit pinned at a trusted revision, and reads everything through the
 * API: the run, the pull request, its changed files, and the base commit's config, workflow and
 * workspace manifests. It never checks out or executes the pull request's code; from the pull
 * request's tree it reads only its list of changed files and, as data, its workspace manifests.
 * It then:
 *
 * 1. finds the open pull request whose head is the run's head commit and repository (a fork's
 *    `workflow_run.pull_requests` is empty, so it asks by head);
 * 2. fails unless the run is a completed `pull_request` run of the base's planned workflow, on the
 *    pull request's current head;
 * 3. fails if the pull request changes a workflow, a local action or the config: the run executed
 *    those files from the pull request, so its job results say nothing without a human review;
 * 4. recomputes the plan with the base's config and the base's and head's workspace graphs, merged;
 * 5. maps the run's jobs to the base workflow's job ids by their names, and fails on any name it
 *    can't place;
 * 6. judges the results with `verifyResults`, as CI result would with a trusted plan.
 *
 * Anything it can't answer (an API error, a truncated list, an unexpected value) fails. The caller
 * (`runVerify` in commands.mjs) posts the verdict as a commit status on the head.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, repositoryPath } from "./config.mjs";
import { matchesAny } from "./glob.mjs";
import { checkMergeConflict } from "./merge-conflict.mjs";
import { planJobs } from "./plan.mjs";
import { verifyResults } from "./result.mjs";
import { readWorkflow, usesLines } from "./workflow.mjs";
import { mergeWorkspaces, readWorkspaces } from "./workspaces.mjs";

export const DEFAULT_STATUS_CONTEXT = "ci-kit verify";

const SHA = /^[0-9a-f]{40,64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const BRANCH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

/** The most changed files the pulls API lists; at the cap the list may be incomplete. */
export const FILES_CAP = 3000;

/** The most workspace manifests the verifier reads; past it, the plan runs every job. */
const MANIFESTS_CAP = 300;

/** A value from an API answer, safe for a log line: no control characters, no backticks, short. */
export function printable(value, max = 200) {
  const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029`]/g, "?");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Changes the run executed from the pull request: workflows, local actions and the config. */
export function policyPatterns(configPath, workflowText) {
  const patterns = [".github/workflows/", ".github/actions/", "**/action.yml", "**/action.yaml", configPath];
  for (const { ref } of usesLines(workflowText.split("\n"))) {
    // `./dir` and `$/dir` run this repository's action at the run's commit: the pull request's.
    const local = ref.match(/^(?:\.\/|\$\/)([^@\s]*)/)?.[1]?.replace(/\/+$/, "");
    if (local !== undefined) {
      patterns.push(local === "" || local === "." ? "**" : `${local}/`);
    }
  }
  return [...new Set(patterns.map((pattern) => pattern.toLowerCase()))];
}

/** The changed files `patterns` cover, compared without regard to case. */
export const policyChanges = (patterns, changedFiles) =>
  changedFiles.filter((path) => matchesAny(patterns, path.toLowerCase()));

/**
 * The display name GitHub gives each job of `workflowText`: its `name:` or its id. A name with an
 * expression is unknown (null), since only the run knows what it expanded to.
 *
 * @returns {{ id: string, name: string | null, matrix: boolean, reusable: boolean }[]}
 */
export function jobNames(workflowText) {
  return readWorkflow(workflowText).jobs.map((job) => {
    const entry = job.keys.get("name");
    let name = job.id;
    if (entry) {
      const inline = entry.inline.replace(/^(["'])(.*)\1$/, "$2");
      name = entry.block || inline === "" || inline.includes("${{") ? null : inline;
    }
    return { id: job.id, name, matrix: job.keys.has("strategy"), reusable: job.keys.has("uses") };
  });
}

/** A job of the jobs API as a `needs` result: GitHub's conclusion, or its status while unfinished. */
function resultOf(job) {
  if (job?.status !== "completed") {
    return /^[a-z_]{1,30}$/.test(job?.status ?? "") ? job.status : "unknown";
  }
  const conclusion = job.conclusion ?? "";
  if (conclusion === "timed_out") {
    return "failure";
  }
  return /^[a-z_]{1,30}$/.test(conclusion) ? conclusion : "unknown";
}

/** One result for a job that ran as several (a matrix, a reusable workflow's jobs). */
function combine(results) {
  if (results.every((result) => result === results[0])) {
    return results[0];
  }
  const bad = results.find((result) => result !== "success" && result !== "skipped");
  return bad ?? "mixed";
}

/**
 * The run's jobs (from the jobs API) as `needs`, keyed by the base workflow's job ids.
 * - A job named exactly as a base job is that job.
 * - `name (…)` is a matrix leg of a base job with a `strategy:`; `name / …` a job of a base job
 *   that calls a reusable workflow.
 * - Anything else, or a name two base jobs share, is a problem: the run doesn't match the base's
 *   workflow, so its results can't be read. So is a base job whose name has an expression.
 * A base job the run doesn't list is left out, and the judge then reads it as missing.
 *
 * @returns {{ needs: Record<string, { result: string }>, problems: string[] }}
 */
export function mapRunJobs(workflowText, runJobs) {
  const problems = [];
  const base = jobNames(workflowText);
  for (const job of base.filter((entry) => entry.name === null)) {
    problems.push(`job "${job.id}"'s name has an expression, so its result can't be told from the run`);
  }
  const byName = new Map();
  for (const job of base.filter((entry) => entry.name !== null)) {
    byName.set(job.name, byName.has(job.name) ? "ambiguous" : job);
  }
  for (const [name, job] of byName) {
    if (job === "ambiguous") {
      problems.push(`two jobs are named ${JSON.stringify(printable(name))}, so their results can't be told apart`);
    }
  }
  const place = (name) => {
    const exact = byName.get(name);
    if (exact) {
      return exact;
    }
    const matrix = name.match(/^(.+) \(.*\)$/);
    const leg = matrix && byName.get(matrix[1]);
    if (leg && leg !== "ambiguous" && leg.matrix) {
      return leg;
    }
    const caller = name.indexOf(" / ");
    const called = caller > 0 && byName.get(name.slice(0, caller));
    if (called && called !== "ambiguous" && called.reusable) {
      return called;
    }
    return null;
  };
  const results = new Map();
  for (const job of runJobs) {
    const name = typeof job?.name === "string" ? job.name : "";
    const found = place(name);
    if (!found || found === "ambiguous") {
      problems.push(
        `the run has a job named ${JSON.stringify(printable(name))} that the base's workflow doesn't define`
      );
      continue;
    }
    results.set(found.id, [...(results.get(found.id) ?? []), resultOf(job)]);
  }
  const needs = {};
  for (const [id, list] of results) {
    needs[id] = { result: combine(list) };
  }
  return { needs, problems };
}

/**
 * The workspace graph at commit `sha` (`which`: "base" or "head"), read through the API: the
 * manifests are written to a temporary directory and read there by `readWorkspaces`, so the graph
 * is built exactly as the plan builds it. The manifests are data: nothing in them is run. Returns
 * `{ workspaces }` or `{ untrusted: why }`, which plans every job.
 */
async function workspacesAt(api, sha, patterns, which) {
  if (patterns.length === 0) {
    return { workspaces: [] };
  }
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-verify-"));
  try {
    let read = 0;
    const copy = async (path) => {
      if (++read > MANIFESTS_CAP) {
        throw new Error(`more than ${MANIFESTS_CAP} workspace manifests`);
      }
      const found = await api.file(sha, `${path}/package.json`);
      mkdirSync(join(dir, path), { recursive: true });
      if (found) {
        writeFileSync(join(dir, path, "package.json"), found.text);
      }
    };
    for (const pattern of patterns) {
      const clean = pattern.replace(/\/+$/, "");
      const parts = clean.split("/");
      if (!clean.includes("*")) {
        if (parts.every((part) => SEGMENT.test(part) && part !== "." && part !== "..")) {
          await copy(clean);
        }
        continue;
      }
      const parent = parts.slice(0, -1);
      if (parts.at(-1) !== "*" || parent.some((part) => !SEGMENT.test(part) || part === "." || part === "..")) {
        continue; // readWorkspaces refuses the pattern below, as it would in the plan.
      }
      const entries = await api.directory(sha, parent.join("/"));
      if (entries === null) {
        continue;
      }
      if (entries.length >= 1000) {
        throw new Error(`${parent.join("/") || "the root"} lists 1000 entries or more`);
      }
      for (const entry of entries) {
        if (entry?.type === "dir" && SEGMENT.test(entry.name ?? "") && entry.name !== "." && entry.name !== "..") {
          await copy([...parent, entry.name].join("/"));
        }
      }
    }
    return { workspaces: readWorkspaces(dir, patterns) };
  } catch (error) {
    return { untrusted: `the ${which}'s workspace graph couldn't be read (${printable(error.message, 120)})` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Verifies one completed run of the planned workflow.
 *
 * @param {{ api: ReturnType<import("./github.mjs").verifierApi>, repository: string, runId: number,
 *   configPath?: string, conflictAttempts?: number, conflictIntervalMs?: number }} input
 * @returns {Promise<{ ok: boolean, lines: string[], sha: string, summary: string }>}
 *   `sha` is the head commit the status belongs on ("" when the run couldn't be read), and
 *   `summary` one short line for the status description.
 */
export async function verifyRun({
  api,
  repository,
  runId,
  configPath = ".github/ci-kit.json",
  conflictAttempts = 10,
  conflictIntervalMs = 3000,
}) {
  const lines = [];
  let sha = "";
  const fail = (why) => ({ ok: false, lines: [...lines, `FAIL ${why}`], sha, summary: why });

  const run = await api.run(runId);
  if (run?.id !== runId) {
    return fail("the API returned another run");
  }
  sha = SHA.test(run.head_sha ?? "") ? run.head_sha : "";
  if (!sha) {
    return fail("the run's head commit isn't a full SHA");
  }
  const event = /^[a-z_]{1,40}$/.test(run.event ?? "") ? run.event : "unknown";
  lines.push(
    `Run ${runId} (${event}, attempt ${Number.isSafeInteger(run.run_attempt) ? run.run_attempt : "?"}) on ${sha}.`
  );
  if (event !== "pull_request") {
    return fail(`the run is a ${event} run; only pull_request runs are verified`);
  }
  if (run.status !== "completed") {
    return fail(
      `the run isn't completed (${printable(run.status ?? "unknown", 30)}); a later run is verified when it is`
    );
  }
  const headRepository = run.head_repository?.full_name ?? "";
  const headBranch = typeof run.head_branch === "string" ? run.head_branch : "";
  if (!REPOSITORY.test(headRepository) || headBranch === "" || headBranch.length > 255) {
    return fail("the run doesn't name its head repository and branch");
  }

  // 1. The pull request. A fork's run lists no pull requests, so ask by the head's owner and branch.
  const owner = headRepository.split("/")[0];
  const listed = await api.pullsForHead(owner, headBranch);
  const fromHead = listed.items.filter(
    (pull) => pull?.head?.repo?.full_name === headRepository && pull?.base?.repo?.full_name === repository
  );
  const matching = fromHead.filter((pull) => pull.head.sha === sha);
  if (matching.length === 0) {
    const moved = fromHead.find((pull) => SHA.test(pull.head?.sha ?? ""));
    return fail(
      moved
        ? `stale run: the pull request's head is now ${moved.head.sha}, the run tested ${sha}`
        : "no open pull request has this run's head"
    );
  }
  if (!listed.complete) {
    return fail("the API didn't list every open pull request from this head");
  }
  if (matching.length > 1) {
    return fail("more than one open pull request has this head, so the run can't be tied to one of them");
  }
  const number = matching[0].number;
  if (!Number.isSafeInteger(number) || number <= 0) {
    return fail("the pull request number isn't a positive integer");
  }
  const pull = await api.pull(number);
  if (pull?.number !== number || pull.state !== "open") {
    return fail(`pull request #${number} isn't open`);
  }
  if (pull.head?.sha !== sha) {
    const now = SHA.test(pull.head?.sha ?? "") ? pull.head.sha : "unknown";
    return fail(`stale run: the head of #${number} is now ${now}, the run tested ${sha}`);
  }
  const baseSha = SHA.test(pull.base?.sha ?? "") ? pull.base.sha : "";
  const baseRef = BRANCH.test(pull.base?.ref ?? "") ? pull.base.ref : "";
  if (!baseSha || !baseRef || pull.base?.repo?.full_name !== repository) {
    return fail(`#${number}'s base isn't a plain branch and commit of ${repository}`);
  }
  const draft = pull.draft === true;
  lines.push(
    `Pull request #${number}${headRepository === repository ? "" : ` from ${headRepository}`} into ${baseRef}.`
  );

  // 2. The policy, from the base commit only.
  const path = repositoryPath(configPath);
  const configFile = await api.file(baseSha, path);
  if (configFile === null) {
    return fail(`no ${path} on the base commit ${baseSha.slice(0, 9)}: there is no trusted policy to verify against`);
  }
  const config = parseConfig(configFile.text, `${path} at the base commit ${baseSha.slice(0, 9)}`);
  if (!WORKFLOW_PATH.test(config.workflow)) {
    return fail("the base config's workflow isn't a plain .github/workflows/ path");
  }
  if (run.path !== config.workflow) {
    return fail(
      `the run is of ${printable(run.path ?? "an unknown workflow", 80)}, not the planned ${config.workflow}`
    );
  }
  const workflowFile = await api.file(baseSha, config.workflow);
  if (workflowFile === null) {
    return fail(`${config.workflow} isn't on the base commit ${baseSha.slice(0, 9)}`);
  }
  lines.push(`Policy: ${path} and ${config.workflow} from the base commit ${baseSha}.`);

  // 3. The changed files, complete, and none of them policy the run executed.
  const listing = await api.files(number);
  const files = [];
  for (const entry of listing.items) {
    for (const name of [entry?.filename, entry?.previous_filename]) {
      if (typeof name === "string" && name !== "") {
        files.push(name);
      }
    }
  }
  const counted = listing.items.length;
  if (!listing.complete || counted >= FILES_CAP || counted !== pull.changed_files) {
    return fail(
      `the API listed ${counted} of #${number}'s ${Number.isSafeInteger(pull.changed_files) ? pull.changed_files : "?"} changed files; ` +
        "without the full list a workflow change can't be ruled out, so this needs a human review"
    );
  }
  const edited = policyChanges(policyPatterns(path, workflowFile.text), files);
  if (edited.length > 0) {
    const shown = edited.slice(0, 5).map((file) => printable(file, 80));
    return fail(
      `#${number} changes ${shown.join(", ")}${edited.length > 5 ? ", …" : ""}: the run executed the pull request's ` +
        "own workflow, actions or config, so its job results can't be trusted without a human review"
    );
  }

  // 4. The plan, recomputed from the base's config and workspace graph.
  let conflict = false;
  if (!draft) {
    const found = await checkMergeConflict({
      attempts: conflictAttempts,
      intervalMs: conflictIntervalMs,
      fetchPull: () => api.pull(number),
    });
    conflict = found.conflict;
    if (!found.known) {
      lines.push(`NOTE couldn't tell whether #${number} conflicts (${printable(found.detail, 80)}); planned as usual.`);
    }
  }
  // The base's graph and the head's, merged as the plan merges them (GHSA-22rh-jppg-7h4h): the
  // pull request's manifests can only add to a change's impact, never take from it.
  const baseGraph = await workspacesAt(api, baseSha, config.workspaces, "base");
  const headGraph = baseGraph.untrusted ? baseGraph : await workspacesAt(api, sha, config.workspaces, "head");
  const graph = headGraph.untrusted
    ? headGraph
    : { workspaces: mergeWorkspaces(baseGraph.workspaces, headGraph.workspaces) };
  const plan = planJobs(config, {
    event: "pull_request",
    baseRef,
    draft,
    conflict,
    changedFiles: files,
    workspaces: graph.workspaces ?? [],
    remerge: null,
    untrusted: graph.untrusted ?? "",
  });
  lines.push(`Plan (recomputed): ${plan.mode} (${plan.reason}).`);

  // 5. The run's results, by the base workflow's job ids.
  const jobs = await api.jobs(runId);
  if (!jobs.complete || jobs.total === null || jobs.items.length !== jobs.total) {
    return fail(`the API listed ${jobs.items.length} of the run's ${jobs.total ?? "?"} jobs`);
  }
  const mapped = mapRunJobs(workflowFile.text, jobs.items);
  const needs = { ...mapped.needs };
  const resultJob = needs[config.resultJob];
  delete needs[config.resultJob];
  const outputs = { mode: plan.mode, reason: plan.reason };
  for (const [job, runs] of Object.entries(plan.jobs)) {
    outputs[job] = String(runs);
  }
  needs[config.planJob] = { result: "success", outputs };

  // 6. The verdict.
  const verdict = verifyResults(config, needs, { event: "pull_request", baseRef, draft });
  let ok = verdict.ok && mapped.problems.length === 0;
  // The judge's "Plan:" line repeats the recomputed plan; any other line, an unusable plan's
  // included, stays.
  const judged = verdict.lines.filter((line) => !line.startsWith(`Plan: ${plan.mode} (`));
  for (const problem of mapped.problems) {
    judged.push(`FAIL ${problem}`);
  }
  const own = resultJob?.result ?? "missing";
  judged.push(`${own === "success" ? "ok  " : "FAIL"} ${config.resultJob}: ${own} (the workflow's own verdict)`);
  if (own !== "success") {
    ok = false;
  }
  if (run.conclusion !== "success") {
    ok = false;
    judged.push(`FAIL the run concluded ${printable(run.conclusion ?? "without a conclusion", 30)}`);
  }
  const first = judged.find((line) => line.startsWith("FAIL "));
  return {
    ok,
    lines: [...lines, ...judged],
    sha,
    summary: ok ? `Every job ran as the base's policy requires (${plan.mode})` : first.slice(5),
  };
}
