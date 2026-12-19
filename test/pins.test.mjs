// The release table a pin's commit is read against (src/pins.mjs, #138): a pin's comment and a tag
// in its ref are claims, and only a release's own commit is evidence of the release that runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  knownRelease,
  OWN_TAG,
  OWN_VERSION,
  pinnedRelease,
  releaseCommits,
  releaseOf,
  releaseTagOf,
} from "../src/pins.mjs";

const ROOT = join(import.meta.dirname, "..");

/** The commit tag `tag` names in this clone, or null when the clone doesn't have it. */
const tagged = (tag) => {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
};

describe("release commits", () => {
  it("lists each release once, by its full lowercase commit SHA", () => {
    const table = releaseCommits();
    assert.ok(table.length >= 15, "every release from v1.0.0 to v2.0.0");
    assert.equal(new Set(table.map(([, tag]) => tag)).size, table.length, "one commit per release");
    for (const [sha, tag] of table) {
      assert.match(sha, /^[0-9a-f]{40}$/, tag);
      assert.ok(releaseOf(tag), tag);
      assert.deepEqual(knownRelease(sha), { tag, ...releaseOf(tag) });
    }
    assert.deepEqual(knownRelease("997561f9956683ba732f400d56f2048efc3fd2e3"), {
      tag: "v1.9.0",
      major: 1,
      minor: 9,
      patch: 0,
    });
    assert.deepEqual(knownRelease("76e4041f227bc023c910c834f246a79e19141dfd"), {
      tag: "v2.0.0",
      major: 2,
      minor: 0,
      patch: 0,
    });
  });

  it("knows nothing else: another commit, upper case, a short SHA, a tag or no string", () => {
    const v190 = "997561f9956683ba732f400d56f2048efc3fd2e3";
    for (const ref of [
      "a".repeat(40),
      "0".repeat(40),
      v190.toUpperCase(),
      v190.slice(0, 7),
      `${v190} `,
      "v1.9.0",
      "v2.0.0",
      "main",
      "",
      "__proto__",
      "constructor",
      null,
      undefined,
      42,
    ]) {
      assert.equal(knownRelease(ref), null, String(ref));
    }
  });

  it("matches the commit each signed release tag names, where the clone has the tags", (t) => {
    // CI's test jobs check out one commit without tags; a full clone (a maintainer's, the release
    // workflow's) checks every entry here.
    if (tagged("v1.0.0") === null) {
      t.skip("this clone has no release tags");
      return;
    }
    for (const [sha, tag] of releaseCommits()) {
      assert.equal(tagged(tag), sha, tag);
    }
  });

  it("keeps every listed release whatever this ci-kit's own version is", () => {
    // A version bump changes OWN_TAG only. Each earlier release stays known by its commit and by
    // its exact tag, so a 2.1.0 install still accepts a v2.0.0 or v1.x pin it accepted before.
    const older = (tag) => {
      const [a, b] = [releaseOf(tag), releaseOf(OWN_TAG)];
      return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
    };
    for (const [sha, tag] of releaseCommits()) {
      assert.ok(older(tag) <= 0, `${tag} is no later than this ci-kit (${OWN_VERSION})`);
      assert.deepEqual(releaseTagOf("alipajand/ci-kit", tag), { tag, ...releaseOf(tag), sha }, tag);
      assert.deepEqual(pinnedRelease("alipajand/ci-kit", tag), pinnedRelease("alipajand/ci-kit", sha), tag);
      assert.equal(releaseTagOf("someone/ci-kit", tag), null, `a fork's ${tag}`);
    }
  });

  it("lists every earlier release tag the clone has", (t) => {
    // A release ships before its commit can be listed, so the next version adds it. A version that
    // forgot would take its predecessor's tag pins as unknown: this catches it before release.
    const tags = (() => {
      try {
        return execFileSync("git", ["tag", "--list", "v*"], { cwd: ROOT, encoding: "utf8" }).split("\n");
      } catch {
        return [];
      }
    })().filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag) && tag !== OWN_TAG);
    if (tags.length === 0) {
      t.skip("this clone has no release tags");
      return;
    }
    const listed = new Set(releaseCommits().map(([, tag]) => tag));
    for (const tag of tags) {
      const [a, b] = [releaseOf(tag), releaseOf(OWN_TAG)];
      if ((a.major - b.major || a.minor - b.minor || a.patch - b.patch) < 0) {
        assert.ok(listed.has(tag), `${tag} is in RELEASE_COMMITS`);
      }
    }
  });
});
