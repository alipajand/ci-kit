/**
 * The deterministic replay R15's `agent check` and revalidation share (R15, "Revalidation before
 * every mutation", "An unconfirmed push" and `agent check` steps 5 to 8; #113). Pure: no I/O, no
 * clock, no environment. It takes the evidence src/agent/activity.mjs read, each with its status,
 * and reconstructs what happened on a branch and its pull requests:
 *
 * - each pull request's open intervals, from its complete transition history (`openIntervals`),
 *   never from `created_at` and `closed_at` alone, which GitHub clears on a reopening;
 * - each pull request's draft state over time (`draftHistory`);
 * - whether the activity listing has caught up with the branch's head, from every activity type
 *   on the head ref (`headCheck`);
 * - the completeness witnesses W1 and W2 and the creation-baseline rules (a) and (b), each only
 *   under the retention assumptions it needs (`nameWitness`, `coverageWitness`,
 *   `creationBaseline`);
 * - the agent events and the evaluations each needs (`agentEvents`, `evaluations`).
 *
 * Times are GitHub's, to the second. Two times in the same second can't be ordered, so an event
 * that falls in the same second as a transition it must be ordered against is `unknown`.
 *
 * Every function answers `{ status: "complete" | "unknown", … }`, and an `unknown` carries a
 * reason. Nothing here turns an incomplete or ambiguous history into a decision.
 */

/**
 * The retention assumptions (R15, "The retention assumption"; #113, section 2). A is split in two
 * because the witnesses need different parts of it:
 *
 * - `gapFree` (A1): a ref's retained activity has no interior gap, from its newest entry to its
 *   oldest retained one. W1 needs it: a missing push between a creation and the head would
 *   otherwise go unreplayed. Creation rule (a) needs it too.
 * - `ageUniform` (A2): GitHub drops activity only by age, from the old end, uniformly across
 *   refs. W2 (coverage back to a time) needs it with A1, and so does creation rule (b).
 *
 * GitHub documents neither (docs/evidence/activity-trial/). Production passes `UNESTABLISHED`,
 * so every rule that needs them is `unknown`; tests pass them to exercise the conditional rules.
 */
export const UNESTABLISHED = Object.freeze({ gapFree: false, ageUniform: false });

/** Activity types that write the head ref's content as a push does. */
const PUSH_TYPES = new Set(["push", "force_push", "branch_creation"]);
const MERGE_TYPES = new Set(["pr_merge", "merge_queue_merge"]);
const AGENT_ROLES = new Set(["current-agent", "former-agent", "agent-unmatched"]);

const unknown = (reason, extra = {}) => Object.freeze({ status: "unknown", reason, ...extra });

/**
 * Whether time `t` is strictly before `u`: `true`, `false`, or `"unknown"` when they fall in the
 * same second (GitHub's precision) and so can't be ordered.
 */
export function earlier(t, u) {
  if (!Number.isFinite(t) || !Number.isFinite(u)) return "unknown";
  if (Math.floor(t / 1000) === Math.floor(u / 1000)) return "unknown";
  return t < u;
}

/**
 * Whether `chosen` is the last entry before a point only by listing order: another entry in its
 * second ends at another commit, or is a deletion or an unrecognized type. The order within a
 * second isn't documented (src/agent/activity.mjs), so such a pair can't be ordered (#113 review).
 */
function tiedInSecond(entries, chosen) {
  return entries.some(
    (entry) =>
      entry !== chosen &&
      earlier(entry.time, chosen.time) === "unknown" &&
      (entry.after !== chosen.after || entry.type === "branch_deletion" || entry.type === "unrecognized")
  );
}

/** The events of a timeline, checked: complete, nothing unrecognized, in time order. */
function timelineEvents(timeline) {
  if (timeline?.status !== "complete" || !Array.isArray(timeline.events)) {
    return unknown(`the timeline wasn't read completely${timeline?.reason ? ` (${timeline.reason})` : ""}`);
  }
  if (Array.isArray(timeline.unrecognized) && timeline.unrecognized.length > 0) {
    return unknown("the timeline holds an event type ci-kit doesn't recognize, which could be a transition");
  }
  const timed = timeline.events.filter((event) => event.time !== undefined);
  for (let at = 1; at < timed.length; at++) {
    if (timed[at].time < timed[at - 1].time) return unknown("the timeline isn't in time order");
  }
  return { status: "complete", events: timeline.events };
}

