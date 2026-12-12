// `ci-kit agent check` (src/agent/check.mjs, R15; #113): the eight-step audit of an
// agent-authored pull request, over a real clone and fake GitHub readers. It runs no pull request
// code, writes nothing, and every fact it can't read or order is `unknown`, never `allow`.
// Each block names the #113 finding or design rule it holds.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  CHECK_CONTRACT,
  CHECK_LIMITS,
  agentCheck,
  decisionOf,
  declaredKind,
  authorFact,
  evaluatorActor,
  verdictOf,
} from "../src/agent/check.mjs";
import { runAgent } from "../src/agent/command.mjs";
import { gitBlobId, loadGrants } from "../src/agent/grants.mjs";
import { EXIT } from "../src/cli.mjs";
import { isPlainBranch } from "../src/github.mjs";
import { UNESTABLISHED } from "../src/agent/replay.mjs";
import { loadSchema, validate } from "../src/json-schema.mjs";
import { CLI, ROOT, assertContract, assertGolden, capture, gitRepository } from "./cli-helpers.mjs";

const bytes = (text) => new TextEncoder().encode(text);
const REPO = "acme/app";
const REPO_ID = 42;
const USER_ID = 1234567;
const PERSON_ID = 7;
const BRANCH = "agent/docs/fix";
const T = (minute) => Date.UTC(2026, 11, 1, 10, minute);
const ASSUMED = Object.freeze({ gapFree: true, ageUniform: true });
const AGENT = { id: USER_ID, type: "User", login: "docs-agent" };
const PERSON = { id: PERSON_ID, type: "User", login: "maintainer" };

const GRANTS = {
  version: 1,
  agents: [
    {
      id: "docs-agent",
      identity: { type: "user", userId: USER_ID },
      capabilities: ["read", "branch.push-draft", "pr.open-draft", "pr.update-draft", "comment"],
      kinds: ["documentation"],
      remote: { allow: ["docs/**"] },
      policyPaths: [".github/workflows/ci.yml"],
      branches: { prefix: "agent/docs/" },
    },
  ],
};
const WORKFLOW =
  "on: pull_request\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test\n";

// Fixture git never sees the caller's GIT_* variables.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
const git = (root, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();
function commit(root, files, message, executable = []) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const path of executable) chmodSync(join(root, path), 0o755);
  git(root, "add", "-A");
  // The mode committed is the one given, whatever core.fileMode says about the worktree.
  for (const path of executable) git(root, "update-index", "--chmod=+x", "--", path);
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}

/**
 * The clone: main's first commit (M0), then the agent's branch with two commits (C1, C2). `second`
 * is what C2 writes, with the paths in `executable` committed as executable; `advance`, when
 * given, is a later main commit (M1) on top of M0.
 */
// Every scenario's clone, removed when the file's tests end, whatever they did (#126 review).
const clones = [];
after(() => {
  for (const root of clones) rmSync(root, { recursive: true, force: true });
});

function scenario({ second = { "docs/guide.md": "# Guide\n\nTwo.\n" }, advance = null, executable = [] } = {}) {
  const root = gitRepository({
    "README.md": "# app\n",
    "docs/guide.md": "# Guide\n",
    ".github/workflows/ci.yml": WORKFLOW,
  });
  clones.push(root);
  const M0 = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-qc", BRANCH);
  const C1 = commit(root, { "docs/guide.md": "# Guide\n\nOne.\n" }, "one");
  const C2 = commit(root, second, "two", executable);
  let M1 = null;
  if (advance) {
    git(root, "switch", "-q", "main");
    M1 = commit(root, advance, "advance");
  }
  return { root, M0, C1, C2, M1 };
}

/** The grants reads: the repository, the pull request's base, the file, and its history. */
function grantsReader({
  base,
  grants = GRANTS,
  fileError = null,
  older = {},
  listing = null,
  defaultBranch = () => "main",
}) {
  const data = bytes(JSON.stringify(grants));
  return {
    async repository(name) {
      return { id: REPO_ID, fullName: name, defaultBranch: defaultBranch() };
    },
    async branchTip() {
      return base;
    },
    async pullRequest() {
      return { baseRef: "main", baseSha: base };
    },
    async file(name, sha) {
      if (fileError) throw fileError;
      if (older[sha]) {
        const earlier = bytes(JSON.stringify(older[sha]));
        return { bytes: earlier, blob: gitBlobId(earlier) };
      }
      if (sha !== base) throw new Error(`the test reader refuses ${sha}`);
      return grants === null ? null : { bytes: data, blob: gitBlobId(data) };
    },
    async fileCommits() {
      return listing ?? { items: [base, ...Object.keys(older)], complete: true, pages: 1 };
    },
  };
}

