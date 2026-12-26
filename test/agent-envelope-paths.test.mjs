// The four contribution kinds whose envelope is only sources (`tests`, `infrastructure`,
// `database-migration`, `adr`) get the same decision on every path that decides a mutation (#27):
// planning (`agent plan`), authorization (`agent authorize`), the audit (`agent check`) and pre-write
// revalidation (src/agent/revalidate.mjs). Each resolves the kind's envelope sources at the commit the
// trusted grants were read at (src/agent/context.mjs, `envelopeAtBase`), never at the head, from the
// working tree, or at an event's own base.
//
// One real clone per case and fake GitHub readers (test/agent-history-fixtures.mjs). Fail closed: a
// source that resolves to nothing denies as `outside-kind-envelope`; one that can't be read or is
// incomplete denies as `context-unknown`, which the audit reports `unknown`, never `deny`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { agentCheck } from "../src/agent/check.mjs";
import { authorize } from "../src/agent/authorize.mjs";
import { runAgent } from "../src/agent/command.mjs";
import { envelopeAtBase, envelopeResolver } from "../src/agent/context.mjs";
import { RESOLVED_SOURCES, resolveEnvelopeSources } from "../src/agent/envelope.mjs";
import { gitBlobId, loadGrants } from "../src/agent/grants.mjs";
import { planContribution } from "../src/agent/plan-command.mjs";
import { confirm, revalidate } from "../src/agent/revalidate.mjs";
import { inScope, parseScope } from "../src/agent/scope.mjs";
import { kindOf } from "../src/agent/taxonomy.mjs";
import { parseConfig } from "../src/config.mjs";
import {
  ASSUMED,
  BRANCH,
  REPO,
  USER_ID,
  WORKFLOW,
  activityReader,
  cloneContextReader,
  commit,
  git,
  grantsReader,
  pullOf,
  scenario,
} from "./agent-history-fixtures.mjs";
import { added, draft, local, policyOf } from "./agent-fixtures.mjs";
import { assertContract, capture, gitRepository, temp } from "./cli-helpers.mjs";

const CONFIG = {
  version: 1,
  jobs: { test: { paths: ["**"] } },
  components: [
    { adapter: "docker", include: ["docker"] },
    { adapter: "terraform", include: ["infra"] },
  ],
  migrationDirectories: ["db/migrations"],
  adrDirectory: "docs/adr",
};
const CONFIG_TEXT = `${JSON.stringify(CONFIG, null, 2)}\n`;

// The base: something in each sourced kind's envelope, and something outside all of them.
const BASE = {
  "README.md": "# app\n",
  "docs/guide.md": "# Guide\n",
  "docs/adr/0001-record-decisions.md": "# 1. Record decisions\n",
  "db/migrations/0001_init.sql": "create table t (id integer);\n",
  "db/seed.sql": "insert into t values (1);\n",
  "src/app.js": "export const app = 1;\n",
  "test/app.test.js": 'import "../src/app.js";\n',
  "docker/Dockerfile": "FROM scratch\nCOPY . /app\n",
  "infra/main.tf": "terraform {}\n",
  ".github/workflows/ci.yml": WORKFLOW,
  ".github/ci-kit.json": CONFIG_TEXT,
};

// Per kind: a change inside its envelope, one outside it (inside the grant, so only the envelope
// decides), and the next commit of each, for revalidation's push.
const KINDS = {
  tests: {
    inside: { "test/app.test.js": 'import "../src/app.js";\n// one\n' },
    outside: { "src/app.test.js": "// a test outside a test directory\n" },
  },
  infrastructure: {
    inside: { "infra/main.tf": "terraform {}\n# one\n" },
    outside: { "src/app.js": "export const app = 2;\n" },
  },
  "database-migration": {
    inside: { "db/migrations/0002_add.sql": "alter table t add column n integer;\n" },
    outside: { "db/seed.sql": "insert into t values (2);\n" },
  },
  adr: {
    inside: { "docs/adr/0002-use-envelopes.md": "# 2. Use envelopes\n" },
    outside: { "docs/guide.md": "# Guide\n\nOne.\n" },
  },
};
const SOURCED = Object.keys(KINDS);
const ALLOW = ["test/**", "src/**", "infra/**", "docker/**", "db/**", "docs/**"];

const grantFor = (kind) => ({
  version: 1,
  agents: [
    {
      id: "kind-agent",
      identity: { type: "user", userId: USER_ID },
      capabilities: ["read", "draft.local", "branch.push-draft", "pr.open-draft", "pr.update-draft"],
      kinds: [kind],
      local: { allow: ALLOW, deny: [] },
      remote: { allow: ALLOW },
      policyPaths: [],
      branches: { prefix: "agent/docs/" },
    },
  ],
});

const again = (files) => Object.fromEntries(Object.entries(files).map(([path, text]) => [path, `${text}// two\n`]));

/** The clone: M0 is BASE, C1 and C2 the agent's two commits of `files`, C3 the next one. */
function clone(files, { initial = {}, ...options } = {}) {
  // `initial` adds to BASE, never replaces it.
  const c = scenario({
    ...options,
    initial: { ...BASE, ...initial },
    first: files,
    second: again(files),
  });
  git(c.root, "switch", "-q", BRANCH);
  c.C3 = commit(c.root, again(again(files)), "three");
  return c;
}

