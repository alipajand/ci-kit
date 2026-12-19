/**
 * The plan and result actions read the head's graph (the workspace manifests and the component
 * manifests) from the checkout's HEAD commit through git, not from the working tree (#106, P1):
 * a symbolic link, a FIFO or a file changed in the working tree after the checkout doesn't change
 * what they read. `ci-kit plan` and `ci-kit result` run from the CLI still read the working tree,
 * local changes included. Every link and FIFO here is made at test time, after the commit.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { computePlan } from "../src/commands.mjs";
import { loadConfig } from "../src/config.mjs";
import { runContext } from "../src/github.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { SYSTEM_ENV } from "./platform.mjs";
import { outputsOf } from "./runner.mjs";

const SECRET = "outside-the-checkout-5c1e";
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};

/** A file outside every checkout that a link could point at. */
function outsideManifest() {
  const dir = temp("ci-kit-head-outside-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "worker", dependencies: { api: "*" } }));
  return join(dir, "package.json");
}

/** A pull request that changes only the api workspace, checked out as GitHub's merge. */
function apiChange(options) {
  const checkout = pullRequestCheckout({ "apps/api/src/index.js": "export {};\n" }, options);
  made.push(checkout.root);
  return checkout;
}

const planOf = async ({ root, base, head }, headSource) => {
  const payload = pr(base, head);
  const { plan } = await computePlan({
    root,
    config: loadConfig(root),
    context: runContext({ GITHUB_EVENT_NAME: "pull_request" }, payload),
    payload,
    checkConflict: false,
    say: () => {},
    ...(headSource ? { headSource } : {}),
  });
  return plan;
};

const WORKER = "apps/worker/package.json";
const hasFifo = () => process.platform !== "win32" && spawnSync("mkfifo", ["--help"]).error === undefined;

describe("the actions read the head's graph from its commit (#106, P1)", () => {
  it("a manifest changed in the working tree after the checkout changes nothing", async () => {
    const checkout = apiChange();
    const clean = await planOf(checkout, "commit");
    assert.equal(clean.jobs.worker, false);
    assert.deepEqual(await planOf(checkout, "checkout"), clean);
    // The worker now depends on api, in the working tree only.
    writeFileSync(join(checkout.root, WORKER), JSON.stringify({ name: "worker", dependencies: { api: "*" } }));
    assert.deepEqual(await planOf(checkout, "commit"), clean);
    // The CLI reads the working tree, local changes included, as it always has.
    assert.equal((await planOf(checkout, "checkout")).jobs.worker, true);
    assert.equal((await planOf(checkout)).jobs.worker, true);
  });

  it("a manifest swapped for a symbolic link in the working tree isn't followed or read", async () => {
    const checkout = apiChange();
    const clean = await planOf(checkout, "commit");
    rmSync(join(checkout.root, WORKER));
    symlinkSync(outsideManifest(), join(checkout.root, WORKER));
    assert.deepEqual(await planOf(checkout, "commit"), clean);
    await assert.rejects(
      planOf(checkout, "checkout"),
      /apps\/worker\/package\.json is or passes through a symbolic link/
    );
  });

  it("a workspace directory swapped for a link in the working tree isn't followed", async () => {
    const checkout = apiChange();
    const clean = await planOf(checkout, "commit");
    const away = temp("ci-kit-head-away-");
    writeFileSync(join(away, "package.json"), JSON.stringify({ name: SECRET, dependencies: { api: "*" } }));
    rmSync(join(checkout.root, "apps/worker"), { recursive: true });
    symlinkSync(away, join(checkout.root, "apps/worker"), "junction");
    assert.deepEqual(await planOf(checkout, "commit"), clean);
  });

  it(
    "a manifest swapped for a FIFO in the working tree is never opened",
    { skip: !hasFifo() && "no FIFOs here (Windows has none)" },
    async () => {
      const checkout = apiChange();
      const clean = await planOf(checkout, "commit");
      rmSync(join(checkout.root, WORKER));
      execFileSync("mkfifo", [join(checkout.root, WORKER)]);
      assert.deepEqual(await planOf(checkout, "commit"), clean);
      await assert.rejects(planOf(checkout, "checkout"), /apps\/worker\/package\.json isn't a regular file/);
    }
  );

  it("a submodule a workspace listing meets plans every job, from the commit (#140 review)", async () => {
    const { root, base } = apiChange();
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        {
          cwd: root,
          encoding: "utf8",
        }
      ).trim();
    // The pull request adds a submodule under apps/: a workspace the checkout may hold, which a
    // commit's tree records only as a gitlink.
    git("checkout", "-q", "feature");
    git("update-index", "--add", "--cacheinfo", `160000,${base},apps/vendored`);
    git("commit", "-qm", "a submodule");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", base);
    git("merge", "-q", "--no-ff", "--no-edit", head);
    const plan = await planOf({ root, base, head }, "commit");
    assert.equal(plan.mode, "full");
    assert.match(plan.reason, /apps\/vendored \(a submodule, which ci-kit doesn't read at a commit\)/);
    assert.ok(Object.values(plan.jobs).every(Boolean), JSON.stringify(plan.jobs));
    // Without one, the same change still plans only what it affects.
    assert.equal((await planOf(apiChange(), "commit")).jobs.worker, false);
  });

  it("a literal workspace that is a submodule plans every job, from the commit (#140 review)", async () => {
    const { root, base } = apiChange();
    const git = (...args) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        {
          cwd: root,
          encoding: "utf8",
        }
      ).trim();
    // The config names apps/vendored itself, so no listing meets it: only the manifest read does.
    const configPath = ".github/ci-kit.json";
    git("checkout", "-q", "feature");
    const config = JSON.parse(readFileSync(join(root, configPath), "utf8"));
    config.workspaces = ["apps/api", "apps/web", "apps/worker", "apps/vendored", "packages/*"];
    writeFileSync(join(root, configPath), `${JSON.stringify(config, null, 2)}\n`);
    git("add", configPath);
    git("update-index", "--add", "--cacheinfo", `160000,${base},apps/vendored`);
    git("commit", "-qm", "a literal submodule workspace");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", base);
    git("merge", "-q", "--no-ff", "--no-edit", head);
    const plan = await planOf({ root, base, head }, "commit");
    assert.equal(plan.mode, "full");
    assert.match(plan.reason, /apps\/vendored \(a submodule, which ci-kit doesn't read at a commit\)/);
  });

  it("a file the working tree adds, uncommitted, isn't part of the graph", async () => {
    const checkout = apiChange();
    const clean = await planOf(checkout, "commit");
    mkdirSync(join(checkout.root, "apps/extra"));
    writeFileSync(join(checkout.root, "apps/extra/package.json"), '{"name":"extra","dependencies":{"api":"*"}}');
    assert.deepEqual(await planOf(checkout, "commit"), clean);
  });

  it("reads the ecosystem adapters' components from the commit too", async () => {
    const config = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/monorepo/.github/ci-kit.json"), "utf8"));
    const withComponents = JSON.stringify({ version: 1, ...config, workspaces: [], components: ["node"] });
    const checkout = apiChange({
      onBase: {
        ".github/ci-kit.json": withComponents,
        "package.json": JSON.stringify({ private: true, workspaces: ["apps/*", "packages/*"] }),
      },
    });
    const clean = await planOf(checkout, "commit");
    assert.equal(clean.jobs.worker, false);
    assert.deepEqual(await planOf(checkout, "checkout"), clean);
    rmSync(join(checkout.root, WORKER));
    symlinkSync(outsideManifest(), join(checkout.root, WORKER));
    assert.deepEqual(await planOf(checkout, "commit"), clean);
    // The working tree's link makes the component unknown, which affects every job.
    assert.notDeepEqual(await planOf(checkout, "checkout"), clean);
  });

  it("a manifest over the head's limit (1 MiB) fails as it does in the checkout", async () => {
    const big = JSON.stringify({ name: "worker", description: "x".repeat(1024 * 1024) });
    const checkout = apiChange({ onBase: { [WORKER]: big } });
    await assert.rejects(planOf(checkout, "commit"), /apps\/worker\/package\.json is larger than 1048576 bytes/);
    await assert.rejects(planOf(checkout, "checkout"), /apps\/worker\/package\.json is larger than 1048576 bytes/);
  });

  it("without a HEAD commit (not a clone), reads the working tree as before", async () => {
    const root = temp("ci-kit-head-plain-");
    mkdirSync(join(root, ".github"));
    mkdirSync(join(root, "apps/a"), { recursive: true });
    writeFileSync(
      join(root, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, workspaces: ["apps/*"], jobs: { a: { workspaces: ["a"] } } })
    );
    writeFileSync(join(root, "apps/a/package.json"), '{"name":"a"}');
    const args = {
      root,
      config: loadConfig(root),
      context: runContext({ GITHUB_EVENT_NAME: "workflow_dispatch" }, {}),
      payload: {},
      checkConflict: false,
      say: () => {},
      headSource: "commit",
    };
    const done = await computePlan(args);
    assert.equal(done.checkout, "");
    rmSync(join(root, "apps/a/package.json"));
    symlinkSync(outsideManifest(), join(root, "apps/a/package.json"));
    await assert.rejects(computePlan(args), /apps\/a\/package\.json is or passes through a symbolic link/);
  });
});

describe("the actions and the CLI on a working tree changed after the checkout", () => {
  /** Runs action `name`'s entry as the runner would, with `root` as GITHUB_WORKSPACE. */
  function action(name, root, payload, env = {}) {
    const out = temp("ci-kit-head-action-");
    writeFileSync(join(out, "event.json"), JSON.stringify(payload));
    writeFileSync(join(out, "output"), "");
    const result = spawnSync(process.execPath, [join(import.meta.dirname, `../${name}/index.mjs`)], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        ...SYSTEM_ENV,
        GITHUB_WORKSPACE: root,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: join(out, "event.json"),
        GITHUB_OUTPUT: join(out, "output"),
        GITHUB_STEP_SUMMARY: join(out, "summary"),
        ...env,
      },
    });
    const outputs = outputsOf(readFileSync(join(out, "output"), "utf8"), { windows: process.platform === "win32" });
    return { status: result.status, stdout: result.stdout, outputs };
  }

  /** The run's environment, as plan evidence binds to it (test/plan-evidence.test.mjs). */
  function runEnv(root) {
    const merge = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    return {
      GITHUB_REPOSITORY: "acme/repo",
      GITHUB_RUN_ID: "1001",
      GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
      GITHUB_WORKFLOW_SHA: merge,
      GITHUB_SHA: merge,
      GITHUB_JOB: "changes",
      GITHUB_RUN_ATTEMPT: "1",
    };
  }

  /** The needs of a run that followed the plan's `outputs`. */
  function needsFor(outputs) {
    const planOutputs = { mode: outputs.mode, reason: outputs.reason, evidence: outputs.evidence };
    const needs = { build: { result: "success" }, e2e: { result: "skipped" }, "release-gate": { result: "skipped" } };
    for (const [job, runs] of Object.entries(JSON.parse(outputs.jobs))) {
      planOutputs[job] = String(runs);
      needs[job] = { result: runs ? "success" : "skipped" };
    }
    return { changes: { result: "success", outputs: planOutputs }, ...needs };
  }

  it("the plan action plans from the commit; `ci-kit plan` still reads the working tree", () => {
    const checkout = apiChange();
    const payload = pr(checkout.base, checkout.head);
    const before = action("plan", checkout.root, payload);
    assert.equal(before.status, 0, before.stdout);
    rmSync(join(checkout.root, WORKER));
    symlinkSync(outsideManifest(), join(checkout.root, WORKER));
    const planned = action("plan", checkout.root, payload);
    assert.equal(planned.status, 0, planned.stdout);
    assert.equal(planned.outputs.jobs, before.outputs.jobs);
    assert.equal(JSON.parse(planned.outputs.jobs).worker, false);
    const cli = run("plan", checkout.root, { payload, env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /apps\/worker\/package\.json is or passes through a symbolic link/);
  });

  it("the result action recomputes from the commit; `ci-kit result` still reads the working tree", () => {
    const checkout = apiChange();
    const payload = {
      pull_request: { draft: false, base: { ref: "develop", sha: checkout.base }, head: { sha: checkout.head } },
    };
    const env = runEnv(checkout.root);
    const planned = action("plan", checkout.root, payload, env);
    assert.equal(planned.status, 0, planned.stdout);
    const needs = JSON.stringify(needsFor(planned.outputs));
    rmSync(join(checkout.root, WORKER));
    symlinkSync(outsideManifest(), join(checkout.root, WORKER));
    const judged = action("result", checkout.root, payload, {
      ...env,
      GITHUB_JOB: "result",
      INPUT_NEEDS: needs,
      "INPUT_PLAN-EVIDENCE": "recompute",
    });
    assert.equal(judged.status, 0, judged.stdout);
    assert.match(judged.stdout, /^Recomputed: impact; the plan covers it\.$/m);
    const cli = run("result", checkout.root, {
      payload,
      env: { ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_JOB: "result", NEEDS: needs },
      args: ["--plan-evidence", "recompute"],
    });
    assert.equal(cli.status, 1);
    assert.match(
      cli.stdout,
      /the judge couldn't recompute the plan \(apps\/worker\/package\.json is or passes through/
    );
  });
});
