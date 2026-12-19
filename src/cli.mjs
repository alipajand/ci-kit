/**
 * The conventions the onboarding commands share (#21): `init`, `generate`, `validate`, `doctor`,
 * `explain`, `diff`, `diagnose`, `migrate`, `upgrade`, `policy check` and `verify-evidence`. The commands that came
 * before them (`lint`, `plan`, `result`, `merge-conflict`, `settings`, `verify`, `discover`,
 * `release`) keep their own arguments, output and exit codes.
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
 *   is left alone), and a file that exists with other content is only replaced with an explicit
 *   flag, after its diff is shown. A write goes to a plain path below the root, through no
 *   symbolic link or other link Node.js reports, and is staged in full before any file is
 *   published. How far it stays confined while another process changes the checkout depends on
 *   the platform (applyWrites, #82): the commands still need a trusted checkout.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { MAX_MANIFEST_BYTES, readCheckoutFile, realPath, samePath } from "./adapters/reader.mjs";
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
 * marks the ones that take `--dry-run`: true, or for a command with subcommands the contracts of
 * the ones that do. A command with more than one `--json` contract lists them in `contracts`, and
 * the command line each is printed for in `labels`, in the same order.
 */
export const CONVENTION_COMMANDS = [
  { name: "init", writes: true, summary: "write the starter config and workflow where they're absent" },
  { name: "generate", writes: true, summary: "write the planned workflow from discovery and the config" },
  { name: "validate", writes: false, summary: "check the config against its schema and the validator" },
  { name: "doctor", writes: false, summary: "check the environment, the wiring and the pins" },
  {
    name: "explain",
    writes: false,
    summary: "say why each planned job runs or is skipped for a change, or for a change to one path",
    // `explain <path>` prints its own document (#19). `labels` name each contract's command line.
    contracts: ["explain", "explain-path"],
    labels: ["ci-kit explain", "ci-kit explain <path>"],
  },
  { name: "diff", writes: false, summary: "say how the head's config plans a change differently from the base's" },
  { name: "diagnose", writes: false, summary: "say why a run failed, and what to do, from its needs or the jobs API" },
  { name: "migrate", writes: true, summary: "rewrite the config as a newer config version" },
  { name: "upgrade", writes: true, summary: "move the ci-kit pins to a release, after verifying it" },
  {
    name: "policy",
    writes: false,
    summary: "check: report the branch rules, CODEOWNERS and workflows CI result relies on",
  },
  {
    name: "verify-evidence",
    writes: false,
    summary: "check saved run evidence (ci-kit.evidence/v1) offline against a repository and commit",
  },
  {
    name: "agent",
    // Only `agent draft` writes (its drafts) and takes `--dry-run`: `writes` names its contract.
    writes: ["agent-draft"],
    summary:
      "authorize: decide whether an agent may take one action; check: audit an agent's pull request (R15); plan: a contribution contract; findings import: tool output as findings (R14); draft: reviewable drafts from a contract; publish: what opening a draft pull request needs, then a refusal (R16)",
    // `agent check`, `agent plan`, `agent findings import`, `agent draft` and `agent publish` print
    // their own documents; `labels` name each contract's command line.
    contracts: ["agent", "agent-check", "agent-plan", "agent-findings", "agent-draft", "agent-publish"],
    labels: [
      "ci-kit agent",
      "ci-kit agent check",
      "ci-kit agent plan",
      "ci-kit agent findings import",
      "ci-kit agent draft",
      "ci-kit agent publish",
    ],
  },
];

/**
 * Parses `argv` against `spec` ({ values, flags, lists, positionals }): `{ options, positionals }`
 * or `{ error }`. A value option takes the next argument, which must not start with `--`; a flag
 * takes none; a list option may repeat and collects its values. An argument that doesn't start
 * with `--` is positional, up to `positionals` of them (none by default: `explain <path>` takes
 * one). Anything else is an error.
 */
