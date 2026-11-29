/**
 * Threat: the pull request edits the workflow it runs under: drops a job from the result job's
 * `needs`, removes `if: always()`, weakens a planned job's `if:`, renames the result job, or
 * trims a matrix.
 * Defence, partial: lint catches the wiring edits, and the judge fails a required job that is
 * missing from `needs`. But GitHub runs the pull request's own copy of the workflow, lint step
 * included, so ci-kit can't stop the pull request from rewriting it. The control is review:
 * CODEOWNERS on .github/ with required code-owner review (RULES.md rule 28), or a workflow the
 * organization requires (#24).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { normalizeConfig } from "../../src/config.mjs";
import { lintWorkflow } from "../../src/lint.mjs";
import { CONFIG } from "../helpers.mjs";
import { judge, needsFor, plan } from "./attack.mjs";

const ROOT = join(import.meta.dirname, "../..");
const TEMPLATE = readFileSync(join(ROOT, "templates/.github/workflows/ci.yml"), "utf8");
const TEMPLATE_CONFIG = normalizeConfig(JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8")));

const rulesAfter = (from, to) => {
  assert.ok(TEMPLATE.includes(from), from);
  return lintWorkflow("ci.yml", TEMPLATE.replace(from, to), TEMPLATE_CONFIG).map((f) => f.rule);
};

describe("adversarial: workflow edits", () => {
  it("lint catches a job dropped from the result job's needs", () => {
    assert.ok(
      rulesAfter(
        "needs: [changes, build, agents, test-api, test-web, migrations, e2e]",
        "needs: [changes, build, agents, test-web, migrations, e2e]"
      ).includes("result-job")
    );
  });

  it("the judge fails a required job that is missing from needs", () => {
    const planned = plan(CONFIG, ["apps/api/a.ts"]);
    const needs = needsFor(CONFIG, planned);
    delete needs["test-api"];
    assert.equal(judge(CONFIG, needs), false);
  });

  it("lint catches a result job without always(), and a renamed one", () => {
    assert.ok(
      rulesAfter("  result:\n    name: CI result\n    if: always()\n", "  result:\n    name: CI result\n").includes(
        "result-job"
      )
    );
    assert.ok(
      rulesAfter("  result:\n    name: CI result\n", "  verdict:\n    name: CI result\n").includes("result-job")
    );
  });

  it("lint catches a planned job whose if: no longer fails open", () => {
    assert.ok(
      rulesAfter(
        "(needs.changes.result != 'success' || needs.changes.outputs.test-api != 'false')",
        "needs.changes.outputs.test-api == 'true'"
      ).includes("plan-guard")
    );
  });

  it("out of ci-kit's reach: a trimmed matrix still reports success (control: code-owner review, #24)", () => {
    // The judge sees one result per job, not per matrix entry, so a pull request that drops
    // entries from a job's matrix (or makes a job succeed without testing) passes. Lint, running
    // in the same edited workflow, can be removed too. Only review of .github/ stops this.
    const planned = plan(CONFIG, ["apps/api/a.ts"]);
    assert.equal(judge(CONFIG, needsFor(CONFIG, planned)), true);
  });
});
