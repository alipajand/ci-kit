/**
 * Merge queue planning (#22): a `merge_group` run plans from its base commit to its head, with the
 * config read from that base commit, only when that config sets `mergeQueue: { "plan": "impact" }`.
 * Without the key a merge group plans every job, exactly as before. Anything the planner or the
 * judge can't establish (a malformed SHA, an unreadable base config, a run on another commit, a
 * config that isn't the base's) plans every job too, and no earlier run is ever reused.
 *
 * The payloads are recorded `merge_group` `checks_requested` events (test/fixtures/merge-group/),
 * with their commits replaced by the scenario's own.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { normalizeConfig } from "../src/config.mjs";
import { evidenceOutputs } from "../src/evidence.mjs";
import { mergeGroupOf, runContext } from "../src/github.mjs";
import { mergeQueuePlan, planJobs, planProblems } from "../src/plan.mjs";
import { verifyResults } from "../src/result.mjs";
import { run } from "./cli.mjs";
import { CONFIG, FIXTURE, PLANNED, WORKSPACES } from "./helpers.mjs";

const RECORDED = join(import.meta.dirname, "fixtures/merge-group");
const recorded = (name) => JSON.parse(readFileSync(join(RECORDED, `${name}.json`), "utf8"));
const FIXTURE_TEXT = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");
const configText = (extra) => JSON.stringify({ ...JSON.parse(FIXTURE_TEXT), ...extra }, null, 2);
const OPTED_IN = configText({ mergeQueue: { plan: "impact" } });
const IMPACT = normalizeConfig({ ...JSON.parse(FIXTURE_TEXT), mergeQueue: { plan: "impact" } });
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/**
 * A merge queue as GitHub builds it: the target branch's tip (`base`), then one merge commit per
 * queued pull request, each on top of the one before. `entries` maps a path to its new text (or
 * null to delete it) for each pull request; `onBase` sets files on the base commit. The checkout
 * is detached at the last entry's merge group commit.
 */
function queueCheckout(entries, { onBase = { ".github/ci-kit.json": OPTED_IN } } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-queue-"));
  cpSync(FIXTURE, root, { recursive: true });
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) {
        rmSync(join(root, path), { recursive: true });
      } else {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      }
    }
  };
  write(onBase);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  git("init", "-q", "-b", "develop");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const heads = [];
  entries.forEach((changes, index) => {
    git("checkout", "-q", "-b", `pr-${index}`, base);
    write(changes);
    git("add", "-A");
    git("commit", "-qm", `pull request ${index}`);
    git("checkout", "-q", "--detach", heads.at(-1) ?? base);
    git("merge", "-q", "--no-ff", "--no-edit", `pr-${index}`);
    heads.push(git("rev-parse", "HEAD"));
  });
  return { root, base, heads, head: heads.at(-1), git };
}

/** The recorded payload `name`, with the scenario's base and head commits and `extra` merged in. */
function payloadFor({ base, head }, { name = "checks-requested", group = {} } = {}) {
  const payload = recorded(name);
  const number = payload.merge_group.head_ref.match(/pr-(\d+)-/)[1];
  Object.assign(payload.merge_group, {
    base_sha: base,
    head_sha: head,
    head_ref: `refs/heads/gh-readonly-queue/develop/pr-${number}-${base}`,
    head_commit: { ...payload.merge_group.head_commit, id: head },
    ...group,
  });
  return payload;
}

/** A merge group run's environment, as the runner sets it. */
const envFor = ({ base, head }, extra = {}) => ({
  GITHUB_EVENT_NAME: "merge_group",
  GITHUB_REPOSITORY: "acme/repo",
  GITHUB_RUN_ID: "2002",
  GITHUB_REF: `refs/heads/gh-readonly-queue/develop/pr-7-${base}`,
  GITHUB_REF_NAME: `gh-readonly-queue/develop/pr-7-${base}`,
  GITHUB_WORKFLOW_REF: `acme/repo/.github/workflows/ci.yml@refs/heads/gh-readonly-queue/develop/pr-7-${base}`,
  GITHUB_WORKFLOW_SHA: head,
  GITHUB_SHA: head,
  GITHUB_JOB: "changes",
  GITHUB_RUN_ATTEMPT: "1",
  ...extra,
});

