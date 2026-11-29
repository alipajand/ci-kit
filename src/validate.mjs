/**
 * `ci-kit validate`: whether the config loads, with the same validator the plan uses (#21), and
 * where each problem is, as a JSON pointer into the config (#16). Reads one file and nothing else.
 * Exits 0 when the config is valid, 3 when it isn't (or isn't there), 4 when it can't be read, 2
 * on a usage error.
 *
 * Two checks run on the parsed config. The validator (`normalizeConfig`) gives the verdict: it is
 * what the plan runs, including the rules across fields no schema can express. The published
 * schema (schema/ci-kit.config.v1.json) gives exact pointers. A config with a `version` key is
 * held to both, so a schema error is an error. A legacy config (no `version`) is read leniently
 * by the plan, so there a schema error that the validator accepts is a warning: it still loads,
 * and adding `version` would make it fail.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, normalizeConfig, repositoryPath } from "./config.mjs";
import { escapeData, escapeProperty } from "./github.mjs";
import { loadSchema, validate as checkSchema } from "./json-schema.mjs";

export const VALIDATE_USAGE = usageText("ci-kit validate [--root <dir>] [--config <path>] [--json]");

export const CONFIG_SCHEMA = "ci-kit.config.v1.json";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const escapeToken = (token) => String(token).replaceAll("~", "~0").replaceAll("/", "~1");
const pointerTo = (tokens) => tokens.map((token) => `/${escapeToken(token)}`).join("");

/** The longest prefix of `tokens` that names a value in `raw`, as a pointer ("" when none). */
function existingPointer(raw, tokens) {
  const found = [];
  let at = raw;
  for (const token of tokens) {
    const key = Array.isArray(at) && /^\d+$/.test(token) ? Number(token) : token;
    if (!(isObject(at) || Array.isArray(at)) || !Object.hasOwn(at, key)) break;
    found.push(token);
    at = at[key];
  }
  return pointerTo(found);
}

/** `jobs.test`, `components[0].include` → its tokens. */
const pathTokens = (path) => path.split(/\.|\[(\d+)\]/).filter((token) => token !== undefined && token !== "");

// The group a job name was found in a second time (never `jobs`, the first one read), and where
// that group's names are.
const GROUP_POINTERS = {
  alwaysRun: (raw, name) => ["alwaysRun", String(raw.alwaysRun?.indexOf?.(name) ?? "")],
  "release.jobs": (raw, name) => ["release", "jobs", String(raw.release?.jobs?.indexOf?.(name) ?? "")],
  planJob: () => ["planJob"],
  resultJob: () => ["resultJob"],
};

/**
 * Where the validator's `message` points in `raw`: a JSON pointer, as precise as the message and
 * the config allow. A message that names no place in the config points at the whole document
 * (""). Only places that exist in `raw` are named, so a pointer always resolves.
 */
export function validatorPointer(message, raw) {
  let match = /^unknown key "(.*)"$/.exec(message);
  if (match) return existingPointer(raw, [match[1]]);
  match = /^job "(.*)" is in both \S+ and (\S+)$/.exec(message);
  if (match && GROUP_POINTERS[match[2]]) return existingPointer(raw, GROUP_POINTERS[match[2]](raw, match[1]));
  match = /^manual\.jobs names "(.*)", /.exec(message);
  if (match) return existingPointer(raw, ["manual", "jobs", String(raw.manual?.jobs?.indexOf?.(match[1]) ?? "")]);
  if (message.startsWith('only one job may claim the "*" workspace')) return existingPointer(raw, ["jobs"]);
  match = /^([A-Za-z$][\w$-]*(?:\.[\w$-]+|\[\d+\])*)(?=[ :])(?: has unknown key "(.*)")?/.exec(message);
  if (!match) return "";
  return existingPointer(raw, [...pathTokens(match[1]), ...(match[2] === undefined ? [] : [match[2]])]);
}

