/**
 * `ci-kit migrate`: rewrites the config from its version to a newer one (#21, docs/VERSIONING.md,
 * "Migrations"). Each step takes a config of version n to version n + 1, and a migration chains
 * them. ci-kit reads only version 1 today, so there is no step yet. The framework is here, and
 * tested with a fake step, so version 2 adds a step and a schema, not a command.
 *
 * A legacy config (no `version` key), which 1.x read as version 1 and 2.0 refuses (#44), is
 * migrated by adding `"version": 1`: after `$schema` when that comes first, else as the first
 * key, with the rest of the file as it was. It is checked as `"version": 1` first, so a config
 * that leaned on the legacy reading's leniency isn't written; `ci-kit validate` shows each place.
 *
 * Fail closed: a config that doesn't load is not migrated (exit 3), a config newer than this
 * ci-kit reads is an error (3), and a migrated config that wouldn't load is not written (3).
 * `--dry-run` shows the diff and writes nothing.
 */

import { resolve } from "node:path";
import {
  EXIT,
  STDIO,
  applyWrites,
  contractOf,
  jsonText,
  parseArgs,
  planWrite,
  printable,
  readTarget,
  usageText,
} from "./cli.mjs";
import { CONFIG_VERSIONS, DEFAULT_CONFIG_PATH, normalizeConfig, repositoryPath } from "./config.mjs";

export const MIGRATE_USAGE = usageText(
  "ci-kit migrate [--root <dir>] [--config <path>] [--to <version>] [--dry-run] [--json]"
);

/**
 * The migration steps: version n → a function from a version-n config (parsed JSON) to the same
 * config as version n + 1. Empty while version 1 is the only one.
 */
export const MIGRATIONS = Object.freeze({});

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The version a parsed config declares: its `version`, or 1 for a legacy config without one. */
export const declaredVersion = (raw) => (Object.hasOwn(raw, "version") ? raw.version : 1);

/**
 * Legacy config `raw` with `"version": 1`: after `$schema` when that is its first key, else first.
 * Built with `Object.fromEntries`, so a `__proto__` key stays an own key.
 */
export function withVersion(raw) {
  const entries = Object.entries(raw);
  const at = entries[0]?.[0] === "$schema" ? 1 : 0;
  return Object.fromEntries([...entries.slice(0, at), ["version", 1], ...entries.slice(at)]);
}

/**
 * The text of legacy config `text` (parsed: `raw`) with `"version": 1` added as `withVersion` places
 * it, changing nothing else: one line, at the indentation of the first key, after the `{` line or
 * the `$schema` line. When the file isn't laid out so (one line, say), the config as JSON.stringify
 * writes it. Either way the result parses to `withVersion(raw)`, keys in order.
 */
export function versionedText(text, raw) {
  const expected = JSON.stringify(withVersion(raw));
  const open = /^(\uFEFF?\s*\{[ \t]*)(\r?\n)([ \t]+)(?=")/.exec(text);
  if (open) {
    const [head, , eol, indent] = open;
    let at = head.length - indent.length;
    if (expected.startsWith('{"$schema"')) {
      const line = /^[ \t]+"\$schema"[ \t]*:[ \t]*"(?:[^"\\\r\n]|\\.)*"[ \t]*,[ \t]*\r?\n/.exec(text.slice(at));
      at = line ? at + line[0].length : -1;
    }
    if (at >= 0) {
      const candidate = `${text.slice(0, at)}${indent}"version": 1,${eol}${text.slice(at)}`;
      try {
        if (JSON.stringify(JSON.parse(candidate.replace(/^\uFEFF/, ""))) === expected) return candidate;
      } catch {
        // Not laid out as expected: written whole below.
      }
    }
  }
  return `${JSON.stringify(withVersion(raw), null, 2)}\n`;
}

/**
 * `raw` (a config of version `from`) migrated to version `to`: `{ config, steps }`, where `steps`
 * lists the versions it left ([1] for 1 → 2). Throws when a step is missing: a gap in the chain
 * is a bug, never a config to pass through unchanged.
 */
export function migrateConfig(raw, { from, to, migrations = MIGRATIONS }) {
  let config = structuredClone(raw);
  const steps = [];
  for (let version = from; version < to; version++) {
    const step = migrations[version];
    if (typeof step !== "function") throw new Error(`there is no migration from version ${version}`);
    config = step(config);
    if (!isObject(config) || config.version !== version + 1) {
      throw new Error(`the migration from version ${version} didn't produce version ${version + 1}`);
    }
    steps.push(version);
  }
  return { config, steps };
}

/**
 * `versions` (the config versions this ci-kit reads), `migrations` and `check` (the validator,
 * which throws on a config that doesn't load) stand in for the real ones in tests.
 */
