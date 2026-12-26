// R15's deterministic replay (src/agent/replay.mjs), shared by `agent check` and revalidation.
// Each block names the #113 finding or design rule it holds: open intervals (finding 1), the
// witnesses and retention (finding 2), every head-ref activity type (finding 5), draft history,
// creation baselines, per-event evaluations and ready transitions.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  UNESTABLISHED,
  agentEvents,
  coverageWitness,
  creationBaseline,
  draftAt,
  draftHistory,
  earlier,
  evaluations,
  headCheck,
  nameWitness,
  openAt,
  openIntervals,
  openingHead,
  pullsAt,
  readyTransitions,
} from "../src/agent/replay.mjs";

const ROOT = join(import.meta.dirname, "..");
const SHA = (char) => char.repeat(40);
const T = (minute) => Date.UTC(2026, 11, 1, 10, minute);
const ASSUMED = Object.freeze({ gapFree: true, ageUniform: true });
const PERSON = { id: 1, type: "User", login: "maintainer" };
const AGENT = { id: 2, type: "Bot", login: "docs-bot[bot]" };

const pull = (number, { createdAt = T(0), state = "open", draft = true, author = AGENT } = {}) => ({
  number,
  createdAt,
  state,
  draft,
  author,
  base: { ref: "main" },
});
const event = (type, minute, actor = PERSON, id = minute + 1000) => ({
  type,
  id,
  time: T(minute),
  actor,
  commit: null,
});
const timeline = (...events) => ({ status: "complete", events, unrecognized: [] });
const entry = (id, minute, type, after, { before = SHA("0"), actor = AGENT } = {}) => ({
  id,
  type,
  before: before === SHA("0") ? null : before,
  after,
  ref: "refs/heads/agent/x",
  time: T(minute),
  actor,
});
const activity = (...entries) => ({
  status: "complete",
  entries: entries.sort((a, b) => b.time - a.time),
  unrecognized: 0,
});

describe("agent replay: ordering", () => {
  it("orders only times in different seconds", () => {
    assert.equal(earlier(T(1), T(2)), true);
    assert.equal(earlier(T(2), T(1)), false);
    assert.equal(earlier(T(1), T(1) + 999), "unknown");
    assert.equal(earlier(T(1), NaN), "unknown");
  });
});

describe("agent replay: open intervals (#113 finding 1)", () => {
  const push = T(10);
  const intervalsOf = (number, history) => openIntervals(pull(number, { state: history.state }), history.timeline);

  it("closed before the push and reopened after it: not in the set", () => {
    const intervals = intervalsOf(1, { state: "open", timeline: timeline(event("closed", 5), event("reopened", 15)) });
    assert.equal(openAt(intervals, push), false);
  });

  it("open across the push: in the set", () => {
    assert.equal(openAt(intervalsOf(1, { state: "open", timeline: timeline() }), push), true);
  });

  it("closed and reopened before the push: in the set", () => {
    const intervals = intervalsOf(1, { state: "open", timeline: timeline(event("closed", 3), event("reopened", 6)) });
    assert.equal(openAt(intervals, push), true);
  });

  it("closed after the push: in the set", () => {
    assert.equal(openAt(intervalsOf(1, { state: "closed", timeline: timeline(event("closed", 20)) }), push), true);
  });

  it("merged after the push: in the set, with merged and closed as one transition", () => {
    const intervals = intervalsOf(1, {
      state: "closed",
      timeline: timeline(event("merged", 20), event("closed", 20, PERSON, 9)),
    });
    assert.equal(intervals.status, "complete");
    assert.deepEqual(intervals.intervals, [{ from: T(0), to: T(20) }]);
    assert.equal(openAt(intervals, push), true);
  });

  it("opened after the push: not in that push's set, so its opening is judged on its own", () => {
    const pulls = { status: "complete", pulls: [pull(1, { createdAt: T(20) })] };
    assert.deepEqual(pullsAt(pulls, () => openIntervals(pulls.pulls[0], timeline()), push).numbers, []);
  });

  it("is unknown for a capped, unreadable or unrecognized timeline, and never mutates the set", () => {
    for (const history of [
      { status: "unknown", reason: "cap", events: [] },
      null,
      { status: "complete", events: [], unrecognized: ["draft_teleported"] },
    ]) {
      const intervals = openIntervals(pull(1), history);
      assert.equal(intervals.status, "unknown");
      assert.equal(openAt(intervals, push), "unknown");
      const pulls = { status: "complete", pulls: [pull(1)] };
      assert.equal(pullsAt(pulls, () => intervals, push).status, "unknown");
    }
  });

  it("is unknown for a transition in the push's second, an impossible sequence, or a lagging timeline", () => {
    assert.equal(openAt(intervalsOf(1, { state: "closed", timeline: timeline(event("closed", 10)) }), push), "unknown");
    const cases = [
      { state: "open", timeline: timeline(event("reopened", 5)) },
      { state: "closed", timeline: timeline(event("closed", 5), event("closed", 6)) },
      { state: "open", timeline: timeline(event("closed", 5)) },
      { state: "closed", timeline: timeline() },
      { state: "open", timeline: timeline({ ...event("closed", 5), time: T(0) - 60000 }, event("reopened", 6)) },
      { state: "open", timeline: timeline(event("closed", 7), event("reopened", 6)) },
    ];
    for (const history of cases) {
      assert.equal(
        intervalsOf(1, history).status,
        "unknown",
        JSON.stringify(history.timeline.events.map((e) => e.type))
      );
    }
  });

  it("never names a pull request open at a time in the same second as one of its transitions (property)", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 50 }), { maxLength: 6 }),
        fc.integer({ min: 0, max: 60 }),
        (minutes, at) => {
          const sorted = [...new Set(minutes)].sort((a, b) => a - b);
          const events = sorted.map((minute, index) => event(index % 2 === 0 ? "closed" : "reopened", minute));
          const state = events.length % 2 === 0 ? "open" : "closed";
          const intervals = openIntervals(pull(1, { state }), timeline(...events));
          const answer = openAt(intervals, T(at));
          const boundary = at === 0 || sorted.includes(at);
          return boundary ? answer === "unknown" : answer !== "unknown";
        }
      )
    );
  });
});

