// `ci-kit policy check` (#24, src/policy.mjs): recorded API answers for a compliant repository, a
// non-compliant one and ci-kit's own main branch (test/fixtures/policy/), served by a fake API that
// answers GET requests only. A read-only token, a missing permission and an unreadable answer
// degrade to unknown, never to pass. `UPDATE_GOLDEN=1 node --test test/policy.test.mjs` rewrites
// the golden files in test/fixtures/cli/.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GOVERNANCE_CHECKS } from "../src/agent/governance.mjs";
import { EXIT } from "../src/cli.mjs";
import { workflowCommand } from "../src/encode.mjs";
import { runPolicyStep } from "../src/commands.mjs";
import { presentInput, readPolicyInputs } from "../src/github.mjs";
import {
  EMPTY_POLICY,
  POLICY_CHECKS,
  RECOMMENDABLE,
  agentPaths,
  assessPolicy,
  parsePolicyFile,
  requiredContexts,
  resultCheck,
  runPolicy,
  secretReferences,
} from "../src/policy.mjs";
import { loadSchema } from "./json-schema.mjs";
import { ROOT, assertContract, assertGolden, capture, cli } from "./cli-helpers.mjs";
import { outputsOf, runnerCommands } from "./runner.mjs";

const FIXTURES = join(import.meta.dirname, "fixtures/policy");
const fixture = (name) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));

const httpError = (status, message = "") =>
  Object.assign(new Error(`HTTP ${status}`), { status, githubMessage: message });
const base64 = (text) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });

/**
 * A fake API for a fixture: `api` answers by path (no query), `files` are served by the contents
 * API at any ref, and a directory listing and the git tree are made from them. `{ status, message }` throws. Every
 * request is recorded with its method; `override` replaces answers.
 */
function fakeApi(world, override = {}) {
  const repo = `/repos/${world.repository}`;
  const api = { ...world.api, ...override };
  const asked = [];
  const get = async (path, token) => {
    asked.push({ method: "GET", path, token });
    const [bare] = path.split("?");
    const answer = (value) => {
      if (value && typeof value === "object" && Number.isInteger(value.status) && !Array.isArray(value)) {
        throw httpError(value.status, value.message ?? "");
      }
      return structuredClone(value);
    };
    if (!bare.startsWith(`${repo}/`) && bare !== repo) {
      // Another repository: the policy repository, when a test sets one.
      const other = override[`@${bare}`];
      if (other !== undefined) return answer(other);
      throw httpError(404, "Not Found");
    }
    const rest = bare.slice(repo.length + 1);
    if (Object.hasOwn(api, rest)) return answer(api[rest]);
    if (rest.startsWith("commits/")) return { sha: rest.slice("commits/".length) };
    if (rest.startsWith("git/trees/")) {
      return { truncated: false, tree: Object.keys(world.files).map((path) => ({ path, type: "blob" })) };
    }
    if (rest === "contents" || rest.startsWith("contents/")) {
      const path = rest.slice("contents/".length);
      if (rest !== "contents" && Object.hasOwn(world.files, path)) return base64(world.files[path]);
      const prefix = rest === "contents" ? "" : `${path}/`;
      const entries = new Map();
      for (const file of Object.keys(world.files)) {
        if (!file.startsWith(prefix)) continue;
        const [name, ...below] = file.slice(prefix.length).split("/");
        entries.set(name, below.length > 0 ? "dir" : "file");
      }
      if (entries.size > 0) {
        return [...entries].map(([name, type]) => ({ name, type, path: `${prefix}${name}` }));
      }
    }
    throw httpError(404, "Not Found");
  };
  return { get, asked };
}

/** runPolicy on a fixture: { code, out, err, json, asked }. */
async function check(name, { argv = [], override = {}, env = {}, files, governance } = {}) {
  const world = fixture(name);
  if (files) world.files = { ...world.files, ...files };
  for (const [path, text] of Object.entries(files ?? {})) if (text === null) delete world.files[path];
  const { get, asked } = fakeApi(world, override);
  const result = await capture(runPolicy, {
    argv: ["check", "--repository", world.repository, ...argv],
    env: { GITHUB_TOKEN: "t0ken", ...env },
    get,
    governance,
  });
  return { ...result, asked };
}

const statusOf = (json) => Object.fromEntries(json.checks.map((entry) => [entry.id, entry.status]));
const detailOf = (json, id) => json.checks.find((entry) => entry.id === id).detail;

