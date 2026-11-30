/**
 * The `go` adapter: Go modules, `go.work` workspaces and local `replace` directives.
 *
 * Components are the modules a root `go.work` uses (or, without one, the root `go.mod`), the
 * directories of local `replace` targets in `go.work` and in every component's `go.mod`
 * (transitively), and the config's `include` patterns. A component's name is its module path.
 *
 * A component depends on another when it `require`s that module's path, or a `replace` points at
 * its directory. A `require` of a module in the repository counts even outside a workspace (where
 * Go would fetch the published version): counting it can only add impact.
 *
 * `go.mod` and `go.work` are read with a small directive parser. An unclosed block, an unknown
 * directive, a module path that isn't one, or a `use` or `replace` pointing at a directory with no
 * `go.mod`, makes the file unknown.
 */

import { ADAPTER_VERSION, dedupeEdges, expandSources, isPlainDir, joinPath, resolveRel } from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const VERBS = new Set([
  "module",
  "go",
  "toolchain",
  "godebug",
  "require",
  "replace",
  "exclude",
  "retract",
  "tool",
  "ignore",
  "use",
]);
const MODULE_PATH = /^[A-Za-z0-9][A-Za-z0-9._~+-]*(?:\/[A-Za-z0-9._~+-]+)*$/;
const TOKEN = /"(?:[^"\\]|\\.)*"|`[^`]*`|\S+/g;

const unquote = (token) =>
  token.startsWith('"') ? JSON.parse(token) : token.startsWith("`") ? token.slice(1, -1) : token;

/**
 * The directives of a `go.mod` or `go.work`: `{ directives: [{ verb, args }] }`, or
 * `{ unknown: reason }`. Comments are dropped; a block (`require ( ... )`) gives one directive per
 * line.
 */
export function readGoDirectives(text) {
  const directives = [];
  let block = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let tokens;
    try {
      tokens = (lines[i].match(TOKEN) ?? []).map(String);
      const comment = tokens.findIndex((token) => token.startsWith("//"));
      tokens = (comment === -1 ? tokens : tokens.slice(0, comment)).map(unquote);
    } catch {
      return { unknown: `line ${i + 1} has a string Go can't read` };
    }
    if (tokens.length === 0) {
      continue;
    }
    if (block) {
      if (tokens.length === 1 && tokens[0] === ")") {
        block = null;
      } else if (tokens.includes("(") || tokens.includes(")")) {
        return { unknown: `line ${i + 1} isn't a directive` };
      } else {
        directives.push({ verb: block, args: tokens });
      }
      continue;
    }
    const [verb, ...args] = tokens;
    if (!VERBS.has(verb)) {
      return { unknown: `line ${i + 1} isn't a directive ci-kit knows` };
    }
    if (args.length === 1 && args[0] === "(") {
      block = verb;
    } else if (args.includes("(") || args.includes(")") || args.length === 0) {
      return { unknown: `line ${i + 1} isn't a directive` };
    } else {
      directives.push({ verb, args });
    }
  }
  if (block) {
    return { unknown: `the ${block} block isn't closed` };
  }
  return { directives };
}

/** A `replace`'s target directory when it is local (`./x`, `../x`), resolved from `dir`. */
function localTarget(dir, args) {
  const arrow = args.indexOf("=>");
  const target = arrow === -1 ? undefined : args[arrow + 1];
  if (arrow === -1 || target === undefined) {
    return { bad: true };
  }
  if (!(target === "." || target === ".." || target.startsWith("./") || target.startsWith("../"))) {
    return { remote: true };
  }
  return { dir: resolveRel(dir, target), old: args[0] };
}

/** `<dir>/go.mod` as `{ absent }`, `{ unknown }`, or `{ module, requires, replaces }`. */
function readModule(reader, dir) {
  const got = tryRead(reader, joinPath(dir, "go.mod"));
  if (got.absent) {
    return { absent: true };
  }
  if (got.error) {
    return { unknown: got.error };
  }
  const parsed = readGoDirectives(got.text);
  if (parsed.unknown) {
    return { unknown: parsed.unknown };
  }
  const modules = parsed.directives.filter((directive) => directive.verb === "module");
  if (modules.length !== 1 || modules[0].args.length !== 1 || !MODULE_PATH.test(modules[0].args[0])) {
    return { unknown: "no single valid module path" };
  }
  const requires = [];
  const replaces = [];
  for (const { verb, args } of parsed.directives) {
    if (verb === "require") {
      if (args.length !== 2) {
        return { unknown: "a require directive that isn't a module path and a version" };
      }
      requires.push(args[0]);
    } else if (verb === "replace") {
      const target = localTarget(dir, args);
      if (target.bad) {
        return { unknown: "a replace directive without a target" };
      }
      if (target.dir !== undefined && target.dir !== null) {
        replaces.push(target);
      }
    } else if (verb === "use") {
      return { unknown: "a use directive in go.mod" };
    }
  }
  return { module: modules[0].args[0], requires, replaces };
}

