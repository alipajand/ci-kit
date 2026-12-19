/**
 * R14's contribution contract, `ci-kit.contribution/v1` (docs/design/R14-ai-contribution-planning.md,
 * "Contract"), and the pure part of `ci-kit agent plan --check`: build a contract from fields
 * ci-kit derived, compare a submitted contract with a recomputed one, and record freshness, each
 * evidence document's levels, and the protected verifier's recomputation, each as its own result.
 *
 * Pure: no network, no clock, no file system. The command that wires it (a later stage) reads the
 * base, the grants, the policies and the API, and hands the results in.
 *
 * Field classes (schema/ci-kit.contribution.v1.json):
 * - derived, written by ci-kit from trusted inputs and recomputed by `--check`: `repository`,
 *   `base`, `ciKit`, `taxonomy`, `policies`, `agent.identity`, `capabilities`, `affected`,
 *   `verification.required`, `review.required`;
 * - declared, checked against the grant and the taxonomy and never lowering verification: `task`;
 * - asserted, trusted for nothing: `agent.attribution`, `plan`, `findings`, `drafts`,
 *   `verification.evidence[].claim`.
 * `digest` is the SHA-256 of the canonical JSON of the derived and declared fields. It is unkeyed:
 * it detects an edit to a contract ci-kit printed, and anyone can compute it for a contract they
 * wrote, so it authorizes nothing. Every command that acts on a contract decides through R15
 * again, for the token's identity against the trusted grants (`agent draft`, `agent publish`).
 */

import { canonicalJson, sha256 } from "./grants.mjs";
import { recomputationOf } from "../verify.mjs";
import { verifyRunEvidence } from "../run-evidence.mjs";

export const CONTRIBUTION_CONTRACT = "ci-kit.contribution/v1";

/** The bounds on asserted free text (R14, "`plan`"). */
export const PLAN_LIMITS = Object.freeze({ steps: 50, stepLength: 2000 });

/** The derived fields, as JSON pointers into the contract. */
export const DERIVED_FIELDS = Object.freeze([
  "/repository",
  "/base",
  "/ciKit",
  "/taxonomy",
  "/policies",
  "/agent/identity",
  "/capabilities",
  "/affected",
  "/exclusions",
  "/verification/required",
  // A contract carries no check's result: these are always what ci-kit writes (no evidence, the
  // recomputation not active, independent review required), and `--check` reports results in its
  // own document. Compared like every derived field, so a contract can't claim a result.
  "/verification/evidence",
  "/verification/recomputation",
  "/review/required",
  "/review/independent",
  "/review/ownerReview",
  "/review/policyChange",
]);
export const DECLARED_FIELDS = Object.freeze(["/task"]);

// C0, C1, DEL, and the bidirectional and invisible formatting characters a step can't hold.
// Every C0 control (tab and line feed too: a step is one line), C1, DEL, the soft hyphen, the
// line and paragraph separators, and the bidirectional, invisible and tag characters.
const FORBIDDEN =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u;

const at = (document, pointer) =>
  pointer
    .split("/")
    .slice(1)
    .reduce((value, key) => (value !== null && typeof value === "object" ? value[key] : undefined), document);

/** The value the digest covers: every derived and declared field, by pointer. */
function covered(document) {
  return Object.fromEntries(
    [...DERIVED_FIELDS, ...DECLARED_FIELDS].map((pointer) => [pointer, at(document, pointer) ?? null])
  );
}

/**
 * The contract's digest: SHA-256 of the canonical JSON of its derived and declared fields. No key:
 * it shows a field changed since the digest was computed, never who computed it.
 */
export const digestOf = (document) => sha256(new TextEncoder().encode(canonicalJson(covered(document))));

/**
 * Problems with the asserted plan: `[]` when it is within bounds. More than 50 steps, a step over
 * 2,000 characters, or a control or bidirectional character rejects it. The steps are never
 * parsed or read for a decision.
 */
export function planProblems(plan) {
  // The schema requires a plan: an omitted one is a problem, as an empty one ({ steps: [] }) isn't.
  if (plan === undefined) return ["the contract has no plan"];
  if (plan === null || typeof plan !== "object" || !Array.isArray(plan.steps))
    return ["the plan isn't an object with steps"];
  if (!["agent", "model", "person"].includes(plan.provenance))
    return ["the plan's provenance isn't agent, model or person"];
  const problems = [];
  if (plan.steps.length > PLAN_LIMITS.steps) problems.push(`more than ${PLAN_LIMITS.steps} steps`);
  plan.steps.forEach((step, index) => {
    if (typeof step !== "string") problems.push(`step ${index} isn't text`);
    // Characters are code points, as the schema's maxLength counts them.
    else if ([...step].length > PLAN_LIMITS.stepLength)
      problems.push(`step ${index} is over ${PLAN_LIMITS.stepLength} characters`);
    else if (FORBIDDEN.test(step)) problems.push(`step ${index} holds a control or bidirectional character`);
  });
  return problems;
}

