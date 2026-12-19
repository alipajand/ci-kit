// `ci-kit agent plan` and `--check` (src/agent/plan-command.mjs), against injected readers: every
// derived field from the default branch's tip, nothing from the caller, and `--check` failing on
// any difference, a stale or unknown freshness, a change outside the scope, or a recomputation
// that isn't bound to the contract's base (#112).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAgent } from "../src/agent/command.mjs";
import { digestOf } from "../src/agent/contribution.mjs";
import { importFindings } from "../src/agent/findings/index.mjs";
import { gitBlobId, loadGrants, strictJsonCheck } from "../src/agent/grants.mjs";
import {
  PLAN_FILE_LIMIT,
  checkContribution,
  contractFits,
  evidenceExpectation,
  planContribution,
  readBounded,
  pushBinding,
  pushContent,
} from "../src/agent/plan-command.mjs";
import { verifiedBaseId } from "../src/verify.mjs";
import {
  AGENT,
  ASSUMED,
  BRANCH,
  GIT_ENV,
  GRANTS,
  PERSON,
  REPO,
  REPO_ID,
  USER_ID,
  T,
  WORKFLOW,
  ZERO,
  bytes,
  commit,
  entry,
  git,
  grantsReader,
  listing,
} from "./agent-history-fixtures.mjs";
import { assertContract, capture, gitRepository } from "./cli-helpers.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

