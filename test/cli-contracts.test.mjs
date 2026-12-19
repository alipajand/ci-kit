// Every ci-kit command has a JSON golden test and an exit-code test (#21). The convention
// commands' goldens live in their own test files; this file holds the inventory that names each
// command's golden, and the goldens of the commands that came before the conventions: `lint` and
// `result` (`--json`), `plan` and `merge-conflict` (their action outputs, ci-kit.actions/v2, as
// the runner reads them from $GITHUB_OUTPUT) and `verify` (the check run it posts).
// `UPDATE_GOLDEN=1 node --test test/cli-contracts.test.mjs` rewrites the golden files.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CONVENTION_COMMANDS } from "../src/cli.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { ROOT, assertContract, assertGolden, cli, gitRepository } from "./cli-helpers.mjs";
import { FIXTURE } from "./helpers.mjs";
import { loadSchema, validate } from "./json-schema.mjs";
import { HEAD, IMPACT_JOBS, verify } from "./verifier-fake.mjs";

const ACTIONS = loadSchema("ci-kit.actions.v2.json");

/**
 * Each command, its JSON golden, and the test file that holds its golden and its exit codes. A
 * command added to bin/ci-kit.mjs without an entry here fails the inventory test.
 */
const COMMANDS = {
  lint: ["test/fixtures/cli/lint.json", "test/cli-contracts.test.mjs"],
  plan: ["test/fixtures/cli/plan.json", "test/cli-contracts.test.mjs"],
  result: ["test/fixtures/cli/result.json", "test/cli-contracts.test.mjs"],
  "merge-conflict": ["test/fixtures/cli/merge-conflict.json", "test/cli-contracts.test.mjs"],
  settings: ["test/fixtures/cli/settings.json", "test/settings.test.mjs"],
  verify: ["test/fixtures/cli/verify.json", "test/cli-contracts.test.mjs"],
  release: ["test/fixtures/cli/release.json", "test/release-verify.test.mjs"],
  discover: ["test/fixtures/discover/expected/go.json", "test/discover.test.mjs"],
  init: ["test/fixtures/cli/init.json", "test/cli-conventions.test.mjs"],
  generate: ["test/fixtures/cli/generate.json", "test/generate.test.mjs"],
  validate: ["test/fixtures/cli/validate.json", "test/cli-conventions.test.mjs"],
  doctor: ["test/fixtures/cli/doctor.json", "test/cli-conventions.test.mjs"],
  explain: ["test/fixtures/cli/explain.json", "test/cli-conventions.test.mjs"],
  diff: ["test/fixtures/cli/diff.json", "test/diff.test.mjs"],
  diagnose: ["test/fixtures/cli/diagnose.json", "test/diagnose.test.mjs"],
  migrate: ["test/fixtures/cli/migrate.json", "test/migrate-upgrade.test.mjs"],
  upgrade: ["test/fixtures/cli/upgrade.json", "test/migrate-upgrade.test.mjs"],
  policy: ["test/fixtures/cli/policy.json", "test/policy.test.mjs"],
  "verify-evidence": ["test/fixtures/cli/verify-evidence.json", "test/run-evidence.test.mjs"],
  agent: ["test/fixtures/cli/agent.json", "test/agent-command.test.mjs"],
  // The MCP server prints no --json document: its golden is the tools/list answer.
  mcp: ["test/fixtures/cli/mcp.json", "test/mcp.test.mjs"],
};

/** The commands bin/ci-kit.mjs runs: its switch's cases and the convention commands. */
function cliCommands() {
  const text = readFileSync(join(ROOT, "bin/ci-kit.mjs"), "utf8");
  const cases = [...text.matchAll(/^ {4}case "([a-z-]+)":/gm)].map((match) => match[1]);
  return [...cases, ...CONVENTION_COMMANDS.map(({ name }) => name)].sort();
}

