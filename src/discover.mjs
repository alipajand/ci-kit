/**
 * Static repository discovery (#17): the ecosystems, components, workspaces, lockfiles,
 * manifest commands and workflows a repository has, read from its files alone.
 *
 * Discovery never runs a package manager or any repository code, makes no network request and
 * writes nothing. It is two parts:
 *
 * - `listRepository` walks the tree under bounds: a depth limit, an entry limit, a skip list
 *   (`node_modules`, `.git`, `vendor`, build caches) and no symbolic links followed at all, so
 *   nothing outside the root is ever listed. `createReader` reads only listed files, refuses one
 *   over the size cap and stops at a total byte budget.
 * - Both recheck, just before they touch a directory or file, that no part of its path has become
 *   a symbolic link since the listing: its real path as the operating system resolves it
 *   (`realPath` in src/adapters/reader.mjs, so a Windows junction or mount point counts as a link)
 *   must be the path itself, up to case where the file system ignores it. A file must still
 *   be a regular file, not a link, just before it is opened (with `O_NOFOLLOW` where the platform
 *   has it), and the opened file must be that same file (device and inode). Node has no
 *   descriptor-relative directory walk, so a concurrent writer in the tree still has the short
 *   window between the directory check and the `opendir` or `open`. Discovery is meant for a
 *   checkout nobody else is writing to.
 * - `discover` is pure: a file listing and a read function in, the `ci-kit.discovery/v1`
 *   document out. Every list in it is sorted, so the same tree gives the same bytes.
 *
 * Each finding says how it is known: `declared` (a manifest says so), `inferred` (a file's
 * presence suggests it, such as a lockfile) or, in the `unknown` list with a reason, not known.
 * Anything the minimal readers can't be sure of is reported as unknown, never guessed.
 */

import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { readSolution } from "./adapters/dotnet.mjs";
import { realPath, resolvesToItself } from "./adapters/reader.mjs";
import { readGemspecName } from "./adapters/ruby.mjs";
import { DEFAULT_CONFIG_PATH, normalizeConfig } from "./config.mjs";
import { globToRegExp } from "./glob.mjs";
import { readWorkflow } from "./workflow.mjs";

/** Stats whose file identity (`dev`, `ino`) is exact: bigints, not numbers. */
const EXACT = { bigint: true };

export const DISCOVERY_VERSION = "ci-kit.discovery/v1";

/** The default scan bounds. */
export const LIMITS = Object.freeze({
  maxDepth: 12,
  maxEntries: 50000,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
});

/** Directories never entered: dependencies, VCS metadata, virtual environments and build caches. */
export const SKIPPED_DIRS = Object.freeze([
  ".git",
  ".gradle",
  ".hg",
  ".mypy_cache",
  ".next",
  ".nox",
  ".pnpm-store",
  ".pytest_cache",
  ".svn",
  ".terraform",
  ".tox",
  ".turbo",
  ".venv",
  ".yarn",
  "__pycache__",
  "bower_components",
  "node_modules",
  "target",
  "vendor",
  "venv",
]);
const SKIP = new Set(SKIPPED_DIRS);

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (items) => [...items].sort(compare);
const unique = (items) => sorted(new Set(items));
const dirOf = (path) => {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
};
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const inDir = (dir, name) => (dir ? `${dir}/${name}` : name);

// ---------------------------------------------------------------------------------------------
// The bounded file system side.

/**
 * Every regular file under `root`, breadth first, within the limits. Symbolic links are counted
 * and never followed, so a link in the checkout can't take the listing out of the root (a
 * directory replaced while it is listed isn't caught: #82). A directory is read one entry at a
 * time and only as far as the entry budget allows: one with more entries than the budget has
 * left isn't listed at all (so the result doesn't depend on the order the file system returns
 * entries in) and the scan stops there, truncated. A root that can't be listed is an error.
 */
