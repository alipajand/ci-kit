/**
 * The protected verifier (#40): a second judge of a pull request's CI run that the pull request
 * can't edit.
 *
 * Under `pull_request`, GitHub runs the pull request's own copy of the workflow, so CI result is a
 * step the pull request can rewrite. The verifier runs instead from a workflow on the default
 * branch, with ci-kit pinned at a trusted revision, and reads everything through the API: the run,
 * the pull request, its changed files, the base branch's tip and its config, workflow and
 * workspace manifests. It never checks out or executes the pull request's code; from the pull
 * request's tree it reads only its list of changed files and, as data, its workspace manifests
 * (and, when a person approves a policy change, its workflow file). It then:
 *
 * 1. ties the run to exactly one open pull request and checks its identity: the run id, event,
 *    workflow path and ref, head commit, head repository and branch must all be the pull
 *    request's, and the head must contain the base branch's current tip, so the run tested what
 *    would merge now;
 * 2. fails if the pull request changes a workflow, a local action or the config: the run executed
 *    those files from the pull request, so its job results say nothing without a human review
 *    (`approval` is the audited procedure for that review, below);
 * 3. recomputes the plan with the base's config and the base's and head's workspace graphs (and,
 *    with `componentGraph: "reconstruct"`, their ecosystem component graphs, src/verify-graph.mjs);
 * 4. takes the run's inventory: every job of the workflow, and every leg of each matrix, must be
 *    in the run exactly once, and the run must have no job the workflow doesn't define;
 * 5. judges the results with `verifyResults`, as CI result would with a trusted plan.
 *
 * Anything it can't answer (an API error, a truncated list, an unexpected value, a stale or
 * mismatched run) fails. The caller (`runVerify` in commands.mjs) posts the verdict as a check run
 * on the head and checks that no other App reports a check of the same name.
 *
 * With `approval`, a person who passed the protected environment's review (docs/VERIFIER_SETUP.md,
 * "Changing the policy") approves one policy change at one head commit. The verifier then requires
 * a policy change (an approval never stands in for the automatic verdict), plans every job, and
 * takes the inventory from the head's workflow, which is what the run executed.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, repositoryPath } from "./config.mjs";
import { plainText } from "./encode.mjs";
import { quotaShortfall } from "./github.mjs";
import { matchesAny } from "./glob.mjs";
import { checkMergeConflict } from "./merge-conflict.mjs";
import { planBeforeSelection, planJobs } from "./plan.mjs";
import { planJobProblems } from "./plan-job.mjs";
import { verifyResults } from "./result.mjs";
import { implementationSkew } from "./implementation.mjs";
import { GRAPH_LIMITS, componentGraphs } from "./verify-graph.mjs";
import { readWorkflow, splitLines, usesLines } from "./workflow.mjs";
import { mergeWorkspaces, readWorkspaces } from "./workspaces.mjs";

export const DEFAULT_CHECK_NAME = "ci-kit verify";

const SHA = /^[0-9a-f]{40,64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const BRANCH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const POSITIVE = (value) => Number.isSafeInteger(value) && value > 0;

/** The most changed files a comparison lists; at the cap the list may be incomplete. */
export const COMPARE_FILES_CAP = 300;

/** The most workspace manifests the verifier reads; past it, the plan runs every job. */
const MANIFESTS_CAP = 300;

/**
 * Every key of the base's config, by how the verifier treats it when it recomputes the plan
 * (docs/TRUST_MODEL.md, "What the verifier reconstructs"). The verifier has to reconstruct, from
 * data the pull request can't influence, every input that can change which jobs are required;
 * one it doesn't reconstruct makes it require every job. A key missing from this list, such as one
 * a later release adds, is treated the same way, so a new key can't shorten the recomputed plan
 * before someone decides how the verifier reads it (test/verify.test.mjs holds this list to the
 * config schema and to `normalizeConfig`'s keys).
 *
 * - `reconstructed`: read from the base's config and applied by the plan's own `planJobs`, with
 *   the graph it needs read through the API at the base and the head.
 * - `event`: selects jobs only on an event other than `pull_request`, the only event the
 *   verifier judges.
 * - `judge`: changes how results are judged, not which jobs are required.
 * - `inert`: changes neither.
 * - `full`: not reconstructed yet. While `active` holds for its value, every job is required.
 *   `reconstructedBy` names the reconstruction that would settle it (`unreconstructedInput`'s
 *   `reconstructs`), which isn't on by default yet.
 */
export const POLICY_INPUTS = Object.freeze({
  $schema: { handling: "inert" },
  version: { handling: "inert" },
  workflow: { handling: "reconstructed" },
  planJob: { handling: "reconstructed" },
  resultJob: { handling: "reconstructed" },
  jobs: { handling: "reconstructed" },
  workspaces: { handling: "reconstructed" },
  workspaceInputs: { handling: "reconstructed" },
  fullBranches: { handling: "reconstructed" },
  fullLabels: { handling: "reconstructed" },
  markdownOnly: { handling: "reconstructed" },
  noImpact: { handling: "reconstructed" },
  alwaysRun: { handling: "reconstructed" },
  alwaysRunPaths: { handling: "reconstructed" },
  release: { handling: "reconstructed" },
  // Declared edges: `planJobs` applies them to the graph it is given, the verifier's own (#19).
  workspaceDependencies: { handling: "reconstructed" },
  // The draft profile: `planJobs` plans it from the draft state the verifier reads, and the
  // judge fails every draft whatever ran (#23).
  draft: { handling: "reconstructed" },
  mergeQueue: { handling: "event" },
  manual: { handling: "event" },
  exactPlan: { handling: "judge" },
  remerge: { handling: "inert" },
  lint: { handling: "inert" },
  // The agent directories (R14, #27): only `ci-kit agent plan` reads them, never `planJobs`.
  migrationDirectories: { handling: "inert" },
  adrDirectory: { handling: "inert" },
  // GHSA-65r6-pc6f-g83v: the plan merges the adapters' component graphs into its own. The
  // verifier can read them through the API (src/verify-graph.mjs), but only with
  // `componentGraph: "reconstruct"`, off by default until that reading is accepted as equal to
  // the planner's: by default every job is required, as in 1.4.1. (The step 6 check names this
  // one itself.)
  components: {
    handling: "full",
    active: (value) => Array.isArray(value) && value.length > 0,
    reconstructedBy: "component-graph",
  },
  // The edges it derives come from the components' graphs: the same reconstruction settles it.
  // (The step 6 check names this one itself too.)
  crossEcosystemEdges: {
    handling: "full",
    active: (value) => value === true,
    reconstructedBy: "component-graph",
  },
});