describe("agent replay: draft history", () => {
  it("reconstructs a draft opening, a person's ready transition and a conversion back", () => {
    const history = draftHistory(
      pull(1, { draft: true }),
      timeline(event("ready_for_review", 10), event("convert_to_draft", 20))
    );
    assert.equal(history.opening, "draft");
    assert.equal(draftAt(history, T(5)), true);
    assert.equal(draftAt(history, T(15)), false);
    assert.equal(draftAt(history, T(25)), true);
  });

  it("keeps a late update: a later conversion to draft never erases the ready period it landed in", () => {
    const history = draftHistory(
      pull(1, { draft: true }),
      timeline(event("ready_for_review", 10), event("convert_to_draft", 30))
    );
    assert.equal(draftAt(history, T(20)), false, "the push at minute 20 landed while ready");
  });

  it("reconstructs a non-draft opening", () => {
    const history = draftHistory(pull(1, { draft: false }), timeline());
    assert.equal(history.opening, "ready");
    assert.equal(draftAt(history, T(5)), false);
    const converted = draftHistory(pull(1, { draft: true }), timeline(event("convert_to_draft", 10)));
    assert.equal(converted.opening, "ready");
  });

  it("is unknown for a push in a transition's second, transitions that don't alternate, or an unreadable timeline", () => {
    const history = draftHistory(pull(1, { draft: false }), timeline(event("ready_for_review", 10)));
    assert.equal(draftAt(history, T(10) + 500), "unknown");
    assert.equal(draftAt(history, T(0)), "unknown", "the opening's own second");
    assert.equal(draftHistory(pull(1, { draft: true }), timeline(event("ready_for_review", 10))).status, "unknown");
    assert.equal(
      draftHistory(pull(1, { draft: false }), timeline(event("ready_for_review", 5), event("ready_for_review", 9)))
        .status,
      "unknown"
    );
    assert.equal(draftHistory(pull(1), { status: "unknown", reason: "cap" }).status, "unknown");
    assert.equal(draftHistory({ createdAt: T(0) }, timeline()).status, "unknown");
    assert.equal(draftAt(null, T(1)), "unknown");
  });
});

