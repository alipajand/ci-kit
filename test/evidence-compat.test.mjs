/**
 * Plan evidence across releases (#26, the compatibility decision on #90). `producer` is additive
 * and optional in the v1 evidence contract (docs/VERSIONING.md): every plan since 1.7.0 writes it,
 * a judge checks it when it is there, and only `plan-authenticity: api` requires it. Evidence
 * without one (a 1.6.0 plan's) is accepted when it is otherwise valid, and every other consistency
 * and recomputation check still applies to it.
 *
 * The 1.6.0 side is 1.6.0's own code: test/fixtures/compat/v1.6.0/src/evidence.mjs is the
 * release's src/evidence.mjs, byte for byte (`git show v1.6.0:src/evidence.mjs`), beside a
 * package.json that gives it the release's version.
 *
 * One existing check matters across releases: since 1.6.0 the judge requires the evidence's
 * `ciKit` to be its own version. A plan and a result of different releases therefore make the plan
 * unusable with `plan-evidence` on, which requires every job (conservative, never skipping more).
 * The tests below hold that to be the only problem such a pair has: never a producer one.
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { authenticityProblems, producerProblem } from "../src/authenticity.mjs";
import { runResult } from "../src/commands.mjs";
import {
  CI_KIT_VERSION,
  buildEvidence,
  canonicalJson,
  coverageProblems,
  digestOf,
  evidenceOutputs,
  evidenceProblems,
  parseEvidence,
} from "../src/evidence.mjs";
import * as v160 from "./fixtures/compat/v1.6.0/src/evidence.mjs";
import { pullRequestCheckout, run } from "./cli.mjs";
import { RAW_FIXTURE } from "./helpers.mjs";

const TEMPLATE = readFileSync(join(import.meta.dirname, "../templates/.github/workflows/ci.yml"), "utf8");
const PIN = "0".repeat(40);
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);

/** A release other than this one, for a plan and a result of different releases. */
const OTHER_RELEASE = CI_KIT_VERSION === "1.6.0" ? "1.7.0" : "1.6.0";
const VERSION_PROBLEM = (planner, judge) => `the planner's ci-kit version is "${planner}", not "${judge}"`;

const RUN_ENV = {
  GITHUB_REPOSITORY: "o/r",
  GITHUB_RUN_ID: "42",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/pull/7/merge",
  GITHUB_WORKFLOW_SHA: MERGE,
  GITHUB_SHA: MERGE,
};
const PLAN_STEP_ENV = {
  ...RUN_ENV,
  GITHUB_JOB: "changes",
  GITHUB_ACTION: "plan",
  GITHUB_ACTION_REPOSITORY: "alipajand/ci-kit",
  GITHUB_ACTION_REF: PIN,
};
const JUDGE_ENV = { ...RUN_ENV, GITHUB_JOB: "result" };
const PAYLOAD = { pull_request: { number: 7, draft: false, base: { ref: "develop", sha: BASE }, head: { sha: HEAD } } };
const CONTEXT = { event: "pull_request", baseRef: "develop", draft: false };
const SOURCE = { origin: "base", path: ".github/ci-kit.json", sha: BASE, digest: digestOf("{}") };
const CONFIG = { planJob: "changes", jobs: { "test-api": {}, "test-web": {} } };
const OUTPUTS = { mode: "impact", "test-api": "true", "test-web": "false" };

/** The same plan, as one release's buildEvidence writes it. */
const inputs = {
  plan: { mode: "impact", jobs: { "test-api": true, "test-web": false } },
  source: SOURCE,
  context: CONTEXT,
  payload: PAYLOAD,
  env: PLAN_STEP_ENV,
  checkout: MERGE,
  compared: { base: BASE, head: MERGE },
  changedFiles: ["apps/api/a.ts"],
};
const current = () => buildEvidence(inputs);
const legacy = () => v160.buildEvidence(inputs);

/** The judge's consistency problems for `evidence`, through its text as the plan job forwards it. */
function judged(
  evidence,
  { env = JUDGE_ENV, outputs = OUTPUTS, parse = parseEvidence, check = evidenceProblems } = {}
) {
  const parsed = parse(canonicalJson(evidence));
  if (parsed.problem) {
    return [parsed.problem];
  }
  return check(parsed.evidence, { config: CONFIG, outputs, source: SOURCE, context: CONTEXT, payload: PAYLOAD, env });
}