describe("policy check --verdict-only (#107)", () => {
  it("prints the verdict line only, and exits as the full report does", async () => {
    const full = await check("noncompliant");
    const verdict = await check("noncompliant", { argv: ["--verdict-only"] });
    assert.equal(verdict.code, full.code);
    assert.equal(verdict.out, full.out.split("\n").at(-1));
    assert.ok(!verdict.out.includes(".github/"));
    assert.ok(!verdict.out.includes("NPM_TOKEN"));
    const ok = await check("compliant", { argv: ["--verdict-only"] });
    assert.equal(ok.code, EXIT.ok);
    assert.match(ok.out, /^policy: compliant\. Every required check of example\/compliant@main/);
  });

  it("says only that the check couldn't complete, never why", async () => {
    const { code, out, err } = await check("compliant", {
      argv: ["--verdict-only", "--policy", ".github/missing.json"],
    });
    assert.equal(code, EXIT.config);
    assert.equal(out, "");
    assert.ok(!err.includes("missing.json"), err);
    assert.match(err, /--verdict-only withholds why/);
  });

  it("is a usage error with --json, which prints the whole report", async () => {
    const { code, err } = await check("compliant", { argv: ["--verdict-only", "--json"] });
    assert.equal(code, EXIT.usage);
    assert.match(err, /doesn't go with --verdict-only/);
  });
});

describe("policy check: recorded repositories", () => {
  it("golden: a compliant repository passes every check (exit 0)", async () => {
    const { code, json, asked } = await check("compliant", { argv: ["--json"] });
    assertContract("policy", json);
    assert.equal(code, EXIT.ok, JSON.stringify(json.checks, null, 2));
    assert.equal(json.ok, true);
    assert.deepEqual(json.policy, { source: "branch", path: ".github/ci-kit-policy.json" });
    assertGolden("policy-compliant", json);
    // Read-only: every request a GET, inside the repository, with the run's token.
    assert.ok(asked.every((request) => request.method === "GET" && request.token === "t0ken"));
    assert.ok(asked.every((request) => request.path.startsWith("/repos/example/compliant/")));
  });

  it("golden: a non-compliant repository fails each check it breaks (exit 1)", async () => {
    const { code, json } = await check("noncompliant", { argv: ["--json"] });
    assertContract("policy", json);
    assert.equal(code, EXIT.findings);
    assert.deepEqual(statusOf(json), {
      config: "pass",
      "pull-request": "pass",
      "required-check": "fail",
      "no-planned-required": "fail",
      "code-owner-review": "fail",
      codeowners: "fail",
      "config-source": "fail",
      "pinned-actions": "fail",
      "fork-secrets": "fail",
    });
    assert.equal(json.failed, 7);
    assert.match(detailOf(json, "no-planned-required"), /^test-api, e2e are required on their own/);
    assert.match(detailOf(json, "fork-secrets"), /label\.yml \(pull_request_target: NPM_TOKEN\)/);
    assert.match(detailOf(json, "pinned-actions"), /^1 action not pinned .*ci\.yml:\d+/);
    assertGolden("policy", json);
  });

  it("ci-kit's own main branch: code-owner review is off, everything else holds", async () => {
    const { code, json, out } = await check("ci-kit-main", { argv: ["--json"] });
    assertContract("policy", json);
    assert.equal(code, EXIT.findings);
    const failing = json.checks.filter((entry) => entry.status !== "pass").map((entry) => entry.id);
    assert.deepEqual(failing, ["code-owner-review"]);
    assert.equal(json.commit, "e409b01d51f12dffef9aa2fa42e2e31ddd6211bd");
    assert.ok(!out.includes("t0ken"), "the token is never printed");
  });

  it("prints one line per check and a verdict without --json", async () => {
    const good = await check("compliant");
    assert.equal(good.code, EXIT.ok);
    assert.match(good.out, /^ok {3}config: \.github\/ci-kit\.json loads$/m);
    assert.match(good.out, /^policy: compliant\. Every required check of example\/compliant@main \(111111111111\)/m);
    const bad = await check("noncompliant");
    assert.equal(bad.code, EXIT.findings);
    assert.match(bad.out, /^FAIL fork-secrets: /m);
    assert.match(bad.out, /^policy: not shown compliant\. 7 required check\(s\) failed, 0 couldn't be read\.$/m);
  });
});

describe("policy check: what the token can read", () => {
  // A workflow's GITHUB_TOKEN with contents: read: no admin (classic protection, bypass lists),
  // no push (collaborators).
  const READ_ONLY = {
    "branches/main/protection": { status: 403, message: "Resource not accessible by integration" },
    collaborators: { status: 403, message: "Resource not accessible by integration" },
    "rulesets/1": { id: 1, name: "main", target: "branch", enforcement: "active" },
  };

  it("passes a compliant repository with the default read-only token", async () => {
    const { code, json } = await check("compliant", { argv: ["--json"], override: READ_ONLY });
    assert.equal(code, EXIT.ok, JSON.stringify(json.checks, null, 2));
    assert.ok(json.checks.every((entry) => entry.status === "pass"));
  });

  it("passes with no token at all on a public repository", async () => {
    const { code } = await check("compliant", { env: { GITHUB_TOKEN: undefined } });
    assert.equal(code, EXIT.ok);
  });

  it("is unknown, never pass, when the classic protection summary is missing too", async () => {
    const summary = { ...fixture("compliant").api["branches/main"], protection: undefined };
    const { code, json } = await check("compliant", {
      argv: ["--json"],
      override: { ...READ_ONLY, "branches/main": summary },
    });
    assert.equal(code, EXIT.findings);
    // CI result is required by a rule, which is enough; no other job being required isn't shown.
    assert.equal(statusOf(json)["required-check"], "pass");
    assert.equal(statusOf(json)["no-planned-required"], "unknown");
    assert.match(detailOf(json, "no-planned-required"), /branch protection: HTTP 403/);
    assert.equal(json.unknown, 1);
  });

  it("is unknown for the review settings of classic protection a read-only token can't read", async () => {
    // Classic protection and no rulesets: GitHub shows its review settings only to an admin read.
    const { code, json } = await check("compliant", {
      argv: ["--json"],
      override: {
        ...READ_ONLY,
        "rules/branches/main": [],
        "branches/main": {
          ...fixture("compliant").api["branches/main"],
          protection: { enabled: true, required_status_checks: { contexts: ["CI result"], checks: [] } },
        },
      },
    });
    assert.equal(code, EXIT.findings);
    // The summary shows the required check, so that much passes.
    assert.equal(statusOf(json)["required-check"], "pass");
    assert.equal(statusOf(json)["pull-request"], "unknown");
    assert.equal(statusOf(json)["code-owner-review"], "unknown");
  });

  it("is unknown for CODEOWNERS when the commit's files can't be listed", async () => {
    for (const [answer, why] of [
      [{ truncated: true, tree: [] }, /too large/],
      [{ status: 403, message: "Forbidden" }, /HTTP 403/],
      [{ tree: [] }, /an unexpected answer/],
    ]) {
      const { json } = await check("compliant", {
        argv: ["--json"],
        override: { [`git/trees/${"1".repeat(40)}`]: answer },
      });
      assert.equal(statusOf(json).codeowners, "unknown");
      assert.match(detailOf(json, "codeowners"), why);
    }
  });

  it("is unknown when the rules can't be read", async () => {
    const { code, json } = await check("compliant", {
      argv: ["--json"],
      override: { ...READ_ONLY, "rules/branches/main": { status: 403, message: "Forbidden" } },
    });
    assert.equal(code, EXIT.findings);
    for (const id of ["pull-request", "required-check", "no-planned-required", "code-owner-review"]) {
      assert.equal(statusOf(json)[id], "unknown", id);
    }
    assert.ok(!json.checks.some((entry) => entry.status === "pass" && /rulesets/.test(entry.detail)));
  });

  it("is unknown for every file check when the branch can't be read", async () => {
    const { code, json } = await check("compliant", {
      argv: ["--json"],
      override: { "branches/main": { status: 404, message: "Branch not found" } },
    });
    assert.equal(code, EXIT.findings);
    assert.equal(json.commit, null);
    for (const id of ["config", "config-source", "pinned-actions", "fork-secrets", "no-planned-required"]) {
      assert.equal(statusOf(json)[id], "unknown", id);
    }
  });

  it("is unknown when a workflow can't be read, or there are too many", async () => {
    const forbidden = await check("compliant", {
      argv: ["--json"],
      override: { "contents/.github/workflows/ci.yml": { status: 403, message: "Forbidden" } },
    });
    assert.equal(statusOf(forbidden.json)["pinned-actions"], "unknown");
    assert.equal(statusOf(forbidden.json).codeowners, "unknown");
    assert.match(detailOf(forbidden.json, "fork-secrets"), /ci\.yml: HTTP 403/);
    const many = Array.from({ length: 101 }, (_, i) => ({ name: `w${i}.yml`, type: "file" }));
    const crowded = await check("compliant", { argv: ["--json"], override: { "contents/.github/workflows": many } });
    assert.match(detailOf(crowded.json, "pinned-actions"), /more than 100 workflow files/);
    // The contents API lists at most 1,000 entries: a listing that long may leave a workflow out.
    const capped = Array.from({ length: 1000 }, (_, i) => ({ name: `n${i}.txt`, type: "file" }));
    const cut = await check("compliant", { argv: ["--json"], override: { "contents/.github/workflows": capped } });
    assert.equal(statusOf(cut.json)["pinned-actions"], "unknown");
    assert.match(detailOf(cut.json, "pinned-actions"), /1000 entries or more/);
    // A listed workflow that isn't there to read is unknown, not left out.
    const listed = [
      { name: "ci.yml", type: "file" },
      { name: "ghost.yml", type: "file" },
      { name: "release.yml", type: "file" },
    ];
    const ghost = await check("compliant", { argv: ["--json"], override: { "contents/.github/workflows": listed } });
    assert.equal(statusOf(ghost.json)["fork-secrets"], "unknown");
    assert.match(detailOf(ghost.json, "fork-secrets"), /ghost\.yml: listed, but not there to read/);
  });

  it("is unknown when CODEOWNERS can't be read", async () => {
    const { json } = await check("compliant", {
      argv: ["--json"],
      override: { "contents/.github/CODEOWNERS": { status: 403, message: "Forbidden" } },
    });
    assert.equal(statusOf(json).codeowners, "unknown");
  });
});

describe("policy check: the policy file", () => {
  it("reads it from the branch's commit, never the checkout", async () => {
    const { json, asked } = await check("compliant", { argv: ["--json"] });
    const read = asked.find((request) => request.path.includes("ci-kit-policy.json"));
    assert.equal(read.path, `/repos/example/compliant/contents/.github/ci-kit-policy.json?ref=${"1".repeat(40)}`);
    assert.equal(json.policy.source, "branch");
  });

  it("without one, a workflow a fork can start fails on its secret", async () => {
    const { code, json } = await check("compliant", {
      argv: ["--json"],
      files: { ".github/ci-kit-policy.json": null },
    });
    assert.equal(code, EXIT.findings);
    assert.deepEqual(json.policy, { source: "default", path: ".github/ci-kit-policy.json" });
    assert.equal(statusOf(json)["fork-secrets"], "fail");
    assert.match(detailOf(json, "fork-secrets"), /ci-kit-verify\.yml \(workflow_run: CI_KIT_VERIFY_PRIVATE_KEY\)/);
  });

  it("reads a pinned commit of an organization repository", async () => {
    const ref = "3".repeat(40);
    const text = JSON.stringify({
      version: 1,
      forkSecrets: { ".github/workflows/ci-kit-verify.yml": ["ci_kit_verify_private_key"] },
      recommended: ["no-planned-required"],
    });
    const { code, json, asked } = await check("compliant", {
      argv: ["--json", "--policy-repository", "org/policy", "--policy-ref", ref, "--policy", "ci/policy.json"],
      files: { ".github/ci-kit-policy.json": null },
      override: { [`@/repos/org/policy/contents/ci/policy.json`]: base64(text) },
    });
    assert.equal(code, EXIT.ok, JSON.stringify(json, null, 2));
    assert.deepEqual(json.policy, { source: "repository", path: "ci/policy.json", repository: "org/policy", ref });
    assert.equal(json.checks.find((entry) => entry.id === "no-planned-required").level, "recommended");
    assert.ok(asked.some((request) => request.path === `/repos/org/policy/contents/ci/policy.json?ref=${ref}`));
  });

  it("reports a recommended check without failing on it", async () => {
    const text = JSON.stringify({ version: 1, recommended: ["fork-secrets"] });
    const { code, json } = await check("compliant", {
      argv: ["--json"],
      files: { ".github/ci-kit-policy.json": text },
    });
    assert.equal(code, EXIT.ok);
    const entry = json.checks.find((item) => item.id === "fork-secrets");
    assert.deepEqual([entry.level, entry.status], ["recommended", "fail"]);
  });

  it("keeps the checks CI result's verdict relies on required", async () => {
    for (const id of ["config", "pull-request", "required-check", "code-owner-review", "codeowners", "config-source"]) {
      const text = JSON.stringify({ version: 1, recommended: [id] });
      assert.throws(() => parsePolicyFile(text), /recommended/, id);
      const { code } = await check("noncompliant", { files: { ".github/ci-kit-policy.json": text } });
      assert.equal(code, EXIT.config, id);
    }
  });

  it("adds CODEOWNERS paths and names the required check", async () => {
    const text = JSON.stringify({ version: 1, requiredCheck: "ci-kit verify", codeownersPaths: ["deploy/prod.tf"] });
    const owners = "/.github/ @example/maintainers\n*.md @example/docs\n/agent-pr-reviewer-lite.config.json @x\n";
    const { json } = await check("compliant", {
      argv: ["--json"],
      files: { ".github/ci-kit-policy.json": text, ".github/CODEOWNERS": owners },
    });
    assert.equal(statusOf(json)["required-check"], "fail");
    assert.match(detailOf(json, "required-check"), /"ci-kit verify" isn't a required check/);
    assert.match(detailOf(json, "codeowners"), /deploy\/prod\.tf/);
    // --check wins over the policy.
    const named = await check("compliant", {
      argv: ["--json", "--check", "CI result"],
      files: { ".github/ci-kit-policy.json": text },
    });
    assert.equal(statusOf(named.json)["required-check"], "pass");
  });

  it("exits 3 for a policy file that isn't valid, or one named that isn't there", async () => {
    for (const text of ["{", '{"version": 2}', '{"version": 1, "recommended": ["nope"]}', '{"version":1,"x":1}']) {
      const { code, json } = await check("compliant", {
        argv: ["--json"],
        files: { ".github/ci-kit-policy.json": text },
      });
      assert.equal(code, EXIT.config, text);
      assertContract("policy", json);
      assert.match(json.error, /isn't valid/);
      assert.deepEqual(json.checks, []);
    }
    const missing = await check("compliant", { argv: ["--policy", "nope.json"] });
    assert.equal(missing.code, EXIT.config);
    assert.match(missing.err, /^ci-kit policy: no policy file nope\.json at main$/);
  });

  it("exits 4 when the policy file can't be read", async () => {
    const { code, json } = await check("compliant", {
      argv: ["--json"],
      override: { "contents/.github/ci-kit-policy.json": { status: 403, message: "Forbidden" } },
    });
    assert.equal(code, EXIT.environment);
    assert.match(json.error, /couldn't read the policy file .*HTTP 403/);
    // A branch the token can't read: the optional policy is skipped, one named with --policy isn't.
    const unread = { "branches/main": { status: 403, message: "Forbidden" } };
    const optional = await check("compliant", { argv: ["--json"], override: unread });
    assert.equal(optional.code, EXIT.findings);
    const named = await check("compliant", {
      argv: ["--json", "--policy", ".github/ci-kit-policy.json"],
      override: unread,
    });
    assert.equal(named.code, EXIT.environment);
    assert.match(named.json.error, /couldn't read the policy file .*HTTP 403/);
  });

  it("accepts the CLI reference's sample policy file", () => {
    const readme = readFileSync(join(import.meta.dirname, "../docs/CLI.md"), "utf8");
    const sample = /<!-- doctest: skip fragment: a policy file[^\n]*\n```json\n([^]*?)```/.exec(readme);
    assert.ok(sample, "docs/CLI.md has the sample");
    const policy = parsePolicyFile(sample[1]);
    assert.deepEqual(policy.forkSecrets, { ".github/workflows/ci-kit-verify.yml": ["CI_KIT_VERIFY_PRIVATE_KEY"] });
  });

  it("reads CODEOWNERS and every file at the branch's commit, for a branch name with a / too", async () => {
    const world = fixture("compliant");
    const { asked } = await check("compliant");
    const files = asked.filter((request) => /\/(contents|codeowners)\b/.test(request.path));
    assert.ok(files.length > 5);
    for (const request of files) assert.ok(request.path.endsWith(`?ref=${world.commit}`), request.path);
    const override = {};
    for (const [path, answer] of Object.entries(world.api)) {
      if (path.includes("branches/main")) override[path.replace("branches/main", "branches/release/1.x")] = answer;
    }
    const slash = await check("compliant", { argv: ["--json", "--branch", "release/1.x"], override });
    assert.equal(statusOf(slash.json).codeowners, "pass", detailOf(slash.json, "codeowners"));
  });

  it("takes any printable check name, from the policy and from --check", async () => {
    const name = "CI result & gate, [all]";
    assert.equal(parsePolicyFile(JSON.stringify({ version: 1, requiredCheck: name })).requiredCheck, name);
    const { json } = await check("compliant", { argv: ["--json", "--check", name] });
    assert.match(detailOf(json, "required-check"), /"CI result & gate, \[all\]" isn't a required check/);
    // Up to 255 code points, as the schema counts: a character outside the BMP is one.
    const wide = "\u{1F680}".repeat(200);
    assert.equal(parsePolicyFile(JSON.stringify({ version: 1, requiredCheck: wide })).requiredCheck, wide);
    const policy = await check("compliant", {
      argv: ["--json"],
      files: { ".github/ci-kit-policy.json": JSON.stringify({ version: 1, requiredCheck: wide }) },
    });
    assert.match(detailOf(policy.json, "required-check"), /isn't a required check/);
    assert.equal((await check("compliant", { argv: ["--json", "--check", wide] })).code, EXIT.findings);
    assert.equal((await check("compliant", { argv: ["--check", "\u{1F680}".repeat(256)] })).code, EXIT.usage);
  });

  it("appends R15's governance checks the CLI injects, recommended only, without changing the verdict", async () => {
    const plain = await check("compliant", { argv: ["--json"] });
    const added = [
      { id: "agent-role", level: "recommended", status: "fail", detail: "user 5 has admin" },
      { id: "agent-no-bypass", level: "recommended", status: "unknown", detail: "x" },
      // A governance check that claims to be required is dropped: it could change the verdict.
      { id: "agent-grants-owned", level: "required", status: "fail", detail: "forged" },
    ];
    const seen = [];
    const governed = await check("compliant", {
      argv: ["--json"],
      governance: async (input) => {
        seen.push([Object.keys(input).sort(), input.commit]);
        return added;
      },
    });
    // The commit the report read CODEOWNERS at, so the grants can be bound to it (#129 review).
    assert.match(governed.json.commit, /^[0-9a-f]{40}$/);
    assert.deepEqual(seen, [
      [["branch", "commit", "files", "get", "repository", "settings", "token"], governed.json.commit],
    ]);
    assert.equal(governed.code, plain.code);
    assert.deepEqual(
      [governed.json.ok, governed.json.failed, governed.json.unknown],
      [plain.json.ok, plain.json.failed, plain.json.unknown]
    );
    assert.deepEqual(governed.json.checks.slice(0, plain.json.checks.length), plain.json.checks);
    assert.deepEqual(
      governed.json.checks.slice(plain.json.checks.length).map((c) => [c.id, c.status]),
      [
        ["agent-role", "fail"],
        ["agent-no-bypass", "unknown"],
      ]
    );
    assertContract("policy", governed.json);
  });

  it("adds nothing when the injected governance function throws or answers oddly", async () => {
    const plain = await check("compliant", { argv: ["--json"] });
    for (const governance of [
      async () => {
        throw new Error("boom");
      },
      () => {
        throw new Error("sync");
      },
      async () => "not a list",
      async () => [null, { id: "agent-role", level: "required", status: "fail", detail: "x" }],
    ]) {
      const governed = await check("compliant", { argv: ["--json"], governance });
      assert.equal(governed.code, plain.code);
      assert.deepEqual(governed.json.checks, plain.json.checks);
    }
  });

  it("parses and checks the policy file against its schema", () => {
    assert.deepEqual(parsePolicyFile('{"version":1}'), { ...EMPTY_POLICY, requiredCheck: undefined });
    assert.throws(() => parsePolicyFile('{"version":1,"forkSecrets":{"x.yml":["A"]}}'), /forkSecrets/);
    assert.throws(() => parsePolicyFile('{"version":1,"codeownersPaths":["../x"]}'), /codeownersPaths\/0/);
    assert.deepEqual(
      loadSchema("ci-kit.policy-file.v1.json").properties.recommended.items.enum,
      RECOMMENDABLE,
      "the policy file names the checks it may recommend"
    );
    assert.ok(RECOMMENDABLE.every((id) => POLICY_CHECKS.includes(id)));
    // The schema lists the report's own checks, then R15's agent governance checks the CLI adds.
    assert.deepEqual(loadSchema("ci-kit.policy.v1.json").$defs.check.properties.id.enum, [
      ...POLICY_CHECKS,
      ...GOVERNANCE_CHECKS,
    ]);
  });
});

describe("policy check: the checks", () => {
  it("reads secrets as a workflow reads them", () => {
    const text = [
      "# secrets.IN_A_COMMENT",
      "env:",
      "  A: ${{ secrets.npm_token }}",
      "  B: ${{ SECRETS . Other }}",
      "  C: ${{ secrets.GITHUB_TOKEN }}",
      "  D: ${{ toJSON(secrets) }}",
      "  E: ${{ secrets['x'] }}",
      "    if: secrets != null",
      "    secrets: inherit",
      "    secrets:",
      "      run: echo no secrets here",
    ].join("\n");
    assert.deepEqual(secretReferences(text), [
      { line: 3, name: "NPM_TOKEN" },
      { line: 4, name: "OTHER" },
      { line: 6, name: "*" },
      { line: 7, name: "*" },
      { line: 8, name: "*" },
      { line: 9, name: "inherit" },
    ]);
    // An `if:` block scalar is an expression on every line under it, comments included.
    const block = [
      "    if: |",
      "      github.event_name == 'pull_request_target' &&",
      "      contains(toJSON(secrets), 'x')",
      "    run: echo secrets are fine here",
      "    if: >-",
      "",
      "      # toJSON(secrets)",
      "      always()",
    ].join("\n");
    assert.deepEqual(secretReferences(block), [
      { line: 3, name: "*" },
      { line: 7, name: "*" },
    ]);
    // An expression read across the lines it spans, and a `#` line of a block scalar, which GitHub
    // substitutes like any other; a comment outside every scalar reads nothing.
    const spans = [
      "    steps:",
      "      - run: |",
      "          # echo ${{ secrets.IN_A_SCRIPT_COMMENT }}",
      "          echo ${{ toJSON(",
      "            secrets) }}",
      "          echo ${{ secrets.",
      "            SPLIT }}",
      "      - if: github.event_name == 'push' &&",
      "          contains(toJSON(secrets), 'x')",
      "        run: echo",
      "      # ${{ secrets.NOT_READ }}",
    ].join("\n");
    assert.deepEqual(secretReferences(spans), [
      { line: 3, name: "IN_A_SCRIPT_COMMENT" },
      { line: 5, name: "*" },
      { line: 6, name: "SPLIT" },
      { line: 9, name: "*" },
    ]);
    // `secrets: inherit`, quoted, in flow style or on the next line; a value ci-kit can't decode.
    const jobs = (value) =>
      [
        "on: pull_request_target",
        "jobs:",
        "  call:",
        "    uses: ./.github/workflows/x.yml",
        `    secrets:${value}`,
        "",
      ].join("\n");
    for (const value of [' "inherit"', " 'inherit'", "\n      inherit"]) {
      assert.deepEqual(secretReferences(jobs(value)), [{ line: 5, name: "inherit" }], value);
    }
    assert.deepEqual(secretReferences("jobs:\n  call: { uses: ./x.yml, secrets: 'inherit' }\n"), [
      { line: 2, name: "inherit" },
    ]);
    for (const value of [" *inherited", " !!str inherit", " &a inherit"]) {
      assert.deepEqual(secretReferences(jobs(value)), [{ line: 5, name: "?" }], value);
    }
  });

  it("reads a double-quoted scalar as YAML decodes its escapes", () => {
    const text = [
      "env:",
      '  A: "${{ \\x73ecrets.NPM_TOKEN }}"',
      '  B: "${{ \\u0073ecrets.OTHER }}"',
      '  C: "${{ toJSON(\\x73ecrets) }}"',
      '  D: "${{ sec\\',
      '    rets.JOINED }}"',
      '  E: "\\q ${{ github.sha }}"',
      '  F: "plain ${{ secrets.PLAIN }}"',
      "",
    ].join("\n");
    assert.deepEqual(secretReferences(text), [
      { line: 2, name: "NPM_TOKEN" },
      { line: 3, name: "OTHER" },
      { line: 4, name: "*" },
      { line: 5, name: "JOINED" },
      { line: 7, name: "?" },
      { line: 8, name: "PLAIN" },
    ]);
    // A block scalar's quotes are the script's, not YAML's: a shell escape there isn't read as one.
    assert.deepEqual(secretReferences('steps:\n  - run: |\n      echo "\\$HOME"\n'), []);
  });

  it("reads a job's mapping of named secrets against the policy's allowances", async () => {
    const caller = (values) =>
      [
        "name: deploy",
        "on: workflow_run",
        "jobs:",
        "  deploy:",
        "    uses: ./.github/workflows/deploy.yml",
        "    secrets:",
        ...values.map((value) => `      ${value}`),
        "",
      ].join("\n");
    const named = caller(["deploy_token: ${{ secrets.DEPLOY_TOKEN }}"]);
    assert.deepEqual(secretReferences(named), [{ line: 7, name: "DEPLOY_TOKEN" }]);
    assert.deepEqual(secretReferences(caller(["token: ${{ github.token }}"])), []);
    assert.deepEqual(secretReferences("jobs:\n  a:\n    secrets: { token: x }\n"), []);
    // A value the reader doesn't model inside the mapping could be anything: unknown.
    for (const value of ["token: *token", "token: !!str x", "<<: *base", "token: &t x"]) {
      assert.deepEqual(
        secretReferences(caller(["first: ${{ github.token }}", value])),
        [{ line: 6, name: "?" }],
        value
      );
    }
    assert.deepEqual(secretReferences("jobs:\n  a:\n    secrets: { token: *t }\n"), [{ line: 3, name: "?" }]);
    // A scalar ci-kit can't decode (`: ` in a plain scalar reads as a mapping) is unknown too.
    assert.deepEqual(secretReferences("jobs:\n  a:\n    secrets: in: herit\n"), [{ line: 3, name: "?" }]);
    const run = (policy) =>
      check("compliant", {
        argv: ["--json"],
        files: { ".github/workflows/deploy-caller.yml": named, ".github/ci-kit-policy.json": JSON.stringify(policy) },
      });
    const allowed = await run({
      version: 1,
      forkSecrets: {
        ".github/workflows/ci-kit-verify.yml": ["CI_KIT_VERIFY_PRIVATE_KEY"],
        ".github/workflows/deploy-caller.yml": ["DEPLOY_TOKEN"],
      },
    });
    assert.equal(statusOf(allowed.json)["fork-secrets"], "pass", detailOf(allowed.json, "fork-secrets"));
    const denied = await run({
      version: 1,
      forkSecrets: { ".github/workflows/ci-kit-verify.yml": ["CI_KIT_VERIFY_PRIVATE_KEY"] },
    });
    assert.equal(statusOf(denied.json)["fork-secrets"], "fail");
    assert.match(detailOf(denied.json, "fork-secrets"), /deploy-caller\.yml \(workflow_run: DEPLOY_TOKEN\)/);
  });

  it("is unknown for a fork-run workflow whose secrets ci-kit can't decode", async () => {
    const text = [
      "name: x",
      "on: pull_request_target",
      "jobs:",
      "  call:",
      "    uses: ./.github/workflows/x.yml",
      "    secrets: *s",
      "",
    ];
    const { json } = await check("compliant", {
      argv: ["--json"],
      files: { ".github/workflows/call.yml": text.join("\n") },
    });
    assert.equal(statusOf(json)["fork-secrets"], "unknown");
    assert.match(
      detailOf(json, "fork-secrets"),
      /can't read the secrets: a fork can start \.github\/workflows\/call\.yml:6 with/
    );
    // An alias inside a mapping of named secrets: the mapping reads, its value doesn't.
    const aliased = [
      "name: deploy",
      "env:",
      "  BASE: &token ${{ github.token }}",
      "on: workflow_run",
      "jobs:",
      "  deploy:",
      "    uses: ./.github/workflows/deploy.yml",
      "    secrets:",
      "      token: *token",
      "",
    ];
    const mapped = await check("compliant", {
      argv: ["--json"],
      files: { ".github/workflows/deploy-caller.yml": aliased.join("\n") },
    });
    assert.equal(statusOf(mapped.json)["fork-secrets"], "unknown");
    assert.match(detailOf(mapped.json, "fork-secrets"), /deploy-caller\.yml:8/);
  });

  it("is unknown for a secret in a workflow whose triggers it can't read", async () => {
    const odd = [
      "name: x",
      'on: { "pull_request_target": {} }',
      "jobs:",
      "  a:",
      "    steps:",
      "      - run: ${{ secrets.K }}",
      "",
    ];
    const { json } = await check("compliant", {
      argv: ["--json"],
      files: { ".github/workflows/odd.yml": odd.join("\n") },
    });
    assert.equal(statusOf(json)["fork-secrets"], "unknown");
  });

  it("reads issue_comment and workflow_run as fork triggers, and allows nothing for the whole context", async () => {
    const wf = (trigger, secret) =>
      `on:\n  ${trigger}:\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: \${{ ${secret} }}\n`;
    for (const [trigger, secret] of [
      ["issue_comment", "secrets.CI_KIT_VERIFY_PRIVATE_KEY"],
      ["workflow_run", "toJSON(secrets)"],
    ]) {
      const { json } = await check("compliant", {
        argv: ["--json"],
        files: { ".github/workflows/ci-kit-verify.yml": wf(trigger, secret) },
      });
      assert.equal(
        statusOf(json)["fork-secrets"],
        trigger === "issue_comment" ? "pass" : "fail",
        `${trigger} with ${secret}`
      );
    }
  });

  it("matches a matrix job's check name with its suffix, and an expression only possibly", async () => {
    const world = fixture("compliant");
    const ci = world.files[".github/workflows/ci.yml"].replace("name: Test (api)", "name: Test ${{ matrix.os }}");
    const rules = (checks) => [
      { type: "pull_request", ruleset_id: 1, parameters: { require_code_owner_review: true } },
      {
        type: "required_status_checks",
        ruleset_id: 1,
        parameters: { required_status_checks: checks.map((context) => ({ context })) },
      },
    ];
    const withMatrix = ci.replace(
      "    name: Migrations\n",
      "    name: Migrations\n    strategy:\n      matrix:\n        os: [ubuntu]\n"
    );
    assert.notEqual(withMatrix, ci);
    const run = (checks, text = withMatrix) =>
      check("compliant", {
        argv: ["--json"],
        files: { ".github/workflows/ci.yml": text },
        override: { "rules/branches/main": rules(checks) },
      });
    const matrix = await run(["CI result", "Migrations (ubuntu, 22)"]);
    assert.equal(statusOf(matrix.json)["no-planned-required"], "fail");
    assert.match(detailOf(matrix.json, "no-planned-required"), /^migrations is required on its own/);
    // A job without a strategy has no matrix suffix: another workflow's `Migrations (x)` isn't it.
    const plain = await run(["CI result", "Migrations (ubuntu, 22)"], ci);
    assert.equal(statusOf(plain.json)["no-planned-required"], "pass");
    const possible = await run(["CI result", "Test ubuntu"]);
    assert.equal(statusOf(possible.json)["no-planned-required"], "unknown");
    assert.match(detailOf(possible.json, "no-planned-required"), /test-api, whose name is an expression/);
  });

  it("matches a job that calls a reusable workflow by its `caller / job` check names", async () => {
    const world = fixture("compliant");
    const ci = world.files[".github/workflows/ci.yml"].replace(
      "\n  result:\n",
      "\n  deploy:\n    name: Deploy\n    needs: changes\n    uses: ./.github/workflows/deploy.yml\n\n  result:\n"
    );
    const run = (checks) =>
      check("compliant", {
        argv: ["--json"],
        files: { ".github/workflows/ci.yml": ci },
        override: {
          "rules/branches/main": [
            { type: "pull_request", ruleset_id: 1, parameters: { require_code_owner_review: true } },
            {
              type: "required_status_checks",
              ruleset_id: 1,
              parameters: { required_status_checks: checks.map((context) => ({ context })) },
            },
          ],
        },
      });
    const called = await run(["CI result", "Deploy / production"]);
    assert.equal(statusOf(called.json)["no-planned-required"], "fail");
    assert.match(detailOf(called.json, "no-planned-required"), /^deploy is required on its own/);
    // Only a job that calls a reusable workflow gets checks named after it that way.
    const other = await run(["CI result", "Migrations / production"]);
    assert.equal(statusOf(other.json)["no-planned-required"], "pass");
  });

  it("finds required contexts in classic protection, read in full or from the branch summary", () => {
    const rules = { value: [] };
    const classic = { required_status_checks: { contexts: ["a"], checks: [{ context: "b" }] } };
    assert.deepEqual(requiredContexts({ rules, classic: { value: classic } }, { unknown: "x" }), {
      known: ["a", "b"],
      unknown: "",
    });
    assert.deepEqual(
      requiredContexts(
        { rules, classic: { unknown: "HTTP 403" } },
        { value: { protection: { enabled: true, ...classic } } }
      ),
      { known: ["a", "b"], unknown: "" }
    );
    assert.deepEqual(requiredContexts({ rules, classic: { value: null } }, { unknown: "x" }), {
      known: [],
      unknown: "",
    });
    assert.deepEqual(
      requiredContexts({ rules: { unknown: "HTTP 500" }, classic: { unknown: "HTTP 403" } }, { unknown: "x" }),
      {
        known: [],
        unknown: "rules: HTTP 500; branch protection: HTTP 403",
      }
    );
  });

  it("finds the result job's check name", () => {
    const wf = (name) => `jobs:\n  result:\n${name === undefined ? "" : `    name: ${name}\n`}    runs-on: x\n`;
    assert.equal(resultCheck(wf("CI result"), "result"), "CI result");
    assert.equal(resultCheck(wf('"Quoted"'), "result"), "Quoted");
    assert.equal(resultCheck(wf(), "result"), "result");
    assert.equal(resultCheck(wf("${{ inputs.x }}"), "result"), null);
  });

  it("is unknown when the result job's name is an expression, and fails a config that doesn't load", async () => {
    const world = fixture("compliant");
    const ci = world.files[".github/workflows/ci.yml"].replace("name: CI result", "name: ${{ 'CI result' }}");
    const named = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": ci } });
    assert.equal(statusOf(named.json)["required-check"], "unknown");
    assert.match(detailOf(named.json, "required-check"), /set requiredCheck/);

    const broken = await check("compliant", { argv: ["--json"], files: { ".github/ci-kit.json": "{" } });
    assert.equal(statusOf(broken.json).config, "fail");
    for (const id of ["required-check", "no-planned-required", "config-source"]) {
      assert.equal(statusOf(broken.json)[id], "unknown", id);
    }
    const absent = await check("compliant", { argv: ["--json"], files: { ".github/ci-kit.json": null } });
    assert.match(detailOf(absent.json, "config"), /^no \.github\/ci-kit\.json on main$/);
  });

  it("fails a planned workflow that isn't on the branch or has no plan step", async () => {
    const gone = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": null } });
    assert.match(detailOf(gone.json, "config-source"), /isn't on main/);
    const world = fixture("compliant");
    const ci = world.files[".github/workflows/ci.yml"].replace(/uses: alipajand\/ci-kit\/plan@\S+/, "run: echo");
    const bare = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": ci } });
    assert.equal(statusOf(bare.json)["config-source"], "fail");
    assert.match(detailOf(bare.json, "config-source"), /has no ci-kit plan step/);
    // The result step reads the config too, and must read the base's.
    const judged = world.files[".github/workflows/ci.yml"].replace(
      /(uses: alipajand\/ci-kit\/result@[^\n]*\n(?:[^\n]*\n)*?\s+)config-source: base/,
      "$1config-source: workspace"
    );
    assert.notEqual(judged, world.files[".github/workflows/ci.yml"]);
    const workspace = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": judged } });
    assert.equal(statusOf(workspace.json)["config-source"], "fail");
    assert.match(detailOf(workspace.json, "config-source"), /the result step reads the pull request's own config/);
    const noJudge = world.files[".github/workflows/ci.yml"].replace(/uses: alipajand\/ci-kit\/result@\S+/, "run: echo");
    const unjudged = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": noJudge } });
    assert.match(detailOf(unjudged.json, "config-source"), /has no ci-kit result step/);
    const odd = world.files[".github/workflows/ci.yml"].replace(
      /(uses: alipajand\/ci-kit\/result@[^\n]*\n(?:[^\n]*\n)*?\s+)config-source: base/,
      "$1config-source: *anchor"
    );
    const uncertain = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": odd } });
    assert.equal(statusOf(uncertain.json)["config-source"], "unknown");
  });

  it("fails config-source when any plan or result step in the job reads the workspace", async () => {
    const ci = fixture("compliant").files[".github/workflows/ci.yml"];
    const second = (input, tag = "vX.Y.Z", sha = "e409b01d51f12dffef9aa2fa42e2e31ddd6211bd") =>
      check("compliant", {
        argv: ["--json"],
        files: {
          ".github/workflows/ci.yml":
            `${ci.trimEnd()}\n\n      - name: Judge again\n` +
            `        uses: alipajand/ci-kit/result@${sha} # ${tag}\n` +
            `        with:\n${input}          needs: \${{ toJSON(needs) }}\n`,
        },
      });
    const base = await second("          config-source: base\n");
    assert.equal(statusOf(base.json)["config-source"], "pass", detailOf(base.json, "config-source"));
    // An omitted input takes the default of the release the step runs (#44): the pull request's own
    // config in 1.x, and unknown when the pin is no release ci-kit knows by its commit, whatever its
    // comment claims (#138): a 1.x commit commented `# v2.0.0` runs 1.x. A checker that read every
    // omitted input as `base`, or believed the comment, would pass a 1.x workflow.
    const omitted = await second("", "v2.0.0");
    assert.equal(statusOf(omitted.json)["config-source"], "unknown", detailOf(omitted.json, "config-source"));
    const V190 = "997561f9956683ba732f400d56f2048efc3fd2e3";
    const misled = await second("", "v2.0.0", V190);
    assert.equal(statusOf(misled.json)["config-source"], "fail", detailOf(misled.json, "config-source"));
    assert.match(detailOf(misled.json, "config-source"), /the result step reads the pull request's own config/);
    // v1.3.0 has no config-source input: `base` on its commit reads the pull request's config,
    // whatever the comment says.
    const preInput = await second(
      "          config-source: base\n",
      "v1.9.0",
      "6522385e29306252a8c6cf22b91a38eadf976a70"
    );
    assert.equal(statusOf(preInput.json)["config-source"], "fail", detailOf(preInput.json, "config-source"));
    assert.match(detailOf(preInput.json, "config-source"), /a release before 1\.4\.0 has no config-source input/);
    // `base` written out passes; the detail says whether the release that runs is confirmed.
    assert.match(detailOf(base.json, "config-source"), /pins are no release ci-kit knows by its commit/);
    const known = await second("          config-source: base\n", "v1.9.0", V190);
    assert.equal(statusOf(known.json)["config-source"], "pass");
    assert.match(
      detailOf(known.json, "config-source"),
      /the result step's pin is no release|steps' pins are no release/
    );
    const confirmed = await check("compliant", {
      argv: ["--json"],
      files: {
        ".github/workflows/ci.yml": ci.replace(/(alipajand\/ci-kit\/(?:plan|result)@)[0-9a-f]{40}/g, `$1${V190}`),
      },
    });
    assert.equal(
      detailOf(confirmed.json, "config-source"),
      "the plan and result steps read the config from the base",
      "every pin is a release ci-kit knows: confirmed"
    );
    // A local `./plan` and `./result` that omit the input: in another repository these are its own
    // wrappers, which may run v1.9.0 and read the pull request's config. Unknown, never a pass.
    const wrapped = await check("compliant", {
      argv: ["--json"],
      files: {
        ".github/workflows/ci.yml": ci
          .replace(/alipajand\/ci-kit\/(plan|result)@[0-9a-f]{40}[^\n]*/g, "./$1")
          .replace(/^ +config-source: base\n/gm, ""),
      },
    });
    assert.equal(statusOf(wrapped.json)["config-source"], "unknown", detailOf(wrapped.json, "config-source"));
    const onOne = await second("", "v1.9.0");
    assert.equal(statusOf(onOne.json)["config-source"], "fail", detailOf(onOne.json, "config-source"));
    assert.match(detailOf(onOne.json, "config-source"), /the result step reads the pull request's own config/);
    const unnamed = await second("");
    assert.equal(statusOf(unnamed.json)["config-source"], "unknown", detailOf(unnamed.json, "config-source"));
    const flow = await second("          config-source : workspace\n", "v2.0.0");
    assert.equal(statusOf(flow.json)["config-source"], "unknown", detailOf(flow.json, "config-source"));
    const expression = await second("          config-source: ${{ vars.SOURCE }}\n", "v2.0.0");
    assert.equal(statusOf(expression.json)["config-source"], "unknown", detailOf(expression.json, "config-source"));
    const workspace = await second("          config-source: workspace\n");
    assert.equal(statusOf(workspace.json)["config-source"], "fail");
    assert.match(detailOf(workspace.json, "config-source"), /the result step reads the pull request's own config/);
    const uncertain = await second("          config-source: *anchor\n");
    assert.equal(statusOf(uncertain.json)["config-source"], "unknown");
    // The input's name whatever its case, as GitHub reads it; an input a release before 1.4.0
    // doesn't have; a YAML null, which is no value (#138 second review).
    const cased = await second("          Config-Source: workspace\n", "v2.0.0");
    assert.equal(statusOf(cased.json)["config-source"], "fail", detailOf(cased.json, "config-source"));
    const old = await second("          config-source: base\n", "v1.3.2");
    assert.equal(statusOf(old.json)["config-source"], "fail", detailOf(old.json, "config-source"));
    assert.match(detailOf(old.json, "config-source"), /a release before 1\.4\.0 has no config-source input/);
    const nothing = await second("          config-source: ~\n", "v1.9.0");
    assert.equal(statusOf(nothing.json)["config-source"], "fail", detailOf(nothing.json, "config-source"));
    const unknownValue = await second("          config-source: Workspace\n", "v2.0.0");
    assert.equal(statusOf(unknownValue.json)["config-source"], "unknown", detailOf(unknownValue.json, "config-source"));
  });

  it("fails a required plan job: rule 15 requires CI result alone", async () => {
    const { json } = await check("compliant", {
      argv: ["--json"],
      override: {
        "rules/branches/main": [
          { type: "pull_request", ruleset_id: 1, parameters: { require_code_owner_review: true } },
          {
            type: "required_status_checks",
            ruleset_id: 1,
            parameters: { required_status_checks: [{ context: "CI result" }, { context: "Change impact" }] },
          },
        ],
      },
    });
    assert.equal(statusOf(json)["no-planned-required"], "fail");
    assert.match(detailOf(json, "no-planned-required"), /^changes is required on its own/);
  });

  it("asks CODEOWNERS to own a new workflow in either extension", async () => {
    const { json } = await check("compliant", {
      argv: ["--json"],
      files: {
        // Owned as .yml, but a pattern with no owner after it unowns a new .yaml workflow.
        ".github/CODEOWNERS": "* @example/maintainers\n/.github/workflows/*.yaml\n",
      },
    });
    assert.equal(statusOf(json).codeowners, "fail");
    assert.match(detailOf(json, "codeowners"), /no owner to \.github\/workflows\/<new>\.yaml$/);
  });

  it("fails a workflow without the config's result job, unless the check is named", async () => {
    const world = fixture("compliant");
    const ci = world.files[".github/workflows/ci.yml"].replace("\n  result:\n", "\n  judge:\n");
    const gone = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": ci } });
    assert.equal(statusOf(gone.json)["required-check"], "fail");
    assert.match(detailOf(gone.json, "required-check"), /has no job result, the config's resultJob/);
    const named = await check("compliant", {
      argv: ["--json", "--check", "CI result"],
      files: { ".github/workflows/ci.yml": ci },
    });
    assert.equal(statusOf(named.json)["required-check"], "pass");
  });

  it("fails ci-kit actions left on the placeholder", async () => {
    const world = fixture("compliant");
    const zero = world.files[".github/workflows/ci.yml"].replaceAll(
      "e409b01d51f12dffef9aa2fa42e2e31ddd6211bd",
      "0".repeat(40)
    );
    const { json } = await check("compliant", { argv: ["--json"], files: { ".github/workflows/ci.yml": zero } });
    assert.match(detailOf(json, "pinned-actions"), /^4 ci-kit actions pinned to the all-zero placeholder/);
  });

  it("takes a known ci-kit release tag as pinned, unless the policy file or the config requires SHAs", async () => {
    const world = fixture("compliant");
    const tagged = world.files[".github/workflows/ci.yml"].replaceAll(
      "e409b01d51f12dffef9aa2fa42e2e31ddd6211bd # vX.Y.Z: replace with a release commit SHA",
      "v1.9.0"
    );
    assert.match(tagged, /ci-kit\/plan@v1\.9\.0\n/);
    const files = { ".github/workflows/ci.yml": tagged };
    const plain = await check("compliant", { argv: ["--json"], files });
    assert.equal(statusOf(plain.json)["pinned-actions"], "pass", detailOf(plain.json, "pinned-actions"));
    // A later tag isn't a release this ci-kit knows.
    const later = await check("compliant", {
      argv: ["--json"],
      files: { ".github/workflows/ci.yml": tagged.replaceAll("@v1.9.0", "@v99.0.0") },
    });
    assert.equal(statusOf(later.json)["pinned-actions"], "fail");
    // The organization's policy file can require SHAs: the tags then fail.
    const strictPolicy = await check("compliant", {
      argv: ["--json", "--policy", ".github/ci-kit-policy.json"],
      files: { ...files, ".github/ci-kit-policy.json": JSON.stringify({ version: 1, requireSha: true }) },
    });
    assert.equal(statusOf(strictPolicy.json)["pinned-actions"], "fail");
    assert.match(detailOf(strictPolicy.json, "pinned-actions"), /SHAs required/);
    // So can the branch's own config; neither can make the check looser.
    const config = JSON.parse(world.files[".github/ci-kit.json"]);
    config.lint = { ...(config.lint ?? {}), requireSha: true };
    const strictConfig = await check("compliant", {
      argv: ["--json"],
      files: { ...files, ".github/ci-kit.json": JSON.stringify(config) },
    });
    assert.equal(statusOf(strictConfig.json)["pinned-actions"], "fail");
    assert.throws(() => parsePolicyFile(JSON.stringify({ version: 1, requireSha: "yes" })), /requireSha/);
    assert.equal(parsePolicyFile(JSON.stringify({ version: 1 })).requireSha, false);
  });

  it("asks CODEOWNERS to cover agent instruction files a pull request could add", () => {
    const paths = agentPaths();
    for (const path of ["AGENTS.md", "<dir>/AGENTS.md", ".claude/<new>", ".github/copilot-instructions.md"]) {
      assert.ok(paths.includes(path), path);
    }
    const settings = {
      rules: { value: [] },
      classic: { value: null },
      rulesets: { value: [] },
      codeowners: { value: { path: ".github/CODEOWNERS", text: "* @o\n/CLAUDE.md\n" } },
      codeownersErrors: { value: { errors: [] } },
      writers: { value: 2 },
    };
    const inputs = {
      summary: { value: { sha: "a".repeat(40), protection: null } },
      config: { value: null },
      workflows: { value: [] },
      tree: { value: [] },
      policy: { value: null },
    };
    const expect = { branch: "main", configPath: ".github/ci-kit.json", policyPath: ".github/ci-kit-policy.json" };
    const codeowners = (overrides) =>
      assessPolicy({ settings, inputs: { ...inputs, ...overrides }, expect }).checks.find(
        (entry) => entry.id === "codeowners"
      );
    assert.match(codeowners({}).detail, /gives no owner to CLAUDE\.md$/);
    // An instruction file already in the commit is checked by its own path: a later ownerless
    // line for it leaves it without an owner, which no sample path shows.
    settings.codeowners.value.text = "* @o\n/src/tools/AGENTS.md\n";
    assert.equal(codeowners({}).status, "pass");
    const nested = codeowners({ tree: { value: ["README.md", "src/tools/AGENTS.md"] } });
    assert.equal(nested.status, "fail");
    assert.match(nested.detail, /gives no owner to src\/tools\/AGENTS\.md$/);
    // A tree it couldn't list leaves those files unchecked: unknown, never pass.
    const unlisted = codeowners({ tree: { unknown: "the tree is too large to list in one answer" } });
    assert.deepEqual([unlisted.status, unlisted.detail.includes("too large")], ["unknown", true]);
  });
});

describe("policy check: arguments and the reader", () => {
  it("gives usage errors exit 2 on stderr, with nothing on stdout", () => {
    for (const args of [
      [],
      ["nope"],
      ["check", "--nope"],
      ["check"],
      ["check", "--repository", "bad"],
      ["check", "--repository", "o/r", "--branch", "a..b/../c"],
      ["check", "--repository", "o/r", "--config", "/abs"],
      ["check", "--repository", "o/r", "--policy", "../x"],
      ["check", "--repository", "o/r", "--check", "bad\nname"],
      ["check", "--repository", "o/r", "--policy-repository", "org/p"],
      ["check", "--repository", "o/r", "--policy-repository", "bad", "--policy-ref", "a".repeat(40)],
      ["check", "--repository", "o/r", "--policy-repository", "org/p", "--policy-ref", "main"],
    ]) {
      const result = cli(["policy", ...args]);
      assert.equal(result.status, EXIT.usage, args.join(" "));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^ci-kit policy: /);
      assert.match(result.stderr, /usage: ci-kit policy check/);
    }
  });

  it("takes the repository from GITHUB_REPOSITORY", async () => {
    const world = fixture("compliant");
    const { get } = fakeApi(world);
    const { code } = await capture(runPolicy, {
      argv: ["check"],
      env: { GITHUB_REPOSITORY: "example/compliant" },
      get,
    });
    assert.equal(code, EXIT.ok);
  });

  it("exits 4 with a document on an error it didn't expect", async () => {
    // Every answer the API gives is unknown, not an error: only a fault of ci-kit's own reaches
    // this, here an answer whose items throw when read.
    const hostile = new Proxy([], {
      get(target, key) {
        if (key === "every") throw new TypeError("boom");
        return Reflect.get(target, key);
      },
    });
    const { code, json } = await capture(runPolicy, {
      argv: ["check", "--repository", "o/r", "--json"],
      env: {},
      get: async (path) => (path.includes("/rules/branches/") ? hostile : {}),
    });
    assertContract("policy", json);
    assert.equal(code, EXIT.environment);
    assert.deepEqual([json.ok, json.error, json.commit], [false, "boom", null]);
  });

  it("refuses paths and refs it won't put in an API path", async () => {
    const args = { repository: "o/r", branch: "main", configPath: "a", policyPath: "b", get: async () => ({}) };
    await assert.rejects(readPolicyInputs({ ...args, repository: "x" }), /owner\/name/);
    await assert.rejects(readPolicyInputs({ ...args, branch: "a b" }), /branch name/);
    await assert.rejects(readPolicyInputs({ ...args, configPath: "../a" }), /unexpected repository path/);
    await assert.rejects(
      readPolicyInputs({ ...args, policyRepository: "org/p", policyRef: "main" }),
      /full commit SHA/
    );
  });

  it("reads an unexpected answer as unknown", async () => {
    const answers = {
      "/repos/o/r/branches/main": { commit: { sha: "a".repeat(40) } },
      "/repos/o/r/contents/.github/workflows": { type: "file" },
    };
    const get = async (path) => {
      const found = answers[path.split("?")[0]];
      if (found) return found;
      if (path.includes("/commits/")) throw httpError(403);
      throw httpError(404);
    };
    const inputs = await readPolicyInputs({
      repository: "o/r",
      branch: "main",
      configPath: "c.json",
      policyPath: "p.json",
      get,
    });
    assert.deepEqual(inputs.workflows, { unknown: ".github/workflows isn't a directory" });
    assert.deepEqual(inputs.config, { unknown: "HTTP 403" }, "a 404 counts as absent only for a commit the token sees");
    const odd = await readPolicyInputs({
      repository: "o/r",
      branch: "main",
      configPath: "c.json",
      policyPath: "p.json",
      get: async () => ({ commit: { sha: "short" } }),
    });
    assert.deepEqual(odd.summary, { unknown: "an unexpected answer" });
    assert.deepEqual(odd.config, { unknown: "the branch: an unexpected answer" });
  });

  it("reads no .github/workflows directory as no workflows, once the commit is seen", async () => {
    const get = async (path) => {
      if (path === "/repos/o/r/branches/main") return { commit: { sha: "a".repeat(40) } };
      if (path.startsWith("/repos/o/r/commits/")) return {};
      throw httpError(404);
    };
    const inputs = await readPolicyInputs({
      repository: "o/r",
      branch: "main",
      configPath: "c.json",
      policyPath: "p.json",
      get,
    });
    assert.deepEqual(inputs.workflows, { value: [] });
    assert.deepEqual(inputs.config, { value: null });
  });
});

describe("the policy action (policy/action.yml)", () => {
  // The action runs `ci-kit policy check` with its inputs and the run's token: the report goes to
  // the log, the job summary and the `ok` and `report` outputs, and the step fails unless every
  // required check was read and passes.
  const READ_ONLY = {
    "branches/main/protection": { status: 403, message: "Resource not accessible by integration" },
    collaborators: { status: 403, message: "Resource not accessible by integration" },
    "rulesets/1": { id: 1, name: "main", target: "branch", enforcement: "active" },
  };

  /** runPolicyStep on a fixture, in a step's environment: { code, log, outputs, summary, asked }. */
  async function step(t, name, { override = {}, files, ...options } = {}) {
    const world = fixture(name);
    if (files) world.files = { ...world.files, ...files };
    const { get, asked } = fakeApi(world, override);
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-policy-step-"));
    const saved = { output: process.env.GITHUB_OUTPUT, summary: process.env.GITHUB_STEP_SUMMARY };
    t.after(() => {
      for (const [key, value] of [
        ["GITHUB_OUTPUT", saved.output],
        ["GITHUB_STEP_SUMMARY", saved.summary],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    process.env.GITHUB_OUTPUT = join(dir, "output");
    process.env.GITHUB_STEP_SUMMARY = join(dir, "summary");
    writeFileSync(process.env.GITHUB_OUTPUT, "");
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, "");
    const lines = [];
    const code = await runPolicyStep({
      token: "t0ken",
      env: { GITHUB_REPOSITORY: world.repository },
      payload: { repository: { default_branch: "main" } },
      get,
      out: (line) => lines.push(line),
      ...options,
    });
    const log = lines.join("\n");
    // A Windows runner ends each line of the file at CR LF, and reads it that way.
    const outputs = outputsOf(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), {
      windows: process.platform === "win32",
    });
    const summary = readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8");
    for (const text of [log, summary, JSON.stringify(outputs)]) {
      assert.ok(!text.includes("t0ken"), "the token is never printed");
    }
    return { code, log, outputs, summary, asked };
  }

  it("passes a compliant repository with the default read-only token, reading through GET only", async (t) => {
    const { code, log, outputs, summary, asked } = await step(t, "compliant", { override: READ_ONLY });
    assert.equal(code, EXIT.ok);
    assert.equal(outputs.ok, "true");
    const report = JSON.parse(outputs.report);
    assertContract("policy", report);
    assert.ok(report.checks.every((entry) => entry.status === "pass"));
    assert.match(log, /^policy: compliant\. Every required check of example\/compliant@main/m);
    assert.deepEqual(runnerCommands(log), []);
    assert.match(summary, /^### ci-kit policy: compliant$/m);
    assert.ok(asked.every((request) => request.method === "GET" && request.token === "t0ken"));
  });

  it("fails the step on a non-compliant repository, with an error annotation", async (t) => {
    const { code, log, outputs, summary } = await step(t, "noncompliant");
    assert.equal(code, EXIT.findings);
    assert.equal(outputs.ok, "false");
    assert.equal(JSON.parse(outputs.report).failed, 7);
    assert.match(log, /^FAIL fork-secrets: /m);
    const commands = runnerCommands(log);
    assert.deepEqual(
      commands.map((command) => [command.name, command.data]),
      [["error", "policy: not shown compliant. 7 required check(s) failed, 0 couldn't be read."]]
    );
    assert.match(summary, /^### ci-kit policy: not shown compliant$/m);
  });

  it("fails the step, never passes it, when a permission is missing", async (t) => {
    const { code, outputs } = await step(t, "compliant", {
      override: { ...READ_ONLY, "rules/branches/main": { status: 403, message: "Forbidden" } },
    });
    assert.equal(code, EXIT.findings);
    assert.equal(outputs.ok, "false");
    const report = JSON.parse(outputs.report);
    assert.equal(statusOf(report)["required-check"], "unknown");
    assert.ok(report.unknown > 0);
  });

  it("checks the event's default branch when no branch is given, and the input's when one is", async (t) => {
    const trunk = await step(t, "compliant", { payload: { repository: { default_branch: "trunk" } } });
    assert.ok(trunk.asked.some((request) => request.path === "/repos/example/compliant/branches/trunk"));
    // The fixture has no trunk: every check that reads it is unknown, and the step fails.
    assert.deepEqual([trunk.code, trunk.outputs.ok], [EXIT.findings, "false"]);
    const named = await step(t, "compliant", { branch: "main", payload: { repository: { default_branch: "trunk" } } });
    assert.deepEqual([named.code, named.outputs.ok], [EXIT.ok, "true"]);
  });

  it("fails the step on a policy file it was told to read and can't find, with the error as output", async (t) => {
    const { code, log, outputs, summary } = await step(t, "compliant", { policyPath: ".github/missing.json" });
    assert.equal(code, EXIT.config);
    assert.equal(outputs.ok, "false");
    assert.match(JSON.parse(outputs.report).error, /no policy file \.github\/missing\.json/);
    assert.deepEqual(
      runnerCommands(log).map((command) => command.name),
      ["error"]
    );
    assert.match(summary, /no policy file/);
  });

  it("fails a usage error with an annotation and writes no output", async (t) => {
    const { code, log, outputs } = await step(t, "compliant", { policyRef: "main", policyRepository: "org/p" });
    assert.equal(code, EXIT.usage);
    assert.deepEqual(outputs, {});
    const [command] = runnerCommands(log);
    assert.equal(command.name, "error");
    assert.match(command.data, /^ci-kit policy: --policy-ref must be a full commit SHA/);
  });

  // #107: details verdict writes the verdict only, for checking a repository the run's audience
  // can't read.
  describe("details: verdict", () => {
    /** Every string in the full report a verdict mode must not show: paths, names and details. */
    const secretsOf = (report) => [
      ".github/",
      "NPM_TOKEN",
      "CODEOWNERS",
      ...report.checks.map((entry) => entry.detail).filter((detail) => detail.length > 0),
    ];

    it("shows no workflow path, secret name or CODEOWNERS path, and leaves report unset", async (t) => {
      const full = await step(t, "noncompliant");
      const verdict = await step(t, "noncompliant", { details: "verdict" });
      assert.deepEqual(verdict.outputs, { ok: "false" });
      for (const text of [verdict.log, verdict.summary, JSON.stringify(verdict.outputs)]) {
        for (const hidden of secretsOf(JSON.parse(full.outputs.report))) {
          assert.ok(!text.includes(hidden), `${JSON.stringify(hidden)} isn't shown`);
        }
      }
      const line = "policy: not shown compliant. 7 required check(s) failed, 0 couldn't be read.";
      assert.equal(verdict.log, `${line}\n${workflowCommand("error", line)}`);
      assert.match(verdict.summary, /^### ci-kit policy: not shown compliant$/m);
      assert.ok(verdict.summary.includes(line));
    });

    // CodeRabbit on #132: an expression that resolves to "" must not select the full report.
    it("reads an empty or blank details input as the empty value, which the step refuses, and only an unset one as full", async (t) => {
      const saved = process.env.INPUT_DETAILS;
      try {
        delete process.env.INPUT_DETAILS;
        assert.equal(presentInput("details", "full"), "full");
        for (const [set, read] of [
          ["", ""],
          ["   ", ""],
          [" verdict ", "verdict"],
          ["full", "full"],
        ]) {
          process.env.INPUT_DETAILS = set;
          assert.equal(presentInput("details", "full"), read, JSON.stringify(set));
        }
      } finally {
        if (saved === undefined) delete process.env.INPUT_DETAILS;
        else process.env.INPUT_DETAILS = saved;
      }
      const empty = await step(t, "noncompliant", { details: "" });
      assert.equal(empty.code, 2);
      assert.deepEqual(empty.outputs, {});
      assert.equal(empty.log, workflowCommand("error", "ci-kit policy: details must be full or verdict"));
    });

    it("leaves the default byte-identical to details full", async (t) => {
      for (const name of ["compliant", "noncompliant"]) {
        const byDefault = await step(t, name);
        const full = await step(t, name, { details: "full" });
        assert.deepEqual(
          [full.code, full.log, full.summary, full.outputs],
          [byDefault.code, byDefault.log, byDefault.summary, byDefault.outputs]
        );
      }
    });

    it("passes or fails the step as details full does, a missing permission and a failed read included", async (t) => {
      const cases = [
        ["compliant", { override: READ_ONLY }],
        ["noncompliant", {}],
        ["compliant", { override: { ...READ_ONLY, "rules/branches/main": { status: 403, message: "Forbidden" } } }],
        ["compliant", { policyPath: ".github/missing.json" }],
      ];
      for (const [name, options] of cases) {
        const full = await step(t, name, options);
        const verdict = await step(t, name, { ...options, details: "verdict" });
        assert.deepEqual([verdict.code, verdict.outputs.ok], [full.code, full.outputs.ok], JSON.stringify(options));
        assert.equal(verdict.outputs.report, undefined);
      }
    });

    it("says only that a report couldn't be made, never why", async (t) => {
      const { code, log, summary } = await step(t, "compliant", {
        policyPath: ".github/missing.json",
        details: "verdict",
      });
      assert.equal(code, EXIT.config);
      for (const text of [log, summary]) assert.ok(!text.includes("missing.json"), text);
      assert.match(log, /details: verdict withholds why/);
    });

    it("refuses a details value it doesn't know, without echoing it, and writes no output", async (t) => {
      const { code, log, outputs, asked } = await step(t, "compliant", { details: "verbose-s3cret" });
      assert.equal(code, EXIT.usage);
      assert.deepEqual(outputs, {});
      assert.deepEqual(asked, []);
      assert.ok(!log.includes("verbose-s3cret"));
      assert.match(log, /details must be full or verdict/);
    });
  });

  it("runs from policy/index.mjs with the action's inputs", () => {
    // A repository input it won't put in an API path stops before any request: no network.
    const result = spawnSync(process.execPath, [join(ROOT, "policy/index.mjs")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, INPUT_REPOSITORY: "not a repository", INPUT_TOKEN: "s3cret-t0ken" },
    });
    assert.equal(result.status, EXIT.usage, result.stderr);
    assert.ok(!result.stdout.includes("s3cret-t0ken"));
    const [command] = runnerCommands(result.stdout);
    assert.deepEqual(
      [command.name, command.data],
      ["error", "ci-kit policy: needs --repository owner/name (or GITHUB_REPOSITORY)"]
    );
  });
});
