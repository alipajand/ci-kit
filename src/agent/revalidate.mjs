/**
 * Pre-write revalidation and acknowledgement recovery (R15, "Revalidation before every
 * mutation", "An unconfirmed push", "An event that can't be established can't be acknowledged").
 *
 * This module decides whether an agent's next remote write **may** happen; it performs none. It
 * has no writer, no command calls it, and every read goes through the injected readers
 * (`apiGrantsReader`, `apiContextReader`, `apiActivityReader`). Nothing here pushes, opens,
 * comments or marks anything ready.
 *
 * `revalidate` runs before a write, `confirm` after one. Both:
 * 1. re-read the grants at their trusted source's current commit (the default branch's tip);
 * 2. read the branch name's whole retained history: its head, its activity, its pull requests in
 *    every state with their timelines and reviews; a read that fails is `unknown` and retried;
 * 3. require the completeness witness W1 (src/agent/replay.mjs), which needs assumption A1: an
 *    incomplete history stops the agent's writes to that name for good (`permanent`);
 * 4. require the head check: the branch's head is the `after` of its newest activity, so the
 *    listing has caught up with every landed push;
 * 5. judge again every agent event in that history, with the current grants, exactly as
 *    `agent check` step 6 does (src/agent/judge.mjs); each deny or `unknown` is a blocking event,
 *    cleared only by its own acknowledgement (`acknowledgement`).
 *
 * `revalidate` then judges the proposed write: the push's own direct difference
 * (`branch.push-draft`), an update of each pull request open on the branch now (`pr.update-draft`,
 * with its current draft state), and the cumulative change from the current base tip to the
 * resulting head; or, for an opening, `pr.open-draft` requested as a draft. `confirm` re-reads
 * each pull request's draft state (a ready one is a hand-off: writes stop) and judges the
 * cumulative change against the base the push landed on.
 *
 * The answer is `{ decision, retry, permanent, reasons, blocks, checks }`: `allow` only when
 * every check allows and every blocking event is cleared. With the retention assumptions not
 * established, as in production, W1 is `unknown` and every remote write is refused.
 */

import { verifierImplementation } from "../implementation.mjs";
import { authorize, policyFromLoad } from "./authorize.mjs";
import { declaredKind, evaluatorActor } from "./check.mjs";
import { classifyIdentity } from "./classify.mjs";
import { appMappingOf, baseOf, envelopeResolver, protectionOf, resultJobOf } from "./context.mjs";
import { loadGrantsHistory } from "./history.mjs";
import {
  creationBaselineOf,
  decisionOf,
  judgeEvent,
  objectReader,
  openedAsDraftOf,
  openerOf,
  plainBranch,
  pushKind,
  readBaselines,
  resolver,
  subjectOf,
} from "./judge.mjs";
import {
  UNESTABLISHED,
  agentEvents,
  creationBaseline,
  draftHistory,
  earlier,
  headCheck,
  nameWitness,
  openIntervals,
  pullsAt,
} from "./replay.mjs";

const COMMIT = /^[0-9a-f]{40}$/;

/** The most pull requests one branch may have before revalidation is `unknown`. */
export const REVALIDATION_LIMITS = Object.freeze({ pulls: 50 });

/**
 * What a blocking decision is about, and whether its event is established. A `pr.update-draft`
 * or an opening is about its pull request (a `pr.update-draft` whose pull requests couldn't be
 * placed is `unplaced`, and never acknowledgeable); a `branch.push-draft`, an agent merge or
 * anything else is about the branch. An event is established when its time is known and its commit is a
 * full SHA: a push's or creation's `after`, an opening's reconstructed head.
 */
export function blockOf({ decision, event, evaluation }) {
  // A `pr.update-draft` with no pull request is one whose open pull requests couldn't be placed:
  // it is about pull requests no one can name, so no review can acknowledge it (#113 review).
  const about =
    evaluation.action === "pr.update-draft"
      ? Number.isSafeInteger(evaluation.pull)
        ? { type: "pull", number: evaluation.pull }
        : { type: "unplaced" }
      : event.kind === "opening"
        ? { type: "pull", number: event.pull.number }
        : { type: "branch" };
  const commit = event.kind === "opening" ? (evaluation.objects?.head ?? null) : (event.entry?.after ?? null);
  const time = event.time;
  return {
    ...decision,
    about,
    time: Number.isFinite(time) ? time : null,
    commit: COMMIT.test(commit ?? "") ? commit : null,
    established: Number.isFinite(time) && COMMIT.test(commit ?? ""),
  };
}

