/**
 * `ci-kit agent check` (R15, "`ci-kit agent check`: an optional CI integration"; #113): an audit of
 * whether an agent-authored pull request stayed inside its grant. Optional, read-only, and not a
 * required check: it runs no pull request code, never runs on `pull_request_target`, and no
 * option names a grants source, an identity or a fact.
 *
 * Its eight steps:
 * 1. classify the pull request and every authenticated identity on it (src/agent/classify.mjs),
 *    with the grants file's trusted history (src/agent/history.mjs);
 * 2. read the grants from the trusted source (the pull request's base when that is the default
 *    branch, the default branch's tip otherwise);
 * 3. read every changed object between the current base and the head, in the clone;
 * 4. read the contribution kind from the body's `ci-kit-kind:` line and the `ci-kit/kind:` label,
 *    which must both be present, agree and name a known kind; each pull request's decisions use
 *    its own declarations, and a push to the branch the agreed kind of the pull requests open on
 *    the head when it landed (the audited one's, marked `kindFrom`, when none was);
 * 5. reconstruct the draft history (src/agent/replay.mjs), from a listing read before the
 *    timelines and again after them (defense in depth: a transition, or a pull request opened,
 *    after the first listing is after the snapshot, and leaves the audit `unknown`); the audited
 *    pull request must be in that listing;
 * 6. audit each agent event on the head branch: pushes over their own direct difference,
 *    creations against their trusted baseline, openings from their reconstructed head; an allow
 *    needs the branch name's whole history (W1, under assumption A1);
 * 7. authorize the cumulative change against the **current** base, and name it (`base.sha`); the
 *    grants must have been read at the default branch's tip, read once before any verdict, from a
 *    branch that is still the repository's default, or nothing is allowed from them and no deny
 *    claims `withinCurrentGrant`;
 * 8. audit the ready transitions.
 *
 * not-applicable (step 1) needs the same evidence an allow does: complete listings that include
 * the audited pull request, a second listing of the branch's pull requests, read after the
 * timelines and before any verdict, that agrees with the first, an activity listing caught up with
 * its head, W1, and grants read at the default branch's tip. With assumptions A1 and A2
 * unestablished, as in production, W1 is never complete, so a production audit ends `unknown` or
 * `deny`, never exit 0.
 *
 * Every decision is `authorize` (src/agent/authorize.mjs) with the current grants: it reports
 * whether a historical change falls within the current grant (`withinCurrentGrant`), never whether
 * it was authorized when it happened. Anything that can't be read or ordered is `unknown`.
 *
 * Step 7 reports its own check, against the base branch's tip when the audit runs. The verdict
 * against the base a push landed on is the write path's (revalidation's post-push confirmation),
 * which reports it; this audit doesn't preserve it, so after the base moves the two can differ: an
 * out-of-grant path that later lands on the base can make step 7 allow while step 6 still denies
 * the push that carried it.
 */

import { verifierImplementation } from "../implementation.mjs";
import { authorize, policyFromLoad } from "./authorize.mjs";
import { attributionOf, classifyIdentity, classifyPullRequest } from "./classify.mjs";
import { isPlainBranch } from "../github.mjs";
import { appMappingOf, baseOf, commitOf, objectsBetween, protectionOf, resultJobOf } from "./context.mjs";
import { loadGrantsHistory } from "./history.mjs";
import {
  UNESTABLISHED,
  agentEvents,
  creationBaseline,
  draftAt,
  draftHistory,
  evaluations,
  headCheck,
  nameWitness,
  openAt,
  openIntervals,
  pullsAt,
  readyTransitions,
} from "./replay.mjs";
import { isKnownKind } from "./taxonomy.mjs";

/** The timeline events step 8 judges, whose actors step 1 classifies. */
const DRAFT_TRANSITIONS = new Set(["ready_for_review", "convert_to_draft"]);

/** The roles a hard-denied timeline action counts for: an agent's, current or former. */
const AGENT_ACTOR_ROLES = new Set(["current-agent", "former-agent"]);
/**
 * Whether a hard-denied timeline action counts as an agent's: a current or former agent, or an
 * unmatched one a grant names (an App entry's bot whose mapping isn't confirmed, a shared id), but
 * not a Bot or App no grant names, such as a review bot (#126 review).
 */
const countsAsAgent = (role) =>
  AGENT_ACTOR_ROLES.has(role?.role) || (role?.role === "agent-unmatched" && role.grantLinked === true);
/** The roles whose ready transition is a deny, as replay's readyTransitions judges them. */
const READY_AGENT_ROLES = new Set(["current-agent", "former-agent", "agent-unmatched"]);

/**
 * The hard-denied capability a timeline event exercises, or null: an approving review is
 * `pr.approve`; a merge, enabling auto-merge and adding to a merge queue are `pr.merge` (#126
 * review). No grant enables either, so an agent's is a deny whatever its kind.
 */
export function hardDeniedAction(event) {
  if (event?.type === "reviewed") return String(event.state ?? "").toLowerCase() === "approved" ? "pr.approve" : null;
  if (event?.type === "merged" || event?.type === "auto_merge_enabled" || event?.type === "added_to_merge_queue")
    return "pr.merge";
  return null;
}

/**
 * The roles one timeline adds to step 1 (#113 review, finding B; #126 review): every draft
 * transition's actor, whoever it is, and the actor of each hard-denied action when it is an agent's
 * (current or former) or can't be classified. A review bot no grant names, or a person, reviewing
 * or merging doesn't classify the pull request: such bots are on many people's pull requests. A
 * relevant event without an actor, or an event ci-kit doesn't recognize, is an unknown role.
 */
function timelineRoles(timeline, classify, label) {
  const roles = [];
  // A timeline that wasn't read completely still keeps the events it validated: they classify the
  // pull request, while its incompleteness leaves the classification incomplete (#126 review).
  for (const event of Array.isArray(timeline?.events) ? timeline.events : []) {
    const transition = DRAFT_TRANSITIONS.has(event.type);
    const denied = hardDeniedAction(event) !== null;
    if (!transition && !denied) continue;
    if (event.actor === undefined) {
      roles.push(classify({ via: "timeline-actor", unknown: `${label}: a ${event.type} event without an actor` }));
      continue;
    }
    const role = classify({ via: "timeline-actor", ...event.actor });
    if (transition || countsAsAgent(role) || role.role === "unknown") roles.push(role);
  }
  for (const name of Array.isArray(timeline?.unrecognized) ? timeline.unrecognized : []) {
    roles.push(
      classify({
        via: "timeline-actor",
        unknown: `${label}: the actor of an unrecognized timeline event (${name}) isn't read`,
      })
    );
  }
  return roles;
}

export const CHECK_CONTRACT = "ci-kit.agent-check/v1";

/** The most pull requests one head branch may have before the audit is `unknown`. */
export const CHECK_LIMITS = Object.freeze({ pulls: 50 });

/** Every `ci-kit-kind:` declaration line, whatever follows it: each one counts (#126 review). */
const KIND_LINE = /^ci-kit-kind:(.*)$/gm;
/** One declaration's value: a single word, with spaces, tabs and a CRLF's carriage return around it. */
const KIND_VALUE = /^[ \t]*([^\s]+)[ \t\r]*$/;
const KIND_LABEL = "ci-kit/kind:";

