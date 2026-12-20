/**
 * Structural rules for GitHub Actions workflows, the ones RULES.md lists as checkable. Security
 * analysis (template injection, dangerous triggers, excessive permissions) belongs to zizmor and
 * actionlint, which RULES.md requires alongside this; the overlap here is limited to the two
 * rules every repository needs from day one (pinned actions and checkout credentials).
 *
 * Silence a finding with `"lint": { "ignore": { "<rule>": ["<workflow glob>"] } }` in the config,
 * or with a `# ci-kit-ignore: <rule>` comment on the reported line or the line above it. Give the
 * reason in the same comment.
 */

import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { checkoutReader, MAX_MANIFEST_BYTES } from "./adapters/reader.mjs";
import { DEFAULT_CONFIG_PATH, loadConfig } from "./config.mjs";
import { CONFIG_SOURCES, DEFAULT_CONFIG_SOURCE } from "./config-source.mjs";
import { evaluateTemplate, isUnique, literal, OPAQUE, UNIQUE } from "./expression.mjs";
import { matchesAny } from "./glob.mjs";
import { OWN_TAG, isCanonicalRepository, isReleaseTag, pinnedRelease, releaseOf, releaseTagOf } from "./pins.mjs";
import { isCiKit, planJobProblems } from "./plan-job.mjs";
import {
  fieldKeys,
  needsList,
  quoteRunsOn,
  readableMapping,
  readWorkflow,
  scalarOf,
  scalarValue,
  stepFields,
  stepKeysReadable,
  strayLine,
  unmodelledIn,
  unreadableJob,
  unreadableKeyLine,
  unreadableKeyLines,
  unreadableStructure,
  usesLines,
  valueOf,
} from "./workflow.mjs";

export const RULES = {
  permissions: "The workflow sets top-level `permissions:` (least privilege, usually `contents: read`).",
  timeout: "Every job that runs on a runner sets `timeout-minutes:`.",
  concurrency: "A workflow triggered by pull_request or push sets `concurrency:`.",
  "pinned-uses":
    "Every action outside this repository is pinned to a full commit SHA, or a ci-kit action to an exact release tag ci-kit knows.",
  "checkout-credentials": "Every actions/checkout step sets `persist-credentials: false`.",
  "draft-ready": "A workflow that skips drafts also triggers on `ready_for_review`.",
  config: "The ci-kit config is valid.",
  "plan-job": "The planned workflow has the plan job, and it exposes `mode` and every planned job.",
  "plan-guard": "A planned job needs the plan and runs unless the plan succeeded and said skip.",
  "always-run": "An always-run job runs whenever the plan job didn't succeed.",
  "draft-profile":
    "With a draft profile, the plan job runs on drafts, and each profile job skips a draft only when the plan didn't succeed.",
  "result-job":
    "The result job runs always(), needs every other job of the workflow, and judges them with a ci-kit result step of its own.",
  "config-job": "Every job the config names exists in the planned workflow.",
  "config-source": "The plan and result steps read the config from the same `config-source`.",
  "workspace-config":
    "No plan or result step sets `config-source: workspace`, which plans and judges a pull request with its own config.",
  "plan-isolation":
    "The plan job only checks out and plans: actions/checkout, then the ci-kit plan step, with read-only permissions, no `env:`, container or matrix, on a GitHub-hosted runner.",
  "plan-evidence":
    "A result step with `plan-evidence` verify or recompute, or `run-evidence: write`, gets the plan's `evidence` as a plan job output.",
  "workflow-text":
    "The workflow has no control character, and no NEL, LS or PS, which YAML parsers read differently (a line break or text).",
  "merge-queue":
    "A workflow triggered by `merge_group` gives each merge group its own concurrency group (evaluated for `merge_group`), and `mergeQueue` planning has the trigger and `config-source: base`.",
};

/**
 * What each context reference is on a `merge_group` run, for the static evaluator. Its commit, its
 * refs (which name the pull request and the base commit) and the run are unique to the run;
 * `github.head_ref` is empty and the pull request is null, since a merge group has none. Every
 * other reference is opaque: possibly the same for every merge group, possibly empty.
 */
const MERGE_GROUP_UNIQUE = new Set([
  "github.sha",
  "github.ref",
  "github.ref_name",
  "github.run_id",
  "github.event.merge_group.head_sha",
  "github.event.merge_group.head_ref",
]);

function mergeGroupContext(path) {
  const name = path.join(".");
  if (name === "github.event_name") {
    return literal("merge_group");
  }
  if (MERGE_GROUP_UNIQUE.has(name)) {
    return UNIQUE;
  }
  if (name === "github.head_ref") {
    return literal("");
  }
  if (/^github\.event\.(?:pull_request|number)(?:\.|$)/.test(name)) {
    return literal(null);
  }
  return OPAQUE;
}

/**
 * Why a `concurrency:` value isn't unique to each merge group, or "" when it is. The value is a
 * string (one line, a block scalar or quoted) or a mapping's `group`. Each `${{ }}` in it is
 * evaluated for a `merge_group` run; text outside one is literal, so `ci-github.sha` is the same
 * for every run. Anything the evaluator can't read is a finding too, never a pass. Null when it
 * is unique, else { problem, unsure }, `unsure` when ci-kit can't read the YAML with certainty.
 */
function mergeGroupProblem(lines, entry) {
  const group = entry.inline === "" ? fieldKeys(lines, entry).get("group") : entry;
  if (entry.inline === "" && unreadableKeyLine(lines, entry.line + 1, entry.end, fieldIndent(lines, entry)) >= 0) {
    return { unsure: true, problem: "can't be read as a mapping ci-kit takes at its word" };
  }
  const text = group ? scalarValue(lines, group) : null;
  if (text === null) {
    return { unsure: true, problem: "can't be read as a string ci-kit decodes" };
  }
  const { value, error } = evaluateTemplate(text, mergeGroupContext);
  if (error) {
    return { problem: `can't be checked for a merge group (it has ${error})` };
  }
  return isUnique(value)
    ? null
    : { problem: "is the same for every merge group, so one queued run cancels or replaces another" };
}

/** The indentation of the first line under a key, or -1. */
function fieldIndent(lines, entry) {
  const line = lines
    .slice(entry.line + 1, entry.end)
    .find((text) => text.trim() !== "" && !text.trimStart().startsWith("#"));
  return line === undefined ? -1 : line.length - line.trimStart().length;
}