/** The handlings that leave a key's value out of what the recomputed plan can't account for. */
const SETTLED = new Set(["reconstructed", "event", "judge", "inert"]);

/**
 * Why the verifier can't reconstruct `config`'s plan, or "" when it can. The first key, in
 * order, that fails closed decides:
 *
 * - a key `inputs` doesn't list;
 * - a key whose entry has a handling this function doesn't know;
 * - a `full` key whose value is active, unless `reconstructs` names its `reconstructedBy`: the
 *   caller reconstructed it. An `active` that is missing, throws, or answers anything but `false`
 *   counts as active.
 *
 * `inputs` is `POLICY_INPUTS`; the tests pass others to check the fail-closed paths.
 */
export function unreconstructedInput(config, inputs = POLICY_INPUTS, { reconstructs = [] } = {}) {
  for (const key of Object.keys(config).sort()) {
    const input = Object.hasOwn(inputs, key) ? inputs[key] : undefined;
    const name = JSON.stringify(printable(key, 40));
    if (input === null || typeof input !== "object") {
      return `the verifier doesn't know the config key ${name}: every job is required`;
    }
    if (SETTLED.has(input.handling)) {
      continue;
    }
    if (input.handling !== "full") {
      return `the verifier doesn't know how to read the config key ${name}: every job is required`;
    }
    if (typeof input.reconstructedBy === "string" && reconstructs.includes(input.reconstructedBy)) {
      continue;
    }
    let active = true;
    try {
      active = typeof input.active !== "function" || input.active(config[key]) !== false;
    } catch {
      active = true;
    }
    if (active) {
      return `the verifier doesn't reconstruct ${name} yet: every job is required`;
    }
  }
  return "";
}

/**
 * A value from an API answer, safe for a log line (src/encode.mjs `plainText`: no control or
 * Unicode line or bidirectional character, no command marker), with no backticks, and short.
 */
export function printable(value, max = 200) {
  const text = plainText(value).replace(/`/g, "?");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Changes the run executed from the pull request: workflows, local actions and the config. */
export function policyPatterns(configPath, workflowText) {
  const patterns = [".github/workflows/", ".github/actions/", "**/action.yml", "**/action.yaml", configPath];
  for (const { ref } of usesLines(splitLines(workflowText))) {
    // `./dir` and `$/dir` run this repository's action at the run's commit: the pull request's.
    const local = ref.match(/^(?:\.\/|\$\/)([^@\s]*)/)?.[1]?.replace(/\/+$/, "");
    if (local !== undefined) {
      patterns.push(local === "" || local === "." ? "**" : `${local}/`);
    }
  }
  return [...new Set(patterns.map((pattern) => pattern.toLowerCase()))];
}

/** The changed files `patterns` cover, compared without regard to case. */
export const policyChanges = (patterns, changedFiles) =>
  changedFiles.filter((path) => matchesAny(patterns, path.toLowerCase()));

/**
 * The first of the config's `fullLabels` (#52) among the pull request's labels, or "". A config
 * without the key requests nothing. The verdict names the label; `planJobs` reads the labels too.
 */
export function fullLabelRequested(config, labels) {
  const wanted = Array.isArray(config?.fullLabels) ? config.fullLabels : [];
  return wanted.find((name) => typeof name === "string" && labels.includes(name)) ?? "";
}

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === "" || line.trimStart().startsWith("#");

/**
 * `value` without a trailing comment: a `#` after whitespace, outside a quoted scalar (so
 * `["api # preview", cli] # legs` keeps the quoted `#`). An unterminated quote keeps the rest,
 * which the list counts then refuse.
 */
function stripComment(value) {
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (char === "\\" && quote === '"') {
        i++;
      } else if (char === quote) {
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && i > 0 && /\s/.test(value[i - 1])) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

/**
 * The index of the `]` that closes a flow list starting at `from`, skipping quoted scalars (so
 * `['a, [b]', c]` closes after `c`), or -1 when there is none.
 */
function closingBracket(text, from) {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\" && quote === '"') {
        i++;
      } else if (char === quote) {
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "]") {
      return i;
    }
  }
  return -1;
}

/**
 * The number of items in a flow list's inside (`a, "b,c", 'd'`), or null for anything but
 * scalars. A comma inside a quoted scalar is part of it; an unterminated quote is null.
 */
function flowCount(inside) {
  const items = [];
  let item = "";
  let quote = "";
  for (let i = 0; i < inside.length; i++) {
    const char = inside[i];
    if (quote) {
      if (char === "\\" && quote === '"') {
        item += char + (inside[++i] ?? "");
        continue;
      }
      if (char === quote) {
        quote = "";
      }
      item += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      item += char;
    } else if ("[]{}".includes(char)) {
      return null;
    } else if (char === ",") {
      items.push(item.trim());
      item = "";
    } else {
      item += char;
    }
  }
  if (quote) {
    return null;
  }
  items.push(item.trim());
  const values = items.filter(Boolean);
  return values.length > 0 ? values.length : null;
}

/**
 * The changed files of `sha` against the base's tip `baseSha`, which `sha` contains, so this is
 * what the pull request adds and what would merge. Both lists name the two commits, never the
 * pull request (whose files API lists whatever its head is when asked, so a push and a push back
 * between two reads could swap in another revision's list):
 * - the comparison's own files, already read with `compared`, when it lists fewer than its cap;
 * - otherwise the difference of the two commits' git trees, path by path.
 * Renames name both paths. A list that may be incomplete (a truncated tree) or an answer of an
 * unexpected shape is a problem: a workflow change in the missing part couldn't be ruled out.
 *
 * @returns {Promise<{ files: string[], source: string } | { problem: string }>}
 */
