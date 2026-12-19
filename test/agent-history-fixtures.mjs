// Fixtures for the historical audit and revalidation tests (test/agent-check.test.mjs,
// test/agent-revalidate.test.mjs): a real clone with an agent's branch, and fake GitHub readers
// with the shapes src/agent/grants.mjs, src/agent/context.mjs and src/agent/activity.mjs give.

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { gitBlobId } from "../src/agent/grants.mjs";
import { isPlainBranch } from "../src/github.mjs";
import { gitRepository } from "./cli-helpers.mjs";

export const bytes = (text) => new TextEncoder().encode(text);
export const REPO = "acme/app";
export const REPO_ID = 42;
export const USER_ID = 1234567;
export const PERSON_ID = 7;
export const BRANCH = "agent/docs/fix";
export const T = (minute) => Date.UTC(2026, 11, 1, 10, minute);
export const ASSUMED = Object.freeze({ gapFree: true, ageUniform: true });
export const AGENT = { id: USER_ID, type: "User", login: "docs-agent" };
export const PERSON = { id: PERSON_ID, type: "User", login: "maintainer" };

export const GRANTS = {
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
export const WORKFLOW =
  "on: pull_request\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test\n";

// Fixture git never sees the caller's GIT_* variables.
export const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
export const git = (root, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();
export function commit(root, files, message, executable = []) {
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
// Every scenario's clone, removed when the importing file's tests end, whatever they did (#126 review).
const clones = [];
after(() => {
  for (const root of clones) rmSync(root, { recursive: true, force: true });
});

// `initial` replaces main's first tree and `first` what C1 writes (test/agent-envelope-paths.test.mjs).
export function scenario({
  initial = { "README.md": "# app\n", "docs/guide.md": "# Guide\n", ".github/workflows/ci.yml": WORKFLOW },
  first = { "docs/guide.md": "# Guide\n\nOne.\n" },
  second = { "docs/guide.md": "# Guide\n\nTwo.\n" },
  advance = null,
  executable = [],
} = {}) {
  const root = gitRepository(initial);
  clones.push(root);
  const M0 = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-qc", BRANCH);
  const C1 = commit(root, first, "one");
  const C2 = commit(root, second, "two", executable);
  let M1 = null;
  if (advance) {
    git(root, "switch", "-q", "main");
    M1 = commit(root, advance, "advance");
  }
  return { root, M0, C1, C2, M1 };
}

/** The grants reads: the repository, the pull request's base, the file, and its history. */
export function grantsReader({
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
export function contextReader({ protectedBranches = { main: true }, apps = {}, absent = [] } = {}) {
  return {
    // A branch that doesn't exist is a 404, as the real reader answers it (#127 review).
    async branch(repository, name) {
      if (absent.includes(name)) return { exists: false };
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

/**
 * The context reads, served from the clone at `root` (test/agent-publish.test.mjs,
 * test/agent-draft.test.mjs): the token's identity, branch protection by name, ancestry in the
 * clone, and each file at the asked commit, with its blob id.
 */
export function cloneContextReader(
  root,
  { identity = { id: USER_ID, type: "User" }, identityError = null, protectedBranches = { main: true } } = {}
) {
  const show = (sha, path) => {
    try {
      return execFileSync("git", ["show", `${sha}:${path}`], {
        cwd: root,
        env: GIT_ENV,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  };
  return {
    async identity() {
      if (identityError) throw identityError;
      return identity;
    },
    async branch(repo, name) {
      return { exists: true, protected: protectedBranches[name] === true };
    },
    async branchRules() {
      return { items: [], complete: true };
    },
    async ancestor(repository, sha, tip) {
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", sha, tip], { cwd: root, env: GIT_ENV, stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    },
    async directory() {
      return [{ type: "file", path: ".github/workflows/ci.yml" }];
    },
    async file(repo, sha, path) {
      const found = show(sha, path);
      if (found === null) return null;
      const data = new Uint8Array(found);
      return { bytes: data, blob: gitBlobId(data) };
    },
  };
}

export const ZERO = null;
export const entry = (id, minute, type, before, after, actor = AGENT, ref = `refs/heads/${BRANCH}`) => ({
  id,
  type,
  before,
  after,
  ref,
  time: T(minute),
  actor,
});
export const listing = (...entries) => ({
  status: "complete",
  reason: null,
  entries: entries.sort((a, b) => b.time - a.time),
  unrecognized: 0,
  ties: 0,
});

export function pullOf(
  c,
  { number = 7, author = AGENT, body, labels, draft = true, createdAt = T(7), head = c.C2 } = {}
) {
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
export function activityReader(c, overrides = {}) {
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
    async reviews(repository, number) {
      reads.push(["reviews", number]);
      return answers.reviews?.[number] ?? { status: "complete", reason: null, reviews: [] };
    },
    async writeAccess(repository, account) {
      reads.push(["writeAccess", account.id]);
      return answers.writers?.[account.id] ?? false;
    },
    async contains(repository, sha, tip) {
      reads.push(["contains", sha, tip]);
      if (answers.contains) return answers.contains(sha, tip);
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", sha, tip], { cwd: c.root, env: GIT_ENV });
        return true;
      } catch {
        return false;
      }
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
