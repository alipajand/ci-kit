/**
 * Threat: the plan job reports well-formed outputs that fit the event but don't match the change:
 * a plan made from the head's config while the judge reads the base's, or outputs written by an
 * edited plan step. The judge checks outputs against the event, not against the change, so it
 * accepts them.
 * Defence: `plan-evidence: verify` binds the plan to this run, commit and config digest, so the
 * mixed-source plan below is unusable; `recompute` replans in the judge, so the forged
 * Markdown-only plan is too (test/plan-evidence.test.mjs runs both end to end). Lint
 * `config-source` and `plan-evidence` keep an unedited workflow wired for them.
 * Limitation: with `plan-evidence: off`, the 1.x default, the judge checks outputs against the
 * event only, as these tests pin. Either check is consistency, not authenticity: an edited result
 * step defeats it, which is the workflow-edits limitation (docs/TRUST_MODEL.md).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../../src/config.mjs";
import { FIXTURE_TEXT, judge, needsFor, plan } from "./attack.mjs";

const BASE = parseConfig(FIXTURE_TEXT);

describe("adversarial: forged evidence", () => {
  it("limitation with plan-evidence off: a plan made from a narrower config passes a judge reading the base's", () => {
    const raw = JSON.parse(FIXTURE_TEXT);
    raw.jobs["test-api"] = { paths: ["never/**"] };
    const head = parseConfig(JSON.stringify(raw));
    const change = ["apps/api/a.ts"];
    assert.equal(plan(BASE, change).jobs["test-api"], true, "the base's plan needs test-api");
    assert.equal(
      judge(BASE, needsFor(BASE, plan(head, change))),
      true,
      "accepted with off; verify and recompute fail it"
    );
  });

  it("limitation with plan-evidence off: a forged Markdown-only plan passes with nothing run", () => {
    const needs = needsFor(BASE, plan(BASE, ["apps/web/a.tsx"]));
    const outputs = needs[BASE.planJob].outputs;
    for (const job of Object.keys(BASE.jobs)) {
      outputs[job] = "false";
      needs[job] = { result: "skipped" };
    }
    outputs.mode = "markdown";
    needs.build = { result: "skipped" };
    assert.equal(judge(BASE, needs), true, "accepted with off; verify and recompute fail it");
  });
});