/**
 * A pull request's open intervals, `[{ from, to }]` (`to` null while open), from its opening and
 * each `closed`, `merged` and `reopened` event. A merge closes it, and GitHub records `merged` and
 * `closed` together. Unknown when the timeline isn't complete, holds an unrecognized event, closes
 * a closed pull request or reopens an open one, starts before the opening, or ends in a state
 * other than the pull request's own.
 */
export function openIntervals(pull, timeline) {
  if (!Number.isFinite(pull?.createdAt) || !["open", "closed"].includes(pull?.state)) {
    return unknown("the pull request wasn't read");
  }
  const read = timelineEvents(timeline);
  if (read.status !== "complete") return read;
  const intervals = [];
  let from = pull.createdAt;
  let closedBy = null;
  for (const event of read.events) {
    if (!["closed", "merged", "reopened"].includes(event.type)) continue;
    if (event.time < pull.createdAt) return unknown("a transition comes before the pull request was opened");
    if (event.type === "reopened") {
      if (from !== null) return unknown("the timeline reopens an open pull request");
      from = event.time;
      closedBy = null;
      continue;
    }
    if (from !== null) {
      intervals.push({ from, to: event.time });
      from = null;
      closedBy = event;
      continue;
    }
    // `merged` and `closed` are one transition when they share a second and differ in type.
    const pair =
      closedBy !== null &&
      closedBy.type !== event.type &&
      Math.floor(closedBy.time / 1000) === Math.floor(event.time / 1000);
    if (!pair) return unknown("the timeline closes a closed pull request");
    closedBy = null;
  }
  if (from !== null) intervals.push({ from, to: null });
  if ((from !== null) !== (pull.state === "open")) {
    return unknown("the timeline doesn't end in the pull request's state: it lags behind it");
  }
  return Object.freeze({ status: "complete", intervals: Object.freeze(intervals.map(Object.freeze)) });
}

/**
 * Whether the pull request was open at time `t`: `true`, `false` or `"unknown"` (an unknown
 * history, or `t` in the same second as an opening, closing or reopening).
 */
export function openAt(intervals, t) {
  if (intervals?.status !== "complete") return "unknown";
  let open = false;
  for (const { from, to } of intervals.intervals) {
    const afterStart = earlier(from, t);
    const beforeEnd = to === null ? true : earlier(t, to);
    if (afterStart === "unknown" || beforeEnd === "unknown") return "unknown";
    if (afterStart && beforeEnd) open = true;
  }
  return open;
}

/**
 * A pull request's draft history: `{ opening, periods: [{ from, draft, actor }], baseChanged }`, from its
 * current draft state and its `ready_for_review` and `convert_to_draft` events, undone from the
 * current state to find the opening state and replayed forward. Unknown when the timeline isn't
 * complete, the transitions don't alternate, or one comes before the opening.
 */
export function draftHistory(pull, timeline) {
  if (!Number.isFinite(pull?.createdAt) || typeof pull?.draft !== "boolean") {
    return unknown("the pull request's draft state wasn't read");
  }
  const read = timelineEvents(timeline);
  if (read.status !== "complete") return read;
  const transitions = read.events.filter(
    (event) => event.type === "ready_for_review" || event.type === "convert_to_draft"
  );
  let draft = pull.draft;
  for (const event of [...transitions].reverse()) {
    if (event.time < pull.createdAt) return unknown("a draft transition comes before the pull request was opened");
    if ((event.type === "ready_for_review") === draft) {
      return unknown("the draft transitions don't alternate");
    }
    draft = event.type === "ready_for_review";
  }
  const periods = [{ from: pull.createdAt, draft, actor: null, transition: "opened" }];
  for (const event of transitions) {
    periods.push({
      from: event.time,
      draft: event.type === "convert_to_draft",
      actor: event.actor,
      transition: event.type,
    });
  }
  return Object.freeze({
    status: "complete",
    opening: draft ? "draft" : "ready",
    periods: Object.freeze(periods.map(Object.freeze)),
    transitions: Object.freeze(transitions.map((event) => Object.freeze({ ...event }))),
    // Whether the base branch changed after the opening, by a person or by GitHub's retarget of a
    // stacked pull request: the REST timeline doesn't say from what, so the opening's base is then
    // not established (#125 review).
    baseChanged: read.events.some(
      (event) => event.type === "base_ref_changed" || event.type === "automatic_base_change_succeeded"
    ),
  });
}

