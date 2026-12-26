// The published schemas (schema/) against the code they describe. Drift between them fails here:
// the config schema and src/config.mjs must give the same verdict, and the actions contract must
// match every action.yml and what the plan writes.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { ADAPTER_IDS } from "../src/adapters/patterns.mjs";
import {
  CONFIG_KEYS,
  CONFIG_VERSIONS,
  DIRECTORY,
  MISSING_VERSION,
  normalizeConfig,
  normalizeConfigShape,
} from "../src/config.mjs";
import { CONFIG_SOURCES, DEFAULT_CONFIG_SOURCE } from "../src/config-source.mjs";
import { BOOTSTRAP, CHECK_NAME, ID } from "../src/commands.mjs";
import { CONFIG_CHANGES, JOB_CHANGES } from "../src/diff.mjs";
import { PLAN_EVIDENCE } from "../src/evidence.mjs";
import { withVersion } from "../src/migrate.mjs";
import { MODES } from "../src/plan.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { FIXTURE } from "./helpers.mjs";
import { loadSchema, unknownKeywords, validate } from "./json-schema.mjs";

const ROOT = join(import.meta.dirname, "..");
const CONFIG_SCHEMA = loadSchema("ci-kit.config.v1.json");
const ACTIONS = loadSchema("ci-kit.actions.v2.json");
const ACTIONS_V1 = loadSchema("ci-kit.actions.v1.json");
const RUNS = { numRuns: 300, ...(process.env.FC_SEED ? { seed: Number(process.env.FC_SEED) } : {}) };

const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const schemaErrors = (config) => validate(config, CONFIG_SCHEMA);
const validatorError = (config) => {
  try {
    normalizeConfig(config);
    return null;
  } catch (error) {
    return error.message;
  }
};
const versioned = (config) => ({ ...config, version: 1 });
/** `config` without its `version` key: a 1.x legacy config, which 2.0 refuses (#44). */
const unversioned = (config) => {
  const { version, ...rest } = config;
  return rest;
};

const base = { version: 1, jobs: { test: { paths: ["src/**"] } } };

// Rules a JSON Schema can't express. The validator alone enforces them, so the schema accepts
// these and the validator rejects them.
const VALIDATOR_ONLY =
  /is in both|only one job may claim|isn't in release\.jobs|isn't a planned job|is listed twice|a pattern ci-kit can't read/;

const GENERATED_BASE = { version: 1, jobs: { test: { paths: ["src/**"] } } };

const shapeError = (config) => {
  try {
    normalizeConfigShape(config);
    return null;
  } catch (error) {
    return error.message;
  }
};

/**
 * Whether `schema` agrees with the validator on a config: it accepts exactly what the validator's
 * shape checks accept, and anything else the validator rejects breaks a rule across fields, which
 * no schema can express.
 */
function agrees(config, schema = CONFIG_SCHEMA) {
  const shape = shapeError(config);
  if ((validate(config, schema).length === 0) !== (shape === null)) {
    return false;
  }
  const message = validatorError(config);
  return shape !== null || message === null || VALIDATOR_ONLY.test(message);
}

describe("schemas", () => {
  it("use only keywords the test checker knows", () => {
    for (const name of ["ci-kit.config.v1.json", "ci-kit.plan-jobs.v1.json"]) {
      assert.deepEqual(unknownKeywords(loadSchema(name)), [], name);
    }
    for (const [action, { inputs, outputs }] of Object.entries(ACTIONS.actions)) {
      for (const [name, spec] of Object.entries({ ...inputs, ...outputs })) {
        assert.deepEqual(unknownKeywords(spec.schema), [], `${action} ${name}`);
      }
    }
  });

  it("name the adapters a config can select", () => {
    assert.deepEqual(CONFIG_SCHEMA.$defs.adapterId.enum, [...ADAPTER_IDS]);
  });

  it("ship in the npm package", () => {
    assert.ok(readJson("package.json").files.includes("schema/"));
  });
});

