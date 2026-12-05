/**
 * The result judge: whether a run's job results honour its plan. Meant to be the one required
 * check of a workflow ("CI result"), because a job skipped by its `if:` reports as passing and a
 * required check can't tell "not needed" from "didn't run".
 *
 * It fails unless:
 * - every always-run job succeeded (skipped is accepted under a usable `markdown` plan, and on a
 *   draft, which fails anyway);
 * - every job the plan selected succeeded, and every other planned job was skipped or succeeded;
 * - without a usable plan (the plan job didn't succeed, its outputs are malformed or contradict
 *   the event, or its evidence doesn't match the run), every planned job succeeded;
 * - when exactPlan is enabled, the plan is usable and each deselected planned job was skipped;
 * - the release jobs succeeded on a ready pull request into a full branch, and were skipped
 *   everywhere else; on a manual run the `manual.jobs` succeeded and the other release jobs were
 *   skipped;
 * - a manual run with `pinnedSha` names a full lowercase commit SHA that is the run's own commit;
 * - the pull request isn't a draft and has no merge conflict. A draft with a draft profile
 *   (`draft: { "jobs" }`) still fails: a line reports how the profile's jobs went;
 * - every job in `needs` that the configuration doesn't know succeeded.
 * Cancelled, missing and unknown results never pass.
 */

import { knownJobs } from "./config.mjs";
import { draftProfile, planProblems } from "./plan.mjs";

export const PINNED_SHA = /^[0-9a-f]{40}$/;

/**
 * @param {object} config normalised configuration
 * @param {Record<string, { result?: string, outputs?: Record<string, string> }>} needs
 *   `toJSON(needs)` of the result job
 * @param {{ event: string, baseRef: string, draft: boolean, sha?: string, runSha?: string }} context
 * @param {{ planProblems?: string[] }} [options] `planProblems`: problems found outside the
 *   outputs themselves (the plan evidence, `plan-evidence` in commands.mjs); any makes the plan
 *   unusable, as a malformed output does.
 * @returns {{ ok: boolean, lines: string[], plan: { usable: boolean, problems: string[] } }} `plan`
 *   says whether the verdict went by the plan's outputs (`usable`), and if not, why: the run
 *   evidence (src/run-evidence.mjs) records both.
 */
export function verifyResults(config, needs, context, { planProblems: extra = [] } = {}) {
  const lines = [];
  let ok = true;
  const pullRequest = context.event === "pull_request";
  const isDraft = pullRequest && context.draft;
  const manual = config.manual && context.event === config.manual.event;
  const release = pullRequest && config.fullBranches.includes(context.baseRef);

  if (!needs || typeof needs !== "object") {
    return {
      ok: false,
      lines: ["FAIL the job results (needs) are missing or not an object."],
      plan: { usable: false, problems: ["no job results"] },
    };
  }

  if (manual && config.manual.pinnedSha) {
    // Never echo the input unless it is a SHA: it would land in the log and the summary.
    if (!PINNED_SHA.test(context.sha ?? "")) {
      ok = false;
      lines.push("FAIL manual run: the sha input isn't a full 40-character lowercase commit SHA.");
    } else if (context.sha !== context.runSha) {
      ok = false;
      lines.push(
        `FAIL manual run: the sha input ${context.sha} isn't the commit the run started on, where its checks are reported.`
      );
    } else {
      lines.push(`Manual run on ${context.sha}.`);
    }
  }

  const planJob = needs[config.planJob];
  let planned = null;
  let unusable = [];
  if (planJob?.result !== "success") {
    unusable = [`the plan job's result is ${planJob?.result ?? "missing"}`];
    lines.push(`Plan (${config.planJob}): ${planJob?.result ?? "missing"}; every job had to run.`);
  } else {
    const problems = [...planProblems(config, planJob.outputs, context), ...extra];
    unusable = problems;
    if (problems.length > 0) {
      lines.push(`Plan: unusable (${problems.join("; ")}); every job had to run.`);
    } else {
      planned = planJob.outputs;
      lines.push(`Plan: ${planned.mode} (${planned.reason || "no reason given"}).`);
    }
  }

  if (!planned && config.exactPlan) {
    ok = false;
    lines.push("FAIL exactPlan requires a successful plan with usable outputs.");
  }

  const check = (job, shouldRun, why = "") => {
    const result = needs[job]?.result ?? "missing";
    const good = shouldRun ? result === "success" : result === "skipped" || result === "success";
    if (!good) {
      ok = false;
    }
    lines.push(`${good ? "ok  " : "FAIL"} ${job}: ${result} (${shouldRun ? "required" : "not needed"}${why})`);
  };
  const mustSkip = (job, why) => {
    const result = needs[job]?.result ?? "missing";
    const good = result === "skipped";
    if (!good) {
      ok = false;
    }
    lines.push(`${good ? "skip" : "FAIL"} ${job}: ${result} (${why})`);
  };

  const markdown = planned?.mode === "markdown";
  for (const job of config.alwaysRun) {
    // A draft fails below whatever ran, so an always-run job may skip itself on a draft.
    check(job, !markdown && !isDraft, markdown ? ", Markdown only" : "");
  }
  for (const job of Object.keys(config.jobs)) {
    if (config.exactPlan && planned?.[job] === "false") {
      mustSkip(job, "deselected by the plan");
    } else {
      check(job, planned ? planned[job] === "true" : !isDraft);
    }
  }
  const conflict = planned?.mode === "conflict";
  for (const job of config.release.jobs) {
    if (manual) {
      if (config.manual.jobs.includes(job)) {
        check(job, true, ", manual run");
      } else {
        mustSkip(job, "a manual run skips it");
      }
      continue;
    }
    check(job, release && !isDraft && !conflict);
  }

  const known = new Set(knownJobs(config));
  for (const job of Object.keys(needs)) {
    if (!known.has(job)) {
      check(job, true, ", not in the ci-kit config");
    }
  }

  if (conflict) {
    ok = false;
    lines.push("FAIL merge conflict: no job ran. Push the resolution, or re-run if the base cleared it.");
  }
  if (isDraft) {
    ok = false;
    const profile = draftProfile(config);
    if (profile.length === 0) {
      lines.push("FAIL draft: CI runs once the pull request is marked ready for review.");
    } else {
      // Early feedback only: whatever the profile's jobs did, a draft never passes.
      const results = profile.map((job) => `${job}: ${needs[job]?.result ?? "missing"}`);
      const passed = profile.filter((job) => needs[job]?.result === "success").length;
      lines.push(`Draft profile: ${passed} of ${profile.length} passed (${results.join(", ")}).`);
      lines.push("FAIL draft: normal CI planning resumes once the pull request is marked ready for review.");
    }
  }
  return { ok, lines, plan: { usable: planned !== null, problems: unusable } };
}

