// Where this repository's own CI runs. A merge into main or a next/* release lane (next/2.0, the
// 2.0 line) is verified again on the push: every job (ci.yml) and CodeQL (codeql.yml). A filter
// that lost a lane would leave it with its pull requests' runs only, and nothing else would fail.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const LANES = ["main", "next/**"];

/** The `on:` block of this repository's workflow `name`: its lines up to the next top-level key. */
function triggers(name) {
  const lines = readFileSync(join(ROOT, ".github", "workflows", name), "utf8").split(/\r?\n/);
  const start = lines.indexOf("on:");
  assert.notEqual(start, -1, `${name} has an on: block`);
  const end = lines.findIndex((line, index) => index > start && /^[A-Za-z]/.test(line));
  return lines.slice(start + 1, end === -1 ? lines.length : end);
}

/** The `branches:` flow list under `event:` in an `on:` block, or null when it gives none. */
function branchesOf(block, event) {
  const at = block.indexOf(`  ${event}:`);
  assert.notEqual(at, -1, `the workflow runs on ${event}`);
  for (const line of block.slice(at + 1)) {
    if (/^ {2}\S/.test(line)) break; // the next event
    const list = /^ {4}branches: \[(.*)\]\s*$/.exec(line);
    if (list) return list[1].split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""));
  }
  return null;
}

describe("this repository's workflows", () => {
  it("ci.yml runs on a push to main and to every next/* release lane", () => {
    assert.deepEqual(branchesOf(triggers("ci.yml"), "push"), LANES);
  });

  it("ci.yml runs on every pull request, whatever its base", () => {
    assert.equal(branchesOf(triggers("ci.yml"), "pull_request"), null);
  });

  it("codeql.yml runs on pushes to, and pull requests into, main and every next/* release lane", () => {
    const block = triggers("codeql.yml");
    assert.deepEqual(branchesOf(block, "push"), LANES);
    assert.deepEqual(branchesOf(block, "pull_request"), LANES);
  });

  it("reads a filter that names one branch, and an event without one (the reader's controls)", () => {
    const block = ["  pull_request:", "    types: [opened]", "  push:", "    branches: [main]"];
    assert.deepEqual(branchesOf(block, "push"), ["main"]);
    assert.equal(branchesOf(block, "pull_request"), null);
  });
});