/** The draft state at time `t`, after the opening: `true`, `false` or `"unknown"`. */
export function draftAt(history, t) {
  if (history?.status !== "complete") return "unknown";
  let state = "unknown";
  for (const period of history.periods) {
    const after = earlier(period.from, t);
    if (after === "unknown") return "unknown";
    if (after) state = period.draft;
  }
  return state;
}

/**
 * Whether the head ref's activity has caught up with the branch's head (#113, finding 5): the
 * newest entry of any type (`push`, `force_push`, `pr_merge`, `merge_queue_merge`,
 * `branch_creation`, `branch_deletion`) must end at the head: its `after`, or no branch after a
 * deletion. A person's merge is no agent event, but it moves the head and so counts here.
 *
 * `{ status: "complete", head, empty }` when it has; otherwise `unknown`: a listing that isn't
 * complete, an activity type ci-kit doesn't recognize anywhere in it, an existing branch with no
 * retained activity, entries in the newest second that end differently, or a newest entry
 * that doesn't end at the head (the listing lags, or something moved that it doesn't show).
 */
export function headCheck(activity, head) {
  if (activity?.status !== "complete" || !Array.isArray(activity.entries)) {
    return unknown(`the head ref's activity wasn't read completely${activity?.reason ? ` (${activity.reason})` : ""}`);
  }
  if (head?.sha === undefined && head?.absent !== true) {
    return unknown(`the branch's head wasn't read${head?.unknown ? ` (${head.unknown})` : ""}`);
  }
  if (activity.entries.some((entry) => entry.type === "unrecognized")) {
    return unknown("the head ref's activity holds a type ci-kit doesn't recognize");
  }
  const [newest] = activity.entries;
  if (newest === undefined) {
    return head.absent === true
      ? Object.freeze({ status: "complete", head: null, empty: true })
      : unknown("the branch exists and has no retained activity");
  }
  // The reader guarantees finite times, newest first; evidence built another way is checked here,
  // since a missing time would empty the newest-second group below (#125 review).
  for (let at = 0; at < activity.entries.length; at++) {
    const time = activity.entries[at].time;
    if (!Number.isFinite(time)) return unknown("an activity entry has no time");
    if (at > 0 && time > activity.entries[at - 1].time) return unknown("the head ref's activity isn't newest first");
  }
  const ends = (entry) => (entry.type === "branch_deletion" ? null : entry.after);
  // Every entry in the newest second, not only the next one: GitHub's order within a second isn't
  // documented, so [A, A, B] and [A, B, A] must be judged alike (#125 review).
  const second = Math.floor(newest.time / 1000);
  const sameSecond = activity.entries.filter((entry) => Math.floor(entry.time / 1000) === second);
  if (sameSecond.some((entry) => ends(entry) !== ends(newest))) {
    return unknown("entries in one second, the newest, end at different commits");
  }
  const expected = ends(newest);
  const actual = head.absent === true ? null : head.sha;
  if (expected !== actual) {
    return unknown("the newest activity doesn't end at the branch's head: the listing lags, or misses a change");
  }
  return Object.freeze({ status: "complete", head: actual, empty: false });
}

/**
 * W1, the branch name's history (R15, "An unconfirmed push"; #113, section 2). Complete in two
 * cases only: (i) the name doesn't exist, its listing is empty and no pull request ever had it as
 * its head (`fresh`); (ii) the oldest retained entry is a `branch_creation` and no pull request
 * with that head was created before it (`creation`). Every other case is incomplete history, and
 * `permanent` says the agent's writes to the name stop for good: a retry can't help. A read that
 * failed isn't permanent. W1 needs A1 (`gapFree`).
 */
