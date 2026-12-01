/**
 * A git repository served as GitHub's git database API (`GET /git/trees/{sha}`, with and without
 * `recursive=1`, and `GET /git/blobs/{sha}`), in the shapes GitHub returns. The protected
 * verifier reads a commit's component graph that way (src/verify-graph.mjs); the planner reads the
 * same commit with `commitReader`, so a test can compare the two on one set of objects.
 *
 * Commits are built without a checkout: blobs are written as loose objects, then update-index
 * into a private index, write-tree and commit-tree. A symbolic link or a submodule is the same
 * tree entry on every platform, and no file system or line-ending setting changes a byte. Objects
 * never change, so what the fake API reads of one is read once and kept.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

/** In `commit`'s files, a symbolic link to `target`. */
export const link = (target) => ({ link: target });
/** In `commit`'s files, a submodule at commit `sha`. */
export const submodule = (sha = "5".repeat(40)) => ({ submodule: sha });

const ENV = {
  GIT_AUTHOR_NAME: "ci-kit test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "ci-kit test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
};

/** Every file below `dir`, as `{ path: text }` with posix paths. */
export function filesOf(dir, prefix = "") {
  const files = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(files, filesOf(join(dir, entry.name), path));
    } else if (entry.isFile()) {
      files[path] = readFileSync(join(dir, entry.name), "utf8");
    }
  }
  return files;
}

/**
 * A new repository. `commit(files, parent?)` writes a commit whose tree holds exactly `files`
 * (`{ path: text | link(target) | submodule(sha) }`) and returns its SHA. `api(options)` serves
 * the repository's objects as `verifierApi`'s `tree`, `treeAt` and `blob` do; `routes(aliases)`
 * serves them as `fakeGitHub` routes, with `aliases` mapping a fake commit SHA to a real one.
 * `cleanup()` removes it. `objectFormat` is the repository's hash: `sha1` (the default) or
 * `sha256`.
 */
