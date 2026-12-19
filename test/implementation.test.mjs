import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { OWN_TAG } from "../src/pins.mjs";
import {
  implementationOf,
  implementationSkew,
  plannerImplementation,
  verifierImplementation,
} from "../src/implementation.mjs";

// Version skew (#26): the reconstruction stands in for "every job" only when the verifier and the
// run's planner are pinned to the same commit of the same repository.

// generate pins ci-kit by its release tag; the verifier's version-skew check compares commits, so
// these tests pin the plan step to the placeholder commit, as the verifier's own template does.
const WORKFLOW = readFileSync(join(import.meta.dirname, "fixtures/generate/ecosystems-mixed.yml"), "utf8").replace(
  `alipajand/ci-kit/plan@${OWN_TAG}`,
  `alipajand/ci-kit/plan@${"0".repeat(40)}`
);
const PLACEHOLDER = "alipajand/ci-kit/plan@0000000000000000000000000000000000000000";
const A = "a".repeat(40);
const B = "b".repeat(40);
const at = (uses) => {
  const text = WORKFLOW.replace(PLACEHOLDER, uses);
  assert.notEqual(text, WORKFLOW, "the fixture's plan step was replaced");
  return text;
};
const verifier = (commit, repository = "alipajand/ci-kit") => ({ repository, commit });

