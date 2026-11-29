/**
 * Readers for the ecosystem adapters. An adapter never touches the file system or git itself: it
 * is handed a reader, so the same pure code reads a checkout, a commit (the pull request's base)
 * or a test's in-memory tree.
 *
 * A reader has two functions, both on repository-relative posix paths ("" is the root):
 * - `read(path)`: the file's text, or null when there is no such file. It throws when the file is
 *   there but can't be read (a symbolic link, too large, a git error).
 * - `listDirs(dir)`: the names of `dir`'s subdirectories, sorted, or [] when there is no such
 *   directory. It throws when the directory can't be listed.
 * - `listFiles(dir)`: the names of the regular files directly in `dir`, sorted, the same way. A
 *   symbolic link is neither a file nor a directory here.
 * - `listLinks(dir)`: the names of the symbolic links directly in `dir`, sorted, the same way, so
 *   an adapter can report a manifest it won't follow instead of not seeing it.
 */

import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { listTreeDirs, listTreeFiles, listTreeLinks, readBlobAtCommit } from "../github.mjs";

/** The largest manifest a checkout reader reads. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A reader over the checkout at `root`. It refuses any path that is, or passes through, a
 * symbolic link, so a manifest can't be read from outside the checkout (git, reading a commit,
 * never follows one either).
 */
export function checkoutReader(root) {
  const top = realpathSync(root);
  const resolve = (path) => {
    const full = path ? join(top, path) : top;
    let real;
    try {
      real = realpathSync(full);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        // realpath fails the same way on a link whose target is missing: only a path none of
        // whose parts is a link is absent, so a dangling link is never read as "no such file".
        let at = top;
        for (const part of path.split("/")) {
          at = join(at, part);
          const stat = lstatSync(at, { throwIfNoEntry: false });
          if (stat === undefined) {
            return null;
          }
          if (stat.isSymbolicLink()) {
            throw new Error(`${path} is or passes through a symbolic link`);
          }
        }
        return null;
      }
      throw new Error(`can't read ${path || "the root"} (${error.code ?? "error"})`);
    }
    if (real !== full) {
      throw new Error(`${path} is or passes through a symbolic link`);
    }
    return lstatSync(real);
  };
  const list = (dir, keep) => {
    const stat = resolve(dir);
    if (stat === null || !stat.isDirectory()) {
      return [];
    }
    return readdirSync(dir ? join(top, dir) : top, { withFileTypes: true })
      .filter(keep)
      .map((entry) => entry.name)
      .sort(compare);
  };
  return {
    read(path) {
      const stat = resolve(path);
      if (stat === null) {
        return null;
      }
      if (!stat.isFile()) {
        throw new Error(`${path} isn't a regular file`);
      }
      if (stat.size > MAX_MANIFEST_BYTES) {
        throw new Error(`${path} is larger than ${MAX_MANIFEST_BYTES} bytes`);
      }
      return readFileSync(join(top, path), "utf8");
    },
    listDirs: (dir) => list(dir, (entry) => entry.isDirectory()),
    listFiles: (dir) => list(dir, (entry) => entry.isFile()),
    listLinks: (dir) => list(dir, (entry) => entry.isSymbolicLink()),
  };
}

/**
 * A reader over commit `sha`, through git (`--no-replace-objects`, like every git call ci-kit
 * makes). Throws at once when `sha` isn't a full SHA the clone holds, so a missing base commit
 * fails the plan instead of reading as an empty tree.
 */
export function commitReader(root, sha) {
  listTreeDirs(root, sha, "");
  const dirOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
  // A commit doesn't change: each directory's links are listed once, for read and listLinks.
  const linkCache = new Map();
  const links = (dir) => {
    if (!linkCache.has(dir)) {
      linkCache.set(dir, listTreeLinks(root, sha, dir).sort(compare));
    }
    return linkCache.get(dir);
  };
  return {
    read(path) {
      // git would hand back a link's target as its text: refuse it, as the checkout reader does.
      if (links(dirOf(path)).includes(path.slice(path.lastIndexOf("/") + 1))) {
        throw new Error(`${path} is a symbolic link`);
      }
      return readBlobAtCommit(root, sha, path);
    },
    listDirs: (dir) => listTreeDirs(root, sha, dir).sort(compare),
    listFiles: (dir) => listTreeFiles(root, sha, dir).sort(compare),
    listLinks: (dir) => [...links(dir)],
  };
}

/** In a memoryReader's files, a value that stands for a symbolic link. */
export const SYMLINK = Symbol("a symbolic link");

/**
 * A reader over `files`, a map of path to text. A value that is an Error is thrown when read, to
 * stand for a file that can't be read, and `SYMLINK` stands for a symbolic link. Directories are
 * those the paths imply.
 */
export function memoryReader(files) {
  const entries = Object.entries(files);
  const list = (dir, keep) => {
    const prefix = dir ? `${dir}/` : "";
    const names = new Set();
    for (const [path] of entries) {
      if (path.startsWith(prefix)) {
        const rest = path.slice(prefix.length).split("/");
        if (keep(rest, path)) {
          names.add(rest[0]);
        }
      }
    }
    return [...names].sort(compare);
  };
  return {
    read(path) {
      if (!Object.hasOwn(files, path)) {
        return null;
      }
      const value = files[path];
      if (value instanceof Error) {
        throw value;
      }
      if (value === SYMLINK) {
        throw new Error(`${path} is a symbolic link`);
      }
      return value;
    },
    listDirs: (dir) => list(dir, (rest) => rest.length > 1),
    listFiles: (dir) => list(dir, (rest, path) => rest.length === 1 && files[path] !== SYMLINK),
    listLinks: (dir) => list(dir, (rest, path) => rest.length === 1 && files[path] === SYMLINK),
  };
}

/** `reader` with every answer (and every error) remembered, so one scan reads each file once. */
export function cachedReader(reader) {
  const reads = new Map();
  const lists = new Map();
  const files = new Map();
  const links = new Map();
  const remember = (cache, key, fn) => {
    if (!cache.has(key)) {
      try {
        cache.set(key, { value: fn() });
      } catch (error) {
        cache.set(key, { error });
      }
    }
    const got = cache.get(key);
    if (got.error) {
      throw got.error;
    }
    return got.value;
  };
  return {
    read: (path) => remember(reads, path, () => reader.read(path)),
    listDirs: (dir) => remember(lists, dir, () => reader.listDirs(dir)),
    listFiles: (dir) => remember(files, dir, () => reader.listFiles(dir)),
    listLinks: (dir) => remember(links, dir, () => reader.listLinks(dir)),
  };
}

/** `{ text }`, `{ absent: true }`, or `{ error }` with why the file couldn't be read. */
export function tryRead(reader, path) {
  try {
    const text = reader.read(path);
    return typeof text === "string" ? { text } : { absent: true };
  } catch (error) {
    return { error: `unreadable: ${error.message}` };
  }
}
