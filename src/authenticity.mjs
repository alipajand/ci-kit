/**
 * Plan evidence authenticity (`plan-authenticity: api`, #26): did the evidence CI result reads
 * come from ci-kit's plan step, in the plan job, in this run and the attempt that produced the plan
 * job's outputs? Consistency (src/evidence.mjs) shows the evidence names this run, commit and
 * config; it can't tell evidence the plan action wrote from the same bytes written by another step
 * or job. This check reads two things the evidence can't choose:
 *
 * 1. **The workflow the run executed** (`GITHUB_WORKFLOW_REF` at `GITHUB_WORKFLOW_SHA`). Its plan
 *    job must do nothing but check out and plan (src/plan-job.mjs, the same reading as lint's
 *    `plan-isolation`, but no `# ci-kit-ignore` counts here: a pull request could add one); its
 *    `evidence` output must be the plan step's own (`${{ steps.<id>.outputs.evidence }}`); the plan
 *    step must run the same ci-kit as this result step (repository and ref, or both `$/`); and the
 *    result step must take `needs: ${{ toJSON(needs) }}`, so the plan job's outputs reach the judge
 *    as GitHub recorded them, not as a string the workflow wrote. The evidence's `producer` must
 *    then name that job, that step and that action.
 * 2. **The run's jobs, through the API** (`actions: read`). The plan job must be in the run exactly
 *    once, completed and successful, on the run's commit; its latest attempt must be the attempt
 *    the evidence names (outputs from another attempt, earlier or later, are not this plan's); and
 *    its steps, as GitHub ran them, must be the workflow's: `Set up job`, the checkout steps and the
 *    plan step in order, their `Post` steps, `Complete job`, and nothing else.
 *
 * Anything it can't read or match is a problem, and any problem makes the plan unusable, so every
 * job must succeed. What it doesn't prove: that the workflow itself was trusted. A pull request
 * that rewrites the result step can turn this check off with the rest; pair it with code-owner
 * review of `.github/`, a required workflow, or the protected verifier (docs/TRUST_MODEL.md).
 * Nothing here is a signature: an `actions/attest` attestation of the evidence is optional and
 * not read.
 */

import { PRODUCER_KEYS, hasProducer } from "./evidence.mjs";
import { ciKitOrigin, isCiKit, jobSteps, planJobProblems } from "./plan-job.mjs";
import { fieldKeys, readWorkflow, scalarOf, scalarValue, unmodelledIn, unreadableJob } from "./workflow.mjs";

export const PLAN_AUTHENTICITY = ["off", "api"];

const RUN_ID = /^[1-9][0-9]{0,19}$/;
const ATTEMPT = /^[1-9][0-9]{0,8}$/;

/** A value read from the run or the evidence, for a message: JSON, at most 80 characters of it. */
const shown = (value) => JSON.stringify(typeof value === "string" ? value.slice(0, 80) : (value ?? null));

/** `${{ <expression> }}` as a field's exact value, the expression's white space aside. */
const exactly = (expression) => new RegExp(`^\\$\\{\\{\\s*${expression}\\s*\\}\\}$`);

/**
 * Why the evidence's `producer` can't be checked, or "": absent (a planner before 1.7.0 writes
 * none; the v1 contract keeps it optional), or not five strings. `api` never falls back to `off`
 * for evidence without one: it is unusable.
 */
export function producerProblem(evidence) {
  if (!hasProducer(evidence)) {
    return (
      "the evidence names no producer (a plan from ci-kit before 1.7.0): plan-authenticity api needs " +
      "evidence from a ci-kit/plan of the same release as this result step"
    );
  }
  const missing = PRODUCER_KEYS.filter((key) => typeof evidence.producer[key] !== "string");
  return missing.length > 0 ? `the evidence's producer has no ${missing.join(", ")}` : "";
}

