/**
 * CI failure diagnostics (#25): why a run is in the state the result judge found, and what to do
 * about it. Deterministic: the same `needs`, plan, config and (optionally) jobs-API answer give
 * the same diagnoses, in the order the judge checks the jobs.
 *
 * Diagnostics never change a verdict. The judge (src/result.mjs) is not called from here and does
 * not call this; CI result computes its verdict first and only then, separately, its diagnoses,
 * and an error in them is reported as a note. The classes:
 *
 * - `unusable-plan`: the plan job didn't succeed, or its outputs don't fit the event (each
 *   problem listed), so every planned job had to run.
 * - `wiring`: the workflow's shape doesn't match the config: a job the judge needs isn't in the
 *   result job's `needs`, a job skipped although the plan was unusable (its guard doesn't fail
 *   open), a job ran that the plan deselected under `exactPlan`, or the manual run's sha input.
 * - `failure`, `cancellation`, `timeout`: a job that had to succeed failed, was cancelled, or hit
 *   its `timeout-minutes` (told apart only through the jobs API, when it answers `timed_out`:
 *   `needs` reports a timeout as `failure` or `cancelled`).
 * - `required-skipped`: a usable plan required a job and something (its `if:`, a job it needs)
 *   skipped it.
 * - `conflict`, `draft`: the pull request can't merge as it is.
 *
 * Log contents are never read by default. `logExcerpt` is for a log file the user names: every
 * line goes through `redact` (token patterns and the log's own `::add-mask::` values) and then
 * the plain-text encoder (src/encode.mjs) before it is shown.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { MAX_MANIFEST_BYTES, readCheckoutFile } from "./adapters/reader.mjs";
import { join, resolve } from "node:path";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import {
  DEFAULT_CONFIG_PATH,
  MAX_CONFIG_BYTES,
  knownJobs,
  loadConfig,
  repositoryPath,
  workflowPath,
} from "./config.mjs";
import { isPlainBranch, verifierApi } from "./github.mjs";
import { draftProfile, planProblems } from "./plan.mjs";
import { PINNED_SHA, verifyResults } from "./result.mjs";
import { jobNames } from "./verify.mjs";

/** Every diagnosis class, in no particular order. schema/ci-kit.diagnose.v1.json lists the same. */
export const CLASSES = [
  "unusable-plan",
  "wiring",
  "failure",
  "cancellation",
  "timeout",
  "required-skipped",
  "conflict",
  "draft",
];

/**
 * What to do, per cause. A cause narrows a class; the text is fixed, so the same state always
 * reads the same. `{plan}` is the plan job's id.
 */
export const TODO = {
  "plan-job": "Open the plan job's log and make it succeed. Until it does, every planned job has to run and succeed.",
  "plan-outputs":
    "Each problem listed discards the plan. Check the plan job's wiring with `ci-kit lint` and the config with `ci-kit validate`, then re-run.",
  "not-in-needs": "Add the job to the result job's `needs:` (ci-kit lint reports it), or remove it from the config.",
  "no-results":
    "Pass `${{ toJSON(needs) }}` as the result action's `needs` input, and list every job in the result job's `needs:`.",
  "no-fail-open":
    "Make the job's `if:` run it when the plan job didn't succeed (`needs.{plan}.result != 'success' || …`, as the template does); `ci-kit lint` reports the guard.",
  "rejected-plan":
    "The plan job succeeded, so no guard can tell that CI result rejected its plan. Fix what the unusable-plan item lists (the plan job and CI result must read the same config), then re-run.",
  "ran-deselected":
    "Guard the job with the plan's output (`needs.{plan}.outputs.<job> == 'true'`) so it skips when deselected, or turn `exactPlan` off.",
  "manual-ran":
    "A manual run runs only the release jobs in `manual.jobs`: make the job's `if:` skip it on a manual run, or add it to `manual.jobs` if it should run there.",
  "pinned-sha": "Dispatch the run again with the full 40-character lowercase SHA of the commit it runs on.",
  inventory: "Add the job to the result job's `needs:`, as the base's workflow or the config lists it.",
  "no-inventory":
    "Land the workflow and the ci-kit config on the base branch first, or give the result action `bootstrap: allow` while they aren't there.",
  failure: "Open the job's log at the failed step, fix the cause, and push the fix or re-run.",
  cancellation:
    "Re-run the job. If a newer run cancelled it (a concurrency group with cancel-in-progress), that run's result is the one that counts; if it hit its `timeout-minutes`, make it faster or raise the limit. A cancelled job never passes.",
  timeout: "The job hit its `timeout-minutes`: make it faster, split it, or raise the limit, then re-run.",
  "required-skipped":
    "The plan required this job and something skipped it. Check its `if:` against the template's guard (`ci-kit lint`) and the jobs it needs: a job skips when one it needs fails.",
  conflict: "Merge or rebase the base branch, resolve the conflict and push; re-run if the base no longer conflicts.",
  draft: "Mark the pull request ready for review: a draft never passes CI result.",
};

const todo = (cause, config) => TODO[cause].replaceAll("{plan}", config?.planJob ?? "<plan>");

/** A job's result as `needs` reports it, or "missing". */
const resultOf = (needs, job) => {
  const result = needs[job]?.result;
  return typeof result === "string" ? result : "missing";
};

/**
 * The failed step of the matrix leg a diagnosis comes from: the first leg that ended `conclusion`,
 * or with no conclusion given the first leg that didn't pass. Null when that leg names none.
 */
