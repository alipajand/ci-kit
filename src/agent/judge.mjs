/**
 * The judgement of one agent event (R15, "Revalidation before every mutation" and `agent check`
 * step 6), shared by `agent check` (src/agent/check.mjs) and pre-write revalidation
 * (src/agent/revalidate.mjs), so the write path and the audit reach the same decision.
 *
 * Pure apart from the injected `resolve` (the changed objects an evaluation names) and `evaluate`
 * (`authorize` with the current grants). Each result keeps the event and the evaluation it came
 * from, so revalidation can tell which pull request or branch a blocking decision is about.
 */

import { isPlainBranch } from "../github.mjs";
import { commitOf, objectsBetween, protectionOf } from "./context.mjs";
import { creationBaseline, evaluations, pullsAt } from "./replay.mjs";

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
 * `authorOf(pullNumber)` is a pull request's opener as a target fact. `kindOf(pullNumber)` is the
 * declared kind an evaluation of that pull request is bound to: null for the caller's own kind
 * (the one `evaluate` uses by default), else that pull request's declarations as `declaredKind`
 * gives them (`{ status, kind, reason }`). A `deny` declaration is a deny, one that isn't
 * `complete` is `unknown`, and a complete one is `evaluate`'s fifth argument (#126 review).
 *
 * The draft state of an opening is decided first: one that can't be established is `unknown`,
 * and a non-draft opening is a deny whoever's grant it is, before the actor, the kind or the
 * objects are looked at.
 */
export async function judgeEvent(event, { context, resolve, evaluate, actorOf, authorOf, kindOf = () => null }) {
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
    // replay establishes the opening's draft state from its draft history and is unknown
    // otherwise; anything but a boolean here is still unknown, never a deny or an allow. A
    // non-draft opening is an agent's deny whoever's grant it is, so it is decided before the
    // actor, the kind or the objects are (#126 review).
    if (evaluation.action === "pr.open-draft" && typeof evaluation.target.requestedDraft !== "boolean") {
      push({
        decision: "unknown",
        reason: "the pull request's draft state at its opening can't be established",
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
    if (actor === null) {
      push({
        decision: "unknown",
        reason: "the agent identity matches no single entry",
        withinCurrentGrant: null,
        authorization: null,
      });
      continue;
    }
    // The kind the decision is bound to: null for the caller's own, else the declarations of the
    // pull request it judges. A malformed one is a deny, as the caller's own is; one that wasn't
    // read is unknown (#126 review).
    const declared = kindOf(evaluation.pull);
    if (declared !== null && declared.status === "deny") {
      push({
        decision: "deny",
        reason: `pull request #${evaluation.pull}'s declared kind is denied: ${declared.reason}`,
        withinCurrentGrant: null,
        authorization: null,
      });
      continue;
    }
    if (declared !== null && declared.status !== "complete") {
      push({
        decision: "unknown",
        reason: `pull request #${evaluation.pull}'s declared kind isn't established: ${declared.reason}`,
        withinCurrentGrant: null,
        authorization: null,
      });
      continue;
    }
    const objects = await resolve(evaluation.objects);
    let target = evaluation.target;
    if (evaluation.action === "pr.update-draft") target = { ...target, author: authorOf(evaluation.pull) };
    const record = evaluate(evaluation.action, actor, target, objects, declared ?? undefined);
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

const NOT_ASSUMED = Object.freeze({
  status: "unknown",
  reason: "creation and opening baselines need assumption A1, which isn't established",
});

/**
 * The baseline evidence for creations and openings, one per base branch in `refs`: its protection,
 * every activity on it, its tip, and the repository's activity. Read only when assumption A1
 * holds, since without it no rule can use them. Returns `baselineFor(ref)`; a ref that wasn't
 * read is `unknown`.
 */
export async function readBaselines({ readers, repo, repository, refs, assumptions }) {
  if (assumptions?.gapFree !== true) return () => NOT_ASSUMED;
  const read = new Map();
  const repositoryActivity = await readers.activity.activity(repo);
  // A base whose name isn't plain isn't read by name: its baseline stays unread, so unknown.
  const wanted = [...new Set(refs)].filter((ref) => typeof ref === "string" && isPlainBranch(ref)).sort();
  for (const ref of wanted) {
    const [baseProtected, baseActivity, tip] = await Promise.all([
      protectionOf(readers.context, repository, ref),
      readers.activity.activity(repo, { ref: `refs/heads/${ref}` }),
      readers.activity.head(repo, ref),
    ]);
    read.set(ref, {
      status: "complete",
      evidence: { baseline: { protected: baseProtected, activity: baseActivity, tip: tip.sha }, repositoryActivity },
    });
  }
  return (ref) => read.get(ref) ?? { status: "unknown", reason: `no baseline was read for ${ref}` };
}

/**
 * A creation's baseline (`baselineOf` for `evaluations`): that of the base branch of the pull
 * requests open when it landed, which must agree, else the default branch (#113 review). A set of
 * open pull requests that can't be established, or bases that disagree, is `unknown`.
 */
export function creationBaselineOf({ pulls, intervalsOf, defaultRef, baselineFor }) {
  return (event) => {
    const open = pullsAt(pulls, intervalsOf, event.entry.time);
    if (open.status !== "complete") return { status: "unknown", reason: open.reason };
    const bases = new Set(open.numbers.map((n) => pulls.pulls.find((item) => item.number === n)?.base?.ref));
    if (bases.size > 1) return { status: "unknown", reason: "pull requests open at the creation have different bases" };
    const [ref] = bases.size === 1 ? [...bases] : [defaultRef];
    return typeof ref === "string" && ref !== ""
      ? baselineFor(ref)
      : { status: "unknown", reason: "the creation's base branch isn't known" };
  };
}

/**
 * A pull request's opener: the App it was opened through (`appOf(item)`: null for none, `{ appId }`
 * or `{ unknown }`) when that App is a current or former agent's or can't be classified, else its
 * author (#113 review: `performed_via_github_app` is an authenticated opener).
 */
export function openerOf(item, { classify, appOf }) {
  const app = appOf(item);
  if (app !== null) {
    const viaApp = classify({ via: "pull-request-app", ...(app ?? { unknown: "the App wasn't read" }) });
    if (["current-agent", "former-agent", "unknown"].includes(viaApp.role)) return viaApp;
  }
  return classify({ via: "pull-request-author", ...item.author });
}

/** The account an event's role was classified from: a push's actor, an opening's App or author. */
export function subjectOf(event, appOf) {
  if (event.kind !== "opening") return event.entry.actor;
  return event.role.via === "pull-request-app" ? appOf(event.pull) : event.pull.author;
}

/** Whether a pull request was opened as a draft, or `unknown` when its draft history wasn't read. */
export function openedAsDraftOf(histories) {
  return (item) => {
    const draft = histories.get(item.number)?.draft;
    return draft?.status === "complete" ? draft.opening === "draft" : "unknown";
  };
}

/**
 * Where an evaluation's objects come from, read: a push's own difference, or the difference from
 * the merge base with a trusted baseline tip (`mergeBase(a, b)`, GitHub's compare): a creation's
 * from its own baseline, an opening's from its base branch's (`baselineFor(ref)`). An empty
 * comparison is never authorization: it is `unknown`.
 */
export function resolver({ objectsFor, baselineFor, assumptions, mergeBase }) {
  return async (objects) => {
    if (objects.kind === "direct") return objectsFor(objects.before, objects.after);
    if (objects.kind === "none") return [];
    let tip = objects.tip;
    if (tip === undefined) {
      // An opening: the baseline of its own base branch.
      const baseline = baselineFor(objects.baseRef);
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
