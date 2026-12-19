// Helpers for the convention commands' tests: run the CLI or a runner, check a --json document
// against its schema (closed), and compare it with its golden file in test/fixtures/cli/.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contractOf, schemaOf } from "../src/cli.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

export const ROOT = join(import.meta.dirname, "..");
export const CLI = join(ROOT, "bin/ci-kit.mjs");
export const GOLDEN = join(import.meta.dirname, "fixtures/cli");
export const temp = () => mkdtempSync(join(tmpdir(), "ci-kit-conv-"));

/** Runs the CLI: { status, stdout, stderr }. */
export function cli(args, { cwd = ROOT, env = {}, timeout } = {}) {
  // `timeout` (ms), when given, kills a run that blocks: its status is then null.
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
    ...(timeout === undefined ? {} : { timeout }),
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A command's runner with its output captured: { code, out, err, json }. */
export async function capture(run, options) {
  const out = [];
  const err = [];
  const code = await run({ ...options, out: (line) => out.push(line), err: (line) => err.push(line) });
  const text = out.join("\n");
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { code, out: text, err: err.join("\n"), json };
}

/** `schema` with every object closed: a golden may not carry a property the schema doesn't name. */
export function closed(schema) {
  if (Array.isArray(schema)) return schema.map(closed);
  if (!schema || typeof schema !== "object") return schema;
  const copy = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, closed(value)]));
  if (copy.properties && copy.additionalProperties === undefined && !schema.anyOf) {
    copy.additionalProperties = false;
  }
  return copy;
}

/** The --json documents of `command` hold to its schema, closed: nothing undocumented. */
export function assertContract(command, document) {
  const schema = loadSchema(schemaOf(command));
  assert.equal(document.version, contractOf(command));
  assert.deepEqual(validate(document, schema), [], `${command} against its schema`);
  // anyOf branches only add requirements, so the closed check reads the top-level properties.
  const names = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(document)) assert.ok(names.has(key), `${command}: ${key} isn't in the schema`);
  const strict = closed({ ...schema, anyOf: undefined });
  delete strict.anyOf;
  assert.deepEqual(validate(document, strict), [], `${command} against its closed schema`);
}

/** Compares `value` with test/fixtures/cli/<name>.json (UPDATE_GOLDEN=1 rewrites it). */
export function assertGolden(name, value) {
  const path = join(GOLDEN, `${name}.json`);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN) {
    mkdirSync(GOLDEN, { recursive: true });
    writeFileSync(path, text);
  }
  assert.equal(text, readFileSync(path, "utf8"));
}

/** A git repository holding `files`, with one commit. */
export function gitRepository(files) {
  const root = temp();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  for (const key of Object.keys(env))
    if (key.startsWith("GIT_") && !/^GIT_(AUTHOR|COMMITTER)_/.test(key)) delete env[key];
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "init");
  return root;
}
