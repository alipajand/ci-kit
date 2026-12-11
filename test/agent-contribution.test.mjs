// R14's contribution contract (src/agent/contribution.mjs): the derived fields are recomputed and
// compared, freshness is read from the API, each evidence level is its own result, and the
// protected verifier's recomputation counts only when it is bound to exactly the contract's base
// (#112). Nothing asserted can raise a level or clear a check.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  CONTRIBUTION_CONTRACT,
  PLAN_LIMITS,
  buildContribution,
  checkVerdict,
  differences,
  digestOf,
  evidenceLevels,
  freshnessOf,
  planProblems,
  recomputationFor,
  requiredOf,
} from "../src/agent/contribution.mjs";
import { preChange } from "../src/agent/verification.mjs";
import { buildRunEvidence, sealEvidence } from "../src/run-evidence.mjs";
import { verifiedBaseId } from "../src/verify.mjs";
import { CONFIG, WORKSPACES } from "./helpers.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

const BASE = "a".repeat(40);
const OTHER = "b".repeat(40);
const HEAD = "c".repeat(40);
const APP = 4242;
const POLICIES = [
  { kind: "agent-grants", path: ".github/ci-kit-agents.json", source: "base", digest: `sha256:${"1".repeat(64)}` },
];

function derived(scope = ["apps/api/**"], kind = "code") {
  const pre = preChange(CONFIG, { scope, kind, baseRef: "develop", workspaces: WORKSPACES, unknown: [] });
  return {
    repository: { name: "acme/app", id: 42 },
    base: { ref: "develop", sha: BASE },
    ciKit: { version: "1.8.0", commit: "d".repeat(40) },
    taxonomy: { version: "ci-kit.agent-taxonomy/v1", digest: `sha256:${"2".repeat(64)}` },
    policies: POLICIES,
    identity: { type: "user", id: 1234567, authenticated: true },
    capabilities: [
      {
        contract: "ci-kit.authorization/v1",
        action: "branch.push-draft",
        decision: "allow",
        digest: `sha256:${"3".repeat(64)}`,
      },
    ],
    affected: { workspaces: ["api"], components: [], uncertain: false },
    required: requiredOf(pre, "plan"),
    review: [{ path: "apps/api/**", owners: ["@acme/api"] }],
  };
}
const contract = (overrides = {}) =>
  buildContribution({
    derived: derived(),
    task: { issue: { number: 7 }, kind: "code", scope: ["apps/api/**"] },
    ...overrides,
  });