function plan(s, { payload = payloadFor(s), env = envFor(s), source = "base" } = {}) {
  const result = run("plan", s.root, { payload, env, args: ["--config-source", source] });
  assert.equal(result.status, 0, result.stdout);
  return { ...result, jobs: JSON.parse(result.outputs.jobs) };
}

const selected = (jobs) =>
  Object.entries(jobs)
    .filter(([, on]) => on)
    .map(([job]) => job)
    .sort();

/** The needs of a run that followed `outputs`. */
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

const judge = (s, needs, { args = [], payload = payloadFor(s), env = envFor(s), source = "base" } = {}) =>
  run("result", s.root, {
    payload,
    env: { ...env, NEEDS: JSON.stringify(needs) },
    args: ["--config-source", source, ...args],
  });

const API_CHANGE = { "apps/api/a.ts": "export const a = 1;\n" };

describe("merge queue: the recorded payload", () => {
  it("reads the base commit, head commit and target branch of a checks_requested event", () => {
    const payload = recorded("checks-requested");
    assert.deepEqual(runContext({ GITHUB_EVENT_NAME: "merge_group" }, payload).mergeGroup, {
      baseSha: "d6fde92930d4715a2b49857d24b940956b26d2d3",
      headSha: "ec26c3e57ca3a959ca5aad62de7213c562f8c821",
      baseRef: "develop",
    });
    assert.equal(runContext({ GITHUB_EVENT_NAME: "pull_request" }, payload).mergeGroup, null);
    assert.equal(runContext({ GITHUB_EVENT_NAME: "push" }, payload).mergeGroup, null);
  });

  it("blanks every value that isn't a full commit SHA or a plain refs/heads/ branch", () => {
    const group = (merge_group) => mergeGroupOf("merge_group", { merge_group });
    const good = { base_sha: SHA_A, head_sha: SHA_B, base_ref: "refs/heads/release/2.x" };
    assert.deepEqual(group(good), { baseSha: SHA_A, headSha: SHA_B, baseRef: "release/2.x" });
    for (const sha of ["a".repeat(39), "A".repeat(40), "0".repeat(40), `${SHA_A}\n`, 7, null, undefined, ["x"]]) {
      assert.equal(group({ ...good, base_sha: sha }).baseSha, "", String(sha));
      assert.equal(group({ ...good, head_sha: sha }).headSha, "", String(sha));
    }
    for (const ref of ["develop", "refs/tags/v1", "refs/heads/", "refs/heads/../main", "refs/heads/a b", 1, null]) {
      assert.equal(group({ ...good, base_ref: ref }).baseRef, "", String(ref));
    }
    for (const payload of [{}, { merge_group: null }, { merge_group: "x" }, null]) {
      assert.deepEqual(mergeGroupOf("merge_group", payload), { baseSha: "", headSha: "", baseRef: "" });
    }
  });
});

describe("merge queue: without the opt-in", () => {
  it("plans every job, the same plan as before, whatever the queue holds", () => {
    const before = (config) => planJobs(config, { event: "merge_group", changedFiles: ["README.md"] });
    for (const config of [CONFIG, normalizeConfig({ ...JSON.parse(FIXTURE_TEXT), mergeQueue: { plan: "full" } })]) {
      const expected = {
        mode: "full",
        reason: "merge_group event",
        jobs: Object.fromEntries(PLANNED.map((j) => [j, true])),
      };
      assert.deepEqual(before(config), expected);
      const context = { event: "merge_group", mergeGroup: { baseSha: SHA_A, headSha: SHA_B, baseRef: "develop" } };
      const queue = mergeQueuePlan(config, { ...context, runSha: SHA_B, configOrigin: "base" });
      assert.deepEqual(queue, { impact: false, why: "" });
      assert.deepEqual(planJobs(config, { event: "merge_group", changedFiles: ["README.md"], queue }), expected);
    }
  });

  it("gives byte-for-byte the outputs and log of the checkout's config, as every release before did", () => {
    for (const onBase of [{}, { ".github/ci-kit.json": configText({ mergeQueue: { plan: "full" } }) }]) {
      const s = queueCheckout([API_CHANGE], { onBase });
      const fromBase = plan(s);
      const fromCheckout = plan(s, { source: "workspace" });
      assert.deepEqual(fromBase.outputs, fromCheckout.outputs);
      assert.equal(fromBase.stdout, fromCheckout.stdout);
      assert.equal(fromBase.outputs.mode, "full");
      assert.equal(fromBase.outputs.reason, "merge_group event");
      assert.match(fromBase.stdout, /^Config: \.github\/ci-kit\.json from the checkout\.$/m);
      assert.equal(JSON.parse(fromBase.outputs.evidence).compared, null);
    }
  });

  it("judges an impact plan unusable, with the message it always gave", () => {
    const s = queueCheckout([API_CHANGE], { onBase: {} });
    const outputs = { mode: "impact", reason: "x", ...Object.fromEntries(PLANNED.map((j) => [j, "false"])) };
    assert.deepEqual(planProblems(CONFIG, outputs, runContext(envFor(s), payloadFor(s))), [
      "mode impact for an event that must run every job",
    ]);
  });
});

