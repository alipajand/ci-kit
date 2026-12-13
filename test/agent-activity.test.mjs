// R15's GitHub readers for the historical audit and revalidation (src/agent/activity.mjs): every
// listing read to its end and bound to its repository, malformed or duplicated entries, unknown
// types, ordering, fork networks and caps. An incomplete listing is never an empty one.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ACTIVITY_TYPES,
  PULL_COMMITS_CAP,
  activityEntry,
  apiActivityReader,
  pullOf,
  timeOf,
  timelineEvent,
} from "../src/agent/activity.mjs";

const ROOT = join(import.meta.dirname, "..");
const API = "https://api.github.com";
const REPO = { name: "acme/app", id: 4242 };
const SHA = (char) => char.repeat(40);
const ZERO = "0".repeat(40);

const push = (
  id,
  after,
  {
    before = SHA("a"),
    type = "push",
    time = "2026-12-01T10:00:00Z",
    ref = "refs/heads/agent/x",
    actor = { id: 9, type: "User", login: "p" },
  } = {}
) => ({
  id,
  before,
  after,
  ref,
  timestamp: time,
  activity_type: type,
  actor,
});

const pull = (
  number,
  {
    state = "open",
    draft = true,
    created = "2026-12-01T09:00:00Z",
    closed = null,
    merged = null,
    head = "agent/x",
    repo = 4242,
  } = {}
) => ({
  number,
  state,
  draft,
  user: { id: 9, type: "User", login: "p" },
  created_at: created,
  closed_at: closed,
  merged_at: merged,
  head: { ref: head, sha: SHA("b"), repo: { id: repo } },
  base: { ref: "main", sha: SHA("c"), repo: { id: 4242 } },
  body: "ci-kit-kind: documentation",
  labels: [{ name: "ci-kit/kind:documentation" }],
});

/** A reader over fixed answers: `pages` maps a path to `{ body, next }`; `answers` maps a path to a body. */
const repository = { id: 4242, fork: false, forks_count: 0, default_branch: "main" };