/**
 * Step 4: the contribution kind, declared twice and validated independently: one `ci-kit-kind:`
 * line in the body and one `ci-kit/kind:` label, agreeing on a kind the taxonomy knows. Neither
 * authenticates anything or matches a grant. `{ status: "complete", kind }`, or `{ status: "deny",
 * reason }`, or `{ status: "unknown" }` when the body or labels weren't read.
 */
export function declaredKind(pull) {
  if (typeof pull?.body !== "string" || !Array.isArray(pull?.labels)) {
    return { status: "unknown", kind: null, reason: "the pull request's body or labels weren't read" };
  }
  // Count every declaration line first, an empty or multi-word one included, so a malformed
  // second declaration can't leave the other standing alone.
  const declared = [...pull.body.matchAll(KIND_LINE)].map((match) => match[1]);
  const labels = pull.labels
    .filter((label) => label.startsWith(KIND_LABEL))
    .map((label) => label.slice(KIND_LABEL.length));
  if (declared.length !== 1) {
    return {
      status: "deny",
      kind: null,
      reason: declared.length === 0 ? "no ci-kit-kind: line in the body" : "more than one ci-kit-kind: line",
    };
  }
  const value = KIND_VALUE.exec(declared[0]);
  if (value === null) {
    return { status: "deny", kind: null, reason: "the ci-kit-kind: line doesn't name a single kind" };
  }
  const lines = [value[1]];
  if (labels.length !== 1) {
    return {
      status: "deny",
      kind: null,
      reason: labels.length === 0 ? "no ci-kit/kind: label" : "more than one ci-kit/kind: label",
    };
  }
  if (lines[0] !== labels[0])
    return { status: "deny", kind: null, reason: "the body line and the label name different kinds" };
  if (!isKnownKind(lines[0]))
    return { status: "deny", kind: null, reason: "the declared kind isn't one the taxonomy knows" };
  return { status: "complete", kind: lines[0], reason: null };
}

/**
 * What one response declares, raw and parsed, as a comparable string: two responses read the same
 * declarations only when these agree. Parsing alone isn't enough: a bare `ci-kit-kind:` and
 * `ci-kit-kind: a b` give the same malformed result (#126 review). The kind labels are sorted, as
 * a label set has no order.
 */
export function declarationsOf(pull) {
  return JSON.stringify({
    parsed: declaredKind(pull),
    lines: typeof pull?.body === "string" ? [...pull.body.matchAll(KIND_LINE)].map((match) => match[0]) : null,
    labels: Array.isArray(pull?.labels) ? pull.labels.filter((label) => label.startsWith(KIND_LABEL)).sort() : null,
  });
}

/**
 * The evaluator's actor for a classified identity, or null when none can be given (an unmatched
 * or unknown identity: its decisions are `unknown`). A current agent is its entry's identity; a
 * former agent is its own account, which matches no grant, so it is denied `no-grant`.
 */
export function evaluatorActor(role, subject, current) {
  const via = role?.via;
  if (role?.role === "current-agent") {
    const entry = current?.agents?.find((agent) => agent.id === role.entry);
    if (!entry) return null;
    const { identity } = entry;
    return identity.type === "user"
      ? { type: "user", id: identity.userId, authenticatedBy: via }
      : {
          type: "app",
          appId: identity.appId,
          appSlug: identity.appSlug,
          botUserId: identity.botUserId,
          mapping: "verified",
          authenticatedBy: via,
        };
  }
  if (role?.role === "former-agent") {
    // A former App stays an App: its id is never read as a user's, which a current user entry
    // could share (#113 review).
    if (via === "pull-request-app") {
      const appId = subject?.appId;
      return Number.isSafeInteger(appId) && appId > 0
        ? { type: "app", appId, appSlug: null, botUserId: null, mapping: "unverified", authenticatedBy: via }
        : null;
    }
    const id = subject?.id;
    return Number.isSafeInteger(id) && id > 0 ? { type: "user", id, authenticatedBy: via } : null;
  }
  return null;
}

/**
 * The evaluator's form of a pull request's opener, for `pr.update-draft`'s target: `"unknown"`
 * when the opener couldn't be classified, never its author in its place (#126 review).
 */
export function authorFact(pull, role, current, app = pull.app) {
  if (role?.role === "unknown") return "unknown";
  // An opener through an App is that App, never its author in its place: a former App's id stays an
  // App's, and an App that can't be represented is unknown (#126 review).
  if (role?.via === "pull-request-app") {
    const viaApp = evaluatorActor(role, app, current);
    return viaApp?.type === "app" ? { type: "app", appId: viaApp.appId, botUserId: viaApp.botUserId } : "unknown";
  }
  const actor = evaluatorActor(role, pull.author, current);
  if (actor?.type === "app") return { type: "app", appId: actor.appId, botUserId: actor.botUserId };
  if (pull.author?.type === "User" && Number.isSafeInteger(pull.author.id)) return { type: "user", id: pull.author.id };
  return "unknown";
}

/**
 * The audit's form of an evaluator record. A deny for a fact that couldn't be read
 * (`context-unknown`, after the hard denials) is `unknown`: the audit can't say the change was
 * outside the grant, only that it couldn't establish it. Both exit 1.
 */
/**
 * A deny the evaluator reached before its kind step (no grant, a capability not granted, a
 * never-grantable action), which no kind could change. Asked with no kind when the declarations
 * aren't established, it stands; anything else from that call doesn't (#126 review).
 */
export function kindFreeDeny(record) {
  return record.decision !== "allow" && record.reason !== "context-unknown" && record.step < 7;
}

export function decisionOf(record) {
  if (record.decision === "allow") return { decision: "allow", withinCurrentGrant: true };
  if (record.reason === "context-unknown") return { decision: "unknown", withinCurrentGrant: null };
  return { decision: "deny", withinCurrentGrant: false };
}

/** The verdict over every decision: any deny is a deny, else any unknown is unknown, else allow. */
export function verdictOf(decisions) {
  if (decisions.some((item) => item.decision === "deny")) return "deny";
  if (decisions.some((item) => item.decision === "unknown")) return "unknown";
  return "allow";
}

/**
 * Runs the audit for pull request `number` of `repository` (owner/name). `readers` holds
 * `grants` (`apiGrantsReader`), `context` (`apiContextReader`) and `activity`
 * (`apiActivityReader`); `root` is the clone the changed objects are read in. `assumptions` are
 * the retention assumptions, `UNESTABLISHED` in production: no option sets them.
 *
 * Returns `{ exit, document }`. Never throws for a failed read.
 */
