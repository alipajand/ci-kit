// Fresh verification of the merge candidate (#52): forced full verification by label, and no
// remerge (off in ci-kit's own repository and the starter template, and disabled since 1.3.2).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, normalizeConfig } from "../src/config.mjs";
import { runContext } from "../src/github.mjs";
import { fieldKeys, readWorkflow, scalarOf } from "../src/workflow.mjs";
import { planJobs, planProblems } from "../src/plan.mjs";
import { verifyResults } from "../src/result.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { CONFIG, FIXTURE, PLANNED, WORKSPACES } from "./helpers.mjs";

const REPO = join(import.meta.dirname, "..");
const FULL = "ci:full";
const READY = { event: "pull_request", baseRef: "develop", draft: false };
const LABELED = { ...READY, labels: [FULL] };
const previous = "a".repeat(40);
// The earlier head added a caller in api; the base renamed what it calls in web. Each passed
// alone; only the combined candidate shows the break.
const combined = ["apps/api/a.ts", "apps/web/b.tsx"];

const labeled = normalizeConfig({ ...CONFIG, fullLabels: [FULL] });
const exact = normalizeConfig({ ...CONFIG, exactPlan: true });

const plan = (config, input) =>
  planJobs(config, {
    event: "pull_request",
    baseRef: "develop",
    changedFiles: combined,
    workspaces: WORKSPACES,
    ...input,
  });
const selected = (jobs) =>
  Object.entries(jobs)
    .filter(([, on]) => on)
    .map(([job]) => job)
    .sort();
