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
    writeFileSync(join(root, ".github/ci-kit.json"), '{"version":1}');
    const broken = run("plan", root, {
      payload: pr(base, head),
      env: { GITHUB_EVENT_NAME: "pull_request" },
      args: ["--config-source", "workspace"],
    });
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /::error::ci-kit config: jobs must be an object/);
    // A config without version, which 2.0 refuses (#44): the plan fails, so every job runs.
    writeFileSync(join(root, ".github/ci-kit.json"), '{"jobs":{"t":{"paths":["**"]}}}');
    const legacy = run("plan", root, {
      payload: { before: base, after: head },
      env: { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "develop" },
    });
    assert.equal(legacy.status, 1);
    assert.match(legacy.stdout, /::error::ci-kit config: version is required: .*ci-kit migrate adds it/);
  });

  it("plans and judges from the base's config by default, and with --config-source base (#14, #44)", () => {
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
    const workspace = ["--config-source", "workspace"];

    // With the checkout's config (the workspace opt-out), the pull request plans test-api away and
    // CI result passes.
    const own = run("plan", root, { payload, env, args: workspace });
    assert.equal(own.outputs.mode, "impact");
    assert.equal(JSON.parse(own.outputs.jobs)["test-api"], false);
    assert.equal(
      run("result", root, {
        payload,
        env: { ...env, NEEDS: JSON.stringify(needsFor(own.outputs)) },
        args: workspace,
      }).status,
      0
    );

    // With the base's config, the default since 2.0.0, test-api is planned, and CI result fails
    // until it has run. --config-source base reads the same.
    const explicit = run("plan", root, { payload, env, args: ["--config-source", "base"] });
    assert.equal(explicit.status, 0, explicit.stdout);
    assert.equal(JSON.parse(explicit.outputs.jobs)["test-api"], true);
    const base_ = [];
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

  it("with no config-source, fails closed on a base without a config or with one it can't read (#44)", () => {
    const config = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");
    const env = { GITHUB_EVENT_NAME: "pull_request" };
    // No config on the base: the adoption pull request plans every job, whatever its own config says.
    const adopting = pullRequestCheckout(
      { "docs/guide.md": "# Guide\n", ".github/ci-kit.json": config },
      { notOnBase: [".github/ci-kit.json"] }
    );
    const bootstrap = run("plan", adopting.root, { payload: pr(adopting.base, adopting.head), env });
    assert.equal(bootstrap.status, 0, bootstrap.stdout);
    assert.equal(bootstrap.outputs.mode, "full");
    assert.ok(Object.values(JSON.parse(bootstrap.outputs.jobs)).every(Boolean));
    // A base config that doesn't load (not JSON, or 1.x's without version) fails the plan, so
    // every job runs, and CI result fails: the pull request's own valid config changes nothing.
    const { version, ...legacy } = JSON.parse(config);
    assert.equal(version, 1);
    for (const [text, message] of [
      ["{", /is not valid JSON/],
      [JSON.stringify(legacy), /version is required: .*ci-kit migrate adds it/],
    ]) {
      const checkout = pullRequestCheckout(
        { "docs/guide.md": "# Guide\n", ".github/ci-kit.json": config },
        { onBase: { ".github/ci-kit.json": text } }
      );
      const payload = pr(checkout.base, checkout.head);
      const plan = run("plan", checkout.root, { payload, env });
      assert.equal(plan.status, 1, plan.stdout);
      assert.match(plan.stdout, message);
      assert.equal(plan.outputs.jobs, undefined, "no plan: every job runs");
      const judged = run("result", checkout.root, { payload, env: { ...env, NEEDS: JSON.stringify({}) } });
      assert.equal(judged.status, 1, judged.stdout);
    }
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
    // The fixture is a checkout, not a pull request's clone: the workspace opt-out reads its config.
    const args = ["--config-source", "workspace"];
    assert.equal(run("result", FIXTURE, { payload, env, args }).status, 0);
    const failed = run("result", FIXTURE, {
      payload,
      env: { ...env, NEEDS: JSON.stringify({ ...needs, worker: { result: "failure" } }) },
      args,
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /^FAIL worker: failure/m);
    assert.equal(run("result", FIXTURE, { payload, env: { ...env, NEEDS: "nope" }, args }).status, 1);
    // By default it reads the base's config, and a payload without the base commit fails closed.
    const unknown = run("result", FIXTURE, { payload, env });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stdout, /config-source base needs the pull request's base commit/);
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
