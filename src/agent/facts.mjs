/**
 * The typed content facts R15's evaluator reads for each changed object (docs/design/
 * R15-agent-capability-engine.md, "The evaluator", `request.objects[].content`), derived from the
 * bytes of the object's old and new blobs and nothing else: no `.gitattributes`, no name the
 * change chooses, no claim of the agent's.
 *
 * - `encoding`: `binary` when the first 8,000 bytes hold a NUL byte (git's own test), else `text`.
 * - `ignoreLines`: `added` when the new text has a line containing `ci-kit-ignore` (compared
 *   without regard to case), together with the line after it, that the old text doesn't have as
 *   often. Lint honours an ignore on the reported line or the line above it, so an ignore that
 *   moves, or whose next line changes, may cover something new: it counts as added, and so does a
 *   widened ignore line.
 * - `lintKey`: for the config only, `changed` when its `lint` value differs in any direction.
 * - `workflowEffects`: for a workflow, the effects the taxonomy models (EFFECTS): a permissions
 *   block added (`permissions-added`) or removed (`permissions-removed`) at the workflow or a job,
 *   a job's effective permissions granting a scope or level the base's didn't
 *   (`permissions-widened`, a new job counting from nothing), and the result job's `needs` losing
 *   a job (`result-needs-removed`).
 *
 * Every fact is a value or `unknown`, never a guess: text that isn't strict UTF-8 where a fact
 * reads it, a config that isn't JSON, a workflow the reader can't take at its word, or a
 * permissions value it doesn't model is `unknown`, and the evaluator denies on it.
 *
 * Pure: bytes in, facts out.
 */

import { needsList, readWorkflow, unreadableJob, unreadableStructure, valueOf } from "../workflow.mjs";
import { canonicalJson } from "./grants.mjs";

/** How many leading bytes git reads to call a blob binary. */
export const BINARY_PROBE = 8000;

const UNKNOWN = "unknown";
const LEVELS = Object.freeze({ none: 0, read: 1, write: 2 });
const SCOPE = /^[a-z][a-z-]*$/;
const OTHER = "\u0000other";

/** `binary` or `text`, from the bytes alone. */
export function encodingOf(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    return UNKNOWN;
  }
  return bytes.subarray(0, BINARY_PROBE).includes(0) ? "binary" : "text";
}

