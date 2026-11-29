import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { FIXTURE } from "./helpers.mjs";

/** The needs of a run that followed `outputs`: planned jobs succeeded, the others were skipped. */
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

describe("commands", () => {
  it("plans a pull request from the merge checkout", () => {
    const { root, base, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    // No GITHUB_REPOSITORY: the conflict lookup is skipped, with a warning.
    const result = run("plan", root, { payload: pr(base, head), env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.outputs.mode, "impact");
    assert.deepEqual(JSON.parse(result.outputs.jobs), {
      "test-api": true,
      "test-web": false,
      worker: false,
      migrations: false,
    });
    assert.equal(result.outputs.reason, "affects api");
  });

  it("plans a Markdown-only pull request, and a checkout of the head itself", () => {
    const { root, base, head } = pullRequestCheckout({ "docs/guide.md": "# Guide\n" });
    const merged = run("plan", root, { payload: pr(base, head), env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(merged.outputs.mode, "markdown");
    execFileSync("git", ["checkout", "-q", head], { cwd: root });
    const direct = run("plan", root, { payload: pr(base, head), env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(direct.outputs.mode, "markdown");
  });

  it("plans everything on a push and fails on a broken config", () => {
    const { root, base, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    const push = run("plan", root, {
      payload: { before: base, after: head },
      env: { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "develop" },
    });
    assert.equal(push.outputs.mode, "full");
    writeFileSync(join(root, ".github/ci-kit.json"), "{}");
    const broken = run("plan", root, { payload: pr(base, head), env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /::error::ci-kit config: jobs must be an object/);
  });

  it("plans and judges from the base's config with --config-source base (#14)", () => {
    // The bypass: the pull request changes apps/api, narrows test-api away and marks its own
    // config as having no impact, all in .github/ci-kit.json.
    const raw = JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8"));
    raw.jobs["test-api"] = { paths: ["never/**"] };
    raw.noImpact.push(".github/**");
    const { root, base, head } = pullRequestCheckout({
      "apps/api/a.ts": "a\n",
      ".github/ci-kit.json": JSON.stringify(raw, null, 2),
    });
    const payload = pr(base, head);
    const env = { GITHUB_EVENT_NAME: "pull_request" };
    const base_ = ["--config-source", "base"];

    // With the checkout's config, the pull request plans test-api away and CI result passes.
    const own = run("plan", root, { payload, env });
    assert.equal(own.outputs.mode, "impact");
    assert.equal(JSON.parse(own.outputs.jobs)["test-api"], false);
    assert.equal(
      run("result", root, { payload, env: { ...env, NEEDS: JSON.stringify(needsFor(own.outputs)) } }).status,
      0
    );

    // With the base's config, test-api is planned, and CI result fails until it has run.
    const trusted = run("plan", root, { payload, env, args: base_ });
    assert.equal(trusted.status, 0, trusted.stdout);
    assert.match(
      trusted.stdout,
      new RegExp(`^Config: \\.github/ci-kit\\.json from the base commit ${base.slice(0, 9)} \\(git\\)\\.$`, "m")
    );
    assert.match(
      trusted.stdout,
      /::notice::This pull request changes \.github\/ci-kit\.json\. The plan uses the base's copy/
    );
    assert.equal(JSON.parse(trusted.outputs.jobs)["test-api"], true);
    const skipped = { ...needsFor(trusted.outputs), "test-api": { result: "skipped" } };
    const judged = run("result", root, { payload, env: { ...env, NEEDS: JSON.stringify(skipped) }, args: base_ });
    assert.equal(judged.status, 1);
    assert.match(judged.stdout, /^FAIL test-api: skipped \(required\)$/m);
    const ran = run("result", root, {
      payload,
      env: { ...env, NEEDS: JSON.stringify(needsFor(trusted.outputs)) },
      args: base_,
    });
    assert.equal(ran.status, 0, ran.stdout);
    assert.match(ran.stdout, /^Config: \.github\/ci-kit\.json from the base commit/m);
  });

  it("bootstraps with --config-source base when the base has no config: every job runs and must succeed", () => {
    const config = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");
    const { root, base, head } = pullRequestCheckout(
      { "docs/guide.md": "# Guide\n", ".github/ci-kit.json": config },
      { notOnBase: [".github/ci-kit.json"] }
    );
    const payload = pr(base, head);
    const env = { GITHUB_EVENT_NAME: "pull_request" };
    const args = ["--config-source", "base"];
    const plan = run("plan", root, { payload, env, args });
    assert.equal(plan.status, 0, plan.stdout);
    assert.equal(plan.outputs.mode, "full");
    assert.match(plan.outputs.reason, /^no trusted config: \.github\/ci-kit\.json isn't on the base yet$/);
    assert.ok(Object.values(JSON.parse(plan.outputs.jobs)).every(Boolean));

    const needs = { ...needsFor(plan.outputs), e2e: { result: "success" }, "release-gate": { result: "success" } };
    const passed = run("result", root, { payload, env: { ...env, NEEDS: JSON.stringify(needs) }, args });
    assert.equal(passed.status, 0, passed.stdout);
    assert.match(passed.stdout, /no trusted config yet/);
    // A release job the head's config would let skip outside a release is still required, even on
    // this pull request into `develop`: with no trusted config, nothing says develop isn't a full
    // branch. Adopting ci-kit on the default branch first avoids this (README, Trusted config).
    const skipped = { ...needs, e2e: { result: "skipped" } };
    const failed = run("result", root, { payload, env: { ...env, NEEDS: JSON.stringify(skipped) }, args });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /^FAIL e2e: skipped \(required, no trusted config\)$/m);
  });

  it("fails closed with --config-source base: a malformed base SHA, a broken base config, an unknown source", () => {
    const { root, base, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    const env = { GITHUB_EVENT_NAME: "pull_request", NEEDS: "{}" };
    for (const command of ["plan", "result"]) {
      const bad = run(command, root, { payload: pr("HEAD", head), env, args: ["--config-source", "base"] });
      assert.equal(bad.status, 1);
      assert.match(bad.stdout, /::error::ci-kit: config-source base needs the pull request's base commit/);
      const unknown = run(command, root, { payload: pr(base, head), env, args: ["--config-source", "head"] });
      assert.equal(unknown.status, 1);
      assert.match(unknown.stdout, /::error::ci-kit: config-source must be workspace or base/);
    }
    // A base commit whose config is broken: the head of a pull request that broke it.
    const { root: broken, head: brokenSha } = pullRequestCheckout({ ".github/ci-kit.json": "{" });
    const result = run("plan", broken, { payload: pr(brokenSha, brokenSha), env, args: ["--config-source", "base"] });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /::error::ci-kit config: \.github\/ci-kit\.json at the base commit [0-9a-f]{9} is not valid JSON/
    );
  });

  it("judges a run through NEEDS", () => {
    const needs = {
      changes: {
        result: "success",
        outputs: {
          mode: "markdown",
          reason: "x",
          "test-api": "false",
          "test-web": "false",
          worker: "false",
          migrations: "false",
        },
      },
      build: { result: "skipped" },
      "test-api": { result: "skipped" },
      "test-web": { result: "skipped" },
      worker: { result: "skipped" },
      migrations: { result: "skipped" },
      e2e: { result: "skipped" },
      "release-gate": { result: "skipped" },
    };
    const payload = { pull_request: { number: 7, draft: false, base: { ref: "develop" } } };
    const env = { GITHUB_EVENT_NAME: "pull_request", NEEDS: JSON.stringify(needs) };
    assert.equal(run("result", FIXTURE, { payload, env }).status, 0);
    const failed = run("result", FIXTURE, {
      payload,
      env: { ...env, NEEDS: JSON.stringify({ ...needs, worker: { result: "failure" } }) },
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /^FAIL worker: failure/m);
    assert.equal(run("result", FIXTURE, { payload, env: { ...env, NEEDS: "nope" } }).status, 1);
  });

  it("reports no conflict outside a pull request, and lint findings with annotations", () => {
    const outside = run("merge-conflict", FIXTURE, { payload: {}, env: { GITHUB_EVENT_NAME: "push" } });
    assert.equal(outside.status, 0);
    assert.equal(outside.outputs.conflict, "false");
    const lint = run("lint", FIXTURE, { payload: {} });
    assert.equal(lint.status, 1);
    assert.match(lint.stdout, /::error file=\.github\/ci-kit\.json,title=ci-kit config-job::/);
  });

  it("prints usage for an unknown command", () => {
    assert.equal(run("nope", FIXTURE, { payload: {} }).status, 2);
  });
});