describe("agent replay: the head check reads every activity type (#113 finding 5)", () => {
  it("passes when a person's pr_merge ends at the head, and the agent's push is still an event", () => {
    const listed = activity(
      entry(1, 1, "branch_creation", SHA("a")),
      entry(2, 5, "push", SHA("b"), { before: SHA("a") }),
      entry(3, 9, "pr_merge", SHA("c"), { before: SHA("b"), actor: PERSON })
    );
    assert.equal(headCheck(listed, { sha: SHA("c") }).status, "complete");
    const events = agentEvents({
      activity: listed,
      pulls: { status: "complete", pulls: [] },
      roleOf: (actor) => ({ role: actor.id === AGENT.id ? "current-agent" : "person" }),
      openerOf: () => ({ role: "person" }),
    });
    assert.deepEqual(
      events.events.map((item) => [item.kind, item.entry.id]),
      [
        ["creation", 1],
        ["push", 2],
      ]
    );
  });

  it("passes after merge-queue activity that ends at the head", () => {
    const listed = activity(
      entry(1, 5, "push", SHA("b"), { before: SHA("a") }),
      entry(2, 9, "merge_queue_merge", SHA("c"), { before: SHA("b"), actor: PERSON })
    );
    assert.equal(headCheck(listed, { sha: SHA("c") }).status, "complete");
  });

  it("is unknown when the listing lags behind the head", () => {
    const listed = activity(entry(1, 5, "push", SHA("b"), { before: SHA("a") }));
    assert.match(headCheck(listed, { sha: SHA("c") }).reason, /lags/);
  });

  it("is unknown for an activity type ci-kit doesn't recognize", () => {
    const listed = activity(entry(1, 5, "push", SHA("b"), { before: SHA("a") }), entry(2, 9, "unrecognized", SHA("c")));
    assert.match(headCheck(listed, { sha: SHA("c") }).reason, /recognize/);
  });

  it("reads a deletion as no branch, and a recreation as the newest head", () => {
    const deleted = activity(
      entry(1, 1, "branch_creation", SHA("a")),
      entry(2, 5, "branch_deletion", null, { before: SHA("a") })
    );
    assert.equal(headCheck(deleted, { absent: true }).status, "complete");
    assert.equal(headCheck(deleted, { sha: SHA("a") }).status, "unknown");
    const recreated = activity(...deleted.entries, entry(3, 9, "branch_creation", SHA("d")));
    assert.deepEqual(
      { ...headCheck(recreated, { sha: SHA("d") }) },
      { status: "complete", head: SHA("d"), empty: false }
    );
  });

  it("is unknown for an incomplete listing, an unread head, an existing branch with no activity, or a tie that ends differently", () => {
    assert.equal(headCheck({ status: "unknown", reason: "cap" }, { sha: SHA("a") }).status, "unknown");
    assert.equal(headCheck(activity(), { unknown: "HTTP 502" }).status, "unknown");
    assert.equal(headCheck(activity(), { sha: SHA("a") }).status, "unknown");
    assert.deepEqual({ ...headCheck(activity(), { absent: true }) }, { status: "complete", head: null, empty: true });
    const tie = {
      status: "complete",
      // Newest first, as the reader lists them, within one second.
      entries: [{ ...entry(2, 5, "push", SHA("c")), time: T(5) + 10 }, entry(1, 5, "push", SHA("b"))],
    };
    assert.match(headCheck(tie, { sha: SHA("c") }).reason, /one second/);
  });
});

describe("agent replay: W1, the branch name's history (#113 finding 2)", () => {
  const none = { status: "complete", pulls: [] };

  it("is never established without assumption A1", () => {
    const answer = nameWitness({ activity: activity(), head: { absent: true }, pulls: none });
    assert.deepEqual([answer.status, answer.assumption, answer.permanent], ["unknown", "A1", false]);
    assert.equal(
      nameWitness({ activity: activity(), head: { absent: true }, pulls: none, assumptions: UNESTABLISHED }).status,
      "unknown"
    );
  });

  it("a never-used name: absent, nothing listed, no pull request ever", () => {
    assert.equal(
      nameWitness({ activity: activity(), head: { absent: true }, pulls: none, assumptions: ASSUMED }).case,
      "fresh"
    );
  });

  it("a name whose oldest entry is branch_creation", () => {
    const listed = activity(
      entry(1, 1, "branch_creation", SHA("a")),
      entry(2, 5, "push", SHA("b"), { before: SHA("a") })
    );
    const answer = nameWitness({
      activity: listed,
      head: { sha: SHA("b") },
      pulls: { status: "complete", pulls: [pull(1, { createdAt: T(3) })] },
      assumptions: ASSUMED,
    });
    assert.equal(answer.case, "creation");
  });

  it("a name whose oldest entry is a push: permanently incomplete", () => {
    const listed = activity(entry(2, 5, "push", SHA("b"), { before: SHA("a") }));
    const answer = nameWitness({ activity: listed, head: { sha: SHA("b") }, pulls: none, assumptions: ASSUMED });
    assert.deepEqual([answer.status, answer.permanent], ["unknown", true]);
  });

  it("a pull request created before the oldest creation: permanently incomplete", () => {
    const listed = activity(entry(1, 5, "branch_creation", SHA("a")));
    for (const createdAt of [T(2), T(5)]) {
      const answer = nameWitness({
        activity: listed,
        head: { sha: SHA("a") },
        pulls: { status: "complete", pulls: [pull(1, { createdAt })] },
        assumptions: ASSUMED,
      });
      assert.deepEqual([answer.status, answer.permanent], ["unknown", true]);
    }
  });

  it("an existing branch whose activity aged out, or an absent name a pull request once had: permanently incomplete", () => {
    assert.equal(
      nameWitness({ activity: activity(), head: { sha: SHA("a") }, pulls: none, assumptions: ASSUMED }).permanent,
      true
    );
    const once = { status: "complete", pulls: [pull(1, { state: "closed" })] };
    assert.equal(
      nameWitness({ activity: activity(), head: { absent: true }, pulls: once, assumptions: ASSUMED }).permanent,
      true
    );
  });

  it("a cap, a failed page or a missing end of listing is unknown, and not permanent", () => {
    for (const read of [
      { status: "unknown", reason: "cap" },
      { status: "unknown", reason: "read-failed" },
    ]) {
      const answer = nameWitness({ activity: read, head: { absent: true }, pulls: none, assumptions: ASSUMED });
      assert.deepEqual([answer.status, answer.permanent], ["unknown", false]);
    }
    assert.equal(
      nameWitness({ activity: activity(), head: { absent: true }, pulls: { status: "unknown" }, assumptions: ASSUMED })
        .permanent,
      false
    );
    assert.equal(
      nameWitness({ activity: activity(), head: { unknown: "x" }, pulls: none, assumptions: ASSUMED }).permanent,
      false
    );
  });
});

