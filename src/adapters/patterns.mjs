/**
 * Paths and member patterns for the ecosystem adapters (`adapter/v1`). This module imports nothing
 * from ci-kit, so the config validation can use it without a cycle.
 *
 * A member pattern is a repository-relative directory (`services/api`), segments with `*` (any
 * directory name in one level that doesn't start with a dot, such as `apps/*` or `libs/py-*`), and
 * an optional final `**` (the directory and every directory below it). A leading `!` excludes.
 * Anything else (`?`, `[...]`, `{a,b}`, a `**` that isn't last, `..` in a glob) is unsupported, and
 * an adapter reports it as unknown rather than guess what the tool would match.
 */

import { posix } from "node:path";

/** The adapter interface version every adapter implements. */
export const ADAPTER_VERSION = "adapter/v1";

/** The adapters a config's `components` key can select. */
export const ADAPTER_IDS = Object.freeze([
  "docker",
  "dotnet",
  "go",
  "jvm",
  "node",
  "python",
  "ruby",
  "rust",
  "terraform",
]);

/** How many directories one `**` may visit before the adapter gives up and reports unknown. */
export const MAX_RECURSIVE_DIRS = 1000;

const SEGMENT = /^[A-Za-z0-9_.@+~-]+$/;
const WILD_SEGMENT = /^[A-Za-z0-9_.@+~*-]+$/;
const NEVER_ENTERED = new Set(["node_modules", ".git"]);

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const sortedUnique = (items) => [...new Set(items)].sort(compare);

/** `dir/name`, or `name` at the root. */
export const joinPath = (dir, name) => (dir ? `${dir}/${name}` : name);

/** A directory for people: the root is `.`. */
export const showDir = (dir) => (dir === "" ? "." : dir);

/** `value` as one POSIX shell word: unchanged when it is plain, single-quoted otherwise. */
export const shellQuote = (value) =>
  /^[A-Za-z0-9_./:@+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;

/** Whether `dir` is "" (the root) or plain segments: no `.`, `..`, empty segment or odd character. */
export const isPlainDir = (dir) =>
  dir === "" || dir.split("/").every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..");

/**
 * The first symbolic link on `path` (repository-relative): `path` itself or a directory it passes
 * through, or null. A reader never follows one, so a path through a link would read nothing here
 * while the tool that runs follows it elsewhere.
 */
export function linkOnPath(reader, path) {
  const segments = path === "" ? [] : path.split("/");
  for (let at = 1; at <= segments.length; at++) {
    const parent = segments.slice(0, at - 1).join("/");
    if (reader.listLinks(parent).includes(segments[at - 1])) {
      return segments.slice(0, at).join("/");
    }
  }
  return null;
}

/**
 * `rel` (posix) resolved from the directory `base`, normalized; null when it is absolute, uses a
 * backslash or a drive letter, or leaves the repository.
 */
export function resolveRel(base, rel) {
  if (
    typeof rel !== "string" ||
    rel === "" ||
    rel.startsWith("/") ||
    /^[A-Za-z]:/.test(rel) ||
    rel.includes("\\") ||
    rel.includes("\0")
  ) {
    return null;
  }
  const joined = posix.normalize(posix.join(base || ".", rel)).replace(/\/+$/, "");
  if (joined === ".." || joined.startsWith("../")) {
    return null;
  }
  return joined === "." ? "" : joined;
}

/**
 * A member pattern, read from the repository root: `{ negative, literal }` for a directory
 * (`literal` is null when it leaves the repository), `{ negative, segments, prefix }` for a glob
 * (`prefix` is its directory before the first wildcard), or `{ unsupported, prefix }`.
 */
export function parsePattern(pattern) {
  if (typeof pattern !== "string" || pattern === "" || pattern === "!") {
    return { unsupported: "a member pattern that isn't a non-empty string", prefix: "" };
  }
  const negative = pattern.startsWith("!");
  const body = (negative ? pattern.slice(1) : pattern).replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!body.includes("*")) {
    if (body === "" || body === ".") {
      return { negative, literal: "" };
    }
    const literal = resolveRel("", body);
    if (literal !== null && !isPlainDir(literal)) {
      return { unsupported: `the member pattern ${JSON.stringify(pattern)} isn't one ci-kit reads`, prefix: "" };
    }
    return { negative, literal };
  }
  const segments = body.split("/");
  const firstWild = segments.findIndex((segment) => segment.includes("*"));
  const prefix = segments.slice(0, firstWild).join("/");
  const ok = segments.every((segment, index) => {
    if (segment === "**") {
      return index === segments.length - 1;
    }
    if (segment.includes("**") || segment === "." || segment === "..") {
      return false;
    }
    return segment.includes("*") ? WILD_SEGMENT.test(segment) : SEGMENT.test(segment);
  });
  if (!ok || !isPlainDir(prefix)) {
    return { unsupported: `the member pattern ${JSON.stringify(pattern)} isn't one ci-kit reads`, prefix: "" };
  }
  return { negative, segments, prefix };
}

