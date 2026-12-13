// R15's pre-write revalidation and acknowledgement recovery (src/agent/revalidate.mjs): whether
// an agent's next remote write may happen, decided from the branch name's whole retained history
// and the current grants, over injected readers. Nothing here writes: the module has no writer.
// Each block names the design rule or #113 acceptance row it holds.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadGrants } from "../src/agent/grants.mjs";
import { acknowledgement, authorOf, blockOf, confirm, revalidate } from "../src/agent/revalidate.mjs";
import {
  AGENT,
  ASSUMED,
  BRANCH,
  GRANTS,
  PERSON,
  PERSON_ID,
  REPO,
  T,
  USER_ID,
  ZERO,
  activityReader,
  commit,
  contextReader,
  entry,
  git,
  grantsReader,
  listing,
  pullOf,
  scenario,
} from "./agent-history-fixtures.mjs";

const ROOT = join(import.meta.dirname, "..");
const ACTOR = { type: "user", id: USER_ID, authenticatedBy: "user-token" };
const timeline = (...events) => ({ status: "complete", reason: null, events, unrecognized: [] });
const event = (type, minute, actor = PERSON, id = minute + 500) => ({ type, id, time: T(minute), actor, commit: null });
const review = (id, minute, sha, actor = PERSON, state = "COMMENTED") => ({
  id,
  time: T(minute),
  actor,
  commit: sha,
  state,
});
const reviewsOf = (...items) => ({ 7: { status: "complete", reason: null, reviews: items } });

/** The scenario with one more agent commit on the branch, ready to push. */
function ready(options) {
  const c = scenario(options);
  git(c.root, "switch", "-q", BRANCH);
  c.C3 = commit(c.root, { "docs/guide.md": "# Guide\n\nThree.\n" }, "three");
  return c;
}

/**
 * A pull request read again answers as the listing did, unless the test says otherwise: the reads
 * agree, as they do for a pull request that doesn't change while it is read (#127 review).
 */
function steady(activity) {
  const listed = activity.pulls?.pulls;
  if (!Array.isArray(listed) || activity.pullRequest !== undefined || activity.pullRequestOf !== undefined) {
    return activity;
  }
  return {
    ...activity,
    pullRequestOf: (n) => {
      const found = listed.find((item) => item.number === n);
      return found === undefined ? undefined : { status: "complete", pull: found };
    },
  };
}

async function run(c, { write, activity = {}, grants = {}, assumptions = ASSUMED, actor = ACTOR, context } = {}) {
  return revalidate({
    repository: REPO,
    actor,
    write: write ?? { type: "push", branch: BRANCH, expectedHead: c.C2, head: c.C3, kind: "documentation" },
    root: c.root,
    readers: {
      grants: grantsReader({ base: c.M0, ...grants }),
      context: context ?? contextReader(),
      activity: activityReader(c, steady(activity)),
    },
    assumptions,
    loadGrants,
  });
}

// A person marks the pull request ready at minute 9 and converts it back at 12: the agent's push
// at minute 10 landed in a ready period, a late update.
const LATE = timeline(event("ready_for_review", 9), event("convert_to_draft", 12));

describe("agent revalidation: production refuses every remote write", () => {
  it("is unknown while assumption A1 isn't established, whatever the history shows", async () => {
    const c = ready();
    const result = await run(c, { assumptions: { gapFree: false, ageUniform: false } });
    assert.equal(result.decision, "unknown");
    assert.match(result.reasons.join("\n"), /assumption A1/);
    assert.deepEqual(result.checks, []);
  });
});

