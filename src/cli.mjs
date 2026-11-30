/**
 * The conventions the onboarding commands share (#21): `init`, `generate`, `validate`, `doctor`,
 * `explain`, `diff`, `migrate`, `upgrade` and `policy check`. The commands that came before them (`lint`, `plan`, `result`,
 * `merge-conflict`, `settings`, `verify`, `discover`, `release`) keep their own arguments, output
 * and exit codes.
 *
 * - Arguments are strict: an unknown or valueless option is a usage error (exit 2), and so is one
 *   given twice unless the command declares it a list (`explain --label`, `...` in its synopsis),
 *   so a typo can't quietly change what a command does.
 * - `--json` prints one document whose `version` is the command's contract id
 *   (`ci-kit.<command>/v1`), described by `schema/ci-kit.<command>.v1.json`. Nothing else goes to
 *   stdout; usage errors go to stderr.
 * - Exit codes: 0 ok, 1 findings or a failed check, 2 usage, 3 configuration error, 4 environment
 *   or I/O error (including a check that couldn't run).
 * - A command that writes takes `--dry-run`, which writes nothing and exits as the real run would.
 *   Writes are idempotent (the same input writes the same bytes, and a file that already has them
 *   is left alone), to a plain path below the root that has no symbolic link in it when it is
 *   checked, and a file that exists with other content is only replaced with an explicit flag,
 *   after its diff is shown. The checks come before the writes, which go by name: they assume a
 *   trusted checkout, one nothing else changes while the command runs (#82).
 */

import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { jsonText as encodeJson, plainText } from "./encode.mjs";

export const EXIT = Object.freeze({ ok: 0, findings: 1, usage: 2, config: 3, environment: 4 });

/** What each exit code means, for the usage text, the README and docs/COMPATIBILITY.md. */
export const EXIT_MEANINGS = [
  [EXIT.ok, "ok"],
  [EXIT.findings, "findings, or a check failed"],
  [EXIT.usage, "usage error"],
  [EXIT.config, "configuration error"],
  [EXIT.environment, "environment or I/O error, or a check that couldn't run"],
];

/** The contract id of a command's `--json` document. */
export const contractOf = (command) => `ci-kit.${command}/v1`;

/** The schema file of a command's `--json` document, in schema/. */
export const schemaOf = (command) => `ci-kit.${command}.v1.json`;

/**
 * The commands that follow these conventions, in the order the usage line lists them. `writes`
 * marks the ones that take `--dry-run`.
 */
export const CONVENTION_COMMANDS = [
  { name: "init", writes: true, summary: "write the starter config and workflow where they're absent" },
  { name: "generate", writes: true, summary: "write the planned workflow from discovery and the config" },
  { name: "validate", writes: false, summary: "check the config against its schema and the validator" },
  { name: "doctor", writes: false, summary: "check the environment, the wiring and the pins" },
  { name: "explain", writes: false, summary: "say why each planned job runs or is skipped for a change" },
  { name: "diff", writes: false, summary: "say how the head's config plans a change differently from the base's" },
  { name: "migrate", writes: true, summary: "rewrite the config as a newer config version" },
  { name: "upgrade", writes: true, summary: "move the ci-kit pins to a release, after verifying it" },
  {
    name: "policy",
    writes: false,
    summary: "check: report the branch rules, CODEOWNERS and workflows CI result relies on",
  },
];

/**
 * Parses `argv` against `spec` ({ values, flags, lists }): `{ options }` or `{ error }`. A value
 * option takes the next argument, which must not start with `--`; a flag takes none; a list option
 * may repeat and collects its values. Anything else is an error.
 */
export function parseArgs(argv, { values = [], flags = [], lists = [] } = {}) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const name = typeof argv[i] === "string" && argv[i].startsWith("--") ? argv[i].slice(2) : undefined;
    if (name !== undefined && flags.includes(name)) {
      if (Object.hasOwn(options, name)) return { error: `--${name} given twice` };
      options[name] = true;
      continue;
    }
    if (name === undefined || !(values.includes(name) || lists.includes(name))) {
      return { error: `unknown argument ${JSON.stringify(printable(argv[i]).slice(0, 40))}` };
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return { error: `--${name} needs a value` };
    if (lists.includes(name)) {
      options[name] = [...(options[name] ?? []), value];
    } else {
      if (Object.hasOwn(options, name)) return { error: `--${name} given twice` };
      options[name] = value;
    }
    i++;
  }
  return { options };
}

/**
 * Text from a file or the API as one plain line (src/encode.mjs `plainText`): controls, Unicode
 * line and bidirectional characters shown as `?`, and the runner's command markers broken up.
 */
export const printable = plainText;

