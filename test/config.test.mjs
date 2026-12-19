import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  MISSING_VERSION,
  knownJobs,
  loadConfig,
  normalizeConfig,
  parseConfig,
  repositoryPath,
} from "../src/config.mjs";
import { CONFIG } from "./helpers.mjs";

const base = { version: 1, jobs: { test: { paths: ["src/**"] } } };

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

  it("refuses a config without a version, pointing to the migration (2.0, #44)", () => {
    assert.equal(normalizeConfig(base).version, 1);
    const { version, ...legacy } = base;
    assert.equal(version, 1);
    for (const run of [() => normalizeConfig(legacy), () => parseConfig(JSON.stringify(legacy))]) {
      assert.throws(run, { message: `ci-kit config: ${MISSING_VERSION}` });
    }
    assert.match(MISSING_VERSION, /ci-kit migrate/);
    assert.match(MISSING_VERSION, /docs\/MIGRATING-2\.0\.md/);
    assert.throws(() => normalizeConfig({ ...base, version: 2 }), /version 2 isn't supported/);
  });

  it("holds every config to the schema, with no lenient legacy reading (2.0)", () => {
    for (const [raw, message] of [
      [{ ...base, markdownOnly: { exclude: [], typo: 1 } }, /markdownOnly has unknown key "typo"/],
      [{ ...base, release: { jobs: [], typo: 1 } }, /release has unknown key "typo"/],
      [{ ...base, release: [] }, /release must be/],
      [{ ...base, manual: { pinnedSha: "yes" } }, /manual.pinnedSha must be a boolean/],
      [{ ...base, manual: { event: "" } }, /manual.event must be an event name/],
      [{ ...base, lint: null }, /lint must be/],
      [{ ...base, lint: { ignore: {}, typo: 1 } }, /lint has unknown key "typo"/],
      [{ ...base, lint: { requireSha: "yes" } }, /lint.requireSha must be a boolean/],
      [{ ...base, jobs: { test: { paths: null, workspaces: ["a"] } } }, /jobs.test.paths must be a list/],
      [{ ...base, remerge: { workflow: "ci.yml", typo: 1 } }, /remerge has unknown key "typo"/],
    ]) {
      assert.throws(() => normalizeConfig(raw), message, JSON.stringify(raw));
    }
  });

  it("keeps lint.requireSha only when set, so a config without it reads as before", () => {
    assert.deepEqual(normalizeConfig(base).lint, { ignore: {} });
    assert.deepEqual(normalizeConfig({ ...base, lint: { requireSha: false } }).lint, { ignore: {} });
    assert.deepEqual(normalizeConfig({ ...base, lint: { requireSha: true } }).lint, { ignore: {}, requireSha: true });
  });

  it("refuses a __proto__ job instead of dropping it", () => {
    for (const text of [
      '{"version":1,"jobs":{"__proto__":{"paths":["src/**"]}}}',
      '{"version":1,"jobs":{"test":{"paths":["src/**"]},"__proto__":{"paths":["x/**"]}}}',
    ]) {
      assert.throws(() => parseConfig(text), /job id "__proto__" must be a workflow job id/);
    }
  });

  it("reads a draft profile, and defaults to none", () => {
    assert.equal(normalizeConfig(base).draft, false);
    assert.equal(normalizeConfig({ ...base, draft: false }).draft, false);
    const two = { version: 1, jobs: { a: { paths: ["a/**"] }, b: { paths: ["b/**"] } } };
    assert.deepEqual(normalizeConfig({ ...two, draft: { jobs: ["b"] } }).draft, { jobs: ["b"] });
  });

  it("turns markdownOnly: true into no exclusions", () => {
    assert.deepEqual(normalizeConfig({ ...base, markdownOnly: true }).markdownOnly, { exclude: [] });
  });

  const invalid = [
    [{ version: 1 }, /jobs must be an object/],
    [{ version: 1, jobs: {} }, /at least one planned job/],
    [{ version: 1, jobs: { test: {} } }, /selects nothing/],
    [{ version: 1, jobs: { test: { paths: ["x"], other: 1 } } }, /unknown key "other"/],
    [{ ...base, typo: 1 }, /unknown key "typo"/],
    [{ version: 1, jobs: { "bad id": { paths: ["x"] } } }, /must be a workflow job id/],
    [{ version: 1, jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] } } }, /only one job/],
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