describe("merge queue: with mergeQueue impact on the base", () => {
  it("plans from the base commit to the merge group's head, with the base's config", () => {
    const s = queueCheckout([API_CHANGE]);
    const result = plan(s);
    assert.equal(result.outputs.mode, "impact");
    assert.equal(result.outputs.reason, "affects api");
    assert.deepEqual(selected(result.jobs), ["test-api"]);
    assert.match(
      result.stdout,
      new RegExp(`Config: \\.github/ci-kit\\.json from the base commit ${s.base.slice(0, 9)} \\(git\\)`)
    );
    const evidence = JSON.parse(result.outputs.evidence);
    assert.deepEqual(evidence.compared, { base: s.base, head: s.head });
    assert.equal(evidence.config.origin, "base");
    assert.equal(evidence.config.sha, s.base);
    assert.equal(evidence.pullRequest, null);
  });

  it("covers every pull request queued ahead, not only the last one", () => {
    const s = queueCheckout([API_CHANGE, { "docs/worker.md": "# Worker\n" }]);
    const result = plan(s, { payload: payloadFor(s, { name: "batched" }) });
    assert.equal(result.outputs.mode, "impact");
    assert.deepEqual(selected(result.jobs), ["test-api"], "the first entry's api change is in the group");
    const alone = queueCheckout([{ "docs/worker.md": "# Worker\n" }]);
    assert.equal(plan(alone).outputs.mode, "markdown", "the second entry alone is Markdown only");
  });

  it("plans with the base's workspace graph too, so the group can't drop a dependency to skip a job", () => {
    const s = queueCheckout([
      { "packages/shared/index.ts": "export const shared = 2;\n", "apps/api/package.json": '{"name":"api"}\n' },
    ]);
    const result = plan(s);
    assert.equal(result.jobs["test-api"], true, "api depends on @acme/shared on the base");
  });

  it("notes a config change in the group and still plans with the base's copy", () => {
    const narrowed = configText({ mergeQueue: { plan: "impact" }, noImpact: ["**"] });
    const s = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": narrowed }]);
    const result = plan(s);
    assert.match(result.stdout, /::notice::This merge group changes \.github\/ci-kit\.json\./);
    assert.ok(result.jobs["test-api"], "the group's noImpact: ** doesn't apply");
  });

  it("plans and judges with the base's copy a group that deletes or breaks its own config", () => {
    for (const [what, text] of [
      ["deletes", null],
      ["breaks", "{ not json"],
    ]) {
      const s = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": text }]);
      const result = plan(s);
      assert.match(result.stdout, /::notice::This merge group changes \.github\/ci-kit\.json\./, what);
      assert.equal(JSON.parse(result.outputs.evidence).config.origin, "base", what);
      assert.ok(result.jobs["test-api"], what);
      const verdict = judge(s, needsFor(result.outputs), { args: ["--plan-evidence", "recompute"] });
      assert.equal(verdict.status, 0, `${what}\n${verdict.stdout}`);
    }
  });

  it("without the opt-in, a group that deletes its config fails the plan and the judge, as before", () => {
    const s = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": null }], {
      onBase: { ".github/ci-kit.json": FIXTURE_TEXT },
    });
    const outcomes = ["base", "workspace"].map((source) =>
      run("plan", s.root, { payload: payloadFor(s), env: envFor(s), args: ["--config-source", source] })
    );
    for (const outcome of outcomes) {
      assert.notEqual(outcome.status, 0, outcome.stdout);
    }
    assert.equal(outcomes[0].stdout, outcomes[1].stdout);
    assert.notEqual(judge(s, { changes: { result: "failure" } }).status, 0);
  });

  it("passes an honest run with plan-evidence off, verify and recompute, deselected jobs skipped", () => {
    const s = queueCheckout([API_CHANGE]);
    const outputs = plan(s).outputs;
    for (const mode of ["off", "verify", "recompute"]) {
      const verdict = judge(s, needsFor(outputs), { args: ["--plan-evidence", mode, "--config-source", "base"] });
      assert.equal(verdict.status, 0, `${mode}\n${verdict.stdout}`);
      assert.match(verdict.stdout, /Plan: impact \(affects api\)\./);
      assert.match(verdict.stdout, /ok {3}test-web: skipped \(not needed\)/);
    }
  });
});