describe("agent replay: W2, coverage back to a time (#113 finding 2)", () => {
  const listed = activity(entry(1, 1, "push", SHA("a")), entry(2, 30, "push", SHA("b")));

  it("covers a time with an entry strictly older than it", () => {
    assert.equal(
      coverageWitness({ repositoryActivity: listed, time: T(10), assumptions: ASSUMED }).coverage,
      "covered"
    );
  });

  it("doesn't cover a time with no older entry, or one only in the same second", () => {
    assert.equal(
      coverageWitness({ repositoryActivity: listed, time: T(1), assumptions: ASSUMED }).coverage,
      "not-covered"
    );
  });

  it("is unknown without A1 and A2, or with an incomplete listing", () => {
    assert.equal(coverageWitness({ repositoryActivity: listed, time: T(10) }).status, "unknown");
    assert.equal(
      coverageWitness({ repositoryActivity: listed, time: T(10), assumptions: { gapFree: true, ageUniform: false } })
        .status,
      "unknown"
    );
    assert.equal(
      coverageWitness({ repositoryActivity: { status: "unknown" }, time: T(10), assumptions: ASSUMED }).status,
      "unknown"
    );
  });
});

describe("agent replay: the creation baseline", () => {
  const creation = entry(9, 20, "branch_creation", SHA("e"));
  const baseline = (entries, overrides = {}) => ({
    protected: true,
    activity: activity(...entries),
    tip: SHA("f"),
    ...overrides,
  });
  const repositoryActivity = activity(entry(1, 1, "push", SHA("1")));

  it("is unknown while the retention assumptions aren't established, whatever the evidence", () => {
    const answer = creationBaseline({
      creation,
      baseline: baseline([entry(5, 10, "push", SHA("c"))]),
      repositoryActivity,
    });
    assert.deepEqual([answer.status, answer.assumption], ["unknown", "A1"]);
  });

  it("applies rule (a) with A1 alone, and never rule (b) without A2", () => {
    const onlyA1 = { gapFree: true, ageUniform: false };
    const a = creationBaseline({
      creation,
      baseline: baseline([entry(5, 10, "push", SHA("c"))]),
      repositoryActivity,
      assumptions: onlyA1,
    });
    assert.equal(a.rule, "a");
    const b = creationBaseline({ creation, baseline: baseline([]), repositoryActivity, assumptions: onlyA1 });
    assert.deepEqual([b.status, b.assumption], ["unknown", "A2"]);
  });

  it("rule (a): the last activity of any type on the baseline before the creation", () => {
    const answer = creationBaseline({
      creation,
      baseline: baseline([entry(5, 10, "pr_merge", SHA("c")), entry(6, 25, "push", SHA("d"))]),
      repositoryActivity,
      assumptions: ASSUMED,
    });
    assert.deepEqual({ ...answer }, { status: "complete", rule: "a", tip: SHA("c") });
  });

  it("rule (a) is unknown when two baseline entries in one second before the creation end differently", () => {
    const answer = creationBaseline({
      creation,
      baseline: baseline([entry(6, 10, "push", SHA("d")), entry(5, 10, "pr_merge", SHA("c"))]),
      repositoryActivity,
      assumptions: ASSUMED,
    });
    assert.equal(answer.status, "unknown");
  });

  it("rule (a) fails on a deletion or an unrecognized type before the creation", () => {
    for (const type of ["branch_deletion", "unrecognized"]) {
      const answer = creationBaseline({
        creation,
        baseline: baseline([entry(5, 10, type, SHA("c"))]),
        repositoryActivity,
        assumptions: ASSUMED,
      });
      assert.equal(answer.status, "unknown");
    }
  });

  it("rule (b): no baseline activity since the creation, and W2 covers its time", () => {
    const answer = creationBaseline({ creation, baseline: baseline([]), repositoryActivity, assumptions: ASSUMED });
    assert.deepEqual({ ...answer }, { status: "complete", rule: "b", tip: SHA("f") });
    const uncovered = creationBaseline({
      creation,
      baseline: baseline([]),
      repositoryActivity: activity(),
      assumptions: ASSUMED,
    });
    assert.equal(uncovered.status, "unknown");
  });

  it("rule (b) doesn't apply once a merge moved the baseline after the creation", () => {
    const answer = creationBaseline({
      creation,
      baseline: baseline([entry(6, 25, "pr_merge", SHA("d"))]),
      repositoryActivity,
      assumptions: ASSUMED,
    });
    assert.equal(answer.status, "unknown");
  });

  it("is unknown for an unprotected or unread baseline branch, and activity in the creation's second", () => {
    assert.equal(
      creationBaseline({
        creation,
        baseline: baseline([], { protected: false }),
        repositoryActivity,
        assumptions: ASSUMED,
      }).status,
      "unknown"
    );
    assert.equal(
      creationBaseline({
        creation,
        baseline: baseline([], { protected: "unknown" }),
        repositoryActivity,
        assumptions: ASSUMED,
      }).status,
      "unknown"
    );
    assert.equal(
      creationBaseline({
        creation,
        baseline: baseline([entry(5, 20, "push", SHA("c"))]),
        repositoryActivity,
        assumptions: ASSUMED,
      }).status,
      "unknown"
    );
    assert.equal(
      creationBaseline({
        creation,
        baseline: { protected: true, activity: { status: "unknown" } },
        repositoryActivity,
        assumptions: ASSUMED,
      }).status,
      "unknown"
    );
  });
});