const CONFIG = JSON.stringify({
  version: 1,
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
  // A lockfile inside docs/**: in scope, but the security-remediation floor is full verification.
  git(root, "switch", "-qc", "lockfile", inside);
  const lockfile = commit(root, { "docs/package-lock.json": "{}\n" }, "lockfile");
  git(root, "switch", "-q", BRANCH);
  return { root, M0, M1, inside, outside, lockfile };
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

function readers(
  r,
  { grants = PLAN_GRANTS, tip = r.M0, context = {}, pull = null, pushes, branchHead, older = {} } = {}
) {
  // The head branch's activity: by default the agent created it at the pull request's head.
  const branchActivity = pushes ?? listing(entry(1, 5, "branch_creation", ZERO, pull?.head?.sha ?? r.inside));
  return {
    grants: grantsReader({ base: tip, grants, older }),
    context: contextReader(r, context),
    activity: {
      async pullRequest(repo, number) {
        if (pull === null) return { status: "unknown", reason: "not found" };
        return { status: "complete", pull: { number, ...pull } };
      },
      async activity() {
        return branchActivity;
      },
      async head() {
        return branchHead ?? { sha: pull?.head?.sha ?? r.inside };
      },
      async pullsForHead() {
        return { status: "complete", reason: null, pulls: pull ? [{ number: 9, createdAt: T(7), ...pull }] : [] };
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

  it("doesn't accept a contract --check can't read (#128 review)", async () => {
    const r = repository();
    // One permitted path, repeated: planning reads it once, the contract keeps the list as given.
    const path = `docs/${"abcdefgh/".repeat(100)}x.md`;
    const repeated = await plan(r, {}, { ...TASK, scope: Array.from({ length: 1200 }, () => path) });
    assert.equal(repeated.exit, 1);
    assert.ok(repeated.document.problems.some((p) => /larger than the 1048576 bytes --check reads/.test(p)));
    assert.equal(contractFits(repeated.document.contract), false);
    const ordinary = await plan(r, {}, { ...TASK, scope: [path] });
    assert.deepEqual(ordinary.document.problems, []);
    assert.equal(contractFits(ordinary.document.contract), true);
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

describe("readBounded: the contract and evidence files --check reads (#128 review)", () => {
  it("reads a regular file, and refuses one over the limit, a directory and a named pipe", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-plan-read-"));
    writeFileSync(join(dir, "ok.json"), "{}");
    assert.deepEqual(readBounded(join(dir, "ok.json")), { bytes: new TextEncoder().encode("{}") });
    writeFileSync(join(dir, "big.json"), Buffer.alloc(PLAN_FILE_LIMIT + 1, 0x20));
    assert.match(readBounded(join(dir, "big.json")).error, /is larger than 1048576 bytes/);
    assert.match(readBounded(dir).error, /isn't a regular file/);
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [join(dir, "pipe.json")]);
      assert.match(readBounded(join(dir, "pipe.json")).error, /isn't a regular file/);
    }
  });

  it(
    "reads no more than the limit from a file whose reported size is 0",
    { skip: !existsSync("/proc/self/pagemap") && "Linux only" },
    () => {
      assert.match(readBounded("/proc/self/pagemap").error ?? "", /is larger than|can't be read/);
    }
  );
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
      head: { sha: r.inside, ref: BRANCH, repositoryId: REPO_ID },
      sameRepository: true,
      body: "ci-kit-kind: documentation\n",
      labels: ["ci-kit/kind:documentation"],
    };
    const ok = await check(r, contract, { pull }, { head: r.inside, number: 9, assumptions: ASSUMED });
    assert.deepEqual(ok.document.problems, []);
    assert.deepEqual(ok.document.pushes, { status: "bound", reasons: [] });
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
      { head: r.inside, number: 9, assumptions: ASSUMED }
    );
    // With the retention assumed, so the declaration alone fails it (#128 review).
    assert.equal(kind.exit, 1);
    assert.deepEqual(kind.document.problems, [
      "the pull request's kind: the body line and the label name different kinds",
    ]);
    const other = await check(
      r,
      contract,
      { pull: { ...pull, body: "ci-kit-kind: code\n", labels: ["ci-kit/kind:code"] } },
      { head: r.inside, number: 9, assumptions: ASSUMED }
    );
    assert.equal(other.exit, 1);
    assert.deepEqual(other.document.problems, ["the pull request's declared kind isn't the contract's"]);
    const unread = await check(r, contract, {}, { head: r.inside, number: 9 });
    assert.equal(unread.document.freshness, "unknown");
  });
});

describe("ci-kit agent plan: the independent review's regressions", () => {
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
  const redigest = (contract, change) => {
    const copy = JSON.parse(JSON.stringify(contract));
    change(copy);
    copy.digest = digestOf(copy);
    return copy;
  };

  it("never lets a contract claim a result: evidence, recomputation and review are compared", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const evidence = {
      contract: "ci-kit.evidence/v1",
      digest: `sha256:${"a".repeat(64)}`,
      consistency: "pass",
      execution: "observed",
      provenance: "authenticated",
    };
    for (const [pointer, change] of [
      ["/verification/recomputation", (c) => (c.verification.recomputation = "pass")],
      ["/verification/evidence", (c) => c.verification.evidence.push(evidence)],
      ["/review/independent", (c) => (c.review.independent = { required: false, excluded: [] })],
      ["/review/ownerReview", (c) => (c.review.ownerReview = { independent: true })],
      ["/review/policyChange", (c) => (c.review.policyChange = true)],
      ["/exclusions", (c) => (c.exclusions = [])],
    ]) {
      const { exit, document } = await check(r, redigest(contract, change));
      assert.equal(exit, 1, pointer);
      assert.ok(
        document.problems.some((p) => p.startsWith(pointer)),
        `${pointer}: ${document.problems.join("; ")}`
      );
    }
  });

  it("names what a directory entry can't hold, and marks an exact policy path a policy change", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    for (const glob of ["**/agents.md", "docs/codeowners", "docs/security.md"])
      assert.ok(contract.exclusions.includes(glob), glob);
    assert.ok(!contract.exclusions.includes(".github/workflows/"));
    assert.equal(contract.review.policyChange, false);
    const exact = (await plan(r, {}, { ...TASK, scope: ["docs/guide.md"] })).document.contract;
    assert.deepEqual(exact.exclusions, []);
    const ci = (await plan(r, {}, { issue: 1, kind: "ci", scope: [".github/workflows/ci.yml"] })).document.contract;
    assert.equal(ci.review.policyChange, true);
  });

  it("binds the pull request's head branch and repository to the contract", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const pull = {
      author: AGENT,
      app: null,
      base: { ref: "main" },
      head: { sha: r.inside, ref: BRANCH, repositoryId: REPO_ID },
      sameRepository: true,
      body: "ci-kit-kind: documentation\n",
      labels: ["ci-kit/kind:documentation"],
    };
    const at = (p) => check(r, contract, { pull: p }, { head: r.inside, number: 9 });
    const renamed = await at({ ...pull, head: { ...pull.head, ref: "unprefixed" } });
    assert.ok(renamed.document.problems.includes("the pull request's head branch isn't the contract's"));
    const fork = await at({ ...pull, head: { ...pull.head, repositoryId: 999 }, sameRepository: false });
    assert.ok(fork.document.problems.includes("the pull request's head isn't in this repository"));
    const { contract: branchless } = (await plan(r, {}, { ...TASK, branch: undefined })).document;
    const none = await check(r, branchless, { pull }, { head: r.inside, number: 9 });
    assert.ok(none.document.problems.includes("the contract plans no branch, so no pull request is its"));
  });

  it("fails a change that needs more than the contract planned, and plans an exact lockfile full", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const ok = await check(r, contract, {}, { head: r.inside });
    assert.deepEqual(ok.document.after, { mode: ok.document.after.mode, jobs: ["docs"], floors: ["plan"] });
    const { exit, document } = await check(r, contract, {}, { head: r.lockfile });
    assert.equal(exit, 1);
    assert.equal(document.after.mode, "full");
    assert.ok(
      document.problems.some((p) => /needs full verification/.test(p)),
      document.problems.join("; ")
    );
    const exact = (await plan(r, {}, { ...TASK, scope: ["docs/package-lock.json"] })).document.contract;
    assert.equal(exact.verification.required.basis, "full");
  });

  it("answers a contract that isn't an object, or a branch that isn't plain, without reading it", async () => {
    const r = repository();
    assert.deepEqual((await check(r, null)).document.problems, ["the contract isn't a JSON object"]);
    assert.equal((await check(r, [])).exit, 1);
    const { contract } = (await plan(r)).document;
    const odd = redigest(contract, (c) => (c.task.branch = "../../user"));
    const { exit, document } = await check(r, odd);
    assert.equal(exit, 1);
    assert.ok(document.problems.includes("task.branch isn't a plain branch name"));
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
    // A contract file that can't be read is an environment error (4), as findings import has it.
    assert.equal(
      (
        await run([
          "plan",
          "--repository",
          REPO,
          "--check",
          join(mkdtempSync(join(tmpdir(), "ci-kit-plan-")), "no-such.json"),
        ])
      ).code,
      4
    );
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-plan-"));
    const file = join(dir, "dup.json");
    writeFileSync(file, '{"version":"a","version":"b"}');
    const dup = await run(["plan", "--repository", REPO, "--check", file]);
    assert.equal(dup.code, 2);
    assert.match(dup.err, /strict JSON/);
    void bytes;
  });
});