describe("merge queue: anything unexpected plans every job", () => {
  const full = (result, why) => {
    assert.equal(result.outputs.mode, "full", result.stdout);
    assert.ok(Object.values(result.jobs).every(Boolean), result.outputs.jobs);
    if (why) {
      assert.equal(result.outputs.reason, `merge_group event (${why})`);
    }
  };

  it("an opt-in only in the merge group's own config, or a plan from the checkout", () => {
    const s = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": OPTED_IN }], { onBase: {} });
    full(plan(s), "mergeQueue applies only to the base commit's config, read with config-source: base");
    full(
      plan(queueCheckout([API_CHANGE]), { source: "workspace" }),
      "mergeQueue applies only to the base commit's config, read with config-source: base"
    );
  });

  it("a malformed or missing base SHA, head SHA or target branch", () => {
    const s = queueCheckout([API_CHANGE]);
    for (const base_sha of ["", s.base.slice(0, 39), s.base.toUpperCase(), "0".repeat(40), 7, null]) {
      // The base config can't be located, so the checkout's config plans: never scoped.
      full(
        plan(s, { payload: payloadFor(s, { group: { base_sha } }) }),
        "mergeQueue applies only to the base commit's config, read with config-source: base"
      );
    }
    for (const group of [
      { head_sha: "" },
      { head_sha: "x" },
      { base_ref: "develop" },
      { base_ref: "refs/tags/develop" },
    ]) {
      full(
        plan(s, { payload: payloadFor(s, { group }) }),
        "the event's merge group base, head or branch is missing or malformed"
      );
    }
    const none = payloadFor(s);
    delete none.merge_group;
    full(
      plan(s, { payload: none }),
      "mergeQueue applies only to the base commit's config, read with config-source: base"
    );
  });

  it("a run, or a checkout, on a commit other than the merge group's head", () => {
    const s = queueCheckout([API_CHANGE, { "apps/web/b.tsx": "b\n" }]);
    full(plan(s, { env: envFor(s, { GITHUB_SHA: s.heads[0] }) }), "the run's commit isn't the merge group's head");
    s.git("checkout", "-q", "--detach", s.heads[0]);
    full(
      plan(s, {
        payload: payloadFor({ base: s.base, head: s.heads[1] }),
        env: envFor({ base: s.base, head: s.heads[1] }),
      }),
      "the checkout isn't the merge group's head commit"
    );
  });

  it("a base commit the clone doesn't have, a base without a config, or a base config that doesn't parse or names a job no job id matches", () => {
    const s = queueCheckout([API_CHANGE]);
    // No repository: nothing to ask the API, so the read fails and nothing leaves the machine.
    const missing = { base: "c".repeat(40), head: s.head };
    full(plan(s, { payload: payloadFor(missing), env: envFor(missing, { GITHUB_REPOSITORY: "" }) }));
    const broken = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": OPTED_IN }], {
      onBase: { ".github/ci-kit.json": "{ not json" },
    });
    full(plan(broken), "mergeQueue applies only to the base commit's config, read with config-source: base");
    const invalid = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": OPTED_IN }], {
      onBase: { ".github/ci-kit.json": configText({ mergeQueue: { plan: "always" } }) },
    });
    full(plan(invalid), "mergeQueue applies only to the base commit's config, read with config-source: base");
    // The job id rule holds on the base's copy too: a job name no workflow job id can match.
    for (const extra of [{ alwaysRun: ["lint $(id)"] }, { planJob: "plan job" }, { release: { jobs: ["a.b"] } }]) {
      const badJob = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": OPTED_IN }], {
        onBase: { ".github/ci-kit.json": configText({ mergeQueue: { plan: "impact" }, ...extra }) },
      });
      full(plan(badJob), "mergeQueue applies only to the base commit's config, read with config-source: base");
    }
    const absent = queueCheckout([{ ...API_CHANGE, ".github/ci-kit.json": OPTED_IN }], {
      onBase: { ".github/ci-kit.json": null },
    });
    full(plan(absent), "mergeQueue applies only to the base commit's config, read with config-source: base");
  });

  it("a merge group into one of fullBranches", () => {
    const s = queueCheckout([API_CHANGE]);
    full(plan(s, { payload: payloadFor(s, { group: { base_ref: "refs/heads/main" } }) }), "merge queue into main");
  });

  it("a base commit with no comparison in the clone (a shallow fetch)", () => {
    const s = queueCheckout([API_CHANGE]);
    const queue = { impact: true, why: "" };
    assert.deepEqual(
      planJobs(IMPACT, { event: "merge_group", changedFiles: null, queue }).reason,
      "no comparison base"
    );
    assert.equal(plan(s).outputs.mode, "impact", "with the base in the clone it scopes");
  });
});