/** What a judge of `judge`'s release finds when the evidence's planner is `planner`'s. */
const acrossReleases = (planner, judge) => (planner === judge ? [] : [VERSION_PROBLEM(planner, judge)]);

describe("plan evidence across releases: the evidence", () => {
  it("is 1.6.0's evidence with one more key, producer, and the same bytes otherwise", () => {
    const { producer, ...rest } = current();
    assert.deepEqual(Object.keys(producer).sort(), ["action", "actionRef", "attempt", "job", "step"]);
    assert.deepEqual({ ...rest, ciKit: v160.CI_KIT_VERSION }, legacy());
    assert.equal(v160.CI_KIT_VERSION, "1.6.0");
  });

  it("from a 1.6.0 plan is read by this judge, authenticity off: producer is optional", () => {
    // Only the existing version check can tell the releases apart, and it fails closed.
    assert.deepEqual(judged(legacy()), acrossReleases("1.6.0", CI_KIT_VERSION));
    // The same plan with the judge's own version: otherwise valid, so accepted.
    assert.deepEqual(judged({ ...legacy(), ciKit: CI_KIT_VERSION }), []);
    // And a plan of another release, whichever this one is: unusable, for that reason alone.
    assert.deepEqual(judged({ ...legacy(), ciKit: OTHER_RELEASE }), [VERSION_PROBLEM(OTHER_RELEASE, CI_KIT_VERSION)]);
  });

  it("from this plan is read by a 1.6.0 judge, which ignores producer", () => {
    const by160 = { parse: v160.parseEvidence, check: v160.evidenceProblems };
    assert.equal(v160.parseEvidence(canonicalJson(current())).problem, undefined);
    assert.deepEqual(judged(current(), by160), acrossReleases(CI_KIT_VERSION, "1.6.0"));
    assert.deepEqual(judged({ ...current(), ciKit: "1.6.0" }, by160), []);
    // A 1.6.0 judge with recompute reads the changed-file digest, which is unchanged.
    const recomputed = { mode: "impact", jobs: { "test-api": true, "test-web": false } };
    assert.deepEqual(v160.coverageProblems(recomputed, OUTPUTS, current(), current().changes), []);
    assert.deepEqual(coverageProblems(recomputed, OUTPUTS, legacy(), legacy().changes), []);
  });

  it("without producer is held to every other consistency check, as with one", () => {
    const withProducer = current();
    const { producer: _, ...without } = withProducer;
    const edits = {
      "another run": (e) => ({ ...e, run: { ...e.run, runId: "999" } }),
      "another workflow": (e) => ({ ...e, run: { ...e.run, workflowRef: "o/r/.github/workflows/x.yml@refs/heads/x" } }),
      "another commit": (e) => ({ ...e, checkout: "e".repeat(40) }),
      "another repository": (e) => ({ ...e, run: { ...e.run, repository: "o/fork" } }),
      "another event": (e) => ({ ...e, event: { ...e.event, name: "push" } }),
      "another base": (e) => ({ ...e, event: { ...e.event, baseRef: "main" } }),
      "a draft": (e) => ({ ...e, event: { ...e.event, draft: true } }),
      "another pull request": (e) => ({ ...e, pullRequest: { ...e.pullRequest, headSha: "f".repeat(40) } }),
      "another config": (e) => ({ ...e, config: { ...e.config, digest: digestOf("x") } }),
      "another mode": (e) => ({ ...e, mode: "full" }),
      "other jobs": (e) => ({ ...e, jobs: { ...e.jobs, "test-web": true } }),
      "another ci-kit": (e) => ({ ...e, ciKit: OTHER_RELEASE }),
      "another compared head": (e) => ({ ...e, compared: { ...e.compared, head: "e".repeat(40) } }),
    };
    for (const [name, edit] of Object.entries(edits)) {
      const found = judged(edit(without));
      assert.notDeepEqual(found, [], name);
      assert.deepEqual(found, judged(edit(withProducer)), name);
    }
    // Not canonical, another evidence version, or missing a required key: unusable either way.
    assert.match(parseEvidence(JSON.stringify(without, null, 1)).problem, /canonical/);
    assert.match(judged({ ...without, v: 2 })[0], /version 2/);
    for (const key of ["ciKit", "run", "event", "config", "jobs"]) {
      const { [key]: __, ...missing } = without;
      assert.match(judged(missing)[0], /missing ciKit, run, event, config or jobs|isn't a string/, key);
    }
  });

  it("with a producer that is there must be whole, and is checked, authenticity off", () => {
    const evidence = current();
    for (const producer of [null, [], "plan", 1, {}, { ...evidence.producer, step: 7 }]) {
      const { job, ...short } = evidence.producer;
      for (const bad of [producer, short]) {
        assert.match(judged({ ...evidence, producer: bad })[0], /producer/, JSON.stringify(bad));
      }
    }
    // Forged: another job, an attempt that isn't one, a later attempt (a replay into an earlier one).
    const forged = (producer, env) => judged({ ...evidence, producer: { ...evidence.producer, ...producer } }, { env });
    assert.deepEqual(forged({ job: "build" }), ['producer.job is "build", not "changes"']);
    for (const attempt of ["", "0", "01", "x", "1.0"]) {
      assert.match(forged({ attempt }).join("\n"), /not a run attempt/, attempt);
    }
    assert.deepEqual(forged({ attempt: "2" }), ["the evidence is from attempt 2, after this one (1)"]);
    assert.deepEqual(forged({ attempt: "1" }, { ...JUDGE_ENV, GITHUB_RUN_ATTEMPT: "3" }), [], "an earlier attempt");
    // The judge's own attempt is needed to check a producer's, not to read evidence without one.
    const { GITHUB_RUN_ATTEMPT: ___, ...noAttempt } = JUDGE_ENV;
    assert.match(judged(evidence, { env: noAttempt }).join("\n"), /GITHUB_RUN_ATTEMPT/);
    const { producer: ____, ...without } = evidence;
    assert.deepEqual(judged(without, { env: noAttempt }), []);
  });

  it("without producer is never authentic: plan-authenticity api requires it, whole", () => {
    const { producer, ...without } = current();
    assert.match(producerProblem(without), /names no producer \(a plan from ci-kit before 1\.7\.0\)/);
    assert.equal(producerProblem(current()), "");
    assert.match(
      producerProblem({ ...without, producer: { job: "changes" } }),
      /has no attempt, step, action, actionRef/
    );
    const seen = {
      config: CONFIG,
      workflow: { path: ".github/workflows/ci.yml", text: TEMPLATE },
      jobs: { items: [], complete: true, total: 0 },
      env: JUDGE_ENV,
    };
    // The first problem, before anything else is read: no fall back to `off`.
    assert.deepEqual(authenticityProblems(without, seen).problems, [producerProblem(without)]);
    assert.deepEqual(authenticityProblems({ ...without, producer: null }, seen).problems, [
      producerProblem({ ...without, producer: null }),
    ]);
    const unfinished = { ...without, producer: { ...producer, step: undefined } };
    assert.match(authenticityProblems(unfinished, seen).problems[0], /has no step/);
  });
});

describe("plan evidence across releases, through CI result", () => {
  /**
   * A pull request on the fixture that changes apps/api, whose base and merge carry the template's
   * workflow, and the base's config (with `exactPlan` when asked). The plan is this release's,
   * run as the template's plan step.
   */
  function scenario({ exactPlan = false } = {}) {
    const config = exactPlan ? { ...RAW_FIXTURE, exactPlan: true } : RAW_FIXTURE;
    const { root, base, head } = pullRequestCheckout(
      { "apps/api/a.ts": "a\n" },
      { onBase: { ".github/workflows/ci.yml": TEMPLATE, ".github/ci-kit.json": `${JSON.stringify(config)}\n` } }
    );
    const merge = readFileSync(join(root, ".git/HEAD"), "utf8").trim();
    const payload = { pull_request: { draft: false, base: { ref: "develop", sha: base }, head: { sha: head } } };
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "acme/repo",
      GITHUB_RUN_ID: "1001",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
      GITHUB_WORKFLOW_SHA: merge,
      GITHUB_SHA: merge,
    };
    const planEnv = {
      ...env,
      GITHUB_JOB: "changes",
      GITHUB_ACTION: "plan",
      GITHUB_ACTION_REPOSITORY: "alipajand/ci-kit",
      GITHUB_ACTION_REF: PIN,
    };
    const plan = run("plan", root, { payload, env: planEnv, args: ["--config-source", "base"] });
    assert.equal(plan.status, 0, plan.stdout);
    assert.equal(plan.outputs.mode, "impact", "a scoped plan");
    const skipped = Object.entries(JSON.parse(plan.outputs.jobs)).filter(([, runs]) => !runs);
    assert.ok(skipped.length > 0, "the plan legitimately skips a job");
    const record = {
      name: "Change impact",
      run_id: 1001,
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
      head_sha: head,
      runner_group_name: "GitHub Actions",
      steps: ["Set up job", "Checkout repository", "Plan the jobs", "Post Checkout repository", "Complete job"].map(
        (name, i) => ({ number: i + 1, name, status: "completed", conclusion: "success" })
      ),
    };
    const items = [record, { name: "CI result", run_id: 1001 }];
    return {
      root,
      payload,
      env: { ...env, GITHUB_JOB: "result" },
      outputs: plan.outputs,
      skipped: skipped.map(([job]) => job),
      readJobs: async () => ({ items, complete: true, total: items.length }),
    };
  }

  /** The plan's outputs with its evidence replaced: `edit` gets the parsed evidence. */
  function withEvidence(outputs, edit) {
    return { ...outputs, evidence: evidenceOutputs(edit(JSON.parse(outputs.evidence))).evidence };
  }
  /** 1.6.0's evidence for the same plan: this plan's, without producer, by 1.6.0's version. */
  const as160 = ({ producer: _, ...rest }) => ({ ...rest, ciKit: "1.6.0" });
  /** Evidence without producer that is otherwise valid for this judge. */
  const withoutProducer = ({ producer: _, ...rest }) => rest;

  /** The needs of a run that followed `outputs`; `ran` lists skipped jobs that ran anyway. */
  function needsFor(outputs, { ran = [] } = {}) {
    const jobs = JSON.parse(outputs.jobs);
    const planOutputs = { mode: outputs.mode, reason: outputs.reason, evidence: outputs.evidence };
    const needs = { build: { result: "success" }, e2e: { result: "skipped" }, "release-gate": { result: "skipped" } };
    for (const [job, runs] of Object.entries(jobs)) {
      planOutputs[job] = String(runs);
      needs[job] = { result: runs || ran.includes(job) ? "success" : "skipped" };
    }
    return { changes: { result: "success", outputs: planOutputs }, ...needs };
  }

  /** CI result in this process, its log captured; counts the jobs API reads. */
  async function judge(s, needs, { planEvidence = "verify", planAuthenticity = "off" } = {}) {
    const write = process.stdout.write;
    const previous = process.env.GITHUB_STEP_SUMMARY;
    const logged = [];
    let reads = 0;
    process.env.GITHUB_STEP_SUMMARY = join(s.root, ".summary");
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, "");
    process.stdout.write = (chunk) => logged.push(String(chunk)) > 0;
    try {
      const code = await runResult({
        root: s.root,
        configPath: ".github/ci-kit.json",
        configSource: "base",
        token: "",
        needsJson: JSON.stringify(needs),
        sha: "",
        payload: s.payload,
        planEvidence,
        planAuthenticity,
        env: s.env,
        readJobs: async (request) => {
          reads += 1;
          return s.readJobs(request);
        },
      });
      return { code, log: logged.join(""), reads };
    } finally {
      process.stdout.write = write;
      if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = previous;
    }
  }

  const requiredSkip = (job) => new RegExp(`^FAIL ${job}: skipped \\(required\\)$`, "m");

  for (const exactPlan of [false, true]) {
    describe(`exactPlan ${exactPlan ? "on" : "off"}`, () => {
      it("1.6.0 plan, this result, authenticity off: verify and recompute accept it when otherwise valid", async () => {
        const s = scenario({ exactPlan });
        const legacyOutputs = withEvidence(s.outputs, withoutProducer);
        for (const planEvidence of ["verify", "recompute"]) {
          const scoped = await judge(s, needsFor(legacyOutputs), { planEvidence });
          assert.equal(scoped.code, 0, `${planEvidence}: ${scoped.log}`);
          assert.doesNotMatch(scoped.log, /Plan: unusable/);
          assert.match(scoped.log, new RegExp(`^Evidence: sha256:[0-9a-f]{64} \\(${planEvidence}\\)\\.$`, "m"));
          if (exactPlan) {
            // exactPlan still holds: a job the plan deselected must not run.
            const extra = await judge(s, needsFor(legacyOutputs, { ran: [s.skipped[0]] }), { planEvidence });
            assert.equal(extra.code, 1, extra.log);
            assert.match(extra.log, new RegExp(`^FAIL ${s.skipped[0]}: success \\(deselected by the plan\\)$`, "m"));
          }
        }
        // 1.6.0's own version: the existing check makes it unusable when the releases differ,
        // so every job is required. It never passes a skipped job.
        const released = withEvidence(s.outputs, as160);
        const across = await judge(s, needsFor(released), { planEvidence: "verify" });
        if (CI_KIT_VERSION === "1.6.0") {
          assert.equal(across.code, 0, across.log);
        } else {
          assert.equal(across.code, 1, across.log);
          assert.match(across.log, /Plan: unusable .*the planner's ci-kit version is "1\.6\.0"/);
          assert.doesNotMatch(across.log, /producer/);
          assert.match(across.log, requiredSkip(s.skipped[0]));
        }
      });

      it("a plan of another release is unusable by the version check alone: every job, never fewer", async () => {
        const s = scenario({ exactPlan });
        const other = withEvidence(s.outputs, (e) => ({ ...withoutProducer(e), ciKit: OTHER_RELEASE }));
        for (const planEvidence of ["verify", "recompute"]) {
          const scoped = await judge(s, needsFor(other), { planEvidence });
          assert.equal(scoped.code, 1, scoped.log);
          assert.match(scoped.log, new RegExp(`Plan: unusable .*${VERSION_PROBLEM(OTHER_RELEASE, CI_KIT_VERSION)}`));
          assert.doesNotMatch(scoped.log, /producer/);
          assert.match(scoped.log, requiredSkip(s.skipped[0]));
          // Every job ran: the conservative fallback passes, unless exactPlan requires a usable plan.
          const everything = await judge(s, needsFor(other, { ran: s.skipped }), { planEvidence });
          assert.equal(everything.code, exactPlan ? 1 : 0, everything.log);
        }
      });

      it("1.6.0 plan, this result, authenticity api: unusable, never judged as off, nothing read", async () => {
        const s = scenario({ exactPlan });
        const legacyOutputs = withEvidence(s.outputs, withoutProducer);
        for (const planEvidence of ["verify", "recompute"]) {
          const scoped = await judge(s, needsFor(legacyOutputs), { planEvidence, planAuthenticity: "api" });
          assert.equal(scoped.code, 1, scoped.log);
          assert.match(scoped.log, /Plan: unusable .*names no producer/);
          assert.match(scoped.log, requiredSkip(s.skipped[0]));
          assert.equal(scoped.reads, 0, "the jobs API isn't read for evidence it can't check");
          const everything = await judge(s, needsFor(legacyOutputs, { ran: s.skipped }), {
            planEvidence,
            planAuthenticity: "api",
          });
          assert.equal(everything.code, exactPlan ? 1 : 0, everything.log);
          if (exactPlan) {
            assert.match(everything.log, /exactPlan requires a successful plan with usable outputs/);
          }
        }
        // Malformed or incomplete producer metadata: unusable too.
        for (const producer of [null, "plan", { job: "changes" }]) {
          const bad = withEvidence(s.outputs, (e) => ({ ...e, producer }));
          const judgedBad = await judge(s, needsFor(bad), { planAuthenticity: "api" });
          assert.equal(judgedBad.code, 1, judgedBad.log);
          assert.match(judgedBad.log, /Plan: unusable .*producer/, JSON.stringify(producer));
        }
      });

      it("this plan and this result, authenticity api: a scoped plan with skipped jobs passes", async () => {
        const s = scenario({ exactPlan });
        for (const planEvidence of ["verify", "recompute"]) {
          const scoped = await judge(s, needsFor(s.outputs), { planEvidence, planAuthenticity: "api" });
          assert.equal(scoped.code, 0, scoped.log);
          assert.match(scoped.log, /^Authentic: written by step `plan` .* of job `changes`, attempt 1,/m);
          // A legitimately skipped job passes: "not needed", or under exactPlan "deselected".
          const skippedLine = exactPlan
            ? `skip ${s.skipped[0]}: skipped \\(deselected by the plan\\)`
            : `ok   ${s.skipped[0]}: skipped \\(not needed\\)`;
          assert.match(scoped.log, new RegExp(`^${skippedLine}$`, "m"));
          assert.equal(scoped.reads, 1);
        }
        // Forged and replayed producers stay unusable.
        const forgeries = {
          "another step": [(e) => ({ ...e, producer: { ...e.producer, step: "forge" } }), /written by step "forge"/],
          "another job": [(e) => ({ ...e, producer: { ...e.producer, job: "build" } }), /producer\.job/],
          "a later attempt": [(e) => ({ ...e, producer: { ...e.producer, attempt: "2" } }), /after this one/],
          "another action": [
            (e) => ({ ...e, producer: { ...e.producer, action: "evil/ci-kit" } }),
            /written by action "evil\/ci-kit@/,
          ],
        };
        for (const [name, [edit, pattern]] of Object.entries(forgeries)) {
          const forged = await judge(s, needsFor(withEvidence(s.outputs, edit)), { planAuthenticity: "api" });
          assert.equal(forged.code, 1, `${name}: ${forged.log}`);
          assert.match(forged.log, pattern, name);
          assert.match(forged.log, requiredSkip(s.skipped[0]), name);
        }
        // This plan's evidence replayed into a re-run whose plan job ran again.
        const rerun = {
          ...s,
          env: { ...s.env, GITHUB_RUN_ATTEMPT: "2" },
          readJobs: async () => {
            const listed = await s.readJobs();
            return { ...listed, items: [{ ...listed.items[0], run_attempt: 2 }, ...listed.items.slice(1)] };
          },
        };
        const replayed = await judge(rerun, needsFor(s.outputs), { planAuthenticity: "api" });
        assert.equal(replayed.code, 1, replayed.log);
        assert.match(replayed.log, /evidence is from attempt 1, the plan job's outputs from attempt 2/);
      });

      it("authenticity api fails closed without actions: read, on an API error or a partial listing", async () => {
        const s = scenario({ exactPlan });
        const failures = {
          "no actions: read": [
            async () => {
              throw new Error("GitHub API: HTTP 403 (Resource not accessible by integration)");
            },
            /HTTP 403.*`actions: read`/,
          ],
          "a server error": [
            async () => {
              throw new Error("GitHub API: HTTP 502");
            },
            /HTTP 502/,
          ],
          "a listing that stopped early": [
            async () => ({ ...(await s.readJobs()), complete: false }),
            /didn't list every job/,
          ],
          "fewer jobs than the API counts": [
            async () => ({ ...(await s.readJobs()), total: 3 }),
            /didn't list every job of the run \(2 of 3\)/,
          ],
        };
        for (const [name, [readJobs, pattern]] of Object.entries(failures)) {
          const failed = await judge({ ...s, readJobs }, needsFor(s.outputs), { planAuthenticity: "api" });
          assert.equal(failed.code, 1, `${name}: ${failed.log}`);
          assert.match(failed.log, pattern, name);
          assert.match(failed.log, requiredSkip(s.skipped[0]), name);
        }
        // Off by default, and never turned on or off by the evidence: the same run passes off.
        assert.equal((await judge(s, needsFor(s.outputs))).code, 0);
      });
    });
  }

  it("recompute still catches a forged plan without producer that verify can't", async () => {
    const s = scenario();
    const [selected] = Object.entries(JSON.parse(s.outputs.jobs)).find(([, runs]) => runs);
    const jobs = { ...JSON.parse(s.outputs.jobs), [selected]: false };
    const forged = {
      ...s.outputs,
      jobs: JSON.stringify(jobs),
      evidence: evidenceOutputs({ ...withoutProducer(JSON.parse(s.outputs.evidence)), jobs }).evidence,
    };
    // The documented limitation of verify, with or without producer.
    assert.equal((await judge(s, needsFor(forged))).code, 0);
    const recomputed = await judge(s, needsFor(forged), { planEvidence: "recompute" });
    assert.equal(recomputed.code, 1, recomputed.log);
    assert.match(recomputed.log, new RegExp(`Plan: unusable .*the plan skips ${selected}`));
    assert.match(recomputed.log, requiredSkip(selected));
  });

  it("from the command line, authenticity api with a 1.6.0 plan requires every job", () => {
    const s = scenario();
    const legacyOutputs = withEvidence(s.outputs, withoutProducer);
    const env = { ...s.env, NEEDS: JSON.stringify(needsFor(legacyOutputs)), GITHUB_API_URL: "https://127.0.0.1:1" };
    const args = ["--config-source", "base", "--plan-evidence", "verify"];
    assert.equal(run("result", s.root, { payload: s.payload, env, args }).status, 0, "authenticity off");
    const api = run("result", s.root, { payload: s.payload, env, args: [...args, "--plan-authenticity", "api"] });
    assert.equal(api.status, 1, api.stdout);
    assert.match(api.stdout, /Plan: unusable .*names no producer/);
    assert.match(api.stdout, requiredSkip(s.skipped[0]));
  });
});