export function listRepository(root, limits = LIMITS) {
  const base = realPath(root);
  const files = [];
  const scan = { entries: 0, truncated: false, symlinks: 0, dirsSkipped: 0, dirsTooDeep: 0, dirsUnreadable: 0 };
  const queue = [""];
  for (let next = 0; next < queue.length && !scan.truncated; next++) {
    const dir = queue[next];
    const depth = dir === "" ? 0 : dir.split("/").length;
    const full = dir ? join(base, dir) : base;
    const room = limits.maxEntries - scan.entries;
    const entries = [];
    let handle = null;
    try {
      if (dir && !resolvesToItself(base, full, realPath(full))) {
        // Listed as a directory, but a part of its path is a link now: don't descend.
        scan.symlinks++;
        continue;
      }
      handle = opendirSync(full);
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (entries.length >= room) {
          scan.truncated = true;
          break;
        }
        entries.push(entry);
      }
    } catch (error) {
      if (dir === "") {
        throw error;
      }
      scan.dirsUnreadable++;
      continue;
    } finally {
      handle?.closeSync();
    }
    if (scan.truncated) {
      break;
    }
    entries.sort((a, b) => compare(a.name, b.name));
    for (const entry of entries) {
      scan.entries++;
      const path = inDir(dir, entry.name);
      if (entry.isSymbolicLink()) {
        scan.symlinks++;
      } else if (entry.isDirectory()) {
        if (SKIP.has(entry.name)) {
          scan.dirsSkipped++;
        } else if (depth + 1 > limits.maxDepth) {
          scan.dirsTooDeep++;
        } else {
          queue.push(path);
        }
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  }
  return { files: sorted(files), scan };
}

/**
 * A read function over the listed files: `{ text }`, or `{ skipped }` with why. A file over
 * `maxFileBytes`, or one that would pass the `maxTotalBytes` budget, isn't read. The file is
 * opened first, with `O_NOFOLLOW` and `O_NONBLOCK` where the platform has them, and every check
 * is made after the open: the descriptor must be a regular file, its parent directory must not
 * be a link, and the path must still name the file that was opened. So a file or a directory
 * swapped for a link after the listing isn't read, even where `O_NOFOLLOW` doesn't exist
 * (Windows), and a FIFO never blocks the open.
 */
export function createReader(root, files, limits = LIMITS) {
  const base = realPath(root);
  const listed = new Set(files);
  const state = { bytesRead: 0 };
  const read = (path) => {
    if (!listed.has(path)) {
      return { skipped: "not listed" };
    }
    const full = join(base, path);
    let fd;
    try {
      fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch (error) {
      // With O_NOFOLLOW, a link opens as ELOOP (EMLINK on FreeBSD).
      return { skipped: error.code === "ELOOP" || error.code === "EMLINK" ? "a symbolic link now" : "unreadable" };
    }
    try {
      const stat = fstatSync(fd);
      // Identity compared as bigints: a file id past 2^53 (Windows, some file systems) loses
      // precision as a number, and two files could compare equal (#106, P4).
      const id = fstatSync(fd, EXACT);
      if (!stat.isFile()) {
        return { skipped: "not a regular file" };
      }
      const parent = dirname(full);
      let now;
      try {
        if (!resolvesToItself(base, parent, realPath(parent))) {
          return { skipped: "a parent directory is a symbolic link now" };
        }
        now = lstatSync(full, EXACT);
      } catch {
        return { skipped: "replaced while it was opened" };
      }
      if (now.isSymbolicLink() || now.dev !== id.dev || now.ino !== id.ino) {
        return { skipped: "replaced while it was opened" };
      }
      if (stat.size > limits.maxFileBytes) {
        return { skipped: `larger than ${limits.maxFileBytes} bytes` };
      }
      if (state.bytesRead + stat.size > limits.maxTotalBytes) {
        return { skipped: `the ${limits.maxTotalBytes}-byte read budget is spent` };
      }
      const buffer = Buffer.alloc(stat.size);
      let length = 0;
      while (length < buffer.length) {
        const got = readSync(fd, buffer, length, buffer.length - length, length);
        if (got === 0) {
          break;
        }
        length += got;
      }
      state.bytesRead += length;
      return { text: buffer.subarray(0, length).toString("utf8") };
    } finally {
      closeSync(fd);
    }
  };
  return { read, state };
}

/** Discovery of the repository at `root`, with the default or the given limits. */
export function discoverRepository(root, { limits = LIMITS } = {}) {
  const real = realPath(root);
  if (!statSync(real).isDirectory()) {
    throw new Error("ci-kit discover: the root isn't a directory");
  }
  const listing = listRepository(real, limits);
  const reader = createReader(real, listing.files, limits);
  const document = discover({ files: listing.files, read: reader.read, scan: listing.scan, limits });
  document.scan.bytesRead = reader.state.bytesRead;
  return document;
}

// ---------------------------------------------------------------------------------------------
// Minimal manifest readers. Each reads only the keys discovery needs and says what it couldn't.

const unquote = (value) => {
  const match = value.match(/^"(.*)"$|^'(.*)'$/);
  return match ? (match[1] ?? match[2]) : value;
};

const PNPM_KEY = /^(?:packages|"packages"|'packages')\s*:/;

/**
 * `pnpm-workspace.yaml`: the `packages` list, as a block list of scalars or a one-line flow
 * list, under a plain or quoted `packages` key. Anything else under `packages` (anchors, aliases,
 * nested values), or a top-level line that names `packages` some other way or opens a flow
 * mapping, makes it unsupported: it never reads as an empty list.
 */
export function readPnpmWorkspace(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => PNPM_KEY.test(line));
  if (start === -1) {
    // Another spelling of the key: `packages` in some other form, a flow mapping, a complex key,
    // or a double-quoted key with an escape (`"pack\x61ges"`).
    const other = lines.some(
      (line) => /^[^\s#]/.test(line) && (line.includes("packages") || /^[{?]/.test(line) || /^"[^"]*\\/.test(line))
    );
    return other
      ? { packages: null, unsupported: "packages isn't a key discovery can read" }
      : { packages: [], unsupported: null };
  }
  const inline = yamlCode(lines[start].replace(PNPM_KEY, ""));
  if (inline.startsWith("[")) {
    const raw = /^\[[^[\]{}]*\]$/.test(inline)
      ? inline
          .slice(1, -1)
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : null;
    if (!raw || raw.some((item) => /^[&*]/.test(item))) {
      return { packages: null, unsupported: "packages isn't a plain list" };
    }
    return { packages: raw.map(unquote), unsupported: null };
  }
  if (inline !== "") {
    return { packages: null, unsupported: "packages isn't a plain list" };
  }
  const packages = [];
  for (const line of lines.slice(start + 1)) {
    const code = yamlCode(line);
    if (code === "") {
      continue;
    }
    // A block sequence may sit at the key's own indent (`packages:\n- a`); any other unindented
    // line is the next key.
    if (!/^\s/.test(line) && !/^-(\s|$)/.test(line)) {
      break;
    }
    const value = /^-(\s|$)/.test(code) ? code.slice(1).trim() : "";
    if (value === "" || /^[&*[{|>]/.test(value)) {
      return { packages: null, unsupported: "packages isn't a plain list" };
    }
    packages.push(unquote(value));
  }
  return { packages, unsupported: null };
}

/** A YAML line without a ` # comment`, trimmed, in one forward scan. */
function yamlCode(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

const UNSUPPORTED = Symbol("unsupported");

/** The text of a TOML line up to a comment, with strings respected. */
function tomlCode(line) {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === "\\" && quote === '"') {
        i++;
      } else if (char === quote) {
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * The bracket depth and open quote after `text`, outside strings, carried on from `state`, so a
 * multi-line array is scanned once, a row at a time.
 */
function bracketState(text, { depth, quote }) {
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\" && quote === '"') {
        i++;
      } else if (char === quote) {
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[") {
      depth++;
    } else if (char === "]") {
      depth--;
    }
  }
  return { depth, quote };
}

/** A dotted TOML key (`a.b`, `"a".b`) as `a.b`, or null. */
function tomlKey(text) {
  const parts = [];
  const re = /\s*(?:([A-Za-z0-9_-]+)|"([^"\\]*)"|'([^']*)')\s*(\.|$)/y;
  let match;
  let at = 0;
  while (at < text.length && (match = re.exec(text))) {
    parts.push(match[1] ?? match[2] ?? match[3]);
    at = re.lastIndex;
    if (match[4] === "") {
      break;
    }
  }
  return at === text.length && parts.length > 0 ? parts.join(".") : null;
}

const TOML_STRING = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/;
const TOML_ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };

/** A TOML basic string's body, decoded in one pass, or UNSUPPORTED for an escape TOML 1.0 lacks. */
function unescapeBasic(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\\") {
      out += text[i];
      continue;
    }
    const char = text[++i];
    if (Object.hasOwn(TOML_ESCAPES, char)) {
      out += TOML_ESCAPES[char];
      continue;
    }
    const size = char === "u" ? 4 : char === "U" ? 8 : 0;
    const hex = text.slice(i + 1, i + 1 + size);
    if (size === 0 || !new RegExp(`^[0-9A-Fa-f]{${size}}$`).test(hex)) {
      return UNSUPPORTED;
    }
    const code = Number.parseInt(hex, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      return UNSUPPORTED;
    }
    out += String.fromCodePoint(code);
    i += size;
  }
  return out;
}

/** A string or a list of strings; anything else is UNSUPPORTED. */
function tomlValue(raw) {
  const text = raw.trim();
  if (text.startsWith('"') || text.startsWith("'")) {
    const match = text.match(TOML_STRING);
    if (!match || match[0].length !== text.length || text.startsWith('"""') || text.startsWith("'''")) {
      return UNSUPPORTED;
    }
    return match[1] !== undefined ? unescapeBasic(match[1]) : match[2];
  }

  if (!text.startsWith("[") || !text.endsWith("]")) {
    return UNSUPPORTED;
  }
  const items = [];
  let rest = text.slice(1, -1).trim();
  while (rest !== "") {
    const match = rest.match(TOML_STRING);
    if (!match) {
      return UNSUPPORTED;
    }
    const item = match[1] !== undefined ? unescapeBasic(match[1]) : match[2];
    if (item === UNSUPPORTED) {
      return UNSUPPORTED;
    }
    items.push(item);
    rest = rest.slice(match[0].length).trim();
    if (rest.startsWith(",")) {
      rest = rest.slice(1).trim();
    } else if (rest !== "") {
      return UNSUPPORTED;
    }
  }
  return items;
}

/**
 * A TOML subset: `[table]` headers and `key = "string"` or `key = ["list", "of", "strings"]`
 * (one or many lines). Keys come back fully dotted (`workspace.members`). A key whose value is
 * anything else (a number, an inline table, a multi-line string) is listed in `unsupported`, so
 * a caller that needs it can say it couldn't read it.
 *
 * With `inlineTables` (the ecosystem adapters), booleans, plain numbers and one-line inline
 * tables are read too, an inline table as dotted keys (`dep = { path = "../x" }` gives
 * `dep.path`), and the result has `malformed`: true when a line is neither a header nor a
 * `key = value`, so a file that isn't TOML can't read as one with nothing in it, and `tables`: the
 * keys that are tables (a `[header]` or an inline table, `{}` included), so a caller can tell a
 * table from a list it expects.
 */
export function readToml(text, { inlineTables = false } = {}) {
  const values = new Map();
  const unsupported = new Set();
  const tables = new Set();
  let malformed = false;
  const lines = text.split(/\r?\n/);
  let table = "";
  for (let i = 0; i < lines.length; i++) {
    const code = tomlCode(lines[i]).trim();
    if (code === "") {
      continue;
    }
    const header = code.match(/^\[(\[?)([^[\]]+)\]\]?$/);
    if (header) {
      const key = tomlKey(header[2]);
      table = key === null ? "\0" : header[1] ? `[[${key}]]` : key;
      malformed ||= key === null;
      tables.add(table);
      continue;
    }
    const eq = code.indexOf("=");
    const key = eq > 0 ? tomlKey(code.slice(0, eq)) : null;
    if (key === null) {
      malformed = true;
      continue;
    }
    const full = table ? `${table}.${key}` : key;
    let raw = code.slice(eq + 1).trim();
    if (raw.startsWith('"""') || raw.startsWith("'''")) {
      const fence = raw.slice(0, 3);
      if (raw.indexOf(fence, 3) === -1) {
        while (i + 1 < lines.length && !lines[++i].includes(fence)) {
          // Skip the rest of the multi-line string.
        }
      }
      unsupported.add(full);
      continue;
    }
    if (raw.startsWith("[")) {
      const rows = [raw];
      let state = bracketState(raw, { depth: 0, quote: "" });
      while (state.depth > 0 && i + 1 < lines.length) {
        const row = tomlCode(lines[++i]).trim();
        rows.push(row);
        state = bracketState(row, state);
      }
      raw = rows.join(" ");
    }
    if (inlineTables) {
      tomlRich(raw, full, values, unsupported, tables);
      continue;
    }
    const value = tomlValue(raw);
    if (value === UNSUPPORTED) {
      unsupported.add(full);
    } else {
      values.set(full, value);
    }
  }
  return inlineTables ? { values, unsupported, malformed, tables } : { values, unsupported };
}

/** The index of the first `char` in `text` outside strings, or -1. */
function indexOutside(text, char) {
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    if (quote) {
      if (text[i] === "\\" && quote === '"') {
        i++;
      } else if (text[i] === quote) {
        quote = "";
      }
    } else if (text[i] === '"' || text[i] === "'") {
      quote = text[i];
    } else if (text[i] === char) {
      return i;
    }
  }
  return -1;
}

