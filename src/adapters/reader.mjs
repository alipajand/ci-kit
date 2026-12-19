/**
 * Readers for the ecosystem adapters. An adapter never touches the file system or git itself: it
 * is handed a reader, so the same pure code reads a checkout, a commit (the pull request's base),
 * a commit's tree as the API returns it (the protected verifier, `treeReader`) or a test's
 * in-memory tree.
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
 *
 * Every reader answers alike: a path that is, or passes through, a symbolic link (at any depth,
 * dangling or not) throws, and so does a path that isn't "" or plain segments (no empty segment,
 * `.`, `..`, backslash, NUL, leading `/` or drive letter), so no reader can be steered outside the
 * repository. Only a path with no link on it, whose file or directory isn't there, is absent.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { release } from "node:os";
import { join, relative, sep } from "node:path";
import { listTreeDirs, listTreeFiles, listTreeLinks, listTreeSubmodules, readBlobAtCommit } from "../github.mjs";

/** The largest manifest a checkout reader reads. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Throws unless `path` is "" (the root) or plain repository-relative segments. */
function requirePlain(path) {
  if (
    typeof path !== "string" ||
    (path !== "" &&
      (/^[A-Za-z]:/.test(path) ||
        /[\\\0]/.test(path) ||
        path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")))
  ) {
    throw new Error(`refusing a path that isn't plain repository-relative segments`);
  }
  return path;
}

/**
 * Walks `path` from the root. Throws when `path`, or a directory on the way to it, is one of the
 * links `linksIn` lists in its parent. With `dirsIn` (the directories a directory holds), returns
 * false as soon as a part that should be a directory isn't one (missing, or a regular file), so
 * nothing below it is listed: the path is absent. `isDir` makes the last part such a part too.
 */
function walkPath(path, linksIn, dirsIn = null, isDir = false) {
  const segments = path === "" ? [] : path.split("/");
  for (let at = 0; at < segments.length; at++) {
    const parent = segments.slice(0, at).join("/");
    if (linksIn(parent).includes(segments[at])) {
      throw new Error(`${path} is or passes through a symbolic link`);
    }
    if (dirsIn && (at < segments.length - 1 || isDir) && !dirsIn(parent).includes(segments[at])) {
      return false;
    }
  }
  return true;
}

/**
 * The real path of `path` as the operating system resolves it (`realpath(3)`; on Windows, the
 * final path of an open handle), so a junction, a mount point or another reparse point resolves
 * as a symbolic link does: one Node.js's `lstat` doesn't report as a link (a junction to a
 * `\\?\Volume{…}` path, a volume mount point) included. Node.js's own `realpathSync` walks the
 * path with `lstat` and follows only what that reports. The real path is also canonical: macOS and
 * Windows give each part's case as stored, and Windows expands an 8.3 short name.
 */
export const realPath = (path) => realpathSync.native(path);

/**
 * Whether two real paths are the same path. Windows and macOS file systems ignore case by
 * default, and `realPath` gives the case stored on disk, so case is ignored there; elsewhere the
 * paths must match exactly. The writer (src/cli.mjs) compares with this too.
 */
export const samePath = (a, b, platform = process.platform) =>
  platform === "win32" || platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * Whether `full`, a path below `top` (itself a real path), has no symbolic link, junction or mount
 * point on it below `top`, given `real`, its `realPath`: they must be the same path (`samePath`).
 * When they differ only in case, each part below `top` must also not be a link (`isLink`): a
 * case-insensitive file system answers with the case on disk, but so does a link whose target
 * differs only in case, which on a case-sensitive volume is another directory. `real` must start
 * with `top` exactly, since `top` is already canonical. A part is a link when `lstat` says so or
 * when it isn't the file `stat` follows it to (device and inode): `lstat` doesn't report a
 * junction to a `\\?\Volume{…}` path as a link (#140 review). A part that can't be checked counts
 * as a link.
 */
export function resolvesToItself(top, full, real, platform = process.platform) {
  if (real === full) {
    return true;
  }
  if (!samePath(real, full, platform) || !real.startsWith(top.endsWith(sep) ? top : top + sep)) {
    return false;
  }
  let at = top;
  for (const part of relative(top, full).split(sep)) {
    at = join(at, part);
    try {
      if (isLink(at)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Whether `path` is a link: `lstat` says so, or it isn't the file `stat` follows it to (device and
 * inode), as for a junction `lstat` doesn't report. Throws when `stat` can't follow it, as for a
 * dangling link of that kind; the callers count that as a link.
 */
function isLink(path) {
  const own = lstatSync(path, EXACT);
  if (own.isSymbolicLink()) {
    return true;
  }
  const followed = statSync(path, EXACT);
  return own.dev !== followed.dev || own.ino !== followed.ino;
}

// Exact device and inode numbers: a Number can round a large inode on Windows.
const EXACT = { bigint: true };
// Without following a final link (ELOOP where the platform has O_NOFOLLOW) and without waiting on
// a FIFO or a device swapped in after the check: fstat refuses either before a byte is read.
//
// On macOS 11 (Darwin 20) and later, O_NOFOLLOW_ANY instead, which Node.js doesn't name: the open
// fails (ELOOP) when any part of the path is a symbolic link at the moment it opens, so a
// directory above the file swapped for a link after the check can't redirect it (#106, P7). The
// path the reader opens is under the root's real path, so a legitimate one holds no link. Elsewhere
// the flag is 0 and a swapped directory above the file is still not caught (#82).
export const O_NOFOLLOW_ANY = 0x20000000;

/** O_NOFOLLOW_ANY for `platform` at kernel `kernelRelease` (macOS 11+), else 0. */
export function noFollowAnyFlag(platform = process.platform, kernelRelease = release()) {
  const major = Number(String(kernelRelease).split(".")[0]);
  return platform === "darwin" && Number.isSafeInteger(major) && major >= 20 ? O_NOFOLLOW_ANY : 0;
}

// O_NOFOLLOW_ANY replaces O_NOFOLLOW, never joins it: macOS refuses the two together (EINVAL), and
// it refuses a final link as O_NOFOLLOW does.
const OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (noFollowAnyFlag() || (constants.O_NOFOLLOW ?? 0));

/**
 * The text of the regular file `full`, read through one descriptor: it must be the file `checked`
 * (its lstat, same device and inode) and hold at most `maxBytes` bytes, however much it grows
 * after the check. Throws otherwise.
 */
function readChecked(full, path, checked, maxBytes) {
  let fd;
  try {
    fd = openSync(full, OPEN_FLAGS);
  } catch (error) {
    if (error.code === "ELOOP" && OPEN_FLAGS & O_NOFOLLOW_ANY) {
      throw new Error(`${path} is or passes through a symbolic link`);
    }
    throw new Error(`can't read ${path} (${error.code ?? "error"})`);
  }
  try {
    const opened = fstatSync(fd, EXACT);
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) {
      throw new Error(`${path} was replaced while ci-kit read it`);
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let got; length < buffer.length && (got = readSync(fd, buffer, length, buffer.length - length, null)) > 0;) {
      length += got;
    }
    if (length > maxBytes) {
      throw new Error(`${path} is larger than ${maxBytes} bytes`);
    }
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
}

/**
 * A reader over the checkout at `root`. It refuses any path that is, or passes through, a
 * symbolic link when it checks it, so a link in the checkout can't make it read a manifest from
 * outside (git, reading a commit, never follows one either). The check compares the path with its
 * `realPath`, under the root's own `realPath`, so a junction or mount point counts as a link too,
 * on Windows one `lstat` doesn't report as one included; a path given in another case than the
 * one stored still reads where the file system ignores case (`resolvesToItself`). A file is then
 * read through one descriptor, opened without following a final link or waiting on a FIFO, which
 * must be the file checked (device and inode) and is read to at most `maxBytes`. A directory above
 * it replaced between the check and the open isn't caught, except on macOS 11 and later
 * (`O_NOFOLLOW_ANY`): Node.js has no `openat` (#82).
 */
export function checkoutReader(root, { maxBytes = MAX_MANIFEST_BYTES } = {}) {
  const top = realPath(root);
  const resolve = (path) => {
    requirePlain(path);
    const full = path ? join(top, path) : top;
    let real;
    try {
      real = realPath(full);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        // realpath fails the same way on a link whose target is missing: only a path none of
        // whose parts is a link is absent, so a dangling link is never read as "no such file".
        // A part that is a file, not a directory, ends the walk as a missing part does.
        let at = top;
        for (const part of path.split("/")) {
          at = join(at, part);
          try {
            lstatSync(at);
          } catch (walkError) {
            if (walkError.code === "ENOENT" || walkError.code === "ENOTDIR") {
              return null;
            }
            throw new Error(`can't read ${path} (${walkError.code ?? "error"})`);
          }
          // A part that is there but that stat can't follow, or follows elsewhere, is a link: a
          // dangling junction lstat doesn't report is refused too, never absent (#140 review).
          let linked;
          try {
            linked = isLink(at);
          } catch {
            linked = true;
          }
          if (linked) {
            throw new Error(`${path} is or passes through a symbolic link`);
          }
        }
        return null;
      }
      throw new Error(`can't read ${path || "the root"} (${error.code ?? "error"})`);
    }
    if (!resolvesToItself(top, full, real)) {
      throw new Error(`${path} is or passes through a symbolic link`);
    }
    return lstatSync(real, EXACT);
  };
  const list = (dir, keep) => {
    const stat = resolve(dir);
    // A directory that became a link after its real path was checked is refused, not listed as
    // empty: only a path that isn't there, or isn't a directory, has no entries (#135 review).
    if (stat?.isSymbolicLink()) {
      throw new Error(`${dir || "the root"} was replaced while ci-kit listed it`);
    }
    if (stat === null || !stat.isDirectory()) {
      return [];
    }
    const full = dir ? join(top, dir) : top;
    const entries = readdirSync(full, { withFileTypes: true });
    // The directory listed must still be the one checked (device and inode), and still not a link:
    // a directory swapped while it was listed is refused. This narrows the window; a swap and a
    // swap back between the two reads isn't seen (#106, P6).
    let after;
    try {
      after = lstatSync(full, EXACT);
    } catch {
      after = null;
    }
    if (after === null || after.isSymbolicLink() || after.dev !== stat.dev || after.ino !== stat.ino) {
      throw new Error(`${dir || "the root"} was replaced while ci-kit listed it`);
    }
    return entries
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
      if (stat.size > BigInt(maxBytes)) {
        throw new Error(`${path} is larger than ${maxBytes} bytes`);
      }
      return readChecked(join(top, path), path, stat, maxBytes);
    },
    listDirs: (dir) => list(dir, (entry) => entry.isDirectory()),
    listFiles: (dir) => list(dir, (entry) => entry.isFile()),
    listLinks: (dir) => list(dir, (entry) => entry.isSymbolicLink()),
  };
}

/**
 * The text of the checkout's file at `path` (plain repository-relative segments), or null when
 * there is no such file, read as `checkoutReader` reads one: a symbolic link anywhere on the path,
 * a file that isn't regular or one larger than `maxBytes` throws.
 */
export const readCheckoutFile = (root, path, options) => checkoutReader(root, options).read(path);

/**
 * A reader over commit `sha`, through git (`--no-replace-objects`, like every git call ci-kit
 * makes). Throws at once when `sha` isn't a full SHA the clone holds, so a missing base commit
 * fails the plan instead of reading as an empty tree. A blob larger than `maxBytes` throws before
 * it is read: `GIT_READ_BYTES` (src/github.mjs) by default, the base's limit, and
 * `MAX_MANIFEST_BYTES` for the head the actions read from its commit, the checkout reader's.
 * With `isolated`, every git read runs in `isolatedGitEnv()` (src/github.mjs): the agent commands'
 * reads of the trusted base (#27).
 */
export function commitReader(root, sha, { maxBytes, isolated = false } = {}) {
  const options = { isolated };
  listTreeDirs(root, sha, "", options);
  // A commit doesn't change: each directory's links are listed once, for read and listLinks.
  const linkCache = new Map();
  const links = (dir) => {
    if (!linkCache.has(dir)) {
      linkCache.set(dir, listTreeLinks(root, sha, dir, options).sort(compare));
    }
    return linkCache.get(dir);
  };
  const dirCache = new Map();
  const dirs = (dir) => {
    if (!dirCache.has(dir)) {
      dirCache.set(dir, listTreeDirs(root, sha, dir, options).sort(compare));
    }
    return dirCache.get(dir);
  };
  // git would hand back a link's target as its text, and finds no tree below a linked directory
  // (so a path deep below one would read as absent): refuse a link anywhere on the path, as the
  // checkout reader does. The walk lists only directories it has found, so a path through a
  // regular file is absent, as in the checkout, and git is never asked to list a blob.
  // A submodule is neither a file nor a directory here, so a listing leaves it out and a path
  // below one reads as absent. A checkout may hold its files, though, so each one a listing meets,
  // or a path a reader asks for passes through, is recorded: the plan can't tell what it holds,
  // and plans every job (#140 review).
  const submodules = new Set();
  const noteSubmodule = (path) => {
    const segments = path.split("/");
    for (let at = 0; at < segments.length; at++) {
      const parent = segments.slice(0, at).join("/");
      if (!dirs(parent).includes(segments[at])) {
        if (listTreeSubmodules(root, sha, parent, options).includes(segments[at])) {
          submodules.add(segments.slice(0, at + 1).join("/"));
        }
        return;
      }
    }
  };
  const found = (path, isDir) => {
    if (walkPath(requirePlain(path), links, dirs, isDir)) {
      return true;
    }
    noteSubmodule(path);
    return false;
  };
  return {
    read: (path) => (found(path, false) ? readBlobAtCommit(root, sha, path, { maxBytes, isolated }) : null),
    listDirs: (dir) => {
      if (!found(dir, true)) {
        return [];
      }
      for (const name of listTreeSubmodules(root, sha, dir, options)) {
        submodules.add(dir ? `${dir}/${name}` : name);
      }
      return [...dirs(dir)];
    },
    /** The submodules met so far, by a listing or on a path asked for, sorted. */
    submodules: () => [...submodules].sort(compare),
    listFiles: (dir) => (found(dir, true) ? listTreeFiles(root, sha, dir, options).sort(compare) : []),
    listLinks: (dir) => (found(dir, true) ? [...links(dir)] : []),
  };
}

/** A git tree entry's mode for a regular file (plain or executable). */
const REGULAR = new Set(["100644", "100755"]);

/**
 * A reader over one commit's git tree, as a listing of each directory, so the same pure adapters
 * read a commit through the API (the protected verifier, src/verify-graph.mjs) exactly as
 * `commitReader` reads it through git. `tree` has two functions:
 * - `entries(dir)`: the entries directly in `dir`, each `{ name, type, mode, sha, size }` as git
 *   records them (`type` "blob", "tree" or "commit", `size` for a blob). It is called only for the
 *   root and for a directory its parent lists as a tree.
 * - `text(path, entry)`: the text of the blob `entry` at `path`.
 * Either may throw; the reader passes the error on, so a file or directory that couldn't be
 * fetched is never read as absent.
 *
 * It answers as `commitReader` does: a path through a symbolic link throws, a path through a
 * regular file or a missing directory is absent, a submodule is neither a file nor a directory.
 * Reading a path that isn't a regular file (a directory or a submodule) throws, and so does a file
 * larger than `maxBytes`, before its text is asked for. `maxBytes` is the limit of the reader the
 * planner reads that commit with: `MAX_MANIFEST_BYTES` (the default) for the head, which the
 * actions read from its commit with that limit (the CLI from the checkout), and `GIT_READ_BYTES`
 * (src/github.mjs) for the base, which `commitReader` reads through git.
 */
export function treeReader(tree, { maxBytes = MAX_MANIFEST_BYTES } = {}) {
  const names = (dir, keep) =>
    tree
      .entries(dir)
      .filter(keep)
      .map((entry) => entry.name)
      .sort(compare);
  const links = (dir) => names(dir, (entry) => entry.mode === "120000");
  const dirs = (dir) => names(dir, (entry) => entry.type === "tree");
  const found = (path, isDir) => walkPath(requirePlain(path), links, dirs, isDir);
  return {
    read(path) {
      if (!found(path, false)) {
        return null;
      }
      if (path === "") {
        throw new Error("the root isn't a regular file");
      }
      const at = path.lastIndexOf("/");
      const name = path.slice(at + 1);
      const entry = tree.entries(at < 0 ? "" : path.slice(0, at)).find((item) => item.name === name);
      if (!entry) {
        return null;
      }
      if (entry.type !== "blob" || !REGULAR.has(entry.mode)) {
        throw new Error(`${path} isn't a regular file`);
      }
      if (!(Number.isSafeInteger(entry.size) && entry.size <= maxBytes)) {
        throw new Error(`${path} is larger than ${maxBytes} bytes`);
      }
      return tree.text(path, entry);
    },
    listDirs: (dir) => (found(dir, true) ? dirs(dir) : []),
    listFiles: (dir) =>
      found(dir, true) ? names(dir, (entry) => entry.type === "blob" && REGULAR.has(entry.mode)) : [],
    listLinks: (dir) => (found(dir, true) ? links(dir) : []),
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
  // A `SYMLINK` path stands for a link, to a file or a directory: nothing below it is read.
  const linksIn = (dir) => {
    const prefix = dir ? `${dir}/` : "";
    return entries
      .filter(
        ([path, value]) => value === SYMLINK && path.startsWith(prefix) && !path.slice(prefix.length).includes("/")
      )
      .map(([path]) => path.slice(prefix.length));
  };
  const checked = (path) => {
    walkPath(requirePlain(path), linksIn);
    return path;
  };
  const list = (dir, keep) => {
    checked(dir);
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
      checked(path);
      if (!Object.hasOwn(files, path)) {
        return null;
      }
      const value = files[path];
      if (value instanceof Error) {
        throw value;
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
