// `ci-kit agent publish` (R16, #29; src/agent/publish.mjs): every check opening a draft's pull
// request would need (the contract, the draft, a clean tree on the contract's branch, a base that
// is still the remote tip, R15's grant for branch.push-draft and pr.open-draft, the scope), each
// reported, and then a refusal: remote publication is disabled in this release. It makes no
// network write, whatever the checks find, and never exits 0.

import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { runAgent } from "../src/agent/command.mjs";
import { buildContribution } from "../src/agent/contribution.mjs";
import { loadGrants } from "../src/agent/grants.mjs";
import { planContribution } from "../src/agent/plan-command.mjs";
import { PUBLISH_CHECKS, REMOTE_DISABLED, publishChecks } from "../src/agent/publish.mjs";
import { EXIT } from "../src/cli.mjs";
import {
  BRANCH,
  GRANTS,
  REPO,
  USER_ID,
  WORKFLOW,
  cloneContextReader,
  commit,
  git,
  grantsReader,
} from "./agent-history-fixtures.mjs";
import { assertContract, capture, gitRepository } from "./cli-helpers.mjs";

const temp = () => mkdtempSync(join(tmpdir(), "ci-kit-publish-"));

const CONFIG = JSON.stringify({
  version: 1,
  workflow: ".github/workflows/ci.yml",
  jobs: { docs: { paths: ["docs/**"] }, test: { paths: ["src/**"] } },
});