// Every config under test/fixtures: a repository's .github/ci-kit.json, or a compat fixture's
// `config`. Each one the validator accepts must validate against the schema. The fixtures were
// written for 1.x, mostly without `version`: 2.0 refuses those as written (#44), and each must
// validate once `ci-kit migrate` adds the key.
const FIXTURE_CONFIGS = readdirSync(join(ROOT, "test/fixtures"), { recursive: true })
  .map((path) => path.split("\\").join("/"))
  .filter((path) => path.endsWith(".github/ci-kit.json") || /^compat\/[^/]+\.json$/.test(path))
  .sort()
  .map((path) => {
    const parsed = JSON.parse(readFileSync(join(ROOT, "test/fixtures", path), "utf8"));
    return [path, path.startsWith("compat/") ? parsed.config : parsed];
  });
// Fixtures that are broken on purpose, for the code that reads them.
const INVALID_FIXTURES = ["discover/trees/ambiguous/.github/ci-kit.json"];

describe("test fixtures", () => {
  it("finds the repository and compat fixtures", () => {
    const paths = FIXTURE_CONFIGS.map(([path]) => path);
    for (const expected of ["monorepo/.github/ci-kit.json", "compat/v1.0.0-minimal.json", ...INVALID_FIXTURES]) {
      assert.ok(paths.includes(expected), expected);
    }
  });

  for (const [path, config] of FIXTURE_CONFIGS) {
    if (INVALID_FIXTURES.includes(path)) {
      it(`${path} is rejected by both the schema and the validator`, () => {
        assert.notDeepEqual(schemaErrors(config), []);
        assert.notEqual(validatorError(config), null);
      });
    } else {
      it(`${path} validates against the schema${Object.hasOwn(config, "version") ? "" : ", once migrated"}`, () => {
        const migrated = Object.hasOwn(config, "version") ? config : withVersion(config);
        assert.deepEqual(schemaErrors(migrated), []);
        assert.equal(validatorError(migrated), null);
        if (migrated !== config) {
          assert.notDeepEqual(schemaErrors(config), []);
          assert.equal(validatorError(config), `ci-kit config: ${MISSING_VERSION}`);
        }
      });
    }
  }
});

