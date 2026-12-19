/**
 * The repository's JavaScript workspaces and their dependency graph, read from `package.json`
 * files in a checkout or at a commit. A workspace is a directory matched by one of the configured `workspaces` globs (for
 * example `apps/*` or `packages/*`) that holds a `package.json` with a `name`. Its dependencies
 * on other workspaces are any `dependencies`, `devDependencies`, `peerDependencies` or
 * `optionalDependencies` entry naming another workspace, whatever the version protocol
 * (`workspace:*`, `*`, a version), so pnpm, npm, Yarn and Bun workspaces all work.
 *
 * Only single-level globs are expanded (`apps/*`, `tools/cli`); that covers every common layout
 * and keeps the scan bounded. Patterns may nest (`apps/*` and `apps/web/packages/*`): a file then
 * belongs to the workspace with the longest directory prefix.
 */

import { checkoutReader } from "./adapters/reader.mjs";
import { listTreeDirs, readBlobAtCommit } from "./github.mjs";

/**
 * Every workspace the `patterns` find, with its directory and the workspaces it depends on.
 * `listDirs(parent)` lists the subdirectories of `parent` ("" is the root) and `readManifest(dir)`
 * returns `<dir>/package.json`'s text or null, so the same scan reads a checkout or a commit.
 */
export function scanWorkspaces(patterns, { listDirs, readManifest }) {
  const found = [];
  for (const pattern of patterns ?? []) {
    for (const dir of expand(pattern, listDirs)) {
      const text = readManifest(dir);
      if (text === null) {
        continue;
      }
      const manifest = JSON.parse(text);
      if (typeof manifest.name !== "string" || manifest.name === "") {
        continue;
      }
      const deps = Object.keys({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      });
      found.push({ name: manifest.name, dir, deps });
    }
  }
  const names = new Set(found.map((ws) => ws.name));
  return found.map((ws) => ({ ...ws, deps: ws.deps.filter((dep) => names.has(dep)) }));
}

function expand(pattern, listDirs) {
  const clean = pattern.replace(/\/+$/, "");
  if (!clean.includes("*")) {
    return [clean];
  }
  const parts = clean.split("/");
  const star = parts.findIndex((part) => part.includes("*"));
  if (star !== parts.length - 1 || parts[star] !== "*") {
    throw new Error(`ci-kit workspaces: "${pattern}" is not supported; use a directory or "<dir>/*"`);
  }
  const parent = parts.slice(0, -1).join("/");
  return listDirs(parent)
    .map((name) => (parent ? `${parent}/${name}` : name))
    .sort();
}

/**
 * The workspaces of the checkout at `root`, read as the component reader reads it: a symbolic link
 * on a manifest's path, a manifest that isn't a regular file or one larger than
 * `MAX_MANIFEST_BYTES` throws, so a pull request can't have a file outside the checkout read
 * into the graph (or the plan's errors), nor make the plan read without end. A linked directory
 * under `<dir>/*` isn't listed, as git lists none.
 */
export function readWorkspaces(root, patterns) {
  return workspacesOf(checkoutReader(root), patterns);
}

/**
 * The workspaces `patterns` find through `reader` (src/adapters/reader.mjs), which answers for a
 * link, a file that isn't regular or one over its limit: `readWorkspaces` with the checkout's
 * reader, and the actions' head with a `commitReader` of the checkout's HEAD commit.
 */
export function workspacesOf(reader, patterns) {
  // `./apps/*` and `.` name the same directories as `apps/*` and the root.
  const plain = (dir) => dir.replace(/^(\.\/)+/, "").replace(/^\.$/, "");
  return scanWorkspaces(patterns, {
    listDirs: (parent) => reader.listDirs(plain(parent)),
    readManifest: (dir) => reader.read(plain(dir) ? `${plain(dir)}/package.json` : "package.json"),
  });
}

/**
 * The workspaces of commit `sha`, read from git: on a pull request, the base's graph. Throws
 * when the clone doesn't hold the commit or a manifest can't be read. With `isolated`, every git
 * read runs in `isolatedGitEnv()` (src/github.mjs).
 */
export function readWorkspacesAtCommit(root, sha, patterns, { isolated = false } = {}) {
  return scanWorkspaces(patterns, {
    listDirs: (parent) => listTreeDirs(root, sha, parent, { isolated }),
    readManifest: (dir) => readBlobAtCommit(root, sha, `${dir}/package.json`, { isolated }),
  });
}

/**
 * One graph from several (a pull request's base and its checkout). A workspace in either is kept,
 * under each name it has, with the dependencies (and `inputs`) it has in each, and remembers which
 * graphs it came from (`graphs`, their indexes). Planning with the union means a pull request can't shrink its own
 * impact by renaming a workspace, dropping a dependency or removing a manifest: whatever either
 * graph says is affected, is. Components from an ecosystem adapter (src/adapters/) carry an
 * `ecosystem`, which is part of their identity.
 */
export function mergeWorkspaces(...graphs) {
  const seen = new Map();
  graphs.forEach((graph, index) => {
    for (const ws of graph) {
      const key = `${ws.ecosystem ?? ""}\0${ws.name}\0${ws.dir}`;
      const known = seen.get(key);
      seen.set(
        key,
        known
          ? {
              ...known,
              deps: [...new Set([...known.deps, ...ws.deps])].sort(),
              ...(known.inputs || ws.inputs
                ? { inputs: [...new Set([...(known.inputs ?? []), ...(ws.inputs ?? [])])].sort() }
                : {}),
              graphs: [...known.graphs, index],
            }
          : { ...ws, graphs: [index] }
      );
    }
  });
  return [...seen.values()];
}

/**
 * The workspaces that own `path`. In each graph that's the workspace with the longest directory
 * prefix of `path`; a merged graph (`mergeWorkspaces`) gives the owners in every graph it came
 * from. So a workspace one graph nests inside another can't take a file away from the workspace
 * the other graph places it in. Ecosystems are apart: a Go module nested in a Python project
 * doesn't take the project's files away either. A component at the repository root (dir "") owns
 * no file: it would place every file, and a file nothing else places must still run every job.
 */
export function ownersOf(workspaces, path) {
  const longest = new Map();
  for (const ws of workspaces) {
    if (!path.startsWith(`${ws.dir}/`)) {
      continue;
    }
    for (const graph of ws.graphs ?? [0]) {
      const group = `${graph}\0${ws.ecosystem ?? ""}`;
      const best = longest.get(group);
      if (!best || ws.dir.length > best.length) {
        longest.set(group, { length: ws.dir.length, owners: [ws] });
      } else if (ws.dir.length === best.length) {
        best.owners.push(ws);
      }
    }
  }
  const owners = new Set([...longest.values()].flatMap((best) => best.owners));
  return workspaces.filter((ws) => owners.has(ws));
}

/** `names` and every workspace depending on one of them, directly or transitively. */
export function withDependents(workspaces, names) {
  const affected = new Set(names);
  let grew = true;
  while (grew) {
    grew = false;
    for (const ws of workspaces) {
      if (!affected.has(ws.name) && ws.deps.some((dep) => affected.has(dep))) {
        affected.add(ws.name);
        grew = true;
      }
    }
  }
  return affected;
}