/**
 * Whether `block` is acknowledged: a submitted, undismissed review that meets the four conditions.
 * 1. It is on the pull request the block is about, or, for a block about the branch, on any pull
 *    request whose head is the branch (`branchPulls`).
 * 2. Its `submitted_at` is strictly later than the event's time, in another second: a review in
 *    the same second, or before the event, never counts, even of the same commit (a rewind).
 * 3. Its commit contains the event's commit (`contains(commit, reviewCommit)`, GitHub's compare).
 * 4. Its author is a person's account, never a current or former agent's (`roleOf`), and has
 *    write access now (`writeAccess`).
 *
 * `{ status: "cleared", review }`, `{ status: "blocking", reason }`, or `{ status: "unknown",
 * reason }` when a read it needed failed. An event that isn't established can't be acknowledged:
 * `blocking`, `permanent`.
 */
export async function acknowledgement(block, { reviewsOf, branchPulls, roleOf, writeAccess, contains }) {
  if (!block.established) {
    return {
      status: "blocking",
      permanent: true,
      reason: "an event whose time or commit can't be established can't be acknowledged",
    };
  }
  if (block.about.type === "unplaced") {
    return {
      status: "unknown",
      permanent: false,
      reason: "the pull requests open at the event can't be established, so no review can acknowledge it",
    };
  }
  const pulls = block.about.type === "pull" ? [block.about.number] : branchPulls;
  let undetermined = null;
  for (const number of pulls) {
    const reviews = reviewsOf(number);
    if (reviews?.status !== "complete") {
      undetermined = `pull request #${number}'s reviews weren't read completely`;
      continue;
    }
    for (const review of reviews.reviews) {
      if (review.state === "DISMISSED" || review.state === "PENDING") continue;
      if (earlier(block.time, review.time) !== true) continue;
      const role = roleOf(review.actor);
      if (role?.role === "unknown") {
        undetermined = "a reviewer couldn't be classified";
        continue;
      }
      if (role?.role !== "person") continue;
      const access = await writeAccess(review.actor);
      if (access === "unknown") {
        undetermined = "a reviewer's write access couldn't be read";
        continue;
      }
      if (access !== true) continue;
      const contained = await contains(block.commit, review.commit);
      if (contained === true) return { status: "cleared", review: { pull: number, id: review.id } };
      if (contained !== false) undetermined = "whether a review's commit contains the event's couldn't be read";
    }
  }
  return undetermined === null
    ? { status: "blocking", permanent: false, reason: "no review acknowledges it" }
    : { status: "unknown", permanent: false, reason: undetermined };
}

/** The decision over checks and blocks: deny over unknown over allow. */
/** A branch's head, or null when it can't be read (a name that isn't plain included): never throws. */
async function headOf(readers, repo, ref) {
  try {
    const found = await readers.activity.head(repo, ref);
    return typeof found?.sha === "string" ? found.sha : null;
  } catch {
    return null;
  }
}

/**
 * The kind the write's own checks use (#127 review): the declared kind every pull request open on
 * the branch agrees on, as the replay binds a landed push to it, so the write path and the audit
 * judge alike. The write's kind only while no pull request is open. `{ status, kind, reason }`.
 */
function writeKindOf(open, kind) {
  if (open.length === 0) return { status: "complete", kind, reason: null };
  const each = open.map((item) => ({ n: item.number, declared: declaredKind(item) }));
  const decided =
    each.find((one) => one.declared.status === "deny") ?? each.find((one) => one.declared.status !== "complete");
  if (decided !== undefined) {
    return { status: decided.declared.status, kind: null, reason: `#${decided.n}: ${decided.declared.reason}` };
  }
  const kinds = new Set(each.map((one) => one.declared.kind));
  if (kinds.size > 1) {
    const which = each.map((one) => `#${one.n}`).join(", ");
    return {
      status: "unknown",
      kind: null,
      reason: `the pull requests open on the branch (${which}) declare different kinds`,
    };
  }
  return each[0].declared;
}

/** A check that the declarations decided before the evaluator was asked. */
const declarationCheck = (name, action, declared, extra = {}) => ({
  ...extra,
  check: name,
  action,
  decision: declared.status === "deny" ? "deny" : "unknown",
  withinCurrentGrant: declared.status === "deny" ? false : null,
  reason: `the declared kind: ${declared.reason}`,
  authorization: null,
});

/** What differs between a pull request as listed and as read again, or null. */
function driftOf(listed, again) {
  if (!again || typeof again !== "object") return "no answer";
  const labels = (pull) => (Array.isArray(pull?.labels) ? [...pull.labels].sort().join("\n") : null);
  const facts = [
    ["its state", (pull) => pull?.state],
    ["its draft state", (pull) => pull?.draft],
    ["its base", (pull) => pull?.base?.ref],
    ["its head", (pull) => pull?.head?.sha],
    ["its body", (pull) => pull?.body],
    ["its labels", labels],
  ];
  const changed = facts.filter(([, of]) => of(listed) !== of(again)).map(([name]) => name);
  return changed.length > 0 ? changed.join(", ") : null;
}