/** An inline table's body split at its top-level commas, or null when it doesn't balance. */
function splitInline(body) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (quote) {
      if (char === "\\" && quote === '"') {
        i++;
      } else if (char === quote) {
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[" || char === "{") {
      depth++;
    } else if (char === "]" || char === "}") {
      depth--;
    } else if (char === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0 || quote) {
    return null;
  }
  parts.push(body.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

/** A value with booleans, numbers and inline tables read too (`readToml` with `inlineTables`). */
function tomlRich(raw, key, values, unsupported, tables) {
  const text = raw.trim();
  if (text === "true" || text === "false") {
    values.set(key, text === "true");
    return;
  }
  if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9]+)?$/.test(text)) {
    values.set(key, Number(text.replace(/_/g, "")));
    return;
  }
  if (text.startsWith("{")) {
    const parts = text.endsWith("}") ? splitInline(text.slice(1, -1)) : null;
    if (parts === null) {
      unsupported.add(key);
      return;
    }
    tables.add(key);
    for (const part of parts) {
      const eq = indexOutside(part, "=");
      const sub = eq > 0 ? tomlKey(part.slice(0, eq)) : null;
      if (sub === null) {
        unsupported.add(key);
        return;
      }
      tomlRich(part.slice(eq + 1), `${key}.${sub}`, values, unsupported, tables);
    }
    return;
  }
  const value = tomlValue(text);
  if (value === UNSUPPORTED) {
    unsupported.add(key);
  } else {
    values.set(key, value);
  }
}

/** `go.mod`: the `module` path, or null. */
export function readGoMod(text) {
  for (const line of text.split(/\r?\n/)) {
    const match = line
      .replace(/\/\/.*$/, "")
      .trim()
      .match(/^module\s+(?:"([^"]+)"|(\S+))$/);
    if (match) {
      return { module: match[1] ?? match[2] };
    }
  }
  return { module: null };
}

/**
 * The tokens of a `go.work` line, up to a `//` comment: bare words, parentheses, `"quoted"`
 * strings (with `\\` and `\"` escapes) and `` `raw` `` strings. Null when it can't be read.
 */
function goArgs(line) {
  const args = [];
  let i = 0;
  while (i < line.length) {
    const char = line[i];
    if (char === " " || char === "\t") {
      i++;
    } else if (char === "/" && line[i + 1] === "/") {
      break;
    } else if (char === "`") {
      const end = line.indexOf("`", i + 1);
      if (end === -1) {
        return null;
      }
      args.push(line.slice(i + 1, end));
      i = end + 1;
    } else if (char === '"') {
      let value = "";
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "\\") {
          const next = line[++i];
          if (next !== "\\" && next !== '"') {
            return null;
          }
          value += next;
        } else {
          value += line[i];
        }
      }
      if (i >= line.length) {
        return null;
      }
      args.push(value);
      i++;
    } else if (char === "(" || char === ")") {
      // As in Go's own lexer, a parenthesis is always a token of its own.
      args.push(char);
      i++;
    } else if (/\s/.test(char)) {
      // Whitespace other than a space or a tab (a vertical tab, a form feed, a Unicode space):
      // read it as Go would or not at all, so the line is one discovery can't read.
      return null;
    } else {
      let end = i;
      while (end < line.length && !/[\s"`()]/.test(line[end]) && !line.startsWith("//", end)) {
        end++;
      }
      if (end === i) {
        // A token that consumes nothing would loop forever: fail closed instead.
        return null;
      }
      args.push(line.slice(i, end));
      i = end;
    }
  }
  return args;
}

/**
 * `go.work`: the `use` directories, single-line or in a `use ( ... )` block, read the same way
 * in both forms. A `use` argument it can't read is listed in `unsupported`.
 */
export function readGoWork(text) {
  const uses = [];
  const unsupported = [];
  let block = false;
  for (const raw of text.split(/\r?\n/)) {
    const args = goArgs(raw.trim());
    if (block) {
      if (args?.length === 1 && args[0] === ")") {
        block = false;
      } else if (args === null || args.length > 1) {
        unsupported.push("a use line discovery can't read");
      } else if (args.length === 1) {
        uses.push(args[0]);
      }
      continue;
    }
    if (args === null) {
      if (/^use\b/.test(raw.trim())) {
        unsupported.push("a use line discovery can't read");
      }
      continue;
    }
    if (args[0] !== "use") {
      continue;
    }
    if (args.length === 2 && args[1] === "(") {
      block = true;
    } else if (args.length === 2) {
      uses.push(args[1]);
    } else {
      unsupported.push("a use line discovery can't read");
    }
  }
  return { uses, unsupported };
}

/** Removes `//` and block comments from Gradle (Groovy or Kotlin) code, leaving strings alone. */
function stripCode(text) {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      out += char;
      if (char === "\\") {
        out += text[++i] ?? "";
      } else if (char === quote) {
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      out += char;
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        i++;
      }
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      out += " ";
    } else {
      out += char;
    }
  }
  return out;
}

/**
 * `settings.gradle(.kts)`: `rootProject.name` and the projects `include` names with string
 * literals. An `include` with anything but literals, a `projectDir` override or an
 * `includeBuild` is unsupported: the project directories can't be told without running Gradle.
 * `relocated` names the projects a `project(":x").projectDir` override moves; `relocatedAll` is
 * true when an override names no project that way, so any project may have moved.
 */