/** The context reads: protection by branch, App mappings, and the base's workflow files. */
function contextReader({ protectedBranches = { main: true }, apps = {} } = {}) {
  return {
    async branch(repository, name) {
      return { exists: true, protected: protectedBranches[name] === true };
    },
    async branchRules() {
      return { items: [], complete: true };
    },
    async app(slug) {
      if (apps[slug]) return { id: apps[slug].appId };
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async botUser(slug) {
      if (apps[slug]) return { type: "Bot", id: apps[slug].botUserId };
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async directory() {
      return [{ type: "file", path: ".github/workflows/ci.yml" }];
    },
    async file(repository, sha, path) {
      if (path !== ".github/workflows/ci.yml") return null;
      const data = bytes(WORKFLOW);
      return { bytes: data, blob: gitBlobId(data) };
    },
  };
}

const ZERO = null;
const entry = (id, minute, type, before, after, actor = AGENT, ref = `refs/heads/${BRANCH}`) => ({
  id,
  type,
  before,
  after,
  ref,
  time: T(minute),
  actor,
});
const listing = (...entries) => ({
  status: "complete",
  reason: null,
  entries: entries.sort((a, b) => b.time - a.time),
  unrecognized: 0,
  ties: 0,
});

function pullOf(c, { number = 7, author = AGENT, body, labels, draft = true, createdAt = T(7), head = c.C2 } = {}) {
  return {
    number,
    state: "open",
    draft,
    author,
    createdAt,
    closedAt: null,
    mergedAt: null,
    head: { ref: BRANCH, sha: head, repositoryId: REPO_ID },
    base: { ref: "main", sha: c.M0, repositoryId: REPO_ID },
    body: body ?? "Fixes the guide.\n\nci-kit-kind: documentation\n",
    labels: labels ?? ["ci-kit/kind:documentation"],
    sameRepository: true,
    app: null,
  };
}

/**
 * The activity reads for scenario `c`: main's push to M0 at minute 0, the agent's creation of the
 * branch at C1 (minute 5), the pull request opened at minute 7, and the push to C2 (minute 10).
 * `overrides` replaces any answer.
 */
function activityReader(c, overrides = {}) {
  const pull = overrides.pull ?? pullOf(c);
  const branchActivity = listing(
    entry(1, 5, "branch_creation", ZERO, c.C1),
    entry(2, 10, "push", c.C1, pull.head.sha === c.C2 ? c.C2 : pull.head.sha)
  );
  const mainActivity = listing(entry(100, 0, "push", "e".repeat(40), c.M0, PERSON, "refs/heads/main"));
  const answers = {
    repository: { status: "complete", reason: null, repository: { name: REPO, id: REPO_ID }, forkNetwork: "alone" },
    branchActivity,
    mainActivity,
    repositoryActivity: listing(...branchActivity.entries, ...mainActivity.entries),
    pulls: { status: "complete", reason: null, pulls: [pull] },
    timeline: { status: "complete", reason: null, events: [], unrecognized: [] },
    commits: {
      status: "complete",
      reason: null,
      commits: [
        { sha: c.C1, message: "one", author: AGENT, committer: AGENT },
        { sha: pull.head.sha, message: "two", author: AGENT, committer: AGENT },
      ],
    },
    heads: { [BRANCH]: pull.head.sha, main: c.M1 ?? c.M0 },
    ...overrides,
  };
  const reads = [];
  return {
    reads,
    async repository() {
      return answers.repository;
    },
    async activity(repository, { ref = null } = {}) {
      if (overrides.strictBranches === true && ref !== null && !isPlainBranch(ref.slice(11))) {
        throw new Error("refusing a ref that isn't a plain branch ref");
      }
      reads.push(["activity", ref]);
      if (ref === null) return answers.repositoryActivity;
      return ref === "refs/heads/main" ? answers.mainActivity : answers.branchActivity;
    },
    // `pullsAgain`, when given, answers every listing after the first.
    async pullsForHead(repository, branch) {
      reads.push(["pulls", branch]);
      const first = reads.filter(([what]) => what === "pulls").length === 1;
      return first || answers.pullsAgain === undefined ? answers.pulls : answers.pullsAgain;
    },
    async pullRequest(repository, number) {
      reads.push(["pullRequest", number]);
      // Each pull request's own detail: the audited one's, or another's as the listing has it.
      const listedOne = number === pull.number ? undefined : answers.pulls?.pulls?.find((p) => p.number === number);
      return answers.pullRequestOf?.(number) ?? answers.pullRequest ?? { status: "complete", pull: listedOne ?? pull };
    },
    async timeline(repository, number) {
      reads.push(["timeline", number]);
      // `timelines`, when given, answers per pull request (#126 review).
      return answers.timelines?.[number] ?? answers.timeline;
    },
    async pullCommits() {
      return answers.commits;
    },
    async mergeBase(repository, a, b) {
      reads.push(["mergeBase", a, b]);
      return { sha: execFileSync("git", ["merge-base", a, b], { cwd: c.root, env: GIT_ENV, encoding: "utf8" }).trim() };
    },
    async head(repository, branch) {
      if (overrides.strictBranches === true && !isPlainBranch(branch))
        throw new Error("refusing a branch name that isn't plain");
      reads.push(["head", branch]);
      const sha = answers.heads[branch];
      return typeof sha === "string" ? { sha } : (sha ?? { absent: true });
    },
  };
}

async function check(c, { activity = {}, grants = {}, context = {}, assumptions = ASSUMED, load = loadGrants } = {}) {
  const readers = {
    grants: grantsReader({ base: c.M0, ...grants }),
    context: contextReader(context),
    activity: activityReader(c, activity),
  };
  const result = await agentCheck({
    repository: REPO,
    number: 7,
    root: c.root,
    readers,
    env: {},
    assumptions,
    loadGrants: load,
  });
  assertContract("agent-check", result.document);
  return { ...result, reads: readers.activity.reads };
}
const byStep = (document, step) => document.decisions.filter((decision) => decision.step === step);

describe("ci-kit agent check: the audit", () => {
  it("allows a documentation pull request inside the grant under assumed retention, exit 0", async () => {
    const c = scenario();
    const { exit, document } = await check(c);
    assert.equal(exit, 0, JSON.stringify(document.decisions, null, 2));
    assert.equal(document.version, CHECK_CONTRACT);
    assert.equal(document.verdict, "allow");
    assert.equal(document.classification.classification, "agent");
    assert.deepEqual(document.kind, { status: "complete", kind: "documentation", reason: null });
    // Step 6: the creation (against its rule (a) baseline), the opening, then the push and the
    // update of the pull request open when it landed.
    const events = byStep(document, 6).map((d) => `${d.event?.kind}:${d.action}:${d.decision}`);
    assert.deepEqual(events, [
      "creation:branch.push-draft:allow",
      "opening:pr.open-draft:allow",
      "push:branch.push-draft:allow",
      "push:pr.update-draft:allow",
    ]);
    // Step 7 names the base it compared against.
    assert.deepEqual(document.cumulative, {
      base: { ref: "main", sha: c.M0 },
      basis: "current-base",
      decision: "evaluated",
    });
    assert.equal(byStep(document, 7)[0].decision, "allow");
    // Every allow is within the current grant, never "was authorized then".
    assert.ok(document.decisions.every((d) => d.withinCurrentGrant === true));
  });

  it("golden: the document for that pull request", async () => {
    const c = scenario();
    const { document } = await check(c);
    // Commit ids depend on time; the golden holds the shape and the decisions.
    const text = JSON.stringify(document).replaceAll(c.M0, "<M0>").replaceAll(c.C1, "<C1>").replaceAll(c.C2, "<C2>");
    const stable = JSON.parse(text);
    for (const decision of stable.decisions) {
      if (decision.authorization) decision.authorization = { decision: decision.authorization.decision };
    }
    assertGolden("agent-check", stable);
  });

  it("is unknown in production, where neither retention assumption is established (#113 finding 2)", async () => {
    const c = scenario();
    const { exit, document, reads } = await check(c, { assumptions: { gapFree: false, ageUniform: false } });
    assert.equal(exit, 1);
    assert.equal(document.verdict, "unknown");
    assert.deepEqual(document.assumptions, { gapFree: false, ageUniform: false });
    const creation = byStep(document, 6).find((d) => d.event?.kind === "creation");
    assert.equal(creation.decision, "unknown");
    assert.match(creation.reason, /assumption A1/);
    // Without A1 no baseline rule can use the base branch's evidence, so it isn't read.
    assert.equal(
      reads.some(([what, ref]) => what === "activity" && ref === "refs/heads/main"),
      false
    );
    // The push's own direct difference doesn't depend on retention.
    const push = byStep(document, 6).find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "allow");
  });

  it("denies a push outside the grant over its direct difference, whatever came before", async () => {
    const c = scenario({ second: { "README.md": "# app, edited by an agent\n" } });
    const { exit, document } = await check(c);
    assert.equal(exit, 1);
    assert.equal(document.verdict, "deny");
    const push = byStep(document, 6).find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
    assert.equal(push.authorization.reason, "path-not-granted");
    assert.deepEqual(push.authorization.paths, ["README.md"]);
    assert.equal(push.withinCurrentGrant, false);
  });

  it("reports the current-base verdict and names the base, so a base advance can change step 7 (#113 finding 3)", async () => {
    // The agent's push adds README.md, outside its grant. Against M0 the cumulative change holds it.
    const before = scenario({ second: { "README.md": "# app, edited by an agent\n" } });
    const first = await check(before);
    assert.equal(first.document.cumulative.base.sha, before.M0);
    assert.equal(byStep(first.document, 7)[0].decision, "deny");
    // A person lands the same README.md on main (M1). Against the current base the cumulative
    // change no longer holds it, so step 7 allows; the document names M1 so the reader knows
    // which base that verdict is against, and the push's own decision in step 6 still denies.
    const after = scenario({
      second: { "README.md": "# app, edited by an agent\n" },
      advance: { "README.md": "# app, edited by an agent\n" },
    });
    // The grants are read at M1 too: the base step 7 names is the grants' commit (#126 review).
    const second = await check(after, { grants: { base: after.M1 } });
    assert.equal(second.document.cumulative.base.sha, after.M1);
    assert.equal(second.document.cumulative.basis, "current-base");
    assert.equal(byStep(second.document, 7)[0].decision, "allow");
    const push = byStep(second.document, 6).find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
    assert.equal(second.document.verdict, "deny");
  });

  // CodeRabbit, #126: the grants and the base step 7 names are one commit, the default branch's tip.
  it("allows nothing from grants read at a commit that isn't the default branch's tip", async () => {
    const c = scenario({ advance: { "docs/other.md": "# Other\n" } });
    // The grants were read at the pull request's base, M0; the default branch is now at M1.
    const { exit, document } = await check(c);
    assert.equal(document.cumulative.base.sha, c.M1);
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    assert.ok(
      byStep(document, 7).some((d) =>
        /grants were read at [0-9a-f]{40}, not at the default branch's tip/.test(d.reason)
      )
    );
    assert.equal(document.cumulative.decision, undefined);
    assert.ok(document.decisions.every((d) => d.decision !== "allow" && d.withinCurrentGrant !== true));
    assert.ok(byStep(document, 6).some((d) => /allowed only by grants that may not be current/.test(d.reason)));
    // Into another branch, the grants are the default branch's tip's: read again, and compared.
    const own = pullOf(c);
    const develop = { ...own, base: { ...own.base, ref: "develop" } };
    const other = await check(c, { activity: { pull: develop, heads: { [BRANCH]: c.C2, main: c.M1, develop: c.M0 } } });
    assert.ok(byStep(other.document, 7).some((d) => /not at the default branch's tip/.test(d.reason)));
    assert.notEqual(other.document.verdict, "allow");
    // The evaluator ran for the updater, and the stale-grants pass left its allow unknown, without
    // the record: step 7 still evaluated, in the JSON and in the text (#126 review).
    assert.equal(other.document.cumulative.decision, "evaluated");
    const cleared = byStep(other.document, 7).find((d) =>
      /allowed only by grants that may not be current/.test(d.reason)
    );
    assert.deepEqual([cleared.decision, cleared.authorization], ["unknown", null]);
    const text = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c, { pull: develop, heads: { [BRANCH]: c.C2, main: c.M1, develop: c.M0 } }),
    });
    assert.equal(text.code, other.exit);
    assert.match(text.out, /^unknown: /m);
    assert.match(text.out, new RegExp(`^  step 7 evaluated against the current base ${c.M0}$`, "m"));
  });

  it("judges each push against the pull requests open when it landed, from the timeline (#113 finding 1)", async () => {
    const c = scenario();
    // Closed at minute 8 and reopened at minute 12: the push at minute 10 updated no open pull
    // request, so it has no pr.update-draft decision, and step 7 has no agent update to judge.
    const timeline = {
      status: "complete",
      reason: null,
      events: [
        { type: "closed", id: 1, time: T(8), actor: PERSON, commit: null },
        { type: "reopened", id: 2, time: T(12), actor: PERSON, commit: null },
      ],
      unrecognized: [],
    };
    const { document } = await check(c, { activity: { timeline } });
    const actions = byStep(document, 6).map((d) => `${d.event?.kind}:${d.action}`);
    assert.deepEqual(actions, ["creation:branch.push-draft", "opening:pr.open-draft", "push:branch.push-draft"]);
    assert.equal(document.cumulative.decision, "opening");
    // With no pull request open between the close and the reopening, the push falls back to the
    // audited pull request's kind, and says so (#126 review).
    const between = byStep(document, 6).find((d) => d.event?.kind === "push");
    assert.deepEqual([between.decision, between.kindFrom], ["allow", "audited-pull-request"]);
    // A transition in the push's own second can't be ordered: unknown, never a smaller set.
    const tied = {
      ...timeline,
      events: [
        { type: "closed", id: 1, time: T(10) + 300, actor: PERSON, commit: null },
        { type: "reopened", id: 2, time: T(12), actor: PERSON, commit: null },
      ],
    };
    const unordered = await check(c, { activity: { timeline: tied } });
    assert.equal(unordered.document.verdict, "unknown");
    assert.ok(byStep(unordered.document, 6).some((d) => d.action === "pr.update-draft" && d.decision === "unknown"));
  });

  it("is unknown when the branch's head isn't what its activity ends at, of any type (#113 finding 5)", async () => {
    const c = scenario();
    // The newest activity on the head ref is a force push to another commit than the head.
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2),
      entry(3, 11, "force_push", c.C2, c.C1, PERSON)
    );
    const { document } = await check(c, { activity: { branchActivity } });
    assert.equal(document.verdict, "unknown");
    assert.ok(byStep(document, 6).some((d) => /newest activity doesn't end at the branch's head/.test(d.reason)));
  });

  it("denies a ready transition by the agent (step 8), and passes one by a person", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const ready = (actor) => ({
      status: "complete",
      reason: null,
      events: [{ type: "ready_for_review", id: 3, time: T(15), actor, commit: null }],
      unrecognized: [],
    });
    const agent = await check(c, { activity: { pull, timeline: ready(AGENT) } });
    const step8 = byStep(agent.document, 8);
    assert.equal(step8.length, 1);
    assert.equal(step8[0].decision, "deny");
    assert.equal(step8[0].action, "pr.mark-ready");
    const person = await check(c, { activity: { pull, timeline: ready(PERSON) } });
    assert.deepEqual(byStep(person.document, 8), []);
    assert.equal(person.document.verdict, "allow");
  });

  // #126 review: an agent's push after a person marked the pull request ready is a deny whatever
  // the kind, so declarations that changed between reads leave only the kind-bound part unknown.
  it("denies an agent's push to a pull request already marked ready, whatever its declarations", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const timeline = {
      status: "complete",
      reason: null,
      events: [{ type: "ready_for_review", id: 3, time: T(8), actor: PERSON, commit: null }],
      unrecognized: [],
    };
    const changed = { ...pull, body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] };
    for (const [name, extra] of [
      ["steady declarations", {}],
      ["declarations changed between reads", { pullsAgain: { status: "complete", reason: null, pulls: [changed] } }],
    ]) {
      const { document } = await check(c, { activity: { pull, timeline, ...extra } });
      assertContract("agent-check", document);
      const update = byStep(document, 6).find((d) => d.action === "pr.update-draft");
      assert.deepEqual(
        [update.decision, update.reason, update.withinCurrentGrant, update.event.pull],
        ["deny", "an agent pushed to pull request #7 after it was marked ready", false, 7],
        name
      );
      assert.equal(document.verdict, "deny", name);
      if (extra.pullsAgain !== undefined) {
        // Only the kind-bound judgements are unknown: the opening's, here.
        const opening = byStep(document, 6).find((d) => d.action === "pr.open-draft");
        assert.equal(opening.decision, "unknown", name);
        assert.match(opening.reason, /declarations changed while they were read/, name);
      }
    }
  });

  // CodeRabbit, #126: the non-draft deny needs neither the opening's head nor its base.
  it("denies an agent's non-draft opening whose base changed, without its head or base", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const timeline = {
      status: "complete",
      reason: null,
      events: [{ type: "base_ref_changed", id: 9, time: T(8), actor: PERSON, commit: null }],
      unrecognized: [],
    };
    const { document, reads } = await check(c, { activity: { pull, timeline } });
    const opening = byStep(document, 6).find((d) => d.event?.kind === "opening");
    assert.deepEqual([opening.decision, opening.reason], ["deny", "an agent opened the pull request as a non-draft"]);
    assert.equal(document.verdict, "deny");
    // Nothing was compared for it: the one comparison is the creation's, against its baseline.
    assert.equal(reads.filter(([what]) => what === "mergeBase").length, 1);
  });

  it("denies an agent's non-draft opening", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const { document } = await check(c, { activity: { pull } });
    const opening = byStep(document, 6).find((d) => d.event?.kind === "opening");
    assert.equal(opening.decision, "deny");
    assert.match(opening.reason, /non-draft/);
  });

  // #113 review: the App a pull request was opened through is an authenticated opener.
  it("judges the opening by the agent App it was opened through, even when a person is the author", async () => {
    const c = scenario();
    const app = { appId: 55, appSlug: "docs-app", botUserId: 5500 };
    const grants = {
      ...GRANTS,
      agents: [...GRANTS.agents, { ...GRANTS.agents[0], id: "docs-app", identity: { type: "app", ...app } }],
    };
    const pull = { ...pullOf(c, { author: PERSON, draft: false }), app: { appId: 55 } };
    const { document } = await check(c, {
      activity: { pull },
      grants: { grants },
      context: { apps: { "docs-app": app } },
    });
    const opening = byStep(document, 6).find((d) => d.event?.kind === "opening");
    assert.ok(opening, "the App's opening is an agent event");
    assert.deepEqual([opening.decision, opening.actor.entry], ["deny", "docs-app"]);
    assert.notEqual(document.verdict, "allow");
  });

  it("keeps a grant-linked App whose mapping isn't confirmed as the opener, never the person (#126 review)", async () => {
    const c = scenario();
    const app = { appId: 55, appSlug: "docs-app", botUserId: 5500 };
    const grants = {
      ...GRANTS,
      agents: [...GRANTS.agents, { ...GRANTS.agents[0], id: "docs-app", identity: { type: "app", ...app } }],
    };
    const pull = { ...pullOf(c, { author: PERSON, draft: false }), app: { appId: 55 } };
    // No confirmed mapping (no `apps` in the context reader): the App is agent-unmatched, grant-linked.
    const { document } = await check(c, { activity: { pull }, grants: { grants } });
    const opening = byStep(document, 6).find((d) => d.event?.kind === "opening");
    assert.ok(opening, JSON.stringify(byStep(document, 6)));
    assert.deepEqual([opening.decision, opening.actor.role], ["deny", "agent-unmatched"]);
    assert.match(opening.reason, /non-draft/);
  });

  it("is unknown, not deny, for an opening whose draft state can't be established (#113 review)", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const { document } = await check(c, {
      activity: { pull, timeline: { status: "unknown", reason: "a page failed", events: null, unrecognized: [] } },
    });
    const opening = byStep(document, 6).find((d) => d.event?.kind === "opening");
    assert.equal(opening.decision, "unknown");
    // replay names the draft history it couldn't establish (#125 review).
    assert.match(opening.reason, /draft history isn't established/);
  });

  it("never allows an agent pull request whose identities weren't all read (#113 review)", async () => {
    const c = scenario();
    const { document, exit } = await check(c, {
      activity: { commits: { status: "unknown", reason: "cap", commits: null } },
    });
    assert.equal(document.classification.complete, false);
    assert.equal(document.verdict, "unknown");
    assert.equal(exit, 1);
    assert.match(byStep(document, 1)[0].reason, /classification is incomplete/);
  });

  it("judges a creation against the default branch when no pull request was open, not the pull's base (#113 review)", async () => {
    const c = scenario();
    const own = pullOf(c);
    const pull = { ...own, base: { ...own.base, ref: "develop" } };
    const { document } = await check(c, {
      activity: { pull, heads: { [BRANCH]: c.C2, main: c.M0, develop: c.M0 } },
    });
    const creation = byStep(document, 6).find((d) => d.event?.kind === "creation" && d.action === "branch.push-draft");
    // develop isn't protected, so its baseline would be unknown; main's establishes the creation.
    assert.equal(creation.decision, "allow", creation.reason);
    const opening = byStep(document, 6).find((d) => d.event?.kind === "opening");
    assert.equal(opening.decision, "unknown", "the opening is judged against its own base, develop");
  });

  it("is not-applicable, exit 0, for a person's pull request with complete listings", async () => {
    const c = scenario();
    const pull = pullOf(c, { author: PERSON, body: "A person's change.\n", labels: [] });
    const commits = {
      status: "complete",
      reason: null,
      commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
      entry(2, 10, "push", c.C1, c.C2, PERSON)
    );
    const { exit, document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(exit, 0);
    assert.equal(document.verdict, "not-applicable");
    assert.equal(document.ok, true);
    assert.deepEqual(document.decisions, []);
  });

  it("is unknown, never not-applicable, when a listing behind the classification is incomplete", async () => {
    const c = scenario();
    const pull = pullOf(c, { author: PERSON, body: "A person's change.\n", labels: [] });
    const commits = { status: "unknown", reason: "GitHub lists at most 250 commits of a pull request", commits: [] };
    const branchActivity = listing(entry(1, 5, "branch_creation", ZERO, c.C1, PERSON));
    const { exit, document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(exit, 1);
    assert.equal(document.verdict, "unknown");
    assert.match(document.notes.join("\n"), /250 commits/);
  });

  it("classifies a person's pull request with an agent attribution as agent-claimed, and audits it", async () => {
    const c = scenario();
    const pull = pullOf(c, { author: PERSON, labels: ["ci-kit/agent", "ci-kit/kind:documentation"] });
    const commits = {
      status: "complete",
      reason: null,
      commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
      entry(2, 10, "push", c.C1, c.C2, PERSON)
    );
    const { document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(document.classification.classification, "agent-claimed");
    assert.notEqual(document.verdict, "not-applicable");
  });

  it("exits 3 for an invalid grants file and 4 for one it couldn't read, with no decision", async () => {
    const c = scenario();
    const invalid = await check(c, { grants: { grants: { version: 1, agents: "everyone" } } });
    assert.equal(invalid.exit, 3);
    assert.equal(invalid.document.grants.status, "invalid");
    assert.deepEqual(invalid.document.decisions, []);
    const unreadable = await check(c, { grants: { fileError: Object.assign(new Error("HTTP 502"), { status: 502 }) } });
    assert.equal(unreadable.exit, 4);
    assert.equal(unreadable.document.grants.status, "unreadable");
    assert.equal(unreadable.document.repository.id, null);
  });

  // #126 review: the base step 7 judges against is the one every read names.
  it("leaves the cumulative change unknown when the pull request was retargeted while it was read", async () => {
    const c = scenario();
    const own = pullOf(c);
    const retargeted = { ...own, base: { ...own.base, ref: "develop" } };
    for (const [name, activity] of [
      ["first listing", { pull: own, pulls: { status: "complete", reason: null, pulls: [retargeted] } }],
      [
        "second listing",
        {
          pull: own,
          pulls: { status: "complete", reason: null, pulls: [own] },
          pullsAgain: { status: "complete", reason: null, pulls: [retargeted] },
        },
      ],
    ]) {
      const { document } = await check(c, { activity });
      assertContract("agent-check", document);
      const step7 = byStep(document, 7);
      assert.deepEqual(
        step7.map((d) => [d.decision, d.reason]),
        [["unknown", "the pull request's base branch changed while it was read"]],
        name
      );
      assert.equal(document.cumulative.decision, undefined, name);
      assert.notEqual(document.verdict, "allow", name);
    }
    // Reads that agree on the base judge it.
    const agreed = await check(c, {
      activity: { pull: own, pulls: { status: "complete", reason: null, pulls: [own] } },
    });
    assert.equal(agreed.document.cumulative.decision, "evaluated");
    // With no agent push while it was open (closed at minute 8, reopened at 12), the opening's
    // own result doesn't stand either: which base it targets isn't known.
    const timeline = {
      status: "complete",
      reason: null,
      events: [
        { type: "closed", id: 1, time: T(8), actor: PERSON, commit: null },
        { type: "reopened", id: 2, time: T(12), actor: PERSON, commit: null },
      ],
      unrecognized: [],
    };
    const idle = await check(c, {
      activity: { timeline, pull: own, pulls: { status: "complete", reason: null, pulls: [retargeted] } },
    });
    assert.deepEqual(
      byStep(idle.document, 7).map((d) => d.reason),
      ["the pull request's base branch changed while it was read"]
    );
    assert.equal(idle.document.cumulative.decision, undefined);
    const idleAgreed = await check(c, { activity: { timeline } });
    assert.equal(idleAgreed.document.cumulative.decision, "opening");
    // With the activity listing incomplete, step 7 records the retarget all the same.
    const partial = await check(c, {
      activity: {
        branchActivity: { status: "unknown", reason: "HTTP 502", entries: [], unrecognized: 0, ties: 0 },
        pull: own,
        pulls: { status: "complete", reason: null, pulls: [retargeted] },
      },
    });
    assert.deepEqual(
      byStep(partial.document, 7).map((d) => [d.decision, d.reason]),
      [["unknown", "the pull request's base branch changed while it was read"]]
    );
    assert.ok(byStep(partial.document, 6).some((d) => d.decision === "unknown"));
    assert.equal(partial.document.cumulative.decision, undefined);
    // A listing that omits the pull request, or that wasn't read completely, confirms no base:
    // step 7 doesn't judge the change against the detail's base alone.
    const other = { ...own, number: 9 };
    const omits = "the pull request's base isn't confirmed: a listing of its head branch's pull requests omits it";
    for (const [name, activity, reason] of [
      ["first listing omits it", { pull: own, pulls: { status: "complete", reason: null, pulls: [other] } }, omits],
      [
        "second listing omits it",
        {
          pull: own,
          pulls: { status: "complete", reason: null, pulls: [own] },
          pullsAgain: { status: "complete", reason: null, pulls: [other] },
        },
        omits,
      ],
      [
        "second listing incomplete",
        {
          pull: own,
          pulls: { status: "complete", reason: null, pulls: [own] },
          pullsAgain: { status: "unknown", reason: "HTTP 502" },
        },
        "the pull request's base isn't confirmed: its head branch's pull requests weren't listed completely twice",
      ],
    ]) {
      const { document } = await check(c, { activity });
      assertContract("agent-check", document);
      assert.deepEqual(
        byStep(document, 7).map((d) => [d.decision, d.reason]),
        [["unknown", reason]],
        name
      );
      assert.equal(document.cumulative.decision, undefined, name);
      assert.notEqual(document.verdict, "allow", name);
    }
  });

  // #126 review: step 7 judges the head's tree with the activity's updaters only when the
  // activity ends at that head.
  it("leaves the cumulative change unknown when the pull request's head isn't where its branch's activity ends", async () => {
    const c = scenario();
    // The detail names C1, read before the agent's push to C2 that the activity and the head show.
    const { document } = await check(c, {
      activity: {
        pull: pullOf(c, { head: c.C1 }),
        branchActivity: listing(entry(1, 5, "branch_creation", ZERO, c.C1), entry(2, 10, "push", c.C1, c.C2)),
        heads: { [BRANCH]: c.C2, main: c.M0 },
      },
    });
    assertContract("agent-check", document);
    assert.deepEqual(
      byStep(document, 7).map((d) => [d.decision, d.reason]),
      [["unknown", "the cumulative change isn't judged: the branch's head isn't the pull request's head"]]
    );
    assert.equal(document.cumulative.decision, undefined);
    // Step 6 still judges each push on its own.
    assert.ok(byStep(document, 6).some((d) => d.event?.kind === "push" && d.decision === "allow"));
    assert.notEqual(document.verdict, "allow");
  });

  it("is unknown when the pull request itself can't be read", async () => {
    const c = scenario();
    const { exit, document } = await check(c, {
      activity: { pullRequest: { status: "unknown", reason: "HTTP 502" } },
    });
    assert.equal(exit, 1);
    assert.equal(document.verdict, "unknown");
    assert.match(document.notes.join("\n"), /HTTP 502/);
    // A validated detail kept beside an unknown answer (only its App's read failed) doesn't make
    // the audited pull request read (#126 review).
    const half = await check(c, {
      activity: { pullRequest: { status: "unknown", reason: "HTTP 502", detail: pullOf(c) } },
    });
    assert.deepEqual([half.exit, half.document.verdict], [1, "unknown"]);
    assert.match(half.document.notes.join("\n"), /HTTP 502/);
  });

  it("is unknown for a head branch in another repository", async () => {
    const c = scenario();
    const pull = { ...pullOf(c), sameRepository: false };
    const { document } = await check(c, { activity: { pull } });
    assert.equal(document.verdict, "unknown");
    assert.match(document.notes.join("\n"), /another repository/);
  });

  it("is unknown past the cap on the branch's pull requests, and when the base's tip can't be read", async () => {
    const c = scenario();
    const pulls = {
      status: "complete",
      reason: null,
      pulls: Array.from({ length: CHECK_LIMITS.pulls + 1 }, (_, i) =>
        pullOf(c, { number: 100 + i, author: PERSON, createdAt: T(20) })
      ),
    };
    const capped = await check(c, { activity: { pulls } });
    assert.ok(byStep(capped.document, 5).some((d) => /more than 50 pull requests/.test(d.reason)));
    const noTip = await check(c, { activity: { heads: { [BRANCH]: c.C2, main: { unknown: "HTTP 502" } } } });
    assert.equal(noTip.document.cumulative.base.sha, null);
    assert.ok(byStep(noTip.document, 7).some((d) => /tip wasn't read \(HTTP 502\)/.test(d.reason)));
  });

  it("denies a revoked agent's push: revocation removes authorization, not scrutiny", async () => {
    const c = scenario();
    const FORMER = { id: 777, type: "User", login: "renamed-later" };
    const older = {
      ["f".repeat(40)]: {
        version: 1,
        agents: [{ ...GRANTS.agents[0], id: "old-agent", identity: { type: "user", userId: 777 } }],
      },
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2, FORMER)
    );
    const { document } = await check(c, { grants: { older }, activity: { branchActivity } });
    assert.equal(document.history.versions, 2);
    const push = byStep(document, 6).find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.actor.role, "former-agent");
    assert.equal(push.decision, "deny");
    assert.equal(push.authorization.reason, "no-grant");
    assert.equal(document.verdict, "deny");
    // Declarations that changed between reads leave the kind unestablished, but the no-grant deny
    // needs no kind: it stands in steps 6 and 7, without choosing a declaration (#126 review).
    const code = { ...pullOf(c), body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] };
    const changed = await check(c, {
      grants: { older },
      activity: { branchActivity, pullsAgain: { status: "complete", reason: null, pulls: [code] } },
    });
    assertContract("agent-check", changed.document);
    const formers = changed.document.decisions.filter((d) => d.actor?.role === "former-agent" && d.step >= 6);
    assert.deepEqual(
      formers.map((d) => [d.step, d.action, d.decision, d.reason, d.authorization?.kind ?? null]),
      [
        [6, "branch.push-draft", "deny", "no-grant", null],
        [6, "pr.update-draft", "deny", "no-grant", null],
        [7, "pr.update-draft", "deny", "no-grant", null],
      ]
    );
    assert.equal(changed.document.cumulative.decision, "evaluated");
    assert.equal(changed.document.verdict, "deny");
    // The current agent's opening, bound to the kind, stays unknown.
    const opening = byStep(changed.document, 6).find((d) => d.action === "pr.open-draft");
    assert.match(opening.reason, /declarations changed while they were read/);
  });

  it("audits an agent's push to a person's pull request: the activity actor, not the author, decides", async () => {
    const c = scenario({ second: { "README.md": "# app, edited by an agent\n" } });
    const pull = pullOf(c, { author: PERSON });
    const commits = {
      status: "complete",
      reason: null,
      commits: [
        { sha: c.C2, message: "two\n\nCo-authored-by: maintainer <m@example.com>", author: PERSON, committer: PERSON },
      ],
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
      entry(2, 10, "push", c.C1, c.C2)
    );
    const { document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(document.classification.classification, "agent");
    const push = byStep(document, 6).find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
    assert.equal(push.authorization.reason, "path-not-granted");
  });

  it("never reads the pull request's code to run it: only git objects in the clone and the API", async (t) => {
    // The pull request's scripts would leave a marker in the fixture's directory if anything ran
    // them: npm's install hooks, a git hook, or the script itself (CodeRabbit, #126).
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-agent-check-marker-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const marker = join(dir, "pull-request-code-ran");
    const script = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`;
    const hook = ".githooks/post-checkout";
    const c = scenario({
      second: {
        "docs/guide.md": "# Guide\n",
        "scripts/postinstall.mjs": script,
        "package.json": `${JSON.stringify({ name: "app", scripts: { postinstall: "node scripts/postinstall.mjs", test: "node scripts/postinstall.mjs" } })}\n`,
        [hook]: `#!/bin/sh\n${JSON.stringify(process.execPath)} scripts/postinstall.mjs\n`,
      },
      // Committed executable, so a checkout restores a hook Git would run (CodeRabbit, #126).
      executable: [hook],
    });
    assert.match(git(c.root, "ls-tree", c.C2, "--", hook), /^100755 blob /);
    git(c.root, "config", "core.hooksPath", ".githooks");
    const { document } = await check(c);
    assert.equal(existsSync(marker), false, "the pull request's code ran");
    // The script is judged as a path outside the grant; nothing ran it.
    const push = byStep(document, 6).find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
    // The control: Git itself runs the committed hook on a checkout. In a copy, switching away
    // from the branch and back writes the marker.
    const copy = mkdtempSync(join(tmpdir(), "ci-kit-agent-check-copy-"));
    t.after(() => rmSync(copy, { recursive: true, force: true }));
    git(copy, "clone", "-q", "--no-checkout", c.root, ".");
    git(copy, "config", "core.hooksPath", ".githooks");
    git(copy, "switch", "-q", "main");
    assert.equal(existsSync(marker), false, "main has no hook");
    git(copy, "switch", "-q", BRANCH);
    assert.equal(existsSync(marker), true, "Git ran the committed post-checkout hook");
    rmSync(marker);
    // The marker is where the script writes it: running it by hand makes it too.
    execFileSync(process.execPath, [join(c.root, "scripts/postinstall.mjs")]);
    assert.equal(existsSync(marker), true);
  });
});