export function parseArgs(argv, { values = [], flags = [], lists = [], positionals: most = 0 } = {}) {
  const options = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const name = typeof argv[i] === "string" && argv[i].startsWith("--") ? argv[i].slice(2) : undefined;
    if (name !== undefined && flags.includes(name)) {
      if (Object.hasOwn(options, name)) return { error: `--${name} given twice` };
      options[name] = true;
      continue;
    }
    if (name === undefined && typeof argv[i] === "string" && positionals.length < most) {
      positionals.push(argv[i]);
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
  return { options, positionals };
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
    // One entry at a time: a spread of a large file's lines would pass the engine's argument limit.
    for (const line of midA) middle.push({ op: "-", line });
    for (const line of midB) middle.push({ op: "+", line });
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
  const script = [];
  for (let i = 0; i < start; i++) script.push({ op: " ", line: a[i] });
  for (const entry of middle) script.push(entry);
  for (let i = endA; i < a.length; i++) script.push({ op: " ", line: a[i] });
  return script;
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
    for (const entry of body) for (const line of diffLines(entry)) out.push(line);
  }
  return `${out.join("\n")}\n`;
}

const PLAIN_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/** The segments of a plain relative path (no `..`, no absolute path); throws `EUNSAFE` otherwise. */
function segmentsOf(path) {
  const segments = String(path).split("/");
  if (segments.some((segment) => !PLAIN_SEGMENT.test(segment) || segment === "." || segment === "..")) {
    throw unsafe(`${printable(path)} isn't a plain path inside the root`);
  }
  return segments;
}

const unsafe = (message) => Object.assign(new Error(message), { code: "EUNSAFE" });

/**
 * `path` under `root`, for a read or a plan: a plain relative path (no `..`, no absolute path),
 * and no part of it below `root` a symbolic link when this runs. Throws `EUNSAFE` otherwise. It
 * checks names, so it binds nothing: applyWrites, which does the writing, holds each directory
 * open instead (#82).
 */
export function writeTarget(root, path) {
  const segments = segmentsOf(path);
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
      throw unsafe(`${printable(path)} goes through a symbolic link; nothing is written through one`);
    }
  }
  return join(root, ...segments);
}

/**
 * The text of `path` under `root`, or null when there is no such file. It reads through the bounded
 * checkout reader (#106, P3): a symbolic link anywhere on the path, a file that isn't regular (a
 * FIFO would block the read for good), a file larger than 1 MiB, or one replaced while it is read
 * throws `EUNSAFE` rather than being read. The writer still re-reads every target through held
 * directories before it publishes; this bounds what the plan reads.
 */