export function readGradleSettings(text) {
  const code = stripCode(text);
  const unsupported = [];
  const name = code.match(/\brootProject\.name\s*=\s*(?:"([^"$\\]*)"|'([^'$\\]*)')/);
  const projects = [];
  const include = /\binclude\b\s*\(?/g;
  // Sticky, from where each `include` ends: no copy of the rest of the file per include.
  const literals = /\s*((?:(?:"[^"$\\]*"|'[^'$\\]*')\s*,\s*)*(?:"[^"$\\]*"|'[^'$\\]*'))(?:\s*,)?\s*(\)|\n|;|$)/y;
  while (include.exec(code)) {
    literals.lastIndex = include.lastIndex;
    const args = literals.exec(code);
    if (!args) {
      unsupported.push("an include whose projects aren't string literals");
      continue;
    }
    for (const item of args[1].matchAll(/"([^"]*)"|'([^']*)'/g)) {
      projects.push(item[1] ?? item[2]);
    }
  }
  const overrides = code.match(/\bprojectDir\b/g)?.length ?? 0;
  const relocated = [...code.matchAll(/\bproject\s*\(\s*(?:"([^"$\\]*)"|'([^'$\\]*)')\s*\)\s*\.\s*projectDir\b/g)].map(
    (match) => (match[1] ?? match[2]).replace(/^:/, "")
  );
  if (overrides > 0) {
    unsupported.push("a projectDir override");
  }
  if (/\bincludeBuild\b/.test(code)) {
    unsupported.push("an includeBuild (composite build)");
  }
  return {
    name: name ? (name[1] ?? name[2]) : null,
    projects,
    unsupported,
    relocated: unique(relocated),
    relocatedAll: overrides > relocated.length,
  };
}

const MAVEN_NESTED = [
  "profiles",
  "parent",
  "dependencyManagement",
  "build",
  "reporting",
  "dependencies",
  "distributionManagement",
  "repositories",
  "pluginRepositories",
];

// The Maven reader finds every tag with forward `indexOf` scans, never a lazy regular expression
// to the end of the text, so a file of unclosed openers still parses in time linear in its size.

/** The index of the next `<tag>` or `<tag ...>` opener (not `<tagX>`) at or after `from`, or -1. */
function openerAt(xml, tag, from) {
  for (let at = xml.indexOf(`<${tag}`, from); at !== -1; at = xml.indexOf(`<${tag}`, at + 1)) {
    const next = xml[at + tag.length + 1];
    if (next === ">" || next === "/" || next === " " || next === "\t" || next === "\n" || next === "\r") {
      return at;
    }
  }
  return -1;
}

/** `xml` without the spans from each `open` to the first `close` after it; null if one isn't closed. */
function withoutSpans(xml, find, close) {
  let out = "";
  let from = 0;
  for (let at = find(from); at !== -1; at = find(from)) {
    const end = close(at);
    if (end === -1) {
      return null;
    }
    out += xml.slice(from, at);
    from = end;
  }
  return out + xml.slice(from);
}

/** `xml` without its `<tag>…</tag>` blocks (each ends at the first closer, as before). */
function withoutBlocks(xml, tag) {
  return withoutSpans(
    xml,
    (from) => openerAt(xml, tag, from),
    (at) => {
      const head = xml.indexOf(">", at);
      if (head === -1) {
        return -1;
      }
      if (xml[head - 1] === "/") {
        return head + 1;
      }
      const close = xml.indexOf(`</${tag}>`, head + 1);
      return close === -1 ? -1 : close + tag.length + 3;
    }
  );
}

/** The trimmed text of each `<tag>…</tag>` (no attributes) in `xml`, in order. */
function texts(xml, tag) {
  const out = [];
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  for (let at = xml.indexOf(open); at !== -1;) {
    const end = xml.indexOf(close, at + open.length);
    if (end === -1) {
      break;
    }
    out.push(xml.slice(at + open.length, end).trim());
    at = xml.indexOf(open, end + close.length);
  }
  return out;
}

/**
 * `pom.xml`: the project's own `artifactId` and its `<modules>`. Modules declared only inside a
 * profile are unsupported (which ones apply depends on the build's flags), and so is a file with
 * an unclosed comment or block.
 */
export function readMavenPom(text) {
  const unsupported = [];
  let xml = withoutSpans(
    text,
    (from) => text.indexOf("<!--", from),
    (at) => {
      const end = text.indexOf("-->", at + 4);
      return end === -1 ? -1 : end + 3;
    }
  );
  if (xml === null) {
    return { name: null, modules: [], unsupported: ["an unclosed comment"] };
  }
  if (texts(xml, "profiles").some((profiles) => profiles.includes("<module>"))) {
    unsupported.push("modules declared in a profile");
  }
  for (const tag of MAVEN_NESTED) {
    xml = withoutBlocks(xml, tag);
    if (xml === null) {
      return { name: null, modules: [], unsupported: [...unsupported, `an unclosed <${tag}>`] };
    }
  }
  const artifact = texts(xml, "artifactId")[0];
  const name = artifact && !artifact.includes("<") && !artifact.includes("${") ? artifact : null;
  const block = texts(xml, "modules")[0];
  const modules = block === undefined ? [] : texts(block, "module").map((item) => item.replace(/\/pom\.xml$/, ""));
  return { name, modules, unsupported };
}

// ---------------------------------------------------------------------------------------------
// The pure discovery.

const LOCKFILES = new Map([
  ["package-lock.json", ["node", "npm"]],
  ["npm-shrinkwrap.json", ["node", "npm"]],
  ["pnpm-lock.yaml", ["node", "pnpm"]],
  ["yarn.lock", ["node", "yarn"]],
  ["bun.lock", ["node", "bun"]],
  ["bun.lockb", ["node", "bun"]],
  ["go.sum", ["go", "go"]],
  ["go.work.sum", ["go", "go"]],
  ["Cargo.lock", ["rust", "cargo"]],
  ["poetry.lock", ["python", "poetry"]],
  ["uv.lock", ["python", "uv"]],
  ["pdm.lock", ["python", "pdm"]],
  ["Pipfile.lock", ["python", "pipenv"]],
  ["gradle.lockfile", ["jvm", "gradle"]],
  ["packages.lock.json", ["dotnet", "nuget"]],
  ["Gemfile.lock", ["ruby", "bundler"]],
  ["gems.locked", ["ruby", "bundler"]],
]);

/** Files read for their contents. Everything else is only noted by name. */
const MANIFESTS = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  "go.mod",
  "go.work",
  "Cargo.toml",
  "pyproject.toml",
  "pom.xml",
  "settings.gradle",
  "settings.gradle.kts",
]);
/** Manifests known by their extension: .NET solutions and gemspecs, read like MANIFESTS. */
const READ_BY_EXTENSION = /\.(?:slnx?|gemspec)$/;
const GRADLE_BUILD = new Set(["build.gradle", "build.gradle.kts"]);
/** An MSBuild project file (`.csproj`, `.fsproj`, `.vbproj`, any `*.<x>proj`), as the adapter reads them. */
const DOTNET_PROJECT = /\.[A-Za-z]+proj$/;
const DOTNET_SOLUTION = /\.slnx?$/;
const GEMSPEC = /\.gemspec$/;
const GEMFILES = ["Gemfile", "gems.rb"];
const PYTHON_LEGACY = new Set(["setup.py", "setup.cfg"]);
const PYTHON_HINTS = new Set(["requirements.txt", "Pipfile"]);
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
/** A Dockerfile by its conventional names: `Dockerfile`, `Dockerfile.<x>`, `<x>.Dockerfile`. */
const DOCKERFILE = /^(?:Dockerfile|Dockerfile\.[^/]+|[^/]+\.Dockerfile)$/;
const COMPOSE = /^(?:docker-)?compose(?:\.override)?\.ya?ml$/;
/** A Terraform or OpenTofu configuration file (`.tf`, `.tofu`, or either as JSON). */
const TERRAFORM = /\.(?:tf|tofu)(?:\.json)?$/;
const NODE_MANAGER = /^(npm|pnpm|yarn|bun)@[0-9A-Za-z.+-]+$/;
const COMMAND_SCRIPTS = ["build", "lint", "test", "typecheck"];
const MAX_COMMAND = 500;
const GLOB_SEGMENT = /^[A-Za-z0-9_.@+*-]+$/;

/** Whether a member glob (without its `!`) is one ci-kit's matcher reads the way the tool does. */
const plainGlob = (body) =>
  body
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .split("/")
    .every(
      (segment) =>
        GLOB_SEGMENT.test(segment) &&
        segment !== "." &&
        segment !== ".." &&
        (!segment.includes("**") || segment === "**")
    );

/** `rel` (posix) from `base`, normalized, or null when it leaves the root or isn't relative. */
function resolveRel(base, rel) {
  if (typeof rel !== "string" || rel === "" || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.includes("\\")) {
    return null;
  }
  const joined = posix.normalize(posix.join(base || ".", rel)).replace(/\/+$/, "");
  if (joined === ".." || joined.startsWith("../")) {
    return null;
  }
  return joined === "." ? "" : joined;
}

/**
 * Workspace members: the candidate directories (those holding the ecosystem's manifest) that a
 * positive pattern matches and no negative one does. Literal entries must name a candidate.
 */
function expandMembers({ base, patterns, excludes = [], candidates, manifest, globs = true }) {
  const problems = [];
  const included = new Set();
  const excluded = [];
  const entries = [...patterns.map((p) => [p, false]), ...excludes.map((p) => [p, true])];
  for (const [pattern, isExclude] of entries) {
    if (typeof pattern !== "string") {
      problems.push("a member that isn't a string");
      continue;
    }
    const negative = isExclude || pattern.startsWith("!");
    const body = pattern.startsWith("!") ? pattern.slice(1) : pattern;
    const isGlob = body.includes("*");
    if (isGlob && (!globs || !plainGlob(body))) {
      problems.push(`unsupported member pattern ${JSON.stringify(pattern)}`);
      continue;
    }
    if (isGlob) {
      const clean = body.replace(/^\.\//, "").replace(/\/+$/, "");
      const re = globToRegExp(base ? `${base}/${clean}` : clean);
      const test = (dir) => re.test(dir);
      if (negative) {
        excluded.push(test);
      } else {
        for (const dir of candidates) {
          if (dir !== base && test(dir)) {
            included.add(dir);
          }
        }
      }
      continue;
    }
    const dir = resolveRel(base, body);
    if (dir === null) {
      problems.push(`member ${JSON.stringify(pattern)} points outside the repository`);
    } else if (negative) {
      excluded.push((candidate) => candidate === dir);
    } else if (candidates.has(dir)) {
      included.add(dir);
    } else {
      problems.push(`member ${JSON.stringify(pattern)} has no ${manifest}`);
    }
  }
  const members = sorted([...included].filter((dir) => !excluded.some((test) => test(dir))));
  return { members, problems };
}

/** A component record, with keys in a fixed order. */
const component = ({ ecosystem, dir, manifest, name = null, confidence = "declared", commands = {} }) => ({
  ecosystem,
  dir: dir === "" ? "." : dir,
  manifest,
  name,
  confidence,
  commands,
});

const workspace = ({ ecosystem, dir, manifest, tool, toolConfidence, patterns, members }) => ({
  ecosystem,
  dir: dir === "" ? "." : dir,
  manifest,
  tool,
  toolConfidence,
  patterns,
  members: members.map((member) => (member === "" ? "." : member)),
  confidence: "declared",
});

/** Directory names reported as test directories: the conventional ones, matched exactly. */
export const TEST_DIRECTORY_NAMES = Object.freeze(["__tests__", "spec", "specs", "test", "tests"]);
const TEST_NAMES = new Set(TEST_DIRECTORY_NAMES);

/**
 * The test directories a file listing holds, sorted: each directory named as TEST_DIRECTORY_NAMES
 * names one (exactly, so `Tests` or `testing` isn't one) that holds a listed file, outermost only
 * (`test`, not also `test/unit`), and none inside a skipped directory (SKIPPED_DIRS). It is
 * inferred from names alone: a test file elsewhere (`src/app.test.js`) is in none, and a file in
 * one isn't proven to be a test. `ci-kit agent plan` resolves the `tests` kind's envelope from it.
 */
export function testDirectories(files) {
  const found = new Set();
  for (const path of files) {
    const segments = path.split("/").slice(0, -1);
    if (segments.some((segment) => SKIP.has(segment))) {
      continue;
    }
    const at = segments.findIndex((segment) => TEST_NAMES.has(segment));
    if (at !== -1) {
      found.add(segments.slice(0, at + 1).join("/"));
    }
  }
  return sorted(found);
}

/**
 * The discovery document for a file listing. `read(path)` returns `{ text }` or `{ skipped }`;
 * it is called only for listed manifest files, shallowest first.
 */
export function discover({ files, read, scan = null, limits = LIMITS }) {
  const listed = sorted(new Set(files));
  const listedSet = new Set(listed);
  const unknown = [];
  const note = (path, reason) => unknown.push({ path: path === "" ? "." : path, reason });
  const byName = new Map();
  for (const path of listed) {
    const name = baseOf(path);
    if (!byName.has(name)) {
      byName.set(name, []);
    }
    byName.get(name).push(path);
  }
  const named = (name) => byName.get(name) ?? [];
  const dirsWith = (...names) => new Set(names.flatMap((name) => named(name).map(dirOf)));

  // Read every manifest once, shallowest first, so a spent budget skips the deepest ones.
  const depthOf = (path) => path.split("/").length;
  const toRead = listed
    .filter(
      (path) =>
        MANIFESTS.has(baseOf(path)) ||
        READ_BY_EXTENSION.test(baseOf(path)) ||
        WORKFLOW.test(path) ||
        path === DEFAULT_CONFIG_PATH
    )
    .sort((a, b) => depthOf(a) - depthOf(b) || compare(a, b));
  const texts = new Map();
  for (const path of toRead) {
    let got;
    try {
      got = read(path);
    } catch {
      got = { skipped: "unreadable" };
    }
    if (got && typeof got.text === "string") {
      texts.set(path, got.text);
    } else {
      note(path, `not read: ${got?.skipped ?? "unreadable"}`);
    }
  }
  const textOf = (path) => texts.get(path);

  const components = [];
  const workspaces = [];
  const tools = new Map();
  const addTool = (ecosystem, tool) => {
    if (!tools.has(ecosystem)) {
      tools.set(ecosystem, new Set());
    }
    if (tool) {
      tools.get(ecosystem).add(tool);
    }
  };

  // Lockfiles.
  const lockfiles = [];
  const lockManagers = new Map();
  for (const [name, [ecosystem, manager]] of LOCKFILES) {
    for (const path of named(name)) {
      lockfiles.push({ path, ecosystem, manager });
      addTool(ecosystem, manager);
      const key = `${ecosystem}:${dirOf(path)}`;
      lockManagers.set(key, new Set([...(lockManagers.get(key) ?? []), manager]));
    }
  }
  for (const [key, managers] of lockManagers) {
    if (managers.size > 1) {
      const dir = key.slice(key.indexOf(":") + 1);
      note(dir, `lockfiles for ${sorted(managers).join(" and ")}: which one the repository uses is ambiguous`);
    }
  }
  const lockManagerAt = (ecosystem, dir) => {
    const managers = lockManagers.get(`${ecosystem}:${dir}`);
    return managers && managers.size === 1 ? [...managers][0] : null;
  };

  // JavaScript: package.json, its workspaces, pnpm-workspace.yaml.
  const packageDirs = new Set();
  const packageNames = new Map();
  const declaredManager = new Map();
  const nodeWorkspaceRoots = [];
  const nodeUnread = [];
  for (const path of named("package.json")) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const dir = dirOf(path);
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      manifest = "not valid JSON";
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      note(path, manifest === "not valid JSON" ? manifest : "not a JSON object");
      nodeUnread.push(path);
      continue;
    }
    packageDirs.add(dir);
    addTool("node", null);
    const name = typeof manifest.name === "string" && manifest.name !== "" ? manifest.name : null;
    packageNames.set(dir, name);
    if (manifest.packageManager !== undefined) {
      const match = typeof manifest.packageManager === "string" && manifest.packageManager.match(NODE_MANAGER);
      if (match) {
        declaredManager.set(dir, match[1]);
        addTool("node", match[1]);
      } else {
        note(path, "packageManager isn't <npm|pnpm|yarn|bun>@<version>");
      }
    }
    const commands = {};
    const scripts = manifest.scripts && typeof manifest.scripts === "object" ? manifest.scripts : {};
    for (const script of COMMAND_SCRIPTS) {
      const command = scripts[script];
      if (command === undefined) {
        continue;
      }
      if (typeof command === "string" && command.length <= MAX_COMMAND && !/[\0-\x1f\x7f]/.test(command)) {
        commands[script] = command;
      } else {
        note(path, `scripts.${script} isn't a single-line command of at most ${MAX_COMMAND} characters`);
      }
    }
    let patterns = null;
    if (manifest.workspaces !== undefined) {
      const raw = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces?.packages;
      if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
        patterns = raw;
      } else {
        note(path, "workspaces isn't a list of strings (or { packages: [...] })");
        nodeUnread.push(path);
      }
    }
    if (patterns) {
      nodeWorkspaceRoots.push({ dir, manifest: path, patterns, declaredBy: "package.json" });
    }
    if (name !== null || !patterns) {
      components.push(component({ ecosystem: "node", dir, manifest: path, name, commands }));
    }
  }
  for (const path of named("pnpm-workspace.yaml")) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const parsed = readPnpmWorkspace(text);
    addTool("node", "pnpm");
    if (parsed.unsupported) {
      note(path, parsed.unsupported);
      nodeUnread.push(path);
      continue;
    }
    nodeWorkspaceRoots.push({ dir: dirOf(path), manifest: path, patterns: parsed.packages, declaredBy: "pnpm" });
  }
  for (const [dir, manager] of declaredManager) {
    const locked = lockManagerAt("node", dir);
    if (locked && locked !== manager) {
      note(dir, `packageManager says ${manager}, but the lockfile here is ${locked}'s`);
    }
  }
  const nodeMembers = new Map();
  for (const root of nodeWorkspaceRoots) {
    const { members, problems } = expandMembers({
      base: root.dir,
      patterns: root.patterns,
      candidates: packageDirs,
      manifest: "package.json",
    });
    for (const problem of problems) {
      note(root.manifest, problem);
    }
    let tool;
    let toolConfidence;
    if (root.declaredBy === "pnpm") {
      [tool, toolConfidence] = ["pnpm", "declared"];
    } else if (declaredManager.has(root.dir)) {
      [tool, toolConfidence] = [declaredManager.get(root.dir), "declared"];
    } else if (lockManagerAt("node", root.dir)) {
      [tool, toolConfidence] = [lockManagerAt("node", root.dir), "inferred"];
    } else {
      [tool, toolConfidence] = [null, "unknown"];
    }
    workspaces.push(
      workspace({
        ecosystem: "node",
        dir: root.dir,
        manifest: root.manifest,
        tool,
        toolConfidence,
        patterns: root.patterns,
        members,
      })
    );
    nodeMembers.set(root.manifest, { root, members, problems });
  }

  // Go: go.mod modules, go.work workspaces.
  const goDirs = dirsWith("go.mod");
  for (const path of named("go.mod")) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const { module } = readGoMod(text);
    addTool("go", "go");
    if (module === null) {
      note(path, "no module line");
    }
    components.push(component({ ecosystem: "go", dir: dirOf(path), manifest: path, name: module }));
  }
  for (const path of named("go.work")) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const { uses, unsupported } = readGoWork(text);
    addTool("go", "go");
    for (const reason of unsupported) {
      note(path, reason);
    }
    const { members, problems } = expandMembers({
      base: dirOf(path),
      patterns: uses,
      candidates: goDirs,
      manifest: "go.mod",
      globs: false,
    });
    for (const problem of problems) {
      note(path, problem);
    }
    workspaces.push(
      workspace({
        ecosystem: "go",
        dir: dirOf(path),
        manifest: path,
        tool: "go",
        toolConfidence: "declared",
        patterns: uses,
        members,
      })
    );
  }

  // Rust: Cargo.toml packages and [workspace].
  const cargoDirs = dirsWith("Cargo.toml");
  for (const path of named("Cargo.toml")) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const { values, unsupported } = readToml(text);
    addTool("rust", "cargo");
    const name = typeof values.get("package.name") === "string" ? values.get("package.name") : null;
    if (unsupported.has("package.name")) {
      note(path, "package.name isn't a plain string");
    }
    const members = values.get("workspace.members");
    const isWorkspace = Array.isArray(members) || unsupported.has("workspace.members");
    if (unsupported.has("workspace.members") || unsupported.has("workspace.exclude")) {
      note(path, "workspace members or exclude aren't a plain list of strings");
    } else if (Array.isArray(members)) {
      const excludes = Array.isArray(values.get("workspace.exclude")) ? values.get("workspace.exclude") : [];
      const found = expandMembers({
        base: dirOf(path),
        patterns: members,
        excludes,
        candidates: cargoDirs,
        manifest: "Cargo.toml",
      });
      for (const problem of found.problems) {
        note(path, problem);
      }
      workspaces.push(
        workspace({
          ecosystem: "rust",
          dir: dirOf(path),
          manifest: path,
          tool: "cargo",
          toolConfidence: "declared",
          patterns: [...members, ...excludes.map((item) => `!${item}`)],
          members: found.members,
        })
      );
    }
    if (name !== null || !isWorkspace) {
      components.push(component({ ecosystem: "rust", dir: dirOf(path), manifest: path, name }));
    }
  }

  // Python: pyproject.toml projects and uv workspaces; setup.py / setup.cfg without one.
  const pyprojectDirs = dirsWith("pyproject.toml");
  for (const path of named("pyproject.toml")) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const { values, unsupported } = readToml(text);
    addTool("python", null);
    const dir = dirOf(path);
    if ([...values.keys(), ...unsupported].some((key) => key.startsWith("tool.poetry."))) {
      addTool("python", "poetry");
    }
    const project = values.get("project.name") ?? values.get("tool.poetry.name");
    const name = typeof project === "string" ? project : null;
    if (unsupported.has("project.name") || unsupported.has("tool.poetry.name")) {
      note(path, "the project name isn't a plain string");
    }
    const members = values.get("tool.uv.workspace.members");
    const isWorkspace = Array.isArray(members) || unsupported.has("tool.uv.workspace.members");
    if (unsupported.has("tool.uv.workspace.members") || unsupported.has("tool.uv.workspace.exclude")) {
      note(path, "tool.uv.workspace members or exclude aren't a plain list of strings");
    } else if (Array.isArray(members)) {
      addTool("python", "uv");
      const excludes = Array.isArray(values.get("tool.uv.workspace.exclude"))
        ? values.get("tool.uv.workspace.exclude")
        : [];
      const found = expandMembers({
        base: dir,
        patterns: members,
        excludes,
        candidates: pyprojectDirs,
        manifest: "pyproject.toml",
      });
      for (const problem of found.problems) {
        note(path, problem);
      }
      workspaces.push(
        workspace({
          ecosystem: "python",
          dir,
          manifest: path,
          tool: "uv",
          toolConfidence: "declared",
          patterns: [...members, ...excludes.map((item) => `!${item}`)],
          members: found.members,
        })
      );
    }
    if (name !== null || !isWorkspace) {
      components.push(component({ ecosystem: "python", dir, manifest: path, name }));
    }
  }
  const legacy = new Map();
  for (const file of PYTHON_LEGACY) {
    for (const path of named(file)) {
      if (!pyprojectDirs.has(dirOf(path)) && !legacy.has(dirOf(path))) {
        legacy.set(dirOf(path), path);
      }
    }
  }
  for (const [dir, path] of legacy) {
    addTool("python", null);
    components.push(component({ ecosystem: "python", dir, manifest: path, confidence: "inferred" }));
  }
  for (const file of PYTHON_HINTS) {
    if (named(file).length > 0) {
      addTool("python", null);
    }
  }

  // Java and Kotlin: Gradle settings and build files, Maven poms.
  const gradleBuildDirs = new Set([...GRADLE_BUILD].flatMap((file) => named(file).map(dirOf)));
  const gradleRootNames = new Map();
  for (const path of [...named("settings.gradle"), ...named("settings.gradle.kts")].sort(compare)) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const dir = dirOf(path);
    addTool("jvm", "gradle");
    const parsed = readGradleSettings(text);
    gradleRootNames.set(dir, parsed.name);
    for (const reason of parsed.unsupported) {
      note(path, `${reason}: the project directories aren't certain`);
    }
    // A project a projectDir override may have moved has no known directory: withhold its default.
    const relocated = new Set(parsed.relocated);
    const kept = [];
    for (const project of parsed.projects) {
      const bare = project.replace(/^:/, "");
      if (parsed.relocatedAll || relocated.has(bare)) {
        note(path, `project ${JSON.stringify(project)} may have a projectDir override: its directory isn't known`);
      } else {
        kept.push(bare.replace(/:/g, "/"));
      }
    }
    const found = expandMembers({
      base: dir,
      patterns: kept,
      candidates: gradleBuildDirs,
      manifest: "build.gradle(.kts)",
      globs: false,
    });
    for (const problem of found.problems) {
      note(path, problem);
    }
    workspaces.push(
      workspace({
        ecosystem: "jvm",
        dir,
        manifest: path,
        tool: "gradle",
        toolConfidence: "declared",
        patterns: parsed.projects,
        members: found.members,
      })
    );
    if (!gradleBuildDirs.has(dir)) {
      components.push(component({ ecosystem: "jvm", dir, manifest: path, name: parsed.name }));
    }
  }
  for (const dir of sorted(gradleBuildDirs)) {
    const manifest = [...GRADLE_BUILD].map((file) => inDir(dir, file)).find((path) => listedSet.has(path));
    addTool("jvm", "gradle");
    components.push(component({ ecosystem: "jvm", dir, manifest, name: gradleRootNames.get(dir) ?? null }));
  }
  const pomDirs = dirsWith("pom.xml");
  for (const path of named("pom.xml")) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const dir = dirOf(path);
    addTool("jvm", "maven");
    const parsed = readMavenPom(text);
    for (const reason of parsed.unsupported) {
      note(path, reason);
    }
    if (parsed.name === null) {
      note(path, "no plain artifactId");
    }
    components.push(component({ ecosystem: "jvm", dir, manifest: path, name: parsed.name }));
    if (parsed.modules.length > 0) {
      const found = expandMembers({
        base: dir,
        patterns: parsed.modules,
        candidates: pomDirs,
        manifest: "pom.xml",
        globs: false,
      });
      for (const problem of found.problems) {
        note(path, problem);
      }
      workspaces.push(
        workspace({
          ecosystem: "jvm",
          dir,
          manifest: path,
          tool: "maven",
          toolConfidence: "declared",
          patterns: parsed.modules,
          members: found.members,
        })
      );
    }
  }

  // Docker: Dockerfiles and Compose files, by name. Neither is read: the image a Compose service
  // builds and its context are the docker adapter's (the `components` key), so a Dockerfile is a
  // component without a name, inferred from its presence.
  for (const path of listed.filter((file) => DOCKERFILE.test(baseOf(file)) && !file.endsWith(".dockerignore"))) {
    addTool("docker", "docker");
    components.push(component({ ecosystem: "docker", dir: dirOf(path), manifest: path, confidence: "inferred" }));
  }
  if (listed.some((file) => COMPOSE.test(baseOf(file)))) {
    addTool("docker", "compose");
  }

  // Terraform and OpenTofu: each directory with configuration files is a module, named by its
  // directory. A `.terraform` directory is `terraform init`'s copy of remote modules: not this
  // repository's.
  const terraformByDir = new Map();
  for (const file of listed.filter((item) => TERRAFORM.test(item) && !item.split("/").includes(".terraform"))) {
    if (!terraformByDir.has(dirOf(file))) {
      terraformByDir.set(dirOf(file), []);
    }
    terraformByDir.get(dirOf(file)).push(file);
  }
  const isTofu = (dir) => (terraformByDir.get(dir) ?? []).some((file) => /\.tofu(?:\.json)?$/.test(file));
  for (const [dir, here] of terraformByDir) {
    const tofu = isTofu(dir);
    addTool("terraform", tofu ? "tofu" : "terraform");
    const manifest = [inDir(dir, "main.tf"), inDir(dir, "main.tofu")].find((path) => here.includes(path)) ?? here[0];
    components.push(component({ ecosystem: "terraform", dir, manifest, name: dir || ".", confidence: "inferred" }));
  }
  for (const path of named(".terraform.lock.hcl").filter((file) => !file.split("/").includes(".terraform"))) {
    const tofu = isTofu(dirOf(path));
    lockfiles.push({ path, ecosystem: "terraform", manager: tofu ? "tofu" : "terraform" });
    addTool("terraform", tofu ? "tofu" : "terraform");
  }

  // .NET: MSBuild project files, and the solutions (`.sln`, `.slnx`) that list them.
  const projectFiles = listed.filter((path) => DOTNET_PROJECT.test(baseOf(path)));
  const projectSet = new Set(projectFiles);
  const projectsIn = new Map();
  for (const path of projectFiles) {
    const dir = dirOf(path);
    addTool("dotnet", "dotnet");
    projectsIn.set(dir, [...(projectsIn.get(dir) ?? []), path]);
    // The adapter's name for it: the file name without its extension.
    const name = baseOf(path).replace(DOTNET_PROJECT, "") || null;
    if (name === null) {
      note(path, "a project file with no name before its extension");
    }
    components.push(component({ ecosystem: "dotnet", dir, manifest: path, name }));
  }
  for (const [dir, paths] of projectsIn) {
    if (paths.length > 1) {
      note(dir, `project files ${paths.map(baseOf).join(" and ")}: which one owns the directory's files is ambiguous`);
    }
  }
  for (const path of listed.filter((file) => DOTNET_SOLUTION.test(baseOf(file)))) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const dir = dirOf(path);
    addTool("dotnet", "dotnet");
    const parsed = readSolution(text, path);
    if (parsed.unknown) {
      note(path, `${parsed.unknown}: the solution's projects aren't certain`);
      continue;
    }
    const members = [];
    for (const project of parsed.projects) {
      if (projectSet.has(project)) {
        members.push(dirOf(project));
      } else {
        note(path, `project ${JSON.stringify(project)} has no project file`);
      }
    }
    workspaces.push(
      workspace({
        ecosystem: "dotnet",
        dir,
        manifest: path,
        tool: "dotnet",
        toolConfidence: "declared",
        patterns: parsed.projects.map((project) => posix.relative(dir || ".", project)),
        members: unique(members),
      })
    );
  }

  // Ruby: gemspecs, and the Gemfile (or gems.rb) of each bundle.
  const gemspecsIn = new Map();
  for (const path of listed.filter((file) => GEMSPEC.test(baseOf(file)))) {
    const dir = dirOf(path);
    gemspecsIn.set(dir, [...(gemspecsIn.get(dir) ?? []), path]);
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    addTool("ruby", null);
    const parsed = readGemspecName(text);
    if (parsed.unknown) {
      note(path, parsed.unknown);
    }
    components.push(component({ ecosystem: "ruby", dir, manifest: path, name: parsed.name ?? null }));
  }
  for (const [dir, paths] of gemspecsIn) {
    if (paths.length > 1) {
      note(dir, `gemspecs ${paths.map(baseOf).join(" and ")}: which gem owns the directory's files is ambiguous`);
    }
  }
  for (const dir of sorted(dirsWith(...GEMFILES))) {
    const present = GEMFILES.map((file) => inDir(dir, file)).filter((path) => listedSet.has(path));
    addTool("ruby", "bundler");
    if (present.length > 1) {
      note(dir, "both a Gemfile and a gems.rb: which one Bundler reads is ambiguous");
    }
    // A bundle with no gemspec is an application: a component with no gem name.
    if (!gemspecsIn.has(dir)) {
      components.push(component({ ecosystem: "ruby", dir, manifest: present[0], name: null }));
    }
  }

  // Workflows and the ci-kit config.
  const workflows = [];
  for (const path of listed.filter((file) => WORKFLOW.test(file))) {
    const text = textOf(path);
    if (text === undefined) {
      continue;
    }
    const parsed = readWorkflow(text);
    if (parsed.jobs.length === 0) {
      note(path, "no jobs read (not block-style YAML, or not a workflow)");
    }
    workflows.push({ path, jobs: unique(parsed.jobs.map((job) => job.id)), triggers: unique(parsed.triggers) });
  }

  const unreadNode = [
    ...nodeUnread,
    ...[...named("package.json"), ...named("pnpm-workspace.yaml")].filter((path) => !texts.has(path)),
  ];
  const omissions = scanOmissions(scan);
  const suggestion = unreadNode.length
    ? { workspaces: null, confidence: "unknown", basis: `${sorted(new Set(unreadNode)).join(", ")} couldn't be read` }
    : omissions.length
      ? {
          workspaces: null,
          confidence: "unknown",
          basis: `the scan is incomplete (${omissions.join(", ")}): it may have missed a workspace declaration`,
        }
      : suggestWorkspaces({ roots: nodeWorkspaceRoots, nodeMembers, packageNames, note });
  const config = readCiKitConfig({ listedSet, textOf, suggestion });

  // Ecosystems, from everything above.
  const confidenceOf = (id) =>
    components.some((item) => item.ecosystem === id && item.confidence === "declared") ||
    workspaces.some((item) => item.ecosystem === id)
      ? "declared"
      : "inferred";
  const ecosystems = sorted(tools.keys()).map((id) => ({
    id,
    confidence: confidenceOf(id),
    tools: sorted(tools.get(id)),
    components: components.filter((item) => item.ecosystem === id).length,
  }));

  const byPath = (a, b) =>
    compare(a.dir, b.dir) || compare(a.ecosystem, b.ecosystem) || compare(a.manifest, b.manifest);
  return {
    version: DISCOVERY_VERSION,
    scan: {
      maxDepth: limits.maxDepth,
      maxEntries: limits.maxEntries,
      maxFileBytes: limits.maxFileBytes,
      maxTotalBytes: limits.maxTotalBytes,
      skip: SKIPPED_DIRS,
      files: listed.length,
      bytesRead: null,
      ...(scan ?? {}),
    },
    ecosystems,
    components: components.sort(byPath),
    workspaces: workspaces.sort(byPath),
    lockfiles: lockfiles.sort((a, b) => compare(a.path, b.path)),
    testDirectories: testDirectories(listed).map((dir) => ({ dir, confidence: "inferred" })),
    workflows,
    config,
    suggestion,
    unknown: dedupe([...scanUnknowns(scan), ...unknown]),
  };
}

