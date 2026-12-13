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

import { readCheckoutFile } from "./adapters/reader.mjs";
import { resolve } from "node:path";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import {
  DEFAULT_CONFIG_PATH,
  LEGACY_CONFIG_NOTICE,
  MAX_CONFIG_BYTES,
  normalizeConfig,
  repositoryPath,
} from "./config.mjs";
import { workflowCommand } from "./encode.mjs";
import { loadSchema, validate as checkSchema } from "./json-schema.mjs";

export const VALIDATE_USAGE = usageText("ci-kit validate [--root <dir>] [--config <path>] [--json]");

export const CONFIG_SCHEMA = "ci-kit.config.v1.json";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const escapeToken = (token) => String(token).replaceAll("~", "~0").replaceAll("/", "~1");
const pointerTo = (tokens) => tokens.map((token) => `/${escapeToken(token)}`).join("");

/** Whether `token` names a value in `at`: an own key of an object, an index of an array (RFC 6901). */
const holds = (at, token) =>
  isObject(at)
    ? Object.hasOwn(at, token)
    : Array.isArray(at) && /^(0|[1-9]\d*)$/.test(token) && Number(token) < at.length;

/** The longest prefix of `tokens` that names a value in `raw`: `{ found, at }`, the tokens and the value. */
function walk(raw, tokens) {
  const found = [];
  let at = raw;
  for (const token of tokens) {
    if (!holds(at, token)) break;
    found.push(token);
    at = at[token];
  }
  return { found, at };
}

/** The longest prefix of `tokens` that names a value in `raw`, as a pointer ("" when none). */
const existingPointer = (raw, tokens) => pointerTo(walk(raw, tokens).found);

/**
 * A validator path (`jobs.test`, `components[0].include`) walked through `raw`, then `extra`
 * tokens, as a pointer to the deepest value that exists. A key may hold a `.` (`workspaceInputs`
 * keys are paths): at each object the longest key the path goes on with is the one it names.
 */
function pathPointer(raw, path, extra = []) {
  const found = [];
  let at = raw;
  let rest = path;
  while (rest !== "") {
    let token;
    if (Array.isArray(at)) {
      token = /^\[(0|[1-9]\d*)\](?=[.[]|$)/.exec(rest)?.[1];
      if (token === undefined || !holds(at, token)) break;
      rest = rest.slice(token.length + 2);
    } else if (isObject(at)) {
      token = Object.keys(at)
        .filter((key) => key !== "" && rest.startsWith(key) && /^([.[]|$)/.test(rest.slice(key.length)))
        .sort((a, b) => b.length - a.length)[0];
      if (token === undefined) break;
      rest = rest.slice(token.length);
    } else {
      break;
    }
    found.push(token);
    at = at[token];
    if (rest.startsWith(".")) rest = rest.slice(1);
  }
  return pointerTo(rest === "" ? [...found, ...walk(at, extra).found] : found);
}

/** The index of `name`'s second occurrence in `list` when `twice`, else its first. */
const indexIn = (list, name, twice) => {
  if (!Array.isArray(list)) return "";
  const first = list.indexOf(name);
  return String(twice ? list.indexOf(name, first + 1) : first);
};

// The group a job name was found in a second time (never `jobs`, the first one read), and where
// that group's names are. `twice` is a name listed twice in the same group: the second one failed.
const GROUP_POINTERS = {
  alwaysRun: (raw, name, twice) => ["alwaysRun", indexIn(raw.alwaysRun, name, twice)],
  "release.jobs": (raw, name, twice) => ["release", "jobs", indexIn(raw.release?.jobs, name, twice)],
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
  match = /^job "(.*)" is in both (\S+) and (\S+)$/.exec(message);
  if (match && GROUP_POINTERS[match[3]]) {
    return existingPointer(raw, GROUP_POINTERS[match[3]](raw, match[1], match[2] === match[3]));
  }
  match = /^manual\.jobs names "(.*)", /.exec(message);
  if (match) return existingPointer(raw, ["manual", "jobs", indexIn(raw.manual?.jobs, match[1], false)]);
  if (message.startsWith('only one job may claim the "*" workspace')) return existingPointer(raw, ["jobs"]);
  match = /^([A-Za-z$][\w$-]*(?:\.[\w$-]+|\[\d+\])*)(?=[ :])(?: has unknown key "(.*)")?/.exec(message);
  if (!match) return "";
  return pathPointer(raw, match[1], match[2] === undefined ? [] : [match[2]]);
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
    err(`ci-kit validate: ${printable(error ?? "--config must be a plain path inside the repository")}`);
    err(VALIDATE_USAGE);
    return EXIT.usage;
  }
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const document = (verdict) => ({ version: contractOf("validate"), config: path, ...verdict });

  // Read as the plan reads the checkout's config (#106, P3): no symbolic link on the path, a
  // regular file, at most MAX_CONFIG_BYTES. Absent is null; a missing root throws ENOENT.
  let text;
  try {
    text = readCheckoutFile(root, path, { maxBytes: MAX_CONFIG_BYTES });
    if (text === null) throw Object.assign(new Error("absent"), { code: "ENOENT" });
  } catch (problem) {
    const missing = problem.code === "ENOENT";
    const message = missing
      ? "there is no config here: ci-kit init writes one"
      : `can't be read (${problem.code ?? problem.message ?? "error"})`;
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
      out(workflowCommand(kind, printable(`${at}${problem.message}`), { file: path, title: "ci-kit validate" }));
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
      out(printable(`validate: ${path} is valid (${which}${warned}).`));
      // The 1.x deprecation notice (#44), in the text output only: the JSON document is unchanged.
      if (verdict.declaredVersion === null) out(printable(`validate: ${LEGACY_CONFIG_NOTICE}`));
    }
  }
}
