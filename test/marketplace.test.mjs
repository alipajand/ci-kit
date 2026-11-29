import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readActionMetadata } from "./action-metadata.mjs";

const ROOT = join(import.meta.dirname, "..");
const COMMANDS = ["plan", "result", "merge-conflict", "lint"];
const TEMPLATE_PATH = join(ROOT, "docs/marketplace/action.template.yml");
const TEMPLATE_TEXT = readFileSync(TEMPLATE_PATH, "utf8");
const TEMPLATE = readActionMetadata(TEMPLATE_TEXT);
const ACTIONS = Object.fromEntries(
  COMMANDS.map((command) => [command, readActionMetadata(readFileSync(join(ROOT, command, "action.yml"), "utf8"))])
);

describe("Marketplace listing template (docs/DISTRIBUTION.md, option B)", () => {
  it("is a composite action with the decided branding", () => {
    assert.equal(TEMPLATE.using, "composite");
    assert.equal(TEMPLATE.name, "ci-kit change-aware CI");
    assert.deepEqual(TEMPLATE.branding, { icon: "check-circle", color: "green" });
  });

  it("takes every input of the four actions, with the same defaults", () => {
    const expected = new Set(["command"]);
    for (const [command, action] of Object.entries(ACTIONS)) {
      for (const [name, input] of Object.entries(action.inputs)) {
        expected.add(name);
        assert.ok(TEMPLATE.inputs[name], `${command} input ${name} is missing from the template`);
        // `needs` is required by result only, so the template can't require it.
        const want = input.required === "true" ? "" : input.default;
        assert.equal(TEMPLATE.inputs[name].default, want, `${name} default`);
        assert.equal(TEMPLATE.inputs[name].required, "false", `${name} must be optional in the template`);
      }
    }
    assert.deepEqual(Object.keys(TEMPLATE.inputs).sort(), [...expected].sort());
    assert.equal(TEMPLATE.inputs.command.required, "true");
  });

  it("exposes every output of the four actions, mapped from its command's step", () => {
    const expected = {};
    for (const [command, action] of Object.entries(ACTIONS)) {
      for (const name of Object.keys(action.outputs)) {
        expected[name] = `\${{ steps.${command}.outputs.${name} }}`;
      }
    }
    assert.deepEqual(
      Object.fromEntries(Object.entries(TEMPLATE.outputs).map(([name, output]) => [name, output.value])),
      expected
    );
  });

  it("runs one step per command, pinned to the release SHA, passing every input through", () => {
    const [check, ...commandSteps] = TEMPLATE.steps;
    assert.equal(check.name, "Check the command");
    assert.ok(!("uses" in check));
    assert.deepEqual(
      commandSteps.map((step) => step.id),
      COMMANDS
    );
    for (const step of commandSteps) {
      assert.equal(step.if, `inputs.command == '${step.id}'`);
      assert.equal(step.uses, `alipajand/ci-kit/${step.id}@CI_KIT_SHA # CI_KIT_VERSION`);
      const passed = Object.fromEntries(
        Object.keys(ACTIONS[step.id].inputs).map((name) => [name, `\${{ inputs.${name} }}`])
      );
      assert.deepEqual(step.with, passed, `${step.id} inputs`);
    }
  });

  it("fails closed on an unknown command, without printing it", () => {
    const script = TEMPLATE_TEXT.slice(TEMPLATE_TEXT.indexOf('case "$COMMAND" in'), TEMPLATE_TEXT.indexOf("esac"));
    assert.match(script, /plan \| result \| merge-conflict \| lint\) ;;/);
    assert.match(script, /\*\)\n\s+echo "::error::command must be plan, result, merge-conflict or lint\."\n\s+exit 1/);
    assert.doesNotMatch(script, /echo[^\n]*\$COMMAND/);
  });

  it("keeps expressions out of descriptions, and the template can't be used as an action here", () => {
    for (const [name, entry] of [...Object.entries(TEMPLATE.inputs), ...Object.entries(TEMPLATE.outputs)]) {
      assert.doesNotMatch(entry.description, /\$\{\{/, name);
    }
    assert.ok(!TEMPLATE_PATH.endsWith("action.yml") && !TEMPLATE_PATH.endsWith("action.yaml"));
  });
});
