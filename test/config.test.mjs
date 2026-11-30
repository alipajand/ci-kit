import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { knownJobs, loadConfig, normalizeConfig, parseConfig, repositoryPath } from "../src/config.mjs";
import { CONFIG } from "./helpers.mjs";

const base = { jobs: { test: { paths: ["src/**"] } } };

describe("config", () => {
  it("fills in the defaults", () => {
    const config = normalizeConfig(base);
    assert.equal(config.planJob, "changes");
    assert.equal(config.resultJob, "result");
    assert.deepEqual(config.fullBranches, ["main"]);
    assert.equal(config.markdownOnly, false);
    assert.equal(config.remerge, false);
    assert.equal(config.manual, false);
    assert.deepEqual(config.jobs.test, { workspaces: [], paths: ["src/**"] });
  });

  it("reads the fixture", () => {
    assert.deepEqual(knownJobs(CONFIG), [
      "changes",
      "build",
      "test-api",
      "test-web",
      "worker",
      "migrations",
      "e2e",
      "release-gate",
      "result",
    ]);
    assert.equal(CONFIG.manual.pinnedSha, true);
  });

  it("reads a config without a version as version 1, and one with version 1 the same way", () => {
    assert.equal(normalizeConfig(base).version, 1);
    assert.deepEqual(normalizeConfig({ ...base, version: 1 }), normalizeConfig(base));
    assert.throws(() => normalizeConfig({ ...base, version: 2 }), /version 2 isn't supported/);
  });

  it("refuses a __proto__ job instead of dropping it", () => {
    for (const text of [
      '{"jobs":{"__proto__":{"paths":["src/**"]}}}',
      '{"jobs":{"test":{"paths":["src/**"]},"__proto__":{"paths":["x/**"]}}}',
    ]) {
      assert.throws(() => parseConfig(text), /job id "__proto__" must be a workflow job id/);
    }
  });

  it("reads a draft profile, and defaults to none", () => {
    assert.equal(normalizeConfig(base).draft, false);
    assert.equal(normalizeConfig({ ...base, draft: false }).draft, false);
    const two = { jobs: { a: { paths: ["a/**"] }, b: { paths: ["b/**"] } } };
    assert.deepEqual(normalizeConfig({ ...two, draft: { jobs: ["b"] } }).draft, { jobs: ["b"] });
    // Held to the schema with or without a version: new in 1.6.0.
    for (const raw of [
      { ...two, draft: { jobs: ["b"] } },
      { ...two, version: 1, draft: { jobs: ["b"] } },
    ]) {
      assert.deepEqual(normalizeConfig(raw).draft, { jobs: ["b"] });
    }
  });

  it("turns markdownOnly: true into no exclusions", () => {
    assert.deepEqual(normalizeConfig({ ...base, markdownOnly: true }).markdownOnly, { exclude: [] });
  });

  const invalid = [
    [{}, /jobs must be an object/],
    [{ jobs: {} }, /at least one planned job/],
    [{ jobs: { test: {} } }, /selects nothing/],
    [{ jobs: { test: { paths: ["x"], other: 1 } } }, /unknown key "other"/],
    [{ ...base, typo: 1 }, /unknown key "typo"/],
    [{ jobs: { "bad id": { paths: ["x"] } } }, /must be a workflow job id/],
    [{ jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] } } }, /only one job/],
    [{ ...base, alwaysRun: ["test"] }, /both jobs and alwaysRun/],
    [{ ...base, remerge: { workflow: "../x" } }, /remerge must be/],
    [{ ...base, manual: { jobs: ["e2e"] } }, /isn't in release.jobs/],
    [{ ...base, noImpact: [""] }, /non-empty strings/],
    [{ ...base, markdownOnly: "yes" }, /markdownOnly must be/],
    [{ ...base, draft: true }, /draft must be false or/],
    [{ ...base, draft: null }, /draft must be false or/],
    [{ ...base, draft: ["test"] }, /draft must be false or/],
    [{ ...base, draft: {} }, /draft must be false or/],
    [{ ...base, draft: { jobs: [] } }, /draft.jobs must name at least one/],
    [{ ...base, draft: { jobs: "test" } }, /draft.jobs must be a list/],
    [{ ...base, draft: { jobs: ["bad id"] } }, /draft.jobs must list workflow job ids/],
    [{ ...base, draft: { jobs: ["test"], typo: 1 } }, /draft has unknown key "typo"/],
    [{ ...base, draft: { jobs: ["e2e"] } }, /draft.jobs names "e2e", which isn't a planned job/],
    [{ ...base, alwaysRun: ["build"], draft: { jobs: ["build"] } }, /isn't a planned job/],
    [{ ...base, draft: { jobs: ["test", "test"] } }, /draft.jobs: job "test" is listed twice/],
    [[], /must be a JSON object/],
  ];
  for (const [raw, message] of invalid) {
    it(`rejects ${JSON.stringify(raw)}`, () => {
      assert.throws(() => normalizeConfig(raw), message);
    });
  }

  it("fails on a missing or malformed file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-"));
    assert.throws(() => loadConfig(dir), /cannot read/);
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, ".github/ci-kit.json"), "{ nope");
    assert.throws(() => loadConfig(dir), /not valid JSON/);
  });

  it("parses config text, naming its origin in errors", () => {
    assert.deepEqual(parseConfig(JSON.stringify(base)).jobs, normalizeConfig(base).jobs);
    assert.throws(
      () => parseConfig("{", "x.json at the base commit abc"),
      /x\.json at the base commit abc is not valid JSON/
    );
  });

  it("accepts only plain repository paths for a config read from another commit", () => {
    assert.equal(repositoryPath(".github/ci-kit.json"), ".github/ci-kit.json");
    assert.equal(repositoryPath("./.github/ci-kit.json"), ".github/ci-kit.json");
    assert.equal(repositoryPath("config/ci_kit-1.json"), "config/ci_kit-1.json");
    for (const bad of [
      "",
      null,
      "/abs.json",
      "../x.json",
      "a/../b.json",
      "a/./b.json",
      "a//b.json",
      "a/",
      "a:b",
      "-c.json",
      "a b.json",
      "a\\b.json",
    ]) {
      assert.throws(() => repositoryPath(bad), /plain path inside the repository/, String(bad));
    }
  });
});
