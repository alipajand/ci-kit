/**
 * The `python` adapter: `pyproject.toml` projects, uv workspaces and Poetry path dependencies.
 *
 * Components are the root project, the members of the root's `[tool.uv.workspace]` (`members`
 * minus `exclude`), the config's `include` patterns, and every project a component reaches
 * through a local path dependency (Poetry `{ path = "..." }`, uv `[tool.uv.sources]`
 * `{ path = "..." }`), transitively. A component's name is its `[project] name` or
 * `[tool.poetry] name`, normalized as PEP 503 does (`My_Lib` is `my-lib`).
 *
 * A component depends on another when a dependency names it (PEP 508 strings in
 * `[project] dependencies`, `optional-dependencies`, `[dependency-groups]`,
 * `[tool.uv] dev-dependencies` and `[build-system] requires`; the keys of Poetry's dependency
 * tables), or a path dependency points at its directory.
 *
 * `pyproject.toml` is read with the minimal TOML reader in src/discover.mjs. A key the adapter
 * needs that it can't read (an array of tables for a dependency, a multi-line inline table), or a
 * line that isn't TOML, makes the manifest unknown.
 */

import { readToml } from "../discover.mjs";
import {
  ADAPTER_VERSION,
  dedupeEdges,
  expandSources,
  isPlainDir,
  joinPath,
  resolveRel,
  sortedUnique,
} from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const REQUIREMENT = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/;
const ARCHIVE = /\.(?:whl|zip|tar\.gz|tgz|tar\.bz2)$/i;

/** PEP 503: lowercase, with runs of `-`, `_` and `.` as one `-`. */
export const normalizeName = (name) => name.toLowerCase().replace(/[-_.]+/g, "-");

/** Keys the adapter reads. One of these that the TOML reader can't read makes the file unknown. */
const NEEDED = [
  "project.name",
  "project.dependencies",
  "project.optional-dependencies",
  "dependency-groups",
  "build-system.requires",
  "tool.poetry.name",
  "tool.poetry.dependencies",
  "tool.poetry.dev-dependencies",
  "tool.poetry.group",
  "tool.uv.workspace",
  "tool.uv.sources",
  "tool.uv.dev-dependencies",
];
const needed = (key) => NEEDED.some((prefix) => key === prefix || key.startsWith(`${prefix}.`));

const REQUIREMENT_LISTS = [
  /^project\.dependencies$/,
  // An extra's or a group's name may hold dots (`"test.unit" = [...]`): the rest of the key is it.
  /^project\.optional-dependencies\..+$/,
  /^dependency-groups\..+$/,
  /^build-system\.requires$/,
  /^tool\.uv\.dev-dependencies$/,
];
/** A Poetry dependency table entry or a uv source: what follows is `<name>` or `<name>.<field>`. */
const DEPENDENCY_TABLE =
  /^(?:tool\.poetry\.(?:dependencies|dev-dependencies|group\.[^.]+\.dependencies)|tool\.uv\.sources)\.(.+)$/;

/**
 * `<dir>/pyproject.toml` as `{ absent }`, `{ unknown: reason }` or `{ project }`: its normalized
 * name (or null), the names it depends on, the directories its path dependencies point at, its
 * uv workspace patterns, and the tools it configures.
 */
