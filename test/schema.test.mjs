// The published schemas (schema/) against the code they describe. Drift between them fails here:
// the config schema and src/config.mjs must give the same verdict, and the actions contract must
// match every action.yml and what the plan writes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, it } from "node:test";
import fc from "fast-check";
import { CONFIG_KEYS, CONFIG_VERSIONS, normalizeConfig } from "../src/config.mjs";
import { CONFIG_SOURCES } from "../src/config-source.mjs";
import { BOOTSTRAP } from "../src/commands.mjs";
import { PLAN_EVIDENCE } from "../src/evidence.mjs";
import { MODES } from "../src/plan.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { FIXTURE } from "./helpers.mjs";
import { loadSchema, unknownKeywords, validate } from "./json-schema.mjs";

const ROOT = join(import.meta.dirname, "..");
const CONFIG_SCHEMA = loadSchema("ci-kit.config.v1.json");
const ACTIONS = loadSchema("ci-kit.actions.v1.json");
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
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const base = { jobs: { test: { paths: ["src/**"] } } };

// Rules a JSON Schema can't express. The validator alone enforces them, so the schema accepts
// these and the validator rejects them, with or without a version.
const VALIDATOR_ONLY = /is in both|only one job may claim|isn't in release\.jobs/;

const GENERATED_BASE = { version: 1, jobs: { test: { paths: ["src/**"] } } };

const unescapePointer = (part) => part.replaceAll("~1", "/").replaceAll("~0", "~");

/**
 * Whether `schema` and the validator agree on a generated versioned config. A validator-only rule
 * can stop the validator before it reaches a value the schema also rejects. Both reject, which is
 * agreement only if the validator would reject that value too, so each piece the schema flags (a
 * top-level key, or one job under `jobs`) is checked on its own: the base config plus that piece,
 * without whatever tripped the validator-only rule. A validator-only rejection with nothing else
 * wrong must pass the schema.
 */
