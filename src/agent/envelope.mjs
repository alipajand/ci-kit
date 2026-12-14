/**
 * The kind envelope sources `ci-kit agent plan` resolves (R14, #27; the taxonomy's
 * ENVELOPE_SOURCES): what discovery, the component graph's adapters and the config say a kind's
 * envelope holds at the base, as entries in R15's restricted scope language, for the evaluator's
 * `context.envelopeSources`.
 *
 * | Source                         | Resolved from                                              |
 * | ------------------------------ | ---------------------------------------------------------- |
 * | `discovery.test-directories`   | discovery's test directories in the base's file listing    |
 * | `adapter-roots.docker`         | the docker adapter's component directories at the base     |
 * | `adapter-roots.terraform`      | the terraform adapter's component directories at the base  |
 * | `config.migration-directories` | the base config's `migrationDirectories`                   |
 * | `config.adr-directory`         | the base config's `adrDirectory`                           |
 *
 * Each directory becomes a subtree entry (`<dir>/**`). Fail closed: a source that can't be read
 * (no config, no graph, a listing that fails), resolves to no directory, or gives a directory the
 * scope language rejects contributes nothing, never an empty or catch-all entry, so the kind's
 * paths stay `outside-kind-envelope`. A source is never handed over as `unknown` either: the
 * evaluator would then deny every mutation, of every kind, as a missing fact. The other sources
 * the taxonomy names aren't resolved here, so they add nothing.
 *
 * Pure: the base's config, graph and file listing come in, and nothing is read here.
 */

import { adapterRoots } from "../adapters/index.mjs";
import { testDirectories } from "../discover.mjs";
import { parseEntry } from "./scope.mjs";
import { kindOf } from "./taxonomy.mjs";

/** The sources resolved here, in the taxonomy's order. */
export const RESOLVED_SOURCES = Object.freeze([
  "discovery.test-directories",
  "adapter-roots.docker",
  "adapter-roots.terraform",
  "config.migration-directories",
  "config.adr-directory",
]);

/**
 * `{ sources, notes }`: for each source the kind `kind` names and this module resolves, its
 * entries, when it has at least one; and a note for each such source that resolves to nothing.
 * `config`: the base's normalized config, or null when it wasn't read. `graph`: the base's
 * component graph (`changeGraph`'s `graph`), or null when it wasn't read. `listFiles()`: every
 * path at the base, called only when the kind needs it; it may throw.
 */
export function resolveEnvelopeSources({ kind, config, graph, listFiles }) {
  const sources = {};
  const notes = [];
  const wanted = (kindOf(kind)?.envelope.sources ?? []).filter((name) => RESOLVED_SOURCES.includes(name));
  for (const name of wanted) {
    const { dirs, why } = directoriesOf(name, { config, graph, listFiles });
    const entries = [];
    const refused = [];
    for (const dir of dirs ?? []) {
      const entry = `${dir}/**`;
      (parseEntry(entry).error ? refused : entries).push(entry);
    }
    if (refused.length > 0) {
      notes.push(`the envelope source ${name} names a directory the scope language rejects: ${refused.join(", ")}`);
    }
    if (entries.length > 0) {
      sources[name] = [...new Set(entries)].sort();
    } else {
      notes.push(`the envelope source ${name} resolves to no path (${why ?? "no directory"}), so it adds none`);
    }
  }
  return { sources, notes };
}

/** One source's directories, `{ dirs }`, or `{ why }` when it has none. */
function directoriesOf(name, { config, graph, listFiles }) {
  if (name === "discovery.test-directories") {
    let files;
    try {
      files = listFiles();
    } catch (error) {
      return { why: `the base's files can't be listed: ${error.message}` };
    }
    const dirs = testDirectories(files);
    return dirs.length > 0 ? { dirs } : { why: "no test directory at the base" };
  }
  if (name === "adapter-roots.docker" || name === "adapter-roots.terraform") {
    if (graph === null) return { why: "the base's component graph wasn't read" };
    const ecosystem = name.slice("adapter-roots.".length);
    const dirs = adapterRoots(graph, ecosystem);
    return dirs.length > 0 ? { dirs } : { why: `the base's config selects no ${ecosystem} component outside the root` };
  }
  if (config === null) return { why: "the base's config wasn't read" };
  if (name === "config.migration-directories") {
    const dirs = config.migrationDirectories ?? [];
    return dirs.length > 0 ? { dirs } : { why: "the base's config sets no migrationDirectories" };
  }
  const dir = config.adrDirectory ?? null;
  return dir !== null ? { dirs: [dir] } : { why: "the base's config sets no adrDirectory" };
}