// CodeRabbit, #126 (architecture A): a per-event allow isn't a conclusive one while the head ref's
// activity isn't shown complete, which needs assumption A1.
describe("ci-kit agent check: the activity's coverage", () => {
  /** A person's branch and pull request, with one agent push before the pull request opened. */
  function before(c) {
    return {
      pull: pullOf(c, { author: PERSON, createdAt: T(8) }),
      branchActivity: listing(entry(1, 5, "branch_creation", ZERO, c.C1, PERSON), entry(2, 6, "push", c.C1, c.C2)),
    };
  }

  it("is unknown, naming assumption A1, where every per-event decision allows", async () => {
    const c = scenario();
    const { exit, document } = await check(c, {
      activity: before(c),
      assumptions: { gapFree: false, ageUniform: false },
    });
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    const push = byStep(document, 6).find((d) => d.event?.kind === "push");
    assert.equal(push.decision, "allow");
    const coverage = byStep(document, 6).find((d) => /activity isn't shown complete/.test(d.reason));
    assert.match(coverage.reason, /assumption A1/);
  });

  it("allows the same pull request when the branch name's history is complete under A1", async () => {
    const c = scenario();
    const { exit, document } = await check(c, { activity: before(c) });
    assert.deepEqual([document.verdict, exit], ["allow", 0], JSON.stringify(document.decisions, null, 2));
    // A listing whose oldest retained entry isn't the branch's creation doesn't show it complete.
    const truncated = await check(c, {
      activity: { ...before(c), branchActivity: listing(entry(2, 6, "push", c.C1, c.C2)) },
    });
    assert.ok(
      byStep(truncated.document, 6).some((d) => /oldest retained entry for the name isn't its creation/.test(d.reason))
    );
    assert.notEqual(truncated.document.verdict, "allow");
  });
});

describe("ci-kit agent check: step 4, the declared kind", () => {
  const pull = (body, labels) => ({ body, labels });
  it("needs exactly one body line and one label, agreeing on a known kind", () => {
    assert.equal(declaredKind(pull("ci-kit-kind: documentation\n", ["ci-kit/kind:documentation"])).status, "complete");
    const cases = [
      [pull("no line\n", ["ci-kit/kind:documentation"]), /no ci-kit-kind: line/],
      [pull("ci-kit-kind: documentation\nci-kit-kind: code\n", []), /more than one ci-kit-kind: line/],
      [pull("ci-kit-kind: documentation\n", []), /no ci-kit\/kind: label/],
      [pull("ci-kit-kind: documentation\n", ["ci-kit/kind:documentation", "ci-kit/kind:code"]), /more than one/],
      [pull("ci-kit-kind: code\n", ["ci-kit/kind:documentation"]), /different kinds/],
      [pull("ci-kit-kind: release\n", ["ci-kit/kind:release"]), /taxonomy knows/],
    ];
    for (const [value, reason] of cases) {
      const kind = declaredKind(value);
      assert.equal(kind.status, "deny", JSON.stringify(value));
      assert.match(kind.reason, reason);
    }
    assert.equal(declaredKind({ body: null, labels: [] }).status, "unknown");
  });

  // CodeRabbit, #126: every declaration line counts, a malformed one included, before the one value
  // is validated.
  it("counts every ci-kit-kind: line, an empty or multi-word one included", () => {
    const label = ["ci-kit/kind:documentation"];
    for (const body of [
      "ci-kit-kind: documentation\nci-kit-kind:\n",
      "ci-kit-kind: documentation\nci-kit-kind: \t\n",
      "ci-kit-kind: documentation\nci-kit-kind: code review\n",
      "ci-kit-kind: two words\nci-kit-kind: documentation\n",
    ]) {
      const kind = declaredKind(pull(body, label));
      assert.equal(kind.status, "deny", JSON.stringify(body));
      assert.match(kind.reason, /more than one ci-kit-kind: line/);
    }
    for (const body of ["ci-kit-kind:\n", "ci-kit-kind: documentation code\n"]) {
      const kind = declaredKind(pull(body, label));
      assert.equal(kind.status, "deny", JSON.stringify(body));
      assert.match(kind.reason, /doesn't name a single kind/);
    }
    for (const body of [
      "ci-kit-kind: documentation\n",
      "ci-kit-kind:documentation",
      "ci-kit-kind: documentation \r\n",
    ]) {
      assert.deepEqual(declaredKind(pull(body, label)), { status: "complete", kind: "documentation", reason: null });
    }
    assert.equal(declaredKind({ body: "", labels: null }).status, "unknown");
  });

  // #126 review: an unread declaration isn't a malformed one. It is unknown in steps 6 and 7, for
  // the audited pull request too, never the evaluator's unknown-kind deny.
  it("is unknown, never deny, in steps 6 and 7 when the audited pull request's declaration wasn't read", async () => {
    const c = scenario();
    const pull = { ...pullOf(c), body: null };
    const { exit, document } = await check(c, { activity: { pull } });
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    assert.equal(byStep(document, 4)[0].decision, "unknown");
    const update = byStep(document, 6).find(
      (d) => d.action === "pr.update-draft" && d.event?.kind === "push" && /#7's/.test(d.reason)
    );
    assert.deepEqual(
      [update.decision, update.withinCurrentGrant, update.authorization],
      ["unknown", null, null],
      JSON.stringify(document.decisions, null, 2)
    );
    assert.equal(
      update.reason,
      "pull request #7's declared kind isn't established: the pull request's body or labels weren't read"
    );
    const cumulative = byStep(document, 7);
    assert.deepEqual(
      cumulative.map((d) => [d.decision, d.withinCurrentGrant, d.reason]),
      [
        [
          "unknown",
          null,
          "the pull request's declared kind isn't established: the pull request's body or labels weren't read",
        ],
      ]
    );
    assert.ok(document.decisions.every((d) => d.decision !== "deny" && d.authorization?.reason !== "unknown-kind"));
  });

  it("still denies an agent's merge into the head when the audited declaration wasn't read", async () => {
    const c = scenario();
    const pull = { ...pullOf(c), body: null };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2),
      entry(3, 12, "pr_merge", c.C2, c.C2)
    );
    const { document } = await check(c, { activity: { pull, branchActivity } });
    const merge = byStep(document, 6).find((d) => d.action === "pr.merge");
    assert.deepEqual([merge.decision, merge.authorization.reason], ["deny", "never-grantable"]);
    assert.equal(document.verdict, "deny");
  });

  it("denies a missing kind in the audit, exit 1", async () => {
    const c = scenario();
    const { exit, document } = await check(c, { activity: { pull: pullOf(c, { body: "No kind.\n" }) } });
    assert.equal(exit, 1);
    assert.equal(byStep(document, 4)[0].decision, "deny");
  });
});

// CodeRabbit, #126: the reads the classification and the replay rest on.
describe("ci-kit agent check: the reads", () => {
  /** A person's pull request with complete listings: not-applicable when its listing has caught up. */
  function personal(c) {
    return {
      pull: pullOf(c, { author: PERSON, body: "A person's change.\n", labels: [] }),
      commits: {
        status: "complete",
        reason: null,
        commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
      },
      branchActivity: listing(
        entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
        entry(2, 10, "push", c.C1, c.C2, PERSON)
      ),
    };
  }

  it("records a head or base branch whose name isn't plain as unknown, and never reads it by name", async () => {
    const c = scenario();
    const own = pullOf(c);
    for (const [pull, unread] of [
      [{ ...own, head: { ...own.head, ref: "topic/a+b" } }, /the head branch's name isn't a plain branch name/],
      [{ ...own, base: { ...own.base, ref: "topic/a+b" } }, /the base branch's name isn't a plain branch name/],
    ]) {
      const { exit, document, reads } = await check(c, { activity: { pull, strictBranches: true } });
      assert.equal(exit, 1);
      assert.equal(document.verdict, "unknown");
      assert.ok(
        document.decisions.some((d) => unread.test(d.reason)) || unread.test(document.notes.join("\n")),
        JSON.stringify(document, null, 2)
      );
      assert.equal(
        reads.some(([, name]) => typeof name === "string" && name.includes("topic/a+b")),
        false
      );
    }
  });

  it("is unknown, never not-applicable, when the branch's pull requests weren't listed completely", async () => {
    const c = scenario();
    const pulls = {
      status: "unknown",
      reason: "the repository has forks, whose pull requests aren't all listed",
      pulls: [],
    };
    const { exit, document } = await check(c, { activity: { ...personal(c), pulls } });
    assert.equal(document.classification.complete, false);
    assert.equal(document.verdict, "unknown");
    assert.equal(exit, 1);
  });

  it("is not-applicable only from an activity listing that has caught up with the pull request's head", async () => {
    const c = scenario();
    const lagging = await check(c, { activity: { ...personal(c), heads: { [BRANCH]: c.C1, main: c.M0 } } });
    assert.equal(lagging.document.classification.classification, "not-applicable");
    assert.equal(lagging.document.verdict, "unknown");
    assert.equal(lagging.exit, 1);
    assert.match(byStep(lagging.document, 6)[0].reason, /every identity read is a person's, but the newest activity/);
    const caughtUp = await check(c, { activity: personal(c) });
    assert.deepEqual([caughtUp.document.verdict, caughtUp.exit], ["not-applicable", 0]);
  });

  it("is unknown, never not-applicable, when the head moved between the detail and a listing (#126 review)", async () => {
    const c = scenario();
    const mine = personal(c);
    const moved = { ...mine.pull, head: { ...mine.pull.head, sha: "e".repeat(40) } };
    const { exit, document } = await check(c, {
      activity: { ...mine, pullsAgain: { status: "complete", reason: null, pulls: [moved] } },
    });
    assert.equal(document.classification.classification, "not-applicable");
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    assert.ok(
      byStep(document, 5).some((d) => /the pull request's head changed while it was read/.test(d.reason)),
      JSON.stringify(document.decisions)
    );
  });

  it("reads the detail, then lists the pull requests before the timelines, and again after them", async () => {
    const c = scenario();
    const { reads } = await check(c);
    const order = reads
      .filter(([what, n]) => what === "pulls" || what === "timeline" || (what === "pullRequest" && n === 7))
      .map(([what]) => what);
    assert.deepEqual(order, ["pullRequest", "pulls", "timeline", "pulls"]);
  });

  it("is unknown for a draft history whose pull request changed its draft state while it was read", async () => {
    const c = scenario();
    const own = pullOf(c);
    // Marked ready after its timeline was read: the second listing shows it.
    const pullsAgain = { status: "complete", reason: null, pulls: [{ ...own, draft: false }] };
    const moved = await check(c, { activity: { pullsAgain } });
    assert.ok(byStep(moved.document, 5).some((d) => /#7's draft state changed while it was read/.test(d.reason)));
    assert.notEqual(moved.document.verdict, "allow");
    const unlisted = await check(c, { activity: { pullsAgain: { status: "unknown", reason: "HTTP 502", pulls: [] } } });
    assert.ok(byStep(unlisted.document, 5).some((d) => /weren't listed again completely/.test(d.reason)));
    assert.notEqual(unlisted.document.verdict, "allow");
  });

  it("is unknown when the pull request's detail and the listing disagree on its draft state", async () => {
    const c = scenario();
    // The detail says draft; the listing, read after it, says ready and the timeline shows no
    // ready_for_review yet: read alone, the listing would make a non-draft opening.
    const own = pullOf(c);
    const ready = { ...own, draft: false };
    const { document } = await check(c, {
      activity: { pull: own, pulls: { status: "complete", reason: null, pulls: [ready] } },
    });
    assert.ok(byStep(document, 5).some((d) => /detail and the branch's listing disagree/.test(d.reason)));
    const opening = byStep(document, 6).find((d) => d.event?.kind === "opening");
    assert.equal(opening.decision, "unknown");
  });
});

// CodeRabbit, #126 (architecture B): a push to a shared head is judged against every pull request
// open when it landed, each with its own declared kind, never the audited one's.
describe("ci-kit agent check: each pull request's own kind", () => {
  function shared(c, other) {
    const own = pullOf(c);
    const second = pullOf(c, { number: 8, createdAt: T(8), ...other });
    return { pull: own, pulls: { status: "complete", reason: null, pulls: [own, second] } };
  }
  // The pull request a decision judges: its record's target, or for an unknown one its reason.
  const judges = (d, n) => (d.authorization ? d.authorization.target?.number === n : n === 8 && /#8's/.test(d.reason));
  const decision = (document, kind, action, n) =>
    byStep(document, 6).find((d) => d.event?.kind === kind && d.action === action && judges(d, n));

  it("binds another pull request's update and opening to that pull request's declared kind", async () => {
    const c = scenario();
    const { document } = await check(c, {
      activity: shared(c, { body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] }),
    });
    for (const [kind, action] of [
      ["opening", "pr.open-draft"],
      ["push", "pr.update-draft"],
    ]) {
      const theirs = decision(document, kind, action, 8);
      assert.deepEqual(
        [theirs.decision, theirs.authorization.reason, theirs.authorization.kind],
        ["deny", "kind-not-granted", "code"],
        kind
      );
      // The audited pull request's own decisions keep its kind.
      assert.equal(decision(document, kind, action, 7).decision, "allow", kind);
    }
  });

  // Independent review of #126: a malformed declaration is a deny on any pull request, as it is on
  // the audited one in step 4.
  it("denies another pull request's malformed kind declaration, as the audited one's", async () => {
    const c = scenario();
    const { document, exit } = await check(c, { activity: shared(c, { body: "No kind.\n", labels: [] }) });
    for (const [kind, action] of [
      ["opening", "pr.open-draft"],
      ["push", "pr.update-draft"],
    ]) {
      const theirs = decision(document, kind, action, 8);
      assert.deepEqual([theirs.decision, theirs.withinCurrentGrant, theirs.authorization], ["deny", null, null], kind);
      assert.match(theirs.reason, /#8's declared kind is denied: no ci-kit-kind: line/);
    }
    assert.deepEqual([document.verdict, exit], ["deny", 1]);
  });

  // #126 review: a push to the branch takes the kind of the pull requests open on the head when it
  // landed, never the audited one's by default.
  const pushOf = (document, kind = "push") =>
    byStep(document, 6).find((d) => d.event?.kind === kind && d.action === "branch.push-draft");

  it("is unknown for a push while pull requests with different kinds were open on the head", async () => {
    const c = scenario();
    const { document, exit } = await check(c, {
      activity: shared(c, { body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] }),
    });
    const push = pushOf(document);
    assert.deepEqual(
      [push.decision, push.kindFrom, push.authorization, push.reason],
      [
        "unknown",
        "open-pull-requests",
        null,
        "the push's kind isn't established: the pull requests open on the head when it landed (#7, #8) declare different kinds",
      ]
    );
    assert.notEqual(document.verdict, "allow");
    assert.equal(exit, 1);
  });

  it("marks a push that preceded every pull request as judged by the audited pull request's kind", async () => {
    const c = scenario();
    const { document } = await check(c);
    const creation = pushOf(document, "creation");
    assert.deepEqual(
      [creation.decision, creation.kindFrom, creation.authorization.kind],
      ["allow", "audited-pull-request", "documentation"]
    );
    // The push after the opening takes the one open pull request's kind.
    const push = pushOf(document);
    assert.deepEqual([push.decision, push.kindFrom], ["allow", "open-pull-requests"]);
    // Only branch pushes carry it.
    assert.ok(
      document.decisions.filter((d) => d.action !== "branch.push-draft").every((d) => d.kindFrom === undefined)
    );
  });

  it("judges a push by the one pull request open on the head when it landed, not the audited one", async () => {
    const c = scenario();
    // #8, a code pull request, was open when the push landed at minute 10; the audited #7 opened
    // after it, at minute 12.
    const own = pullOf(c, { createdAt: T(12) });
    const second = pullOf(c, {
      number: 8,
      createdAt: T(8),
      body: "Code.\n\nci-kit-kind: code\n",
      labels: ["ci-kit/kind:code"],
    });
    const { document } = await check(c, {
      activity: { pull: own, pulls: { status: "complete", reason: null, pulls: [own, second] } },
    });
    const push = pushOf(document);
    assert.deepEqual(
      [push.decision, push.kindFrom, push.authorization.reason, push.authorization.kind],
      ["deny", "open-pull-requests", "kind-not-granted", "code"]
    );
  });

  it("denies a push while an open pull request's declaration is malformed, and is unknown while one wasn't read", async () => {
    const c = scenario();
    const malformed = await check(c, { activity: shared(c, { body: "No kind.\n", labels: [] }) });
    const denied = pushOf(malformed.document);
    assert.deepEqual(
      [denied.decision, denied.kindFrom, denied.withinCurrentGrant, denied.authorization],
      ["deny", "open-pull-requests", null, null]
    );
    assert.equal(denied.reason, "pull request #8's declared kind is denied: no ci-kit-kind: line in the body");
    const unread = shared(c, {});
    unread.pulls.pulls[1] = { ...unread.pulls.pulls[1], labels: null };
    const { document } = await check(c, { activity: unread });
    const unknown = pushOf(document);
    assert.deepEqual([unknown.decision, unknown.kindFrom], ["unknown", "open-pull-requests"]);
    assert.match(unknown.reason, /^pull request #8's declared kind isn't established/);
  });

  it("is unknown for a push whose open pull requests' declarations changed while they were read", async () => {
    const c = scenario();
    // The audited #7's detail declares documentation, but both listings, read later, show it
    // declaring code, beside #8's documentation: the two never agreed at one moment.
    const own = pullOf(c);
    const code = { ...own, body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] };
    const second = pullOf(c, { number: 8, createdAt: T(8) });
    const { document, exit } = await check(c, {
      activity: { pull: own, pulls: { status: "complete", reason: null, pulls: [code, second] } },
    });
    const push = pushOf(document);
    assert.deepEqual(
      [push.decision, push.kindFrom, push.authorization, push.reason],
      [
        "unknown",
        "open-pull-requests",
        null,
        "the push's kind isn't established: pull request #7's declarations changed while they were read",
      ]
    );
    assert.notEqual(document.verdict, "allow");
    assert.equal(exit, 1);
    // Another pull request's declaration that changed between the two listings does the same.
    const changed = await check(c, {
      activity: {
        ...shared(c, {}),
        pullsAgain: {
          status: "complete",
          reason: null,
          pulls: [own, { ...second, body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] }],
        },
      },
    });
    assert.equal(
      pushOf(changed.document).reason,
      "the push's kind isn't established: pull request #8's declarations changed while they were read"
    );
    // Every decision bound to a pull request's kind is unknown when its declarations changed, not
    // only the push's: its opening and update in step 6 and the cumulative change in step 7, and
    // each names its pull request (#126 review).
    const reasonsOf = (doc, n) =>
      doc.decisions
        .filter((d) => d.step >= 6 && d.event?.pull === n && d.action !== "branch.push-draft")
        .map((d) => [d.step, d.event.kind, d.action, d.decision]);
    assert.deepEqual(reasonsOf(changed.document, 8), [
      [6, "opening", "pr.open-draft", "unknown"],
      [6, "push", "pr.update-draft", "unknown"],
    ]);
    assert.ok(
      changed.document.decisions
        .filter((d) => d.event?.pull === 8 && d.decision === "unknown")
        .every((d) => d.reason.endsWith("pull request #8's declarations changed while they were read"))
    );
    assert.deepEqual(reasonsOf(document, 7), [
      [6, "opening", "pr.open-draft", "unknown"],
      [6, "push", "pr.update-draft", "unknown"],
      [7, "cumulative", "pr.update-draft", "unknown"],
    ]);
    // Two malformed declarations that parse alike still differ: a bare line, then one naming two
    // words, under the same label. #8's kind-bound decisions are unknown, not the parsed deny.
    const malformed = (body) => ({ ...second, body, labels: ["ci-kit/kind:documentation"] });
    const alike = await check(c, {
      activity: {
        ...shared(c, {}),
        pulls: { status: "complete", reason: null, pulls: [own, malformed("Docs.\n\nci-kit-kind:\n")] },
        pullsAgain: { status: "complete", reason: null, pulls: [own, malformed("Docs.\n\nci-kit-kind: a b\n")] },
      },
    });
    const eight = alike.document.decisions.filter((d) => d.event?.pull === 8 && d.action !== "branch.push-draft");
    assert.ok(eight.length > 0);
    assert.ok(
      eight.every(
        (d) =>
          d.decision === "unknown" && d.reason.endsWith("pull request #8's declarations changed while they were read")
      ),
      JSON.stringify(eight.map((d) => [d.decision, d.reason]))
    );
    // The push made before any pull request was open falls back to #7's kind, unknown with it.
    assert.deepEqual(
      [pushOf(document, "creation").decision, pushOf(document, "creation").kindFrom],
      ["unknown", "audited-pull-request"]
    );
    // Another pull request's detail, read between the listings, is held to them too: both
    // listings agree on #8's documentation, but its detail declared code (#126 review).
    const reader = activityReader(c, shared(c, {}));
    const pullRequest = reader.pullRequest;
    reader.pullRequest = async (repository, n) =>
      n === 8
        ? {
            status: "complete",
            pull: { ...second, body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] },
          }
        : pullRequest.call(reader, repository, n);
    const detailed = await agentCheck({
      repository: REPO,
      number: 7,
      root: c.root,
      readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: reader },
      env: {},
      assumptions: ASSUMED,
      loadGrants,
    });
    assertContract("agent-check", detailed.document);
    assert.equal(
      pushOf(detailed.document).reason,
      "the push's kind isn't established: pull request #8's declarations changed while they were read"
    );
    assert.notEqual(detailed.document.verdict, "allow");
    // A detail kept beside an unknown answer (the App's read failed) is held to them as well.
    reader.pullRequest = async (repository, n) =>
      n === 8
        ? {
            status: "unknown",
            reason: "HTTP 502",
            detail: { ...second, body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] },
          }
        : pullRequest.call(reader, repository, n);
    const halfRead = await agentCheck({
      repository: REPO,
      number: 7,
      root: c.root,
      readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: reader },
      env: {},
      assumptions: ASSUMED,
      loadGrants,
    });
    assert.equal(
      pushOf(halfRead.document).reason,
      "the push's kind isn't established: pull request #8's declarations changed while they were read"
    );
    // Declarations that held across the reads still decide it.
    assert.deepEqual([pushOf((await check(c, { activity: shared(c, {}) })).document).decision], ["allow"]);
  });

  // #126 review: another pull request's detail is held to the listing on its draft state too.
  it("leaves another pull request's draft history unknown when its detail disagrees with the listing", async () => {
    const c = scenario();
    const own = pullOf(c);
    const second = pullOf(c, { number: 8, createdAt: T(8) });
    const reader = activityReader(c, { pull: own, pulls: { status: "complete", reason: null, pulls: [own, second] } });
    const pullRequest = reader.pullRequest;
    const run = async (detail) => {
      reader.pullRequest = async (repository, n) =>
        n === 8 ? { status: "complete", pull: detail } : pullRequest.call(reader, repository, n);
      const { document } = await agentCheck({
        repository: REPO,
        number: 7,
        root: c.root,
        readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: reader },
        env: {},
        assumptions: ASSUMED,
        loadGrants,
      });
      assertContract("agent-check", document);
      return byStep(document, 6).find((d) => d.event?.kind === "opening" && d.event.pull === 8);
    };
    // Both listings show #8 as a draft; its detail, read between them, says ready.
    const disagrees = await run({ ...second, draft: false });
    assert.equal(disagrees.decision, "unknown");
    assert.match(disagrees.reason, /draft/);
    // The agreeing detail judges its opening from the history.
    assert.equal((await run(second)).decision, "allow");
  });

  // #126 review: an opener that can't be read hides only its own pull request's decisions.
  it("keeps judging the branch when another pull request's opener can't be read", async () => {
    const c = scenario();
    // The audited agent opened #7 as a non-draft: a deny that must stay visible. #8's opener, the
    // App it was opened through, couldn't be read.
    const own = pullOf(c, { draft: false });
    const second = pullOf(c, { number: 8, createdAt: T(8) });
    const reader = activityReader(c, { pull: own, pulls: { status: "complete", reason: null, pulls: [own, second] } });
    const pullRequest = reader.pullRequest;
    reader.pullRequest = async (repository, n) =>
      n === 8 ? { status: "unknown", reason: "HTTP 502" } : pullRequest.call(reader, repository, n);
    const result = await agentCheck({
      repository: REPO,
      number: 7,
      root: c.root,
      readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: reader },
      env: {},
      assumptions: ASSUMED,
      loadGrants,
    });
    const { document } = result;
    assertContract("agent-check", document);
    const step6 = byStep(document, 6);
    // The audited pull request's opening is still judged, and denied.
    const opening = step6.find((d) => d.event?.kind === "opening" && d.event.pull === 7);
    assert.deepEqual([opening.decision, opening.reason], ["deny", "an agent opened the pull request as a non-draft"]);
    // #8's opening and its update are unknown, naming it; the branch's pushes are still judged.
    const theirs = step6.find((d) => d.event?.kind === "opening" && d.event.pull === 8);
    assert.deepEqual(
      [theirs.decision, theirs.actor.role, theirs.reason],
      ["unknown", "unknown", "pull request #8's opener couldn't be classified"]
    );
    const update = step6.find((d) => d.action === "pr.update-draft" && /#8's opener/.test(d.reason));
    assert.equal(update.decision, "unknown");
    const push = step6.find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "allow");
    assert.equal(
      step6.some((d) => /couldn't be classified$/.test(d.reason) && d.event === undefined),
      false
    );
    assert.deepEqual([document.verdict, result.exit], ["deny", 1]);
  });

  it("keeps an unreadable opener's own decisions off allow, exit 1, when nothing else denies", async () => {
    const c = scenario();
    const own = pullOf(c);
    const second = pullOf(c, { number: 8, createdAt: T(8) });
    const reader = activityReader(c, { pulls: { status: "complete", reason: null, pulls: [own, second] } });
    const pullRequest = reader.pullRequest;
    reader.pullRequest = async (repository, n) =>
      n === 8 ? { status: "unknown", reason: "HTTP 502" } : pullRequest.call(reader, repository, n);
    const result = await agentCheck({
      repository: REPO,
      number: 7,
      root: c.root,
      readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: reader },
      env: {},
      assumptions: ASSUMED,
      loadGrants,
    });
    assert.deepEqual([result.document.verdict, result.exit], ["unknown", 1]);
    // The audited pull request's own update is still judged and allowed.
    const ours = byStep(result.document, 6).find(
      (d) => d.action === "pr.update-draft" && d.authorization?.target?.number === 7
    );
    assert.equal(ours.decision, "allow");
  });

  it("keeps step 7 off allow when the audited pull request's opener can't be classified", async () => {
    const c = scenario();
    const pull = { ...pullOf(c), app: { unknown: "the App wasn't read" } };
    const { document, exit } = await check(c, { activity: { pull } });
    assert.equal(exit, 1);
    const cumulative = byStep(document, 7);
    assert.ok(
      cumulative.some(
        (d) =>
          d.decision === "unknown" &&
          d.reason ===
            "the pull request's opener couldn't be classified, so whether this agent opened it isn't established"
      ),
      JSON.stringify(document, null, 2)
    );
    assert.ok(cumulative.every((d) => d.decision !== "allow"));
  });

  // #126 review: one event's evaluations name one set of objects, resolved once.
  it("resolves a push's objects once, however many pull requests were open on the head", async () => {
    const c = scenario();
    // Two pull requests open when the agent's creation landed: its branch.push-draft and both
    // pr.update-draft decisions compare the same merge base, which GitHub is asked for once.
    const first = pullOf(c, { createdAt: T(3) });
    const second = pullOf(c, { number: 8, createdAt: T(4) });
    const { document, reads } = await check(c, {
      activity: { pull: first, pulls: { status: "complete", reason: null, pulls: [first, second] } },
    });
    const creation = byStep(document, 6).filter((d) => d.event?.kind === "creation");
    assert.deepEqual(
      creation.map((d) => [d.action, d.authorization?.target?.number ?? null]),
      [
        ["branch.push-draft", null],
        ["pr.update-draft", 7],
        ["pr.update-draft", 8],
      ],
      JSON.stringify(document.decisions, null, 2)
    );
    // Each is its own evaluator call, with its own record.
    assert.ok(creation.every((d) => d.authorization !== null));
    assert.equal(new Set(creation.map((d) => d.authorization)).size, 3);
    const comparisons = reads.filter(([what, head]) => what === "mergeBase" && head === c.C1);
    assert.equal(comparisons.length, 1, JSON.stringify(reads));
  });

  it("is unknown for another pull request whose declarations weren't read", async () => {
    const c = scenario();
    const activity = shared(c, {});
    activity.pulls.pulls[1] = { ...activity.pulls.pulls[1], body: null };
    const { document } = await check(c, { activity });
    const theirs = decision(document, "push", "pr.update-draft", 8);
    assert.equal(theirs.decision, "unknown");
    assert.match(theirs.reason, /#8's declared kind isn't established: the pull request's body or labels weren't read/);
    assert.notEqual(document.verdict, "allow");
  });
});

describe("ci-kit agent check: actors and verdicts", () => {
  it("gives a current agent its entry's identity, a former agent its own account, and others none", () => {
    const current = { agents: [{ id: "docs-agent", identity: { type: "user", userId: USER_ID } }] };
    assert.deepEqual(
      evaluatorActor({ role: "current-agent", entry: "docs-agent", via: "activity-actor" }, AGENT, current),
      {
        type: "user",
        id: USER_ID,
        authenticatedBy: "activity-actor",
      }
    );
    assert.equal(evaluatorActor({ role: "current-agent", entry: "gone", via: "activity-actor" }, AGENT, current), null);
    assert.deepEqual(evaluatorActor({ role: "former-agent", via: "activity-actor" }, { id: 777 }, current), {
      type: "user",
      id: 777,
      authenticatedBy: "activity-actor",
    });
    assert.equal(evaluatorActor({ role: "former-agent", via: "activity-actor" }, { id: "777" }, current), null);
    // A former App stays an App: its id is never read as a user's (#113 review).
    assert.equal(
      evaluatorActor({ role: "former-agent", via: "pull-request-app" }, { appId: USER_ID }, current).type,
      "app"
    );
    assert.equal(evaluatorActor({ role: "agent-unmatched" }, AGENT, current), null);
    assert.equal(evaluatorActor({ role: "unknown" }, AGENT, current), null);
    const app = {
      agents: [{ id: "bot", identity: { type: "app", appId: 9, appSlug: "bot", botUserId: 99 } }],
    };
    assert.deepEqual(evaluatorActor({ role: "current-agent", entry: "bot", via: "pull-request-app" }, {}, app), {
      type: "app",
      appId: 9,
      appSlug: "bot",
      botUserId: 99,
      mapping: "verified",
      authenticatedBy: "pull-request-app",
    });
  });

  it("reads a deny for a fact it couldn't read as unknown, and keeps every other deny (#113)", () => {
    assert.deepEqual(decisionOf({ decision: "allow" }), { decision: "allow", withinCurrentGrant: true });
    assert.deepEqual(decisionOf({ decision: "deny", reason: "context-unknown" }), {
      decision: "unknown",
      withinCurrentGrant: null,
    });
    for (const reason of ["never-grantable", "no-grant", "path-not-granted", "policy-invalid", undefined]) {
      assert.deepEqual(decisionOf({ decision: "deny", reason }), { decision: "deny", withinCurrentGrant: false });
    }
  });

  it("any deny is a deny, else any unknown is unknown, else allow", () => {
    assert.equal(verdictOf([]), "allow");
    assert.equal(verdictOf([{ decision: "allow" }, { decision: "unknown" }]), "unknown");
    assert.equal(verdictOf([{ decision: "unknown" }, { decision: "deny" }]), "deny");
  });
});

describe("ci-kit agent check: the command", () => {
  it("needs --pull-request, refuses options that would name a fact, and exits 2 for usage", async () => {
    for (const argv of [
      ["check"],
      ["check", "--pull-request", "0"],
      ["check", "--pull-request", "7", "--grants", "x.json"],
      ["check", "--pull-request", "7", "--assume-gap-free"],
    ]) {
      const result = await capture(runAgent, { argv, env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" } });
      assert.equal(result.code, EXIT.usage, `${argv.join(" ")}: ${result.out}`);
    }
  });

  it("runs the audit with the injected readers and prints the document", async () => {
    const c = scenario();
    const result = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root, "--json"],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c),
    });
    assertContract("agent-check", result.json);
    // In production the retention assumptions aren't established: the creation is unknown.
    assert.equal(result.code, EXIT.findings);
    assert.equal(result.json.verdict, "unknown");
    assert.deepEqual(result.json.assumptions, { gapFree: false, ageUniform: false });
    const text = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c),
    });
    assert.equal(text.code, EXIT.findings);
    assert.match(text.out, /^unknown: /m);
    // The text says what the JSON's `kindFrom` says: a push made while no pull request was open
    // was judged by this pull request's kind (#126 review).
    const fallback = result.json.decisions.filter((d) => d.kindFrom === "audited-pull-request");
    assert.ok(fallback.length > 0);
    const basis = text.out
      .split("\n")
      .filter((line) =>
        line.endsWith("(judged by this pull request's kind: no pull request was open on the head when it landed)")
      );
    assert.equal(basis.length, fallback.length);
    assert.ok(result.json.decisions.some((d) => d.kindFrom === "open-pull-requests"));
    // Step 7's line says whether it judged the change, not only which base it read (#126 review).
    assert.equal(result.json.cumulative.decision, "evaluated");
    assert.match(text.out, new RegExp(`^  step 7 evaluated against the current base ${c.M0}$`, "m"));
    const unconfirmed = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c, {
        pulls: { status: "complete", reason: null, pulls: [{ ...pullOf(c), number: 9 }] },
      }),
    });
    assert.doesNotMatch(unconfirmed.out, /step 7 evaluated/);
    assert.match(unconfirmed.out, new RegExp(`^  step 7 not evaluated \\(the current base read was ${c.M0}\\)$`, "m"));
    // Declarations that changed between reads stop every updater before the evaluator: the
    // cumulative marker is set, but step 7 evaluated nothing, and the text doesn't say it did.
    const code = { ...pullOf(c), body: "Code.\n\nci-kit-kind: code\n", labels: ["ci-kit/kind:code"] };
    const unsteady = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root, "--json"],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c, { pulls: { status: "complete", reason: null, pulls: [code] } }),
    });
    // The evaluator never ran, so the JSON doesn't say step 7 evaluated either.
    assert.equal(unsteady.json.cumulative.decision, undefined);
    assert.ok(unsteady.json.decisions.filter((d) => d.step === 7).every((d) => d.decision === "unknown"));
    const unsteadyText = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c, { pulls: { status: "complete", reason: null, pulls: [code] } }),
    });
    assert.equal(unsteadyText.code, unsteady.code);
    assert.doesNotMatch(unsteadyText.out, /step 7 evaluated/);
    assert.match(unsteadyText.out, /^  step 7 not evaluated \(the current base read was /m);
  });
});

