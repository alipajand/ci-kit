// The kind envelope sources in `ci-kit agent authorize`, `ci-kit agent check` and pre-write
// revalidation (R14, #27; R15, #28): each resolves them as `agent plan` does
// (src/agent/envelope.mjs), at the base the grants and the config were read at
// (`baseEnvelope`, src/agent/context.mjs), and passes them to `authorize`. Each command allows a
// change inside a resolved source and denies one outside it. Fail closed: a source that can't be
// resolved (no config, a config that doesn't match its blob id, a base the clone lacks) adds
// nothing, never `unknown`, and nothing is resolved from a pull request's head.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { agentCheck } from "../src/agent/check.mjs";
import { runAgent } from "../src/agent/command.mjs";
import { baseEnvelope, baseOf } from "../src/agent/context.mjs";
import { gitBlobId, loadGrants } from "../src/agent/grants.mjs";
import { revalidate } from "../src/agent/revalidate.mjs";
import { EXIT } from "../src/cli.mjs";
import {
  ASSUMED,
  BRANCH,
  GRANTS as HISTORY_GRANTS,
  REPO,
  USER_ID,
  activityReader,
  commit,
  contextReader as historyContext,
  git as historyGit,
  grantsReader as historyGrants,
  pullOf,
  scenario,
} from "./agent-history-fixtures.mjs";
import { assertContract, capture, gitRepository } from "./cli-helpers.mjs";

const bytes = (text) => new TextEncoder().encode(text);
const CONFIG_PATH = ".github/ci-kit.json";
const WORKFLOW =
  "on: pull_request\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test\n";
const CONFIG = {
  jobs: { test: { paths: ["src/**", "test/**"] }, infra: { paths: ["infra/**"] } },
  components: [{ adapter: "terraform", include: ["infra"] }],
  migrationDirectories: ["db/migrations"],
  adrDirectory: "docs/adr",
};
// The least config parseConfig takes: one planned job.
const DOCS = { jobs: { docs: { paths: ["docs/**"] } } };
const BASE_FILES = {
  "README.md": "# app\n",
  "src/app.js": "export const app = 1;\n",
  "test/app.test.js": 'import "../src/app.js";\n',
  "docs/guide.md": "# Guide\n",
  "docs/adr/0001-record.md": "# 1. Record decisions\n",
  "db/migrations/0001_init.sql": "create table t (id integer);\n",
  "db/seed.sql": "insert into t values (1);\n",
  "infra/main.tf": "terraform {}\n",
  ".github/workflows/ci.yml": WORKFLOW,
  [CONFIG_PATH]: `${JSON.stringify(CONFIG, null, 2)}\n`,
};

// Fixture git never sees the caller's GIT_* variables.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
const git = (root, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A clone of BASE_FILES (less `drop`), then a second commit writing `files`. `{ root, base, head }`. */
function clone(files, { drop = [] } = {}) {
  const initial = { ...BASE_FILES };
  for (const path of drop) delete initial[path];
  const root = gitRepository(initial);
  roots.push(root);
  const base = git(root, "rev-parse", "HEAD");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, "add", "-A");
  git(root, "commit", "--allow-empty", "-qm", "change");
  return { root, base, head: git(root, "rev-parse", "HEAD") };
}

/** A file at `sha` in the clone, as the contents API gives it, or null. */
function fileAt(root, sha, path) {
  try {
    const data = new Uint8Array(execFileSync("git", ["show", `${sha}:${path}`], { cwd: root, env: GIT_ENV }));
    return { bytes: data, blob: gitBlobId(data) };
  } catch {
    return null;
  }
}

// --- baseEnvelope ---------------------------------------------------------------------------

/** The base's reads at `sha`: its workflows and config, from the clone. */
function baseReader(root, { config } = {}) {
  return {
    async directory() {
      return [{ type: "file", path: ".github/workflows/ci.yml" }];
    },
    async file(repository, sha, path) {
      if (path === CONFIG_PATH && config !== undefined) return config;
      return fileAt(root, sha, path);
    },
  };
}