const stepOf = (seen, conclusion) => {
  if (!seen) return null;
  const index = seen.conclusions.findIndex((value) =>
    conclusion ? value === conclusion : value !== "success" && value !== "skipped"
  );
  return index === -1 ? null : (seen.steps?.[index] ?? null);
};

/** The jobs API's statuses for a job that hasn't finished. */
const UNFINISHED = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
/** Conclusions that aren't a failure of the job itself: passed, skipped, or not ended yet. */
const PASSING = new Set(["success", "skipped", ...UNFINISHED]);

/**
 * The diagnoses of one run. `config` null is the judge without a trusted config
 * (`verifyAllSucceeded`): every job in `needs` had to succeed.
 *
 * @param {object | null} config normalised configuration
 * @param {Record<string, { result?: string, outputs?: Record<string, string> }>} needs
 * @param {{ event: string, baseRef: string, draft: boolean, labels?: string[], sha?: string,
 *   runSha?: string }} context as the judge reads it
 * @param {{ planProblems?: string[], api?: Map<string, { conclusions: string[], steps: (string | null)[] }> | null,
 *   outputsKnown?: boolean, inventory?: { trusted?: { where: string, jobs: string[] } | null,
 *   declared?: { where: string, jobs: string[] } | null } }} [options]
 *   `planProblems`: problems found outside the outputs (plan evidence), as the judge takes them.
 *   `api`: per job id, the jobs API's conclusions and first failed steps, one per matrix leg.
 *   `planKnown`: false when the plan can't be judged as CI result judged it (a merge group with
 *   no known target branch): its outputs are then left unclassified, as without them.
 *   `outputsKnown`: false when `needs` came from the jobs API, which has no outputs: the plan
 *   can't be classified then, and a note says so.
 * @returns {{ diagnoses: object[], notes: string[], plan: { usable: boolean | null, mode: string | null, problems: string[] } }}
 */
