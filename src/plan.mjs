/**
 * Which planned jobs a change needs, and whether a plan is consistent with its event.
 *
 * Modes, checked in this order:
 * - `draft`: a draft pull request. Selects no job; the always-run job fails on a draft instead.
 * - `conflict`: a ready pull request GitHub can't merge. Selects no job; the run fails.
 * - `full`: every planned job. A ready pull request carrying one of `fullLabels`, a pull request
 *   into or a push to one of `fullBranches`, any push, any other event (a schedule, a manual run, a
 *   merge queue), a missing comparison base, a changed file nothing in the configuration places,
 *   or a change that reaches a component an ecosystem adapter couldn't read.
 * - `remerge`: no longer produced. Until 1.3.2 it skipped every job when the head re-merged an
 *   earlier head that had passed; an earlier run doesn't verify the merge candidate
 *   (GHSA-6w26-j475-gv7x), so a `remerge` plan is now always unusable and the judge requires
 *   every job.
 * - `markdown`: every changed file is Markdown no job builds (`markdownOnly`), and none is an agent
 *   instruction file. Selects no job, and the always-run jobs are skipped too.
 * - `impact`: the jobs the changed files select.
 *
 * Only `impact` and `markdown` can skip work, and only on a ready pull request into a
 * branch outside `fullBranches`. Everything else fails towards running.
 */

import { matchesAny } from "./glob.mjs";
import { ownersOf, withDependents } from "./workspaces.mjs";

export const MODES = ["draft", "conflict", "remerge", "markdown", "full", "impact"];

const MARKDOWN = /\.(md|markdown)$/i;

const allJobs = (config, value) => Object.fromEntries(Object.keys(config.jobs).map((job) => [job, value]));

/** The first of `fullLabels` among a pull request's labels, or "". */
export function fullLabelOf(config, labels = []) {
  return config.fullLabels.find((name) => labels.includes(name)) ?? "";
}

