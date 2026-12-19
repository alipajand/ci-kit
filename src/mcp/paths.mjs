/**
 * Paths an MCP client names (R17, #30). Every path a tool takes is repository-relative, inside the
 * root the server was started with (`--root`, resolved once with realpath). A path is refused when
 * it isn't plain (empty, absolute, a drive letter, a backslash, a colon, a control character, an
 * empty, `.` or `..` segment, or longer than 4096 characters), and when any part of it below the
 * root is a symbolic link, a junction or another link Node.js reports, wherever it points. A path
 * that exists must also have exactly the real path the root and its segments make, so a reparse
 * point Node.js doesn't report as a link can't lead outside the root either. A mount point is its
 * own real path, so this check doesn't see one, and a hard link to a file outside the root is a
 * regular file here: the root must be a trusted checkout. A name in another Unicode normalization
 * than the one on disk is refused, which fails closed.
 *
 * It checks names, so it binds nothing: the command that then reads the file opens it by path, and
 * a directory replaced between this check and that read isn't caught (docs/CLI.md, "Reader-side
 * risks"). The server needs a trusted checkout, as the commands do.
 */

import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { printable } from "../cli.mjs";

/** The longest path a tool takes. */
export const MAX_PATH_LENGTH = 4096;

// Not in a segment: controls, a backslash (a Windows separator), a colon (a drive or an NTFS
// stream) and the slash that separates segments.
const UNSAFE = /[\u0000-\u001f\u007f\\:]/;

/** An error for a path the server refuses: `code` EUNSAFE (not plain, or through a link) or ENOENT. */
export class PathError extends Error {
  constructor(message, code = "EUNSAFE") {
    super(message);
    this.code = code;
  }
}

/** Whether two real paths are the same; Windows and macOS file systems ignore case by default. */
const samePath = (a, b, platform = process.platform) =>
  platform === "win32" || platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * The segments of `value`, a plain repository-relative path; `[]` for `.` when `allowRoot`.
 * Throws a PathError that doesn't echo `value` when it isn't one.
 */
export function plainSegments(value, { allowRoot = false } = {}) {
  if (typeof value !== "string" || value === "" || value.length > MAX_PATH_LENGTH || UNSAFE.test(value)) {
    throw new PathError("the path must be a plain repository-relative path (no control character, backslash or colon)");
  }
  if (value === ".") {
    if (allowRoot) return [];
    throw new PathError("the path must name a file below the root, not the root itself");
  }
  if (value.startsWith("/")) throw new PathError("the path must be repository-relative, not absolute");
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new PathError("the path must not have an empty, `.` or `..` segment");
  }
  return segments;
}

/**
 * The real path of `root`, for `resolveInRoot`: resolved at start, so a link in `--root` or above it
 * is followed then. The commands open that path again, so the server checks before each tool call
 * that it still resolves to itself (server.mjs). Throws when it isn't a directory.
 */
export function realRoot(root) {
  const real = realpathSync.native(root);
  if (!lstatSync(real).isDirectory()) throw new PathError("the root isn't a directory", "ENOTDIR");
  return real;
}

/**
 * `value` resolved below `root` (a real path, from `realRoot`): `{ path, absolute, exists }`, where
 * `path` is the repository-relative path ("" for the root, with `allowRoot`). `kind: "file"` needs
 * an existing regular file; `kind: "file-or-absent"` a regular file or nothing there; `kind: "any"`
 * takes a path that isn't there yet (its existing part is still checked). Throws a PathError
 * otherwise.
 */
export function resolveInRoot(root, value, { kind = "file", allowRoot = false, platform = process.platform } = {}) {
  const segments = plainSegments(value, { allowRoot });
  const path = segments.join("/");
  const shown = printable(path).slice(0, 200);
  let at = root;
  let exists = true;
  let stat = null;
  for (const segment of segments) {
    at = join(at, segment);
    try {
      stat = lstatSync(at);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        throw new PathError(`${shown} can't be read (${error.code ?? "error"})`, "EIO");
      }
      exists = false;
      break;
    }
    if (stat.isSymbolicLink()) {
      throw new PathError(`${shown} is or goes through a symbolic link; the server reads through none`);
    }
  }
  const absolute = join(root, ...segments);
  if (exists) {
    let real;
    try {
      real = realpathSync.native(absolute);
    } catch (error) {
      throw new PathError(`${shown} can't be resolved (${error.code ?? "error"})`, "EIO");
    }
    if (!samePath(real, absolute, platform)) {
      throw new PathError(
        `${shown} doesn't resolve to itself below the root (a reparse or mount point, or another spelling of the name); the server reads through none`
      );
    }
  }
  if (kind === "file") {
    if (!exists) throw new PathError(`${shown} doesn't exist below the root`, "ENOENT");
    if (!stat?.isFile()) throw new PathError(`${shown} isn't a regular file`, "EISDIR");
  }
  // A file a command reads when it's there (a config): a named pipe or a directory is refused, so
  // nothing waits on a pipe and blocks the server (#136 review).
  if (kind === "file-or-absent" && exists && !stat?.isFile()) {
    throw new PathError(`${shown} isn't a regular file`, "EISDIR");
  }
  return { path, absolute, exists };
}
