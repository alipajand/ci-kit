/**
 * Plan evidence end to end (#26): the plan writes `evidence`, and CI result with
 * `--plan-evidence verify` or `recompute` checks it against its own run, config and checkout.
 * Each attack below passes with `off` (the 1.x default) and fails with the check that covers it.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { canonicalJson, digestOf, evidenceOutputs } from "../src/evidence.mjs";
import { pullRequestCheckout, run } from "./cli.mjs";
import { FIXTURE } from "./helpers.mjs";

const FIXTURE_CONFIG = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");

/**
 * A pull request that changes apps/api, checked out as its merge commit, with the run's
 * environment. No pull request number: the merge-conflict lookup (an API call) is skipped.
 */
function scenario(changes = { "apps/api/a.ts": "a\n" }) {
  const { root, base, head } = pullRequestCheckout(changes);
  const merge = readFileSync(join(root, ".git/HEAD"), "utf8").trim(); // detached at the merge
  const payload = { pull_request: { draft: false, base: { ref: "develop", sha: base }, head: { sha: head } } };
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "acme/repo",
    GITHUB_RUN_ID: "1001",
    GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
    GITHUB_WORKFLOW_SHA: merge,
    GITHUB_SHA: merge,
    GITHUB_JOB: "changes",
    GITHUB_RUN_ATTEMPT: "1",
  };
  return { root, base, head, merge, payload, env };
}

/** The needs of a run that followed `outputs`, with the plan's evidence forwarded. */
function needsFor(outputs, override = {}) {
  const jobs = JSON.parse(outputs.jobs);
  const planOutputs = { mode: outputs.mode, reason: outputs.reason, evidence: outputs.evidence };
  const needs = { build: { result: outputs.mode === "markdown" ? "skipped" : "success" } };
  for (const [job, runs] of Object.entries(jobs)) {
    planOutputs[job] = String(runs);
    needs[job] = { result: runs ? "success" : "skipped" };
  }
  needs.e2e = { result: "skipped" };
  needs["release-gate"] = { result: "skipped" };
  return { changes: { result: "success", outputs: planOutputs }, ...needs, ...override };
}

const judge = (s, needs, args = [], env = {}) =>
  run("result", s.root, {
    payload: s.payload,
    env: { ...s.env, ...env, NEEDS: JSON.stringify(needs) },
    args: ["--config-source", "base", ...args],
  });

/**
 * What a hostile plan step can write: outputs that skip `skip` with evidence it made itself, for
 * the right run, commit and config. Self-consistent, so `verify` accepts it.
 */
function forged(outputs, { mode = outputs.mode, skip = [] } = {}) {
  const jobs = Object.fromEntries(
    Object.entries(JSON.parse(outputs.jobs)).map(([job, runs]) => [job, runs && !skip.includes(job)])
  );
  const evidence = JSON.parse(outputs.evidence);
  const fake = { ...evidence, mode, jobs };
  return {
    mode,
    reason: "forged",
    jobs: JSON.stringify(jobs),
    evidence: evidenceOutputs(fake).evidence,
  };
}

