/**
 * Threat: the workspace graph comes from the pull request's own manifests. Renaming a workspace,
 * removing its name, deleting it, dropping a dependency edge, or adding a manifest inside another
 * workspace could take the change away from the jobs that select it by name.
 * Defence: on a pull request the plan reads the base commit's graph too (git, at the comparison
 * base). In each graph a changed file belongs to its longest-matching workspace, and the plan
 * uses the owners and dependents from both. A manifest that doesn't parse, or a base commit the
 * clone doesn't hold, fails the plan, so every job runs.
 * Limitation: a workspace the base doesn't have yet is placed by the pull request's manifest
 * alone. It's new, so nothing on the base selects it by name.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { FIXTURE } from "./helpers.mjs";

const ENV = { GITHUB_EVENT_NAME: "pull_request" };

function planOf(changes, options) {
  const { root, base, head } = pullRequestCheckout(changes, options);
  const result = run("plan", root, { payload: pr(base, head), env: ENV });
  return { ...result, jobs: result.outputs.jobs ? JSON.parse(result.outputs.jobs) : null };
}

const readConfig = () => readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");

const API_CHANGE = { "apps/api/src/handler.ts": "export const handler = 1;\n" };

describe("workspace graph on a pull request", () => {
  it("plans an honest change by its owner alone", () => {
    const plan = planOf(API_CHANGE);
    assert.equal(plan.outputs.mode, "impact");
    assert.deepEqual(plan.jobs, { "test-api": true, "test-web": false, worker: false, migrations: false });
  });

  it("still runs test-api when the pull request renames the api workspace", () => {
    const plan = planOf({ ...API_CHANGE, "apps/api/package.json": '{"name":"api-renamed"}\n' });
    assert.equal(plan.status, 0, plan.stdout);
    assert.equal(plan.jobs["test-api"], true, "the base's graph still calls apps/api `api`");
    assert.match(plan.outputs.reason, /affects .*\bapi\b/);
  });

  it("still runs test-api when the pull request removes the workspace's name or the workspace", () => {
    assert.equal(planOf({ ...API_CHANGE, "apps/api/package.json": "{}\n" }).jobs["test-api"], true);
    const deleted = planOf({ "apps/api": null });
    assert.equal(deleted.jobs["test-api"], true, "deleting the workspace affects it");
  });

  it("still runs a dependent's job when the pull request drops the dependency edge", () => {
    const plan = planOf({
      "packages/shared/index.ts": "export const shared = 2;\n",
      "apps/api/package.json": '{"name":"api"}\n',
      "packages/ui/package.json": '{"name":"@acme/ui"}\n',
    });
    assert.equal(plan.jobs["test-api"], true, "api depends on @acme/shared on the base");
    assert.equal(plan.jobs["test-web"], true, "web depends on @acme/ui, which depends on @acme/shared, on the base");
  });

  it("still runs test-api when the pull request adds a manifest inside the api workspace", () => {
    const config = JSON.stringify({
      ...JSON.parse(readConfig()),
      workspaces: ["apps/*", "packages/*", "apps/api/plugins/*"],
    });
    const plan = planOf(
      { "apps/api/plugins/auth/package.json": '{"name":"decoy"}\n', "apps/api/plugins/auth/index.ts": "x = 2;\n" },
      { onBase: { ".github/ci-kit.json": config, "apps/api/plugins/auth/index.ts": "x = 1;\n" } }
    );
    assert.equal(plan.status, 0, plan.stdout);
    assert.equal(plan.jobs["test-api"], true, "on the base, apps/api/plugins/auth is part of api");
  });

  it("fails the plan, so every job runs, when a manifest in the pull request doesn't parse", () => {
    const plan = planOf({ ...API_CHANGE, "apps/api/package.json": "{" });
    assert.equal(plan.status, 1);
    assert.match(plan.stdout, /::error::/);
  });

  it("adds a workspace's own jobs when the pull request adds a dependency on it", () => {
    const plan = planOf({
      "apps/worker/package.json": '{"name":"worker","dependencies":{"api":"workspace:*"}}\n',
      ...API_CHANGE,
    });
    assert.equal(plan.jobs["test-api"], true);
    assert.equal(plan.jobs.worker, true, "the pull request's graph makes worker a dependent of api");
  });
});
