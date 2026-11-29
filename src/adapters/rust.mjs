/**
 * The `rust` adapter: Cargo packages, workspaces and path dependencies.
 *
 * Components are the root package, the members of the root's `[workspace]` (`members`, with
 * `exclude` taking directories out of the globbed members), the config's `include` patterns, and
 * every package a component reaches through a local path: a `path` dependency, a
 * `[workspace.dependencies]` path that a member inherits (`{ workspace = true }`), and a
 * `[patch.<source>]` or `[replace]` path, transitively. A component's name is its `[package] name`.
 *
 * A component depends on another when a dependency (`[dependencies]`, `[dev-dependencies]`,
 * `[build-dependencies]`, and the same under `[target.<cfg>]`) names it, by its key or its
 * `package` rename, or points at its directory, directly or through the workspace or a patch.
 * Names match without regard to case or to `-` and `_`, as crates.io compares them. A dependency
 * on a name a component has counts even when Cargo would fetch it from a registry: counting it can
 * only add impact.
 *
 * `Cargo.toml` is read with the minimal TOML reader in src/discover.mjs. A key the adapter needs
 * that it can't read, a line that isn't TOML, a package name that isn't one, a path that leads to
 * no `Cargo.toml`, or a nested `[workspace]` (whose members ci-kit doesn't read) makes the manifest
 * unknown.
 */

