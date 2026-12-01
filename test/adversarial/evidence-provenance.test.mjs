/**
 * Threat: the judge reads evidence that ci-kit's plan step of this run didn't write. A step after
 * the plan (or in place of it) writes self-consistent evidence for this run, commit and config and
 * the job output names it; or a re-run hands the judge evidence from an earlier attempt of the
 * plan job.
 * Defence: `plan-authenticity: api` (#26) reads the workflow file the run executed and the run's
 * jobs API: the plan job may only check out and plan, its `evidence` output must be the plan
 * step's own, the evidence's producer must be that step, and the plan job's record must be of this
 * run and of the attempt the evidence names, with only the workflow's steps. Any mismatch makes
 * the plan unusable, so every job is required (test/authenticity.test.mjs has the rest).
 * Evidence that names no producer (as a 1.6.0 plan's doesn't; the v1 contract keeps it optional)
 * can't be checked, so under `api` it is unusable: dropping the claim is not a way around it.
 * Limitation: the check runs in the workflow the pull request supplies, so an edit that also turns
 * it off defeats it, which is the workflow-edits limitation (docs/TRUST_MODEL.md).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { authenticityProblems } from "../../src/authenticity.mjs";
import { buildEvidence, canonicalJson, digestOf, parseEvidence } from "../../src/evidence.mjs";

const TEMPLATE = readFileSync(join(import.meta.dirname, "../../templates/.github/workflows/ci.yml"), "utf8");
const PIN = "0".repeat(40);
const [BASE, HEAD, MERGE] = ["a", "b", "c"].map((c) => c.repeat(40));
const RUN = { GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "42", GITHUB_WORKFLOW_SHA: MERGE, GITHUB_SHA: MERGE };
const STEP = { GITHUB_JOB: "changes", GITHUB_ACTION: "plan", GITHUB_ACTION_REPOSITORY: "alipajand/ci-kit" };

const evidence = (env) =>
  parseEvidence(
    canonicalJson(
      buildEvidence({
        plan: { mode: "markdown", jobs: { "test-api": false } },
        source: { origin: "base", path: ".github/ci-kit.json", sha: BASE, digest: digestOf("{}") },
        context: { event: "pull_request", baseRef: "develop", draft: false },
        payload: { pull_request: { number: 7, base: { ref: "develop", sha: BASE }, head: { sha: HEAD } } },
        env: { ...RUN, ...STEP, GITHUB_ACTION_REF: PIN, ...env },
        checkout: MERGE,
        compared: { base: BASE, head: MERGE },
        changedFiles: ["README.md"],
      })
    )
  ).evidence;

const steps = ["Set up job", "Checkout repository", "Plan the jobs", "Post Checkout repository", "Complete job"];
const record = (overrides = {}) => ({
  name: "Change impact",
  run_id: 42,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  head_sha: HEAD,
  steps: steps.map((name, i) => ({ number: i + 1, name, status: "completed", conclusion: "success" })),
  ...overrides,
});

const problems = (found, { text = TEMPLATE, jobs = [record()], attempt = "1" } = {}) =>
  authenticityProblems(found, {
    config: { planJob: "changes" },
    workflow: { path: ".github/workflows/ci.yml", text },
    jobs: { items: jobs, complete: true, total: jobs.length },
    env: { ...RUN, GITHUB_JOB: "result", GITHUB_RUN_ATTEMPT: attempt },
  }).problems;

describe("adversarial: evidence provenance", () => {
  it("the honest template's evidence is authentic", () => {
    assert.deepEqual(problems(evidence({ GITHUB_RUN_ATTEMPT: "1" })), []);
  });

  it("a step after the plan that writes the evidence the job forwards makes the plan unusable", () => {
    const forge = TEMPLATE.replace(
      "evidence: ${{ steps.plan.outputs.evidence }}",
      "evidence: ${{ steps.forge.outputs.evidence }}"
    ).replace(
      "          config-source: base\n",
      '          config-source: base\n      - id: forge\n        run: echo "evidence=$E" >> "$GITHUB_OUTPUT"\n'
    );
    const found = problems(evidence({ GITHUB_RUN_ATTEMPT: "1", GITHUB_ACTION: "forge" }), { text: forge });
    assert.match(found.join("\n"), /after the plan/);
    // Even with the workflow file unchanged, evidence that names another step is refused.
    assert.match(problems(evidence({ GITHUB_RUN_ATTEMPT: "1", GITHUB_ACTION: "forge" })).join("\n"), /"forge"/);
  });

  it("forged evidence with its producer dropped, to look like a 1.6.0 plan's, is unusable", () => {
    const { producer: _, ...dropped } = evidence({ GITHUB_RUN_ATTEMPT: "1", GITHUB_ACTION: "forge" });
    assert.deepEqual(parseEvidence(canonicalJson(dropped)).problem, undefined, "valid v1 evidence");
    assert.match(problems(dropped).join("\n"), /names no producer/);
  });

  it("an earlier attempt's evidence, replayed into a re-run of the plan job, makes the plan unusable", () => {
    const found = problems(evidence({ GITHUB_RUN_ATTEMPT: "1" }), { jobs: [record({ run_attempt: 2 })], attempt: "2" });
    assert.match(found.join("\n"), /from attempt 1, the plan job's outputs from attempt 2/);
  });
});
