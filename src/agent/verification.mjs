/**
 * R14's verification requirement (docs/design/R14-ai-contribution-planning.md, "Verification"):
 * what a contribution must run, before the change from its declared scope, and after it as a
 * union nothing can shrink.
 *
 * Pure and deterministic: the config is the base's normalised config, the workspaces and unknown
 * components are the base's graph, as the planner takes them. No model, no network, no clock.
 *
 * **Before the change** the scope's entries are one changed-path set, planned once:
 * 1. every entry an exact path: the planner's own plan of those paths, as a ready pull request into
 *    the base branch (`basis: proven`);
 * 2. any directory or suffix entry (`dir/**`, `dir/**\/*.ext`, `**\/*.ext`): a sound
 *    over-approximation. A job is required when one of its `paths` globs could match some path in
 *    the entry; a workspace or component whose root nests with the entry's directory (either way)
 *    is affected, with its dependents through the planner's own closure; the always-run jobs are
 *    required; and `markdownOnly`, `noImpact` and the exact paths' narrowing are off. Anything the
 *    rule doesn't model or can't decide is `full`: an entry that may hold a file outside every
 *    mapped path, a reachable component an adapter couldn't read, an uncertain edge, a
 *    `workspaceInputs` glob the entry could match, a chain the closure truncates;
 * 3. the kind's floor raises the result (`full`, or the non-Markdown plan for `plan-not-markdown`).
 *
 * **After the change** the requirement is the union of the contract's pre-change requirement, the
 * declared kind's floor raised by the floors of the kinds whose paths the change touches (a
 * dependency manifest or lockfile: `security-remediation`; a docker or terraform root:
 * `infrastructure`), and the actual change's plan as CI result would compute it.
 *
 * Soundness of step 2 against src/glob.mjs: a glob compiles to `^L…S$`, where L is its literal text
 * before the first wildcard and S its literal text after the last one (a trailing `/` is `**`).
 * Every path it matches starts with L and ends with S. Every path in an entry starts with its
 * directory and its file name ends with its suffix. So a glob and an entry share a path only if L
 * and the entry's directory are prefixes one of the other and, when both end in fixed text, S and
 * the suffix are suffixes one of the other: `couldMatch` tests exactly these necessary conditions,
 * so it never answers "no" for a glob that can match. `covers` answers "yes" only for globs whose
 * every match condition the entry implies (`**`, `P/**`, `P/**\/*S` with P a literal ancestor of the
 * entry's directory and S a suffix of its suffix), so it never answers "yes" for an entry holding a
 * path the glob misses. test/agent-verification.test.mjs holds both to the planner with properties.
 */

import { isDependencyFile } from "../discover.mjs";
import { planJobs, selectJobs } from "../plan.mjs";
import { parseScope } from "./scope.mjs";
import { kindOf } from "./taxonomy.mjs";

const WILDCARD = /[*?]/;
// A file name no glob in a config is written to match: it only places the synthetic change in the
// workspace it is under, so the planner's own closure finds that workspace's dependents.
const SYNTHETIC = ".ci-kit-scope-probe";

/** An unbounded entry's shape: `{ prefix, suffix }`, `prefix` "" or ending in `/`. */
export function shapeOf(entry) {
  switch (entry.form) {
    case "subtree":
      return { prefix: `${entry.dir}/`, suffix: "" };
    case "subtree-suffix":
      return { prefix: `${entry.dir}/`, suffix: entry.suffix };
    case "suffix":
      return { prefix: "", suffix: entry.suffix };
    default:
      return null;
  }
}

/** A glob's literal head and tail, after src/glob.mjs's trailing-slash rule. */
function literals(glob) {
  const source = glob.endsWith("/") ? `${glob}**` : glob;
  const first = source.search(WILDCARD);
  if (first === -1) return { exact: true, head: source, tail: source };
  let last = -1;
  for (let i = source.length - 1; i >= 0; i--) {
    if (source[i] === "*" || source[i] === "?") {
      last = i;
      break;
    }
  }
  return { exact: false, head: source.slice(0, first), tail: source.slice(last + 1) };
}

/** Whether `glob` could match some path in the entry of `shape`. Leans "yes". */
export function couldMatch(glob, shape) {
  const { exact, head, tail } = literals(glob);
  if (exact) {
    return head.startsWith(shape.prefix) && head.length > shape.prefix.length && head.endsWith(shape.suffix);
  }
  if (!(head.startsWith(shape.prefix) || shape.prefix.startsWith(head))) return false;
  if (shape.suffix === "" || tail === "") return true;
  // A match ends in `tail`; an entry's path ends in its suffix. Only a tail without `/` can be the
  // end of a file name; one with `/` still can't end a path that ends in the suffix unless one of
  // them ends the other.
  return tail.endsWith(shape.suffix) || shape.suffix.endsWith(tail);
}

