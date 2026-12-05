/**
 * Which planned jobs a change needs, and whether a plan is consistent with its event.
 *
 * Modes, checked in this order:
 * - `draft`: a draft pull request. Selects no job, or with a draft profile (`draft: { "jobs" }`)
 *   exactly the profile's jobs. CI result fails every draft, whatever ran.
 * - `conflict`: a ready pull request GitHub can't merge. Selects no job; the run fails.
 * - `full`: every planned job. A ready pull request carrying one of `fullLabels`, a pull request
 *   into or a push to one of `fullBranches`, any push, any other event (a schedule, a manual run, a
 *   merge queue unless `mergeQueue` opts in), a missing comparison base, a changed file nothing in
 *   the configuration places, a change that reaches a component an ecosystem adapter couldn't
 *   read, or a chain of dependents longer than the closure follows (src/graph.mjs).
 * - `remerge`: no longer produced. Until 1.3.2 it skipped every job when the head re-merged an
 *   earlier head that had passed; an earlier run doesn't verify the merge candidate
 *   (GHSA-6w26-j475-gv7x), so a `remerge` plan is now always unusable and the judge requires
 *   every job.
 * - `markdown`: every changed file is Markdown no job builds (`markdownOnly`), and none is an agent
 *   instruction file. Selects no job, and the always-run jobs are skipped too.
 * - `impact`: the jobs the changed files select.
 *
 * Only `impact` and `markdown` can skip work, and only on a ready pull request into a
 * branch outside `fullBranches`, or on a merge group into one when the base's config opts in
 * (`mergeQueuePlan`). Everything else fails towards running.
 */

import { matchesAny } from "./glob.mjs";
import { MAX_DEPTH, closure, plannedEdges } from "./graph.mjs";
import { ownersOf } from "./workspaces.mjs";

export const MODES = ["draft", "conflict", "remerge", "markdown", "full", "impact"];

const MARKDOWN = /\.(md|markdown)$/i;

const allJobs = (config, value) => Object.fromEntries(Object.keys(config.jobs).map((job) => [job, value]));

/** The draft profile's jobs (`draft: { "jobs" }`), or [] without one. */
export const draftProfile = (config) => (config.draft ? config.draft.jobs : []);

/**
 * The plan of a draft pull request: no job, or exactly the draft profile's jobs. Without a profile
 * it is what every release before 1.6.0 planned, reason included.
 */
