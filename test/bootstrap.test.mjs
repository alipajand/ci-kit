/**
 * Bootstrap integrity: with `config-source: base` and no config on the base, CI result requires
 * every job in `needs` to succeed. That alone can't tell whether the workflow left a job out,
 * since the pull request writes both. The base's copy of the workflow can: the jobs it made this
 * same job need are a trusted inventory.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { bootstrapInventory, workflowPathOf } from "../src/commands.mjs";
import { verifyAllSucceeded } from "../src/result.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { FIXTURE } from "./helpers.mjs";

const PR = { event: "pull_request", draft: false };
const ok = (jobs) => Object.fromEntries(jobs.map((job) => [job, { result: "success" }]));

const BASE_WORKFLOW = `name: CI
on: pull_request
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: make
  test-api:
    runs-on: ubuntu-24.04
    steps:
      - run: make test
  result:
    if: always()
    needs: [build, test-api]
    runs-on: ubuntu-24.04
    steps:
      - run: "true"
`;

describe("bootstrap inventory", () => {
  it("fails a job the trusted inventory needs and the workflow left out", () => {
    const trusted = { where: "ci.yml at base", jobs: ["build", "test-api"] };
    const all = verifyAllSucceeded(ok(["build", "test-api", "changes"]), PR, "no config", { trusted });
    assert.equal(all.ok, true, all.lines.join("\n"));
    assert.ok(all.lines.includes("Trusted job inventory: 2 jobs from ci.yml at base."));
    const short = verifyAllSucceeded(ok(["build", "changes"]), PR, "no config", { trusted });
    assert.equal(short.ok, false);
    assert.ok(short.lines.includes("FAIL test-api: missing (ci.yml at base needs it, this workflow doesn't)"));
  });

  it("says when there is no trusted inventory, and fails then with require-inventory", () => {
    const noted = verifyAllSucceeded(ok(["build"]), PR, "no config", { untrusted: "ci.yml isn't on the base" });
    assert.equal(noted.ok, true);
    assert.match(noted.lines.join("\n"), /^NOTE no trusted job inventory \(ci\.yml isn't on the base\)/m);
    const strict = verifyAllSucceeded(ok(["build"]), PR, "no config", { requireTrusted: true });
    assert.equal(strict.ok, false);
    assert.match(strict.lines.join("\n"), /^FAIL no trusted job inventory \(unknown\)/m);
  });

  it("fails a job the pull request's own config names but the workflow doesn't need", () => {
    const declared = { where: "ci-kit.json in the checkout", jobs: ["changes", "build", "e2e"] };
    const verdict = verifyAllSucceeded(ok(["changes", "build"]), PR, "no config", { declared });
    assert.equal(verdict.ok, false);
    assert.ok(
      verdict.lines.includes("FAIL e2e: missing (ci-kit.json in the checkout names it, this workflow doesn't need it)")
    );
  });

  it("doesn't count a job the results only inherit (constructor)", () => {
    const trusted = { where: "ci.yml at base", jobs: ["build", "constructor"] };
    const inherited = verifyAllSucceeded(ok(["build"]), PR, "no config", { trusted });
    assert.equal(inherited.ok, false);
    assert.ok(inherited.lines.includes("FAIL constructor: missing (ci.yml at base needs it, this workflow doesn't)"));
    const declared = { where: "ci-kit.json in the checkout", jobs: ["build", "toString"] };
    assert.equal(verifyAllSucceeded(ok(["build"]), PR, "no config", { declared }).ok, false);
  });

  describe("bootstrapInventory", () => {
    const env = { GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/pull/7/merge", GITHUB_JOB: "result" };
    const inventory = (root, text) =>
      bootstrapInventory({
        root,
        configPath: ".github/ci-kit.json",
        source: { sha: "b".repeat(40) },
        env,
        repository: "o/r",
        token: "",
        readAt: async () => ({ text }),
      });
    const checkout = (config) => {
      const root = mkdtempSync(join(tmpdir(), "ci-kit-inventory-"));
      if (config !== undefined) {
        mkdirSync(join(root, ".github"));
        writeFileSync(join(root, ".github/ci-kit.json"), config);
      }
      return root;
    };

    it("reads the base's needs for a block-style job, with or without a checkout config", async () => {
      const root = checkout();
      try {
        const { declared, trusted } = await inventory(root, BASE_WORKFLOW);
        assert.equal(declared, null);
        assert.deepEqual(trusted.jobs, ["build", "test-api"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("fails on a checkout config that is there but invalid, rather than dropping its jobs", async () => {
      const config = JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8"));
      const root = checkout(JSON.stringify({ ...config, unknownKey: true }));
      try {
        await assert.rejects(inventory(root, BASE_WORKFLOW), /unknownKey/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("has no trusted inventory for a job it can't read as block YAML", async () => {
      const root = checkout();
      const gate = BASE_WORKFLOW.replace(
        '  result:\n    if: always()\n    needs: [build, test-api]\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"\n',
        '  gate: &gate\n    if: always()\n    needs: [build, test-api]\n    runs-on: ubuntu-24.04\n    steps:\n      - run: "true"\n  result: *gate\n'
      );
      assert.notEqual(gate, BASE_WORKFLOW);
      try {
        for (const [text, why] of [
          [gate, /job `result` is `\*gate`, not a block mapping/],
          [BASE_WORKFLOW.replace("    if: always()\n    needs:", "    <<: *defaults\n    needs:"), /merge key/],
          [BASE_WORKFLOW.replace("needs: [build, test-api]", "needs: [build, *api]"), /use an alias/],
        ]) {
          const { trusted, untrusted } = await inventory(root, text);
          assert.equal(trusted, null);
          assert.match(untrusted, why);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("reads the workflow path only from a plain GITHUB_WORKFLOW_REF of this repository", () => {
    assert.equal(workflowPathOf("o/r/.github/workflows/ci.yml@refs/pull/7/merge", "o/r"), ".github/workflows/ci.yml");
    assert.equal(workflowPathOf("x/r/.github/workflows/ci.yml@refs/heads/main", "o/r"), "");
    assert.equal(workflowPathOf("o/r/.github/workflows/../ci.yml@x", "o/r"), "");
    assert.equal(workflowPathOf("o/r/ci.yml@x", "o/r"), "");
    assert.equal(workflowPathOf(undefined, ""), "");
  });

  it("end to end: an adoption pull request that drops a job the base's workflow needed fails", () => {
    const config = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");
    const { root, base, head } = pullRequestCheckout(
      { ".github/ci-kit.json": config, "apps/api/a.ts": "a\n" },
      { notOnBase: [".github/ci-kit.json"], onBase: { ".github/workflows/ci.yml": BASE_WORKFLOW } }
    );
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "acme/repo",
      GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
      GITHUB_JOB: "result",
    };
    const payload = pr(base, head);
    delete payload.pull_request.number; // no merge-conflict lookup
    const every = ["changes", "build", "test-api", "test-web", "worker", "migrations", "e2e", "release-gate"];
    const judge = (jobs, args = []) =>
      run("result", root, {
        payload,
        env: { ...env, NEEDS: JSON.stringify(ok(jobs)) },
        args: ["--config-source", "base", ...args],
      });
    const passed = judge(every);
    assert.equal(passed.status, 0, passed.stdout);
    assert.match(passed.stdout, /^Trusted job inventory: 2 jobs from \.github\/workflows\/ci\.yml at the base commit/m);
    const dropped = judge(every.filter((job) => job !== "test-api"));
    assert.equal(dropped.status, 1);
    assert.match(
      dropped.stdout,
      /^FAIL test-api: missing \(\.github\/workflows\/ci\.yml at the base commit [0-9a-f]{9} needs it/m
    );

    // Another job id: the base has no such job, so no trusted inventory.
    const renamed = run("result", root, {
      payload,
      env: { ...env, GITHUB_JOB: "gate", NEEDS: JSON.stringify(ok(every)) },
      args: ["--config-source", "base"],
    });
    assert.equal(renamed.status, 0, renamed.stdout);
    assert.match(
      renamed.stdout,
      /^NOTE no trusted job inventory \(the base's \.github\/workflows\/ci\.yml has no job `gate`\)/m
    );
    const strict = run("result", root, {
      payload,
      env: { ...env, GITHUB_JOB: "gate", NEEDS: JSON.stringify(ok(every)) },
      args: ["--config-source", "base", "--bootstrap", "require-inventory"],
    });
    assert.equal(strict.status, 1);
    const unknown = judge(every, ["--bootstrap", "trust"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stdout, /::error::ci-kit: bootstrap must be allow or require-inventory/);
  });

  it("end to end: no workflow on the base, or no run identity, is no trusted inventory", () => {
    const config = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");
    const { root, base, head } = pullRequestCheckout(
      { ".github/ci-kit.json": config },
      { notOnBase: [".github/ci-kit.json"] }
    );
    const payload = pr(base, head);
    delete payload.pull_request.number;
    const needs = ok(["changes", "build", "test-api", "test-web", "worker", "migrations", "e2e", "release-gate"]);
    const judged = run("result", root, {
      payload,
      env: {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REPOSITORY: "acme/repo",
        GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
        GITHUB_JOB: "result",
        NEEDS: JSON.stringify(needs),
      },
      args: ["--config-source", "base"],
    });
    assert.equal(judged.status, 0, judged.stdout);
    assert.match(judged.stdout, /^NOTE no trusted job inventory \(\.github\/workflows\/ci\.yml isn't on the base\)/m);
    const anonymous = run("result", root, {
      payload,
      env: { GITHUB_EVENT_NAME: "pull_request", NEEDS: JSON.stringify(needs) },
      args: ["--config-source", "base"],
    });
    assert.match(
      anonymous.stdout,
      /^NOTE no trusted job inventory \(the run doesn't name its workflow file and job\)/m
    );
  });
});
