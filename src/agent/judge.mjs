/**
 * The judgement of one agent event (R15, "Revalidation before every mutation" and `agent check`
 * step 6), shared by `agent check` (src/agent/check.mjs) and pre-write revalidation
 * (src/agent/revalidate.mjs), so the write path and the audit reach the same decision.
 *
 * Pure apart from the injected `resolve` (the changed objects an evaluation names) and `evaluate`
 * (`authorize` with the current grants). Each result keeps the event and the evaluation it came
 * from, so revalidation can tell which pull request or branch a blocking decision is about.
 */

import { commitOf, objectsBetween, protectionOf } from "./context.mjs";
import { creationBaseline, evaluations } from "./replay.mjs";

/**
 * The audit's form of an evaluator record. A deny for a fact that couldn't be read
 * (`context-unknown`, after the hard denials) is `unknown`: the audit can't say the change was
 * outside the grant, only that it couldn't establish it. Both stop a write and exit 1.
 */
export function decisionOf(record) {
  if (record.decision === "allow") return { decision: "allow", withinCurrentGrant: true };
  if (record.reason === "context-unknown") return { decision: "unknown", withinCurrentGrant: null };
  return { decision: "deny", withinCurrentGrant: false };
}

/**
 * Every decision for `event`, in the order `evaluations` gives them: `[{ decision, event,
 * evaluation }]`, where `decision` is the document's form (event, action, actor, decision, reason,
 * withinCurrentGrant, authorization). `actorOf(event)` is the evaluator's actor or null;
 * `authorOf(pullNumber)` is a pull request's opener as a target fact.
 */
export async function judgeEvent(event, { context, resolve, evaluate, actorOf, authorOf }) {
  const actor = actorOf(event);
  const where = event.kind === "opening" ? { pull: event.pull.number } : { entry: event.entry.id };
  const results = [];
  for (const evaluation of evaluations(event, context)) {
    const shown = {
      event: { kind: event.kind, ...where },
      action: evaluation.action ?? null,
      actor: { role: event.role.role, entry: event.role.entry ?? null },
    };
    const push = (decision) => results.push({ decision: { ...shown, ...decision }, event, evaluation });
    if (evaluation.status === "unknown") {
      push({ decision: "unknown", reason: evaluation.reason, withinCurrentGrant: null, authorization: null });
      continue;
    }
    if (actor === null) {
      push({
        decision: "unknown",
        reason: "the agent identity matches no single entry",
        withinCurrentGrant: null,
        authorization: null,
      });
      continue;
    }
    if (evaluation.action === "pr.open-draft" && evaluation.target.requestedDraft !== true) {
      push({
        decision: "deny",
        reason: "an agent opened the pull request as a non-draft",
        withinCurrentGrant: false,
        authorization: null,
      });
      continue;
    }
    const objects = await resolve(evaluation.objects);
    let target = evaluation.target;
    if (evaluation.action === "pr.update-draft") target = { ...target, author: authorOf(evaluation.pull) };
    const record = evaluate(evaluation.action, actor, target, objects);
    push({ ...decisionOf(record), reason: record.reason ?? "allowed", authorization: record });
  }
  return results;
}

/**
 * The changed objects between two commits of the clone at `root`, with the base's config path
 * and result job: `(from, to) => objects | "unknown"`. A commit the clone doesn't hold, or a
 * config path that isn't known, is `unknown`.
 */
export function objectReader(root, { configPath, resultJob }) {
  return (from, to) => {
    const a = commitOf(root, from);
    const b = commitOf(root, to);
    if (!a || !b || configPath === undefined) return "unknown";
    const diff = objectsBetween(root, a, b, { configPath, resultJob });
    return diff.unknown ? "unknown" : diff.objects;
  };
}

/**
 * The baseline evidence for creations and openings: the base branch's protection, every activity
 * on it, its tip and the repository's activity. Read only when assumption A1 holds, since without
 * it no rule can use them.
 */
export async function readBaseline({ readers, repo, repository, baseRef, assumptions }) {
  if (assumptions?.gapFree !== true) {
    return { status: "unknown", reason: "creation and opening baselines need assumption A1, which isn't established" };
  }
  const [baseProtected, baseActivity, repositoryActivity, tip] = await Promise.all([
    protectionOf(readers.context, repository, baseRef),
    readers.activity.activity(repo, { ref: `refs/heads/${baseRef}` }),
    readers.activity.activity(repo),
    readers.activity.head(repo, baseRef),
  ]);
  return {
    status: "complete",
    evidence: { baseline: { protected: baseProtected, activity: baseActivity, tip: tip.sha }, repositoryActivity },
  };
}

/**
 * Where an evaluation's objects come from, read: a push's own difference, or the difference from
 * the merge base with a trusted baseline tip (`mergeBase(a, b)`, GitHub's compare). An empty
 * comparison is never authorization: it is `unknown`.
 */
export function resolver({ objectsFor, baseline, assumptions, mergeBase }) {
  return async (objects) => {
    if (objects.kind === "direct") return objectsFor(objects.before, objects.after);
    if (objects.kind === "none") return [];
    let tip = objects.tip;
    if (tip === undefined) {
      const at =
        baseline.status === "complete"
          ? creationBaseline({ creation: { time: objects.at }, ...baseline.evidence, assumptions })
          : baseline;
      if (at.status !== "complete") return "unknown";
      tip = at.tip;
    }
    const merged = await mergeBase(objects.head, tip);
    if (typeof merged?.sha !== "string") return "unknown";
    const found = objectsFor(merged.sha, objects.head);
    return Array.isArray(found) && found.length === 0 ? "unknown" : found;
  };
}