export function diagnoseRun(config, needs, context, options = {}) {
  const { planProblems: extra = [], api = null, outputsKnown = true, inventory = {}, planKnown = true } = options;
  const diagnoses = [];
  const notes = [];
  const plan = { usable: null, mode: null, problems: [] };
  const add = (cls, cause, job, fields) =>
    diagnoses.push({ class: cls, cause, job, ...fields, todo: todo(cause, config) });
  // From the jobs API alone, a job that isn't there may only have a name the workflow builds with
  // an expression, or be a reusable workflow's; one still running hasn't ended. Neither is known.
  const unseen = [];
  const unfinished = [];
  const unknown = (result) => !outputsKnown && (result === "missing" || UNFINISHED.has(result));
  const finish = () => {
    if (unseen.length > 0) {
      notes.push(
        `${unseen.join(", ")} aren't among the run's jobs as the jobs API names them (a name built with an expression, a reusable workflow's jobs, or a job that never started), so they aren't diagnosed: pass --needs for them`
      );
    }
    if (unfinished.length > 0) notes.push(`${unfinished.join(", ")} haven't finished, so they aren't diagnosed yet`);
    return { diagnoses, notes, plan };
  };

  if (!needs || typeof needs !== "object" || Array.isArray(needs)) {
    add("wiring", "no-results", null, { result: null, detail: "the job results (needs) are missing or not an object" });
    return { diagnoses, notes, plan };
  }
  const pullRequest = context.event === "pull_request";
  const isDraft = pullRequest && context.draft;

  /** A job that didn't end as it had to: its class from its result, refined by the jobs API. */
  const classify = (job, result, required, why) => {
    if (unknown(result)) {
      (result === "missing" ? unseen : unfinished).push(job);
      return;
    }
    const seen = api?.get(job);
    const timedOut = seen?.conclusions.includes("timed_out") === true;
    // A leg the jobs API shows timed out explains a saved cancellation too: the runner cancels a
    // job that hits its timeout-minutes.
    const step = stepOf(seen, timedOut ? "timed_out" : result === "cancelled" ? "cancelled" : null);
    const extraFields = step ? { step } : {};
    if (result === "missing") {
      add("wiring", "not-in-needs", job, { result, detail: `${job} isn't in the result job's needs${why}` });
    } else if (result === "cancelled" && !timedOut) {
      add("cancellation", "cancellation", job, { result, detail: `${job} was cancelled${why}`, ...extraFields });
    } else if (result === "skipped") {
      if (required === "fail-open" && resultOf(needs, config.planJob) === "success") {
        add("required-skipped", "rejected-plan", job, {
          result,
          detail: `${job} skipped as the plan said, but CI result rejected the plan, so it had to run${why}`,
        });
      } else if (required === "fail-open") {
        add("wiring", "no-fail-open", job, {
          result,
          detail: `${job} skipped although there was no usable plan, so it had to run${why}`,
        });
      } else {
        add("required-skipped", "required-skipped", job, { result, detail: `${job} skipped, but it had to run${why}` });
      }
    } else if (timedOut) {
      add("timeout", "timeout", job, { result, detail: `${job} timed out${why}`, ...extraFields });
    } else {
      const shown = result === "failure" ? "failed" : `ended ${result}, which never passes`;
      add("failure", "failure", job, { result, detail: `${job} ${shown}${why}`, ...extraFields });
    }
  };

  if (!config) {
    diagnoseWithoutConfig(needs, { add, classify, inventory, isDraft });
    notes.push("there is no trusted config, so the plan isn't classified");
    return finish();
  }

  const manual = config.manual && context.event === config.manual.event;
  const release = pullRequest && config.fullBranches.includes(context.baseRef);
  if (manual && config.manual.pinnedSha) {
    if (context.sha === undefined) {
      notes.push("the manual run's sha input wasn't given, so it isn't checked here");
    } else if (!PINNED_SHA.test(context.sha) || context.sha !== context.runSha) {
      // Never echo the input: it may not be a SHA.
      add("wiring", "pinned-sha", null, {
        result: null,
        detail: "the manual run's sha input isn't the full SHA of the commit the run started on",
      });
    }
  }

  const planJob = config.planJob;
  const planResult = resultOf(needs, planJob);
  let planned = null;
  const planUnknown = unknown(planResult);
  if (planUnknown) {
    notes.push(
      planResult === "missing"
        ? `the plan job ${planJob} isn't among the run's jobs as the jobs API names them, so the plan isn't classified`
        : `the plan job ${planJob} hasn't finished, so the plan isn't classified`
    );
  } else if (planResult === "missing") {
    // One diagnosis: the wiring is the cause, and its what-to-do line is the fix.
    plan.usable = false;
    plan.problems = [`${planJob} isn't in needs`];
    add("wiring", "not-in-needs", planJob, {
      result: planResult,
      detail: `the plan job ${planJob} isn't in the result job's needs, so there is no plan and every planned job had to run${config.exactPlan ? ", and exactPlan fails the run" : ""}`,
    });
  } else if (planResult !== "success") {
    plan.usable = false;
    plan.problems = [`${planJob} ended ${planResult}`];
    const seen = api?.get(planJob);
    const how = seen?.conclusions.includes("timed_out") ? "timed out" : `ended ${planResult}`;
    const planStep = stepOf(seen, seen?.conclusions.includes("timed_out") ? "timed_out" : null);
    add("unusable-plan", "plan-job", planJob, {
      result: planResult,
      detail: `the plan job ${planJob} ${how}, so every planned job had to run${config.exactPlan ? ", and exactPlan fails the run" : ""}`,
      problems: plan.problems,
      ...(planStep ? { step: planStep } : {}),
    });
  } else if (!planKnown) {
    // The caller says why in its own note.
  } else if (!outputsKnown) {
    notes.push(
      `the jobs API has no job outputs, so the plan of ${planJob} isn't classified: pass --needs with the run's toJSON(needs) for that`
    );
  } else {
    const problems = [...planProblems(config, needs[planJob].outputs, context), ...extra];
    if (problems.length > 0) {
      plan.usable = false;
      plan.problems = problems;
      add("unusable-plan", "plan-outputs", planJob, {
        result: planResult,
        detail: `the plan's outputs don't fit this run, so every planned job had to run${config.exactPlan ? ", and exactPlan fails the run" : ""}`,
        problems,
      });
    } else {
      planned = needs[planJob].outputs;
      plan.usable = true;
      plan.mode = planned.mode;
    }
  }
  // Without the outputs nothing is known about what the plan required: only results that never
  // pass are classified.
  const unknownPlan = planUnknown || ((!outputsKnown || !planKnown) && planResult === "success");

  // `plannedJob`: a job the plan selects, whose guard must run it when there is no usable plan.
  // `fromPlan`: whether the requirement depends on the plan's outputs (a manual run's doesn't).
  const check = (job, shouldRun, why = "", plannedJob = false, fromPlan = true) => {
    const result = resultOf(needs, job);
    if (fromPlan && unknownPlan && (result === "skipped" || result === "success")) return;
    const good = shouldRun ? result === "success" : result === "skipped" || result === "success";
    if (good) return;
    classify(job, result, plannedJob && !planned && shouldRun ? "fail-open" : "plan", why);
  };
  const mustSkip = (job, why, fromPlan = true, cause = "ran-deselected") => {
    const result = resultOf(needs, job);
    if (result === "skipped" || (fromPlan && unknownPlan && result === "success")) return;
    // Missing, cancelled (perhaps before it started) or not finished: not a job that ran.
    if (result === "missing" || result === "cancelled" || UNFINISHED.has(result)) {
      classify(job, result, "plan", ` (${why}, so it had to skip)`);
      return;
    }
    add("wiring", cause, job, { result, detail: `${job} ran (${result}), but it had to skip: ${why}` });
  };

  const markdown = planned?.mode === "markdown";
  for (const job of config.alwaysRun) {
    check(job, !markdown && !isDraft, " (always-run)");
  }
  for (const job of Object.keys(config.jobs)) {
    if (config.exactPlan && planned?.[job] === "false") {
      mustSkip(job, "deselected by the plan, under exactPlan");
    } else {
      check(job, planned ? planned[job] === "true" : !isDraft, "", true);
    }
  }
  const conflict = planned?.mode === "conflict";
  for (const job of config.release.jobs) {
    if (manual) {
      if (config.manual.jobs.includes(job)) {
        check(job, true, " (manual run)", false, false);
      } else {
        mustSkip(job, "a manual run runs only the release jobs in manual.jobs", false, "manual-ran");
      }
      continue;
    }
    check(job, release && !isDraft && !conflict, " (release job)");
  }
  const known = new Set(knownJobs(config));
  for (const job of Object.keys(needs)) {
    if (!known.has(job)) {
      const result = resultOf(needs, job);
      if (result !== "success") classify(job, result, "plan", " (not in the ci-kit config)");
    }
  }

  if (conflict) {
    add("conflict", "conflict", null, {
      result: null,
      detail: "the plan found a merge conflict with the base branch, so no job ran",
    });
  }
  if (isDraft) {
    const profile = draftProfile(config);
    const passed = profile.filter((job) => resultOf(needs, job) === "success").length;
    add("draft", "draft", null, {
      result: null,
      detail:
        profile.length === 0
          ? "the pull request is a draft"
          : `the pull request is a draft; its draft profile passed ${passed} of ${profile.length}`,
    });
  }
  return finish();
}

