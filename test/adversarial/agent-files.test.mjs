/**
 * Threat: with `markdownOnly` on, a pull request changes only an agent instruction file (one of
 * the newer tools', or AGENTS.md in another case). The plan calls it Markdown-only and skips the
 * always-run jobs, where the agent audit runs, so instructions an agent will act on go unchecked.
 * Defence: agent instruction files are never Markdown-only, matched without regard to case, and
 * the list covers the current agent tools (RULES.md rule 24, #15).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG } from "../helpers.mjs";
import { judge, needsFor, plan } from "./attack.mjs";

const FILES = [
  "AGENT.md",
  "Agents.md",
  "agents.md",
  "apps/api/Claude.md",
  "GEMINI.MD",
  ".github/agents/release.md",
  ".github/chatmodes/plan.chatmode.md",
  ".github/COPILOT-INSTRUCTIONS.md",
  ".gemini/styleguide.md",
  ".junie/guidelines.md",
  ".kiro/steering/tech.md",
  ".clinerules/01-style.md",
  ".roo/rules-code/style.md",
  ".codex/AGENTS.md",
  ".amazonq/rules/review.md",
  ".continue/rules/review.md",
];

describe("adversarial: agent instruction files", () => {
  for (const file of FILES) {
    it(`a pull request changing only ${file} still runs the always-run jobs`, () => {
      const planned = plan(CONFIG, [file]);
      assert.notEqual(planned.mode, "markdown");
      assert.equal(judge(CONFIG, needsFor(CONFIG, planned, { build: { result: "skipped" } })), false);
    });
  }

  it("a name with a newline under an instruction directory is still an instruction file", () => {
    for (const file of [".claude/rules/new\nrule.md", ".github/agents/a\nb.md"]) {
      assert.notEqual(plan(CONFIG, [file]).mode, "markdown", JSON.stringify(file));
    }
  });

  it("still skips plain documentation", () => {
    assert.equal(plan(CONFIG, ["docs/agents-overview.md"]).mode, "markdown");
  });
});