describe("agent contribution: the contract", () => {
  it("builds a frozen contract that the published schema accepts, with a digest over derived and declared fields", () => {
    const built = contract();
    assert.equal(built.version, CONTRIBUTION_CONTRACT);
    assert.deepEqual(validate(built, loadSchema("ci-kit.contribution.v1.json")), []);
    assert.ok(Object.isFrozen(built) && Object.isFrozen(built.verification.required));
    assert.equal(built.digest, digestOf(built));
    assert.deepEqual(built.verification.required.jobs, ["test-api"]);
    assert.deepEqual(built.review.independent, { required: true, excluded: ["author", "known-agents", "dispatcher"] });
  });

  it("leaves the asserted fields outside the digest, and every derived or declared field inside it", () => {
    const a = contract();
    const b = contract({
      plan: { provenance: "model", steps: ["anything"] },
      findings: [{ x: 1 }],
      attribution: [{ source: "trailer", claim: "bot" }],
    });
    assert.equal(a.digest, b.digest);
    const c = buildContribution({
      derived: derived(),
      task: { issue: { number: 7 }, kind: "code", scope: ["apps/api/**", "docs/**"] },
    });
    assert.notEqual(a.digest, c.digest);
  });

  it("finds every difference in a derived or declared field, and a digest that doesn't match", () => {
    const recomputed = contract();
    assert.deepEqual(differences(recomputed, recomputed), []);
    const fields = [
      ["/repository", (d) => ({ ...d, repository: { name: "acme/app", id: 43 } })],
      ["/base", (d) => ({ ...d, base: { ref: "develop", sha: OTHER } })],
      ["/agent/identity", (d) => ({ ...d, agent: { ...d.agent, identity: "unknown" } })],
      [
        "/verification/required",
        (d) => ({ ...d, verification: { ...d.verification, required: { ...d.verification.required, jobs: [] } } }),
      ],
      ["/task", (d) => ({ ...d, task: { ...d.task, kind: "documentation" } })],
      ["/review/required", (d) => ({ ...d, review: { ...d.review, required: [] } })],
    ];
    for (const [pointer, change] of fields) {
      const tampered = change(JSON.parse(JSON.stringify(recomputed)));
      const found = differences(tampered, recomputed).map((d) => d.pointer);
      assert.ok(found.includes(pointer), `${pointer}: ${found}`);
      assert.ok(found.includes("/digest"), `a tampered ${pointer} keeps its old digest`);
      // Re-digesting doesn't help: the field still differs from the recomputation.
      const redigested = { ...tampered, digest: digestOf(tampered) };
      assert.deepEqual(
        differences(redigested, recomputed).map((d) => d.pointer),
        [pointer]
      );
    }
    assert.deepEqual(differences({ ...recomputed, version: "ci-kit.contribution/v2" }, recomputed), [
      { pointer: "/version", reason: "not ci-kit.contribution/v1" },
    ]);
  });

  it("bounds the asserted plan: steps, length, control and bidirectional characters", () => {
    assert.deepEqual(planProblems({ provenance: "agent", steps: ["read", "edit"] }), []);
    assert.match(
      planProblems({ provenance: "agent", steps: Array(PLAN_LIMITS.steps + 1).fill("x") })[0],
      /more than 50/
    );
    assert.match(planProblems({ provenance: "agent", steps: ["x".repeat(2001)] })[0], /over 2000/);
    for (const char of [
      "\u202e",
      "\u2066",
      "\u0007",
      "\u200b",
      "\ufeff",
      "\t",
      "\n",
      "\u2028",
      "\u00ad",
      "\u{e0041}",
    ]) {
      assert.match(planProblems({ provenance: "agent", steps: [`a${char}b`] })[0], /control or bidirectional/);
    }
    assert.match(planProblems({ provenance: "robot", steps: [] })[0], /provenance/);
    assert.match(planProblems({ steps: "x" })[0], /isn't an object/);
  });
});

describe("agent contribution: freshness, read from the API", () => {
  const claim = contract();
  it("is fresh only when the remote tip is the base, the policies match and the pull request agrees", () => {
    assert.equal(freshnessOf(claim, { tip: { sha: BASE }, policies: POLICIES }).freshness, "fresh");
    assert.equal(
      freshnessOf(claim, {
        tip: { sha: BASE },
        policies: POLICIES,
        pull: { baseRef: "develop", head: HEAD },
        head: HEAD,
      }).freshness,
      "fresh"
    );
  });
  it("is stale for a moved base, a changed policy, a retargeted pull request or another head", () => {
    const cases = [
      [{ tip: { sha: OTHER }, policies: POLICIES }, /moved/],
      [{ tip: { sha: BASE }, policies: [{ ...POLICIES[0], digest: `sha256:${"9".repeat(64)}` }] }, /policy changed/],
      [
        {
          tip: { sha: BASE },
          policies: [...POLICIES, { kind: "codeowners", path: ".github/CODEOWNERS", source: "base", digest: null }],
        },
        /policy changed/,
      ],
      [{ tip: { sha: BASE }, policies: POLICIES, pull: { baseRef: "main", head: HEAD }, head: HEAD }, /retargeted/],
      [{ tip: { sha: BASE }, policies: POLICIES, pull: { baseRef: "develop", head: OTHER }, head: HEAD }, /--head/],
    ];
    for (const [input, reason] of cases) {
      const result = freshnessOf(claim, input);
      assert.equal(result.freshness, "stale");
      assert.match(result.reasons.join("; "), reason);
    }
  });
  it("is unknown when the tip, the policies or the pull request weren't read, never fresh", () => {
    assert.equal(freshnessOf(claim, { tip: { unknown: "403" }, policies: POLICIES }).freshness, "unknown");
    assert.equal(freshnessOf(claim, { tip: undefined, policies: POLICIES }).freshness, "unknown");
    assert.equal(freshnessOf(claim, { tip: { sha: BASE }, policies: null }).freshness, "unknown");
    assert.equal(
      freshnessOf(claim, { tip: { sha: BASE }, policies: POLICIES, pull: null, head: HEAD }).freshness,
      "unknown"
    );
    // Stale wins over unknown: what is known to be wrong is reported as stale.
    assert.equal(freshnessOf(claim, { tip: { sha: OTHER }, policies: null }).freshness, "stale");
  });
});

describe("agent contribution: the verifier's recomputation, bound to the base (#112)", () => {
  const run = (overrides = {}) => ({
    name: "ci-kit verify",
    app: { id: APP },
    status: "completed",
    conclusion: "success",
    external_id: verifiedBaseId(BASE),
    ...overrides,
  });
  const matrix = [
    ["the pinned App's completed run recording exactly the base, success", [run()], "pass"],
    ["the same, failure", [run({ conclusion: "failure" })], "fail"],
    ["a neutral, cancelled or skipped conclusion", [run({ conclusion: "neutral" })], "unknown"],
    ["still in progress", [run({ status: "in_progress", conclusion: null })], "unknown"],
    ["no external_id", [run({ external_id: null })], "unknown"],
    ["an external_id in another form", [run({ external_id: `base=${BASE}` })], "unknown"],
    ["an external_id with trailing text", [run({ external_id: `${verifiedBaseId(BASE)} ` })], "unknown"],
    [
      "another base recorded (the base moved, or a replayed run)",
      [run({ external_id: verifiedBaseId(OTHER) })],
      "unknown",
    ],
    ["a run of that name by another App", [run({ app: { id: APP + 1 } })], "unknown"],
    ["two runs of the pinned App", [run(), run()], "unknown"],
    ["no verifier run on the head", [run({ name: "build" })], "not-active"],
    ["no check runs at all", [], "not-active"],
    ["the head's check runs weren't read", null, "unknown"],
  ];
  for (const [name, runs, expected] of matrix) {
    it(`${expected}: ${name}`, () => {
      assert.equal(recomputationFor(runs, { baseSha: BASE, appId: APP }).result, expected);
    });
  }
  it("is unknown without a base or a pinned App to bind to", () => {
    assert.equal(recomputationFor([run()], { baseSha: "main", appId: APP }).result, "unknown");
    assert.equal(recomputationFor([run()], { baseSha: BASE, appId: 0 }).result, "unknown");
  });
  it("property: only an exact base binding of the pinned App's completed run is pass or fail", () => {
    const hex = fc.stringMatching(/^[0-9a-f]{40}$/);
    fc.assert(
      fc.property(
        hex,
        fc.option(fc.oneof(hex.map(verifiedBaseId), fc.string())),
        fc.constantFrom("success", "failure", "neutral"),
        fc.constantFrom(APP, APP + 1),
        (base, external, conclusion, app) => {
          const result = recomputationFor([run({ external_id: external, conclusion, app: { id: app } })], {
            baseSha: BASE,
            appId: APP,
          }).result;
          const bound = app === APP && external === verifiedBaseId(BASE);
          if (!bound) assert.equal(result, "unknown");
          else assert.equal(result, { success: "pass", failure: "fail", neutral: "unknown" }[conclusion]);
          void base;
        }
      ),
      { numRuns: 300 }
    );
  });
});

describe("agent contribution: evidence levels, each its own result", () => {
  const merge = "e".repeat(40);
  const sealed = () =>
    Buffer.from(
      sealEvidence(
        buildRunEvidence({
          identity: {
            repository: { name: "acme/app", id: 42 },
            run: { id: 9, attempt: 1, job: "result" },
            commit: merge,
          },
          context: { event: "push", baseRef: "main", before: "f".repeat(40) },
          payload: {},
          env: {},
          workflow: {
            path: ".github/workflows/ci.yml",
            ref: "acme/app/.github/workflows/ci.yml@refs/heads/main",
            commit: merge,
            blob: "d".repeat(40),
          },
          source: { origin: "bootstrap", path: ".github/ci-kit.json", sha: "", digest: "" },
          config: null,
          needs: { build: { result: "success" } },
          verdict: { ok: true },
        })
      ).text
    );

  it("records consistency from verify-evidence, and provenance as unknown even when consistent and observed", () => {
    const levels = evidenceLevels(sealed(), { repository: "acme/app", sha: merge }, { execution: "observed" });
    assert.deepEqual([levels.consistency, levels.execution, levels.provenance], ["pass", "observed", "unknown"]);
    assert.match(levels.digest, /^sha256:[0-9a-f]{64}$/);
  });
  it("fails consistency for altered bytes or another expected commit, and never infers execution", () => {
    const bytes = sealed();
    const altered = Buffer.from(bytes.toString("utf8").replace('"success"', '"failure"'));
    assert.equal(evidenceLevels(altered, { repository: "acme/app", sha: merge }).consistency, "fail");
    const other = evidenceLevels(bytes, { repository: "acme/app", sha: OTHER });
    assert.deepEqual([other.consistency, other.execution], ["fail", "unknown"]);
    assert.equal(
      evidenceLevels(bytes, { repository: "acme/app", sha: merge }, { execution: "trust me" }).execution,
      "unknown"
    );
  });
});

describe("agent contribution: the --check verdict", () => {
  const recomputed = contract();
  const fresh = { freshness: "fresh", reasons: [] };
  const notActive = { result: "not-active", reason: "no verifier check run on the head" };

  it("passes a consistent, fresh contract with the verifier not active, and reports that", () => {
    const verdict = checkVerdict({ claim: recomputed, recomputed, freshness: fresh, recomputation: notActive });
    assert.deepEqual(verdict, { ok: true, consistency: "consistent", freshness: "fresh", problems: [] });
  });
  it("fails on stale or unknown freshness, a failed or unknown recomputation, and any difference", () => {
    const fails = [
      { freshness: { freshness: "stale", reasons: ["moved"] } },
      { freshness: { freshness: "unknown", reasons: ["403"] } },
      { recomputation: { result: "fail", reason: null } },
      { recomputation: { result: "unknown", reason: "another base" } },
      { claim: { ...recomputed, base: { ref: "develop", sha: OTHER } } },
      { problems: ["a path outside the grant"] },
    ];
    for (const change of fails) {
      const verdict = checkVerdict({
        claim: recomputed,
        recomputed,
        freshness: fresh,
        recomputation: notActive,
        ...change,
      });
      assert.equal(verdict.ok, false, JSON.stringify(change));
    }
  });
  it("requires an evidence level only from its own result: consistency never stands in for execution or provenance", () => {
    const consistent = [{ consistency: "pass", execution: "unknown", provenance: "unknown" }];
    const base = { claim: recomputed, recomputed, freshness: fresh, recomputation: notActive, evidence: consistent };
    assert.equal(checkVerdict({ ...base, require: { consistency: true } }).ok, true);
    assert.equal(checkVerdict({ ...base, require: { execution: true } }).ok, false);
    assert.equal(checkVerdict({ ...base, require: { provenance: true } }).ok, false);
    const observed = [{ consistency: "fail", execution: "observed", provenance: "unknown" }];
    assert.equal(checkVerdict({ ...base, evidence: observed, require: { execution: true } }).ok, false);
  });
});