import { readToml } from "../discover.mjs";
import { ADAPTER_VERSION, dedupeEdges, expandSources, isPlainDir, joinPath, resolveRel } from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const CRATE = "[A-Za-z0-9_-]+";
const TABLES = "(?:dependencies|dev-dependencies|dev_dependencies|build-dependencies|build_dependencies)";
/** A dependency entry: `[target.<cfg>.]<table>.<name>[.<field>]`. */
const DEPENDENCY = new RegExp(`^(?:target\\..+\\.)?${TABLES}\\.(${CRATE})(?:\\.(${CRATE}))?$`);
const WORKSPACE_DEPENDENCY = new RegExp(`^workspace\\.dependencies\\.(${CRATE})(?:\\.(${CRATE}))?$`);
const PATCH_PATH = new RegExp(`^patch\\..+\\.(${CRATE})\\.path$`);
/** A `[replace]` path: `replace.<package ID spec>.path`, the spec possibly holding dots. */
const REPLACE_PATH = /^replace\.(.+)\.path$/;
/** A spec's name: `name`, `name@version` or `name:version`. */
const SPEC_NAME = new RegExp(`^(${CRATE})(?:[@:][^#/@:]+)?$`);
/** A source fragment's name (`<url>#name@version`); a bare version names no crate it can read. */
const FRAGMENT_NAME = new RegExp(`^(?:(${CRATE})[@:][^#/@:]+|([A-Za-z_][A-Za-z0-9_-]*))$`);
const WORKSPACE_HEADER = /^\s*\[\s*workspace\s*\]\s*(?:#.*)?$/m;
const PACKAGE_HEADER = /^\s*\[\s*package\s*\]\s*(?:#.*)?$/m;

/**
 * The crate a `[replace]` package ID spec names, or null when ci-kit can't tell: a source URL
 * without a `#name` fragment, or a fragment that is only a version.
 */
function replacedCrate(spec) {
  const hash = spec.lastIndexOf("#");
  if (hash === -1) {
    return spec.match(SPEC_NAME)?.[1] ?? null;
  }
  const fragment = spec.slice(hash + 1).match(FRAGMENT_NAME);
  return fragment ? (fragment[1] ?? fragment[2]) : null;
}

/** How names compare: crates.io treats case, `-` and `_` as the same. */
export const crateKey = (name) => name.toLowerCase().replace(/-/g, "_");

/** Whether the TOML reader not reading `key` matters to the adapter. */
const needed = (key) =>
  key === "package.name" ||
  /^(?:workspace\.(?:members|exclude|dependencies)|patch|replace)(?:\.|$)/.test(key) ||
  DEPENDENCY.test(key) ||
  new RegExp(`(?:^|\\.)${TABLES}(?:\\.|$)`).test(key);

/**
 * `<dir>/Cargo.toml` as `{ absent }`, `{ unknown: reason }` or `{ crate }`: its name (or null), the
 * dependencies (`{ names, path, inherit }`), whether it declares a workspace, the workspace's
 * members, exclusions and dependencies, and its patch and replace paths.
 */
function readCrate(reader, dir) {
  const got = tryRead(reader, joinPath(dir, "Cargo.toml"));
  if (got.absent) {
    return { absent: true };
  }
  if (got.error) {
    return { unknown: got.error };
  }
  const { values, unsupported, malformed, tables } = readToml(got.text, { inlineTables: true });
  if (malformed) {
    return { unknown: "not TOML ci-kit can read" };
  }
  const unread = [...unsupported].filter(needed).sort();
  if (unread.length > 0) {
    return { unknown: `${unread[0]} isn't a value ci-kit can read` };
  }
  const name = values.get("package.name");
  if (name !== undefined && (typeof name !== "string" || !NAME.test(name))) {
    return { unknown: "the package name isn't a valid crate name" };
  }
  const resolve = (key, value, from) => {
    if (typeof value !== "string") {
      return { bad: `${key} isn't a string` };
    }
    const target = resolveRel(from, value);
    return target === null ? {} : { dir: target };
  };
  const dependencies = new Map();
  const workspaceDependencies = new Map();
  const patches = [];
  const entry = (map, id) => {
    if (!map.has(id)) {
      map.set(id, { names: new Set(), path: null, inherit: false });
    }
    return map.get(id);
  };
  for (const [key, value] of values) {
    const dependency = key.match(DEPENDENCY);
    const inherited = dependency ? null : key.match(WORKSPACE_DEPENDENCY);
    const match = dependency ?? inherited;
    if (match) {
      const table = dependency ? dependencies : workspaceDependencies;
      const [, crate, field] = match;
      // One entry per table and dependency: `dependencies.x` and `dependencies.x.path` are one.
      const item = entry(table, field === undefined ? key : key.slice(0, key.lastIndexOf(".")));
      item.names.add(crateKey(crate));
      if (field === "path") {
        const target = resolve(key, value, dir);
        if (target.bad) {
          return { unknown: target.bad };
        }
        item.path = target.dir ?? null;
      } else if (field === "package") {
        if (typeof value !== "string" || !NAME.test(value)) {
          return { unknown: `${key} isn't a crate name` };
        }
        item.names.add(crateKey(value));
      } else if (field === "workspace") {
        item.inherit = value === true;
      }
      continue;
    }
    const patch = key.match(PATCH_PATH);
    const replace = patch ? null : key.match(REPLACE_PATH);
    if (patch || replace) {
      const crate = patch ? patch[1] : replacedCrate(replace[1]);
      if (crate === null) {
        // Its path would go undiscovered, and dependents of the crate unlinked.
        return { unknown: "a [replace] key isn't a package ID ci-kit can read" };
      }
      const target = resolve(key, value, dir);
      if (target.bad) {
        return { unknown: target.bad };
      }
      if (target.dir !== undefined) {
        patches.push({ name: crateKey(crate), dir: target.dir });
      }
    }
  }
  const lists = {};
  for (const key of ["workspace.members", "workspace.exclude"]) {
    const list = values.get(key);
    // A table (`[workspace.members]`, `[[workspace.members]]`, `members = {}`, `members.x = ...`)
    // reads as no value: without this it would list no members.
    // The reader marks an array of tables `[[name]]`, also inside a longer key.
    const under = (other) => {
      const bare = other.replace(/^\[\[(.*?)\]\]/, "$1");
      return bare === key || bare.startsWith(`${key}.`);
    };
    const table = [...tables].some(under) || [...values.keys()].some((other) => other !== key && under(other));
    if (table || (list !== undefined && !Array.isArray(list))) {
      return { unknown: `${key} isn't a list of strings` };
    }
    lists[key] = list ?? [];
  }
  const keys = [...values.keys()];
  return {
    crate: {
      name: name ?? null,
      // A [package] table, even one without a name: only a virtual workspace may have none.
      package: PACKAGE_HEADER.test(got.text) || keys.some((key) => key.startsWith("package.")),
      dependencies: [...dependencies.values()],
      workspace: WORKSPACE_HEADER.test(got.text) || keys.some((key) => key.startsWith("workspace.")),
      members: lists["workspace.members"],
      exclude: lists["workspace.exclude"],
      workspaceDependencies: [...workspaceDependencies.values()],
      patches,
    },
  };
}

/** Every directory a crate's manifest points at: its paths, and at the root the workspace's. */
function pathsOf(crate) {
  return [
    ...crate.dependencies.map((item) => item.path),
    ...crate.workspaceDependencies.map((item) => item.path),
    ...crate.patches.map((item) => item.dir),
  ].filter((dir) => dir !== null);
}

function detect(reader) {
  const evidence = ["Cargo.toml", "Cargo.lock"].filter((file) => !tryRead(reader, file).absent);
  const detected = evidence.includes("Cargo.toml");
  return { detected, tools: detected ? ["cargo"] : [], evidence: detected ? evidence : [] };
}

function components(reader, { include = [] } = {}) {
  const unknown = [];
  const found = [];
  const root = readCrate(reader, "");
  const included = expandSources(reader, [["the config's include", include]]);
  let members = { literal: [], globbed: [], unknown: [] };
  let excluded = [];
  if (root.unknown) {
    unknown.push({ dir: "", manifest: "Cargo.toml", reason: root.unknown });
  } else if (root.crate?.workspace) {
    members = expandSources(reader, [["Cargo.toml", root.crate.members]]);
    excluded = root.crate.exclude.map((path) => resolveRel("", path)).filter((dir) => dir !== null);
  }
  unknown.push(...included.unknown, ...members.unknown);
  const isExcluded = (dir) => excluded.some((path) => path === "" || dir === path || dir.startsWith(`${path}/`));

  // Breadth first from the root and the members: `required` directories must hold a package.
  const queue = [];
  const queued = new Set();
  // A directory a glob lists first may be required later (a path or replace points at it).
  const required = new Set();
  const absent = [];
  const enqueue = (dir, isRequired) => {
    if (isRequired) {
      required.add(dir);
    }
    if (!queued.has(dir)) {
      queued.add(dir);
      queue.push(dir);
    }
  };
  enqueue("", false);
  [...included.literal, ...members.literal].forEach((dir) => enqueue(dir, true));
  // `exclude` takes directories out of the workspace's globbed members, not out of the config's
  // include, which adds directories the manifests don't list.
  [...included.globbed, ...members.globbed.filter((dir) => !isExcluded(dir))].forEach((dir) => enqueue(dir, false));
  for (let at = 0; at < queue.length; at++) {
    const dir = queue[at];
    const manifest = joinPath(dir, "Cargo.toml");
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    const got = dir === "" ? root : readCrate(reader, dir);
    if (got.absent) {
      absent.push(dir);
      continue;
    }
    if (got.unknown) {
      if (dir !== "") {
        unknown.push({ dir, manifest, reason: got.unknown });
      }
      continue;
    }
    if (dir !== "" && got.crate.workspace) {
      unknown.push({ dir, manifest, reason: "a nested [workspace], whose members ci-kit doesn't read" });
      continue;
    }
    if (got.crate.name !== null) {
      found.push({ name: got.crate.name, dir, manifest });
    } else if (dir !== "" || got.crate.package) {
      unknown.push({ dir, manifest, reason: "no [package] name" });
      continue;
    }
    pathsOf(got.crate).forEach((path) => enqueue(path, true));
  }
  for (const dir of absent.filter((item) => required.has(item))) {
    unknown.push({
      dir,
      manifest: joinPath(dir, "Cargo.toml"),
      reason: "no Cargo.toml where a member or path dependency points",
    });
  }
  return { components: found.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0)), unknown };
}

