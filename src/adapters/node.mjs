/**
 * The `node` adapter (JavaScript and TypeScript: npm, pnpm, Yarn and Bun workspaces).
 *
 * Members come from the root `package.json` `workspaces` field (a list, or `{ "packages": [...] }`),
 * from `pnpm-workspace.yaml` `packages`, and from the config's `include` patterns. A member is a
 * directory with a `package.json` that has a `name`; a matched directory without one isn't a
 * component (its files stay unplaced, so they run every job). The root `package.json`, when it has
 * a name, is a component too.
 *
 * A component depends on another when any `dependencies`, `devDependencies`, `peerDependencies` or
 * `optionalDependencies` entry names it, whatever the version protocol, or points at its directory
 * (`file:`, `link:`, `portal:`, `workspace:<path>`).
 *
 * This is the `workspaces` config key's reading behind `adapter/v1`, with more patterns and the
 * root's own declarations. The `workspaces` key itself keeps its own code path (src/workspaces.mjs)
 * and meaning.
 */

import { readPnpmWorkspace } from "../discover.mjs";
import { ADAPTER_VERSION, dedupeEdges, expandSources, joinPath, resolveRel, shellQuote } from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const NAME = /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]{1,214}$/;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const SCRIPTS = ["build", "lint", "test", "typecheck"];
const PATH_PROTOCOLS = /^(?:file|link|portal):(.+)$/;
const LOCKFILES = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];
const MANAGER = /^(npm|pnpm|yarn|bun)@[0-9A-Za-z.+-]+$/;

/** `<dir>/package.json` as `{ absent }`, `{ unknown: reason }` or `{ manifest }`. */
function readPackage(reader, dir) {
  const path = joinPath(dir, "package.json");
  const got = tryRead(reader, path);
  if (got.absent) {
    return { absent: true };
  }
  if (got.error) {
    return { unknown: got.error };
  }
  let manifest;
  try {
    manifest = JSON.parse(got.text);
  } catch {
    return { unknown: "not valid JSON" };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { unknown: "not a JSON object" };
  }
  return { manifest };
}

const exists = (reader, path) => !tryRead(reader, path).absent;

/** The package manager: pnpm-workspace.yaml, then `packageManager`, then a lockfile, then npm. */
function toolOf(reader, root) {
  if (exists(reader, "pnpm-workspace.yaml")) {
    return "pnpm";
  }
  const declared = typeof root?.packageManager === "string" && root.packageManager.match(MANAGER);
  if (declared) {
    return declared[1];
  }
  return LOCKFILES.find(([file]) => exists(reader, file))?.[1] ?? "npm";
}

/**
 * The package manager the adapter's commands use, for a caller that installs what they run (ci-kit
 * generate): the same choice `commands` makes, workspaces declared or not.
 */
export const commandTool = (reader) => toolOf(reader, readPackage(reader, "").manifest);

function detect(reader) {
  const evidence = [];
  const root = readPackage(reader, "");
  if (root.unknown || root.manifest?.workspaces !== undefined) {
    evidence.push("package.json");
  }
  if (exists(reader, "pnpm-workspace.yaml")) {
    evidence.push("pnpm-workspace.yaml");
  }
  return {
    detected: evidence.length > 0,
    tools: evidence.length > 0 ? [toolOf(reader, root.manifest)] : [],
    evidence,
  };
}

/**
 * The root's own workspace declarations as `{ sources, unknown }`: `sources` are
 * `[where, patterns]` pairs for expandSources, from `package.json` `workspaces` and
 * `pnpm-workspace.yaml` `packages`.
 */
function declaredSources(reader, root) {
  const unknown = [];
  const sources = [];
  if (root.unknown) {
    unknown.push({ dir: "", manifest: "package.json", reason: root.unknown });
  } else if (root.manifest?.workspaces !== undefined) {
    const field = root.manifest.workspaces;
    const list = Array.isArray(field) ? field : field && typeof field === "object" ? field.packages : undefined;
    if (Array.isArray(list) && list.every((item) => typeof item === "string")) {
      sources.push(["package.json", list]);
    } else {
      unknown.push({
        dir: "",
        manifest: "package.json",
        reason: "workspaces isn't a list of strings (or { packages: [...] })",
      });
    }
  }
  const pnpm = tryRead(reader, "pnpm-workspace.yaml");
  if (pnpm.error) {
    unknown.push({ dir: "", manifest: "pnpm-workspace.yaml", reason: pnpm.error });
  } else if (pnpm.text !== undefined) {
    const parsed = readPnpmWorkspace(pnpm.text);
    if (parsed.unsupported) {
      unknown.push({ dir: "", manifest: "pnpm-workspace.yaml", reason: parsed.unsupported });
    } else {
      sources.push(["pnpm-workspace.yaml", parsed.packages]);
    }
  }
  return { sources, unknown };
}

