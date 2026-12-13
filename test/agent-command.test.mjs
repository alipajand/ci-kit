// `ci-kit agent authorize` (src/agent/command.mjs, src/agent/context.mjs): the golden document,
// its exit codes, and the reads it makes. The command decides and writes nothing; the grants come
// only from their trusted source, and every fact it can't read is unknown, never a value.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { describe, it } from "node:test";
import { authorizationJson } from "../src/agent/authorize.mjs";
import { runAgent } from "../src/agent/command.mjs";
import {
  apiContextReader,
  appMappingOf,
  baseOf,
  changesBetween,
  configPathsOf,
  CONTEXT_LIMITS,
  objectsBetween,
  outsideWorktree,
  protectionOf,
  pullRequestTarget,
} from "../src/agent/context.mjs";
import { gitBlobId } from "../src/agent/grants.mjs";
import { EXIT } from "../src/cli.mjs";
import { assertContract, assertGolden, capture, cli, gitRepository, temp } from "./cli-helpers.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

const AUTHORIZATION = loadSchema("ci-kit.authorization.v1.json");
const bytes = (text) => (text instanceof Uint8Array ? text : new TextEncoder().encode(text));
const SHA = (char) => char.repeat(40);
const REPO = "acme/app";
const MAIN = SHA("a");
const USER_ID = 1234567;

const GRANTS = {
  version: 1,
  agents: [
    {
      id: "docs-agent",
      identity: { type: "user", userId: USER_ID },
      capabilities: ["read", "artifact.write", "draft.local", "branch.push-draft", "pr.update-draft", "comment"],
      kinds: ["documentation", "ci"],
      local: { allow: ["docs/**"], deny: [] },
      remote: { allow: ["docs/**"] },
      policyPaths: [".github/workflows/ci.yml"],
      branches: { prefix: "agent/docs/" },
    },
  ],
};
const WORKFLOW =
  "on: pull_request\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test\n";

/** The grants loader's reads: the repository, its tip, a pull request, and the grants file. */
function grantsReader({ grants = GRANTS, pulls = {}, reads = [] } = {}) {
  return {
    async repository(name) {
      reads.push(["repository", name]);
      return { id: 42, fullName: name, defaultBranch: "main" };
    },
    async branchTip(name, branch) {
      reads.push(["branchTip", name, branch]);
      return MAIN;
    },
    async pullRequest(name, number) {
      reads.push(["pullRequest", name, number]);
      return pulls[number];
    },
    async file(name, commit, path) {
      reads.push(["grants-file", name, commit, path]);
      if (commit !== MAIN) throw new Error(`the test reader refuses ${commit}: only the trusted commit is read`);
      if (grants === null) return null;
      const data = bytes(JSON.stringify(grants));
      return { bytes: data, blob: gitBlobId(data) };
    },
  };
}

/** The context reads: identity, branch state, pull requests, issues, and the base's files. */
function contextReader({
  identity = { id: USER_ID, type: "User" },
  identityError,
  branch = { exists: true, protected: false },
  rules = { items: [], complete: true },
  pulls = {},
  workflows = { ".github/workflows/ci.yml": WORKFLOW },
  listing,
  apps = {},
  known = () => true,
  reads = [],
} = {}) {
  return {
    async ancestor(repository, sha, tip) {
      reads.push(["ancestor", sha, tip]);
      return known(sha, tip);
    },
    async app(slug) {
      reads.push(["app", slug]);
      if (!apps[slug]) throw Object.assign(new Error("not found"), { status: 404 });
      return { id: apps[slug].appId, slug };
    },
    async botUser(slug) {
      reads.push(["botUser", slug]);
      if (!apps[slug]) throw Object.assign(new Error("not found"), { status: 404 });
      return { id: apps[slug].botUserId, type: apps[slug].botType ?? "Bot" };
    },
    async identity() {
      reads.push(["identity"]);
      if (identityError) throw identityError;
      return identity;
    },
    async branch(repository, name) {
      reads.push(["branch", name]);
      return branch;
    },
    async branchRules(repository, name) {
      reads.push(["branchRules", name]);
      return rules;
    },
    async pullRequest(repository, number) {
      reads.push(["pullRequest", number]);
      return pulls[number];
    },
    async issue(repository, number) {
      reads.push(["issue", number]);
      return { number };
    },
    async directory(repository, commit, path) {
      reads.push(["directory", commit, path]);
      return listing ?? Object.keys(workflows).map((file) => ({ type: "file", path: file }));
    },
    async file(repository, commit, path) {
      reads.push(["file", commit, path]);
      const text = workflows[path];
      if (text === undefined) return null;
      const data = bytes(text);
      return { bytes: data, blob: gitBlobId(data) };
    },
  };
}

const ENV = { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" };
// Fixture git never sees the caller's GIT_* variables: a GIT_DIR there would point it at another
// repository whatever `cwd` says.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
const git = (root, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env: GIT_ENV,
    encoding: "utf8",
  });

/** A clone with a first commit, then a second that writes `files` (a null removes one). */
function clone(
  files,
  initial = { "README.md": "# app\n", "docs/guide.md": "# Guide\n", ".github/workflows/ci.yml": WORKFLOW }
) {
  const root = gitRepository(initial);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) {
      git(root, "rm", "-q", path);
      continue;
    }
    mkdirSync(join(root, path, ".."), { recursive: true });
    if (typeof text === "object" && text.link) {
      symlinkSync(text.link, join(root, path));
    } else {
      writeFileSync(join(root, path), text);
    }
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", "change");
  return root;
}

async function run(argv, { root, grants = {}, context = {}, env = ENV } = {}) {
  const result = await capture(runAgent, {
    argv,
    env,
    root,
    reader: contextReader(context),
    grantsReader: grantsReader(grants),
  });
  if (result.json) {
    assertContract("agent", result.json);
    if (result.json.authorization) {
      assert.deepEqual(validate(JSON.parse(authorizationJson(result.json.authorization)), AUTHORIZATION), []);
    }
  }
  return result;
}
const diff = ["--base", "HEAD~1", "--head", "HEAD"];

