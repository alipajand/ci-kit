// `ci-kit agent publish` (R16, #29; src/agent/publish.mjs): every check opening a draft's pull
// request would need (the contract, the draft, a clean tree on the contract's branch, a base that
// is still the remote tip, R15's grant for branch.push-draft and pr.open-draft, the scope), each
// reported, and then a refusal: remote publication is disabled in this release. It makes no
// network write, whatever the checks find, and never exits 0.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAgent } from "../src/agent/command.mjs";
import { gitBlobId, loadGrants } from "../src/agent/grants.mjs";
import { planContribution } from "../src/agent/plan-command.mjs";
import { PUBLISH_CHECKS, REMOTE_DISABLED } from "../src/agent/publish.mjs";
import { EXIT } from "../src/cli.mjs";
import {
  BRANCH,
  GIT_ENV,
  GRANTS,
  REPO,
  USER_ID,
  WORKFLOW,
  commit,
  git,
  grantsReader,
} from "./agent-history-fixtures.mjs";
import { assertContract, capture, gitRepository } from "./cli-helpers.mjs";

const temp = () => mkdtempSync(join(tmpdir(), "ci-kit-publish-"));

const CONFIG = JSON.stringify({
  workflow: ".github/workflows/ci.yml",
  jobs: { docs: { paths: ["docs/**"] }, test: { paths: ["src/**"] } },
});

// The shared grants, with draft.local and a local scope: every action a contribution needs.
const PUBLISH_GRANTS = {
  ...GRANTS,
  agents: [
    {
      ...GRANTS.agents[0],
      capabilities: [...GRANTS.agents[0].capabilities, "draft.local"],
      local: { allow: ["docs/**"] },
    },
  ],
};
const TASK = { issue: 29, kind: "documentation", scope: ["docs/**"], branch: BRANCH };

/** The clone: main's base commit, and the agent's branch with one commit inside docs/. */
function clone() {
  const root = gitRepository({
    "README.md": "# app\n",
    "docs/guide.md": "# Guide\n",
    "src/app.js": "export {};\n",
    ".github/workflows/ci.yml": WORKFLOW,
    ".github/ci-kit.json": CONFIG,
    ".github/CODEOWNERS": "docs/ @acme/docs\n",
  });
  const base = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-qc", BRANCH);
  const head = commit(root, { "docs/guide.md": "# Guide\n\nOne.\n" }, "docs");
  return { root, base, head };
}