/**
 * Where the evidence's provenance fails, or can't be shown. An empty `problems` means the evidence
 * came from the plan step of the plan job, in this run and the attempt the API records for it.
 *
 * @param {object} evidence the parsed, consistent evidence (src/evidence.mjs)
 * @param {{ config: object, workflow: { path: string, text: string | null, error?: string },
 *   jobs: { items: object[], complete: boolean, total: number | null } | { error: string }, env: object }} seen
 *   `workflow`: the run's workflow file as the judge read it (text null when it isn't there);
 *   `jobs`: the run's jobs as the API lists them (`filter=latest`, with the API's `total_count`
 *   as `total`), or why they couldn't be read
 * @returns {{ problems: string[], lines: string[] }}
 */
export function authenticityProblems(evidence, { config, workflow, jobs, env }) {
  const problems = [];
  const lines = [];
  const fail = (problem) => ({ problems: [...problems, problem], lines });
  const planId = config.planJob;

  const unnamed = producerProblem(evidence);
  if (unnamed) {
    return fail(unnamed);
  }
  if (workflow.error || workflow.text === null) {
    return fail(
      `the run's workflow ${workflow.path || "(unknown)"} couldn't be read${workflow.error ? ` (${workflow.error})` : ""}`
    );
  }
  const wf = readWorkflow(workflow.text);
  const planJob = wf.jobs.find((job) => job.id === planId);
  if (!planJob) {
    return fail(`the run's ${workflow.path} has no plan job \`${planId}\``);
  }
  const unread = unreadableJob(wf, planJob) || lineDoubt(wf, planJob);
  if (unread) {
    return fail(`ci-kit can't read plan job \`${planId}\` in the run's ${workflow.path} with certainty (${unread})`);
  }
  for (const { message } of planJobProblems(wf, planId, { requirePlanStep: true })) {
    problems.push(`the plan job does more than check out and plan: ${message}`);
  }
  if (problems.length > 0) {
    return { problems, lines };
  }

  // The plan step, and the wiring from it to this judge.
  const steps = jobSteps(wf, planJob);
  const planStep = steps.find((step) => isCiKit(step.uses, "plan"));
  if (!planStep.id) {
    problems.push(`the plan step in \`${planId}\` has no \`id:\`, so no job output can name it`);
  }
  const output = fieldKeys(wf.lines, planJob.keys.get("outputs")).get("evidence");
  const wired = output ? scalarValue(wf.lines, output) : null;
  if (!planStep.id || wired === null || !exactly(`steps\\.${planStep.id}\\.outputs\\.evidence`).test(wired.trim())) {
    problems.push(
      `plan job \`${planId}\`'s \`evidence\` output isn't \`\${{ steps.${planStep.id || "<id>"}.outputs.evidence }}\`, ` +
        "the plan step's own"
    );
  }
  const judgeJob = wf.jobs.find((job) => job.id === (env.GITHUB_JOB ?? ""));
  const judgeSteps = judgeJob ? jobSteps(wf, judgeJob).filter((step) => isCiKit(step.uses, "result")) : [];
  if (judgeSteps.length !== 1) {
    problems.push(
      `the judge can't find its own result step in the run's ${workflow.path} (job ${shown(env.GITHUB_JOB ?? "")}, ` +
        `${judgeSteps.length} result steps): plan-authenticity api needs exactly one ci-kit result action step ` +
        "(`uses: <owner>/ci-kit/result@<ref>`) in the judge's job, not `ci-kit result` in a `run:` step"
    );
  } else {
    const [judge] = judgeSteps;
    const needs = fieldKeys(wf.lines, judge.fields.get("with")).get("needs");
    const value = needs ? scalarValue(wf.lines, needs) : null;
    if (value === null || !exactly("toJSON\\(\\s*needs\\s*\\)").test(value.trim())) {
      problems.push(
        "the result step's `needs` input isn't `${{ toJSON(needs) }}`, the plan job's outputs as GitHub recorded them"
      );
    }
    const planned = ciKitOrigin(planStep.uses);
    const judged = ciKitOrigin(judge.uses);
    if (planned.local !== judged.local || planned.repository !== judged.repository || planned.ref !== judged.ref) {
      problems.push(
        `the plan step runs ${planStep.uses}, which isn't the ci-kit this result step runs (${judge.uses})`
      );
    }
    // `./<name>` runs whatever each job's checkout holds there, which needn't be the run's commit
    // (a checkout `ref:` or `path:`); `$/<name>` runs the workflow's own commit in both jobs.
    for (const ref of [planStep.uses, judge.uses]) {
      if (ref.startsWith("./")) {
        problems.push(
          `${ref} runs from the job's checkout, which ci-kit can't tie to the run's commit: use \`$/${ref.slice(2)}\`, ` +
            "which runs from the workflow's own commit, or a pinned `<owner>/ci-kit/<name>@<sha>`"
        );
      }
    }
  }

  // The evidence's own claim: the job, the step and the action the workflow says.
  const producer = evidence.producer;
  if (producer.step !== planStep.id) {
    problems.push(`the evidence was written by step ${shown(producer.step)}, not the plan step \`${planStep.id}\``);
  }
  const origin = ciKitOrigin(planStep.uses);
  if (!origin.local && (producer.action !== origin.repository || producer.actionRef !== origin.ref)) {
    problems.push(
      `the evidence was written by action ${shown(`${producer.action}@${producer.actionRef}`)}, not ${planStep.uses}`
    );
  }
  if (problems.length > 0) {
    return { problems, lines };
  }

  // The run's own record of the plan job.
  if (jobs.error) {
    return fail(`the run's jobs couldn't be read (${jobs.error}); the result job's token needs \`actions: read\``);
  }
  // A listing that stopped early, or that holds fewer or more jobs than the API counts, may leave
  // out a second record of the plan job (the verifier's rule, src/verify.mjs).
  if (!jobs.complete || !Number.isSafeInteger(jobs.total) || jobs.items.length !== jobs.total) {
    return fail(
      `the API didn't list every job of the run (${jobs.items?.length ?? 0} of ${Number.isSafeInteger(jobs.total) ? jobs.total : "?"})`
    );
  }
  const display = scalarOf(planJob.keys.get("name")) || planId;
  if (planJob.keys.has("name") && (!scalarOf(planJob.keys.get("name")) || display.includes("${{"))) {
    return fail(`plan job \`${planId}\`'s \`name:\` isn't plain text, so its record can't be told apart`);
  }
  const records = jobs.items.filter((job) => job?.name === display);
  if (records.length !== 1) {
    return fail(`the run lists ${records.length} jobs named ${shown(display)}, not one`);
  }
  const [record] = records;
  const runId = env.GITHUB_RUN_ID ?? "";
  const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
  if (!RUN_ID.test(runId) || record.run_id !== Number(runId)) {
    problems.push(`the plan job's record is of run ${shown(record.run_id ?? null)}, not ${runId || "(unknown)"}`);
  }
  if (record.status !== "completed" || record.conclusion !== "success") {
    problems.push(
      `the plan job's record is ${shown(record.status)}/${shown(record.conclusion)}, not completed/success`
    );
  }
  if (!Number.isSafeInteger(record.run_attempt) || !ATTEMPT.test(attempt) || record.run_attempt > Number(attempt)) {
    problems.push(`the plan job's record is of attempt ${shown(record.run_attempt ?? null)}, not this run's`);
  } else if (String(record.run_attempt) !== producer.attempt) {
    problems.push(
      `the evidence is from attempt ${producer.attempt}, the plan job's outputs from attempt ${record.run_attempt}`
    );
  }
  const commit = evidence.pullRequest?.headSha || env.GITHUB_SHA || "";
  if (record.head_sha !== commit) {
    problems.push(`the plan job ran on ${shown(record.head_sha ?? null)}, not ${commit || "(unknown)"}`);
  }
  const ran = stepsProblem(record.steps, steps, planStep);
  if (ran) {
    problems.push(`the plan job's steps, as GitHub ran them, aren't the workflow's: ${ran}`);
  }
  if (problems.length > 0) {
    return { problems, lines };
  }
  lines.push(
    `Authentic: written by step \`${planStep.id}\` (${planStep.uses}) of job \`${planId}\`, attempt ${record.run_attempt}, ` +
      "which ran only checkout and the plan."
  );
  if (typeof record.runner_group_name === "string" && record.runner_group_name !== "GitHub Actions") {
    lines.push(
      `NOTE the plan job ran in runner group ${shown(record.runner_group_name.slice(0, 60))}: ci-kit can't tell ` +
        "whether that runner was fresh."
    );
  }
  return { problems, lines };
}