/**
 * The `go.work` in `dir` (the root by default) as `{ absent }`, `{ unknown }`, or
 * `{ uses, replaces }`, its paths resolved from `dir`.
 */
function readWork(reader, dir = "") {
  const got = tryRead(reader, joinPath(dir, "go.work"));
  if (got.absent) {
    return { absent: true };
  }
  if (got.error) {
    return { unknown: got.error };
  }
  const parsed = readGoDirectives(got.text);
  if (parsed.unknown) {
    return { unknown: parsed.unknown };
  }
  const uses = [];
  const replaces = [];
  for (const { verb, args } of parsed.directives) {
    if (verb === "use") {
      const used = resolveRel(dir, args[0]);
      if (used !== null) {
        uses.push(used);
      }
    } else if (verb === "replace") {
      const target = localTarget(dir, args);
      if (target.bad) {
        return { unknown: "a replace directive without a target" };
      }
      if (target.dir !== undefined && target.dir !== null) {
        replaces.push(target);
      }
    } else if (verb === "module" || verb === "require") {
      return { unknown: `a ${verb} directive in go.work` };
    }
  }
  return { uses, replaces };
}

function detect(reader) {
  const evidence = ["go.work", "go.mod"].filter((file) => !tryRead(reader, file).absent);
  return { detected: evidence.length > 0, tools: evidence.length > 0 ? ["go"] : [], evidence };
}

function components(reader, { include = [] } = {}) {
  const unknown = [];
  const found = [];
  // dir → its entry. A directory queued as optional (a glob match) becomes required when a use or
  // replace reaches it later, even once it has been read: the absence check runs after the walk.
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
  const work = readWork(reader);
  if (work.unknown) {
    unknown.push({ dir: "", manifest: "go.work", reason: work.unknown });
  } else if (work.absent) {
    enqueue("", false);
  } else {
    work.uses.forEach((dir) => enqueue(dir, true));
    work.replaces.forEach((target) => enqueue(target.dir, true));
  }
  const members = expandSources(reader, [["the config's include", include]]);
  unknown.push(...members.unknown);
  members.literal.forEach((dir) => enqueue(dir, true));
  members.globbed.forEach((dir) => enqueue(dir, false));
  for (let at = 0; at < queue.length; at++) {
    const entry = queue[at];
    const { dir } = entry;
    const manifest = joinPath(dir, "go.mod");
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    const got = readModule(reader, dir);
    if (got.absent) {
      entry.absent = true;
      continue;
    }
    if (got.unknown) {
      unknown.push({ dir, manifest, reason: got.unknown });
      continue;
    }
    found.push({ name: got.module, dir, manifest });
    got.replaces.forEach((target) => enqueue(target.dir, true));
  }
  for (const { dir, required, absent } of queue) {
    if (required && absent) {
      unknown.push({ dir, manifest: joinPath(dir, "go.mod"), reason: "no go.mod where a use or replace points" });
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
  const work = readWork(reader);
  const workReplaces = work.replaces ?? [];
  const edges = [];
  for (const component of found) {
    const module = readModule(reader, component.dir);
    const targets = [
      ...module.requires.flatMap((path) => byName.get(path) ?? []),
      ...module.replaces.map((target) => target.dir).filter((dir) => byDir.has(dir)),
      ...workReplaces
        .filter((target) => module.requires.includes(target.old) && byDir.has(target.dir))
        .map((target) => target.dir),
    ];
    for (const to of targets) {
      if (to !== component.dir) {
        edges.push({ from: component.dir, to });
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown: [] };
}

/**
 * The `go.work` Go uses for a command run in `dir`: the nearest one in `dir` or a parent, up to the
 * root, as readWork returns it, or `{ absent }` when there is none.
 */
function nearestWork(reader, dir) {
  for (let at = dir; ; at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : "") {
    const work = readWork(reader, at);
    if (!work.absent || at === "") {
      return work;
    }
  }
}

function commands(reader, found) {
  // Go uses the nearest go.work in the directory it runs in or a parent (cmd/go's
  // findWorkspaceFile), and refuses a module that workspace doesn't use. A module the nearest
  // go.work doesn't list (a config include, a replace target) runs with workspace mode off, as its
  // own module. A go.work ci-kit can't read leaves the command as it is: Go decides, and fails
  // rather than pass.
  const out = {};
  for (const component of found) {
    const dir = component.dir === "" ? "." : component.dir;
    const work = nearestWork(reader, component.dir);
    const go = work.uses && !work.uses.includes(component.dir) ? "GOWORK=off go" : "go";
    out[component.dir] = {
      build: `${go} -C ${dir} build ./...`,
      lint: `${go} -C ${dir} vet ./...`,
      test: `${go} -C ${dir} test ./...`,
    };
  }
  return out;
}

export const goAdapter = Object.freeze({
  id: "go",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["go.work", "go.mod"],
    tools: ["go"],
    members: ["go.work use", "local replace targets", "config include"],
    dependencies: ["require", "local replace"],
    commands: ["build", "lint", "test"],
  }),
  detect,
  components,
  dependencies,
  commands,
});