const LANDING_TYPES = ["push", "force_push", "branch_creation"];

/**
 * The entry that left the branch at its head, established as `actor`'s own push (#127 review):
 * the newest entry, alone in its second, a push, force push or creation whose actor is the
 * authenticated actor. `{ status: "complete", entry }` or `{ status: "unknown", reason }`.
 */
function landingOf(state, actor) {
  const entries = state.activity?.entries ?? [];
  const newest = entries[0];
  if (!newest || newest.after !== state.head) return { status: "unknown", reason: "no entry ends at the head" };
  if (entries.slice(1).some((entry) => earlier(entry.time, newest.time) === "unknown")) {
    return { status: "unknown", reason: "another entry shares the second the head landed in" };
  }
  if (!LANDING_TYPES.includes(newest.type)) {
    return { status: "unknown", reason: `the head landed by ${newest.type}, not a push` };
  }
  const role = state.classify({ via: "activity-actor", ...newest.actor });
  const who = evaluatorActor(role, newest.actor, state.current);
  const same =
    who?.type === actor?.type &&
    (who?.type === "user" ? who.id === actor.id : who?.type === "app" && who.appId === actor.appId);
  if (!same) return { status: "unknown", reason: "the push that left the head isn't established as this agent's" };
  return { status: "complete", entry: newest };
}

function overall(checks, blocks) {
  if (checks.some((c) => c.decision === "deny") || blocks.some((b) => b.clearance.status === "blocking")) return "deny";
  if (checks.some((c) => c.decision === "unknown") || blocks.some((b) => b.clearance.status === "unknown")) {
    return "unknown";
  }
  return "allow";
}

/**
 * The shared part of `revalidate` and `confirm`: steps 1 to 5. Returns either `{ done }`, a final
 * answer, or the state the write's own checks need.
 */