describe("baseEnvelope: the kind envelope sources at the trusted base", () => {
  it("resolves each kind's sources at the base, and none for a kind that names none", async () => {
    const { root, base } = clone({});
    const envelopeOf = baseEnvelope({ root, commit: base, base: await baseOf(baseReader(root), REPO, base) });
    assert.deepEqual(envelopeOf("tests"), { sources: { "discovery.test-directories": ["test/**"] }, notes: [] });
    assert.deepEqual(envelopeOf("database-migration").sources, {
      "config.migration-directories": ["db/migrations/**"],
    });
    assert.deepEqual(envelopeOf("adr").sources, { "config.adr-directory": ["docs/adr/**"] });
    // The docker source resolves to nothing (no docker component), so it adds nothing and says so.
    const infrastructure = envelopeOf("infrastructure");
    assert.deepEqual(infrastructure.sources, { "adapter-roots.terraform": ["infra/**"] });
    assert.match(infrastructure.notes.join("\n"), /adapter-roots\.docker resolves to no path/);
    // A kind that names no source resolved here gets none: its records stay as they were.
    assert.deepEqual(envelopeOf("documentation"), { sources: undefined, notes: [] });
    assert.deepEqual(envelopeOf(undefined), { sources: undefined, notes: [] });
    assert.deepEqual(envelopeOf("no-such-kind"), { sources: undefined, notes: [] });
    // Memoized by kind.
    assert.equal(envelopeOf("tests"), envelopeOf("tests"));
  });

  it("adds nothing for a config that doesn't match its blob id, or one that can't be parsed", async () => {
    const { root, base } = clone({});
    const forged = { bytes: bytes(JSON.stringify({ ...DOCS, adrDirectory: "src" })), blob: "f".repeat(40) };
    const envelopeOf = baseEnvelope({
      root,
      commit: base,
      base: await baseOf(baseReader(root, { config: forged }), REPO, base),
    });
    assert.deepEqual(envelopeOf("adr").sources, {});
    assert.match(
      envelopeOf("adr").notes.join("\n"),
      /config\.adr-directory resolves to no path \(the base's config wasn't read\)/
    );
    // Discovery doesn't need the config: the test directories still resolve.
    assert.deepEqual(envelopeOf("tests").sources, { "discovery.test-directories": ["test/**"] });
    const text = bytes("{ not json");
    const broken = baseEnvelope({
      root,
      commit: base,
      base: await baseOf(baseReader(root, { config: { bytes: text, blob: gitBlobId(text) } }), REPO, base),
    });
    assert.deepEqual(broken("database-migration").sources, {});
    assert.match(
      broken("database-migration").notes.join("\n"),
      /the base's config can't be read for the envelope sources/
    );
  });

  it("adds nothing when the base is unknown or the clone lacks the base commit", async () => {
    const { root, base } = clone({});
    const unknownBase = baseEnvelope({ root, commit: base, base: { unknown: "not read" } });
    assert.deepEqual(unknownBase("adr").sources, {});
    assert.deepEqual(unknownBase("infrastructure").sources, {});
    const missing = "b".repeat(40);
    const absent = baseEnvelope({ root, commit: missing, base: await baseOf(baseReader(root), REPO, base) });
    assert.deepEqual(absent("tests").sources, {});
    assert.match(absent("tests").notes.join("\n"), /discovery\.test-directories resolves to no path/);
    assert.deepEqual(absent("infrastructure").sources, {});
    const noCommit = baseEnvelope({ root, commit: undefined, base: await baseOf(baseReader(root), REPO, base) });
    assert.deepEqual(noCommit("tests").sources, {});
    assert.match(noCommit("tests").notes.join("\n"), /the base commit isn't known/);
  });
});

// --- ci-kit agent authorize -----------------------------------------------------------------

const KIND_GRANTS = {
  version: 1,
  agents: [
    {
      id: "kinds-agent",
      identity: { type: "user", userId: USER_ID },
      capabilities: ["read", "draft.local"],
      kinds: ["tests", "adr", "database-migration", "infrastructure"],
      local: { allow: ["src/**", "test/**", "docs/**", "db/**", "infra/**"] },
      policyPaths: [],
    },
  ],
};

/** The grants loader's reads, at the base `tip`. */
function authorizeGrants(tip) {
  return {
    async repository(name) {
      return { id: 42, fullName: name, defaultBranch: "main" };
    },
    async branchTip() {
      return tip;
    },
    async file(name, sha) {
      if (sha !== tip) throw new Error(`the test reader refuses ${sha}: only the trusted commit is read`);
      const data = bytes(JSON.stringify(KIND_GRANTS));
      return { bytes: data, blob: gitBlobId(data) };
    },
  };
}

/** The context reads: identity, and the base's files from the clone at the asked commit only. */
function authorizeContext(root, { config, asked = [] } = {}) {
  return {
    async ancestor() {
      return true;
    },
    async identity() {
      return { id: USER_ID, type: "User" };
    },
    async directory() {
      return [{ type: "file", path: ".github/workflows/ci.yml" }];
    },
    async file(repository, sha, path) {
      asked.push(sha);
      if (path === CONFIG_PATH && config !== undefined) return config;
      return fileAt(root, sha, path);
    },
  };
}

async function authorizeRun(c, kind, { tip = c.base, config, asked } = {}) {
  const result = await capture(runAgent, {
    argv: ["authorize", "--action", "draft.local", "--kind", kind, "--base", c.base, "--head", c.head, "--json"],
    env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
    root: c.root,
    reader: authorizeContext(c.root, { config, asked }),
    grantsReader: authorizeGrants(tip),
  });
  assertContract("agent", result.json);
  return result;
}

describe("ci-kit agent authorize: the kind envelope sources at the base", () => {
  const cases = [
    ["tests", { "test/more.test.js": "// more\n" }, { "src/app.js": "export const app = 2;\n" }, "src/app.js"],
    ["adr", { "docs/adr/0002-next.md": "# 2. Next\n" }, { "docs/guide.md": "# Guide\n\nMore.\n" }, "docs/guide.md"],
    [
      "database-migration",
      { "db/migrations/0002_more.sql": "alter table t add column n integer;\n" },
      { "db/seed.sql": "insert into t values (2);\n" },
      "db/seed.sql",
    ],
    [
      "infrastructure",
      { "infra/main.tf": 'terraform { required_version = ">= 1.0" }\n' },
      { "src/app.js": "x\n" },
      "src/app.js",
    ],
  ];
  for (const [kind, inside, outside, path] of cases) {
    it(`allows a change of kind ${kind} inside its resolved source, and denies one outside it`, async () => {
      const allowed = await authorizeRun(clone(inside), kind);
      assert.equal(allowed.code, EXIT.ok, allowed.out);
      assert.equal(allowed.json.authorization.decision, "allow");
      const denied = await authorizeRun(clone(outside), kind);
      assert.equal(denied.code, EXIT.findings, denied.out);
      assert.equal(denied.json.authorization.reason, "outside-kind-envelope");
      assert.deepEqual(denied.json.authorization.paths, [path]);
    });
  }

  it("resolves the test directories at the base, never at the head", async () => {
    // The head adds the only test directory: it isn't the base's, so the change stays outside.
    const c = clone({ "test/app.test.js": "// new\n" }, { drop: ["test/app.test.js"] });
    const denied = await authorizeRun(c, "tests");
    assert.equal(denied.json.authorization.reason, "outside-kind-envelope");
    assert.match(denied.json.notes.join("\n"), /discovery\.test-directories resolves to no path \(no test directory/);
  });

  it("reads the config for the sources only at the trusted base", async () => {
    const asked = [];
    const c = clone({ "docs/adr/0002-next.md": "# 2. Next\n" });
    const allowed = await authorizeRun(c, "adr", { asked });
    assert.equal(allowed.json.authorization.decision, "allow");
    assert.deepEqual([...new Set(asked)], [c.base]);
  });

  it("fails closed: a forged config, or a base the clone lacks, adds nothing and is never unknown", async () => {
    const c = clone({ "docs/adr/0002-next.md": "# 2. Next\n" });
    const data = bytes(JSON.stringify({ ...DOCS, adrDirectory: "docs/adr" }));
    const forged = await authorizeRun(c, "adr", { config: { bytes: data, blob: "f".repeat(40) } });
    assert.equal(forged.code, EXIT.findings);
    // The config's path is still known, so the deny is the envelope's, not a missing fact.
    assert.equal(forged.json.authorization.reason, "outside-kind-envelope");
    assert.equal(forged.json.authorization.fact, null);
    const t = clone({ "test/more.test.js": "// more\n" });
    // The grants' commit isn't in the clone: its tree can't be listed, so no test directory.
    const missing = "c".repeat(40);
    const lacking = await capture(runAgent, {
      argv: ["authorize", "--action", "draft.local", "--kind", "tests", "--base", t.base, "--head", t.head, "--json"],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      root: t.root,
      reader: {
        ...authorizeContext(t.root),
        // The base's files, whatever commit is asked: only the clone lacks it.
        async file(repository, sha, path) {
          return fileAt(t.root, t.base, path);
        },
      },
      grantsReader: {
        ...authorizeGrants(missing),
        async file() {
          const grants = bytes(JSON.stringify(KIND_GRANTS));
          return { bytes: grants, blob: gitBlobId(grants) };
        },
      },
    });
    assert.equal(lacking.json.authorization.reason, "outside-kind-envelope", lacking.out);
    assert.match(lacking.json.notes.join("\n"), /discovery\.test-directories resolves to no path/);
  });

  it("leaves a kind that names no resolved source as it was", async () => {
    const c = clone({ "src/app.js": "export const app = 2;\n" });
    const result = await capture(runAgent, {
      argv: [
        "authorize",
        "--action",
        "draft.local",
        "--kind",
        "documentation",
        "--base",
        c.base,
        "--head",
        c.head,
        "--json",
      ],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      root: c.root,
      reader: authorizeContext(c.root),
      grantsReader: authorizeGrants(c.base),
    });
    assert.equal(result.json.authorization.reason, "kind-not-granted");
    assert.deepEqual(result.json.notes, []);
  });
});

// --- ci-kit agent check and revalidation ----------------------------------------------------

// The history scenario's agent, granted `adr` on the docs it changes.
const ADR_GRANTS = {
  ...HISTORY_GRANTS,
  agents: [{ ...HISTORY_GRANTS.agents[0], kinds: ["adr"] }],
};
const adrPull = (c) => pullOf(c, { body: "Records a decision.\n\nci-kit-kind: adr\n", labels: ["ci-kit/kind:adr"] });

/** The history scenario's context reads, with `config` (an object, or null for none) at the base. */
function withConfig(config) {
  const reader = historyContext();
  return {
    ...reader,
    async file(repository, sha, path) {
      if (path === CONFIG_PATH) {
        if (config === null) return null;
        const data = bytes(JSON.stringify(config));
        return { bytes: data, blob: gitBlobId(data) };
      }
      return reader.file(repository, sha, path);
    },
  };
}

async function check(c, config) {
  const result = await agentCheck({
    repository: REPO,
    number: 7,
    root: c.root,
    readers: {
      grants: historyGrants({ base: c.M0, grants: ADR_GRANTS }),
      context: withConfig(config),
      activity: activityReader(c, { pull: adrPull(c) }),
    },
    env: {},
    assumptions: ASSUMED,
    loadGrants,
  });
  assertContract("agent-check", result.document);
  return result;
}

describe("ci-kit agent check: the kind envelope sources at the base", () => {
  it("allows an adr pull request inside the base config's adrDirectory, and denies it outside", async () => {
    const c = scenario();
    const allowed = await check(c, { ...DOCS, adrDirectory: "docs" });
    assert.equal(allowed.exit, 0, JSON.stringify(allowed.document.decisions, null, 2));
    assert.equal(allowed.document.verdict, "allow");
    const denied = await check(c, { ...DOCS, adrDirectory: "docs/adr" });
    assert.equal(denied.exit, 1);
    assert.equal(denied.document.verdict, "deny");
    const reasons = denied.document.decisions.filter((d) => d.decision === "deny").map((d) => d.reason);
    assert.ok(reasons.length > 0 && reasons.every((reason) => reason === "outside-kind-envelope"), reasons.join());
  });

  it("fails closed: no config at the base adds nothing, and says so once", async () => {
    const c = scenario();
    const denied = await check(c, null);
    assert.equal(denied.document.verdict, "deny");
    const reasons = denied.document.decisions.filter((d) => d.decision === "deny").map((d) => d.reason);
    assert.ok(reasons.includes("outside-kind-envelope"), reasons.join());
    assert.ok(!reasons.includes("missing-fact"), reasons.join());
    const said = denied.document.notes.filter((text) => /config\.adr-directory resolves to no path/.test(text));
    assert.equal(said.length, 1, denied.document.notes.join("\n"));
  });
});

describe("agent revalidation: the kind envelope sources at the base", () => {
  const ACTOR = { type: "user", id: USER_ID, authenticatedBy: "user-token" };
  function ready() {
    const c = scenario();
    historyGit(c.root, "switch", "-q", BRANCH);
    c.C3 = commit(c.root, { "docs/guide.md": "# Guide\n\nThree.\n" }, "three");
    return c;
  }
  const run = (c, config) => {
    const pull = adrPull(c);
    return revalidate({
      repository: REPO,
      actor: ACTOR,
      write: { type: "push", branch: BRANCH, expectedHead: c.C2, head: c.C3, kind: "adr" },
      root: c.root,
      readers: {
        grants: historyGrants({ base: c.M0, grants: ADR_GRANTS }),
        context: withConfig(config),
        activity: activityReader(c, {
          pull,
          pulls: { status: "complete", reason: null, pulls: [pull] },
          pullRequestOf: () => ({ status: "complete", pull }),
        }),
      },
      assumptions: ASSUMED,
      loadGrants,
    });
  };

  it("allows an adr push inside the base config's adrDirectory, and denies one outside it", async () => {
    const c = ready();
    const allowed = await run(c, { ...DOCS, adrDirectory: "docs" });
    assert.equal(allowed.decision, "allow", JSON.stringify(allowed, null, 2));
    const denied = await run(c, { ...DOCS, adrDirectory: "docs/adr" });
    assert.equal(denied.decision, "deny");
    const reasons = denied.checks.filter((check) => check.decision === "deny").map((check) => check.reason);
    assert.ok(reasons.includes("outside-kind-envelope"), JSON.stringify(denied.checks, null, 2));
  });

  it("fails closed: no config at the base adds nothing, and the push is denied, not unknown", async () => {
    const c = ready();
    const denied = await run(c, null);
    assert.equal(denied.decision, "deny", JSON.stringify(denied, null, 2));
    const reasons = denied.checks.filter((check) => check.decision === "deny").map((check) => check.reason);
    assert.ok(reasons.includes("outside-kind-envelope"), reasons.join());
  });
});
