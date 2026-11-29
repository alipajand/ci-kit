import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { FIXTURE } from "./helpers.mjs";

describe("commands", () => {
  it("plans a pull request from the merge checkout", () => {
    const { root, base, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    // No GITHUB_REPOSITORY: the conflict and re-merge lookups are skipped, with a warning.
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