/** The diagnoses when there is no trusted config: every job in needs had to succeed. */
function diagnoseWithoutConfig(needs, { add, classify, inventory, isDraft }) {
  const jobs = Object.keys(needs);
  if (jobs.length === 0) {
    add("wiring", "no-results", null, { result: null, detail: "the result job needs no jobs, so nothing was checked" });
  }
  let conflict = false;
  for (const job of jobs) {
    const result = resultOf(needs, job);
    if (result !== "success") classify(job, result, "plan", " (no trusted config: every job in needs had to succeed)");
    const mode = needs[job]?.outputs?.mode;
    if (mode === "conflict") conflict = true;
  }
  for (const list of [inventory.trusted, inventory.declared]) {
    for (const job of (list?.jobs ?? []).filter((name) => !Object.hasOwn(needs, name))) {
      add("wiring", "inventory", job, {
        result: "missing",
        detail: `${list.where} lists ${job}, but it isn't in needs`,
      });
    }
  }
  if (!inventory.trusted && inventory.requireTrusted) {
    add("wiring", "no-inventory", null, {
      result: null,
      detail: `there is no trusted job inventory (${inventory.untrusted || "unknown"}), and bootstrap: require-inventory fails the run without one`,
    });
  }
  if (conflict && !isDraft) {
    add("conflict", "conflict", null, { result: null, detail: "a plan found a merge conflict with the base branch" });
  }
  if (isDraft || jobs.some((job) => needs[job]?.outputs?.mode === "draft")) {
    add("draft", "draft", null, { result: null, detail: "the pull request is a draft" });
  }
}

/**
 * The jobs API's answer per workflow job id: `{ conclusions, steps }`, one entry each per matrix
 * leg: its conclusion (its status while unfinished) and its first failed step's name, or null.
 * A job is matched by its display name: its `name:` in `workflowText`, or its id. A job the
 * workflow doesn't name is left out, with a note.
 *
 * @param {object[]} runJobs the jobs API's `jobs`
 * @param {string | null} workflowText the workflow, to map display names to ids
 * @returns {{ byJob: Map<string, { conclusions: string[], steps: (string | null)[] }>, notes: string[] }}
 */
export function jobsFromApi(runJobs, workflowText) {
  const byName = new Map();
  const notes = [];
  if (workflowText !== null) {
    try {
      for (const job of jobNames(workflowText)) {
        if (job.name !== null) byName.set(job.name, byName.has(job.name) ? null : job);
      }
    } catch {
      notes.push("the workflow can't be read, so the jobs API's jobs are matched by id only");
    }
  }
  const place = (name) => {
    const exact = byName.get(name);
    if (exact) return exact.id;
    const matrix = name.match(/^(.+) \(.+\)$/);
    const parent = matrix && byName.get(matrix[1]);
    if (parent?.matrix) return parent.id;
    return byName.size === 0 && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ? name : null;
  };
  const byJob = new Map();
  let unplaced = 0;
  let unplacedFailing = 0;
  for (const entry of Array.isArray(runJobs) ? runJobs : []) {
    const name = typeof entry?.name === "string" ? entry.name : "";
    const id = place(name);
    if (id === null) {
      unplaced++;
      // A finished job left out that didn't pass is evidence the diagnosis lacks.
      if (entry?.status === "completed" && !PASSING.has(entry?.conclusion)) unplacedFailing++;
      continue;
    }
    const conclusion =
      entry.status === "completed"
        ? /^[a-z_]{1,30}$/.test(entry.conclusion ?? "")
          ? entry.conclusion
          : "unknown"
        : /^[a-z_]{1,30}$/.test(entry.status ?? "")
          ? entry.status
          : "unknown";
    const failed = Array.isArray(entry.steps)
      ? entry.steps.find((step) => ["failure", "timed_out", "cancelled"].includes(step?.conclusion))
      : undefined;
    const seen = byJob.get(id) ?? { conclusions: [], steps: [] };
    seen.conclusions.push(conclusion);
    seen.steps.push(typeof failed?.name === "string" ? failed.name.slice(0, 200) : null);
    byJob.set(id, seen);
  }
  if (unplaced > 0) notes.push(`${unplaced} job(s) of the run don't match a job of the workflow and were left out`);
  return { byJob, notes, unplacedFailing };
}

/** `needs` as the jobs API answers it: one result per job id, as `needs` would report it. */
export function needsFromApi(byJob, resultJob) {
  const needs = {};
  for (const [id, { conclusions }] of byJob) {
    if (id === resultJob) continue;
    const results = conclusions.map((conclusion) => (conclusion === "timed_out" ? "failure" : conclusion));
    // A leg that ended without passing decides the job, even while another leg is unfinished.
    const ended = results.find((result) => result !== "success" && result !== "skipped" && !UNFINISHED.has(result));
    const pending = results.find((result) => UNFINISHED.has(result));
    needs[id] = {
      result: results.every((result) => result === results[0]) ? results[0] : (ended ?? pending ?? "success"),
    };
  }
  return needs;
}

// Token shapes that a log can carry. Each match is replaced whole by `***`, as the runner masks.
const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g, // GitHub fine-grained tokens
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, // Slack tokens
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // GitLab tokens
  /\bsk-[A-Za-z0-9_-]{20,}\b/g, // API secret keys of the sk- shape
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWTs
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // PEM keys
  /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, // authorization values
  /\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, // credentials in a URL
  // A keyword with any identifier prefix: GITHUB_TOKEN=, DB_PASSWORD:, npm's _authToken=. The
  // prefix is bounded, so a long run of name characters costs linear time.
  // A quoted value is masked through its closing quote (escapes included), or to the end of the
  // line when there is none, so a space inside it leaves nothing behind.
  /\b([A-Za-z0-9_.-]{0,64}?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*)(?:"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|[^\s"',;]{4,})/gi,
];