describe("plan evidence", () => {
  it("passes an honest run with verify and recompute, and prints the evidence digest", () => {
    const s = scenario();
    const plan = run("plan", s.root, { payload: s.payload, env: s.env, args: ["--config-source", "base"] });
    assert.equal(plan.status, 0, plan.stdout);
    assert.match(plan.outputs["evidence-digest"], /^sha256:[0-9a-f]{64}$/);
    assert.equal(digestOf(plan.outputs.evidence), plan.outputs["evidence-digest"]);
    const evidence = JSON.parse(plan.outputs.evidence);
    assert.equal(evidence.checkout, s.merge);
    assert.deepEqual(evidence.pullRequest, { number: null, baseSha: s.base, headSha: s.head });
    assert.equal(evidence.config.digest, digestOf(FIXTURE_CONFIG));
    assert.equal(evidence.changes.count, 1);
    for (const mode of ["verify", "recompute"]) {
      const judged = judge(s, needsFor(plan.outputs), ["--plan-evidence", mode]);
      assert.equal(judged.status, 0, judged.stdout);
      assert.match(judged.stdout, new RegExp(`^Evidence: ${plan.outputs["evidence-digest"]} \\(${mode}\\)\\.$`, "m"));
    }
    assert.match(
      judge(s, needsFor(plan.outputs), ["--plan-evidence", "recompute"]).stdout,
      /^Recomputed: impact; the plan covers it\.$/m
    );
  });

  it("fails a mixed-source plan: made from the head's config, judged with the base's", () => {
    const raw = JSON.parse(FIXTURE_CONFIG);
    raw.jobs["test-api"] = { paths: ["never/**"] };
    raw.noImpact.push(".github/**");
    const s = scenario({ "apps/api/a.ts": "a\n", ".github/ci-kit.json": JSON.stringify(raw) });
    // The plan step opts out (workspace) while the judge reads the base: lint's config-source.
    const mixed = run("plan", s.root, { payload: s.payload, env: s.env, args: ["--config-source", "workspace"] });
    assert.equal(JSON.parse(mixed.outputs.jobs)["test-api"], false, "the head's config skips test-api");
    assert.equal(judge(s, needsFor(mixed.outputs)).status, 0, "off: the known limitation");
    const judged = judge(s, needsFor(mixed.outputs), ["--plan-evidence", "verify"]);
    assert.equal(judged.status, 1);
    assert.match(judged.stdout, /Plan: unusable \(.*config\.origin is "workspace", not "base".*config\.digest/);
    assert.match(judged.stdout, /^FAIL test-api: skipped \(required\)$/m);
  });

  it("fails a stale plan from another run, and a plan of another commit", () => {
    const s = scenario();
    const args = ["--config-source", "base"];
    const stale = run("plan", s.root, { payload: s.payload, env: { ...s.env, GITHUB_RUN_ID: "999" }, args });
    const judged = judge(s, needsFor(stale.outputs), ["--plan-evidence", "verify"]);
    assert.equal(judged.status, 1);
    assert.match(judged.stdout, /run\.runId is "999", not "1001"/);
    // All jobs ran: an unusable plan is judged as if every job had to run, and they did.
    const allRan = needsFor(stale.outputs, { "test-web": { result: "success" }, worker: { result: "success" } });
    allRan.migrations = { result: "success" };
    assert.equal(judge(s, allRan, ["--plan-evidence", "verify"]).status, 0);

    const other = run("plan", s.root, { payload: s.payload, env: { ...s.env, GITHUB_SHA: s.base }, args });
    const wrong = judge(s, needsFor(other.outputs), ["--plan-evidence", "verify"]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stdout, /run\.sha is "[0-9a-f]{40}", not "[0-9a-f]{40}"/);
  });

  it("fails a plan without evidence or with malformed evidence, and an unknown plan-evidence", () => {
    const s = scenario();
    const plan = run("plan", s.root, { payload: s.payload, env: s.env, args: ["--config-source", "base"] });
    const without = needsFor(plan.outputs);
    delete without.changes.outputs.evidence;
    const missing = judge(s, without, ["--plan-evidence", "verify"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /Plan: unusable \(no evidence output/);
    const garbage = needsFor(plan.outputs);
    garbage.changes.outputs.evidence = '{"v":1}';
    assert.match(judge(s, garbage, ["--plan-evidence", "verify"]).stdout, /Plan: unusable \(the evidence is missing/);
    // An option given without a value is an error, not its default (`off`).
    const bare = judge(s, needsFor(plan.outputs), ["--plan-evidence"]);
    assert.equal(bare.status, 1);
    assert.match(bare.stdout, /::error::ci-kit: --plan-evidence needs a value/);
    const bad = judge(s, needsFor(plan.outputs), ["--plan-evidence", "trust-me"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /::error::ci-kit: plan-evidence must be off, verify, recompute/);
  });

  it("limitation: verify accepts self-consistent forged evidence; recompute fails it", () => {
    const s = scenario();
    const plan = run("plan", s.root, { payload: s.payload, env: s.env, args: ["--config-source", "base"] });
    const fake = forged(plan.outputs, { skip: ["test-api"] });
    const needs = needsFor({ ...plan.outputs, ...fake });
    assert.equal(judge(s, needs, ["--plan-evidence", "verify"]).status, 0, "consistency isn't authenticity");
    const judged = judge(s, needs, ["--plan-evidence", "recompute"]);
    assert.equal(judged.status, 1);
    assert.match(judged.stdout, /the plan skips test-api, which the judge's own plan \(impact\) runs/);
    assert.match(judged.stdout, /^FAIL test-api: skipped \(required\)$/m);
  });

  it("recompute fails a forged Markdown-only plan that skipped the always-run jobs", () => {
    const s = scenario({ "apps/web/a.tsx": "a\n" });
    const plan = run("plan", s.root, { payload: s.payload, env: s.env, args: ["--config-source", "base"] });
    const fake = forged(plan.outputs, { mode: "markdown", skip: ["test-web"] });
    const needs = needsFor({ ...plan.outputs, ...fake });
    assert.equal(judge(s, needs).status, 0, "off: the known limitation");
    const judged = judge(s, needs, ["--plan-evidence", "recompute"]);
    assert.equal(judged.status, 1);
    assert.match(judged.stdout, /the plan is Markdown-only, the judge's own plan is impact/);
    assert.match(judged.stdout, /^FAIL build: skipped \(required\)$/m);
  });

  it("recompute fails closed when the judge's checkout can't replan or isn't the plan's", () => {
    const s = scenario();
    // The checkout's config on both steps, so a copy without git history can still read it.
    const workspace = ["--config-source", "workspace"];
    const plan = run("plan", s.root, { payload: s.payload, env: s.env, args: workspace });
    const needs = needsFor(plan.outputs);
    const judgeIn = (root) =>
      run("result", root, {
        payload: s.payload,
        env: { ...s.env, NEEDS: JSON.stringify(needs) },
        args: [...workspace, "--plan-evidence", "recompute"],
      });
    assert.equal(judgeIn(s.root).status, 0);

    // No git history (a shallow or sparse checkout): no comparison, so no vouching for the plan.
    const bare = mkdtempSync(join(tmpdir(), "ci-kit-bare-"));
    cpSync(FIXTURE, bare, { recursive: true });
    const noHistory = judgeIn(bare);
    assert.equal(noHistory.status, 1);
    assert.match(noHistory.stdout, /its checkout has no comparison base \(fetch-depth: 2 or more\)/);
    assert.match(noHistory.stdout, /^FAIL test-web: skipped \(required\)$/m);

    // The judge checked out the pull request's head, the plan its merge commit.
    const headCopy = mkdtempSync(join(tmpdir(), "ci-kit-head-"));
    cpSync(s.root, headCopy, { recursive: true });
    execFileSync("git", ["checkout", "-q", s.head], { cwd: headCopy });
    assert.match(judgeIn(headCopy).stdout, new RegExp(`the judge's checkout is ${s.head}, the plan's is ${s.merge}`));

    // A manifest the judge can't read: the replan throws, and the plan is unusable.
    const broken = mkdtempSync(join(tmpdir(), "ci-kit-broken-"));
    cpSync(s.root, broken, { recursive: true });
    writeFileSync(join(broken, "apps/api/package.json"), "{");
    const thrown = judgeIn(broken);
    assert.equal(thrown.status, 1);
    assert.match(thrown.stdout, /the judge couldn't recompute the plan \(/);
  });

  it("verifies a push: the evidence names no pull request", () => {
    const s = scenario();
    const payload = { before: s.base, after: s.merge };
    const env = { ...s.env, GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "develop" };
    const plan = run("plan", s.root, { payload, env });
    assert.equal(JSON.parse(plan.outputs.evidence).pullRequest, null);
    const needs = needsFor(plan.outputs);
    for (const job of ["test-api", "test-web", "worker", "migrations"]) {
      needs[job] = { result: "success" };
    }
    const judged = run("result", s.root, {
      payload,
      env: { ...env, NEEDS: JSON.stringify(needs) },
      args: ["--plan-evidence", "recompute"],
    });
    assert.equal(judged.status, 0, judged.stdout);
    assert.equal(canonicalJson(JSON.parse(plan.outputs.evidence)), plan.outputs.evidence);
  });
});