/**
 * The verdict on configuration `text`: `{ ok, declaredVersion, errors, warnings }`, each problem
 * `{ pointer, message, source }` with `source` one of `json` (it doesn't parse), `validator` (the
 * plan's validator rejects it) or `schema` (the published schema does). `declaredVersion` is the
 * config's `version` key when it loads with one, else null. `schema` stands in for the published
 * schema in tests.
 */
export function validateConfigText(text, { schema = loadSchema(CONFIG_SCHEMA) } = {}) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      declaredVersion: null,
      errors: [{ pointer: "", message: `not valid JSON (${error.message})`, source: "json" }],
      warnings: [],
    };
  }
  const schemaProblems = checkSchema(raw, schema).map(({ pointer, message }) => ({
    pointer,
    message,
    source: "schema",
  }));
  let validatorProblem = null;
  let config = null;
  try {
    config = normalizeConfig(raw);
  } catch (error) {
    const message = error.message.replace(/^ci-kit config: /, "");
    validatorProblem = { pointer: validatorPointer(message, raw), message, source: "validator" };
  }
  const versioned = isObject(raw) && Object.hasOwn(raw, "version");
  // The validator's message, unless the schema already says the same thing at the same place.
  const fromValidator =
    validatorProblem &&
    !schemaProblems.some(
      (problem) => problem.pointer === validatorProblem.pointer && problem.message === validatorProblem.message
    )
      ? [validatorProblem]
      : [];
  if (validatorProblem || versioned) {
    const errors = [...schemaProblems, ...fromValidator];
    return {
      ok: errors.length === 0,
      declaredVersion: errors.length === 0 ? config.version : null,
      errors,
      warnings: [],
    };
  }
  return { ok: true, declaredVersion: null, errors: [], warnings: schemaProblems };
}

export function runValidate({ argv = [], root: cwd = process.cwd(), out = STDIO.out, err = STDIO.err } = {}) {
  const { options, error } = parseArgs(argv, { values: ["root", "config"], flags: ["json"] });
  let path;
  if (!error) {
    try {
      path = repositoryPath(options.config ?? DEFAULT_CONFIG_PATH);
    } catch {
      path = undefined;
    }
  }
  if (error || path === undefined) {
    err(`ci-kit validate: ${error ?? "--config must be a plain path inside the repository"}`);
    err(VALIDATE_USAGE);
    return EXIT.usage;
  }
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const document = (verdict) => ({ version: contractOf("validate"), config: path, ...verdict });

  let text;
  try {
    text = readFileSync(resolve(root, path), "utf8");
  } catch (problem) {
    const missing = problem.code === "ENOENT";
    const message = missing
      ? "there is no config here: ci-kit init writes one"
      : `can't be read (${problem.code ?? "error"})`;
    report({ ok: false, declaredVersion: null, errors: [{ pointer: "", message, source: "file" }], warnings: [] });
    return missing ? EXIT.config : EXIT.environment;
  }
  const verdict = validateConfigText(text);
  report(verdict);
  return verdict.ok ? EXIT.ok : EXIT.config;

  function report(verdict) {
    if (options.json) {
      out(jsonText(document(verdict)));
      return;
    }
    const line = (kind, problem) => {
      const at = problem.pointer === "" ? "" : `${problem.pointer}: `;
      out(
        `::${kind} file=${escapeProperty(path)},title=ci-kit validate::${escapeData(printable(`${at}${problem.message}`))}`
      );
    };
    for (const problem of verdict.errors) line("error", problem);
    for (const problem of verdict.warnings) line("warning", problem);
    if (verdict.ok) {
      const which =
        verdict.declaredVersion === null ? "legacy version 1, no version key" : `version ${verdict.declaredVersion}`;
      const warned =
        verdict.warnings.length === 0
          ? ""
          : `; ${verdict.warnings.length} schema warning(s), which "version": 1 would make errors`;
      out(`validate: ${path} is valid (${which}${warned}).`);
    }
  }
}
