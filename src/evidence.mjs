/**
 * Plan evidence: a canonical record of what the plan saw and decided, which the plan step emits
 * as its `evidence` output and the result judge checks against what it can see itself.
 *
 * What it proves, and what it doesn't:
 * - **Consistency** (`plan-evidence: verify`). The evidence must name this run, this workflow,
 *   this event, the commit under test, the pull request's base and head, the same ci-kit version
 *   and the same config, byte for byte, as the judge's; and its jobs must be the plan outputs.
 *   A stale plan, a plan from another run or commit, or a plan made from another config (the
 *   mixed-source case) then fails the check, and the judge treats the plan as unusable: every
 *   planned job must have succeeded.
 * - **Recomputation** (`plan-evidence: recompute`). The judge also runs the planner itself, with
 *   its own config and its own checkout, and the plan must select at least what it selects. That
 *   catches a plan step that was edited, replaced or fed other inputs.
 * - **Authenticity** (`plan-authenticity: api`, src/authenticity.mjs). The evidence names the step
 *   that wrote it (`producer`: the job, the run attempt, the step and the action, from the
 *   runner's environment). The judge holds that claim to what it can read itself: the workflow the
 *   run executed, whose plan job must do nothing but check out and plan (src/plan-job.mjs) and wire
 *   its `evidence` output from the plan step, and the run's jobs API, whose record of the plan
 *   job's latest attempt must be that attempt, with exactly those steps. Evidence that fails, or
 *   that it can't check, is unusable, and so is evidence that names no producer (a planner before
 *   1.7.0). With authenticity off, `producer` is optional: checked when present, not required.
 * - **Not proof that a trusted planner ran.** Inside a workflow the pull request can edit, the
 *   result step is as editable as the plan step, so a pull request that rewrites the judge can
 *   drop every check. That needs a verifier the pull request can't edit: a required workflow from
 *   a protected ref, code-owner review of `.github/`, or the protected verifier
 *   (docs/TRUST_MODEL.md).
 *
 * Run evidence (src/run-evidence.mjs, `ci-kit.evidence/v1`) is the judge's record of its verdict; it
 * reuses this canonical form and binds the verdict to this evidence's `config.digest`.
 *
 * Canonical form: JSON with object keys sorted at every level, no insignificant whitespace, no
 * non-finite numbers. The judge rejects evidence that isn't in canonical form, so one plan has one
 * serialization and one digest.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const EVIDENCE_VERSION = 1;

export const PLAN_EVIDENCE = ["off", "verify", "recompute"];

/** This ci-kit's version, as both the plan and the judge report it. */
export const CI_KIT_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const SHA = /^[0-9a-f]{40,64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ATTEMPT = /^[1-9][0-9]{0,8}$/;

/** JSON with sorted keys and no whitespace. Throws on values JSON can't hold faithfully. */
export function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("canonical JSON: a number must be finite");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  throw new Error(`canonical JSON: can't encode a ${typeof value}`);
}

/** `sha256:<hex>` of a string's UTF-8 bytes. */
export const digestOf = (text) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

/** The digest of a list of changed files, independent of their order; null when there is none. */
export function changesOf(changedFiles) {
  if (!Array.isArray(changedFiles)) {
    return null;
  }
  const sorted = [...new Set(changedFiles)].sort();
  return { count: sorted.length, digest: digestOf(canonicalJson(sorted)) };
}

/**
 * The run's identity, from the Actions environment. Every job of one run sees the same values,
 * so the judge can compare its own with the plan's.
 */
export function runIdentity(env = process.env) {
  return {
    repository: env.GITHUB_REPOSITORY ?? "",
    runId: env.GITHUB_RUN_ID ?? "",
    workflowRef: env.GITHUB_WORKFLOW_REF ?? "",
    workflowSha: env.GITHUB_WORKFLOW_SHA ?? "",
    sha: env.GITHUB_SHA ?? "",
  };
}