/** What the scan left out that could hold a manifest: the reasons a suggestion can't be complete. */
function scanOmissions(scan) {
  if (!scan) {
    return [];
  }
  return [
    scan.truncated && "the entry limit",
    scan.dirsTooDeep > 0 && "the depth limit",
    scan.dirsUnreadable > 0 && "directories it couldn't list",
    scan.symlinks > 0 && "symbolic links it didn't follow",
  ].filter(Boolean);
}

function scanUnknowns(scan) {
  const out = [];
  if (!scan) {
    return out;
  }
  if (scan.truncated) {
    out.push({ path: ".", reason: `the scan stopped at ${scan.entries} entries: findings may be incomplete` });
  }
  if (scan.dirsTooDeep > 0) {
    out.push({ path: ".", reason: `${scan.dirsTooDeep} directories below the depth limit weren't read` });
  }
  if (scan.symlinks > 0) {
    out.push({ path: ".", reason: `${scan.symlinks} symbolic links weren't followed` });
  }
  if (scan.dirsUnreadable > 0) {
    out.push({ path: ".", reason: `${scan.dirsUnreadable} directories couldn't be listed` });
  }
  return out;
}

function dedupe(items) {
  const seen = new Set();
  return items
    .filter((item) => {
      const key = `${item.path}\0${item.reason}`;
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .sort((a, b) => compare(a.path, b.path) || compare(a.reason, b.reason));
}

const CI_KIT_PATTERN = /^[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)*(?:\/\*)?$/;

/**
 * The `workspaces` value for `.github/ci-kit.json`, when the repository's JavaScript workspaces
 * say it. ci-kit reads `<dir>` and `<dir>/*` entries; other patterns (`**`, negations) are
 * spelled out as the member directories they match today. Nested or conflicting workspace roots,
 * or a pattern that couldn't be read, leave it unknown.
 */
function suggestWorkspaces({ roots, nodeMembers, packageNames, note }) {
  if (roots.length === 0) {
    const below = [...packageNames.keys()].filter((dir) => dir !== "");
    if (below.length > 0) {
      return {
        workspaces: null,
        confidence: "unknown",
        basis: "package.json files below the root, but no workspaces declared",
      };
    }
    return { workspaces: [], confidence: "declared", basis: "no JavaScript workspaces are declared" };
  }
  const nested = roots.filter((root) => root.dir !== "");
  for (const root of nested) {
    note(root.manifest, "a workspace root below the repository root: ci-kit reads one workspace graph");
  }
  const top = roots.filter((root) => root.dir === "");
  if (nested.length > 0 || top.length === 0) {
    return { workspaces: null, confidence: "unknown", basis: "workspace roots below the repository root" };
  }
  const found = top.map((root) => ({ root, ...nodeMembers.get(root.manifest) }));
  // Every declaration must be readable before equal member lists count as agreement.
  const unreadable = found.filter((item) => item.problems.length > 0);
  if (unreadable.length > 0) {
    const manifests = unreadable.map((item) => item.root.manifest).join(" and ");
    return { workspaces: null, confidence: "unknown", basis: `${manifests} has patterns ci-kit can't read` };
  }
  const sets = new Set(found.map((item) => JSON.stringify(item.members)));
  if (sets.size > 1) {
    note(".", `${found.map((item) => item.root.manifest).join(" and ")} declare different workspaces`);
    return { workspaces: null, confidence: "unknown", basis: "conflicting workspace declarations" };
  }
  const chosen = found.find((item) => item.root.declaredBy === "pnpm") ?? found[0];
  for (const dir of chosen.members) {
    if (packageNames.get(dir) === null) {
      note(inDir(dir, "package.json"), "a workspace without a name: ci-kit skips it");
    }
  }
  const clean = chosen.root.patterns.map((pattern) => pattern.replace(/^\.\//, "").replace(/\/+$/, ""));
  if (clean.every((pattern) => CI_KIT_PATTERN.test(pattern))) {
    return { workspaces: unique(clean), confidence: "declared", basis: chosen.root.manifest };
  }
  return {
    workspaces: chosen.members,
    confidence: "inferred",
    basis: `the directories ${chosen.root.manifest} matches`,
  };
}

/** `.github/ci-kit.json`: absent, unread, invalid (with the validation message) or valid. */
function readCiKitConfig({ listedSet, textOf, suggestion }) {
  const path = DEFAULT_CONFIG_PATH;
  if (!listedSet.has(path)) {
    return { path, status: "absent" };
  }
  const text = textOf(path);
  if (text === undefined) {
    return { path, status: "unread" };
  }
  let config;
  try {
    config = normalizeConfig(JSON.parse(text));
  } catch (error) {
    return { path, status: "invalid", reason: error instanceof SyntaxError ? "not valid JSON" : error.message };
  }
  const matches =
    suggestion.workspaces === null
      ? null
      : JSON.stringify(sorted(config.workspaces)) === JSON.stringify(suggestion.workspaces);
  return {
    path,
    status: "valid",
    workflow: config.workflow,
    // Presence is the listing's to say; a workflow too big to read is still found (and noted).
    workflowFound: listedSet.has(config.workflow),
    jobs: sorted(Object.keys(config.jobs)),
    workspaces: config.workspaces,
    workspacesMatchSuggestion: matches,
  };
}

/**
 * Whether `path` names a dependency manifest or a lockfile discovery reads (the lists above, and
 * Terraform's and pip's): R14's path-implied `security-remediation` floor (src/agent/verification.mjs).
 */
export function isDependencyFile(path) {
  const name = baseOf(String(path));
  return (
    LOCKFILES.has(name) ||
    MANIFESTS.has(name) ||
    GRADLE_BUILD.has(name) ||
    GEMFILES.includes(name) ||
    PYTHON_LEGACY.has(name) ||
    READ_BY_EXTENSION.test(name) ||
    DOTNET_PROJECT.test(name) ||
    name === ".terraform.lock.hcl" ||
    // .NET's central package management: every project's package versions (the adapter's evidence).
    name === "Directory.Packages.props" ||
    name === "Pipfile" ||
    /^requirements[^/]*\.txt$/.test(name)
  );
}