describe("config schema", () => {
  it("names exactly the keys the validator accepts, with its defaults", () => {
    assert.deepEqual(Object.keys(CONFIG_SCHEMA.properties).sort(), [...CONFIG_KEYS].sort());
    const normalized = normalizeConfig(base);
    for (const [key, property] of Object.entries(CONFIG_SCHEMA.properties)) {
      if (Object.hasOwn(property, "default")) {
        assert.deepEqual(normalized[key], property.default, key);
      }
    }
    assert.deepEqual(CONFIG_SCHEMA.properties.version.const, CONFIG_VERSIONS[0]);
    assert.equal(CONFIG_VERSIONS.length, 1, "a new config version needs its own schema file");
  });

  it("spells an agent directory with the validator's pattern", () => {
    assert.equal(CONFIG_SCHEMA.$defs.directory.pattern, DIRECTORY.source.replaceAll("\\/", "/"));
  });

  const valid = {
    "the minimal config": base,
    "the template": readJson("templates/.github/ci-kit.json"),
    "ci-kit's own config": readJson(".github/ci-kit.json"),
    "the test fixture": JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8")),
    "every key": {
      $schema: "https://raw.githubusercontent.com/alipajand/ci-kit/main/schema/ci-kit.config.v1.json",
      version: 1,
      workflow: ".github/workflows/ci.yml",
      planJob: "plan",
      resultJob: "ci-result",
      exactPlan: true,
      fullBranches: ["main", "release/*"],
      components: ["node", { adapter: "python", include: ["services/*", "!services/legacy"] }],
      fullLabels: ["ci:full"],
      workspaces: ["apps/*"],
      jobs: { a: { workspaces: ["*"] }, b: { paths: ["b/**"] }, c: { workspaces: ["x"], paths: [] } },
      workspaceInputs: { api: ["db/**"] },
      workspaceDependencies: { web: ["api", { on: "spec" }, { on: "infra", kind: "runtime" }], api: [] },
      crossEcosystemEdges: true,
      noImpact: ["docs/**"],
      alwaysRun: ["build"],
      alwaysRunPaths: ["scripts/**"],
      markdownOnly: { exclude: ["content/**"] },
      remerge: { workflow: "ci.yaml" },
      mergeQueue: { plan: "impact" },
      draft: { jobs: ["b"] },
      release: { jobs: ["e2e"] },
      manual: { event: "workflow_dispatch", jobs: ["e2e"], pinnedSha: false },
      lint: { ignore: { "pin-actions": [".github/workflows/legacy.yml"] } },
      migrationDirectories: ["db/migrations", "services/api/.migrations"],
      adrDirectory: "docs/adr",
    },
    "markdownOnly true, empty nested objects": { ...base, markdownOnly: true, manual: {}, release: {}, lint: {} },
    "every off switch": { ...base, markdownOnly: false, remerge: false, mergeQueue: false, manual: false },
    "a merge queue that plans every job": { ...base, mergeQueue: { plan: "full" } },
    "no draft profile": { ...base, draft: false },
    "a draft profile": { ...base, draft: { jobs: ["test"] } },
    "no agent directories": { ...base, migrationDirectories: [], adrDirectory: null },
    "a migration directory at the root's child": { ...base, migrationDirectories: ["migrations"], adrDirectory: "adr" },
  };
  for (const [name, config] of Object.entries(valid)) {
    it(`accepts ${name}, and refuses it without a version`, () => {
      assert.deepEqual(schemaErrors(config), []);
      assert.equal(validatorError(config), null);
      assert.notDeepEqual(schemaErrors(unversioned(config)), []);
      assert.equal(validatorError(unversioned(config)), `ci-kit config: ${MISSING_VERSION}`);
    });
  }

  it("requires version in the schema and the validator alike (2.0, #44)", () => {
    assert.deepEqual(CONFIG_SCHEMA.required, ["version", "jobs"]);
    const errors = schemaErrors(unversioned(base));
    assert.ok(
      errors.some(({ pointer, message }) => pointer === "" && /version/.test(message)),
      JSON.stringify(errors)
    );
    assert.equal(agrees(unversioned(base)), true);
  });

  // Invalid in the schema and in the validator, with or without a version.
  const invalid = [
    {},
    [],
    "{}",
    { ...base, typo: 1 },
    { jobs: {} },
    { jobs: [] },
    { jobs: { test: {} } },
    { jobs: { test: { workspaces: [], paths: [] } } },
    { jobs: { test: { paths: ["x"], other: 1 } } },
    { jobs: { "bad id": { paths: ["x"] } } },
    { jobs: { "1st": { paths: ["x"] } } },
    { jobs: { test: { paths: [""] } } },
    { jobs: { test: { paths: "src/**" } } },
    { jobs: { test: { workspaces: [1] } } },
    { jobs: { test: null } },
    { ...base, workflow: "" },
    { ...base, workflow: null },
    { ...base, planJob: 1 },
    { ...base, resultJob: "" },
    { ...base, exactPlan: "true" },
    { ...base, fullLabels: "ci:full" },
    { ...base, fullLabels: [""] },
    { ...base, fullLabels: ["x".repeat(51)] },
    { ...base, fullLabels: ["ci\nfull"] },
    { ...base, fullLabels: ["\u{1F600}".repeat(26)] },
    { ...base, fullLabels: ["\u{1F600}".repeat(24) + "abc"] },
    { ...base, fullLabels: ["\u{1F600}" + "x".repeat(49)] },
    // An object literal can't spell a "__proto__" key; JSON.parse makes it an own key.
    JSON.parse('{"jobs":{"__proto__":{"paths":["src/**"]}}}'),
    JSON.parse('{"jobs":{"test":{"paths":["src/**"]},"__proto__":{"paths":["x/**"]}}}'),
    { ...base, fullBranches: "main" },
    { ...base, fullBranches: [""] },
    { ...base, workspaces: [null] },
    { ...base, workspaceInputs: [] },
    { ...base, workspaceInputs: null },
    { ...base, workspaceInputs: { api: "db/**" } },
    { ...base, workspaceDependencies: [] },
    { ...base, workspaceDependencies: null },
    { ...base, workspaceDependencies: { web: "api" } },
    { ...base, workspaceDependencies: { web: [""] } },
    { ...base, workspaceDependencies: { web: [null] } },
    { ...base, workspaceDependencies: { web: [1] } },
    { ...base, workspaceDependencies: { web: [{}] } },
    { ...base, workspaceDependencies: { web: [{ on: "" }] } },
    { ...base, workspaceDependencies: { web: [{ on: "api", kind: "Build" }] } },
    { ...base, workspaceDependencies: { web: [{ on: "api", kind: null }] } },
    { ...base, workspaceDependencies: { web: [{ on: "api", typo: 1 }] } },
    { ...base, workspaceDependencies: { "": ["api"] } },
    { ...base, crossEcosystemEdges: "true" },
    { ...base, crossEcosystemEdges: null },
    { ...base, noImpact: [""] },
    { ...base, alwaysRun: "build" },
    { ...base, alwaysRunPaths: [3] },
    { ...base, markdownOnly: "yes" },
    { ...base, markdownOnly: null },
    { ...base, markdownOnly: [] },
    { ...base, markdownOnly: { exclude: "x" } },
    { ...base, remerge: true },
    { ...base, remerge: null },
    { ...base, remerge: {} },
    { ...base, remerge: { workflow: "../ci.yml" } },
    { ...base, remerge: { workflow: "ci.json" } },
    { ...base, mergeQueue: true },
    { ...base, mergeQueue: null },
    { ...base, mergeQueue: "impact" },
    { ...base, mergeQueue: {} },
    { ...base, mergeQueue: [] },
    { ...base, mergeQueue: { plan: "Impact" } },
    { ...base, mergeQueue: { plan: "markdown" } },
    { ...base, mergeQueue: { plan: "impact", typo: 1 } },
    { ...base, draft: true },
    // Agent directories: plain directories inside the repository, never a glob, `.` or `..`.
    { ...base, migrationDirectories: "db/migrations" },
    { ...base, migrationDirectories: null },
    { ...base, migrationDirectories: [""] },
    { ...base, migrationDirectories: ["db/**"] },
    { ...base, migrationDirectories: ["db/migrations/"] },
    { ...base, migrationDirectories: ["/db"] },
    { ...base, migrationDirectories: ["../db"] },
    { ...base, migrationDirectories: ["db/./migrations"] },
    { ...base, migrationDirectories: ["."] },
    { ...base, migrationDirectories: ["db\\migrations"] },
    { ...base, migrationDirectories: ["db migrations"] },
    { ...base, migrationDirectories: [1] },
    { ...base, adrDirectory: "" },
    { ...base, adrDirectory: [] },
    { ...base, adrDirectory: ["docs/adr"] },
    { ...base, adrDirectory: "docs/*" },
    { ...base, adrDirectory: ".." },
    { ...base, adrDirectory: false },
    { ...base, draft: null },
    { ...base, draft: [] },
    { ...base, draft: {} },
    { ...base, draft: { jobs: [] } },
    { ...base, draft: { jobs: null } },
    { ...base, draft: { jobs: "test" } },
    { ...base, draft: { jobs: [""] } },
    { ...base, draft: { jobs: ["bad id"] } },
    { ...base, draft: { jobs: ["test"], typo: 1 } },
    { ...base, release: null },
    { ...base, release: "e2e" },
    { ...base, release: { jobs: "e2e" } },
    { ...base, manual: true },
    { ...base, manual: null },
    { ...base, manual: [] },
    { ...base, manual: { event: 1 } },
    { ...base, manual: { jobs: "e2e" } },
    { ...base, lint: { ignore: [] } },
    { ...base, lint: { ignore: { rule: "x" } } },
  ];
  for (const config of invalid) {
    it(`rejects ${JSON.stringify(config)}, with and without a version`, () => {
      assert.notDeepEqual(schemaErrors(config), []);
      assert.notEqual(validatorError(config), null);
      if (config && typeof config === "object" && !Array.isArray(config)) {
        assert.notDeepEqual(schemaErrors(versioned(config)), []);
        assert.notEqual(validatorError(versioned(config)), null);
      }
    });
  }

  // What 1.x's lenient legacy reading accepted without a version. 2.0 has no lenient reading: the
  // schema and the validator reject each, with or without a version.
  const legacy = [
    { ...base, markdownOnly: { exclude: [], typo: 1 } },
    { ...base, markdownOnly: { exclude: null } },
    { ...base, remerge: { workflow: "ci.yml", typo: 1 } },
    { ...base, release: [] },
    { ...base, release: { jobs: null } },
    { ...base, release: { jobs: [], typo: 1 } },
    { ...base, manual: { pinnedsha: true } },
    { ...base, manual: { pinnedSha: "yes" } },
    { ...base, manual: { event: "" } },
    { ...base, manual: { event: null } },
    { ...base, manual: { jobs: null } },
    { ...base, lint: null },
    { ...base, lint: "off" },
    { ...base, lint: { ignore: null } },
    { ...base, lint: { typo: {} } },
    { ...base, $schema: 1 },
    { jobs: { test: { paths: ["x"], workspaces: null } } },
    { jobs: { test: { paths: ["x"], workspaces: false } } },
    { ...base, components: [{ adapter: "go", include: null }] },
  ];
  for (const config of legacy) {
    it(`rejects ${JSON.stringify(config)}, which 1.x read leniently without a version`, () => {
      assert.notDeepEqual(schemaErrors(versioned(config)), []);
      assert.notEqual(validatorError(versioned(config)), null);
      assert.notEqual(validatorError(versioned(config)), `ci-kit config: ${MISSING_VERSION}`);
      assert.equal(validatorError(unversioned(config)), `ci-kit config: ${MISSING_VERSION}`);
    });
  }

  const validatorOnly = [
    { jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] } } },
    { ...base, alwaysRun: ["test"] },
    { ...base, planJob: "test" },
    { ...base, release: { jobs: ["result"] } },
    { ...base, manual: { jobs: ["e2e"] } },
    { ...base, components: ["node", { adapter: "node" }] },
    { ...base, components: [{ adapter: "go", include: ["libs/[ab]"] }] },
    { ...base, draft: { jobs: ["e2e"] } },
    { ...base, draft: { jobs: ["test", "test"] } },
  ];
  for (const config of validatorOnly) {
    it(`leaves ${JSON.stringify(config)} to the validator`, () => {
      assert.deepEqual(schemaErrors(versioned(config)), []);
      assert.match(validatorError(versioned(config)), VALIDATOR_ONLY);
      assert.equal(shapeError(versioned(config)), null);
    });
  }

  for (const version of [0, 2, 1.5, "1", null, true, [1]]) {
    it(`fails closed on version ${JSON.stringify(version)}`, () => {
      const config = { ...base, version };
      assert.notDeepEqual(schemaErrors(config), []);
      assert.match(validatorError(config), /ci-kit config: version .* isn't supported: this ci-kit reads version 1/);
    });
  }

  it("reports a schema error at the failing value's JSON pointer", () => {
    const errors = schemaErrors({ ...base, jobs: { test: { paths: [""] } } });
    assert.ok(
      errors.some(({ pointer }) => pointer === "/jobs/test/paths/0"),
      JSON.stringify(errors)
    );
  });

  // Generated values at each key of a versioned config: the schema and the validator agree,
  // except for the rules only the validator can check.
  it("compares the schema with the validator's shape checks, not its rules across fields", () => {
    const both = { version: 1, jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] } }, lint: "off" };
    assert.notEqual(shapeError(both), null);
    assert.notDeepEqual(schemaErrors(both), []);
    assert.equal(agrees(both), true);
    // With lint fixed, only the rule across fields is left: the shape and the schema accept it.
    const rule = { ...both, lint: {} };
    assert.equal(shapeError(rule), null);
    assert.deepEqual(schemaErrors(rule), []);
    assert.match(validatorError(rule), /only one job may claim/);
    assert.equal(agrees(rule), true);
  });

  it("catches a schema that drifts on a value a rule across fields hides", () => {
    // A drifted schema that wrongly rejects the workspace "api". The validator rejects the config
    // for its two "*" jobs, but its shape checks accept job c, and the drifted schema doesn't.
    const drifted = structuredClone(CONFIG_SCHEMA);
    drifted.$defs.selector.properties.workspaces = {
      type: "array",
      items: { type: "string", minLength: 1, pattern: "^(?!api$)" },
    };
    const hidden = {
      version: 1,
      jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] }, c: { workspaces: ["api"] } },
    };
    assert.match(validatorError(hidden), /only one job may claim/);
    assert.equal(agrees(hidden), true);
    assert.equal(agrees(hidden, drifted), false);
  });

  it("catches a schema that drifts on a value a rule across fields also rejects", () => {
    // manual.jobs names a job release.jobs lacks, and a drifted schema rejects that name itself.
    const drifted = structuredClone(CONFIG_SCHEMA);
    drifted.properties.manual.anyOf[1].properties.jobs = {
      type: "array",
      items: { type: "string", minLength: 1, pattern: "^(?!x$)" },
    };
    const config = { ...GENERATED_BASE, manual: { jobs: ["x"] } };
    assert.match(validatorError(config), /isn't in release\.jobs/);
    assert.equal(agrees(config), true);
    assert.equal(agrees(config, drifted), false);
  });

  it("counts a label's length as the validator does, in UTF-16 code units", async () => {
    const emoji = "\u{1F600}";
    for (const [label, valid] of [
      ["x".repeat(50), true],
      ["x".repeat(51), false],
      [emoji.repeat(25), true],
      [emoji.repeat(26), false],
      [emoji.repeat(24) + "ab", true],
      [emoji.repeat(24) + "abc", false],
      [emoji + "x".repeat(48), true],
      [emoji + "x".repeat(49), false],
    ]) {
      const config = { ...GENERATED_BASE, fullLabels: [label] };
      assert.equal(shapeError(config) === null, valid, `validator, ${label.length} code units`);
      assert.equal(schemaErrors(config).length === 0, valid, `schema, ${label.length} code units`);
    }
    await fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 60 }), (label) =>
        agrees({ ...GENERATED_BASE, fullLabels: [label] })
      ),
      RUNS
    );
  });

  it("agrees with the validator on generated configs", async () => {
    const leaf = fc.oneof(
      fc.constantFrom(
        null,
        true,
        false,
        0,
        1,
        "",
        "x",
        "src/**",
        "ci.yml",
        "a/ci.yml",
        "../x",
        "*",
        "test",
        "e2e",
        "runtime"
      ),
      fc.string({ maxLength: 4 })
    );
    const value = fc.letrec((tie) => ({
      value: fc.oneof({ depthSize: "small" }, leaf, fc.array(tie("value"), { maxLength: 3 }), tie("object")),
      object: fc.dictionary(
        fc.constantFrom(
          "exclude",
          "workflow",
          "jobs",
          "event",
          "pinnedSha",
          "ignore",
          "paths",
          "workspaces",
          "x",
          "e2e",
          "on",
          "kind",
          ""
        ),
        tie("value"),
        { maxKeys: 3 }
      ),
    })).value;
    const key = fc.constantFrom(...CONFIG_KEYS);
    await fc.assert(
      fc.property(fc.array(fc.tuple(key, value), { maxLength: 3 }), (entries) => {
        const config = structuredClone(GENERATED_BASE);
        for (const [name, entry] of entries) {
          config[name] = entry;
        }
        return agrees(config);
      }),
      RUNS
    );
  });
});