const list = (paths) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}`;

/**
 * Agent instruction files. They are Markdown, but an agent acts on them, so a change to one is
 * never Markdown-only: the always-run jobs (where the agent checks live) still run. Matched
 * without regard to case (`isAgentInstruction`): a case-insensitive file system or tool reads
 * `Agents.md` as `AGENTS.md`, and treating too many files as instructions only runs more.
 */
export const AGENT_INSTRUCTIONS = [
  "**/AGENTS.md",
  "**/AGENT.md",
  "**/CLAUDE.md",
  "**/CLAUDE.local.md",
  "**/GEMINI.md",
  ".github/copilot-instructions.md",
  ".github/instructions/",
  ".github/prompts/",
  ".github/agents/",
  ".github/chatmodes/",
  ".claude/",
  ".cursor/",
  ".windsurf/",
  ".gemini/",
  ".junie/",
  ".kiro/",
  ".clinerules/",
  ".roo/",
  ".codex/",
  ".amazonq/",
  ".continue/",
];

const AGENT_INSTRUCTIONS_LOWER = AGENT_INSTRUCTIONS.map((glob) => glob.toLowerCase());

/** Whether `path` is an agent instruction file, ignoring case. */
export const isAgentInstruction = (path) => matchesAny(AGENT_INSTRUCTIONS_LOWER, path.toLowerCase());

/** Whether `changedFiles` is a non-empty list of Markdown files the configuration lets skip CI. */
export function isMarkdownOnly(config, changedFiles) {
  if (!config.markdownOnly || !changedFiles || changedFiles.length === 0) {
    return false;
  }
  return changedFiles.every(
    (path) => MARKDOWN.test(path) && !isAgentInstruction(path) && !matchesAny(config.markdownOnly.exclude, path)
  );
}

/**
 * @param {object} config normalised configuration
 * @param {{ event: string, baseRef?: string, draft?: boolean, conflict?: boolean,
 *   changedFiles: string[] | null, workspaces?: { name: string, dir: string, deps: string[] }[],
 *   labels?: string[], untrusted?: string,
 *   unknown?: { ecosystem: string, dir: string, manifest: string, reason: string }[] }} input
 *   `untrusted` is set when the config isn't from a trusted source (the base has none yet): the
 *   reason why, and the plan is then `full` whatever the change. `unknown` lists the components an
 *   ecosystem adapter couldn't read; a change that reaches one plans `full` (see `selectJobs`).
 * @returns {{ mode: string, reason: string, jobs: Record<string, boolean> }}
 */
export function planJobs(config, input) {
  const {
    event,
    baseRef = "",
    draft = false,
    conflict = false,
    changedFiles,
    workspaces = [],
    labels = [],
    untrusted = "",
    unknown = [],
  } = input;
  const pullRequest = event === "pull_request";
  if (pullRequest && draft) {
    return { mode: "draft", reason: "draft pull request", jobs: allJobs(config, false) };
  }
  if (pullRequest && conflict) {
    return { mode: "conflict", reason: "merge conflict", jobs: allJobs(config, false) };
  }
  if (untrusted) {
    return { mode: "full", reason: untrusted, jobs: allJobs(config, true) };
  }
  const label = pullRequest ? fullLabelOf(config, labels) : "";
  if (label) {
    return { mode: "full", reason: `label ${label} requests full verification`, jobs: allJobs(config, true) };
  }
  if (config.fullBranches.includes(baseRef) && (pullRequest || event === "push")) {
    const what = pullRequest ? "pull request into" : "push to";
    return { mode: "full", reason: `${what} ${baseRef}`, jobs: allJobs(config, true) };
  }
  if (!pullRequest) {
    return { mode: "full", reason: `${event || "unknown"} event`, jobs: allJobs(config, true) };
  }
  if (!Array.isArray(changedFiles)) {
    return { mode: "full", reason: "no comparison base", jobs: allJobs(config, true) };
  }

  if (isMarkdownOnly(config, changedFiles)) {
    return {
      mode: "markdown",
      reason: `Markdown only: ${list(changedFiles)}`,
      jobs: allJobs(config, false),
    };
  }

  const selection = selectJobs(config, changedFiles, workspaces, unknown);
  if (selection.unknown.length > 0) {
    return {
      mode: "full",
      reason: `components ci-kit can't read: ${list(selection.unknown.map(describeUnknown))}`,
      jobs: allJobs(config, true),
    };
  }
  if (selection.unplaced.length > 0) {
    return {
      mode: "full",
      reason: `outside any mapped path: ${list(selection.unplaced)}`,
      jobs: allJobs(config, true),
    };
  }
  return { mode: "impact", reason: selection.reason, jobs: selection.jobs };
}

/** Control characters (and Unicode line separators) shown as `?`. */
const printable = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

/** An unknown component, for the plan's reason. */
const describeUnknown = (item) => printable(`${item.manifest} (${item.reason})`);

/**
 * The jobs `changedFiles` select, the files nothing places, and the unknown components the change
 * reaches. `unknown` lists what an ecosystem adapter couldn't read (`{ ecosystem, dir, manifest,
 * reason }`): a changed file in its directory reaches it, and so does a change that affects any
 * component of its ecosystem, since what depends on that component isn't known. A component with
 * `placesFiles: false` (declared only by the pull request) owns files but doesn't place them, and
 * a component's `inputs` (root files it reads) affect it without placing them.
 */
