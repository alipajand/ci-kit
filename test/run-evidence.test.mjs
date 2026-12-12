/**
 * Run evidence, `ci-kit.evidence/v1` (#26): CI result with `--run-evidence write` records its verdict
 * as canonical JSON, and `ci-kit verify-evidence` (or `ci-kit verify <file>`) checks it offline.
 * Forgery, replay and integrity cases are in test/adversarial/forged-run-evidence.test.mjs; the
 * determinism property is in test/run-evidence-properties.test.js.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { digestOf, evidenceOutputs } from "../src/evidence.mjs";
import {
  EVIDENCE_CONTRACT,
  baseOf,
  buildRunEvidence,
  configBindingProblems,
  gitBlobId,
  runOf,
  sealEvidence,
  verifyRunEvidence,
} from "../src/run-evidence.mjs";
import { pullRequestCheckout, run } from "./cli.mjs";
import { ROOT, assertContract, assertGolden } from "./cli-helpers.mjs";
import { FIXTURE } from "./helpers.mjs";
import { SYSTEM_ENV } from "./platform.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

const FIXTURE_CONFIG = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");
const WORKFLOW = "name: ci\non: pull_request\njobs: {}\n";
const CLI = join(ROOT, "bin/ci-kit.mjs");

/** A pull request that changes apps/api, as its merge commit, with the workflow file on the base. */
export function scenario(changes = { "apps/api/a.ts": "a\n" }) {
  const { root, base, head } = pullRequestCheckout(changes, {
    onBase: { ".github/workflows/ci.yml": WORKFLOW, ".github/workflows/dir.yml/x": "x\n" },
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const merge = git("rev-parse", "HEAD");
  // No pull request number: the plan's merge-conflict lookup (an API call) is skipped.
  const payload = { pull_request: { draft: false, base: { ref: "develop", sha: base }, head: { sha: head } } };
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "acme/repo",
    GITHUB_REPOSITORY_ID: "123456",
    GITHUB_RUN_ID: "1001",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
    GITHUB_WORKFLOW_SHA: merge,
    GITHUB_SHA: merge,
    GITHUB_JOB: "changes",
  };
  return { root, base, head, merge, payload, env, blob: git("rev-parse", `${merge}:.github/workflows/ci.yml`) };
}

/** The needs of a run that followed `outputs`, the plan's evidence forwarded unless `evidence` is false. */
export function needsFor(outputs, { evidence = true, override = {} } = {}) {
  const jobs = JSON.parse(outputs.jobs);
  const planOutputs = { mode: outputs.mode, reason: outputs.reason };
  if (evidence) planOutputs.evidence = outputs.evidence;
  const needs = { build: { result: outputs.mode === "markdown" ? "skipped" : "success" } };
  for (const [job, runs] of Object.entries(jobs)) {
    planOutputs[job] = String(runs);
    needs[job] = { result: runs ? "success" : "skipped" };
  }
  needs.e2e = { result: "skipped" };
  needs["release-gate"] = { result: "skipped" };
  return { changes: { result: "success", outputs: planOutputs }, ...needs, ...override };
}

/** CI result with evidence written to a fresh file; returns the run and the file's path. */
export function judge(s, needs, { args = [], env = {}, path } = {}) {
  const file = path ?? join(mkdtempSync(join(tmpdir(), "ci-kit-evidence-")), "evidence.json");
  const judged = run("result", s.root, {
    payload: s.payload,
    env: { ...s.env, GITHUB_JOB: "result", ...env, NEEDS: JSON.stringify(needs) },
    args: ["--config-source", "base", "--run-evidence", "write", "--run-evidence-path", file, ...args],
  });
  return { ...judged, file };
}

/** `ci-kit <args>` from the repository root. */
export const cli = (args) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...SYSTEM_ENV } });

const planOf = (s, env = {}) =>
  run("plan", s.root, { payload: s.payload, env: { ...s.env, ...env }, args: ["--config-source", "base"] });