export function nameWitness({ activity, head, pulls, assumptions = UNESTABLISHED }) {
  if (assumptions?.gapFree !== true) {
    return unknown("W1 needs gap-free retained activity (assumption A1), which isn't established", {
      permanent: false,
      assumption: "A1",
    });
  }
  if (activity?.status !== "complete")
    return unknown("the branch name's activity wasn't read completely", { permanent: false });
  if (pulls?.status !== "complete")
    return unknown("the branch's pull requests weren't listed completely", { permanent: false });
  if (head?.sha === undefined && head?.absent !== true)
    return unknown("the branch's head wasn't read", { permanent: false });
  const entries = activity.entries;
  if (entries.length === 0) {
    if (head.absent === true && pulls.pulls.length === 0) return Object.freeze({ status: "complete", case: "fresh" });
    return unknown(
      head.absent === true
        ? "a pull request had this head, but the name has no retained activity"
        : "the branch exists and has no retained activity",
      { permanent: true }
    );
  }
  const oldest = entries.at(-1);
  if (oldest.type !== "branch_creation") {
    return unknown("the oldest retained entry for the name isn't its creation", { permanent: true });
  }
  for (const pull of pulls.pulls) {
    const after = earlier(oldest.time, pull.createdAt);
    if (after !== true) {
      return unknown(
        after === "unknown"
          ? "a pull request was created in the same second as the oldest creation"
          : "a pull request with this head was created before the oldest retained creation",
        { permanent: true }
      );
    }
  }
  return Object.freeze({ status: "complete", case: "creation", creation: oldest });
}

/**
 * W2, coverage back to time `t`: the repository's unfiltered activity, read to its end, holds an
 * entry strictly older than `t`. `covered`, `not-covered`, or `unknown`. Needs A1 and A2.
 */
export function coverageWitness({ repositoryActivity, time, assumptions = UNESTABLISHED }) {
  if (assumptions?.gapFree !== true || assumptions?.ageUniform !== true) {
    return unknown("W2 needs assumptions A1 and A2, which aren't established", { assumption: "A2" });
  }
  if (repositoryActivity?.status !== "complete") return unknown("the repository's activity wasn't read completely");
  return Object.freeze({
    status: "complete",
    coverage: repositoryActivity.entries.some((entry) => earlier(entry.time, time) === true)
      ? "covered"
      : "not-covered",
  });
}

/**
 * The baseline tip for a branch creation (R15, `agent check` step 6). The baseline branch must be
 * protected. (a) The tip is the `after` of the last activity of any type on the baseline branch
 * before the creation, ordered against it; a deletion or a type ci-kit doesn't recognize there is
 * `unknown`. (b) Otherwise, when the baseline branch has no activity of any type from the creation
 * until now and W2 covers the creation's time, the current tip. Rule (a) needs A1, and rule (b)
 * needs A1 and A2 (through W2); until they are established every creation is `unknown`. A later tip is never
 * substituted except as (b) proves it unchanged, and today's base never stands in for an unknown
 * baseline.
 */
export function creationBaseline({ creation, baseline, repositoryActivity, assumptions = UNESTABLISHED }) {
  if (baseline?.protected !== true) {
    return unknown(
      baseline?.protected === false
        ? "the baseline branch isn't protected"
        : "the baseline branch's protection wasn't read"
    );
  }
  if (assumptions?.gapFree !== true) {
    return unknown("creation rule (a) needs assumption A1, and rule (b) A1 and A2, which aren't established", {
      assumption: "A1",
    });
  }
  if (baseline.activity?.status !== "complete") return unknown("the baseline branch's activity wasn't read completely");
  const entries = baseline.activity.entries;
  let prior = null;
  let later = false;
  for (const entry of entries) {
    const order = earlier(entry.time, creation.time);
    if (order === "unknown") return unknown("baseline activity falls in the creation's second");
    if (order === true && prior === null) prior = entry;
    if (order === false) later = true;
  }
  if (prior !== null) {
    if (tiedInSecond(entries, prior)) {
      return unknown("two baseline entries in one second before the creation end differently, and can't be ordered");
    }
    if (prior.type === "branch_deletion" || prior.type === "unrecognized") {
      return unknown("the baseline branch's last activity before the creation is a deletion or unrecognized");
    }
    return Object.freeze({ status: "complete", rule: "a", tip: prior.after });
  }
  if (later || entries.some((entry) => entry.type === "unrecognized")) {
    return unknown("the baseline branch moved after the creation, and no earlier activity establishes its tip");
  }
  const coverage = coverageWitness({ repositoryActivity, time: creation.time, assumptions });
  if (coverage.status !== "complete") return coverage;
  if (coverage.coverage !== "covered") return unknown("the repository's activity doesn't reach back to the creation");
  if (typeof baseline.tip !== "string") return unknown("the baseline branch's tip wasn't read");
  return Object.freeze({ status: "complete", rule: "b", tip: baseline.tip });
}

