// `ci-kit agent draft` (R16, #29; src/agent/draft.mjs, src/agent/templates.mjs): reviewable drafts
// written from a contribution contract into a directory the caller names. Each kind writes exactly
// its files, the same contract always gives the same bytes, a contract that was edited or rejected
// is refused, a change outside task.scope is refused, and nothing is written through a symbolic
// link or outside the directory. A contract authorizes nothing: every draft is decided by R15, for
// the token's identity against the grants on the default branch, so a forged contract with a
// digest that covers it is refused.
// `UPDATE_GOLDEN=1 node --test test/agent-draft.test.mjs` rewrites test/fixtures/agent-draft/.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAgent } from "../src/agent/command.mjs";
import { buildContribution } from "../src/agent/contribution.mjs";
import {
  DRAFT_FILES,
  changeOf,
  contractProblems,
  draftFiles,
  draftHeadline,
  writeDrafts,
} from "../src/agent/draft.mjs";
import { KINDS } from "../src/agent/taxonomy.mjs";
import { COMMON_CHECKLIST, TEMPLATES, templateOf } from "../src/agent/templates.mjs";
import { EXIT, unifiedDiff } from "../src/cli.mjs";
import {
  GIT_ENV,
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

const GOLDEN = join(import.meta.dirname, "fixtures/agent-draft/drafts.json");
const temp = () => mkdtempSync(join(tmpdir(), "ci-kit-draft-"));
const hex = (char) => char.repeat(64);

/** The scope a synthetic contract of each kind declares: inside the kind's envelope. */
const SCOPES = {
  code: ["src/**"],
  "bug-fix": ["src/**", "test/app.test.js"],
  refactor: ["src/**"],
  tests: ["test/**"],
  documentation: ["docs/**"],
  "security-remediation": ["package-lock.json", "package.json"],
  infrastructure: ["infra/**"],
  "database-migration": ["db/migrations/**"],
  ci: [".github/workflows/ci.yml"],
  issue: [],
  review: [],
  adr: ["docs/adr/**"],
  "release-preparation": ["CHANGELOG.md"],
};

/** A contract `agent plan` could have accepted, with fixed derived fields: no package version, no clock. */
function contractOf(kind, { base = "1".repeat(40), branch = "agent/docs/fix", decision = "allow", ...extra } = {}) {
  return buildContribution({
    derived: {
      repository: { name: "acme/app", id: 42 },
      base: { ref: "main", sha: base },
      ciKit: { version: "1.8.0", commit: null },
      taxonomy: { version: "ci-kit.agent-taxonomy/v1", digest: `sha256:${hex("a")}` },
      policies: [
        { kind: "agent-grants", path: ".github/ci-kit-agents.json", source: "base", digest: `sha256:${hex("b")}` },
      ],
      identity: { type: "user", id: 1234567, authenticated: true },
      capabilities: ["draft.local", ...(branch ? ["branch.push-draft", "pr.open-draft"] : [])].map((action) => ({
        contract: "ci-kit.authorization/v1",
        action,
        decision: action === "pr.open-draft" ? decision : "allow",
        digest: `sha256:${hex("c")}`,
      })),
      affected: { workspaces: ["app"], components: [], uncertain: false },
      required: {
        mode: "impact",
        basis: "proven",
        jobs: ["docs", "unit-tests"],
        alwaysRun: ["lint"],
        kindFloor: "plan",
      },
      exclusions: [],
      review: SCOPES[kind].map((path) => ({ path, owners: ["@acme/owners"] })),
      policyChange: kind === "ci",
    },
    task: { issue: { number: 29 }, kind, scope: SCOPES[kind], ...(branch ? { branch } : {}) },
    plan: { provenance: "agent", steps: ["Read the issue.", "Change *only* what it [asks](http://x)."] },
    ...extra,
  });
}

/** The files a kind drafts, without and with a head. */
function expectedFiles(kind, head = false) {
  const template = TEMPLATES[kind];
  if (template.target === "comment") return [DRAFT_FILES.comment];
  return [
    DRAFT_FILES.adr,
    DRAFT_FILES.summary,
    ...(head ? [DRAFT_FILES.patch] : []),
    DRAFT_FILES.pullRequest,
    DRAFT_FILES.notes,
  ]
    .filter((name) => name !== DRAFT_FILES.adr || template.adr)
    .sort();
}

/** `value` with every object's keys in reverse order. */
const reversed = (value) =>
  Array.isArray(value)
    ? value.map(reversed)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .reverse()
            .map((key) => [key, reversed(value[key])])
        )
      : value;

