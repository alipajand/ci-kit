/**
 * What the plan job may do (RULES.md rule 29): check out the repository and run ci-kit's plan
 * action, nothing else. Three readers share this analysis, so they can't disagree about which
 * plan job is safe:
 *
 * - `ci-kit lint`'s `plan-isolation` rule, on every workflow it lints (an inline
 *   `# ci-kit-ignore: plan-isolation <reason>` silences a finding there);
 * - the plan evidence's authenticity check (`plan-authenticity: api`, src/authenticity.mjs), on
 *   the workflow the run executed. It honours no ignore comment: a pull request could add one;
 * - the protected verifier (src/verify.mjs), which notes an unsafe plan job of the base's
 *   workflow. Its verdict uses its own plan, never the plan job's outputs, so the note changes
 *   nothing it decides.
 *
 * Why each shape is unsafe: the plan's outputs decide which jobs run, and the judge can only
 * show that they came from the plan action when nothing else in the job could have written them
 * or changed what the action read or ran. A step before the plan can rewrite the config, the
 * clone, the event file or the downloaded action itself; a step after it can be what a job output
 * names instead; `env:` reaches the action's own process (`NODE_OPTIONS=--require …` loads code
 * into it); a container image chooses the programs the action runs with; a matrix runs several
 * plans whose outputs overwrite one another; a write token in a job that runs nothing else is
 * privilege nobody needs; and a self-hosted runner can keep files and processes from an earlier
 * job.
 */

import { fieldKeys, listOf, readableMapping, scalarOf, stepFields, valueOf } from "./workflow.mjs";

/**
 * Whether `ref` is ci-kit's `name` action (`plan`, `result`): `<owner>/ci-kit/<name>@<ref>`, or
 * `$/<name>` and `./<name>` in ci-kit's own repository. A local `./tools/plan` isn't. GitHub reads
 * an owner and a repository name whatever their case, so `<owner>/CI-Kit/<name>@<ref>` is one too;
 * the action's path is a file path, read as written.
 */
export const isCiKit = (ref, name) => {
  const remote = /^[\w.-]+\/([\w.-]+)\/([\w-]+)@[\w./-]+$/.exec(ref ?? "");
  return remote
    ? remote[1].toLowerCase() === "ci-kit" && remote[2] === name
    : ref === `$/${name}` || ref === `./${name}`;
};

/**
 * Which ci-kit a `uses:` reference runs: `{ repository, ref }` for `<owner>/ci-kit/<name>@<ref>`,
 * `{ local: true }` for `$/<name>` or `./<name>`, null for anything else.
 */
export function ciKitOrigin(ref) {
  // The repository as the workflow writes it: a caller that compares it with the runner's own
  // name for the action does so exactly, and a difference in case fails that comparison closed.
  const remote = /^([\w.-]+\/([\w.-]+))\/[\w-]+@([\w./-]+)$/.exec(ref ?? "");
  if (remote && remote[2].toLowerCase() === "ci-kit") {
    return { repository: remote[1], ref: remote[3], local: false };
  }
  return /^[$.]\/[\w-]+$/.test(ref ?? "") ? { repository: "", ref: "", local: true } : null;
}

/**
 * The steps of `job`, in order: { line (0-based), fields, uses, name, id }. `fields` is null for
 * a step ci-kit can't read (stepFields); its `uses`, `name` and `id` are then empty.
 */
export function jobSteps(wf, job) {
  const steps = job?.keys.get("steps");
  if (!steps) {
    return [];
  }
  const starts = [];
  let indent = Infinity;
  for (let i = steps.line + 1; i < steps.end; i++) {
    const line = wf.lines[i];
    if (line.trimStart().startsWith("- ")) {
      const at = line.length - line.trimStart().length;
      if (at < indent) {
        indent = at;
        starts.length = 0;
      }
      if (at === indent) {
        starts.push(i);
      }
    }
  }
  return starts.map((start) => {
    // A step read from its own keys only: a `uses:` line inside a multiline name isn't its action.
    const fields = stepFields(wf.lines, start);
    return {
      line: start,
      fields,
      uses: scalarOf(fields?.get("uses")),
      name: scalarOf(fields?.get("name")),
      id: scalarOf(fields?.get("id")),
    };
  });
}

