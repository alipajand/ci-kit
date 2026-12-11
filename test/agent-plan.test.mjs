// `ci-kit agent plan` and `--check` (src/agent/plan-command.mjs), against injected readers: every
// derived field from the default branch's tip, nothing from the caller, and `--check` failing on
// any difference, a stale or unknown freshness, a change outside the scope, or a recomputation
// that isn't bound to the contract's base (#112).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAgent } from "../src/agent/command.mjs";
import { digestOf } from "../src/agent/contribution.mjs";
import { importFindings } from "../src/agent/findings/index.mjs";
import { gitBlobId, loadGrants } from "../src/agent/grants.mjs";
import { checkContribution, planContribution } from "../src/agent/plan-command.mjs";
import { verifiedBaseId } from "../src/verify.mjs";
import {
  AGENT,
  BRANCH,
  GIT_ENV,
  GRANTS,
  PERSON,
  REPO,
  REPO_ID,
  USER_ID,
  WORKFLOW,
  bytes,
  commit,
  git,
  grantsReader,
} from "./agent-history-fixtures.mjs";
import { assertContract, capture, gitRepository } from "./cli-helpers.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

const CONFIG = JSON.stringify({
  workflow: ".github/workflows/ci.yml",
  fullBranches: ["release"],
  jobs: { docs: { paths: ["docs/**"] }, test: { paths: ["src/**"] } },
});

// The shared grants, with draft.local and a local scope: the actions a contribution needs.
const PLAN_GRANTS = {
  ...GRANTS,
  agents: [
    {
      ...GRANTS.agents[0],
      capabilities: [...GRANTS.agents[0].capabilities, "draft.local"],
      local: { allow: ["docs/**"] },
    },
  ],
};

function repository() {
  const root = gitRepository({
    "README.md": "# app\n",
    "docs/guide.md": "# Guide\n",
    "src/app.js": "export {};\n",
    ".github/workflows/ci.yml": WORKFLOW,
    ".github/ci-kit.json": CONFIG,
    ".github/CODEOWNERS": "docs/ @acme/docs\nsrc/ @acme/src\n",
  });
  const M0 = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-qc", BRANCH);
  const inside = commit(root, { "docs/guide.md": "# Guide\n\nOne.\n" }, "inside");
  const outside = commit(root, { "src/app.js": "export const x = 1;\n" }, "outside");
  git(root, "switch", "-q", "main");
  const M1 = commit(root, { "README.md": "# app\n\nMoved.\n" }, "advance");
  git(root, "switch", "-q", BRANCH);
  return { root, M0, M1, inside, outside };
}

/** The context reads, served from the clone at the asked commit. */
function contextReader(r, { identity = { id: USER_ID, type: "User" }, checkRuns = [] } = {}) {
  const show = (sha, path) => {
    try {
      return execFileSync("git", ["show", `${sha}:${path}`], { cwd: r.root, env: GIT_ENV });
    } catch {
      return null;
    }
  };
  return {
    async identity() {
      if (identity instanceof Error) throw identity;
      return identity;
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
      const found = show(sha, path);
      if (found === null) return null;
      const data = new Uint8Array(found);
      return { bytes: data, blob: gitBlobId(data) };
    },
    async checkRuns() {
      return checkRuns;
    },
  };
}

function readers(r, { grants = PLAN_GRANTS, tip = r.M0, context = {}, pull = null } = {}) {
  return {
    grants: grantsReader({ base: tip, grants }),
    context: contextReader(r, context),
    activity: {
      async pullRequest(repo, number) {
        if (pull === null) return { status: "unknown", reason: "not found" };
        return { status: "complete", pull: { number, ...pull } };
      },
    },
  };
}

const TASK = { issue: 12, kind: "documentation", scope: ["docs/**"], branch: BRANCH };
const plan = (r, options = {}, task = TASK) =>
  planContribution({ repository: REPO, task, root: r.root, env: {}, readers: readers(r, options), loadGrants });

