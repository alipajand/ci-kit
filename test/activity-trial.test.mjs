// The activity trial's offline parts (#113): the script itself reads the real API and isn't run by
// CI; importing it runs nothing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergedAndClosedSameSecond } from "../scripts/activity-trial.mjs";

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
