/**
 * `ci-kit validate`: whether the config loads, with the same validator the plan uses (#21). Reads
 * one file and nothing else. Exits 0 when the config is valid, 3 when it isn't (or isn't there),
 * 4 when it can't be read, 2 on a usage error.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, normalizeConfig, repositoryPath } from "./config.mjs";
import { escapeData, escapeProperty } from "./github.mjs";

export const VALIDATE_USAGE = usageText("ci-kit validate [--root <dir>] [--config <path>] [--json]");

/**
 * The verdict on configuration `text`: `{ ok, declaredVersion, errors: [{ message }] }`.
 * `declaredVersion` is the config's `version` key when it has a supported one, else null (legacy
 * version 1, or not readable that far).
 */
export function validateConfigText(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, declaredVersion: null, errors: [{ message: `not valid JSON (${error.message})` }] };
  }
  try {
    const config = normalizeConfig(raw);
    return { ok: true, declaredVersion: Object.hasOwn(raw, "version") ? config.version : null, errors: [] };
  } catch (error) {
    return { ok: false, declaredVersion: null, errors: [{ message: error.message.replace(/^ci-kit config: /, "") }] };
  }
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
    const verdict = {
      ok: false,
      declaredVersion: null,
      errors: [
        {
          message: missing
            ? "there is no config here: ci-kit init writes one"
            : `can't be read (${problem.code ?? "error"})`,
        },
      ],
    };
    report(verdict);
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
    for (const problem of verdict.errors) {
      out(`::error file=${escapeProperty(path)},title=ci-kit validate::${escapeData(printable(problem.message))}`);
    }
    if (verdict.ok) {
      out(
        `validate: ${path} is valid (${verdict.declaredVersion === null ? "legacy version 1, no version key" : `version ${verdict.declaredVersion}`}).`
      );
    }
  }
}