describe("agent replay: events and evaluations", () => {
  const roleOf = (actor) => ({
    role: actor?.id === AGENT.id ? "current-agent" : actor?.id === PERSON.id ? "person" : "unknown",
  });

  it("judges a force push over its own direct difference, never a merge-base comparison", () => {
    const listed = activity(
      entry(1, 1, "branch_creation", SHA("a")),
      entry(2, 5, "force_push", SHA("c"), { before: SHA("b") })
    );
    const pulls = { status: "complete", pulls: [] };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: () => ({ role: "person" }) });
    const [push] = evaluations(events[1], {
      branch: "agent/x",
      protected: false,
      pulls,
      intervalsOf: () => null,
      draftOf: () => null,
      activity: listed,
    });
    assert.deepEqual(push.objects, { kind: "direct", before: SHA("b"), after: SHA("c") });
  });

  it("judges a push against every pull request open when it landed, with the draft state then", () => {
    const listed = activity(entry(2, 15, "push", SHA("c"), { before: SHA("b") }));
    const pulls = {
      status: "complete",
      pulls: [
        pull(1, { createdAt: T(1), state: "closed" }),
        pull(2, { createdAt: T(5) }),
        pull(3, { createdAt: T(20) }),
      ],
    };
    const histories = {
      1: timeline(event("closed", 3)),
      2: timeline(event("ready_for_review", 10)),
      3: timeline(),
    };
    const pullOf = (number) => pulls.pulls.find((item) => item.number === number);
    const context = {
      branch: "agent/x",
      protected: false,
      pulls,
      activity: listed,
      intervalsOf: (number) => openIntervals(pullOf(number), histories[number]),
      draftOf: (number) => draftHistory({ ...pullOf(number), draft: number !== 2 }, histories[number]),
    };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: () => ({ role: "person" }) });
    const list = evaluations(events[0], context);
    assert.deepEqual(
      list.map((item) => [item.action, item.pull ?? null, item.target?.draft ?? null]),
      [
        ["branch.push-draft", null, null],
        ["pr.update-draft", 2, false],
      ]
    );
  });

  it("is unknown for a creation until its baseline is established, never today's base", () => {
    const listed = activity(entry(1, 1, "branch_creation", SHA("a")));
    const pulls = { status: "complete", pulls: [] };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: () => ({ role: "person" }) });
    const [push] = evaluations(events[0], {
      branch: "agent/x",
      pulls,
      activity: listed,
      intervalsOf: () => null,
      draftOf: () => null,
      baselineOf: () => ({
        status: "complete",
        evidence: {
          baseline: { protected: true, activity: activity(), tip: SHA("f") },
          repositoryActivity: activity(),
        },
      }),
    });
    assert.equal(push.status, "unknown");
    assert.match(push.reason, /A1/);
  });

  it("judges an agent's opening on its own, from the reconstructed opening head", () => {
    const listed = activity(
      entry(1, 1, "branch_creation", SHA("a"), { actor: PERSON }),
      entry(2, 3, "push", SHA("b"), { before: SHA("a"), actor: PERSON })
    );
    const pulls = { status: "complete", pulls: [pull(7, { createdAt: T(5) })] };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: (p) => roleOf(p.author) });
    assert.deepEqual(
      events.map((item) => item.kind),
      ["opening"]
    );
    const opened = draftHistory(pull(7, { createdAt: T(5) }), timeline());
    const context = { activity: listed, pulls, draftOf: () => opened, openedAsDraft: () => true };
    const [opening] = evaluations(events[0], context);
    assert.deepEqual(opening.objects, { kind: "merge-base", head: SHA("b"), baseRef: "main", at: T(5) });
    assert.deepEqual(opening.target, { type: "pull-request", number: 7, draft: true, requestedDraft: true });
    // A person's opening isn't an agent event: an earlier agent pusher isn't judged for it.
    const personal = agentEvents({
      activity: listed,
      pulls: { status: "complete", pulls: [pull(7, { author: PERSON })] },
      roleOf,
      openerOf: (p) => roleOf(p.author),
    });
    assert.deepEqual(personal.events, []);
  });

  it("is unknown for an opening head that can't be reconstructed", () => {
    assert.equal(openingHead(pull(1, { createdAt: T(5) }), activity()).status, "unknown");
    assert.equal(openingHead(pull(1, { createdAt: T(5) }), activity(entry(1, 5, "push", SHA("a")))).status, "unknown");
    assert.equal(
      openingHead(pull(1, { createdAt: T(5) }), activity(entry(1, 2, "branch_deletion", null))).status,
      "unknown"
    );
    assert.equal(openingHead(pull(1, { createdAt: T(5) }), { status: "unknown" }).status, "unknown");
  });

  // #113 review: the listing order within a second isn't documented, so it can't pick the head.
  it("is unknown when two entries in one second before the opening end at different commits", () => {
    const tied = activity(entry(2, 3, "force_push", SHA("b")), entry(1, 3, "push", SHA("a")));
    assert.equal(openingHead(pull(1, { createdAt: T(5) }), tied).status, "unknown");
    const agreeing = activity(entry(2, 3, "push", SHA("a")), entry(1, 3, "push", SHA("a")));
    assert.equal(openingHead(pull(1, { createdAt: T(5) }), agreeing).head, SHA("a"));
    // An older second doesn't tie with the newest one.
    const ordered = activity(entry(2, 3, "push", SHA("b")), entry(1, 2, "push", SHA("a")));
    assert.equal(openingHead(pull(1, { createdAt: T(5) }), ordered).head, SHA("b"));
  });

  it("makes an agent's merge pr.merge and its deletion unknown, and an unclassified actor unknown", () => {
    const listed = activity(entry(1, 5, "pr_merge", SHA("b")), entry(2, 9, "branch_deletion", null));
    const pulls = { status: "complete", pulls: [] };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: () => ({ role: "person" }) });
    assert.equal(evaluations(events[0], { branch: "agent/x" })[0].action, "pr.merge");
    assert.equal(evaluations(events[1], { branch: "agent/x" })[0].status, "unknown");
    const stranger = activity(entry(1, 5, "push", SHA("b"), { actor: { id: 99, type: "User" } }));
    assert.equal(
      agentEvents({ activity: stranger, pulls, roleOf, openerOf: () => ({ role: "person" }) }).status,
      "unknown"
    );
  });

  // #126 review: an opener that can't be read is its own pull request's unknown, not the branch's.
  it("makes an unclassified opener unknown for its own pull request alone, and keeps every other event", () => {
    const listed = activity(
      entry(1, 1, "branch_creation", SHA("a")),
      entry(2, 9, "push", SHA("c"), { before: SHA("a") })
    );
    const pulls = {
      status: "complete",
      pulls: [
        pull(7, { createdAt: T(5), draft: false }),
        pull(8, { createdAt: T(6), author: { id: 99, type: "User" } }),
      ],
    };
    const result = agentEvents({ activity: listed, pulls, roleOf, openerOf: (p) => roleOf(p.author) });
    assert.equal(result.status, "complete");
    assert.deepEqual(
      result.events.map((item) => [item.kind, item.pull?.number ?? item.entry.id, item.role.role]),
      [
        ["creation", 1, "current-agent"],
        ["opening", 7, "current-agent"],
        ["opening", 8, "unknown"],
        ["push", 2, "current-agent"],
      ]
    );
    // The unclassified opening is unknown, never a non-draft deny or an allow, whatever its history.
    const opened = draftHistory(pull(8, { createdAt: T(6), draft: false }), timeline());
    const [unread] = evaluations(result.events[2], {
      activity: listed,
      pulls,
      draftOf: () => opened,
      openedAsDraft: () => false,
    });
    assert.deepEqual(
      [unread.status, unread.action, unread.pull, unread.reason],
      ["unknown", "pr.open-draft", 8, "pull request #8's opener couldn't be classified"]
    );
  });

  it("keeps both incarnations of a recreated branch name as events", () => {
    const listed = activity(
      entry(1, 1, "branch_creation", SHA("a")),
      entry(2, 3, "branch_deletion", null, { before: SHA("a"), actor: PERSON }),
      entry(3, 9, "branch_creation", SHA("d"))
    );
    const { events } = agentEvents({
      activity: listed,
      pulls: { status: "complete", pulls: [] },
      roleOf,
      openerOf: () => ({ role: "person" }),
    });
    assert.deepEqual(
      events.map((item) => [item.kind, item.entry.id]),
      [
        ["creation", 1],
        ["creation", 3],
      ]
    );
  });
});

