// The activity trial's offline parts (#113): the script itself reads the real API and isn't run by
// CI; importing it runs nothing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergedAndClosedSameSecond, TRIAL_ORIGIN, trialOrigin } from "../scripts/activity-trial.mjs";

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
