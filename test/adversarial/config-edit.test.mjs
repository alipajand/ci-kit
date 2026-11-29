/**
 * Threat: the pull request edits .github/ci-kit.json so its own change selects fewer jobs (a
 * job's paths pointed at nothing, or at another workspace), and CI result, reading the same
 * edited config, passes with the job skipped.
 * Defence: `config-source: base` plans and judges with the base commit's config (#14). The
 * source is an action input, so the config can't choose it.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { resolveConfig } from "../../src/config-source.mjs";
import { normalizeConfig, parseConfig } from "../../src/config.mjs";
import { FIXTURE_TEXT, judge, needsFor, plan } from "./attack.mjs";

const SHA = "b".repeat(40);
const BASE = parseConfig(FIXTURE_TEXT);
const CHANGE = ["apps/api/handler.ts"];

/** The head's config: the base's with `edit` applied to its raw JSON. */
function headText(edit) {
  const raw = JSON.parse(FIXTURE_TEXT);
  edit(raw);
  return JSON.stringify(raw);
}

/** A checkout whose config is `text`, standing in for the pull request's merge commit. */
function checkout(text) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-attack-config-"));
  mkdirSync(join(root, ".github"));
  writeFileSync(join(root, ".github/ci-kit.json"), text);
  return root;
}

const resolve = (root, source) =>
  resolveConfig({
    root,
    configPath: ".github/ci-kit.json",
    source,
    event: "pull_request",
    payload: { pull_request: { base: { sha: SHA } } },
    readAt: async () => ({ text: FIXTURE_TEXT, via: "git" }),
  });

const NARROWING = {
  "points the job's paths at nothing": (raw) => {
    raw.jobs["test-api"] = { paths: ["never/**"] };
  },
  "points the job at another workspace": (raw) => {
    raw.jobs["test-api"].workspaces = ["worker"];
  },
  "points the job at a workspace that doesn't exist": (raw) => {
    raw.jobs["test-api"].workspaces = ["nothing-here"];
  },
};

describe("adversarial: config edits", () => {
  for (const [attack, edit] of Object.entries(NARROWING)) {
    it(`a pull request that ${attack} can't skip test-api with config-source base`, async () => {
      const root = checkout(headText(edit));
      const head = (await resolve(root, "workspace")).config;
      assert.equal(plan(head, CHANGE).jobs["test-api"], false, "the edit narrows the head's own plan");
      assert.equal(judge(head, needsFor(head, plan(head, CHANGE))), true, "workspace: the bypass");

      const trusted = (await resolve(root, "base")).config;
      const planned = plan(trusted, CHANGE);
      assert.equal(planned.jobs["test-api"], true);
      assert.equal(judge(trusted, needsFor(trusted, planned)), true);
      assert.equal(judge(trusted, needsFor(trusted, planned, { "test-api": { result: "skipped" } })), false);
    });
  }

  it("a config can't choose where the config comes from", () => {
    for (const key of ["configSource", "config-source", "trusted"]) {
      assert.throws(() => normalizeConfig({ ...JSON.parse(FIXTURE_TEXT), [key]: "workspace" }), /unknown/i, key);
    }
  });

  it("no edit to the head's config changes a config-source base plan or verdict", async () => {
    const globs = fc.constantFrom("**", "apps/**", "apps/api/**", "never/**", "*.ts", ".github/**", "db/**");
    const edits = fc.record(
      {
        paths: fc.array(globs, { maxLength: 3 }),
        workspaces: fc.subarray(["api", "web", "worker", "*"]),
        noImpact: fc.array(globs, { maxLength: 3 }),
        alwaysRun: fc.boolean(),
        markdownOnly: fc.boolean(),
        broken: fc.boolean(),
      },
      { requiredKeys: [] }
    );
    const changes = fc.subarray(
      ["apps/api/a.ts", "apps/web/b.tsx", "db/migrations/1.sql", "docs/c.md", ".github/ci-kit.json"],
      {
        minLength: 1,
      }
    );
    const expected = (files) => {
      const planned = plan(BASE, files);
      return { planned, verdict: judge(BASE, needsFor(BASE, planned, { "test-api": { result: "skipped" } })) };
    };
    await fc.assert(
      fc.asyncProperty(edits, changes, async (edit, files) => {
        const text = edit.broken
          ? "{"
          : headText((raw) => {
              if (edit.paths || edit.workspaces) {
                raw.jobs["test-api"] = { paths: edit.paths ?? [], workspaces: edit.workspaces ?? [] };
              }
              if (edit.noImpact) raw.noImpact = edit.noImpact;
              if (edit.alwaysRun === false) raw.alwaysRun = [];
              if (edit.markdownOnly) raw.markdownOnly = true;
            });
        const trusted = (await resolve(checkout(text), "base")).config;
        const planned = plan(trusted, files);
        assert.deepEqual(planned, expected(files).planned);
        assert.equal(
          judge(trusted, needsFor(trusted, planned, { "test-api": { result: "skipped" } })),
          expected(files).verdict
        );
      }),
      { numRuns: 200 }
    );
  });
});
