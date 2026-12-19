// Compatibility: every config shape a 1.x release accepted still validates and plans the same.
//
// Each file in test/fixtures/compat/ is a config one release's README documented (`since`), the
// value normalizeConfig gives each key it sets, and plan inputs with the plan that release made.
// The expectations were recorded by running each release's own src/ (v1.0.0 through v1.3.2) on
// the fixture, and every release agreed except where BREAKS says. A difference here is a breaking
// change to a published 1.x configuration: fix the code, not the fixture, unless the change is a
// deliberate, documented break listed in BREAKS below.
//
// 2.0 refuses a config without `version` (#44, docs/MIGRATING-2.0.md), and no 1.x release before
// 1.4.0 had the key, so every fixture here is refused as recorded. That break is documented, and
// the fixtures keep what the releases accepted: each is checked to be refused with the migration's
// message, then validated and planned as `ci-kit migrate` rewrites it, which must plan as its
// release did.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MISSING_VERSION, normalizeConfig } from "../src/config.mjs";
import { withVersion } from "../src/migrate.mjs";
import { planJobs } from "../src/plan.mjs";
import { readWorkspaces } from "../src/workspaces.mjs";
import { FIXTURE } from "./helpers.mjs";

const DIR = join(import.meta.dirname, "fixtures/compat");

// The keys each release's README config table listed. A fixture may use only the keys of its own
// release, so a v1.0.0 fixture can't quietly depend on something added later.
const V1_0_KEYS = [
  "$schema",
  "workflow",
  "planJob",
  "resultJob",
  "fullBranches",
  "workspaces",
  "jobs",
  "workspaceInputs",
  "noImpact",
  "alwaysRun",
  "alwaysRunPaths",
  "markdownOnly",
  "remerge",
  "release",
  "manual",
  "lint",
];
const KEYS_SINCE = {
  "v1.0.0": V1_0_KEYS,
  "v1.1.0": V1_0_KEYS,
  "v1.2.0": V1_0_KEYS,
  "v1.2.1": V1_0_KEYS,
  "v1.3.0": [...V1_0_KEYS, "exactPlan"],
  "v1.3.1": [...V1_0_KEYS, "exactPlan"],
  "v1.3.2": [...V1_0_KEYS, "exactPlan", "fullLabels"],
};

// Deliberate breaks of a recorded 1.x plan, each in the CHANGELOG. The fixture keeps what the
// releases did; from `since` the case plans as `expect` instead.
const BREAKS = {
  "v1.0.0-full.json": {
    // GHSA-6w26-j475-gv7x: an earlier passing run doesn't verify this merge candidate, so the
    // `remerge` key is ignored and the change is planned from its own diff.
    "a re-merge with no hand edits runs nothing": {
      since: "v1.3.2",
      expect: { mode: "impact", reason: "affects api", run: ["test-api"] },
    },
  },
};

const FIXTURES = readdirSync(DIR)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({ name, ...JSON.parse(readFileSync(join(DIR, name), "utf8")) }));

describe("1.x config compatibility", () => {
  it("has a fixture for the first release and for every release that added a key", () => {
    const since = new Set(FIXTURES.map((fixture) => fixture.since));
    const releases = Object.keys(KEYS_SINCE);
    releases.forEach((release, index) => {
      const added = KEYS_SINCE[release].filter((key) => !(KEYS_SINCE[releases[index - 1]] ?? []).includes(key));
      if (added.length === 0) return;
      assert.ok(since.has(release), `no fixture with since ${release}, which added ${added.join(", ")}`);
      const own = FIXTURES.filter((fixture) => fixture.since === release);
      for (const key of added.filter((name) => name !== "$schema" && release !== "v1.0.0")) {
        assert.ok(
          own.some((fixture) => key in fixture.config),
          `no ${release} fixture sets ${key}`
        );
      }
    });
  });

  it("lists only breaks of recorded cases", () => {
    for (const [file, cases] of Object.entries(BREAKS)) {
      const fixture = FIXTURES.find((candidate) => candidate.name === file);
      assert.ok(fixture, `no fixture ${file}`);
      for (const name of Object.keys(cases)) {
        assert.ok(
          fixture.cases.some((recorded) => recorded.name === name),
          `${file} has no case ${name}`
        );
      }
    }
  });

  it("sets every v1.0.0 key in one fixture", () => {
    const full = FIXTURES.find((fixture) => fixture.name === "v1.0.0-full.json");
    const missing = V1_0_KEYS.filter((key) => key !== "$schema" && !(key in full.config));
    assert.deepEqual(missing, []);
  });

  for (const fixture of FIXTURES) {
    describe(`${fixture.name} (${fixture.since})`, () => {
      it("uses only keys its release documented", () => {
        const allowed = KEYS_SINCE[fixture.since];
        assert.ok(allowed, `unknown release ${fixture.since}`);
        for (const key of Object.keys(fixture.config)) {
          assert.ok(allowed.includes(key), `${key} is not a ${fixture.since} key`);
        }
      });

      it("is refused as recorded, with the migration's message (2.0, #44)", () => {
        assert.equal(Object.hasOwn(fixture.config, "version"), false);
        assert.throws(() => normalizeConfig(fixture.config), { message: `ci-kit config: ${MISSING_VERSION}` });
      });

      // The config as `ci-kit migrate` writes it: the recorded one with "version": 1.
      const migrated = withVersion(fixture.config);

      it("validates once migrated, to the same values", () => {
        const normalized = normalizeConfig(migrated);
        const keys = Object.keys(fixture.config).filter((key) => key !== "$schema");
        assert.deepEqual(Object.keys(fixture.normalized).sort(), keys.sort());
        for (const key of keys) {
          assert.deepEqual(normalized[key], fixture.normalized[key], key);
        }
      });

      const config = normalizeConfig(migrated);
      const workspaces = readWorkspaces(FIXTURE, config.workspaces);
      const planned = Object.keys(fixture.config.jobs).sort();

      for (const { name, input, expect: recorded } of fixture.cases) {
        const broken = BREAKS[fixture.name]?.[name];
        const expect = broken ? broken.expect : recorded;
        it(broken ? `plans as ${broken.since} documents: ${name}` : `plans the same: ${name}`, () => {
          const plan = planJobs(config, { workspaces, ...input });
          assert.deepEqual(Object.keys(plan.jobs).sort(), planned);
          assert.deepEqual(
            {
              mode: plan.mode,
              reason: plan.reason,
              run: Object.keys(plan.jobs)
                .filter((job) => plan.jobs[job])
                .sort(),
            },
            expect
          );
        });
      }
    });
  }
});