// #113 review, finding A: a push after the pull request opened is bound to the contract. The
// content check judges what the head holds, never who pushed it, so --check with a pull request
// binds every push to the head to the contract's identity, and never passes what it can't show.
// #128 review: the after-change requirement reads the base's and the head's graphs together, as
// the plan action does, so a component root only the head adds raises its kind's floor.
describe("ci-kit agent plan --check: the change's own graph", () => {
  const TF_CONFIG = JSON.stringify({
    version: 1,
    workflow: ".github/workflows/ci.yml",
    fullBranches: ["release"],
    components: [{ adapter: "terraform", include: ["infra/*"] }],
    jobs: { infra: { paths: ["infra/**"] }, test: { paths: ["src/**"] } },
  });
  const TF_GRANTS = {
    ...PLAN_GRANTS,
    agents: [
      {
        ...PLAN_GRANTS.agents[0],
        kinds: ["code"],
        remote: { allow: ["infra/**"] },
        local: { allow: ["infra/**"] },
      },
    ],
  };
  for (const existing of [false, true]) {
    it(`a change to ${existing ? "an existing" : "a new"} Terraform root needs full verification`, async () => {
      const files = {
        "README.md": "# a\n",
        "src/app.js": "x\n",
        ".github/workflows/ci.yml": WORKFLOW,
        ".github/ci-kit.json": TF_CONFIG,
        ".github/CODEOWNERS": "* @acme\n",
        "infra/README": "x\n",
      };
      if (existing) files["infra/old/main.tf"] = 'resource "null_resource" "a" {}\n';
      const root = gitRepository(files);
      const M0 = git(root, "rev-parse", "HEAD");
      git(root, "switch", "-qc", BRANCH);
      const path = existing ? "infra/old/main.tf" : "infra/new/main.tf";
      const head = commit(root, { [path]: 'resource "null_resource" "b" {}\n' }, "change");
      const r = { root, M0, inside: head };
      const task = { issue: 1, kind: "code", scope: [path], branch: BRANCH };
      const planned = await plan(r, { grants: TF_GRANTS }, task);
      assert.equal(planned.exit, 0, planned.document.problems.join("; "));
      const { exit, document } = await checkContribution({
        repository: REPO,
        claim: planned.document.contract,
        root,
        env: {},
        readers: readers(r, { grants: TF_GRANTS }),
        loadGrants,
        head,
      });
      assert.ok(document.after.floors.includes("full"), JSON.stringify(document.after));
      assert.equal(document.after.mode, "full");
      if (planned.document.contract.verification.required.basis !== "full") {
        assert.equal(exit, 1);
        assert.ok(
          document.problems.some((p) => /needs full verification/.test(p)),
          document.problems.join("\n")
        );
      }
    });
  }
});

describe("ci-kit agent plan --check: what evidence must say (#128 review)", () => {
  const claim = {
    base: { ref: "main", sha: "b".repeat(40) },
    policies: [{ kind: "config", path: ".github/ci-kit.json", source: "base", digest: `sha256:${"c".repeat(64)}` }],
  };
  const head = "d".repeat(40);
  const bytes = (document) => new TextEncoder().encode(JSON.stringify(document));
  it("binds a pull_request run to the head through its pull request's head, and to the contract's base", () => {
    const expected = evidenceExpectation(
      bytes({ event: "pull_request", commit: "e".repeat(40) }),
      { repository: REPO },
      { claim, head }
    );
    assert.deepEqual(expected, {
      repository: REPO,
      configDigest: `sha256:${"c".repeat(64)}`,
      sha: "e".repeat(40),
      headSha: head,
      base: "b".repeat(40),
    });
  });
  it("holds any other run's commit, or an unreadable document's, to the head itself", () => {
    for (const document of [bytes({ event: "push", commit: "e".repeat(40) }), new Uint8Array([0xff, 0xfe])]) {
      const expected = evidenceExpectation(document, { repository: REPO }, { claim, head });
      assert.equal(expected.sha, head);
      assert.equal(expected.headSha, undefined);
      assert.equal(expected.configDigest, `sha256:${"c".repeat(64)}`);
    }
  });
});