/** JSON (src/encode.mjs `jsonText`): the same value to a parser, nothing a terminal acts on. */
export const jsonText = (value) => encodeJson(value, 2);

/**
 * The lines of `text`, each with its `\n`: a last line without one stays without, so a diff sees
 * a final newline added or removed.
 */
function splitLines(text) {
  if (text === "") return [];
  const lines = text.split("\n");
  const terminated = lines.at(-1) === "";
  if (terminated) lines.pop();
  return lines.map((line, index) => (index < lines.length - 1 || terminated ? `${line}\n` : line));
}

/** A diff line for an entry: its text without the `\n`, then git's marker when it has none. */
const diffLines = ({ op, line }) =>
  line.endsWith("\n") ? [`${op}${line.slice(0, -1)}`] : [`${op}${line}`, "\\ No newline at end of file"];

// Above this many cells the diff doesn't look for common lines in the middle: it shows the middle
// as removed and added. The files these commands write are a few hundred lines.
const MAX_CELLS = 4_000_000;

/** The edit script from `a` to `b`: [{ op: " " | "-" | "+", line }], common lines kept. */
function editScript(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle = [];
  if (midA.length * midB.length > MAX_CELLS || midA.length === 0 || midB.length === 0) {
    middle.push(...midA.map((line) => ({ op: "-", line })), ...midB.map((line) => ({ op: "+", line })));
  } else {
    // Longest common subsequence, then read back from the start.
    const width = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i * width + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * width + j + 1] + 1
            : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length || j < midB.length) {
      if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
        middle.push({ op: " ", line: midA[i++] });
        j++;
      } else if (i < midA.length && (j === midB.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
        middle.push({ op: "-", line: midA[i++] });
      } else {
        middle.push({ op: "+", line: midB[j++] });
      }
    }
  }
  return [
    ...a.slice(0, start).map((line) => ({ op: " ", line })),
    ...middle,
    ...a.slice(endA).map((line) => ({ op: " ", line })),
  ];
}

/**
 * A unified diff of `path` from `before` to `after` (null `before`: the file is new), with three
 * lines of context; "" when they're the same.
 */
export function unifiedDiff(path, before, after, context = 3) {
  if (before === after) return "";
  const script = editScript(splitLines(before ?? ""), splitLines(after));
  const changed = script.map((entry, index) => (entry.op === " " ? -1 : index)).filter((index) => index >= 0);
  const hunks = [];
  for (const index of changed) {
    const last = hunks.at(-1);
    if (last && index - last.end <= context * 2) {
      last.end = index + 1;
    } else {
      hunks.push({ start: index, end: index + 1 });
    }
  }
  const out = [before === null ? "--- /dev/null" : `--- a/${path}`, `+++ b/${path}`];
  for (const hunk of hunks) {
    const from = Math.max(0, hunk.start - context);
    const to = Math.min(script.length, hunk.end + context);
    // Line numbers where the hunk starts in each file: the entries before it that each file has.
    const lineA = script.slice(0, from).filter((entry) => entry.op !== "+").length;
    const lineB = script.slice(0, from).filter((entry) => entry.op !== "-").length;
    const body = script.slice(from, to);
    const countA = body.filter((entry) => entry.op !== "+").length;
    const countB = body.filter((entry) => entry.op !== "-").length;
    out.push(`@@ -${countA === 0 ? lineA : lineA + 1},${countA} +${countB === 0 ? lineB : lineB + 1},${countB} @@`);
    out.push(...body.flatMap(diffLines));
  }
  return `${out.join("\n")}\n`;
}