/**
 * Who wrote the evidence, as the runner tells the step that runs the plan action: its job id
 * (`GITHUB_JOB`), the run attempt (`GITHUB_RUN_ATTEMPT`), its step id (`GITHUB_ACTION`) and the
 * action's repository and ref (`GITHUB_ACTION_REPOSITORY`, `GITHUB_ACTION_REF`; empty for a local
 * action). A claim: the judge checks it against the run's workflow and jobs API
 * (src/authenticity.mjs). Every attempt of a job that runs again writes its own attempt here.
 * Additive and optional in the v1 evidence contract: every plan since 1.7.0 writes it, and a judge
 * reads evidence without it unless `plan-authenticity` is `api`.
 */
export function producerOf(env = process.env) {
  return {
    job: env.GITHUB_JOB ?? "",
    attempt: env.GITHUB_RUN_ATTEMPT ?? "",
    step: env.GITHUB_ACTION ?? "",
    action: env.GITHUB_ACTION_REPOSITORY ?? "",
    actionRef: env.GITHUB_ACTION_REF ?? "",
  };
}

/** The pull request's number and commits from the event payload, or null for other events. */
export function pullRequestOf(event, payload) {
  if (event !== "pull_request") {
    return null;
  }
  const pull = payload?.pull_request ?? {};
  return {
    number: Number.isSafeInteger(pull.number) ? pull.number : null,
    baseSha: typeof pull.base?.sha === "string" ? pull.base.sha : "",
    headSha: typeof pull.head?.sha === "string" ? pull.head.sha : "",
  };
}

/**
 * The evidence object for one plan.
 *
 * @param {{ plan: { mode: string, jobs: Record<string, boolean> }, source: { origin: string,
 *   path: string, sha: string, digest: string }, context: { event: string, baseRef: string,
 *   draft: boolean }, payload: object, env?: object, checkout: string, compared: { base: string,
 *   head: string } | null, changedFiles: string[] | null }} input
 */