export function selectJobs(config, changedFiles, workspaces = [], unknown = []) {
  const owners = new Set();
  const unplaced = [];
  const reached = new Set();
  const inputs = Object.entries(config.workspaceInputs);
  const jobPaths = Object.values(config.jobs).flatMap((selector) => selector.paths);
  for (const path of changedFiles) {
    let placed = false;
    for (const owner of ownersOf(workspaces, path)) {
      owners.add(owner.name);
      placed ||= owner.placesFiles !== false;
    }
    // A root file a component reads (its `inputs`) affects it, but places nothing: a file no
    // component owns still plans full unless the config maps it.
    for (const ws of workspaces) {
      if (ws.inputs?.includes(path)) {
        owners.add(ws.name);
      }
    }
    for (const item of unknown) {
      if (item.dir === "" || path.startsWith(`${item.dir}/`)) {
        reached.add(item);
      }
    }
    for (const [name, patterns] of inputs) {
      if (matchesAny(patterns, path)) {
        owners.add(name);
        placed = true;
      }
    }
    if (
      !placed &&
      !matchesAny(jobPaths, path) &&
      !matchesAny(config.noImpact, path) &&
      !matchesAny(config.alwaysRunPaths, path)
    ) {
      unplaced.push(path);
    }
  }
  const affected = withDependents(workspaces, [...owners]);
  const touched = new Set(workspaces.filter((ws) => ws.ecosystem && affected.has(ws.name)).map((ws) => ws.ecosystem));
  for (const item of unknown) {
    if (touched.has(item.ecosystem)) {
      reached.add(item);
    }
  }
  const named = new Set(Object.values(config.jobs).flatMap((selector) => selector.workspaces.filter((n) => n !== "*")));
  const jobs = {};
  for (const [job, selector] of Object.entries(config.jobs)) {
    const byWorkspace = selector.workspaces.some((name) =>
      name === "*" ? [...affected].some((ws) => !named.has(ws)) : affected.has(name)
    );
    const byPath = changedFiles.some((path) => matchesAny(selector.paths, path));
    jobs[job] = byWorkspace || byPath;
  }
  const names = [...affected].sort();
  return {
    jobs,
    unplaced,
    unknown: [...reached],
    reason: names.length > 0 ? `affects ${names.join(", ")}` : "no workspace affected",
  };
}

/**
 * Problems with a plan job's outputs: missing or malformed values, or a plan that contradicts its
 * event. Any problem discards the plan, and the result judge then requires every job.
 *
 * @param {object} config
 * @param {Record<string, string> | undefined} outputs the plan job's outputs (strings)
 * @param {{ event: string, baseRef: string, draft: boolean, labels?: string[] }} context
 * @returns {string[]}
 */
export function planProblems(config, outputs, { event, baseRef, draft, labels = [] }) {
  if (!outputs || typeof outputs !== "object") {
    return ["no outputs"];
  }
  const problems = [];
  if (!MODES.includes(outputs.mode)) {
    problems.push(`mode is ${JSON.stringify(outputs.mode ?? null)}`);
  }
  const jobIds = Object.keys(config.jobs);
  for (const job of jobIds) {
    if (outputs[job] !== "true" && outputs[job] !== "false") {
      problems.push(`${job} is ${JSON.stringify(outputs[job] ?? null)}`);
    }
  }
  if (problems.length > 0) {
    return problems;
  }
  const selected = jobIds.filter((job) => outputs[job] === "true");
  const skipped = jobIds.filter((job) => outputs[job] !== "true");
  const pullRequest = event === "pull_request";
  const isDraft = pullRequest && draft;
  const forced = pullRequest && !draft ? fullLabelOf(config, labels) : "";
  const scoped = pullRequest && !draft && !config.fullBranches.includes(baseRef) && !forced;
  const selectsNothing = (mode) => {
    if (selected.length > 0) {
      problems.push(`a ${mode} plan selects ${selected.join(", ")}`);
    }
  };
  switch (outputs.mode) {
    case "draft":
      if (!isDraft) {
        problems.push("mode draft for a change that isn't a draft pull request");
      }
      selectsNothing("draft");
      break;
    case "conflict":
      if (!pullRequest || draft) {
        problems.push("mode conflict for a change that isn't a ready pull request");
      }
      selectsNothing("conflict");
      break;
    case "remerge":
      problems.push("mode remerge is disabled since 1.3.2: an earlier run doesn't verify this merge candidate");
      break;
    case "markdown":
      if (!scoped) {
        problems.push(
          `mode ${outputs.mode} for ${forced ? `a pull request labeled ${forced}` : "an event"} that must run every job`
        );
      }
      if (!config.markdownOnly) {
        problems.push("mode markdown, but markdownOnly is off");
      }
      selectsNothing(outputs.mode);
      break;
    case "impact":
      if (!scoped) {
        problems.push(
          `mode impact for ${forced ? `a pull request labeled ${forced}` : "an event"} that must run every job`
        );
      }
      break;
    case "full":
      if (isDraft) {
        problems.push("mode full for a draft pull request");
      }
      if (skipped.length > 0) {
        problems.push(`a full plan skips ${skipped.join(", ")}`);
      }
      break;
  }
  return problems;
}