describe("ci-kit agent plan --check: pushes after the pull request opened (finding A)", () => {
  const OTHER = { id: 4242, type: "User", login: "other-agent" };
  const TWO = {
    ...PLAN_GRANTS,
    agents: [
      ...PLAN_GRANTS.agents,
      { ...PLAN_GRANTS.agents[0], id: "other-agent", identity: { type: "user", userId: OTHER.id } },
    ],
  };
  const pullOn = (r) => ({
    author: AGENT,
    app: null,
    base: { ref: "main" },
    head: { sha: r.inside, ref: BRANCH, repositoryId: REPO_ID },
    sameRepository: true,
    body: "ci-kit-kind: documentation\n",
    labels: ["ci-kit/kind:documentation"],
  });
  const check = (r, contract, options, extra = {}) =>
    checkContribution({
      repository: REPO,
      claim: contract,
      root: r.root,
      env: {},
      readers: readers(r, options),
      loadGrants,
      head: r.inside,
      number: 9,
      assumptions: ASSUMED,
      ...extra,
    });

  it("denies a push to the head by another agent entry, even when the head's content is in scope", async () => {
    const r = repository();
    const { contract } = (await plan(r, { grants: TWO })).document;
    const pushes = listing(entry(1, 5, "branch_creation", ZERO, r.M0), entry(2, 10, "push", r.M0, r.inside, OTHER));
    const { exit, document } = await check(r, contract, { grants: TWO, pull: pullOn(r), pushes });
    assert.equal(exit, 1);
    assert.equal(document.pushes.status, "deny");
    assert.match(document.pushes.reasons.join("\n"), /activity 2 is entry other-agent's/);
    assert.equal(document.ok, false);
  });

  it("passes a person's push, and the contract identity's own pushes", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const pushes = listing(entry(1, 5, "branch_creation", ZERO, r.M0), entry(2, 10, "push", r.M0, r.inside, PERSON));
    const { exit, document } = await check(r, contract, { pull: pullOn(r), pushes });
    assert.deepEqual(document.pushes, { status: "bound", reasons: [] });
    assert.equal(exit, 0, document.problems.join("; "));
  });

  // #128 review: a report on the head must not stand for a push the head no longer shows. The
  // contract identity's own pushes are each held to the contract over their own difference.
  it("fails a push outside the scope even when a later push removed it from the head", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    // The branch is M0 -> inside -> outside (src/app.js); a revert puts src/app.js back.
    const revert = commit(r.root, { "src/app.js": "export {};\n" }, "revert");
    const pushes = listing(
      entry(1, 5, "branch_creation", ZERO, r.M0),
      entry(2, 10, "push", r.M0, r.inside),
      entry(3, 15, "push", r.inside, r.outside),
      entry(4, 20, "push", r.outside, revert)
    );
    const pull = { ...pullOn(r), head: { ...pullOn(r).head, sha: revert } };
    const { exit, document } = await check(r, contract, { pull, pushes }, { head: revert });
    assert.deepEqual(document.pushes, { status: "bound", reasons: [] });
    assert.equal(document.after.jobs.includes("test"), false, "the head's own change is docs only");
    assert.equal(exit, 1);
    // The push that carried src/app.js and the one that took it out both changed a path outside
    // the scope; the creation and the docs push didn't.
    for (const id of [3, 4]) {
      assert.ok(
        document.problems.includes(
          `activity ${id}: the contract identity's push changed paths outside task.scope: src/app.js`
        ),
        document.problems.join("\n")
      );
    }
    assert.ok(!document.problems.some((p) => /^activity [12]:/.test(p)), document.problems.join("\n"));
    assert.deepEqual(document.checked, { base: r.M0, head: revert, pullRequest: 9 });
  });

  it("is unknown for a push whose commits aren't in the clone, a force-push's discarded one included", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const gone = "e".repeat(40);
    const pushes = listing(
      entry(1, 5, "branch_creation", ZERO, r.M0),
      entry(2, 10, "push", r.M0, gone),
      entry(3, 15, "force_push", gone, r.inside)
    );
    const { exit, document } = await check(r, contract, { pull: pullOn(r), pushes });
    assert.equal(exit, 1);
    for (const id of [2, 3]) {
      assert.ok(
        document.problems.some((p) => p.startsWith(`activity ${id}: the contract identity's push can't be read`)),
        document.problems.join("\n")
      );
    }
  });

  it("pushContent: skips a deletion, fails a push naming no commit, and reports the evaluator's deny", async () => {
    const A = "a".repeat(40);
    const B = "b".repeat(40);
    const objects = { objects: [{ old: "docs/a.md", new: "docs/a.md" }] };
    const problems = await pushContent({
      own: [
        { id: 1, type: "branch_deletion", before: A, after: null },
        { id: 2, type: "push", before: A, after: "not-a-commit" },
        { id: 3, type: "push", before: A, after: B },
      ],
      base: A,
      objectsOf: () => objects,
      scope: [],
      judge: async () => ({ decision: "deny", reason: "no-grant", step: 3, detail: "not granted" }),
    });
    assert.deepEqual(problems, [
      "activity 2: the contract identity's push names no commit, so its change can't be read",
      "activity 3: the contract identity's push changed paths outside task.scope: docs/a.md",
      "activity 3: the contract identity's push is denied: no-grant (step 3): not granted",
    ]);
  });

  it("names the base, head and pull request it evaluated, and null for what it didn't", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const bound = await check(r, contract, { pull: pullOn(r) });
    assert.equal(bound.exit, 0, bound.document.problems.join("; "));
    assert.deepEqual(bound.document.checked, { base: r.M0, head: r.inside, pullRequest: 9 });
    const bare = await check(r, contract, {}, { head: undefined, number: undefined });
    assert.deepEqual(bare.document.checked, { base: r.M0, head: null, pullRequest: null });
    assert.equal(bare.document.after, undefined, "no change was checked");
  });

  it("checks evidence only against --head: none, or another commit, is a problem", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const path = join(mkdtempSync(join(tmpdir(), "ci-kit-evidence-")), "evidence.json");
    writeFileSync(path, "{}");
    for (const [head, expected] of [
      [undefined, { repository: REPO }],
      [r.inside, { repository: REPO, sha: r.outside }],
    ]) {
      const { exit, document } = await check(
        r,
        contract,
        {},
        { head, number: undefined, evidence: [{ path, expected }] }
      );
      assert.equal(exit, 1);
      assert.ok(
        document.problems.includes(
          "an evidence document is checked only against --head, the commit this report evaluates"
        )
      );
      assert.deepEqual(document.evidence, []);
    }
    const run = await capture((io) =>
      runAgent({
        argv: ["plan", "--repository", REPO, "--check", "x.json", "--evidence", path],
        env: {},
        root: r.root,
        ...io,
      })
    );
    assert.equal(run.code, 2);
    assert.match(run.err, /--evidence needs --head/);
  });

  it("denies a revoked agent's push: revocation removes authorization, not scrutiny", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const FORMER = { id: 777, type: "User", login: "renamed" };
    const older = {
      ["f".repeat(40)]: {
        version: 1,
        agents: [{ ...PLAN_GRANTS.agents[0], id: "old-agent", identity: { type: "user", userId: 777 } }],
      },
    };
    const pushes = listing(entry(1, 5, "branch_creation", ZERO, r.M0), entry(2, 10, "push", r.M0, r.inside, FORMER));
    const { exit, document } = await check(r, contract, { pull: pullOn(r), pushes, older });
    assert.equal(document.pushes.status, "deny");
    assert.match(document.pushes.reasons.join("\n"), /revoked agent identity/);
    assert.equal(exit, 1);
  });

  it("is unknown for an unclassifiable actor, or a Bot no entry names", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    for (const actor of [{ unknown: "the actor wasn't read" }, { id: 9900, type: "Bot", login: "stranger[bot]" }]) {
      const pushes = listing(entry(1, 5, "branch_creation", ZERO, r.M0), entry(2, 10, "push", r.M0, r.inside, actor));
      const { exit, document } = await check(r, contract, { pull: pullOn(r), pushes });
      assert.equal(document.pushes.status, "unknown", JSON.stringify(actor));
      assert.equal(exit, 1);
    }
  });

  it("returns the contract identity's own pushes oldest first", () => {
    const r = repository();
    const pushes = listing(entry(1, 5, "branch_creation", ZERO, r.M0), entry(2, 10, "push", r.M0, r.inside));
    const current = { agents: PLAN_GRANTS.agents };
    const identity = { type: "user", id: PLAN_GRANTS.agents[0].identity.userId };
    const answer = pushBinding({
      identity,
      current,
      history: {
        status: "complete",
        identities: [PLAN_GRANTS.agents[0].identity],
        conflicts: [],
        conflictAccounts: [],
      },
      mappings: new Map(),
      activity: pushes,
      branchHead: { sha: r.inside },
      pulls: { status: "complete", reason: null, pulls: [] },
      head: r.inside,
      assumptions: ASSUMED,
    });
    assert.equal(answer.status, "bound", JSON.stringify(answer));
    assert.deepEqual(
      answer.own.map((push) => push.id),
      [1, 2]
    );
  });

  it("is unknown when the grants file's history wasn't read completely, even for the identity's own pushes", () => {
    const current = { agents: PLAN_GRANTS.agents };
    const identity = { type: "user", id: PLAN_GRANTS.agents[0].identity.userId };
    const answer = pushBinding({ identity, current, history: { status: "unknown", identities: [], conflicts: [] } });
    assert.deepEqual(answer, { status: "unknown", reasons: ["the grants file's history wasn't read completely"] });
  });

  it("is unknown when the listing doesn't end at --head: a push the listing doesn't show yet", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const pushes = listing(entry(1, 5, "branch_creation", ZERO, r.M0));
    const { exit, document } = await check(r, contract, { pull: pullOn(r), pushes });
    assert.equal(document.pushes.status, "unknown");
    assert.match(document.pushes.reasons[0], /doesn't end at the branch's head/);
    assert.equal(exit, 1);
  });

  it("is unknown without assumption A1: aged-out pushes can't be shown to be the identity's", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const { exit, document } = await check(r, contract, { pull: pullOn(r) }, { assumptions: undefined });
    assert.equal(document.pushes.status, "unknown");
    assert.match(document.pushes.reasons[0], /assumption A1/);
    assert.equal(exit, 1);
  });

  it("is unknown when the branch's oldest retained entry isn't its creation", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const pushes = listing(entry(2, 10, "push", r.M0, r.inside));
    const { document } = await check(r, contract, { pull: pullOn(r), pushes });
    assert.equal(document.pushes.status, "unknown");
  });

  it("reports no pushes result without a pull request", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const { document } = await check(r, contract, {}, { number: undefined });
    assert.equal(document.pushes, undefined);
  });

  it("the pure judgement: an identity that isn't exactly one current entry is unknown", () => {
    const current = { agents: PLAN_GRANTS.agents };
    for (const identity of ["unknown", { type: "user", id: 1 }, { type: "app", id: 5 }]) {
      assert.equal(pushBinding({ identity, current }).status, "unknown");
    }
  });
});