async function assess({ repository, branch, expectedHead, root, readers, env, assumptions, loadGrants }) {
  const answer = (decision, reason, { retry = false, permanent = false } = {}) => ({
    done: { decision, retry, permanent, reasons: [reason], blocks: [], checks: [] },
  });

  // 1. The grants, at their trusted source's current commit.
  const loaded = await loadGrants({ repository, trust: { kind: "default-branch" }, reader: readers.grants });
  if (loaded.status === "unreadable") return answer("unknown", "the grants couldn't be read", { retry: true });
  if (loaded.status !== "loaded") return answer("deny", `the grants are ${loaded.status}: nobody is granted anything`);
  const governed = loaded.source?.redirectedFrom ?? loaded.source;
  const repo = { name: repository, id: governed?.repository?.id };
  const current = loaded.policy;
  const history = await loadGrantsHistory({ load: loaded, reader: readers.grants });
  if (history.status !== "complete") {
    return answer("unknown", `the grants file's history: ${history.reason}`, { retry: true });
  }
  const mappings = new Map();
  for (const agent of current.agents) {
    if (agent.identity.type === "app")
      mappings.set(agent.identity.appSlug, await appMappingOf(readers.context, agent.identity));
  }
  const classify = (subject) => classifyIdentity(subject, { current, history, mappings });

  // 2. The branch name's whole retained history. A name the readers don't read by name is
  // answered here, as the audit answers it, never by a read that throws (#127 review).
  if (typeof branch !== "string" || !plainBranch(branch)) {
    return answer("unknown", "the branch name isn't one ci-kit reads by name");
  }
  let head, activity, pulls;
  try {
    [head, activity, pulls] = await Promise.all([
      readers.activity.head(repo, branch),
      readers.activity.activity(repo, { ref: `refs/heads/${branch}` }),
      readers.activity.pullsForHead(repo, branch),
    ]);
  } catch (error) {
    return answer("unknown", `the branch couldn't be read (${error?.status ? `HTTP ${error.status}` : "no answer"})`, {
      retry: true,
    });
  }
  for (const [what, read] of [
    ["the branch's activity", activity],
    ["the branch's pull requests", pulls],
  ]) {
    if (read.status !== "complete") return answer("unknown", `${what}: ${read.reason}`, { retry: true });
  }
  if (head.sha === undefined && head.absent !== true) {
    return answer("unknown", `the branch's head: ${head.unknown ?? "not read"}`, { retry: true });
  }
  if (pulls.pulls.length > REVALIDATION_LIMITS.pulls) {
    return answer("unknown", `the branch has more than ${REVALIDATION_LIMITS.pulls} pull requests`, {
      permanent: true,
    });
  }

  // 3. The completeness witness.
  const witness = nameWitness({ activity, head, pulls, assumptions });
  if (witness.status !== "complete") {
    return answer("unknown", witness.reason, {
      retry: witness.permanent !== true,
      permanent: witness.permanent === true,
    });
  }

  // 4. The head check, and the head the write expects.
  const consistent = headCheck(activity, head);
  if (consistent.status !== "complete") return answer("unknown", consistent.reason, { retry: true });
  const now = head.absent === true ? null : head.sha;
  if (expectedHead !== undefined && expectedHead !== now) {
    return answer("unknown", "the branch moved: its head isn't the one the write expects", { retry: true });
  }

  const histories = new Map();
  const reviews = new Map();
  const apps = new Map();
  for (const item of pulls.pulls) {
    let timeline, listed, one;
    try {
      [timeline, listed, one] = await Promise.all([
        readers.activity.timeline(repo, item.number),
        readers.activity.reviews(repo, item.number),
        readers.activity.pullRequest(repo, item.number),
      ]);
    } catch (error) {
      const why = error?.status ? `HTTP ${error.status}` : "no answer";
      return answer("unknown", `pull request #${item.number} couldn't be read (${why})`, { retry: true });
    }
    // A timeline that wasn't read completely is a read to retry, never an event whose identity
    // complete evidence can't establish, which would stop the branch name for good (#127 review).
    if (timeline?.status !== "complete") {
      const why = timeline?.reason ?? "not read";
      return answer("unknown", `pull request #${item.number}'s timeline wasn't read completely (${why})`, {
        retry: true,
      });
    }
    // The pull request as read last must be the one the listing gave the replay: a hand-off, a
    // retarget, a new head or a changed declaration between the reads is a state the replay
    // didn't judge (#127 review).
    if (one?.status === "complete") {
      const drift = driftOf(item, one.pull);
      if (drift !== null) {
        return answer("unknown", `pull request #${item.number} changed while it was read (${drift})`, { retry: true });
      }
    }
    histories.set(item.number, { intervals: openIntervals(item, timeline), draft: draftHistory(item, timeline) });
    reviews.set(item.number, listed);
    // The App each was opened through: an authenticated opener (#113 review).
    apps.set(item.number, one?.status === "complete" ? one.pull.app : { unknown: one?.reason ?? "not read" });
  }

  const base = await baseOf(readers.context, repository, governed?.commit, undefined);
  const configPath = base.unknown ? undefined : (base.configPath ?? undefined);
  const resultJob = base.unknown || base.configPath === null ? null : resultJobOf(base.config);
  const policy = policyFromLoad(loaded, base.unknown ? "unknown" : { workflows: base.workflows });
  const implementation = verifierImplementation(env);
  // Each kind's envelope sources at the commit the current grants were read at, as agent plan,
  // authorize and check resolve them (#27): the write path and the audit decide a kind alike.
  const envelopes = envelopeResolver({ clone: root, commit: governed?.commit, base });
  const evaluate = (action, actor, target, objects, kind) => {
    const envelope = envelopes.of(kind);
    const record = authorize(
      policy,
      {
        repository: { id: repo.id },
        actor: actor ?? undefined,
        target,
        configPath,
        envelopeSources: envelope.sources,
      },
      { action, kind, objects },
      { implementation }
    );
    // A deny on an envelope source keeps the resolver's note on why that source is unknown (#27).
    if (ENVELOPE_FACT.test(record.fact ?? "")) {
      const source = record.fact.slice("envelopeSources.".length);
      const why = envelope.notes.filter((note) => note.includes(`envelope source ${source} `));
      if (why.length > 0) envelopeNotes.set(record, why);
    }
    return record;
  };
  return {
    repo,
    current,
    classify,
    head: now,
    activity,
    pulls,
    histories,
    reviews,
    appOf: (item) => (apps.has(item.number) ? apps.get(item.number) : { unknown: "not read" }),
    evaluate,
    objectReaderOf: (root) => objectReader(root, { configPath, resultJob }),
    defaultBranch: governed?.ref ?? null,
  };
}