/** `contract` with `edit` applied and its digest computed again: a forged contract passes contractProblems. */
function resign(contract, edit) {
  const value = structuredClone(contract);
  edit(value);
  return buildContribution({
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
}

// The grants on the default branch: the shared agent, with artifact.write, for the kinds drafted.
const DRAFT_GRANTS = {
  ...GRANTS,
  agents: [
    {
      ...GRANTS.agents[0],
      capabilities: [...GRANTS.agents[0].capabilities, "artifact.write"],
      kinds: ["documentation", "code", "review"],
    },
  ],
};

/** `DRAFT_GRANTS` with the one agent entry edited. */
const grantsWith = (edit) => {
  const grants = structuredClone(DRAFT_GRANTS);
  edit(grants.agents[0]);
  return grants;
};

/** A place to run from: the working directory, and in it an existing directory for the drafts. */
function workspace() {
  const cwd = temp();
  const out = join(cwd, "drafts");
  mkdirSync(out);
  return { cwd, out };
}

/** The reads, from the clone at `root` and fixed grants at `tip`, each call recorded. */
function readersOf(
  root,
  { grants = DRAFT_GRANTS, tip, fileError = null, identity, identityError, protectedBranches } = {}
) {
  const calls = [];
  const record = (name, reader) =>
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
  return {
    calls,
    grants: record("grants", grantsReader({ base: tip ?? git(root, "rev-parse", "main"), grants, fileError })),
    context: record(
      "context",
      cloneContextReader(root, {
        ...(identity ? { identity } : {}),
        ...(identityError ? { identityError } : {}),
        ...(protectedBranches ? { protectedBranches } : {}),
      })
    ),
  };
}

/** A clone with main's first commit, which holds the workflow the base's policy paths come from. */
const plainClone = () =>
  gitRepository({ "README.md": "# app\n", "docs/guide.md": "# Guide\n", ".github/workflows/ci.yml": WORKFLOW });

/**
 * `ci-kit agent draft` run from `cwd`, on the clone at `root`, for REPO (GITHUB_REPOSITORY), with
 * the injected `readers`.
 */
/**
 * Readers for a run given no clone: any use is the test's mistake. They never read the checkout the
 * tests run in, whose branches differ between a developer's clone and CI's detached checkout.
 */
const NO_CLONE = new Proxy(
  {},
  {
    get(target, key) {
      if (typeof key !== "string" || key === "then") return undefined;
      throw new Error(`the test gave no clone, but ${key} was read`);
    },
  }
);

const draft = (
  argv,
  {
    root,
    cwd,
    readers = root === undefined ? { context: NO_CLONE, grants: NO_CLONE } : readersOf(root),
    env = { GITHUB_REPOSITORY: REPO },
  } = {}
) =>
  capture(runAgent, {
    argv: ["draft", ...(root ? ["--root", root] : []), ...argv],
    root: cwd ?? temp(),
    env,
    reader: readers.context,
    grantsReader: readers.grants,
  });

/** A contract file for `kind`, written to a fresh directory: its path. */
function contractFile(contract) {
  const path = join(temp(), "contract.json");
  writeFileSync(path, `${JSON.stringify(contract, null, 2)}\n`);
  return path;
}

/** Every file under `dir`, path to text. */
const filesIn = (dir) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), "utf8")])
  );

describe("the draft templates", () => {
  it("cover every kind the taxonomy knows, and nothing else", () => {
    assert.deepEqual(
      Object.keys(TEMPLATES),
      KINDS.map((kind) => kind.id)
    );
    for (const kind of KINDS) {
      const template = templateOf(kind.id);
      assert.ok(["pull-request", "comment"].includes(template.target), kind.id);
      // A kind with no path envelope comments; every other kind opens a pull request.
      assert.equal(template.target === "comment", ["issue", "review"].includes(kind.id), kind.id);
      assert.equal(template.adr, ["adr", "ci", "infrastructure", "database-migration"].includes(kind.id), kind.id);
      if (template.adr) assert.equal(typeof template.adrContext, "string", kind.id);
    }
    assert.equal(templateOf("deploy"), undefined);
    assert.equal(templateOf("toString"), undefined);
    assert.ok(Object.isFrozen(TEMPLATES.code.checklist));
  });
});

