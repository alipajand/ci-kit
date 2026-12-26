import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  CI_KIT_VERSION,
  buildEvidence,
  canonicalJson,
  changesOf,
  coverageProblems,
  digestOf,
  evidenceOutputs,
  evidenceProblems,
  parseEvidence,
} from "../src/evidence.mjs";
import { CONFIG } from "./helpers.mjs";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);
const ENV = {
  GITHUB_REPOSITORY: "o/r",
  GITHUB_RUN_ID: "42",
  GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/pull/7/merge",
  GITHUB_WORKFLOW_SHA: MERGE,
  GITHUB_SHA: MERGE,
  GITHUB_JOB: "changes",
  GITHUB_RUN_ATTEMPT: "1",
};
const CONTEXT = { event: "pull_request", baseRef: "develop", draft: false };
const PAYLOAD = { pull_request: { number: 7, draft: false, base: { ref: "develop", sha: BASE }, head: { sha: HEAD } } };
const SOURCE = { origin: "base", path: ".github/ci-kit.json", sha: BASE, digest: digestOf("{}") };
const PLAN = {
  mode: "impact",
  jobs: { "test-api": true, "test-web": false, worker: false, migrations: false },
};

const evidenceFor = (overrides = {}) =>
  buildEvidence({
    plan: PLAN,
    source: SOURCE,
    context: CONTEXT,
    payload: PAYLOAD,
    env: ENV,
    checkout: MERGE,
    compared: { base: BASE, head: MERGE },
    changedFiles: ["apps/api/a.ts"],
    ...overrides,
  });

const outputsFor = (plan = PLAN) => ({
  mode: plan.mode,
  reason: "x",
  ...Object.fromEntries(Object.entries(plan.jobs).map(([job, run]) => [job, String(run)])),
});

const expected = (overrides = {}) => ({
  config: CONFIG,
  outputs: outputsFor(),
  source: SOURCE,
  context: CONTEXT,
  payload: PAYLOAD,
  env: ENV,
  ...overrides,
});

const problemsOf = (evidence, overrides) =>
  evidenceProblems(parseEvidence(canonicalJson(evidence)).evidence, expected(overrides));