export function gitStore({ objectFormat = "sha1" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-git-api-"));
  const index = join(root, ".git", "ci-kit-test-index");
  const git = (args, { input, buffer = false, env = {} } = {}) =>
    // core.protectNTFS is on by default in Git for Windows and drops a path with a control
    // character (a newline) from the index; the fixtures build trees as on any other platform.
    execFileSync(
      "git",
      ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-c", "core.protectNTFS=false", ...args],
      {
        cwd: root,
        input,
        env: { ...process.env, ...ENV, ...env },
        encoding: buffer ? "buffer" : "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }
    );
  git(["init", "-q", `--object-format=${objectFormat}`]);

  /** Writes `text` as a loose blob, as `git hash-object -w --no-filters` does, and returns its id. */
  const writeBlob = (text) => {
    const bytes = Buffer.from(text, "utf8");
    const object = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]);
    const sha = createHash(objectFormat).update(object).digest("hex");
    const dir = join(root, ".git", "objects", sha.slice(0, 2));
    if (!existsSync(join(dir, sha.slice(2)))) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, sha.slice(2)), deflateSync(object));
    }
    return sha;
  };

  const commit = (files, parent = "") => {
    const lines = [];
    for (const [path, value] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (typeof value === "string" || value?.link !== undefined) {
        const sha = writeBlob(typeof value === "string" ? value : value.link);
        lines.push(`${typeof value === "string" ? "100644" : "120000"} ${sha}\t${path}`);
      } else {
        lines.push(`160000 ${value.submodule}\t${path}`);
      }
    }
    rmSync(index, { force: true });
    // NUL-terminated records (-z), so a path may hold a newline, as a git path can.
    git(["update-index", "-z", "--add", "--index-info"], {
      input: lines.map((line) => `${line}\0`).join(""),
      env: { GIT_INDEX_FILE: index },
    });
    const tree = git(["write-tree"], { env: { GIT_INDEX_FILE: index } }).trim();
    return git(["commit-tree", tree, "-m", "test", ...(parent ? ["-p", parent] : [])]).trim();
  };

  /** Reads once and keeps what `read(key)` returns: git objects never change. */
  const kept = (read) => {
    const cache = new Map();
    return (key) => {
      if (!cache.has(key)) {
        cache.set(key, read(key));
      }
      return cache.get(key);
    };
  };
  /** Each object's type, "missing" for one the repository doesn't have. */
  const types = new Map();
  const typeOf = (...shas) => {
    const unknown = shas.filter((sha) => !types.has(sha));
    if (unknown.length > 0) {
      const lines = git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${unknown.join("\n")}\n` })
        .split("\n")
        .filter(Boolean);
      unknown.forEach((sha, at) =>
        types.set(sha, lines[at].endsWith(" missing") ? "missing" : lines[at].split(" ")[1])
      );
    }
    return shas.map((sha) => types.get(sha));
  };
  const listTree = kept((key) => {
    const [sha, recursive] = key.split(" ");
    return git(["ls-tree", "-l", "-z", ...(recursive === "r" ? ["-r", "-t"] : []), sha])
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [, mode, type, object, size, path] = line.match(/^(\d+) (\w+) ([0-9a-f]+) +(\S+)\t(.*)$/s);
        return { path, mode, type, sha: object, ...(type === "blob" ? { size: Number(size) } : {}) };
      });
  });
  const treeSha = kept((sha) => git(["rev-parse", `${sha}^{tree}`]).trim());
  const blobBytes = kept((sha) => git(["cat-file", "blob", sha], { buffer: true }));
  const notFound = () => Object.assign(new Error("HTTP 404 for /repos/o/r/git/…"), { status: 404 });
  const exists = (sha) => typeOf(sha)[0] !== "missing";

  /**
   * The answers. `truncate` makes every recursive listing truncated (GitHub's answer for a large
   * tree), `edit(kind, sha, answer)` may replace an answer, and `count` counts the requests.
   */
  const answers = ({ truncate = false, edit = (kind, sha, answer) => answer } = {}) => {
    const count = { tree: 0, treeAt: 0, blob: 0 };
    const tree = (sha, recursive) => {
      if (!exists(sha)) {
        throw notFound();
      }
      const top = typeOf(sha)[0] === "commit" ? treeSha(sha) : sha;
      const entries = listTree(`${top} ${recursive ? "r" : "-"}`).map((entry) => ({ ...entry }));
      const truncated = recursive && truncate;
      return { sha: top, tree: truncated ? entries.slice(0, 1) : entries, truncated };
    };
    return {
      count,
      tree: async (sha) => (count.tree++, edit("tree", sha, tree(sha, true))),
      treeAt: async (sha) => (count.treeAt++, edit("treeAt", sha, tree(sha, false))),
      blob: async (sha) => {
        count.blob++;
        if (!exists(sha)) {
          throw notFound();
        }
        const bytes = blobBytes(sha);
        const content = bytes.toString("base64").replace(/(.{60})/g, "$1\n");
        return edit("blob", sha, { sha, size: bytes.length, encoding: "base64", content });
      },
    };
  };

  return {
    root,
    git,
    commit,
    api: (options) => answers(options),
    /** fakeGitHub routes for every object of `commits` (real SHAs), and each alias to its commit. */
    routes(aliases, commits, options) {
      const served = answers(options);
      const routes = {};
      const objects = git(["rev-list", "--objects", "--no-object-names", ...commits])
        .split("\n")
        .filter(Boolean);
      const add = (sha, real) => {
        routes[`/repos/o/r/git/trees/${sha}`] = (path) =>
          path.includes("recursive=1") ? served.tree(real) : served.treeAt(real);
      };
      const kinds = typeOf(...objects);
      for (const [at, sha] of objects.entries()) {
        if (kinds[at] === "blob") {
          routes[`/repos/o/r/git/blobs/${sha}`] = () => served.blob(sha);
        } else {
          add(sha, sha);
        }
      }
      for (const [fake, real] of Object.entries(aliases)) {
        add(fake, real);
      }
      return { routes, count: served.count };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
