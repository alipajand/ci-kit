/**
 * Plan evidence authenticity (#26, `plan-authenticity: api`): the evidence CI result reads must
 * come from ci-kit's plan step, in the plan job of this run and of the attempt GitHub recorded for
 * it, in a plan job that only checks out and plans. Each forgery below is evidence a hostile step
 * or another run could hand the judge; each must make the plan unusable, so every job is required.
 * Also: the evidence is byte-for-byte deterministic for the same inputs.
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { authenticityProblems } from "../src/authenticity.mjs";
import { readRunJobs, runResult } from "../src/commands.mjs";
import { buildEvidence, canonicalJson, digestOf, evidenceOutputs, parseEvidence } from "../src/evidence.mjs";
import { pullRequestCheckout, run } from "./cli.mjs";

const TEMPLATE = readFileSync(join(import.meta.dirname, "../templates/.github/workflows/ci.yml"), "utf8");
const PIN = "0".repeat(40);
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);

/** The environment of the plan step (`producer`) and of the judge (`GITHUB_JOB: result`). */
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
const CONFIG = { planJob: "changes" };

const evidenceFor = (env = PLAN_STEP_ENV) =>
  parseEvidence(
    canonicalJson(
      buildEvidence({
        plan: { mode: "impact", jobs: { "test-api": true, "test-web": false } },
        source: { origin: "base", path: ".github/ci-kit.json", sha: BASE, digest: digestOf("{}") },
        context: { event: "pull_request", baseRef: "develop", draft: false },
        payload: PAYLOAD,
        env,
        checkout: MERGE,
        compared: { base: BASE, head: MERGE },
        changedFiles: ["apps/api/a.ts"],
      })
    )
  ).evidence;

const step = (number, name, conclusion = "success") => ({ number, name, status: "completed", conclusion });

/** The plan job as the API records it after an honest run of the template, with `overrides`. */
const planRecord = (overrides = {}) => ({
  name: "Change impact",
  run_id: 42,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  head_sha: HEAD,
  runner_group_name: "GitHub Actions",
  steps: [
    step(1, "Set up job"),
    step(2, "Checkout repository"),
    step(3, "Plan the jobs"),
    step(5, "Post Checkout repository"),
    step(6, "Complete job"),
  ],
  ...overrides,
});

/** The run's jobs, `filter=latest`: the plan job and two others. */
const jobsWith = (record = planRecord(), others = []) => {
  const items = [
    record,
    { name: "Test (api)", run_id: 42, run_attempt: 1 },
    { name: "CI result", run_id: 42 },
    ...others,
  ];
  return { items, complete: true, total: items.length };
};

const check = ({ evidence = evidenceFor(), text = TEMPLATE, jobs = jobsWith(), env = JUDGE_ENV } = {}) =>
  authenticityProblems(evidence, {
    config: CONFIG,
    workflow: { path: ".github/workflows/ci.yml", text },
    jobs,
    env,
  });

/** The template with `from` replaced by `to` (each must be there). */
function edited(...pairs) {
  let text = TEMPLATE;
  for (let i = 0; i < pairs.length; i += 2) {
    assert.ok(text.includes(pairs[i]), `the template has ${pairs[i]}`);
    text = text.replace(pairs[i], pairs[i + 1]);
  }
  return text;
}

const PLAN_STEP = `      - name: Plan the jobs
        id: plan
        uses: alipajand/ci-kit/plan@${PIN} # vX.Y.Z: replace with a release tag or commit SHA`;