const PLAIN_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * `path` under `root`, for a write: a plain relative path (no `..`, no absolute path), and no
 * part of it below `root` a symbolic link when this runs. Throws otherwise. It doesn't bind the
 * path: a directory replaced after this check is followed by the write that comes later, so it
 * keeps a write in the root only in a checkout nothing else changes meanwhile (#82).
 */
export function writeTarget(root, path) {
  const segments = String(path).split("/");
  if (segments.some((segment) => !PLAIN_SEGMENT.test(segment) || segment === "." || segment === "..")) {
    throw Object.assign(new Error(`${printable(path)} isn't a plain path inside the root`), { code: "EUNSAFE" });
  }
  let at = root;
  for (const segment of segments) {
    at = join(at, segment);
    let stat;
    try {
      stat = lstatSync(at);
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw Object.assign(
        new Error(`${printable(path)} goes through a symbolic link; nothing is written through one`),
        {
          code: "EUNSAFE",
        }
      );
    }
  }
  return join(root, ...segments);
}

/** The text of `path` under `root`, or null when there is no such file. Other errors throw. */
export function readTarget(root, path) {
  try {
    return readFileSync(writeTarget(root, path), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * What writing `content` to `path` would do: `create` (absent), `unchanged` (already those
 * bytes), `overwrite` (different, and `replace` allows it) or `kept` (different, not replaced).
 * The diff is shown for every change, written or not. `expect` is the text the caller read
 * earlier (null for absent): when the file no longer holds it, this throws `ECHANGED` rather than
 * plan over a change made since. The plan keeps the text it was made against, so applyWrites can
 * check it again.
 */
export function planWrite(root, path, content, { replace = false, expect } = {}) {
  const current = readTarget(root, path);
  if (expect !== undefined && current !== expect) throw changedError(path);
  if (current === content) return { path, action: "unchanged", diff: "", content, before: current };
  const diff = unifiedDiff(path, current, content);
  if (current === null) return { path, action: "create", diff, content, before: current };
  return { path, action: replace ? "overwrite" : "kept", diff, content, before: current };
}

/** The error for a file that changed after it was read: `code` ECHANGED, `path` the file. */
const changedError = (path) =>
  Object.assign(new Error(`${path} changed after ci-kit read it; run the command again`), { code: "ECHANGED", path });

/**
 * Carries out planned writes: each `create` or `overwrite` is written whole, unless `dryRun`.
 * Before writing anything it reads every target again, and throws `ECHANGED` (nothing written)
 * when one no longer holds the text its plan was made against. Each file is checked once more
 * right before it is replaced. The content goes to a temporary file first. An `overwrite` renames
 * it over the file; a `create` links it into place, which fails rather than replace a file that
 * appeared since the plan. Returns the plans with `written` set, without their content. On a
 * failure the error's `files` holds the plans carried out before it, the failing one too when its
 * file was already in place (only the temporary file's removal failed), so a caller can say what
 * was written.
 *
 * What's left: between the last check and the rename another process can still write the file,
 * and that write is lost. A plain file system has no compare-and-swap; the window is the time
 * one rename takes.
 *
 * `remove` deletes a temporary file, and `written(path)` runs after each file is in place (tests
 * replace them).
 */
export function applyWrites(root, plans, { dryRun = false, remove = rmSync, written = () => {} } = {}) {
  const writes = (plan) => !dryRun && (plan.action === "create" || plan.action === "overwrite");
  for (const plan of plans) {
    if (writes(plan) && "before" in plan && readTarget(root, plan.path) !== plan.before) {
      throw Object.assign(changedError(plan.path), { files: [] });
    }
  }
  const done = [];
  for (const { content, before, ...plan } of plans) {
    const write = writes(plan);
    if (write) {
      try {
        commit(root, plan, content, before, remove);
      } catch (error) {
        if (error.published) done.push({ ...plan, written: true });
        throw Object.assign(error, { files: done });
      }
      written(plan.path);
    }
    done.push({ ...plan, written: write });
  }
  return done;
}

/**
 * Writes one planned file, as applyWrites describes. The temporary file is removed only when this
 * call created it: one that was already there (EEXIST) isn't ours to delete. An error thrown after
 * the file is in place carries `published: true`.
 */
function commit(root, plan, content, before, remove) {
  const target = writeTarget(root, plan.path);
  mkdirSync(dirname(target), { recursive: true });
  writeTarget(root, plan.path);
  const temporary = `${target}.ci-kit-${process.pid}.tmp`;
  const handle = openSync(temporary, "wx");
  try {
    try {
      writeFileSync(handle, content);
    } finally {
      closeSync(handle);
    }
    // The last check, as late as it can be: the file still holds what the plan was made against.
    if (before !== undefined && readTarget(root, plan.path) !== before) throw changedError(plan.path);
    if (plan.action === "create") {
      linkSync(temporary, target);
    } else {
      renameSync(temporary, target);
      return;
    }
  } catch (error) {
    // The failure is what the caller must hear about: a temporary file that can't be removed
    // too doesn't replace it.
    try {
      remove(temporary, { force: true });
    } catch {
      // Left behind; the name says what it is.
    }
    throw error;
  }
  try {
    remove(temporary, { force: true });
  } catch (error) {
    throw Object.assign(error, { published: true });
  }
}

/**
 * The usage text of a convention command: its synopsis, then the shared exit codes. Printed to
 * stderr on a usage error.
 */
export function usageText(synopsis) {
  return [
    `usage: ${synopsis}`,
    `exit codes: ${EXIT_MEANINGS.map(([code, meaning]) => `${code} ${meaning}`).join("; ")}`,
  ].join("\n");
}

/** Default output streams: stdout for results, stderr for usage errors. */
export const STDIO = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};