describe("agent revalidation: before a write (assumed retention)", () => {
  it("allows a within-grant push to the agent's draft, with the push, update and cumulative checks", async () => {
    const c = ready();
    const result = await run(c);
    assert.equal(result.decision, "allow", JSON.stringify(result.reasons));
    assert.deepEqual(result.blocks, []);
    assert.deepEqual(
      result.checks.map((check) => `${check.check}:${check.action}:${check.decision}`),
      ["push:branch.push-draft:allow", "update:pr.update-draft:allow", "cumulative:pr.update-draft:allow"]
    );
    assert.equal(result.checks.find((check) => check.check === "cumulative").base, c.M0);
  });

  it("is unknown, to retry, when the branch moved or the listing lags behind the head", async () => {
    const c = ready();
    const moved = await run(c, {
      write: { type: "push", branch: BRANCH, expectedHead: c.C1, head: c.C3, kind: "documentation" },
    });
    assert.equal(moved.decision, "unknown");
    assert.equal(moved.retry, true);
    assert.match(moved.reasons[0], /moved/);
    // A push landed (the head is C3) but the listing still ends at C2.
    const lag = await run(c, { activity: { heads: { [BRANCH]: c.C3, main: c.M0 } } });
    assert.equal(lag.decision, "unknown");
    assert.match(lag.reasons[0], /newest activity doesn't end/);
  });

  it("stops the name for good when its history is incomplete", async () => {
    const c = ready();
    const branchActivity = listing(entry(2, 10, "push", c.C1, c.C2));
    const result = await run(c, { activity: { branchActivity } });
    assert.equal(result.decision, "unknown");
    assert.equal(result.permanent, true);
    assert.equal(result.retry, false);
  });

  it("is unknown, to retry, when a read fails, and never reads further", async () => {
    const c = ready();
    const result = await run(c, { activity: { pulls: { status: "unknown", reason: "HTTP 502", pulls: [] } } });
    assert.equal(result.decision, "unknown");
    assert.equal(result.retry, true);
    const grants = await run(c, { grants: { fileError: Object.assign(new Error("HTTP 502"), { status: 502 }) } });
    assert.equal(grants.decision, "unknown");
    assert.equal(grants.retry, true);
  });

  it("denies every write when the grants are invalid: nobody is granted anything", async () => {
    const c = ready();
    const result = await run(c, { grants: { grants: { version: 1, agents: "everyone" } } });
    assert.equal(result.decision, "deny");
  });

  it("refuses a push whose own objects are within the grant when the cumulative change isn't", async () => {
    // A person added README.md (outside the grant) at C2; the agent's own push C2..C3 is fine.
    const c = ready({ second: { "README.md": "# app, by a person\n" } });
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2, PERSON)
    );
    const result = await run(c, { activity: { branchActivity } });
    assert.equal(result.decision, "deny");
    const byCheck = Object.fromEntries(result.checks.map((check) => [check.check, check.decision]));
    assert.deepEqual(byCheck, { push: "allow", update: "allow", cumulative: "deny" });
    assert.deepEqual(result.blocks, []);
  });

  it("leaves a new branch name's first push unknown, and allows an opening only as a draft", async () => {
    const c = ready();
    const fresh = {
      branchActivity: listing(),
      pulls: { status: "complete", reason: null, pulls: [] },
      heads: { [BRANCH]: { absent: true }, main: c.M0 },
    };
    // A branch that doesn't exist has no protection to read, and an empty ruleset listing doesn't
    // prove it unprotected: the push check is unknown, fail closed (#127 review). Whether a first
    // push may ever be allowed is the owner's decision.
    const push = await run(c, {
      activity: fresh,
      context: contextReader({ absent: [BRANCH] }),
      write: { type: "push", branch: BRANCH, expectedHead: null, head: c.C3, kind: "documentation" },
    });
    assert.equal(push.decision, "unknown", JSON.stringify(push.reasons));
    assert.equal(push.checks.find((check) => check.check === "push").decision, "unknown");
    const open = { type: "open", branch: BRANCH, base: "main", head: c.C2, draft: true, kind: "documentation" };
    assert.equal((await run(c, { write: open })).decision, "allow");
    const nonDraft = await run(c, { write: { ...open, draft: false } });
    assert.equal(nonDraft.decision, "deny");
    assert.match(nonDraft.reasons.join("\n"), /only as a draft/);
  });
});

