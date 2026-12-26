// R14's contribution contract (src/agent/contribution.mjs): the derived fields are recomputed and
// compared, freshness is read from the API, each evidence level is its own result, and the
// protected verifier's recomputation counts only when it is bound to exactly the contract's base
// (#112). Nothing asserted can raise a level or clear a check.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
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

  // #128 review: the schema requires a plan, and counts a step's characters as code points.
  it("rejects a contract with no plan, and holds the plan to the schema's bounds and unit", () => {
    assert.deepEqual(planProblems(undefined), ["the contract has no plan"]);
    assert.deepEqual(planProblems({ provenance: "agent", steps: [] }), []);
    const recomputed = contract();
    const planless = { ...recomputed };
    delete planless.plan;
    assert.deepEqual(differences(planless, recomputed), [{ pointer: "/plan", reason: "the contract has no plan" }]);
    const schema = loadSchema("ci-kit.contribution.v1.json");
    assert.ok(validate(planless, schema).some((p) => p.message === "must have plan"));
    // 2,000 astral characters are 4,000 UTF-16 units and 2,000 code points: within both validators.
    const wide = { provenance: "agent", steps: ["\u{1f600}".repeat(PLAN_LIMITS.stepLength)] };
    assert.deepEqual(planProblems(wide), []);
    assert.deepEqual(validate({ ...recomputed, plan: wide }, schema), []);
    for (const plan of [
      { provenance: "agent", steps: Array(PLAN_LIMITS.steps + 1).fill("x") },
      { provenance: "agent", steps: ["x".repeat(PLAN_LIMITS.stepLength + 1)] },
      { provenance: "agent", steps: ["a\u202eb"] },
      { provenance: "agent", steps: ["a\u{e0041}b"] },
      { provenance: "agent", steps: ["a\nb"] },
    ]) {
      assert.notDeepEqual(planProblems(plan), [], JSON.stringify(plan).slice(0, 60));
      assert.notDeepEqual(validate({ ...recomputed, plan }, schema), [], JSON.stringify(plan).slice(0, 60));
    }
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
  // #128 review: the binding derive read the grants at, the default branch and the repository id.
  it("is stale for a contract on another branch or repository than the binding read now, unknown unread", () => {
    const fresh = { tip: { sha: BASE }, policies: POLICIES };
    assert.equal(freshnessOf(claim, { ...fresh, binding: { ref: "develop", repositoryId: 42 } }).freshness, "fresh");
    const renamed = freshnessOf(claim, { ...fresh, binding: { ref: "trunk", repositoryId: 42 } });
    assert.deepEqual(renamed, { freshness: "stale", reasons: ["the contract's base isn't the default branch now"] });
    const moved = freshnessOf(claim, { ...fresh, binding: { ref: "develop", repositoryId: 43 } });
    assert.deepEqual(moved, { freshness: "stale", reasons: ["the contract is for another repository id"] });
    const unread = freshnessOf(claim, { ...fresh, binding: { ref: null, repositoryId: null } });
    assert.equal(unread.freshness, "unknown");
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
  it("property: only an exact base binding of the pinned App's completed run is pass or fail", async () => {
    const hex = fc.stringMatching(/^[0-9a-f]{40}$/);
    await fc.assert(
      // The generated base is the one bound to (#128 review): the run records that base, another
      // valid commit's, text that isn't a binding, or nothing.
      fc.property(
        hex,
        hex,
        fc.constantFrom("matching", "other", "text", "none"),
        fc.string(),
        fc.constantFrom("success", "failure", "neutral"),
        fc.constantFrom(APP, APP + 1),
        (base, other, recorded, text, conclusion, app) => {
          const external = {
            matching: verifiedBaseId(base),
            other: verifiedBaseId(other),
            text,
            none: null,
          }[recorded];
          const result = recomputationFor([run({ external_id: external, conclusion, app: { id: app } })], {
            baseSha: base,
            appId: APP,
          }).result;
          const bound = app === APP && external === verifiedBaseId(base);
          if (recorded === "matching") assert.equal(bound, app === APP);
          if (recorded === "other" && other !== base) assert.equal(bound, false);
          if (!bound) assert.equal(result, "unknown");
          else assert.equal(result, { success: "pass", failure: "fail", neutral: "unknown" }[conclusion]);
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

// CodeRabbit's review of #128: the published schemas hold what --check holds.
describe("agent contribution: the published schemas (#128 review)", () => {
  const schema = loadSchema("ci-kit.contribution.v1.json");
  const evidence = {
    contract: "ci-kit.evidence/v1",
    digest: `sha256:${"a".repeat(64)}`,
    consistency: "pass",
    execution: "observed",
    provenance: "authenticated",
  };

  it("accepts only an empty evidence list in a contract", () => {
    const built = contract();
    assert.deepEqual(validate(built, schema), []);
    const claimed = JSON.parse(JSON.stringify(built));
    claimed.verification.evidence = [evidence];
    assert.deepEqual(
      validate(claimed, schema).map((p) => p.pointer),
      ["/verification/evidence/0"]
    );
  });

  it("holds an embedded finding to the standalone finding schema", () => {
    const finding = {
      tool: "ark",
      format: "agent-readiness-kit/1.0.0",
      digest: `sha256:${"b".repeat(64)}`,
      id: "instructions",
      severity: "low",
      path: null,
      text: "no lint command",
      raises: { review: false, verification: "none" },
    };
    assert.deepEqual(validate(contract({ findings: [finding] }), schema), []);
    const odd = validate(contract({ findings: [{ ...finding, severity: 42 }] }), schema);
    assert.deepEqual(
      odd.map((p) => p.pointer),
      ["/findings/0/severity"]
    );
    assert.notDeepEqual(validate(contract({ findings: [{ ...finding, extra: 1 }] }), schema), []);
  });

  it("requires a passing check's results and binding, and keeps a sparse failure valid", () => {
    const plan = loadSchema("ci-kit.agent-plan.v1.json");
    const passing = {
      version: "ci-kit.agent-plan/v1",
      ok: true,
      command: "check",
      consistency: "consistent",
      freshness: "fresh",
      recomputation: "not-active",
      evidence: [],
      checked: { base: BASE, head: null, pullRequest: null },
      findings: { count: 0, review: false, verification: "none", malformed: 0 },
      problems: [],
      notes: [],
    };
    assert.deepEqual(validate(passing, plan), []);
    const bare = { version: "ci-kit.agent-plan/v1", ok: true, command: "check", problems: [], notes: [] };
    assert.notDeepEqual(validate(bare, plan), []);
    const unbound = { ...passing };
    delete unbound.checked;
    assert.notDeepEqual(validate(unbound, plan), []);
    assert.notDeepEqual(validate({ ...passing, freshness: "unknown" }, plan), []);
    assert.notDeepEqual(validate({ ...passing, recomputation: "unknown" }, plan), []);
    assert.deepEqual(validate({ ...bare, ok: false, problems: ["the grants are unreadable"] }, plan), []);
    assert.deepEqual(validate({ ...bare, command: "plan", ok: false }, plan), []);
    assert.notDeepEqual(validate({ ...bare, command: "plan" }, plan), [], "an accepted plan carries its contract");
    assert.deepEqual(validate({ ...bare, command: "plan", contract: contract() }, plan), []);
  });

  it("holds every success to no problem, a base it read and, with a pull request, a bound head (#128 review)", () => {
    const plan = loadSchema("ci-kit.agent-plan.v1.json");
    const passing = {
      version: "ci-kit.agent-plan/v1",
      ok: true,
      command: "check",
      consistency: "consistent",
      freshness: "fresh",
      recomputation: "not-active",
      evidence: [],
      checked: { base: BASE, head: null, pullRequest: null },
      findings: { count: 0, review: false, verification: "none", malformed: 0 },
      problems: [],
      notes: [],
    };
    const denied = ["the change is denied"];
    assert.notDeepEqual(validate({ ...passing, problems: denied }, plan), []);
    const accepted = { version: "ci-kit.agent-plan/v1", ok: true, command: "plan", contract: contract(), notes: [] };
    assert.deepEqual(validate({ ...accepted, problems: [] }, plan), []);
    assert.notDeepEqual(validate({ ...accepted, problems: denied }, plan), []);
    assert.deepEqual(validate({ ...accepted, ok: false, problems: denied }, plan), [], "a failure keeps its problems");
    assert.notDeepEqual(validate({ ...passing, checked: { base: null, head: null, pullRequest: null } }, plan), []);
    assert.deepEqual(validate({ ...passing, checked: { base: BASE, head: BASE, pullRequest: null } }, plan), []);
    const named = { ...passing, checked: { base: BASE, head: BASE, pullRequest: 9 } };
    assert.notDeepEqual(validate(named, plan), [], "a pull request's check carries its pushes");
    assert.deepEqual(validate({ ...named, pushes: { status: "bound", reasons: [] } }, plan), []);
    assert.notDeepEqual(validate({ ...named, pushes: { status: "unknown", reasons: ["x"] } }, plan), []);
    const headless = { ...named, checked: { base: BASE, head: null, pullRequest: 9 } };
    assert.notDeepEqual(validate({ ...headless, pushes: { status: "bound", reasons: [] } }, plan), []);
  });
});