function readProject(reader, dir) {
  const got = tryRead(reader, joinPath(dir, "pyproject.toml"));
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
  // An array of tables (`[[tool.poetry.dependencies.core]]`) comes back as `[[...]].key`.
  const arrays = [...values.keys(), ...unsupported, ...tables]
    .map((key) => key.match(/^\[\[([^\]]+)\]\]/)?.[1])
    .filter((key) => key !== undefined && needed(key))
    .sort();
  if (arrays.length > 0) {
    return { unknown: `${arrays[0]} is an array of tables, which ci-kit doesn't read` };
  }
  // A list key written as a table (`members = {}`, `[dependency-groups.dev]`) isn't a list.
  const LISTS = ["tool.uv.workspace.members", "tool.uv.workspace.exclude"];
  const tabled = [...tables]
    .filter((key) => LISTS.includes(key) || REQUIREMENT_LISTS.some((re) => re.test(key)))
    .sort();
  if (tabled.length > 0) {
    return { unknown: `${tabled[0]} is a table, not a list` };
  }
  const rawName = values.get("project.name") ?? values.get("tool.poetry.name");
  if (rawName !== undefined && (typeof rawName !== "string" || !NAME.test(rawName))) {
    return { unknown: "the project name isn't a valid name" };
  }
  const names = new Set();
  const paths = [];
  for (const [key, value] of values) {
    if (REQUIREMENT_LISTS.some((re) => re.test(key))) {
      if (!Array.isArray(value)) {
        return { unknown: `${key} isn't a list of requirements` };
      }
      for (const requirement of value) {
        const match = requirement.match(REQUIREMENT);
        if (match) {
          names.add(normalizeName(match[1]));
        }
      }
      continue;
    }
    const rest = key.match(DEPENDENCY_TABLE)?.[1];
    if (rest === undefined) {
      continue;
    }
    // A name may hold dots (`"zope.interface" = ...`), so `a.b` counts as `a.b` and as `a`.
    names.add(normalizeName(rest));
    if (rest.includes(".")) {
      names.add(normalizeName(rest.slice(0, rest.lastIndexOf("."))));
    }
    if (rest.endsWith(".path")) {
      if (typeof value !== "string") {
        return { unknown: `${key} isn't a string` };
      }
      if (!ARCHIVE.test(value)) {
        const target = resolveRel(dir, value);
        if (target !== null) {
          paths.push(target);
        }
      }
    }
  }
  const members = values.get("tool.uv.workspace.members");
  const exclude = values.get("tool.uv.workspace.exclude");
  for (const [key, list] of [
    ["tool.uv.workspace.members", members],
    ["tool.uv.workspace.exclude", exclude],
  ]) {
    if (list !== undefined && !Array.isArray(list)) {
      return { unknown: `${key} isn't a list of strings` };
    }
  }
  const keys = [...values.keys()];
  return {
    project: {
      name: typeof rawName === "string" ? normalizeName(rawName) : null,
      names,
      paths: sortedUnique(paths),
      members: members ?? null,
      exclude: exclude ?? [],
      poetry: keys.some((key) => key.startsWith("tool.poetry.")),
      pytest: keys.some((key) => key.startsWith("tool.pytest.")) || names.has("pytest"),
      ruff: keys.some((key) => key.startsWith("tool.ruff.")) || names.has("ruff"),
    },
  };
}

function detect(reader) {
  const root = tryRead(reader, "pyproject.toml");
  if (root.absent) {
    return { detected: false, tools: [], evidence: [] };
  }
  const project = readProject(reader, "").project;
  const tools = [];
  if (project?.members || !tryRead(reader, "uv.lock").absent) {
    tools.push("uv");
  }
  if (project?.poetry || !tryRead(reader, "poetry.lock").absent) {
    tools.push("poetry");
  }
  return { detected: true, tools: tools.length > 0 ? tools : ["pip"], evidence: ["pyproject.toml"] };
}