/** The bytes as strict UTF-8 text, or null. */
function textOf(bytes) {
  if (bytes === null) {
    return "";
  }
  if (!(bytes instanceof Uint8Array)) {
    return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

const lines = (text) => text.split(/\r\n|\r|\n/);

/**
 * The most lines, and characters, the ignore regions of one file may take in all, overlaps counted
 * each time: past either, the regions aren't compared.
 */
export const IGNORE_SPAN = 200_000;
export const IGNORE_CHARS = 32 * 1024 * 1024;

/** `added` when the new text holds a `ci-kit-ignore` line the old one doesn't, else `none`. */
export function ignoreLinesFact(oldBytes, newBytes) {
  const before = textOf(oldBytes);
  const after = textOf(newBytes);
  if (before === null || after === null) {
    return UNKNOWN;
  }
  // Each ignore line as one key with what it can govern: the line after it, and every line nested
  // under either (more indented, blank lines between), since a finding on a key's line can come
  // from the mapping below it.
  // Regions can overlap, so the lines they take in all are counted: past IGNORE_SPAN, the
  // regions weren't all compared, and the fact is unknown.
  const marked = (text) => {
    const all = lines(text);
    // Characters before each line, so a region's size is known before any of it is copied.
    const before = new Array(all.length + 1);
    before[0] = 0;
    for (let i = 0; i < all.length; i++) before[i + 1] = before[i] + all[i].length;
    // Each line's indent and blankness, once: a long line that ends many regions is read once.
    const indent = all.map((line) => line.length - line.trimStart().length);
    const blank = all.map((line, i) => indent[i] === line.length);
    const keys = [];
    let spanned = 0;
    let chars = 0;
    for (let i = 0; i < all.length; i++) {
      const line = all[i];
      if (!/ci-kit-ignore/i.test(line)) continue;
      const next = all[i + 1];
      const floor = next === undefined || blank[i + 1] ? indent[i] : Math.min(indent[i], indent[i + 1]);
      let end = Math.min(i + 2, all.length);
      // The budget is checked as the region grows, so no region is walked past it.
      while (end < all.length && (blank[end] || indent[end] > floor)) {
        end++;
        if (spanned + (end - i) > IGNORE_SPAN) return null;
      }
      spanned += end - i;
      chars += before[end] - before[i];
      if (spanned > IGNORE_SPAN || chars > IGNORE_CHARS) return null;
      keys.push(JSON.stringify(all.slice(i, end).concat(next === undefined ? [null] : [])));
    }
    return keys;
  };
  const was = marked(before);
  const now = marked(after);
  if (was === null || now === null) {
    return UNKNOWN;
  }
  const counts = new Map();
  for (const line of was) counts.set(line, (counts.get(line) ?? 0) + 1);
  for (const line of now) {
    const left = counts.get(line) ?? 0;
    if (left === 0) {
      return "added";
    }
    counts.set(line, left - 1);
  }
  return "none";
}

/** For the config: `changed` when the `lint` value differs, `unchanged` when it doesn't. */
export function lintKeyFact(oldBytes, newBytes) {
  const lint = (bytes) => {
    if (bytes === null) {
      return { value: null };
    }
    const text = textOf(bytes);
    if (text === null) {
      return null;
    }
    try {
      const config = JSON.parse(text);
      if (config === null || typeof config !== "object" || Array.isArray(config)) {
        return null;
      }
      return { value: Object.hasOwn(config, "lint") ? config.lint : null };
    } catch {
      return null;
    }
  };
  const before = lint(oldBytes);
  const after = lint(newBytes);
  if (before === null || after === null) {
    return UNKNOWN;
  }
  // A value nested deeper than the stack can compare is unknown, not an error.
  try {
    return canonicalJson(before.value) === canonicalJson(after.value) ? "unchanged" : "changed";
  } catch {
    return UNKNOWN;
  }
}

/**
 * A permissions value as `{ all, scopes }` (`all`: the level of every scope it doesn't name), or
 * null when it isn't one this reader models: `read-all`, `write-all`, `{}`, a flow mapping or a
 * block mapping of `scope: read | write | none`.
 */
export function permissionsOf(entry) {
  const text = valueOf(entry)
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "").trim())
    .filter(Boolean);
  if (text.length === 1 && (text[0] === "read-all" || text[0] === "write-all")) {
    return { all: LEVELS[text[0].slice(0, -4)], scopes: new Map() };
  }
  let pairs;
  if (text.length === 1 && text[0].startsWith("{") && text[0].endsWith("}")) {
    const inner = text[0].slice(1, -1).trim();
    pairs = inner === "" ? [] : inner.split(",").map((pair) => pair.trim());
  } else {
    pairs = text;
  }
  const scopes = new Map();
  for (const pair of pairs) {
    const match = pair.match(/^([a-z][a-z-]*)\s*:\s*(read|write|none)$/);
    if (!match || !SCOPE.test(match[1]) || scopes.has(match[1])) {
      return null;
    }
    scopes.set(match[1], LEVELS[match[2]]);
  }
  return { all: LEVELS.none, scopes };
}

// Job ids are compared without regard to case, as `needs` matches them.
const foldId = (id) => (typeof id === "string" ? id.toLowerCase() : id);

/** The model's key for its result job, or null when it has none. */
const resultIn = (model, resultJob) => (model.jobs.has(foldId(resultJob)) ? foldId(resultJob) : null);

const levelOf = (permissions, scope) =>
  permissions.scopes.has(scope) ? permissions.scopes.get(scope) : permissions.all;