/** Whether every path in the entry of `shape` matches `glob`. Leans "no". */
export function covers(glob, shape) {
  const source = glob.endsWith("/") ? `${glob}**` : glob;
  if (source === "**") return true;
  const tree = /^((?:[^*?/]+\/)*)\*\*$/.exec(source);
  if (tree) return shape.prefix.startsWith(tree[1]);
  const named = /^((?:[^*?/]+\/)*)\*\*\/\*([^*?/]*)$/.exec(source);
  if (named) return shape.prefix.startsWith(named[1]) && shape.suffix.endsWith(named[2]);
  return false;
}

const nests = (dir, prefix) => {
  const root = dir === "" ? "" : `${dir}/`;
  return root.startsWith(prefix) || prefix.startsWith(root);
};

/** Every job of the config, required or not. */
const allOf = (config, value) => Object.fromEntries(Object.keys(config.jobs).map((job) => [job, value]));

const full = (config, reason) => ({ mode: "full", basis: "full", reason, jobs: allOf(config, true) });

/**
 * The plan of one unbounded entry: `{ mode, jobs, reason }`, `full` whenever the rule can't decide.
 */
function entryPlan(config, shape, { workspaces, unknown }) {
  // A component at the repository root places no file (ownersOf gives it none), so it never
  // proves the entry's files placed; a non-root workspace the entry is inside does (#128 review).
  const placing = workspaces.filter((ws) => ws.placesFiles !== false && ws.dir !== "");
  const coveredByWorkspace = placing.some((ws) => shape.prefix.startsWith(`${ws.dir}/`));
  const globs = [
    ...Object.values(config.jobs).flatMap((selector) => selector.paths),
    ...config.noImpact,
    ...config.alwaysRunPaths,
  ];
  if (!coveredByWorkspace && !globs.some((glob) => covers(glob, shape))) {
    return { mode: "full", reason: "the entry can hold a file outside every mapped path" };
  }
  if (unknown.some((item) => nests(item.dir, shape.prefix))) {
    return { mode: "full", reason: "the entry can reach a component an adapter couldn't read" };
  }
  if (Object.values(config.workspaceInputs ?? {}).some((patterns) => patterns.some((g) => couldMatch(g, shape)))) {
    return { mode: "full", reason: "a workspace input the entry could match isn't modelled" };
  }
  const reached = workspaces.filter((ws) => nests(ws.dir, shape.prefix));
  const synthetic = reached.map((ws) => (ws.dir === "" ? SYNTHETIC : `${ws.dir}/${SYNTHETIC}`));
  const selection = selectJobs(config, synthetic, workspaces, unknown);
  if (
    selection.unknown.length > 0 ||
    selection.truncated ||
    selection.uncertain.length > 0 ||
    truncatedAlone(config, synthetic, workspaces, unknown)
  ) {
    return { mode: "full", reason: "the entry reaches an unreadable component, an uncertain edge or a long chain" };
  }
  if (selection.unplaced.length > 0) {
    return { mode: "full", reason: "a workspace the entry reaches doesn't place its files" };
  }
  const jobs = {};
  for (const [job, selector] of Object.entries(config.jobs)) {
    jobs[job] = selection.jobs[job] === true || selector.paths.some((glob) => couldMatch(glob, shape));
  }
  return { mode: "impact", jobs, reason: selection.reason };
}

/**
 * Whether a change to one of `seeds` alone takes a chain the closure truncates. Seeded together,
 * every seed starts at depth zero, so a chain from one seed can look short when another seed sits
 * along it; a change can touch only that one (#128 review). A subset truncates only if one of its
 * seeds does alone (a seed's depth is its distance from the nearest seed), so each seed is enough.
 */
function truncatedAlone(config, seeds, workspaces, unknown) {
  return seeds.length > 1 && seeds.some((seed) => selectJobs(config, [seed], workspaces, unknown).truncated);
}

/** The union of requirements: each `{ mode, jobs }`. `full` wins; then impact over markdown. */
export function unionOf(config, ...parts) {
  if (parts.some((part) => part.mode === "full")) {
    const reasons = parts.filter((part) => part.mode === "full").map((part) => part.reason);
    return { mode: "full", reason: reasons.join("; "), jobs: allOf(config, true) };
  }
  const jobs = allOf(config, false);
  for (const part of parts) for (const [job, value] of Object.entries(part.jobs ?? {})) jobs[job] ||= value === true;
  const modes = parts.map((part) => part.mode).filter((mode) => mode !== "none");
  const mode = modes.length === 0 ? "none" : modes.every((m) => m === "markdown") ? "markdown" : "impact";
  return {
    mode,
    reason: parts
      .map((part) => part.reason)
      .filter(Boolean)
      .join("; "),
    jobs,
  };
}

const planOf = (config, changedFiles, { baseRef, workspaces, unknown }) =>
  planJobs(config, { event: "pull_request", baseRef, changedFiles, workspaces, unknown });

/** A plan of the same paths with `markdownOnly` off: what `plan-not-markdown` accepts. */
const notMarkdown = (config, changedFiles, graph) => planOf({ ...config, markdownOnly: false }, changedFiles, graph);