describe("run evidence: CI result --run-evidence write", () => {
  it("writes canonical evidence of a passing run, as a file and outputs, that verify-evidence accepts", () => {
    const s = scenario();
    const plan = planOf(s);
    assert.equal(plan.status, 0, plan.stdout);
    const judged = judge(s, needsFor(plan.outputs));
    assert.equal(judged.status, 0, judged.stdout);
    const text = readFileSync(judged.file, "utf8");
    assert.equal(text, `${judged.outputs["run-evidence"]}\n`, "the file is the output and one line feed");
    assert.equal(judged.outputs["run-evidence-path"], judged.file);
    const document = JSON.parse(judged.outputs["run-evidence"]);
    assert.equal(judged.outputs["run-evidence-digest"], document.digest);
    assert.match(judged.stdout, new RegExp(`^Evidence: ${document.digest} \\(.*\\)\\.$`, "m"));
    assert.deepEqual(validate(document, loadSchema("ci-kit.evidence.v1.json")), []);
    assert.equal(document.contract, EVIDENCE_CONTRACT);
    assert.deepEqual(document.repository, { name: "acme/repo", id: 123456 });
    assert.deepEqual(document.run, { id: 1001, attempt: 1, job: "result" });
    assert.equal(document.event, "pull_request");
    assert.equal(document.commit, s.merge);
    assert.deepEqual(document.base, { ref: "develop", sha: s.base });
    assert.deepEqual(document.pullRequest, { number: null, head: s.head });
    assert.deepEqual(document.workflow, {
      path: ".github/workflows/ci.yml",
      ref: s.env.GITHUB_WORKFLOW_REF,
      commit: s.merge,
      blob: s.blob,
    });
    assert.equal(gitBlobId(WORKFLOW, s.merge), s.blob, "the blob id is git's");
    assert.deepEqual(document.config, {
      source: "base",
      path: ".github/ci-kit.json",
      commit: s.base,
      digest: digestOf(FIXTURE_CONFIG),
    });
    assert.equal(document.plan.configDigest, document.config.digest, "the plan used the judge's config");
    assert.equal(document.plan.evidenceDigest, plan.outputs["evidence-digest"]);
    assert.equal(document.plan.usable, true);
    assert.deepEqual(document.plan.problems, []);
    assert.equal(document.plan.mode, "impact");
    assert.equal(document.plan.jobs["test-api"], true);
    assert.equal(document.results["test-api"], "success");
    assert.equal(document.verdict, "pass");

    for (const command of ["verify-evidence", "verify"]) {
      const checked = cli([command, judged.file, "--repo", "acme/repo", "--sha", s.merge]);
      assert.equal(checked.status, 0, checked.stdout + checked.stderr);
      assert.match(
        checked.stdout,
        /^ok: acme\/repo [0-9a-f]{40} run 1001 attempt 1, verdict pass .*not authenticated/m
      );
    }
    const every = cli([
      "verify-evidence",
      judged.file,
      "--repo",
      "ACME/Repo",
      "--sha",
      s.merge,
      "--repo-id",
      "123456",
      "--base",
      s.base,
      "--event",
      "pull_request",
      "--workflow",
      ".github/workflows/ci.yml",
      "--workflow-blob",
      s.blob,
      "--config-digest",
      digestOf(FIXTURE_CONFIG),
      "--run-id",
      "1001",
      "--attempt",
      "1",
      "--head-sha",
      s.head,
      "--json",
    ]);
    assert.equal(every.status, 0, every.stdout);
    const report = JSON.parse(every.stdout);
    assertContract("verify-evidence", report);
    assert.deepEqual(report, {
      version: "ci-kit.verify-evidence/v1",
      ok: true,
      evidence: {
        digest: document.digest,
        repository: "acme/repo",
        commit: s.merge,
        run: { id: 1001, attempt: 1 },
        verdict: "pass",
      },
      problems: [],
    });
  });

  it("keeps --json stdout to the verdict document outside Actions (no GITHUB_OUTPUT)", () => {
    const s = scenario();
    const file = join(mkdtempSync(join(tmpdir(), "ci-kit-evidence-")), "evidence.json");
    const judged = run("result", s.root, {
      payload: s.payload,
      env: { ...s.env, GITHUB_OUTPUT: "", NEEDS: JSON.stringify(needsFor(planOf(s).outputs)) },
      args: ["--config-source", "base", "--run-evidence", "write", "--run-evidence-path", file, "--json"],
    });
    assert.equal(judged.status, 0, judged.stdout);
    const document = JSON.parse(judged.stdout);
    assert.equal(document.version, "ci-kit.result/v1");
    assert.ok(document.lines.some((line) => line.startsWith("Evidence: sha256:")));
    assert.ok(existsSync(file));
    // Without --json, outside Actions, the outputs are printed as before.
    const text = run("result", s.root, {
      payload: s.payload,
      env: { ...s.env, GITHUB_OUTPUT: "", NEEDS: JSON.stringify(needsFor(planOf(s).outputs)) },
      args: ["--config-source", "base", "--run-evidence", "write", "--run-evidence-path", file],
    });
    assert.match(text.stdout, /run-evidence-digest/);
  });

  it("writes the same bytes for the same run, whatever the file", () => {
    const s = scenario();
    const needs = needsFor(planOf(s).outputs);
    const first = judge(s, needs);
    const second = judge(s, needs);
    assert.notEqual(first.file, second.file);
    assert.equal(readFileSync(first.file, "utf8"), readFileSync(second.file, "utf8"));
  });

  it("records a failed verdict, which verify-evidence rejects", () => {
    const s = scenario();
    const needs = needsFor(planOf(s).outputs, { override: { "test-api": { result: "failure" } } });
    const judged = judge(s, needs);
    assert.equal(judged.status, 1);
    const document = JSON.parse(judged.outputs["run-evidence"]);
    assert.equal(document.verdict, "fail");
    assert.equal(document.results["test-api"], "failure");
    const checked = cli(["verify-evidence", judged.file, "--repo", "acme/repo", "--sha", s.merge, "--json"]);
    assert.equal(checked.status, 1);
    assert.deepEqual(JSON.parse(checked.stdout).problems, [{ check: "verdict", message: "the run's verdict is fail" }]);
  });

  it("binds the verdict to the plan's config digest: another config, or none, makes the plan unusable", () => {
    // The pull request narrows test-api in its own config; the plan reads it (workspace), the judge the base's.
    const raw = JSON.parse(FIXTURE_CONFIG);
    raw.jobs["test-api"] = { paths: ["never/**"] };
    raw.noImpact.push(".github/**");
    const s = scenario({ "apps/api/a.ts": "a\n", ".github/ci-kit.json": JSON.stringify(raw) });
    const mixed = run("plan", s.root, { payload: s.payload, env: s.env, args: ["--config-source", "workspace"] });
    assert.equal(JSON.parse(mixed.outputs.jobs)["test-api"], false);
    // Without run-evidence write (and plan-evidence off) the judge accepts it: the 1.x limitation.
    const plain = run("result", s.root, {
      payload: s.payload,
      env: { ...s.env, NEEDS: JSON.stringify(needsFor(mixed.outputs)) },
      args: ["--config-source", "base"],
    });
    assert.equal(plain.status, 0, plain.stdout);

    const judged = judge(s, needsFor(mixed.outputs));
    assert.equal(judged.status, 1, judged.stdout);
    assert.match(judged.stdout, /Plan: unusable \(the plan used the config sha256:[0-9a-f]{64}, the judge sha256:/);
    assert.match(judged.stdout, /^FAIL test-api: skipped \(required\)$/m);
    const document = JSON.parse(judged.outputs["run-evidence"]);
    assert.equal(document.plan.usable, false);
    assert.notEqual(document.plan.configDigest, document.config.digest);
    assert.equal(document.verdict, "fail");

    const absent = judge(s, needsFor(mixed.outputs, { evidence: false }));
    assert.equal(absent.status, 1);
    assert.match(
      absent.stdout,
      /run-evidence: write needs the plan's config digest, from its evidence output \(no evidence output/
    );
    assert.equal(JSON.parse(absent.outputs["run-evidence"]).plan.configDigest, "");

    // Every planned job ran: the unusable plan is judged as if every job had to, and they did.
    const allRan = needsFor(mixed.outputs, {
      override: {
        "test-api": { result: "success" },
        "test-web": { result: "success" },
        worker: { result: "success" },
        migrations: { result: "success" },
      },
    });
    const covered = judge(s, allRan);
    assert.equal(covered.status, 0, covered.stdout);
    assert.equal(cli(["verify-evidence", covered.file, "--repo", "acme/repo", "--sha", s.merge]).status, 0);
  });

  it("with plan-evidence verify, the same binding is the evidence check's config digest", () => {
    const s = scenario();
    const plan = planOf(s);
    const judged = judge(s, needsFor(plan.outputs), { args: ["--plan-evidence", "verify"] });
    assert.equal(judged.status, 0, judged.stdout);
    assert.equal(JSON.parse(judged.outputs["run-evidence"]).plan.usable, true);
    const evidence = JSON.parse(plan.outputs.evidence);
    const other = { ...evidence, config: { ...evidence.config, digest: digestOf("{}") } };
    const needs = needsFor({ ...plan.outputs, evidence: evidenceOutputs(other).evidence });
    const swapped = judge(s, needs, { args: ["--plan-evidence", "verify"] });
    assert.equal(swapped.status, 1);
    assert.match(swapped.stdout, /config\.digest is "sha256:/);
    const document = JSON.parse(swapped.outputs["run-evidence"]);
    assert.equal(document.plan.usable, false);
    assert.equal(document.plan.configDigest, digestOf("{}"));
  });

  it("fails, writing nothing, when the run can't be named or its workflow read", () => {
    const s = scenario();
    const needs = needsFor(planOf(s).outputs);
    const unnamed = judge(s, needs, { env: { GITHUB_REPOSITORY_ID: "" } });
    assert.equal(unnamed.status, 1);
    assert.match(unnamed.stdout, /^FAIL evidence: the run doesn't name GITHUB_REPOSITORY_ID; none was written\.$/m);
    assert.equal(unnamed.outputs["run-evidence"], undefined);
    assert.equal(existsSync(unnamed.file), false);

    const elsewhere = judge(s, needs, { env: { GITHUB_WORKFLOW_REF: "other/repo/.github/workflows/ci.yml@x" } });
    assert.equal(elsewhere.status, 1);
    assert.match(elsewhere.stdout, /FAIL evidence: the run doesn't name its workflow file/);

    const missing = judge(s, needs, { env: { GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/gone.yml@x" } });
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /FAIL evidence: \.github\/workflows\/gone\.yml isn't at [0-9a-f]{9}/);

    const unread = judge(s, needs, { env: { GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/dir.yml@x" } });
    assert.equal(unread.status, 1);
    assert.match(unread.stdout, /FAIL evidence: the workflow file can't be read \(.*isn't a file/);
  });

  it("refuses a symbolic link at the evidence path", { skip: process.platform === "win32" }, () => {
    const s = scenario();
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-evidence-"));
    writeFileSync(join(dir, "target"), "keep\n");
    symlinkSync(join(dir, "target"), join(dir, "evidence.json"));
    const judged = judge(s, needsFor(planOf(s).outputs), { path: join(dir, "evidence.json") });
    assert.equal(judged.status, 1);
    assert.match(judged.stdout, /FAIL evidence: the evidence file can't be written \(ELOOP\)/);
    assert.equal(readFileSync(join(dir, "target"), "utf8"), "keep\n");
  });

  it("writes to RUNNER_TEMP by default, and rejects an unknown evidence value", () => {
    const s = scenario();
    const temp = mkdtempSync(join(tmpdir(), "ci-kit-runner-temp-"));
    const needs = needsFor(planOf(s).outputs);
    const judged = run("result", s.root, {
      payload: s.payload,
      env: { ...s.env, RUNNER_TEMP: temp, NEEDS: JSON.stringify(needs) },
      args: ["--config-source", "base", "--run-evidence", "write"],
    });
    assert.equal(judged.status, 0, judged.stdout);
    assert.equal(judged.outputs["run-evidence-path"], join(temp, "ci-kit-evidence.json"));
    assert.ok(existsSync(join(temp, "ci-kit-evidence.json")));
    const relative = judge(s, needs, { path: "relative-evidence.json" });
    assert.equal(relative.outputs["run-evidence-path"], join(s.root, "relative-evidence.json"));

    const bad = run("result", s.root, {
      payload: s.payload,
      env: { ...s.env, NEEDS: JSON.stringify(needs) },
      args: ["--run-evidence", "sign"],
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /^::error::ci-kit: run-evidence must be off or write$/m);
  });
});

describe("run evidence: the builder", () => {
  it("names the base of each event, and an all-zero push base as none", () => {
    const sha = "a".repeat(40);
    assert.deepEqual(baseOf({ event: "push", baseRef: "main", before: sha }, {}), { ref: "main", sha });
    assert.deepEqual(baseOf({ event: "push", baseRef: "main", before: "0".repeat(40) }, {}), { ref: "main", sha: "" });
    assert.deepEqual(
      baseOf(
        { event: "merge_group", baseRef: "gh-readonly-queue/x", mergeGroup: { baseSha: sha, baseRef: "main" } },
        {}
      ),
      { ref: "main", sha }
    );
    assert.deepEqual(baseOf({ event: "workflow_dispatch", baseRef: "main" }, {}), { ref: "main", sha: "" });
  });

  it("names every missing run value", () => {
    assert.deepEqual(runOf({}), {
      problem:
        "the run doesn't name GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_JOB, GITHUB_SHA, GITHUB_WORKFLOW_SHA",
    });
    assert.match(runOf({ GITHUB_RUN_ID: "1.5" }).problem, /GITHUB_RUN_ID/);
  });

  it("asks nothing of a plan job that didn't succeed", () => {
    const config = { planJob: "changes" };
    assert.deepEqual(configBindingProblems({ changes: { result: "failure" } }, config, { digest: "x" }), []);
    assert.deepEqual(configBindingProblems({}, config, { digest: "x" }), []);
  });

  it("records a bootstrap verdict with no plan, which verify-evidence accepts", () => {
    const merge = "b".repeat(40);
    const body = buildRunEvidence({
      identity: { repository: { name: "acme/repo", id: 5 }, run: { id: 9, attempt: 2, job: "result" }, commit: merge },
      context: { event: "push", baseRef: "main", before: "c".repeat(40) },
      payload: {},
      env: {},
      workflow: {
        path: ".github/workflows/ci.yml",
        ref: "acme/repo/.github/workflows/ci.yml@refs/heads/main",
        commit: merge,
        blob: "d".repeat(40),
      },
      source: { origin: "bootstrap", path: ".github/ci-kit.json", sha: "", digest: "" },
      config: null,
      needs: { build: { result: "success" }, odd: {} },
      verdict: { ok: true },
    });
    assert.equal(body.plan, null);
    assert.deepEqual(body.results, { build: "success", odd: "missing" });
    assert.deepEqual(body.producer, { action: "", ref: "" });
    const { text } = sealEvidence(body);
    const verdict = verifyRunEvidence(Buffer.from(text), { repository: "acme/repo", sha: merge });
    assert.deepEqual(
      verdict.problems.map((problem) => problem.check),
      ["verdict"],
      "a passing verdict can't hold a missing result"
    );
    const clean = sealEvidence({ ...body, results: { build: "success" } });
    assert.equal(verifyRunEvidence(Buffer.from(clean.text), { repository: "acme/repo", sha: merge }).ok, true);
  });
});

describe("ci-kit verify-evidence: arguments", () => {
  it("is a usage error without a file, --repo or --sha, or with a malformed expectation (exit 2)", () => {
    const sha = "a".repeat(40);
    for (const [args, message] of [
      [["--repo", "a/b", "--sha", sha], /name the evidence file first/],
      [["f.json", "--sha", sha], /--repo is required/],
      [["f.json", "--repo", "a/b"], /--sha is required/],
      [["f.json", "--repo", "a", "--sha", sha], /--repo doesn't look like owner\/name/],
      [["f.json", "--repo", "a/b", "--sha", "HEAD"], /--sha doesn't look like a sha/],
      [["f.json", "--repo", "a/b", "--sha", sha, "--config-digest", "abc"], /--config-digest doesn't look/],
      [["f.json", "g.json", "--repo", "a/b", "--sha", sha], /unknown argument "g\.json"/],
    ]) {
      const result = cli(["verify-evidence", ...args]);
      assert.equal(result.status, 2, args.join(" "));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.match(result.stderr, /usage: ci-kit verify-evidence <evidence\.json>/);
    }
  });

  it("golden: the --json report of evidence checked against the wrong run and repository (exit 1)", () => {
    const commit = "1".repeat(40);
    const body = buildRunEvidence({
      identity: { repository: { name: "acme/repo", id: 42 }, run: { id: 1001, attempt: 2, job: "result" }, commit },
      context: { event: "push", baseRef: "main", before: "2".repeat(40) },
      payload: {},
      env: {},
      workflow: {
        path: ".github/workflows/ci.yml",
        ref: "acme/repo/.github/workflows/ci.yml@refs/heads/main",
        commit,
        blob: "3".repeat(40),
      },
      source: { origin: "workspace", path: ".github/ci-kit.json", sha: "", digest: `sha256:${"4".repeat(64)}` },
      config: { planJob: "changes", jobs: { test: {} } },
      needs: {
        changes: { result: "success", outputs: { mode: "full", reason: "push", test: "true" } },
        test: { result: "success" },
      },
      verdict: { ok: true, plan: { usable: true, problems: [] } },
    });
    // Pinned, so the golden doesn't move with the release; the plan's digest as its evidence would report it.
    const { text } = sealEvidence({
      ...body,
      ciKit: "1.7.0",
      plan: { ...body.plan, configDigest: `sha256:${"4".repeat(64)}`, evidenceDigest: `sha256:${"5".repeat(64)}` },
    });
    const file = join(mkdtempSync(join(tmpdir(), "ci-kit-evidence-")), "evidence.json");
    writeFileSync(file, `${text}\n`);
    const ok = cli(["verify-evidence", file, "--repo", "acme/repo", "--sha", commit]);
    assert.equal(ok.status, 0, ok.stdout);
    const result = cli([
      "verify-evidence",
      file,
      "--repo",
      "acme/other",
      "--sha",
      commit,
      "--run-id",
      "1002",
      "--json",
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assertContract("verify-evidence", report);
    assertGolden("verify-evidence", report);
    const lines = cli(["verify-evidence", file, "--repo", "acme/other", "--sha", commit, "--run-id", "1002"]);
    assert.equal(lines.status, 1);
    assert.equal(
      lines.stdout,
      'FAIL repository: the repository is "acme/repo", not "acme/other"\nFAIL run: the run id is 1001, not 1002\n'
    );
  });

  it("exits 4 when the file can't be read, with a document under --json", () => {
    const result = cli([
      "verify-evidence",
      join(tmpdir(), "no-such-evidence.json"),
      "--repo",
      "a/b",
      "--sha",
      "a".repeat(40),
      "--json",
    ]);
    assert.equal(result.status, 4);
    const report = JSON.parse(result.stdout);
    assertContract("verify-evidence", report);
    assert.deepEqual(report.evidence, null);
    assert.equal(report.problems[0].check, "read");
    assert.match(report.problems[0].message, /ENOENT/);
  });

  it("leaves ci-kit verify with options only to the protected verifier", () => {
    // No workflow_run event: the protected verifier, not the evidence check, answers.
    const result = cli(["verify", "--run-id", "1"]);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr + result.stdout, /verify-evidence/);
  });
});