/**
 * Every line (0-based), in order, of a workflow that doesn't read a `merge_group` trigger but may
 * run for merge groups: where ci-kit can't be certain which triggers `on:` names (readWorkflow's
 * onDoubts), or a line that names `merge_group` outside a comment where a line can name an event:
 * the `on:` line, or one at the indentation of its entries. A deeper line is a trigger's own
 * settings, so `branches: [feature/merge_group]` names a branch, not an event.
 */
function unreadTriggers(wf) {
  const found = new Set(wf.onDoubts);
  if (wf.on) {
    const code = (line) => line.replace(/(?:^|[ \t])#.*$/, "");
    const indent = fieldIndent(wf.lines, wf.on);
    for (let i = wf.on.line; i < wf.on.end; i++) {
      const line = wf.lines[i];
      const event = i === wf.on.line || line.length - line.trimStart().length === indent;
      if (event && /merge_group/i.test(code(line))) {
        found.add(i);
      }
    }
  }
  return [...found].sort((a, b) => a - b);
}

/** Why ci-kit can't be certain of line `line` (0-based) of `wf`, for a finding's message. */
const doubtAt = (wf, line) => wf.unmodelled.get(line) ?? "YAML ci-kit doesn't read for certain";

/** How to clear a finding ci-kit makes because it can't read the workflow with certainty. */
const simpler = (rule) =>
  `Write it as plain block YAML, or add \`# ci-kit-ignore: ${rule} <reason>\` to the line once you've checked it.`;

/**
 * Every line (0-based) of `jobs:` that ci-kit can't read as a job, each of which could hide one:
 * the `jobs:` line itself for a value that isn't a block mapping (`jobs: {build: …}`).
 */
function hiddenJobLines(wf) {
  const jobs = wf.top.get("jobs");
  if (!jobs) {
    return [];
  }
  if (jobs.inline) {
    return [jobs.line];
  }
  const indent = fieldIndent(wf.lines, jobs);
  return indent > 0 ? unreadableKeyLines(wf.lines, jobs.line + 1, jobs.end, indent) : [];
}

const PINNED = /^[^@\s]+@[0-9a-f]{40}$/;

function finding(rule, file, line, message) {
  return { rule, file, line: line === null ? null : line + 1, message };
}

/**
 * An expression in one form, so a draft reference reads the same however it is written: GitHub
 * reads `a['b']` as `a.b` and property names in any case, so brackets around a plain name become
 * a dot and the text is lower-cased.
 */
const expressionForm = (text) => text.replace(/\[\s*(['"])([A-Za-z_][\w-]*)\1\s*\]/g, ".$2").toLowerCase();

/**
 * The top-level `&&` terms of an `if:` (its `${{ }}` removed), each trimmed: an `&&` inside
 * parentheses or a string literal belongs to its term.
 */
function conjuncts(text) {
  const body = text.trim().replace(/^\$\{\{([^]*)\}\}$/, "$1");
  const terms = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let at = 0; at < body.length; at++) {
    const char = body[at];
    if (char === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (depth === 0 && body.startsWith("&&", at)) {
      terms.push(body.slice(start, at));
      start = at + 2;
      at++;
    }
  }
  terms.push(body.slice(start));
  return terms.map((term) => term.trim());
}

/** A draft reference, in an expression read through `expressionForm`. */
const DRAFT_REF = /pull_request\.draft\b/;

/**
 * Findings for one workflow file's text. `planned` is the config when this is its workflow.
 * `requireSha` (the config's `lint.requireSha`) takes no release tag for a pin, ci-kit's own included.
 */
export function lintWorkflow(file, text, config = null, { requireSha = false } = {}) {
  const wf = readWorkflow(text);
  const found = [];
  const add = (rule, line, message) => found.push(finding(rule, file, line, message));

  if (!wf.top.has("permissions")) {
    add("permissions", 0, "No top-level `permissions:`; the token then gets the repository default.");
  }
  const triggered = wf.triggers.has("pull_request") || wf.triggers.has("push");
  // Every job's own group counts only when ci-kit reads every job: none, or one it can't read
  // as a job, could be one without.
  const hidden = hiddenJobLines(wf);
  const everyJob = wf.jobs.length > 0 && wf.jobs.every((job) => job.keys.has("concurrency"));
  const concurrent = wf.top.has("concurrency") || everyJob;
  // An `on:` ci-kit can't read with certainty could name pull_request or push.
  const mayTrigger = triggered || wf.onUncertain >= 0;
  if (mayTrigger && concurrent && !wf.top.has("concurrency")) {
    for (const line of hidden) {
      add(
        "concurrency",
        line,
        "Every job ci-kit reads sets `concurrency:`, but it can't read this line as a job with certainty, so one " +
          `could have none. ${simpler("concurrency")}`
      );
    }
  } else if (triggered && !concurrent) {
    add("concurrency", 0, "No `concurrency:`; superseded pull request runs keep running.");
  } else if (!concurrent) {
    for (const line of wf.onDoubts) {
      add(
        "concurrency",
        line,
        `ci-kit can't read this workflow's \`on:\` with certainty (this line has ${doubtAt(wf, line)}), so it ` +
          `can't tell whether pull_request or push triggers it, and there is no \`concurrency:\`. ${simpler("concurrency")}`
      );
    }
  }
  const stray = strayLine(wf.lines);
  if (stray >= 0) {
    add(
      "workflow-text",
      stray,
      "This line has a control character, or NEL, LS or PS, which YAML parsers read differently, so ci-kit can't read the workflow as GitHub does."
    );
  }
  for (const unread of wf.triggers.has("merge_group") ? [] : unreadTriggers(wf)) {
    add(
      "merge-queue",
      unread,
      "ci-kit reads no `merge_group` trigger in `on:`, but can't read this line with certainty " +
        `(${wf.onDoubts.includes(unread) ? `it has ${doubtAt(wf, unread)}` : "it names `merge_group`"}), so it could ` +
        `add one, and the concurrency groups go unchecked for merge groups. ${simpler("merge-queue")}`
    );
  }
  if (wf.triggers.has("merge_group")) {
    // Every such line: an ignore on one that was checked leaves the rest reported.
    for (const structure of unreadableStructure(wf)) {
      add(
        "merge-queue",
        structure,
        "ci-kit can't read this line with certainty as a key of the workflow or a job (or it repeats one), so a " +
          `concurrency group here could go unchecked for merge groups. ${simpler("merge-queue")}`
      );
    }
    for (const job of wf.jobs) {
      const why = unreadableJob(wf, job);
      if (why) {
        add(
          "merge-queue",
          job.line,
          `ci-kit can't read this job's concurrency group with certainty for merge groups: ${why}. ${simpler("merge-queue")}`
        );
      }
    }
    // One shared group lets a newer queued run cancel, or replace while pending, an older one:
    // GitHub keeps one pending run per group even without cancel-in-progress.
    const groups = [
      [wf.top.get("concurrency"), "The workflow's"],
      ...wf.jobs.map((job) => [job.keys.get("concurrency"), `Job \`${job.id}\`'s`]),
    ];
    for (const [entry, whose] of groups) {
      const found = entry ? mergeGroupProblem(wf.lines, entry) : null;
      if (found?.unsure) {
        add(
          "merge-queue",
          entry.line,
          `${whose} concurrency group ${found.problem}, so ci-kit can't read it with certainty or tell it apart ` +
            `for each merge group. ${simpler("merge-queue")}`
        );
      } else if (found) {
        add(
          "merge-queue",
          entry.line,
          `${whose} concurrency group ${found.problem}. Include the commit: ` +
            "`${{ github.event.pull_request.number || github.sha }}`."
        );
      }
    }
  }
  for (const job of wf.jobs) {
    if (job.keys.has("timeout-minutes")) {
      continue;
    }
    if (job.keys.has("runs-on")) {
      add("timeout", job.line, `Job \`${job.id}\` has no \`timeout-minutes:\` (the default is 6 hours).`);
    } else if (!job.keys.has("uses") && unreadableJob(wf, job)) {
      // A merge key or alias could give it a `runs-on:` ci-kit doesn't read.
      add(
        "timeout",
        job.line,
        `ci-kit can't read job \`${job.id}\` with certainty (${unreadableJob(wf, job)}), so it can't tell whether ` +
          `it runs on a runner without \`timeout-minutes:\`. ${simpler("timeout")}`
      );
    }
  }
  // A line of `jobs:` ci-kit can't read as a job (`jobs: {build: {runs-on: …}}`) could be one
  // that runs on a runner with no timeout.
  for (const line of hidden) {
    add(
      "timeout",
      line,
      "ci-kit can't read this line as a job with certainty, so it can't tell whether a job here runs on a runner " +
        `without \`timeout-minutes:\`. ${simpler("timeout")}`
    );
  }
  for (const { line, ref, certain } of usesLines(wf.lines)) {
    if (!certain) {
      add(
        "pinned-uses",
        line,
        `ci-kit can't read this \`uses:\` with certainty (${wf.unmodelled.get(line) ?? "not a one-line `uses:` value it decodes"}), ` +
          `so it can't tell whether it's pinned. ${simpler("pinned-uses")}`
      );
      continue;
    }
    // `$/path` (self-repository) and `./path` run this repository's own code at the running commit.
    if (ref.startsWith("$/") || ref.startsWith("./") || ref.startsWith("docker://")) {
      if (ref.startsWith("docker://") && !ref.includes("@sha256:")) {
        add("pinned-uses", line, `\`${ref}\` isn't pinned to an image digest.`);
      }
      continue;
    }
    if (!PINNED.test(ref)) {
      const problem = tagPinProblem(ref, requireSha);
      if (problem !== null) {
        add("pinned-uses", line, problem);
      }
    }
  }
  for (const { line, ref, certain } of usesLines(wf.lines)) {
    if (!certain) {
      add(
        "checkout-credentials",
        line,
        `ci-kit can't read this \`uses:\` with certainty (${wf.unmodelled.get(line) ?? "not a one-line `uses:` value it decodes"}), ` +
          `so it can't tell whether it's actions/checkout. ${simpler("checkout-credentials")}`
      );
      continue;
    }
    // Only the step's own `with:` input counts, not the same text inside another input's value.
    // An unreadable step (null) is reported too.
    const fields = /^actions\/checkout@/.test(ref) ? stepFields(wf.lines, line) : undefined;
    const credentials = scalarOf(fieldKeys(wf.lines, fields?.get("with")).get("persist-credentials"));
    if (fields === null || (fields?.get("uses")?.line === line && credentials !== "false")) {
      add(
        "checkout-credentials",
        line,
        "actions/checkout without `persist-credentials: false` leaves the token in .git/config."
      );
    }
  }
  const types = wf.triggerTypes.get("pull_request");
  const typesDoubt = [wf.onUncertain, wf.typesUncertain].find((line) => line >= 0);
  const skipsDrafts = DRAFT_REF.test(expressionForm(text));
  if (skipsDrafts && !types?.includes("ready_for_review") && typesDoubt !== undefined) {
    add(
      "draft-ready",
      typesDoubt,
      "Skips drafts, but ci-kit can't read the `pull_request` trigger's `types:` with certainty here, so it can't " +
        `tell whether \`ready_for_review\` is one. ${simpler("draft-ready")}`
    );
  } else if (skipsDrafts && types && !types.includes("ready_for_review")) {
    add(
      "draft-ready",
      0,
      "Skips drafts but `pull_request.types` lacks `ready_for_review`, so marking ready runs nothing."
    );
  }

  // `workspace` is an explicit opt-out since 2.0.0 (#44): the pull request's own config plans and
  // judges it. Every ci-kit plan or result step counts, in any job of any workflow, on the input's
  // own line, so an ignore comment there keeps a deliberate one. A step ci-kit can't read is
  // reported here unless the `config-source` rule below reports it (the configured plan and
  // result jobs' own steps).
  const wired = config ? [`${config.planJob}:plan`, `${config.resultJob}:result`] : [];
  for (const job of wf.jobs) {
    for (const which of ["plan", "result"]) {
      for (const step of configSourcesOf(wf, job, which)) {
        if (step.uncertain) {
          if (!wired.includes(`${job.id}:${which}`)) {
            add(
              "workspace-config",
              step.line,
              `ci-kit can't tell which config this ${which} step reads: it can't read the step or its \`config-source\` ` +
                "with certainty, or the step gives none and its pin is no release ci-kit knows by its commit or exact release " +
                "tag (a comment, an alias tag or a fork's tag only claims one, and a local action may wrap any release). It could be the pull " +
                "request's own. Write the step as plain block YAML, with `config-source: base`."
            );
          }
        } else if (step.source === "workspace") {
          add(
            "workspace-config",
            step.inputLine,
            step.why === "old"
              ? `This ${which} step is pinned to a release before 1.4.0, which has no \`config-source\` input: whatever ` +
                  "the input says, the pull request's own config plans and judges it, and can narrow its own jobs. " +
                  "Move the pin to 1.4.0 or later (ci-kit upgrade)."
              : step.why === "pin"
                ? `This ${which} step gives no \`config-source\` and is pinned to a 1.x release, whose default is ` +
                  "`workspace`: on a pull request the pull request's own config plans and judges it, and can narrow its " +
                  "own jobs. Set `config-source: base` on it, or move the pin to 2.0 or later (ci-kit upgrade)."
                : `This ${which} step sets \`config-source: workspace\`, so on a pull request the pull request's own config ` +
                  "plans and judges it, and can narrow its own jobs. Remove the input to read the base's config (the default), " +
                  "or keep it with `# ci-kit-ignore: workspace-config <reason>` on this line."
          );
        }
      }
    }
  }

  if (config) {
    found.push(...lintPlanWiring(file, wf, config));
  }
  return found.filter((f) => !ignoredInline(wf.lines, f));
}

/** Escapes every regular-expression metacharacter, backslash included. */
const escapeRegExp = (text) => text.replace(/[\\^$.*+?()[\]{}|\/-]/g, "\\$&");

function ignoredInline(lines, f) {
  if (!f.line) {
    return false;
  }
  const marker = new RegExp(`#\\s*ci-kit-ignore:\\s*[^\\n]*\\b${escapeRegExp(f.rule)}\\b`);
  return [lines[f.line - 1], lines[f.line - 2]].some((line) => line !== undefined && marker.test(line));
}

function lintPlanWiring(file, wf, config) {
  const found = [];
  const add = (rule, line, message) => found.push(finding(rule, file, line, message));
  const jobs = new Map(wf.jobs.map((job) => [job.id, job]));
  const plan = config.planJob;
  // An `if:` as YAML decodes it where ci-kit can, else as written.
  const ifOf = (job) => {
    const entry = job.keys.get("if");
    return ((entry && scalarValue(wf.lines, entry)) ?? valueOf(entry)).replace(/\s+/g, " ");
  };
  const failOpen = `needs.${plan}.result != 'success'`;
  // A job the wiring rules read is checked as ci-kit reads it: YAML it doesn't model (an anchor,
  // alias, tag, merge key, complex key, unmodelled escape) could make GitHub read it otherwise.
  const reported = new Set();
  const unsure = (rule, job) => {
    const at = job ? unmodelledIn(wf, job.line, job.end) : -1;
    if (at >= 0 && !reported.has(`${rule}:${at}`)) {
      reported.add(`${rule}:${at}`);
      add(
        rule,
        at,
        `ci-kit can't read job \`${job.id}\` with certainty (this line has ${doubtAt(wf, at)}), so the ` +
          `\`${rule}\` check could pass on a misread. ${simpler(rule)}`
      );
    }
  };
  unsure("plan-job", jobs.get(plan));
  for (const id of Object.keys(config.jobs)) {
    unsure("plan-guard", jobs.get(id));
  }
  for (const id of config.alwaysRun) {
    unsure("always-run", jobs.get(id));
  }
  unsure("result-job", jobs.get(config.resultJob));
  // A line of `jobs:` ci-kit can't read as a job could be one GitHub runs, which the result job
  // must then need.
  for (const hidden of hiddenJobLines(wf)) {
    add(
      "result-job",
      hidden,
      `ci-kit can't read this line as a job with certainty, so the result job may not need every job. ${simpler("result-job")}`
    );
  }

  const planJob = jobs.get(plan);
  if (!planJob) {
    add("plan-job", 0, `No plan job \`${plan}\`.`);
  } else {
    const outputs = valueOf(planJob.keys.get("outputs"));
    const exposes = (key, value) => new RegExp(`(^|\\n)\\s*${key}:\\s*\\$\\{\\{\\s*${value}\\s*\\}\\}`).test(outputs);
    if (!exposes("mode", "steps\\.[\\w-]+\\.outputs\\.mode")) {
      add("plan-job", planJob.line, `Plan job \`${plan}\` doesn't expose output \`mode\` from its plan step.`);
    }
    for (const key of Object.keys(config.jobs)) {
      const id = escapeRegExp(key);
      if (!exposes(id, `fromJSON\\(steps\\.[\\w-]+\\.outputs\\.jobs\\)(?:\\[["']${id}["']\\]|\\.${id})`)) {
        add(
          "plan-job",
          planJob.line,
          `Plan job \`${plan}\` doesn't expose \`${key}: \${{ fromJSON(steps.<id>.outputs.jobs)['${key}'] }}\`.`
        );
      }
    }
  }

  for (const id of Object.keys(config.jobs)) {
    const job = jobs.get(id);
    if (!job) {
      add("config-job", 0, `The config plans \`${id}\`, which isn't a job here.`);
      continue;
    }
    const guard = ifOf(job);
    const problems = [];
    if (!needsList(job.keys.get("needs")).includes(plan)) {
      problems.push(`doesn't need \`${plan}\``);
    }
    if (!guard.includes("!cancelled()")) {
      problems.push("its `if:` lacks `!cancelled()`");
    }
    if (!guard.includes(failOpen)) {
      problems.push(`its \`if:\` lacks \`${failOpen}\` (it must run when the plan fails)`);
    }
    if (!guard.includes(`needs.${plan}.outputs.${id} != 'false'`)) {
      problems.push(`its \`if:\` lacks \`needs.${plan}.outputs.${id} != 'false'\``);
    }
    if (problems.length > 0) {
      add("plan-guard", job.line, `Job \`${id}\` ${problems.join("; ")}.`);
    }
  }

  for (const id of config.alwaysRun) {
    const job = jobs.get(id);
    if (!job) {
      add("config-job", 0, `The config's alwaysRun names \`${id}\`, which isn't a job here.`);
      continue;
    }
    if (needsList(job.keys.get("needs")).includes(plan) && !ifOf(job).includes(failOpen)) {
      add("always-run", job.line, `Job \`${id}\` needs \`${plan}\` but its \`if:\` lacks \`${failOpen}\`.`);
    }
  }
  for (const id of config.release.jobs) {
    if (!jobs.has(id)) {
      add("config-job", 0, `The config's release.jobs names \`${id}\`, which isn't a job here.`);
    }
  }

  // A draft profile runs only if the plan job and each profile job run on a draft. A profile job
  // may skip a draft only when the plan didn't succeed (the draft fails anyway); with a plan, it
  // follows the plan, which on a draft selects exactly the profile.
  const profile = config.draft ? config.draft.jobs : [];
  if (profile.length > 0) {
    const draftGuard = `(github.event.pull_request.draft != true || needs.${plan}.result == 'success')`;
    unsure("draft-profile", planJob);
    if (planJob && DRAFT_REF.test(expressionForm(ifOf(planJob)))) {
      add(
        "draft-profile",
        planJob.line,
        `Plan job \`${plan}\` skips drafts, so the draft profile (${profile.join(", ")}) never runs: ` +
          "drop the draft condition from its `if:`."
      );
    }
    for (const id of profile) {
      const job = jobs.get(id);
      if (!job) {
        continue;
      }
      unsure("draft-profile", job);
      const guard = expressionForm(draftGuard);
      // The guard counts only as a condition of its own: one of the `if:`'s top-level `&&` terms,
      // not negated or inside an `||`. Any other draft reference skips drafts as far as lint knows.
      const others = conjuncts(expressionForm(ifOf(job))).filter((term) => term !== guard);
      if (others.some((term) => DRAFT_REF.test(term))) {
        add(
          "draft-profile",
          job.line,
          `Job \`${id}\` is in the draft profile, but its \`if:\` skips drafts: guard them with ` +
            `\`${draftGuard}\`, so it follows the plan on a draft.`
        );
      }
    }
  }

  const result = jobs.get(config.resultJob);
  if (!result) {
    add("result-job", 0, `No result job \`${config.resultJob}\`.`);
  } else {
    if (!ifOf(result).includes("always()")) {
      add("result-job", result.line, "The result job's `if:` lacks `always()`, so a failed job skips the judge.");
    }
    const needs = new Set(needsList(result.keys.get("needs")));
    const missing = wf.jobs.map((job) => job.id).filter((id) => id !== config.resultJob && !needs.has(id));
    if (missing.length > 0) {
      add("result-job", result.line, `The result job doesn't need ${missing.map((id) => `\`${id}\``).join(", ")}.`);
    }
    // The judge is ci-kit's result step, in the job itself: one inside a composite action or a called
    // reusable workflow isn't seen, so nothing here says the jobs are judged against the plan, or
    // which config judges them (#138). A step ci-kit can't read is reported by `config-source`.
    if (ciKitSteps(wf, result, "result").length === 0 && unreadCiKitSteps(wf, result, "result").length === 0) {
      add(
        "result-job",
        result.line,
        `The result job \`${config.resultJob}\` has no ci-kit result step of its own, so ci-kit can't check that it ` +
          "judges the jobs against the plan, or which config it reads: a step inside a composite action or a called " +
          "reusable workflow isn't seen. Run `ci-kit/result` as a step of the job."
      );
    }
  }

  // The plan job only checks out and plans (src/plan-job.mjs): the same reading the evidence's
  // authenticity check and the protected verifier's note use.
  unsure("plan-isolation", planJob);
  for (const problem of planJobProblems(wf, plan)) {
    add("plan-isolation", problem.line, problem.message);
  }

  // A plan made from one config and judged against another protects nothing: the judge accepts
  // any plan that fits the event.
  const planned = configSourceOf(wf, planJob, "plan");
  const judged = configSourceOf(wf, result, "result");
  if (config.mergeQueue?.plan === "impact") {
    if (!wf.triggers.has("merge_group")) {
      add(
        "merge-queue",
        0,
        'The config sets `mergeQueue: { "plan": "impact" }`, but the workflow doesn\'t trigger on `merge_group`.'
      );
    }
    if (planned?.uncertain) {
      add(
        "merge-queue",
        planned.line,
        planned.why === "pin"
          ? "The plan step gives no `config-source`, and its pin is no release ci-kit knows by its commit or exact " +
              "release tag (a comment, an alias tag or a fork's tag only claims one, and a local action may wrap any release), so ci-kit can't tell whether the merge group's base config plans it: set " +
              "`config-source: base` on the plan and result steps."
          : "ci-kit can't read the plan step's `config-source` with certainty, so it can't tell whether the merge group's " +
              `base config plans it. ${simpler("merge-queue")}`
      );
    } else if (planned && planned.source !== "base") {
      add(
        "merge-queue",
        planned.line,
        "`mergeQueue` applies only to the config read from the merge group's base commit: set `config-source: base` " +
          "on the plan and result steps, or every merge group runs every job."
      );
    }
  }
  for (const [steps, which] of [
    [configSourcesOf(wf, planJob, "plan"), "plan"],
    [configSourcesOf(wf, result, "result"), "result"],
  ]) {
    for (const step of steps.filter((entry) => entry.uncertain)) {
      add(
        "config-source",
        step.line,
        step.why === "pin"
          ? `This ${which} step gives no \`config-source\`, and its pin is no release ci-kit knows by its commit or ` +
              "exact release tag (a `# vX.Y.Z` comment, an alias tag or a fork's tag only claims one, and a local action may wrap any release), so ci-kit can't tell which default it runs with: a 1.x " +
              "release reads the pull request's own config, 2.0 the base's. Set `config-source: base` on it."
          : step.why === "step"
            ? `ci-kit can't read this ${which} step (its \`uses:\` isn't a plain key on the step's own \`- \` line, or a ` +
              "quoted value in it runs past its line), so it can't tell which config it reads. Write the step as " +
              "plain block YAML."
            : `ci-kit can't read the ${which} step's \`config-source\` with certainty, so it can't tell which config it ` +
              `reads. ${simpler("config-source")}`
      );
    }
    // Two steps of one kind in a job that read different configs: the job's answer depends on
    // which one counts.
    const read = steps.filter((entry) => !entry.uncertain);
    const odd = read.find((entry) => entry.source !== read[0].source);
    if (odd) {
      add(
        "config-source",
        odd.line,
        `This ${which} step reads the config from \`${odd.source}\`, and the job's first ${which} step from ` +
          `\`${read[0].source}\`; give every plan and result step the same \`config-source\`.`
      );
    }
  }
  if (planned && judged && !planned.uncertain && !judged.uncertain && planned.source !== judged.source) {
    add(
      "config-source",
      judged.line,
      `The plan step reads the config from \`${planned.source}\` and the result step from \`${judged.source}\`; ` +
        "give both the same `config-source` (`base` keeps a pull request from editing its own policy)."
    );
  }

  // A judge told to check the plan's evidence, with no evidence forwarded, finds every plan
  // unusable: every planned job then runs, and a deselected one fails CI result.
  // Any value but `off` counts, an expression included: the lint can't tell what it evaluates to.
  // `run-evidence: write` reads the plan's config digest from the same output (src/run-evidence.mjs).
  const checks = inputOf(wf, result, "result", "plan-evidence");
  const writes = inputOf(wf, result, "result", "run-evidence");
  const evidence = checks?.value && checks.value !== "off" ? checks : writes;
  const input = evidence === checks ? "plan-evidence" : "run-evidence";
  if (evidence?.value && evidence.value !== "off" && planJob) {
    const outputs = valueOf(planJob.keys.get("outputs"));
    // The output must come from the plan step itself: another step's `evidence` output is empty.
    const id = scalarOf(ciKitStep(wf, planJob, "plan")?.fields.get("id"));
    const from = new RegExp(
      `(^|\\n)\\s*evidence:\\s*\\$\\{\\{\\s*steps\\.${escapeRegExp(id)}\\.outputs\\.evidence\\s*\\}\\}`
    );
    if (!id || !from.test(outputs)) {
      add(
        "plan-evidence",
        evidence.line,
        `The result step checks the plan's evidence (\`${input}: ${evidence.value}\`), but plan job ` +
          `\`${plan}\` doesn't expose \`evidence: \${{ steps.${id || "<id>"}.outputs.evidence }}\` from its plan step.`
      );
    }
  }
  return found;
}

/**
 * What the pin of ci-kit step `step` says about the release it runs: `{ known, claimsOld, claims1x }`.
 * `known` is the release the pin runs by evidence (`pinnedRelease`): the release whose commit the ref
 * is, or an exact release tag ci-kit knows of `alipajand/ci-kit` itself, whose tags are immutable.
 * Any other version tag in the ref (`@v2`, a fork's `@v1.9.0`, a later `@v9.0.0`) and the one
 * `vX.Y.Z` its line's comment names (`# v1.9.0`) are claims, which anyone can write. A local
 * `$/<name>` or `./<name>` is this repository's own action, which is ci-kit only in ci-kit's own
 * repository: in another, a wrapper of the same name may run any release, so it is known to be no
 * release either. A claim may only make the verdict stricter: `claimsOld` when one names a release
 * before 1.4.0 (which has no `config-source` input), `claims1x` when one names a 1.x release (whose
 * default is `workspace`). No claim makes a step read `base`.
 */
function pinRelease(wf, step) {
  const at = step.ref.indexOf("@");
  const ref = at === -1 ? "" : step.ref.slice(at + 1);
  const claims = [];
  const tag = /^v(\d+)(?:\.(\d+))?(?:\.\d+)?$/.exec(ref);
  if (tag) {
    claims.push({ major: Number(tag[1]), minor: tag[2] === undefined ? null : Number(tag[2]) });
  }
  const named = releaseOf(/[ \t]#(.*)$/.exec(wf.lines[step.line])?.[1] ?? "");
  if (named) {
    claims.push(named);
  }
  return {
    known: at === -1 ? null : pinnedRelease(step.ref.slice(0, at).split("/").slice(0, 2).join("/"), ref),
    claimsOld: claims.some(beforeConfigSource),
    claims1x: claims.some((claim) => claim.major < 2),
  };
}

/**
 * What is wrong with `ref`, an action ref that isn't a full commit SHA, or null when it is an exact,
 * known release tag of ci-kit (`alipajand/ci-kit/plan@v2.1.0`, `releaseTagOf`) and SHAs aren't
 * required. Any other tag, a branch, an alias such as `v2`, a fork's tag or a release this ci-kit
 * doesn't know is unpinned.
 */
function tagPinProblem(ref, requireSha) {
  const at = ref.indexOf("@");
  const repository = at === -1 ? "" : ref.slice(0, at).split("/").slice(0, 2).join("/");
  const version = at === -1 ? "" : ref.slice(at + 1);
  // The whole path must be plain segments: `alipajand/ci-kit/../x@v1.9.0` names no ci-kit action.
  const plainPath =
    at !== -1 &&
    ref
      .slice(0, at)
      .split("/")
      .every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment) && !/^\.{1,2}$/.test(segment));
  const ciKitTag = plainPath && isCanonicalRepository(repository) && isReleaseTag(version);
  if (!ciKitTag) {
    return `\`${ref}\` isn't pinned to a full commit SHA (add the version as a comment).`;
  }
  if (requireSha) {
    return `\`${ref}\` is a ci-kit release tag, and this repository's config requires full commit SHAs (lint.requireSha).`;
  }
  return releaseTagOf(repository, version) === null
    ? `\`${ref}\` names no ci-kit release this ci-kit knows (it knows releases up to ${OWN_TAG}): pin a known ` +
        "release tag or a full commit SHA, or upgrade ci-kit."
    : null;
}

/** Whether release `{ major, minor }` predates `config-source` (1.4.0); a major-only `v1` doesn't say. */
const beforeConfigSource = ({ major, minor }) => major < 1 || (major === 1 && minor !== null && minor < 4);

/**
 * The config a ci-kit plan or result step reads, from its `config-source` input as `stepInput`
 * found it: `{ source, uncertain, why, verified }`. `verified` is whether the pin's release is
 * known (a release's commit), not only claimed.
 *
 * - A literal `base` or `workspace` is the source, on a release that has the input: one before
 *   1.4.0 ignores it and reads the pull request's own config (`workspace`, `why: "old"`). A known
 *   release decides that; on a commit that is no known release, a claim of one before 1.4.0 does
 *   too, and no claim can clear it.
 * - An expression, or any other value, is `uncertain`: the runner decides what an expression
 *   gives, and the action refuses a value it doesn't know.
 * - An omitted input is the default of the release the step runs, never this ci-kit's own default
 *   for another release's action: `base` for a known 2.x release,
 *   `workspace` for a known 1.x release or a pin that claims one (`why: "pin"`), and `uncertain`
 *   otherwise (`why: "pin"`): a comment or a tag that names 2.0.0 is no evidence the commit is
 *   2.0, a 1.x commit with that comment reads the pull request's own config, and a local
 *   `./<name>` may be a wrapper that runs any release.
 */
function sourceOf(wf, step, found) {
  if (found.uncertain) {
    return { source: found.value ?? DEFAULT_CONFIG_SOURCE, uncertain: true, why: "input", verified: false };
  }
  const pin = pinRelease(wf, step);
  const verified = pin.known !== null;
  const old = pin.known ? beforeConfigSource(pin.known) : pin.claimsOld;
  if (found.value !== null) {
    if (!CONFIG_SOURCES.includes(found.value)) {
      return { source: found.value, uncertain: true, why: "input", verified };
    }
    // `config-source` came with 1.4.0: an older release has no such input and reads the checkout.
    return old
      ? { source: "workspace", uncertain: false, why: "old", verified }
      : { source: found.value, uncertain: false, why: "input", verified };
  }
  if (pin.known?.major >= 2) {
    return { source: DEFAULT_CONFIG_SOURCE, uncertain: false, why: "default", verified };
  }
  if (pin.known || pin.claims1x) {
    return { source: "workspace", uncertain: false, why: old ? "old" : "pin", verified };
  }
  return { source: DEFAULT_CONFIG_SOURCE, uncertain: true, why: "pin", verified };
}

/**
 * The `config-source` of every ci-kit `name` step (`plan`, `result`) in `job`, in order, each
 * with its line and the input's (`inputLine`, the step's when it omits it):
 * [{ line, inputLine, source, uncertain, why }] (`sourceOf`). A `uses:` that names the action in a
 * step ci-kit can't read (`unreadCiKitSteps`) is there too, `uncertain` with `why: "step"`: its
 * input may say anything.
 */
function configSourcesOf(wf, job, name) {
  const read = ciKitSteps(wf, job, name).map((step) => {
    const found = stepInput(wf, step, "config-source");
    return { line: found.line, inputLine: found.inputLine, ...sourceOf(wf, step, found) };
  });
  const unread = unreadCiKitSteps(wf, job, name).map((line) => ({
    line,
    inputLine: line,
    source: DEFAULT_CONFIG_SOURCE,
    uncertain: true,
    why: "step",
    verified: false,
  }));
  return [...read, ...unread].sort((a, b) => a.line - b.line);
}

/**
 * The step that decides which config the ci-kit `name` steps of `job` read, or null when the job
 * has none: a step that certainly reads anything but `base`, else one ci-kit can't read with
 * certainty, else the first. A second step can't hide behind a first that reads `base`.
 */
function configSourceOf(wf, job, name) {
  const steps = configSourcesOf(wf, job, name);
  return (
    steps.find((step) => !step.uncertain && step.source !== "base") ??
    steps.find((step) => step.uncertain) ??
    steps[0] ??
    null
  );
}

/**
 * The value of input `key` of the ci-kit `name` step (`plan`, `result`) in `job`, with the
 * step's line: `{ line, value, uncertain }`, or null when the job has no such step. `value` is
 * the input as the action reads it: as YAML decodes it (a block scalar's `base` too), trimmed, and
 * null when the step omits it or leaves it empty (the default).
 */
function inputOf(wf, job, name, key) {
  const step = ciKitStep(wf, job, name);
  return step && stepInput(wf, step, key);
}

/**
 * inputOf for one ci-kit `step` ({ line, fields }), with the input's own line (`inputLine`).
 *
 * GitHub reads an input's name whatever its case (`Config-Source` sets `config-source`), so the
 * key is matched that way; two keys that name it are `uncertain`. A YAML null (`~`, `null`) gives
 * the action no value, as an empty one does: the input is omitted.
 */
function stepInput(wf, step, key) {
  const inputs = fieldKeys(wf.lines, step.fields.get("with"));
  const named = [...inputs].filter(([name]) => name.toLowerCase() === key).map(([, entry]) => entry);
  const entry = named[0];
  const decoded = entry ? scalarValue(wf.lines, entry) : "";
  const inputLine = entry ? entry.line : step.line;
  if (decoded === null) {
    // ci-kit can't decode it with certainty: its text as written stands in, never the default
    // (`off`), so a check that depends on it runs, and a rule that compares it says so.
    return { line: step.line, inputLine, value: valueOf(entry), uncertain: true };
  }
  if (named.length > 1 || quoteRunsOn(wf.lines, inputs)) {
    // Two keys name the input, or a quoted value runs past its line, where its text can stand at
    // the keys' indentation and read as a key: what the action gets isn't what this reader sees.
    return { line: step.line, inputLine, value: decoded.trim() || null, uncertain: true };
  }
  if (!entry && !(stepKeysReadable(wf.lines, step.line) && readableMapping(wf.lines, step.fields.get("with")))) {
    // Not found isn't absent: a flow mapping (`with: { config-source: workspace }`), a key like
    // `config-source : workspace` or `with :` holds inputs this reader doesn't see.
    return { line: step.line, inputLine, value: null, uncertain: true };
  }
  const plain = entry
    ? wf.lines[entry.line].slice(wf.lines[entry.line].indexOf(":") + 1).replace(/[ \t]+#.*$/, "")
    : "";
  const value = /^[ \t]*(?:~|null|Null|NULL)[ \t]*$/.test(plain) ? "" : decoded.trim();
  return { line: step.line, inputLine, value: value || null, uncertain: false };
}

/** Every ci-kit `name` step (`plan`, `result`) in `job`, in order, as [{ line, ref, fields }]. */
function ciKitSteps(wf, job, name) {
  if (!job) {
    return [];
  }
  // ci-kit's own action (`<owner>/ci-kit/<name>@<ref>`, or `$/<name>`, `./<name>` in ci-kit
  // itself), not a local `./tools/plan`.
  const steps = [];
  for (const { line, ref } of usesLines(wf.lines)) {
    const fields = line > job.start && line < job.end && isCiKit(ref, name) ? stepFields(wf.lines, line) : null;
    if (fields?.get("uses")?.line === line) {
      steps.push({ line, ref, fields });
    }
  }
  return steps;
}

/** The first ci-kit `name` step (`plan`, `result`) in `job`, as { line, fields }, or null. */
const ciKitStep = (wf, job, name) => ciKitSteps(wf, job, name)[0] ?? null;

/**
 * The lines in `job` whose `uses:` names ci-kit's `name` action in a step `ciKitSteps` doesn't
 * read: a `-` alone on the line above, a quoted value that runs past its line (stepFields gives
 * no keys), or a flow mapping (`- { uses: … }`, matched by the action's path in the line). The
 * step runs all the same, with inputs this reader can't see.
 */
function unreadCiKitSteps(wf, job, name) {
  if (!job) {
    return [];
  }
  const read = new Set(ciKitSteps(wf, job, name).map((step) => step.line));
  const mention = new RegExp(`/ci-kit/${name}(?![\\w-])`, "i");
  return usesLines(wf.lines)
    .filter(
      ({ line, ref }) =>
        line > job.start &&
        line < job.end &&
        !read.has(line) &&
        (isCiKit(ref, name) || (ref === "" && mention.test(wf.lines[line])))
    )
    .map(({ line }) => line);
}

/**
 * The `config-source` the ci-kit `name` steps (`plan`, `result`) of job `jobId` read, as
 * `{ source, uncertain, why, verified }` (sourceOf: `uncertain` when ci-kit can't read the input with certainty, or
 * can't tell which release's default an omitted one takes; `why: "pin"` when the pin decided it; `verified`
 * when the pin is ci-kit's own action or a known release's commit, not only a claimed one), or null
 * when the job has no such step. With more than one step, the one configSourceOf picks: any step
 * that reads the pull request's config makes the job read it.
 */
export function stepConfigSource(text, jobId, name) {
  const wf = readWorkflow(text);
  const found = configSourceOf(
    wf,
    wf.jobs.find((job) => job.id === jobId),
    name
  );
  return found && { source: found.source, uncertain: found.uncertain, why: found.why, verified: found.verified };
}

/**
 * Every ci-kit plan and result step in workflow `text`, in any job, with the `config-source` it
 * gives: [{ job, name, line (1-based), given (the value, or null when it omits the input),
 * uncertain (a step or an input ci-kit can't read with certainty, an expression or an unknown
 * value included), config (its `config` input, the config's path, or null when it gives none
 * ci-kit reads), configUnread (a `config` input ci-kit can't read, an expression included),
 * configLine (that input's line, 1-based) }]. `ci-kit upgrade` reads it to say what 2.0's default
 * changes (#44).
 */
export function configSourceSteps(text) {
  const wf = readWorkflow(text);
  return wf.jobs.flatMap((job) =>
    ["plan", "result"].flatMap((name) =>
      [
        ...ciKitSteps(wf, job, name).map((step) => {
          const found = stepInput(wf, step, "config-source");
          const uncertain = found.uncertain || (found.value !== null && !CONFIG_SOURCES.includes(found.value));
          const config = stepInput(wf, step, "config");
          return {
            job: job.id,
            name,
            line: found.inputLine + 1,
            given: found.value,
            uncertain,
            config: config.uncertain ? null : config.value,
            configUnread: config.uncertain || (config.value ?? "").includes("${{"),
            configLine: config.inputLine + 1,
          };
        }),
        // A step ci-kit can't read: its inputs may say anything.
        ...unreadCiKitSteps(wf, job, name).map((line) => ({
          job: job.id,
          name,
          line: line + 1,
          given: null,
          uncertain: true,
          config: null,
          configUnread: true,
          configLine: line + 1,
        })),
      ].sort((a, b) => a.line - b.line)
    )
  );
}

/** Lints every workflow in the repository, with the plan-wiring rules for the configured one. */
export function lintRepository(root, configPath = DEFAULT_CONFIG_PATH) {
  const findings = [];
  let config = null;
  try {
    config = loadConfig(root, configPath);
  } catch (error) {
    // Only a path with no link on it, whose file isn't there, is absent: no config. Anything
    // else, a linked config included (a dangling link too), is a finding.
    if (!/\(ENOENT\)$/.test(error.message)) {
      findings.push(finding("config", configPath, null, error.message));
    }
  }
  const dir = join(root, ".github/workflows");
  // Before it is listed: a linked .github or .github/workflows, dangling or not, would list a
  // directory outside the checkout (or read as no workflows), and the names in it would reach
  // lint's output.
  const isLink = (path) => {
    try {
      return lstatSync(join(root, path)).isSymbolicLink();
    } catch {
      return false;
    }
  };
  if (
    isLink(".github") ||
    isLink(".github/workflows") ||
    (existsSync(dir) && realpathSync(dir) !== join(realpathSync(root), ".github/workflows"))
  ) {
    throw new Error(".github/workflows is or passes through a symbolic link");
  }
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => /\.ya?ml$/.test(name))
        .sort()
        .map((name) => `.github/workflows/${name}`)
    : [];
  // Each one is read as the component reader reads a manifest: a workflow that is, or sits under,
  // a symbolic link, isn't a regular file or is larger than MAX_MANIFEST_BYTES (1 MiB) throws, so
  // a pull request can't have lint read, and quote in its findings, a file outside the checkout.
  const reader = files.length > 0 ? checkoutReader(root, { maxBytes: MAX_MANIFEST_BYTES }) : null;
  for (const file of files) {
    const text = reader.read(file);
    const planned = config && config.workflow === file ? config : null;
    const ignore = config?.lint.ignore ?? {};
    const requireSha = config?.lint.requireSha === true;
    findings.push(
      ...lintWorkflow(file, text, planned, { requireSha }).filter((f) => !matchesAny(ignore[f.rule], f.file))
    );
  }
  if (config && !files.includes(config.workflow)) {
    findings.push(finding("config-job", configPath, null, `The configured workflow ${config.workflow} doesn't exist.`));
  }
  return findings;
}