function dependencies(reader, found) {
  const byName = new Map();
  const byDir = new Set(found.map((component) => component.dir));
  for (const component of found) {
    const key = crateKey(component.name);
    byName.set(key, [...(byName.get(key) ?? []), component.dir]);
  }
  const root = readCrate(reader, "").crate;
  const inheritable = new Map();
  for (const item of root?.workspaceDependencies ?? []) {
    for (const name of item.names) {
      inheritable.set(name, item);
    }
  }
  const patched = new Map();
  for (const patch of root?.patches ?? []) {
    patched.set(patch.name, [...(patched.get(patch.name) ?? []), patch.dir]);
  }
  const edges = [];
  for (const component of found) {
    const { crate } = readCrate(reader, component.dir);
    const targets = [];
    for (const item of crate.dependencies) {
      const names = new Set(item.names);
      const dirs = [item.path];
      if (item.inherit) {
        for (const name of item.names) {
          const declared = inheritable.get(name);
          declared?.names.forEach((alias) => names.add(alias));
          dirs.push(declared?.path ?? null);
        }
      }
      for (const name of names) {
        targets.push(...(byName.get(name) ?? []), ...(patched.get(name) ?? []));
      }
      targets.push(...dirs.filter((dir) => dir !== null));
    }
    for (const to of targets) {
      if (to !== component.dir && byDir.has(to)) {
        edges.push({ from: component.dir, to });
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown: [] };
}

function commands(reader, found) {
  const out = {};
  for (const component of found) {
    const manifest = `--manifest-path ${component.manifest}`;
    out[component.dir] = {
      build: `cargo build ${manifest}`,
      lint: `cargo clippy ${manifest}`,
      test: `cargo test ${manifest}`,
    };
  }
  return out;
}

export const rustAdapter = Object.freeze({
  id: "rust",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["Cargo.toml"],
    tools: ["cargo"],
    members: ["[workspace] members and exclude", "path dependencies", "[patch] and [replace] paths", "config include"],
    dependencies: ["dependencies", "dev-dependencies", "build-dependencies", "target dependencies", "workspace = true"],
    commands: ["build", "lint", "test"],
  }),
  detect,
  components,
  dependencies,
  commands,
});
