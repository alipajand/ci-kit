// The activity trial's offline parts (#113): the script itself reads the real API and isn't run by
// CI; importing it runs nothing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  failedReads,
  failedRequests,
  mergedAndClosedSameSecond,
  TRIAL_ORIGIN,
  trialOrigin,
} from "../scripts/activity-trial.mjs";

const at = (type, ms) => ({ type, time: Date.UTC(2026, 11, 1, 10, 0, 0) + ms });

describe("activity trial: a merged pull request's close (#125 review)", () => {
  it("compares the merge with the final close, after a close and a reopen", () => {
    const events = [at("closed", 0), at("reopened", 60_000), at("merged", 120_000), at("closed", 120_400)];
    assert.equal(mergedAndClosedSameSecond(events), true);
  });

  it("is false when the final close is in another second, and null without a merge or a close", () => {
    assert.equal(mergedAndClosedSameSecond([at("merged", 0), at("closed", 1_500)]), false);
    assert.equal(mergedAndClosedSameSecond([at("closed", 0)]), null);
    assert.equal(mergedAndClosedSameSecond([at("merged", 0)]), null);
  });
});

describe("activity trial: the API origin (#125 review)", () => {
  it("reads only GitHub.com, and refuses an inherited origin before any request", () => {
    assert.equal(trialOrigin({}), TRIAL_ORIGIN);
    assert.equal(trialOrigin({ GITHUB_API_URL: "" }), TRIAL_ORIGIN);
    assert.equal(trialOrigin({ GITHUB_API_URL: "https://api.github.com/" }), TRIAL_ORIGIN);
    for (const other of [
      "https://ghe.example.com/api/v3",
      "https://api.github.com.example.com",
      "http://api.github.com",
      "https://api.github.com/api/v3",
      "not a url",
    ]) {
      assert.throws(() => trialOrigin({ GITHUB_API_URL: other }), /reads only https:\/\/api\.github\.com/, other);
    }
  });
});

describe("activity trial: importing it (#125 review)", () => {
  it("reads nothing: the trial runs only when invoked", async () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("the import made a request");
    };
    try {
      const trial = await import(`../scripts/activity-trial.mjs?import=${Date.now()}`);
      assert.equal(typeof trial.trialOrigin, "function");
    } finally {
      globalThis.fetch = fetch;
    }
  });
});

describe("activity trial: a failed read and a linked invocation (#125 review)", () => {
  it("names every required read that failed, and none of the deliberate error probes", () => {
    const cases = {
      unfiltered: { status: "unknown", reason: "the listing wasn't read to its end (read-failed, HTTP 502)" },
      listAllUnfiltered: { complete: false, reason: "read-failed" },
      smallPages: { complete: false, reason: "cap" },
      mergedTimelines: [{ timeline: "complete" }, { reason: "read-failed" }],
      // The head read's wording as headCheck wraps it (src/agent/replay.mjs) (#125 review).
      headCheckMain: { status: "unknown", reason: "the branch's head wasn't read (a read failed (HTTP 502))" },
      errors: { reason: "read-failed" },
    };
    assert.deepEqual(failedReads(cases), ["unfiltered", "listAllUnfiltered", "mergedTimelines[1]", "headCheckMain"]);
    assert.deepEqual(failedReads({ smallPages: { reason: "cap" }, listAllUnfiltered: { reason: null } }), []);
  });

  it("stops on any failed request, whatever a case keeps of it, but not a 404 or a deliberate probe", () => {
    // The never-used ref's case records only a status and a count: its failed read is still seen.
    const requests = [
      { path: "/repos/acme/app", status: 200 },
      { path: "/repos/acme/app/activity", status: 502, items: null },
      { path: "/repos/acme/app/git/ref/heads/<branch>", status: 404 },
      { path: "/repos/acme/app/activity", status: 422 },
      { path: "/repos/acme/app-does-not-exist/activity", status: 404 },
      { path: "/repos/acme/app/issues/<number>/timeline", status: null },
    ];
    assert.deepEqual(failedRequests(requests, new Set([3, 4])), [
      "/repos/acme/app/activity (502)",
      "/repos/acme/app/issues/<number>/timeline (no answer)",
    ]);
    assert.deepEqual(failedRequests(requests.slice(0, 1), new Set()), []);
  });

  it("runs the trial when invoked through a linked directory, reaching the origin check", (t) => {
    const scripts = dirname(realpathSync(fileURLToPath(new URL("../scripts/activity-trial.mjs", import.meta.url))));
    const base = mkdtempSync(join(tmpdir(), "ci-kit-trial-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const linked = join(base, "scripts");
    try {
      symlinkSync(scripts, linked, "junction");
    } catch (error) {
      return t.skip(`can't make a directory link here (${error.code})`);
    }
    const run = spawnSync(process.execPath, [join(linked, "activity-trial.mjs")], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_API_URL: "https://ghe.example.com/api/v3", GITHUB_TOKEN: "" },
    });
    // The old guard compared a resolved path with the real one: it exited 0 having run nothing.
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /the activity trial reads only https:\/\/api\.github\.com/);
  });
});