/** A step's name for a message: its `name:`, its action, or `run`. */
const label = (step) => step.name || step.uses || "run";

/**
 * Environment variables that change the code the plan action runs or what git shows it, set for
 * every job: a loader (`NODE_OPTIONS`, `LD_PRELOAD`), the search path for the programs it runs
 * (`PATH`: a `git` from the checkout), a shell's start-up file, or git's own (`GIT_DIR`,
 * `GIT_CONFIG_*`, `GIT_EXEC_PATH`). Any case: Windows reads `Path` as `PATH`.
 */
const LOADERS =
  /^(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_[A-Z_]+|PATH|BASH_ENV|ENV|GIT_[A-Z0-9_]+)$/i;

const SELF_HOSTED = /(?:^|[\s,[\-"'])self-hosted(?:$|[\s,\]"'])/;

/**
 * A GitHub-hosted runner's label (`ubuntu-24.04`, `windows-11-arm`, `macos-15-xlarge`). A group, a
 * custom label or an expression could reach a self-hosted runner, so ci-kit can't call it hosted.
 */
const HOSTED = /^(?:ubuntu|windows|macos)-(?:latest|slim|\d+(?:\.\d+)?)(?:-(?:arm|arm64|intel|large|xlarge))?$/;

/**
 * Every way plan job `jobId` of workflow `wf` does more than check out and run ci-kit's plan
 * action, as [{ line (0-based), message }], in the order of the file. Empty when the job isn't
 * there (the `plan-job` rule reports that). With `requirePlanStep`, a job without a plan step is
 * one too; lint leaves that to the rules that read the plan's outputs.
 */
export function planJobProblems(wf, jobId, { requirePlanStep = false } = {}) {
  const job = wf.jobs.find((entry) => entry.id === jobId);
  if (!job) {
    return [];
  }
  const found = [];
  const add = (line, message) => found.push({ line, message });
  if (job.inline) {
    add(job.line, `Plan job \`${jobId}\` is \`${job.inline}\`, not a block mapping ci-kit can read.`);
    return found;
  }
  if (job.keys.has("uses")) {
    add(job.keys.get("uses").line, `Plan job \`${jobId}\` calls a reusable workflow: ci-kit can't see its steps.`);
  }
  const why = {
    env: "its process inherits the variables, and `NODE_OPTIONS` can load code into the plan action",
    container: "the image chooses the programs the plan action runs with",
    strategy: "a matrix runs several plans, and whichever finishes last writes the job's outputs",
    services: "service containers run other code beside the plan, and can share the runner's files",
  };
  for (const [key, reason] of Object.entries(why)) {
    if (job.keys.has(key)) {
      add(job.keys.get(key).line, `Plan job \`${jobId}\` sets \`${key}:\`: ${reason}. Move it to another job.`);
    }
  }

  const runsOn = job.keys.get("runs-on");
  const labels = runsOn ? listOf(runsOn) : null;
  if (runsOn && SELF_HOSTED.test(valueOf(runsOn))) {
    add(
      runsOn.line,
      `Plan job \`${jobId}\` runs on a self-hosted runner, which can keep files and processes from an earlier ` +
        "job. Plan on a GitHub-hosted runner, or add `# ci-kit-ignore: plan-isolation <reason>` for an ephemeral one."
    );
  } else if (runsOn && !(labels?.length === 1 && HOSTED.test(labels[0]))) {
    add(
      runsOn.line,
      `ci-kit can't tell that plan job \`${jobId}\`'s \`runs-on:\` is a GitHub-hosted runner: a group, a custom ` +
        "label or an expression can select a self-hosted one. Plan on one GitHub-hosted label such as " +
        "`ubuntu-24.04`, or add `# ci-kit-ignore: plan-isolation <reason>` for a reviewed runner."
    );
  }

  const permissions = job.keys.get("permissions") ?? wf.top.get("permissions");
  const writes = permissions ? writablePermissions(wf, permissions) : null;
  if (!permissions) {
    add(
      job.line,
      `Plan job \`${jobId}\` sets no \`permissions:\` and the workflow none either, so its token gets the ` +
        "repository's default, which can write. Give it read-only permissions."
    );
  } else if (writes === null) {
    add(
      permissions.line,
      `ci-kit can't read the plan job's \`permissions:\` with certainty, so it can't tell they are read-only. ` +
        "Write them as a plain block mapping of `read` and `none`."
    );
  } else if (writes.length > 0) {
    add(
      permissions.line,
      `Plan job \`${jobId}\` gets a token that can write (${writes.join(", ")}). It needs \`contents: read\` and, ` +
        "for the merge-conflict check, `pull-requests: read`: nothing more."
    );
  }

  const env = wf.top.get("env");
  if (!readableMapping(wf.lines, env)) {
    add(
      env.line,
      `ci-kit can't read the workflow's \`env:\` with certainty, so it can't tell whether it sets \`NODE_OPTIONS\` ` +
        `for plan job \`${jobId}\`. Write it as a plain block mapping, or set it on the jobs that need it.`
    );
  }
  for (const [name, entry] of env ? fieldKeys(wf.lines, env) : []) {
    if (LOADERS.test(name)) {
      add(
        entry.line,
        `The workflow sets \`${name}\` for every job, plan job \`${jobId}\` included, which can change the code ` +
          "the plan action runs or what git shows it. Set it on the jobs that need it."
      );
    }
  }

  let planned = 0;
  for (const step of jobSteps(wf, job)) {
    const plan = step.fields !== null && isCiKit(step.uses, "plan");
    const checkout = step.fields !== null && /^actions\/checkout@/.test(step.uses);
    if (plan) {
      planned++;
    }
    if (plan && planned > 1) {
      add(
        step.line,
        `A second plan step runs in \`${jobId}\`: the job's outputs could come from either. Keep one plan step.`
      );
    } else if (!plan && planned === 0 && !checkout) {
      add(
        step.line,
        `Step \`${label(step)}\` runs in \`${jobId}\` before the plan. Only actions/checkout may: anything else ` +
          "could rewrite the config, the clone or the event the plan reads. Move it to another job."
      );
    } else if (!plan && planned > 0) {
      add(
        step.line,
        `Step \`${label(step)}\` runs in \`${jobId}\` after the plan. Nothing may: a job output could name it ` +
          "instead of the plan, and it runs with the plan job's token. Move it to another job."
      );
    }
    if (step.fields?.has("env")) {
      add(
        step.fields.get("env").line,
        `Step \`${label(step)}\` in \`${jobId}\` sets \`env:\`, which reaches the plan action's process ` +
          "(`NODE_OPTIONS` can load code into it). Remove it."
      );
    }
  }
  if (requirePlanStep && planned === 0) {
    add(job.line, `Plan job \`${jobId}\` has no ci-kit plan step.`);
  }
  return found.sort((a, b) => a.line - b.line);
}

/**
 * The scopes a `permissions:` value grants write to (`write-all` included), [] when it grants
 * none, or null when ci-kit can't read it with certainty: an expression, a flow mapping, a value
 * it can't decode.
 */
function writablePermissions(wf, entry) {
  const block = entry.block.split("\n").some((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  if (!block) {
    const value = entry.inline === "{}" ? "{}" : scalarOf(entry);
    if (value === "read-all" || value === "{}") {
      return [];
    }
    return value === "write-all" ? ["write-all"] : null;
  }
  if (entry.inline !== "" || !readableMapping(wf.lines, entry)) {
    return null;
  }
  const writes = [];
  const scopes = fieldKeys(wf.lines, entry);
  for (const [scope, value] of scopes) {
    const level = scalarOf(value);
    if (level === "write") {
      writes.push(`${scope}: write`);
    } else if (level !== "read" && level !== "none") {
      return null;
    }
  }
  return writes;
}
