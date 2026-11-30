/**
 * Threat: the pull request rewrites the workflow it runs under, so its own CI result passes
 * without the jobs the policy requires: it drops a job, weakens an `if:`, renames a job, or adds
 * a workflow of its own.
 * Defence: the protected verifier (RULES.md rule 31) runs from the default branch, reads the run
 * through the API and judges it against the base's policy. It fails any pull request that changes
 * a workflow, a local action or the config, and it fails a run that skipped a job the base's plan
 * requires, whatever the run's own plan and CI result said.
 * The verdict is a check run, created in progress. The verifier reads back the App that posted it
 * and every check run of the same name on the head: a check of that name from another App fails
 * it, and so does a token that isn't the expected verifier App's. Only then is it completed with
 * the verdict; a write that fails leaves it in progress, never passing.
 * Limitation: a forged check posted after the verifier's listing isn't seen by it; only the
 * ruleset's pin of the required check to the verifier App's integration id (docs/VERIFIER_SETUP.md)
 * keeps it from counting, and until that pin exists the check says UNPINNED. A same-repository
 * pull request's workflow posts with GITHUB_TOKEN as github-actions, so an unpinned check can't be
 * told from a forgery. And the jobs run the pull request's code: a weakened test passes, which
 * only a human review catches.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifierApi } from "../../src/github.mjs";
import {
  ACTIONS_APP,
  HEAD,
  IMPACT_JOBS,
  PULL,
  R,
  REPO,
  RUN,
  TEMPLATE_CONFIG,
  VERIFIER_APP,
  changed,
  checkRun,
  file,
  verify,
} from "../verifier-fake.mjs";

describe("adversarial: protected verifier", () => {
  it("fails a pull request whose own workflow skipped a required job and passed its CI result", async () => {
    // The pull request's ci.yml no longer runs test-api; its own CI result and the run succeeded.
    const jobs = IMPACT_JOBS().map((job) => (job.name === "Test (api)" ? { ...job, conclusion: "skipped" } : job));
    const { code, text, check } = await verify({
      files: [changed("apps/api/src/server.ts"), changed(".github/workflows/ci.yml")],
      pull: { ...PULL, changed_files: 2 },
      jobs,
    });
    assert.equal(code, 1);
    assert.match(text, /changes \.github\/workflows\/ci\.yml/);
    assert.equal(check.conclusion, "failure");
  });

  it("fails a pull request that adds a workflow of its own", async () => {
    const { code, text } = await verify({
      files: [changed("apps/api/src/server.ts"), changed(".github/workflows/post-status.yml", { status: "added" })],
      pull: { ...PULL, changed_files: 2 },
    });
    assert.equal(code, 1);
    assert.match(text, /post-status\.yml/);
  });

  it("judges by the base's plan, not the run's: a narrowed plan that skipped test-api fails", async () => {
    const jobs = IMPACT_JOBS().map((job) => (job.name === "Test (api)" ? { ...job, conclusion: "skipped" } : job));
    const { code, text } = await verify({ jobs });
    assert.equal(code, 1);
    assert.match(text, /FAIL test-api: skipped \(required\)/);
  });

  it("requires every job when the base's config sets components, which the verifier doesn't read (GHSA-65r6-pc6f-g83v)", async () => {
    // With components, the plan selects a job through a component edge (a Go module another
    // requires) that the verifier's workspace graph doesn't have. A pull request whose own workflow
    // skipped that job, for a change a job's paths map, used to pass the verifier.
    const config = { ...JSON.parse(TEMPLATE_CONFIG), components: ["go"] };
    const { code, text } = await verify({
      routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify(config)) },
    });
    assert.equal(code, 1);
    assert.match(text, /Plan \(recomputed\): full \(components is set/);
    assert.match(text, /FAIL test-web: skipped \(required\)/);
  });

  it("fails when the pull request's workflow already posted a check of the verifier's name", async () => {
    // A same-repository pull request adds a step that posts "ci-kit verify" = success with
    // GITHUB_TOKEN, as github-actions, before the verifier runs.
    const forged = { ...checkRun(1, ACTIONS_APP), output: { title: "pass" } };
    const { code, text, patched } = await verify(
      { appId: VERIFIER_APP, otherChecks: [forged] },
      { appId: String(VERIFIER_APP) }
    );
    assert.equal(code, 1);
    assert.match(
      text,
      new RegExp(`come from App ${ACTIONS_APP}: a check of this name must come from the verifier only`)
    );
    assert.equal(patched[0].body.conclusion, "failure");
  });

  it("fails a replayed event that names an earlier attempt of the run", async () => {
    // The run was re-run (attempt 2); the replayed event is attempt 1's, the same in every other field.
    const { code, text, check } = await verify(
      { run: { ...RUN, run_attempt: 2 } },
      { payload: { workflow_run: { ...RUN, run_attempt: 1 } } }
    );
    assert.equal(code, 1);
    assert.match(text, /another attempt or commit\): stale event/);
    assert.equal(check.conclusion, "failure");
    // The same event for the attempt the API returns isn't stale.
    const current = await verify(
      { run: { ...RUN, run_attempt: 2 } },
      { payload: { workflow_run: { ...RUN, run_attempt: 2 } } }
    );
    assert.equal(current.code, 0, current.text);
  });

  it("limitation: the check is posted with whatever token it's given, so the token decides whose verdict it is", async () => {
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push(init.headers.authorization);
      return new Response("{}", { status: 201 });
    };
    try {
      await verifierApi({ repository: REPO, token: "app-installation-token" }).createCheck(HEAD, {
        name: "ci-kit verify",
        title: "Verifying",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(seen, ["Bearer app-installation-token"]);
  });

  it("limitation: without a pinned App the check passes but says it is UNPINNED", async () => {
    const { code, check } = await verify();
    assert.equal(code, 0);
    assert.match(check.output.title, /^UNPINNED: /);
  });

  it("limitation: a change to test code alone passes when its jobs pass; only review catches a weakened test", async () => {
    const { code, posted, check } = await verify({ files: [changed("apps/api/test/server.test.ts")] });
    assert.equal(code, 0);
    assert.equal(posted[0].path, `${R}/check-runs`);
    assert.equal(check.conclusion, "success");
  });
});