describe("evidence", () => {
  it("serializes canonically: sorted keys at every level, one form per value", async () => {
    assert.equal(canonicalJson({ b: [2, { d: 1, c: null }], a: "x" }), '{"a":"x","b":[2,{"c":null,"d":1}]}');
    assert.equal(canonicalJson(true), "true");
    assert.throws(() => canonicalJson(Number.NaN), /finite/);
    assert.throws(() => canonicalJson({ a: undefined }), /undefined/);
    await fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = canonicalJson(value);
        assert.equal(canonicalJson(JSON.parse(text)), text);
      })
    );
  });

  it("digests changed files regardless of order and repeats", () => {
    assert.deepEqual(changesOf(["b", "a", "b"]), changesOf(["a", "b"]));
    assert.equal(changesOf(["a"]).count, 1);
    assert.notEqual(changesOf(["a"]).digest, changesOf(["b"]).digest);
    assert.equal(changesOf(null), null);
    assert.match(digestOf(""), /^sha256:e3b0c442/);
  });

  it("round-trips: a plan's evidence output parses and matches its own run", () => {
    const outputs = evidenceOutputs(evidenceFor());
    const parsed = parseEvidence(outputs.evidence);
    assert.equal(parsed.problem, undefined);
    assert.equal(parsed.digest, outputs["evidence-digest"]);
    assert.equal(parsed.evidence.ciKit, CI_KIT_VERSION);
    assert.deepEqual(evidenceProblems(parsed.evidence, expected()), []);
  });

  it("rejects evidence that is missing, malformed, non-canonical or another version", () => {
    const good = evidenceFor();
    const cases = [
      [undefined, /no evidence output/],
      ["", /no evidence output/],
      ["{", /isn't valid JSON/],
      ["[]", /isn't a JSON object/],
      [JSON.stringify(good, null, 1), /canonical form/],
      [canonicalJson({ ...good, v: 2 }), /version 2/],
      [canonicalJson({ ...good, run: null }), /missing ciKit, run/],
      [canonicalJson({ ...good, run: { ...good.run, runId: 42 } }), /run\.runId isn't a string/],
      [canonicalJson({ ...good, event: { ...good.event, draft: "no" } }), /event is malformed/],
      [canonicalJson({ ...good, pullRequest: "7" }), /pullRequest is malformed/],
      [canonicalJson({ ...good, checkout: 1 }), /checkout or compared/],
      [canonicalJson({ ...good, changes: { count: 1, digest: "md5:x" } }), /changes are malformed/],
      // Not a string: no coercion, and no throw before the all-jobs fallback.
      [canonicalJson({ ...good, changes: { count: 1, digest: { toString: null } } }), /changes are malformed/],
      [
        canonicalJson({ ...good, changes: { count: 1, digest: [`sha256:${"0".repeat(64)}`] } }),
        /changes are malformed/,
      ],
      [canonicalJson({ ...good, config: { ...good.config, digest: null } }), /config\.digest/],
      [canonicalJson({ ...good, jobs: { "test-api": "true" } }), /mode or jobs are malformed/],
    ];
    for (const [text, problem] of cases) {
      assert.match(parseEvidence(text).problem, problem, String(text).slice(0, 60));
    }
  });

  it("finds a plan from another run, workflow, commit or pull request (stale or replayed)", () => {
    const good = evidenceFor();
    const cases = [
      [{ ...good, ciKit: "0.0.1" }, /ci-kit version/],
      [{ ...good, run: { ...good.run, runId: "41" } }, /run\.runId is "41", not "42"/],
      [{ ...good, run: { ...good.run, repository: "fork/r" } }, /run\.repository/],
      [{ ...good, run: { ...good.run, workflowRef: "o/r/.github/workflows/other.yml@x" } }, /run\.workflowRef/],
      [{ ...good, run: { ...good.run, workflowSha: HEAD } }, /run\.workflowSha/],
      [{ ...good, run: { ...good.run, sha: HEAD } }, /run\.sha/],
      [{ ...good, event: { ...good.event, name: "push" } }, /the event is "push"/],
      [{ ...good, event: { ...good.event, baseRef: "main" } }, /the base ref/],
      [{ ...good, event: { ...good.event, draft: true } }, /draft is true/],
      [{ ...good, pullRequest: { ...good.pullRequest, number: 8 } }, /pullRequest\.number/],
      [{ ...good, pullRequest: { ...good.pullRequest, baseSha: HEAD } }, /pullRequest\.baseSha/],
      [{ ...good, pullRequest: { ...good.pullRequest, headSha: BASE } }, /pullRequest\.headSha/],
      [{ ...good, pullRequest: null }, /names no pull request/],
      [{ ...good, checkout: BASE }, /not the commit under test/],
      [{ ...good, compared: { base: BASE, head: HEAD } }, /compared a commit other than its checkout/],
    ];
    for (const [evidence, problem] of cases) {
      const found = problemsOf(evidence);
      assert.ok(
        found.some((line) => problem.test(line)),
        `${problem}: ${found.join("; ")}`
      );
    }
    // A pull request's head is a commit under test too, when the workflow checks it out.
    assert.deepEqual(problemsOf({ ...good, checkout: HEAD, compared: { base: BASE, head: HEAD } }), []);
  });

  it("finds a plan made from another config: the mixed-source case", () => {
    const good = evidenceFor();
    assert.match(
      problemsOf({ ...good, config: { ...good.config, origin: "workspace", sha: "" } }).join("; "),
      /config\.origin is "workspace", not "base".*config\.sha/
    );
    assert.match(
      problemsOf({ ...good, config: { ...good.config, digest: digestOf('{"version":1,"jobs":{}}') } }).join("; "),
      /config\.digest/
    );
    assert.match(problemsOf({ ...good, config: { ...good.config, path: "ci-kit.json" } }).join("; "), /config\.path/);
  });

  it("finds evidence that disagrees with the plan outputs it came with", () => {
    const good = evidenceFor();
    const skipping = { ...outputsFor(), "test-api": "false" };
    assert.match(problemsOf(good, { outputs: skipping }).join("; "), /test-api=true, the output says false/);
    assert.match(problemsOf(good, { outputs: { ...outputsFor(), mode: "markdown" } }).join("; "), /mode/);
    assert.match(problemsOf({ ...good, jobs: { "test-api": true } }).join("; "), /the evidence plans test-api, not/);
  });

  it("can't be checked without the run's own identity, and a non-pull-request run names none", () => {
    assert.match(problemsOf(evidenceFor(), { env: { ...ENV, GITHUB_RUN_ID: "" } }).join("; "), /GITHUB_RUN_ID/);
    assert.match(
      problemsOf(evidenceFor(), { env: { ...ENV, GITHUB_WORKFLOW_SHA: "" } }).join("; "),
      /GITHUB_WORKFLOW_SHA/
    );
    const push = { event: "push", baseRef: "develop", draft: false };
    const pushed = evidenceFor({ context: push, payload: {}, compared: { base: BASE, head: MERGE } });
    assert.equal(pushed.pullRequest, null);
    assert.deepEqual(problemsOf(pushed, { context: push, payload: {} }), []);
    assert.match(problemsOf(evidenceFor(), { context: push, payload: {} }).join("; "), /isn't one/);
    const blind = { pull_request: { number: 7, base: { sha: "" }, head: { sha: "" } } };
    assert.match(problemsOf(evidenceFor(), { payload: blind }).join("; "), /can't see the pull request's base/);
  });

  it("requires a plan to cover the judge's own plan, and lets it run more", () => {
    const evidence = evidenceFor();
    const changes = changesOf(["apps/api/a.ts"]);
    assert.deepEqual(coverageProblems(PLAN, outputsFor(), evidence, changes), []);
    const all = { mode: "full", jobs: { ...PLAN.jobs, "test-web": true, worker: true, migrations: true } };
    assert.deepEqual(coverageProblems(PLAN, outputsFor(all), evidence, changes), []);
    const narrower = outputsFor({ mode: "impact", jobs: { ...PLAN.jobs, "test-api": false } });
    assert.match(coverageProblems(PLAN, narrower, evidence, changes).join(), /skips test-api, which the judge's/);
    const markdown = outputsFor({ mode: "markdown", jobs: { ...PLAN.jobs, "test-api": false } });
    assert.match(coverageProblems({ mode: "impact", jobs: {} }, markdown, evidence, changes).join(), /Markdown-only/);
    assert.match(
      coverageProblems(PLAN, outputsFor(), evidence, changesOf(["apps/api/a.ts", "apps/web/b.tsx"])).join(),
      /the plan saw 1 changed file \(.*\), the judge sees 2 changed files/
    );
    assert.match(coverageProblems(PLAN, outputsFor(), evidence, null).join(), /the judge sees no diff/);
  });
});