describe("version skew: the planner's and the verifier's implementations", () => {
  it("accepts matching release commits, and nothing else", () => {
    assert.equal(implementationSkew(verifier(A), at(`alipajand/ci-kit/plan@${A} # v1.7.0`), "changes"), "");
    assert.deepEqual(plannerImplementation(at(`alipajand/ci-kit/plan@${A}`), "changes"), {
      implementation: { repository: "alipajand/ci-kit", commit: A },
    });
    // GitHub names a repository without case.
    assert.equal(implementationSkew(verifier(A, "AliPajand/CI-Kit"), at(`alipajand/ci-kit/plan@${A}`), "changes"), "");
  });

  it("refuses different releases, whichever side is newer: an upgrade or a rollback of one side", () => {
    // The planner upgraded (B) while the verifier stayed (A), and the verifier upgraded while the
    // planner stayed or rolled back: each requires every job until both are pinned alike again.
    assert.match(
      implementationSkew(verifier(A), at(`alipajand/ci-kit/plan@${B} # v1.8.0`), "changes"),
      new RegExp(`planner runs ci-kit at ${B}, the verifier at ${A}`)
    );
    assert.match(
      implementationSkew(verifier(B), at(`alipajand/ci-kit/plan@${A} # v1.7.0`), "changes"),
      new RegExp(`planner runs ci-kit at ${A}, the verifier at ${B}`)
    );
    assert.equal(implementationSkew(verifier(B), at(`alipajand/ci-kit/plan@${B} # v1.8.0`), "changes"), "");
  });

  it("refuses two commits that report the same version: a comment or a release name is never compared", () => {
    assert.notEqual(implementationSkew(verifier(A), at(`alipajand/ci-kit/plan@${B} # v1.7.0`), "changes"), "");
  });

  it("refuses the same commit from another repository: a fork is another implementation's provenance", () => {
    assert.match(
      implementationSkew(verifier(A), at(`someone/ci-kit/plan@${A}`), "changes"),
      /planner runs ci-kit from "someone\/ci-kit", the verifier from "alipajand\/ci-kit"/
    );
  });

  it("refuses a reference that can move or doesn't name one commit: a tag, a branch, a short SHA", () => {
    for (const ref of ["v1.7.0", "v1", "main", "refs/heads/main", A.slice(0, 7), A.slice(0, 39), A.toUpperCase()]) {
      const found = implementationSkew(verifier(A), at(`alipajand/ci-kit/plan@${ref}`), "changes");
      assert.match(found, /only a full commit SHA names one implementation/, ref);
    }
  });

  it("refuses a local plan action, whose implementation is the checkout's", () => {
    for (const uses of ["./plan", "$/plan"]) {
      assert.match(implementationSkew(verifier(A), at(uses), "changes"), /a local action/, uses);
    }
  });

  it("refuses a plan job that calls a reusable workflow, whose planner it can't see", () => {
    const reusable = WORKFLOW.replace(
      /  changes:\n[\s\S]*?\n(?=  build-image:)/,
      `  changes:\n    uses: someone/workflows/.github/workflows/plan.yml@${A}\n\n`
    );
    assert.notEqual(reusable, WORKFLOW);
    assert.match(implementationSkew(verifier(A), reusable, "changes"), /calls a reusable workflow/);
  });

  it("refuses missing or unreadable workflow metadata", () => {
    for (const text of [null, undefined, "", "   \n"]) {
      assert.match(implementationSkew(verifier(A), text, "changes"), /couldn't be read/, String(text));
    }
    assert.match(implementationSkew(verifier(A), at(`alipajand/ci-kit/plan@${A}`), "plan"), /has no plan job "plan"/);
    // A plan job that is an alias, or uses a merge key, reads as fewer keys than it has.
    const merged = at(`alipajand/ci-kit/plan@${A}`).replace("  changes:\n", "  changes:\n    <<: *defaults\n");
    assert.match(implementationSkew(verifier(A), merged, "changes"), /can't read/);
    const flow = "on: pull_request\njobs: { changes: { runs-on: ubuntu-24.04 } }\n";
    assert.match(implementationSkew(verifier(A), flow, "changes"), /can't read the structure/);
  });

  it("refuses a plan job with no ci-kit plan step, or with two", () => {
    const none = at("actions/setup-node@" + A);
    assert.match(implementationSkew(verifier(A), none, "changes"), /has no ci-kit plan steps, not one/);
    const one = at(`alipajand/ci-kit/plan@${A}`);
    const twice = one.replace(
      "      - name: Plan the jobs\n",
      `      - name: Plan again\n        id: again\n        uses: alipajand/ci-kit/plan@${A}\n\n      - name: Plan the jobs\n`
    );
    assert.notEqual(twice, one);
    assert.match(implementationSkew(verifier(A), twice, "changes"), /has 2 ci-kit plan steps, not one/);
  });

  it("refuses when the verifier can't name its own commit", () => {
    for (const own of [null, undefined, verifier("v1.7.0"), verifier(A.slice(0, 7)), verifier(A, "not a repo")]) {
      assert.match(
        implementationSkew(own, at(`alipajand/ci-kit/plan@${A}`), "changes"),
        /verifier's own implementation isn't pinned/,
        JSON.stringify(own)
      );
    }
  });

  it("takes the verifier's own commit from the runner's record of its uses:, only when it is a full SHA", () => {
    const env = (repository, ref) => ({ GITHUB_ACTION_REPOSITORY: repository, GITHUB_ACTION_REF: ref });
    assert.deepEqual(verifierImplementation(env("alipajand/ci-kit", A)), verifier(A));
    assert.deepEqual(verifierImplementation(env("alipajand/ci-kit", "c".repeat(64))), verifier("c".repeat(64)));
    for (const [repository, ref] of [
      ["alipajand/ci-kit", "v1.7.0"],
      ["alipajand/ci-kit", "main"],
      ["alipajand/ci-kit", ""],
      // A local action: the runner sets neither.
      ["", ""],
      [undefined, undefined],
      ["alipajand/ci-kit/verify", A],
    ]) {
      assert.equal(verifierImplementation(env(repository, ref)), null, `${repository}@${ref}`);
    }
    assert.equal(verifierImplementation({}), null);
    assert.equal(implementationOf("alipajand/ci-kit", A.slice(0, 39)), null);
  });

  it("shows only plain characters of a reference in a reason", () => {
    const found = implementationSkew(verifier(A), at("alipajand/ci-kit/plan@v1\u001b[31m"), "changes");
    assert.doesNotMatch(found, /\u001b/);
  });
});