// #113 review, finding B: an identity that appears only in the pull request's timeline is still on
// it. A person's pull request that an agent marks ready, converts, reviews or closes is an agent
// pull request, so step 8 runs and the transition is judged; it never ends not-applicable.
describe("ci-kit agent check: timeline-only actors (finding B)", () => {
  /** A person's pull request: authored, created and pushed by a person, with complete listings. */
  function personal(c, { draft = true } = {}) {
    return {
      pull: pullOf(c, { author: PERSON, draft }),
      commits: {
        status: "complete",
        reason: null,
        commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
      },
      branchActivity: listing(
        entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
        entry(2, 10, "push", c.C1, c.C2, PERSON)
      ),
    };
  }
  const timeline = (events, unrecognized = []) => ({ status: "complete", reason: null, events, unrecognized });
  const ready = (actor, id = 3) => ({ type: "ready_for_review", id, time: T(15), actor, commit: null });

  it("a current agent that only marked a person's pull request ready: agent, and step 8 denies it", async () => {
    const c = scenario();
    const { document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(AGENT)]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.notEqual(document.verdict, "not-applicable");
    const step8 = byStep(document, 8);
    assert.deepEqual(
      step8.map((d) => [d.action, d.decision]),
      [["pr.mark-ready", "deny"]]
    );
    assert.equal(document.verdict, "deny");
  });

  it("a former agent's ready transition: scrutiny survives revocation, and it is denied", async () => {
    const c = scenario();
    const FORMER = { id: 777, type: "User", login: "renamed-later" };
    const older = {
      ["f".repeat(40)]: {
        version: 1,
        agents: [{ ...GRANTS.agents[0], id: "old-agent", identity: { type: "user", userId: 777 } }],
      },
    };
    const { document } = await check(c, {
      grants: { older },
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(FORMER)]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.equal(byStep(document, 8)[0]?.decision, "deny");
  });

  it("an agent App's bot account marking ready: agent, and denied", async () => {
    const c = scenario();
    const app = { appId: 55, appSlug: "docs-app", botUserId: 5500 };
    const grants = {
      ...GRANTS,
      agents: [...GRANTS.agents, { ...GRANTS.agents[0], id: "docs-app", identity: { type: "app", ...app } }],
    };
    const BOT = { id: 5500, type: "Bot", login: "docs-app[bot]" };
    const { document } = await check(c, {
      grants: { grants },
      context: { apps: { "docs-app": app } },
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(BOT)]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.equal(byStep(document, 8)[0]?.decision, "deny");
  });

  it("an agent that only converted the pull request to a draft still makes it an agent pull request", async () => {
    const c = scenario();
    const convert = { type: "convert_to_draft", id: 4, time: T(14), actor: AGENT, commit: null };
    const { document } = await check(c, {
      activity: { ...personal(c, { draft: true }), timeline: timeline([convert]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.notEqual(document.verdict, "not-applicable");
  });

  // Independent review: a review bot or a stale bot no grant names is on many people's pull
  // requests. A comment review, closing or reopening isn't an action step 8 judges, so it never
  // makes a person's pull request an agent's.
  it("a review bot's review, or a bot's close and reopen, leaves a person's pull request not-applicable", async () => {
    const c = scenario();
    const BOT = { id: 136622811, type: "Bot", login: "coderabbitai[bot]" };
    const events = [
      { type: "reviewed", id: 5, time: T(12), actor: BOT, commit: c.C2, state: "commented" },
      { type: "closed", id: 6, time: T(13), actor: BOT, commit: null },
      { type: "reopened", id: 7, time: T(14), actor: BOT, commit: null },
      { type: "reviewed", id: 8, time: T(15), actor: AGENT, commit: c.C2, state: "commented" },
    ];
    const { exit, document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline(events) },
    });
    assert.equal(document.verdict, "not-applicable", JSON.stringify(document.classification));
    assert.equal(exit, 0);
  });

  it("an ungranted bot that marks a person's pull request ready is still scrutinized, never not-applicable", async () => {
    const c = scenario();
    const BOT = { id: 9900, type: "Bot", login: "stranger[bot]" };
    const { document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(BOT)]) },
    });
    assert.notEqual(document.verdict, "not-applicable");
  });

  it("a person's ready transition on a person's pull request stays not-applicable", async () => {
    const c = scenario();
    const { exit, document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(PERSON)]) },
    });
    assert.equal(exit, 0);
    assert.equal(document.verdict, "not-applicable");
  });

  it("a deleted account's ready transition (GitHub's ghost) is unknown, never a person's pass", async () => {
    const c = scenario();
    const GHOST = { id: 10137, type: "User", login: "ghost" };
    const { exit, document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(GHOST)]) },
    });
    assert.equal(exit, 1);
    assert.equal(document.classification.classification, "unknown");
    assert.notEqual(document.verdict, "not-applicable");
    assert.notEqual(document.verdict, "allow");
  });

  it("an incomplete timeline, or an event ci-kit doesn't recognize, is unknown, never not-applicable", async () => {
    const c = scenario();
    const incomplete = await check(c, {
      activity: {
        ...personal(c),
        timeline: { status: "unknown", reason: "a page failed", events: [], unrecognized: [] },
      },
    });
    assert.equal(incomplete.exit, 1);
    assert.equal(incomplete.document.verdict, "unknown");
    assert.match(incomplete.document.notes.join("\n"), /timeline: a page failed/);
    const novel = await check(c, { activity: { ...personal(c), timeline: timeline([], ["some_new_event"]) } });
    assert.equal(novel.exit, 1);
    assert.equal(novel.document.verdict, "unknown");
  });

  it("reads the pull request's own timeline once, and judges the transitions it classified", async () => {
    const c = scenario();
    const { reads } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(AGENT)]) },
    });
    assert.equal(reads.filter(([what, number]) => what === "timeline" && number === 7).length, 1);
  });
});