function components(reader, { include = [] } = {}) {
  const unknown = [];
  const found = [];
  const root = readProject(reader, "");
  const sources = [["the config's include", include]];
  if (root.unknown) {
    unknown.push({ dir: "", manifest: "pyproject.toml", reason: root.unknown });
  } else if (root.project?.members) {
    sources.push([
      "pyproject.toml",
      [...root.project.members, ...root.project.exclude.map((pattern) => `!${pattern.replace(/^!/, "")}`)],
    ]);
  }
  const members = expandSources(reader, sources);
  unknown.push(...members.unknown);

  // Breadth first from the root and the members: `required` directories must hold a project.
  // A directory queued as optional (a glob match) becomes required when a path dependency reaches
  // it later, even once it has been read: the absence check runs after the walk.
  const queue = [];
  const queued = new Map();
  const enqueue = (dir, required) => {
    const entry = queued.get(dir);
    if (entry) {
      entry.required ||= required;
    } else {
      queued.set(dir, { dir, required, absent: false });
      queue.push(queued.get(dir));
    }
  };
  enqueue("", false);
  members.literal.forEach((dir) => enqueue(dir, true));
  members.globbed.forEach((dir) => enqueue(dir, false));
  for (let at = 0; at < queue.length; at++) {
    const entry = queue[at];
    const { dir } = entry;
    const manifest = joinPath(dir, "pyproject.toml");
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    const got = dir === "" ? root : readProject(reader, dir);
    if (got.absent) {
      entry.absent = true;
      continue;
    }
    if (got.unknown) {
      if (dir !== "") {
        unknown.push({ dir, manifest, reason: got.unknown });
      }
      continue;
    }
    if (got.project.name !== null) {
      found.push({ name: got.project.name, dir, manifest });
    }
    got.project.paths.forEach((path) => enqueue(path, true));
  }
  for (const { dir, required, absent } of queue) {
    if (required && absent) {
      unknown.push({
        dir,
        manifest: joinPath(dir, "pyproject.toml"),
        reason: "no pyproject.toml where a member or path dependency points",
      });
    }
  }
  return { components: found.sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0)), unknown };
}

function dependencies(reader, found) {
  const byName = new Map();
  const byDir = new Set(found.map((component) => component.dir));
  for (const component of found) {
    byName.set(component.name, [...(byName.get(component.name) ?? []), component.dir]);
  }
  const edges = [];
  for (const component of found) {
    const { project } = readProject(reader, component.dir);
    const targets = [
      ...[...project.names].flatMap((name) => byName.get(name) ?? []),
      ...project.paths.filter((dir) => byDir.has(dir)),
    ];
    for (const to of targets) {
      if (to !== component.dir) {
        edges.push({ from: component.dir, to });
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown: [] };
}

function commands(reader, found) {
  const root = readProject(reader, "").project;
  const uvMembers = new Set();
  if (root?.members) {
    const members = expandSources(reader, [
      ["pyproject.toml", [...root.members, ...root.exclude.map((pattern) => `!${pattern.replace(/^!/, "")}`)]],
    ]);
    [...members.literal, ...members.globbed, ""].forEach((dir) => uvMembers.add(dir));
  }
  const out = {};
  for (const component of found) {
    const { project } = readProject(reader, component.dir);
    const dir = component.dir === "" ? "." : component.dir;
    const tasks = {};
    if (uvMembers.has(component.dir)) {
      tasks.build = `uv build --package ${component.name}`;
      if (project.pytest) {
        tasks.test = `uv run --package ${component.name} pytest`;
      }
    } else if (project.poetry) {
      tasks.build = `poetry -C ${dir} build`;
      if (project.pytest) {
        tasks.test = `poetry -C ${dir} run pytest`;
      }
    } else {
      tasks.build = `python -m build ${dir}`;
      if (project.pytest) {
        tasks.test = `python -m pytest ${dir}`;
      }
    }
    if (project.ruff) {
      tasks.lint = `ruff check ${dir}`;
    }
    out[component.dir] = tasks;
  }
  return out;
}

export const pythonAdapter = Object.freeze({
  id: "python",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["pyproject.toml"],
    tools: ["uv", "poetry", "pip"],
    members: ["[tool.uv.workspace] members and exclude", "path dependencies", "config include"],
    dependencies: [
      "[project] dependencies and optional-dependencies",
      "[dependency-groups]",
      "[build-system] requires",
      "[tool.uv] dev-dependencies and sources",
      "[tool.poetry] dependency tables and path dependencies",
    ],
    commands: ["build", "test", "lint"],
  }),
  detect,
  components,
  dependencies,
  commands,
});