const ADD_MASK = /::add-mask::(.*)$/;

/** `::add-mask::` values as the runner reads them: the command's data, unescaped. */
const unescapeData = (text) => text.replace(/%0D/gi, "\r").replace(/%0A/gi, "\n").replace(/%25/g, "%");

/**
 * The secret values a log names with `::add-mask::`, longest first. Each value's lines count too,
 * split at CR, LF or CRLF as the runner splits them: a multi-line value is masked line by line.
 */
export function maskedValues(text) {
  const values = new Set();
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(ADD_MASK);
    if (!match) continue;
    const value = unescapeData(match[1]).trim();
    if (value === "") continue;
    values.add(value);
    for (const part of value.split(/\r\n|\r|\n/)) if (part.trim() !== "") values.add(part.trim());
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/**
 * `text` with every secret replaced by `***`: the `masks` (exact values, such as a log's
 * `::add-mask::` values), the value of every `::add-mask::` command, and every token pattern
 * above. Every one of them is found in the original text first, and the parts to hide are merged
 * where they overlap or touch before any is replaced: hiding one can't break up another, or keep a
 * pattern from matching, and leave part of a secret showing. Fails towards hiding: a false positive
 * costs a word of the excerpt, a miss a secret.
 */
export function redact(text, masks = []) {
  const source = String(text);
  return masked(source, secretSpans(source, masks));
}

/**
 * `shown` with every secret replaced by `***`, where either it or `original` holds one: `original`
 * is the same text before some characters were replaced one for one (so the two align character
 * by character), and a secret either form shows is hidden in `shown` (#128 review). A replacement
 * can join a split secret's pattern, and hiding the original's match first can take away the
 * keyword a pattern on the replaced text needs: collecting both before any is hidden keeps both.
 */
export function redactAligned(shown, original) {
  if (shown.length !== original.length) throw new Error("redactAligned needs texts of the same length");
  const hidden = secretSpans(shown);
  secretSpans(original).forEach((bit, i) => {
    if (bit) hidden[i] = 1;
  });
  return masked(shown, hidden);
}

/** The characters of `source` `redact` hides: one byte per UTF-16 unit, 1 to hide. */
function secretSpans(source, masks = []) {
  const hidden = new Uint8Array(source.length);
  const hide = (from, to) => hidden.fill(1, from, to);
  for (const value of masks) {
    if (value === "") continue;
    // Overlapping occurrences of one value: each character is marked once.
    let reach = 0;
    for (let at = source.indexOf(value); at !== -1; at = source.indexOf(value, at + 1)) {
      hide(Math.max(at, reach), at + value.length);
      reach = at + value.length;
    }
  }
  for (const match of source.matchAll(/::add-mask::([^\r\n]*)/g)) {
    hide(match.index + "::add-mask::".length, match.index + match[0].length);
  }
  for (const pattern of SECRET_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      // A captured prefix (a scheme, `Bearer`, `password=`) and the space after it stay, and so
      // does the `@` that ends credentials in a URL.
      let from = match.index + (match[1] ?? "").length;
      const to = match.index + match[0].length - (match[0].endsWith("@") ? 1 : 0);
      while (from < to && /\s/.test(source[from])) from++;
      hide(from, to);
    }
  }
  return hidden;
}

/** `source` with each run `hidden` marks replaced by one `***`. */
function masked(source, hidden) {
  let out = "";
  let start = 0;
  for (let i = hidden.indexOf(1); i !== -1; i = hidden.indexOf(1, start)) {
    out += `${source.slice(start, i)}***`;
    start = hidden.indexOf(0, i);
    if (start === -1) return out;
  }
  return out + source.slice(start);
}

const EXCERPT_LINES = 20;
const EXCERPT_WIDTH = 300;

/**
 * At most `max` lines of a job log, ending at its last error (`##[error]`, or the last line when
 * there is none), each redacted (`redact`, with the log's own `::add-mask::` values) and then
 * encoded as one plain line (src/encode.mjs `plainText`), cut at 300 characters.
 */
export function logExcerpt(text, max = EXCERPT_LINES) {
  const all = String(text);
  const masks = maskedValues(all);
  // Redact the whole log first, so a PEM key or a value spanning lines is caught before the cut.
  const lines = redact(all, masks).split(/\r?\n/);
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  let end = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes("##[error]")) {
      end = i + 1;
      break;
    }
  }
  return lines.slice(Math.max(0, end - max), end).map((line) => {
    const plain = printable(line);
    return plain.length > EXCERPT_WIDTH ? `${plain.slice(0, EXCERPT_WIDTH)}…` : plain;
  });
}

/**
 * The diagnoses as Markdown for the job summary: one list item per diagnosis, with its what-to-do
 * line. Every value goes through `markdownText`, so nothing from a job name or a problem renders.
 */
export function diagnosesMarkdown(result, markdownText) {
  if (result.diagnoses.length === 0 && result.notes.length === 0) return [];
  const lines = ["", "#### Diagnostics", ""];
  for (const item of result.diagnoses) {
    const where = item.job ? ` ${markdownText(item.job)}` : "";
    lines.push(`- **${item.class}**${where}: ${markdownText(item.detail)}`);
    for (const problem of item.problems ?? []) lines.push(`  - ${markdownText(problem)}`);
    if (item.step) lines.push(`  - failed step: ${markdownText(item.step)}`);
    lines.push(`  - What to do: ${markdownText(item.todo)}`);
  }
  for (const note of result.notes) lines.push(`- Note: ${markdownText(note)}`);
  return lines;
}