/**
 * A pull request's opening head (R15, "Opening a pull request is judged on its own"): the `after`
 * of the last activity of any type on the branch before its `created_at`, ordered against it. A
 * deletion, an unrecognized type, an entry in the opening's second, another entry in the chosen
 * entry's second that ends elsewhere, an incomplete listing or no earlier activity at all is
 * `unknown`.
 */
export function openingHead(pull, activity) {
  if (activity?.status !== "complete") return unknown("the branch's activity wasn't read completely");
  for (const entry of activity.entries) {
    const order = earlier(entry.time, pull.createdAt);
    if (order === "unknown") return unknown("activity falls in the opening's second");
    if (order === false) continue;
    if (entry.type === "branch_deletion" || entry.type === "unrecognized" || entry.after === null) {
      return unknown("the last activity before the opening doesn't establish a head");
    }
    if (tiedInSecond(activity.entries, entry)) {
      return unknown("two entries in one second before the opening end differently, and can't be ordered");
    }
    return Object.freeze({ status: "complete", head: entry.after, entry: entry.id });
  }
  return unknown("no retained activity comes before the opening");
}

/**
 * The pull requests whose head was the branch when time `t` fell: `{ status, numbers }`. A pull
 * request opened after `t` isn't in the set whatever its history; any other whose open state at
 * `t` can't be established makes the set `unknown`.
 */
export function pullsAt(pulls, intervalsOf, t) {
  if (pulls?.status !== "complete") return unknown("the branch's pull requests weren't listed completely");
  const numbers = [];
  for (const pull of pulls.pulls) {
    const opened = earlier(pull.createdAt, t);
    if (opened === false) continue;
    const open = opened === "unknown" ? "unknown" : openAt(intervalsOf(pull.number), t);
    if (open === "unknown")
      return unknown(`pull request #${pull.number}'s open state at the push can't be established`);
    if (open) numbers.push(pull.number);
  }
  return Object.freeze({ status: "complete", numbers: Object.freeze(numbers) });
}

/**
 * The agent events on a branch and its pull requests, oldest first (R15, "An agent event"):
 * each push (push, force push, creation) by an agent identity, each merge into the head by one
 * (a hard deny: `pr.merge`), each deletion by one, and each pull request an agent opened.
 * `roleOf(account)` gives an activity actor's role (`classifyIdentity`), and `openerOf(pull)`
 * the opener's. A merge or a push by a person is no agent event; its content still reaches the
 * cumulative check. An activity actor whose role is `unknown` makes the events `unknown`: a push
 * is the branch's. An opener whose role is `unknown` is that pull request's alone: its opening is
 * an event with that role, which `evaluations` answers `unknown`, and every other event is still
 * built (#126 review). A caller must keep that pull request's updates off allow too, since whether
 * the agent opened it isn't established.
 */