describe("agent replay: ready transitions (step 8)", () => {
  const roleOf = (actor) => ({ role: actor.id === AGENT.id ? "current-agent" : "person" });

  it("passes a person's ready transition and denies an agent's", () => {
    const history = draftHistory(pull(1, { draft: false }), timeline(event("ready_for_review", 5, PERSON)));
    assert.deepEqual(
      readyTransitions(pull(1, { draft: false }), history, roleOf).map((item) => item.decision),
      ["pass"]
    );
    const agent = draftHistory(pull(1, { draft: false }), timeline(event("ready_for_review", 5, AGENT)));
    assert.deepEqual(
      readyTransitions(pull(1, { draft: false }), agent, roleOf).map((item) => item.decision),
      ["deny"]
    );
  });

  it("is unknown for a non-draft without a ready event, or an unreadable history", () => {
    const history = draftHistory(pull(1, { draft: false }), timeline());
    assert.equal(readyTransitions(pull(1, { draft: false }), history, roleOf)[0].status, "unknown");
    assert.equal(readyTransitions(pull(1), { status: "unknown", reason: "cap" }, roleOf)[0].status, "unknown");
  });
});

describe("agent replay: no other source", () => {
  it("is pure: no I/O, environment, clock or randomness", () => {
    const code = readFileSync(join(ROOT, "src/agent/replay.mjs"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(code, /process\.env|node:|fetch\(|Date\.now|new Date|Math\.random|^import /m);
  });
});

describe("agent replay: the review of #125", () => {
  const roleOf = (actor) => ({ role: actor.id === AGENT.id ? "current-agent" : "person" });
  const listed = activity(
    entry(1, 1, "branch_creation", SHA("a"), { actor: PERSON }),
    entry(2, 3, "push", SHA("b"), { before: SHA("a"), actor: PERSON })
  );
  const opening = (draftOf, openedAsDraft) => {
    const pulls = { status: "complete", pulls: [pull(7, { createdAt: T(5) })] };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: (p) => roleOf(p.author) });
    return evaluations(events[0], { activity: listed, pulls, draftOf, openedAsDraft })[0];
  };

  it("keeps a non-draft opening false, and an unestablished one unknown, never a draft", () => {
    const history = draftHistory(pull(7, { createdAt: T(5), draft: false }), timeline());
    const ready = opening(
      () => history,
      () => false
    );
    assert.deepEqual(ready.target, { type: "pull-request", number: 7, draft: false, requestedDraft: false });
    for (const openedAsDraft of [() => "unknown", undefined]) {
      const unread = opening(() => history, openedAsDraft);
      assert.equal(unread.status, "unknown");
      assert.match(unread.reason, /opened as a draft wasn't established/);
    }
  });

  it("is unknown when the base changed after the opening, or the timeline wasn't read", () => {
    const changed = draftHistory(pull(7, { createdAt: T(5) }), timeline(event("base_ref_changed", 6)));
    assert.equal(changed.baseChanged, true);
    const moved = opening(
      () => changed,
      () => true
    );
    assert.equal(moved.status, "unknown");
    assert.match(moved.reason, /base branch changed after it opened/);
    for (const draftOf of [() => ({ status: "unknown", reason: "x" }), undefined]) {
      assert.match(opening(draftOf, () => true).reason, /draft history isn't established/);
    }
  });

  it("judges every entry in the newest second alike, whatever their order", () => {
    const at = (id, after) => ({ ...entry(id, 9, "push", after, { before: SHA("0") }) });
    const ordered = (...entries) => ({ status: "complete", entries, unrecognized: 0 });
    for (const entries of [
      [at(3, SHA("a")), at(2, SHA("a")), at(1, SHA("b"))],
      [at(3, SHA("a")), at(2, SHA("b")), at(1, SHA("a"))],
    ]) {
      const check = headCheck(ordered(...entries), { sha: SHA("a") });
      assert.equal(check.status, "unknown");
      assert.match(check.reason, /one second/);
    }
    const agreeing = ordered(at(3, SHA("a")), at(2, SHA("a")), at(1, SHA("a")));
    assert.equal(headCheck(agreeing, { sha: SHA("a") }).status, "complete");
  });
});

describe("agent replay: the independent review of #125", () => {
  const roleOf = (actor) => ({ role: actor.id === AGENT.id ? "current-agent" : "person" });
  const listed = activity(
    entry(1, 1, "branch_creation", SHA("a"), { actor: PERSON }),
    entry(2, 3, "push", SHA("b"), { before: SHA("a"), actor: PERSON })
  );
  const opening = (draftOf, openedAsDraft) => {
    const pulls = { status: "complete", pulls: [pull(7, { createdAt: T(5) })] };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: (p) => roleOf(p.author) });
    return evaluations(events[0], { activity: listed, pulls, draftOf, openedAsDraft })[0];
  };

  it("counts GitHub's automatic retarget as a base change", () => {
    const retargeted = draftHistory(
      pull(7, { createdAt: T(5) }),
      timeline(event("automatic_base_change_succeeded", 6))
    );
    assert.equal(retargeted.baseChanged, true);
    assert.match(
      opening(
        () => retargeted,
        () => true
      ).reason,
      /base branch changed after it opened/
    );
  });

  it("reads a history without baseChanged as unestablished, not as no change", () => {
    const partial = { status: "complete", opening: "draft" };
    assert.equal(
      opening(
        () => partial,
        () => true
      ).status,
      "unknown"
    );
  });

  it("takes the draft state from the history, and refuses a caller that disagrees", () => {
    const ready = draftHistory(pull(7, { createdAt: T(5), draft: false }), timeline());
    const disagreeing = opening(
      () => ready,
      () => true
    );
    assert.equal(disagreeing.status, "unknown");
    assert.match(disagreeing.reason, /opened as a draft wasn't established/);
    assert.equal(
      opening(
        () => ready,
        () => false
      ).target.draft,
      false
    );
  });

  it("is unknown for activity without finite times, or not newest first", () => {
    const at = (time, after) => ({ ...entry(1, 0, "push", after), time });
    const ordered = (...entries) => ({ status: "complete", entries, unrecognized: 0 });
    for (const entries of [
      [at(Number.NaN, SHA("a")), at(Number.NaN, SHA("b"))],
      [at(T(9), SHA("a")), at(Number.NaN, SHA("b"))],
      [at(T(9), SHA("a")), at(T(12), SHA("b"))],
    ]) {
      assert.equal(headCheck(ordered(...entries), { sha: SHA("a") }).status, "unknown");
    }
  });

  it("is unknown when a deletion shares the newest second with a push", () => {
    const tied = {
      status: "complete",
      entries: [{ ...entry(2, 9, "push", SHA("a")), time: T(9) + 10 }, entry(1, 9, "branch_deletion", null)],
    };
    assert.match(headCheck(tied, { sha: SHA("a") }).reason, /one second/);
  });
});

// CodeRabbit, #126: an established non-draft opening is decided by its draft state alone.
describe("agent replay: a non-draft opening", () => {
  const roleOf = (actor) => ({ role: actor.id === AGENT.id ? "current-agent" : "person" });
  const opening = ({ listed, history, openedAsDraft, draft = false }) => {
    const pulls = { status: "complete", pulls: [pull(7, { createdAt: T(5), draft })] };
    const { events } = agentEvents({ activity: listed, pulls, roleOf, openerOf: (p) => roleOf(p.author) });
    const found = events.find((item) => item.kind === "opening");
    return evaluations(found, { activity: listed, pulls, draftOf: () => history, openedAsDraft })[0];
  };
  // No activity before the opening: its head can't be reconstructed.
  const unheaded = activity(entry(1, 9, "push", SHA("b"), { before: SHA("a"), actor: PERSON }));

  it("needs no opening head or base once the draft history establishes it", () => {
    for (const history of [
      draftHistory(pull(7, { createdAt: T(5), draft: false }), timeline()),
      draftHistory(pull(7, { createdAt: T(5), draft: false }), timeline(event("base_ref_changed", 6))),
    ]) {
      const ready = opening({ listed: unheaded, history, openedAsDraft: () => false });
      assert.equal(ready.status, undefined, ready.reason);
      assert.deepEqual(ready.objects, { kind: "none" });
      assert.deepEqual(ready.target, { type: "pull-request", number: 7, draft: false, requestedDraft: false });
    }
  });

  it("stays unknown when the draft state isn't established, and a draft opening still needs its head", () => {
    const ready = draftHistory(pull(7, { createdAt: T(5), draft: false }), timeline());
    for (const [history, openedAsDraft] of [
      [{ status: "unknown", reason: "x" }, () => false],
      [ready, () => "unknown"],
      [ready, undefined],
    ]) {
      assert.equal(opening({ listed: unheaded, history, openedAsDraft }).status, "unknown");
    }
    const draft = draftHistory(pull(7, { createdAt: T(5) }), timeline());
    const unread = opening({ listed: unheaded, history: draft, openedAsDraft: () => true, draft: true });
    assert.equal(unread.status, "unknown");
    assert.match(unread.reason, /no retained activity comes before the opening/);
  });
});