describe("merge queue: the judge", () => {
  const outputs = (mode, run = []) => ({
    mode,
    reason: "test",
    ...Object.fromEntries(PLANNED.map((job) => [job, String(run.includes(job))])),
  });
  const group = { baseSha: SHA_A, headSha: SHA_B, baseRef: "develop" };
  const context = {
    event: "merge_group",
    baseRef: "gh-readonly-queue/develop/pr-7",
    draft: false,
    mergeGroup: group,
    runSha: SHA_B,
    configOrigin: "base",
  };
  const needs = (mode, run, results = {}) => ({
    changes: { result: "success", outputs: outputs(mode, run) },
    build: { result: "success" },
    ...Object.fromEntries([...PLANNED, ...IMPACT.release.jobs].map((job) => [job, { result: "skipped" }])),
    ...Object.fromEntries(run.map((job) => [job, { result: "success" }])),
    ...results,
  });

  it("applies the scoped pull request's checks to an opted-in merge group", () => {
    assert.deepEqual(planProblems(IMPACT, outputs("impact", ["test-api"]), context), []);
    assert.deepEqual(planProblems(IMPACT, outputs("markdown"), context), []);
    assert.equal(verifyResults(IMPACT, needs("impact", ["test-api"]), context).ok, true);
    const failed = verifyResults(IMPACT, needs("impact", ["test-api"], { "test-api": { result: "failure" } }), context);
    assert.equal(failed.ok, false);
    for (const mode of ["draft", "conflict", "remerge"]) {
      assert.notDeepEqual(planProblems(IMPACT, outputs(mode), context), [], mode);
    }
    assert.match(planProblems(IMPACT, outputs("remerge"), context).join(), /disabled since 1\.3\.2/);
  });

  it("requires every job when the judge can't scope the merge group itself", () => {
    const cases = {
      "the config doesn't opt in": [CONFIG, context, ""],
      "the judge read the checkout's config": [
        IMPACT,
        { ...context, configOrigin: "workspace" },
        "config-source: base",
      ],
      "no merge group in the event": [IMPACT, { ...context, mergeGroup: null }, "missing or malformed"],
      "a malformed base": [IMPACT, { ...context, mergeGroup: { ...group, baseSha: "" } }, "missing or malformed"],
      "another commit": [IMPACT, { ...context, runSha: SHA_A }, "isn't the merge group's head"],
      "into a full branch": [
        IMPACT,
        { ...context, mergeGroup: { ...group, baseRef: "main" } },
        "merge queue into main",
      ],
      "a pull request event": [IMPACT, { ...context, event: "push" }, ""],
    };
    for (const [name, [config, ctx, why]] of Object.entries(cases)) {
      const problems = planProblems(config, outputs("impact", ["test-api"]), ctx);
      assert.equal(problems.length, 1, name);
      assert.ok(problems[0].startsWith("mode impact for an event that must run every job"), name);
      assert.ok(problems[0].includes(why), `${name}: ${problems[0]}`);
      const verdict = verifyResults(config, needs("impact", ["test-api"]), ctx);
      assert.equal(verdict.ok, false, name);
      assert.ok(
        verdict.lines.some((line) => /^FAIL test-web: skipped \(required\)/.test(line)),
        name
      );
    }
  });

  it("fails an impact plan judged with the checkout's config, or on another commit", () => {
    const s = queueCheckout([API_CHANGE]);
    const honest = needsFor(plan(s).outputs);
    const fromCheckout = judge(s, honest, { source: "workspace" });
    assert.equal(fromCheckout.status, 1);
    assert.match(
      fromCheckout.stdout,
      /Plan: unusable \(mode impact for an event that must run every job \(mergeQueue applies only/
    );
    const elsewhere = judge(s, honest, { env: envFor(s, { GITHUB_SHA: s.base }) });
    assert.equal(elsewhere.status, 1);
    assert.match(elsewhere.stdout, /the run's commit isn't the merge group's head/);
  });

  it("fails evidence that compared the merge group from another commit, and a plan that skips too much", () => {
    const s = queueCheckout([API_CHANGE, { "docs/worker.md": "# Worker\n" }]);
    const outputs = plan(s, { payload: payloadFor(s, { name: "batched" }) }).outputs;
    const payload = payloadFor(s, { name: "batched" });
    // Compare from the first entry's commit, which hides its api change, and skip test-api.
    const evidence = JSON.parse(outputs.evidence);
    const jobs = { ...JSON.parse(outputs.jobs), "test-api": false };
    const forged = {
      mode: "markdown",
      reason: "forged",
      jobs: JSON.stringify(jobs),
      evidence: evidenceOutputs({ ...evidence, mode: "markdown", jobs, compared: { base: s.heads[0], head: s.head } })
        .evidence,
    };
    const forgedNeeds = needsFor(forged);
    // As on a pull request, plan-evidence off takes a self-consistent plan at its word (RULES.md 30).
    assert.equal(judge(s, forgedNeeds, { payload }).status, 0, "off accepts it, as on a pull request");
    const verified = judge(s, forgedNeeds, { payload, args: ["--plan-evidence", "verify"] });
    assert.equal(verified.status, 1);
    assert.match(verified.stdout, /the plan compared the merge group from a commit other than its base/);
    const uncompared = {
      ...forged,
      evidence: evidenceOutputs({ ...JSON.parse(forged.evidence), compared: null }).evidence,
    };
    const blind = judge(s, needsFor(uncompared), { payload, args: ["--plan-evidence", "verify"] });
    assert.equal(blind.status, 1);
    assert.match(blind.stdout, /the plan scoped the merge group \(markdown\) without comparing it from its base/);
    const skipping = {
      ...outputs,
      jobs: JSON.stringify(jobs),
      evidence: evidenceOutputs({ ...evidence, jobs }).evidence,
    };
    const recomputed = judge(s, needsFor(skipping), { payload, args: ["--plan-evidence", "recompute"] });
    assert.equal(recomputed.status, 1);
    assert.match(recomputed.stdout, /the plan skips test-api, which the judge's own plan \(impact\) runs/);
  });
});

describe("merge queue: the advisory regressions hold", () => {
  it("GHSA-6w26-j475-gv7x: a re-queued group whose tree passed before is planned from its own diff", () => {
    // The fixture keeps the legacy remerge key; it stays ignored on a merge group too.
    const s = queueCheckout([API_CHANGE]);
    assert.ok(JSON.parse(OPTED_IN).remerge, "the base config still carries remerge");
    const first = plan(s);
    const again = plan(s, { env: envFor(s, { GITHUB_RUN_ID: "2003" }) });
    for (const result of [first, again]) {
      assert.equal(result.outputs.mode, "impact");
      assert.match(result.stdout, /"remerge" is disabled since ci-kit 1\.3\.2/);
    }
    assert.notEqual(JSON.parse(first.outputs.evidence).run.runId, JSON.parse(again.outputs.evidence).run.runId);
  });

  it("the base workspace graph: a group that renames the api workspace still runs test-api", () => {
    const s = queueCheckout([{ ...API_CHANGE, "apps/api/package.json": '{"name":"renamed"}\n' }]);
    assert.equal(plan(s).jobs["test-api"], true);
    assert.deepEqual(
      selected(
        planJobs(IMPACT, {
          event: "merge_group",
          changedFiles: ["apps/api/a.ts"],
          workspaces: WORKSPACES,
          queue: { impact: true, why: "" },
        }).jobs
      ),
      ["test-api"]
    );
  });
});