// The shared grants, with draft.local and a local scope, and artifact.write for the drafts: every
// action a contribution needs.
const PUBLISH_GRANTS = {
  ...GRANTS,
  agents: [
    {
      ...GRANTS.agents[0],
      capabilities: [...GRANTS.agents[0].capabilities, "draft.local", "artifact.write"],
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
  return recorded(calls, "context", cloneContextReader(r.root, { identity }));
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
function readersOf(
  r,
  { grants = PUBLISH_GRANTS, tip = r.base, fileError = null, identity, calls = [], defaultBranch } = {}
) {
  return {
    calls,
    grants: recorded(calls, "grants", grantsReader({ base: tip, grants, fileError, defaultBranch })),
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

/** `ci-kit agent draft` of the contract at `path`, authorized as the agent: the draft directory. */
async function draftOf(r, path) {
  const cwd = temp();
  const dir = join(cwd, "drafts");
  mkdirSync(dir);
  const readers = readersOf(r);
  const result = await capture(runAgent, {
    argv: ["draft", "--contract", path, "--out", dir, "--root", r.root],
    root: cwd,
    env: { GITHUB_REPOSITORY: REPO },
    reader: readers.context,
    grantsReader: readers.grants,
  });
  assert.equal(result.code, EXIT.ok, result.out);
  return dir;
}

/** `ci-kit agent publish`, with fetch replaced by a recorder that refuses every request. */
async function publish(r, { path, dir, readers = readersOf(r), json = true, extra = [], repository = REPO }) {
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
        repository,
        "--root",
        r.root,
        ...(json ? ["--json"] : []),
        ...extra,
      ],
      // Run from where the draft was written, as agent draft is: the directories above it are
      // trusted as they are, and a symbolic link below them is refused (#137 review).
      root: dirname(dir),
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

/** The checks when everything is in order: each passes, and the remote write is refused. */
const BASELINE = Object.freeze({
  contract: "pass",
  draft: "pass",
  tree: "pass",
  base: "pass",
  grant: "pass",
  scope: "pass",
  remote: "fail",
});

/**
 * `result`'s checks: each one `changed` names (`{ check: [status, pattern] }`) has that status and a
 * reason matching the pattern, and every other check is as in the baseline. Nothing is published,
 * and the remote check refuses with the one reason it always gives.
 */
function changedOnly(result, changed, exit = EXIT.findings) {
  assert.equal(result.code, exit, result.out);
  const document = result.json;
  assertContract("agent-publish", document);
  assert.equal(document.ok, false);
  assert.equal(document.published, false);
  assert.deepEqual(result.requests, []);
  assert.deepEqual(document.checks.find((item) => item.check === "remote").reasons, [REMOTE_DISABLED]);
  const expected = { ...BASELINE };
  for (const [name, [status]] of Object.entries(changed)) expected[name] = status;
  assert.deepEqual(statuses(document), expected);
  for (const [name, [, pattern]] of Object.entries(changed)) assert.match(reasonsOf(document, name), pattern);
}

/** A clone, the contract `agent plan` accepts for the task, and its draft: every check passes. */
async function baseline(task = TASK) {
  const r = clone();
  const { path, contract } = await contractFor(r, task);
  const dir = await draftOf(r, path);
  return { r, path, contract, dir };
}

/** `contract` with `edit` applied and its digest computed again, written to a file: its path and value. */
function resigned(contract, edit) {
  const value = structuredClone(contract);
  edit(value);
  const forged = buildContribution({
    derived: {
      ...value,
      identity: value.agent.identity,
      required: value.verification.required,
      review: value.review.required,
      independent: value.review.independent,
      ownerReview: value.review.ownerReview,
      policyChange: value.review.policyChange,
    },
    task: value.task,
    plan: value.plan,
  });
  const path = join(temp(), "contract.json");
  writeFileSync(path, `${JSON.stringify(forged, null, 2)}\n`);
  return { path, contract: forged };
}

describe("ci-kit agent publish", () => {
  it("with everything in order, still refuses: remote publication is disabled, and nothing is written", async () => {
    const { r, path, contract, dir } = await baseline();
    const before = state(r.root);
    const draftBefore = readFileSync(join(dir, "pull-request.md"), "utf8");
    const result = await publish(r, { path, dir });
    changedOnly(result, {});
    const document = result.json;
    assert.equal(document.remote, "disabled");
    assert.deepEqual(
      document.checks.map((item) => item.check),
      PUBLISH_CHECKS
    );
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
    // Every read came from the injected readers, and each was a read.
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

  it("takes strict arguments", async () => {
    const run = (argv, env = {}) => capture(runAgent, { argv: ["publish", ...argv], env });
    assert.equal((await run(["--contract", "c.json", "--draft", "d"])).code, EXIT.usage);
    assert.match((await run(["--draft", "d"], { GITHUB_REPOSITORY: REPO })).err, /needs --contract/);
    assert.match((await run(["--contract", "c.json"], { GITHUB_REPOSITORY: REPO })).err, /needs --draft/);
    const force = await run(["--contract", "c.json", "--draft", "d", "--force"], { GITHUB_REPOSITORY: REPO });
    assert.equal(force.code, EXIT.usage);
    const absent = await run(["--contract", join(temp(), "absent.json"), "--draft", "d"], { GITHUB_REPOSITORY: REPO });
    assert.equal(absent.code, EXIT.environment);
    const { r, path, dir } = await baseline();
    const twice = await publish(r, { path, dir, extra: ["--repository", "acme/other"] });
    assert.equal(twice.code, EXIT.usage);
    assert.match(twice.err, /--repository given twice/);
  });
});

// Each test below changes one input from the baseline and asserts that check's outcome, with every
// other check as in the baseline. Where one input necessarily reaches a second check (no valid
// contract names a base or a scope; the grants' digest is what `base` compares), the comment says so.
describe("ci-kit agent publish: the contract check", () => {
  it("fails a contract edited by hand; with no valid contract, draft, base, grant and scope can't pass", async () => {
    const { r, contract, dir } = await baseline();
    const edited = structuredClone(contract);
    edited.task.scope = ["**/*.md"];
    const path = join(temp(), "contract.json");
    writeFileSync(path, JSON.stringify(edited));
    const result = await publish(r, { path, dir });
    changedOnly(result, {
      contract: ["fail", /digest isn't the digest of its fields/],
      // Nothing binds the body and nothing is authorized: unknown, never a pass (#137 review).
      draft: ["unknown", /^no valid contract to bind the draft to$/],
      base: ["fail", /^no valid contract names a base$/],
      grant: ["unknown", /^no valid contract to authorize, so neither authorization ran$/],
      scope: ["fail", /^no valid contract names a scope$/],
    });
    assert.equal(result.json.contract, null);
  });

  it("fails a contract for another repository than --repository names", async () => {
    const { r, path, dir } = await baseline();
    const result = await publish(r, { path, dir, repository: "acme/other" });
    changedOnly(result, { contract: ["fail", /^the contract is for acme\/app, not acme\/other$/] });
  });

  it("fails a kind that changes no path: it opens no pull request (and R15 grants it no push)", async () => {
    const { r, contract, dir } = await baseline();
    const review = resigned(contract, (value) => (value.task.kind = "review"));
    // The draft names the forged contract, so only the contract and the grant judge the kind.
    const body = readFileSync(join(dir, "pull-request.md"), "utf8")
      .replace(contract.digest, review.contract.digest)
      .replace("ci-kit-kind: documentation", "ci-kit-kind: review");
    writeFileSync(join(dir, "pull-request.md"), body);
    const result = await publish(r, { path: review.path, dir });
    changedOnly(result, {
      contract: ["fail", /^kind review changes no path, so it opens no pull request$/],
      grant: ["fail", /branch\.push-draft is denied: kind-not-granted/],
    });
  });

  it("fails a contract that plans no branch (and R15 can't decide a push to no branch)", async () => {
    const { r, path, dir } = await baseline({ ...TASK, branch: undefined });
    const result = await publish(r, { path, dir });
    changedOnly(result, {
      contract: ["fail", /^the contract plans no branch, so it has no pull request to open$/],
      grant: ["fail", /branch\.push-draft is denied: context-unknown/],
    });
  });
});

describe("ci-kit agent publish: the draft check", () => {
  it("fails a draft directory with no pull-request.md", async () => {
    const { r, path } = await baseline();
    const result = await publish(r, { path, dir: temp() });
    changedOnly(result, { draft: ["fail", /^the draft has no pull-request\.md: run ci-kit agent draft first$/] });
  });

  it("fails a body that names another contract's digest, and only for the digest", async () => {
    const { r, path, contract, dir } = await baseline();
    const body = readFileSync(join(dir, "pull-request.md"), "utf8");
    writeFileSync(join(dir, "pull-request.md"), body.replace(contract.digest, `sha256:${"0".repeat(64)}`));
    const result = await publish(r, { path, dir });
    changedOnly(result, {
      draft: ["fail", /^the pull request body doesn't name this contract's digest once \(ci-kit-contract:\)$/],
    });
  });

  it("fails a body that names the digest twice", async () => {
    const { r, path, contract, dir } = await baseline();
    const body = readFileSync(join(dir, "pull-request.md"), "utf8");
    writeFileSync(join(dir, "pull-request.md"), `${body}ci-kit-contract: ${contract.digest}\n`);
    const result = await publish(r, { path, dir });
    changedOnly(result, { draft: ["fail", /^the pull request body doesn't name this contract's digest once/] });
  });

  it("fails a body that declares another kind, and only for the kind", async () => {
    const { r, path, dir } = await baseline();
    const body = readFileSync(join(dir, "pull-request.md"), "utf8");
    writeFileSync(join(dir, "pull-request.md"), body.replace("ci-kit-kind: documentation", "ci-kit-kind: code"));
    const result = await publish(r, { path, dir });
    changedOnly(result, {
      draft: ["fail", /^the pull request body doesn't declare the contract's kind once \(ci-kit-kind:\)$/],
    });
  });

  it("fails a pull-request.md that is a symbolic link", async () => {
    const { r, path, dir } = await baseline();
    const elsewhere = join(temp(), "body.md");
    writeFileSync(elsewhere, readFileSync(join(dir, "pull-request.md")));
    rmSync(join(dir, "pull-request.md"));
    symlinkSync(elsewhere, join(dir, "pull-request.md"));
    const result = await publish(r, { path, dir });
    changedOnly(result, { draft: ["fail", /^pull-request\.md is reached through a symbolic link$/] });
  });
});

describe("ci-kit agent publish: the tree check", () => {
  it("fails an untracked file", async () => {
    const { r, path, dir } = await baseline();
    writeFileSync(join(r.root, "docs/untracked.md"), "# Not committed\n");
    const result = await publish(r, { path, dir });
    changedOnly(result, { tree: ["fail", /^the working tree isn't clean: 1 staged, changed or untracked path\(s\)$/] });
  });

  it("fails a change that isn't committed", async () => {
    const { r, path, dir } = await baseline();
    writeFileSync(join(r.root, "docs/guide.md"), "# Changed, not committed\n");
    const result = await publish(r, { path, dir });
    changedOnly(result, { tree: ["fail", /^the working tree isn't clean: 1 staged/] });
  });

  it("fails another branch at the same head", async () => {
    const { r, path, dir } = await baseline();
    git(r.root, "switch", "-qc", "agent/docs/other");
    const result = await publish(r, { path, dir });
    changedOnly(result, { tree: ["fail", /^the clone isn't on the contract's branch$/] });
  });
});

describe("ci-kit agent publish: the base check", () => {
  it("fails a base the default branch has moved past: stale", async () => {
    const { r, path, dir } = await baseline();
    git(r.root, "switch", "-q", "main");
    const moved = commit(r.root, { "README.md": "# app\n\nMoved.\n" }, "advance");
    git(r.root, "switch", "-q", BRANCH);
    const result = await publish(r, { path, dir, readers: readersOf(r, { tip: moved }) });
    changedOnly(result, { base: ["fail", /^stale: the base branch has moved past the contract's base$/] });
    // A local ref naming the old base doesn't count: the tip is read through the API.
    git(r.root, "branch", "-f", "main", r.base);
    const local = await publish(r, { path, dir, readers: readersOf(r, { tip: moved }) });
    changedOnly(local, { base: ["fail", /^stale: the base branch has moved past the contract's base$/] });
  });

  it("fails grants that changed since the contract, even when they still allow everything: stale", async () => {
    const { r, path, dir } = await baseline();
    const grants = structuredClone(PUBLISH_GRANTS);
    grants.agents.push({
      id: "other-agent",
      identity: { type: "user", userId: 99 },
      capabilities: ["read"],
      kinds: ["documentation"],
    });
    const result = await publish(r, { path, dir, readers: readersOf(r, { grants }) });
    changedOnly(result, { base: ["fail", /^stale: the grants changed since the contract$/] });
  });

  it("fails a contract based on another branch than the default one: stale (v1.9.0 audit)", async () => {
    // A feature branch with an unreviewed commit outside the scope, and the agent's branch on it.
    const r = clone();
    git(r.root, "switch", "-qc", "feature", r.base);
    const feature = commit(r.root, { "src/app.js": "unreviewed();\n" }, "unreviewed");
    git(r.root, "switch", "-qC", BRANCH);
    const head = commit(r.root, { "docs/guide.md": "# Guide\n\nOne.\n" }, "docs");
    const onFeature = { ...r, head };
    const { contract } = await contractFor(onFeature);
    // Its base names the feature branch's tip, which that branch still has: only the ref is wrong.
    const { path } = resigned(contract, (value) => {
      value.base = { ref: "feature", sha: feature };
    });
    const dir = await draftOf(onFeature, path);
    const tips = { main: r.base, feature };
    const readers = readersOf(onFeature);
    const grants = readers.grants;
    readers.grants = new Proxy(grants, {
      get: (target, key) => (key === "branchTip" ? async (_repo, branch) => tips[branch] : target[key]),
    });
    const result = await publish(onFeature, { path, dir, readers });
    // Read from the feature tip, the change is docs only; the base check is what refuses it.
    changedOnly(result, { base: ["fail", /^stale: the contract's base isn't the default branch now$/] });
  });

  // The default branch each read of the repository names, the last one for every read after it.
  // loadGrants reads it twice (before and after the grants file), then the base check once.
  const switching = (...names) => {
    let reads = 0;
    return () => names[Math.min(reads++, names.length - 1)];
  };
  const CHANGED = /^the repository's default branch changed while it was read$/;

  it("is unknown for a default branch switched after the grants were read (#147)", async () => {
    const { r, path, dir } = await baseline();
    const readers = readersOf(r, { defaultBranch: switching("main", "main", "develop") });
    const result = await publish(r, { path, dir, readers });
    changedOnly(result, { base: ["unknown", CHANGED] });
    // The repository is read again after the tip, never before it.
    const last = result.calls.lastIndexOf("grants.repository");
    assert.ok(last > result.calls.lastIndexOf("grants.branchTip"), result.calls.join(", "));
  });

  it("is unknown, not stale, when the old default branch's tip has moved too (#147)", async () => {
    const { r, path, dir } = await baseline();
    const readers = readersOf(r, { tip: r.head, defaultBranch: switching("main", "main", "develop") });
    changedOnly(await publish(r, { path, dir, readers }), { base: ["unknown", CHANGED] });
  });

  it("takes grants read from a branch that is no longer the default one as unknown, not stale (#147)", async () => {
    const { r, path, dir } = await baseline();
    const grants = structuredClone(PUBLISH_GRANTS);
    grants.agents.push({
      id: "other-agent",
      identity: { type: "user", userId: 99 },
      capabilities: ["read"],
      kinds: ["documentation"],
    });
    const readers = readersOf(r, { grants, defaultBranch: switching("main", "main", "develop") });
    changedOnly(await publish(r, { path, dir, readers }), { base: ["unknown", CHANGED] });
  });

  it("is unknown, not stale, for a default branch switched while the grants were read (#147)", async () => {
    const { r, contract } = await baseline();
    // The contract is for the branch that becomes the default one: the first read names another.
    const { path } = resigned(contract, (value) => {
      value.base = { ref: "develop", sha: r.base };
    });
    const dir = await draftOf(r, path);
    const readers = readersOf(r, { defaultBranch: switching("main", "develop") });
    const result = await publish(r, { path, dir, readers });
    changedOnly(
      result,
      {
        base: [
          "unknown",
          /^the repository's default branch changed while it was read; whether the grants changed since the contract can't be read$/,
        ],
        grant: ["unknown", /^the grants are unreadable: the repository's default branch changed/],
        scope: ["unknown", /^the change wasn't read/],
      },
      EXIT.environment
    );
  });

  it("is unknown when the repository can't be read again (#147)", async () => {
    const { r, path, dir } = await baseline();
    let reads = 0;
    const readers = readersOf(r, {
      defaultBranch: () => {
        if (++reads > 2) throw Object.assign(new Error("server error"), { status: 502 });
        return "main";
      },
    });
    const result = await publish(r, { path, dir, readers });
    changedOnly(result, { base: ["unknown", /^the repository couldn't be read again \(502\)$/] });
  });
});

// With no grants loaded, the change's objects aren't read, so the scope can't be held to them.
const UNREAD = /^the change wasn't read, so its paths can't be held to task\.scope$/;

describe("ci-kit agent publish: the grant check", () => {
  it("fails a token whose identity isn't the contract's", async () => {
    const { r, path, dir } = await baseline();
    const result = await publish(r, { path, dir, readers: readersOf(r, { identity: { id: 99, type: "User" } }) });
    // The grants name no entry for that identity, so R15 denies it too.
    changedOnly(result, {
      grant: ["fail", /^the token's identity isn't the contract's; branch\.push-draft is denied: no-grant/],
    });
  });

  it("is unknown for an identity that can't be established", async () => {
    const { r, path, dir } = await baseline();
    const result = await publish(r, { path, dir, readers: readersOf(r, { identity: { id: 5, type: "Bot" } }) });
    changedOnly(result, { grant: ["unknown", /^the identity is unknown: /] });
  });

  it("fails a grant lacking pr.open-draft (whose digest the base check also sees change)", async () => {
    const { r, path, dir } = await baseline();
    const narrow = structuredClone(PUBLISH_GRANTS);
    narrow.agents[0].capabilities = narrow.agents[0].capabilities.filter((name) => name !== "pr.open-draft");
    const result = await publish(r, { path, dir, readers: readersOf(r, { grants: narrow }) });
    changedOnly(result, {
      grant: ["fail", /^pr\.open-draft is denied: capability-not-granted/],
      base: ["fail", /^stale: the grants changed since the contract$/],
    });
    assert.deepEqual(
      result.json.authorizations.map((item) => [item.action, item.decision]),
      [
        ["branch.push-draft", "allow"],
        ["pr.open-draft", "deny"],
      ]
    );
  });

  it("fails with no grants file (whose missing digest the base check also sees)", async () => {
    const { r, path, dir } = await baseline();
    const result = await publish(r, { path, dir, readers: readersOf(r, { grants: null }) });
    changedOnly(result, {
      grant: ["fail", /^there is no grants file, so nothing is granted$/],
      base: ["fail", /^stale: the grants changed since the contract$/],
      scope: ["unknown", UNREAD],
    });
    assert.deepEqual(result.json.authorizations, []);
  });

  it("fails an invalid grants file: exit 3", async () => {
    const { r, path, dir } = await baseline();
    const result = await publish(r, { path, dir, readers: readersOf(r, { grants: { version: 1, agents: "all" } }) });
    changedOnly(
      result,
      {
        grant: ["fail", /^the grants are invalid/],
        base: ["unknown", /^whether the grants changed since the contract can't be read$/],
        scope: ["unknown", UNREAD],
      },
      EXIT.config
    );
  });

  it("is unknown for a grants file that can't be read: exit 4", async () => {
    const { r, path, dir } = await baseline();
    const failing = readersOf(r, { fileError: Object.assign(new Error("server error"), { status: 500 }) });
    const result = await publish(r, { path, dir, readers: failing });
    changedOnly(
      result,
      {
        grant: ["unknown", /^the grants are unreadable/],
        base: ["unknown", /^whether the grants changed since the contract can't be read$/],
        scope: ["unknown", UNREAD],
      },
      EXIT.environment
    );
  });
});

describe("ci-kit agent publish: the scope check", () => {
  it("fails a path inside the grant but outside task.scope", async () => {
    const { r, path, dir } = await baseline({ ...TASK, scope: ["docs/guide.md"] });
    commit(r.root, { "docs/new.md": "# New\n" }, "outside the scope");
    const result = await publish(r, { path, dir });
    changedOnly(result, { scope: ["fail", /^paths outside task\.scope: docs\/new\.md$/] });
  });

  it("fails a symbolic link in the change, as agent draft does (and R15 denies the object)", async () => {
    const { r, path, dir } = await baseline();
    symlinkSync("guide.md", join(r.root, "docs/link.md"));
    commit(r.root, {}, "link");
    const result = await publish(r, { path, dir });
    changedOnly(result, {
      scope: ["fail", /^a symbolic link, submodule or type change is never published: docs\/link\.md$/],
      grant: ["fail", /branch\.push-draft is denied: object-denied/],
    });
  });
});

/**
 * Every module `entry` reaches through its imports, static or dynamic, as paths relative to the
 * repository, with the specifiers each one imports and the names it imports from src/github.mjs.
 */
function importGraph(entry) {
  const root = new URL("../", import.meta.url);
  const modules = new Map();
  const queue = [new URL(entry, root)];
  while (queue.length > 0) {
    const url = queue.shift();
    const path = url.pathname.slice(root.pathname.length);
    if (modules.has(path)) continue;
    const source = readFileSync(url, "utf8");
    const specifiers = [...source.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((match) => match[1]);
    const github = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][./]+github\.mjs["']/g)].flatMap((match) =>
      match[1]
        .split(",")
        .map((name) => name.trim().split(/\s+as\s+/)[0])
        .filter(Boolean)
    );
    modules.set(path, { source, specifiers, github });
    for (const specifier of specifiers) if (specifier.startsWith(".")) queue.push(new URL(specifier, url));
  }
  return modules;
}

describe("the draft and publish modules can't write remotely", () => {
  it("import no API writer, call no fetch and run no git that writes", () => {
    for (const file of ["draft.mjs", "publish.mjs", "templates.mjs"]) {
      const source = readFileSync(new URL(`../src/agent/${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(source, /\bapiPost\b|\bapiPatch\b|\bfetch\(|node:https?\b|node:net\b/, file);
      assert.doesNotMatch(source, /child_process|execFile|spawn/, file);
    }
  });

  it("reach the network only through src/github.mjs's readers, and git only through read-only helpers, transitively", () => {
    // What a module could write to the network with, other than src/github.mjs's `request`.
    const SOCKETS = /^node:(?:https?|http2|net|tls|dgram|dns)$|^(?:https?|http2|net|tls|dgram|dns|undici)$/;
    const GLOBAL_FETCH = /globalThis\.fetch|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b/;
    const CALLS_FETCH = /(?<![\w.$])fetch\s*\(/;
    // src/github.mjs's writers, and what runs a process other than git.
    const WRITERS = new Set(["apiPost", "apiPatch", "downloadAsset", "ghAttestationVerify", "setOutputs", "summary"]);
    // The modules where `fetch(` names a function of their own: each takes it as a parameter.
    const LOCAL_FETCH = ["src/verify-graph.mjs"];
    for (const entry of ["src/agent/draft.mjs", "src/agent/publish.mjs"]) {
      const graph = importGraph(entry);
      assert.ok(graph.has("src/agent/context.mjs") && graph.has("src/github.mjs"), entry);
      const processes = [];
      const localFetch = [];
      for (const [path, { source, specifiers, github }] of graph) {
        for (const specifier of specifiers)
          assert.doesNotMatch(specifier, SOCKETS, `${entry}: ${path} imports ${specifier}`);
        for (const name of github)
          assert.ok(!WRITERS.has(name), `${entry}: ${path} imports ${name} from src/github.mjs`);
        if (specifiers.includes("node:child_process") || specifiers.includes("child_process")) processes.push(path);
        if (path === "src/github.mjs") continue;
        assert.doesNotMatch(source, GLOBAL_FETCH, `${entry}: ${path}`);
        if (CALLS_FETCH.test(source)) {
          localFetch.push(path);
          assert.match(
            source,
            /\(\s*(?:[\w$]+\s*,\s*)*fetch\s*\)/,
            `${entry}: ${path} calls a fetch it doesn't declare`
          );
        }
      }
      assert.deepEqual(
        localFetch.filter((path) => !LOCAL_FETCH.includes(path)),
        [],
        `${entry}: a module calls fetch`
      );
      // Only context.mjs's git helper and src/github.mjs's git readers run a process.
      assert.deepEqual(processes.sort(), ["src/agent/context.mjs", "src/github.mjs"], entry);
    }

    // context.mjs: one process call, git, in its helper, and only read-only subcommands.
    const context = readFileSync(new URL("../src/agent/context.mjs", import.meta.url), "utf8");
    assert.equal(
      context.match(/(?<![\w.$])(?:execFileSync|execFile|spawnSync|spawn|execSync|exec|fork)\(/g)?.length,
      1
    );
    assert.match(context, /execFileSync\("git", \[\.\.\.GIT, /);
    const READ_ONLY = new Set(["rev-parse", "cat-file", "merge-base", "symbolic-ref", "status", "worktree", "config"]);
    const named = [
      ...context.matchAll(/\b(?:git\(root, |read\()\[\s*(?:"-c",\s*"[^"]*",\s*"--no-optional-locks",\s*)?"([a-z-]+)"/g),
    ];
    assert.ok(named.length >= 7);
    for (const [, sub] of named) assert.ok(READ_ONLY.has(sub), sub);
    assert.match(context, /read\(\["worktree", "list", /);
    assert.match(context, /read\(\["config", "--list", /);
    assert.match(context, /git\(root, \["symbolic-ref", "-q", "HEAD"\]\)/);
    assert.doesNotMatch(context, /"worktree", "(?!list)|"config", "(?!--list)/);

    // src/github.mjs: every process it starts is git, but ghAttestationVerify's, which nothing above imports.
    const github = readFileSync(new URL("../src/github.mjs", import.meta.url), "utf8");
    const started = [...github.matchAll(/\b(?:execFileSync|spawnSync)\(([^,]*),/g)].map((match) => match[1]);
    assert.ok(started.length >= 3);
    for (const command of started) assert.equal(command, '"git"');
  });
});

describe("ci-kit agent publish: the second review (#137)", () => {
  it("allows a sourced kind's change inside its envelope: the sources are resolved at the base", async () => {
    // A test directory at the base is the `tests` kind's envelope (discovery.test-directories).
    const files = {
      "README.md": "# app\n",
      "test/example.test.mjs": "export {};\n",
      ".github/workflows/ci.yml": WORKFLOW,
      ".github/ci-kit.json": CONFIG,
    };
    const grants = structuredClone(PUBLISH_GRANTS);
    Object.assign(grants.agents[0], {
      kinds: ["tests"],
      remote: { allow: ["test/**"] },
      local: { allow: ["test/**"] },
    });
    const task = { issue: 29, kind: "tests", scope: ["test/**"], branch: BRANCH };
    const sourced = async (base) => {
      const root = gitRepository(base);
      const r = { root, base: git(root, "rev-parse", "HEAD") };
      git(root, "switch", "-qc", BRANCH);
      r.head = commit(root, { "test/example.test.mjs": "export const one = 1;\n" }, "tests");
      const readers = () => readersOf(r, { grants });
      const planned = await planContribution({
        repository: REPO,
        task,
        root,
        env: {},
        readers: { grants: readers().grants, context: readers().context, activity: {} },
        loadGrants,
      });
      return { r, readers, planned };
    };

    const { r, readers, planned } = await sourced(files);
    assert.equal(planned.exit, 0, planned.document.problems.join("; "));
    const path = join(temp(), "contract.json");
    writeFileSync(path, `${JSON.stringify(planned.document.contract, null, 2)}\n`);
    const cwd = temp();
    const dir = join(cwd, "drafts");
    mkdirSync(dir);
    const drafted = await capture(runAgent, {
      argv: ["draft", "--contract", path, "--out", dir, "--root", r.root],
      root: cwd,
      env: { GITHUB_REPOSITORY: REPO },
      reader: readers().context,
      grantsReader: readers().grants,
    });
    assert.equal(drafted.code, EXIT.ok, drafted.out);
    const result = await publish(r, { path, dir, readers: readers() });
    changedOnly(result, {});
    assert.deepEqual(
      result.json.authorizations.map((item) => [item.action, item.decision]),
      [
        ["branch.push-draft", "allow"],
        ["pr.open-draft", "allow"],
      ]
    );
  });

  it("fails a draft directory reached through a symbolic link", async () => {
    const { r, path, dir } = await baseline();
    // The draft moves; a link named as the old directory points at it.
    const moved = join(temp(), "real-drafts");
    renameSync(dir, moved);
    symlinkSync(moved, dir, process.platform === "win32" ? "junction" : "dir");
    const result = await publish(r, { path, dir });
    changedOnly(result, { draft: ["fail", /^pull-request\.md is reached through a symbolic link$/] });
  });

  it("reports a body that can't be read as unknown, not failed", async (t) => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      t.skip("file modes don't deny this read here");
      return;
    }
    const { r, path, dir } = await baseline();
    chmodSync(join(dir, "pull-request.md"), 0o000);
    try {
      const result = await publish(r, { path, dir });
      changedOnly(result, { draft: ["unknown", /^pull-request\.md can't be read \(EACCES\)$/] });
    } finally {
      chmodSync(join(dir, "pull-request.md"), 0o644);
    }
  });

  it("reports a body over the size limit as too large", async () => {
    const { r, path, dir } = await baseline();
    writeFileSync(join(dir, "pull-request.md"), Buffer.alloc(1024 * 1024 + 1, 0x61));
    const result = await publish(r, { path, dir });
    changedOnly(result, { draft: ["fail", /^pull-request\.md is larger than 1048576 bytes$/] });
  });

  it("fails an empty commit over the base: no net change", async () => {
    const r = clone();
    // The branch's only commit is empty: HEAD descends from the base with the same tree.
    git(r.root, "reset", "-q", "--hard", r.base);
    git(r.root, "commit", "-q", "--allow-empty", "-m", "empty");
    const { path } = await contractFor(r, TASK);
    const dir = await draftOf(r, path);
    const result = await publish(r, { path, dir });
    assert.match(reasonsOf(result.json, "tree"), /HEAD has the contract's base's tree: there is no change to publish/);
    assert.equal(statuses(result.json).tree, "fail");
  });

  it("fails a contract whose repository id isn't the governed one", async () => {
    const { r, contract, dir } = await baseline();
    const other = resigned(contract, (value) => (value.repository.id = value.repository.id + 1));
    const result = await publish(r, { path: other.path, dir });
    assert.match(reasonsOf(result.json, "grant"), /the contract's repository id isn't the one the grants govern/);
    assert.equal(statuses(result.json).grant, "fail");
  });

  it("reports a SHA-256 HEAD", async (t) => {
    const root = temp();
    try {
      git(root, "init", "-q", "--object-format=sha256");
    } catch {
      t.skip("this git can't make a SHA-256 repository");
      return;
    }
    writeFileSync(join(root, "a.md"), "a\n");
    git(root, "add", "a.md");
    git(root, "commit", "-qm", "a");
    const head = git(root, "rev-parse", "HEAD");
    assert.match(head, /^[0-9a-f]{64}$/);
    const { document } = await publishChecks({
      repository: REPO,
      claim: {},
      dir: join(root, "drafts"),
      root,
      from: root,
      readers: { grants: {}, context: { identity: async () => Promise.reject(new Error("offline")) } },
      loadGrants: async () => ({ status: "absent" }),
    });
    assert.equal(document.head, head);
    assert.doesNotMatch(reasonsOf(document, "tree"), /HEAD can't be read/);
  });
});