/** Step 5: every agent event judged again, with its blocks and their acknowledgements. */
async function replayBlocks(state, { readers, repository, branch, root, kind, assumptions }) {
  const { repo, current, classify, activity, pulls, histories, reviews, evaluate, appOf } = state;
  const roleOf = (account) => classify({ via: "activity-actor", ...account });
  const opener = (item) => openerOf(item, { classify, appOf });
  const events = agentEvents({ activity, pulls, roleOf, openerOf: opener });
  if (events.status !== "complete") return { status: "unknown", reason: events.reason };
  // An opener that couldn't be read or classified is that pull request's alone in the audit
  // (#126 review), but here it leaves the whole replay unknown, retried: an opening whose opener
  // can't be read has no established commit, so as a block it would stop the branch name for
  // good, for what may be a read that fails only now.
  const unread = events.events.find((event) => event.kind === "opening" && event.role?.role === "unknown");
  if (unread !== undefined) {
    return { status: "unknown", reason: `pull request #${unread.pull.number}'s opener couldn't be classified` };
  }
  const protectedBranch = await protectionOf(readers.context, repository, branch);
  const objectsFor = state.objectReaderOf(root);
  // One baseline per base branch: an opening's own base, and for a creation the base of the pull
  // requests open when it landed, else the default branch (#113 review).
  const baselineFor = await readBaselines({
    readers,
    repo,
    repository,
    refs: [state.defaultBranch, ...pulls.pulls.map((item) => item.base?.ref)],
    assumptions,
  });
  const intervalsOf = (n) => histories.get(n)?.intervals ?? null;
  const context = {
    branch,
    protected: protectedBranch,
    pulls,
    activity,
    assumptions,
    intervalsOf,
    draftOf: (n) => histories.get(n)?.draft ?? null,
    baselineOf: creationBaselineOf({ pulls, intervalsOf, defaultRef: state.defaultBranch, baselineFor }),
    openedAsDraft: openedAsDraftOf(histories),
  };
  const resolve = resolver({
    objectsFor,
    baselineFor,
    assumptions,
    mergeBase: (a, b) => readers.activity.mergeBase(repo, a, b),
  });
  // A pull request's declarations, read from the listing.
  const declaredOf = (n) => {
    const item = pulls.pulls.find((p) => p.number === n);
    return item === undefined
      ? { status: "unknown", kind: null, reason: "the pull request isn't listed" }
      : declaredKind(item);
  };
  // A replayed push's kind: the agreed declared kind of the pull requests open on the head when it
  // landed, as in the audit; one made while no pull request was open (before the
  // first, or between one closing and another opening) takes the write's (#126 review).
  const pushKindOf = pushKind({
    pulls,
    intervalsOf,
    kindOf: declaredOf,
    fallback: { from: "write", pull: null, declared: null },
  });
  const blocks = [];
  for (const event of events.events) {
    const judged = await judgeEvent(event, {
      context,
      resolve,
      // A pull request's events are bound to that pull request's declared kind, read from the
      // listing, never the write's, and a push to those of the pull requests open when it landed
      // (#126 review).
      evaluate: (action, actor, target, objects, declared) =>
        evaluate(action, actor, target, objects, declared === undefined ? kind : declared.kind),
      kindOf: (n) => (n === undefined ? null : declaredOf(n)),
      pushKindOf,
      actorOf: (e) => evaluatorActor(e.role, subjectOf(e, appOf), current),
      openerRoleOf: (n) => {
        const item = pulls.pulls.find((p) => p.number === n);
        return item === undefined ? null : opener(item);
      },
      authorOf: (n) => {
        const item = pulls.pulls.find((p) => p.number === n);
        return item === undefined ? "unknown" : authorOf(item, opener, current, appOf(item));
      },
    });
    for (const result of judged) {
      if (result.decision.decision === "allow") continue;
      const block = blockOf(result);
      block.clearance = await acknowledgement(block, {
        reviewsOf: (n) => reviews.get(n),
        branchPulls: pulls.pulls.map((p) => p.number),
        roleOf: (account) => classify({ via: "review-author", ...account }),
        writeAccess: (account) => readers.activity.writeAccess(repo, account),
        contains: (sha, tip) => readers.activity.contains(repo, sha, tip),
      });
      blocks.push(block);
    }
  }

  // The base race, kept (#127 review): each agent push to a pull request open when it landed is
  // judged again as the cumulative change from that pull request's base as it was then (creation
  // rule (a), which needs A1) to the push. A deny there is a block like any other, cleared only by
  // its own acknowledgement, so a base that moves back to an in-grant tree doesn't reopen writes.
  // The replay above judges each push by its own objects; `confirm` judged this at the landing.
  const landingBase = (ref, time) => {
    const read = baselineFor(ref);
    if (read.status !== "complete") return null;
    const found = creationBaseline({
      creation: { time },
      baseline: read.evidence.baseline,
      repositoryActivity: read.evidence.repositoryActivity,
      assumptions,
    });
    return found.status === "complete" && typeof found.tip === "string" ? found.tip : null;
  };
  const unreadLandings = [];
  for (const event of events.events) {
    if (event.kind !== "push" || typeof event.entry?.after !== "string") continue;
    const open = pullsAt(pulls, intervalsOf, event.entry.time);
    // Pull requests that can't be placed, or a declaration that isn't established, are blocks
    // the replay above already holds.
    if (open.status !== "complete") continue;
    for (const number of open.numbers) {
      const item = pulls.pulls.find((p) => p.number === number);
      const declared = declaredOf(number);
      if (item === undefined || declared.status !== "complete") continue;
      const tip = landingBase(item.base?.ref, event.entry.time);
      const objects = tip === null ? "unknown" : objectsFor(tip, event.entry.after);
      // A comparison that couldn't be read is a check to retry, never a block: only a deny from a
      // base that was read stops the branch until it is acknowledged (#127 review).
      const unreadable =
        objects === "unknown" || (Array.isArray(objects) && objects.some((o) => o?.content?.encoding === "unknown"));
      if (unreadable) {
        unreadLandings.push({
          check: "landing",
          pull: number,
          action: "pr.update-draft",
          decision: "unknown",
          withinCurrentGrant: null,
          reason:
            tip === null
              ? `pull request #${number}'s base when activity ${event.entry.id} landed can't be established`
              : `the change from pull request #${number}'s base at the landing, ${tip}, to ${event.entry.after} couldn't be read`,
          authorization: null,
        });
        continue;
      }
      const target = {
        type: "pull-request",
        number,
        draft: true,
        author: authorOf(item, opener, current, appOf(item)),
      };
      const actor = evaluatorActor(event.role, subjectOf(event, appOf), current);
      const record = evaluate("pr.update-draft", actor, target, objects, declared.kind);
      const decision = decisionOf(record);
      if (decision.decision === "allow") continue;
      const block = blockOf({
        decision: {
          event: { kind: "landing", entry: event.entry.id, pull: number },
          action: "pr.update-draft",
          actor: { role: event.role.role, entry: event.role.entry ?? null },
          ...decision,
          reason: `the cumulative change at the landing, against ${tip ?? "a base that can't be established"}: ${record.reason ?? "denied"}`,
          authorization: record,
        },
        event,
        evaluation: { action: "pr.update-draft", pull: number },
      });
      block.clearance = await acknowledgement(block, {
        reviewsOf: (n) => reviews.get(n),
        branchPulls: pulls.pulls.map((p) => p.number),
        roleOf: (account) => classify({ via: "review-author", ...account }),
        writeAccess: (account) => readers.activity.writeAccess(repo, account),
        contains: (sha, tipSha) => readers.activity.contains(repo, sha, tipSha),
      });
      blocks.push(block);
    }
  }
  return { status: "complete", blocks, unread: unreadLandings };
}