/** Why ci-kit can't read some line of `job` with certainty, or "". */
function lineDoubt(wf, job) {
  const at = unmodelledIn(wf, job.line, job.end);
  return at >= 0 ? `line ${at + 1} has ${wf.unmodelled.get(at)}` : "";
}

const DONE = new Set(["success", "skipped"]);

/**
 * Why the API's steps of the plan job aren't the workflow's `steps`, or "". GitHub lists `Set up
 * job`, then each step by its `name:` (`Run <action>` without one), then a `Post` step for each
 * action that has one (`Post <name>`; `Post Run <action>` or `Post <action>` without one), then
 * `Complete job`. Every step finished, and the plan step succeeded.
 */
function stepsProblem(recorded, steps, planStep) {
  if (!Array.isArray(recorded) || recorded.length === 0) {
    return "the API lists none";
  }
  if (recorded.some((step) => !step || typeof step !== "object" || typeof step.name !== "string")) {
    return "the API lists a step without a name";
  }
  const ordered = [...recorded].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  const names = ordered.map((step) => step.name);
  if (names[0] !== "Set up job" || names.at(-1) !== "Complete job") {
    return "they don't start with `Set up job` and end with `Complete job`";
  }
  if (ordered.length < steps.length + 2) {
    return `the API lists ${ordered.length - 2} steps, the workflow ${steps.length}`;
  }
  const main = ordered.slice(1, 1 + steps.length);
  for (const [index, step] of steps.entries()) {
    const ran = main[index];
    const named = step.name ? ran.name === step.name : ran.name.startsWith("Run ");
    if (!named) {
      return `step ${index + 1} is ${shown(ran.name)}, not ${shown(step.name || `Run ${step.uses}`)}`;
    }
    const good = step === planStep ? ran.conclusion === "success" : DONE.has(ran.conclusion);
    if (ran.status !== "completed" || !good) {
      return `${shown(ran.name)} is ${shown(ran.status)}/${shown(ran.conclusion)}`;
    }
  }
  const mains = new Set(main.map((step) => step.name));
  for (const extra of ordered.slice(1 + steps.length, -1)) {
    // An unnamed step's cleanup may be listed as `Post Run <action>` or as `Post <action>`.
    const of = extra.name.slice(5);
    if (!extra.name.startsWith("Post ") || !(mains.has(of) || (!of.startsWith("Run ") && mains.has(`Run ${of}`)))) {
      return `${shown(extra.name)} isn't a step of the workflow`;
    }
    if (extra.status !== "completed" || !DONE.has(extra.conclusion)) {
      return `${shown(extra.name)} is ${shown(extra.status)}/${shown(extra.conclusion)}`;
    }
  }
  for (const edge of [ordered[0], ordered.at(-1)]) {
    if (edge.status !== "completed" || !DONE.has(edge.conclusion)) {
      return `${shown(edge.name)} is ${shown(edge.status)}/${shown(edge.conclusion)}`;
    }
  }
  return "";
}