/**
 * `verification.required` from src/agent/verification.mjs's pre-change answer: the selected jobs
 * by name, sorted, with the always-run jobs and the kind's floor.
 */
export function requiredOf(pre, floor) {
  return {
    mode: pre.mode,
    basis: pre.basis,
    jobs: Object.entries(pre.jobs)
      .filter(([, run]) => run === true)
      .map(([job]) => job)
      .sort(),
    alwaysRun: [...(pre.alwaysRun ?? [])].sort(),
    kindFloor: floor,
  };
}

/**
 * A contract from what ci-kit derived (`derived`: every derived field), the declared `task`, and
 * the asserted parts. The result is frozen, and carries its digest.
 */
export function buildContribution({
  derived,
  task,
  attribution = [],
  plan = { provenance: "agent", steps: [] },
  findings = [],
  drafts = [],
}) {
  const document = {
    version: CONTRIBUTION_CONTRACT,
    repository: derived.repository,
    base: derived.base,
    ciKit: derived.ciKit,
    taxonomy: derived.taxonomy,
    policies: derived.policies,
    agent: { identity: derived.identity, attribution },
    capabilities: derived.capabilities,
    task,
    affected: derived.affected,
    exclusions: derived.exclusions ?? [],
    verification: { required: derived.required, evidence: [], recomputation: "not-active" },
    review: {
      required: derived.review,
      independent: derived.independent ?? { required: true, excluded: ["author", "known-agents", "dispatcher"] },
      ownerReview: derived.ownerReview ?? null,
      policyChange: derived.policyChange === true,
    },
    plan,
    findings,
    drafts,
  };
  document.digest = digestOf(document);
  return deepFreeze(document);
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Where a submitted contract differs from the one ci-kit recomputed: the derived and declared
 * fields compared by canonical JSON, and the submitted digest checked against its own fields.
 * `[{ pointer, reason }]`; empty when consistent.
 */
export function differences(claim, recomputed) {
  const problems = [];
  if (claim?.version !== CONTRIBUTION_CONTRACT) {
    return [{ pointer: "/version", reason: `not ${CONTRIBUTION_CONTRACT}` }];
  }
  for (const pointer of [...DERIVED_FIELDS, ...DECLARED_FIELDS]) {
    const a = at(claim, pointer);
    const b = at(recomputed, pointer);
    if (a === undefined || canonicalJson(a) !== canonicalJson(b))
      problems.push({ pointer, reason: "differs from the recomputed value" });
  }
  if (claim.digest !== digestOf(claim))
    problems.push({ pointer: "/digest", reason: "isn't the digest of the contract's fields" });
  for (const problem of planProblems(claim.plan)) problems.push({ pointer: "/plan", reason: problem });
  return problems;
}

/**
 * Freshness: whether the contract's base is still the remote tip of its branch and its policy
 * digests still match (R14, "What `--check` proves"). `tip` is the base branch's tip read through
 * the API (`{ sha }`, or `{ unknown }` for a failed read); a local ref never counts. `policies` are
 * the current digests, or null when they couldn't be read. With a pull request, `pull` is its
 * current base ref and head, read through the API, and `head` the `--head` given. `binding`, when
 * given, is the default branch the grants were read from now (`ref`, null when it wasn't read) and
 * the repository's id: a contract for another branch or repository is stale, and one whose binding
 * wasn't read is unknown.
 * `{ freshness: "fresh" | "stale" | "unknown", reasons }`.
 */
export function freshnessOf(claim, { tip, policies, pull, head, binding }) {
  const stale = [];
  const unknown = [];
  if (binding !== undefined) {
    if (typeof binding?.ref !== "string") unknown.push("the default branch wasn't read");
    else if (binding.ref !== claim?.base?.ref) stale.push("the contract's base isn't the default branch now");
    if (!Number.isSafeInteger(binding?.repositoryId)) unknown.push("the repository's id wasn't read");
    else if (binding.repositoryId !== claim?.repository?.id) stale.push("the contract is for another repository id");
  }
  if (typeof tip?.sha !== "string")
    unknown.push(`the base branch's tip wasn't read${tip?.unknown ? ` (${tip.unknown})` : ""}`);
  else if (tip.sha !== claim?.base?.sha) stale.push("the base branch has moved past the contract's base");
  if (!Array.isArray(policies)) unknown.push("the current policy digests weren't read");
  else if (canonicalJson(policies) !== canonicalJson(claim?.policies ?? null))
    stale.push("a policy changed since the contract");
  if (pull !== undefined) {
    if (pull === null || typeof pull.baseRef !== "string" || typeof pull.head !== "string") {
      unknown.push("the pull request wasn't read");
    } else {
      if (pull.baseRef !== claim?.base?.ref) stale.push("the pull request was retargeted to another base");
      if (pull.head !== head) stale.push("--head isn't the pull request's current head");
    }
  }
  if (stale.length > 0) return { freshness: "stale", reasons: [...stale, ...unknown] };
  if (unknown.length > 0) return { freshness: "unknown", reasons: unknown };
  return { freshness: "fresh", reasons: [] };
}

/**
 * One evidence document's levels (R14, "Evidence levels"), each its own result, never inferred
 * from another:
 * - `consistency` (level 2): `ci-kit verify-evidence`'s offline check against what the reader
 *   expects, `pass` or `fail`;
 * - `execution` (level 3): the run the document names, as the API reports it (`observed`, from the
 *   caller), `observed`, `not-observed` or `unknown`;
 * - `provenance` (level 4): `unknown`, always: ci-kit verifies no authenticated binding of a
 *   document's bytes today, and consistency or an observed run never stand in for one.
 * Level 5 is never recorded against a document: the verifier doesn't bind submitted bytes.
 */
export function evidenceLevels(bytes, expected, { execution = "unknown" } = {}) {
  const checked = verifyRunEvidence(bytes, expected);
  return {
    contract: "ci-kit.evidence/v1",
    digest: sha256(bytes),
    consistency: checked.ok ? "pass" : "fail",
    execution: ["observed", "not-observed"].includes(execution) ? execution : "unknown",
    provenance: "unknown",
    problems: checked.problems.map((problem) => problem.message ?? String(problem)).slice(0, 20),
  };
}

/**
 * `verification.recomputation` (level 5, about the change): the protected verifier's result on the
 * head, from the head's check runs (`checkRuns`, as the API lists them, or null for a failed read).
 * Only check runs named `name` of the pinned App count; none at all is `not-active`; more than one,
 * or one that `recomputationOf` (src/verify.mjs, #112) can't bind to exactly `baseSha`, is
 * `unknown`. `{ result: "pass" | "fail" | "unknown" | "not-active", reason }`.
 */
export function recomputationFor(checkRuns, { baseSha, appId, name = "ci-kit verify" }) {
  if (!Array.isArray(checkRuns)) return { result: "unknown", reason: "the head's check runs weren't read" };
  const named = checkRuns.filter((run) => run?.name === name);
  if (named.length === 0) return { result: "not-active", reason: "no verifier check run on the head" };
  const pinned = named.filter((run) => run?.app?.id === appId);
  if (pinned.length === 0)
    return { result: "unknown", reason: "a check run of that name isn't the pinned verifier App's" };
  if (pinned.length > 1) return { result: "unknown", reason: "more than one verifier check run on the head" };
  return recomputationOf(pinned[0], { baseSha, appId });
}

/**
 * The verdict of `--check`: `{ ok, consistency, freshness, problems }`. It fails on any difference
 * in a derived or declared field, a scope or capability problem the caller found, freshness that
 * is `stale` or `unknown`, a verifier recomputation that is `fail` or `unknown` (`not-active` is
 * reported, not required), and an evidence result the caller requires that isn't established.
 */
export function checkVerdict({
  claim,
  recomputed,
  freshness,
  recomputation,
  evidence = [],
  require = {},
  problems = [],
}) {
  const found = [...problems];
  const differing = differences(claim, recomputed);
  for (const difference of differing) found.push(`${difference.pointer}: ${difference.reason}`);
  if (freshness.freshness !== "fresh")
    found.push(`freshness is ${freshness.freshness}: ${freshness.reasons.join("; ")}`);
  if (recomputation.result === "fail") found.push("the protected verifier failed the change");
  if (recomputation.result === "unknown")
    found.push(`the verifier's recomputation is unknown: ${recomputation.reason}`);
  if (require.consistency && !evidence.some((item) => item.consistency === "pass")) {
    found.push("no evidence document is consistent (level 2)");
  }
  if (require.execution && !evidence.some((item) => item.consistency === "pass" && item.execution === "observed")) {
    found.push("no evidence document's run was observed (level 3)");
  }
  if (require.provenance)
    found.push("evidence provenance (level 4) can't be established: no authenticated binding is verified");
  return {
    ok: found.length === 0,
    consistency: differing.length === 0 ? "consistent" : "inconsistent",
    freshness: freshness.freshness,
    problems: found,
  };
}