/**
 * A pull request's opener as the evaluator's target fact; `opener(item)` is its role. `"unknown"`
 * when the opener couldn't be classified, never its author in its place (#126 review).
 */
export function authorOf(item, opener, current, app = item?.app) {
  if (!item) return "unknown";
  const role = opener(item);
  if (role?.role === "unknown") return "unknown";
  // An opener through an App is that App, never its author in its place, as agent check's
  // authorFact has it: a former App stays an App, one that can't be represented is unknown.
  if (role?.via === "pull-request-app") {
    const viaApp = evaluatorActor(role, app, current);
    return viaApp?.type === "app" ? { type: "app", appId: viaApp.appId, botUserId: viaApp.botUserId } : "unknown";
  }
  const actor = evaluatorActor(role, item.author, current);
  if (actor?.type === "app") return { type: "app", appId: actor.appId, botUserId: actor.botUserId };
  if (item.author?.type === "User" && Number.isSafeInteger(item.author.id)) return { type: "user", id: item.author.id };
  return "unknown";
}

// The envelope resolver's notes for a record denied on an envelope source, kept beside the record
// rather than in it: the authorization record is a published, digested contract.
const ENVELOPE_FACT = /^envelopeSources\./;
const envelopeNotes = new WeakMap();

/**
 * A check's form: the evaluator's record as a decision, with what it judged. A deny on an envelope
 * source also carries `notes`, why that source couldn't be resolved.
 */
function checkOf(name, action, record) {
  const check = {
    check: name,
    action,
    ...decisionOf(record),
    reason: record.reason ?? "allowed",
    authorization: record,
  };
  const notes = envelopeNotes.get(record);
  return notes === undefined ? check : { ...check, notes: [...notes] };
}

/** A failing check as one line of the answer's `reasons`, with its notes. */
const reasonOf = (c) => `${c.check}: ${c.reason}${c.notes?.length ? ` (${c.notes.join("; ")})` : ""}`;

/**
 * Before a write: may `actor` (the evaluator's actor, authenticated by the caller) make `write`?
 * `write` is `{ type: "push", branch, expectedHead, head, kind }` (expectedHead null for a new
 * branch) or `{ type: "open", branch, base, head, draft, kind }`. `root` is the clone holding the
 * write's commits. An opening is judged at the branch's head as read now, never one the caller
 * names in its place: `head` must be it (#127 review). The push, update and cumulative checks use
 * the kind the open pull requests declare, and each cumulative check that pull request's own base.
 * Never throws for a failed read.
 */