const outputs = (mode, run = []) => ({
  mode,
  reason: "test",
  ...Object.fromEntries(PLANNED.map((job) => [job, String(run.includes(job))])),
});
const success = { result: "success" };
const skipped = { result: "skipped" };
const failure = { result: "failure" };
const needs = (mode, run, results = {}) => ({
  changes: { result: "success", outputs: outputs(mode, run) },
  build: success,
  ...Object.fromEntries([...PLANNED, ...CONFIG.release.jobs].map((job) => [job, skipped])),
  ...results,
});
const ran = (jobs) => Object.fromEntries(jobs.map((job) => [job, success]));
const configWith = (extra) =>
  JSON.stringify({ ...JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8")), ...extra });
const PR_ENV = { GITHUB_EVENT_NAME: "pull_request" };

describe("fresh verification of the merge candidate", () => {
  describe("ci-kit's own repository", () => {
    it("never reuses an earlier run: remerge is off and a full label is configured", () => {
      const own = loadConfig(REPO);
      assert.equal(own.remerge, false);
      assert.deepEqual(own.fullLabels, [FULL]);
      assert.equal(loadConfig(join(REPO, "templates")).remerge, false);
    });

    it("re-runs CI when the label is added or removed, on the pull_request merge candidate", () => {
      const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
      const types = ci.match(/^ {4}types: \[(.*)\]$/m)?.[1].split(", ");
      for (const type of ["opened", "synchronize", "reopened", "ready_for_review", "labeled", "unlabeled"]) {
        assert.ok(types?.includes(type), type);
      }
      // No remerge lookup, so the plan job never reads the Actions API. The result job does, only to
      // check where the plan's evidence came from (plan-authenticity: api, #26).
      const granted = [...ci.matchAll(/^ +actions: read(.*)$/gm)];
      assert.equal(granted.length, 1, "actions: read once");
      assert.match(granted[0][1], /plan-authenticity/);
      // In the result job's own permissions, not a later job's.
      const wf = readWorkflow(ci);
      const result = wf.jobs.find((job) => job.id === "result");
      const permissions = result.keys.get("permissions");
      assert.ok(permissions, "the result job sets permissions");
      assert.equal(scalarOf(fieldKeys(wf.lines, permissions).get("actions")), "read");
      const line = wf.lines.indexOf(granted[0][0]);
      assert.ok(line > permissions.line && line < permissions.end, "the grant is in the result job's permissions");
    });
  });

  describe("earlier parents that passed, with a failing combined tree", () => {
    it("is verified whatever remerge or exactPlan say (remerge is disabled since 1.3.2)", () => {
      const remerge = { previous, edited: [] };
      for (const config of [CONFIG, exact]) {
        const candidate = plan(config, { remerge });
        assert.equal(candidate.mode, "impact");
        assert.deepEqual(selected(candidate.jobs), ["test-api", "test-web"]);
      }
    });

    it("is verified in full when the pull request carries a full label", () => {
      const forced = plan(labeled, { labels: [FULL], remerge: { previous, edited: [] } });
      assert.equal(forced.mode, "full");
      assert.equal(forced.reason, `label ${FULL} requests full verification`);
      assert.deepEqual(selected(forced.jobs), PLANNED);
    });
  });

  describe("stale verification", () => {
    it("rejects a remerge plan (from an older plan action, say), so the judge requires every job", () => {
      for (const config of [CONFIG, exact]) {
        assert.match(planProblems(config, outputs("remerge"), READY).join(), /remerge is disabled since 1\.3\.2/);
        assert.equal(verifyResults(config, needs("remerge", []), READY).ok, false);
      }
      assert.equal(verifyResults(CONFIG, needs("remerge", [], ran(PLANNED)), READY).ok, true, "every job ran");
    });

    it("rejects an earlier run whose tests were skipped as evidence for a labeled candidate", () => {
      for (const mode of ["remerge", "markdown", "impact"]) {
        const expected =
          mode === "remerge" ? /remerge is disabled since 1\.3\.2/ : /labeled ci:full that must run every job/;
        assert.match(planProblems(labeled, outputs(mode), LABELED).join(), expected);
        assert.equal(verifyResults(labeled, needs(mode, []), LABELED).ok, false, mode);
      }
    });
  });

  describe("manual full verification", () => {
    it("forces full on a ready pull request, never on a draft, a conflict or another event", () => {
      assert.equal(plan(labeled, { labels: [FULL] }).mode, "full");
      assert.equal(plan(labeled, { labels: ["other"] }).mode, "impact");
      assert.equal(plan(labeled, { labels: [FULL], draft: true }).mode, "draft", "a draft stays blocked");
      assert.equal(plan(labeled, { labels: [FULL], conflict: true }).mode, "conflict");
      assert.equal(plan(CONFIG, { labels: [FULL] }).mode, "impact", "no fullLabels configured");
      assert.deepEqual(planProblems(labeled, outputs("draft"), { ...LABELED, draft: true }), []);
      assert.deepEqual(planProblems(labeled, outputs("full", PLANNED), LABELED), []);
    });

    it("passes only when every job ran and succeeded", () => {
      const all = needs("full", PLANNED, ran(PLANNED));
      assert.equal(verifyResults(labeled, all, LABELED).ok, true);
      for (const job of PLANNED) {
        assert.equal(verifyResults(labeled, { ...all, [job]: skipped }, LABELED).ok, false, job);
      }
    });

    it("reads the labels from the event payload, as names only", () => {
      const env = { GITHUB_EVENT_NAME: "pull_request" };
      const payload = { pull_request: { base: { ref: "develop" }, labels: [{ name: FULL }, { name: 7 }, null] } };
      assert.deepEqual(runContext(env, payload).labels, [FULL]);
      assert.deepEqual(runContext({ GITHUB_EVENT_NAME: "push" }, payload).labels, []);
      assert.deepEqual(runContext(env, { pull_request: { labels: "ci:full" } }).labels, []);
    });

    it("validates fullLabels before anything prints one", () => {
      assert.deepEqual(normalizeConfig({ version: 1, jobs: { t: { paths: ["src/**"] } } }).fullLabels, []);
      for (const bad of ["ci:full", [""], [7], ["x".repeat(51)], ["a\nb"]]) {
        assert.throws(
          () => normalizeConfig({ version: 1, jobs: { t: { paths: ["src/**"] } }, fullLabels: bad }),
          /fullLabels must be/,
          JSON.stringify(bad)
        );
      }
    });

    it("plans full from the CLI when the label is on the pull request", () => {
      const { root, base, head } = pullRequestCheckout(
        { "docs/guide.md": "# Guide\n" },
        { onBase: { ".github/ci-kit.json": configWith({ fullLabels: [FULL] }) } }
      );
      const plain = run("plan", root, { payload: pr(base, head), env: PR_ENV });
      assert.equal(plain.outputs.mode, "markdown");
      const forced = run("plan", root, { payload: pr(base, head, { labels: [{ name: FULL }] }), env: PR_ENV });
      assert.equal(forced.status, 0, forced.stdout);
      assert.equal(forced.outputs.mode, "full");
      assert.ok(Object.values(JSON.parse(forced.outputs.jobs)).every(Boolean));
    });
  });

  describe("changed base revisions and repeated merge candidates", () => {
    it("plans each candidate from its own diff, and the same candidate the same way every time", () => {
      const { root, base, head } = pullRequestCheckout(
        { "apps/api/a.ts": "a\n" },
        { onBase: { ".github/ci-kit.json": configWith({ exactPlan: true }) } }
      );
      const first = run("plan", root, { payload: pr(base, head), env: PR_ENV });
      const again = run("plan", root, { payload: pr(base, head), env: PR_ENV });
      assert.equal(first.outputs.mode, "impact");
      assert.deepEqual(again.outputs, first.outputs);
      assert.match(first.stdout, /"remerge" is disabled since ci-kit 1\.3\.2/);
      assert.equal(JSON.parse(first.outputs.jobs)["test-api"], true);
    });

    it("plans a re-merge of an earlier head from its own diff, with remerge configured", () => {
      const { root, base, head } = pullRequestCheckout(
        { "apps/api/a.ts": "a\n" },
        { onBase: { ".github/ci-kit.json": configWith({ remerge: { workflow: "ci.yml" } }) } }
      );
      // GitHub's default checkout: the merge of the pull request's head into the base.
      const merge = execFileSync("git", ["rev-parse", "HEAD^2"], { cwd: root, encoding: "utf8" }).trim();
      assert.equal(merge, head, "the checkout merges the pull request's head");
      const result = run("plan", root, { payload: pr(base, head), env: PR_ENV });
      assert.equal(result.status, 0, result.stdout);
      assert.equal(result.outputs.mode, "impact");
      assert.equal(JSON.parse(result.outputs.jobs)["test-api"], true);
      assert.match(result.stdout, /"remerge" is disabled since ci-kit 1\.3\.2/);
    });

    it("plans a candidate that changes dependencies or unmapped files from its own diff", () => {
      assert.equal(plan(exact, { changedFiles: ["pnpm-lock.yaml"], remerge: { previous, edited: [] } }).mode, "full");
    });
  });

  describe("required matrix jobs", () => {
    it("counts a matrix job by its combined result: one failed or skipped leg fails it", () => {
      // GitHub reports a matrix job in `needs` once, failed if any leg failed.
      const all = needs("full", PLANNED, ran(PLANNED));
      assert.equal(verifyResults(labeled, { ...all, "test-web": failure }, LABELED).ok, false);
      assert.equal(verifyResults(labeled, { ...all, "test-web": { result: "cancelled" } }, LABELED).ok, false);
      const partial = needs("impact", ["test-web"], ran(["test-web"]));
      assert.equal(verifyResults(exact, partial, READY).ok, true);
      assert.equal(verifyResults(exact, { ...partial, "test-web": skipped }, READY).ok, false);
    });
  });
});
