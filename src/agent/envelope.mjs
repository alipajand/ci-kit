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
 * Each directory becomes a subtree entry (`<dir>/**`). Fail closed, in two ways, so that no
 * decision rests on an envelope that wasn't read:
 *
 * - A source that was read and resolves to no directory (no test directory at the base, no
 *   `adrDirectory` set, a component only at the root), or only to directories the scope language
 *   rejects, adds nothing: never an empty or catch-all entry. The kind's paths stay
 *   `outside-kind-envelope`, a deny that says the path is outside the envelope.
 * - A source that couldn't be read, or was read incompletely (no config, a config or graph that
 *   failed, a listing that failed, a component of the source's ecosystem the adapters couldn't
 *   read), is `"unknown"`. The evaluator then denies the mutation as `context-unknown` on that
 *   source (`envelopeSources.<name>`), and the audit reports `unknown`, never a claim that the
 *   path is outside the grant. Only the sources the asked kind names are resolved, so an unknown
 *   source stops that kind alone, never another kind's decision.
 *
 * The other sources the taxonomy names aren't resolved here, so they add nothing.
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
 * entries when it has at least one, or `"unknown"` when it couldn't be read completely; and a note
 * for each such source that resolves to nothing or is unknown. `config`: the base's normalized
 * config, or null when it wasn't read. `graph`: the base's component graph (`changeGraph`'s
 * `graph`), or null when it wasn't read. `graphUnknown`: the components the adapters couldn't read
 * at the base (`changeGraph`'s `unknown`, each with its `ecosystem`). `listFiles()`: every path at
 * the base, called only when the kind needs it; it may throw.
 */
export function resolveEnvelopeSources({ kind, config, graph, graphUnknown = [], listFiles }) {
  const sources = {};
  const notes = [];
  const wanted = (kindOf(kind)?.envelope.sources ?? []).filter((name) => RESOLVED_SOURCES.includes(name));
  for (const name of wanted) {
    const { dirs, why, unknown } = directoriesOf(name, { config, graph, graphUnknown, listFiles });
    if (unknown !== undefined) {
      sources[name] = "unknown";
      notes.push(`the envelope source ${name} is unknown (${unknown}), so the kind ${kind} can't be decided`);
      continue;
    }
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

/** One source's directories, `{ dirs }`; `{ why }` when it was read and has none; `{ unknown }` when it wasn't read completely. */
function directoriesOf(name, { config, graph, graphUnknown, listFiles }) {
  if (name === "discovery.test-directories") {
    let files;
    try {
      files = listFiles();
    } catch (error) {
      return { unknown: `the base's files can't be listed: ${error.message}` };
    }
    if (!Array.isArray(files) || !files.every((file) => typeof file === "string")) {
      return { unknown: "the base's file listing isn't a list of paths" };
    }
    const dirs = testDirectories(files);
    return dirs.length > 0 ? { dirs } : { why: "no test directory at the base" };
  }
  if (name === "adapter-roots.docker" || name === "adapter-roots.terraform") {
    const ecosystem = name.slice("adapter-roots.".length);
    if (graph === null || graph === undefined) return { unknown: "the base's component graph wasn't read" };
    const unread = (Array.isArray(graphUnknown) ? graphUnknown : [{}]).filter(
      (item) => item?.ecosystem === undefined || item.ecosystem === ecosystem
    );
    if (unread.length > 0) {
      const where = unread.map((item) => item?.dir ?? item?.manifest ?? "?").join(", ");
      return { unknown: `the ${ecosystem} adapter couldn't read every component at the base: ${where}` };
    }
    const dirs = adapterRoots(graph, ecosystem);
    return dirs.length > 0 ? { dirs } : { why: `the base's config selects no ${ecosystem} component outside the root` };
  }
  if (config === null || config === undefined) return { unknown: "the base's config wasn't read" };
  if (name === "config.migration-directories") {
    const dirs = config.migrationDirectories ?? [];
    return dirs.length > 0 ? { dirs } : { why: "the base's config sets no migrationDirectories" };
  }
  const dir = config.adrDirectory ?? null;
  return dir !== null ? { dirs: [dir] } : { why: "the base's config sets no adrDirectory" };
}