function draftPlan(config) {
  const profile = draftProfile(config);
  if (profile.length === 0) {
    return { mode: "draft", reason: "draft pull request", jobs: allJobs(config, false) };
  }
  const jobs = Object.fromEntries(Object.keys(config.jobs).map((job) => [job, profile.includes(job)]));
  return { mode: "draft", reason: `draft pull request, draft profile: ${profile.join(", ")}`, jobs };
}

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
 * Whether a `merge_group` run may plan from its own changes, as a scoped pull request does:
 * `{ impact, why }`. Shared by the planner and the judge, so both decide alike. `impact` needs
 * all of: `mergeQueue: { "plan": "impact" }` in a config read from the merge group's base commit
 * (`configOrigin` "base", which config-source.mjs gives a merge group only from
 * `merge_group.base_sha`); a well-formed base commit, head commit and branch in the event; the
 * run's own commit as the head; and a target branch outside `fullBranches`. Otherwise `why` says
 * what was missing ("" when the config doesn't opt in), and the merge group runs every job.
 * Nothing from an earlier run is consulted: each merge group is planned from its own diff.
 *
 * @param {object} config normalised configuration
 * @param {{ event: string, mergeGroup?: { baseSha: string, headSha: string, baseRef: string } | null,
 *   runSha?: string, configOrigin?: string }} context
 * @returns {{ impact: boolean, why: string }}
 */
export function mergeQueuePlan(config, { event, mergeGroup = null, runSha = "", configOrigin = "" }) {
  if (event !== "merge_group" || config.mergeQueue?.plan !== "impact") {
    return { impact: false, why: "" };
  }
  if (configOrigin !== "base") {
    return { impact: false, why: "mergeQueue applies only to the base commit's config, read with config-source: base" };
  }
  if (!mergeGroup?.baseSha || !mergeGroup.headSha || !mergeGroup.baseRef) {
    return { impact: false, why: "the event's merge group base, head or branch is missing or malformed" };
  }
  if (mergeGroup.headSha !== runSha) {
    return { impact: false, why: "the run's commit isn't the merge group's head" };
  }
  if (config.fullBranches.includes(mergeGroup.baseRef)) {
    return { impact: false, why: `merge queue into ${mergeGroup.baseRef}` };
  }
  return { impact: true, why: "" };
}

/**
 * The plan `planJobs` makes without the workspaces and components, or null when it selects jobs by
 * them: a draft, a conflict, a config that isn't trusted, a full label or branch, an event that
 * runs every job, no comparison base, a Markdown-only change. The protected verifier asks it
 * first, so it doesn't read the component graphs for a plan that doesn't use them.
 * @param {object} config normalised configuration
 * @param {object} input as `planJobs` takes it
 * @returns {{ mode: string, reason: string, jobs: Record<string, boolean> } | null}
 */
export function planBeforeSelection(config, input) {
  const {
    event,
    baseRef = "",
    draft = false,
    conflict = false,
    changedFiles,
    labels = [],
    untrusted = "",
    queue = { impact: false, why: "" },
  } = input;
  const pullRequest = event === "pull_request";
  const queued = event === "merge_group" && queue.impact === true;
  if (pullRequest && draft) {
    return draftPlan(config);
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
  if (!pullRequest && !queued) {
    const why = event === "merge_group" && queue.why ? ` (${queue.why})` : "";
    return { mode: "full", reason: `${event || "unknown"} event${why}`, jobs: allJobs(config, true) };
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
  return null;
}

/**
 * @param {object} config normalised configuration
 * @param {{ event: string, baseRef?: string, draft?: boolean, conflict?: boolean,
 *   changedFiles: string[] | null, workspaces?: { name: string, dir: string, deps: string[] }[],
 *   labels?: string[], untrusted?: string,
 *   unknown?: { ecosystem: string, dir: string, manifest: string, reason: string }[],
 *   queue?: { impact: boolean, why: string } }} input
 *   `untrusted` is set when the config isn't from a trusted source (the base has none yet): the
 *   reason why, and the plan is then `full` whatever the change. `unknown` lists the components an
 *   ecosystem adapter couldn't read; a change that reaches one plans `full` (see `selectJobs`).
 *   `queue` is `mergeQueuePlan`'s answer for a `merge_group` run: with `impact`, the merge group
 *   is planned from `changedFiles` as a scoped pull request is; otherwise it runs every job.
 * @returns {{ mode: string, reason: string, jobs: Record<string, boolean> }}
 */
export function planJobs(config, input) {
  const early = planBeforeSelection(config, input);
  if (early) {
    return early;
  }
  const { changedFiles, workspaces = [], unknown = [] } = input;
  const selection = selectJobs(config, changedFiles, workspaces, unknown);
  if (selection.unknown.length > 0) {
    return {
      mode: "full",
      reason: `components ci-kit can't read: ${list(selection.unknown.map(describeUnknown))}`,
      jobs: allJobs(config, true),
    };
  }
  if (selection.truncated) {
    return {
      mode: "full",
      reason: `a chain of dependents longer than ${MAX_DEPTH} edges`,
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

/** An uncertain name, for the plan's reason. */
const describeUncertain = (item) => printable(`${item.name} (${item.reason})`);

/** An unknown component, for the plan's reason. */
const describeUnknown = (item) => printable(`${item.manifest} (${item.reason})`);

/**
 * The jobs `changedFiles` select, the files nothing places, and the unknown components the change
 * reaches. `unknown` lists what an ecosystem adapter couldn't read (`{ ecosystem, dir, manifest,
 * reason }`): a changed file in its directory reaches it, and so does a change that affects any
 * component of its ecosystem, since what depends on that component isn't known. A component with
 * `placesFiles: false` (declared only by the pull request) owns files but doesn't place them, and
 * a component's `inputs` (root files it reads) affect it without placing them.
 *
 * What a change affects is the closure over every edge the planner follows (`plannedEdges`):
 * each component's dependencies, the config's `workspaceDependencies`, and with
 * `crossEcosystemEdges` the edges between ecosystems. A declared dependency on a name the base's
 * graph doesn't have makes its dependent uncertain, and so affected by every change. `truncated`
 * is set when a chain of dependents is too long to follow; the plan is then `full`.
 *
 * What `ci-kit explain` reports comes from here too, so it can't drift from the plan: `causes`
 * maps each name the change affects directly to the first cause found (`{ via: "file", file }`,
 * `{ via: "reads", file }`, `{ via: "input", file }` or `{ via: "uncertain", reason }`), `via` is
 * the closure's edge that first reached each other affected name, `edges` the edges followed, and
 * with `{ explain: true }`, `selected` gives each job the affected names (`workspaces`) and changed
 * files (`files`) that select it: a job is selected exactly when either is non-empty. Without it
 * (the plan's own call) each job stops at its first match, through the same predicates.
 */
export function selectJobs(config, changedFiles, workspaces = [], unknown = [], { explain = false } = {}) {
  const owners = new Set();
  const causes = new Map();
  const seed = (name, cause) => {
    owners.add(name);
    if (!causes.has(name)) {
      causes.set(name, cause);
    }
  };
  const unplaced = [];
  const reached = new Set();
  const inputs = Object.entries(config.workspaceInputs);
  const jobPaths = Object.values(config.jobs).flatMap((selector) => selector.paths);
  for (const path of changedFiles) {
    let placed = false;
    for (const owner of ownersOf(workspaces, path)) {
      seed(owner.name, { via: "file", file: path });
      placed ||= owner.placesFiles !== false;
    }
    // A root file a component reads (its `inputs`) affects it, but places nothing: a file no
    // component owns still plans full unless the config maps it.
    for (const ws of workspaces) {
      if (ws.inputs?.includes(path)) {
        seed(ws.name, { via: "reads", file: path });
      }
    }
    for (const item of unknown) {
      if (item.dir === "" || path.startsWith(`${item.dir}/`)) {
        reached.add(item);
      }
    }
    for (const [name, patterns] of inputs) {
      if (matchesAny(patterns, path)) {
        seed(name, { via: "input", file: path });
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
  const graph = plannedEdges(config, workspaces);
  for (const { name, reason } of graph.uncertain) {
    if (!causes.has(name)) {
      causes.set(name, { via: "uncertain", reason });
    }
  }
  const { affected, via, truncated } = closure(graph.edges, [...owners, ...graph.uncertain.map((item) => item.name)]);
  const touched = new Set(workspaces.filter((ws) => ws.ecosystem && affected.has(ws.name)).map((ws) => ws.ecosystem));
  for (const item of unknown) {
    if (touched.has(item.ecosystem)) {
      reached.add(item);
    }
  }
  const named = new Set(Object.values(config.jobs).flatMap((selector) => selector.workspaces.filter((n) => n !== "*")));
  const isUnnamed = (ws) => !named.has(ws);
  // The two predicates a job is selected by: an affected name it lists ("*": one no job names),
  // and a changed file its paths match.
  const byName = (name) => (name === "*" ? [...affected].some(isUnnamed) : affected.has(name));
  const byPath = (selector, path) => matchesAny(selector.paths, path);
  const unnamed = explain ? [...affected].filter(isUnnamed).sort() : [];
  const jobs = {};
  const selected = {};
  for (const [job, selector] of Object.entries(config.jobs)) {
    if (!explain) {
      jobs[job] = selector.workspaces.some(byName) || changedFiles.some((path) => byPath(selector, path));
      continue;
    }
    const names = [
      ...new Set(selector.workspaces.filter(byName).flatMap((name) => (name === "*" ? unnamed : [name]))),
    ].sort();
    const files = changedFiles.filter((path) => byPath(selector, path));
    selected[job] = { workspaces: names, files };
    jobs[job] = names.length > 0 || files.length > 0;
  }
  // A name can come from a config key or a pull request's manifest: printable, so no control
  // character (a line break before `::error::`, say) reaches the log through the reason.
  const names = [...affected].sort().map(printable);
  const doubt = graph.uncertain.length > 0 ? `; uncertain: ${list(graph.uncertain.map(describeUncertain))}` : "";
  return {
    jobs,
    ...(explain ? { selected } : {}),
    unplaced,
    unknown: [...reached],
    truncated,
    uncertain: graph.uncertain,
    affected,
    causes,
    via,
    edges: graph.edges,
    reason: `${names.length > 0 ? `affects ${names.join(", ")}` : "no workspace affected"}${doubt}`,
  };
}

/**
 * Problems with a plan job's outputs: missing or malformed values, or a plan that contradicts its
 * event. Any problem discards the plan, and the result judge then requires every job.
 *
 * @param {object} config
 * @param {Record<string, string> | undefined} outputs the plan job's outputs (strings)
 * @param {{ event: string, baseRef: string, draft: boolean, labels?: string[],
 *   mergeGroup?: object | null, runSha?: string, configOrigin?: string }} context the run, and
 *   for a merge group the judge's own config origin (see `mergeQueuePlan`)
 * @returns {string[]}
 */
export function planProblems(config, outputs, context) {
  const { event, baseRef, draft, labels = [] } = context;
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
  const queue = mergeQueuePlan(config, context);
  const scoped = (pullRequest && !draft && !config.fullBranches.includes(baseRef) && !forced) || queue.impact;
  // Why a merge group must run every job, when the config opts in but this one can't scope.
  const queueWhy = queue.why ? ` (${queue.why})` : "";
  const selectsNothing = (mode) => {
    if (selected.length > 0) {
      problems.push(`a ${mode} plan selects ${selected.join(", ")}`);
    }
  };
  switch (outputs.mode) {
    case "draft": {
      if (!isDraft) {
        problems.push("mode draft for a change that isn't a draft pull request");
      }
      // A draft plan selects exactly the draft profile, so nothing without one.
      const profile = draftProfile(config);
      if (profile.length === 0) {
        selectsNothing("draft");
        break;
      }
      const outside = selected.filter((job) => !profile.includes(job));
      const left = profile.filter((job) => !selected.includes(job));
      if (outside.length > 0) {
        problems.push(`a draft plan selects ${outside.join(", ")}, outside the draft profile`);
      }
      if (left.length > 0) {
        problems.push(`a draft plan skips ${left.join(", ")}, in the draft profile`);
      }
      break;
    }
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
          `mode ${outputs.mode} for ${forced ? `a pull request labeled ${forced}` : "an event"} that must run every job${queueWhy}`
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
          `mode impact for ${forced ? `a pull request labeled ${forced}` : "an event"} that must run every job${queueWhy}`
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