/** Whether `after` grants some scope a level `before` doesn't. */
function widens(before, after) {
  const scopes = new Set([...before.scopes.keys(), ...after.scopes.keys(), OTHER]);
  return [...scopes].some((scope) => levelOf(after, scope) > levelOf(before, scope));
}

/**
 * The workflow's permissions model: the workflow-level block and each job's, each `{ present,
 * value }`, or null when the workflow can't be read with certainty.
 */
function permissionsModel(text) {
  if (text === "") {
    return { workflow: { present: false }, jobs: new Map() };
  }
  const wf = readWorkflow(text);
  if (unreadableStructure(wf).length > 0 || wf.unmodelled.size > 0) {
    return null;
  }
  const block = (entry) => {
    if (entry === undefined) {
      return { present: false };
    }
    const value = permissionsOf(entry);
    return value === null ? null : { present: true, value };
  };
  const workflow = block(wf.top.get("permissions"));
  if (workflow === null) {
    return null;
  }
  const jobs = new Map();
  for (const job of wf.jobs) {
    if (unreadableJob(wf, job) !== "") {
      return null;
    }
    const permissions = block(job.keys.get("permissions"));
    if (permissions === null) {
      return null;
    }
    // Job ids are keyed without regard to case, as `needs` matches them; two that fold to one
    // can't be told apart.
    const id = foldId(job.id);
    if (jobs.has(id)) {
      return null;
    }
    jobs.set(id, { permissions, needs: needsList(job.keys.get("needs")).map(foldId) });
  }
  return { workflow, jobs };
}

/** A job's effective permissions: its block, else the workflow's, else the repository default (null). */
const effective = (model, job) =>
  job.permissions.present ? job.permissions.value : model.workflow.present ? model.workflow.value : null;

/**
 * The workflow effects of changing a workflow from `oldBytes` to `newBytes` (null for a side that
 * doesn't exist): a sorted list of effect ids, or `unknown`. `resultJob` is the base config's
 * result job.
 */
export function workflowEffectsFact(oldBytes, newBytes, { resultJob = "result" } = {}) {
  const before = textOf(oldBytes);
  const after = textOf(newBytes);
  if (before === null || after === null) {
    return UNKNOWN;
  }
  const old = permissionsModel(before);
  if (newBytes === null) {
    // A deleted workflow runs nothing, and grants nothing. If it held the result job, every job
    // that job needed is gone from what CI result requires.
    if (old === null) return UNKNOWN;
    return resultIn(old, resultJob) === null ? [] : ["result-needs-removed"];
  }
  const now = permissionsModel(after);
  if (old === null || now === null) {
    return UNKNOWN;
  }
  const effects = new Set();
  const blockChange = (a, b) => {
    if (!a.present && b.present) effects.add("permissions-added");
    if (a.present && !b.present) effects.add("permissions-removed");
  };
  blockChange(old.workflow, now.workflow);
  for (const [id, job] of now.jobs) {
    const was = old.jobs.get(id);
    blockChange(was?.permissions ?? { present: false }, job.permissions);
    const granted = effective(now, job);
    if (was === undefined) {
      // A new job gains whatever it is given, from nothing.
      if (granted === null || widens({ all: LEVELS.none, scopes: new Map() }, granted)) {
        effects.add("permissions-widened");
      }
      continue;
    }
    const grantedBefore = effective(old, was);
    if (granted === null && grantedBefore !== null) {
      // Falling back to the repository's default token permissions, which no change shows.
      effects.add("permissions-widened");
    } else if (granted !== null && grantedBefore !== null && widens(grantedBefore, granted)) {
      effects.add("permissions-widened");
    }
  }
  const was = resultIn(old, resultJob);
  const is = resultIn(now, resultJob);
  if (was !== null) {
    const kept = new Set(is === null ? [] : now.jobs.get(is).needs);
    if (is === null || old.jobs.get(was).needs.some((id) => !kept.has(id))) {
      effects.add("result-needs-removed");
    }
  }
  return [...effects].sort();
}