export function runMigrate({
  argv = [],
  root: cwd = process.cwd(),
  out = STDIO.out,
  err = STDIO.err,
  versions = CONFIG_VERSIONS,
  migrations = MIGRATIONS,
  check = normalizeConfig,
} = {}) {
  const { options, error } = parseArgs(argv, { values: ["root", "config", "to"], flags: ["dry-run", "json"] });
  const latest = Math.max(...versions);
  const usage = (message) => {
    err(`ci-kit migrate: ${printable(message)}`);
    err(MIGRATE_USAGE);
    return EXIT.usage;
  };
  if (error) return usage(error);
  let path;
  try {
    path = repositoryPath(options.config ?? DEFAULT_CONFIG_PATH);
  } catch {
    return usage("--config must be a plain path inside the repository");
  }
  const to = options.to === undefined ? latest : /^[1-9][0-9]{0,5}$/.test(options.to) ? Number(options.to) : NaN;
  if (!versions.includes(to)) return usage(`--to must be a version this ci-kit reads: ${versions.join(", ")}`);
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const dryRun = options["dry-run"] === true;
  const base = { version: contractOf("migrate"), config: path, dryRun };

  const stop = (code, message, extra = {}) => {
    if (options.json) {
      out(jsonText({ ...base, ok: false, ...extra, error: printable(message) }));
    } else {
      err(`ci-kit migrate: ${printable(message)}`);
    }
    return code;
  };

  let text;
  try {
    text = readTarget(root, path);
  } catch (problem) {
    return stop(
      EXIT.environment,
      problem.code === "EUNSAFE" ? problem.message : `${path} can't be read (${problem.code ?? "error"})`
    );
  }
  if (text === null) return stop(EXIT.config, `there is no ${path}: ci-kit init writes one`);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (problem) {
    return stop(EXIT.config, `${path} is not valid JSON (${problem.message})`);
  }
  if (!isObject(raw)) return stop(EXIT.config, `${path} must be a JSON object`);
  const from = declaredVersion(raw);
  if (!Number.isInteger(from) || from < 1) {
    return stop(EXIT.config, `${path} has a version that isn't a positive integer`);
  }
  if (from > latest) {
    return stop(EXIT.config, `${path} is version ${from}, newer than this ci-kit reads (${versions.join(", ")})`, {
      from,
    });
  }
  if (to < from) return usage(`${path} is version ${from}: migrate doesn't go back to ${to}`);
  const legacy = !Object.hasOwn(raw, "version");
  // A legacy config is checked as it will be written, with "version": 1 (ci-kit 2.0 reads no other).
  const declared = legacy ? withVersion(raw) : raw;
  try {
    check(declared);
  } catch (problem) {
    return stop(
      EXIT.config,
      legacy
        ? `${path} has no version key and doesn't load as "version": 1, so it isn't migrated: ${problem.message} (ci-kit validate shows each place)`
        : `${path} doesn't load, so it isn't migrated: ${problem.message}`,
      { from, to }
    );
  }

  let migrated;
  try {
    migrated = migrateConfig(declared, { from, to, migrations });
  } catch (problem) {
    return stop(EXIT.environment, problem.message, { from, to });
  }
  try {
    check(migrated.config);
  } catch (problem) {
    return stop(EXIT.config, `the migrated config wouldn't load, so nothing is written: ${problem.message}`, {
      from,
      to,
    });
  }

  let files = [];
  if (migrated.steps.length > 0 || legacy) {
    const migratedText =
      migrated.steps.length > 0 ? `${JSON.stringify(migrated.config, null, 2)}\n` : versionedText(text, raw);
    try {
      files = applyWrites(root, [planWrite(root, path, migratedText, { replace: true })], { dryRun });
    } catch (problem) {
      return stop(EXIT.environment, problem.message, { from, to, files: problem.files ?? [] });
    }
  }
  const notes = [
    ...(migrated.steps.length === 0 && !legacy ? [`${path} is already version ${to}: nothing to migrate`] : []),
    ...(legacy
      ? [
          `${path} has no version key (legacy version 1, which ci-kit 2.0 refuses): ${dryRun ? "would add" : "added"} "version": 1. ` +
            "Merge it while CI still runs ci-kit 1.4.0 or later, then upgrade to 2.0 (docs/MIGRATING-2.0.md)",
        ]
      : []),
  ];
  const document = { ...base, ok: true, from, to, legacy, steps: migrated.steps, files, notes };
  if (options.json) {
    out(jsonText(document));
    return EXIT.ok;
  }
  for (const file of files) {
    out(
      printable(
        `${file.written ? "migrated" : dryRun ? "would migrate" : file.action} ${file.path} (version ${from} → ${to})`
      )
    );
    // The diff holds the config's text: each line is made printable on its own, as upgrade does.
    if (file.diff) for (const line of file.diff.trimEnd().split(/\r?\n/)) out(printable(line));
  }
  for (const note of notes) out(`note: ${printable(note)}`);
  return EXIT.ok;
}