/** The context reads, served from the clone at the asked commit; every call is recorded. */
function contextReader(r, calls, { identity = { id: USER_ID, type: "User" } } = {}) {
  const show = (sha, path) => {
    try {
      return execFileSync("git", ["show", `${sha}:${path}`], { cwd: r.root, env: GIT_ENV });
    } catch {
      return null;
    }
  };
  return recorded(calls, "context", {
    async identity() {
      return identity;
    },
    async branch(repo, name) {
      return { exists: true, protected: name === "main" };
    },
    async branchRules() {
      return { items: [], complete: true };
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
  });
}

/** `reader`, with each method call's name appended to `calls`, and an unknown method an error. */
const recorded = (calls, name, reader) =>
  new Proxy(reader, {
    get(target, key) {
      if (typeof key !== "string" || key === "then") return undefined;
      if (!Object.hasOwn(target, key)) throw new Error(`the test reader has no ${name}.${key}`);
      return (...args) => {
        calls.push(`${name}.${key}`);
        return target[key](...args);
      };
    },
  });

/** The reads, from the clone and fixed grants at `tip`. */
function readersOf(r, { grants = PUBLISH_GRANTS, tip = r.base, fileError = null, identity, calls = [] } = {}) {
  return {
    calls,
    grants: recorded(calls, "grants", grantsReader({ base: tip, grants, fileError })),
    context: contextReader(r, calls, identity ? { identity } : {}),
  };
}

/** The contract `agent plan` accepts for the task at the base, written to a file: its path and value. */
async function contractFor(r, task = TASK) {
  // `agent plan` reads the clone at the base, as a checkout of the default branch would be.
  const readers = readersOf(r);
  const { exit, document } = await planContribution({
    repository: REPO,
    task,
    root: r.root,
    env: {},
    readers: { grants: readers.grants, context: readers.context, activity: {} },
    loadGrants,
  });
  assert.equal(exit, 0, document.problems.join("; "));
  const path = join(temp(), "contract.json");
  writeFileSync(path, `${JSON.stringify(document.contract, null, 2)}\n`);
  return { path, contract: document.contract };
}

/** `ci-kit agent draft` of the contract at `path`: the draft directory. */
async function draftOf(path) {
  const dir = join(temp(), "drafts");
  const result = await capture(runAgent, { argv: ["draft", "--contract", path, "--out", dir] });
  assert.equal(result.code, EXIT.ok, result.out);
  return dir;
}

/** `ci-kit agent publish`, with fetch replaced by a recorder that refuses every request. */
async function publish(r, { path, dir, readers = readersOf(r), json = true, extra = [] }) {
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? "GET" });
    throw new Error("no network in this test");
  };
  try {
    const result = await capture(runAgent, {
      argv: [
        "publish",
        "--contract",
        path,
        "--draft",
        dir,
        "--repository",
        REPO,
        "--root",
        r.root,
        ...(json ? ["--json"] : []),
        ...extra,
      ],
      env: {},
      reader: readers.context,
      grantsReader: readers.grants,
    });
    return { ...result, requests, calls: readers.calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const statuses = (document) => Object.fromEntries(document.checks.map((item) => [item.check, item.status]));
const reasonsOf = (document, name) => document.checks.find((item) => item.check === name).reasons.join("; ");

/** Everything a write could change in the clone: its refs, HEAD and status. */
const state = (root) => ({
  refs: git(root, "for-each-ref", "--format=%(refname) %(objectname)"),
  head: git(root, "rev-parse", "HEAD"),
  status: git(root, "status", "--porcelain=v1", "--untracked-files=all"),
});

describe("ci-kit agent publish", () => {
  it("with everything in order, still refuses: remote publication is disabled, and nothing is written", async () => {
    const r = clone();
    const { path, contract } = await contractFor(r);
    const dir = await draftOf(path);
    const before = state(r.root);
    const draftBefore = readFileSync(join(dir, "pull-request.md"), "utf8");
    const result = await publish(r, { path, dir });
    assert.equal(result.code, EXIT.findings);
    assertContract("agent-publish", result.json);
    const document = result.json;
    assert.equal(document.ok, false);
    assert.equal(document.published, false);
    assert.equal(document.remote, "disabled");
    assert.deepEqual(
      document.checks.map((item) => item.check),
      PUBLISH_CHECKS
    );
    assert.deepEqual(statuses(document), {
      contract: "pass",
      draft: "pass",
      tree: "pass",
      base: "pass",
      grant: "pass",
      scope: "pass",
      remote: "fail",
    });
    assert.deepEqual(document.problems, [`remote: ${REMOTE_DISABLED}`]);
    assert.deepEqual(
      document.authorizations.map((item) => [item.action, item.decision]),
      [
        ["branch.push-draft", "allow"],
        ["pr.open-draft", "allow"],
      ]
    );
    assert.deepEqual(document.contract, {
      digest: contract.digest,
      kind: "documentation",
      repository: REPO,
      base: contract.base,
      branch: BRANCH,
    });
    assert.equal(document.head, r.head);
    // No network at all: every read came from the injected readers, and each was a read.
    assert.deepEqual(result.requests, []);
    const READS = new Set([
      "grants.repository",
      "grants.branchTip",
      "grants.file",
      "context.identity",
      "context.branch",
      "context.branchRules",
      "context.directory",
      "context.file",
    ]);
    assert.ok(result.calls.length > 0);
    for (const call of result.calls) assert.ok(READS.has(call), call);
    // Nothing changed in the clone or the draft.
    assert.deepEqual(state(r.root), before);
    assert.equal(readFileSync(join(dir, "pull-request.md"), "utf8"), draftBefore);

    const text = await publish(r, { path, dir, json: false });
    assert.equal(text.code, EXIT.findings);
    assert.match(text.out, /^publish: refused, nothing was pushed or opened\n {2}contract: pass\n/);
    assert.match(text.out, /\n {2}remote: fail: remote publication is disabled in this release/);
  });

  it("refuses without a grant: no grants file, a grant lacking pr.open-draft, or another identity", async () => {
    const r = clone();
    const { path } = await contractFor(r);
    const dir = await draftOf(path);

    const none = await publish(r, { path, dir, readers: readersOf(r, { grants: null }) });
    assert.equal(none.code, EXIT.findings);
    assertContract("agent-publish", none.json);
    assert.equal(statuses(none.json).grant, "fail");
    assert.match(reasonsOf(none.json, "grant"), /there is no grants file, so nothing is granted/);
    assert.deepEqual(none.json.authorizations, []);

    const narrow = structuredClone(PUBLISH_GRANTS);
    narrow.agents[0].capabilities = narrow.agents[0].capabilities.filter((name) => name !== "pr.open-draft");
    const lacking = await publish(r, { path, dir, readers: readersOf(r, { grants: narrow }) });
    assert.equal(lacking.code, EXIT.findings);
    assert.equal(statuses(lacking.json).grant, "fail");
    assert.match(reasonsOf(lacking.json, "grant"), /pr\.open-draft is denied/);
    assert.deepEqual(
      lacking.json.authorizations.map((item) => [item.action, item.decision]),
      [
        ["branch.push-draft", "allow"],
        ["pr.open-draft", "deny"],
      ]
    );
    // The grants changed since the contract: that is stale too.
    assert.match(reasonsOf(lacking.json, "base"), /stale: the grants changed since the contract/);

    const other = await publish(r, { path, dir, readers: readersOf(r, { identity: { id: 99, type: "User" } }) });
    assert.match(reasonsOf(other.json, "grant"), /the token's identity isn't the contract's/);
    const anonymous = await publish(r, { path, dir, readers: readersOf(r, { identity: { id: 5, type: "Bot" } }) });
    assert.equal(statuses(anonymous.json).grant, "unknown");
    assert.match(reasonsOf(anonymous.json, "grant"), /the identity is unknown/);
  });

  it("refuses with an unreadable grants file (exit 4) or an invalid one (exit 3)", async () => {
    const r = clone();
    const { path } = await contractFor(r);
    const dir = await draftOf(path);
    const unreadable = await publish(r, {
      path,
      dir,
      readers: readersOf(r, { fileError: Object.assign(new Error("server error"), { status: 500 }) }),
    });
    assert.equal(unreadable.code, EXIT.environment);
    assertContract("agent-publish", unreadable.json);
    assert.equal(statuses(unreadable.json).grant, "unknown");
    assert.match(reasonsOf(unreadable.json, "grant"), /the grants are unreadable/);
    assert.equal(statuses(unreadable.json).base, "unknown");
    assert.equal(statuses(unreadable.json).remote, "fail");

    const invalid = await publish(r, { path, dir, readers: readersOf(r, { grants: { version: 1, agents: "all" } }) });
    assert.equal(invalid.code, EXIT.config);
    assert.equal(statuses(invalid.json).grant, "fail");
    assert.match(reasonsOf(invalid.json, "grant"), /the grants are invalid/);
  });

  it("refuses a stale base: the base branch moved past the contract's base", async () => {
    const r = clone();
    const { path } = await contractFor(r);
    const dir = await draftOf(path);
    git(r.root, "switch", "-q", "main");
    const moved = commit(r.root, { "README.md": "# app\n\nMoved.\n" }, "advance");
    git(r.root, "switch", "-q", BRANCH);
    const stale = await publish(r, { path, dir, readers: readersOf(r, { tip: moved }) });
    assert.equal(stale.code, EXIT.findings);
    assert.equal(statuses(stale.json).base, "fail");
    assert.match(reasonsOf(stale.json, "base"), /stale: the base branch has moved past the contract's base/);
    // A local ref naming the old base doesn't count: the tip is read through the API.
    git(r.root, "branch", "-f", "main", r.base);
    const local = await publish(r, { path, dir, readers: readersOf(r, { tip: moved }) });
    assert.equal(statuses(local.json).base, "fail");

    const failing = readersOf(r);
    failing.grants = new Proxy(failing.grants, {
      get: (target, key) =>
        key === "branchTip"
          ? async () => {
              throw Object.assign(new Error("x"), { status: 502 });
            }
          : target[key],
    });
    const unknown = await publish(r, { path, dir, readers: failing });
    assert.equal(statuses(unknown.json).base, "unknown");
    assert.match(reasonsOf(unknown.json, "base"), /tip can't be read \(502\)/);
  });

  it("refuses a dirty tree, another branch, no change, and a change outside task.scope", async () => {
    const r = clone();
    const { path } = await contractFor(r);
    const dir = await draftOf(path);

    writeFileSync(join(r.root, "docs/untracked.md"), "# Not committed\n");
    const dirty = await publish(r, { path, dir });
    assert.equal(dirty.code, EXIT.findings);
    assert.equal(statuses(dirty.json).tree, "fail");
    assert.match(reasonsOf(dirty.json, "tree"), /the working tree isn't clean: 1 staged, changed or untracked path/);
    writeFileSync(join(r.root, "docs/guide.md"), "# Changed, not committed\n");
    assert.match(reasonsOf((await publish(r, { path, dir })).json, "tree"), /2 staged, changed or untracked path/);
    git(r.root, "checkout", "-q", "--", "docs/guide.md");
    git(r.root, "clean", "-qfd");

    git(r.root, "switch", "-q", "main");
    const main = await publish(r, { path, dir });
    assert.match(reasonsOf(main.json, "tree"), /isn't on the contract's branch/);
    assert.match(reasonsOf(main.json, "tree"), /HEAD is the contract's base: there is no change to publish/);
    git(r.root, "switch", "-q", BRANCH);

    commit(r.root, { "src/app.js": "export const x = 1;\n" }, "outside");
    const outside = await publish(r, { path, dir });
    assert.equal(statuses(outside.json).scope, "fail");
    assert.match(reasonsOf(outside.json, "scope"), /paths outside task\.scope: src\/app\.js/);
    assert.equal(statuses(outside.json).grant, "fail");
  });

  it("refuses a missing or mismatched draft, and a contract that was edited or opens no pull request", async () => {
    const r = clone();
    const { path, contract } = await contractFor(r);
    const empty = temp();
    const missing = await publish(r, { path, dir: empty });
    assert.equal(statuses(missing.json).draft, "fail");
    assert.match(reasonsOf(missing.json, "draft"), /has no pull-request\.md: run ci-kit agent draft first/);

    const dir = await draftOf(path);
    const body = readFileSync(join(dir, "pull-request.md"), "utf8");
    writeFileSync(
      join(dir, "pull-request.md"),
      body
        .replace(contract.digest, `sha256:${"0".repeat(64)}`)
        .replace("ci-kit-kind: documentation", "ci-kit-kind: code")
    );
    const other = await publish(r, { path, dir });
    assert.match(reasonsOf(other.json, "draft"), /doesn't name this contract's digest/);
    assert.match(reasonsOf(other.json, "draft"), /doesn't declare the contract's kind/);

    const edited = structuredClone(contract);
    edited.task.scope = ["**/*.md"];
    const editedPath = join(temp(), "contract.json");
    writeFileSync(editedPath, JSON.stringify(edited));
    const refused = await publish(r, { path: editedPath, dir });
    assert.equal(refused.code, EXIT.findings);
    assertContract("agent-publish", refused.json);
    assert.equal(refused.json.contract, null);
    assert.equal(statuses(refused.json).contract, "fail");
    assert.match(reasonsOf(refused.json, "contract"), /digest isn't the digest of its fields/);
    assert.equal(statuses(refused.json).scope, "fail");

    // No branch: the work never leaves the machine, so there is no pull request to open.
    const local = await contractFor(r, { ...TASK, branch: undefined });
    const localDir = await draftOf(local.path);
    const unbranched = await publish(r, { path: local.path, dir: localDir });
    assert.match(reasonsOf(unbranched.json, "contract"), /plans no branch/);

    const elsewhere = await publish(r, { path, dir, extra: ["--repository", "acme/other"] });
    assert.equal(elsewhere.code, EXIT.usage);
    assert.match(elsewhere.err, /--repository given twice/);
  });

  it("takes strict arguments", async () => {
    const run = (argv, env = {}) => capture(runAgent, { argv: ["publish", ...argv], env });
    assert.equal((await run(["--contract", "c.json", "--draft", "d"])).code, EXIT.usage);
    assert.match((await run(["--draft", "d"], { GITHUB_REPOSITORY: REPO })).err, /needs --contract/);
    assert.match((await run(["--contract", "c.json"], { GITHUB_REPOSITORY: REPO })).err, /needs --draft/);
    const force = await run(["--contract", "c.json", "--draft", "d", "--force"], { GITHUB_REPOSITORY: REPO });
    assert.equal(force.code, EXIT.usage);
    const absent = await run(["--contract", join(temp(), "absent.json"), "--draft", "d"], { GITHUB_REPOSITORY: REPO });
    assert.equal(absent.code, EXIT.environment);
  });
});

describe("the draft and publish modules can't write remotely", () => {
  it("import no API writer, call no fetch and run no git that writes", () => {
    for (const file of ["draft.mjs", "publish.mjs", "templates.mjs"]) {
      const source = readFileSync(new URL(`../src/agent/${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(source, /\bapiPost\b|\bapiPatch\b|\bfetch\(|node:https?\b|node:net\b/, file);
      assert.doesNotMatch(source, /child_process|execFile|spawn/, file);
    }
  });
});
