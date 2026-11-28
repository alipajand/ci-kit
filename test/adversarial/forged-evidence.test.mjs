/**
 * Threat: the plan job reports well-formed outputs that fit the event but don't match the change:
 * a plan made from the head's config while the judge reads the base's, or outputs written by an
 * edited plan step. The judge checks outputs against the event, not against the change, so it
 * accepts them.
 * Defence, partial: lint `config-source` (the plan and result steps read the same source) and
 * `plan-isolation` (nothing runs before the plan) keep an unedited workflow honest. An edited
 * workflow is the workflow-edits limitation, covered by code-owner review. Binding the verdict
 * to a digest of the config and the changed files is #26.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../../src/config.mjs";
import { FIXTURE_TEXT, judge, needsFor, plan } from "./attack.mjs";

const BASE = parseConfig(FIXTURE_TEXT);

describe("adversarial: forged evidence", () => {
  it("limitation (#26): a plan made from a narrower config passes a judge reading the base's", () => {
    const raw = JSON.parse(FIXTURE_TEXT);
    raw.jobs["test-api"] = { paths: ["never/**"] };
    const head = parseConfig(JSON.stringify(raw));
    const change = ["apps/api/a.ts"];
    assert.equal(plan(BASE, change).jobs["test-api"], true, "the base's plan needs test-api");
    assert.equal(judge(BASE, needsFor(BASE, plan(head, change))), true, "accepted: #26 closes this");
  });

  it("limitation (#26): a forged Markdown-only plan passes with nothing run", () => {
    const needs = needsFor(BASE, plan(BASE, ["apps/web/a.tsx"]));
    const outputs = needs[BASE.planJob].outputs;
    for (const job of Object.keys(BASE.jobs)) {
      outputs[job] = "false";
      needs[job] = { result: "skipped" };
    }
    outputs.mode = "markdown";
    needs.build = { result: "skipped" };
    assert.equal(judge(BASE, needs), true, "accepted: #26 closes this");
  });
});