describe("agent revalidation: blocking events and their acknowledgements", () => {
  it("stops writes after a late update, until a person with write access reviews a head containing it", async () => {
    const c = ready();
    const blocked = await run(c, { activity: { timeline: LATE } });
    assert.equal(blocked.decision, "deny");
    const late = blocked.blocks.find((block) => block.action === "pr.update-draft");
    assert.deepEqual(late.about, { type: "pull", number: 7 });
    assert.equal(late.commit, c.C2);
    assert.equal(late.clearance.status, "blocking");
    // Acknowledged: a person with write access reviews C3's parent C2 after the push.
    const cleared = await run(c, {
      activity: { timeline: LATE, reviews: reviewsOf(review(1, 15, c.C2)), writers: { [PERSON_ID]: true } },
    });
    assert.equal(cleared.decision, "allow", JSON.stringify(cleared.reasons));
    assert.equal(cleared.blocks[0].clearance.status, "cleared");
  });

  it("never counts a review before the push, by an agent, without write access, or dismissed", async () => {
    const c = ready();
    const cases = [
      { reviews: reviewsOf(review(1, 8, c.C2)), writers: { [PERSON_ID]: true } }, // a rewind: before the push
      { reviews: reviewsOf(review(1, 10, c.C2)), writers: { [PERSON_ID]: true } }, // the push's own second
      { reviews: reviewsOf(review(1, 15, c.C2, AGENT)), writers: { [USER_ID]: true } },
      { reviews: reviewsOf(review(1, 15, c.C2)), writers: { [PERSON_ID]: false } },
      { reviews: reviewsOf(review(1, 15, c.C2, PERSON, "DISMISSED")), writers: { [PERSON_ID]: true } },
      { reviews: reviewsOf(review(1, 15, c.C1)), writers: { [PERSON_ID]: true } }, // doesn't contain C2
    ];
    for (const answers of cases) {
      const result = await run(c, { activity: { timeline: LATE, ...answers } });
      assert.equal(result.decision, "deny", JSON.stringify(answers.reviews));
    }
  });

  it("is unknown, never cleared, when a reviewer's access or the containment can't be read", async () => {
    const c = ready();
    const access = await run(c, {
      activity: { timeline: LATE, reviews: reviewsOf(review(1, 15, c.C2)), writers: { [PERSON_ID]: "unknown" } },
    });
    assert.equal(access.decision, "unknown");
    const containment = await run(c, {
      activity: {
        timeline: LATE,
        reviews: reviewsOf(review(1, 15, c.C2)),
        writers: { [PERSON_ID]: true },
        contains: () => "unknown",
      },
    });
    assert.equal(containment.decision, "unknown");
  });

  it("judges a pull request's events by its own declared kind, never the write's", async () => {
    // #126 review: the replay judged #7's opening with the write's kind, documentation, and allowed
    // it, though #7 declares a kind its grant doesn't name.
    const c = ready();
    const code = pullOf(c, { body: "Fixes the guide.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] });
    const result = await run(c, { activity: { pulls: { status: "complete", reason: null, pulls: [code] } } });
    assert.equal(result.decision, "deny", JSON.stringify(result.reasons));
    assert.ok(
      result.blocks.some((block) => block.action === "pr.open-draft"),
      JSON.stringify(result.blocks)
    );
    // A malformed declaration is a deny, as the write's own would be.
    const two = pullOf(c, {
      body: "ci-kit-kind: documentation\nci-kit-kind: code\n",
      labels: ["ci-kit/kind:documentation"],
    });
    const malformed = await run(c, { activity: { pulls: { status: "complete", reason: null, pulls: [two] } } });
    assert.equal(malformed.decision, "deny");
    assert.ok(
      malformed.blocks.some((block) => /declared kind is denied/.test(block.reason ?? "")),
      JSON.stringify(malformed.blocks)
    );
  });

  it("doesn't clear a late update on P with a review on another pull request with the same head", async () => {
    const c = ready();
    const other = pullOf(c, { number: 8, author: PERSON, createdAt: T(20) });
    const pulls = { status: "complete", reason: null, pulls: [pullOf(c), other] };
    const result = await run(c, {
      activity: {
        pulls,
        timeline: LATE,
        reviews: { 8: { status: "complete", reason: null, reviews: [review(1, 25, c.C2)] } },
        writers: { [PERSON_ID]: true },
      },
    });
    assert.equal(result.decision, "deny");
  });

  // #113 review: a pr.update-draft whose open pull requests can't be placed names no pull request,
  // and used to be cleared like a branch block by a review on any pull request on the branch.
  it("never clears a pr.update-draft whose open pull requests can't be placed", async () => {
    const pushEvent = { kind: "push", time: T(10), entry: { id: 2, after: "c".repeat(40) } };
    const block = blockOf({
      decision: { decision: "unknown" },
      event: pushEvent,
      evaluation: { status: "unknown", action: "pr.update-draft" },
    });
    assert.deepEqual(block.about, { type: "unplaced" });
    const clearance = await acknowledgement(block, {
      reviewsOf: () => ({ status: "complete", reviews: [review(3, 20, "d".repeat(40))] }),
      branchPulls: [7, 8],
      roleOf: () => ({ role: "person" }),
      writeAccess: async () => true,
      contains: async () => true,
    });
    assert.equal(clearance.status, "unknown");
    assert.match(clearance.reason, /can't be established/);
  });

  it("clears a branch.push-draft deny with a review on any pull request whose head is the branch", async () => {
    const block = { about: { type: "branch" }, time: T(10), commit: "c".repeat(40), established: true };
    const options = {
      reviewsOf: (n) => ({ status: "complete", reviews: n === 9 ? [review(3, 20, "d".repeat(40))] : [] }),
      branchPulls: [7, 9],
      roleOf: () => ({ role: "person" }),
      writeAccess: async () => true,
      contains: async () => true,
    };
    assert.deepEqual(await acknowledgement(block, options), { status: "cleared", review: { pull: 9, id: 3 } });
    assert.equal((await acknowledgement(block, { ...options, branchPulls: [7] })).status, "blocking");
  });

  it("can't acknowledge an event whose time or commit isn't established: the name stops for good", async () => {
    const block = { about: { type: "branch" }, time: T(10), commit: null, established: false };
    const result = await acknowledgement(block, {
      reviewsOf: () => ({ status: "complete", reviews: [review(1, 20, "d".repeat(40))] }),
      branchPulls: [7],
      roleOf: () => ({ role: "person" }),
      writeAccess: async () => true,
      contains: async () => true,
    });
    assert.deepEqual(result, {
      status: "blocking",
      permanent: true,
      reason: "an event whose time or commit can't be established can't be acknowledged",
    });
    // An agent's deletion of its branch has no commit: in a replay it is such an event.
    const c = ready();
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2),
      entry(3, 11, "branch_deletion", c.C2, ZERO),
      entry(4, 12, "branch_creation", ZERO, c.C2)
    );
    const replayed = await run(c, { activity: { branchActivity } });
    assert.equal(replayed.decision, "deny");
    assert.equal(replayed.permanent, true);
  });

  it("keeps a late update blocking after the grant widens, and releases a scope stop", async () => {
    // A scope deny: the agent pushed README.md, outside docs/**.
    const c = ready({ second: { "README.md": "# app, by the agent\n" } });
    const scoped = await run(c);
    assert.equal(scoped.decision, "deny");
    assert.ok(scoped.blocks.some((block) => block.authorization?.reason === "path-not-granted"));
    const widened = {
      ...GRANTS,
      agents: [{ ...GRANTS.agents[0], kinds: ["documentation"], remote: { allow: ["docs/**", "README.md"] } }],
    };
    const released = await run(c, { grants: { grants: widened } });
    assert.deepEqual(released.blocks, []);
    assert.equal(released.decision, "allow", JSON.stringify(released.reasons));
    // The late update stays: it was a draft-state deny, which no grant change releases.
    const late = await run(ready(), { grants: { grants: widened }, activity: { timeline: LATE } });
    assert.equal(late.decision, "deny");
  });

  it("keeps the other blocks when one is acknowledged (partial acknowledgement)", async () => {
    // Two pull requests on the branch, both open when the push landed in a ready period of each.
    const c = ready();
    const second = pullOf(c, { number: 8, createdAt: T(8) });
    const pulls = { status: "complete", reason: null, pulls: [pullOf(c), second] };
    const result = await run(c, {
      activity: {
        pulls,
        timeline: LATE,
        reviews: { 7: { status: "complete", reason: null, reviews: [review(1, 15, c.C2)] } },
        writers: { [PERSON_ID]: true },
      },
    });
    const late = result.blocks.filter((block) => block.action === "pr.update-draft");
    assert.deepEqual(late.map((block) => [block.about.number, block.clearance.status]).sort(), [
      [7, "cleared"],
      [8, "blocking"],
    ]);
    assert.equal(result.decision, "deny");
  });
});

// #126 review: a replayed push takes the kind of the pull requests open on the head when it
// landed, as `agent check` step 6 does, never the write's; a push before every pull request takes
// the write's.
describe("agent revalidation: a replayed push's kind", () => {
  const withPulls = (...pulls) => ({ pulls: { status: "complete", reason: null, pulls } });
  const pushDraft = (result, kind) =>
    result.blocks.find((block) => block.action === "branch.push-draft" && block.event.kind === kind);

  it("judges a push by the declared kind of the pull requests open when it landed", async () => {
    const c = ready();
    const code = pullOf(c, { body: "Fixes the guide.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] });
    const result = await run(c, { activity: withPulls(code) });
    assert.equal(result.decision, "deny");
    // The push at minute 10 landed while #7, declaring code, was open: denied on that kind, though
    // the write's own kind, documentation, would allow it.
    const push = pushDraft(result, "push");
    assert.ok(push, JSON.stringify(result.blocks, null, 2));
    assert.deepEqual(
      [push.decision, push.kindFrom, push.authorization?.reason],
      ["deny", "open-pull-requests", "kind-not-granted"]
    );
    // The creation at minute 5 preceded every pull request: the write's kind, which allows it.
    assert.equal(pushDraft(result, "creation"), undefined);
  });

  it("is unknown when the open pull requests' kinds disagree or one wasn't read", async () => {
    const c = ready();
    const code = pullOf(c, {
      number: 8,
      author: PERSON,
      createdAt: T(8),
      body: "ci-kit-kind: code\n",
      labels: ["ci-kit/kind:code"],
    });
    const disagree = await run(c, { activity: withPulls(pullOf(c), code) });
    const push = pushDraft(disagree, "push");
    assert.ok(push, JSON.stringify(disagree.blocks, null, 2));
    assert.deepEqual([push.decision, push.kindFrom], ["unknown", "open-pull-requests"]);
    assert.match(push.reason, /^the push's kind isn't established: .*\(#7, #8\) declare different kinds$/);
    const unread = await run(c, { activity: withPulls({ ...pullOf(c), body: null }) });
    const blank = pushDraft(unread, "push");
    assert.ok(blank, JSON.stringify(unread.blocks, null, 2));
    assert.equal(blank.decision, "unknown");
    assert.match(blank.reason, /^pull request #7's declared kind isn't established/);
  });

  it("denies a push while a pull request with a malformed declaration was open", async () => {
    const c = ready();
    const two = pullOf(c, {
      body: "ci-kit-kind: documentation\nci-kit-kind: code\n",
      labels: ["ci-kit/kind:documentation"],
    });
    const result = await run(c, { activity: withPulls(two) });
    const push = pushDraft(result, "push");
    assert.ok(push, JSON.stringify(result.blocks, null, 2));
    assert.equal(push.decision, "deny");
    assert.match(push.reason, /^pull request #7's declared kind is denied/);
  });
});

// #126 review: replay now gives an opener that can't be classified its own unknown opening,
// instead of making the whole branch unknown. Revalidation keeps the earlier answer: unknown, to
// retry. As a block that opening has no established commit, so it would stop the name for good,
// for what may be a read that fails only now (owner decision).
describe("agent revalidation: an opener that can't be read", () => {
  it("is unknown, to retry, never a permanent stop", async () => {
    const c = ready();
    const activity = { pullRequest: { status: "unknown", reason: "HTTP 502" } };
    const result = await run(c, { activity });
    assert.deepEqual(
      [result.decision, result.retry, result.permanent, result.blocks],
      ["unknown", true, false, []],
      JSON.stringify(result, null, 2)
    );
    assert.match(result.reasons.join("\n"), /pull request #7's opener couldn't be classified/);
    const after = await confirm({
      repository: REPO,
      actor: ACTOR,
      branch: BRANCH,
      head: c.C2,
      kind: "documentation",
      root: c.root,
      readers: {
        grants: grantsReader({ base: c.M0 }),
        context: contextReader(),
        activity: activityReader(c, steady(activity)),
      },
      assumptions: ASSUMED,
      loadGrants,
    });
    assert.deepEqual([after.decision, after.retry, after.permanent], ["unknown", true, false]);
  });

  it("never stands the author in for an opener that couldn't be classified", () => {
    const item = { number: 7, author: AGENT };
    assert.equal(
      authorOf(item, () => ({ role: "unknown", reason: "the App wasn't read" }), { agents: [] }),
      "unknown"
    );
    assert.deepEqual(
      authorOf(item, () => ({ role: "person" }), { agents: [] }),
      { type: "user", id: USER_ID }
    );
  });

  it("keeps an opener through an App as that App, never its author (#126 review)", () => {
    const former = () => ({ via: "pull-request-app", role: "former-agent", entry: null });
    const item = { number: 7, author: AGENT, app: { appId: 5000 } };
    assert.deepEqual(authorOf(item, former, { agents: [] }), { type: "app", appId: 5000, botUserId: null });
    assert.equal(authorOf({ ...item, app: null }, former, { agents: [] }), "unknown");
    assert.equal(authorOf(item, former, { agents: [] }, { unknown: "not read" }), "unknown");
  });
});

describe("agent revalidation: after a write", () => {
  const confirmed = (c, { activity = {}, head = c.C2 } = {}) =>
    confirm({
      repository: REPO,
      actor: ACTOR,
      branch: BRANCH,
      head,
      kind: "documentation",
      root: c.root,
      readers: {
        grants: grantsReader({ base: c.M0 }),
        context: contextReader(),
        activity: activityReader(c, steady(activity)),
      },
      assumptions: ASSUMED,
      loadGrants,
    });

  it("confirms a push the listing shows, judged against the base it landed on", async () => {
    const c = ready();
    const result = await confirmed(c);
    assert.equal(result.decision, "allow", JSON.stringify(result.reasons));
    assert.equal(result.checks[0].base, c.M0);
  });

  it("stops writes when a person marked the pull request ready: an agent never writes past a hand-off", async () => {
    const c = ready();
    const pull = pullOf(c, { draft: false });
    const result = await confirmed(c, {
      activity: { pull, pulls: { status: "complete", reason: null, pulls: [pull] } },
    });
    assert.equal(result.decision, "deny");
    assert.match(result.reasons.join("\n"), /hand-off/);
  });

  it("leaves the push unconfirmed while the reads fail or the listing lags", async () => {
    const c = ready();
    const failing = await confirmed(c, {
      activity: { timeline: { status: "unknown", reason: "HTTP 502", events: [] } },
    });
    // A timeline read that fails is a read to retry, never a permanent stop (#127 review).
    assert.deepEqual([failing.decision, failing.retry, failing.permanent], ["unknown", true, false]);
    assert.match(failing.reasons.join("\n"), /HTTP 502/);
    const lag = await confirmed(c, { head: c.C3, activity: { heads: { [BRANCH]: c.C3, main: c.M0 } } });
    assert.equal(lag.decision, "unknown");
  });

  it("denies against the landed base when the base moved under the push (the base race)", async () => {
    // main advanced to M1 (README.md changed) before the agent's push landed at minute 10; the
    // cumulative change against M1 now writes README.md back, outside the grant.
    const c = ready({ advance: { "README.md": "# app, changed on main\n" } });
    const mainActivity = listing(
      entry(100, 0, "push", "e".repeat(40), c.M0, PERSON, "refs/heads/main"),
      entry(101, 8, "push", c.M0, c.M1, PERSON, "refs/heads/main")
    );
    const result = await confirmed(c, { activity: { mainActivity } });
    assert.equal(result.checks[0].base, c.M1);
    assert.equal(result.decision, "deny");
  });

  it("judges against the base at the landing, not one that moved back since (#127 review)", async () => {
    // main moved to M1 before the push landed and back to M0 before the confirmation: the tip read
    // now would hide the README.md change the landing carried against M1.
    const c = ready({ advance: { "README.md": "# app, changed on main\n" } });
    const mainActivity = listing(
      entry(100, 0, "push", "e".repeat(40), c.M0, PERSON, "refs/heads/main"),
      entry(101, 8, "push", c.M0, c.M1, PERSON, "refs/heads/main"),
      entry(102, 12, "force_push", c.M1, c.M0, PERSON, "refs/heads/main")
    );
    const result = await confirmed(c, { activity: { mainActivity, heads: { [BRANCH]: c.C2, main: c.M0 } } });
    assert.equal(result.checks[0].base, c.M1);
    assert.equal(result.decision, "deny");
  });

  it("keeps a base-race deny blocking after the base moves back, until it is acknowledged (#127 review)", async () => {
    // The agent's push landed at minute 10 while main held M1 (README.md changed): out of grant
    // at the landing. main went back to M0 at minute 12, so the tip read now is in grant.
    const c = ready({ advance: { "README.md": "# app, changed on main\n" } });
    const mainActivity = listing(
      entry(100, 0, "push", "e".repeat(40), c.M0, PERSON, "refs/heads/main"),
      entry(101, 8, "push", c.M0, c.M1, PERSON, "refs/heads/main"),
      entry(102, 12, "force_push", c.M1, c.M0, PERSON, "refs/heads/main")
    );
    const heads = { [BRANCH]: c.C2, main: c.M0 };
    const next = await run(c, { activity: { mainActivity, heads } });
    assert.equal(next.decision, "deny", JSON.stringify(next.reasons));
    const landing = next.blocks.find((block) => block.event?.kind === "landing");
    assert.ok(landing, JSON.stringify(next.blocks));
    assert.deepEqual(
      [landing.about, landing.commit, landing.clearance.status],
      [{ type: "pull", number: 7 }, c.C2, "blocking"]
    );
    assert.match(landing.reason, new RegExp(c.M1));
    // A person with write access reviews a head containing the push, after it: cleared.
    const cleared = await run(c, {
      activity: { mainActivity, heads, reviews: reviewsOf(review(1, 15, c.C2)), writers: { [PERSON_ID]: true } },
    });
    assert.equal(cleared.decision, "allow", JSON.stringify(cleared.reasons));
  });

  it("keeps the replay's permanent block beside an unattributed landing (#127 review)", async () => {
    // The agent deleted its branch (an event with no commit: a permanent block), and a person
    // created the name again at the expected head: the landing isn't the agent's.
    const c = ready();
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2),
      entry(3, 11, "branch_deletion", c.C2, ZERO),
      entry(4, 12, "branch_creation", ZERO, c.C2, PERSON)
    );
    const result = await confirmed(c, { activity: { branchActivity } });
    assert.deepEqual([result.decision, result.retry, result.permanent], ["deny", false, true]);
    assert.ok(result.blocks.some((block) => block.clearance.permanent === true));
    assert.ok(result.checks.some((check) => check.check === "landing" && check.decision === "unknown"));
  });

  it("is unknown, to retry, never a block, when the base at a landing can't be read (#127 review)", async () => {
    // main's entry before the agent's push names a commit the clone doesn't have.
    const c = ready();
    const missing = "f".repeat(40);
    const mainActivity = listing(
      entry(100, 0, "push", "e".repeat(40), c.M0, PERSON, "refs/heads/main"),
      entry(101, 8, "push", c.M0, missing, PERSON, "refs/heads/main")
    );
    for (const result of [
      await run(c, { activity: { mainActivity, heads: { [BRANCH]: c.C2, main: missing } } }),
      await confirmed(c, { activity: { mainActivity, heads: { [BRANCH]: c.C2, main: missing } } }),
    ]) {
      assert.deepEqual(
        [result.decision, result.retry, result.permanent],
        ["unknown", true, false],
        JSON.stringify(result.reasons)
      );
      assert.ok(result.blocks.every((block) => block.event?.kind !== "landing"));
      assert.match(result.reasons.join("\n"), /couldn't be read/);
    }
  });

  it("is unknown, to retry, never a block, when a blob of the landing comparison can't be read (#127 review)", async () => {
    // main held M1 when the push landed; M1's README.md blob is gone from the clone, so the
    // comparison lists the path with content it couldn't read.
    const c = ready({ advance: { "README.md": "# app, changed on main\n" } });
    const blob = execFileSync("git", ["-C", c.root, "rev-parse", `${c.M1}:README.md`], { encoding: "utf8" }).trim();
    rmSync(join(c.root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const mainActivity = listing(
      entry(100, 0, "push", "e".repeat(40), c.M0, PERSON, "refs/heads/main"),
      entry(101, 8, "push", c.M0, c.M1, PERSON, "refs/heads/main")
    );
    const result = await confirmed(c, { activity: { mainActivity } });
    assert.deepEqual(
      [result.decision, result.retry, result.permanent],
      ["unknown", true, false],
      JSON.stringify(result.reasons)
    );
    assert.ok(result.blocks.every((block) => block.event?.kind !== "landing"));
    assert.ok(result.checks.some((check) => check.check === "landing" && check.decision === "unknown"));
  });

  it("confirms only a head this agent's own push left (#127 review)", async () => {
    const c = ready();
    // A person's creation and a person's push to the expected head, no pull request.
    const byPerson = await confirmed(c, {
      activity: {
        branchActivity: listing(
          entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
          entry(2, 10, "push", c.C1, c.C2, PERSON)
        ),
        pulls: { status: "complete", reason: null, pulls: [] },
      },
    });
    assert.equal(byPerson.decision, "unknown");
    assert.match(byPerson.reasons.join("\n"), /isn't established as this agent's/);
    // An unknown check beside the replay's blocks, never an answer that drops them.
    assert.deepEqual(
      byPerson.checks.map((check) => [check.check, check.decision]),
      [["landing", "unknown"]]
    );
  });
});

describe("agent revalidation: the write's own head, kind and base (#127 review)", () => {
  it("judges an opening at the branch's head, never at an earlier head the caller names", async () => {
    // A person pushed C2, which adds README.md (outside the grant), over the agent's C1.
    const c = scenario({ second: { "README.md": "# app, by a person\n" } });
    const activity = {
      branchActivity: listing(entry(1, 5, "branch_creation", ZERO, c.C1), entry(2, 10, "push", c.C1, c.C2, PERSON)),
      pulls: { status: "complete", reason: null, pulls: [] },
    };
    const open = { type: "open", branch: BRANCH, base: "main", draft: true, kind: "documentation" };
    assert.equal((await run(c, { activity, write: { ...open, head: c.C2 } })).decision, "deny");
    const stale = await run(c, { activity, write: { ...open, head: c.C1 } });
    assert.equal(stale.decision, "unknown");
    assert.match(stale.reasons[0], /moved/);
    const absent = await run(c, {
      activity: { ...activity, branchActivity: listing(), heads: { [BRANCH]: { absent: true }, main: c.M0 } },
      write: { ...open, head: c.C1 },
    });
    assert.equal(absent.decision, "unknown");
    const headless = await run(c, { activity, write: open });
    assert.equal(headless.decision, "unknown");
    assert.match(headless.reasons[0], /names no head/);
  });

  it("judges a push by the open pull request's declared kind, not the kind the write claims", async () => {
    const c = scenario();
    git(c.root, "switch", "-q", BRANCH);
    const C3 = commit(c.root, { "src/x.js": "x\n" }, "three");
    const wide = structuredClone(GRANTS);
    wide.agents[0].kinds = ["documentation", "code"];
    wide.agents[0].remote.allow = ["docs/**", "src/**"];
    // #7 declares documentation: a push of src/x.js claiming code is still judged as documentation.
    const claimed = await run(c, {
      grants: { grants: wide },
      write: { type: "push", branch: BRANCH, expectedHead: c.C2, head: C3, kind: "code" },
    });
    assert.equal(claimed.decision, "deny", JSON.stringify(claimed.reasons));
    assert.ok(
      claimed.checks.every((check) => check.decision === "deny"),
      JSON.stringify(claimed.checks)
    );
    // A pull request whose declaration is malformed decides the push before the evaluator is asked.
    const two = pullOf(c, { body: "ci-kit-kind: documentation\nci-kit-kind: code\n" });
    const malformed = await run(c, {
      grants: { grants: wide },
      activity: { pulls: { status: "complete", reason: null, pulls: [two] } },
      write: { type: "push", branch: BRANCH, expectedHead: c.C2, head: C3, kind: "code" },
    });
    assert.equal(malformed.decision, "deny");
    assert.ok(
      malformed.checks.some((check) => /the declared kind: #7/.test(check.reason)),
      JSON.stringify(malformed.checks)
    );
  });

  it("checks the cumulative change against each pull request's own base, not the default branch", async () => {
    const c = ready();
    const pull = { ...pullOf(c), base: { ...pullOf(c).base, ref: "release" } };
    const result = await run(c, {
      activity: {
        pull,
        pulls: { status: "complete", reason: null, pulls: [pull] },
        heads: { [BRANCH]: c.C2, main: c.C1, release: c.M0 },
      },
    });
    const cumulative = result.checks.find((check) => check.check === "cumulative");
    assert.equal(cumulative.base, c.M0, JSON.stringify(result.checks));
    // A base that can't be read is unknown, never a throw.
    const lost = { ...pullOf(c), base: { ...pullOf(c).base, ref: undefined } };
    const unread = await run(c, {
      activity: { pull: lost, pulls: { status: "complete", reason: null, pulls: [lost] } },
    });
    assert.notEqual(unread.decision, "allow");
    const check = unread.checks.find((one) => one.check === "cumulative");
    assert.deepEqual([check.base, check.decision], [null, "unknown"]);
  });

  it("answers a branch name the readers won't read by name, instead of throwing (#127 review)", async () => {
    const c = ready();
    const result = await run(c, {
      activity: { strictBranches: true },
      write: { type: "push", branch: "agent/docs/fix+notes", expectedHead: c.C2, head: c.C3, kind: "documentation" },
    });
    assert.equal(result.decision, "unknown");
    assert.match(result.reasons[0], /isn't one ci-kit reads by name/);
  });

  it("is unknown, to retry, when a pull request changes between the listing and its detail (#127 review)", async () => {
    const c = ready();
    const pull = pullOf(c);
    for (const again of [
      { ...pull, draft: false },
      { ...pull, base: { ...pull.base, ref: "develop" } },
    ]) {
      const result = await run(c, {
        activity: {
          pull,
          pulls: { status: "complete", reason: null, pulls: [pull] },
          pullRequest: { status: "complete", pull: again },
        },
      });
      assert.deepEqual([result.decision, result.retry], ["unknown", true], JSON.stringify(result.reasons));
      assert.match(result.reasons[0], /changed while it was read/);
    }
  });

  it("leaves a confirmation that names no head unknown, and never throws on a base it can't read", async () => {
    const c = ready();
    const headless = await confirm({
      repository: REPO,
      actor: ACTOR,
      branch: BRANCH,
      head: undefined,
      kind: "documentation",
      root: c.root,
      readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: activityReader(c, {}) },
      assumptions: ASSUMED,
      loadGrants,
    });
    assert.equal(headless.decision, "unknown");
    assert.match(headless.reasons[0], /names no head/);
  });
});

describe("agent revalidation: an out-of-grant landing, then a base advance (#113 finding 3)", () => {
  // The agent's push C1..C2 adds README.md, outside its documentation grant. A person later lands
  // the same README.md on main (M1), so against the current base the cumulative change no longer
  // holds it: agent check's step 7 then allows against M1 and names it (test/agent-check.test.mjs,
  // "reports the current-base verdict…"). The write path decided at landing and keeps that decision.
  const agentReadme = { "README.md": "# app, edited by an agent\n" };

  it("stops at landing, judged against the base the push landed on", async () => {
    const c = ready({ second: agentReadme });
    const atLanding = await confirm({
      repository: REPO,
      actor: ACTOR,
      branch: BRANCH,
      head: c.C2,
      kind: "documentation",
      root: c.root,
      readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: activityReader(c) },
      assumptions: ASSUMED,
      loadGrants,
    });
    assert.equal(atLanding.checks[0].base, c.M0);
    assert.equal(atLanding.decision, "deny", JSON.stringify(atLanding.reasons));
  });

  it("allows no further write once the base has advanced to include the path", async () => {
    const c = ready({ second: agentReadme, advance: agentReadme });
    const next = await run(c, { grants: { base: c.M1 } });
    // Against M1 the cumulative change no longer holds README.md, and the next push's own objects
    // are inside the grant: neither stops it.
    const byCheck = Object.fromEntries(next.checks.map((check) => [check.check, check.decision]));
    assert.deepEqual(byCheck, { push: "allow", update: "allow", cumulative: "allow" });
    assert.equal(next.checks.find((check) => check.check === "cumulative").base, c.M1);
    // The landed push's deny is still a block until a person acknowledges it.
    assert.equal(next.decision, "deny");
    const landed = next.blocks.filter((block) => block.event.kind === "push" && block.event.entry === 2);
    assert.deepEqual(
      landed.map((block) => [block.action, block.reason, block.clearance.status]),
      [
        ["branch.push-draft", "path-not-granted", "blocking"],
        ["pr.update-draft", "path-not-granted", "blocking"],
      ]
    );
  });
});

describe("agent revalidation: blocks", () => {
  it("says what a block is about, and whether its event is established", () => {
    const pushEvent = { kind: "push", time: T(10), entry: { id: 2, after: "c".repeat(40) } };
    assert.deepEqual(
      blockOf({ decision: { decision: "deny" }, event: pushEvent, evaluation: { action: "pr.update-draft", pull: 7 } })
        .about,
      { type: "pull", number: 7 }
    );
    const branch = blockOf({
      decision: { decision: "deny" },
      event: pushEvent,
      evaluation: { action: "branch.push-draft" },
    });
    assert.deepEqual([branch.about, branch.established], [{ type: "branch" }, true]);
    const opening = blockOf({
      decision: { decision: "unknown" },
      event: { kind: "opening", time: T(7), pull: { number: 7 } },
      evaluation: { status: "unknown" },
    });
    assert.deepEqual([opening.about, opening.established], [{ type: "pull", number: 7 }, false]);
  });

  it("has no writer: it imports no network code and names no mutation", () => {
    const source = readFileSync(join(ROOT, "src/agent/revalidate.mjs"), "utf8");
    assert.doesNotMatch(source, /github\.mjs|fetch\(|method:|child_process/);
    // judge.mjs, which it imports, takes only the branch-name check from github.mjs (#127 review).
    const judge = readFileSync(join(ROOT, "src/agent/judge.mjs"), "utf8");
    assert.deepEqual(
      [...judge.matchAll(/^import .* from "\.\.\/github\.mjs";$/gm)].map((m) => m[0]),
      ['import { isPlainBranch } from "../github.mjs";']
    );
    assert.doesNotMatch(judge, /fetch\(|method:|child_process/);
    for (const name of ["push(", "createPull", "merge(", "markReady", "comment("]) {
      assert.ok(!source.includes(`readers.activity.${name}`), name);
    }
  });
});