function components(reader, { include = [] } = {}) {
  const root = readPackage(reader, "");
  const declared = declaredSources(reader, root);
  const unknown = [...declared.unknown];
  const members = expandSources(reader, [["the config's include", include], ...declared.sources]);
  unknown.push(...members.unknown);
  const found = [];
  const add = (dir, got, literal) => {
    const manifest = joinPath(dir, "package.json");
    if (got.absent && literal) {
      unknown.push({ dir, manifest, reason: "no package.json where a workspace or the config's include names" });
      return;
    }
    if (got.unknown) {
      unknown.push({ dir, manifest, reason: got.unknown });
      return;
    }
    const name = got.manifest?.name;
    if (typeof name !== "string" || name === "") {
      return;
    }
    if (!NAME.test(name)) {
      unknown.push({ dir, manifest, reason: "name isn't a package name" });
      return;
    }
    found.push({ name, dir, manifest });
  };
  if (!root.unknown && root.manifest) {
    add("", root, false);
  }
  const literal = new Set(members.literal);
  for (const dir of [...members.literal, ...members.globbed]) {
    if (dir !== "") {
      add(dir, readPackage(reader, dir), literal.has(dir));
    }
  }
  return { components: found, unknown };
}

/** The directory a dependency's version points at (`file:../x`, `workspace:./x`), or null. */
function pointsAt(dir, version) {
  if (typeof version !== "string") {
    return null;
  }
  const path = version.match(PATH_PROTOCOLS)?.[1] ?? version.match(/^workspace:(\.{1,2}\/.*)$/)?.[1];
  return path === undefined ? null : resolveRel(dir, path);
}

/** The package a `workspace:<name>@<range>` alias names, or null. */
const aliasOf = (version) =>
  typeof version === "string" ? (version.match(/^workspace:((?:@[^@/]+\/)?[^@/.][^@/]*)@/)?.[1] ?? null) : null;

function dependencies(reader, found) {
  const byName = new Map();
  const byDir = new Map(found.map((component) => [component.dir, component]));
  for (const component of found) {
    byName.set(component.name, [...(byName.get(component.name) ?? []), component]);
  }
  const edges = [];
  for (const component of found) {
    const { manifest } = readPackage(reader, component.dir);
    for (const field of DEPENDENCY_FIELDS) {
      const entries = manifest?.[field];
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
        continue;
      }
      for (const [key, version] of Object.entries(entries)) {
        const targets = [...(byName.get(key) ?? []), ...(byName.get(aliasOf(version)) ?? [])];
        const dir = pointsAt(component.dir, version);
        if (dir !== null && byDir.has(dir)) {
          targets.push(byDir.get(dir));
        }
        for (const target of targets) {
          if (target.dir !== component.dir) {
            edges.push({ from: component.dir, to: target.dir });
          }
        }
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown: [] };
}

function commands(reader, found) {
  const root = readPackage(reader, "");
  const tool = toolOf(reader, root.manifest);
  // A package the root declares as a workspace is run through the workspace; one only the config's
  // include names is run in its own directory.
  const declared = expandSources(reader, root.unknown ? [] : declaredSources(reader, root).sources);
  const workspaces = new Set([...declared.literal, ...declared.globbed]);
  const out = {};
  for (const component of found) {
    const scripts = readPackage(reader, component.dir).manifest?.scripts;
    const tasks = {};
    for (const script of SCRIPTS) {
      if (typeof scripts?.[script] !== "string") {
        continue;
      }
      tasks[script] = commandFor(tool, component, script, workspaces.has(component.dir));
    }
    if (Object.keys(tasks).length > 0) {
      out[component.dir] = tasks;
    }
  }
  return out;
}

function commandFor(tool, { name, dir }, script, workspace) {
  if (dir === "") {
    return `${tool} run ${script}`;
  }
  if (!workspace) {
    const flag = { npm: "--prefix", pnpm: "--dir", yarn: "--cwd", bun: "--cwd" }[tool];
    return `${tool} ${flag} ${shellQuote(dir)} run ${script}`;
  }
  switch (tool) {
    case "pnpm":
      return `pnpm --filter ${name} run ${script}`;
    case "yarn":
      return `yarn workspace ${name} run ${script}`;
    case "bun":
      return `bun run --filter ${name} ${script}`;
    default:
      return `npm run ${script} --workspace ${name}`;
  }
}

export const nodeAdapter = Object.freeze({
  id: "node",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["package.json", "pnpm-workspace.yaml"],
    tools: ["npm", "pnpm", "yarn", "bun"],
    members: ["package.json workspaces", "pnpm-workspace.yaml packages", "config include"],
    dependencies: [...DEPENDENCY_FIELDS, "file:/link:/portal:/workspace: paths"],
    commands: SCRIPTS,
  }),
  detect,
  components,
  dependencies,
  commands,
});