// CodeRabbit's review of #128: each finding's regression, against the same injected readers.
describe("ci-kit agent plan: CodeRabbit's review (#128)", () => {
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
  const redigest = (contract, change) => {
    const copy = JSON.parse(JSON.stringify(contract));
    change(copy);
    copy.digest = digestOf(copy);
    return copy;
  };

  it("refuses a file whose reported size is 0 once more than the limit has been read", () => {
    // A stand-in file system: a regular file reported as empty that keeps supplying bytes, as
    // /proc does. Only the guard after each read stops it.
    let supplied = 0;
    const fs = {
      openSync: () => 3,
      fstatSync: () => ({ isFile: () => true, size: 0 }),
      readSync: (fd, buffer, offset, length) => {
        const n = Math.min(length, 64 * 1024);
        buffer.fill(0x20, offset, offset + n);
        supplied += n;
        return n;
      },
      closeSync: () => {},
    };
    assert.deepEqual(readBounded("/virtual/zero-size", { fs }), {
      error: "/virtual/zero-size is larger than 1048576 bytes",
    });
    assert.ok(supplied > PLAN_FILE_LIMIT && supplied <= PLAN_FILE_LIMIT + 64 * 1024, String(supplied));
  });

  it("reports a contract that isn't strict JSON by offset only, never quoting it, in both commands", async () => {
    const r = repository();
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-plan-"));
    const file = join(dir, "dup.json");
    writeFileSync(file, '{"leaked-key-name":1,"leaked-key-name":2}');
    const bad = join(dir, "bad.json");
    writeFileSync(bad, '{"leaked-token-text" 1}');
    const run = (argv) => capture((io) => runAgent({ argv, env: {}, root: r.root, ...io }));
    const findings = join(dir, "f.json");
    writeFileSync(findings, "{}");
    for (const path of [file, bad]) {
      for (const argv of [
        ["plan", "--repository", REPO, "--check", path],
        ["findings", "import", "--tool", "ark", "--file", findings, "--contract", path, "--json"],
      ]) {
        const result = await run(argv);
        assert.equal(result.code, 2, argv.join(" "));
        assert.match(result.err, /the contract isn't strict JSON \(at offset \d+\)/);
        assert.doesNotMatch(result.err, /leaked/);
      }
    }
  });

  it("reports the parser's own offset, never a number a repeated key spells, in both commands", async () => {
    const r = repository();
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-plan-"));
    const text = '{"at offset 12345":1,"at offset 12345":2}';
    const file = join(dir, "dup.json");
    writeFileSync(file, text);
    const { offset } = strictJsonCheck(text);
    assert.ok(Number.isSafeInteger(offset) && offset < text.length);
    const findings = join(dir, "f.json");
    writeFileSync(findings, "{}");
    const run = (argv) => capture((io) => runAgent({ argv, env: {}, root: r.root, ...io }));
    for (const argv of [
      ["plan", "--repository", REPO, "--check", file],
      ["findings", "import", "--tool", "ark", "--file", findings, "--contract", file, "--json"],
    ]) {
      const result = await run(argv);
      assert.equal(result.code, 2, argv.join(" "));
      assert.match(result.err, new RegExp(`the contract isn't strict JSON \\(at offset ${offset}\\)`));
      assert.doesNotMatch(result.err, /12345/);
    }
  });

  it("lists an exact path's owning workspace and its dependents by name", async () => {
    const config = JSON.stringify({
      version: 1,
      workflow: ".github/workflows/ci.yml",
      workspaces: ["apps/*"],
      jobs: { api: { paths: ["apps/api/**"] }, web: { paths: ["apps/web/**"] } },
    });
    const root = gitRepository({
      "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["apps/*"] }),
      "apps/api/package.json": JSON.stringify({ name: "api" }),
      "apps/api/index.js": "export {};\n",
      "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { api: "*" } }),
      ".github/workflows/ci.yml": WORKFLOW,
      ".github/ci-kit.json": config,
      ".github/CODEOWNERS": "* @acme\n",
    });
    const r = { root, M0: git(root, "rev-parse", "HEAD"), inside: git(root, "rev-parse", "HEAD") };
    const grants = {
      ...PLAN_GRANTS,
      agents: [
        { ...PLAN_GRANTS.agents[0], kinds: ["code"], local: { allow: ["apps/**"] }, remote: { allow: ["apps/**"] } },
      ],
    };
    const { document } = await plan(r, { grants }, { issue: 1, kind: "code", scope: ["apps/api/index.js"] });
    assert.deepEqual(document.problems, []);
    assert.deepEqual(document.contract.affected, { workspaces: ["api", "web"], components: [], uncertain: false });
  });

  it("lists every configured job for full verification when the graph can't be read, and none without a config", async () => {
    // A config that declares workspaces, and a clone that doesn't hold the base: the config is read
    // through the API, the graph can't be read from the clone.
    const withWorkspaces = JSON.stringify({ ...JSON.parse(CONFIG), workspaces: ["apps/*"], alwaysRun: ["lint"] });
    const source = gitRepository({
      "docs/guide.md": "# Guide\n",
      "apps/api/package.json": JSON.stringify({ name: "api" }),
      ".github/workflows/ci.yml": WORKFLOW,
      ".github/ci-kit.json": withWorkspaces,
      ".github/CODEOWNERS": "* @acme\n",
    });
    const r = { root: source, M0: git(source, "rev-parse", "HEAD") };
    const empty = gitRepository({ "x.txt": "x\n" });
    const graphless = await planContribution({
      repository: REPO,
      task: TASK,
      root: empty,
      env: {},
      readers: readers(r, { tip: r.M0 }),
      loadGrants,
    });
    const required = graphless.document.contract.verification.required;
    assert.deepEqual(
      [required.mode, required.basis, required.jobs, required.alwaysRun],
      ["full", "full", ["docs", "test"], ["lint"]]
    );
    assert.ok(graphless.document.notes.some((n) => /can't read the base's graph/.test(n)));
    // No config at the base: no job can be named, so the contract isn't accepted with none listed.
    const bare = gitRepository({
      "docs/guide.md": "# Guide\n",
      ".github/workflows/ci.yml": WORKFLOW,
      ".github/CODEOWNERS": "* @acme\n",
    });
    const b = { root: bare, M0: git(bare, "rev-parse", "HEAD") };
    const configless = await plan(b, { tip: b.M0 });
    assert.equal(configless.exit, 1);
    assert.deepEqual(configless.document.contract.verification.required.jobs, []);
    assert.ok(
      configless.document.problems.includes(
        "the base's config wasn't read, so the jobs full verification runs can't be listed"
      ),
      configless.document.problems.join("; ")
    );
  });

  it("names the grants' own always-denied entries a directory entry could reach in its exclusions", async () => {
    const r = repository();
    const grants = { ...PLAN_GRANTS, alwaysDenied: ["DOCS/Private.md", "src/secret/**", "**/*.pem"] };
    const { document } = await plan(r, { grants });
    assert.deepEqual(document.problems, []);
    for (const text of ["docs/private.md", "**/*.pem"]) assert.ok(document.contract.exclusions.includes(text), text);
    assert.ok(!document.contract.exclusions.includes("src/secret/**"));
  });

  it("answers a base workflow that isn't UTF-8 as unknown policy paths, not an error", async () => {
    const bad = Buffer.concat([Buffer.from(WORKFLOW), Buffer.from("# \xff\n", "latin1")]);
    const root = gitRepository({
      "docs/guide.md": "# Guide\n",
      ".github/workflows/ci.yml": bad,
      ".github/ci-kit.json": CONFIG,
      ".github/CODEOWNERS": "* @acme\n",
    });
    const r = { root, M0: git(root, "rev-parse", "HEAD") };
    const { exit, document } = await plan(r, { tip: r.M0 });
    assert.equal(exit, 1);
    assert.deepEqual(document.contract.exclusions, ["**"]);
    assert.ok(
      document.notes.some((n) => /isn't UTF-8/.test(n)),
      document.notes.join("; ")
    );
  });

  it("checks a branchless contract's change as the local draft it plans", async () => {
    const r = repository();
    const { exit: planned, document: made } = await plan(r, {}, { ...TASK, branch: undefined });
    assert.equal(planned, 0, made.problems.join("; "));
    assert.deepEqual(
      made.contract.capabilities.map((c) => c.action),
      ["draft.local"]
    );
    const { exit, document } = await check(r, made.contract, {}, { head: r.inside });
    assert.deepEqual(document.problems, []);
    assert.equal(exit, 0);
    const outside = await check(r, made.contract, {}, { head: r.outside });
    assert.equal(outside.exit, 1);
    assert.ok(outside.document.problems.some((p) => /the change is denied/.test(p)));
  });

  it("reads an explicit findings: null as malformed, raising review without changing the verdict", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const { exit, document } = await check(r, { ...contract, findings: null });
    assert.deepEqual([exit, document.consistency], [0, "consistent"]);
    assert.deepEqual(document.findings, { count: 0, review: true, verification: "none", malformed: 1 });
    const omitted = { ...contract };
    delete omitted.findings;
    assert.deepEqual((await check(r, omitted)).document.findings, {
      count: 0,
      review: false,
      verification: "none",
      malformed: 0,
    });
  });

  it("is stale for a contract on another branch than the default, whatever that branch's tip is", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    const elsewhere = redigest(contract, (c) => (c.base.ref = "other"));
    const { exit, document } = await check(r, elsewhere);
    assert.equal(exit, 1);
    assert.equal(document.freshness, "stale");
    assert.ok(
      document.problems.some((p) => /isn't the default branch now/.test(p)),
      document.problems.join("; ")
    );
    // The default branch renamed since the contract: the grants and the tip are read at the new one.
    const renamed = await checkContribution({
      repository: REPO,
      claim: contract,
      root: r.root,
      env: {},
      readers: {
        ...readers(r),
        grants: grantsReader({ base: r.M0, grants: PLAN_GRANTS, defaultBranch: () => "trunk" }),
      },
      loadGrants,
    });
    assert.equal(renamed.document.freshness, "stale");
    assert.ok(renamed.document.problems.some((p) => /isn't the default branch now/.test(p)));
  });

  it("isn't fresh when the default branch switches after the check read the old one's tip", async () => {
    const r = repository();
    const { contract } = (await plan(r)).document;
    // The switch lands right after the check's last tip read: the old branch keeps its tip, so
    // only a second read of the repository shows it. A dry run counts the tip reads first.
    const run = async (switchAt) => {
      let tips = 0;
      const base = grantsReader({
        base: r.M0,
        grants: PLAN_GRANTS,
        defaultBranch: () => (switchAt !== null && tips >= switchAt ? "release" : "main"),
      });
      const counting = {
        ...base,
        async branchTip(...args) {
          const sha = await base.branchTip(...args);
          tips++;
          return sha;
        },
      };
      const result = await checkContribution({
        repository: REPO,
        claim: contract,
        root: r.root,
        env: {},
        readers: { ...readers(r), grants: counting },
        loadGrants,
      });
      return { tips, document: result.document };
    };
    const steady = await run(null);
    assert.equal(steady.document.freshness, "fresh");
    const switched = await run(steady.tips);
    assert.notEqual(switched.document.freshness, "fresh");
    assert.equal(switched.document.ok, false);
    assert.ok(
      switched.document.problems.some((p) => /default branch changed while it was read/.test(p)),
      switched.document.problems.join("; ")
    );
  });

  it("decides an App's capabilities only once its grants entry's mapping is confirmed through GitHub", async () => {
    const r = repository();
    const APP = { appId: 77, appSlug: "docs-bot", botUserId: 7700 };
    const grants = {
      ...PLAN_GRANTS,
      agents: [{ ...PLAN_GRANTS.agents[0], id: "docs-bot", identity: { type: "app", ...APP } }],
    };
    const { contract } = (await plan(r)).document;
    const claim = redigest(contract, (c) => (c.agent.identity = { type: "app", id: APP.appId, authenticated: true }));
    const pull = {
      author: { id: APP.botUserId, type: "Bot", login: "docs-bot[bot]" },
      app: { appId: APP.appId },
      base: { ref: "main" },
      head: { sha: r.inside, ref: BRANCH, repositoryId: REPO_ID },
      sameRepository: true,
      body: "ci-kit-kind: documentation\n",
      labels: ["ci-kit/kind:documentation"],
    };
    const at = (bot) => {
      const injected = readers(r, { grants, pull });
      injected.context = {
        ...injected.context,
        app: async () => ({ id: APP.appId }),
        botUser: async () => bot,
      };
      return checkContribution({
        repository: REPO,
        claim,
        root: r.root,
        env: {},
        readers: injected,
        loadGrants,
        head: r.inside,
        number: 9,
        assumptions: ASSUMED,
      });
    };
    const verified = await at({ type: "Bot", id: APP.botUserId });
    assert.ok(!verified.document.notes.some((n) => /identity is unknown/.test(n)), verified.document.notes.join("; "));
    assert.ok(!verified.document.problems.some((p) => / is denied: /.test(p)), verified.document.problems.join("; "));
    const mismatched = await at({ type: "Bot", id: APP.botUserId + 1 });
    assert.ok(
      mismatched.document.notes.includes("the identity is unknown: the App's mapping in the grants isn't GitHub's")
    );
    assert.ok(mismatched.document.problems.includes("the identity is unknown, so no capability can be decided for it"));
    assert.equal(mismatched.exit, 1);
  });
});