const segmentRegExp = (segment) =>
  new RegExp(`^${segment.replace(/[.+]/g, (char) => `\\${char}`).replace(/\*/g, "[^/]*")}$`);

/** Whether a listed directory name is one a wildcard may match. */
const matchable = (name) => !name.startsWith(".") && !NEVER_ENTERED.has(name);

/**
 * The directories a parsed glob matches, listed with `reader.listDirs`. Throws when a `**` would
 * visit more than `MAX_RECURSIVE_DIRS` directories, or when the reader can't list one.
 */
export function expandGlob(reader, segments) {
  let current = [""];
  for (const segment of segments) {
    const next = [];
    for (const dir of current) {
      if (segment === "**") {
        const queue = [dir];
        for (let at = 0; at < queue.length; at++) {
          if (queue.length > MAX_RECURSIVE_DIRS) {
            throw new Error(`a ** pattern matches more than ${MAX_RECURSIVE_DIRS} directories`);
          }
          next.push(queue[at]);
          for (const name of reader.listDirs(queue[at])) {
            if (matchable(name)) {
              queue.push(joinPath(queue[at], name));
            }
          }
        }
      } else if (segment.includes("*")) {
        const re = segmentRegExp(segment);
        for (const name of reader.listDirs(dir)) {
          if (matchable(name) && re.test(name)) {
            next.push(joinPath(dir, name));
          }
        }
      } else {
        next.push(joinPath(dir, segment));
      }
    }
    current = next;
  }
  return sortedUnique(current);
}

/**
 * The member directories `patterns` name, minus those a negative pattern names. Returns
 * `{ literal, globbed, unknown }`: directories a pattern names outright, directories a glob
 * matched, and `{ dir, reason }` for each pattern that couldn't be read. A pattern that leaves the
 * repository names nothing here: no file of this repository is there.
 */
export function expandMembers(reader, patterns) {
  const literal = new Set();
  const globbed = new Set();
  const excluded = [];
  const unknown = [];
  for (const pattern of patterns) {
    const parsed = parsePattern(pattern);
    if (parsed.unsupported) {
      unknown.push({ dir: parsed.prefix, reason: parsed.unsupported });
      continue;
    }
    if (parsed.literal !== undefined) {
      if (parsed.literal !== null && parsed.negative) {
        excluded.push(parsed.literal);
      } else if (parsed.literal !== null) {
        literal.add(parsed.literal);
      }
      continue;
    }
    let dirs;
    try {
      dirs = expandGlob(reader, parsed.segments);
    } catch (error) {
      unknown.push({ dir: parsed.prefix, reason: `${JSON.stringify(pattern)}: ${error.message}` });
      continue;
    }
    if (parsed.negative) {
      excluded.push(...dirs);
    } else {
      for (const dir of dirs) {
        globbed.add(dir);
      }
    }
  }
  const out = new Set(excluded);
  return {
    literal: sortedUnique([...literal].filter((dir) => !out.has(dir))),
    globbed: sortedUnique([...globbed].filter((dir) => !out.has(dir) && !literal.has(dir))),
    unknown,
  };
}

/**
 * `expandMembers` for several declarations (`[manifest, patterns]`), each one's negations applying
 * to its own patterns, as each tool reads them. Unknowns name the declaring manifest.
 */
export function expandSources(reader, sources) {
  const literal = new Set();
  const globbed = new Set();
  const unknown = [];
  for (const [manifest, patterns] of sources) {
    const found = expandMembers(reader, patterns);
    found.literal.forEach((dir) => literal.add(dir));
    found.globbed.forEach((dir) => globbed.add(dir));
    unknown.push(...found.unknown.map((item) => ({ dir: item.dir, manifest, reason: item.reason })));
  }
  return {
    literal: sortedUnique(literal),
    globbed: sortedUnique([...globbed].filter((dir) => !literal.has(dir))),
    unknown,
  };
}

/** Edges `{ from, to }` (component directories), sorted and without repeats. */
export function dedupeEdges(edges) {
  return sortedUnique(edges.map((edge) => `${edge.from}\0${edge.to}`)).map((key) => {
    const [from, to] = key.split("\0");
    return { from, to };
  });
}

/** Inputs `{ dir, path }` (a component directory and a root file it reads), sorted and without repeats. */
export function dedupeInputs(inputs) {
  return sortedUnique(inputs.map((input) => `${input.dir}\0${input.path}`)).map((key) => {
    const [dir, path] = key.split("\0");
    return { dir, path };
  });
}

/**
 * An adapter's `components` or `dependencies`, with an error the reader throws (a directory it
 * can't list, say) as an unknown at the root, which plans `full`: it proves nothing about the
 * repository, so it can't count as no component or no edge.
 */
export const guarded =
  (fn, manifest) =>
  (...args) => {
    try {
      return fn(...args);
    } catch (error) {
      return { components: [], edges: [], unknown: [{ dir: "", manifest, reason: `unreadable: ${error.message}` }] };
    }
  };

/** A directory as a command's operand: `./` before one that starts with `-`, which reads as a flag. */
export const operand = (dir) => (dir.startsWith("-") ? `./${dir}` : dir);