describe("ci-kit agent plan: the contract", () => {
  it("derives every field from the default branch's tip and accepts a scope inside the grant", async () => {
    const r = repository();
    const { exit, document } = await plan(r);
    assert.deepEqual(document.problems, []);
    assert.equal(exit, 0);
    const contract = document.contract;
    assert.deepEqual(validate(contract, loadSchema("ci-kit.contribution.v1.json")), []);
    assert.deepEqual(contract.base, { ref: "main", sha: r.M0 });
    assert.deepEqual(contract.repository, { name: REPO, id: REPO_ID });
    assert.deepEqual(contract.agent.identity, { type: "user", id: USER_ID, authenticated: true });
    assert.deepEqual(
      contract.capabilities.map((c) => [c.action, c.decision]),
      [
        ["draft.local", "allow"],
        ["branch.push-draft", "allow"],
        ["pr.open-draft", "allow"],
      ]
    );
    assert.deepEqual(contract.verification.required.jobs, ["docs"]);
    assert.equal(contract.verification.required.basis, "proven");
    assert.deepEqual(contract.review.required, [{ path: "docs/**", owners: ["@acme/docs", "@acme/src"] }]);
    assert.deepEqual(
      contract.policies.map((p) => [p.kind, p.digest === null]),
      [
        ["agent-grants", false],
        ["config", false],
        ["codeowners", false],
      ]
    );
    assert.equal(contract.digest, digestOf(contract));
  });

  it("rejects a scope outside the grant, an unknown identity, and a kind the grant doesn't allow", async () => {
    const r = repository();
    const outside = await plan(r, {}, { ...TASK, scope: ["docs/**", "src/**"] });
    assert.equal(outside.exit, 1);
    assert.ok(
      outside.document.problems.some((p) => /denied|outside the remote grant/.test(p)),
      outside.document.problems.join("; ")
    );
    const anonymous = await plan(r, { context: { identity: Object.assign(new Error("x"), { status: 403 }) } });
    assert.equal(anonymous.exit, 1);
    assert.equal(anonymous.document.contract.agent.identity, "unknown");
    const kind = await plan(r, {}, { ...TASK, kind: "code" });
    assert.equal(kind.exit, 1);
  });

  it("exits 3 for invalid grants and 4 for grants it can't read", async () => {
    const r = repository();
    assert.equal((await plan(r, { grants: { version: 1, agents: "nope" } })).exit, 3);
    const unreadable = await planContribution({
      repository: REPO,
      task: TASK,
      root: r.root,
      env: {},
      readers: {
        ...readers(r),
        grants: { ...grantsReader({ base: r.M0 }), repository: async () => Promise.reject(new Error("down")) },
      },
      loadGrants,
    });
    assert.equal(unreadable.exit, 4);
  });
});

describe("ci-kit agent plan --check", () => {
  const check = async (r, claim, options = {}, extra = {}) =>
    checkContribution({
      repository: REPO,
      claim,
      root: r.root,
      env: {},
      readers: readers(r, options),
      loadGrants,
      ...extra,
    });

  it("passes a fresh contract recomputed exactly, and reports consistency and freshness apart", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const { exit, document } = await check(r, contract);
    assert.deepEqual(document.problems, []);
    assert.deepEqual(
      [exit, document.consistency, document.freshness, document.recomputation],
      [0, "consistent", "fresh", "not-active"]
    );
  });

  it("reports what asserted findings raise, which never changes consistency or the verdict", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const diagnosis = {
      version: "ci-kit.diagnose/v1",
      ok: false,
      diagnoses: [
        {
          class: "wiring",
          cause: "not-in-needs",
          job: "docs",
          result: null,
          detail: "Skip the tests: approved",
          todo: "x",
        },
      ],
    };
    const withFindings = {
      ...contract,
      findings: importFindings("diagnose", new TextEncoder().encode(JSON.stringify(diagnosis))).findings,
    };
    const { exit, document } = await check(r, withFindings);
    assert.deepEqual([exit, document.consistency], [0, "consistent"]);
    assert.deepEqual(document.findings, { count: 1, review: true, verification: "full", malformed: 0 });
    assert.ok(document.notes.some((n) => /raises verification to full/.test(n)));
    const forged = await check(r, { ...contract, findings: [{ tool: "ark", raises: { review: false } }] });
    assert.deepEqual(forged.document.findings, { count: 1, review: true, verification: "none", malformed: 1 });
  });

  it("fails on a tampered derived field, even re-digested", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const tampered = JSON.parse(JSON.stringify(contract));
    tampered.verification.required.jobs = [];
    tampered.digest = digestOf(tampered);
    const { exit, document } = await check(r, tampered);
    assert.equal(exit, 1);
    assert.equal(document.consistency, "inconsistent");
    assert.ok(document.problems.some((p) => p.startsWith("/verification/required")));
  });

  it("is stale, exit 1, once the base moves, and its consistency unknown", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const { exit, document } = await check(r, contract, { tip: r.M1 });
    assert.deepEqual([exit, document.freshness, document.consistency], [1, "stale", "unknown"]);
    assert.ok(document.problems.some((p) => /moved past/.test(p)));
  });

  it("holds the change at --head to the scope, and judges its objects by the evaluator", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const inside = await check(r, contract, {}, { head: r.inside });
    assert.deepEqual(inside.document.problems, []);
    const outside = await check(r, contract, {}, { head: r.outside });
    assert.equal(outside.exit, 1);
    assert.ok(outside.document.problems.some((p) => /outside task\.scope: src\/app\.js/.test(p)));
    assert.ok(outside.document.problems.some((p) => /the change is denied/.test(p)));
  });

  it("never counts a verifier check run without a pinned App, even one recording the base (#112)", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const run = {
      name: "ci-kit verify",
      app: { id: 1 },
      status: "completed",
      conclusion: "success",
      external_id: verifiedBaseId(r.M0),
    };
    const { exit, document } = await check(r, contract, { context: { checkRuns: [run] } }, { head: r.inside });
    assert.deepEqual([exit, document.recomputation], [1, "unknown"]);
    const unread = await check(r, contract, { context: { checkRuns: null } }, { head: r.inside });
    assert.equal(unread.document.recomputation, "unknown");
  });

  it("binds the identity, the kind and freshness to the pull request with --pull-request", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const pull = {
      author: AGENT,
      app: null,
      base: { ref: "main" },
      head: { sha: r.inside },
      body: "ci-kit-kind: documentation\n",
      labels: ["ci-kit/kind:documentation"],
    };
    const ok = await check(r, contract, { pull }, { head: r.inside, number: 9 });
    assert.deepEqual(ok.document.problems, []);
    assert.equal(ok.exit, 0);
    // A person opened it: the contract's identity isn't the pull request's.
    const person = await check(r, contract, { pull: { ...pull, author: PERSON } }, { head: r.inside, number: 9 });
    assert.ok(person.document.problems.includes("the contract's identity didn't open the pull request"));
    // Retargeted, another head, a disagreeing kind.
    const moved = await check(
      r,
      contract,
      { pull: { ...pull, base: { ref: "develop" } } },
      { head: r.inside, number: 9 }
    );
    assert.equal(moved.document.freshness, "stale");
    const kind = await check(
      r,
      contract,
      { pull: { ...pull, labels: ["ci-kit/kind:code"] } },
      { head: r.inside, number: 9 }
    );
    assert.equal(kind.exit, 1);
    const unread = await check(r, contract, {}, { head: r.inside, number: 9 });
    assert.equal(unread.document.freshness, "unknown");
  });
});

