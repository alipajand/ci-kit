/**
 * One dependency graph across ecosystems (#19, R6).
 *
 * Nodes are component names: a workspace (`workspaces`), a component an ecosystem adapter reads
 * (`components`), or a name the config itself uses (`workspaceInputs`, `workspaceDependencies`).
 * The planner selects jobs by name, so a name is a node, whatever ecosystems it comes from.
 *
 * An edge `{ from, to, kind, provenance }` says `from` depends on `to`: a change that affects `to`
 * affects `from`. Its kind is one of `EDGE_KINDS`:
 * - `build`: a manifest declares it (an adapter's edge, or a workspace's dependency), or a Docker
 *   image's build reads the directory of another ecosystem's component (`crossEcosystemEdges`).
 * - `runtime`, `generated`: a declared edge that says so.
 * - `declared`: a declared edge (`workspaceDependencies`) that names no other kind.
 * Its provenance is `{ file }`, with `line` where it is known.
 *
 * Declared edges come from the config, which the plan reads from the trusted base
 * (`config-source: base`). A declared edge whose target no trusted graph names is unresolved, and
 * its dependent is uncertain: the planner treats it as affected by every change it plans, and so
 * its dependents too. A name only the pull request's manifests declare never resolves one, since a
 * pull request could otherwise clear an uncertainty, and with it a job, by declaring a component.
 *
 * `closure` follows the edges from the changed components to everything that depends on them,
 * once per name, so a cycle ends, and at most `MAX_DEPTH` edges deep. A longer chain isn't
 * followed to its end: the plan then runs every job.
 *
 * Every function here is pure. Adding an edge never removes an affected name, so it never removes
 * a selected job (test/properties.test.js).
 */

import { DEFAULT_CONFIG_PATH } from "./config.mjs";
import { scanAdapter } from "./adapters/index.mjs";
import { cachedReader } from "./adapters/reader.mjs";
import { scanWorkspaces } from "./workspaces.mjs";

export { EDGE_KINDS } from "./config.mjs";

/** The graph document's contract, as `readGraph` returns it. */
export const GRAPH_VERSION = "ci-kit.graph/v1";

/** How many edges deep `closure` follows a chain of dependents before it gives up. */
export const MAX_DEPTH = 1000;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const edgeKey = (edge) => `${edge.from}\0${edge.to}\0${edge.kind}`;

