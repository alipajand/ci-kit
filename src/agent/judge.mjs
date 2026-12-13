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

/** Whether a branch name is one the readers read by name (src/github.mjs `isPlainBranch`). */
export const plainBranch = (name) => isPlainBranch(name);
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
 * A deny the evaluator reached before its kind step (no grant, a capability not granted, a
 * never-grantable action), which no kind could change. Asked with no kind when the declarations
 * aren't established, it stands; anything else from that call doesn't (#126 review).
 */
export function kindFreeDeny(record) {
  return record.decision !== "allow" && record.reason !== "context-unknown" && record.step < 7;
}

/** The kind an agent's merge is evaluated with: none, since `pr.merge` is a hard deny no kind changes. */
const NO_KIND = Object.freeze({ status: "complete", kind: null, reason: null });

/**
 * Every decision for `event`, in the order `evaluations` gives them: `[{ decision, event,
 * evaluation }]`, where `decision` is the document's form (event, action, actor, decision, reason,
 * withinCurrentGrant, authorization, and `kindFrom` on a push's `branch.push-draft`).
 * `actorOf(event)` is the evaluator's actor or null; `authorOf(pullNumber)` is a pull request's
 * opener as a target fact, and `openerRoleOf(pullNumber)`, when given, its classified role: a
 * pull request whose opener couldn't be classified, or isn't listed, has every `pr.update-draft`
 * `unknown`, since whether this agent opened it isn't established (#126 review).
 * `kindOf(pullNumber)` is the declared kind an evaluation of that pull request is bound to: null
 * for the caller's own kind (the one `evaluate` uses by default), else that pull request's
 * declarations as `declaredKind` gives them (`{ status, kind, reason }`). A `deny` declaration is a
 * deny, one that isn't `complete` is `unknown`, and a complete one is `evaluate`'s fifth argument
 * (#126 review). `pushKindOf(event)`, when given, is a push's or a creation's kind for its
 * `branch.push-draft` (`pushKind` below). An agent's merge reads no kind.
 *
 * The draft state of an opening is decided first: one that can't be established is `unknown`,
 * and a non-draft opening is a deny whoever's grant it is, before the actor, the kind or the
 * objects are looked at, as is an agent's push to a pull request already marked ready. One event's evaluations name the same objects (a push's
 * `branch.push-draft` and each `pr.update-draft`), so they are resolved once per event, while each
 * evaluation is still its own evaluator call (#126 review).
 */
export async function judgeEvent(
  event,
  { context, resolve, evaluate, actorOf, authorOf, openerRoleOf, kindOf = () => null, pushKindOf }
) {
  const actor = actorOf(event);
  const where = event.kind === "opening" ? { pull: event.pull.number } : { entry: event.entry.id };
  const resolved = new Map();
  const objectsOf = (descriptor) => {
    const key = JSON.stringify(descriptor);
    if (!resolved.has(key)) resolved.set(key, resolve(descriptor));
    return resolved.get(key);
  };
  const pushKind =
    pushKindOf !== undefined && (event.kind === "push" || event.kind === "creation") ? pushKindOf(event) : null;
  const results = [];
  for (const evaluation of evaluations(event, context)) {
    const branchPush = pushKind !== null && evaluation.action === "branch.push-draft";
    const shown = {
      // A per-pull-request outcome names its pull request, whatever stops it (#126 review).
      event: {
        kind: event.kind,
        ...where,
        ...(where.pull === undefined && Number.isInteger(evaluation.pull) ? { pull: evaluation.pull } : {}),
      },
      action: evaluation.action ?? null,
      actor: { role: event.role.role, entry: event.role.entry ?? null },
      ...(branchPush ? { kindFrom: pushKind.from } : {}),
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
    // Likewise an agent's push to a pull request already marked ready: a deny whatever the grant
    // or the kind, so a declaration that changed between reads can't hide it. replay gives an
    // update only with its draft state at the push established (#126 review).
    if (evaluation.action === "pr.update-draft" && evaluation.target.draft === false) {
      push({
        decision: "deny",
        reason: `an agent pushed to pull request #${evaluation.pull} after it was marked ready`,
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
    // pull request it judges, or for a push to the branch those of the pull requests open on the
    // head when it landed. A malformed one is a deny, as the caller's own is; one that wasn't read
    // is unknown, never a deny (#126 review). pr.merge is a hard deny no kind changes, so no
    // declaration is read for it.
    const merge = evaluation.action === "pr.merge";
    const declared = merge ? null : branchPush ? pushKind.declared : kindOf(evaluation.pull);
    const whose = branchPush ? pushKind.pull : evaluation.pull;
    const which = Number.isSafeInteger(whose) ? `pull request #${whose}'s declared kind` : "the push's kind";
    if (declared !== null && declared.status === "deny") {
      push({
        decision: "deny",
        reason: `${which} is denied: ${declared.reason}`,
        withinCurrentGrant: null,
        authorization: null,
      });
      continue;
    }
    if (declared !== null && declared.status !== "complete") {
      // A deny the evaluator reaches before any kind (a former agent's no-grant) stands; the
      // kind-bound judgement is unknown, and no declaration is chosen (#126 review).
      const update = evaluation.action === "pr.update-draft";
      const opener = update && openerRoleOf !== undefined ? openerRoleOf(evaluation.pull) : undefined;
      if (!update || (opener !== null && opener?.role !== "unknown")) {
        const target = update ? { ...evaluation.target, author: authorOf(evaluation.pull) } : evaluation.target;
        const probe = evaluate(evaluation.action, actor, target, await objectsOf(evaluation.objects), NO_KIND);
        if (kindFreeDeny(probe)) {
          push({ ...decisionOf(probe), reason: probe.reason, authorization: probe });
          continue;
        }
      }
      push({
        decision: "unknown",
        reason: `${which} isn't established: ${declared.reason}`,
        withinCurrentGrant: null,
        authorization: null,
      });
      continue;
    }
    const objects = await objectsOf(evaluation.objects);
    let target = evaluation.target;
    if (evaluation.action === "pr.update-draft") {
      // Whether this agent opened the pull request: unknown for that pull request alone when its
      // opener couldn't be classified (#126 review).
      const opener = openerRoleOf === undefined ? undefined : openerRoleOf(evaluation.pull);
      if (opener === null || opener?.role === "unknown") {
        push({
          decision: "unknown",
          reason: `pull request #${evaluation.pull}'s opener couldn't be classified, so whether this agent opened it isn't established`,
          withinCurrentGrant: null,
          authorization: null,
        });
        continue;
      }
      target = { ...target, author: authorOf(evaluation.pull) };
    }
    const record = evaluate(evaluation.action, actor, target, objects, merge ? NO_KIND : (declared ?? undefined));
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
 * A push's or a creation's kind, for its `branch.push-draft` (#126 review): `pushKind(event)` is
 * `{ from, pull, declared }`. `declared` is the agreed declared kind of the pull requests open on
 * the head when it landed (`from: "open-pull-requests"`), from the open intervals replay uses:
 * pull requests that disagree, or one whose declarations weren't read or can't be placed, make it
 * `unknown`, and a malformed one is a `deny`, `pull` naming the pull request whose declaration
 * decided it. `kindOf(n)` gives each pull request's declarations (`declaredKind`'s form). A push
 * made while no pull request was open (before the first, or after one closed and before another
 * opened) takes `fallback` (`{ from, pull, declared }`): the audited pull
 * request's kind in the audit (`from: "audited-pull-request"`), the write's own in revalidation
 * (`from: "write"`), a conditional judgement its `from` names. `unsteadyOf(n)`, when given, says why
 * a pull request's declarations didn't hold across the reads that carried them, or null; any such
 * pull request open at the push makes it `unknown`.
 */
export function pushKind({ pulls, intervalsOf, kindOf, fallback, unsteadyOf = () => null }) {
  return (event) => {
    const from = "open-pull-requests";
    const open = pullsAt(pulls, intervalsOf, event.entry.time);
    if (open.status !== "complete") {
      const reason = `the pull requests open on the head when it landed can't be established: ${open.reason}`;
      return { from, pull: null, declared: { status: "unknown", kind: null, reason } };
    }
    if (open.numbers.length === 0) return fallback;
    // Declarations that didn't hold across the reads that carried them can't be combined into an
    // agreement (#126 review): `unsteadyOf(n)` says why, or null.
    const unsteady = open.numbers.map(unsteadyOf).find((reason) => reason !== null);
    if (unsteady !== undefined)
      return { from, pull: null, declared: { status: "unknown", kind: null, reason: unsteady } };
    const each = open.numbers.map((n) => ({ n, declared: kindOf(n) }));
    const decided =
      each.find((one) => one.declared.status === "deny") ?? each.find((one) => one.declared.status !== "complete");
    if (decided !== undefined) return { from, pull: decided.n, declared: decided.declared };
    const kinds = new Set(each.map((one) => one.declared.kind));
    if (kinds.size > 1) {
      const which = each.map((one) => `#${one.n}`).join(", ");
      const reason = `the pull requests open on the head when it landed (${which}) declare different kinds`;
      return { from, pull: null, declared: { status: "unknown", kind: null, reason } };
    }
    return { from, pull: null, declared: each[0].declared };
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
    // An App a grant links to without a confirmed mapping is an agent's opener too (#126 review).
    const grantLinked = viaApp.role === "agent-unmatched" && viaApp.grantLinked === true;
    if (["current-agent", "former-agent", "unknown"].includes(viaApp.role) || grantLinked) return viaApp;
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
