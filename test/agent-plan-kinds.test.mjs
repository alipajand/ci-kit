// Golden contribution contracts for each of the 13 kinds on one fixture repository (#27, acceptance
// criterion 1), and, per kind, a scope wider than the kind's envelope or the grant rejected
// (criterion 2). `ci-kit agent plan` (src/agent/plan-command.mjs) runs against injected readers,
// as in test/agent-plan.test.mjs; `UPDATE_GOLDEN=1 node --test test/agent-plan-kinds.test.mjs`
// rewrites test/fixtures/cli/agent-contract-<kind>.json.
//
// Stability: the fixture's one commit has fixed author and committer dates and identity, and git
// reads no global or system config, so the base SHA, and every digest over it (the capability
// records bind the grants' commit), are the same on every run and stay literal in the goldens.
// The one run-dependent value left is `ciKit.version`, package.json's, which a release bump
// changes: the golden writes it as "<ci-kit version>" and carries the digest recomputed over that
// (so the golden's digest still covers every other derived and declared field).
//
// Seven kinds get an accepted contract today. Six can't, and their goldens record the rejection
// (`expected: "rejection"`, with the exit and problems) rather than a weakened contract:
// - tests, infrastructure, database-migration, adr: their envelopes are only sources
//   (`discovery.test-directories`, `adapter-roots.docker`/`adapter-roots.terraform`,
//   `config.migration-directories`, `config.adr-directory`). `agent plan` hands the evaluator no
//   `envelopeSources`, so each resolves to nothing and every path is `outside-kind-envelope`.
//   Discovery reports no test directories, and the config has no key naming migration or ADR
//   directories (src/config.mjs rejects an unknown key), so even a resolver would find none.
// - issue, review: `agent plan` always asks for `draft.local`, a path-scoped action, and these
//   kinds change no path, so `draft.local` is `empty-scope` whatever the grant.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { digestOf } from "../src/agent/contribution.mjs";
import { gitBlobId, loadGrants } from "../src/agent/grants.mjs";
import { planContribution } from "../src/agent/plan-command.mjs";
import { KINDS } from "../src/agent/taxonomy.mjs";
import { GRANTS, REPO, USER_ID, grantsReader } from "./agent-history-fixtures.mjs";
import { assertGolden } from "./cli-helpers.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

const CONFIG = {
  workflow: ".github/workflows/ci.yml",
  fullBranches: ["release"],
  components: [
    { adapter: "docker", include: ["docker"] },
    { adapter: "terraform", include: ["infra"] },
  ],
  jobs: {
    docs: { paths: ["docs/**", "**/*.md"] },
    test: { paths: ["src/**", "test/**"] },
    infra: { paths: ["docker/**", "infra/**"] },
    db: { paths: ["db/**"] },
  },
};

const ACTION = (name) =>
  `name: ${name}\nruns:\n  using: composite\n  steps:\n    - run: echo ${name}\n      shell: bash\n`;

// Something in every kind's envelope, or where the envelope's source would point if it resolved.
const FILES = {
  "README.md": "# app\n",
  "CHANGELOG.md": "# Changelog\n\n## 1.0.0\n",
  "docs/guide.md": "# Guide\n",
  "docs/release-notes/1.0.0.md": "# 1.0.0\n",
  "docs/adr/0001-record-decisions.md": "# 1. Record decisions\n",
  "db/migrations/0001_init.sql": "create table t (id integer);\n",
  "src/app.js": "export const app = 1;\n",
  "test/app.test.js": 'import "../src/app.js";\n',
  "package.json": `${JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node --test" } }, null, 2)}\n`,
  "package-lock.json": `${JSON.stringify(
    { name: "app", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "app" } } },
    null,
    2
  )}\n`,
  "docker/Dockerfile": "FROM scratch\nCOPY . /app\n",
  "infra/main.tf": "terraform {}\n",
  ".github/actions/setup/action.yml": ACTION("setup"),
  ".github/actions/lint/action.yml": ACTION("lint"),
  ".github/workflows/ci.yml":
    "on: pull_request\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n" +
    "      - uses: ./.github/actions/setup\n      - uses: ./.github/actions/lint\n      - run: npm test\n",
  ".github/ci-kit.json": `${JSON.stringify(CONFIG, null, 2)}\n`,
  ".github/CODEOWNERS": "* @acme/maintainers\ndocs/ @acme/docs\ninfra/ @acme/platform\n",
};