export function agentEvents({ activity, pulls, roleOf, openerOf }) {
  if (activity?.status !== "complete") return unknown("the branch's activity wasn't read completely");
  if (pulls?.status !== "complete") return unknown("the branch's pull requests weren't listed completely");
  const events = [];
  for (const entry of [...activity.entries].reverse()) {
    const role = roleOf(entry.actor);
    if (role?.role === "unknown") return unknown(`activity ${entry.id}'s actor couldn't be classified`);
    if (!AGENT_ROLES.has(role?.role)) continue;
    const kind = PUSH_TYPES.has(entry.type)
      ? entry.type === "branch_creation"
        ? "creation"
        : "push"
      : MERGE_TYPES.has(entry.type)
        ? "merge"
        : entry.type === "branch_deletion"
          ? "deletion"
          : "unrecognized";
    events.push({ kind, time: entry.time, entry, role });
  }
  for (const pull of pulls.pulls) {
    const role = openerOf(pull);
    if (role?.role === "unknown" || AGENT_ROLES.has(role?.role)) {
      events.push({ kind: "opening", time: pull.createdAt, pull, role });
    }
  }
  events.sort((a, b) => a.time - b.time || (a.kind === "opening") - (b.kind === "opening"));
  return Object.freeze({ status: "complete", events: Object.freeze(events.map(Object.freeze)) });
}

/**
 * The evaluations one agent event needs, each with the action, its target facts and where its
 * changed objects come from, or `unknown` with a reason. `context` holds the branch, its
 * protection, the pull requests, their intervals and draft histories, the activity, the baseline
 * evidence for a creation, and the assumptions.
 *
 * - A push: `branch.push-draft` over its own direct tree difference (`before`..`after`, never a
 *   merge-base comparison), and `pr.update-draft` for each pull request open when it landed, with
 *   the draft state at that time and the pull request's opener.
 * - A creation: as a push, over the difference from its trusted baseline (`creationBaseline`, then
 *   the merge base of `after` with that tip); never against today's base.
 * - An opening: `pr.open-draft` for its opener, over the difference from the merge base of the
 *   reconstructed opening head with the base branch, with the draft state its draft history
 *   establishes. A non-draft opening, once established, needs no head or base: its objects are
 *   `none`, and the caller denies it on its draft state.
 * - A merge by an agent is `pr.merge`, which no grant reaches; a deletion is `unknown`, since the
 *   taxonomy models no branch deletion.
 * - An opening whose opener couldn't be classified is `unknown`, and only it.
 */
