/**
 * Version skew (#26): whether the protected verifier runs the same ci-kit implementation as the
 * planner of the run it judges.
 *
 * The component-graph reconstruction (src/verify-graph.mjs) was accepted as equal to the planner's
 * graph when both run the same ci-kit. The verifier runs from the default branch's pin, the run's
 * plan job from the workflow's, and the two can differ: an upgrade or a rollback of one without
 * the other, a fork, or two commits that call themselves the same release. So the reconstructed
 * graph stands in for "every job" only when both sides are pinned to one immutable commit of one
 * repository, as each is read from a source the verifier trusts:
 *
 * - the verifier's own commit, from the runner's record of its `uses:` (`GITHUB_ACTION_REPOSITORY`
 *   and `GITHUB_ACTION_REF` in the verifier's job, which runs from the default branch), and only
 *   when that ref is a full commit SHA;
 * - the planner's, from the `uses:` of the plan step in the workflow file the run executed, read
 *   through the API at the run's head, never from the plan's evidence or outputs, which the run
 *   itself writes.
 *
 * A version number is never compared: two commits can report the same one. A tag or branch is
 * never resolved: it can point elsewhere now than when the run started. Anything else (a local
 * action, a reusable workflow, a workflow or plan job that can't be read, more or fewer than one
 * plan step, a commit the verifier doesn't know its own) is a reason, and the verifier then
 * requires every job.
 */

import { ciKitOrigin, isCiKit, jobSteps } from "./plan-job.mjs";
import { readWorkflow, unreadableJob, unreadableStructure } from "./workflow.mjs";

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Printable for a reason: plain characters only, at most `max`, in double quotes (a backtick would be Markdown). */
const shown = (value, max = 80) => {
  const text = String(value ?? "").replace(/[^\x20-\x7e]|["`]/g, "?");
  return `"${text.length > max ? `${text.slice(0, max)}…` : text}"`;
};

/**
 * `{ repository, commit }` for an action at `repository` pinned to `ref`, when `ref` is a full
 * commit SHA (lower case), or null. The repository is compared without case, as GitHub names it.
 */
export function implementationOf(repository, ref) {
  if (!REPOSITORY.test(repository ?? "") || !COMMIT.test(ref ?? "")) {
    return null;
  }
  return { repository: repository.toLowerCase(), commit: ref };
}

/**
 * The verifier's own implementation, from the runner's record of the running action's `uses:`:
 * `GITHUB_ACTION_REPOSITORY` and `GITHUB_ACTION_REF`. Null when either is missing or the ref isn't
 * a full commit SHA (a tag, a branch, or a local action, for which the runner sets neither).
 */
export function verifierImplementation(env = process.env) {
  return implementationOf(env.GITHUB_ACTION_REPOSITORY, env.GITHUB_ACTION_REF);
}

/**
 * The implementation the plan job `planJob` of the workflow `text` runs: `{ implementation }`, or
 * `{ problem }` saying why it can't be established.
 */
export function plannerImplementation(text, planJob) {
  if (typeof text !== "string" || text.trim() === "") {
    return { problem: "the workflow the run executed couldn't be read" };
  }
  let wf;
  try {
    wf = readWorkflow(text);
  } catch {
    return { problem: "the workflow the run executed couldn't be read" };
  }
  if (unreadableStructure(wf).length > 0) {
    return { problem: "ci-kit can't read the structure of the workflow the run executed" };
  }
  const job = wf.jobs.find((entry) => entry.id === planJob);
  if (!job) {
    return { problem: `the workflow the run executed has no plan job ${shown(planJob, 40)}` };
  }
  if (job.inline || unreadableJob(wf, job)) {
    return { problem: `ci-kit can't read plan job ${shown(planJob, 40)}` };
  }
  if (job.keys.has("uses")) {
    return {
      problem: `plan job ${shown(planJob, 40)} calls a reusable workflow, whose planner the verifier can't establish`,
    };
  }
  const steps = jobSteps(wf, job);
  if (steps.some((step) => step.fields === null)) {
    return { problem: `ci-kit can't read every step of plan job ${shown(planJob, 40)}` };
  }
  const plans = steps.filter((step) => isCiKit(step.uses, "plan"));
  if (plans.length !== 1) {
    return {
      problem: `plan job ${shown(planJob, 40)} has ${plans.length === 0 ? "no" : plans.length} ci-kit plan steps, not one`,
    };
  }
  const uses = plans[0].uses;
  const origin = ciKitOrigin(uses);
  if (!origin || origin.local) {
    return {
      problem:
        `the plan step uses ${shown(uses)}, a local action: its implementation is whatever the checkout ` +
        "holds, not a commit the verifier can name",
    };
  }
  const implementation = implementationOf(origin.repository, origin.ref);
  if (!implementation) {
    return {
      problem:
        `the plan step uses ${shown(uses)}: only a full commit SHA names one implementation; ` +
        "a tag or a branch can move",
    };
  }
  return { implementation };
}

/**
 * Why the verifier can't establish that `planJob` of the workflow `text` runs its own
 * implementation `verifier` (`{ repository, commit }`, or null when it isn't known), or "" when
 * both are pinned to the same commit of the same repository.
 */
export function implementationSkew(verifier, text, planJob) {
  const own = verifier && implementationOf(verifier.repository, verifier.commit);
  if (!own) {
    return "the verifier's own implementation isn't pinned to a full commit SHA it can name";
  }
  const planner = plannerImplementation(text, planJob);
  if (planner.problem) {
    return planner.problem;
  }
  const { repository, commit } = planner.implementation;
  if (repository !== own.repository) {
    return `the planner runs ci-kit from ${shown(repository)}, the verifier from ${shown(own.repository)}`;
  }
  if (commit !== own.commit) {
    return `the planner runs ci-kit at ${commit}, the verifier at ${own.commit}`;
  }
  return "";
}
