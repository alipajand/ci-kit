/**
 * Ecosystem adapters (`adapter/v1`, #18): the components a repository is made of, the
 * dependencies between them and their conventional commands, for the config's `components` key.
 *
 * An adapter is a frozen object with:
 * - `id`: the ecosystem (`node`, `python`, `go`, `rust`, `jvm`, `dotnet`, `ruby`, `docker`,
 *   `terraform`), and `version`: `adapter/v1`.
 * - `capabilities`: what it reads (`manifests`, `tools`, `members`, `dependencies`, `commands`).
 * - `detect(reader)`: `{ detected, tools, evidence }`, whether the repository root declares the
 *   ecosystem.
 * - `components(reader, { include })`: `{ components: [{ name, dir, manifest }], unknown }`.
 * - `dependencies(reader, components)`: `{ edges: [{ from, to }], unknown }`, by directory, and
 *   optionally `inputs: [{ dir, path }]`, files directly at the repository root (which no
 *   component owns) that the components at `dir` read: a change to one affects them, though it
 *   still places no file. Several components may share a directory (a Docker image's components
 *   under different images): an edge or an input then applies to every component at `dir`.
 * - `commands(reader, components)`: component directory → task → command line.
 *
 * Every function is pure: it reads only through the injected reader (src/adapters/reader.mjs),
 * runs nothing and writes nothing. What an adapter can't read is never guessed: it goes in
 * `unknown` as `{ dir, manifest, reason }`, and the planner then runs every job for a change in
 * that directory, or one that reaches a component of that ecosystem (whose dependencies are then
 * not known).
 *
 * The planner reads the graph twice on a pull request: at the comparison base (through git) and in
 * the checkout. `mergeComponentGraphs` keeps both, the way src/workspaces.mjs does for the
 * `workspaces` key (GHSA-22rh-jppg-7h4h), and a component only the pull request's manifests
 * declare adds impact but places no file: see `mergeComponentGraphs`.
 */

import { mergeWorkspaces } from "../workspaces.mjs";
import { dockerAdapter } from "./docker.mjs";
import { dotnetAdapter } from "./dotnet.mjs";
import { goAdapter } from "./go.mjs";
import { jvmAdapter } from "./jvm.mjs";
import { nodeAdapter } from "./node.mjs";
import { ADAPTER_IDS, ADAPTER_VERSION } from "./patterns.mjs";
import { pythonAdapter } from "./python.mjs";
import { rubyAdapter } from "./ruby.mjs";
import { rustAdapter } from "./rust.mjs";
import { terraformAdapter } from "./terraform.mjs";
import { cachedReader, checkoutReader, commitReader } from "./reader.mjs";

export { ADAPTER_IDS, ADAPTER_VERSION };
export { SYMLINK, checkoutReader, commitReader, memoryReader } from "./reader.mjs";

/** The adapters by id. */
export const ADAPTERS = Object.freeze({
  docker: dockerAdapter,
  dotnet: dotnetAdapter,
  go: goAdapter,
  jvm: jvmAdapter,
  node: nodeAdapter,
  python: pythonAdapter,
  ruby: rubyAdapter,
  rust: rustAdapter,
  terraform: terraformAdapter,
});

/**
 * One adapter's scan: its components, edges, commands and unknowns, sorted. This is what the
 * golden fixtures record.
 */