export function evaluations(event, context) {
  const actor = event.role;
  if (event.kind === "merge") {
    return [
      { action: "pr.merge", actor, objects: { kind: "none" }, target: { type: "branch", branch: context.branch } },
    ];
  }
  if (event.kind === "deletion" || event.kind === "unrecognized") {
    return [unknown("the taxonomy models no branch deletion or unrecognized activity", { action: null, actor })];
  }
  if (event.kind === "opening") {
    const which = { action: "pr.open-draft", actor, pull: event.pull.number };
    // An opener that couldn't be classified may be a person's: nothing about the opening is
    // decided, not even a non-draft deny (#126 review).
    if (actor?.role === "unknown") {
      return [unknown(`pull request #${event.pull.number}'s opener couldn't be classified`, which)];
    }
    const history = context.draftOf?.(event.pull.number);
    // A non-draft opening the complete draft history establishes, and the caller agrees with, is
    // decided by its draft state alone: it needs no opening head, base or baseline, so none of
    // those being unread can turn the established deny into an unknown (#126 review).
    if (
      history?.status === "complete" &&
      history.opening === "ready" &&
      context.openedAsDraft?.(event.pull) === false
    ) {
      return [
        {
          ...which,
          objects: { kind: "none" },
          target: { type: "pull-request", number: event.pull.number, draft: false, requestedDraft: false },
        },
      ];
    }
    const head = openingHead(event.pull, context.activity);
    if (head.status !== "complete") return [unknown(head.reason, which)];
    // The comparison at the opening needs the base it opened against: today's base is that one
    // only when the timeline, read completely, shows no base change since (#125 review).
    if (history?.status !== "complete") {
      const why = history?.reason ? ` (${history.reason})` : "";
      return [
        unknown(`the pull request's draft history isn't established${why}, so its opening base isn't either`, which),
      ];
    }
    // Only an explicit `false` is no base change: a history without the field isn't evidence.
    if (history.baseChanged !== false) {
      return [
        unknown(
          "the pull request's base branch changed after it opened, or that wasn't read, so its opening base isn't established",
          which
        ),
      ];
    }
    // The target is the opening as it happened, from the draft history replay holds: a non-draft
    // opening stays false. The caller's `openedAsDraft` must agree with it, never override it, and
    // anything else is unknown, never assumed a draft (#125 review).
    const draft = history.opening === "draft" ? true : history.opening === "ready" ? false : "unknown";
    if (draft === "unknown" || context.openedAsDraft?.(event.pull) !== draft) {
      return [unknown("whether the pull request opened as a draft wasn't established", which)];
    }
    return [
      {
        ...which,
        objects: { kind: "merge-base", head: head.head, baseRef: event.pull.base.ref, at: event.pull.createdAt },
        target: { type: "pull-request", number: event.pull.number, draft, requestedDraft: draft },
      },
    ];
  }
  const list = [];
  const { entry } = event;
  let objects;
  if (event.kind === "creation") {
    const baseline = context.baselineOf?.(event) ?? unknown("no baseline evidence was read");
    const tip =
      baseline.status === "complete"
        ? creationBaseline({ creation: entry, ...baseline.evidence, assumptions: context.assumptions })
        : baseline;
    objects =
      tip.status === "complete"
        ? { kind: "merge-base", head: entry.after, tip: tip.tip, rule: tip.rule }
        : unknown(`the creation's baseline: ${tip.reason}`);
  } else if (entry.before === null || entry.after === null) {
    objects = unknown("a push without both commits");
  } else {
    objects = { kind: "direct", before: entry.before, after: entry.after };
  }
  const push = {
    action: "branch.push-draft",
    actor,
    entry: entry.id,
    objects,
    target: { type: "branch", branch: context.branch, protected: context.protected },
  };
  list.push(
    objects.status === "unknown"
      ? unknown(objects.reason, { action: "branch.push-draft", actor, entry: entry.id })
      : push
  );
  const open = pullsAt(context.pulls, context.intervalsOf, entry.time);
  if (open.status !== "complete") {
    list.push(unknown(open.reason, { action: "pr.update-draft", actor, entry: entry.id }));
    return list;
  }
  for (const number of open.numbers) {
    const pull = context.pulls.pulls.find((item) => item.number === number);
    const draft = draftAt(context.draftOf(number), entry.time);
    const evaluation = {
      action: "pr.update-draft",
      actor,
      entry: entry.id,
      pull: number,
      objects,
      target: { type: "pull-request", number, draft, author: pull.author },
    };
    list.push(
      objects.status === "unknown"
        ? unknown(objects.reason, { action: "pr.update-draft", actor, entry: entry.id, pull: number })
        : draft === "unknown"
          ? unknown(`pull request #${number}'s draft state at the push can't be established`, {
              action: "pr.update-draft",
              actor,
              entry: entry.id,
              pull: number,
            })
          : evaluation
    );
  }
  return list;
}

/**
 * Step 8, the ready transitions of a pull request: a `ready_for_review` by an agent identity is
 * `pr.mark-ready`, a deny; one by a person passes. Unknown when the history is, or when the pull
 * request isn't a draft and no `ready_for_review` event explains it (it was opened as a non-draft,
 * which for an agent's opening is separately a deny).
 */
export function readyTransitions(pull, history, roleOf) {
  if (history?.status !== "complete") return [unknown(history?.reason ?? "the draft history wasn't read")];
  const results = [];
  for (const transition of history.transitions) {
    if (transition.type !== "ready_for_review") continue;
    const role = roleOf(transition.actor);
    results.push(
      role?.role === "unknown"
        ? unknown("a ready transition's actor couldn't be classified", { event: transition.id })
        : AGENT_ROLES.has(role?.role)
          ? Object.freeze({
              status: "complete",
              decision: "deny",
              reason: "an agent identity marked the pull request ready (pr.mark-ready)",
              event: transition.id,
            })
          : Object.freeze({
              status: "complete",
              decision: "pass",
              reason: "a person marked the pull request ready",
              event: transition.id,
            })
    );
  }
  if (pull.draft === false && !history.transitions.some((transition) => transition.type === "ready_for_review")) {
    results.push(unknown("the pull request isn't a draft and no ready_for_review event explains it"));
  }
  return results;
}