function reader({ pages = {}, answers: given = {} } = {}) {
  // The repository's own read answers by default: a listing confirms the name is the id it's bound to.
  const answers = { "/repos/acme/app": repository, ...given };
  const asked = [];
  const page = async (path) => {
    asked.push(path);
    if (!Object.hasOwn(pages, path)) throw Object.assign(new Error("HTTP 500"), { status: 500 });
    return pages[path];
  };
  const get = async (path) => {
    asked.push(path);
    const answer = answers[path];
    if (answer === undefined) throw Object.assign(new Error("HTTP 404"), { status: 404 });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { asked, reader: apiActivityReader({ token: "t", get, page }) };
}

describe("agent activity: normalizing", () => {
  it("reads timestamps only in GitHub's form, and only real dates", () => {
    assert.equal(timeOf("2026-12-11T03:24:36Z"), Date.UTC(2026, 11, 11, 3, 24, 36));
    assert.equal(timeOf("2026-12-11T03:24:36.5Z"), Date.UTC(2026, 11, 11, 3, 24, 36, 500));
    for (const bad of ["2026-02-30T00:00:00Z", "2026-12-11 03:24:36Z", "2026-12-11T03:24:36+01:00", 7, null]) {
      assert.equal(timeOf(bad), null, String(bad));
    }
  });

  it("normalizes an activity entry, an all-zero commit as none, and a type GitHub doesn't document as unrecognized", () => {
    const entry = activityEntry(push(1, SHA("b"), { before: ZERO, type: "branch_creation" }));
    assert.deepEqual(entry, {
      id: 1,
      type: "branch_creation",
      before: null,
      after: SHA("b"),
      ref: "refs/heads/agent/x",
      time: Date.UTC(2026, 11, 1, 10),
      actor: { id: 9, type: "User", login: "p" },
    });
    assert.equal(activityEntry(push(2, SHA("b"), { type: "teleport" })).type, "unrecognized");
    assert.deepEqual(activityEntry(push(3, ZERO, { type: "branch_deletion" })).after, null);
    assert.deepEqual(activityEntry({ ...push(4, SHA("b")), actor: null }).actor, { unknown: "no account" });
    for (const bad of [
      null,
      { ...push(5, "b") },
      { ...push(0, SHA("b")) },
      { ...push(6, SHA("b")), ref: "main" },
      { ...push(7, SHA("b")), timestamp: "x" },
    ]) {
      assert.equal(activityEntry(bad), null);
    }
    assert.deepEqual([...ACTIVITY_TYPES].sort(), [
      "branch_creation",
      "branch_deletion",
      "force_push",
      "merge_queue_merge",
      "pr_merge",
      "push",
    ]);
  });

  it("normalizes timeline events: relevant, ignored, unrecognized and malformed", () => {
    assert.deepEqual(
      timelineEvent({
        event: "ready_for_review",
        id: 5,
        created_at: "2026-12-01T11:00:00Z",
        actor: { id: 9, type: "User" },
        commit_id: null,
      }),
      {
        type: "ready_for_review",
        id: 5,
        time: Date.UTC(2026, 11, 1, 11),
        actor: { id: 9, type: "User", login: null },
        commit: null,
      }
    );
    assert.deepEqual(timelineEvent({ event: "labeled" }), { type: "ignored" });
    // Enabling auto-merge and adding to a merge queue are pr.merge, read with their actors (#126 review).
    for (const name of ["auto_merge_enabled", "added_to_merge_queue"]) {
      assert.deepEqual(
        timelineEvent({ event: name, id: 6, created_at: "2026-12-01T11:00:00Z", actor: { id: 9, type: "User" } }),
        {
          type: name,
          id: 6,
          time: Date.UTC(2026, 11, 1, 11),
          actor: { id: 9, type: "User", login: null },
          commit: null,
        },
        name
      );
      assert.equal(timelineEvent({ event: name, id: 6, created_at: "2026-12-01T11:00:00Z" }), null, name);
    }
    // GitHub's retarget of a stacked pull request is a base change the replay sees (#125 review);
    // one with no actor is malformed, so the timeline is unknown.
    assert.deepEqual(
      timelineEvent({
        event: "automatic_base_change_succeeded",
        id: 10,
        created_at: "2026-12-01T11:00:00Z",
        actor: { id: 9, type: "User" },
      }),
      {
        type: "automatic_base_change_succeeded",
        id: 10,
        time: Date.UTC(2026, 11, 1, 11),
        actor: { id: 9, type: "User", login: null },
        commit: null,
      }
    );
    assert.equal(
      timelineEvent({
        event: "automatic_base_change_succeeded",
        id: 11,
        created_at: "2026-12-01T11:00:00Z",
        actor: null,
      }),
      null
    );
    assert.deepEqual(timelineEvent({ event: "draft_teleported" }), { type: "unrecognized", name: "draft_teleported" });
    assert.deepEqual(timelineEvent({ event: "<script>" }), { type: "unrecognized", name: "unrecognized" });
    assert.equal(timelineEvent({ event: "closed", id: 6, created_at: "bad", actor: { id: 9, type: "User" } }), null);
    assert.equal(
      timelineEvent({ event: "convert_to_draft", id: 7, created_at: "2026-12-01T11:00:00Z", actor: null }),
      null
    );
    assert.deepEqual(timelineEvent({ event: "committed", sha: SHA("d") }), { type: "committed", commit: SHA("d") });
    assert.equal(timelineEvent({ event: "committed" }), null);
    assert.deepEqual(timelineEvent({ event: "reviewed", state: "pending" }), { type: "ignored" });
    assert.equal(timelineEvent({ event: "reviewed", id: 8, state: "approved", user: { id: 1, type: "User" } }), null);
    assert.equal(timelineEvent({}), null);
  });

  it("normalizes a pull request, and refuses a malformed one", () => {
    const normal = pullOf(
      pull(3, { state: "closed", closed: "2026-12-02T00:00:00Z", merged: "2026-12-02T00:00:00Z" }),
      4242
    );
    assert.equal(normal.mergedAt, Date.UTC(2026, 11, 2));
    assert.equal(normal.sameRepository, true);
    assert.deepEqual(normal.labels, ["ci-kit/kind:documentation"]);
    assert.equal(pullOf(pull(3, { repo: 1 }), 4242).sameRepository, false);
    for (const bad of [
      { ...pull(3), draft: "yes" },
      { ...pull(3), state: "merged" },
      { ...pull(3), closed_at: "x" },
      null,
    ]) {
      assert.equal(pullOf(bad, 4242), null);
    }
  });
});

describe("agent activity: the activity listing", () => {
  const first = `/repos/acme/app/activity?ref=refs%2Fheads%2Fagent%2Fx&per_page=100`;

  it("reads every page to its end, bound to the repository's id", async () => {
    const { reader: r, asked } = reader({
      pages: {
        [first]: {
          body: [
            push(3, SHA("d"), { time: "2026-12-01T12:00:00Z" }),
            push(2, SHA("c"), { time: "2026-12-01T11:00:00Z" }),
          ],
          next: `${API}/repositories/4242/activity?ref=refs%2Fheads%2Fagent%2Fx&per_page=100&after=c1`,
        },
        [`${first}&after=c1`]: { body: [push(1, SHA("b"), { before: ZERO, type: "branch_creation" })], next: null },
      },
    });
    const answer = await r.activity(REPO, { ref: "refs/heads/agent/x" });
    assert.equal(answer.status, "complete", answer.reason);
    assert.deepEqual(
      answer.entries.map((entry) => entry.id),
      [3, 2, 1]
    );
    // The repository's own read, then the two pages.
    assert.deepEqual(asked, ["/repos/acme/app", first, `${first}&after=c1`]);
  });

  it("is unknown, never empty, when a page fails, the cap is reached or the link names another repository", async () => {
    const failed = await reader().reader.activity(REPO, { ref: "refs/heads/agent/x" });
    assert.deepEqual([failed.status, failed.entries], ["unknown", []]);
    assert.match(failed.reason, /read-failed, HTTP 500/);
    const elsewhere = await reader({
      pages: {
        [first]: {
          body: [push(1, SHA("b"))],
          next: `${API}/repositories/1/activity?ref=refs%2Fheads%2Fagent%2Fx&per_page=100&after=c`,
        },
      },
    }).reader.activity(REPO, { ref: "refs/heads/agent/x" });
    assert.match(elsewhere.reason, /unexpected-link/);
  });

  it("is unknown for a malformed, repeated, out-of-order or foreign entry", async () => {
    const cases = [
      [[{ id: 1 }], /malformed/],
      [[push(1, SHA("b")), push(1, SHA("c"))], /twice/],
      [
        [push(1, SHA("b"), { time: "2026-12-01T10:00:00Z" }), push(2, SHA("c"), { time: "2026-12-01T11:00:00Z" })],
        /newest first/,
      ],
      [[push(1, SHA("b"), { ref: "refs/heads/other" })], /another ref/],
    ];
    for (const [body, reason] of cases) {
      const answer = await reader({ pages: { [first]: { body, next: null } } }).reader.activity(REPO, {
        ref: "refs/heads/agent/x",
      });
      assert.equal(answer.status, "unknown");
      assert.match(answer.reason, reason);
    }
  });

  it("counts unrecognized types and equal times, which the replay treats as unknown where they matter", async () => {
    const body = [push(2, SHA("c"), { type: "teleport" }), push(1, SHA("b"))];
    const answer = await reader({ pages: { [first]: { body, next: null } } }).reader.activity(REPO, {
      ref: "refs/heads/agent/x",
    });
    assert.deepEqual([answer.status, answer.unrecognized, answer.ties], ["complete", 1, 1]);
  });

  it("reads the unfiltered listing, and refuses a ref that isn't a plain branch ref", async () => {
    const answer = await reader({
      pages: { "/repos/acme/app/activity?per_page=100": { body: [], next: null } },
    }).reader.activity(REPO);
    assert.deepEqual([answer.status, answer.entries], ["complete", []]);
    await assert.rejects(reader().reader.activity(REPO, { ref: "refs/heads/../x" }), /plain branch ref/);
    await assert.rejects(reader().reader.activity(REPO, { ref: "main" }), /plain branch ref/);
    await assert.rejects(reader().reader.activity({ name: "acme/app" }), /numeric id/);
  });
});

describe("agent activity: a branch's pull requests", () => {
  const path = `/repos/acme/app/pulls?head=acme%3Aagent%2Fx&state=all&sort=created&direction=asc&per_page=100`;

  it("lists every state, oldest first, and is complete only when the repository has no forks", async () => {
    const alone = reader({
      answers: { "/repos/acme/app": repository },
      pages: { [path]: { body: [pull(1), pull(2)], next: null } },
    });
    const answer = await alone.reader.pullsForHead(REPO, "agent/x");
    assert.equal(answer.status, "complete", answer.reason);
    assert.deepEqual(
      answer.pulls.map((p) => p.number),
      [1, 2]
    );
    const forked = reader({
      answers: { "/repos/acme/app": { ...repository, forks_count: 3 } },
      pages: { [path]: { body: [pull(1)], next: null } },
    });
    const shared = await forked.reader.pullsForHead(REPO, "agent/x");
    assert.equal(shared.status, "unknown");
    assert.match(shared.reason, /forks/);
    const fork = reader({
      answers: { "/repos/acme/app": { ...repository, fork: true } },
      pages: { [path]: { body: [], next: null } },
    });
    assert.equal((await fork.reader.pullsForHead(REPO, "agent/x")).status, "unknown");
  });

  it("is unknown for another repository's id, a head that isn't this branch, a malformed or repeated pull request", async () => {
    const moved = reader({ answers: { "/repos/acme/app": { ...repository, id: 1 } } });
    assert.match((await moved.reader.pullsForHead(REPO, "agent/x")).reason, /isn't the one/);
    for (const [body, reason] of [
      [[pull(1, { head: "agent/y" })], /isn't this repository's branch/],
      [[pull(1, { repo: 77 })], /isn't this repository's branch/],
      [[{ number: 1 }], /malformed/],
      [[pull(1), pull(1)], /twice/],
    ]) {
      const r = reader({ answers: { "/repos/acme/app": repository }, pages: { [path]: { body, next: null } } });
      const answer = await r.reader.pullsForHead(REPO, "agent/x");
      assert.equal(answer.status, "unknown");
      assert.match(answer.reason, reason);
    }
    const failed = reader({ answers: { "/repos/acme/app": repository } });
    assert.equal((await failed.reader.pullsForHead(REPO, "agent/x")).status, "unknown");
  });
});

describe("agent activity: one pull request", () => {
  it("reads the pull request with the App it was opened through", async () => {
    const r = reader({
      answers: {
        "/repos/acme/app/pulls/3": pull(3),
        "/repos/acme/app/issues/3": { number: 3, performed_via_github_app: { id: 987654 } },
      },
    });
    const answer = await r.reader.pullRequest(REPO, 3);
    assert.deepEqual([answer.status, answer.pull.app], ["complete", { appId: 987654 }]);
    const none = reader({
      answers: {
        "/repos/acme/app/pulls/3": pull(3),
        "/repos/acme/app/issues/3": { number: 3, performed_via_github_app: null },
      },
    });
    assert.equal((await none.reader.pullRequest(REPO, 3)).pull.app, null);
    assert.equal((await reader().reader.pullRequest(REPO, 3)).status, "unknown");
    await assert.rejects(reader().reader.pullRequest(REPO, 0), /positive/);
  });

  // #126 review: an issue read that fails doesn't discard the validated pull request detail.
  it("keeps the pull request's detail beside an unknown answer when only the App's read fails", async () => {
    const noIssue = await reader({ answers: { "/repos/acme/app/pulls/3": pull(3) } }).reader.pullRequest(REPO, 3);
    assert.equal(noIssue.status, "unknown");
    assert.equal(noIssue.pull, undefined);
    assert.equal(noIssue.detail.number, 3);
    const otherIssue = await reader({
      answers: { "/repos/acme/app/pulls/3": pull(3), "/repos/acme/app/issues/3": { number: 4 } },
    }).reader.pullRequest(REPO, 3);
    assert.deepEqual(
      [otherIssue.status, otherIssue.reason, otherIssue.detail.number],
      ["unknown", "the pull request is malformed", 3]
    );
    // A detail that didn't read, or didn't validate, is no evidence: nothing is kept.
    const noPull = await reader({ answers: { "/repos/acme/app/issues/3": { number: 3 } } }).reader.pullRequest(REPO, 3);
    assert.deepEqual([noPull.status, noPull.detail], ["unknown", undefined]);
    const badPull = await reader({
      answers: { "/repos/acme/app/pulls/3": { number: 3 }, "/repos/acme/app/issues/3": { number: 3 } },
    }).reader.pullRequest(REPO, 3);
    assert.deepEqual([badPull.status, badPull.detail], ["unknown", undefined]);
  });

  it("reads the timeline to its end, dropping documented events that change nothing", async () => {
    const path = "/repos/acme/app/issues/3/timeline?per_page=100";
    const events = [
      { event: "labeled" },
      { event: "ready_for_review", id: 1, created_at: "2026-12-01T11:00:00Z", actor: { id: 9, type: "User" } },
      { event: "copilot_magic", id: 2 },
      { event: "committed", sha: SHA("d") },
    ];
    const answer = await reader({ pages: { [path]: { body: events, next: null } } }).reader.timeline(REPO, 3);
    assert.equal(answer.status, "complete");
    assert.deepEqual(
      answer.events.map((event) => event.type),
      ["ready_for_review", "committed"]
    );
    assert.deepEqual(answer.unrecognized, ["copilot_magic"]);
    const capped = await reader({
      pages: { [path]: { body: [], next: `${API}/repositories/4242/issues/3/timeline?per_page=100&page=2` } },
    }).reader.timeline(REPO, 3);
    assert.equal(capped.status, "unknown");
    // A later page that fails leaves the timeline unknown, with the events already read kept and
    // validated, so an agent's action on them is still judged (#126 review).
    const partial = await reader({
      pages: { [path]: { body: events, next: `${API}/repositories/4242/issues/3/timeline?per_page=100&page=2` } },
    }).reader.timeline(REPO, 3);
    assert.equal(partial.status, "unknown");
    assert.deepEqual(
      partial.events.map((event) => event.type),
      ["ready_for_review", "committed"]
    );
    assert.deepEqual(partial.unrecognized, ["copilot_magic"]);
    const twice = await reader({ pages: { [path]: { body: [events[1], events[1]], next: null } } }).reader.timeline(
      REPO,
      3
    );
    assert.match(twice.reason, /twice/);
    const malformed = await reader({ pages: { [path]: { body: [{ event: "closed" }], next: null } } }).reader.timeline(
      REPO,
      3
    );
    assert.match(malformed.reason, /malformed/);
    // A malformed or repeated event leaves the timeline unknown, and the valid events after it
    // are still validated and kept (#126 review).
    const approval = {
      event: "reviewed",
      id: 8,
      state: "approved",
      submitted_at: "2026-12-01T12:00:00Z",
      user: { id: 9, type: "User" },
      commit_id: SHA("e"),
    };
    const after = await reader({
      pages: { [path]: { body: [{ event: "closed" }, events[1], events[1], approval], next: null } },
    }).reader.timeline(REPO, 3);
    assert.equal(after.status, "unknown");
    assert.match(after.reason, /malformed/);
    assert.deepEqual(
      after.events.map((event) => event.type),
      ["ready_for_review", "reviewed"]
    );
  });

  it("reads submitted reviews, skipping pending ones", async () => {
    const path = "/repos/acme/app/pulls/3/reviews?per_page=100";
    const review = {
      id: 4,
      state: "APPROVED",
      submitted_at: "2026-12-02T00:00:00Z",
      commit_id: SHA("e"),
      user: { id: 1, type: "User", login: "m" },
    };
    const answer = await reader({
      pages: { [path]: { body: [review, { state: "PENDING" }], next: null } },
    }).reader.reviews(REPO, 3);
    assert.deepEqual(answer.reviews, [
      {
        id: 4,
        actor: { id: 1, type: "User", login: "m" },
        commit: SHA("e"),
        state: "APPROVED",
        time: Date.UTC(2026, 11, 2),
      },
    ]);
    const malformed = await reader({
      pages: { [path]: { body: [{ ...review, commit_id: "x" }], next: null } },
    }).reader.reviews(REPO, 3);
    assert.equal(malformed.status, "unknown");
    const twice = await reader({ pages: { [path]: { body: [review, review], next: null } } }).reader.reviews(REPO, 3);
    assert.match(twice.reason, /twice/);
    assert.equal((await reader().reader.reviews(REPO, 3)).status, "unknown");
  });

  it("reads commits with their linked accounts, and is unknown at GitHub's cap of 250", async () => {
    const path = "/repos/acme/app/pulls/3/commits?per_page=100";
    const commit = (sha, author) => ({ sha, commit: { message: "m" }, author, committer: null });
    const answer = await reader({
      pages: { [path]: { body: [commit(SHA("d"), { id: 9, type: "User", login: "p" })], next: null } },
    }).reader.pullCommits(REPO, 3);
    assert.deepEqual(answer.commits[0].author, { id: 9, type: "User", login: "p" });
    assert.deepEqual(answer.commits[0].committer, { unknown: "not linked to an account" });
    // GitHub's cap, served as GitHub serves it: pages of at most 100.
    const many = Array.from({ length: PULL_COMMITS_CAP }, () => commit(SHA("d"), null));
    const page = (n) => `https://api.github.com/repos/acme/app/pulls/3/commits?per_page=100&page=${n}`;
    const capped = await reader({
      pages: {
        [path]: { body: many.slice(0, 100), next: page(2) },
        [`${path}&page=2`]: { body: many.slice(100, 200), next: page(3) },
        [`${path}&page=3`]: { body: many.slice(200), next: null },
      },
    }).reader.pullCommits(REPO, 3);
    assert.match(capped.reason, /at most 250/);
    const malformed = await reader({ pages: { [path]: { body: [{ sha: "x" }], next: null } } }).reader.pullCommits(
      REPO,
      3
    );
    assert.equal(malformed.status, "unknown");
  });
});

describe("agent activity: reviewers, containment and the head", () => {
  it("reads write access bound to the reviewer's id, never by login alone", async () => {
    const path = "/repos/acme/app/collaborators/m/permission";
    const read = (body) => reader({ answers: { [path]: body } }).reader.writeAccess(REPO, { id: 1, login: "m" });
    assert.equal(await read({ permission: "write", user: { id: 1 } }), true);
    assert.equal(await read({ permission: "admin", role_name: "maintain", user: { id: 1 } }), true);
    assert.equal(await read({ permission: "read", user: { id: 1 } }), false);
    assert.equal(await read({ permission: "write", user: { id: 2 } }), "unknown");
    assert.equal(await read({ permission: "custom-thing", user: { id: 1 } }), "unknown");
    // A 404 can be a repository the token can't see: it establishes nothing (#124 review).
    assert.equal(await reader().reader.writeAccess(REPO, { id: 1, login: "m" }), "unknown");
    assert.equal(await read(Object.assign(new Error("HTTP 502"), { status: 502 })), "unknown");
    assert.equal(await reader().reader.writeAccess(REPO, { id: 1, login: "../x" }), "unknown");
  });

  it("reads containment through the compare, from the commit itself", async () => {
    const path = `/repos/acme/app/compare/${SHA("a")}...${SHA("b")}?per_page=1`;
    const read = (body) => reader({ answers: { [path]: body } }).reader.contains(REPO, SHA("a"), SHA("b"));
    assert.equal(await read({ status: "ahead", merge_base_commit: { sha: SHA("a") } }), true);
    assert.equal(await read({ status: "identical", merge_base_commit: { sha: SHA("a") } }), true);
    assert.equal(await read({ status: "diverged", merge_base_commit: { sha: SHA("c") } }), false);
    assert.equal(await read({ status: "ahead", merge_base_commit: { sha: SHA("c") } }), false);
    assert.equal(await read({ status: "weird" }), "unknown");
    assert.equal(await read(Object.assign(new Error("HTTP 500"), { status: 500 })), "unknown");
    assert.equal(await reader().reader.contains(REPO, "a", SHA("b")), "unknown");
    // Nor does a 404 here: a commit the repository lacks and an unreadable repository look alike.
    assert.equal(await read(Object.assign(new Error("HTTP 404"), { status: 404 })), "unknown");
  });

  it("reads the head, an absent branch only once the repository is read, and nothing else as a head", async () => {
    const path = "/repos/acme/app/git/ref/heads/agent/x";
    const head = await reader({
      answers: { [path]: { ref: "refs/heads/agent/x", object: { type: "commit", sha: SHA("b") } } },
    }).reader.head(REPO, "agent/x");
    assert.deepEqual(head, { sha: SHA("b") });
    assert.deepEqual(await reader({ answers: { "/repos/acme/app": repository } }).reader.head(REPO, "agent/x"), {
      absent: true,
    });
    // The repository unread: an absent branch can't be told from a renamed repository.
    assert.ok((await reader({ answers: { "/repos/acme/app": undefined } }).reader.head(REPO, "agent/x")).unknown);
    const tag = await reader({
      answers: { [path]: { ref: "refs/heads/agent/x", object: { type: "tag", sha: SHA("b") } } },
    }).reader.head(REPO, "agent/x");
    assert.ok(tag.unknown);
    assert.ok(
      (
        await reader({ answers: { [path]: Object.assign(new Error("HTTP 502"), { status: 502 }) } }).reader.head(
          REPO,
          "agent/x"
        )
      ).unknown
    );
  });
});

describe("agent activity: no other source", () => {
  it("reads only through src/github.mjs", () => {
    const code = readFileSync(join(ROOT, "src/agent/activity.mjs"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(code, /process\.env|node:fs|node:http|node:https|node:net|fetch\(|node:child_process/);
  });
});

describe("agent activity: the independent review (#124)", () => {
  it("is unknown when the name now names another repository, for every listing, before listing it", async () => {
    const moved = { "/repos/acme/app": { ...repository, id: 77 } };
    const { reader: r, asked } = reader({ answers: moved });
    for (const answer of [
      await r.activity(REPO, { ref: "refs/heads/agent/x" }),
      await r.timeline(REPO, 3),
      await r.reviews(REPO, 3),
      await r.pullCommits(REPO, 3),
    ]) {
      assert.equal(answer.status, "unknown");
      assert.match(answer.reason, /isn't the one the evidence is bound to/);
    }
    // One repository read for all four, and no listing page.
    assert.deepEqual(asked, ["/repos/acme/app"]);
  });

  it("is unknown for a commit listed twice", async () => {
    const path = "/repos/acme/app/pulls/3/commits?per_page=100";
    const commit = { sha: SHA("d"), commit: { message: "m" }, author: null, committer: null };
    const answer = await reader({ pages: { [path]: { body: [commit, commit], next: null } } }).reader.pullCommits(
      REPO,
      3
    );
    assert.deepEqual([answer.status, answer.reason], ["unknown", "a commit is listed twice"]);
  });

  it("reads a label list with a nameless label as unknown, never as fewer labels", () => {
    const raw = (labels) => ({
      number: 3,
      state: "open",
      draft: true,
      user: { id: 1, type: "User", login: "a" },
      created_at: "2026-12-01T10:00:00Z",
      closed_at: null,
      merged_at: null,
      head: { ref: "agent/x", sha: SHA("b"), repo: { id: 4242 } },
      base: { ref: "main", sha: SHA("a"), repo: { id: 4242 } },
      body: "",
      labels,
    });
    assert.equal(pullOf(raw([{}]), 4242).labels, null);
    assert.equal(pullOf(raw([{ name: "a" }, { color: "red" }]), 4242).labels, null);
    assert.deepEqual(pullOf(raw([]), 4242).labels, []);
    assert.deepEqual(pullOf(raw([{ name: "ci-kit/kind:docs" }]), 4242).labels, ["ci-kit/kind:docs"]);
  });

  it("asks for the repository again after a failed read, sharing one read while it's in flight", async () => {
    const path = "/repos/acme/app/pulls/3/reviews?per_page=100";
    const asked = [];
    let calls = 0;
    const get = async (p) => {
      asked.push(p);
      if (p !== "/repos/acme/app") throw Object.assign(new Error("HTTP 404"), { status: 404 });
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("HTTP 503"), { status: 503 });
      return repository;
    };
    const page = async (p) => (p === path ? { body: [], next: null } : Promise.reject(new Error("unexpected")));
    const r = apiActivityReader({ token: "t", get, page });
    const [first, again] = await Promise.all([r.reviews(REPO, 3), r.reviews(REPO, 3)]);
    assert.deepEqual([first.status, again.status], ["unknown", "unknown"]);
    assert.match(first.reason, /wasn't read \(a read failed \(HTTP 503\)\)/);
    const later = await r.reviews(REPO, 3);
    assert.equal(later.status, "complete", later.reason);
    assert.equal(asked.filter((p) => p === "/repos/acme/app").length, 2);
  });

  it("is unknown for a committed timeline event listed twice", async () => {
    const path = "/repos/acme/app/issues/3/timeline?per_page=100";
    const committed = { event: "committed", sha: SHA("d") };
    const answer = await reader({ pages: { [path]: { body: [committed, committed], next: null } } }).reader.timeline(
      REPO,
      3
    );
    assert.deepEqual([answer.status, answer.reason], ["unknown", "a timeline event is listed twice"]);
  });

  it("gives base write permission precedence over a custom role name", async () => {
    const path = "/repos/acme/app/collaborators/m/permission";
    const read = (body) => reader({ answers: { [path]: body } }).reader.writeAccess(REPO, { id: 1, login: "m" });
    assert.equal(await read({ permission: "write", role_name: "deployer", user: { id: 1 } }), true);
    assert.equal(await read({ permission: "admin", role_name: "org-admin-custom", user: { id: 1 } }), true);
    assert.equal(await read({ permission: "read", role_name: "auditor", user: { id: 1 } }), "unknown");
    assert.equal(await read({ permission: "read", role_name: "triage", user: { id: 1 } }), false);
    assert.equal(await read({ permission: "write", role_name: "deployer", user: { id: 2 } }), "unknown");
  });
});