/**
 * The diagnostics' Markdown `lines` cut to fit in `bytes` of UTF-8 (each line with its newline):
 * whole lines, in order, then a note that the rest didn't fit. None at all when not even the
 * heading and that note fit.
 */
export function diagnosesWithin(lines, bytes) {
  const size = (line) => Buffer.byteLength(line, "utf8") + 1;
  const cut =
    "- Note: the rest of the diagnostics don't fit in the job summary: run `ci-kit diagnose` with the saved needs.";
  const total = lines.reduce((sum, line) => sum + size(line), 0);
  if (total <= bytes) return lines;
  const kept = [];
  let used = size(cut);
  for (const line of lines) {
    if (used + size(line) > bytes) break;
    kept.push(line);
    used += size(line);
  }
  // The blank line and heading (three lines) and at least one item, or nothing.
  return kept.length > 3 ? [...kept, cut] : [];
}

/** One plain line per diagnosis, for a terminal. */
export function diagnosesText(result) {
  const lines = [];
  for (const item of result.diagnoses) {
    lines.push(printable(`${item.class}${item.job ? ` ${item.job}` : ""}: ${item.detail}`));
    for (const problem of item.problems ?? []) lines.push(printable(`  problem: ${problem}`));
    if (item.step) lines.push(printable(`  failed step: ${item.step}`));
    lines.push(printable(`  what to do: ${item.todo}`));
  }
  for (const note of result.notes) lines.push(printable(`note: ${note}`));
  return lines;
}

export const DIAGNOSE_USAGE = usageText(
  "ci-kit diagnose [--needs <file>] [--run-id <id> [--attempt <n>]] [--repository <owner/name>] [--event <name>] [--branch <name>] [--draft|--ready] [[--label <name>]... | --no-labels] [--log <file>] [--root <dir>] [--config <path>] [--json]"
);