/** The top-level keys under `section:` in an action.yml, and the lines that belong to each. */
function actionSection(text, section) {
  const lines = text.split("\n");
  const start = lines.indexOf(`${section}:`);
  const entries = {};
  if (start === -1) {
    return entries;
  }
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const name = /^ {2}([\w-]+):\s*$/.exec(line);
    if (name) {
      current = entries[name[1]] = {};
      continue;
    }
    const field = /^ {4}(required|default): (.*)$/.exec(line);
    if (current && field) {
      current[field[1]] = field[1] === "required" ? field[2] === "true" : field[2].replace(/^"(.*)"$/, "$1");
    }
  }
  return entries;
}

describe("actions contract", () => {
  it("covers every action in the repository", () => {
    const actions = readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(ROOT, entry.name, "action.yml")))
      .map((entry) => entry.name);
    assert.deepEqual(Object.keys(ACTIONS.actions).sort(), actions.sort());
  });

  it("matches every action.yml: inputs, defaults, required, outputs", () => {
    assert.equal(ACTIONS.contract, "ci-kit.actions/v2");
    for (const [action, contract] of Object.entries(ACTIONS.actions)) {
      const text = readFileSync(join(ROOT, action, "action.yml"), "utf8");
      const inputs = actionSection(text, "inputs");
      assert.deepEqual(Object.keys(contract.inputs).sort(), Object.keys(inputs).sort(), `${action} inputs`);
      for (const [name, spec] of Object.entries(contract.inputs)) {
        assert.equal(spec.required, inputs[name].required, `${action} ${name} required`);
        if (!spec.required) {
          assert.equal(spec.default, inputs[name].default, `${action} ${name} default`);
          assert.deepEqual(validate(spec.default, spec.schema), [], `${action} ${name} default fits its schema`);
        }
      }
      const outputs = actionSection(text, "outputs");
      assert.deepEqual(Object.keys(contract.outputs).sort(), Object.keys(outputs).sort(), `${action} outputs`);
    }
  });

  it("keeps version 1 published, differing from version 2 only in config-source's default (#44)", () => {
    assert.equal(ACTIONS_V1.contract, "ci-kit.actions/v1");
    assert.equal(DEFAULT_CONFIG_SOURCE, "base");
    const strip = (schema) => {
      const copy = structuredClone(schema);
      for (const key of ["$id", "contract", "title", "description"]) delete copy[key];
      for (const action of ["plan", "result"]) delete copy.actions[action].inputs["config-source"].default;
      return copy;
    };
    assert.deepEqual(strip(ACTIONS), strip(ACTIONS_V1));
    for (const action of ["plan", "result"]) {
      assert.equal(ACTIONS_V1.actions[action].inputs["config-source"].default, "workspace", action);
      assert.equal(ACTIONS.actions[action].inputs["config-source"].default, "base", action);
    }
  });

  it("lists the values the code accepts", () => {
    const { plan, result } = ACTIONS.actions;
    assert.deepEqual(plan.inputs["config-source"].schema.enum, CONFIG_SOURCES);
    assert.deepEqual(result.inputs["config-source"].schema.enum, CONFIG_SOURCES);
    assert.equal(plan.inputs["config-source"].default, DEFAULT_CONFIG_SOURCE);
    assert.equal(result.inputs["config-source"].default, DEFAULT_CONFIG_SOURCE);
    assert.deepEqual(result.inputs["plan-evidence"].schema.enum, PLAN_EVIDENCE);
    assert.deepEqual(result.inputs.bootstrap.schema.enum, BOOTSTRAP);
    const { verify } = ACTIONS.actions;
    assert.equal(verify.inputs["check-name"].schema.pattern, CHECK_NAME.source);
    for (const name of ["app-id", "approve-policy"]) {
      assert.equal(verify.inputs[name].schema.pattern, `^(|${ID.source.slice(1, -1)})$`, name);
    }
    const checkName = verify.inputs["check-name"].schema;
    assert.deepEqual(validate("x".repeat(100), checkName), []);
    for (const rejected of ["CI@verify", "x".repeat(101), ""]) {
      assert.notDeepEqual(validate(rejected, checkName), [], JSON.stringify(rejected));
    }
    assert.deepEqual(plan.outputs.mode.schema.enum, MODES);
  });

  it("describes what the plan writes, and its jobs output", () => {
    const { root, base: baseSha, head } = pullRequestCheckout({ "apps/api/a.ts": "a\n" });
    const planned = run("plan", root, { payload: pr(baseSha, head), env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(planned.status, 0, planned.stdout);
    const outputs = ACTIONS.actions.plan.outputs;
    assert.deepEqual(Object.keys(planned.outputs).sort(), Object.keys(outputs).sort());
    for (const [name, spec] of Object.entries(outputs)) {
      assert.deepEqual(validate(planned.outputs[name], spec.schema), [], name);
    }
    const jobsSchema = loadSchema("ci-kit.plan-jobs.v1.json");
    assert.deepEqual(validate(JSON.parse(planned.outputs.jobs), jobsSchema), []);
    assert.notDeepEqual(validate({ "bad id": true }, jobsSchema), []);
    assert.notDeepEqual(validate({ test: "true" }, jobsSchema), []);
    assert.notDeepEqual(validate({ ...JSON.parse('{"__proto__":true}') }, jobsSchema), []);
    assert.notDeepEqual(validate(`[${planned.outputs.jobs.slice(1)}`, outputs.jobs.schema), []);
    // `producer` is additive in v1 (1.7.0): the plan writes it, an earlier plan's evidence has none
    // and still fits the contract, and one that is there must be whole.
    const evidence = JSON.parse(planned.outputs.evidence);
    assert.deepEqual(Object.keys(evidence.producer).sort(), ["action", "actionRef", "attempt", "job", "step"]);
    const { producer, ...legacy } = evidence;
    assert.deepEqual(validate(JSON.stringify(legacy), outputs.evidence.schema), [], "without producer");
    for (const bad of [null, "plan", { ...producer, step: 1 }, { job: producer.job }]) {
      assert.notDeepEqual(
        validate(JSON.stringify({ ...legacy, producer: bad }), outputs.evidence.schema),
        [],
        JSON.stringify(bad)
      );
    }
    for (const key of ["ciKit", "run", "event", "config", "jobs"]) {
      const { [key]: _, ...missing } = evidence;
      assert.notDeepEqual(validate(JSON.stringify(missing), outputs.evidence.schema), [], key);
    }
  });

  it("fails the plan closed on a config version it doesn't read", () => {
    const config = JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8"));
    const {
      root,
      base: baseSha,
      head,
    } = pullRequestCheckout(
      { "docs/notes.txt": "a change\n" },
      { onBase: { ".github/ci-kit.json": JSON.stringify({ ...config, version: 2 }) } }
    );
    // The base's config plans the pull request (the default), and so does the checkout's with the
    // workspace opt-out: either way a version this ci-kit doesn't read fails the plan.
    for (const args of [[], ["--config-source", "workspace"]]) {
      const planned = run("plan", root, {
        payload: pr(baseSha, head),
        env: { GITHUB_EVENT_NAME: "pull_request" },
        args,
      });
      assert.equal(planned.status, 1, args.join(" "));
      assert.match(planned.stdout, /::error::ci-kit config: version 2 isn't supported/);
      assert.equal(planned.outputs.jobs, undefined);
    }
  });
});

describe("ci-kit diff contract", () => {
  const DIFF = loadSchema("ci-kit.diff.v1.json");

  it("names the changes and modes the code gives", () => {
    assert.deepEqual(unknownKeywords(DIFF), []);
    assert.deepEqual(DIFF.$defs.change.properties.change.enum, CONFIG_CHANGES);
    assert.deepEqual(DIFF.$defs.job.properties.change.enum, JOB_CHANGES);
    assert.deepEqual(DIFF.$defs.plan.properties.mode.enum, MODES);
    // A plan's jobs are the plan action's jobs output: one boolean per job.
    assert.deepEqual(
      validate({ mode: "impact", reason: "r", jobs: { a: true } }, { ...DIFF.$defs.plan, $defs: {} }),
      []
    );
    assert.notDeepEqual(validate({ mode: "impact", reason: "r", jobs: { a: "true" } }, DIFF.$defs.plan), []);
  });
});