export function buildEvidence({ plan, source, context, payload, env = process.env, checkout, compared, changedFiles }) {
  return {
    v: EVIDENCE_VERSION,
    ciKit: CI_KIT_VERSION,
    run: runIdentity(env),
    event: { name: context.event, baseRef: context.baseRef, draft: context.draft },
    pullRequest: pullRequestOf(context.event, payload),
    checkout,
    compared: compared && compared.base && compared.head ? { base: compared.base, head: compared.head } : null,
    changes: changesOf(changedFiles),
    config: { origin: source.origin, path: source.path, sha: source.sha, digest: source.digest },
    producer: producerOf(env),
    mode: plan.mode,
    jobs: Object.fromEntries(Object.entries(plan.jobs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
}

/** The `evidence` and `evidence-digest` outputs for an evidence object. */
export function evidenceOutputs(evidence) {
  const text = canonicalJson(evidence);
  return { evidence: text, "evidence-digest": digestOf(text) };
}

/**
 * Parses the plan's `evidence` output. Returns `{ evidence, digest }` or `{ problem }`: absent,
 * not JSON, not in canonical form, or not the shape this version writes.
 */
export function parseEvidence(text) {
  if (typeof text !== "string" || text === "") {
    return { problem: "no evidence output (expose `evidence` from the plan step as a plan job output)" };
  }
  let evidence;
  try {
    evidence = JSON.parse(text);
  } catch {
    return { problem: "the evidence isn't valid JSON" };
  }
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return { problem: "the evidence isn't a JSON object" };
  }
  let canonical;
  try {
    canonical = canonicalJson(evidence);
  } catch {
    return { problem: "the evidence can't be put in canonical form" };
  }
  if (canonical !== text) {
    return { problem: "the evidence isn't in canonical form" };
  }
  const shape = shapeProblem(evidence);
  if (shape) {
    return { problem: shape };
  }
  return { evidence, digest: digestOf(text) };
}

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";

/** The keys of the evidence's `producer`, every one a string. */
export const PRODUCER_KEYS = ["job", "attempt", "step", "action", "actionRef"];

/**
 * Whether parsed evidence names its producer. A planner before 1.7.0 writes none, and the v1
 * contract keeps `producer` optional; `plan-authenticity: api` requires one.
 */
export const hasProducer = (evidence) => isObject(evidence?.producer);

function shapeProblem(e) {
  if (e.v !== EVIDENCE_VERSION) {
    return `the evidence is version ${JSON.stringify(e.v ?? null)}, not ${EVIDENCE_VERSION}`;
  }
  if (!isString(e.ciKit) || !isObject(e.run) || !isObject(e.event) || !isObject(e.config) || !isObject(e.jobs)) {
    return "the evidence is missing ciKit, run, event, config or jobs";
  }
  for (const key of ["repository", "runId", "workflowRef", "workflowSha", "sha"]) {
    if (!isString(e.run[key])) {
      return `the evidence's run.${key} isn't a string`;
    }
  }
  if (!isString(e.event.name) || !isString(e.event.baseRef) || typeof e.event.draft !== "boolean") {
    return "the evidence's event is malformed";
  }
  if (e.pullRequest !== null && !isObject(e.pullRequest)) {
    return "the evidence's pullRequest is malformed";
  }
  if (!isString(e.checkout) || (e.compared !== null && !isObject(e.compared))) {
    return "the evidence's checkout or compared commits are malformed";
  }
  if (
    e.changes !== null &&
    (!isObject(e.changes) ||
      !Number.isSafeInteger(e.changes.count) ||
      !isString(e.changes.digest) ||
      !DIGEST.test(e.changes.digest))
  ) {
    return "the evidence's changes are malformed";
  }
  for (const key of ["origin", "path", "sha", "digest"]) {
    if (!isString(e.config[key])) {
      return `the evidence's config.${key} isn't a string`;
    }
  }
  // `producer` is additive (1.7.0): evidence from an earlier planner has none. When it is there,
  // it must be whole.
  if (Object.hasOwn(e, "producer")) {
    if (!isObject(e.producer)) {
      return "the evidence's producer is malformed";
    }
    for (const key of PRODUCER_KEYS) {
      if (!isString(e.producer[key])) {
        return `the evidence's producer.${key} isn't a string`;
      }
    }
  }
  if (!isString(e.mode) || Object.values(e.jobs).some((run) => typeof run !== "boolean")) {
    return "the evidence's mode or jobs are malformed";
  }
  return "";
}

/**
 * Where the evidence disagrees with what the judge sees itself. Each entry is one mismatch; an
 * empty list means the evidence is consistent with this run, this commit and this config.
 *
 * @param {object} evidence a parsed evidence object
 * @param {{ config: object, outputs: Record<string, string>, source: { origin: string,
 *   path: string, sha: string, digest: string }, context: { event: string, baseRef: string,
 *   draft: boolean }, payload: object, env?: object }} expected
 */
export function evidenceProblems(evidence, { config, outputs, source, context, payload, env = process.env }) {
  const problems = [];
  const differ = (what, found, wanted) => {
    if (found !== wanted) {
      problems.push(`${what} is ${JSON.stringify(found)}, not ${JSON.stringify(wanted)}`);
    }
  };
  differ("the planner's ci-kit version", evidence.ciKit, CI_KIT_VERSION);

  const run = runIdentity(env);
  for (const key of ["repository", "runId", "workflowRef", "workflowSha", "sha"]) {
    if (!run[key]) {
      problems.push(
        `the judge can't see its own ${key} (GITHUB_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()})`
      );
    } else {
      differ(`run.${key}`, evidence.run[key], run[key]);
    }
  }

  differ("the event", evidence.event.name, context.event);
  differ("the base ref", evidence.event.baseRef, context.baseRef);
  differ("draft", evidence.event.draft, context.draft);

  const pull = pullRequestOf(context.event, payload);
  if (pull === null) {
    if (evidence.pullRequest !== null) {
      problems.push("the evidence names a pull request on a run that isn't one");
    }
  } else if (evidence.pullRequest === null) {
    problems.push("the evidence names no pull request");
  } else {
    if (!SHA.test(pull.baseSha) || !SHA.test(pull.headSha)) {
      problems.push("the judge can't see the pull request's base and head commits");
    }
    differ("pullRequest.number", evidence.pullRequest.number, pull.number);
    differ("pullRequest.baseSha", evidence.pullRequest.baseSha, pull.baseSha);
    differ("pullRequest.headSha", evidence.pullRequest.headSha, pull.headSha);
  }

  // The commit the planner looked at: the run's commit (a pull request's merge commit), or on a
  // pull request its head, when the workflow checks the head out instead.
  const tested = [run.sha, ...(pull?.headSha ? [pull.headSha] : [])];
  if (!tested.includes(evidence.checkout)) {
    problems.push(`the plan looked at ${JSON.stringify(evidence.checkout)}, not the commit under test`);
  }
  if (evidence.compared && evidence.compared.head !== evidence.checkout) {
    problems.push("the plan compared a commit other than its checkout");
  }
  // A merge group is compared from the base commit GitHub built it on, and nothing else; a plan
  // that skips work on one must have compared it.
  if (context.event === "merge_group") {
    if (evidence.compared && evidence.compared.base !== context.mergeGroup?.baseSha) {
      problems.push("the plan compared the merge group from a commit other than its base");
    } else if (!evidence.compared && (outputs.mode === "impact" || outputs.mode === "markdown")) {
      problems.push(`the plan scoped the merge group (${outputs.mode}) without comparing it from its base`);
    }
  }

  differ("config.origin", evidence.config.origin, source.origin);
  differ("config.path", evidence.config.path, source.path);
  differ("config.sha", evidence.config.sha, source.sha);
  differ("config.digest", evidence.config.digest, source.digest);

  // When the evidence names its producer (1.7.0 and later), the plan job wrote it (its id is the
  // config's planJob), in this run's attempt or an earlier one: a re-run of failed jobs keeps the
  // outputs of a plan job that passed before, but no job of this attempt can read outputs of a
  // later one. Evidence without one (an earlier planner's) skips only these checks; every other
  // check above and below still applies, and `plan-authenticity: api` requires a producer.
  if (hasProducer(evidence)) {
    differ("producer.job", evidence.producer.job, config.planJob);
    const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
    if (!ATTEMPT.test(attempt)) {
      problems.push("the judge can't see its own run attempt (GITHUB_RUN_ATTEMPT)");
    } else if (!ATTEMPT.test(evidence.producer.attempt)) {
      problems.push(`producer.attempt is ${JSON.stringify(evidence.producer.attempt)}, not a run attempt`);
    } else if (Number(evidence.producer.attempt) > Number(attempt)) {
      problems.push(`the evidence is from attempt ${evidence.producer.attempt}, after this one (${attempt})`);
    }
  }

  differ("the evidence's mode", evidence.mode, outputs.mode);
  const jobIds = Object.keys(config.jobs).sort();
  const evidenceJobs = Object.keys(evidence.jobs).sort();
  if (canonicalJson(evidenceJobs) !== canonicalJson(jobIds)) {
    problems.push(`the evidence plans ${evidenceJobs.join(", ") || "no job"}, not ${jobIds.join(", ")}`);
  } else {
    for (const job of jobIds) {
      if (String(evidence.jobs[job]) !== outputs[job]) {
        problems.push(`the evidence says ${job}=${evidence.jobs[job]}, the output says ${outputs[job]}`);
      }
    }
  }
  return problems;
}

/**
 * Where a plan selects less than the trusted planner's own plan for the same change: a job it
 * skips that the recomputed plan runs, or a Markdown-only plan (which skips the always-run jobs)
 * that the recomputed plan doesn't agree with. Selecting more is fine: it only runs more.
 *
 * @param {{ mode: string, jobs: Record<string, boolean> }} recomputed
 * @param {Record<string, string>} outputs the plan job's outputs
 * @param {object} evidence the parsed evidence, for the changed-file digest
 */
export function coverageProblems(recomputed, outputs, evidence, recomputedChanges) {
  const problems = [];
  if (canonicalJson(evidence.changes) !== canonicalJson(recomputedChanges)) {
    problems.push(
      `the plan saw ${describeChanges(evidence.changes)}, the judge sees ${describeChanges(recomputedChanges)}`
    );
  }
  for (const [job, run] of Object.entries(recomputed.jobs)) {
    if (run && outputs[job] !== "true") {
      problems.push(`the plan skips ${job}, which the judge's own plan (${recomputed.mode}) runs`);
    }
  }
  if (outputs.mode === "markdown" && recomputed.mode !== "markdown") {
    problems.push(`the plan is Markdown-only, the judge's own plan is ${recomputed.mode}`);
  }
  return problems;
}

const describeChanges = (changes) =>
  changes
    ? `${changes.count} changed file${changes.count === 1 ? "" : "s"} (${changes.digest.slice(7, 19)})`
    : "no diff";