// #122 review: the classification takes the grants file's history. An agent pull request whose
// history wasn't read completely is still an agent's, and can't end allowed.
// #126 review: an agent that acts on the pull request only through a hard-denied timeline action
// (approving, merging, enabling auto-merge, adding to a merge queue), or on another pull request
// on the same head branch, is still on it: step 1 classifies it and step 8 judges it.
describe("ci-kit agent check: hard-denied timeline actions and the branch's other pull requests", () => {
  function personal(c, { draft = false } = {}) {
    return {
      pull: pullOf(c, { author: PERSON, draft }),
      commits: {
        status: "complete",
        reason: null,
        commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
      },
      branchActivity: listing(
        entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
        entry(2, 10, "push", c.C1, c.C2, PERSON)
      ),
    };
  }
  const tl = (events, unrecognized = []) => ({ status: "complete", reason: null, events, unrecognized });
  const ready = (actor, id = 3, minute = 15) => ({
    type: "ready_for_review",
    id,
    time: T(minute),
    actor,
    commit: null,
  });
  const step8 = (document) => byStep(document, 8).map((d) => [d.action ?? null, d.decision, d.event?.pull ?? null]);

  for (const [name, event, action] of [
    [
      "approves",
      (c) => ({ type: "reviewed", id: 5, time: T(16), actor: AGENT, commit: c.C2, state: "approved" }),
      "pr.approve",
    ],
    ["merges", () => ({ type: "merged", id: 5, time: T(16), actor: AGENT, commit: null }), "pr.merge"],
    [
      "enables auto-merge on",
      () => ({ type: "auto_merge_enabled", id: 5, time: T(16), actor: AGENT, commit: null }),
      "pr.merge",
    ],
    [
      "adds to a merge queue",
      () => ({ type: "added_to_merge_queue", id: 5, time: T(16), actor: AGENT, commit: null }),
      "pr.merge",
    ],
  ]) {
    it(`an agent that only ${name} a person's pull request makes it an agent's, and step 8 denies ${action}`, async () => {
      const c = scenario();
      const { exit, document } = await check(c, {
        activity: { ...personal(c), timeline: tl([ready(PERSON), event(c)]) },
      });
      assert.equal(document.classification.classification, "agent");
      assert.equal(exit, 1);
      assert.deepEqual(step8(document), [[action, "deny", 7]], JSON.stringify(byStep(document, 8)));
      assert.equal(document.verdict, "deny");
    });
  }

  it("a review bot's approval leaves a person's pull request not-applicable", async () => {
    const c = scenario();
    const BOT = { id: 136622811, type: "Bot", login: "coderabbitai[bot]" };
    const approve = { type: "reviewed", id: 5, time: T(16), actor: BOT, commit: c.C2, state: "approved" };
    const { exit, document } = await check(c, { activity: { ...personal(c), timeline: tl([ready(PERSON), approve]) } });
    assert.equal(document.verdict, "not-applicable", JSON.stringify(document.decisions));
    assert.equal(exit, 0);
  });

  it("an agent marking another pull request on the head ready: never not-applicable, and step 8 denies it", async () => {
    const c = scenario();
    const p = personal(c);
    const other = pullOf(c, { number: 8, author: PERSON, draft: false, createdAt: T(8) });
    const { exit, document } = await check(c, {
      activity: {
        ...p,
        pulls: { status: "complete", reason: null, pulls: [p.pull, other] },
        timelines: { 7: tl([ready(PERSON)]), 8: tl([ready(AGENT, 30, 16)]) },
      },
    });
    assert.equal(document.classification.classification, "agent");
    assert.equal(exit, 1);
    assert.deepEqual(step8(document), [["pr.mark-ready", "deny", 8]]);
  });

  it("an allowed agent pull request is denied when an agent marks another one on its head ready", async () => {
    const c = scenario();
    const pull = pullOf(c);
    const other = pullOf(c, { number: 8, author: PERSON, draft: false, createdAt: T(11) });
    const { exit, document } = await check(c, {
      activity: {
        pull,
        pulls: { status: "complete", reason: null, pulls: [pull, other] },
        timelines: { 7: tl([]), 8: tl([ready(AGENT, 30, 16)]) },
      },
    });
    assert.notEqual(document.verdict, "allow");
    assert.equal(exit, 1);
    assert.ok(step8(document).some(([a, d, n]) => a === "pr.mark-ready" && d === "deny" && n === 8));
  });

  it("an agent that only opened another pull request on the head: never not-applicable", async () => {
    const c = scenario();
    const p = personal(c);
    const other = pullOf(c, { number: 8, author: AGENT, draft: true, createdAt: T(11) });
    const { exit, document } = await check(c, {
      activity: {
        ...p,
        pulls: { status: "complete", reason: null, pulls: [p.pull, other] },
        timelines: { 7: tl([ready(PERSON)]), 8: tl([]) },
      },
    });
    // The agent's draft opening of #8 is judged at step 6; within its grant, it is allowed.
    assert.equal(document.classification.classification, "agent");
    assert.notEqual(document.verdict, "not-applicable");
    assert.ok(
      byStep(document, 6).some((d) => d.action === "pr.open-draft" && d.event?.pull === 8),
      JSON.stringify(document.decisions)
    );
    assert.equal(exit, document.verdict === "allow" ? 0 : 1);
  });

  it("another pull request's App that couldn't be read leaves a person's pull request unknown", async () => {
    const c = scenario();
    const p = personal(c);
    const other = pullOf(c, { number: 8, author: PERSON, draft: false, createdAt: T(8) });
    const { exit, document } = await check(c, {
      activity: {
        ...p,
        pulls: { status: "complete", reason: null, pulls: [p.pull, other] },
        timelines: { 7: tl([ready(PERSON)]), 8: tl([]) },
        pullRequestOf: (n) => (n === 8 ? { status: "unknown", reason: "HTTP 502" } : undefined),
      },
    });
    assert.notEqual(document.verdict, "not-applicable");
    assert.equal(exit, 1);
  });

  it("another pull request's timeline that wasn't read completely leaves a person's pull request unknown", async () => {
    const c = scenario();
    const p = personal(c);
    const other = pullOf(c, { number: 8, author: PERSON, draft: false, createdAt: T(8) });
    const { exit, document } = await check(c, {
      activity: {
        ...p,
        pulls: { status: "complete", reason: null, pulls: [p.pull, other] },
        timelines: {
          7: tl([ready(PERSON)]),
          8: { status: "unknown", reason: "a page failed", events: null, unrecognized: [] },
        },
      },
    });
    assert.notEqual(document.verdict, "not-applicable");
    assert.equal(exit, 1);
  });

  it("an agent's ready transition is denied even when the draft history can't be established", async () => {
    const c = scenario();
    const { exit, document } = await check(c, {
      activity: { ...personal(c), timeline: tl([ready(AGENT)], ["issue_field_added"]) },
    });
    assert.equal(exit, 1);
    assert.ok(
      step8(document).some(([a, d]) => a === "pr.mark-ready" && d === "deny"),
      JSON.stringify(document.decisions)
    );
  });

  it("an approval by an App's bot a grant names, its mapping unconfirmed, is still an agent's: denied", async () => {
    const c = scenario();
    const app = { appId: 55, appSlug: "docs-app", botUserId: 5500 };
    const grants = {
      ...GRANTS,
      agents: [...GRANTS.agents, { ...GRANTS.agents[0], id: "docs-app", identity: { type: "app", ...app } }],
    };
    const BOT = { id: 5500, type: "Bot", login: "docs-app[bot]" };
    const approve = { type: "reviewed", id: 5, time: T(16), actor: BOT, commit: c.C2, state: "approved" };
    // No confirmed mapping (no `apps` in the context reader): the bot is agent-unmatched, grant-linked.
    const { exit, document } = await check(c, {
      grants: { grants },
      activity: { ...personal(c), timeline: tl([ready(PERSON), approve]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.equal(exit, 1);
    assert.deepEqual(step8(document), [["pr.approve", "deny", 7]]);
  });

  it("judges the actions an incomplete timeline did validate, and stays incomplete", async () => {
    const c = scenario();
    const approve = { type: "reviewed", id: 5, time: T(16), actor: AGENT, commit: c.C2, state: "approved" };
    const partial = {
      status: "unknown",
      reason: "a timeline event is malformed",
      events: [ready(PERSON), approve],
      unrecognized: [],
    };
    const { exit, document } = await check(c, { activity: { ...personal(c), timeline: partial } });
    assert.equal(exit, 1);
    assert.equal(document.classification.classification, "agent");
    assert.equal(document.classification.complete, false);
    assert.ok(
      step8(document).some(([a, d]) => a === "pr.approve" && d === "deny"),
      JSON.stringify(document.decisions)
    );
  });

  it("still judges an agent's approval when only the audited pull request's App wasn't read (#126 review)", async () => {
    const c = scenario();
    const approve = { type: "reviewed", id: 5, time: T(16), actor: AGENT, commit: c.C2, state: "approved" };
    const { exit, document } = await check(c, {
      activity: {
        ...personal(c),
        pullRequest: { status: "unknown", reason: "HTTP 502", detail: pullOf(c) },
        timeline: tl([approve]),
      },
    });
    assert.equal(exit, 1);
    assert.notEqual(document.verdict, "allow");
    assert.notEqual(document.verdict, "not-applicable");
    assert.equal(document.classification.complete, false);
    assert.ok(
      step8(document).some(([action, decision]) => action === "pr.approve" && decision === "deny"),
      JSON.stringify(document.decisions)
    );
    assert.match(document.notes.join("\n"), /the App the pull request was opened through: HTTP 502/);
  });

  it("a draft transition without an actor is unknown, never not-applicable", async () => {
    const c = scenario();
    const { exit, document } = await check(c, {
      activity: { ...personal(c), timeline: tl([{ type: "ready_for_review", id: 3, time: T(15), commit: null }]) },
    });
    assert.equal(document.classification.classification, "unknown");
    assert.equal(exit, 1);
  });
});

describe("ci-kit agent check: the opener and the head step 7 judges (#126 review)", () => {
  it("authorFact keeps an opener through an App as that App, never its author", () => {
    const pull = { author: AGENT, app: { appId: 5000 } };
    const former = { via: "pull-request-app", role: "former-agent", entry: null };
    assert.deepEqual(authorFact(pull, former, GRANTS), { type: "app", appId: 5000, botUserId: null });
    assert.equal(authorFact({ author: AGENT, app: null }, former, GRANTS), "unknown");
    assert.equal(authorFact(pull, former, GRANTS, { unknown: "not read" }), "unknown");
    // A pull request opened without an App keeps its author.
    const person = { via: "pull-request-author", role: "person", entry: null };
    assert.deepEqual(authorFact({ author: PERSON, app: null }, person, GRANTS), { type: "user", id: PERSON.id });
  });

  it("step 7 is unknown when the pull request's head moved between the detail and a listing", async () => {
    const c = scenario();
    const pull = pullOf(c);
    const moved = { ...pull, head: { ...pull.head, sha: c.C1 } };
    const { exit, document } = await check(c, {
      activity: { pull, pullsAgain: { status: "complete", reason: null, pulls: [moved] } },
    });
    assert.equal(exit, 1);
    assert.ok(
      byStep(document, 7).some((d) => /the pull request's head changed while it was read/.test(d.reason)),
      JSON.stringify(byStep(document, 7))
    );
  });
});

describe("ci-kit agent check: an incomplete grants history", () => {
  it("classifies the agent's pull request as agent, incomplete, and never allows it", async () => {
    const c = scenario();
    const listing = { items: [c.M0], complete: false, pages: 1, reason: "cap" };
    const { exit, document } = await check(c, { grants: { listing } });
    assert.equal(document.history.status, "unknown");
    assert.deepEqual([document.classification.classification, document.classification.complete], ["agent", false]);
    assert.ok(byStep(document, 1).some((d) => d.decision === "unknown"));
    assert.notEqual(document.verdict, "allow");
    assert.equal(exit, 1);
  });
});

// Independent review of #126's fixes: neither allow nor not-applicable, the two exit-0 verdicts,
// rests on evidence the audit didn't establish.
describe("ci-kit agent check: what an exit 0 rests on", () => {
  /** A person's pull request with complete listings: not-applicable when every witness holds. */
  function personal(c) {
    return {
      pull: pullOf(c, { author: PERSON, body: "A person's change.\n", labels: [] }),
      commits: {
        status: "complete",
        reason: null,
        commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
      },
      branchActivity: listing(
        entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
        entry(2, 10, "push", c.C1, c.C2, PERSON)
      ),
    };
  }

  // B1: the classification uses the grants and their history at the pull request's base commit.
  it("is unknown, never not-applicable, for grants the default branch has moved past", async () => {
    const c = scenario({ advance: { "docs/other.md": "# Other\n" } });
    // The grants at M0 don't name docs-agent, a User account that authored and pushed the pull
    // request; main is now at M1, which may name it.
    const grants = {
      version: 1,
      agents: [{ ...GRANTS.agents[0], id: "other-agent", identity: { type: "user", userId: 999 } }],
    };
    const { exit, document, reads } = await check(c, { grants: { grants } });
    assert.equal(document.classification.classification, "not-applicable");
    assert.deepEqual([document.verdict, exit, document.ok], ["unknown", 1, false]);
    assert.ok(
      byStep(document, 7).some((d) =>
        /^every identity read is a person's, but the grants were read at [0-9a-f]{40}, not at the default branch's tip/.test(
          d.reason
        )
      ),
      JSON.stringify(document.decisions, null, 2)
    );
    // One read of the default branch's tip serves both the classification and step 7.
    assert.equal(reads.filter(([what, name]) => what === "head" && name === "main").length, 1);
    // Read at the tip, the same grants leave it not-applicable.
    const current = await check(c, { grants: { grants, base: c.M1 } });
    assert.deepEqual([current.document.verdict, current.exit], ["not-applicable", 0]);
  });

  // I2: a gap or an age-out could hide an agent's push behind a person's.
  it("is unknown, naming assumption A1, for a person's pull request whose branch history W1 doesn't show complete", async () => {
    const c = scenario();
    const { exit, document } = await check(c, { activity: personal(c), assumptions: UNESTABLISHED });
    assert.equal(document.classification.classification, "not-applicable");
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    const witness = byStep(document, 6).find((d) => /witness W1/.test(d.reason));
    assert.match(witness.reason, /assumption A1/);
    // Under A1, a listing whose oldest retained entry isn't the branch's creation still doesn't.
    const truncated = await check(c, {
      activity: { ...personal(c), branchActivity: listing(entry(2, 10, "push", c.C1, c.C2, PERSON)) },
    });
    assert.deepEqual([truncated.document.verdict, truncated.exit], ["unknown", 1]);
    assert.ok(
      byStep(truncated.document, 6).some((d) =>
        /assumption A1\), so an agent push may be missing: the oldest retained entry/.test(d.reason)
      )
    );
  });

  // I1: a pull request the first listing didn't hold has no replayed events.
  it("is unknown when a pull request is opened on the branch between the two listings", async () => {
    const c = scenario();
    const own = pullOf(c);
    // The agent opens #8, non-draft, after the first listing.
    const opened = pullOf(c, { number: 8, createdAt: T(12), draft: false });
    const { exit, document } = await check(c, {
      activity: { pullsAgain: { status: "complete", reason: null, pulls: [own, opened] } },
    });
    assert.ok(
      byStep(document, 5).some((d) => d.reason === "a pull request was opened on the branch while it was read"),
      JSON.stringify(document.decisions, null, 2)
    );
    assert.notEqual(document.verdict, "allow");
    assert.equal(exit, 1);
    // One that left the listing changes the set too.
    const other = pullOf(c, { number: 8, createdAt: T(8) });
    const left = await check(c, {
      activity: {
        pulls: { status: "complete", reason: null, pulls: [own, other] },
        pullsAgain: { status: "complete", reason: null, pulls: [own] },
      },
    });
    assert.ok(byStep(left.document, 5).some((d) => /pull requests changed while they were read/.test(d.reason)));
    assert.notEqual(left.document.verdict, "allow");
  });

  // #126 review: not-applicable rests on the same two listings step 5 does, read before it returns.
  it("is unknown, never not-applicable, when the person's branch's listing changes between the two reads", async () => {
    const c = scenario();
    const own = personal(c).pull;
    // An agent opens #8 on the person's branch after the first listing.
    const opened = pullOf(c, { number: 8, createdAt: T(12), draft: false });
    const { exit, document, reads } = await check(c, {
      activity: { ...personal(c), pullsAgain: { status: "complete", reason: null, pulls: [own, opened] } },
    });
    assert.equal(document.classification.classification, "not-applicable");
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    assert.deepEqual(
      byStep(document, 5).map((d) => d.reason),
      ["every identity read is a person's, but a pull request was opened on the branch while it was read"]
    );
    // The branch's pull requests are listed twice, and no more.
    assert.equal(reads.filter(([what]) => what === "pulls").length, 2);
    // A draft state that changed between the listings, or a second listing that isn't complete,
    // leaves it unknown too.
    for (const [pullsAgain, reason] of [
      [{ status: "complete", reason: null, pulls: [{ ...own, draft: false }] }, /#7's draft state changed/],
      [{ status: "unknown", reason: "HTTP 502", pulls: [] }, /weren't listed again completely/],
      [{ status: "complete", reason: null, pulls: [] }, /pull requests changed while they were read/],
    ]) {
      const changed = await check(c, { activity: { ...personal(c), pullsAgain } });
      assert.deepEqual([changed.document.verdict, changed.exit], ["unknown", 1]);
      assert.ok(
        byStep(changed.document, 5).some((d) => reason.test(d.reason)),
        JSON.stringify(changed.document.decisions)
      );
    }
  });

  // #126 review: and on the audited pull request's detail agreeing with both listings.
  it("is unknown, never not-applicable, when the detail disagrees with both listings on the draft state", async () => {
    const c = scenario();
    const own = personal(c).pull;
    // Read as a draft, then marked ready by a person before either listing.
    const ready = { status: "complete", reason: null, pulls: [{ ...own, draft: false }] };
    const { exit, document } = await check(c, {
      activity: { ...personal(c), pull: { ...own, draft: true }, pulls: ready },
    });
    assert.equal(document.classification.classification, "not-applicable");
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    assert.deepEqual(
      byStep(document, 5).map((d) => d.reason),
      [
        "every identity read is a person's, but the pull request's detail and the branch's listing disagree on its draft state",
      ]
    );
    // Reads that agree stay eligible.
    const agreed = await check(c, { activity: { ...personal(c), pull: { ...own, draft: false }, pulls: ready } });
    assert.deepEqual([agreed.document.verdict, agreed.exit], ["not-applicable", 0]);
  });

  it("is unknown, never not-applicable, when another pull request's detail disagrees with the listing", async () => {
    const c = scenario();
    const own = personal(c).pull;
    const other = pullOf(c, { number: 8, author: PERSON, createdAt: T(8), body: "x\n", labels: [] });
    const reader = activityReader(c, {
      ...personal(c),
      pulls: { status: "complete", reason: null, pulls: [own, other] },
    });
    const pullRequest = reader.pullRequest;
    const run = async (detail) => {
      // #8 reads as a draft in both listings; its detail, read between them, as `detail` has it,
      // beside its App or without it.
      reader.pullRequest = async (repository, n) => (n === 8 ? detail : pullRequest.call(reader, repository, n));
      const result = await agentCheck({
        repository: REPO,
        number: 7,
        root: c.root,
        readers: { grants: grantsReader({ base: c.M0 }), context: contextReader(), activity: reader },
        env: {},
        assumptions: ASSUMED,
        loadGrants,
      });
      assertContract("agent-check", result.document);
      return result;
    };
    for (const detail of [
      { status: "complete", pull: { ...other, draft: false, app: null } },
      { status: "unknown", reason: "HTTP 502", detail: { ...other, draft: false } },
    ]) {
      const { exit, document } = await run(detail);
      // An App that couldn't be read beside the detail is an unknown opener role (#126 review).
      assert.equal(document.classification.classification, detail.status === "complete" ? "not-applicable" : "unknown");
      assert.deepEqual([document.verdict, exit], ["unknown", 1], detail.status);
      // With its App unread, the classification is already unknown at step 1, before step 5.
      if (detail.status !== "complete") continue;
      assert.ok(
        byStep(document, 5).some(
          (d) =>
            d.reason ===
            "every identity read is a person's, but pull request #8's detail and the branch's listing disagree on its draft state"
        ),
        detail.status
      );
    }
    // A detail that agrees leaves it eligible.
    const agreed = await run({ status: "complete", pull: { ...other, app: null } });
    assert.deepEqual([agreed.document.verdict, agreed.exit], ["not-applicable", 0]);
  });

  // N3: a listing without the audited pull request doesn't describe it.
  it("is unknown when the audited pull request is missing from its branch's complete listing", async () => {
    const c = scenario();
    const other = pullOf(c, { number: 8, createdAt: T(8) });
    const { exit, document } = await check(c, {
      activity: { pulls: { status: "complete", reason: null, pulls: [other] } },
    });
    assert.ok(byStep(document, 5).some((d) => /isn't in its head branch's listing/.test(d.reason)));
    assert.deepEqual([document.verdict === "allow", exit], [false, 1]);
    // Nor is a person's pull request not-applicable from it.
    const personOther = pullOf(c, { number: 8, author: PERSON, createdAt: T(8), body: "x\n", labels: [] });
    const person = await check(c, {
      activity: { ...personal(c), pulls: { status: "complete", reason: null, pulls: [personOther] } },
    });
    assert.deepEqual([person.document.verdict, person.exit], ["unknown", 1]);
    assert.ok(byStep(person.document, 5).some((d) => /isn't in its head branch's listing/.test(d.reason)));
  });

  // N1: what stale grants allowed isn't an allow record, and what they denied isn't "outside the
  // current grant".
  it("drops the allow record of a decision made unknown by stale grants, and no deny claims withinCurrentGrant", async () => {
    const c = scenario({
      second: { "README.md": "# app, edited by an agent\n" },
      advance: { "docs/other.md": "# Other\n" },
    });
    const { document } = await check(c);
    const converted = document.decisions.filter((d) => /allowed only by grants that may not be current/.test(d.reason));
    assert.ok(converted.length > 0);
    for (const d of converted)
      assert.deepEqual([d.decision, d.withinCurrentGrant, d.authorization], ["unknown", null, null]);
    const push = byStep(document, 6).find((d) => d.event?.kind === "push" && d.action === "branch.push-draft");
    assert.deepEqual(
      [push.decision, push.withinCurrentGrant, push.authorization.reason],
      ["deny", null, "path-not-granted"]
    );
    assert.ok(document.decisions.every((d) => d.withinCurrentGrant === null));
    assert.equal(document.verdict, "deny");
  });

  // #126 review: a default branch renamed after the grants were loaded keeps its commit, so an
  // unchanged tip alone doesn't show the grants are the current default branch's.
  it("is unknown when the default branch was renamed after the grants were loaded, though its tip is unchanged", async () => {
    const c = scenario();
    let renamed = false;
    const load = async (args) => {
      const loaded = await loadGrants(args);
      renamed = true;
      return loaded;
    };
    const { exit, document, reads } = await check(c, {
      load,
      grants: { defaultBranch: () => (renamed ? "stable" : "main") },
    });
    assert.deepEqual([document.verdict, exit], ["unknown", 1]);
    assert.ok(
      byStep(document, 7).some(
        (d) =>
          d.reason === "the grants were read from main, which is no longer the repository's default branch (stable)"
      ),
      JSON.stringify(document.decisions, null, 2)
    );
    assert.ok(document.decisions.every((d) => d.decision !== "allow" && d.withinCurrentGrant === null));
    // A person's pull request isn't not-applicable from those grants either.
    renamed = false;
    const person = await check(c, {
      load,
      grants: { defaultBranch: () => (renamed ? "stable" : "main") },
      activity: personal(c),
    });
    assert.deepEqual([person.document.verdict, person.exit], ["unknown", 1]);
    assert.ok(byStep(person.document, 7).some((d) => /no longer the repository's default branch/.test(d.reason)));
    // main's tip is read once, and stable's not at all: the one extra read is the repository's.
    assert.equal(person.reads.filter(([what, name]) => what === "head" && name === "main").length, 1);
    assert.equal(
      person.reads.some(([what, name]) => what === "head" && name === "stable"),
      false
    );
    // A repository read that fails is unknown too, never the loaded branch assumed current.
    renamed = false;
    const failed = await check(c, {
      load,
      grants: {
        defaultBranch: () => {
          if (renamed) throw Object.assign(new Error("HTTP 502"), { status: 502 });
          return "main";
        },
      },
    });
    assert.deepEqual([failed.document.verdict, failed.exit], ["unknown", 1]);
    assert.ok(byStep(failed.document, 7).some((d) => /current default branch wasn't read \(HTTP 502\)/.test(d.reason)));
  });

  // N5: the stale reason never prints "undefined".
  it("words the stale reason without a commit when the grants' commit isn't known", async () => {
    const c = scenario();
    const load = async (args) => {
      const loaded = await loadGrants(args);
      return { ...loaded, source: { ...loaded.source, commit: undefined } };
    };
    const { exit, document } = await check(c, { load });
    assert.equal(exit, 1);
    const stale = byStep(document, 7).find((d) => /grants/.test(d.reason));
    assert.match(
      stale.reason,
      /^the commit the grants were read at isn't known, so they can't be shown to be the default branch's tip [0-9a-f]{40}$/
    );
    assert.doesNotMatch(JSON.stringify(document), /undefined/);
  });
});