/** `edges` without repeats (the first of each `from`, `to` and `kind` kept) and self-edges. */
function distinct(edges) {
  const seen = new Set();
  return edges.filter((edge) => {
    const key = edgeKey(edge);
    if (edge.from === edge.to || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

const sortEdges = (edges) =>
  [...edges].sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.kind, b.kind));

/**
 * The edges the config declares (`workspaceDependencies`, normalized to `{ name: [{ on, kind }] }`),
 * in the config's order. `file` is where the config was read, for the provenance.
 */
export function declaredEdges(config, file = DEFAULT_CONFIG_PATH) {
  return Object.entries(config.workspaceDependencies ?? {}).flatMap(([from, entries]) =>
    entries.map(({ on, kind }) => ({ from, to: on, kind, provenance: { file } }))
  );
}

/**
 * An edge from each Docker image to every component of another ecosystem in a directory its build
 * reads: the image's component directory or one inside it. The image packages that code, so a
 * change that affects it affects the image. A component at the repository root (dir "") reads
 * only root files, and contains nothing. The edges come from `components`, every graph's at once,
 * so a pull request's components can only add some.
 */
export function crossEcosystemEdges(components) {
  const edges = [];
  for (const image of components) {
    if (image.ecosystem !== "docker" || image.dir === "") {
      continue;
    }
    for (const other of components) {
      if (other.ecosystem === "docker" || (other.dir !== image.dir && !other.dir.startsWith(`${image.dir}/`))) {
        continue;
      }
      edges.push({
        from: image.name,
        to: other.name,
        kind: "build",
        provenance: image.manifest ? { file: image.manifest } : {},
      });
    }
  }
  return distinct(edges);
}

/**
 * The names a declared edge may resolve to: those of the components in the trusted graph (the
 * base's, `graphs` 0, or the only graph when a component has no `graphs`), and the names
 * `workspaceInputs` gives. A `workspaceDependencies` key isn't one: declaring an edge from a name
 * would then resolve another edge to it, and adding an edge could clear an uncertainty.
 */
export function trustedNames(config, components) {
  return new Set([
    ...components.filter((component) => !component.graphs || component.graphs.includes(0)).map((c) => c.name),
    ...Object.keys(config.workspaceInputs ?? {}),
  ]);
}

/**
 * Every edge the planner follows for `components` under `config`, and the uncertain names:
 * `{ edges, uncertain }`. The edges are each component's `deps` (kind `build`), the config's
 * declared edges, and with `crossEcosystemEdges` the derived ones, in that order; each says which
 * in `source` (`manifest`, `declared` or `derived`), for `ci-kit explain`. `uncertain` lists
 * `{ name, reason }` for each declared edge whose target isn't a trusted name.
 */
export function plannedEdges(config, components) {
  const edges = components.flatMap((component) =>
    component.deps.map((dep) => ({ from: component.name, to: dep, kind: "build", source: "manifest" }))
  );
  const declared = declaredEdges(config);
  const known = trustedNames(config, components);
  const uncertain = [];
  for (const edge of declared) {
    if (!known.has(edge.to)) {
      uncertain.push({ name: edge.from, reason: unresolved(edge.to) });
    }
  }
  edges.push(...declared.map((edge) => ({ ...edge, source: "declared" })));
  if (config.crossEcosystemEdges) {
    edges.push(...crossEcosystemEdges(components).map((edge) => ({ ...edge, source: "derived" })));
  }
  return { edges, uncertain };
}

/** The key `readGraph` and `plannedEdges` share for an edge: its ends and its kind. */
export { edgeKey };

const unresolved = (name) => `workspaceDependencies: ${JSON.stringify(name)} names nothing in the base's graph`;

/**
 * `seeds` and every name that depends on one of them through `edges`, transitively:
 * `{ affected, via, truncated }`. `via` maps each affected name to the edge that first reached it
 * (null for a seed): the shortest path back to a seed. Each name is visited once, so a cycle ends.
 * `truncated` is true when a dependent lies more than `maxDepth` edges from every seed: the
 * closure stops there, and `affected` is then incomplete.
 */
export function closure(edges, seeds, { maxDepth = MAX_DEPTH } = {}) {
  const dependents = new Map();
  for (const edge of edges) {
    if (!dependents.has(edge.to)) {
      dependents.set(edge.to, []);
    }
    dependents.get(edge.to).push(edge);
  }
  const via = new Map();
  for (const seed of seeds) {
    if (!via.has(seed)) {
      via.set(seed, null);
    }
  }
  let frontier = [...via.keys()];
  for (let depth = 0; frontier.length > 0; depth += 1) {
    const next = [];
    for (const name of frontier) {
      for (const edge of dependents.get(name) ?? []) {
        if (!via.has(edge.from)) {
          if (depth === maxDepth) {
            return { affected: new Set(via.keys()), via, truncated: true };
          }
          via.set(edge.from, edge);
          next.push(edge.from);
        }
      }
    }
    frontier = next;
  }
  return { affected: new Set(via.keys()), via, truncated: false };
}

/** Ecosystems whose manifests name a dependency by its component's name, so its line can be found. */
const NAMED_BY = new Set(["go", "node", "python", "ruby", "rust"]);

// Characters a name can hold. `name` is named on a line when it isn't part of a longer one there.
const NAME_CHAR = /[A-Za-z0-9_.\-/@:]/;

/** The first line (from 1) of `text` that names `name`, or 0. */
export function lineNaming(text, name) {
  if (typeof text !== "string" || name === "") {
    return 0;
  }
  const lines = text.split(/\r\n|\r|\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (let at = line.indexOf(name); at !== -1; at = line.indexOf(name, at + 1)) {
      const before = at === 0 ? "" : line[at - 1];
      const after = line[at + name.length] ?? "";
      if (!NAME_CHAR.test(before) && !NAME_CHAR.test(after)) {
        return index + 1;
      }
    }
  }
  return 0;
}

const provenanceOf = (file, line) => (line > 0 ? { file, line } : { file });

/**
 * The graph `config` describes for the repository behind `reader`: its workspaces (`workspaces`),
 * the components its adapters read (`components`), and the edges between them, declared and
 * derived ones included. This is what the golden graphs record, sorted:
 *
 * `{ version, nodes: [{ name, components: [{ ecosystem, dir, manifest }], inputs? }],
 *   edges: [{ from, to, kind, provenance: { file, line? } }], uncertain: [{ name, reason }],
 *   unknown: [{ ecosystem, dir, manifest, reason }] }`
 *
 * A workspace's ecosystem is `workspaces`. One graph is read, so every name in it is trusted.
 * A name only the config gives (a `workspaceInputs` key or a declared edge's end) is a node with
 * no components.
 */
export function readGraph(reader, config, { configPath = DEFAULT_CONFIG_PATH } = {}) {
  const cached = cachedReader(reader);
  const components = [];
  const edges = [];
  const unknown = [];
  const inputs = new Map();

  for (const ws of scanWorkspaces(config.workspaces, {
    listDirs: (dir) => cached.listDirs(dir),
    readManifest: (dir) => cached.read(`${dir}/package.json`),
  })) {
    const manifest = `${ws.dir}/package.json`;
    components.push({ ecosystem: "workspaces", name: ws.name, dir: ws.dir, manifest });
    const text = cached.read(manifest);
    for (const dep of ws.deps) {
      edges.push({ from: ws.name, to: dep, kind: "build", provenance: provenanceOf(manifest, lineNaming(text, dep)) });
    }
  }

  for (const { adapter, include } of config.components) {
    const scan = scanAdapter(adapter, cached, { include, withCommands: false });
    const at = new Map();
    for (const component of scan.components) {
      at.set(component.dir, [...(at.get(component.dir) ?? []), component]);
      components.push({ ecosystem: adapter, ...component });
    }
    for (const edge of scan.edges) {
      for (const from of at.get(edge.from) ?? []) {
        // The adapter has read the manifest already, through the same cache.
        const text = NAMED_BY.has(adapter) ? cached.read(from.manifest) : null;
        for (const to of at.get(edge.to) ?? []) {
          edges.push({
            from: from.name,
            to: to.name,
            kind: "build",
            provenance: provenanceOf(from.manifest, lineNaming(text, to.name)),
          });
        }
      }
    }
    for (const input of scan.inputs ?? []) {
      for (const component of at.get(input.dir) ?? []) {
        inputs.set(component.name, [...(inputs.get(component.name) ?? []), input.path]);
      }
    }
    unknown.push(...scan.unknown.map((item) => ({ ecosystem: adapter, ...item })));
  }

  const declared = declaredEdges(config, configPath);
  const known = trustedNames(config, components);
  const uncertain = declared
    .filter((edge) => !known.has(edge.to))
    .map((edge) => ({ name: edge.from, reason: unresolved(edge.to) }));
  edges.push(...declared);
  if (config.crossEcosystemEdges) {
    edges.push(...crossEcosystemEdges(components));
  }

  const byName = new Map();
  for (const { ecosystem, name, dir, manifest } of components) {
    byName.set(name, [...(byName.get(name) ?? []), { ecosystem, dir, manifest }]);
  }
  // A name only the config gives (a `workspaceInputs` key, or either end of a declared edge) is a
  // node too, with no components, so every edge's ends are nodes.
  for (const name of [...Object.keys(config.workspaceInputs ?? {}), ...declared.flatMap((e) => [e.from, e.to])]) {
    if (!byName.has(name)) {
      byName.set(name, []);
    }
  }
  const nodes = [...byName.keys()].sort(compare).map((name) => {
    const own = [...new Set(inputs.get(name) ?? [])].sort(compare);
    return {
      name,
      components: byName
        .get(name)
        .sort((a, b) => compare(a.ecosystem, b.ecosystem) || compare(a.dir, b.dir) || compare(a.manifest, b.manifest)),
      ...(own.length > 0 ? { inputs: own } : {}),
    };
  });
  return {
    version: GRAPH_VERSION,
    nodes,
    edges: sortEdges(distinct(edges)),
    uncertain: uncertain.sort((a, b) => compare(a.name, b.name) || compare(a.reason, b.reason)),
    unknown: unknown.sort(
      (a, b) =>
        compare(a.ecosystem, b.ecosystem) ||
        compare(a.dir, b.dir) ||
        compare(a.manifest, b.manifest) ||
        compare(a.reason, b.reason)
    ),
  };
}
