/**
 * Bypass vector: a workflow pins ci-kit by a tag that looks like a release, so lint, doctor and
 * policy check take an action that can run any code as a pinned, known ci-kit release
 * (docs/ASSURANCE_CASE.md, "Bypass vectors"). Only an exact `vX.Y.Z` tag of alipajand/ci-kit
 * itself, of a release this ci-kit knows, is taken as pinned: its releases are immutable and a
 * ruleset with no bypass blocks moving or deleting a `v*` tag. Everything else is unpinned, and a
 * step on it reads no known release, so its config source is unknown, never a pass.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintWorkflow, stepConfigSource } from "../../src/lint.mjs";
import { OWN_TAG, pinnedRelease, releaseTagOf } from "../../src/pins.mjs";

const V190 = "997561f9956683ba732f400d56f2048efc3fd2e3";

/** A one-job workflow whose plan step is `uses`, with no `config-source` written out. */
const workflow = (uses) =>
  [
    "on: pull_request",
    "permissions: { contents: read }",
    "concurrency: { group: ci, cancel-in-progress: true }",
    "jobs:",
    "  changes:",
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 5",
    "    steps:",
    "      - id: plan",
    `        uses: ${uses}`,
    "",
  ].join("\n");

const pinFindings = (uses) => lintWorkflow("ci.yml", workflow(uses)).filter((f) => f.rule === "pinned-uses");

describe("adversarial: release-tag pins", () => {
  const disguised = [
    // An alias a maintainer moves, a release this ci-kit can't know, and tag-like refs.
    "alipajand/ci-kit/plan@v2",
    "alipajand/ci-kit/plan@v2.0",
    `alipajand/ci-kit/plan@v${Number(OWN_TAG.slice(1).split(".")[0]) + 1}.0.0`,
    "alipajand/ci-kit/plan@v2.0.0-rc.1",
    "alipajand/ci-kit/plan@v2.0.0+build",
    "alipajand/ci-kit/plan@V2.0.0",
    "alipajand/ci-kit/plan@v02.0.0",
    "alipajand/ci-kit/plan@refs/tags/v1.9.0",
    "alipajand/ci-kit/plan@v1.9.0^{}",
    // A fork's or a look-alike repository's copy of a real tag.
    "fork/ci-kit/plan@v1.9.0",
    "alipajand-/ci-kit/plan@v1.9.0",
    "alipajand/ci-kit2/plan@v1.9.0",
    "alipajand/ci-kit.git/plan@v1.9.0",
    // A comment that names a real commit vouches for nothing.
    `alipajand/ci-kit/plan@v99.0.0 # ${V190}`,
  ];

  it("takes no disguised tag as pinned", () => {
    for (const uses of disguised) {
      assert.equal(pinFindings(uses).length, 1, uses);
    }
  });

  it("reads no release from a disguised tag, so an omitted config-source is unknown", () => {
    for (const uses of disguised) {
      const ref = uses.split(" ")[0];
      const at = ref.indexOf("@");
      assert.equal(pinnedRelease(ref.slice(0, at).split("/").slice(0, 2).join("/"), ref.slice(at + 1)), null, uses);
      const found = stepConfigSource(workflow(uses), "changes", "plan");
      if (found === null) {
        // A ref ci-kit doesn't read as its own plan step (a look-alike repository, a ref with
        // `+build`) is no ci-kit step at all: the plan-job rules see a foreign step there, and
        // the test above holds its pin unpinned.
        assert.ok(
          lintWorkflow("ci.yml", workflow(uses)).some((f) => f.rule === "plan-job" || f.rule === "pinned-uses")
        );
        continue;
      }
      assert.equal(found.verified, false, uses);
      assert.ok(found.uncertain || found.source === "workspace", `${uses}: ${JSON.stringify(found)}`);
    }
  });

  it("takes the real tags, and nothing near them, as releases", () => {
    assert.deepEqual(releaseTagOf("alipajand/ci-kit", "v1.9.0"), {
      tag: "v1.9.0",
      major: 1,
      minor: 9,
      patch: 0,
      sha: V190,
    });
    assert.equal(releaseTagOf("alipajand/ci-kit", OWN_TAG)?.tag, OWN_TAG);
    for (const [repository, ref] of [
      ["alipajand/ci-kit", "v1.9.1"],
      ["alipajand/ci-kit", "v1.5.1"],
      ["alipajand/ci-kit", ""],
      ["alipajand/ci-kit", null],
      [null, "v1.9.0"],
      ["alipajand", "v1.9.0"],
    ]) {
      assert.equal(releaseTagOf(repository, ref), null, `${repository}@${ref}`);
    }
    // The real tags pass lint, and the known release decides the config source.
    assert.deepEqual(pinFindings("alipajand/ci-kit/plan@v1.9.0"), []);
    assert.deepEqual(stepConfigSource(workflow("alipajand/ci-kit/plan@v1.9.0"), "changes", "plan"), {
      source: "workspace",
      uncertain: false,
      why: "pin",
      verified: true,
    });
  });

  it("can't use a tag to escape a policy that requires SHAs", () => {
    const strict = lintWorkflow("ci.yml", workflow("alipajand/ci-kit/plan@v1.9.0"), null, { requireSha: true });
    assert.equal(strict.filter((f) => f.rule === "pinned-uses").length, 1);
  });
});