describe("ci-kit agent draft: the files", () => {
  it("drafts exactly each kind's files, the same bytes every time", () => {
    for (const { id } of KINDS) {
      const contract = contractOf(id);
      assert.deepEqual(contractProblems(contract), [], id);
      const first = draftFiles(contract);
      assert.deepEqual(
        first.map((file) => file.path),
        expectedFiles(id),
        id
      );
      // Deterministic: the same contract, read again with every key in another order, gives the
      // same bytes.
      assert.deepEqual(draftFiles(JSON.parse(JSON.stringify(contract))), first, id);
      assert.deepEqual(draftFiles(reversed(contract)), first, id);
      for (const file of first) {
        assert.ok(file.content.endsWith("\n"), `${id} ${file.path}`);
        assert.doesNotMatch(file.content, /\r|\t/, `${id} ${file.path}`);
        // No clock and no machine: nothing like a date or an absolute path.
        assert.doesNotMatch(file.content, /\b20\d\d-\d\d-\d\d\b|\/(?:Users|home|tmp)\//, `${id} ${file.path}`);
      }
    }
  });

  it("declares the kind and binds the contract in the pull request body, once each", () => {
    for (const { id } of KINDS) {
      const contract = contractOf(id);
      const files = Object.fromEntries(draftFiles(contract).map((file) => [file.path, file.content]));
      const body = files[DRAFT_FILES.pullRequest] ?? files[DRAFT_FILES.comment];
      assert.equal(body.split("\n").filter((line) => line === `ci-kit-contract: ${contract.digest}`).length, 1, id);
      const kinds = body.split("\n").filter((line) => line.startsWith("ci-kit-kind:"));
      assert.deepEqual(kinds, TEMPLATES[id].target === "comment" ? [] : [`ci-kit-kind: ${id}`], id);
      if (TEMPLATES[id].target === "pull-request") {
        for (const item of [...TEMPLATES[id].checklist, ...COMMON_CHECKLIST])
          assert.ok(body.includes(`- [ ] ${item}`), id);
        assert.match(body, /Refs #29\./);
        // Code owners sit in a code block, so a draft never mentions anyone.
        assert.match(body, /^```\n(?:\S+ @acme\/owners\n)+```$/m, id);
      }
    }
  });

  it("encodes asserted text, so the plan can't add a link, a heading or markup", () => {
    const body = draftFiles(contractOf("documentation")).find((file) => file.path === DRAFT_FILES.pullRequest).content;
    assert.match(body, /^2\. Change \\\*only\\\* what it \\\[asks\\\]\\\(http:\/\/x\\\)\\\.$/m);
    assert.doesNotMatch(body, /\[asks\]\(http/);
  });

  it("mentions nobody: an @ in contract text gets a zero-width space, and code owners stay in a code block", () => {
    // The plan is asserted and outside the digest; a base ref is any string the contract holds.
    const plan = { provenance: "agent", steps: ["Ask @octocat and @acme/security-team to look."] };
    const contract = { ...resign(contractOf("documentation"), (value) => (value.base.ref = "team@octocat")), plan };
    const review = { ...resign(contractOf("review"), (value) => (value.base.ref = "team@octocat")), plan };
    assert.deepEqual(contractProblems(contract), []);
    assert.deepEqual(contractProblems(review), []);
    const comment = draftFiles(review).find((item) => item.path === DRAFT_FILES.comment).content;
    assert.match(comment, /^- Base: team@\u200boctocat at /m);
    for (const file of [...draftFiles(contract), ...draftFiles(review)]) {
      // Outside a code block, no @ is followed by a name: posting the body notifies nobody.
      const prose = file.content.replace(/^```[^]*?^```$/gm, "");
      assert.doesNotMatch(prose, /@(?!\u200b)/, file.path);
    }
    const body = draftFiles(contract).find((item) => item.path === DRAFT_FILES.pullRequest).content;
    assert.match(body, /^1\. Ask @\u200boctocat and @\u200bacme\/security\\-team to look\\\.$/m);
    assert.match(body, /^```\ndocs\/\*\* @acme\/owners\n```$/m);
  });

  it("matches the reviewed templates (golden)", () => {
    const kinds = ["documentation", "ci", "release-preparation", "review"];
    const value = Object.fromEntries(
      kinds.map((kind) => [
        kind,
        Object.fromEntries(draftFiles(contractOf(kind)).map((file) => [file.path, file.content])),
      ])
    );
    const text = `${JSON.stringify(value, null, 2)}\n`;
    if (process.env.UPDATE_GOLDEN) {
      mkdirSync(join(GOLDEN, ".."), { recursive: true });
      writeFileSync(GOLDEN, text);
    }
    assert.equal(text, readFileSync(GOLDEN, "utf8"));
  });
});

describe("ci-kit agent draft: the contract", () => {
  it("refuses a contract that was edited, rejected or isn't one", () => {
    const contract = contractOf("documentation");
    assert.deepEqual(contractProblems(null), ["the contract isn't a JSON object"]);
    assert.deepEqual(contractProblems({ version: "ci-kit.contribution/v2" }), [
      "the contract isn't ci-kit.contribution/v1",
    ]);
    // A derived field edited by hand: the digest no longer covers it.
    const widened = structuredClone(contract);
    widened.task.scope = ["**/*.md"];
    assert.match(contractProblems(widened).join("; "), /digest isn't the digest of its fields/);
    const lowered = structuredClone(contract);
    lowered.verification.required.jobs = [];
    assert.match(contractProblems(lowered).join("; "), /digest/);
    // A schema problem names where.
    const extra = { ...structuredClone(contract), surprise: true };
    assert.match(contractProblems(extra)[0], /^the contract at/);
    // A denied capability: agent plan rejected the contract.
    assert.match(
      contractProblems(contractOf("documentation", { decision: "deny" })).join("; "),
      /records pr\.open-draft as deny/
    );
    // An unknown kind, an ambiguous scope, a branch that isn't plain, an unknown identity and an
    // unbounded plan, each with a digest that covers it.
    const resigned = (edit) => resign(contract, edit);
    assert.match(contractProblems(resigned((v) => (v.task.kind = "deploy"))).join(";"), /kind the taxonomy knows/);
    assert.match(contractProblems(resigned((v) => (v.task.scope = ["docs/*"]))).join(";"), /ambiguous/);
    assert.match(contractProblems(resigned((v) => (v.task.branch = "a b"))).join(";"), /plain branch/);
    assert.match(contractProblems(resigned((v) => (v.agent.identity = "unknown"))).join(";"), /identity is unknown/);
    assert.match(
      contractProblems(resigned((v) => (v.plan = { provenance: "agent", steps: ["a‮b"] }))).join(";"),
      /plan/
    );
  });

  it("writes nothing for a refused contract, and reads nothing: exit 1, with the problems", async () => {
    const root = plainClone();
    const { cwd, out } = workspace();
    const edited = structuredClone(contractOf("documentation"));
    edited.task.scope = ["**"];
    const readers = readersOf(root);
    const result = await draft(["--contract", contractFile(edited), "--out", out, "--json"], { root, cwd, readers });
    assert.equal(result.code, EXIT.findings);
    assertContract("agent-draft", result.json);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.contract, null);
    assert.deepEqual(result.json.files, []);
    assert.deepEqual(result.json.authorizations, []);
    assert.ok(result.json.problems.length > 0);
    assert.deepEqual(readdirSync(out), []);
    assert.deepEqual(readers.calls, []);
    const text = await draft(["--contract", contractFile(edited), "--out", out], { root, cwd });
    assert.equal(text.code, EXIT.findings);
    assert.match(text.out, /^draft: refused, nothing written\n {2}problem: /);
  });

  it("takes strict arguments and a strict JSON contract", async () => {
    const env = { GITHUB_REPOSITORY: REPO };
    const usage = await draft(["--out", temp()]);
    assert.equal(usage.code, EXIT.usage);
    assert.match(usage.err, /needs --contract/);
    assert.match(usage.err, /ci-kit agent draft --contract <contract\.json> --out <dir>/);
    assert.equal((await draft(["--contract", "x.json"])).code, EXIT.usage);
    assert.equal((await draft(["--contract", "x.json", "--out", "y", "--push"])).code, EXIT.usage);
    // The repository: --repository or GITHUB_REPOSITORY, owner/name.
    const unnamed = await draft(["--contract", "x.json", "--out", "y"], { env: {} });
    assert.equal(unnamed.code, EXIT.usage);
    assert.match(unnamed.err, /needs --repository owner\/name/);
    assert.equal((await draft(["--contract", "x.json", "--out", "y", "--repository", "app"], { env: {} })).code, 2);
    const duplicate = join(temp(), "contract.json");
    writeFileSync(duplicate, '{"version": 1, "version": 2}');
    assert.equal((await draft(["--contract", duplicate, "--out", temp()], { env })).code, EXIT.usage);
    const missing = await draft(["--contract", join(temp(), "absent.json"), "--out", temp()], { env });
    assert.equal(missing.code, EXIT.environment);
    assert.match((await capture(runAgent, { argv: [] })).err, /authorize, check, plan, findings, draft or publish/);
  });
});

describe("ci-kit agent draft: R15 authorizes every draft", () => {
  /** A draft of `contract` into a fresh workspace, from a plain clone: the result, readers and directory. */
  async function attempt(contract, { readers: options = {}, out: place } = {}) {
    const root = plainClone();
    const { cwd, out } = workspace();
    const readers = readersOf(root, options);
    const dir = place ? place(root, cwd) : out;
    const result = await draft(["--contract", contractFile(contract), "--out", dir, "--json"], {
      root,
      cwd,
      readers,
    });
    if (result.json) assertContract("agent-draft", result.json);
    return { ...result, readers, dir, root };
  }

  /** The refusal every test below expects: exit `code`, nothing written, one problem matching `pattern`. */
  function refused(result, code, pattern) {
    assert.equal(result.code, code, result.out);
    assert.equal(result.json.ok, false);
    assert.deepEqual(result.json.files, []);
    assert.match(result.json.problems.join("\n"), pattern);
    if (existsSync(result.dir)) assert.deepEqual(readdirSync(result.dir), []);
  }

  it("drafts when R15 allows artifact.write for the token's identity, reading only GETs", async () => {
    const result = await attempt(contractOf("documentation"));
    assert.equal(result.code, EXIT.ok, result.out);
    assert.equal(result.json.ok, true);
    assert.deepEqual(
      result.json.authorizations.map((item) => [item.contract, item.action, item.decision, item.reason]),
      [["ci-kit.authorization/v1", "artifact.write", "allow", "allowed"]]
    );
    assert.deepEqual(Object.keys(filesIn(result.dir)), expectedFiles("documentation"));
    const READS = new Set([
      "grants.repository",
      "grants.branchTip",
      "grants.file",
      "context.identity",
      "context.directory",
      "context.file",
    ]);
    for (const call of result.readers.calls) assert.ok(READS.has(call), call);
    assert.ok(result.readers.calls.includes("context.identity"));
    assert.ok(result.readers.calls.includes("grants.file"));
  });

  it("refuses a forged contract with a digest that covers it: the grants decide, not the contract", async () => {
    // Every capability recorded as allowed, and a digest computed over the forgery: contractProblems
    // passes it. The grants on the default branch don't grant artifact.write.
    const forged = resign(contractOf("documentation"), (value) => {
      value.task.scope = ["**/*.md", ".github/**"];
    });
    assert.deepEqual(contractProblems(forged), []);
    const result = await attempt(forged, {
      readers: {
        grants: grantsWith((agent) => (agent.capabilities = agent.capabilities.filter((c) => c !== "artifact.write"))),
      },
    });
    refused(result, EXIT.findings, /artifact\.write is denied: capability-not-granted/);
  });

  it("refuses a contract for another identity than the token's (exit 1)", async () => {
    const forged = resign(contractOf("documentation"), (value) => {
      value.agent.identity = { type: "user", id: 99, authenticated: true };
    });
    const result = await attempt(forged);
    refused(result, EXIT.findings, /the token's identity isn't the contract's/);
    assert.deepEqual(result.json.authorizations, []);
  });

  it("refuses when the token's identity can't be read or established (exit 4)", async () => {
    const failing = await attempt(contractOf("documentation"), {
      readers: { identityError: Object.assign(new Error("server error"), { status: 500 }) },
    });
    refused(failing, EXIT.environment, /the identity is unknown/);
    const bot = await attempt(contractOf("documentation"), { readers: { identity: { id: USER_ID, type: "Bot" } } });
    refused(bot, EXIT.environment, /the identity is unknown/);
  });

  it("refuses a contract for another repository than --repository names, before any read (exit 1)", async () => {
    const root = plainClone();
    const { cwd, out } = workspace();
    const readers = readersOf(root);
    const other = await draft(
      ["--contract", contractFile(contractOf("documentation")), "--out", out, "--json", "--repository", "acme/other"],
      { root, cwd, readers, env: {} }
    );
    assert.equal(other.code, EXIT.findings);
    assert.match(other.json.problems.join("\n"), /the contract is for acme\/app, not acme\/other/);
    assert.deepEqual(readers.calls, []);
    assert.deepEqual(readdirSync(out), []);
  });

  it("refuses with no grants file: nothing is granted (exit 1)", async () => {
    const result = await attempt(contractOf("documentation"), { readers: { grants: null } });
    refused(result, EXIT.findings, /there is no grants file, so nothing is granted/);
  });

  it("refuses with an invalid grants file (exit 3)", async () => {
    const result = await attempt(contractOf("documentation"), { readers: { grants: { version: 1, agents: "all" } } });
    refused(result, EXIT.config, /the grants are invalid/);
  });

  it("refuses with a grants file that can't be read (exit 4)", async () => {
    const result = await attempt(contractOf("documentation"), {
      readers: { fileError: Object.assign(new Error("server error"), { status: 500 }) },
    });
    refused(result, EXIT.environment, /the grants are unreadable/);
  });

  it("refuses a kind the grants don't give the agent (exit 1)", async () => {
    const result = await attempt(contractOf("documentation"), {
      readers: { grants: grantsWith((agent) => (agent.kinds = ["code"])) },
    });
    refused(result, EXIT.findings, /artifact\.write is denied: kind-not-granted/);
  });

  it("refuses --out inside the clone's working tree (exit 1)", async () => {
    const result = await attempt(contractOf("documentation"), {
      out: (root) => {
        mkdirSync(join(root, "drafts"));
        return join(root, "drafts");
      },
    });
    refused(result, EXIT.findings, /artifact\.write is denied: artifact-in-worktree/);
  });

  it("refuses an --out that doesn't exist, before any read (exit 1)", async () => {
    const result = await attempt(contractOf("documentation"), { out: (root, cwd) => join(cwd, "absent") });
    refused(result, EXIT.findings, /--out isn't an existing directory/);
    assert.equal(existsSync(result.dir), false);
    assert.deepEqual(result.readers.calls, []);
  });
});

describe("ci-kit agent draft: writing", () => {
  it("writes the drafts, then leaves them alone: idempotent, and --force replaces an edited one", async () => {
    const root = plainClone();
    const { cwd, out } = workspace();
    const contract = contractFile(contractOf("documentation"));
    const run = (...argv) => draft(["--contract", contract, "--out", out, ...argv], { root, cwd });
    const dry = await run("--dry-run", "--json");
    assert.equal(dry.code, EXIT.ok);
    assertContract("agent-draft", dry.json);
    assert.equal(dry.json.dryRun, true);
    assert.ok(dry.json.files.every((file) => file.action === "create" && file.written === false));
    assert.deepEqual(readdirSync(out), []);

    const first = await run("--json");
    assert.equal(first.code, EXIT.ok);
    assertContract("agent-draft", first.json);
    assert.deepEqual(
      first.json.files.map((file) => [file.path, file.action, file.written]),
      expectedFiles("documentation").map((path) => [path, "create", true])
    );
    assert.deepEqual(Object.keys(filesIn(out)), expectedFiles("documentation"));
    const bytes = filesIn(out);

    const again = await run("--json");
    assert.equal(again.code, EXIT.ok);
    assert.ok(again.json.files.every((file) => file.action === "unchanged" && file.written === false));
    assert.deepEqual(filesIn(out), bytes);
    assert.deepEqual(
      again.json.files.map((file) => file.digest),
      first.json.files.map((file) => file.digest)
    );

    // A person edits a draft: it is kept, unless --force.
    writeFileSync(join(out, DRAFT_FILES.pullRequest), "edited\n");
    const kept = await run("--json");
    assert.equal(kept.code, EXIT.ok);
    assert.equal(kept.json.files.find((file) => file.path === DRAFT_FILES.pullRequest).action, "kept");
    assert.match(kept.json.notes.join("\n"), /kept; --force replaces them/);
    assert.equal(readFileSync(join(out, DRAFT_FILES.pullRequest), "utf8"), "edited\n");
    const forced = await run("--force");
    assert.equal(forced.code, EXIT.ok);
    assert.match(
      forced.out,
      /^draft: drafted \(documentation\)\n {2}unchanged change-summary\.md\n {2}replaced pull-request\.md/
    );
    assert.match(forced.out, /\n {2}artifact\.write: allow\n/);
    assert.deepEqual(filesIn(out), bytes);
  });

  it("makes no network call: every read goes through the injected readers", async () => {
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      requests.push(String(url));
      throw new Error("no network in this test");
    };
    try {
      const root = plainClone();
      const { cwd, out } = workspace();
      const result = await draft(["--contract", contractFile(contractOf("code")), "--out", out], { root, cwd });
      assert.equal(result.code, EXIT.ok, result.out);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(requests, []);
  });

  it("refuses paths that escape the directory: `..`, absolute, through a symbolic link", () => {
    const parent = temp();
    const dir = join(parent, "drafts");
    const files = [{ path: "pull-request.md", content: "x\n" }];
    const from = parent;
    assert.throws(() => writeDrafts(dir, [{ path: "../escape.md", content: "x\n" }], { from }), { code: "EUNSAFE" });
    assert.throws(() => writeDrafts(dir, [{ path: "/escape.md", content: "x\n" }], { from }), { code: "EUNSAFE" });
    assert.throws(() => writeDrafts(dir, [{ path: "a/../../escape.md", content: "x\n" }], { from }), {
      code: "EUNSAFE",
    });
    assert.equal(existsSync(join(parent, "escape.md")), false);
    // A symbolic link below the directory, on the way to a file.
    mkdirSync(dir);
    const elsewhere = temp();
    symlinkSync(elsewhere, join(dir, "sub"));
    assert.throws(() => writeDrafts(dir, [{ path: "sub/pull-request.md", content: "x\n" }], { from }), {
      code: "EUNSAFE",
    });
    assert.deepEqual(readdirSync(elsewhere), []);
    // The directory itself a symbolic link.
    const link = join(parent, "link");
    symlinkSync(elsewhere, link);
    assert.throws(() => writeDrafts(link, files, { from }), { code: "EUNSAFE" });
    assert.deepEqual(readdirSync(elsewhere), []);
    // A file where the directory should be.
    writeFileSync(join(parent, "file"), "");
    assert.throws(() => writeDrafts(join(parent, "file"), files, { from }), { code: "ENOTDIR" });
  });

  it("refuses a symbolic link in --out's parent chain: nothing is written through it", async () => {
    // writeDrafts: a directory above --out, below where the caller stands, is a link.
    const parent = temp();
    const elsewhere = temp();
    mkdirSync(join(elsewhere, "drafts"));
    symlinkSync(elsewhere, join(parent, "link"));
    const files = [{ path: "pull-request.md", content: "x\n" }];
    assert.throws(() => writeDrafts(join(parent, "link", "drafts"), files, { from: parent }), {
      code: "EUNSAFE",
      message: /link, on the way to .*drafts, is a symbolic link; nothing is written through one/,
    });
    // A link deeper on the way, two levels above --out.
    mkdirSync(join(elsewhere, "a", "b"), { recursive: true });
    assert.throws(() => writeDrafts(join(parent, "link", "a", "b"), files, { from: parent }), { code: "EUNSAFE" });
    assert.deepEqual(readdirSync(join(elsewhere, "drafts")), []);
    assert.deepEqual(readdirSync(join(elsewhere, "a", "b")), []);

    // The command: refused with exit 4, before any read, nothing written through the link.
    const root = plainClone();
    const readers = readersOf(root);
    const result = await draft(
      ["--contract", contractFile(contractOf("documentation")), "--out", join("link", "drafts"), "--json"],
      { root, cwd: parent, readers }
    );
    assert.equal(result.code, EXIT.environment, result.out);
    assertContract("agent-draft", result.json);
    assert.match(result.json.error, /is a symbolic link; nothing is written through one/);
    assert.deepEqual(readdirSync(join(elsewhere, "drafts")), []);
    assert.deepEqual(readers.calls, []);
  });

  it("refuses a symbolic link at a draft's name or as --out: exit 4, nothing written through it", async () => {
    const root = plainClone();
    const contract = contractFile(contractOf("documentation"));
    const elsewhere = temp();
    const victim = join(elsewhere, "victim.md");
    writeFileSync(victim, "mine\n");
    const { cwd, out } = workspace();
    symlinkSync(victim, join(out, DRAFT_FILES.pullRequest));
    for (const force of [[], ["--force"]]) {
      const result = await draft(["--contract", contract, "--out", out, "--json", ...force], { root, cwd });
      assert.equal(result.code, EXIT.environment);
      assertContract("agent-draft", result.json);
      assert.equal(result.json.ok, false);
      assert.match(result.json.error, /symbolic link/);
      assert.equal(readFileSync(victim, "utf8"), "mine\n");
    }
    // Staged in full before anything is published: no other draft was written either.
    assert.deepEqual(readdirSync(out), [DRAFT_FILES.pullRequest]);

    const link = join(cwd, "link");
    symlinkSync(elsewhere, link);
    const linked = await draft(["--contract", contract, "--out", link], { root, cwd });
    assert.equal(linked.code, EXIT.environment);
    assert.match(linked.out, /error: .*is a symbolic link; nothing is written through one/);
    assert.deepEqual(readdirSync(elsewhere), ["victim.md"]);
  });
});

/** A clone with a base commit and a branch that changes files inside and outside docs/. */
function clone() {
  const root = gitRepository({
    "README.md": "# app\n",
    "docs/guide.md": "# Guide\n\nOne.\nTwo.\nThree.\n",
    "docs/old.md": "# Old\n",
    "docs/empty.md": "",
    "src/app.js": "export {};\n",
    ".github/workflows/ci.yml": WORKFLOW,
  });
  const base = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-qc", "agent/docs/fix");
  writeFileSync(join(root, "docs/guide.md"), "# Guide\n\nOne.\n2.\nThree.\n");
  writeFileSync(join(root, "docs/new.md"), "# New\n");
  writeFileSync(join(root, "docs/blank.md"), "");
  git(root, "rm", "-q", "docs/old.md", "docs/empty.md");
  const inside = commit(root, {}, "inside");
  // The mode in the index and on disk, so a later `git add -A` keeps it (Windows has no mode bits).
  chmodSync(join(root, "docs/new.md"), 0o755);
  git(root, "update-index", "--chmod=+x", "docs/new.md");
  git(root, "commit", "-qm", "mode");
  const modes = git(root, "rev-parse", "HEAD");
  const outside = commit(root, { "src/app.js": "export const x = 1;\n" }, "outside");
  git(root, "reset", "-q", "--hard", modes);
  return { root, base, inside, modes, outside };
}

/** `patch` applied to `base` in a fresh repository fetched from `root`: the checkout. */
function applied(root, base, patch) {
  const check = temp();
  git(check, "init", "-q");
  execFileSync("git", ["-C", check, "fetch", "-q", root, base], { env: GIT_ENV });
  git(check, "checkout", "-q", base);
  execFileSync("git", ["-C", check, "apply", "--index", "-"], { input: patch, env: GIT_ENV });
  return check;
}

/** `ci-kit agent draft --head <head>` of `contract` on clone `r`, into a fresh workspace: the result and `dir`. */
async function drafted(r, contract, head, readerOptions = {}) {
  const { cwd, out: dir } = workspace();
  const readers = readersOf(r.root, { tip: r.base, ...readerOptions });
  const result = await draft(["--contract", contractFile(contract), "--out", dir, "--head", head, "--json"], {
    root: r.root,
    cwd,
    readers,
  });
  if (result.json) assertContract("agent-draft", result.json);
  return { ...result, dir, readers };
}

describe("ci-kit agent draft --head: the change", () => {
  it("writes a patch git applies to the base, giving the head's tree, and lists every path", async () => {
    const r = clone();
    const contract = contractOf("documentation", { base: r.base });
    const result = await drafted(r, contract, r.modes);
    assert.equal(result.code, EXIT.ok, result.out);
    assert.equal(result.json.head, r.modes);
    assert.deepEqual(
      result.json.authorizations.map((item) => [item.action, item.decision]),
      [
        ["artifact.write", "allow"],
        ["branch.push-draft", "allow"],
      ]
    );
    // The push is decided on the default branch's history and the branch's protection, read through the API.
    assert.ok(result.readers.calls.includes("context.ancestor"));
    assert.ok(result.readers.calls.includes("context.branch"));
    const files = filesIn(result.dir);
    assert.deepEqual(Object.keys(files), expectedFiles("documentation", true));
    const patch = files[DRAFT_FILES.patch];
    assert.match(
      patch,
      /^diff --git a\/docs\/blank\.md b\/docs\/blank\.md\nnew file mode 100644\nindex 0{40}\.\.[0-9a-f]{40}\n/m
    );
    assert.match(patch, /^deleted file mode 100644\n/m);
    assert.match(patch, /^new file mode 100755$/m);
    assert.match(patch, /^@@ -1,5 \+1,5 @@\n # Guide\n \n One\.\n-Two\.\n\+2\.\n Three\.$/m);
    assert.match(
      files[DRAFT_FILES.summary],
      /^A docs\/blank\.md\nD docs\/empty\.md\nM docs\/guide\.md\nA docs\/new\.md\nD docs\/old\.md$/m
    );

    // Applied to the base, the patch gives the head's files.
    const check = applied(r.root, r.base, patch);
    for (const path of ["docs/guide.md", "docs/new.md", "docs/blank.md"]) {
      assert.equal(git(check, "rev-parse", `:${path}`), git(r.root, "rev-parse", `${r.modes}:${path}`), path);
    }
    assert.equal(git(check, "ls-files", "-s", "docs/new.md").split(" ")[0], "100755");
    assert.equal(existsSync(join(check, "docs/old.md")), false);
    // Every path, blob and mode: the patched index is the head's tree (#137 review).
    assert.equal(git(check, "write-tree"), git(r.root, "rev-parse", `${r.modes}^{tree}`));

    // The same head again: the same bytes.
    const again = await draft(
      ["--contract", contractFile(contract), "--out", result.dir, "--head", r.modes, "--json"],
      { root: r.root, cwd: join(result.dir, ".."), readers: readersOf(r.root, { tip: r.base }) }
    );
    assert.ok(again.json.files.every((file) => file.action === "unchanged"));
  });

  it("keeps a UTF-8 byte order mark: the patch gives back the blob's bytes", async () => {
    const r = clone();
    const BOM = "\ufeff";
    git(r.root, "switch", "-q", "main");
    const base = commit(r.root, { "docs/bom.md": `${BOM}# Bom\n\nOne.\n` }, "bom");
    git(r.root, "switch", "-qc", "agent/docs/bom");
    const head = commit(r.root, { "docs/bom.md": `${BOM}# Bom\n\nTwo.\n`, "docs/marked.md": `${BOM}new\n` }, "edit");
    const result = await drafted({ ...r, base }, contractOf("documentation", { base }), head);
    assert.equal(result.code, EXIT.ok, result.out);
    const patch = readFileSync(join(result.dir, DRAFT_FILES.patch));
    // EF BB BF, the mark's bytes, on the context line and the added file's line.
    assert.ok(patch.includes(Buffer.from(" \xef\xbb\xbf# Bom\n", "latin1")));
    assert.ok(patch.includes(Buffer.from("+\xef\xbb\xbfnew\n", "latin1")));
    const check = applied(r.root, base, patch);
    for (const path of ["docs/bom.md", "docs/marked.md"]) {
      assert.equal(git(check, "rev-parse", `:${path}`), git(r.root, "rev-parse", `${head}:${path}`), path);
    }
  });

  it("refuses a binary change, naming the path: a patch can't carry it, so nothing is written", async () => {
    const r = clone();
    const head = commit(r.root, { "docs/image.png": Buffer.from([0x89, 0x50, 0x00, 0x01]) }, "binary");
    const contract = contractOf("documentation", { base: r.base });
    assert.deepEqual(changeOf(r.root, contract, head).problems, [
      "a binary file can't be carried by the patch, so the change isn't drafted: docs/image.png",
    ]);
    const result = await drafted(r, contract, head);
    assert.equal(result.code, EXIT.findings);
    assert.match(result.json.problems.join("\n"), /binary file .*: docs\/image\.png/);
    assert.equal(result.json.head, null);
    assert.deepEqual(readdirSync(result.dir), []);
    // Text that isn't UTF-8 is binary too, on either side of the change.
    git(r.root, "reset", "-q", "--hard", r.modes);
    const latin = commit(r.root, { "docs/guide.md": Buffer.from("caf\xe9\n", "latin1") }, "latin-1");
    assert.match(changeOf(r.root, contract, latin).problems.join(";"), /binary file .*: docs\/guide\.md/);
  });

  it("refuses a change outside task.scope, a link, no change, or a head not on the base", () => {
    const r = clone();
    const contract = contractOf("documentation", { base: r.base });
    assert.match(changeOf(r.root, contract, r.outside).problems.join(";"), /paths outside task\.scope: src\/app\.js/);
    assert.match(changeOf(r.root, contract, r.base).problems.join(";"), /changes nothing/);
    assert.match(changeOf(r.root, contract, "no-such-rev").problems.join(";"), /isn't a commit/);
    assert.match(
      changeOf(r.root, contractOf("documentation", { base: "2".repeat(40) }), r.inside).problems.join(";"),
      /base isn't a commit in the clone/
    );
    git(r.root, "switch", "-q", "--orphan", "elsewhere");
    const orphan = commit(r.root, { "docs/x.md": "x\n" }, "orphan");
    assert.match(changeOf(r.root, contract, orphan).problems.join(";"), /doesn't descend/);
    git(r.root, "switch", "-q", "agent/docs/fix");
    git(r.root, "reset", "-q", "--hard", r.inside);
    symlinkSync("guide.md", join(r.root, "docs/link.md"));
    const link = commit(r.root, {}, "link");
    assert.match(changeOf(r.root, contract, link).problems.join(";"), /symbolic link, submodule or type change/);
  });

  it("refuses --head for a kind that changes no path, and writes nothing for a refused change", async () => {
    const r = clone();
    const review = await drafted(r, contractOf("review", { base: r.base }), r.inside);
    assert.equal(review.code, EXIT.findings);
    assert.match(review.json.problems.join("\n"), /kind review changes no path/);
    assert.deepEqual(review.readers.calls, []);
    const outside = await drafted(r, contractOf("documentation", { base: r.base }), r.outside);
    assert.equal(outside.code, EXIT.findings);
    assert.equal(outside.json.head, null);
    assert.deepEqual(readdirSync(outside.dir), []);
    assert.deepEqual(outside.readers.calls, []);
  });
});

describe("ci-kit agent draft --head: R15 authorizes the push the patch prepares", () => {
  /** The refusal: exit 1, nothing written, a problem matching `pattern`, artifact.write still allowed. */
  function refusedPush(result, pattern) {
    assert.equal(result.code, EXIT.findings, result.out);
    assert.equal(result.json.ok, false);
    assert.deepEqual(result.json.files, []);
    assert.deepEqual(readdirSync(result.dir), []);
    assert.match(result.json.problems.join("\n"), pattern);
    assert.equal(result.json.authorizations.find((item) => item.action === "artifact.write")?.decision, "allow");
  }

  it("refuses when branch.push-draft isn't granted", async () => {
    const r = clone();
    const grants = grantsWith(
      (agent) => (agent.capabilities = agent.capabilities.filter((c) => c !== "branch.push-draft"))
    );
    const result = await drafted(r, contractOf("documentation", { base: r.base }), r.modes, { grants });
    refusedPush(result, /branch\.push-draft is denied: capability-not-granted/);
  });

  it("refuses a base that isn't in the default branch's history", async () => {
    const r = clone();
    // The default branch's tip is a commit the contract's base isn't an ancestor of.
    git(r.root, "switch", "-q", "--orphan", "rewritten");
    const tip = commit(r.root, { ".github/workflows/ci.yml": WORKFLOW }, "rewritten");
    git(r.root, "switch", "-q", "agent/docs/fix");
    const result = await drafted(r, contractOf("documentation", { base: r.base }), r.modes, { tip });
    refusedPush(result, /the contract's base isn't in the history of acme\/app's default branch/);
    assert.match(result.json.problems.join("\n"), /branch\.push-draft is denied: context-unknown/);
  });

  it("refuses a protected branch", async () => {
    const r = clone();
    const result = await drafted(r, contractOf("documentation", { base: r.base }), r.modes, {
      protectedBranches: { main: true, "agent/docs/fix": true },
    });
    refusedPush(result, /branch\.push-draft is denied: target-denied .*protected/);
  });

  it("refuses a branch outside the grant's prefix, and a contract that plans no branch", async () => {
    const r = clone();
    const other = resign(contractOf("documentation", { base: r.base }), (value) => (value.task.branch = "feature/x"));
    refusedPush(await drafted(r, other, r.modes), /branch\.push-draft is denied: target-denied .*prefix/);
    const none = contractOf("documentation", { base: r.base, branch: null });
    refusedPush(await drafted(r, none, r.modes), /branch\.push-draft is denied: context-unknown/);
  });

  it("refuses a forged scope: a change to the grants file is never pushed, whatever the contract says", async () => {
    const r = clone();
    // The contract's scope reaches the grants file, with a digest that covers it; the change rewrites it.
    const forged = resign(contractOf("documentation", { base: r.base }), (value) => {
      value.task.scope = ["docs/**", ".github/ci-kit-agents.json"];
    });
    assert.deepEqual(contractProblems(forged), []);
    const head = commit(r.root, { ".github/ci-kit-agents.json": '{"version":1,"agents":[]}\n' }, "grants");
    assert.equal(changeOf(r.root, forged, head).problems, undefined);
    const result = await drafted(r, forged, head);
    refusedPush(result, /branch\.push-draft is denied: always-denied-path/);
  });

  it("refuses a path outside the agent's remote grant", async () => {
    const r = clone();
    const grants = grantsWith((agent) => (agent.remote = { allow: ["docs/guide.md"] }));
    const result = await drafted(r, contractOf("documentation", { base: r.base }), r.modes, { grants });
    refusedPush(result, /branch\.push-draft is denied: path-not-granted/);
  });
});

describe("ci-kit agent draft: the second review (#137)", () => {
  it("drafts a many-line change: the patch is built without spreading its lines", async () => {
    const lines = "\n".repeat(200_000);
    assert.equal(unifiedDiff("many.md", null, lines).split("\n").length, 200_000 + 4);
    const r = clone();
    const head = commit(r.root, { "docs/many.md": lines }, "many");
    const found = changeOf(r.root, contractOf("documentation", { base: r.base }), head);
    assert.equal(found.problems, undefined);
    assert.match(found.change.patch, /^@@ -0,0 \+1,200000 @@$/m);
  });

  it("allows a sourced kind's change inside its envelope: the sources are resolved at the base", async () => {
    // A test directory at the base is the `tests` kind's envelope (discovery.test-directories).
    const root = gitRepository({
      "README.md": "# app\n",
      "test/a.test.js": "export {};\n",
      ".github/workflows/ci.yml": WORKFLOW,
    });
    const base = git(root, "rev-parse", "HEAD");
    git(root, "switch", "-qc", "agent/docs/fix");
    const head = commit(root, { "test/b.test.js": "export {};\n" }, "tests");
    const grants = grantsWith((agent) => {
      agent.kinds = ["tests"];
      agent.remote = { allow: ["test/**"] };
    });
    const result = await drafted({ root, base }, contractOf("tests", { base }), head, { grants });
    assert.equal(result.code, EXIT.ok, result.out);
    assert.deepEqual(
      result.json.authorizations.map((item) => [item.action, item.decision]),
      [
        ["artifact.write", "allow"],
        ["branch.push-draft", "allow"],
      ]
    );
    // Without the test directory at the base, the same change is outside the kind's envelope.
    const bare = gitRepository({ "README.md": "# app\n", ".github/workflows/ci.yml": WORKFLOW });
    const bareBase = git(bare, "rev-parse", "HEAD");
    git(bare, "switch", "-qc", "agent/docs/fix");
    const bareHead = commit(bare, { "test/b.test.js": "export {};\n" }, "tests");
    const refused = await drafted({ root: bare, base: bareBase }, contractOf("tests", { base: bareBase }), bareHead, {
      grants,
    });
    assert.equal(refused.code, EXIT.findings, refused.out);
    assert.match(refused.json.problems.join("\n"), /branch\.push-draft is denied: outside-kind-envelope/);
    assert.match(refused.json.notes.join("\n"), /discovery\.test-directories resolves to no path/);
  });

  it("says a partial write was partial, and a refusal before any write wrote nothing", () => {
    const document = { ok: false, dryRun: false, contract: { kind: "documentation" }, files: [] };
    assert.equal(draftHeadline(document), "draft: refused, nothing written");
    const partial = {
      ...document,
      files: [
        { path: "pull-request.md", action: "create", written: true },
        { path: "change-summary.md", action: "create", written: false },
      ],
    };
    assert.match(draftHeadline(partial), /^draft: stopped after a partial write/);
    assert.equal(draftHeadline({ ...document, ok: true }), "draft: drafted (documentation)");
    assert.equal(
      draftHeadline({ ...document, ok: true, dryRun: true }),
      "draft: dry run, nothing written (documentation)"
    );
  });

  it("tells reviewers to check the contract's repository and base branch", () => {
    for (const template of Object.values(TEMPLATES)) {
      for (const line of template.checklist) {
        if (/policy check/.test(line)) assert.match(line, /--repository .*--branch <the contract's base ref>/);
      }
    }
  });
});
