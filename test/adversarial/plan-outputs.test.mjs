/**
 * Threat: the pull request changes what the plan job outputs. A step before `ci-kit/plan` runs
 * its code (an install script, say) and writes `test-api=false` to $GITHUB_OUTPUT, rewrites the
 * config or the event file, or plants a refs/replace entry so git returns another config; a step
 * after it writes the outputs the job forwards; `env:` loads code into the plan action. Or the
 * outputs arrive malformed or contradict the event.
 * Defence: lint `plan-isolation` allows only actions/checkout and the plan in the plan job, with
 * read-only permissions and no `env:`, container or matrix (RULES.md rule 29);
 * git runs with --no-replace-objects; the judge discards outputs that are malformed or don't fit
 * the event and then requires every job. Well-formed outputs that fit the event are the
 * forged-evidence limitation (forged-evidence.test.mjs).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveConfig } from "../../src/config-source.mjs";
import { normalizeConfig } from "../../src/config.mjs";
import { lintWorkflow } from "../../src/lint.mjs";
import { CONFIG } from "../helpers.mjs";
import { PR, fixtureRepository, judge, needsFor, plan } from "./attack.mjs";

const ROOT = join(import.meta.dirname, "../..");
const TEMPLATE = readFileSync(join(ROOT, "templates/.github/workflows/ci.yml"), "utf8");
const TEMPLATE_CONFIG = normalizeConfig(JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8")));
const PLAN_STEP = "      - name: Plan the jobs\n        id: plan\n";

describe("adversarial: plan outputs", () => {
  it("lint flags a step that runs before the plan in the plan job", () => {
    for (const step of [
      "      - name: Install\n        run: npm ci\n\n",
      '      - run: echo "test-api=false" >> "$GITHUB_OUTPUT"\n',
      "      - uses: actions/setup-node@0000000000000000000000000000000000000000 # v1\n",
      // A local action named plan ends nothing: the install after it still runs before the plan.
      "      - uses: ./tools/plan\n      - name: Install\n        run: npm ci\n\n",
      // A step whose multiline name holds checkout text is still a shell step.
      "      - name: |\n          uses: actions/checkout@0000000000000000000000000000000000000000\n" +
        "          persist-credentials: false\n        run: npm ci\n\n",
    ]) {
      const rules = lintWorkflow("ci.yml", TEMPLATE.replace(PLAN_STEP, step + PLAN_STEP), TEMPLATE_CONFIG).map(
        (f) => f.rule
      );
      assert.ok(rules.includes("plan-isolation"), step);
    }
  });

  it("lint flags a step after the plan, and env that reaches the plan action (#26)", () => {
    const after = "          config-source: base\n";
    for (const [from, to] of [
      [after, `${after}\n      - run: echo "test-api=false" >> "$GITHUB_OUTPUT"\n`],
      [after, `${after}\n      - uses: actions/github-script@0000000000000000000000000000000000000000 # v1\n`],
      [PLAN_STEP, `${PLAN_STEP}        env:\n          NODE_OPTIONS: --require ./x.js\n`],
      ["      pull-requests: read # the merge-conflict check\n", "      pull-requests: write\n"],
    ]) {
      assert.ok(TEMPLATE.includes(from), from);
      const rules = lintWorkflow("ci.yml", TEMPLATE.replace(from, to), TEMPLATE_CONFIG).map((f) => f.rule);
      assert.ok(rules.includes("plan-isolation"), to);
    }
  });

  it("a refs/replace entry in the clone can't swap the base's config", async () => {
    const repo = fixtureRepository();
    const blob = repo.git("rev-parse", `${repo.base}:.github/ci-kit.json`);
    const narrowed = JSON.parse(readFileSync(join(repo.root, ".github/ci-kit.json"), "utf8"));
    narrowed.jobs["test-api"] = { paths: ["never/**"] };
    const fake = repo.git("hash-object", "-w", "--stdin", { input: JSON.stringify(narrowed) });
    assert.match(fake, /^[0-9a-f]{40}$/);
    repo.git("replace", blob, fake);
    const source = await resolveConfig({
      root: repo.root,
      configPath: ".github/ci-kit.json",
      source: "base",
      event: "pull_request",
      payload: { pull_request: { base: { sha: repo.base } } },
    });
    assert.deepEqual(source.config.jobs["test-api"].workspaces, ["api"]);
    assert.equal(plan(source.config, ["apps/api/a.ts"]).jobs["test-api"], true);
  });

  it("forged outputs that are malformed or don't fit the event make every job required", () => {
    const honest = plan(CONFIG, ["apps/web/a.tsx"]);
    const forge = (outputs, context = PR) => {
      const needs = needsFor(CONFIG, honest);
      needs[CONFIG.planJob].outputs = { ...needs[CONFIG.planJob].outputs, ...outputs };
      return judge(CONFIG, needs, context);
    };
    assert.equal(forge({}), true, "the honest plan passes");
    assert.equal(forge({ "test-api": "False" }), false);
    assert.equal(forge({ "test-api": undefined }), false);
    assert.equal(forge({ mode: "skip" }), false);
    assert.equal(forge({ mode: "markdown", "test-web": "false" }, { ...PR, baseRef: "main" }), false);
    assert.equal(forge({}, { ...PR, baseRef: "main" }), false, "a full branch must run everything");
    assert.equal(forge({ mode: "draft", "test-web": "false" }), false, "a ready pull request isn't a draft");
  });

  it("a draft profile never makes a draft pass, honest or forged (#23)", () => {
    const raw = JSON.parse(readFileSync(join(ROOT, "test/fixtures/monorepo/.github/ci-kit.json"), "utf8"));
    const profiled = normalizeConfig({ ...raw, draft: { jobs: ["test-web"] } });
    const DRAFT = { ...PR, draft: true };
    // Every job ran and succeeded, under the honest draft plan or one that claims to be full.
    const everyJob = Object.fromEntries(Object.keys(profiled.jobs).map((job) => [job, { result: "success" }]));
    for (const outputs of [{}, { mode: "full" }, { mode: "impact" }]) {
      const honest = plan(profiled, ["apps/web/a.tsx"], { draft: true });
      assert.equal(honest.mode, "draft");
      const needs = needsFor(profiled, honest, everyJob);
      needs[profiled.planJob].outputs = { ...needs[profiled.planJob].outputs, ...outputs };
      assert.equal(judge(profiled, needs, DRAFT), false, JSON.stringify(outputs));
    }
  });
});