describe("ci-kit agent authorize", () => {
  it("golden: allows a documentation draft inside the grant, and exits 0", async () => {
    const root = clone({ "docs/guide.md": "# Guide\n\nMore.\n", "docs/new.md": "# New\n" });
    const result = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root,
    });
    assert.equal(result.code, EXIT.ok, result.out);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.authorization.decision, "allow");
    assert.deepEqual(result.json.notes, []);
    assertGolden("agent", result.json);
    // The text form says the same.
    const text = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff], { root });
    assert.equal(text.code, EXIT.ok);
    assert.match(text.out, /^allow: docs-agent may draft\.local \(documentation\)$/m);
  });

  it("denies, exit 1, a hard-denied capability, a path outside the grant, and a change it can't read", async () => {
    const root = clone({ "README.md": "# app, edited\n" });
    const merge = await run(["authorize", "--action", "pr.merge", "--json"], { root });
    assert.equal(merge.code, EXIT.findings);
    assert.equal(merge.json.authorization.reason, "never-grantable");
    const outside = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root,
    });
    assert.equal(outside.code, EXIT.findings);
    // README.md is in the documentation envelope (`**/*.md`), but not in the grant (`docs/**`).
    assert.equal(outside.json.authorization.reason, "path-not-granted");
    assert.deepEqual(outside.json.authorization.paths, ["README.md"]);
    const missing = await run(
      ["authorize", "--action", "draft.local", "--kind", "documentation", "--base", "nope", "--head", "HEAD", "--json"],
      { root }
    );
    assert.equal(missing.json.authorization.reason, "context-unknown");
    assert.equal(missing.json.authorization.fact, "objects");
    assert.match(missing.json.notes.join("\n"), /isn't a commit in the clone/);
  });

  it("reads the content facts from the clone: links, binary assets and workflow effects", async () => {
    let linked = null;
    try {
      linked = clone({ "docs/link.md": { link: "../README.md" } });
    } catch {
      // No symbolic links here (Windows without the privilege): nothing to judge.
    }
    if (linked !== null) {
      const link = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
        root: linked,
      });
      assert.equal(link.json.authorization.reason, "object-denied");
    }
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const image = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root: clone({ "docs/diagram.png": png }),
    });
    assert.equal(image.json.authorization.decision, "allow", JSON.stringify(image.json));
    const widened = WORKFLOW.replace("contents: read", "contents: write");
    const workflow = await run(["authorize", "--action", "draft.local", "--kind", "ci", ...diff, "--json"], {
      root: clone({ ".github/workflows/ci.yml": widened }),
    });
    assert.equal(workflow.json.authorization.reason, "never-grantable");
    assert.equal(workflow.json.authorization.capability, "permissions.expand");
    const renamed = WORKFLOW.replace("npm test", "npm run test:coverage");
    const allowed = await run(["authorize", "--action", "draft.local", "--kind", "ci", ...diff, "--json"], {
      root: clone({ ".github/workflows/ci.yml": renamed }),
    });
    assert.equal(allowed.json.authorization.decision, "allow", JSON.stringify(allowed.json.authorization));
    const ignore = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root: clone({ "docs/guide.md": "# Guide\n<!-- ci-kit-ignore: doctest -->\n" }),
    });
    assert.equal(ignore.json.authorization.capability, "checks.suppress");
  });

  it("reads the grants only at the default branch's tip, whatever pull request is named", async () => {
    // Prevents: naming a pull request whose base is an old commit (a closed one's is frozen) to
    // replay a grant revoked since.
    const root = clone({ "docs/a.md": "a\n" });
    const reads = [];
    const pulls = { 7: { baseRef: "main", baseSha: SHA("b") } };
    const result = await run(
      ["authorize", "--action", "pr.update-draft", "--kind", "documentation", "--pull-request", "7", ...diff, "--json"],
      {
        root,
        grants: { pulls, reads },
        context: { pulls: { 7: { number: 7, state: "open", draft: true, author: { id: USER_ID, type: "User" } } } },
      }
    );
    assert.equal(result.json.authorization.decision, "allow", JSON.stringify(result.json));
    assert.equal(result.json.authorization.policy.source.via, "default-branch");
    assert.equal(result.json.authorization.policy.source.commit, MAIN);
    const files = reads.filter(([what]) => what === "grants-file");
    assert.deepEqual(files, [["grants-file", REPO, MAIN, ".github/ci-kit-agents.json"]]);
    // The pull request's base isn't even asked for.
    assert.deepEqual(
      reads.filter(([what]) => what === "pullRequest"),
      []
    );
    // The same pull request, ready for review: the agent may not update it.
    const ready = await run(
      ["authorize", "--action", "pr.update-draft", "--kind", "documentation", "--pull-request", "7", ...diff, "--json"],
      {
        root,
        grants: { pulls },
        context: { pulls: { 7: { number: 7, state: "open", draft: false, author: { id: USER_ID, type: "User" } } } },
      }
    );
    assert.equal(ready.json.authorization.reason, "target-denied");
  });

  it("denies when the identity can't be established, and names why", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const args = ["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"];
    for (const [context, note] of [
      [{ identityError: Object.assign(new Error("x"), { status: 403 }) }, /App installation token/],
      [{ identityError: Object.assign(new Error("x"), { status: 401 }) }, /HTTP 401/],
      [{ identity: { id: 99, type: "Bot" } }, /App mapping/],
      [{ identity: { id: "1234567", type: "User" } }, /no account id/],
    ]) {
      const result = await run(args, { root, context });
      assert.equal(result.code, EXIT.findings);
      assert.equal(result.json.authorization.reason, "context-unknown");
      assert.equal(result.json.authorization.fact, "actor");
      assert.match(result.json.notes.join("\n"), note);
    }
  });

  it("denies everyone when the grants are absent, invalid or unreadable", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const args = ["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"];
    assert.equal((await run(args, { root, grants: { grants: null } })).json.authorization.reason, "no-grant");
    const invalid = await run(args, { root, grants: { grants: { version: 1, agents: [{ id: "x" }] } } });
    assert.equal(invalid.json.authorization.reason, "policy-invalid");
    assert.match(invalid.json.notes.join("\n"), /grants are invalid/);
  });

  it("reads branch protection, and a new branch no ruleset covers is unknown", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const push = (context) =>
      run(
        [
          "authorize",
          "--action",
          "branch.push-draft",
          "--kind",
          "documentation",
          "--branch",
          "agent/docs/x",
          ...diff,
          "--json",
        ],
        { root, context }
      );
    assert.equal((await push({})).json.authorization.decision, "allow");
    assert.equal(
      (await push({ branch: { exists: true, protected: true } })).json.authorization.reason,
      "target-denied"
    );
    const ruled = await push({ rules: { items: [{ type: "pull_request" }], complete: true } });
    assert.equal(ruled.json.authorization.reason, "target-denied");
    const fresh = await push({ branch: { exists: false } });
    assert.equal(fresh.json.authorization.fact, "target.protected");
    const capped = await push({ rules: { items: [], complete: false } });
    assert.equal(capped.json.authorization.fact, "target.protected");
  });

  it("writes an artifact only outside the working tree", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const outside = join(temp(), "security-patch.diff");
    const allowed = await run(["authorize", "--action", "artifact.write", "--artifact", outside, "--json"], { root });
    assert.equal(allowed.json.authorization.decision, "allow");
    const inside = await run(
      ["authorize", "--action", "artifact.write", "--artifact", join(root, "x.diff"), "--json"],
      {
        root,
      }
    );
    assert.equal(inside.json.authorization.reason, "artifact-in-worktree");
    assert.equal(outsideWorktree(root, ""), "unknown");
    assert.equal(outsideWorktree(temp(), join(temp(), "x")), "unknown");
  });

  it("comments on an issue that exists", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const result = await run(["authorize", "--action", "comment", "--issue", "12", "--json"], { root });
    assert.equal(result.json.authorization.decision, "allow");
  });

  it("changes nothing in the clone", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const before = [git(root, "rev-parse", "HEAD"), git(root, "status", "--porcelain"), git(root, "stash", "list")];
    await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], { root });
    assert.deepEqual(
      [git(root, "rev-parse", "HEAD"), git(root, "status", "--porcelain"), git(root, "stash", "list")],
      before
    );
    const source = ["src/agent/command.mjs", "src/agent/context.mjs"]
      .map((file) => readFileSync(join(import.meta.dirname, "..", file), "utf8"))
      .join("\n");
    for (const banned of [
      /apiPost|apiPatch|apiPut|apiDelete/,
      /writeFile|appendFile|rmSync|unlink/,
      // A git subcommand that writes, as the first of git's arguments.
      /\[\s*"(?:push|commit|checkout|reset|stash|update-ref|update-index|gc|prune|fetch)"/,
    ]) {
      assert.doesNotMatch(source, banned);
    }
  });

  it("gives usage errors exit 2", async () => {
    for (const argv of [
      [],
      ["check"],
      ["authorize"],
      ["authorize", "--action", "read", "--base", "HEAD"],
      ["authorize", "--action", "read", "--issue", "x"],
      ["authorize", "--action", "read", "--issue", "1", "--pull-request", "2"],
      ["authorize", "--action", "read", "--branch", "../x"],
      ["authorize", "--action", "read", "--config", "/etc/x.json"],
      ["authorize", "--action", "read", "--repository", "not a repo"],
    ]) {
      const result = await capture(runAgent, { argv, env: ENV, reader: contextReader(), grantsReader: grantsReader() });
      assert.equal(result.code, EXIT.usage, argv.join(" "));
      assert.match(result.err, /^ci-kit agent: /);
    }
    const spawned = cli(["agent", "authorize"]);
    assert.equal(spawned.status, EXIT.usage);
  });

  it("reads the base's .yml and .yaml workflows, and can't place another case, a link or a cut-off listing", async () => {
    const at = (context) => baseOf(contextReader(context), REPO, MAIN, ".github/ci-kit.json");
    const ok = await at({
      workflows: { ".github/workflows/ci.yml": WORKFLOW, ".github/workflows/release.yaml": WORKFLOW },
      listing: [
        { type: "file", path: ".github/workflows/ci.yml" },
        { type: "file", path: ".github/workflows/release.yaml" },
        { type: "file", path: ".github/workflows/README.md" },
        { type: "dir", path: ".github/workflows/scripts" },
      ],
    });
    assert.deepEqual(
      ok.workflows.map(({ path }) => path),
      [".github/workflows/ci.yml", ".github/workflows/release.yaml"]
    );
    for (const entry of [
      { type: "file", path: ".github/workflows/CI.YML" },
      { type: "symlink", path: ".github/workflows/ci.yml" },
      { type: "submodule", path: ".github/workflows/x.yaml" },
      { type: "dir", path: ".github/workflows/x.yml" },
    ]) {
      const result = await at({ listing: [entry] });
      assert.match(result.unknown, /can't place/, JSON.stringify(entry));
    }
    const long = Array.from({ length: CONTEXT_LIMITS.listing }, (_, i) => ({
      type: "file",
      path: `.github/workflows/n${i}.md`,
    }));
    assert.match((await at({ listing: long })).unknown, /cut off/);
    assert.match(
      (await at({ workflows: {}, listing: [{ type: "file", path: ".github/workflows/ci.yml" }] })).unknown,
      /blob id/
    );
  });

  it("takes a bot author as an App only once its grants entry's mapping is confirmed through GitHub", async () => {
    const app = { type: "app", appId: 987654, appSlug: "docs-bot", botUserId: 123456789 };
    const grants = { agents: [{ identity: app }] };
    const pulls = { 9: { number: 9, state: "open", draft: true, author: { id: 123456789, type: "Bot" } } };
    const target = (apps, grantsSeen = grants) =>
      pullRequestTarget(contextReader({ pulls, apps }), REPO, 9, { grants: grantsSeen });
    assert.deepEqual((await target({ "docs-bot": app })).author, { type: "app", appId: 987654, botUserId: 123456789 });
    // A mapping GitHub doesn't confirm, or can't be read, leaves the author unknown.
    for (const apps of [
      {},
      { "docs-bot": { ...app, appId: 1 } },
      { "docs-bot": { ...app, botUserId: 1 } },
      { "docs-bot": { ...app, botType: "User" } },
    ]) {
      assert.equal((await target(apps)).author, "unknown", JSON.stringify(apps));
    }
    // No entry, or two, names that bot account.
    assert.equal((await target({ "docs-bot": app }, null)).author, "unknown");
    assert.equal(
      (await target({ "docs-bot": app }, { agents: [{ identity: app }, { identity: app }] })).author,
      "unknown"
    );
    assert.equal(await appMappingOf(contextReader({ apps: { "docs-bot": app } }), app), true);
    assert.equal(await appMappingOf(contextReader(), app), "unknown");
    // A user agent can't update an App's pull request, even a confirmed one.
    const root = clone({ "docs/a.md": "a\n" });
    const result = await run(
      ["authorize", "--action", "pr.update-draft", "--kind", "documentation", "--pull-request", "9", ...diff, "--json"],
      {
        root,
        grants: {
          pulls: { 9: { baseRef: "main", baseSha: MAIN } },
          grants: {
            ...GRANTS,
            agents: [
              ...GRANTS.agents,
              { ...GRANTS.agents[0], id: "docs-bot", identity: app, branches: { prefix: "agent/docs-bot/" } },
            ],
          },
        },
        context: { pulls, apps: { "docs-bot": app } },
      }
    );
    // The author is the confirmed App, which isn't the user asking.
    assert.deepEqual(result.json.authorization.target.author, { type: "app", appId: 987654, botUserId: 123456789 });
    assert.equal(result.json.authorization.reason, "target-denied");
  });

  it("records the ci-kit that decided only when it runs as an action pinned to a full commit", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const args = ["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"];
    const pinned = await run(args, {
      root,
      env: { ...ENV, GITHUB_ACTION_REPOSITORY: "alipajand/ci-kit", GITHUB_ACTION_REF: SHA("c") },
    });
    assert.deepEqual(pinned.json.authorization.implementation, { repository: "alipajand/ci-kit", commit: SHA("c") });
    const tagged = await run(args, {
      root,
      env: { ...ENV, GITHUB_ACTION_REPOSITORY: "alipajand/ci-kit", GITHUB_ACTION_REF: "v1" },
    });
    assert.equal(tagged.json.authorization.implementation, null);
    assert.equal(tagged.json.authorization.decision, "allow");
  });

  it("reads a fact it can't establish through the API as unknown, never as a value", async () => {
    const fail = (status) => Object.assign(new Error("x"), { status });
    // A missing workflows folder is "none" only when the commit itself is visible.
    const seen = [];
    const none = apiContextReader({
      token: "t",
      get: async (path) => {
        seen.push(path);
        if (path.includes("/contents/")) throw fail(404);
        return { sha: MAIN };
      },
    });
    assert.deepEqual(await none.directory(REPO, MAIN, ".github/workflows"), []);
    assert.ok(seen.some((path) => path.endsWith(`/commits/${MAIN}`)));
    const hidden = apiContextReader({ token: "t", get: async () => Promise.reject(fail(404)) });
    await assert.rejects(hidden.directory(REPO, MAIN, ".github/workflows"));
    const broken = apiContextReader({ token: "t", get: async () => Promise.reject(fail(500)) });
    await assert.rejects(broken.directory(REPO, MAIN, ".github/workflows"));
    await assert.rejects(broken.branch(REPO, "main"));
    assert.equal(await apiContextReader({ token: "t", get: async () => ({}) }).directory(REPO, MAIN, "x"), null);
    // A head's check runs of one name: a listing that isn't complete, or whose total disagrees, is
    // unknown (null), and so is a head that isn't a full commit id; only the fields --check reads.
    const run = {
      name: "ci-kit verify",
      app: { id: 7, slug: "x" },
      status: "completed",
      conclusion: "success",
      external_id: "e",
      output: {},
    };
    const runs = (body) => apiContextReader({ token: "t", get: async (path) => (seen.push(path), body) });
    assert.deepEqual(await runs({ total_count: 1, check_runs: [run] }).checkRuns(REPO, MAIN, "ci-kit verify"), [
      { name: "ci-kit verify", app: { id: 7 }, status: "completed", conclusion: "success", external_id: "e" },
    ]);
    assert.ok(seen.at(-1).includes("check_name=ci-kit%20verify&filter=all"));
    assert.equal(await runs({ total_count: 2, check_runs: [run] }).checkRuns(REPO, MAIN, "ci-kit verify"), null);
    // The page cap alone (#128 review): full pages whose total agrees with what more pages would
    // hold, so only the incomplete-listing guard answers null, after the 30th page.
    const pages = [];
    const capped = apiContextReader({
      token: "t",
      get: async (path) => (
        pages.push(path),
        { total_count: 3000, check_runs: Array.from({ length: 100 }, () => run) }
      ),
    });
    assert.equal(await capped.checkRuns(REPO, MAIN, "ci-kit verify"), null);
    assert.equal(pages.length, 30);
    assert.ok(pages.at(-1).includes("page=30"));
    // A count that disagrees with a complete listing, apart from the cap.
    const full = { total_count: 0, check_runs: Array.from({ length: 100 }, () => run) };
    assert.equal(await runs(full).checkRuns(REPO, MAIN, "ci-kit verify"), null);
    // No count can't show an empty listing is empty (#128 review); an explicit 0 can.
    assert.equal(await runs({ check_runs: [] }).checkRuns(REPO, MAIN, "ci-kit verify"), null);
    assert.equal(await runs({ check_runs: [run] }).checkRuns(REPO, MAIN, "ci-kit verify"), null);
    assert.deepEqual(await runs({ total_count: 0, check_runs: [] }).checkRuns(REPO, MAIN, "ci-kit verify"), []);
    assert.equal(await runs({ check_runs: [] }).checkRuns(REPO, "main", "ci-kit verify"), null);
    // A record whose name can't be read makes the listing unreadable, not a run of another name
    // (#128 review).
    for (const record of [null, 7, { ...run, name: undefined }, { ...run, name: 5 }]) {
      assert.equal(await runs({ total_count: 1, check_runs: [record] }).checkRuns(REPO, MAIN, "ci-kit verify"), null);
    }
    // Every page states its own count (#128 review): a later page without one, or with another,
    // isn't completed by the first page's.
    const paged = (second) =>
      apiContextReader({
        token: "t",
        get: async (path) =>
          /&page=1$/.test(path) ? { total_count: 100, check_runs: Array.from({ length: 100 }, () => run) } : second,
      });
    assert.equal(await paged({ check_runs: [] }).checkRuns(REPO, MAIN, "ci-kit verify"), null);
    assert.equal(await paged({ total_count: 101, check_runs: [] }).checkRuns(REPO, MAIN, "ci-kit verify"), null);
    assert.equal(
      (await paged({ total_count: 100, check_runs: [] }).checkRuns(REPO, MAIN, "ci-kit verify")).length,
      100
    );
    await assert.rejects(broken.checkRuns(REPO, MAIN, "ci-kit verify"));
    // Branch protection: a failed read, or a listing that isn't one, is unknown.
    assert.equal(await protectionOf(broken, REPO, "main"), "unknown");
    const odd = {
      branch: async () => ({ exists: true, protected: "yes" }),
      branchRules: async () => ({ items: [], complete: true }),
    };
    assert.equal(await protectionOf(odd, REPO, "main"), "unknown");
    const notList = {
      branch: async () => ({ exists: true, protected: false }),
      branchRules: async () => ({ items: null }),
    };
    assert.equal(await protectionOf(notList, REPO, "main"), "unknown");
    // A pull request that is closed, another number, or unreadable has unknown state and author.
    for (const pull of [{ number: 3, state: "closed" }, { number: 4, state: "open" }, undefined]) {
      const target = await pullRequestTarget(contextReader({ pulls: { 3: pull } }), REPO, 3);
      assert.deepEqual(target, { type: "pull-request", number: 3, draft: "unknown", author: "unknown" });
    }
    const failing = { pullRequest: async () => Promise.reject(fail(502)) };
    assert.equal((await pullRequestTarget(failing, REPO, 3)).draft, "unknown");
    // The base: no trusted commit, a failed listing, a folder that isn't one, too many files.
    assert.match((await baseOf(contextReader(), REPO, "main", ".github/ci-kit.json")).unknown, /no trusted commit/);
    assert.match((await baseOf(broken, REPO, MAIN, ".github/ci-kit.json")).unknown, /HTTP 500/);
    const flat = { directory: async () => null };
    assert.match((await baseOf(flat, REPO, MAIN, ".github/ci-kit.json")).unknown, /isn't a directory/);
    const many = Array.from({ length: CONTEXT_LIMITS.workflows + 1 }, (_, i) => ({
      type: "file",
      path: `.github/workflows/w${i}.yml`,
    }));
    assert.match(
      (await baseOf(contextReader({ listing: many }), REPO, MAIN, ".github/ci-kit.json")).unknown,
      /more than/
    );
    const nested = [{ type: "file", path: ".github/workflows/a/b.yml" }];
    assert.match(
      (await baseOf(contextReader({ listing: nested }), REPO, MAIN, ".github/ci-kit.json")).unknown,
      /won't read/
    );
  });

  it("walks the two trees as git diff --raw --no-renames does", () => {
    const root = clone(
      {
        "README.md": null,
        "docs/guide.md": "# Guide, again\n",
        "docs/deep/new.md": "new\n",
        "lib/x": null,
        "lib/x/y.txt": "now a tree\n",
        "tool.sh": "#!/bin/sh\n",
        "gone/b.md": null,
        "gone/c/d.md": null,
        link: { link: "docs/guide.md" },
      },
      {
        "README.md": "# app\n",
        "docs/guide.md": "# Guide\n",
        "lib/x": "a file\n",
        "tool.sh": "#!/bin/sh\n",
        "gone/b.md": "b\n",
        "gone/c/d.md": "d\n",
      }
    );
    git(root, "update-index", "--chmod=+x", "tool.sh");
    git(root, "commit", "-q", "--amend", "--no-edit");
    const raw = git(root, "diff", "--raw", "-z", "--no-renames", "--abbrev=64", "HEAD~1", "HEAD").split("\0");
    const expected = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [, oldMode, newMode, oldId, newId] = raw[i].match(/^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+)/);
      const zero = (id) => (/^0+$/.test(id) ? null : id);
      expected.push({
        path: raw[i + 1],
        oldMode: zero(oldId) && oldMode,
        newMode: zero(newId) && newMode,
        oldId: zero(oldId),
        newId: zero(newId),
      });
    }
    const base = git(root, "rev-parse", "HEAD~1").trim();
    const head = git(root, "rev-parse", "HEAD").trim();
    assert.deepEqual(changesBetween(root, base, head).changes, expected);
    assert.ok(expected.length >= 9, JSON.stringify(expected));
  });

  it("checks every commit and tree it reads against its id, so a written object store can't hide a change", () => {
    // Prevents: copying the head's root tree over the base's loose object, which git reads
    // without hashing, so `git diff` sees no change at all.
    const root = clone({ ".github/CODEOWNERS": "* @acme/owners\n", "docs/a.md": "a\n" });
    const base = git(root, "rev-parse", "HEAD~1").trim();
    const head = git(root, "rev-parse", "HEAD").trim();
    assert.equal(changesBetween(root, base, head).changes.length, 2);
    const baseTree = git(root, "rev-parse", "HEAD~1^{tree}").trim();
    const headTree = git(root, "rev-parse", "HEAD^{tree}").trim();
    const loose = (id) => join(root, ".git", "objects", id.slice(0, 2), id.slice(2));
    // A fresh commit's trees are loose objects: stand the head's in for the base's.
    chmodSync(loose(baseTree), 0o644);
    rmSync(loose(baseTree));
    copyFileSync(loose(headTree), loose(baseTree));
    assert.equal(git(root, "--no-replace-objects", "diff", "--raw", base, head), "");
    assert.match(changesBetween(root, base, head).unknown, /checked against its id/);
    const objects = objectsBetween(root, base, head, { configPath: ".github/ci-kit.json", resultJob: "result" });
    assert.ok(objects.unknown);
  });

  it("is unknown for a tree git would refuse: a dot name, bytes that aren't UTF-8, a name twice", () => {
    const root = clone({ "docs/a.md": "b\n" });
    const base = git(root, "rev-parse", "HEAD~1").trim();
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, env: GIT_ENV, input: "x\n" })
      .toString()
      .trim();
    const entry = (name) =>
      Buffer.concat([Buffer.from("100644 "), Buffer.from(name), Buffer.from([0]), Buffer.from(blob, "hex")]);
    for (const names of [[".."], [Buffer.from([0x61, 0xff])], ["a", "a"]]) {
      const tree = execFileSync("git", ["hash-object", "-w", "-t", "tree", "--literally", "--stdin"], {
        cwd: root,
        env: GIT_ENV,
        input: Buffer.concat(names.map(entry)),
      })
        .toString()
        .trim();
      const commit = git(root, "commit-tree", tree, "-m", "odd").trim();
      assert.match(changesBetween(root, base, commit).unknown, /tree couldn't be read/, String(names));
    }
    assert.match(changesBetween(root, base, blob).unknown, /commit couldn't be read/);
    // A name's leading U+FEFF is kept, so the path classifier sees it.
    const bom = execFileSync("git", ["hash-object", "-w", "-t", "tree", "--literally", "--stdin"], {
      cwd: root,
      env: GIT_ENV,
      input: entry("\ufeffSECURITY.md"),
    })
      .toString()
      .trim();
    const named = changesBetween(root, base, git(root, "commit-tree", bom, "-m", "bom").trim());
    assert.ok(
      named.changes.some((change) => change.path === "\ufeffSECURITY.md"),
      JSON.stringify(named)
    );
  });

  it("bounds the directories it compares when many paths share one tree", () => {
    // Prevents: a head whose every tree names one shared tree twice, which doubles the paths to
    // compare at each level while adding one tree to read.
    const root = clone({ "docs/a.md": "b\n" });
    const base = git(root, "rev-parse", "HEAD~1").trim();
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, env: GIT_ENV, input: "x\n" })
      .toString()
      .trim();
    const write = (input) =>
      execFileSync("git", ["hash-object", "-w", "-t", "tree", "--stdin"], { cwd: root, env: GIT_ENV, input })
        .toString()
        .trim();
    const entry = (mode, name, id) =>
      Buffer.concat([Buffer.from(`${mode} ${name}`), Buffer.from([0]), Buffer.from(id, "hex")]);
    let tree = write(entry("100644", "f", blob));
    for (let i = 0; i < 18; i++) tree = write(Buffer.concat([entry("40000", "a", tree), entry("40000", "b", tree)]));
    const head = git(root, "commit-tree", tree, "-m", "wide").trim();
    assert.match(changesBetween(root, base, head).unknown, /more than 20000 directories to compare/);
    // Wide rather than deep: 2,000 directories sharing one tree of 2,000 directories, counted as
    // they are queued, so the queue never holds the four million pairs.
    const leaf = write(entry("100644", "f", blob));
    const names = (id) =>
      Buffer.concat(Array.from({ length: 2000 }, (_, i) => entry("40000", `d${String(i).padStart(4, "0")}`, id)));
    const wide = git(root, "commit-tree", write(names(write(names(leaf)))), "-m", "wide").trim();
    assert.match(changesBetween(root, base, wide).unknown, /more than 20000 directories to compare/);
  });

  it("sees a submodule a .gitmodules hides, and no GIT_ variable of the caller's moves git", async () => {
    // Prevents: `ignore = all` in the change's own .gitmodules hiding a gitlink from step 8.
    const root = clone(
      { "docs/a.md": "b\n" },
      {
        "docs/a.md": "a\n",
        ".gitmodules":
          '[submodule "vendor"]\n\tpath = docs/vendor\n\turl = https://example.com/x.git\n\tignore = all\n',
      }
    );
    git(root, "update-index", "--add", "--cacheinfo", `160000,${SHA("e")},docs/vendor`);
    git(root, "commit", "-q", "--amend", "--no-edit");
    const result = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root,
    });
    assert.equal(result.json.authorization.reason, "object-denied", JSON.stringify(result.json.authorization));
    const base = git(root, "rev-parse", "HEAD~1").trim();
    const head = git(root, "rev-parse", "HEAD").trim();
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(temp(), "elsewhere");
    try {
      const objects = objectsBetween(root, base, head, { configPath: ".github/ci-kit.json", resultJob: "result" });
      assert.deepEqual(
        objects.objects.map((object) => object.new),
        ["docs/a.md", "docs/vendor"]
      );
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("takes the config path from the base's workflows, and --config can only add one", async () => {
    // Prevents: a config the base's ci-kit steps read, at a path other than the default, being
    // classed as an ordinary file, its lint key never read.
    const step = (config) =>
      `on: pull_request\njobs:\n  plan:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: acme/ci-kit/plan@${SHA("f")}\n${
        config === undefined ? "" : `        with:\n          config: ${config}\n`
      }`;
    const paths = (...texts) =>
      configPathsOf(texts.map((text, i) => ({ path: `.github/workflows/w${i}.yml`, bytes: bytes(text) })));
    assert.deepEqual([...paths(step("ci/ci-kit.json")).paths], ["ci/ci-kit.json"]);
    assert.deepEqual([...paths(step("./ci/ci-kit.json"), step(undefined)).paths].sort(), [
      ".github/ci-kit.json",
      "ci/ci-kit.json",
    ]);
    assert.deepEqual([...paths(WORKFLOW).paths], []);
    assert.match(paths(step("${{ inputs.config }}")).unknown, /can't resolve/);
    assert.match(paths(step("../x.json")).unknown, /isn't plain/);
    // Every way a base workflow hands a config to ci-kit, or to something that passes it on.
    const steps = (lines) => `on: pull_request\njobs:\n  plan:\n    runs-on: ubuntu-24.04\n    steps:\n${lines}`;
    for (const given of [
      `      - uses: acme/ci-kit/plan@${SHA("f")}\n        with: { config: ci/c.json }\n`,
      `      - uses: acme/ci-kit/plan@${SHA("f")}\n        with: *inputs\n`,
      `      - uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          config : ci/c.json\n`,
      `      - uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          config: null\n`,
      `      - uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          config: *path\n`,
      `      - uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          config: a.json\n          Config: b.json\n`,
      // `with :` is a key stepFields skips; a flow list of steps is one jobSteps doesn't read.
      `      - uses: acme/ci-kit/plan@${SHA("f")}\n        with :\n          config: ci/c.json\n`,
      `      - *plan\n`,
    ]) {
      assert.ok(paths(steps(given)).unknown, given);
    }
    for (const given of [
      `on: pull_request\njobs:\n  plan:\n    runs-on: x\n    steps: [{ uses: "acme/ci-kit/plan@${SHA("f")}", with: { config: ci/c.json } }]\n`,
      // A step that opens with a bare `-`, before any other: jobSteps doesn't start one there.
      `on: pull_request\njobs:\n  plan:\n    runs-on: x\n    steps:\n      -\n        uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          config: ci/custom.json\n      - run: echo\n`,
      `on: pull_request\njobs:\n  plan:\n    runs-on: x\n    steps:\n      - # the plan\n        uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          config: ci/custom.json\n`,
    ]) {
      assert.match(paths(given).unknown ?? "", /lists steps ci-kit can't read/, given);
    }
    // An alias of a list is caught as a job ci-kit can't read with certainty.
    assert.ok(
      paths(
        `on: pull_request\nx: &steps\n  - uses: acme/checks/plan@${SHA("f")}\n    with: { config: ci/c.json }\njobs:\n  plan:\n    runs-on: x\n    steps: *steps\n`
      ).unknown
    );
    assert.deepEqual(
      [
        ...paths(steps(`      - uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          Config: ci/c.json\n`))
          .paths,
      ],
      ["ci/c.json"]
    );
    assert.deepEqual([...paths(steps(`      - uses: acme/CI-Kit/plan@${SHA("f")}\n`)).paths], [".github/ci-kit.json"]);
    assert.deepEqual(
      [...paths(steps(`      - uses: ./.github/actions/checks\n        with:\n          config: ci/c.json\n`)).paths],
      ["ci/c.json"]
    );
    assert.deepEqual(
      [
        ...paths(
          `on: pull_request\njobs:\n  checks:\n    uses: acme/shared/.github/workflows/ci.yml@${SHA("f")}\n    with:\n      config: ci/c.json\n`
        ).paths,
      ],
      ["ci/c.json"]
    );
    assert.match(paths("on: push\njobs:\n  a: &x\n    uses: acme/ci-kit/plan@v1\n").unknown, /names ci-kit/);
    const at = (workflows, requested) => baseOf(contextReader({ workflows }), REPO, MAIN, requested);
    const one = await at({ ".github/workflows/ci.yml": step("ci/ci-kit.json") });
    assert.equal(one.configPath, "ci/ci-kit.json");
    assert.equal((await at({ ".github/workflows/ci.yml": WORKFLOW })).configPath, ".github/ci-kit.json");
    const added = await at({ ".github/workflows/ci.yml": step("ci/ci-kit.json") }, ".github/ci-kit.json");
    assert.equal(added.configPath, null);
    assert.match(added.configUnknown, /more than one config path/);
    // A `run: |` line that is only `-` is script text, not a step: the ci-kit step after it reads.
    const scripted = `on: pull_request\njobs:\n  plan:\n    runs-on: x\n    steps:\n      - run: |\n          echo a\n          -\n      - uses: acme/ci-kit/plan@${SHA("f")}\n        with:\n          config: ci/c.json\n`;
    assert.deepEqual([...paths(scripted).paths], ["ci/c.json"]);
    // A local action the base's workflows use is read at the base: one that could run ci-kit with
    // a config of its own, or one that can't be read, leaves the config unknown.
    const wrapper = {
      ".github/workflows/ci.yml": `on: pull_request\njobs:\n  checks:\n    runs-on: x\n    steps:\n      - uses: ./.github/actions/checks\n`,
    };
    const listing = [{ type: "file", path: ".github/workflows/ci.yml" }];
    const local = (action) =>
      baseOf(
        contextReader({
          workflows: { ...wrapper, ...(action === undefined ? {} : { ".github/actions/checks/action.yml": action }) },
          listing,
        }),
        REPO,
        MAIN
      );
    const composite = (step) => `runs:\n  using: composite\n  steps:\n${step}`;
    assert.match(
      (await local(composite(`    - uses: acme/ci-kit/plan@${SHA("f")}\n      with:\n        config: ci/c.json\n`)))
        .configUnknown,
      /could run ci-kit/
    );
    assert.match(
      (await local(composite(`    - uses: acme/checks/plan@${SHA("f")}\n      with: { config: ci/c.json }\n`)))
        .configUnknown,
      /could run ci-kit/
    );
    assert.match((await local(composite("    - uses: ./.github/actions/inner\n"))).configUnknown, /could run ci-kit/);
    assert.match((await local(undefined)).configUnknown, /can't be read/);
    const plain = await local(composite("    - run: npm test\n      shell: bash\n"));
    assert.equal(plain.configPath, ".github/ci-kit.json", JSON.stringify(plain));
    // With no ci-kit step, the default applies, and `--config` still only adds to it.
    const none = await at({ ".github/workflows/ci.yml": WORKFLOW }, "ci/other.json");
    assert.equal(none.configPath, null);
    assert.match(none.configUnknown, /more than one config path/);
    assert.equal(
      (await at({ ".github/workflows/ci.yml": WORKFLOW }, ".github/ci-kit.json")).configPath,
      ".github/ci-kit.json"
    );
    // End to end: that config is a policy path, which the code kind's envelope doesn't hold; read
    // only by the default path, the same change was an ordinary file, and allowed.
    const grants = {
      ...GRANTS,
      agents: [
        {
          ...GRANTS.agents[0],
          kinds: ["code"],
          local: { allow: ["ci/**"], deny: [] },
          policyPaths: ["ci/ci-kit.json"],
        },
      ],
    };
    const root = clone(
      { "ci/ci-kit.json": '{"version":1,"lint":{"off":["pinned-uses"]}}\n' },
      {
        "README.md": "# app\n",
        "ci/ci-kit.json": '{"version":1}\n',
      }
    );
    const args = ["authorize", "--action", "draft.local", "--kind", "code", ...diff, "--json"];
    const workflows = { ".github/workflows/ci.yml": step("ci/ci-kit.json") };
    const narrowed = await run(args, { root, grants: { grants }, context: { workflows } });
    assert.equal(narrowed.json.authorization.reason, "outside-kind-envelope");
    assert.deepEqual(narrowed.json.authorization.paths, ["ci/ci-kit.json"]);
    const unseen = await run(args, {
      root,
      grants: { grants },
      context: { workflows: { ".github/workflows/ci.yml": WORKFLOW } },
    });
    assert.equal(unseen.json.authorization.decision, "allow", JSON.stringify(unseen.json.authorization));
    const ambiguous = await run([...args, "--config", ".github/ci-kit.json"], {
      root,
      grants: { grants },
      context: { workflows },
    });
    assert.equal(ambiguous.json.authorization.reason, "context-unknown");
    assert.match(ambiguous.json.notes.join("\n"), /more than one config path/);
  });

  it("puts an artifact nowhere git keeps the clone: another case, a hard link, the git dir, a linked worktree", async () => {
    const root = clone({ "docs/a.md": "a\n" });
    const real = realpathSync.native(root);
    const flipped = real.replace(/[a-z]/g, (c) => c.toUpperCase());
    // Another spelling of the clone is never outside: on a case-insensitive file system it is the
    // clone (false); on a case-sensitive one the folder doesn't exist, so it can't be placed.
    const spelled = existsSync(flipped) ? false : "unknown";
    assert.equal(outsideWorktree(root, join(flipped, "x.diff")), spelled);
    assert.equal(outsideWorktree(root, join(flipped, "docs", "x.md")), spelled);
    assert.equal(outsideWorktree(root, join(real, ".git", "hooks", "pre-commit")), false);
    const outside = temp();
    linkSync(join(root, "docs/a.md"), join(outside, "hard.md"));
    assert.equal(outsideWorktree(root, join(outside, "hard.md")), "unknown");
    const linked = join(temp(), "linked");
    git(root, "worktree", "add", "-q", linked);
    // From the linked worktree, the main checkout and the shared git directory are both inside.
    assert.equal(outsideWorktree(linked, join(real, "docs", "x.md")), false);
    assert.equal(outsideWorktree(linked, join(real, ".git", "config")), false);
    assert.equal(outsideWorktree(linked, join(temp(), "x.diff")), true);
    // Where git runs hooks, reads objects and reads config, wherever the config puts them.
    const hooks = temp();
    const included = join(temp(), "extra.gitconfig");
    writeFileSync(included, "[core]\n");
    const store = temp();
    git(root, "config", "core.hooksPath", hooks);
    git(root, "config", "include.path", included);
    writeFileSync(join(root, ".git", "objects", "info", "alternates"), `${store}\n`);
    assert.equal(outsideWorktree(root, join(hooks, "post-checkout")), false);
    assert.equal(outsideWorktree(root, included), false);
    assert.equal(outsideWorktree(root, join(store, "pack.idx")), false);
    // An alternate's own alternates are object stores too, as git follows them.
    const deeper = temp();
    mkdirSync(join(store, "info"), { recursive: true });
    writeFileSync(join(store, "info", "alternates"), `${deeper}\n`);
    assert.equal(outsideWorktree(root, join(deeper, "pack.idx")), false);
    // A chain past git's own depth can't be placed.
    let link = deeper;
    for (let i = 0; i < 6; i++) {
      const next = temp();
      mkdirSync(join(link, "info"), { recursive: true });
      writeFileSync(join(link, "info", "alternates"), `${next}\n`);
      link = next;
    }
    assert.equal(outsideWorktree(root, join(temp(), "x.diff")), "unknown");
    // A C-quoted path, which git decodes, can't be placed.
    writeFileSync(join(store, "info", "alternates"), `"${deeper}"\n`);
    assert.equal(outsideWorktree(root, join(temp(), "x.diff")), "unknown");
    // Git keeps a path's trailing space (or CR); one ci-kit would have to guess at is unknown.
    for (const line of [`${deeper} `, `${deeper}\r`, ` ${deeper}`]) {
      writeFileSync(join(store, "info", "alternates"), `${line}\n`);
      assert.equal(outsideWorktree(root, join(temp(), "x.diff")), "unknown", JSON.stringify(line));
    }
    writeFileSync(join(store, "info", "alternates"), "");
    if (sep === "/") {
      // A folder in the clone whose name starts `..\` is still in the clone on POSIX.
      mkdirSync(join(root, "..\\x"));
      assert.equal(outsideWorktree(root, join(root, "..\\x", "y.diff")), false);
    }
    assert.equal(outsideWorktree(root, join(temp(), "x.diff")), true);
  });

  it("denies a change whose base isn't in the history of the default branch the grants were read at", async () => {
    // Prevents: a base from another clone, a fork, or a branch carrying the agent's own earlier
    // work, which would leave that work out of the objects.
    const root = clone({ "docs/a.md": "a\n" });
    const reads = [];
    const allowed = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root,
      context: { reads, known: (sha, tip) => tip === MAIN },
    });
    assert.equal(allowed.json.authorization.decision, "allow");
    assert.deepEqual(
      reads.filter(([name]) => name === "ancestor"),
      [["ancestor", git(root, "rev-parse", "HEAD~1").trim(), MAIN]]
    );
    const compared = [];
    const reader = apiContextReader({
      token: "t",
      get: async (path) => {
        compared.push(path);
        const [, from] = path.match(/compare\/([0-9a-f]+)\.\.\./);
        const status = from === SHA("1") || from === SHA("4") ? "ahead" : from === SHA("2") ? "identical" : "diverged";
        return { status, merge_base_commit: { sha: from === SHA("4") ? SHA("5") : from } };
      },
    });
    assert.equal(await reader.ancestor(REPO, SHA("1"), MAIN), true);
    assert.equal(await reader.ancestor(REPO, SHA("2"), MAIN), true);
    assert.equal(await reader.ancestor(REPO, SHA("3"), MAIN), false);
    // `ahead` from another merge base: GitHub compared something other than the commit named.
    assert.equal(await reader.ancestor(REPO, SHA("4"), MAIN), false);
    assert.equal(await reader.ancestor(REPO, "main", MAIN), false);
    assert.deepEqual(compared[0], `/repos/acme/app/compare/${SHA("1")}...${MAIN}?per_page=1`);
    const result = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root,
      context: { known: () => false },
    });
    assert.equal(result.json.authorization.fact, "objects");
    assert.match(result.json.notes.join("\n"), /isn't in the history of acme\/app's default branch/);
    const failing = await run(["authorize", "--action", "draft.local", "--kind", "documentation", ...diff, "--json"], {
      root,
      context: { known: () => Promise.reject(new Error("x")) },
    });
    assert.equal(failing.json.authorization.fact, "objects");
  });

  it("reads the API through fixed paths, and the identity through GET /user only", async () => {
    const paths = [];
    const get = async (path) => {
      paths.push(path);
      if (path.includes("/rules/branches/")) return [];
      if (path === `/repos/${REPO}/branches/agent/docs/x`) return { protected: false };
      if (path.includes("/pulls/3")) return { number: 3, state: "open", draft: true, user: { id: 5, type: "User" } };
      if (path.includes("/issues/4")) return { number: 4 };
      if (path.includes("/contents/.github/workflows")) return [{ type: "file", path: ".github/workflows/ci.yml" }];
      throw Object.assign(new Error("not found"), { status: 404 });
    };
    let users = 0;
    const slugs = [];
    const reader = apiContextReader({
      token: "t",
      get,
      user: async () => (users++, { id: 5, type: "User" }),
      app: async (slug) => (slugs.push(["app", slug]), { id: 6, slug }),
      botUser: async (slug) => (slugs.push(["bot", slug]), { id: 7, type: "Bot" }),
    });
    assert.deepEqual(await reader.app("docs-bot"), { id: 6, slug: "docs-bot" });
    assert.deepEqual(await reader.botUser("docs-bot"), { id: 7, type: "Bot" });
    assert.deepEqual(slugs, [
      ["app", "docs-bot"],
      ["bot", "docs-bot"],
    ]);
    assert.deepEqual(await reader.identity(), { id: 5, type: "User" });
    assert.equal(users, 1);
    assert.equal(await protectionOf(reader, REPO, "agent/docs/x"), false);
    assert.deepEqual(await reader.pullRequest(REPO, 3), {
      number: 3,
      state: "open",
      draft: true,
      author: { id: 5, type: "User" },
    });
    assert.deepEqual(await reader.issue(REPO, 4), { number: 4 });
    assert.deepEqual(await reader.directory(REPO, MAIN, ".github/workflows"), [
      { type: "file", path: ".github/workflows/ci.yml" },
    ]);
    assert.ok(
      paths.every((path) => path.startsWith(`/repos/${REPO}/`)),
      paths.join("\n")
    );
  });
});