// Fixture git: a fixed identity and dates, and no config but the repository's own.
const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_AUTHOR_DATE: "2026-12-01T10:00:00Z",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_COMMITTER_DATE: "2026-12-01T10:00:00Z",
};

let fixture;
before(() => {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-kinds-"));
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args) => execFileSync("git", args, { cwd: root, env: GIT_ENV, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "init");
  fixture = { root, sha: git("rev-parse", "HEAD") };
});
after(() => rmSync(fixture.root, { recursive: true, force: true }));

/** The context reads, served from the fixture at the asked commit. */
function contextReader() {
  return {
    async identity() {
      return { id: USER_ID, type: "User" };
    },
    async branch(repo, name) {
      return { exists: true, protected: name === "main" };
    },
    async branchRules() {
      return { items: [], complete: true };
    },
    async app() {
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async botUser() {
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async directory() {
      return [{ type: "file", path: ".github/workflows/ci.yml" }];
    },
    async file(repo, sha, path) {
      let found;
      try {
        found = execFileSync("git", ["show", `${sha}:${path}`], { cwd: fixture.root, env: GIT_ENV });
      } catch {
        return null;
      }
      const data = new Uint8Array(found);
      return { bytes: data, blob: gitBlobId(data) };
    },
    async checkRuns() {
      return [];
    },
  };
}

const REMOTE = ["read", "draft.local", "branch.push-draft", "pr.open-draft"];

/** One agent entry granting `kind`: the shared identity, with this kind's capabilities and scopes. */
const grantFor = (kind, { capabilities = REMOTE, allow, deny, policyPaths = [] }) => ({
  ...GRANTS,
  agents: [
    {
      id: "kinds-agent",
      identity: GRANTS.agents[0].identity,
      capabilities,
      kinds: [kind],
      ...(allow ? { local: { allow, ...(deny ? { deny } : {}) } } : {}),
      ...(allow && capabilities.includes("branch.push-draft")
        ? { remote: { allow, ...(deny ? { deny } : {}) }, branches: { prefix: "agent/" } }
        : {}),
      policyPaths,
    },
  ],
});

/**
 * Each kind: the scope planned, the grant that allows it, and whether it leaves the machine (a
 * branch). `accepted: false` records why today's code rejects it (see the header). `wider`: scopes
 * wider than the kind's envelope or than the grant, each with the deny it must get.
 */
const CASES = {
  code: {
    scope: ["src/app.js"],
    grant: { allow: ["src/**"] },
    wider: [
      // An agent instruction file is grantable policy: outside every kind's envelope but `ci`'s.
      { scope: ["src/app.js", "AGENTS.md"], expect: /draft\.local is denied: outside-kind-envelope .*kind code$/ },
      {
        scope: ["src/app.js", "README.md"],
        expect: /draft\.local is denied: path-not-granted .*outside the local grant/,
      },
    ],
  },
  "bug-fix": {
    // The test reproducing the bug, as an exact path in scope (R14, "Contribution kinds").
    scope: ["src/app.js", "test/app.test.js"],
    grant: { allow: ["src/**", "test/**"] },
    wider: [
      { scope: ["src/app.js", "test/app.test.js", "CLAUDE.md"], expect: /outside-kind-envelope .*kind bug-fix$/ },
      { scope: ["src/app.js", "test/app.test.js", "README.md"], expect: /path-not-granted .*outside the local grant/ },
    ],
  },
  refactor: {
    scope: ["src/**"],
    grant: { allow: ["src/**"] },
    wider: [
      { scope: ["src/**", "src/AGENTS.md"], expect: /outside-kind-envelope .*kind refactor$/ },
      // The probe path is inside the grant; the entry reaches its deny list, and the problem names it.
      {
        scope: ["src/**"],
        grant: { allow: ["src/**"], deny: ["src/vendor/**"] },
        expect: /^draft\.local: scope entries outside the local grant: src\/\*\*$/,
      },
    ],
  },
  tests: {
    scope: ["test/**"],
    grant: { allow: ["test/**"] },
    accepted: false,
    wider: [{ scope: ["test/**", "src/**"], grant: { allow: ["test/**", "src/**"] }, expect: /kind tests$/ }],
  },
  documentation: {
    scope: ["docs/**"],
    grant: { allow: ["docs/**"] },
    wider: [
      {
        scope: ["docs/**", "src/**"],
        grant: { allow: ["docs/**", "src/**"] },
        expect: /draft\.local is denied: outside-kind-envelope .*kind documentation$/,
      },
      // README.md is in the envelope (`**/*.md`), not in the grant.
      { scope: ["docs/**", "README.md"], expect: /draft\.local is denied: path-not-granted .*outside the local grant/ },
    ],
  },
  "security-remediation": {
    scope: ["package.json", "package-lock.json"],
    grant: { allow: ["package.json", "package-lock.json"] },
    wider: [
      { scope: ["package.json", "package-lock.json", "AGENTS.md"], expect: /kind security-remediation$/ },
      { scope: ["package.json", "package-lock.json", "src/**"], expect: /path-not-granted .*outside the local grant/ },
    ],
  },
  infrastructure: {
    // The terraform adapter's component root.
    scope: ["infra/**"],
    grant: { allow: ["infra/**"] },
    accepted: false,
    wider: [
      { scope: ["infra/**", "src/**"], grant: { allow: ["infra/**", "src/**"] }, expect: /kind infrastructure$/ },
    ],
  },
  "database-migration": {
    scope: ["db/migrations/**"],
    grant: { allow: ["db/migrations/**"] },
    accepted: false,
    wider: [{ scope: ["db/**"], grant: { allow: ["db/**"] }, expect: /kind database-migration$/ }],
  },
  ci: {
    // Local only: no branch, and only draft.local. A local action, exactly: a planned workflow's
    // lint key and effects can't be known before the change, so a workflow scope is unknown, never
    // allowed. The local scope names it too, since the scope containment check reads only `local`.
    scope: [".github/actions/setup/action.yml"],
    local: true,
    grant: {
      capabilities: ["read", "draft.local"],
      allow: [".github/actions/setup/action.yml"],
      policyPaths: [".github/actions/setup/action.yml"],
    },
    wider: [
      { scope: [".github/actions/setup/action.yml", "src/app.js"], expect: /outside-kind-envelope .*kind ci$/ },
      // Another local action, which the grant's policy paths don't name.
      {
        scope: [".github/actions/setup/action.yml", ".github/actions/lint/action.yml"],
        expect: /draft\.local is denied: path-not-granted .*outside the local grant/,
      },
    ],
  },
  issue: {
    scope: [],
    local: true,
    grant: { capabilities: ["read", "draft.local", "comment"] },
    accepted: false,
    wider: [{ scope: ["docs/guide.md"], expect: /outside-kind-envelope .*kind issue$/, also: /changes no path/ }],
  },
  review: {
    scope: [],
    local: true,
    grant: { capabilities: ["read", "draft.local", "comment"] },
    accepted: false,
    wider: [{ scope: ["docs/guide.md"], expect: /outside-kind-envelope .*kind review$/, also: /changes no path/ }],
  },
  adr: {
    scope: ["docs/adr/**"],
    grant: { allow: ["docs/adr/**"] },
    accepted: false,
    wider: [{ scope: ["docs/**"], grant: { allow: ["docs/**"] }, expect: /kind adr$/ }],
  },
  "release-preparation": {
    // CHANGELOG.md is the envelope's only literal path; its sources don't resolve (see the header).
    scope: ["CHANGELOG.md"],
    grant: { allow: ["CHANGELOG.md"] },
    wider: [
      {
        scope: ["CHANGELOG.md", "src/**"],
        grant: { allow: ["CHANGELOG.md", "src/**"] },
        expect: /kind release-preparation$/,
      },
      {
        scope: ["CHANGELOG.md", "package.json"],
        grant: { allow: ["CHANGELOG.md", "package.json"] },
        expect: /kind release-preparation$/,
      },
    ],
  },
};

const plan = (kind, { scope, grant, local = false }) => {
  const grants = grantFor(kind, grant);
  const task = { issue: 27, kind, scope, ...(local ? {} : { branch: `agent/${kind}` }) };
  return planContribution({
    repository: REPO,
    task,
    root: fixture.root,
    env: {},
    readers: { grants: grantsReader({ base: fixture.sha, grants }), context: contextReader() },
    loadGrants,
  });
};

/** The contract as the golden holds it: the version a placeholder, and the digest over that. */
function stable(contract) {
  const copy = structuredClone(contract);
  copy.ciKit.version = "<ci-kit version>";
  copy.digest = digestOf(copy);
  return copy;
}

const SCHEMA = loadSchema("ci-kit.contribution.v1.json");

describe("ci-kit agent plan: a golden contract for each kind (#27)", () => {
  it("covers every kind the taxonomy names", () => {
    assert.deepEqual(Object.keys(CASES).sort(), KINDS.map((kind) => kind.id).sort());
  });

  for (const [kind, spec] of Object.entries(CASES)) {
    const accepted = spec.accepted !== false;
    it(`${kind}: ${accepted ? "an accepted contract" : "rejected today, recorded as an expected rejection"}`, async () => {
      const { exit, document } = await plan(kind, spec);
      const contract = document.contract;
      assert.ok(contract, `${kind}: a contract`);
      assert.deepEqual(validate(contract, SCHEMA), [], `${kind} against the contract schema`);
      assert.equal(contract.digest, digestOf(contract));
      assert.deepEqual(contract.task.scope, spec.scope);
      assert.deepEqual(document.notes, []);
      if (accepted) {
        assert.deepEqual(document.problems, []);
        assert.equal(exit, 0);
        assert.equal(document.ok, true);
        assert.ok(contract.capabilities.every((capability) => capability.decision === "allow"));
        assertGolden(`agent-contract-${kind}`, stable(contract));
      } else {
        // A real deny of the kind's paths, never an unknown fact.
        assert.equal(exit, 1);
        assert.equal(document.ok, false);
        assert.ok(document.problems.length > 0);
        assert.ok(!document.problems.some((problem) => /context-unknown/.test(problem)), document.problems.join("; "));
        assertGolden(`agent-contract-${kind}`, {
          expected: "rejection",
          exit,
          problems: document.problems,
          contract: stable(contract),
        });
      }
    });
  }
});

describe("ci-kit agent plan: a scope wider than the kind's envelope or the grant, per kind (#27)", () => {
  for (const [kind, spec] of Object.entries(CASES)) {
    it(`${kind}: rejects ${spec.wider.map((wider) => JSON.stringify(wider.scope)).join(" and ")}`, async () => {
      for (const wider of spec.wider) {
        const { exit, document } = await plan(kind, { ...spec, scope: wider.scope, grant: wider.grant ?? spec.grant });
        const shown = `${JSON.stringify(wider.scope)}: ${document.problems.join("; ")}`;
        assert.equal(exit, 1, shown);
        assert.equal(document.ok, false);
        assert.ok(document.contract, shown);
        assert.deepEqual(document.contract.task.scope, wider.scope);
        assert.ok(
          document.problems.some((problem) => wider.expect.test(problem)),
          shown
        );
        if (wider.also)
          assert.ok(
            document.problems.some((problem) => wider.also.test(problem)),
            shown
          );
        // A rejection, not an unknown: no fact was missing.
        assert.ok(!document.problems.some((problem) => /context-unknown/.test(problem)), shown);
        assert.deepEqual(document.notes, [], shown);
      }
    });
  }
});