export function scanAdapter(id, reader, { include = [], withCommands = true } = {}) {
  const adapter = ADAPTERS[id];
  const cached = cachedReader(reader);
  const found = adapter.components(cached, { include });
  const edges = adapter.dependencies(cached, found.components);
  return {
    adapter: adapter.id,
    version: adapter.version,
    components: found.components,
    edges: edges.edges,
    ...(edges.inputs?.length > 0 ? { inputs: edges.inputs } : {}),
    commands: withCommands ? adapter.commands(cached, found.components) : {},
    unknown: sortUnknown([...found.unknown, ...edges.unknown]),
  };
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortUnknown = (items) => {
  const seen = new Set();
  return items
    .filter((item) => {
      const key = `${item.ecosystem ?? ""}\0${item.dir}\0${item.manifest}\0${item.reason}`;
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .sort((a, b) => compare(a.dir, b.dir) || compare(a.manifest, b.manifest) || compare(a.reason, b.reason));
};

/**
 * The component graph `selection` (the normalized `components` config) reads through `reader`:
 * `{ components, unknown }`, where each component is `{ ecosystem, name, dir, deps }` (the names
 * it depends on), with `inputs` (the root files it reads) when it has any: the shape
 * src/workspaces.mjs and src/plan.mjs use.
 */
export function readComponents(reader, selection) {
  const components = [];
  const unknown = [];
  for (const { adapter, include } of selection) {
    const scan = scanAdapter(adapter, reader, { include, withCommands: false });
    const namesAt = new Map();
    for (const component of scan.components) {
      namesAt.set(component.dir, [...(namesAt.get(component.dir) ?? []), component.name]);
    }
    const depsOf = new Map();
    for (const edge of scan.edges) {
      if (!depsOf.has(edge.from)) {
        depsOf.set(edge.from, []);
      }
      depsOf.get(edge.from).push(...(namesAt.get(edge.to) ?? []));
    }
    const inputsOf = new Map();
    for (const input of scan.inputs ?? []) {
      inputsOf.set(input.dir, [...(inputsOf.get(input.dir) ?? []), input.path]);
    }
    for (const component of scan.components) {
      const deps = depsOf.get(component.dir) ?? [];
      const inputs = inputsOf.get(component.dir) ?? [];
      components.push({
        ecosystem: adapter,
        name: component.name,
        dir: component.dir,
        deps: [...new Set(deps)].sort(compare),
        ...(inputs.length > 0 ? { inputs: [...new Set(inputs)].sort(compare) } : {}),
      });
    }
    unknown.push(...scan.unknown.map((item) => ({ ecosystem: adapter, ...item })));
  }
  return { components, unknown };
}

/**
 * The directories `ecosystem`'s components are at, in a graph of readComponents' shape: that
 * adapter's roots, sorted and each once. A component at the repository root is left out, since it
 * would name every path, and so is one only a pull request's manifests declare (`placesFiles:
 * false`), which places no file. `ci-kit agent plan` resolves the `infrastructure` kind's envelope
 * from the Docker and Terraform adapters' roots.
 */
export function adapterRoots(components, ecosystem) {
  const dirs = components
    .filter((item) => item.ecosystem === ecosystem && item.placesFiles !== false && item.dir !== "" && item.dir !== ".")
    .map((item) => item.dir);
  return [...new Set(dirs)].sort(compare);
}

/** The graph of the checkout at `root`. */
export const readComponentsInCheckout = (root, selection) => readComponents(checkoutReader(root), selection);

/**
 * The graph of commit `sha`, read with git: on a pull request, the base's. Throws when the clone
 * doesn't hold the commit, which fails the plan. `options.isolated` as for `commitReader`.
 */
export const readComponentsAtCommit = (root, sha, selection, options = {}) =>
  readComponents(commitReader(root, sha, options), selection);

/**
 * The pull request's graph: the base's (`base`, read at the comparison base) and the checkout's
 * (`head`, the pull request's own manifests) together.
 *
 * - Every component of either graph is kept, under each name it has, with the dependencies it has
 *   in each, and remembers its graphs (`graphs`: 0 the base, 1 the head). In each graph a file
 *   belongs to its longest-matching component (`ownersOf`), so a manifest the pull request nests
 *   inside a component can't take files away from it, and a rename or a dropped edge still counts.
 * - A component only the head declares adds impact (its name is affected, and so are its
 *   dependents) but places no file (`placesFiles: false`): a file no base component owns is still
 *   outside every mapped path, and plans `full` unless the config maps it. So a pull request can't
 *   turn a change that runs every job into one that doesn't by declaring a component for it.
 * - Unknowns from both graphs count.
 */
export function mergeComponentGraphs(base, head) {
  const merged = mergeWorkspaces(base.components, head.components).map((component) =>
    component.graphs.includes(0) ? component : { ...component, placesFiles: false }
  );
  return { components: merged, unknown: sortUnknown([...base.unknown, ...head.unknown]) };
}