/**
 * The judge without a trusted config (`config-source: base` and the base has none yet, as on the
 * adoption pull request): every job in `needs` must have succeeded, and a draft fails. That
 * proves the listed jobs passed, not that the list is complete, since the same pull request
 * writes the workflow that lists them. Two inventories narrow the gap:
 * - `trusted`: the jobs the base's copy of this workflow made this same job need. Each must be in
 *   `needs` and have succeeded. Read from the base commit, so the pull request can't shorten it.
 * - `declared`: the jobs the pull request's own config names (self-declared). Each must be in
 *   `needs`, which catches a config and a workflow that disagree.
 * With no trusted inventory the verdict says so; `requireTrusted` then fails it.
 *
 * @param {Record<string, { result?: string }>} needs
 * @param {{ event: string, draft: boolean }} context
 * @param {string} why the line that explains why there is no trusted config
 * @param {{ trusted?: { where: string, jobs: string[] } | null, untrusted?: string,
 *   declared?: { where: string, jobs: string[] } | null, requireTrusted?: boolean }} [inventory]
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function verifyAllSucceeded(needs, context, why, inventory = {}) {
  const { trusted = null, untrusted = "", declared = null, requireTrusted = false } = inventory;
  if (!needs || typeof needs !== "object" || Array.isArray(needs)) {
    return { ok: false, lines: ["FAIL the job results (needs) are missing or not an object."] };
  }
  const lines = [why, "Every job in needs had to succeed."];
  let ok = true;
  const jobs = Object.keys(needs);
  if (jobs.length === 0) {
    ok = false;
    lines.push("FAIL no job results: the result job needs no jobs.");
  }
  for (const job of jobs) {
    const result = needs[job]?.result ?? "missing";
    if (result !== "success") {
      ok = false;
    }
    lines.push(`${result === "success" ? "ok  " : "FAIL"} ${job}: ${result} (required, no trusted config)`);
    // Whichever job planned, a draft or conflict plan fails, as it does with a config.
    const mode = needs[job]?.outputs?.mode;
    if (mode === "draft" || mode === "conflict") {
      ok = false;
      lines.push(`FAIL ${job} planned \`${mode}\`: the pull request can't merge as it is.`);
    }
  }
  if (trusted) {
    const missing = trusted.jobs.filter((job) => !Object.hasOwn(needs, job));
    lines.push(
      `Trusted job inventory: ${trusted.jobs.length} job${trusted.jobs.length === 1 ? "" : "s"} from ${trusted.where}.`
    );
    for (const job of missing) {
      ok = false;
      lines.push(`FAIL ${job}: missing (${trusted.where} needs it, this workflow doesn't)`);
    }
  } else {
    lines.push(
      `${requireTrusted ? "FAIL" : "NOTE"} no trusted job inventory (${untrusted || "unknown"}): only the jobs this workflow lists were checked.`
    );
    if (requireTrusted) {
      ok = false;
    }
  }
  if (declared) {
    for (const job of declared.jobs.filter((name) => !Object.hasOwn(needs, name))) {
      ok = false;
      lines.push(`FAIL ${job}: missing (${declared.where} names it, this workflow doesn't need it)`);
    }
  }
  if (context.event === "pull_request" && context.draft) {
    ok = false;
    lines.push("FAIL draft: CI runs once the pull request is marked ready for review.");
  }
  return { ok, lines };
}