export async function revalidate({
  repository,
  actor,
  write,
  root,
  readers,
  env = {},
  assumptions = UNESTABLISHED,
  loadGrants,
}) {
  if (write.type === "open" && (typeof write.head !== "string" || write.head === "")) {
    return {
      decision: "unknown",
      retry: false,
      permanent: false,
      reasons: ["an opening names no head"],
      blocks: [],
      checks: [],
    };
  }
  // An opening expects the head it names: a branch that moved, or doesn't exist, is unknown.
  const expectedHead = write.type === "push" ? write.expectedHead : write.head;
  const state = await assess({
    repository,
    branch: write.branch,
    expectedHead,
    root,
    readers,
    env,
    assumptions,
    loadGrants,
  });
  if (state.done) return state.done;
  const replay = await replayBlocks(state, {
    readers,
    repository,
    branch: write.branch,
    root,
    kind: write.kind,
    assumptions,
  });
  if (replay.status !== "complete") {
    return { decision: "unknown", retry: true, permanent: false, reasons: [replay.reason], blocks: [], checks: [] };
  }
  const { repo, pulls, evaluate } = state;
  const objectsFor = state.objectReaderOf(root);
  const checks = [...replay.unread];
  const baseRef = write.type === "open" ? write.base : state.defaultBranch;
  const tip = await headOf(readers, repo, baseRef);
  const fromBase = async (head) => {
    if (tip === null) return "unknown";
    let merged;
    try {
      merged = await readers.activity.mergeBase(repo, head, tip);
    } catch {
      return "unknown";
    }
    if (typeof merged?.sha !== "string") return "unknown";
    const found = objectsFor(merged.sha, head);
    return Array.isArray(found) && found.length === 0 ? "unknown" : found;
  };

  if (write.type === "open") {
    const objects = await fromBase(write.head);
    // ci-kit only ever opens a draft: the requested state, as `agent authorize` gives it.
    const target = { type: "pull-request", draft: true };
    if (write.draft !== true) {
      checks.push({
        check: "opening",
        action: "pr.open-draft",
        decision: "deny",
        withinCurrentGrant: false,
        reason: "an agent may open a pull request only as a draft",
        authorization: null,
      });
    } else {
      checks.push(checkOf("opening", "pr.open-draft", evaluate("pr.open-draft", actor, target, objects, write.kind)));
    }
  } else {
    const protectedBranch = await protectionOf(readers.context, repository, write.branch);
    // A new branch is a creation judged on its own: its difference from the current base.
    const own = write.expectedHead === null ? await fromBase(write.head) : objectsFor(write.expectedHead, write.head);
    const open = pulls.pulls.filter((p) => p.state === "open");
    const kind = writeKindOf(open, write.kind);
    checks.push(
      kind.status !== "complete"
        ? declarationCheck("push", "branch.push-draft", kind)
        : checkOf(
            "push",
            "branch.push-draft",
            evaluate(
              "branch.push-draft",
              actor,
              { type: "branch", branch: write.branch, protected: protectedBranch },
              own,
              kind.kind
            )
          )
    );
    for (const item of open) {
      const target = {
        type: "pull-request",
        number: item.number,
        draft: item.draft,
        author: authorOf(
          item,
          (one) => openerOf(one, { classify: state.classify, appOf: state.appOf }),
          state.current,
          state.appOf(item)
        ),
      };
      // Each pull request's checks use its own declared kind.
      const declared = declaredKind(item);
      // The cumulative check, a write precondition: the pull request's own base tip to the
      // resulting head, as `confirm` judges it (#127 review).
      const itemTip = await headOf(readers, repo, item.base?.ref);
      if (declared.status !== "complete") {
        checks.push(declarationCheck("update", "pr.update-draft", declared, { pull: item.number }));
        checks.push(declarationCheck("cumulative", "pr.update-draft", declared, { pull: item.number, base: itemTip }));
        continue;
      }
      checks.push({
        pull: item.number,
        ...checkOf("update", "pr.update-draft", evaluate("pr.update-draft", actor, target, own, declared.kind)),
      });
      const cumulative = itemTip === null ? "unknown" : objectsFor(itemTip, write.head);
      checks.push({
        pull: item.number,
        base: itemTip,
        ...checkOf(
          "cumulative",
          "pr.update-draft",
          evaluate("pr.update-draft", actor, target, cumulative, declared.kind)
        ),
      });
    }
  }
  const permanent = replay.blocks.some((b) => b.clearance.permanent === true);
  const decision = overall(checks, replay.blocks);
  return {
    decision,
    retry: decision === "unknown",
    permanent,
    reasons: [
      ...replay.blocks.filter((b) => b.clearance.status !== "cleared").map((b) => `${b.action}: ${b.reason}`),
      ...checks.filter((c) => c.decision !== "allow").map(reasonOf),
    ],
    blocks: replay.blocks,
    checks,
  };
}