export function readTarget(root, path) {
  writeTarget(root, path);
  try {
    return readCheckoutFile(root, path, { maxBytes: MAX_MANIFEST_BYTES });
  } catch (error) {
    // A root that isn't there yet (the writer creates it) holds no file.
    if (error.code === "ENOENT") return null;
    throw Object.assign(new Error(error.message), { code: error.code ?? "EUNSAFE" });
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
  const action = current === null ? "create" : replace ? "overwrite" : "kept";
  // Nothing is written that readTarget, and so the next run, would refuse to read (#134 review).
  if (action !== "kept" && Buffer.byteLength(content, "utf8") > MAX_MANIFEST_BYTES) {
    throw unsafe(`${printable(path)} would be larger than ${MAX_MANIFEST_BYTES} bytes, which ci-kit won't read back`);
  }
  const diff = unifiedDiff(path, current, content);
  return { path, action, diff, content, before: current };
}

/** The error for a file that changed after it was read: `code` ECHANGED, `path` the file. */
const changedError = (path) =>
  Object.assign(new Error(`${path} changed after ci-kit read it; run the command again`), { code: "ECHANGED", path });

// The open flags the writer needs. Windows has no O_DIRECTORY, O_NOFOLLOW or O_NONBLOCK: there
// the identity checks below stand in for the first two, and a FIFO can't be swapped in.
const { O_RDONLY, O_RDWR, O_CREAT, O_EXCL } = constants;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

/** Exact stats: a 64-bit inode or file id doesn't fit a double. */
const EXACT = { bigint: true };

/** Whether two stats name the same file: the same device and inode (file id on Windows). */
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

/** The `lstat` of `path`, or null when nothing has that name. */
function lstatOrNull(path) {
  try {
    return lstatSync(path, EXACT);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Whether this process can bind a path to a directory it holds open: on Linux,
 * `/proc/self/fd/<fd>/<name>` is resolved from the directory the descriptor holds, wherever that
 * directory has moved since, as `openat(2)` would. Nowhere else (macOS's `/dev/fd` doesn't
 * resolve names below a directory), and not on a Linux without `/proc`.
 */
export function bindsDirectories() {
  if (process.platform !== "linux") return false;
  try {
    const fd = openSync(".", O_RDONLY | O_DIRECTORY);
    try {
      return sameFile(statSync(`/proc/self/fd/${fd}`, EXACT), fstatSync(fd, EXACT));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * The directories a write goes through, each opened once and held open until `close`. The root
 * is resolved once, with realpath (so a symbolic link in `--root` or above it is followed then,
 * and only then), and the identity (device and inode) of the root and of every directory above it
 * is recorded. Each directory below the root is looked up by name in its parent, refused when it
 * is a symbolic link, a junction or another reparse point Node.js reports as a link, opened
 * without following one, and refused unless the descriptor names what was looked up: a name that
 * a link, a mount point or another directory replaced between the lookup and the open names a
 * different file. Its real path must then be exactly the root's followed by its own segments:
 * on Windows, `lstat` reports only symbolic links, junctions to a drive path and app execution
 * aliases as links and follows every other reparse point (a junction to a `\\?\Volume{…}` path,
 * a volume mount point), so lookup and open agree on the target and only its real path shows it
 * leads elsewhere (libuv, src/win/fs.c). Where `bindsDirectories()` (Linux), `ref` names a
 * directory through its descriptor, so a name below it is resolved in that directory wherever it
 * is now, outside the repository included; elsewhere `ref` is its path. On every platform
 * `verify` is what finds a directory replaced or moved since: no platform confines a write to
 * the root.
 *
 * `verify()` looks the whole chain up by path again, from the file system's root down, and throws
 * `EUNSAFE` when a directory there isn't the one recorded: moved, replaced, or turned into a link.
 * applyWrites runs it around every change it makes. It narrows the window and reports what it
 * finds; a check by name can't close the window between itself and the next call.
 */
function openTree(root, { bound = true, at = () => {} } = {}) {
  let real;
  try {
    real = realPath(root);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // The commands have always created a root that isn't there yet.
    mkdirSync(root, { recursive: true });
    real = realPath(root);
  }
  const above = [];
  for (let path = real; ; path = dirname(path)) {
    above.unshift({ path, id: lstatSync(path, EXACT) });
    if (dirname(path) === path) break;
  }
  const dirs = new Map();
  const moved = (rel) =>
    unsafe(
      `${rel === null ? "the root or a directory above it" : rel === "" ? "the root" : printable(rel)} was moved or ` +
        "replaced while ci-kit was writing; nothing more is written"
    );
  const open = (path, seen, rel) => {
    let fd;
    try {
      fd = openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } catch (error) {
      if (error.code === "ELOOP" || error.code === "ENOTDIR" || error.code === "ENOENT") throw moved(rel);
      // A directory the owner can search and write but not read (mode 0300) can't be held open,
      // so it isn't written in: say which one, and why.
      if (error.code === "EACCES" || error.code === "EPERM")
        throw Object.assign(
          unsafe(
            `${rel === "" ? "the root" : printable(rel)} can't be opened for reading (${error.code}): ci-kit writes ` +
              "only in a directory it holds open, so it needs read access to it as well as write access"
          ),
          { cause: error }
        );
      throw error;
    }
    const id = fstatSync(fd, EXACT);
    if (!sameFile(id, seen) || !id.isDirectory()) {
      closeSync(fd);
      throw moved(rel);
    }
    return { fd, id };
  };
  const top = above.at(-1);
  dirs.set("", { path: real, ...open(real, top.id, "") });
  const binds = bound && process.platform === "linux" && bindsAt(dirs.get("").fd);
  const ref = (entry) => (binds ? `/proc/self/fd/${entry.fd}` : entry.path);

  const verify = () => {
    for (const [index, { path, id }] of above.entries()) {
      const now = lstatOrNull(path);
      if (now === null || now.isSymbolicLink() || !sameFile(now, id))
        throw moved(index === above.length - 1 ? "" : null);
    }
    for (const [rel, entry] of dirs) {
      const now = lstatOrNull(entry.path);
      if (now === null || now.isSymbolicLink() || !sameFile(now, entry.id)) throw moved(rel);
    }
  };

  /** The open directory `rel` ("" is the root), or null when it is absent and `create` is false. */
  const dir = (rel, create) => {
    if (dirs.has(rel)) return dirs.get(rel);
    const cut = rel.lastIndexOf("/");
    const parent = dir(cut === -1 ? "" : rel.slice(0, cut), create);
    if (parent === null) return null;
    const name = rel.slice(cut + 1);
    const path = join(ref(parent), name);
    let seen = lstatOrNull(path);
    if (seen === null) {
      if (!create) return null;
      try {
        mkdirSync(path);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      at("mkdir", rel);
      verify();
      seen = lstatOrNull(path);
      if (seen === null) throw moved(rel);
    }
    if (seen.isSymbolicLink()) {
      throw unsafe(`${printable(rel)} is a symbolic link; nothing is written through one`);
    }
    if (!seen.isDirectory()) throw Object.assign(new Error(`${printable(rel)} isn't a directory`), { code: "ENOTDIR" });
    const entry = { path: join(parent.path, name), ...open(path, seen, rel) };
    dirs.set(rel, entry);
    verify();
    let final;
    try {
      final = realPath(entry.path);
    } catch {
      throw moved(rel);
    }
    if (!samePath(final, join(real, ...rel.split("/")))) {
      throw unsafe(`${printable(rel)} leads somewhere else (a reparse or mount point); nothing is written through one`);
    }
    return dirs.get(rel);
  };

  const close = () => {
    for (const { fd } of dirs.values()) closeSync(fd);
    dirs.clear();
  };
  return { binds, dir, ref, verify, close };
}

/** Whether `/proc/self/fd/<fd>` resolves to the directory `fd` holds. */
function bindsAt(fd) {
  try {
    return sameFile(statSync(`/proc/self/fd/${fd}`, EXACT), fstatSync(fd, EXACT));
  } catch {
    return false;
  }
}

/** The directory part of a plain relative path ("" at the root) and its last segment. */
function split(path) {
  const segments = segmentsOf(path);
  return { rel: segments.slice(0, -1).join("/"), name: segments.at(-1) };
}

/**
 * The text of the regular file `path` in `tree`, or null when there is none. A symbolic link
 * there is refused, and so is a name replaced between the lookup and the open. It is opened
 * without blocking, so a FIFO swapped in can't hang the command.
 */
function readIn(tree, path) {
  const { rel, name } = split(path);
  const parent = tree.dir(rel, false);
  if (parent === null) return null;
  const at = join(tree.ref(parent), name);
  const seen = lstatOrNull(at);
  if (seen === null) return null;
  if (seen.isSymbolicLink()) throw unsafe(`${printable(path)} is a symbolic link; nothing is written through one`);
  if (!seen.isFile()) throw Object.assign(new Error(`${printable(path)} isn't a regular file`), { code: "EISDIR" });
  let fd;
  try {
    fd = openSync(at, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (error.code === "ELOOP") throw unsafe(`${printable(path)} became a symbolic link`);
    throw error;
  }
  try {
    if (!sameFile(fstatSync(fd, EXACT), seen)) throw unsafe(`${printable(path)} was replaced while ci-kit read it`);
    // Bounded as readTarget is, so a file grown since the plan isn't read whole.
    const bytes = readWhole(fd, MAX_MANIFEST_BYTES + 1);
    if (bytes.length > MAX_MANIFEST_BYTES)
      throw unsafe(`${printable(path)} is larger than ${MAX_MANIFEST_BYTES} bytes`);
    return bytes.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The whole content of the open file `fd`, read from its start (at most `limit` bytes). */
function readWhole(fd, limit) {
  const buffer = Buffer.alloc(limit);
  let length = 0;
  for (let read; length < limit && (read = readSync(fd, buffer, length, limit - length, length)) > 0;) length += read;
  return buffer.subarray(0, length);
}

/**
 * Carries out planned writes: each `create` or `overwrite` is written whole, unless `dryRun`.
 * It works in three phases, and a failure in the first two writes nothing:
 *
 * 1. Check. Every target is read again, and `ECHANGED` is thrown when one no longer holds the text
 *    its plan was made against.
 * 2. Stage. Each file's content goes to a temporary file in the target's directory, with a
 *    random name of fixed length (`.ci-kit-<16 hex>.tmp`, so a long target name still fits),
 *    created exclusively and flushed to disk. It gets the permissions any new file there gets
 *    (the umask, a default ACL, or on Windows the directory's inherited ACL), the same as the file
 *    it becomes: ci-kit sets no mode of its own, which could grant more than that policy would.
 *    The descriptor that created it stays open until its publish, one per file staged.
 * 3. Publish, one file at a time. Checks before the publish: read back through that descriptor,
 *    the temporary file must still hold the content written; looked up by name, it must still be
 *    the file created (same device and inode, one link); and the target must still hold its
 *    plan's text. Then an `overwrite` renames it over the file, and a `create` links it into
 *    place, which fails rather than replace a file that appeared since. The rename or link names
 *    the file again by path, so these checks don't bind it: what it publishes is whatever that
 *    path names then (see below), and a change to the file's content after the content check
 *    isn't seen by any later check.
 *
 * Every directory is held open from the first lookup (`openTree`), and the root, the directories
 * above it and those below it are looked up by path again after each directory it creates,
 * before each publish and after it. Cleanup is best effort, and checks identity only: a temporary
 * file is removed only after a check that its name still holds the file this call created (bound
 * on Linux, by path elsewhere, so one in a directory moved away is left there). Returns the plans
 * with `written` set, without their content. On a failure the error's `files` holds the plans
 * published before it, the failing one too when its file was already in place (a check after the
 * publish, or the temporary file's removal, failed; the error then has `published: true`), so a
 * caller can say what was written.
 *
 * What it guarantees, and what's left (#82, README "Onboarding commands"):
 *
 * - A directory below the root that is a symbolic link, a junction or another link Node.js
 *   reports, or is replaced between its lookup and its open, is refused, and so is one this
 *   process can't open for reading (mode 0300): it can't be held. On Linux with a working
 *   `/proc/self/fd` (`bindsDirectories`), the lookups, the directories created, the temporary
 *   files and each publish's target are named through the directory held open, so a directory
 *   swapped in at the same path doesn't redirect them (`openat`, not containment:
 *   `RESOLVE_BENEATH` isn't available). Elsewhere (macOS, Windows, a Linux without `/proc`)
 *   they are named by path, and a replacement a check finds stops the write.
 * - Everywhere, the rename (or link) names the temporary file by path. When that path resolves to
 *   no entry (its directory moved, or replaced by one without that name, after the last check),
 *   the call fails and nothing is written. When it resolves to anything, the call goes ahead, and
 *   that proves nothing about the directory: a directory moved after the last check with a link
 *   left at its old path, or a move inside the call itself, can put the file outside the root
 *   (by path, through the link; bound, with the directory held open), and a replacement holding
 *   another file at the temporary name publishes that file. The identity check after the publish
 *   can report such a change while it is still visible (`EUNSAFE`, `published: true`); it can't
 *   guarantee detection (a directory put back before it passes) or undo the publish. A
 *   directory or temporary file created through a directory moved or replaced just before can
 *   also land outside the root; the next check stops the write when it sees the change, and
 *   tries to remove the temporary file (best effort, as above).
 * - The directories above the root are resolved once and checked by path, never bound. On Linux
 *   the root itself is held open and bound like the directories below it.
 * - Between the last check of a target and the rename, a concurrent write to it is lost. A plain
 *   file system has no compare-and-swap; the window is the time one rename takes.
 * - A failure while publishing (a rename the OS refuses, a check that fails) leaves the files
 *   published before it written, and reports them; run the command again for the rest.
 *
 * `remove` deletes a temporary file, `written(path)` runs after each file is in place, and
 * `at(point, detail)` runs at "mkdir" (a directory created), "staged" (every temporary file
 * written, before the first publish; `detail` lists `{ path, temporary }`, the temporary file by
 * path) and "publish" (after the last checks, right before the rename). `bound: false` resolves by
 * path on Linux too. Tests replace them.
 */
export function applyWrites(
  root,
  plans,
  { dryRun = false, remove = rmSync, written = () => {}, at = () => {}, bound = true } = {}
) {
  const writes = (plan) => !dryRun && (plan.action === "create" || plan.action === "overwrite");
  if (!plans.some(writes)) return plans.map(({ content, before, ...plan }) => ({ ...plan, written: false }));
  const tree = openTree(root, { bound, at });
  try {
    return publishAll(tree, plans, writes, { remove, written, at });
  } finally {
    tree.close();
  }
}

function publishAll(tree, plans, writes, { remove, written, at }) {
  for (const plan of plans) {
    if (writes(plan) && "before" in plan && readIn(tree, plan.path) !== plan.before) {
      throw Object.assign(changedError(plan.path), { files: [] });
    }
  }
  const staged = new Map();
  const temporaryOf = (entry) => join(tree.ref(entry.parent), entry.temporary);
  // Removes a temporary file, only while its name still holds the file this call created.
  const discard = (entry) => {
    if (entry.fd !== null) {
      closeSync(entry.fd);
      entry.fd = null;
    }
    const now = lstatOrNull(temporaryOf(entry));
    if (now !== null && sameFile(now, entry.id)) remove(temporaryOf(entry), { force: true });
  };
  const discardAll = () => {
    for (const entry of staged.values()) {
      try {
        discard(entry);
      } catch {
        // Left behind; the name says what it is. The failure is what the caller must hear about.
      }
    }
  };
  try {
    for (const plan of plans.filter(writes)) {
      const { rel, name } = split(plan.path);
      const parent = tree.dir(rel, true);
      tree.verify();
      const temporary = `.ci-kit-${randomBytes(8).toString("hex")}.tmp`;
      // Read and write: the checks before the publish read it back through this descriptor, which
      // works whatever mode the creation policy gives the file (a umask that clears owner read too).
      const fd = openSync(join(tree.ref(parent), temporary), O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0o666);
      const entry = { parent, temporary, fd, id: fstatSync(fd, EXACT), bytes: Buffer.from(plan.content, "utf8") };
      staged.set(plan, entry);
      writeFileSync(fd, entry.bytes);
      fsyncSync(fd);
      tree.verify();
    }
    at(
      "staged",
      [...staged].map(([plan, entry]) => ({ path: plan.path, temporary: join(entry.parent.path, entry.temporary) }))
    );
  } catch (error) {
    discardAll();
    throw Object.assign(error, { files: [] });
  }

  const done = [];
  for (const original of plans) {
    const { content, before, ...plan } = original;
    const write = writes(original);
    if (write) {
      const entry = staged.get(original);
      staged.delete(original);
      try {
        publish(tree, plan, before, entry, { remove, at, temporaryOf });
      } catch (error) {
        if (error.published) done.push({ ...plan, written: true });
        // Kept for discardAll: after a create was linked, its temporary name is a second link to
        // the published file, removed only while it still is the file this call created.
        staged.set(original, entry);
        discardAll();
        throw Object.assign(error, { files: done });
      }
      written(plan.path);
    }
    done.push({ ...plan, written: write });
  }
  return done;
}

/** Publishes one staged file, as applyWrites describes. */
function publish(tree, plan, before, entry, { remove, at, temporaryOf }) {
  const replaced = () =>
    unsafe(`the temporary file for ${printable(plan.path)} was changed or replaced; nothing more is written`);
  tree.verify();
  // The temporary file is named by path from here on, and the target through the directory held
  // open (where bound). So the rename or link fails when that path resolves to no entry, its
  // directory moved or replaced since the last check, where a source named through the held
  // directory too would follow that directory out of the repository. A path that still resolves
  // (a link left in the directory's place, or another file at that name in a replacement) isn't
  // covered: the check after the publish can report it if it is still visible then.
  const source = join(entry.parent.path, entry.temporary);
  // Read back through the descriptor held since it was created: the content written, and no
  // more. Then its name must still hold that file, with no second link to it.
  const held = fstatSync(entry.fd, EXACT);
  if (!held.isFile() || !sameFile(held, entry.id)) throw replaced();
  if (!readWhole(entry.fd, entry.bytes.length + 1).equals(entry.bytes)) throw replaced();
  closeSync(entry.fd);
  entry.fd = null;
  const now = lstatOrNull(source);
  if (now === null || !now.isFile() || !sameFile(now, entry.id) || now.nlink !== 1n) throw replaced();
  // The last check, as late as it can be: the file still holds what the plan was made against.
  if (before !== undefined && readIn(tree, plan.path) !== before) throw changedError(plan.path);
  at("publish", plan.path);
  const target = join(tree.ref(entry.parent), split(plan.path).name);
  if (plan.action === "create") linkSync(source, target);
  else renameSync(source, target);
  try {
    tree.verify();
    if (plan.action === "create") {
      const left = lstatOrNull(temporaryOf(entry));
      if (left !== null && sameFile(left, entry.id)) remove(temporaryOf(entry), { force: true });
    }
  } catch (error) {
    throw Object.assign(error, { published: true });
  }
}

/**
 * The top-level usage line `ci-kit` prints for no command or an unknown one (bin/ci-kit.mjs). The
 * commands without a usage of their own (`lint`, `plan`, `result`, `merge-conflict`, `settings`,
 * `verify`, `discover`) take the options it lists; docs/CLI-USAGE.md is generated from it and from
 * each command's own usage (test/cli-reference.mjs).
 */
export const CLI_USAGE =
  "usage: ci-kit lint|plan|result|merge-conflict|settings|verify|verify-evidence|discover|init|generate|validate|doctor|explain|diff|diagnose|migrate|upgrade|policy|agent|mcp|release check|release verify|release verify-upgrade [--root <dir>] [--config <path>] " +
  "[--config-source base|workspace] [--plan-evidence off|verify|recompute] [--plan-authenticity off|api] " +
  "[--bootstrap allow|require-inventory] [--sha <sha>] [--fail] " +
  "[--repository <owner/name>] [--branch <name>] [--check <name>] [--run-id <id>] [--check-name <name>] [--app-id <id>] " +
  "[--approve-policy <pr> --head-sha <sha>] [--no-check] [--tag vX.Y.Z] [--only <check,...>] [--json]";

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