function agrees(config, schema = CONFIG_SCHEMA) {
  const message = validatorError(config);
  const errors = validate(config, schema);
  if (!message || !VALIDATOR_ONLY.test(message)) {
    return (errors.length === 0) === (message === null);
  }
  if (errors.length === 0) {
    return true;
  }
  const pieces = new Map();
  for (const { pointer } of errors) {
    const [, key, job] = pointer.split("/").map(unescapePointer);
    if (key === undefined) {
      return false;
    }
    const isolated = structuredClone(GENERATED_BASE);
    if (key === "jobs" && job !== undefined && isObject(config.jobs)) {
      isolated.jobs[job] = config.jobs[job];
    } else {
      isolated[key] = config[key];
    }
    pieces.set(JSON.stringify(isolated), isolated);
  }
  // A piece that is the whole config can't be split further: both reject it.
  return [...pieces.values()].every((isolated) => isDeepStrictEqual(isolated, config) || agrees(isolated, schema));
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

  it("ship in the npm package", () => {
    assert.ok(readJson("package.json").files.includes("schema/"));
  });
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
      fullLabels: ["ci:full"],
      workspaces: ["apps/*"],
      jobs: { a: { workspaces: ["*"] }, b: { paths: ["b/**"] }, c: { workspaces: ["x"], paths: [] } },
      workspaceInputs: { api: ["db/**"] },
      noImpact: ["docs/**"],
      alwaysRun: ["build"],
      alwaysRunPaths: ["scripts/**"],
      markdownOnly: { exclude: ["content/**"] },
      remerge: { workflow: "ci.yaml" },
      release: { jobs: ["e2e"] },
      manual: { event: "workflow_dispatch", jobs: ["e2e"], pinnedSha: false },
      lint: { ignore: { "pin-actions": [".github/workflows/legacy.yml"] } },
    },
    "markdownOnly true, empty nested objects": { ...base, markdownOnly: true, manual: {}, release: {}, lint: {} },
    "every off switch": { ...base, markdownOnly: false, remerge: false, manual: false },
  };
  for (const [name, config] of Object.entries(valid)) {
    it(`accepts ${name}, with and without a version`, () => {
      assert.deepEqual(schemaErrors(config), []);
      assert.equal(validatorError(config), null);
      assert.deepEqual(schemaErrors(versioned(config)), []);
      assert.equal(validatorError(versioned(config)), null);
    });
  }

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
    { ...base, fullBranches: "main" },
    { ...base, fullBranches: [""] },
    { ...base, workspaces: [null] },
    { ...base, workspaceInputs: [] },
    { ...base, workspaceInputs: null },
    { ...base, workspaceInputs: { api: "db/**" } },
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

  // Legacy 1.x leniency: a config without a version is read as before, so these still pass the
  // validator. The schema rejects them, and so does the validator once the config has a version.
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
  ];
  for (const config of legacy) {
    it(`rejects ${JSON.stringify(config)} once it has a version`, () => {
      assert.notDeepEqual(schemaErrors(config), []);
      assert.equal(validatorError(config), null);
      assert.notDeepEqual(schemaErrors(versioned(config)), []);
      assert.notEqual(validatorError(versioned(config)), null);
    });
  }

  const validatorOnly = [
    { jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] } } },
    { ...base, alwaysRun: ["test"] },
    { ...base, planJob: "test" },
    { ...base, release: { jobs: ["result"] } },
    { ...base, manual: { jobs: ["e2e"] } },
  ];
  for (const config of validatorOnly) {
    it(`leaves ${JSON.stringify(config)} to the validator`, () => {
      assert.deepEqual(schemaErrors(versioned(config)), []);
      assert.match(validatorError(config), VALIDATOR_ONLY);
      assert.match(validatorError(versioned(config)), VALIDATOR_ONLY);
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
  it("counts a config both reject as agreement when the validator stops at a validator-only rule", () => {
    // The validator reports the second "*" job before it reaches lint; the schema rejects lint.
    const both = { version: 1, jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] } }, lint: "off" };
    assert.match(validatorError(both), /only one job may claim/);
    assert.notDeepEqual(schemaErrors(both), []);
    assert.equal(agrees(both), true);
    // With lint restored, only the validator-only rule is left, and the schema must accept it.
    assert.equal(agrees({ ...both, lint: {} }), true);
    assert.deepEqual(schemaErrors({ ...both, lint: {} }), []);
  });

  it("catches a schema that drifts on a value the validator-only rule hides", () => {
    // A drifted schema that wrongly rejects the workspace "api". The validator reports the two "*"
    // jobs first, but job c checked on its own shows the schema rejecting what the validator takes.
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

  it("agrees with the validator on generated configs", () => {
    const leaf = fc.oneof(
      fc.constantFrom(null, true, false, 0, 1, "", "x", "src/**", "ci.yml", "a/ci.yml", "../x", "*", "test", "e2e"),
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
          "e2e"
        ),
        tie("value"),
        { maxKeys: 3 }
      ),
    })).value;
    const key = fc.constantFrom(...CONFIG_KEYS);
    fc.assert(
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
  it("matches every action.yml: inputs, defaults, required, outputs", () => {
    assert.equal(ACTIONS.contract, "ci-kit.actions/v1");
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

  it("lists the values the code accepts", () => {
    const { plan, result } = ACTIONS.actions;
    assert.deepEqual(plan.inputs["config-source"].schema.enum, CONFIG_SOURCES);
    assert.deepEqual(result.inputs["config-source"].schema.enum, CONFIG_SOURCES);
    assert.deepEqual(result.inputs["plan-evidence"].schema.enum, PLAN_EVIDENCE);
    assert.deepEqual(result.inputs.bootstrap.schema.enum, BOOTSTRAP);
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
    assert.notDeepEqual(validate(planned.outputs.jobs.replace("{", "["), outputs.jobs.schema), []);
  });

  it("fails the plan closed on a config version it doesn't read", () => {
    const config = JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8"));
    const {
      root,
      base: baseSha,
      head,
    } = pullRequestCheckout({
      ".github/ci-kit.json": JSON.stringify({ ...config, version: 2 }),
    });
    const planned = run("plan", root, { payload: pr(baseSha, head), env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.equal(planned.status, 1);
    assert.match(planned.stdout, /::error::ci-kit config: version 2 isn't supported/);
    assert.equal(planned.outputs.jobs, undefined);
  });
});