describe("every command has a JSON golden and an exit-code test", () => {
  it("names a golden and a test for each command the CLI runs", () => {
    assert.deepEqual(Object.keys(COMMANDS).sort(), cliCommands());
    for (const [command, [golden, test]] of Object.entries(COMMANDS)) {
      assert.ok(existsSync(join(ROOT, golden)), `${command}: ${golden}`);
      const source = readFileSync(join(ROOT, test), "utf8");
      // The test that holds the golden names it, and checks an exit code or a status.
      assert.ok(
        source.includes(
          golden
            .split("/")
            .at(-1)
            .replace(/\.json$/, "")
        ),
        `${command}: ${test} names it`
      );
      assert.match(
        source,
        /\.(status|code), (EXIT\.|[0-4]\b)|\[(?:[a-z]+\.)?code\b|equal\(code, /,
        `${command}: exits`
      );
    }
  });
});

describe("ci-kit lint --json", () => {
  it("golden: the fixture's findings; exits 1 with findings, 0 without, as the text form does", () => {
    const findings = cli(["lint", "--root", FIXTURE, "--json"]);
    assert.equal(findings.status, 1);
    assert.equal(findings.stderr, "");
    const document = JSON.parse(findings.stdout);
    assertContract("lint", document);
    assert.equal(document.ok, false);
    assert.doesNotMatch(findings.stdout, /^::/m, "no workflow command beside the document");
    assertGolden("lint", document);
    // The same findings, the same exit code, as the text form.
    const text = cli(["lint", "--root", FIXTURE]);
    assert.equal(text.status, 1);
    assert.equal(text.stdout.match(/^::error /gm).length, document.findings.length);

    // Nothing to lint: no config, no workflow.
    const clean = gitRepository({ "README.md": "x\n" });
    const none = cli(["lint", "--root", clean, "--json"]);
    assert.equal(none.status, 0, none.stdout);
    assert.deepEqual(JSON.parse(none.stdout), { version: "ci-kit.lint/v1", ok: true, findings: [] });
    assert.equal(cli(["lint", "--root", clean]).status, 0);
  });

  it("prints an error document when lint can't run (exit 1)", () => {
    // .github/workflows is a file: the workflow directory can't be listed.
    const root = gitRepository({ ".github/workflows": "not a directory\n" });
    const broken = cli(["lint", "--root", root, "--json"]);
    assert.equal(broken.status, 1);
    const document = JSON.parse(broken.stdout);
    assertContract("lint", document);
    assert.equal(document.ok, false);
    assert.match(document.error, /ENOTDIR/);
    // An option without a value fails the step as before (exit 1, ::error), without a document.
    const usage = cli(["lint", "--root", "--json"]);
    assert.equal(usage.status, 1);
    assert.match(usage.stdout, /^::error::ci-kit: --root needs a value$/m);
  });
});

/** The needs of a run that followed the plan's outputs: planned jobs succeeded, others skipped. */
function needsFor(outputs) {
  const jobs = JSON.parse(outputs.jobs);
  const planOutputs = { mode: outputs.mode, reason: outputs.reason };
  const needs = { build: { result: "success" }, e2e: { result: "skipped" }, "release-gate": { result: "skipped" } };
  for (const [job, runs] of Object.entries(jobs)) {
    planOutputs[job] = String(runs);
    needs[job] = { result: runs ? "success" : "skipped" };
  }
  return { changes: { result: "success", outputs: planOutputs }, ...needs };
}

describe("ci-kit plan and result", () => {
  const env = { GITHUB_EVENT_NAME: "pull_request" };

  it("golden: plan's outputs hold to the actions contract; it exits 0, or 1 on a broken config", () => {
    const { root, base, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    const planned = run("plan", root, { payload: pr(base, head), env });
    assert.equal(planned.status, 0, planned.stdout);
    const outputs = ACTIONS.actions.plan.outputs;
    assert.deepEqual(Object.keys(planned.outputs).sort(), Object.keys(outputs).sort());
    for (const [name, spec] of Object.entries(outputs)) {
      assert.deepEqual(validate(planned.outputs[name], spec.schema), [], name);
    }
    // The commits and the digests differ per checkout: named, not compared.
    const stable = (text) =>
      text
        .replaceAll(base, "<base>")
        .replaceAll(head, "<head>")
        .replace(/sha256:[0-9a-f]{64}/g, "sha256:<digest>")
        .replace(/\b[0-9a-f]{40}\b/g, "<merge>");
    const evidence = JSON.parse(stable(planned.outputs.evidence));
    assertGolden("plan", {
      contract: ACTIONS.contract,
      action: "plan",
      outputs: {
        mode: planned.outputs.mode,
        reason: planned.outputs.reason,
        jobs: JSON.parse(planned.outputs.jobs),
        // The release that planned it: named, so a version bump doesn't rewrite the golden.
        evidence: { ...evidence, ciKit: "<version>" },
        "evidence-digest": stable(planned.outputs["evidence-digest"]),
      },
    });
    // A pull request that breaks the config is planned by the base's (the default since 2.0.0),
    // and fails the plan with the workspace opt-out, which reads its own.
    const broken = pullRequestCheckout({ ".github/ci-kit.json": "{" });
    const byBase = run("plan", broken.root, { payload: pr(broken.base, broken.head), env });
    assert.equal(byBase.status, 0, byBase.stdout);
    assert.ok(byBase.outputs.jobs);
    const failed = run("plan", broken.root, {
      payload: pr(broken.base, broken.head),
      env,
      args: ["--config-source", "workspace"],
    });
    assert.equal(failed.status, 1);
    assert.equal(failed.outputs.jobs, undefined, "no plan: every job runs");
  });

  it("golden: result --json, the verdict alone on stdout; exits 0 on a pass, 1 on a fail", () => {
    const { root, base, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    const payload = pr(base, head);
    const planned = run("plan", root, { payload, env });
    const needs = needsFor(planned.outputs);
    const judge = (value, args = ["--json"]) =>
      run("result", root, { payload, env: { ...env, NEEDS: JSON.stringify(value) }, args });

    const passed = judge(needs);
    assert.equal(passed.status, 0, passed.stdout);
    const document = JSON.parse(passed.stdout);
    assertContract("result", document);
    assert.equal(document.ok, true);
    // The base commit differs per checkout: named, not compared.
    assertGolden("result", {
      ...document,
      lines: document.lines.map((line) => line.replaceAll(base.slice(0, 9), "<base>")),
    });
    // The text form prints the same lines and exits the same.
    const text = judge(needs, []);
    assert.equal(text.status, 0);
    assert.equal(text.stdout, `${document.lines.join("\n")}\n`);

    const failed = judge({ ...needs, "test-api": { result: "failure" } });
    assert.equal(failed.status, 1);
    const verdict = JSON.parse(failed.stdout);
    assertContract("result", verdict);
    assert.equal(verdict.ok, false);
    assert.ok(verdict.lines.some((line) => /^FAIL test-api: failure/.test(line)));

    const unreadable = run("result", root, { payload, env: { ...env, NEEDS: "nope" }, args: ["--json"] });
    assert.equal(unreadable.status, 1);
    assert.deepEqual(JSON.parse(unreadable.stdout), {
      version: "ci-kit.result/v1",
      ok: false,
      lines: ["FAIL the job results (needs) are not valid JSON."],
    });
  });
});

describe("ci-kit merge-conflict", () => {
  it("golden: its output holds to the actions contract; it exits 0, or 1 with --fail on a conflict", () => {
    const push = run("merge-conflict", FIXTURE, { payload: {}, env: { GITHUB_EVENT_NAME: "push" } });
    assert.equal(push.status, 0);
    // A pull request it can't ask about (no repository): unknown, so no conflict, with a warning.
    const unknown = run("merge-conflict", FIXTURE, {
      payload: pr("a".repeat(40), "b".repeat(40)),
      env: { GITHUB_EVENT_NAME: "pull_request" },
      args: ["--fail"],
    });
    assert.equal(unknown.status, 0);
    assert.match(unknown.stdout, /^::warning::Couldn't tell whether #7 conflicts/m);
    const outputs = ACTIONS.actions["merge-conflict"].outputs;
    for (const result of [push, unknown]) {
      assert.deepEqual(Object.keys(result.outputs), Object.keys(outputs));
      assert.deepEqual(validate(result.outputs.conflict, outputs.conflict.schema), []);
    }
    assertGolden("merge-conflict", {
      contract: ACTIONS.contract,
      action: "merge-conflict",
      outputs: { push: push.outputs, unknown: unknown.outputs },
    });
  });
});

describe("ci-kit verify", () => {
  it("golden: the check run it posts on the head; exits 0 on a pass, 1 on a fail", async () => {
    const passed = await verify();
    assert.equal(passed.code, 0, passed.text);
    const [created] = passed.posted;
    const [completed] = passed.patched;
    assert.equal(created.body.head_sha, HEAD);
    // The check run's bodies as GitHub receives them; the summary and text are the log's lines.
    const body = ({ output, ...rest }) => ({ ...rest, output: { title: output.title } });
    assertGolden("verify", { created: body(created.body), completed: body(completed.body) });

    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "Test (api)" ? { ...entry, conclusion: "skipped" } : entry
    );
    const failed = await verify({ jobs });
    assert.equal(failed.code, 1, failed.text);
  });
});

describe("ci-kit release check --json", () => {
  it("exits 1 with a document when a selected check fails, and 2 on a usage error", () => {
    const root = gitRepository({ "package.json": '{"name":"x","version":"1.0.0"}\n' });
    const result = cli(["release", "check", "--root", root, "--only", "version", "--tag", "v2.0.0", "--json"]);
    assert.equal(result.status, 1, result.stdout);
    const document = JSON.parse(result.stdout);
    assertContract("release", document);
    assert.deepEqual(
      [document.command, document.ok, document.results.map((check) => [check.id, check.status])],
      ["check", false, [["version", "fail"]]]
    );
    assert.equal(cli(["release", "check", "--json", "--json"]).status, 2);
  });
});