const RUN_ID = /^[1-9][0-9]{0,15}$/;
const EVENT = /^[a-z_]{1,40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_FILE = 16 * 1024 * 1024;

/** A file the user names, as text, at most 16 MiB: `{ text }` or `{ error }`. */
function readUserFile(cwd, path) {
  try {
    // Opened without blocking, where the platform has the flag: opening a named pipe with no
    // writer would otherwise wait forever. Then only a regular file is read.
    const fd = openSync(resolve(cwd, path), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return { error: `${path} isn't a regular file` };
      // The size first, so a huge file is refused before it is read; then the bytes read count.
      if (stat.size > MAX_FILE) return { error: `${path} is larger than 16 MiB` };
      // At most one byte past the limit is read, whatever the size said: a file that grows while
      // it is read is refused without reading it all.
      const chunks = [];
      let total = 0;
      const chunk = Buffer.alloc(64 * 1024);
      for (;;) {
        const read = readSync(fd, chunk, 0, Math.min(chunk.length, MAX_FILE + 1 - total), null);
        if (read === 0) break;
        chunks.push(Buffer.from(chunk.subarray(0, read)));
        total += read;
        if (total > MAX_FILE) return { error: `${path} is larger than 16 MiB` };
      }
      return { text: Buffer.concat(chunks, total).toString("utf8") };
    } finally {
      closeSync(fd);
    }
  } catch (problem) {
    return { error: `can't read ${path} (${problem.code ?? "error"})` };
  }
}

/**
 * `ci-kit diagnose`: the diagnoses of a run, from a saved `toJSON(needs)` (`--needs`), the jobs
 * API (`--run-id`, with `GITHUB_TOKEN` and `actions: read`), or both: the saved needs give the
 * plan's outputs, the API tells a timeout from a failure and names the failed step. The context
 * (event, base branch, draft, labels) comes from the options, else from the run and its pull
 * request. The config is the working tree's, as in `explain`. Read-only; the network only
 * through src/github.mjs. `--log <file>` adds a redacted excerpt of a job log saved locally;
 * without it no log is read.
 */
export async function runDiagnose({
  argv = [],
  root: cwd = process.cwd(),
  out = STDIO.out,
  err = STDIO.err,
  env = process.env,
  get,
} = {}) {
  const { options, error } = parseArgs(argv, {
    values: ["root", "config", "needs", "run-id", "attempt", "repository", "event", "branch", "log"],
    lists: ["label"],
    flags: ["json", "draft", "ready", "no-labels"],
  });
  const usage = (message) => {
    err(`ci-kit diagnose: ${printable(message)}`);
    err(DIAGNOSE_USAGE);
    return EXIT.usage;
  };
  if (error) return usage(error);
  if (options.needs === undefined && options["run-id"] === undefined) return usage("--needs or --run-id is required");
  if (options["run-id"] !== undefined && !RUN_ID.test(options["run-id"])) return usage("--run-id must be a run number");
  if (
    options.attempt !== undefined &&
    (options["run-id"] === undefined || !/^[1-9][0-9]{0,3}$/.test(options.attempt))
  ) {
    return usage("--attempt must be an attempt number, with --run-id");
  }
  if (options.event !== undefined && !EVENT.test(options.event)) return usage("--event must be an event name");
  if (options.branch !== undefined && !isPlainBranch(options.branch))
    return usage("--branch isn't a plain branch name");
  if (options.draft && options.ready) return usage("--draft and --ready can't both be given");
  if (options["no-labels"] && options.label !== undefined) return usage("--no-labels and --label can't both be given");
  const labels = options.label ?? [];
  if (labels.some((label) => label.length > 50 || /[\u0000-\u001f\u007f]/.test(label))) {
    return usage("--label must be a label name of at most 50 printable characters");
  }
  const repository = options.repository ?? env.GITHUB_REPOSITORY ?? "";
  if (options["run-id"] !== undefined && !REPOSITORY.test(repository)) {
    return usage("--run-id needs --repository <owner/name> (or GITHUB_REPOSITORY)");
  }
  let configPath;
  try {
    configPath = repositoryPath(options.config ?? DEFAULT_CONFIG_PATH);
  } catch {
    return usage("--config must be a plain path inside the repository");
  }
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const failWith = (code, message) => {
    if (options.json) {
      out(jsonText({ version: contractOf("diagnose"), ok: false, error: printable(message) }));
    } else {
      err(`ci-kit diagnose: ${printable(message)}`);
    }
    return code;
  };

  // Probed as loadConfig reads it (#106, P3): a link, a file that isn't regular or one over the
  // cap is an I/O refusal (4), not a missing config.
  try {
    readCheckoutFile(root, configPath, { maxBytes: MAX_CONFIG_BYTES });
  } catch (problem) {
    if (problem.code !== "ENOENT") {
      return failWith(EXIT.environment, `can't read ${configPath} (${problem.code ?? problem.message ?? "error"})`);
    }
  }
  let config;
  try {
    config = loadConfig(root, configPath);
  } catch (problem) {
    return failWith(EXIT.config, problem.message);
  }

  let needs = null;
  if (options.needs !== undefined) {
    const file = readUserFile(cwd, options.needs);
    if (file.error) return failWith(EXIT.environment, file.error);
    try {
      needs = JSON.parse(file.text);
    } catch {
      return failWith(EXIT.environment, `${options.needs} isn't JSON (save it with toJSON(needs))`);
    }
    if (!needs || typeof needs !== "object" || Array.isArray(needs)) {
      return failWith(EXIT.environment, `${options.needs} isn't a JSON object of job results`);
    }
  }
  let excerpt = null;
  if (options.log !== undefined) {
    const file = readUserFile(cwd, options.log);
    if (file.error) return failWith(EXIT.environment, file.error);
    excerpt = { file: options.log, lines: logExcerpt(file.text) };
  }

  const notes = [];
  const context = {
    event: options.event ?? "pull_request",
    baseRef: options.branch ?? "",
    draft: options.draft === true,
    labels,
  };
  let api = null;
  let unplacedFailing = 0;
  let runId = null;
  let headBranch = "";
  let running = false;
  let stale = false;
  if (options["run-id"] !== undefined) {
    runId = Number(options["run-id"]);
    const client = verifierApi({ repository, token: env.GITHUB_TOKEN ?? "", ...(get ? { get } : {}) });
    try {
      const run = await client.run(runId);
      const attempt = options.attempt === undefined ? null : Number(options.attempt);
      // The jobs of the attempt the run reports, not the latest: a re-run may start between the calls.
      const reported = Number.isSafeInteger(run?.run_attempt) && run.run_attempt > 0 ? run.run_attempt : null;
      // Saved needs from an earlier attempt can't be refined with the latest attempt's jobs, so
      // those aren't read at all: a jobs request that fails then can't stop the saved needs' diagnosis.
      if (needs !== null && attempt === null && (reported === null || reported > 1)) {
        stale = true;
        notes.push(
          reported === null
            ? `run ${runId} doesn't say its attempt, so the jobs API doesn't refine the saved needs: pass --attempt`
            : `run ${runId} has ${reported} attempts, and the saved needs don't say which: pass --attempt to use the jobs API`
        );
      }
      const which = attempt ?? reported;
      const jobs = stale ? null : which === null ? await client.jobs(runId) : await client.attemptJobs(runId, which);
      if (jobs !== null && !jobs.complete)
        notes.push("the run has more jobs than ci-kit reads; the rest aren't diagnosed");
      if (options.event === undefined && typeof run?.event === "string" && EVENT.test(run.event)) {
        context.event = run.event;
      }
      if (typeof run?.head_sha === "string" && /^[0-9a-f]{40,64}$/.test(run.head_sha)) context.runSha = run.head_sha;
      if (typeof run?.head_branch === "string") headBranch = run.head_branch;
      if (run?.status !== "completed") {
        running = true;
        notes.push(`run ${runId} hasn't completed: diagnose it again when it has`);
      }
      const pull = Array.isArray(run?.pull_requests) ? run.pull_requests[0] : undefined;
      // What the options already say about the pull request; the rest comes from the API.
      const draftGiven = options.draft === true || options.ready === true;
      const labelsGiven = options.label !== undefined || options["no-labels"] === true;
      const given = options.branch !== undefined && draftGiven && labelsGiven;
      if (context.event === "pull_request" && Number.isSafeInteger(pull?.number) && pull.number > 0 && !given) {
        let answer = null;
        try {
          answer = await client.pull(pull.number);
        } catch {
          const assumed = [
            ...(options.branch === undefined ? ["no base branch"] : []),
            ...(draftGiven ? [] : ["not a draft"]),
            ...(labelsGiven ? [] : ["no labels"]),
          ];
          notes.push(
            `the pull request can't be read (the token needs pull-requests: read), so this assumes ${assumed.join(", ")}: pass --branch, --draft or --ready, and --label or --no-labels`
          );
        }
        if (answer !== null) {
          if (options.branch === undefined && isPlainBranch(answer?.base?.ref ?? "")) context.baseRef = answer.base.ref;
          if (!draftGiven) context.draft = answer?.draft === true;
          if (!labelsGiven && Array.isArray(answer?.labels)) {
            context.labels = answer.labels.map((label) => label?.name).filter((name) => typeof name === "string");
          }
          notes.push("the pull request's draft state and labels are read now, not as they were when the run started");
        }
      } else if (context.event === "pull_request" && options.branch === undefined) {
        notes.push("the run names no pull request (a fork's?): pass --branch with its base branch");
      }
      if (jobs !== null) {
        let workflowText = null;
        try {
          workflowText = readCheckoutFile(root, workflowPath(config.workflow), { maxBytes: MAX_MANIFEST_BYTES });
          if (workflowText === null) throw new Error("absent");
        } catch {
          notes.push(`${config.workflow} can't be read, so the run's jobs are matched by id only`);
        }
        const mapped = jobsFromApi(jobs.items, workflowText);
        notes.push(...mapped.notes);
        api = mapped.byJob;
        unplacedFailing = mapped.unplacedFailing;
      }
    } catch (problem) {
      return failWith(EXIT.environment, `can't read run ${runId} from the API (${problem.message ?? "error"})`);
    }
  }
  const outputsKnown = needs !== null;
  if (needs === null) needs = needsFromApi(api, config.resultJob);
  let planKnown = true;
  if (context.event === "merge_group" && config.mergeQueue?.plan === "impact") {
    // CI result scopes a merge group only with the base's config and the event's own commits,
    // neither known here: assume both, so an impact plan reads as the judge read it.
    const queued = headBranch.match(/^gh-readonly-queue\/(.+)\/pr-[0-9]+-[0-9a-f]{40}$/);
    if (options.branch === undefined && queued && isPlainBranch(queued[1])) context.baseRef = queued[1];
    if (context.baseRef === "") {
      // Judged without its target branch, a valid impact plan would read as unusable.
      planKnown = false;
      notes.push(
        "the merge queue's target branch isn't known, so the plan and the verdict aren't worked out: pass --branch with it"
      );
    } else {
      const head = context.runSha ?? "unknown";
      context.runSha = head;
      context.configOrigin = "base";
      context.mergeGroup = { baseSha: "unknown", headSha: head, baseRef: context.baseRef };
      notes.push(
        "the merge group is checked as if CI result read the config from its base (config-source: base) and the event named its commits"
      );
    }
  }

  const result = diagnoseRun(config, needs, context, { api, outputsKnown, planKnown });
  // The verdict comes from the judge itself, only when the saved needs carry the plan's outputs. A
  // manual run with pinnedSha isn't judged here: its sha input isn't known locally.
  const pinned = config.manual?.pinnedSha && context.event === config.manual.event;
  const judgement = outputsKnown && planKnown && !pinned ? verifyResults(config, needs, context) : null;
  // The verdict as CI result reports it: its ok and lines (the plan's usability is for run evidence).
  const verdict = judgement && { ok: judgement.ok, lines: judgement.lines };
  const allNotes = [
    ...notes,
    ...result.notes,
    "the working tree's config is used: a run with config-source base or plan-evidence can differ",
  ];
  // From the jobs API alone, CI result's own job may have failed on what the API can't show (the
  // plan's outputs, plan evidence): that run failed, though nothing here says why.
  const judged = outputsKnown ? undefined : api?.get(config.resultJob)?.conclusions.find((c) => !PASSING.has(c));
  if (judged !== undefined && result.diagnoses.length === 0) {
    allNotes.push(
      `${config.resultJob} ended ${judged} in this attempt, and the jobs API doesn't show why (the plan's outputs or its evidence): pass --needs with the result job's toJSON(needs)`
    );
  }
  // Without a verdict, a job left out that didn't pass makes the diagnosis incomplete: it can't
  // read as a clean run (#134 review).
  if (!verdict && unplacedFailing > 0) {
    allNotes.push(
      `${unplacedFailing} job(s) that didn't pass couldn't be matched to a job of the workflow, so this diagnosis is incomplete: pass --needs with the result job's toJSON(needs)`
    );
  }
  const failing = verdict
    ? !verdict.ok
    : running || result.diagnoses.length > 0 || judged !== undefined || unplacedFailing > 0;
  const document = {
    version: contractOf("diagnose"),
    ok: !failing,
    config: configPath,
    source: { needs: options.needs ?? null, runId, repository: runId === null ? null : repository },
    context: { event: context.event, branch: context.baseRef, draft: context.draft, labels: context.labels },
    verdict,
    plan: result.plan,
    diagnoses: result.diagnoses,
    notes: allNotes,
    excerpt,
  };
  if (options.json) {
    out(jsonText(document));
    return failing ? EXIT.findings : EXIT.ok;
  }
  out(
    printable(
      `diagnose: ${context.event}${context.baseRef ? ` into ${context.baseRef}` : ""}${context.draft ? " (draft)" : ""}, ` +
        `${result.diagnoses.length} diagnosis(es)${verdict ? `, CI result ${verdict.ok ? "passes" : "fails"}` : ""}`
    )
  );
  for (const line of diagnosesText({ diagnoses: result.diagnoses, notes: allNotes })) out(line);
  if (excerpt) {
    out(printable(`log excerpt (${excerpt.file}, redacted):`));
    for (const line of excerpt.lines) out(`  ${line}`);
  }
  return failing ? EXIT.findings : EXIT.ok;
}
