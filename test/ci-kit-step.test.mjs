// Which `uses:` is ci-kit's action, and which release a pin names: the two readings lint, doctor,
// policy check and the upgrade check share when they decide what a plan or result step runs
// (#138 second review).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { majorOf, releaseOf } from "../src/pins.mjs";
import { ciKitOrigin, isCiKit } from "../src/plan-job.mjs";

const SHA = "a".repeat(40);

describe("isCiKit and ciKitOrigin", () => {
  it("reads the owner and the repository whatever their case, and the action's path as written", () => {
    for (const ref of [
      `alipajand/ci-kit/plan@${SHA}`,
      `AliPajand/CI-Kit/plan@${SHA}`,
      "o/Ci-Kit/plan@v2",
      "o/ci-kit/plan@main",
    ]) {
      assert.equal(isCiKit(ref, "plan"), true, ref);
      assert.equal(isCiKit(ref, "result"), false, ref);
      assert.equal(ciKitOrigin(ref).local, false, ref);
    }
    // The repository as written: a caller that compares it with the runner's name does so exactly.
    assert.deepEqual(ciKitOrigin(`o/CI-Kit/plan@${SHA}`), { repository: "o/CI-Kit", ref: SHA, local: false });
    // Not ci-kit's plan action: another repository, another path, another case of the path, no ref.
    for (const ref of [
      `o/ci-kit-fork/plan@${SHA}`,
      `o/ci-kit/Plan@${SHA}`,
      `o/ci-kit/tools/plan@${SHA}`,
      "o/ci-kit/plan",
      "",
      null,
    ]) {
      assert.equal(isCiKit(ref, "plan"), false, String(ref));
    }
    assert.equal(ciKitOrigin(`o/other/plan@${SHA}`), null);
    assert.equal(ciKitOrigin(null), null);
  });

  it("reads ci-kit's own action by path, and not a local action that only ends in the name", () => {
    for (const ref of ["./plan", "$/plan"]) {
      assert.equal(isCiKit(ref, "plan"), true, ref);
      assert.deepEqual(ciKitOrigin(ref), { repository: "", ref: "", local: true }, ref);
    }
    assert.equal(isCiKit("./tools/plan", "plan"), false);
    assert.equal(isCiKit("./plan", "result"), false);
  });
});

describe("releaseOf", () => {
  it("gives the one release a pin's comment names", () => {
    assert.deepEqual(releaseOf(" v1.9.0"), { major: 1, minor: 9, patch: 0 });
    assert.deepEqual(releaseOf(" v2.0.0: the 2.0 line"), { major: 2, minor: 0, patch: 0 });
    assert.deepEqual(releaseOf(" tag=v1.3.2"), { major: 1, minor: 3, patch: 2 });
    // The same release twice is still one release.
    assert.deepEqual(releaseOf(" v2.0.0 (verified as v2.0.0)"), { major: 2, minor: 0, patch: 0 });
  });

  it("gives none when the comment names no release, or more than one", () => {
    for (const text of [
      "",
      null,
      undefined,
      " a release",
      " vX.Y.Z: replace with a release commit SHA",
      " vX.Y.Z: replace with a release tag or commit SHA",
      " v2",
      " v2.1",
      " 1.9.0",
    ]) {
      assert.equal(releaseOf(text), null, String(text));
    }
    // Two releases: the comment doesn't say which one the commit is. majorOf, which the upgrade
    // check uses to ask "may this pin be 1.x?", takes the first.
    for (const text of [" pinned before v2.0.0: v1.9.0", " off v2.0.0, runs v1.9.0", " v1.9.0 v1.9.1"]) {
      assert.equal(releaseOf(text), null, text);
    }
    assert.equal(majorOf(" pinned before v2.0.0: v1.9.0"), 2);
    // A longer version or a name around it isn't a release tag.
    assert.equal(releaseOf(" v1.9.0.1"), null);
    assert.equal(releaseOf(" rev1.9.0"), null);
  });
});