/**
 * After a write to `branch` that should have left its head at `head`: is everything still within
 * the grant? The landed push is in the replay now, judged by its time against each pull request's
 * draft history; each pull request open on the branch must still be a draft (a ready one is a
 * hand-off, and writes stop); and the cumulative change is judged against the base it landed on.
 * A read that fails leaves the push unconfirmed: `unknown`, and nothing more is written.
 */
export async function confirm({
  repository,
  actor,
  branch,
  head,
  kind,
  root,
  readers,
  env = {},
  assumptions = UNESTABLISHED,
  loadGrants,
}) {
  if (typeof head !== "string" || head === "") {
    // Without the head the push should have left, a moved branch can't be told apart (#127 review).
    return {
      decision: "unknown",
      retry: false,
      permanent: false,
      reasons: ["the write names no head"],
      blocks: [],
      checks: [],
    };
  }
  const state = await assess({ repository, branch, expectedHead: head, root, readers, env, assumptions, loadGrants });
  if (state.done) return state.done;
  const replay = await replayBlocks(state, { readers, repository, branch, root, kind, assumptions });
  if (replay.status !== "complete") {
    return { decision: "unknown", retry: true, permanent: false, reasons: [replay.reason], blocks: [], checks: [] };
  }
  const { repo, pulls, evaluate } = state;
  // The branch state confirms the write only through the entry for this agent's push (#127 review).
  const landing = landingOf(state, actor);
  const objectsFor = state.objectReaderOf(root);
  const checks = [...replay.unread];
  // An unattributed landing is an unknown check beside the replay's blocks, which keep their own
  // recovery (a permanent block stays permanent), never an answer that drops them (#127 review).
  if (landing.status !== "complete") {
    checks.push({
      check: "landing",
      action: "branch.push-draft",
      decision: "unknown",
      withinCurrentGrant: null,
      reason: landing.reason,
      authorization: null,
    });
  }
  const open = pulls.pulls.filter((p) => p.state === "open");
  // Each base as it was when the push landed, by the same rule as a creation's baseline (rule (a),
  // which needs A1), never the tip read now: a base that moved and moved back between the landing
  // and this call would hide what the landing brought in (#127 review).
  const baselineFor = await readBaselines({
    readers,
    repo,
    repository,
    refs: open.map((item) => item.base?.ref),
    assumptions,
  });
  const landedOn = (ref) => {
    if (landing.status !== "complete") return null;
    const read = baselineFor(ref);
    if (read.status !== "complete") return null;
    const found = creationBaseline({
      creation: { time: landing.entry.time },
      baseline: read.evidence.baseline,
      repositoryActivity: read.evidence.repositoryActivity,
      assumptions,
    });
    return found.status === "complete" && typeof found.tip === "string" ? found.tip : null;
  };
  for (const item of open) {
    if (item.draft !== true) {
      checks.push({
        check: "hand-off",
        pull: item.number,
        action: "pr.update-draft",
        decision: "deny",
        withinCurrentGrant: false,
        reason: "the pull request is ready for review: an agent never writes past a hand-off",
        authorization: null,
      });
      continue;
    }
    const tip = landedOn(item.base?.ref);
    const target = {
      type: "pull-request",
      number: item.number,
      draft: true,
      author: authorOf(
        item,
        (one) => openerOf(one, { classify: state.classify, appOf: state.appOf }),
        state.current,
        state.appOf(item)
      ),
    };
    // The pull request's own declared kind, as `revalidate` judges it (#127 review).
    const declared = declaredKind(item);
    checks.push(
      declared.status !== "complete"
        ? declarationCheck("cumulative", "pr.update-draft", declared, { pull: item.number, base: tip })
        : {
            pull: item.number,
            base: tip,
            ...checkOf(
              "cumulative",
              "pr.update-draft",
              evaluate(
                "pr.update-draft",
                actor,
                target,
                tip === null ? "unknown" : objectsFor(tip, head),
                declared.kind
              )
            ),
          }
    );
  }
  const decision = overall(checks, replay.blocks);
  return {
    decision,
    retry: decision === "unknown",
    permanent: replay.blocks.some((b) => b.clearance.permanent === true),
    reasons: [
      ...replay.blocks.filter((b) => b.clearance.status !== "cleared").map((b) => `${b.action}: ${b.reason}`),
      ...checks.filter((c) => c.decision !== "allow").map(reasonOf),
    ],
    blocks: replay.blocks,
    checks,
  };
}