/**
 * Why a task's scope and kind can't be planned, or null: an ambiguous entry, an unknown kind, an
 * empty scope for a kind that changes paths, or paths for one (`issue`, `review`) that changes none.
 */
export function scopeProblem(scope, kind) {
  const parsed = parseScope(scope);
  if (parsed.problems.length > 0) return `an ambiguous scope entry: ${parsed.problems[0].error}`;
  const declared = kindOf(kind);
  if (!declared) return "a kind the taxonomy doesn't know";
  if (declared.floor === "none") return parsed.entries.length > 0 ? `a ${kind} contribution changes no path` : null;
  return parsed.entries.length === 0 ? "an empty scope" : null;
}

/**
 * The pre-change requirement of a scope: `{ mode, basis, reason, jobs, alwaysRun }`, or
 * `{ error }` for a scope with an ambiguous entry or an unknown kind (rejected, never planned).
 * `graph` is `{ baseRef, workspaces, unknown }` at the base.
 */
export function preChange(config, { scope, kind, baseRef = "", workspaces = [], unknown = [] }) {
  const problem = scopeProblem(scope, kind);
  if (problem) return { error: problem };
  const parsed = parseScope(scope);
  const declared = kindOf(kind);
  const graph = { baseRef, workspaces, unknown };
  const alwaysRun = [...(config.alwaysRun ?? [])].sort();
  const done = (result) => ({ ...result, alwaysRun });
  if (declared.floor === "none") {
    return done({ mode: "none", basis: "proven", reason: `${kind} changes no path`, jobs: allOf(config, false) });
  }
  if (declared.floor === "full") return done(full(config, `the ${kind} floor is full verification`));
  // The planner's own rule before any selection: a pull request into a full branch runs everything.
  if ((config.fullBranches ?? []).includes(baseRef)) return done(full(config, `pull request into ${baseRef}`));
  const exacts = parsed.entries.filter((entry) => entry.form === "exact").map((entry) => entry.path);
  const unbounded = parsed.entries.filter((entry) => entry.form !== "exact");
  // An exact path another kind owns (a lockfile, an infrastructure root) brings that kind's floor
  // before the change, as postChange does after it: declaring `code` can't plan a lockfile lower.
  const touched = touchedFloors(exacts, workspaces).map((id) => kindOf(id)?.floor ?? "full");
  if (touched.includes("full")) {
    return done(full(config, `${touchedFloors(exacts, workspaces).join(", ")} in scope requires full verification`));
  }
  const parts = [];
  // An exact path changed alone can take a chain the paths planned together don't truncate.
  if (truncatedAlone(config, exacts, workspaces, unknown)) {
    return done(full(config, "a path in scope, changed alone, reaches a chain the closure truncates"));
  }
  if (unbounded.length === 0) {
    let plan = planOf(config, exacts, graph);
    if (declared.floor === "plan-not-markdown" && plan.mode === "markdown") plan = notMarkdown(config, exacts, graph);
    parts.push(plan);
  } else {
    if (exacts.length > 0) parts.push(planOf({ ...config, markdownOnly: false, noImpact: [] }, exacts, graph));
    for (const entry of unbounded) parts.push(entryPlan(config, shapeOf(entry), graph));
  }
  const result = unionOf(config, ...parts);
  if (result.mode === "full") return done({ ...result, basis: "full" });
  return done({ ...result, basis: "proven" });
}

/** The floors the change's own paths imply, beyond the declared kind's. */
export function touchedFloors(changedFiles, workspaces = []) {
  const kinds = new Set();
  for (const path of changedFiles) {
    if (isDependencyFile(path)) kinds.add("security-remediation");
    for (const ws of workspaces) {
      if (!["docker", "terraform"].includes(ws.ecosystem)) continue;
      if (ws.dir === "" || path.startsWith(`${ws.dir}/`)) kinds.add("infrastructure");
    }
  }
  return [...kinds].sort();
}

/**
 * The post-change requirement: the union of `required` (the contract's pre-change requirement),
 * the floors (the declared kind's and every touched kind's), and the actual change's plan. Nothing
 * removes a job from it. `{ mode, reason, jobs, floors }`.
 */
export function postChange(config, { required, kind, changedFiles, baseRef = "", workspaces = [], unknown = [] }) {
  const graph = { baseRef, workspaces, unknown };
  const actual = planOf(config, changedFiles, graph);
  const floors = [kind, ...touchedFloors(changedFiles, workspaces)].map((id) => kindOf(id)?.floor ?? "full");
  const parts = [required, actual];
  if (floors.includes("full"))
    parts.push(full(config, "a kind the change declares or touches requires full verification"));
  if (floors.includes("plan-not-markdown")) parts.push(notMarkdown(config, changedFiles, graph));
  const result = unionOf(config, ...parts);
  return { ...result, floors: [...new Set(floors)].sort() };
}