/** The context reads, from the clone at the asked commit; `config` replaces the config's answer. */
function contextOf(c, { config } = {}) {
  const reader = cloneContextReader(c.root, { protectedBranches: { main: true } });
  return {
    ...reader,
    async app() {
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async botUser() {
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async checkRuns() {
      return [];
    },
    async file(repo, sha, path) {
      if (config !== undefined && path === ".github/ci-kit.json") return config;
      return reader.file(repo, sha, path);
    },
  };
}

const pullFor = (c, kind) =>
  pullOf(c, { body: `Change.\n\nci-kit-kind: ${kind}\n`, labels: [`ci-kit/kind:${kind}`], head: c.C2 });

/** A pull request read again answers as the listing did (test/agent-revalidate.test.mjs, `steady`). */
const steady = (pull) => ({
  pull,
  pulls: { status: "complete", reason: null, pulls: [pull] },
  pullRequestOf: (n) => (n === pull.number ? { status: "complete", pull } : undefined),
});

/**
 * Every path's decision for `kind` over clone `c`, the grants read at `trusted`. `root` is the clone
 * the paths read (default `c.root`); the GitHub readers always answer from `c.root`, as the API sees
 * the whole repository whatever the checkout holds.
 */
async function decide(c, kind, { trusted = c.M0, scope, config, root = c.root } = {}) {
  const grants = grantFor(kind);
  const readers = () => ({
    grants: grantsReader({ base: trusted, grants }),
    context: contextOf(c, { config }),
    activity: activityReader(c, steady(pullFor(c, kind))),
  });
  const planned = await planContribution({
    repository: REPO,
    task: { issue: 27, kind, scope, branch: BRANCH },
    root,
    env: {},
    readers: readers(),
    loadGrants,
  });
  const authorized = await capture(runAgent, {
    argv: [
      "authorize",
      "--action",
      "branch.push-draft",
      "--kind",
      kind,
      "--base",
      c.M0,
      "--head",
      c.C2,
      "--branch",
      BRANCH,
      "--json",
    ],
    env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
    root,
    reader: readers().context,
    grantsReader: readers().grants,
  });
  assertContract("agent", authorized.json);
  const audited = await agentCheck({
    repository: REPO,
    number: 7,
    root,
    readers: readers(),
    env: {},
    assumptions: ASSUMED,
    loadGrants,
  });
  assertContract("agent-check", audited.document);
  const revalidated = await revalidate({
    repository: REPO,
    actor: { type: "user", id: USER_ID, authenticatedBy: "user-token" },
    write: { type: "push", branch: BRANCH, expectedHead: c.C2, head: c.C3, kind },
    root,
    readers: readers(),
    assumptions: ASSUMED,
    loadGrants,
  });
  return { planned, authorized, audited, revalidated };
}

const reasonsOf = ({ planned, authorized, audited, revalidated }) => ({
  plan: planned.document.ok ? "allow" : planned.document.problems.join("\n"),
  authorize: authorized.json.authorization.decision === "allow" ? "allow" : authorized.json.authorization.reason,
  check: audited.document.verdict,
  checkReasons: audited.document.decisions.filter((d) => d.decision !== "allow").map((d) => d.reason),
  revalidate: revalidated.decision,
  revalidateReasons: revalidated.checks.filter((x) => x.decision !== "allow").map((x) => x.reason),
});

describe("the sourced kinds: one decision across plan, authorize, check and revalidation (#27)", () => {
  for (const kind of SOURCED) {
    it(`${kind}: a change inside the envelope is allowed on every path`, async () => {
      const c = clone(KINDS[kind].inside);
      const got = reasonsOf(await decide(c, kind, { scope: Object.keys(KINDS[kind].inside) }));
      assert.deepEqual(
        { plan: got.plan, authorize: got.authorize, check: got.check, revalidate: got.revalidate },
        { plan: "allow", authorize: "allow", check: "allow", revalidate: "allow" },
        JSON.stringify(got, null, 2)
      );
    });

    it(`${kind}: a change outside the envelope is denied as outside-kind-envelope on every path`, async () => {
      const c = clone(KINDS[kind].outside);
      const got = reasonsOf(await decide(c, kind, { scope: Object.keys(KINDS[kind].outside) }));
      assert.match(got.plan, new RegExp(`outside-kind-envelope .*kind ${kind}`), JSON.stringify(got, null, 2));
      assert.equal(got.authorize, "outside-kind-envelope");
      assert.equal(got.check, "deny");
      assert.ok(got.checkReasons.includes("outside-kind-envelope"), JSON.stringify(got.checkReasons));
      assert.equal(got.revalidate, "deny");
      assert.ok(got.revalidateReasons.includes("outside-kind-envelope"), JSON.stringify(got.revalidateReasons));
    });
  }

  it("names the envelope sources it read in the authorization record's context digest", async () => {
    // The same change and grant, with and without the adr source: the context digests differ, so a
    // record says which envelope it was decided against.
    const c = clone(KINDS.adr.inside);
    const withSource = await decide(c, "adr", { scope: ["docs/adr/**"] });
    const noDirectory = JSON.stringify({ ...CONFIG, adrDirectory: null });
    const data = new TextEncoder().encode(noDirectory);
    const without = await decide(c, "adr", { scope: ["docs/adr/**"], config: { bytes: data, blob: gitBlobId(data) } });
    assert.equal(without.authorized.json.authorization.reason, "outside-kind-envelope");
    assert.notEqual(
      withSource.authorized.json.authorization.digests.context,
      without.authorized.json.authorization.digests.context
    );
  });
});

describe("the sourced kinds: the envelope is the trusted base's, never the head's (#27, historical)", () => {
  it("tests: a test directory the branch itself creates doesn't widen the envelope", async () => {
    const files = { "src/tests/new.test.js": "// in a directory only the head has\n" };
    const got = reasonsOf(await decide(clone(files), "tests", { scope: ["src/tests/**"] }));
    assert.match(got.plan, /outside-kind-envelope/);
    assert.equal(got.authorize, "outside-kind-envelope");
    assert.equal(got.check, "deny");
    assert.equal(got.revalidate, "deny");
  });

  it("adr: a head that edits the config to move adrDirectory is judged by the base's config", async () => {
    // The head names src as the ADR directory and writes there. The config is a policy path, which no
    // grant here names, and the base's adrDirectory doesn't hold src: never allowed.
    const files = {
      ".github/ci-kit.json": `${JSON.stringify({ ...CONFIG, adrDirectory: "src" }, null, 2)}\n`,
      "src/0002-adr.md": "# 2\n",
    };
    const c = clone(files);
    const got = reasonsOf(await decide(c, "adr", { scope: ["src/**"] }));
    assert.notEqual(got.plan, "allow");
    assert.notEqual(got.authorize, "allow");
    assert.notEqual(got.check, "allow");
    assert.notEqual(got.revalidate, "allow");
    // And the envelope those paths were given is the base's: the clone's checkout (C3) names src, the
    // trusted commit's config names docs/adr, and only the latter is read.
    const data = new TextEncoder().encode(CONFIG_TEXT);
    const base = { configPath: ".github/ci-kit.json", config: { bytes: data, blob: gitBlobId(data) } };
    assert.match(git(c.root, "show", "HEAD:.github/ci-kit.json"), /"adrDirectory": "src"/);
    assert.deepEqual(envelopeResolver({ clone: c.root, commit: c.M0, base }).of("adr").sources, {
      "config.adr-directory": ["docs/adr/**"],
    });
    const record = (await decide(clone({ "src/0002-adr.md": "# 2\n" }), "adr", { scope: ["src/**"] })).authorized;
    assert.equal(record.json.authorization.reason, "outside-kind-envelope");
  });

  it("adr: every path reads the envelope at the commit the current grants were read at", async () => {
    // main moves on (M1) and renames the ADR directory. The current grants are M1's: a change to the
    // old directory, inside the envelope at the pull request's base M0, is outside the current one, on
    // every path. The audit says only that it is outside the current grant (withinCurrentGrant false).
    const moved = `${JSON.stringify({ ...CONFIG, adrDirectory: "docs/decisions" }, null, 2)}\n`;
    const c = clone(KINDS.adr.inside, {
      advance: { ".github/ci-kit.json": moved, "docs/decisions/README.md": "# ADRs\n" },
    });
    const at = await decide(c, "adr", { trusted: c.M1, scope: ["docs/adr/**"] });
    const got = reasonsOf(at);
    assert.match(got.plan, /outside-kind-envelope/);
    assert.equal(got.authorize, "outside-kind-envelope");
    assert.equal(got.check, "deny");
    const denied = at.audited.document.decisions.filter((d) => d.reason === "outside-kind-envelope");
    assert.ok(denied.length > 0 && denied.every((d) => d.withinCurrentGrant === false));
    assert.equal(got.revalidate, "deny");
    // At M0, the same change is inside.
    const before = reasonsOf(await decide(c, "adr", { trusted: c.M0, scope: ["docs/adr/**"] }));
    assert.equal(before.authorize, "allow");
  });
});

describe("the sourced kinds: an envelope source that can't be read is unknown, never a deny or an allow (#27)", () => {
  for (const kind of ["database-migration", "adr", "infrastructure"]) {
    it(`${kind}: a base config that doesn't match its blob id denies as context-unknown, and the audit says unknown`, async () => {
      const data = new TextEncoder().encode(CONFIG_TEXT);
      const config = { bytes: data, blob: "0".repeat(40) };
      const c = clone(KINDS[kind].inside);
      const at = await decide(c, kind, { scope: Object.keys(KINDS[kind].inside), config });
      const record = at.authorized.json.authorization;
      assert.equal(record.decision, "deny");
      assert.equal(record.reason, "context-unknown");
      assert.match(record.fact, /^envelopeSources\./);
      assert.ok(at.authorized.json.notes.some((note) => /envelope source .* is unknown/.test(note)));
      assert.equal(at.audited.document.verdict, "unknown");
      assert.ok(at.audited.document.decisions.every((d) => d.reason !== "outside-kind-envelope"));
      const got = reasonsOf(at);
      assert.equal(got.revalidate, "deny");
      assert.ok(got.revalidateReasons.includes("context-unknown"), JSON.stringify(got.revalidateReasons));
      assert.match(got.plan, /context-unknown|envelope source .* is unknown/, got.plan);
    });
  }

  it("adr: a base config that isn't valid UTF-8 is unread on every path, never decoded leniently", async () => {
    // The same config with a `$schema` string, valid and then with one byte that isn't UTF-8. Planning
    // decodes the config strictly; authorize, check and revalidation must too, so a lenient decode
    // can't let them allow what the plan rejects.
    const withSchema = (bytes) => {
      const text = `${JSON.stringify({ $schema: "x#", ...CONFIG }, null, 2)}\n`;
      const data = new TextEncoder().encode(text);
      if (bytes !== undefined) data[data.indexOf(0x23)] = bytes;
      return { bytes: data, blob: gitBlobId(data) };
    };
    const c = clone(KINDS.adr.inside);
    const scope = Object.keys(KINDS.adr.inside);
    // Control: the valid bytes are allowed on every path.
    const control = reasonsOf(await decide(c, "adr", { scope, config: withSchema() }));
    assert.deepEqual(
      { plan: control.plan, authorize: control.authorize, check: control.check, revalidate: control.revalidate },
      { plan: "allow", authorize: "allow", check: "allow", revalidate: "allow" },
      JSON.stringify(control, null, 2)
    );
    const at = await decide(c, "adr", { scope, config: withSchema(0xff) });
    const got = reasonsOf(at);
    assert.notEqual(got.plan, "allow", JSON.stringify(got));
    assert.equal(at.authorized.json.authorization.reason, "context-unknown");
    assert.equal(at.authorized.json.authorization.fact, "envelopeSources.config.adr-directory");
    assert.equal(got.check, "unknown", JSON.stringify(got));
    assert.ok(!got.checkReasons.includes("outside-kind-envelope"), JSON.stringify(got.checkReasons));
    assert.equal(got.revalidate, "deny", JSON.stringify(got));
    assert.ok(got.revalidateReasons.includes("context-unknown"), JSON.stringify(got.revalidateReasons));
  });

  it("tests: a trusted commit only the clone lacks makes the envelope source, and nothing else, unknown", async () => {
    // A shallow CI checkout: main has moved on to M1, which GitHub holds and serves, but the clone the
    // paths read was fetched without it. Every API read at M1 succeeds (grants, workflows, config),
    // so the one thing that can fail is the envelope listing, which reads the clone at M1. M1 adds a
    // test inside the test directory, so the branch being behind main changes nothing else.
    const c = clone(KINDS.tests.inside, { advance: { "test/other.test.js": "// main moved on\n" } });
    const partial = temp();
    git(partial, "clone", "-q", "--no-local", "--single-branch", "--branch", BRANCH, c.root, ".");
    assert.ok(!git(partial, "rev-list", "--all").includes(c.M1), "the clone must not hold M1");
    const scope = Object.keys(KINDS.tests.inside);

    // Positive control: the same change, grants and API reads, with a clone that holds M1, is allowed
    // on every path. Without it the denial below could come from anything else this setup breaks.
    const control = await decide(c, "tests", { trusted: c.M1, scope });
    assert.deepEqual(
      {
        authorize: reasonsOf(control).authorize,
        check: reasonsOf(control).check,
        revalidate: reasonsOf(control).revalidate,
      },
      { authorize: "allow", check: "allow", revalidate: "allow" },
      JSON.stringify(reasonsOf(control), null, 2)
    );

    assert.ok(
      control.revalidated.checks.every((x) => x.notes === undefined),
      "notes appear only on a deny on an envelope source"
    );

    const at = await decide(c, "tests", { trusted: c.M1, scope, root: partial });
    const got = reasonsOf(at);
    // authorize: denied on the envelope source itself, not on the config path or the policy paths.
    const record = at.authorized.json.authorization;
    assert.equal(record.decision, "deny");
    assert.equal(record.reason, "context-unknown");
    assert.equal(record.fact, "envelopeSources.discovery.test-directories");
    assert.ok(
      at.authorized.json.notes.some((note) => /can't be listed/.test(note)),
      JSON.stringify(at.authorized.json.notes)
    );
    assert.ok(!at.authorized.json.notes.some((note) => /policy paths are unknown/.test(note)));
    // check: unknown, never a deny that claims the change was outside the grant or the envelope.
    assert.equal(got.check, "unknown", JSON.stringify(got));
    assert.ok(!got.checkReasons.includes("outside-kind-envelope"), JSON.stringify(got.checkReasons));
    assert.ok(at.audited.document.notes.some((note) => /can't be listed/.test(note)));
    const unknowns = at.audited.document.decisions.filter((d) => d.decision === "unknown");
    assert.ok(unknowns.length > 0, JSON.stringify(at.audited.document.decisions));
    assert.ok(
      unknowns.some((d) => d.authorization?.fact === "envelopeSources.discovery.test-directories"),
      JSON.stringify(unknowns.map((d) => ({ reason: d.reason, fact: d.authorization?.fact ?? null })))
    );
    assert.ok(!at.audited.document.notes.some((note) => /policy paths are unknown/.test(note)));
    // revalidation: denied on the same fact, and the check says why the source is unknown.
    assert.equal(got.revalidate, "deny", JSON.stringify(got));
    const push = at.revalidated.checks.find((x) => x.check === "push");
    assert.equal(push.reason, "context-unknown");
    assert.equal(push.authorization.fact, "envelopeSources.discovery.test-directories");
    assert.ok(
      push.notes.some((note) => /can't be listed/.test(note)),
      JSON.stringify(push)
    );
    // Only the denied source's note, never the kind's other notes (the graph's, say).
    assert.ok(
      push.notes.every((note) => note.includes("envelope source discovery.test-directories ")),
      JSON.stringify(push.notes)
    );
    assert.ok(
      at.revalidated.reasons.some((r) => /^push: context-unknown \(.*can't be listed/.test(r)),
      JSON.stringify(at.revalidated.reasons)
    );
  });

  it("tests: confirm keeps the denied source's note on the check it denies (#150 review)", async () => {
    // confirm, after a write, judges the cumulative change with the same evaluator as revalidate:
    // a deny on an envelope source carries that source's note, and a control allows.
    const c = clone(KINDS.tests.inside, { advance: { "test/other.test.js": "// main moved on\n" } });
    const partial = temp();
    git(partial, "clone", "-q", "--no-local", "--single-branch", "--branch", BRANCH, c.root, ".");
    const confirmed = (root) =>
      confirm({
        repository: REPO,
        actor: { type: "user", id: USER_ID, authenticatedBy: "user-token" },
        branch: BRANCH,
        head: c.C2,
        kind: "tests",
        root,
        readers: {
          grants: grantsReader({ base: c.M1, grants: grantFor("tests") }),
          context: contextOf(c),
          activity: activityReader(c, steady(pullFor(c, "tests"))),
        },
        assumptions: ASSUMED,
        loadGrants,
      });
    const control = await confirmed(c.root);
    assert.equal(control.decision, "allow", JSON.stringify(control.reasons));
    assert.ok(
      control.checks.every((x) => x.notes === undefined),
      JSON.stringify(control.checks)
    );
    const at = await confirmed(partial);
    assert.equal(at.decision, "deny", JSON.stringify(at.reasons));
    const cumulative = at.checks.find((x) => x.check === "cumulative");
    assert.equal(cumulative.reason, "context-unknown", JSON.stringify(cumulative));
    assert.equal(cumulative.authorization.fact, "envelopeSources.discovery.test-directories");
    assert.ok(
      cumulative.notes.some((note) => /can't be listed/.test(note)),
      JSON.stringify(cumulative)
    );
    assert.ok(
      cumulative.notes.every((note) => note.includes("envelope source discovery.test-directories ")),
      JSON.stringify(cumulative.notes)
    );
  });

  it("tests: grants read at a commit neither GitHub nor the clone holds still fail closed (not the envelope)", async () => {
    // A general fail-closed result, kept apart from the case above: here the base reads fail first,
    // so the deny names a base fact, never the envelope source.
    const c = clone(KINDS.tests.inside);
    const at = await decide(c, "tests", { trusted: "f".repeat(40), scope: Object.keys(KINDS.tests.inside) });
    const got = reasonsOf(at);
    assert.equal(got.authorize, "context-unknown", JSON.stringify(got));
    assert.doesNotMatch(at.authorized.json.authorization.fact, /^envelopeSources\./);
    assert.equal(got.check, "unknown", JSON.stringify(got));
    assert.ok(!got.checkReasons.includes("outside-kind-envelope"), JSON.stringify(got.checkReasons));
    assert.equal(got.revalidate, "deny", JSON.stringify(got));
    assert.ok(got.revalidateReasons.includes("context-unknown"), JSON.stringify(got.revalidateReasons));
  });

  it("tests: the envelope listing ignores the caller's GIT_DIR on every path (#148 review)", async () => {
    // A GIT_DIR naming another repository, one without the trusted commit, must not choose what is
    // listed: the listing still reads the clone at the trusted commit, as the changed-object reads do.
    const c = clone(KINDS.tests.inside);
    const other = gitRepository({ "README.md": "# other\n" });
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      // Control: the variable is set and does move a plain git call to the other repository.
      // Only the tested GIT_DIR: no other inherited GIT_* variable may move the control's git.
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
      const seen = execFileSync("git", ["rev-list", "--all"], {
        cwd: c.root,
        encoding: "utf8",
        env: { ...env, GIT_DIR: process.env.GIT_DIR },
      });
      assert.ok(!seen.includes(c.M0), "GIT_DIR must point git elsewhere");
      const { sources, notes } = envelopeAtBase({ clone: c.root, commit: c.M0, base: {}, kind: "tests" });
      assert.deepEqual(sources, { "discovery.test-directories": ["test/**"] }, JSON.stringify(notes));
      // agent plan lists the same way, so it accepts the change too.
      const planned = await planContribution({
        repository: REPO,
        task: { issue: 27, kind: "tests", scope: Object.keys(KINDS.tests.inside), branch: BRANCH },
        root: c.root,
        env: {},
        readers: {
          grants: grantsReader({ base: c.M0, grants: grantFor("tests") }),
          context: contextOf(c),
          activity: activityReader(c, steady(pullFor(c, "tests"))),
        },
        loadGrants,
      });
      assert.ok(
        !planned.document.problems.some((p) => /envelopeSources\./.test(p)),
        planned.document.problems.join("\n")
      );
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("tests: a trusted commit the clone doesn't hold can't be listed, so the source is unknown", () => {
    const c = clone(KINDS.tests.inside);
    const { sources, notes } = envelopeAtBase({ clone: c.root, commit: "f".repeat(40), base: {}, kind: "tests" });
    assert.deepEqual(sources, { "discovery.test-directories": "unknown" });
    assert.ok(notes.some((note) => /can't be listed/.test(note)));
  });

  // 2.0 refuses a config without version (#44), so a base config that lacks it can't name the
  // config's directories: those sources are unknown, never an empty or a guessed envelope.
  it("a base config without version leaves the config's directories unknown (2.0)", () => {
    const { version, ...legacy } = CONFIG;
    assert.equal(version, 1);
    // The base's config as agent authorize reads it: its bytes and their blob id.
    const baseWith = (text) => {
      const bytes = new TextEncoder().encode(text);
      return { configPath: ".github/ci-kit.json", config: { bytes, blob: gitBlobId(bytes) } };
    };
    for (const [kind, source, directory] of [
      ["database-migration", "config.migration-directories", "db/migrations/**"],
      ["adr", "config.adr-directory", "docs/adr/**"],
    ]) {
      const c = clone(KINDS[kind].inside);
      // Control: the same base config with the key resolves the directory.
      const versioned = envelopeAtBase({ clone: c.root, commit: c.M0, base: baseWith(CONFIG_TEXT), kind });
      assert.deepEqual(versioned.sources, { [source]: [directory] }, JSON.stringify(versioned.notes));
      const { sources, notes } = envelopeAtBase({
        clone: c.root,
        commit: c.M0,
        base: baseWith(`${JSON.stringify(legacy, null, 2)}\n`),
        kind,
      });
      assert.deepEqual(sources, { [source]: "unknown" }, JSON.stringify(notes));
      assert.ok(
        notes.some((note) => /the base's config can't be read: .*version is required/.test(note)),
        JSON.stringify(notes)
      );
    }
  });
});

describe("the sourced kinds: the actual changed objects are judged on every path (#27)", () => {
  // Each change is made by hand on the agent's branch after BASE; every path gets one decision.
  const variants = {
    "a rename out of the test directory": (root) => git(root, "mv", "test/app.test.js", "src/app.test.js"),
    "a rename into the test directory": (root) => git(root, "mv", "src/app.js", "test/app.js"),
    "a deletion inside the test directory": (root) => git(root, "rm", "-q", "test/app.test.js"),
    "a deletion outside it": (root) => git(root, "rm", "-q", "src/app.js"),
    "a symbolic link inside it": (root) => symlinkSync("../src/app.js", join(root, "test/link.js")),
    "a mode change inside it": (root) => {
      git(root, "update-index", "--chmod=+x", "--", "test/app.test.js");
      return "staged";
    },
    "a submodule inside it": (root) => {
      git(root, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},test/vendored`);
      return "staged";
    },
  };
  /** The clone with C1 = the variant, C2 = C1 plus a byte inside the test directory, C3 one more. */
  function variantClone(make) {
    const root = gitRepository(BASE);
    const c = { root, M0: git(root, "rev-parse", "HEAD"), M1: null };
    git(root, "switch", "-qc", BRANCH);
    // A variant that stages its own index entry (a mode, a gitlink) returns "staged": git add -A
    // would read the worktree back over it.
    if (make(root) !== "staged") git(root, "add", "-A");
    git(root, "commit", "-qm", "variant");
    c.C1 = git(root, "rev-parse", "HEAD");
    // C2 and C3 stage only the file they write, so the variant's index entry (a gitlink with no
    // directory, a mode the worktree doesn't have) stays in every later tree.
    const next = (text, message) => {
      mkdirSync(join(root, "test"), { recursive: true });
      writeFileSync(join(root, "test/extra.test.js"), text);
      git(root, "add", "--", "test/extra.test.js");
      git(root, "commit", "-qm", message);
      return git(root, "rev-parse", "HEAD");
    };
    c.C2 = next("// two\n", "two");
    c.C3 = next("// three\n", "three");
    return c;
  }

  for (const [name, make] of Object.entries(variants)) {
    it(`tests: ${name} gets the same decision from authorize, check and revalidation`, async () => {
      const c = variantClone(make);
      const at = await decide(c, "tests", { scope: ["test/**"] });
      const got = reasonsOf(at);
      // A deletion and an executable bit inside the envelope change only regular files there
      // (R15's file modes are 100644 and 100755): allowed. Everything else is denied.
      const allowed = ["a deletion inside the test directory", "a mode change inside it"].includes(name);
      assert.equal(got.authorize === "allow", allowed, `${name}: ${JSON.stringify(got)}`);
      assert.equal(got.check === "allow", allowed, `${name}: ${JSON.stringify(got)}`);
      assert.equal(got.revalidate === "allow", allowed, `${name}: ${JSON.stringify(got)}`);
      if (!allowed) {
        // The audit and revalidation deny for the reason authorize gives the same objects.
        assert.ok(got.checkReasons.includes(got.authorize), `${name}: ${JSON.stringify(got)}`);
        assert.ok(got.revalidateReasons.includes(got.authorize), `${name}: ${JSON.stringify(got)}`);
      }
    });
  }
});

describe("resolveEnvelopeSources: properties (#27)", () => {
  const segment = fc.stringMatching(/^[a-z][a-z0-9_-]{0,6}$/);
  const dir = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join("/"));
  const testName = fc.constantFrom("test", "tests", "__tests__", "spec", "specs");
  const listing = fc
    .array(
      fc.oneof(
        fc.tuple(dir, segment).map(([d, f]) => `${d}/${f}.js`),
        fc.tuple(fc.option(dir, { nil: "" }), testName, segment).map(([d, t, f]) => `${d ? `${d}/` : ""}${t}/${f}.js`)
      ),
      { maxLength: 20 }
    )
    .map((files) => [...new Set(files)]);

  it("resolves only subtree entries of directories its inputs name, never a catch-all", async () => {
    await fc.assert(
      fc.property(listing, fc.array(dir, { maxLength: 3 }), fc.option(dir, { nil: null }), (files, migrations, adr) => {
        const config = parseConfig(
          JSON.stringify({
            version: 1,
            jobs: { t: { paths: ["**"] } },
            migrationDirectories: migrations,
            adrDirectory: adr,
          })
        );
        for (const kind of SOURCED) {
          const { sources } = resolveEnvelopeSources({ kind, config, graph: [], listFiles: () => files });
          for (const [name, entries] of Object.entries(sources)) {
            assert.ok(kindOf(kind).envelope.sources.includes(name), `${kind} ${name}`);
            assert.ok(Array.isArray(entries) && entries.length > 0, `${kind} ${name}`);
            for (const entry of entries) {
              assert.match(entry, /^[^*]+\/\*\*$/);
              assert.notEqual(entry, "**");
              const at = entry.slice(0, -3);
              const named =
                name === "discovery.test-directories"
                  ? files.some((file) => file.startsWith(`${at}/`))
                  : name === "config.migration-directories"
                    ? migrations.includes(at)
                    : adr === at;
              assert.ok(named, `${kind}: ${entry}`);
            }
          }
        }
      })
    );
  });

  it("is unknown, for exactly the asked kind's sources, whenever an input can't be read", async () => {
    const failing = () => {
      throw new Error("no listing");
    };
    await fc.assert(
      fc.property(
        fc.constantFrom(...SOURCED, "code", "documentation", "ci", "issue"),
        fc.boolean(),
        fc.boolean(),
        (kind, noConfig, incomplete) => {
          const config = noConfig ? null : parseConfig(JSON.stringify({ version: 1, jobs: { t: { paths: ["**"] } } }));
          const graphUnknown = incomplete
            ? [
                { ecosystem: "docker", dir: "d" },
                { ecosystem: "terraform", dir: "t" },
              ]
            : [];
          const { sources } = resolveEnvelopeSources({ kind, config, graph: [], graphUnknown, listFiles: failing });
          const wanted = (kindOf(kind)?.envelope.sources ?? []).filter((name) => RESOLVED_SOURCES.includes(name));
          for (const name of Object.keys(sources)) assert.ok(wanted.includes(name), `${kind}: ${name}`);
          if (kind === "tests") assert.equal(sources["discovery.test-directories"], "unknown");
          if (kind === "infrastructure" && incomplete) {
            assert.equal(sources["adapter-roots.docker"], "unknown");
            assert.equal(sources["adapter-roots.terraform"], "unknown");
          }
          if (noConfig && (kind === "adr" || kind === "database-migration")) {
            assert.ok(Object.values(sources).every((value) => value === "unknown"));
            assert.equal(Object.keys(sources).length, 1);
          }
        }
      )
    );
  });

  it("the evaluator never allows a sourced kind's mutation on an unknown source, whatever the paths", async () => {
    // A real loaded policy (test/agent-fixtures.mjs), so the only thing that differs between the
    // control and the case is the envelope: resolved, every path is allowed; unknown, every path is
    // denied as context-unknown on that source, never on anything else.
    const actor = { type: "user", id: USER_ID, authenticatedBy: "user-token" };
    const path = fc
      .tuple(fc.constantFrom(...ALLOW.map((entry) => entry.slice(0, -3))), segment)
      .map(([d, f]) => `${d}/${f}.txt`);
    await fc.assert(
      fc.property(fc.constantFrom(...SOURCED), fc.array(path, { minLength: 1, maxLength: 4 }), (kind, paths) => {
        const names = kindOf(kind).envelope.sources.filter((name) => RESOLVED_SOURCES.includes(name));
        const request = draft(
          [...new Set(paths)].map((p) => added(p)),
          kind
        );
        const decided = (value) =>
          authorize(
            policyOf(grantFor(kind)),
            local({ actor, envelopeSources: Object.fromEntries(names.map((name) => [name, value])) }),
            request
          );
        const resolved = decided(ALLOW);
        assert.equal(resolved.decision, "allow", `${kind}: ${resolved.reason} ${resolved.fact}`);
        const unknown = decided("unknown");
        assert.equal(unknown.decision, "deny");
        assert.equal(unknown.reason, "context-unknown");
        assert.match(unknown.fact, /^envelopeSources\./);
      })
    );
  });

  it("a resolved envelope holds exactly the paths under its directories", async () => {
    await fc.assert(
      fc.property(listing, dir, segment, (files, probeDir, name) => {
        const { sources } = resolveEnvelopeSources({
          kind: "tests",
          config: null,
          graph: null,
          listFiles: () => files,
        });
        const entries = sources["discovery.test-directories"];
        const probe = `${probeDir}/${name}.js`;
        const held = Array.isArray(entries) && inScope({ allow: parseScope(entries).entries, deny: [] }, probe);
        const under = Array.isArray(entries) && entries.some((entry) => probe.startsWith(entry.slice(0, -2)));
        assert.equal(held, under, `${probe} in ${JSON.stringify(entries)}`);
      })
    );
  });
});

describe("the sourced kinds: the graph is read in isolation (#27)", () => {
  const baseOf = () => {
    const data = new TextEncoder().encode(CONFIG_TEXT);
    return { configPath: ".github/ci-kit.json", config: { bytes: data, blob: gitBlobId(data) } };
  };
  const both = { "adapter-roots.docker": ["docker/**"], "adapter-roots.terraform": ["infra/**"] };

  it("infrastructure: the graph ignores the caller's GIT_DIR, as the listing does", () => {
    const c = clone(KINDS.infrastructure.inside);
    const other = gitRepository({ "README.md": "# other\n" });
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(other, ".git");
    try {
      // Control: the variable does move a plain git call to the other repository, so a reader that
      // passed it on would find no trusted commit and leave both sources unknown.
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
      const seen = execFileSync("git", ["rev-list", "--all"], {
        cwd: c.root,
        encoding: "utf8",
        env: { ...env, GIT_DIR: process.env.GIT_DIR },
      });
      assert.ok(!seen.includes(c.M0), "GIT_DIR must point git elsewhere");
      const { sources, notes } = envelopeAtBase({
        clone: c.root,
        commit: c.M0,
        base: baseOf(),
        kind: "infrastructure",
      });
      assert.deepEqual(sources, both, JSON.stringify(notes));
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });

  it("infrastructure: a manifest whose bytes don't match its blob id leaves its ecosystem unknown", () => {
    const c = clone(KINDS.infrastructure.inside);
    // Control: the clone as committed resolves both sources.
    assert.deepEqual(
      envelopeAtBase({ clone: c.root, commit: c.M0, base: baseOf(), kind: "infrastructure" }).sources,
      both
    );
    // Forge the Dockerfile's loose object: other bytes stored under its id. git hands a blob back
    // unchecked, so without ci-kit's check this would be read as the committed file.
    const oid = git(c.root, "rev-parse", `${c.M0}:docker/Dockerfile`).trim();
    const forged = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: c.root,
      input: "FROM scratch\nCOPY . /elsewhere\n",
      encoding: "utf8",
    }).trim();
    const object = (id) => join(c.root, ".git", "objects", id.slice(0, 2), id.slice(2));
    chmodSync(object(oid), 0o644);
    copyFileSync(object(forged), object(oid));
    const { sources, notes } = envelopeAtBase({ clone: c.root, commit: c.M0, base: baseOf(), kind: "infrastructure" });
    assert.equal(sources["adapter-roots.docker"], "unknown", JSON.stringify(notes));
    assert.deepEqual(sources["adapter-roots.terraform"], ["infra/**"], JSON.stringify(notes));
    assert.ok(
      notes.some((note) => /adapter-roots\.docker is unknown/.test(note)),
      JSON.stringify(notes)
    );
  });
});

describe("envelopeResolver (#27)", () => {
  it("resolves each kind once, and a missing kind to nothing", () => {
    const c = clone(KINDS.tests.inside);
    const data = new TextEncoder().encode(CONFIG_TEXT);
    const base = { configPath: ".github/ci-kit.json", config: { bytes: data, blob: gitBlobId(data) } };
    const resolver = envelopeResolver({ clone: c.root, commit: c.M0, base });
    assert.equal(resolver.of("tests"), resolver.of("tests"));
    assert.deepEqual(resolver.of("tests").sources, { "discovery.test-directories": ["test/**"] });
    assert.deepEqual(resolver.of("adr").sources, { "config.adr-directory": ["docs/adr/**"] });
    assert.deepEqual(resolver.of("infrastructure").sources, {
      "adapter-roots.docker": ["docker/**"],
      "adapter-roots.terraform": ["infra/**"],
    });
    assert.deepEqual(resolver.of(null), { sources: {}, notes: [] });
    assert.deepEqual(resolver.of(undefined), { sources: {}, notes: [] });
  });

  it("an incomplete component graph makes that ecosystem's source unknown, and only that one", () => {
    // ONBUILD reads a later build's context, so the docker adapter can't read the image: its graph is
    // unknown at the trusted commit. The terraform source still resolves.
    const c = clone(KINDS.infrastructure.inside, {
      initial: { "docker/Dockerfile": "FROM scratch\nONBUILD COPY . /app\n" },
    });
    const data = new TextEncoder().encode(CONFIG_TEXT);
    const base = { configPath: ".github/ci-kit.json", config: { bytes: data, blob: gitBlobId(data) } };
    const { sources, notes } = envelopeAtBase({ clone: c.root, commit: c.M0, base, kind: "infrastructure" });
    assert.deepEqual(
      sources,
      { "adapter-roots.docker": "unknown", "adapter-roots.terraform": ["infra/**"] },
      JSON.stringify(notes)
    );
    assert.ok(
      notes.some((note) => /adapter-roots\.docker is unknown/.test(note)),
      JSON.stringify(notes)
    );
  });
});
