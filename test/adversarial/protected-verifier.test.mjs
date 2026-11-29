/**
 * Threat: the pull request rewrites the workflow it runs under, so its own CI result passes
 * without the jobs the policy requires: it drops a job, weakens an `if:`, renames a job, or adds
 * a workflow of its own.
 * Defence: the protected verifier (RULES.md rule 31) runs from the default branch, reads the run
 * through the API and judges it against the base's policy. It fails any pull request that changes
 * a workflow, a local action or the config, and it fails a run that skipped a job the base's plan
 * requires, whatever the run's own plan and CI result said.
 * The verdict is a check run. After posting it, the verifier reads back the App that posted it
 * and every check run of the same name on the head: a check of that name from another App fails
 * it, and so does a token that isn't the expected verifier App's.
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
  VERIFIER_APP,
  changed,
  checkRun,
  verify,
} from "../verifier-fake.mjs";

describe("adversarial: protected verifier", () => {
  it("fails a pull request whose own workflow skipped a required job and passed its CI result", async () => {
    // The pull request's ci.yml no longer runs test-api; its own CI result and the run succeeded.
    const jobs = IMPACT_JOBS().map((job) => (job.name === "Test (api)" ? { ...job, conclusion: "skipped" } : job));
    const { code, text, posted } = await verify({
      files: [changed("apps/api/src/server.ts"), changed(".github/workflows/ci.yml")],
      pull: { ...PULL, changed_files: 2 },
      jobs,
    });
    assert.equal(code, 1);
    assert.match(text, /changes \.github\/workflows\/ci\.yml/);
    assert.equal(posted[0].body.conclusion, "failure");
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
    const { code, text } = await verify(
      {},
      { payload: { workflow_run: { id: 9001, run_attempt: 0, head_sha: HEAD } } }
    );
    assert.equal(code, 1);
    assert.match(text, /stale event/);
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
        conclusion: "success",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(seen, ["Bearer app-installation-token"]);
  });

  it("limitation: without a pinned App the check passes but says it is UNPINNED", async () => {
    const { code, posted } = await verify();
    assert.equal(code, 0);
    assert.match(posted[0].body.output.title, /^UNPINNED: /);
  });

  it("limitation: a change to test code alone passes when its jobs pass; only review catches a weakened test", async () => {
    const { code, posted } = await verify({ files: [changed("apps/api/test/server.test.ts")] });
    assert.equal(code, 0);
    assert.equal(posted[0].path, `${R}/check-runs`);
    assert.equal(posted[0].body.conclusion, "success");
  });
});