export async function agentCheck({
  repository,
  number,
  root,
  readers,
  env = {},
  assumptions = UNESTABLISHED,
  loadGrants,
}) {
  const notes = [];
  const decisions = [];
  const unknownDecision = (step, reason, extra = {}) =>
    decisions.push({ step, decision: "unknown", reason, withinCurrentGrant: null, authorization: null, ...extra });
  const document = (fields) => ({
    version: CHECK_CONTRACT,
    command: "check",
    repository: { name: repository, id: repo?.id ?? null },
    pullRequest: { number },
    assumptions: { gapFree: assumptions.gapFree === true, ageUniform: assumptions.ageUniform === true },
    notes,
    ...fields,
  });
  let repo = null;

  // Step 2 first: the grants decide everything else, and the repository's id comes with them.
  const loaded = await loadGrants({ repository, trust: { kind: "pull-request", number }, reader: readers.grants });
  const grants = {
    status: loaded.status,
    reason: loaded.reason ?? null,
    digest: loaded.digest ?? null,
    source: loaded.source ? { commit: loaded.source.commit ?? null, via: loaded.source.via ?? null } : null,
  };
  if (loaded.status === "invalid" || loaded.status === "unreadable") {
    for (const problem of (loaded.problems ?? []).slice(0, 20))
      notes.push(`grants ${problem.pointer || "/"}: ${problem.message}`);
    return {
      exit: loaded.status === "invalid" ? 3 : 4,
      document: document({ ok: false, verdict: "unknown", grants, decisions: [] }),
    };
  }
  const governed = loaded.source?.redirectedFrom ?? loaded.source;
  repo = { name: repository, id: governed?.repository?.id };
  const current = loaded.policy;

  // Step 1: the identities, the history, and the classification.
  const history = await loadGrantsHistory({ load: loaded, reader: readers.grants });
  const mappings = new Map();
  for (const agent of current.agents) {
    if (agent.identity.type === "app")
      mappings.set(agent.identity.appSlug, await appMappingOf(readers.context, agent.identity));
  }
  const classify = (subject) => classifyIdentity(subject, { current, history, mappings });
  const read = await readers.activity.pullRequest(repo, number);
  // A validated detail whose App couldn't be read beside it is still the pull request: its App is
  // unknown, so its opener and author are never taken for the person's and the classification stays
  // incomplete, while decisions that don't rest on the opener (an agent's approval) still stand
  // (#126 review).
  if (read.status !== "complete" && read.detail === undefined) {
    notes.push(`the pull request: ${read.reason}`);
    return {
      exit: 1,
      document: document({ ok: false, verdict: "unknown", grants, history: historyOf(history), decisions: [] }),
    };
  }
  if (read.status !== "complete") notes.push(`the App the pull request was opened through: ${read.reason}`);
  const pull =
    read.status === "complete"
      ? read.pull
      : {
          ...read.detail,
          app: { unknown: `the App the pull request was opened through wasn't read (${read.reason})` },
        };
  const branch = pull.head.ref;
  const sameRepository = pull.sameRepository === true;
  // A head or base branch whose name isn't plain is never read by name: the readers refuse one, so
  // every read that needs it is unknown, with the reason (#126 review).
  const notPlain = (which) => `the ${which} branch's name isn't a plain branch name, so it isn't read`;
  const headUnread = !sameRepository
    ? "the head branch is in another repository"
    : !isPlainBranch(branch)
      ? notPlain("head")
      : null;
  const baseUnread = isPlainBranch(pull.base.ref) ? null : notPlain("base");
  // The branch's pull requests are listed before any timeline is read, and again after every one
  // (step 5), so a draft transition between the reads can't go unseen (#126 review).
  const [activity, pulls, commits] = await Promise.all([
    headUnread === null
      ? readers.activity.activity(repo, { ref: `refs/heads/${branch}` })
      : { status: "unknown", reason: headUnread },
    headUnread === null ? readers.activity.pullsForHead(repo, branch) : { status: "unknown", reason: headUnread },
    readers.activity.pullCommits(repo, number),
  ]);
  const ownTimeline = await readers.activity.timeline(repo, number);
  // The branch's head, after its activity: whether the listing has caught up with it decides
  // not-applicable (#126 review) as it decides step 6.
  const head = headUnread === null ? await readers.activity.head(repo, branch) : { unknown: headUnread };
  const consistent = headCheck(activity, head);
  const caughtUp =
    consistent.status !== "complete"
      ? consistent.reason
      : consistent.head !== pull.head.sha
        ? "the branch's head isn't the pull request's head"
        : null;
  const roles = [classify({ via: "pull-request-author", ...pull.author })];
  if (pull.app !== null) roles.push(classify({ via: "pull-request-app", ...pull.app }));
  for (const commit of commits.commits ?? []) {
    roles.push(
      classify({ via: "commit-author", ...commit.author }),
      classify({ via: "commit-committer", ...commit.committer })
    );
  }
  for (const entry of activity.entries ?? []) roles.push(classify({ via: "activity-actor", ...entry.actor }));
  // The actors of the timeline's draft transitions: whoever marked it ready or converted it to a
  // draft. An agent that acts only there is still on the pull request, so step 8 must judge it
  // (#113 review, finding B). So is an agent that approves or merges it, or enables auto-merge or
  // adds it to a merge queue: those are hard-denied (#126 review). A person's or an unnamed review
  // bot's review, and closes and reopens, don't classify it: such bots are on many people's pull
  // requests. An event ci-kit doesn't recognize may be an agent's transition, and its actor isn't
  // read, so it leaves the classification unknown. The other pull requests on the branch add their
  // timelines' roles once those are read, below.
  roles.push(...timelineRoles(ownTimeline, classify, "the pull request's timeline"));
  const slugs = history.identities.filter((identity) => identity.type === "app").map((identity) => identity.appSlug);
  const attribution = attributionOf({
    messages: commits.status === "complete" ? commits.commits.map((commit) => commit.message) : null,
    labels: pull.labels,
    body: pull.body,
    slugs,
  });
  let classification = classifyPullRequest({
    roles,
    // The branch's pull requests too: one a fork may hold, unlisted, can't leave it not-applicable
    // (#126 review).
    complete:
      activity.status === "complete" &&
      pulls.status === "complete" &&
      commits.status === "complete" &&
      ownTimeline.status === "complete",
    history,
    attribution,
  });
  for (const [what, answer] of [
    ["the head ref's activity", activity],
    ["the head branch's pull requests", pulls],
    ["the pull request's commits", commits],
    ["the pull request's timeline", ownTimeline],
  ]) {
    if (answer.status !== "complete") notes.push(`${what}: ${answer.reason}`);
  }
  if (history.status !== "complete") notes.push(`the grants file's history: ${history.reason}`);
  const summary = {
    grants,
    history: historyOf(history),
    classification: { ...classification, attribution: { claimed: attribution.claimed, claims: attribution.claims } },
  };
  // The tips the grants are checked against, read once, before any verdict: the base's, which step
  // 7 names, and the default branch's. The grants every decision used, and the history the
  // classification used, must be the default branch's tip, read here: for a pull request into the
  // default branch, the base step 7 names. The loader read them at that pull request's base commit,
  // which GitHub doesn't move with the branch, and for one into another branch at the default
  // branch's tip, read again here. A newer tip may have revoked what they grant, or named an agent
  // a person's account now stands for, so then nothing is allowed from them and nothing is
  // not-applicable (#126 review).
  const baseTip = baseUnread === null ? await readers.activity.head(repo, pull.base.ref) : { unknown: baseUnread };
  const defaultTip =
    governed?.ref === pull.base.ref
      ? baseTip
      : isPlainBranch(governed?.ref ?? "")
        ? await readers.activity.head(repo, governed.ref)
        : { unknown: "the default branch isn't known" };
  // The repository's default branch now, read after its tip: a branch the grants were loaded from
  // that is no longer the default can keep its commit, so an unchanged tip alone doesn't show the
  // grants are the current default branch's (#126 review). One read; the tip isn't read again.
  const defaultNow = await currentDefaultBranch(readers.grants, repository);
  const stale =
    typeof defaultTip.sha !== "string"
      ? `the default branch's tip wasn't read${defaultTip.unknown ? ` (${defaultTip.unknown})` : ""}, so the grants can't be shown to be its`
      : defaultNow.unknown
        ? `the repository's current default branch wasn't read (${defaultNow.unknown}), so the grants can't be shown to be its`
        : defaultNow.name !== governed?.ref
          ? `the grants were read from ${governed?.ref ?? "a branch not known"}, which is no longer the repository's default branch (${defaultNow.name})`
          : defaultTip.sha === governed?.commit
            ? null
            : typeof governed?.commit === "string"
              ? `the grants were read at ${governed.commit}, not at the default branch's tip ${defaultTip.sha}, which may have changed them`
              : `the commit the grants were read at isn't known, so they can't be shown to be the default branch's tip ${defaultTip.sha}`;
  // W1, the branch name's whole history, under assumption A1: a listing that ends at the head can
  // still miss an earlier push behind an interior gap. Both allow and not-applicable need it
  // (#126 review).
  const coverage = nameWitness({ activity, head, pulls, assumptions });
  // The audited pull request must be in its head branch's complete listing: one that isn't is a
  // listing that doesn't describe it (#126 review).
  const unlisted =
    pulls.status === "complete" && !pulls.pulls.some((item) => item.number === number)
      ? "the pull request isn't in its head branch's listing of pull requests"
      : null;
  // The other pull requests' timelines and openers, then the branch's pull requests listed again,
  // all before any verdict: not-applicable rests on the same snapshot step 5 does, and step 5
  // reuses these reads (#126 review). The draft history replays the timeline from the listing's
  // draft state, so the two must be one snapshot. The listing was read before the timelines: a
  // transition before it is in both, and one between it and a timeline breaks the alternation
  // draftHistory checks. The pull requests are listed again after the timelines as defense in
  // depth: a transition after a timeline was read is after the snapshot, so its draft state
  // differs between the two listings and the history is `unknown` (fail-closed), not a race the
  // audit resolves. The audited pull request's detail, read before the listing, must agree with
  // it, and a pull request opened on the branch while it was read, which no event replays, leaves
  // the audit `unknown` too.
  const listed = pulls.status === "complete" ? pulls.pulls : [];
  const capped = listed.length > CHECK_LIMITS.pulls;
  const apps = new Map([[number, pull.app]]);
  const timelines = new Map([[number, ownTimeline]]);
  // Each other pull request's detail, kept for its declarations: a response that carries them is
  // held to the listings like the audited one's (#126 review).
  const details = new Map();
  let again = null;
  if (!capped) {
    for (const item of listed) {
      if (item.number === number) continue;
      timelines.set(item.number, await readers.activity.timeline(repo, item.number));
      // The App each was opened through: an authenticated opener (#113 review). The pulls listing
      // doesn't carry it.
      const one = await readers.activity.pullRequest(repo, item.number);
      apps.set(item.number, one.status === "complete" ? one.pull.app : { unknown: one.reason ?? "not read" });
      // Its detail, even when the App couldn't be read beside it (`detail`).
      const detail = one.status === "complete" ? one.pull : one.detail;
      if (detail !== undefined) details.set(item.number, detail);
    }
    again = listed.length === 0 ? null : await readers.activity.pullsForHead(repo, branch);
  }
  // The other pull requests on the head branch: an agent that opened one of them, or marks one
  // ready, or approves or merges it, acts on the same branch, so their openers and timelines classify
  // this one too, as the audited pull request's own do, and steps 6 and 8 judge them (#126 review).
  // One whose timeline wasn't read completely leaves the classification incomplete, and an App that
  // couldn't be read is an unknown role.
  const otherTimelines = [...timelines].filter(([n]) => n !== number);
  if (otherTimelines.length > 0) {
    for (const [n, timeline] of otherTimelines) {
      const item = listed.find((p) => p.number === n);
      if (item !== undefined) {
        roles.push(classify({ via: "pull-request-author", ...item.author }));
        const app = apps.get(n);
        if (app !== null && app !== undefined) roles.push(classify({ via: "pull-request-app", ...app }));
      }
      roles.push(...timelineRoles(timeline, classify, `pull request #${n}'s timeline`));
      if (timeline.status !== "complete") notes.push(`pull request #${n}'s timeline: ${timeline.reason}`);
    }
    classification = classifyPullRequest({
      roles,
      complete:
        activity.status === "complete" &&
        pulls.status === "complete" &&
        commits.status === "complete" &&
        ownTimeline.status === "complete" &&
        otherTimelines.every(([, timeline]) => timeline.status === "complete"),
      history,
      attribution,
    });
    summary.classification = {
      ...classification,
      attribution: { claimed: attribution.claimed, claims: attribution.claims },
    };
  }
  // Whether the second listing holds the same pull requests as the first: null when it does or
  // wasn't read completely, else what changed.
  const membership = (() => {
    if (again?.status !== "complete") return null;
    const first = new Set(listed.map((p) => p.number));
    const second = new Set(again.pulls.map((p) => p.number));
    if ([...second].some((n) => !first.has(n))) return "a pull request was opened on the branch while it was read";
    return second.size !== first.size ? "the branch's pull requests changed while they were read" : null;
  })();
  // Whether the second listing describes the same pull requests, in the same draft states, as the
  // first, and the audited pull request's detail agrees with them: null when they do, or when there was nothing to list again (the first listing was
  // incomplete, empty or capped, each already unknown elsewhere). Step 5 reports the same changes
  // per pull request.
  const relisted = (() => {
    if (capped || listed.length === 0) return null;
    if (again?.status !== "complete") {
      return "the branch's pull requests weren't listed again completely, so a change while they were read can't be ruled out";
    }
    if (membership !== null) return membership;
    const moved = listed.find((item) => again.pulls.find((p) => p.number === item.number)?.draft !== item.draft);
    if (moved !== undefined) return `pull request #${moved.number}'s draft state changed while it was read`;
    // A push while it was read: a person-only snapshot of an older head can't stand for the head
    // both listings name (#126 review).
    const rows = [listed, again.pulls].map((reading) => reading.find((p) => p.number === number));
    if (rows.some((row) => row !== undefined && row.head?.sha !== pull.head.sha)) {
      return "the pull request's head changed while it was read";
    }
    // The audited pull request's detail, read before the listings, must agree with them too: one
    // read as a draft and marked ready before both listings agrees with neither (#126 review).
    const mine = listed.find((item) => item.number === number);
    if (mine !== undefined && mine.draft !== pull.draft) {
      return "the pull request's detail and the branch's listing disagree on its draft state";
    }
    // Every other pull request's detail, when read, is held to the listing the same way (#126 review).
    const other = listed.find(
      (item) => item.number !== number && details.has(item.number) && details.get(item.number).draft !== item.draft
    );
    return other === undefined
      ? null
      : `pull request #${other.number}'s detail and the branch's listing disagree on its draft state`;
  })();
  if (classification.classification === "not-applicable") {
    // Only from a listing that has caught up with the pull request's head (one that lags may not
    // yet show an agent's push), whose history W1 shows complete (an agent push lost to a gap,
    // followed by a person's, would leave only commit metadata, which anyone can write), and from
    // grants read at the default branch's tip (#126 review).
    const gaps = [
      [6, caughtUp],
      [
        6,
        coverage.status === "complete"
          ? null
          : `the head branch's activity isn't shown complete (witness W1, which needs assumption A1), so an agent push may be missing: ${coverage.reason}`,
      ],
      [5, unlisted],
      [5, capped ? `the branch has more than ${CHECK_LIMITS.pulls} pull requests` : null],
      [5, relisted],
      [7, stale],
    ].filter(([, reason]) => reason !== null);
    if (gaps.length === 0) {
      return { exit: 0, document: document({ ok: true, verdict: "not-applicable", ...summary, decisions: [] }) };
    }
    for (const [step, reason] of gaps) unknownDecision(step, `every identity read is a person's, but ${reason}`);
    return { exit: 1, document: document({ ok: false, verdict: "unknown", ...summary, decisions }) };
  }
  if (classification.classification === "unknown") {
    return { exit: 1, document: document({ ok: false, verdict: "unknown", ...summary, decisions: [] }) };
  }
  // An agent classification from listings that weren't all complete can't end allowed: an
  // identity the audit didn't see may be one the later steps would judge (#113 review).
  if (classification.complete === false) {
    unknownDecision(1, "the pull request's identities weren't all read, so its classification is incomplete");
  }

  // Step 3: the base's policy paths and the changed objects, against the current base.
  const base = await baseOf(readers.context, repository, governed?.commit, undefined);
  if (base.unknown) notes.push(`the base's policy paths are unknown: ${base.unknown}`);
  const configPath = base.unknown ? undefined : (base.configPath ?? undefined);
  const resultJob = base.unknown || base.configPath === null ? null : resultJobOf(base.config);
  const policy = policyFromLoad(loaded, base.unknown ? "unknown" : { workflows: base.workflows });
  const objectsFor = (from, to) => {
    const a = commitOf(root, from);
    const b = commitOf(root, to);
    if (!a || !b) return "unknown";
    if (configPath === undefined) return "unknown";
    const diff = objectsBetween(root, a, b, { configPath, resultJob });
    return diff.unknown ? "unknown" : diff.objects;
  };

  // Step 4: the declared kind.
  const kind = declaredKind(pull);
  if (kind.status !== "complete") {
    decisions.push({
      step: 4,
      decision: kind.status === "deny" ? "deny" : "unknown",
      reason: kind.reason,
      withinCurrentGrant: null,
      authorization: null,
    });
  }

  // Step 5: the draft and open histories of every pull request on the branch, from the timelines
  // and the two listings read above.
  const histories = new Map();
  if (capped) {
    unknownDecision(5, `the branch has more than ${CHECK_LIMITS.pulls} pull requests`);
  } else {
    if (membership !== null) unknownDecision(5, membership);
    for (const item of listed) {
      const timeline = timelines.get(item.number);
      const later = again?.status === "complete" ? again.pulls.find((p) => p.number === item.number) : undefined;
      const changed =
        again?.status !== "complete"
          ? "the branch's pull requests weren't listed again completely, so a draft transition while they were read can't be ruled out"
          : later === undefined
            ? `pull request #${item.number} isn't in the branch's second listing`
            : later.draft !== item.draft
              ? `pull request #${item.number}'s draft state changed while it was read`
              : item.number === number && pull.draft !== item.draft
                ? "the pull request's detail and the branch's listing disagree on its draft state"
                : details.has(item.number) && details.get(item.number).draft !== item.draft
                  ? `pull request #${item.number}'s detail and the branch's listing disagree on its draft state`
                  : null;
      histories.set(item.number, {
        intervals: openIntervals(item, timeline),
        draft: changed === null ? draftHistory(item, timeline) : Object.freeze({ status: "unknown", reason: changed }),
      });
    }
  }
  if (unlisted !== null) unknownDecision(5, unlisted);
  if (!histories.has(number)) {
    // Only when the listing couldn't describe it (incomplete, capped, or without it), which is
    // already unknown. The same timeline step 1 classified, so the transitions judged are the ones
    // whose actors were.
    histories.set(number, { intervals: openIntervals(pull, ownTimeline), draft: draftHistory(pull, ownTimeline) });
  }
  const own = histories.get(number);
  if (own.draft.status !== "complete") unknownDecision(5, own.draft.reason);

  const implementation = verifierImplementation(env);
  const evaluate = (action, actor, target, objects, declared = kind) =>
    authorize(
      policy,
      { repository: { id: repo.id }, actor: actor ?? undefined, target, configPath },
      { action, kind: declared.kind ?? undefined, objects },
      { implementation }
    );
  // The kind a pull request's authorization is bound to: the declarations of the pull request it
  // judges, read from the listing as the audited one's are from its detail, never the audited
  // pull request's for another one (#126 review).
  const kindOf = (n) => {
    if (n === undefined || n === number) return kind;
    const item = listed.find((p) => p.number === n);
    return item === undefined
      ? { status: "unknown", kind: null, reason: "the pull request isn't listed" }
      : declaredKind(item);
  };
  // A push's kind (#126 review): the agreed declared kind of the pull requests open on the head
  // when it landed, from the open intervals replay uses. Pull requests that disagree, or one whose
  // declarations weren't read, make it unknown, and a malformed one is a deny. A push made while
  // no pull request was open (before the first, or after one closed and before another opened)
  // falls back to the audited pull request's kind, a conditional judgement its
  // decisions mark with `kindFrom: "audited-pull-request"`. `{ declared, from, pull }`, where
  // `pull` is the pull request whose declaration decided an unknown or a deny, if one did.
  // Whether a pull request's declarations read the same in every response that carried them: its
  // detail and both listings, for the audited pull request and every other alike. A push's agreed kind comes
  // from declarations that held across the reads, never an older response's mixed with a newer
  // one's (#126 review). null when they did, else why not.
  const unsteadyKind = (n) => {
    const later = again?.status === "complete" ? again.pulls.find((p) => p.number === n) : undefined;
    // A detail that wasn't read carried no declarations (its opener is unknown on its own).
    const detail = n === number ? pull : details.get(n);
    const reads = [listed.find((p) => p.number === n), later];
    if (reads.includes(undefined)) {
      return `pull request #${n}'s declarations weren't read in both listings, so a change while they were read can't be ruled out`;
    }
    if (detail !== undefined) reads.push(detail);
    const seen = new Set(reads.map(declarationsOf));
    return seen.size === 1 ? null : `pull request #${n}'s declarations changed while they were read`;
  };
  // A pull request's kind for a decision bound to it (steps 6 and 7): unknown when its declarations
  // read differently in the responses that carried them, so no kind-based allow or deny rests on
  // one response among disagreeing ones (#126 review). Declarations read in fewer responses are
  // left to kindOf, which already reports one that wasn't read.
  const steadyKindOf = (n) => {
    const which = n ?? number;
    const declared = kindOf(n);
    const later = again?.status === "complete" ? again.pulls.find((p) => p.number === which) : undefined;
    const detail = which === number ? pull : details.get(which);
    const reads = [listed.find((p) => p.number === which), later, detail].filter((read) => read !== undefined);
    if (reads.length < 2) return declared;
    const seen = new Set(reads.map(declarationsOf));
    return seen.size === 1
      ? declared
      : { status: "unknown", kind: null, reason: `pull request #${which}'s declarations changed while they were read` };
  };
  const pushKindOf = (event) => {
    const from = "open-pull-requests";
    const open = pullsAt(pulls, (n) => histories.get(n)?.intervals ?? null, event.entry.time);
    if (open.status !== "complete") {
      const reason = `the pull requests open on the head when it landed can't be established: ${open.reason}`;
      return { from, pull: null, declared: { status: "unknown", kind: null, reason } };
    }
    if (open.numbers.length === 0)
      return { from: "audited-pull-request", pull: number, declared: steadyKindOf(number) };
    const unsteady = open.numbers.map(unsteadyKind).find((reason) => reason !== null);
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

  // Step 6: the head check (read with the activity, above), then each agent event.
  if (caughtUp !== null) unknownDecision(6, caughtUp);
  // A listing that ends at the head can still miss an earlier push, behind an interior gap: only
  // W1 (read above) rules that out, and only under assumption A1. Without it the per-event
  // decisions stand, but the audit can't conclude allow (#126 review).
  if (coverage.status !== "complete") {
    unknownDecision(
      6,
      `the head branch's activity isn't shown complete, so an agent event may be missing: ${coverage.reason}`
    );
  }
  const roleOf = (account) => classify({ via: "activity-actor", ...account });
  // The opener: the App a pull request was opened through when that App is an agent's, one a grant
  // links to without a confirmed mapping, or one that can't be read, else its author (#113 review,
  // #126 review).
  const appOf = (item) => (apps.has(item.number) ? apps.get(item.number) : { unknown: "not read" });
  const openerOf = (item) => {
    const app = appOf(item);
    if (app !== null) {
      const viaApp = classify({ via: "pull-request-app", ...app });
      if (viaApp.role === "unknown" || countsAsAgent(viaApp)) return viaApp;
    }
    return classify({ via: "pull-request-author", ...item.author });
  };
  const events = agentEvents({ activity, pulls, roleOf, openerOf });
  const protectedBranch = headUnread === null ? await protectionOf(readers.context, repository, branch) : "unknown";
  if (events.status !== "complete") {
    unknownDecision(6, events.reason);
  } else {
    // The baseline evidence for creations and openings, one per base branch: an opening's own base,
    // and for a creation the base of the pull requests open when it landed, else the default
    // branch (#113 review). Each is its protection, every activity on it, its tip and the
    // repository's activity. Read only when assumption A1 holds, since without it no rule can use
    // them.
    const notRead = {
      status: "unknown",
      reason: "creation and opening baselines need assumption A1, which isn't established",
    };
    const baselines = new Map();
    if (assumptions.gapFree === true) {
      const repositoryActivity = await readers.activity.activity(repo);
      // A base whose name isn't plain isn't read by name: its baseline stays unread, so unknown.
      const refs = [...new Set([governed?.ref, pull.base.ref, ...listed.map((item) => item.base?.ref)])].filter(
        (ref) => typeof ref === "string" && isPlainBranch(ref)
      );
      for (const ref of refs.sort()) {
        const [baseProtected, baseActivity, tip] = await Promise.all([
          protectionOf(readers.context, repository, ref),
          readers.activity.activity(repo, { ref: `refs/heads/${ref}` }),
          readers.activity.head(repo, ref),
        ]);
        baselines.set(ref, {
          status: "complete",
          evidence: {
            baseline: { protected: baseProtected, activity: baseActivity, tip: tip.sha },
            repositoryActivity,
          },
        });
      }
    }
    const baselineFor = (ref) =>
      assumptions.gapFree !== true
        ? notRead
        : (baselines.get(ref) ?? { status: "unknown", reason: `no baseline was read for ${ref}` });
    // A creation's base: that of the pull requests open when it landed, which must agree.
    const creationRef = (event) => {
      const open = pullsAt(pulls, (n) => histories.get(n)?.intervals ?? null, event.entry.time);
      if (open.status !== "complete") return { unknown: open.reason };
      const refs = new Set(open.numbers.map((n) => listed.find((item) => item.number === n)?.base?.ref));
      if (refs.size > 1) return { unknown: "pull requests open at the creation have different bases" };
      const [ref] = refs.size === 1 ? [...refs] : [governed?.ref];
      return typeof ref === "string" && ref !== "" ? { ref } : { unknown: "the creation's base branch isn't known" };
    };
    const context = {
      branch,
      protected: protectedBranch,
      pulls,
      activity,
      assumptions,
      intervalsOf: (n) => histories.get(n)?.intervals ?? null,
      draftOf: (n) => histories.get(n)?.draft ?? null,
      baselineOf: (event) => {
        const where = creationRef(event);
        return where.unknown ? { status: "unknown", reason: where.unknown } : baselineFor(where.ref);
      },
      openedAsDraft: (item) => {
        const draft = histories.get(item.number)?.draft;
        return draft?.status === "complete" ? draft.opening === "draft" : "unknown";
      },
    };
    // Where an evaluation's objects come from, read: a push's own difference, or the difference
    // from a merge base with a trusted baseline tip, read through GitHub's compare.
    const resolve = async (objects) => {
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
      const merged = await readers.activity.mergeBase(repo, objects.head, tip);
      if (typeof merged?.sha !== "string") return "unknown";
      const found = objectsFor(merged.sha, objects.head);
      // An empty comparison is never authorization.
      return Array.isArray(found) && found.length === 0 ? "unknown" : found;
    };
    for (const event of events.events) {
      const subject =
        event.kind !== "opening"
          ? event.entry.actor
          : event.role.via === "pull-request-app"
            ? appOf(event.pull)
            : event.pull.author;
      const actor = evaluatorActor(event.role, subject, current);
      const where = event.kind === "opening" ? { pull: event.pull.number } : { entry: event.entry.id };
      // One event's evaluations name the same objects (a push's branch.push-draft and each
      // pr.update-draft): they are resolved once per event, by a stable key of the descriptor,
      // while each evaluation is still its own evaluator call (#126 review).
      const resolved = new Map();
      const objectsOf = (descriptor) => {
        const key = JSON.stringify(descriptor);
        if (!resolved.has(key)) resolved.set(key, resolve(descriptor));
        return resolved.get(key);
      };
      const pushKind = event.kind === "push" || event.kind === "creation" ? pushKindOf(event) : null;
      for (const evaluation of evaluations(event, context)) {
        const branchPush = pushKind !== null && evaluation.action === "branch.push-draft";
        const shown = {
          step: 6,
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
        if (evaluation.status === "unknown") {
          unknownDecision(6, evaluation.reason, shown);
          continue;
        }
        // replay establishes the opening's draft state from its draft history and is unknown
        // otherwise; anything but a boolean here is still unknown, never a deny or an allow. A
        // non-draft opening is an agent's deny whoever's grant it is, so it is decided before the
        // actor, the kind or the objects are (#126 review).
        if (evaluation.action === "pr.open-draft" && typeof evaluation.target.requestedDraft !== "boolean") {
          unknownDecision(6, "the pull request's draft state at its opening can't be established", shown);
          continue;
        }
        if (evaluation.action === "pr.open-draft" && evaluation.target.requestedDraft !== true) {
          decisions.push({
            ...shown,
            decision: "deny",
            reason: "an agent opened the pull request as a non-draft",
            withinCurrentGrant: false,
            authorization: null,
          });
          continue;
        }
        // Likewise an agent's push to a pull request already marked ready: a deny whatever the
        // grant or the kind, so a declaration that changed between reads can't hide it. replay
        // gives an update only with its draft state at the push established (#126 review).
        if (evaluation.action === "pr.update-draft" && evaluation.target.draft === false) {
          decisions.push({
            ...shown,
            decision: "deny",
            reason: `an agent pushed to pull request #${evaluation.pull} after it was marked ready`,
            withinCurrentGrant: false,
            authorization: null,
          });
          continue;
        }
        if (actor === null) {
          unknownDecision(6, "the agent identity matches no single entry", shown);
          continue;
        }
        // pr.merge is a hard deny no kind changes, so no declaration is read for it. A push to the
        // branch takes the kind of the pull requests open on the head when it landed.
        const declared =
          evaluation.action === "pr.merge" ? null : branchPush ? pushKind.declared : steadyKindOf(evaluation.pull);
        const whose = branchPush ? pushKind.pull : (evaluation.pull ?? number);
        // Another pull request's malformed declaration is a deny, as the audited one's is in step
        // 4 (the audited one's reaches the evaluator, which denies it); one whose declarations
        // weren't read is unknown, the audited one's included, never a deny (#126 review).
        if (declared !== null && declared !== kind && declared.status === "deny") {
          decisions.push({
            ...shown,
            decision: "deny",
            reason: `pull request #${whose}'s declared kind is denied: ${declared.reason}`,
            withinCurrentGrant: null,
            authorization: null,
          });
          continue;
        }
        if (declared !== null && declared.status !== "complete" && declared.status !== "deny") {
          // A deny the evaluator reaches before any kind (a former agent's no-grant) stands; the
          // kind-bound judgement is unknown, and no declaration is chosen (#126 review).
          const item =
            evaluation.action === "pr.update-draft" ? listed.find((p) => p.number === evaluation.pull) : null;
          const opener = item === null || item === undefined ? null : openerOf(item);
          const probe =
            evaluation.action !== "pr.update-draft" || (opener !== null && opener.role !== "unknown")
              ? evaluate(
                  evaluation.action,
                  actor,
                  evaluation.action === "pr.update-draft"
                    ? { ...evaluation.target, author: authorFact(item, opener, current, appOf(item)) }
                    : evaluation.target,
                  await objectsOf(evaluation.objects),
                  { kind: null }
                )
              : null;
          if (probe !== null && kindFreeDeny(probe)) {
            decisions.push({ ...shown, ...decisionOf(probe), reason: probe.reason, authorization: probe });
            continue;
          }
          unknownDecision(
            6,
            whose === null
              ? `the push's kind isn't established: ${declared.reason}`
              : `pull request #${whose}'s declared kind isn't established: ${declared.reason}`,
            shown
          );
          continue;
        }
        const objects = await objectsOf(evaluation.objects);
        let target = evaluation.target;
        if (evaluation.action === "pr.update-draft") {
          // Whether this agent opened the pull request: unknown for that pull request alone when
          // its opener couldn't be classified (#126 review).
          const item = listed.find((p) => p.number === evaluation.pull);
          const opener = item === undefined ? null : openerOf(item);
          if (opener === null || opener.role === "unknown") {
            unknownDecision(
              6,
              `pull request #${evaluation.pull}'s opener couldn't be classified, so whether this agent opened it isn't established`,
              shown
            );
            continue;
          }
          target = { ...target, author: authorFact(item, opener, current, appOf(item)) };
        }
        const record = evaluate(evaluation.action, actor, target, objects, declared ?? { kind: null });
        decisions.push({
          ...shown,
          ...decisionOf(record),
          reason: record.reason ?? "allowed",
          authorization: record,
        });
      }
    }
  }

  // Step 7: the cumulative change, against the current base (its tip read above, with the default
  // branch's), which it names. Grants not read at the default branch's tip allow nothing.
  const cumulative = { base: { ref: pull.base.ref, sha: baseTip.sha ?? null }, basis: "current-base" };
  if (stale !== null) unknownDecision(7, stale);
  // The base the detail names must be the one both listings name, and both must name it: a pull
  // request retargeted while it was read would be judged against a branch it no longer targets,
  // and one a listing omits or that wasn't listed completely isn't confirmed at all (#126 review).
  const retargeted = (() => {
    const readings = [pulls, again];
    if (readings.some((reading) => reading?.status !== "complete")) {
      return "the pull request's base isn't confirmed: its head branch's pull requests weren't listed completely twice";
    }
    const rows = readings.map((reading) => reading.pulls.find((p) => p.number === number));
    if (rows.includes(undefined)) {
      return "the pull request's base isn't confirmed: a listing of its head branch's pull requests omits it";
    }
    if (rows.some((row) => row.base?.ref !== pull.base.ref)) {
      return "the pull request's base branch changed while it was read";
    }
    // A push while it was read: step 7 would judge the older head the detail named (#126 review).
    return rows.some((row) => row.head?.sha !== pull.head.sha)
      ? "the pull request's head changed while it was read"
      : null;
  })();
  const ownKind = steadyKindOf(number);
  // Recorded whatever the activity listing's state, and before the opening's own result: which
  // base the pull request targets isn't known (#126 review).
  if (retargeted !== null) {
    unknownDecision(7, retargeted);
  } else if (events.status === "complete") {
    const updaters = new Map();
    let lastPush = null;
    let undetermined = null;
    for (const event of events.events) {
      if (event.kind !== "push" && event.kind !== "creation") continue;
      const open = openAt(own.intervals, event.time);
      if (open === "unknown")
        undetermined = "an agent push's time can't be ordered against the pull request's open intervals";
      if (open === true) {
        updaters.set(`${event.role.role}:${event.role.entry ?? event.entry.actor.id}`, event);
        lastPush = event;
      }
    }
    if (undetermined !== null) {
      unknownDecision(7, undetermined);
    } else if (caughtUp !== null) {
      // The updaters and the draft state come from the branch's activity, the tree from the
      // pull request's head: judged together only when the activity ends at that head. Step 6's
      // decisions about each push stand (#126 review).
      unknownDecision(7, `the cumulative change isn't judged: ${caughtUp}`);
    } else if (updaters.size === 0) {
      cumulative.decision = "opening";
    } else if (stale !== null && governed?.ref === pull.base.ref) {
      // Recorded above: the base this step would compare against isn't the grants' commit.
    } else if (typeof baseTip.sha !== "string") {
      unknownDecision(7, `the base branch's tip wasn't read${baseTip.unknown ? ` (${baseTip.unknown})` : ""}`);
    } else {
      const draft = draftAt(own.draft, lastPush.time);
      const objects = objectsFor(baseTip.sha, pull.head.sha);
      const ownOpener = openerOf(pull);
      // Whether the evaluator ran for any updater: the one status both outputs report, set when it
      // runs, so a later stale-grants pass that clears an allow's record doesn't unset it, and an
      // updater that stops before it doesn't set it (#126 review).
      let ran = false;
      for (const event of updaters.values()) {
        const actor = evaluatorActor(event.role, event.entry.actor, current);
        const shown = {
          step: 7,
          event: { kind: "cumulative", pull: number },
          action: "pr.update-draft",
          actor: { role: event.role.role, entry: event.role.entry ?? null },
        };
        // A declaration that wasn't read is unknown here, as in step 6: never the evaluator's
        // unknown-kind deny (#126 review).
        const unestablished =
          actor === null
            ? "the agent identity matches no single entry"
            : draft === "unknown"
              ? "the draft state at the last agent push can't be established"
              : ownOpener.role === "unknown"
                ? "the pull request's opener couldn't be classified, so whether this agent opened it isn't established"
                : ownKind.status !== "complete" && ownKind.status !== "deny"
                  ? `the pull request's declared kind isn't established: ${ownKind.reason}`
                  : null;
        const ownTarget = { type: "pull-request", number, draft, author: authorFact(pull, ownOpener, current) };
        // Only the kind unestablished: a deny the evaluator reaches before any kind stands, as in
        // step 6 (#126 review).
        if (unestablished !== null && unestablished.startsWith("the pull request's declared kind isn't established")) {
          const probe = evaluate("pr.update-draft", actor, ownTarget, objects, { kind: null });
          if (kindFreeDeny(probe)) {
            // Its deny is the decision, so step 7 evaluated; a result set aside doesn't count.
            ran = true;
            decisions.push({ ...shown, ...decisionOf(probe), reason: probe.reason, authorization: probe });
            continue;
          }
        }
        if (unestablished !== null) {
          unknownDecision(7, unestablished, shown);
          continue;
        }
        const record = evaluate("pr.update-draft", actor, ownTarget, objects);
        ran = true;
        decisions.push({
          ...shown,
          ...decisionOf(record),
          reason: record.reason ?? "allowed",
          authorization: record,
        });
      }
      if (ran) cumulative.decision = "evaluated";
    }
  }

  // Step 8: the ready transitions, and the hard-denied actions in the timelines (#126 review).
  const denyAt = (action, reason, event, pullNumber) =>
    decisions.push({
      step: 8,
      action,
      decision: "deny",
      reason,
      withinCurrentGrant: false,
      authorization: null,
      event: { kind: "timeline", timelineEvent: event, pull: pullNumber },
    });
  for (const result of readyTransitions(pull, own.draft, roleOf)) {
    if (result.status === "unknown") {
      unknownDecision(8, result.reason);
    } else if (result.decision === "deny") {
      denyAt("pr.mark-ready", result.reason, result.event, number);
    }
  }
  // An agent's ready transition is a deny whatever the draft history's alternation: when that
  // history couldn't be established, the timeline's own events still show it (#126 review).
  const ownJudged = own.draft.status === "complete";
  for (const [n, timeline] of timelines) {
    // An incomplete timeline is unknown, and the events it did validate are still judged (#126 review).
    if (timeline?.status !== "complete" && n !== number) {
      unknownDecision(8, `pull request #${n}'s timeline wasn't read completely`);
    }
    for (const event of Array.isArray(timeline?.events) ? timeline.events : []) {
      // The audited pull request's ready transitions were judged above from its draft history,
      // when that history was established.
      const ready = event.type === "ready_for_review";
      const action = ready ? (n !== number || !ownJudged ? "pr.mark-ready" : null) : hardDeniedAction(event);
      if (action === null) continue;
      const role = event.actor === undefined ? { role: "unknown" } : roleOf(event.actor);
      const where = n === number ? "the pull request" : `pull request #${n}`;
      // A ready transition by any agent identity, as readyTransitions judges it; an approval or a
      // merge by a current or former agent, so an unnamed review bot's approval isn't one.
      if (ready ? READY_AGENT_ROLES.has(role.role) : countsAsAgent(role)) {
        denyAt(
          action,
          `an agent identity's ${event.type} on ${where} (${action}, which no grant enables)`,
          event.id,
          n
        );
      } else if (role.role === "unknown") {
        unknownDecision(8, `the actor of a ${event.type} on ${where} couldn't be classified`, {
          event: { kind: "timeline", timelineEvent: event.id, pull: n },
        });
      }
    }
  }

  // Nothing is allowed from grants a newer tip may have revoked: each allow is unknown instead,
  // without the evaluator's allow record, and no deny claims to be outside the current grant,
  // since the grants it was judged by may not be current (#126 review).
  if (stale !== null) {
    for (const item of decisions) {
      if (item.decision === "deny") {
        item.withinCurrentGrant = null;
      } else if (item.decision === "allow") {
        Object.assign(item, {
          decision: "unknown",
          withinCurrentGrant: null,
          authorization: null,
          reason: `allowed only by grants that may not be current: ${stale}`,
        });
      }
    }
  }

  const verdict = verdictOf(decisions);
  return {
    exit: verdict === "allow" ? 0 : 1,
    document: document({
      ok: verdict === "allow",
      verdict,
      ...summary,
      head: { ref: branch, sha: pull.head.sha },
      kind: { status: kind.status, kind: kind.kind, reason: kind.reason },
      cumulative,
      decisions,
    }),
  };
}

/**
 * The repository's current default branch, through the grants reader's repository read:
 * `{ name }`, or `{ unknown }` when the read failed or didn't answer with a plain branch name.
 */
async function currentDefaultBranch(reader, repository) {
  try {
    const repo = await reader.repository(repository);
    return isPlainBranch(repo?.defaultBranch ?? "")
      ? { name: repo.defaultBranch }
      : { unknown: "the answer didn't name a plain branch" };
  } catch (error) {
    return { unknown: error?.status ? `HTTP ${error.status}` : "the read failed" };
  }
}

/** The history's summary for the document: its status and size, never its identities' ids. */
function historyOf(history) {
  return {
    status: history.status,
    reason: history.reason,
    versions: history.versions.length,
    sources: history.sources.length,
    identities: history.identities.length,
    conflicts: history.conflicts.length,
  };
}
