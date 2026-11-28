/**
 * Threat: the pull request rewrites the workflow it runs under, so its own CI result passes
 * without the jobs the policy requires: it drops a job, weakens an `if:`, renames a job, or adds
 * a workflow of its own.
 * Defence: the protected verifier (RULES.md rule 31) runs from the default branch, reads the run
 * through the API and judges it against the base's policy. It fails any pull request that changes
 * a workflow, a local action or the config, and it fails a run that skipped a job the base's plan
 * requires, whatever the run's own plan and CI result said.
 * Limitation: the status is a commit status, and any token with `statuses: write` can post the
 * same context. Only pinning the required check to an App that only the verifier holds makes the
 * verdict the verifier's own (docs/TRUST_MODEL.md, "Protected verifier"). And the jobs run the
 * pull request's code: a weakened test passes, which only a human review catches.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifierApi } from "../../src/github.mjs";
import { HEAD, IMPACT_JOBS, PULL, R, REPO, changed, verify } from "../verifier-fake.mjs";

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
    assert.equal(posted[0].body.state, "failure");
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

  it("limitation: the status is posted with whatever token it's given, so the token decides whose verdict it is", async () => {
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push(init.headers.authorization);
      return new Response("{}", { status: 201 });
    };
    try {
      await verifierApi({ repository: REPO, token: "app-installation-token" }).status(HEAD, {
        state: "success",
        context: "ci-kit verify",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(seen, ["Bearer app-installation-token"]);
  });

  it("limitation: a change to test code alone passes when its jobs pass; only review catches a weakened test", async () => {
    const { code, posted } = await verify({ files: [changed("apps/api/test/server.test.ts")] });
    assert.equal(code, 0);
    assert.equal(posted[0].path, `${R}/statuses/${HEAD}`);
    assert.equal(posted[0].body.state, "success");
  });
});
