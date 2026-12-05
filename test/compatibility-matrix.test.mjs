import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { cell, DOCUMENT, generate, workflowFacts } from "./compatibility.mjs";

const ROOT = join(import.meta.dirname, "..");

describe("compatibility matrix", () => {
  it(`${DOCUMENT} is up to date (node test/compatibility.mjs --write)`, () => {
    assert.equal(readFileSync(join(ROOT, DOCUMENT), "utf8"), generate());
  });

  it("reads its values from the sources", () => {
    const text = generate();
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.ok(text.includes(`Node.js \`${pkg.engines.node}\``), "the engines range");
    for (const action of ["plan", "result", "merge-conflict", "lint", "verify", "policy"]) {
      const using = /^\s+using:\s*(\S+)/m.exec(readFileSync(join(ROOT, action, "action.yml"), "utf8"))[1];
      assert.ok(text.includes(`| The \`${action}\` action | the runner's \`${using}\` |`), action);
    }
    // The fail-closed promise the table documents: no event outside pull_request plans fewer jobs.
    for (const event of ["merge_group", "workflow_dispatch", "schedule"]) {
      assert.ok(text.includes(`| ${event} | \`full\` | all |`), event);
    }
    assert.ok(text.includes("| **`needs`**,") || text.includes("**`needs`**"), "result's required input");
  });

  it("escapes a table cell's pipes and backslashes", () => {
    assert.equal(cell("a | b"), "a \\| b");
    assert.equal(cell("a \\| b"), "a \\\\\\| b");
    assert.equal(cell("C:\\path"), "C:\\\\path");
  });

  it("reads a Node matrix", () => {
    const text = [
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-24.04",
      "    strategy:",
      "      matrix:",
      '        node: [22, "24"]',
      "    steps:",
      "      - uses: actions/setup-node@0000000000000000000000000000000000000000 # v0",
      "        with:",
      "          node-version: ${{ matrix.node }}",
      "  release:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - with:",
      "          node-version: '24' # the release line",
    ].join("\n");
    assert.deepEqual(workflowFacts(text), { runners: ["ubuntu-24.04"], nodes: ["22", "24"] });
    assert.throws(() => workflowFacts("node-version: ${{ matrix.missing }}"), /no missing: \[\.\.\.\] list/);
  });
});