describe("plan evidence authenticity", () => {
  it("accepts the evidence of an honest run of the template, and says why", () => {
    const { problems, lines } = check();
    assert.deepEqual(problems, []);
    assert.deepEqual(lines, [
      `Authentic: written by step \`plan\` (alipajand/ci-kit/plan@${PIN}) of job \`changes\`, attempt 1, ` +
        "which ran only checkout and the plan.",
    ]);
  });

  it("finds evidence written by a step other than the plan action", () => {
    const fromStep = check({ evidence: evidenceFor({ ...PLAN_STEP_ENV, GITHUB_ACTION: "forge" }) });
    assert.match(fromStep.problems.join("\n"), /written by step "forge", not the plan step `plan`/);
    const fromAction = check({
      evidence: evidenceFor({ ...PLAN_STEP_ENV, GITHUB_ACTION_REPOSITORY: "mallory/ci-kit" }),
    });
    assert.match(
      fromAction.problems.join("\n"),
      /written by action "mallory\/ci-kit@0+", not alipajand\/ci-kit\/plan@/
    );
    const fromRef = check({ evidence: evidenceFor({ ...PLAN_STEP_ENV, GITHUB_ACTION_REF: "main" }) });
    assert.match(fromRef.problems.join("\n"), /written by action "alipajand\/ci-kit@main"/);
  });

  it("finds a job output wired to another step, and the step that wrote it", () => {
    // A run step after the plan writes the evidence the job output names.
    const forged = edited(
      "evidence: ${{ steps.plan.outputs.evidence }}",
      "evidence: ${{ steps.forge.outputs.evidence }}",
      PLAN_STEP,
      `${PLAN_STEP}\n\n      - id: forge\n        run: echo "evidence=$FORGED" >> "$GITHUB_OUTPUT"`
    );
    const { problems } = check({ text: forged });
    assert.match(problems.join("\n"), /Step `run` runs in `changes` after the plan/);
    // The wiring alone: no extra step, but the output isn't the plan step's own.
    for (const wiring of [
      "${{ steps.plan.outputs.evidence || 'x' }}",
      "${{ format('{0}', steps.plan.outputs.evidence) }}",
      "steps.plan.outputs.evidence",
    ]) {
      const text = edited("evidence: ${{ steps.plan.outputs.evidence }}", `evidence: ${wiring}`);
      assert.match(check({ text }).problems.join("\n"), /`evidence` output isn't/, wiring);
    }
    const noId = edited("        id: plan\n        uses: alipajand", "        uses: alipajand");
    assert.match(check({ text: noId }).problems.join("\n"), /plan step in `changes` has no `id:`/);
  });

  it("finds a plan job that does more than check out and plan, ignore comments or not", () => {
    const cases = [
      [
        edited(
          "runs-on: ubuntu-24.04\n    timeout-minutes: 5",
          "runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    env:\n      NODE_OPTIONS: --require ./x.js"
        ),
        /sets `env:`/,
      ],
      [
        edited(
          "      contents: read\n      pull-requests: read # the merge-conflict check",
          "      contents: write\n      pull-requests: read"
        ),
        /can write \(contents: write\)/,
      ],
      [
        edited(
          "    runs-on: ubuntu-24.04\n    timeout-minutes: 5",
          "    runs-on: self-hosted # ci-kit-ignore: plan-isolation ephemeral\n    timeout-minutes: 5"
        ),
        /self-hosted/,
      ],
      [
        edited(
          "      - name: Checkout repository\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n          fetch-depth: 0 # the plan diffs",
          "      - run: git config core.hooksPath x\n      - name: Checkout repository\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n          fetch-depth: 0 # the plan diffs"
        ),
        /before the plan/,
      ],
    ];
    for (const [text, pattern] of cases) {
      assert.match(check({ text }).problems.join("\n"), pattern);
    }
  });

  it("finds a judge that doesn't take the plan's outputs as GitHub recorded them", () => {
    const literal = edited("needs: ${{ toJSON(needs) }}", 'needs: \'{"changes":{"result":"success"}}\'');
    assert.match(check({ text: literal }).problems.join("\n"), /`needs` input isn't `\$\{\{ toJSON\(needs\) \}\}`/);
    const otherJudge = check({ env: { ...JUDGE_ENV, GITHUB_JOB: "build" } });
    assert.match(otherJudge.problems.join("\n"), /can't find its own result step .* 0 result steps/);
    // `ci-kit result` in a run step: the message says what the check needs instead.
    const cli = edited(`uses: alipajand/ci-kit/result@${PIN}`, "run: npx ci-kit result --plan-authenticity api");
    assert.match(
      check({ text: cli }).problems.join("\n"),
      /0 result steps\): plan-authenticity api needs exactly one ci-kit result action step .* not `ci-kit result` in a `run:` step/
    );
    const otherCiKit = edited(`ci-kit/plan@${PIN}`, `ci-kit/plan@${"1".repeat(40)}`);
    assert.match(check({ text: otherCiKit }).problems.join("\n"), /isn't the ci-kit this result step runs/);
  });

  it("finds evidence from another run or another attempt", () => {
    assert.match(
      check({ jobs: jobsWith(planRecord({ run_id: 41 })) }).problems.join("\n"),
      /record is of run 41, not 42/
    );
    // The plan job re-ran in attempt 2; the evidence is attempt 1's, replayed.
    const replayed = check({
      jobs: jobsWith(planRecord({ run_attempt: 2 })),
      env: { ...JUDGE_ENV, GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.match(replayed.problems.join("\n"), /evidence is from attempt 1, the plan job's outputs from attempt 2/);
    // A record from an attempt after the judge's own.
    const later = check({
      jobs: jobsWith(planRecord({ run_attempt: 3 })),
      env: { ...JUDGE_ENV, GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.match(later.problems.join("\n"), /record is of attempt 3, not this run's/);
    // An earlier attempt's plan job, kept by a re-run of failed jobs, is this plan.
    const kept = check({
      evidence: evidenceFor(PLAN_STEP_ENV),
      jobs: jobsWith(planRecord({ run_attempt: 1 })),
      env: { ...JUDGE_ENV, GITHUB_RUN_ATTEMPT: "2" },
    });
    assert.deepEqual(kept.problems, []);
  });

  it("finds a plan job that didn't succeed, ran on another commit, or isn't there exactly once", () => {
    assert.match(
      check({ jobs: jobsWith(planRecord({ conclusion: "failure" })) }).problems.join("\n"),
      /"completed"\/"failure", not completed\/success/
    );
    assert.match(
      check({ jobs: jobsWith(planRecord({ status: "in_progress", conclusion: null })) }).problems.join("\n"),
      /not completed\/success/
    );
    assert.match(
      check({ jobs: jobsWith(planRecord({ head_sha: "d".repeat(40) })) }).problems.join("\n"),
      /ran on "d+", not b+/
    );
    assert.match(
      check({ jobs: jobsWith(planRecord(), [planRecord()]) }).problems.join("\n"),
      /lists 2 jobs named "Change impact"/
    );
    assert.match(check({ jobs: { items: [], complete: true, total: 0 } }).problems.join("\n"), /lists 0 jobs/);
    const named = edited("    name: Change impact\n", "    name: ${{ github.event_name }}\n");
    assert.match(check({ text: named }).problems.join("\n"), /`name:` isn't plain text/);
  });

  it("finds steps GitHub ran that the workflow doesn't have", () => {
    const steps = (...names) => jobsWith(planRecord({ steps: names.map((name, i) => step(i + 1, name)) }));
    const cases = [
      [
        steps(
          "Set up job",
          "Checkout repository",
          "Plan the jobs",
          "Run forge",
          "Post Checkout repository",
          "Complete job"
        ),
        /"Run forge" isn't a step of the workflow/,
      ],
      [
        steps("Set up job", "Checkout repository", "Plan the jobs", "Complete job", "Run forge"),
        /don't start with `Set up job` and end with `Complete job`/,
      ],
      [steps("Set up job", "Plan the jobs", "Complete job"), /lists 1 steps, the workflow 2/],
      [
        steps("Set up job", "Checkout repository", "Forge the plan", "Complete job"),
        /step 2 is "Forge the plan", not "Plan the jobs"/,
      ],
      [
        steps("Set up job", "Checkout repository", "Plan the jobs", "Post Plan the jobs", "Post Forge", "Complete job"),
        /"Post Forge" isn't a step/,
      ],
      [jobsWith(planRecord({ steps: [] })), /the API lists none/],
      [jobsWith(planRecord({ steps: [step(1, "Set up job"), { number: 2 }] })), /a step without a name/],
    ];
    for (const [jobs, pattern] of cases) {
      assert.match(check({ jobs }).problems.join("\n"), pattern);
    }
    // An unnamed checkout: `Run <action>`, and its cleanup as `Post Run <action>` or `Post <action>`.
    const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
    const unnamed = edited(`      - name: Checkout repository\n        uses: ${checkout}`, `      - uses: ${checkout}`);
    for (const post of [`Post Run ${checkout}`, `Post ${checkout}`]) {
      const ran = steps("Set up job", `Run ${checkout}`, "Plan the jobs", post, "Complete job");
      assert.deepEqual(check({ text: unnamed, jobs: ran }).problems, [], post);
    }
    assert.match(
      check({
        text: unnamed,
        jobs: steps("Set up job", `Run ${checkout}`, "Plan the jobs", "Post Run Run x", "Complete job"),
      }).problems.join("\n"),
      /"Post Run Run x" isn't a step/
    );
    const skippedPlan = planRecord();
    skippedPlan.steps[2] = step(3, "Plan the jobs", "skipped");
    assert.match(
      check({ jobs: jobsWith(skippedPlan) }).problems.join("\n"),
      /"Plan the jobs" is "completed"\/"skipped"/
    );
  });

  it("fails closed on what it can't read", () => {
    assert.match(
      check({ jobs: { error: "HTTP 403" } }).problems.join("\n"),
      /couldn't be read \(HTTP 403\); .* `actions: read`/
    );
    assert.match(
      check({ jobs: { items: [planRecord()], complete: false, total: 1 } }).problems.join("\n"),
      /didn't list every job/
    );
    // Incomplete pagination: a listing shorter or longer than the API's own count, or without one,
    // may leave out a second record of the plan job.
    const listed = jobsWith();
    for (const total of [listed.items.length + 1, listed.items.length - 1, null, undefined, "4"]) {
      assert.match(
        check({ jobs: { ...listed, total } }).problems.join("\n"),
        /didn't list every job of the run \(\d+ of [\d?]+\)/,
        String(total)
      );
    }
    const unread = authenticityProblems(evidenceFor(), {
      config: CONFIG,
      workflow: { path: ".github/workflows/ci.yml", text: null, error: "git couldn't read it" },
      jobs: jobsWith(),
      env: JUDGE_ENV,
    });
    assert.match(unread.problems.join("\n"), /couldn't be read \(git couldn't read it\)/);
    const noPlanJob = check({ text: TEMPLATE.replace("  changes:\n", "  planner:\n") });
    assert.match(noPlanJob.problems.join("\n"), /has no plan job `changes`/);
    const anchor = edited(
      "    timeout-minutes: 5\n    permissions:",
      "    timeout-minutes: 5\n    defaults: &d\n      run: {}\n    permissions:"
    );
    assert.match(check({ text: anchor }).problems.join("\n"), /can't read plan job `changes`.*with certainty/);
  });

  it("accepts ci-kit's own workflow, which runs its actions from the checkout", () => {
    const own = readFileSync(join(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
    // A local action: GitHub names no action repository or ref for it.
    const evidence = evidenceFor({ ...PLAN_STEP_ENV, GITHUB_ACTION_REPOSITORY: "", GITHUB_ACTION_REF: "" });
    const { problems, lines } = check({ evidence, text: own });
    assert.deepEqual(problems, []);
    assert.match(lines[0], /^Authentic: written by step `plan` \(\$\/plan\) of job `changes`/);
    // `./<name>` runs whatever each job's checkout holds, which ci-kit can't tie to the run's commit.
    const workspace = own.replaceAll("uses: $/plan", "uses: ./plan").replaceAll("uses: $/result", "uses: ./result");
    const fromCheckout = check({ evidence, text: workspace }).problems.join("\n");
    assert.match(fromCheckout, /\.\/plan runs from the job's checkout, .* use `\$\/plan`/);
    assert.match(fromCheckout, /\.\/result runs from the job's checkout/);
    // Mixing a local plan with a released result is two different ci-kits.
    const mixed = own.replace("uses: $/result", `uses: alipajand/ci-kit/result@${PIN}`);
    assert.match(check({ evidence, text: mixed }).problems.join("\n"), /isn't the ci-kit this result step runs/);
  });

  it("notes a runner outside GitHub's hosted pool", () => {
    const { problems, lines } = check({ jobs: jobsWith(planRecord({ runner_group_name: "Default" })) });
    assert.deepEqual(problems, []);
    assert.match(lines[1], /^NOTE the plan job ran in runner group "Default"/);
  });
});

describe("plan evidence authenticity, through CI result", () => {
  /** A pull request on the fixture whose base and merge carry the template's workflow. */
  function scenario() {
    const { root, base, head } = pullRequestCheckout(
      { "apps/api/a.ts": "a\n" },
      { onBase: { ".github/workflows/ci.yml": TEMPLATE } }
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
    const record = planRecord({ run_id: 1001, head_sha: head });
    return { root, head, payload, env: { ...env, GITHUB_JOB: "result" }, outputs: plan.outputs, record };
  }

  /** The needs of a run that followed `outputs`: planned jobs succeeded, skipped ones skipped. */
  function needsFor(outputs) {
    const jobs = JSON.parse(outputs.jobs);
    const planOutputs = { mode: outputs.mode, reason: outputs.reason, evidence: outputs.evidence };
    const needs = { build: { result: "success" }, e2e: { result: "skipped" }, "release-gate": { result: "skipped" } };
    for (const [job, runs] of Object.entries(jobs)) {
      planOutputs[job] = String(runs);
      needs[job] = { result: runs ? "success" : "skipped" };
    }
    return { changes: { result: "success", outputs: planOutputs }, ...needs };
  }

  /** CI result in this process, its log captured, with the run's jobs from `readJobs`. */
  async function judge(s, needs, { readJobs, planEvidence = "verify", planAuthenticity = "api" }) {
    const write = process.stdout.write;
    const previous = process.env.GITHUB_STEP_SUMMARY;
    const logged = [];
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
        readJobs,
      });
      return { code, log: logged.join("") };
    } finally {
      process.stdout.write = write;
      if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = previous;
    }
  }

  it("passes an honest run, reading the workflow from the run's commit", async () => {
    const s = scenario();
    // The working tree's workflow isn't the one the run executed: the judge must not read it.
    writeFileSync(join(s.root, ".github/workflows/ci.yml"), "jobs: {}\n");
    const seen = [];
    const readJobs = async (request) => {
      seen.push(request);
      return jobsWith(s.record);
    };
    const judged = await judge(s, needsFor(s.outputs), { readJobs });
    assert.equal(judged.code, 0, judged.log);
    assert.match(judged.log, /^Authentic: written by step `plan` .* of job `changes`, attempt 1,/m);
    assert.deepEqual(seen, [{ repository: "acme/repo", runId: "1001", token: "" }]);
    const recompute = await judge(s, needsFor(s.outputs), { readJobs, planEvidence: "recompute" });
    assert.equal(recompute.code, 0, recompute.log);
  });

  it("requires every job when the evidence isn't the plan step's: edited, swapped or replayed", async () => {
    const s = scenario();
    const honest = JSON.parse(s.outputs.evidence);
    const skipping = Object.entries(JSON.parse(s.outputs.jobs)).find(([, runs]) => runs)?.[0];
    assert.ok(skipping, "the plan runs at least one job");
    /**
     * The needs of a run whose plan job reported `jobs` (`skipping` skipped) with `evidence`. Only
     * an unusable plan makes the skipped job a failure.
     */
    const withEvidence = (evidence, jobs = evidence.jobs) => {
      const outputs = { ...s.outputs, jobs: JSON.stringify(jobs), evidence: evidenceOutputs(evidence).evidence };
      return { ...needsFor(outputs), [skipping]: { result: "skipped" } };
    };
    const skipped = { ...honest.jobs, [skipping]: false };
    const forgeries = {
      // Self-consistent evidence that another step wrote.
      "another step": [
        { ...honest, jobs: skipped, producer: { ...honest.producer, step: "forge" } },
        /written by step "forge"/,
      ],
      // Fields edited after the plan wrote them: the outputs say skip, the evidence doesn't.
      "edited jobs": [honest, /the evidence says [\w-]+=true, the output says false/, skipped],
      "edited mode": [{ ...honest, mode: "full", jobs: skipped }, /mode/],
      "swapped commit": [{ ...honest, jobs: skipped, checkout: "e".repeat(40) }, /checkout/],
      "swapped config digest": [
        { ...honest, jobs: skipped, config: { ...honest.config, digest: digestOf("{}") } },
        /config\.digest/,
      ],
      "another run": [{ ...honest, jobs: skipped, run: { ...honest.run, runId: "999" } }, /run\.runId/],
      "a later attempt": [
        { ...honest, jobs: skipped, producer: { ...honest.producer, attempt: "2" } },
        /attempt 2, after this one/,
      ],
      "another job": [{ ...honest, jobs: skipped, producer: { ...honest.producer, job: "build" } }, /producer\.job/],
    };
    for (const [name, [evidence, pattern, jobs]] of Object.entries(forgeries)) {
      const judged = await judge(s, withEvidence(evidence, jobs), { readJobs: async () => jobsWith(s.record) });
      assert.equal(judged.code, 1, `${name}: ${judged.log}`);
      assert.match(judged.log, /Plan: unusable/, name);
      assert.match(judged.log, pattern, name);
      assert.match(judged.log, new RegExp(`^FAIL ${skipping}: skipped \\(required\\)$`, "m"), name);
    }
    // Evidence and outputs edited together, every field consistent, its producer the plan step:
    // only a step inside the plan job could write that, and the workflow check above rules such a
    // step out. If one did, recompute finds the plan selects less than the judge's own.
    const consistent = withEvidence({ ...honest, jobs: skipped });
    const readJobs = async () => jobsWith(s.record);
    assert.equal((await judge(s, consistent, { readJobs })).code, 0, "verify: provenance, not content");
    const recomputed = await judge(s, consistent, { readJobs, planEvidence: "recompute" });
    assert.equal(recomputed.code, 1, recomputed.log);
    assert.match(recomputed.log, /Plan: unusable/);
    // The honest evidence, replayed into a re-run whose plan job ran again.
    const rerun = { ...s, env: { ...s.env, GITHUB_RUN_ATTEMPT: "2" } };
    const replayed = await judge(rerun, needsFor(s.outputs), {
      readJobs: async () => jobsWith({ ...s.record, run_attempt: 2 }),
    });
    assert.equal(replayed.code, 1, replayed.log);
    assert.match(replayed.log, /evidence is from attempt 1, the plan job's outputs from attempt 2/);
  });

  it("fails closed when the run's jobs can't be read, and checks its inputs", async () => {
    const s = scenario();
    const judged = await judge(s, needsFor(s.outputs), {
      readJobs: async () => {
        throw new Error("GitHub API: HTTP 403 (Resource not accessible by integration)");
      },
    });
    assert.equal(judged.code, 1, judged.log);
    assert.match(judged.log, /Plan: unusable .*HTTP 403.*`actions: read`/);
    await assert.rejects(
      judge(s, needsFor(s.outputs), { readJobs: async () => jobsWith(s.record), planEvidence: "off" }),
      /plan-authenticity needs plan-evidence verify or recompute/
    );
    await assert.rejects(
      judge(s, needsFor(s.outputs), { readJobs: async () => jobsWith(s.record), planAuthenticity: "attest" }),
      /plan-authenticity must be off or api/
    );
  });

  it("fails closed from the command line when the API is out of reach", () => {
    const s = scenario();
    const env = { ...s.env, NEEDS: JSON.stringify(needsFor(s.outputs)), GITHUB_TOKEN: "t" };
    const args = ["--config-source", "base", "--plan-evidence", "verify"];
    assert.equal(run("result", s.root, { payload: s.payload, env, args }).status, 0, "without the check");
    const unreachable = run("result", s.root, {
      payload: s.payload,
      env: { ...env, GITHUB_API_URL: "https://127.0.0.1:1" },
      args: [...args, "--plan-authenticity", "api"],
    });
    assert.equal(unreachable.status, 1, unreachable.stdout);
    assert.match(unreachable.stdout, /Plan: unusable .*run's jobs couldn't be read/);
    assert.match(unreachable.stdout, /^FAIL .*: skipped \(required\)$/m);
  });
  it("reads the run's jobs for GITHUB_RUN_ID, a string, from the API's jobs list", async () => {
    const asked = [];
    const get = async (path) => {
      asked.push(path);
      return { total_count: 1, jobs: [planRecord()] };
    };
    const listed = await readRunJobs({ repository: "acme/repo", runId: "1001", token: "", get });
    assert.deepEqual(asked, ["/repos/acme/repo/actions/runs/1001/jobs?filter=latest&per_page=100&page=1"]);
    assert.equal(listed.complete, true);
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].name, "Change impact");
    // Every page, until a short one; a run with more pages than the client reads isn't complete.
    const filler = (n) => Array.from({ length: n }, (_, i) => ({ name: `Job ${i}` }));
    const paged = await readRunJobs({
      repository: "acme/repo",
      runId: "1001",
      token: "",
      get: async (path) => ({ total_count: 101, jobs: path.endsWith("page=1") ? filler(100) : [planRecord()] }),
    });
    assert.deepEqual([paged.complete, paged.total, paged.items.length], [true, 101, 101]);
    assert.deepEqual(check({ jobs: paged }).problems, [], "the plan job on the second page");
    const endless = await readRunJobs({
      repository: "acme/repo",
      runId: "1001",
      token: "",
      get: async () => ({ total_count: 5000, jobs: filler(100) }),
    });
    assert.equal(endless.complete, false);
    assert.match(check({ jobs: endless }).problems.join("\n"), /didn't list every job of the run \(1000 of 5000\)/);
    for (const runId of ["", "0", "12a", undefined]) {
      await assert.rejects(readRunJobs({ repository: "acme/repo", runId, token: "", get }), /GITHUB_RUN_ID/);
    }
    assert.equal(asked.length, 1);
  });
});

describe("plan evidence determinism", () => {
  it("is the same bytes for the same inputs, in any order", () => {
    const inputs = (changedFiles, jobs) => ({
      plan: { mode: "impact", jobs },
      source: { origin: "base", path: ".github/ci-kit.json", sha: BASE, digest: digestOf("{}") },
      context: { event: "pull_request", baseRef: "develop", draft: false },
      payload: PAYLOAD,
      env: PLAN_STEP_ENV,
      checkout: MERGE,
      compared: { base: BASE, head: MERGE },
      changedFiles,
    });
    const one = evidenceOutputs(buildEvidence(inputs(["b.ts", "a.ts", "a.ts"], { x: true, a: false })));
    const two = evidenceOutputs(buildEvidence(inputs(["a.ts", "b.ts"], { a: false, x: true })));
    assert.equal(one.evidence, two.evidence);
    assert.equal(one["evidence-digest"], two["evidence-digest"]);
    assert.equal(canonicalJson(JSON.parse(one.evidence)), one.evidence);
  });

  it("is the same bytes from two plan runs of the same commit and run", () => {
    const { root, base, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    const merge = readFileSync(join(root, ".git/HEAD"), "utf8").trim();
    const payload = { pull_request: { draft: false, base: { ref: "develop", sha: base }, head: { sha: head } } };
    const env = { ...PLAN_STEP_ENV, GITHUB_EVENT_NAME: "pull_request", GITHUB_WORKFLOW_SHA: merge, GITHUB_SHA: merge };
    const plans = [1, 2].map(() => run("plan", root, { payload, env, args: ["--config-source", "base"] }));
    assert.equal(plans[0].status, 0, plans[0].stdout);
    assert.equal(plans[0].outputs.evidence, plans[1].outputs.evidence);
    assert.equal(plans[0].outputs["evidence-digest"], plans[1].outputs["evidence-digest"]);
    assert.deepEqual(JSON.parse(plans[0].outputs.evidence).producer, {
      job: "changes",
      attempt: "1",
      step: "plan",
      action: "alipajand/ci-kit",
      actionRef: PIN,
    });
  });
});