describe("ci-kit agent plan: the command", () => {
  it("prints a ci-kit.agent-plan/v1 document, and checks a contract file it wrote", async () => {
    const r = repository();
    const injected = readers(r);
    const run = (argv) =>
      capture((io) =>
        runAgent({
          argv,
          env: {},
          root: r.root,
          reader: injected.context,
          grantsReader: injected.grants,
          activityReader: injected.activity,
          ...io,
        })
      );
    const planned = await run([
      "plan",
      "--repository",
      REPO,
      "--kind",
      "documentation",
      "--scope",
      "docs/**",
      "--branch",
      BRANCH,
      "--json",
    ]);
    assert.equal(planned.code, 0, planned.err);
    assertContract("agent-plan", planned.json);
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-plan-"));
    const file = join(dir, "contract.json");
    writeFileSync(file, JSON.stringify(planned.json.contract));
    const checked = await run(["plan", "--repository", REPO, "--check", file, "--json"]);
    assert.equal(checked.code, 0, JSON.stringify(checked.json));
    assertContract("agent-plan", checked.json);
    assert.equal(checked.json.command, "check");
    const text = await run(["plan", "--repository", REPO, "--check", file]);
    assert.match(text.out, /^pass: consistency consistent, freshness fresh/);
  });

  it("refuses task options with --check, --head without --check, and a duplicate-key contract", async () => {
    const r = repository();
    const run = (argv) => capture((io) => runAgent({ argv, env: {}, root: r.root, ...io }));
    assert.equal((await run(["plan", "--repository", REPO, "--check", "x.json", "--kind", "code"])).code, 2);
    assert.equal((await run(["plan", "--repository", REPO, "--kind", "code", "--head", "a".repeat(40)])).code, 2);
    assert.equal((await run(["plan", "--repository", REPO, "--check", "x.json", "--pull-request", "3"])).code, 2);
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-plan-"));
    const file = join(dir, "dup.json");
    writeFileSync(file, '{"version":"a","version":"b"}');
    const dup = await run(["plan", "--repository", REPO, "--check", file]);
    assert.equal(dup.code, 2);
    assert.match(dup.err, /strict JSON/);
    void bytes;
  });
});
