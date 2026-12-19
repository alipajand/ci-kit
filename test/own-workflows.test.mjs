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

/** The lines of `event:` in an `on:` block: the keys it gives, up to the next event. */
function eventLines(block, event) {
  const at = block.indexOf(`  ${event}:`);
  assert.notEqual(at, -1, `the workflow runs on ${event}`);
  const end = block.findIndex((line, index) => index > at && /^ {2}\S/.test(line));
  return block.slice(at + 1, end === -1 ? block.length : end);
}

/**
 * The filters `event:` gives, by key: every `branches`, `branches-ignore`, `paths`, `paths-ignore`,
 * `tags` and `tags-ignore` under it, in whatever form its value is written. An event that runs
 * for every branch gives none.
 */
function filtersOf(block, event) {
  return eventLines(block, event)
    .map((line) => /^ {4}((?:branches|paths|tags)(?:-ignore)?)\s*:/.exec(line)?.[1])
    .filter(Boolean);
}

/**
 * The `branches:` flow list under `event:`, or null when it gives no `branches` key. A `branches`
 * this reader can't read (a block list, a trailing comment) fails the test: it is never read as
 * "no filter".
 */
function branchesOf(block, event) {
  const line = eventLines(block, event).find((entry) => /^ {4}branches\s*:/.test(entry));
  if (line === undefined) return null;
  const list = /^ {4}branches: \[(.*)\]$/.exec(line);
  assert.ok(list, `${event}'s branches is a flow list on one line, which this test reads: ${line.trim()}`);
  return list[1].split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""));
}

describe("this repository's workflows", () => {
  it("ci.yml runs on a push to main and to every next/* release lane", () => {
    assert.deepEqual(branchesOf(triggers("ci.yml"), "push"), LANES);
    assert.deepEqual(filtersOf(triggers("ci.yml"), "push"), ["branches"]);
  });

  it("ci.yml runs on every pull request, whatever its base", () => {
    assert.deepEqual(filtersOf(triggers("ci.yml"), "pull_request"), []);
  });

  it("codeql.yml runs on pushes to, and pull requests into, main and every next/* release lane", () => {
    const block = triggers("codeql.yml");
    assert.deepEqual(branchesOf(block, "push"), LANES);
    assert.deepEqual(branchesOf(block, "pull_request"), LANES);
    // No other filter narrows either event: a branches-ignore or paths next to the list would.
    assert.deepEqual(filtersOf(block, "push"), ["branches"]);
    assert.deepEqual(filtersOf(block, "pull_request"), ["branches"]);
  });

  it("reads a filter that names one branch, and an event without one (the reader's controls)", () => {
    const block = ["  pull_request:", "    types: [opened]", "  push:", "    branches: [main]"];
    assert.deepEqual(branchesOf(block, "push"), ["main"]);
    assert.equal(branchesOf(block, "pull_request"), null);
    assert.deepEqual(filtersOf(block, "pull_request"), []);
    assert.deepEqual(filtersOf(block, "push"), ["branches"]);
  });

  it("never reads a filter it can't parse as no filter (#156 review)", () => {
    // Each of these narrows the event. filtersOf sees the key whatever its value's form, and
    // branchesOf fails on a branches it can't read instead of returning null.
    const ignore = ["  pull_request:", "    branches-ignore: [main]"];
    assert.deepEqual(filtersOf(ignore, "pull_request"), ["branches-ignore"]);
    assert.equal(branchesOf(ignore, "pull_request"), null);
    const blockList = ["  pull_request:", "    branches:", "      - main", "  push:", "    paths: [src/**]"];
    assert.deepEqual(filtersOf(blockList, "pull_request"), ["branches"]);
    assert.deepEqual(filtersOf(blockList, "push"), ["paths"]);
    assert.throws(() => branchesOf(blockList, "pull_request"), /is a flow list on one line/);
    const commented = ["  push:", "    branches: [main] # the default branch", "    tags-ignore : [v*]"];
    assert.deepEqual(filtersOf(commented, "push"), ["branches", "tags-ignore"]);
    assert.throws(() => branchesOf(commented, "push"), /is a flow list on one line/);
  });
});