async function changedFiles(api, compared, baseSha, sha) {
  const unknown = {
    problem:
      `the changed files between ${baseSha.slice(0, 9)} and ${sha.slice(0, 9)} couldn't all be listed; without the ` +
      "full list a workflow change can't be ruled out, so this needs a human review",
  };
  if (!Array.isArray(compared?.files)) {
    return unknown;
  }
  if (compared.files.length < COMPARE_FILES_CAP) {
    const files = [];
    for (const entry of compared.files) {
      for (const name of [entry?.filename, entry?.previous_filename]) {
        if (typeof name === "string" && name !== "") {
          files.push(name);
        }
      }
    }
    return { files, source: "from the comparison" };
  }
  const [base, head] = [await api.tree(baseSha), await api.tree(sha)];
  const entries = (tree) => {
    if (tree?.truncated !== false || !Array.isArray(tree?.tree)) {
      return null;
    }
    const map = new Map();
    for (const entry of tree.tree) {
      if (entry?.type !== "tree" && typeof entry?.path === "string" && entry.path !== "") {
        map.set(entry.path, `${entry.type} ${entry.mode} ${entry.sha}`);
      }
    }
    return map;
  };
  const before = entries(base);
  const after = entries(head);
  if (!before || !after) {
    return unknown;
  }
  const files = [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
  return { files, source: `from the git trees (the comparison lists ${COMPARE_FILES_CAP} or more) of` };
}

/**
 * The number of legs a job's `strategy:` makes: the product of its matrix axes, each a list of
 * literal values (`os: [a, b]`, or a block list). Null when it can't be told without running the
 * workflow: an expression, `include` or `exclude`, a list of mappings, or a shape this reader
 * doesn't know. A null count fails the inventory of a job that ran.
 */
export function matrixLegs(strategy) {
  if (!strategy || strategy.inline !== "" || strategy.block.includes("${{")) {
    return null;
  }
  const lines = strategy.block.split("\n");
  const own = lines.find((line) => !isBlank(line));
  const at = lines.findIndex((line) => /^\s*matrix:/.test(line) && indentOf(line) === indentOf(own ?? ""));
  if (at < 0) {
    return null;
  }
  const indent = indentOf(lines[at]);
  const inline = stripComment(lines[at].trimStart().slice("matrix:".length));
  const counts = [];
  if (inline !== "") {
    if (!inline.startsWith("{") || !inline.endsWith("}")) {
      return null;
    }
    let rest = inline.slice(1, -1).trim();
    while (rest !== "") {
      const key = rest.match(/^([A-Za-z_][\w-]*)\s*:\s*\[/);
      if (!key || key[1] === "include" || key[1] === "exclude") {
        return null;
      }
      const end = closingBracket(rest, key[0].length);
      const after = end < 0 ? null : rest.slice(end + 1).match(/^\s*(?:,\s*|$)/);
      const count = after ? flowCount(rest.slice(key[0].length, end)) : null;
      if (count === null) {
        return null;
      }
      counts.push(count);
      rest = rest.slice(end + 1 + after[0].length);
    }
  } else {
    const body = [];
    for (const line of lines.slice(at + 1)) {
      if (!isBlank(line) && indentOf(line) <= indent) {
        break;
      }
      if (!isBlank(line)) {
        body.push(line);
      }
    }
    const axis = body.length > 0 ? indentOf(body[0]) : -1;
    for (let i = 0; i < body.length; i++) {
      const key = indentOf(body[i]) === axis && body[i].trim().match(/^([A-Za-z_][\w-]*):(?:\s+(.*))?$/);
      if (!key || key[1] === "include" || key[1] === "exclude") {
        return null;
      }
      const value = stripComment(key[2] ?? "");
      if (value !== "") {
        const count = value.startsWith("[") && value.endsWith("]") ? flowCount(value.slice(1, -1)) : null;
        if (count === null) {
          return null;
        }
        counts.push(count);
        continue;
      }
      let count = 0;
      const item = i + 1 < body.length ? indentOf(body[i + 1]) : -1;
      while (i + 1 < body.length && indentOf(body[i + 1]) > axis) {
        const entry = stripComment(body[i + 1].trim());
        if (indentOf(body[i + 1]) !== item || !/^- \S/.test(entry) || /^- [[{]|: |:$/.test(entry)) {
          return null;
        }
        count++;
        i++;
      }
      if (count === 0) {
        return null;
      }
      counts.push(count);
    }
  }
  return counts.length > 0 ? counts.reduce((product, count) => product * count, 1) : null;
}

/**
 * The display name GitHub gives each job of `workflowText`: its `name:` or its id. A name with an
 * expression is unknown (null), since only the run knows what it expanded to. `legs` is the number
 * of matrix legs (1 without a matrix; null when it can't be counted).
 *
 * @returns {{ id: string, name: string | null, matrix: boolean, legs: number | null, reusable: boolean }[]}
 */
export function jobNames(workflowText) {
  return readWorkflow(workflowText).jobs.map((job) => {
    const entry = job.keys.get("name");
    let name = job.id;
    if (entry) {
      const inline = entry.inline.replace(/^(["'])(.*)\1$/, "$2");
      name = entry.block || inline === "" || inline.includes("${{") ? null : inline;
    }
    const strategy = job.keys.get("strategy");
    return {
      id: job.id,
      name,
      matrix: Boolean(strategy),
      legs: strategy ? matrixLegs(strategy) : 1,
      reusable: job.keys.has("uses"),
    };
  });
}

/** A job of the jobs API as a `needs` result: GitHub's conclusion, or its status while unfinished. */
function resultOf(job) {
  if (job?.status !== "completed") {
    return /^[a-z_]{1,30}$/.test(job?.status ?? "") ? job.status : "unknown";
  }
  const conclusion = job.conclusion ?? "";
  if (conclusion === "timed_out") {
    return "failure";
  }
  return /^[a-z_]{1,30}$/.test(conclusion) ? conclusion : "unknown";
}

/** One result for a job that ran as several matrix legs. */
function combine(results) {
  if (results.every((result) => result === results[0])) {
    return results[0];
  }
  const bad = results.find((result) => result !== "success" && result !== "skipped");
  return bad ?? "mixed";
}

/**
 * The run's inventory against the workflow's, and its jobs (from the jobs API) as `needs`, keyed
 * by the workflow's job ids. Every problem fails the verdict:
 * - a job the run lists that the workflow doesn't define, or a name two jobs share;
 * - a job of the workflow the run doesn't list, or lists more than once;
 * - a matrix job that ran with another number of legs than its matrix makes, two legs of one
 *   name, or a matrix whose legs can't be counted (a skipped matrix job is listed once, by name);
 * - a job whose name has an expression, or one that calls a reusable workflow: the run's names
 *   for those can't be checked against the workflow.
 *
 * @returns {{ needs: Record<string, { result: string }>, problems: string[] }}
 */
export function mapRunJobs(workflowText, runJobs) {
  const problems = [];
  const declared = jobNames(workflowText);
  for (const job of declared) {
    if (job.name === null) {
      problems.push(`job "${job.id}"'s name has an expression, so its result can't be told from the run`);
    } else if (job.reusable) {
      problems.push(`job "${job.id}" calls a reusable workflow, whose jobs the verifier can't take the inventory of`);
    }
  }
  const byName = new Map();
  for (const job of declared.filter((entry) => entry.name !== null)) {
    byName.set(job.name, byName.has(job.name) ? "ambiguous" : job);
  }
  for (const [name, job] of byName) {
    if (job === "ambiguous") {
      problems.push(`two jobs are named ${JSON.stringify(printable(name))}, so their results can't be told apart`);
    }
  }
  const place = (name) => {
    const exact = byName.get(name);
    if (exact && exact !== "ambiguous") {
      return { job: exact, leg: false };
    }
    const matrix = name.match(/^(.+) \(.+\)$/);
    const parent = matrix && byName.get(matrix[1]);
    if (parent && parent !== "ambiguous" && parent.matrix) {
      return { job: parent, leg: true };
    }
    return null;
  };
  const seen = new Map();
  for (const entry of runJobs) {
    const name = typeof entry?.name === "string" ? entry.name : "";
    const found = place(name);
    if (!found) {
      problems.push(`the run has a job named ${JSON.stringify(printable(name))} that the workflow doesn't define`);
      continue;
    }
    const list = seen.get(found.job.id) ?? { whole: [], legs: [] };
    (found.leg ? list.legs : list.whole).push({ name, result: resultOf(entry) });
    seen.set(found.job.id, list);
  }
  const needs = {};
  for (const job of declared) {
    if (job.name === null || byName.get(job.name) === "ambiguous") {
      continue;
    }
    const { whole, legs } = seen.get(job.id) ?? { whole: [], legs: [] };
    const label = `job "${job.id}"${job.name === job.id ? "" : ` (${printable(job.name, 80)})`}`;
    if (whole.length + legs.length === 0) {
      problems.push(`${label} is missing from the run`);
      continue;
    }
    if (whole.length > 1 || (whole.length === 1 && legs.length > 0)) {
      problems.push(`the run lists ${label} more than once`);
    } else if (legs.length > 0) {
      if (new Set(legs.map((leg) => leg.name)).size !== legs.length) {
        problems.push(`the run lists a matrix leg of ${label} more than once`);
      } else if (job.legs === null) {
        problems.push(
          `the legs of ${label}'s matrix can't be counted from the workflow, so its inventory can't be checked`
        );
      } else if (legs.length !== job.legs) {
        problems.push(`the run has ${legs.length} of ${label}'s ${job.legs} matrix legs`);
      }
    }
    needs[job.id] = { result: combine([...whole, ...legs].map((entry) => entry.result)) };
  }
  return { needs, problems };
}

/**
 * The workspace graph at commit `sha` (`which`: "base" or "head"), read through the API: the
 * manifests are written to a temporary directory and read there by `readWorkspaces`, so the graph
 * is built exactly as the plan builds it. The manifests are data: nothing in them is run. Returns
 * `{ workspaces }` or `{ untrusted: why }`, which plans every job.
 */
async function workspacesAt(api, sha, patterns, which) {
  if (patterns.length === 0) {
    return { workspaces: [] };
  }
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-verify-"));
  try {
    let read = 0;
    const copy = async (path) => {
      if (++read > MANIFESTS_CAP) {
        throw new Error(`more than ${MANIFESTS_CAP} workspace manifests`);
      }
      const found = await api.file(sha, `${path}/package.json`);
      mkdirSync(join(dir, path), { recursive: true });
      if (found) {
        writeFileSync(join(dir, path, "package.json"), found.text);
      }
    };
    // The plan reads any path and any directory name; the API reader only plain segments. A path it
    // can't read makes the graph untrusted rather than smaller, since a skipped workspace could be
    // a dependent the plan would select.
    const readable = (parts) => parts.every((part) => SEGMENT.test(part) && part !== "." && part !== "..");
    for (const pattern of patterns) {
      const clean = pattern.replace(/\/+$/, "");
      const parts = clean.split("/");
      if (!clean.includes("*")) {
        if (!readable(parts)) {
          throw new Error("a workspace path isn't one the verifier can read through the API");
        }
        await copy(clean);
        continue;
      }
      const parent = parts.slice(0, -1);
      if (parts.at(-1) !== "*") {
        continue; // readWorkspaces refuses the pattern below, as it would in the plan.
      }
      if (!readable(parent)) {
        throw new Error("a workspace pattern's directory isn't one the verifier can read through the API");
      }
      const entries = await api.directory(sha, parent.join("/"));
      if (entries === null) {
        continue;
      }
      if (entries.length >= 1000) {
        throw new Error(`${parent.join("/") || "the root"} lists 1000 entries or more`);
      }
      for (const entry of entries) {
        if (entry?.type !== "dir") {
          continue;
        }
        if (typeof entry.name !== "string" || !readable([entry.name])) {
          throw new Error(
            `${parent.join("/") || "the root"} has a directory whose name the verifier can't read through the API`
          );
        }
        await copy([...parent, entry.name].join("/"));
      }
    }
    return { workspaces: readWorkspaces(dir, patterns) };
  } catch (error) {
    return { untrusted: `the ${which}'s workspace graph couldn't be read (${printable(error.message, 120)})` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** How the verifier treats the config's `components` (`verifyRun`'s `componentGraph`). */
export const COMPONENT_GRAPH_MODES = Object.freeze(["full", "reconstruct"]);

/** The run's workflow path and ref: `path` may carry `@<ref>`. */
function workflowOf(run) {
  const raw = typeof run?.path === "string" ? run.path : "";
  const at = raw.indexOf("@");
  return at < 0 ? { path: raw, ref: "" } : { path: raw.slice(0, at), ref: raw.slice(at + 1) };
}

/**
 * Why the verifier can't establish that the run's planner is its own ci-kit (`implementation`,
 * src/implementation.mjs), or "" when it is.
 *
 * The planner is read from the workflow the run executed, never from the plan's evidence or
 * outputs. The verifier verifies `pull_request` runs only (`runMismatches`), and GitHub runs one
 * from the test merge of its head into the base branch's tip at the time; the run's record names
 * the head, not that merge commit. So the merge's tree is established instead: the head contains
 * the base branch's current tip (step 2), and every earlier tip of a branch that only moves
 * forward is an ancestor of that one, so the merge, whichever tip it was made with, has the head's
 * tree. The base branch only moving forward is what the verifier already trusts when it reads its
 * policy there (docs/TRUST_MODEL.md). The workflow file at the head must also be the one the
 * policy names, as the base has it (a pull request that changes it failed in step 5). Another
 * event, another head, or a workflow that can't be read is a reason.
 */
async function plannerSkew(api, { run, sha, workflow, inventoryText, planJob, implementation }) {
  if (run?.event !== "pull_request" || run?.head_sha !== sha) {
    return "the run isn't a pull_request run of this head, the only run whose executed workflow the verifier can establish";
  }
  let executed;
  try {
    executed = await api.file(sha, workflow);
  } catch (error) {
    return `${workflow} couldn't be read at the head (${printable(error?.message ?? String(error), 80)})`;
  }
  if (executed === null || typeof executed?.text !== "string") {
    return `${workflow} couldn't be read at the head`;
  }
  if (executed.text !== inventoryText) {
    return `${workflow} at the head isn't the base's`;
  }
  return implementationSkew(implementation, executed.text, planJob);
}

/**
 * Problems with the run as the pull request's run: anything that doesn't match fails. `eventRun`
 * is the `workflow_run` the event carried, when there is one: it must name the same run, attempt
 * and commit as the API's answer, so a delayed or replayed event can't stand for a later run.
 */
function runMismatches(run, { runId, eventRun, sha, number, pull, repository, workflow }) {
  const problems = [];
  if (!POSITIVE(run?.id) || (runId && run.id !== runId)) {
    return ["the API returned another run"];
  }
  if (run.event !== "pull_request") {
    problems.push(`the run is a ${printable(run.event ?? "unknown", 40)} run; only pull_request runs are verified`);
  }
  if (run.status !== "completed") {
    problems.push(
      `the run isn't completed (${printable(run.status ?? "unknown", 30)}); a later run is verified when it is`
    );
  }
  if (run.head_sha !== sha) {
    problems.push("the run's head commit isn't the pull request's head");
  }
  const { path, ref } = workflowOf(run);
  if (path !== workflow) {
    problems.push(`the run is of ${printable(path || "an unknown workflow", 80)}, not the planned ${workflow}`);
  }
  const refs = [`refs/pull/${number}/merge`, `refs/pull/${number}/head`, `refs/heads/${pull.head.ref}`, pull.head.ref];
  if (ref !== "" && !refs.includes(ref)) {
    problems.push(`the run's workflow ref ${printable(ref, 80)} isn't the pull request's`);
  }
  if (run.head_branch !== pull.head.ref || run.head_repository?.full_name !== pull.head.repo.full_name) {
    problems.push("the run's head branch and repository aren't the pull request's");
  }
  if (run.repository && run.repository.full_name !== repository) {
    problems.push("the run belongs to another repository");
  }
  const listed = Array.isArray(run.pull_requests) ? run.pull_requests : [];
  if (listed.length > 0) {
    const own = listed.find((entry) => entry?.number === number);
    if (!own) {
      problems.push(`the run names other pull requests, not #${number}`);
    } else if (own.head?.sha !== sha || own.base?.ref !== pull.base.ref) {
      problems.push(`the run's record of #${number} has another head or base`);
    }
  }
  if (eventRun) {
    const same =
      eventRun.id === run.id &&
      eventRun.head_sha === run.head_sha &&
      eventRun.path === run.path &&
      eventRun.event === run.event &&
      (eventRun.run_attempt === undefined || eventRun.run_attempt === run.run_attempt);
    if (!same) {
      problems.push("the event's run isn't the run the API returns now (another attempt or commit): stale event");
    }
  }
  return problems;
}

/**
 * Verifies one completed run of the planned workflow.
 *
 * Without `approval`, `runId` names the run (and `eventRun` is the event's copy of it). With
 * `approval` (`{ number, headSha, actor }`), the run is the newest completed run of the planned
 * workflow on that head, and only a pull request that changes policy can pass.
 *
 * @param {{ api: ReturnType<import("./github.mjs").verifierApi>, repository: string, runId?: number,
 *   eventRun?: object | null, approval?: { number: number, headSha: string, actor: string } | null,
 *   configPath?: string, conflictAttempts?: number, conflictIntervalMs?: number,
 *   componentGraph?: "full" | "reconstruct", graphLimits?: object,
 *   implementation?: { repository: string, commit: string } | null,
 *   progress?: { sha?: string, base?: string } }} input
 *   `progress.sha` is set as soon as the head commit is known, so a caller can post a failure on
 *   it when a later step throws, and `progress.base` once the base's policy has loaded, so that
 *   failure still records the base it was judged against (#112). `componentGraph` is how a config with `components` (or
 *   `crossEcosystemEdges`) is planned: "full" (the default, as in 1.4.1) requires every job;
 *   "reconstruct" reads the component graphs at the base and the head through the API
 *   (src/verify-graph.mjs, within `graphLimits`) and plans from them, and requires every job when
 *   it can't read them completely. No action input or CLI option sets it yet (#26). It reads them
 *   only when `implementation`, the verifier's own ci-kit (`{ repository, commit }`,
 *   src/implementation.mjs), is the one the run's plan step is pinned to; otherwise, or when that
 *   can't be established, every job is required (version skew).
 * @returns {Promise<{ ok: boolean, lines: string[], sha: string, summary: string }>}
 *   `sha` is the head commit the check belongs on ("" when it couldn't be told), and `summary` one
 *   short line for the check's title.
 */
export async function verifyRun({
  api,
  repository,
  runId = 0,
  eventRun = null,
  approval = null,
  configPath = ".github/ci-kit.json",
  conflictAttempts = 10,
  conflictIntervalMs = 3000,
  componentGraph = "full",
  graphLimits,
  implementation = null,
  progress = {},
}) {
  const lines = [];
  let sha = "";
  // The base commit whose policy the verdict was judged against, once that policy has loaded
  // (#112). A run that fails before then records none.
  let judgedBase = "";
  const fail = (why) => ({
    ok: false,
    lines: [...lines, `FAIL ${why}`],
    sha,
    summary: why,
    ...(judgedBase ? { base: judgedBase } : {}),
  });
  if (!COMPONENT_GRAPH_MODES.includes(componentGraph)) {
    return fail("componentGraph must be full or reconstruct");
  }

  // 1. The pull request, and the run's claim to be its run.
  let run = null;
  let number = 0;
  if (approval) {
    number = approval.number;
    sha = SHA.test(approval.headSha ?? "") ? approval.headSha : "";
    progress.sha = sha;
    if (!POSITIVE(number) || !sha) {
      return fail("an approval needs a pull request number and a full head SHA");
    }
    lines.push(`Policy-change approval of #${number} at ${sha}, dispatched by ${printable(approval.actor, 40)}.`);
  } else {
    run = await api.run(runId);
    if (run?.id !== runId) {
      return fail("the API returned another run");
    }
    sha = SHA.test(run.head_sha ?? "") ? run.head_sha : "";
    progress.sha = sha;
    if (!sha) {
      return fail("the run's head commit isn't a full SHA");
    }
    const event = /^[a-z_]{1,40}$/.test(run.event ?? "") ? run.event : "unknown";
    lines.push(
      `Run ${runId} (${event}, attempt ${Number.isSafeInteger(run.run_attempt) ? run.run_attempt : "?"}) on ${sha}.`
    );
    if (event !== "pull_request") {
      return fail(`the run is a ${event} run; only pull_request runs are verified`);
    }
    if (run.status !== "completed") {
      return fail(
        `the run isn't completed (${printable(run.status ?? "unknown", 30)}); a later run is verified when it is`
      );
    }
    const headRepository = run.head_repository?.full_name ?? "";
    const headBranch = typeof run.head_branch === "string" ? run.head_branch : "";
    if (!REPOSITORY.test(headRepository) || headBranch === "" || headBranch.length > 255) {
      return fail("the run doesn't name its head repository and branch");
    }
    // A fork's run lists no pull requests, so ask by the head's owner and branch.
    const listed = await api.pullsForHead(headRepository.split("/")[0], headBranch);
    const fromHead = listed.items.filter(
      (pull) => pull?.head?.repo?.full_name === headRepository && pull?.base?.repo?.full_name === repository
    );
    const matching = fromHead.filter((pull) => pull.head.sha === sha);
    if (matching.length === 0) {
      const moved = fromHead.find((pull) => SHA.test(pull.head?.sha ?? ""));
      return fail(
        moved
          ? `stale run: the pull request's head is now ${moved.head.sha}, the run tested ${sha}`
          : "no open pull request has this run's head"
      );
    }
    if (!listed.complete) {
      return fail("the API didn't list every open pull request from this head");
    }
    if (matching.length > 1) {
      return fail("more than one open pull request has this head, so the run can't be tied to one of them");
    }
    number = matching[0].number;
    if (!POSITIVE(number)) {
      return fail("the pull request number isn't a positive integer");
    }
  }
  const pull = await api.pull(number);
  if (pull?.number !== number || pull.state !== "open") {
    return fail(`pull request #${number} isn't open`);
  }
  if (pull.head?.sha !== sha) {
    const now = SHA.test(pull.head?.sha ?? "") ? pull.head.sha : "unknown";
    return fail(`stale: the head of #${number} is now ${now}, not ${sha}`);
  }
  const headRepository = REPOSITORY.test(pull.head?.repo?.full_name ?? "") ? pull.head.repo.full_name : "";
  const baseRef = BRANCH.test(pull.base?.ref ?? "") ? pull.base.ref : "";
  if (!headRepository || typeof pull.head.ref !== "string" || pull.head.ref === "") {
    return fail(`#${number}'s head isn't a plain branch of a repository`);
  }
  if (!baseRef || pull.base?.repo?.full_name !== repository) {
    return fail(`#${number}'s base isn't a plain branch of ${repository}`);
  }
  const draft = pull.draft === true;
  lines.push(
    `Pull request #${number}${headRepository === repository ? "" : ` from ${headRepository}`} into ${baseRef}.`
  );

  // 2. The base: its branch's current tip, which the head must contain. Then the run's merge
  // commit, whatever base it was made with, has the head's tree, which is what would merge now.
  const branch = await api.branch(baseRef);
  const baseSha = branch?.name === baseRef && SHA.test(branch?.commit?.sha ?? "") ? branch.commit.sha : "";
  if (!baseSha) {
    return fail(`the API didn't return the tip of ${baseRef}`);
  }
  const compared = await api.compare(baseSha, sha);
  const contains =
    (compared?.status === "ahead" || compared?.status === "identical") && compared?.merge_base_commit?.sha === baseSha;
  if (!contains) {
    return fail(
      `the head doesn't contain ${baseRef}'s tip ${baseSha}: the run didn't test what would merge now; ` +
        "update the branch and run CI again"
    );
  }

  // 3. The policy, from the base's tip only.
  const path = repositoryPath(configPath);
  const configFile = await api.file(baseSha, path);
  if (configFile === null) {
    return fail(`no ${path} on the base commit ${baseSha.slice(0, 9)}: there is no trusted policy to verify against`);
  }
  const config = parseConfig(configFile.text, `${path} at the base commit ${baseSha.slice(0, 9)}`);
  if (!WORKFLOW_PATH.test(config.workflow)) {
    return fail("the base config's workflow isn't a plain .github/workflows/ path");
  }
  const workflowFile = await api.file(baseSha, config.workflow);
  if (workflowFile === null) {
    return fail(`${config.workflow} isn't on the base commit ${baseSha.slice(0, 9)}`);
  }
  lines.push(`Policy: ${path} and ${config.workflow} from ${baseRef} at ${baseSha}.`);
  judgedBase = baseSha;
  progress.base = baseSha;

  // 4. The run, when an approval names only the head: the newest completed run of the workflow.
  if (approval) {
    const runs = await api.runsForHead(sha);
    if (!runs.complete) {
      return fail("the API didn't list every run on this head");
    }
    const candidates = runs.items.filter(
      (entry) =>
        POSITIVE(entry?.id) &&
        entry.head_sha === sha &&
        workflowOf(entry).path === config.workflow &&
        entry.head_repository?.full_name === headRepository
    );
    if (candidates.length === 0) {
      return fail(`no completed ${config.workflow} run on ${sha}`);
    }
    run = candidates.reduce((newest, entry) => (entry.id > newest.id ? entry : newest));
    runId = run.id;
    lines.push(`Run ${runId} (attempt ${Number.isSafeInteger(run.run_attempt) ? run.run_attempt : "?"}), the newest.`);
  }
  const mismatches = runMismatches(run, {
    runId,
    eventRun,
    sha,
    number,
    pull,
    repository,
    workflow: config.workflow,
  });
  if (mismatches.length > 0) {
    return fail(mismatches.join("; "));
  }

  // 5. The changed files, complete, and whether any of them is policy the run executed.
  const changed = await changedFiles(api, compared, baseSha, sha);
  if (changed.problem) {
    return fail(changed.problem);
  }
  const files = changed.files;
  lines.push(`Changed files: ${files.length}, ${changed.source} ${baseSha.slice(0, 9)}...${sha.slice(0, 9)}.`);
  const edited = policyChanges(policyPatterns(path, workflowFile.text), files);
  const shown = edited.slice(0, 5).map((file) => printable(file, 80));
  const named = `${shown.join(", ")}${edited.length > 5 ? ", …" : ""}`;
  let inventoryText = workflowFile.text;
  if (!approval && edited.length > 0) {
    return fail(
      `#${number} changes ${named}: the run executed the pull request's own workflow, actions or config, so ` +
        'its job results can\'t be trusted without a human review (docs/VERIFIER_SETUP.md, "Changing the policy")'
    );
  }
  if (approval) {
    if (edited.length === 0) {
      return fail(
        `#${number} changes no workflow, action or config: an approval only covers a policy change, and never ` +
          "stands in for the automatic verdict"
      );
    }
    // The run executed the head's workflow: its jobs are the inventory. The file is read as data.
    const headWorkflow = await api.file(sha, config.workflow);
    if (headWorkflow === null) {
      return fail(`${config.workflow} isn't on the head ${sha.slice(0, 9)}`);
    }
    inventoryText = headWorkflow.text;
    lines.push(`Policy change: ${named}. Every job is required; the inventory is the head's ${config.workflow}.`);
  }
  // A note, never a reason: the verdict comes from the verifier's own plan, not the plan job's
  // outputs. It tells the owner that the workflow's own CI result can't trust them (RULES.md 29).
  const unsafe = planJobProblems(readWorkflow(inventoryText), config.planJob);
  if (unsafe.length > 0) {
    const more = unsafe.length > 1 ? ` (and ${unsafe.length - 1} more)` : "";
    lines.push(
      `NOTE plan job ${printable(config.planJob, 40)} does more than check out and plan: ` +
        `${printable(unsafe[0].message, 200)}${more} The verdict doesn't use its outputs; CI result in the run does.`
    );
  }

  // 6. The plan, recomputed from the base's config and both workspace graphs.
  const labels = (Array.isArray(pull.labels) ? pull.labels : [])
    .map((label) => label?.name)
    .filter((name) => typeof name === "string" && name.length <= 50 && !/[\u0000-\u001f\u007f]/.test(name));
  let conflict = false;
  if (!draft) {
    const found = await checkMergeConflict({
      attempts: conflictAttempts,
      intervalMs: conflictIntervalMs,
      fetchPull: () => api.pull(number),
    });
    conflict = found.conflict;
    if (!found.known) {
      lines.push(`NOTE couldn't tell whether #${number} conflicts (${printable(found.detail, 80)}); planned as usual.`);
    }
  }
  // What only narrows the plan, the workspace and component graphs, is read within what the API
  // budget leaves above its reserve for the mandatory checks (VERIFIER_LIMITS, src/github.mjs): a
  // read it stops is an incomplete graph, which requires every job.
  const budget = api.budget ?? null;
  const optional = (read) => (budget ? budget.optional(read) : read());
  // The base's graph and the head's, merged as the plan merges them (GHSA-22rh-jppg-7h4h): the
  // pull request's manifests can only add to a change's impact, never take from it.
  const baseGraph = await optional(() => workspacesAt(api, baseSha, config.workspaces, "base"));
  const headGraph = baseGraph.untrusted
    ? baseGraph
    : await optional(() => workspacesAt(api, sha, config.workspaces, "head"));
  const graph = headGraph.untrusted
    ? headGraph
    : { workspaces: mergeWorkspaces(baseGraph.workspaces, headGraph.workspaces) };
  const label = fullLabelRequested(config, labels);
  const reconstruct = componentGraph === "reconstruct";
  const adapters = config.components ?? [];
  // By default the verifier doesn't read the ecosystem adapters' components, which the plan merges
  // into its own (GHSA-65r6-pc6f-g83v): a job a component edge selects is one the base's policy
  // requires, so components require every job. With `componentGraph: "reconstruct"` it reads them
  // below, and only a graph it read completely stands in for that.
  const components =
    adapters.length > 0 && !reconstruct
      ? "components is set and the verifier doesn't read the component graphs: every job is required"
      : "";
  // Nor, by default, can it follow the edges `crossEcosystemEdges` derives between components: a
  // job only such an edge selects would look optional here. `planJobs` derives them from the graph
  // the reconstruction reads, as the planner does.
  const crossEcosystem =
    config.crossEcosystemEdges === true && !reconstruct
      ? "crossEcosystemEdges is on and the verifier doesn't read the component graph: every job is required"
      : "";
  let untrusted = approval
    ? `a policy change, approved at ${sha.slice(0, 9)}: every job is required`
    : label
      ? `label ${printable(label, 50)} requests full verification`
      : (graph.untrusted ??
        (components ||
          crossEcosystem ||
          unreconstructedInput(config, POLICY_INPUTS, { reconstructs: reconstruct ? ["component-graph"] : [] })));
  // Version skew, on every path that could require less than every job, the workspace graph's
  // alone included: the plan the verifier recomputes is its own ci-kit's, which stands in for the
  // run's planner only when that planner is the same implementation, by commit.
  // Not for a plan that requires every job before selection (a full branch): there is nothing to
  // narrow. The read only narrows the plan, so it stays out of the mandatory checks' reserve; a
  // budget that refuses it is a reason like any read that fails.
  const before = planBeforeSelection(config, {
    event: "pull_request",
    baseRef,
    draft,
    conflict,
    changedFiles: files,
    labels,
  });
  if (!untrusted && before?.mode !== "full") {
    const skew = await optional(() =>
      plannerSkew(api, {
        run,
        sha,
        workflow: config.workflow,
        inventoryText,
        planJob: config.planJob,
        implementation,
      })
    );
    if (skew) {
      untrusted = `the verifier can't establish that the run's planner is its own ci-kit (${printable(skew, 200)}): every job is required`;
    }
  }
  // The component graphs, the base tip's and the head's merged as the planner merges them, read
  // only when the plan selects jobs by them: not when something already requires every job, nor
  // for a plan made before selection (a full branch, a draft, a conflict, a Markdown-only change).
  // One that can't be read completely requires every job: an incomplete graph could leave out a
  // dependent the plan would select. Nor are they read when the primary rate limit is low, or when
  // the budget has no requests left for them above the reserve.
  const planInput = { event: "pull_request", baseRef, draft, conflict, changedFiles: files, labels, untrusted };
  let componentPlan = { components: [], unknown: [] };
  if (reconstruct && adapters.length > 0 && !untrusted && !planBeforeSelection(config, planInput)) {
    const limits = graphLimits ?? GRAPH_LIMITS;
    const allowance = budget ? Math.min(limits.requests, budget.optionalLeft) : 0;
    const short = quotaShortfall(budget?.rate);
    if (short) {
      untrusted = `the component graphs weren't read (${printable(short, 120)}): every job is required`;
    } else if (allowance <= 0) {
      untrusted =
        "the component graphs weren't read (no API requests are left for them above the mandatory checks' " +
        "reserve): every job is required";
    } else {
      try {
        const read = await optional(() =>
          componentGraphs(api, {
            baseSha,
            headSha: sha,
            selection: adapters,
            limits,
            requests: allowance,
            repository,
          })
        );
        componentPlan = read.graph;
        lines.push(
          `Component graph: ${read.graph.components.length} components, ${read.graph.unknown.length} unknown, ` +
            `read at ${baseSha.slice(0, 9)} and ${sha.slice(0, 9)} (${read.stats.requests} API requests, ` +
            `${read.stats.retries} of them retries, ${read.stats.cached} answered from the cache).`
        );
      } catch (error) {
        untrusted = `the component graphs couldn't be read completely (${printable(error?.message ?? String(error), 120)}): every job is required`;
      }
    }
  }
  const plan = planJobs(config, {
    ...planInput,
    workspaces: [...(graph.workspaces ?? []), ...componentPlan.components],
    unknown: componentPlan.unknown,
    untrusted,
  });
  lines.push(`Plan (recomputed): ${plan.mode} (${plan.reason}).`);

  // 7. The run's inventory and results, by the workflow's job ids.
  const jobs = await api.jobs(runId);
  if (!jobs.complete || jobs.total === null || jobs.items.length !== jobs.total) {
    return fail(`the API listed ${jobs.items.length} of the run's ${jobs.total ?? "?"} jobs`);
  }
  // The jobs are the latest attempt's: the run must still be the attempt whose conclusion is judged.
  // (A partial re-run keeps jobs of earlier attempts, so only a later attempt is refused.)
  const again = await api.run(runId);
  const newer = jobs.items.some(
    (entry) => Number.isSafeInteger(entry?.run_attempt) && entry.run_attempt > run.run_attempt
  );
  if (
    again?.id !== runId ||
    again.run_attempt !== run.run_attempt ||
    again.status !== "completed" ||
    again.conclusion !== run.conclusion ||
    newer
  ) {
    return fail("the run was re-run while it was verified: its jobs and conclusion may be of different attempts");
  }
  const mapped = mapRunJobs(inventoryText, jobs.items);
  const needs = { ...mapped.needs };
  // An approval requires every job of the run to have succeeded, the planner's own result
  // included, before the recomputed plan stands in for its outputs. The one exception is the
  // policy's own: release jobs run only into a full branch.
  const approvalProblems = [];
  const exempt = [];
  if (approval) {
    const releaseSkips = config.fullBranches.includes(baseRef) ? [] : config.release.jobs;
    for (const [job, { result }] of Object.entries(mapped.needs)) {
      if (result === "success") {
        continue;
      }
      if (result === "skipped" && releaseSkips.includes(job)) {
        exempt.push(job);
      } else {
        approvalProblems.push(`${job}: ${result} (an approval requires every job of the run to succeed)`);
      }
    }
  }
  const resultJob = needs[config.resultJob];
  delete needs[config.resultJob];
  const outputs = { mode: plan.mode, reason: plan.reason };
  for (const [job, runs] of Object.entries(plan.jobs)) {
    outputs[job] = String(runs);
  }
  needs[config.planJob] = { result: "success", outputs };

  // 8. The verdict.
  const verdict = verifyResults(config, needs, { event: "pull_request", baseRef, draft, labels });
  let ok = verdict.ok && mapped.problems.length === 0;
  // The judge's "Plan:" line repeats the recomputed plan; any other line, an unusable plan's
  // included, stays.
  const judged = verdict.lines.filter((line) => !line.startsWith(`Plan: ${plan.mode} (`));
  for (const problem of [...mapped.problems, ...approvalProblems]) {
    judged.push(`FAIL ${problem}`);
  }
  if (approvalProblems.length > 0) {
    ok = false;
  }
  for (const job of exempt) {
    judged.push(
      `NOTE ${job}: skipped, a release job, which runs only into ${config.fullBranches.join(", ")}; the approval doesn't cover it`
    );
  }
  const own = resultJob?.result ?? "missing";
  judged.push(`${own === "success" ? "ok  " : "FAIL"} ${config.resultJob}: ${own} (the workflow's own verdict)`);
  if (own !== "success") {
    ok = false;
  }
  if (run.conclusion !== "success") {
    ok = false;
    judged.push(`FAIL the run concluded ${printable(run.conclusion ?? "without a conclusion", 30)}`);
  }
  const first = judged.find((line) => line.startsWith("FAIL "));
  const passed = approval
    ? `Policy change approved, and every job of run ${runId} passed${exempt.length > 0 ? ` but release jobs ${exempt.join(", ")}` : ""}`
    : `Every job ran as the base's policy requires (${plan.mode})`;
  // The run judged, so the caller can read it again right before it records the verdict.
  const judgedRun = { id: runId, attempt: run.run_attempt, conclusion: run.conclusion, sha };
  return {
    ok,
    lines: [...lines, ...judged],
    sha,
    summary: ok ? passed : first.slice(5),
    run: judgedRun,
    base: judgedBase,
  };
}

/**
 * The verifier's check run's `external_id` (#112): the base commit whose policy it judged, in a
 * fixed form. It is the only place a reader takes that base from; the output text isn't parsed.
 */
export const VERIFIED_BASE = /^ci-kit-verify:base=([0-9a-f]{40}|[0-9a-f]{64})$/;
export const verifiedBaseId = (base) => `ci-kit-verify:base=${base}`;

/**
 * The protected verifier's result for a contribution's base (R14, "verification.recomputation";
 * #112): `pass` or `fail` only when `checkRun` is a completed check run of the pinned verifier
 * App (`appId`) whose `external_id` records exactly `baseSha`. A check run of another App, still
 * in progress, without the field, with a malformed one, or recording another base is `unknown`.
 */
export function recomputationOf(checkRun, { baseSha, appId }) {
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha ?? "") || !Number.isSafeInteger(appId) || appId <= 0) {
    return { result: "unknown", reason: "no base commit or verifier App to bind to" };
  }
  if (checkRun?.app?.id !== appId)
    return { result: "unknown", reason: "the check run isn't the pinned verifier App's" };
  if (checkRun.status !== "completed") return { result: "unknown", reason: "the check run hasn't completed" };
  const recorded = VERIFIED_BASE.exec(typeof checkRun.external_id === "string" ? checkRun.external_id : "")?.[1];
  if (recorded === undefined) return { result: "unknown", reason: "the check run records no verified base" };
  if (recorded !== baseSha) return { result: "unknown", reason: "the check run verified another base" };
  if (checkRun.conclusion === "success") return { result: "pass", reason: null };
  if (checkRun.conclusion === "failure") return { result: "fail", reason: null };
  return { result: "unknown", reason: "the check run's conclusion isn't success or failure" };
}
