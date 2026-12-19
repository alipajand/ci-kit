import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runRelease } from "../src/commands.mjs";
import {
  ACCEPTED_TAG_DEVIATIONS,
  compareVersions,
  releaseVerify,
  upgradeVerify,
  VERIFY_CHECKS,
} from "../src/release-verify.mjs";
import {
  SIGNATURE,
  OWNER,
  OTHER,
  REPO,
  TAG,
  TAG_OBJECT,
  COMMIT,
  OLD,
  sha256,
  tarball,
  MANIFEST,
  SBOM,
  attested,
  world,
  status,
} from "./release-world.mjs";
import { assertContract, assertGolden } from "./cli-helpers.mjs";

const byId = ({ results }) => Object.fromEntries(results.map((r) => [r.id, r]));
const verify = (options = {}, input = {}) => {
  const { deps, calls } = world(input);
  return releaseVerify({ repository: REPO, tag: TAG, signers: [OWNER], deps, ...options }).then((report) => ({
    report,
    results: byId(report),
    calls,
  }));
};

describe("release verify: remote availability", () => {
  it("passes a signed, immutable release of release.yml whose assets match SHA256SUMS", async () => {
    const { report, results, calls } = await verify();
    assert.equal(report.commit, COMMIT);
    assert.deepEqual(
      report.results.map((r) => r.id),
      VERIFY_CHECKS.map(([id]) => id)
    );
    for (const result of report.results) assert.equal(result.status, "pass", `${result.id}: ${result.detail}`);
    assert.match(results["tag-signed"].detail, new RegExp(`signed by ${OWNER}`));
    assert.match(results["release-workflow"].detail, /run 8 /);
    assert.match(results.assets.detail, /2 listed asset\(s\)/);
    // gh checks both attestations against release.yml at the tag ref and the tagged commit.
    assert.deepEqual(
      calls.attest.map(({ repository, workflow, sourceRef, sourceDigest, predicateType }) => [
        repository,
        workflow,
        sourceRef,
        sourceDigest,
        predicateType,
      ]),
      [
        [REPO, ".github/workflows/release.yml", `refs/tags/${TAG}`, COMMIT, "https://slsa.dev/provenance/v1"],
        [REPO, ".github/workflows/release.yml", `refs/tags/${TAG}`, COMMIT, "https://cyclonedx.org/bom"],
      ]
    );
    assert.deepEqual(calls.readAt, [{ sha: COMMIT, path: "package-lock.json", repository: REPO }]);
  });

  it("fails a lightweight tag, an unverified signature and an unexpected signer", async () => {
    const lightweight = await verify(
      {},
      { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: { object: { type: "commit", sha: COMMIT } } } }
    );
    assert.match(lightweight.results["tag-signed"].detail, /lightweight/);
    assert.equal(lightweight.results["tag-commit"].status, "fail");
    assert.equal(lightweight.results["release-workflow"].status, "fail");
    assert.equal(lightweight.results.attestation.status, "fail");

    const object = (verification, target = { type: "commit", sha: COMMIT }) => ({
      over: { [`/repos/${REPO}/git/tags/${TAG_OBJECT}`]: { object: target, verification } },
    });
    const unsigned = await verify({}, object({ verified: false, reason: "unsigned" }));
    assert.match(unsigned.results["tag-signed"].detail, /doesn't verify the tag's signature \(unsigned\)/);
    const odd = await verify({}, object({ verified: false, reason: "$(x)" }));
    assert.ok(!odd.results["tag-signed"].detail.includes("$(x)"));
    const notCommit = await verify({}, object({ verified: true }, { type: "tree", sha: COMMIT }));
    assert.match(notCommit.results["tag-signed"].detail, /doesn't point at a commit/);
    const other = await verify({ signers: [OTHER] });
    assert.match(other.results["tag-signed"].detail, /isn't an expected signer/);
    assert.equal(other.results["tag-signed"].status, "fail");
  });

  it("leaves the signer not verified, never passed, when there's no signers list", async () => {
    const { results } = await verify({ signers: new Error("there is no .github/release-signers") });
    assert.equal(results["tag-signed"].status, "unknown");
    assert.match(results["tag-signed"].detail, /GitHub verifies the signature, but there is no/);
  });

  it("fails a missing tag or release and leaves an unreachable API not verified", async () => {
    const missing = await verify({}, { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: status(404) } });
    assert.match(missing.results["tag-signed"].detail, /isn't there \(or isn't visible to the token\)/);
    assert.equal(missing.results["tag-signed"].status, "fail");
    const limited = await verify({}, { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: status(403) } });
    assert.equal(limited.results["tag-signed"].status, "unknown");
    assert.match(limited.results["tag-signed"].detail, /HTTP 403/);
    const offline = await verify({}, { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: new Error("fetch failed") } });
    assert.equal(offline.results["release-immutable"].status, "unknown");
    assert.match(offline.results["release-immutable"].detail, /no answer from GitHub/);
    assert.equal(offline.results.assets.status, "unknown");
    assert.equal(offline.results.sbom.status, "unknown");
    assert.equal(offline.results.attestation.status, "unknown");
    const gone = await verify({}, { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: status(404) } });
    assert.equal(gone.results.assets.status, "fail");
    assert.equal(gone.results.attestation.status, "fail");
  });

  describe("the tag's commit on main's first-parent history (#110)", () => {
    const compare = `/repos/${REPO}/compare/${COMMIT}...main`;
    const node = (sha, ...parents) => ({ sha, parents: parents.map((parent) => ({ sha: parent })) });
    // main: COMMIT's base P, then a release pull request's head H (parent P) merged as M (P, H).
    const P = "1".repeat(40);
    const H = "2".repeat(40);
    const M = "3".repeat(40);
    const N = "4".repeat(40);
    const tagCommit = async (commits, { tag, repository, extra = {} } = {}) => {
      const answer = { status: "ahead", total_commits: commits.length, commits };
      const { results } = await verify(
        { ...(tag ? { tag } : {}), ...(repository ? { repository } : {}) },
        { over: { [compare]: answer, ...extra } }
      );
      return results["tag-commit"];
    };

    it("passes the merge commit main accepted", async () => {
      // COMMIT is the merge; main moved on to N after it.
      const result = await tagCommit([node(N, COMMIT)]);
      assert.equal(result.status, "pass", result.detail);
      assert.match(result.detail, /first-parent history/);
    });

    it("fails a release pull request's head tagged instead of its merge commit", async () => {
      // COMMIT is the head; main's merge M has it as its second parent.
      const result = await tagCommit([node(M, P, COMMIT), node(N, M)]);
      assert.equal(result.status, "fail");
      assert.match(result.detail, /only through a merge's second parent/);
    });

    it("follows first parents across pages, and doesn't verify a history past its bound", async () => {
      const chain = [node(N, COMMIT)];
      for (let i = 0; i < 150; i++) chain.push(node(i.toString(16).padStart(40, "a"), chain[chain.length - 1].sha));
      const first = { status: "ahead", total_commits: chain.length, commits: chain.slice(0, 100) };
      const pages = {
        [`${compare}?per_page=100&page=1`]: { commits: chain.slice(0, 100) },
        [`${compare}?per_page=100&page=2`]: { commits: chain.slice(100) },
      };
      const { results } = await verify({}, { over: { [compare]: first, ...pages } });
      assert.equal(results["tag-commit"].status, "pass", results["tag-commit"].detail);

      const long = { status: "ahead", total_commits: 1001, commits: [] };
      const many = Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `${compare}?per_page=100&page=${i + 1}`,
          { commits: [node(`${i}`.padStart(40, "e"), COMMIT)] },
        ])
      );
      const bounded = await verify({}, { over: { [compare]: long, ...many } });
      assert.equal(bounded.results["tag-commit"].status, "unknown");
    });

    it("doesn't verify a list without one tip or with fewer commits than counted", async () => {
      assert.equal((await tagCommit([node(M, COMMIT), node(N, COMMIT)])).status, "unknown");
      const short = { status: "ahead", total_commits: 3, commits: [node(N, COMMIT)] };
      const empty = { [`${compare}?per_page=100&page=1`]: { commits: [] } };
      assert.equal(
        (await verify({}, { over: { [compare]: short, ...empty } })).results["tag-commit"].status,
        "unknown"
      );
    });

    it("passes only the accepted deviations, at their exact commits, in this repository", async () => {
      for (const [tag, sha] of Object.entries(ACCEPTED_TAG_DEVIATIONS["alipajand/ci-kit"])) {
        assert.match(sha, /^[0-9a-f]{40}$/, tag);
      }
      // The world's tag points at COMMIT, so pin COMMIT as a deviation of a stand-in repository.
      ACCEPTED_TAG_DEVIATIONS[REPO] = { [TAG]: COMMIT };
      try {
        const accepted = await tagCommit([node(M, P, COMMIT), node(N, M)]);
        assert.equal(accepted.status, "pass", accepted.detail);
        assert.match(accepted.detail, /accepted deviation/);
        ACCEPTED_TAG_DEVIATIONS[REPO] = { [TAG]: H };
        assert.equal((await tagCommit([node(M, P, COMMIT), node(N, M)])).status, "fail");
      } finally {
        delete ACCEPTED_TAG_DEVIATIONS[REPO];
      }
    });
  });

  it("fails a commit off the branch, a draft, a mutable release and no release.yml run", async () => {
    const compare = `/repos/${REPO}/compare/${COMMIT}...main`;
    assert.equal(
      (await verify({}, { over: { [compare]: { status: "diverged" } } })).results["tag-commit"].status,
      "fail"
    );
    // "ahead" alone doesn't say the commit is on main's first-parent history: not verified.
    assert.equal(
      (await verify({}, { over: { [compare]: { status: "ahead" } } })).results["tag-commit"].status,
      "unknown"
    );
    assert.equal((await verify({}, { over: { [compare]: {} } })).results["tag-commit"].status, "unknown");
    assert.equal((await verify({}, { over: { [compare]: status(500) } })).results["tag-commit"].status, "unknown");

    const release = (change) => {
      const { release: base } = world();
      return { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: { ...base, ...change } } };
    };
    assert.match((await verify({}, release({ draft: true }))).results["release-immutable"].detail, /draft/);
    assert.match((await verify({}, release({ tag_name: "v9" }))).results["release-immutable"].detail, /doesn't name/);
    assert.match(
      (await verify({}, release({ immutable: false }))).results["release-immutable"].detail,
      /isn't immutable/
    );
    const unsaid = (await verify({}, release({ immutable: undefined }))).results["release-immutable"];
    assert.equal(unsaid.status, "unknown");
    assert.match((await verify({}, release({ prerelease: true }))).results["release-immutable"].detail, /prerelease/);

    const runs = `/repos/${REPO}/actions/workflows/release.yml/runs?event=push&head_sha=${COMMIT}&per_page=20`;
    const other = { head_branch: TAG, path: ".github/workflows/evil.yml", conclusion: "success" };
    const failed = { head_branch: TAG, path: ".github/workflows/release.yml", conclusion: "failure" };
    const none = await verify({}, { over: { [runs]: { workflow_runs: [other, failed] } } });
    assert.equal(none.results["release-workflow"].status, "fail");
    assert.equal((await verify({}, { over: { [runs]: status(502) } })).results["release-workflow"].status, "unknown");
  });

  it("fails an asset that doesn't match SHA256SUMS or GitHub's digest, and an unlisted asset", async () => {
    const tampered = await verify({}, { over: { "asset:r-1.4.0.tgz": Buffer.from("not the tarball") } });
    assert.match(tampered.results.assets.detail, /r-1\.4\.0\.tgz: the download doesn't match SHA256SUMS/);
    assert.equal(tampered.results.attestation.status, "fail", "an unverified tarball is never attested");
    assert.equal(tampered.results.sbom.status, "fail");

    const extra = await verify({}, { sums: `${sha256(tarball(MANIFEST))}  r-1.4.0.tgz\n` });
    assert.match(extra.results.assets.detail, /1 attached asset\(s\) SHA256SUMS doesn't list/);

    const { release } = world();
    const noSums = { ...release, assets: release.assets.filter((a) => a.name !== "SHA256SUMS") };
    const missing = await verify({}, { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: noSums } });
    assert.match(missing.results.assets.detail, /no SHA256SUMS/);

    const wrongDigest = {
      ...release,
      assets: release.assets.map((a) => (a.name === "r-1.4.0.tgz" ? { ...a, digest: `sha256:${"0".repeat(64)}` } : a)),
    };
    const digest = await verify({}, { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: wrongDigest } });
    assert.match(digest.results.assets.detail, /GitHub's digest differs/);
    const sumsDigest = {
      ...release,
      assets: release.assets.map((a) => (a.name === "SHA256SUMS" ? { ...a, digest: `sha256:${"0".repeat(64)}` } : a)),
    };
    const sums = await verify({}, { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: sumsDigest } });
    assert.match(sums.results.assets.detail, /SHA256SUMS doesn't match GitHub's digest/);

    assert.match((await verify({}, { sums: "garbage\n" })).results.assets.detail, /isn't `<sha256>  <name>`/);
    assert.match(
      (await verify({}, { sums: `${"a".repeat(64)}  x.txt\n` })).results.assets.detail,
      /exactly one tarball/
    );
    const unattached = `${sha256(tarball(MANIFEST))}  r-1.4.0.tgz\n${"a".repeat(64)}  gone.txt\n`;
    assert.match(
      (await verify({}, { sums: unattached })).results.assets.detail,
      /gone\.txt is listed but not attached/
    );
  });

  it("leaves assets not verified when a download can't be done, and fails one that's gone", async () => {
    const offline = await verify({}, { over: { "asset:SHA256SUMS": new Error("fetch failed") } });
    assert.equal(offline.results.assets.status, "unknown");
    const flaky = await verify({}, { over: { "asset:r-1.4.0.tgz": status(503) } });
    assert.equal(flaky.results.assets.status, "unknown");
    const gone = await verify({}, { over: { "asset:r-1.4.0.cdx.json": status(404) } });
    assert.equal(gone.results.assets.status, "fail");
  });

  it("checks the published SBOM against the tarball and the lockfile at the tag", async () => {
    const wrong = await verify(
      {},
      {
        assets: {
          "r-1.4.0.cdx.json": Buffer.from(JSON.stringify({ ...SBOM, components: [{ name: "x", version: "1" }] })),
        },
      }
    );
    assert.match(wrong.results.sbom.detail, /lists 1 package\(s\) the lockfile has no runtime entry for/);
    const noLock = await verify({}, { lock: null });
    assert.match(noLock.results.sbom.detail, /no package-lock\.json at the tag/);
    // The attestation checks the parsed attached SBOM, whatever the lockfile check found.
    assert.equal(noLock.results["sbom-attestation"].status, "pass");
    const bad = await verify({}, { assets: { "r-1.4.0.cdx.json": Buffer.from("{") } });
    assert.deepEqual(
      [bad.results.sbom.status, bad.results.sbom.detail, bad.results["sbom-attestation"].status],
      ["fail", "the attached SBOM isn't JSON", "fail"]
    );

    const { deps } = world();
    const unreadable = { ...deps, readAt: async () => Promise.reject(status(502)) };
    const report = byId(await releaseVerify({ repository: REPO, tag: TAG, signers: [OWNER], deps: unreadable }));
    assert.equal(report.sbom.status, "unknown");
    // An attached SBOM that isn't JSON is a confirmed failure even when the lockfile gets no
    // answer, and so is its attestation: neither is left unknown (#133 review).
    const { deps: brokenDeps } = world({ assets: { "r-1.4.0.cdx.json": Buffer.from("{") } });
    for (const readAt of [
      async () => Promise.reject(status(502)),
      async () => Promise.reject(Object.assign(new Error("x"), { notAFile: true })),
    ]) {
      const broken = byId(
        await releaseVerify({ repository: REPO, tag: TAG, signers: [OWNER], deps: { ...brokenDeps, readAt } })
      );
      assert.deepEqual(
        [broken.sbom.status, broken.sbom.detail, broken["sbom-attestation"].status, broken["sbom-attestation"].detail],
        ["fail", "the attached SBOM isn't JSON", "fail", "the attached SBOM isn't JSON"]
      );
    }
    // Before the tarball's and the tag's gates too: a tarball that got no answer, or a tag that
    // couldn't be read, leaves the SBOM checks unknown only when the SBOM itself parsed.
    for (const over of [
      { "asset:r-1.4.0.tgz": new Error("fetch failed") },
      { [`/repos/${REPO}/git/ref/tags/${TAG}`]: status(403) },
    ]) {
      const broken = await verify({}, { over, assets: { "r-1.4.0.cdx.json": Buffer.from("{") } });
      assert.deepEqual(
        [broken.results.sbom.status, broken.results.sbom.detail, broken.results["sbom-attestation"].status],
        ["fail", "the attached SBOM isn't JSON", "fail"],
        JSON.stringify(Object.keys(over))
      );
      const parsed = await verify({}, { over });
      assert.deepEqual([parsed.results.sbom.status, parsed.results["sbom-attestation"].status], ["unknown", "unknown"]);
    }
  });

  it("leaves a release without an SBOM, as before 1.4.0, not verified rather than passed", async () => {
    const sums = `${sha256(tarball(MANIFEST))}  r-1.4.0.tgz\n`;
    const { release } = world({ sums });
    const noSbom = {
      ...release,
      assets: release.assets.filter((a) => a.name !== "r-1.4.0.cdx.json"),
    };
    const { results } = await verify({}, { sums, over: { [`/repos/${REPO}/releases/tags/${TAG}`]: noSbom } });
    assert.equal(results.assets.status, "pass", results.assets.detail);
    assert.equal(results.sbom.status, "unknown");
    assert.equal(results.attestation.status, "pass");
    assert.equal(results["sbom-attestation"].status, "unknown");
  });

  it("maps gh's answers: pass, fail, and not verified when gh can't run", async () => {
    const failed = await verify({}, { attest: () => ({ status: "fail" }) });
    assert.equal(failed.results.attestation.status, "fail");
    const noGh = await verify({}, { attest: () => ({ status: "unknown", why: "gh isn't installed" }) });
    assert.equal(noGh.results.attestation.status, "unknown");
    assert.equal(noGh.results.attestation.detail, "gh isn't installed");
    const throws = await verify(
      {},
      {
        attest: () => {
          throw new Error("refusing");
        },
      }
    );
    assert.equal(throws.results.attestation.status, "unknown");
  });

  it("leaves the tag not verified when GitHub's signature verifier is down, and still fails a bad one", async () => {
    const tagPath = `/repos/${REPO}/git/tags/${TAG_OBJECT}`;
    const { deps } = world();
    const object = await deps.get(tagPath);
    for (const reason of ["gpgverify_unavailable", "gpgverify_error"]) {
      const down = { ...object, verification: { verified: false, reason, signature: SIGNATURE } };
      const { results } = await verify({}, { over: { [tagPath]: down } });
      assert.equal(results["tag-signed"].status, "unknown", reason);
      assert.match(results["tag-signed"].detail, new RegExp(reason));
    }
    const invalid = { ...object, verification: { verified: false, reason: "invalid", signature: SIGNATURE } };
    assert.equal((await verify({}, { over: { [tagPath]: invalid } })).results["tag-signed"].status, "fail");
  });

  it("leaves the checks that need the tagged commit not verified when the tag can't be read", async () => {
    const { report, results } = await verify({}, { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: status(503) } });
    for (const id of ["tag-signed", "tag-commit", "release-workflow", "sbom", "attestation", "sbom-attestation"]) {
      assert.equal(results[id].status, "unknown", `${id}: ${results[id].detail}`);
    }
    assert.ok(!report.results.some((r) => r.status === "fail"));
    // A tag that was read and is lightweight still fails them.
    const lightweight = { object: { type: "commit", sha: COMMIT } };
    const read = await verify({}, { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: lightweight } });
    for (const id of ["tag-commit", "release-workflow", "sbom", "attestation"]) {
      assert.equal(read.results[id].status, "fail", id);
    }
  });

  it("accepts the release workflow's path with the tag's ref appended, and nothing else appended", async () => {
    const runs = `/repos/${REPO}/actions/workflows/release.yml/runs?event=push&head_sha=${COMMIT}&per_page=20`;
    for (const path of [`.github/workflows/release.yml@${TAG}`, `.github/workflows/release.yml@refs/tags/${TAG}`]) {
      const over = { [runs]: { workflow_runs: [{ id: 9, head_branch: TAG, path, conclusion: "success" }] } };
      assert.equal((await verify({}, { over })).results["release-workflow"].status, "pass", path);
    }
    for (const path of [".github/workflows/release.yml@main", ".github/workflows/other.yml"]) {
      const over = { [runs]: { workflow_runs: [{ id: 9, head_branch: TAG, path, conclusion: "success" }] } };
      assert.equal((await verify({}, { over })).results["release-workflow"].status, "fail", path);
    }
  });

  it("leaves the SBOM not verified when the lockfile read gets no answer, and fails a missing one", async () => {
    const { deps } = world();
    const offline = { ...deps, readAt: async () => Promise.reject(new Error("fetch failed")) };
    const report = byId(await releaseVerify({ repository: REPO, tag: TAG, signers: [OWNER], deps: offline }));
    assert.equal(report.sbom.status, "unknown");
    // The SBOM attestation checks its predicate against the attached SBOM, which was read, so
    // the lockfile's read doesn't decide it (#133 review).
    assert.equal(report["sbom-attestation"].status, "pass");
    const gone = { ...deps, readAt: async () => Promise.reject(status(404)) };
    assert.equal(
      byId(await releaseVerify({ repository: REPO, tag: TAG, signers: [OWNER], deps: gone })).sbom.status,
      "fail"
    );
  });

  it("fails the SBOM, never leaves it unknown, when the lockfile at the tag isn't a regular file", async () => {
    const { deps } = world();
    // A link or a submodule at the path: the reader's confirmed refusal (#133 review).
    const refused = Object.assign(new Error("package-lock.json at 0123456789 is a symbolic link, not a file"), {
      notAFile: true,
    });
    const linked = { ...deps, readAt: async () => Promise.reject(refused) };
    const report = byId(await releaseVerify({ repository: REPO, tag: TAG, signers: [OWNER], deps: linked }));
    assert.equal(report.sbom.status, "fail");
    assert.match(report.sbom.detail, /^package-lock\.json at the tag isn't a regular file$/);
    assert.equal(
      report["sbom-attestation"].status,
      "pass",
      "the attached SBOM is still checked against its attestation"
    );
  });

  it("passes the SBOM attestation only when the attested SBOM is the attached one", async () => {
    const reordered = { components: [], metadata: SBOM.metadata, specVersion: "1.5", bomFormat: "CycloneDX" };
    const same = await verify({}, { attest: () => ({ status: "pass", predicates: [{}, reordered] }) });
    assert.equal(same.results["sbom-attestation"].status, "pass");
    assert.match(same.results["sbom-attestation"].detail, /the attested SBOM is the attached one/);
    const other = { ...SBOM, components: [{ name: "x", version: "1" }] };
    const differs = await verify({}, { attest: () => ({ status: "pass", predicates: [other] }) });
    assert.equal(differs.results["sbom-attestation"].status, "fail");
    assert.match(differs.results["sbom-attestation"].detail, /isn't the attached one/);
    assert.equal(differs.results.attestation.status, "pass");
    const none = await verify({}, { attest: () => ({ status: "pass" }) });
    assert.equal(none.results["sbom-attestation"].status, "fail");
    // An unreadable SBOM can't be compared: the attestation row fails with it.
    const bad = await verify({}, { assets: { "r-1.4.0.cdx.json": Buffer.from("{") } });
    assert.equal(bad.results["sbom-attestation"].status, "fail");
  });

  it("verifies the attached Sigstore bundles, and exempts no other unlisted file", async () => {
    const { calls, results } = await verify();
    assert.deepEqual(
      calls.attest.map((options) => options.bundle?.endsWith("bundle.sigstore.json")),
      [true, true]
    );
    assert.match(results.attestation.detail, /the attached r-1\.4\.0\.tgz\.sigstore\.json/);
    assert.match(results["sbom-attestation"].detail, /the attached r-1\.4\.0\.tgz\.sbom\.sigstore\.json/);
    // Without an attached bundle, gh verifies GitHub's copy, and the row says so.
    const { release } = world();
    const noBundle = { ...release, assets: release.assets.filter((a) => a.name !== "r-1.4.0.tgz.sigstore.json") };
    const fallback = await verify({}, { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: noBundle } });
    assert.equal(fallback.calls.attest[0].bundle, undefined);
    assert.match(fallback.results.attestation.detail, /GitHub's copy \(no bundle attached\)/);
    // Another .sigstore.json is an unlisted asset.
    const stray = await verify({}, { assets: { "other.sigstore.json": Buffer.from("{}") } });
    assert.match(stray.results.assets.detail, /1 attached asset\(s\) SHA256SUMS doesn't list/);
    // A bundle whose bytes don't match GitHub's digest fails; one that can't be downloaded is unknown.
    const wrong = {
      ...release,
      assets: release.assets.map((a) =>
        a.name === "r-1.4.0.tgz.sigstore.json" ? { ...a, digest: `sha256:${"0".repeat(64)}` } : a
      ),
    };
    const digest = await verify({}, { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: wrong } });
    assert.match(digest.results.assets.detail, /r-1\.4\.0\.tgz\.sigstore\.json: GitHub's digest differs/);
    const down = await verify({}, { over: { "asset:r-1.4.0.tgz.sbom.sigstore.json": status(503) } });
    assert.equal(down.results.assets.status, "unknown");
    // An attached bundle that didn't answer isn't replaced by GitHub's copy: its row stays unknown,
    // and gh is run only for the other one.
    assert.equal(down.results["sbom-attestation"].status, "unknown");
    assert.match(
      down.results["sbom-attestation"].detail,
      /the attached r-1\.4\.0\.tgz\.sbom\.sigstore\.json couldn't be read/
    );
    assert.equal(down.results.attestation.status, "pass");
    assert.deepEqual(
      down.calls.attest.map((options) => options.predicateType),
      ["https://slsa.dev/provenance/v1"]
    );
    // One that didn't match GitHub's digest fails its row too, rather than passing on GitHub's copy.
    assert.equal(digest.results.attestation.status, "fail");
    assert.match(digest.results.attestation.detail, /the attached r-1\.4\.0\.tgz\.sigstore\.json didn't verify/);
  });

  it("keeps an attached SBOM that didn't answer apart from a release without one", async () => {
    const { results, calls } = await verify({}, { over: { "asset:r-1.4.0.cdx.json": status(503) } });
    assert.equal(results.assets.status, "unknown");
    for (const id of ["sbom", "sbom-attestation"]) {
      assert.equal(results[id].status, "unknown", id);
      assert.match(results[id].detail, /the attached r-1\.4\.0\.cdx\.json couldn't be read/, id);
    }
    assert.equal(calls.attest.length, 1);
  });

  it("keeps a confirmed asset failure when a later download gets no answer", async () => {
    const { release } = world();
    const wrongDigest = {
      ...release,
      assets: release.assets.map((a) => (a.name === "r-1.4.0.tgz" ? { ...a, digest: `sha256:${"0".repeat(64)}` } : a)),
    };
    const { results } = await verify(
      {},
      { over: { [`/repos/${REPO}/releases/tags/${TAG}`]: wrongDigest, "asset:r-1.4.0.cdx.json": status(503) } }
    );
    assert.equal(results.assets.status, "fail");
    assert.match(results.assets.detail, /r-1\.4\.0\.tgz: GitHub's digest differs/);
  });

  it("fails a tag that points at another commit than the expected one", async () => {
    const { results } = await verify({ expectCommit: "e".repeat(40) });
    assert.match(results["tag-signed"].detail, /points at cccccccccccc, not eeeeeeeeeeee/);
  });
});

describe("release verify-upgrade: upgrade provenance", () => {
  const upgrade = async (options = {}, input = {}) => {
    const { deps, calls } = world(input);
    const report = await upgradeVerify({
      repository: REPO,
      from: OLD,
      to: COMMIT,
      signersPath: ".github/release-signers",
      deps,
      ...options,
    });
    return { report, results: byId(report), calls };
  };

  it("passes a newer signed release that descends from the old pin, trusting the old pin's signers", async () => {
    const { report, results, calls } = await upgrade();
    assert.equal(report.tag, TAG);
    assert.equal(results["to-release"].status, "pass");
    assert.equal(results["from-release"].status, "note");
    assert.match(results["from-release"].detail, /is v1\.3\.0/);
    assert.match(results.ancestry.detail, /3 commit\(s\) ahead/);
    for (const [id] of VERIFY_CHECKS) assert.equal(results[id].status, "pass", `${id}: ${results[id].detail}`);
    assert.deepEqual(calls.readAt[0], { sha: OLD, path: ".github/release-signers", repository: REPO });
  });

  it("fails a new pin that isn't a release tag's commit, without checking further", async () => {
    const { report, results } = await upgrade({ to: "d".repeat(40) });
    assert.equal(results["to-release"].status, "fail");
    assert.equal(report.results.length, 3);
  });

  it("fails a downgrade, a side branch and the same commit", async () => {
    const compare = `/repos/${REPO}/compare/${OLD}...${COMMIT}`;
    for (const [answer, message] of [
      [{ status: "behind" }, /downgrade/],
      [{ status: "diverged" }, /doesn't descend/],
      [{ status: "identical" }, /same commit/],
    ]) {
      const { results } = await upgrade({}, { over: { [compare]: answer } });
      assert.equal(results.ancestry.status, "fail");
      assert.match(results.ancestry.detail, message);
    }
    assert.equal((await upgrade({}, { over: { [compare]: {} } })).results.ancestry.status, "unknown");
    assert.equal((await upgrade({}, { over: { [compare]: status(500) } })).results.ancestry.status, "unknown");
    // An older version number fails even when the commits say "ahead".
    const tags = `/repos/${REPO}/tags?per_page=100&page=1`;
    const older = [
      { name: "v1.2.0", commit: { sha: COMMIT } },
      { name: "v1.3.0", commit: { sha: OLD } },
    ];
    const { results } = await upgrade({}, { over: { [tags]: older } });
    assert.match(results.ancestry.detail, /v1\.2\.0 isn't newer than v1\.3\.0/);
  });

  it("notes an old pin that isn't a release, and needs signers from somewhere", async () => {
    const from = "a".repeat(40);
    const compare = `/repos/${REPO}/compare/${from}...${COMMIT}`;
    const { results } = await upgrade({ from }, { over: { [compare]: { status: "ahead", ahead_by: 1 } } });
    assert.match(results["from-release"].detail, /isn't the commit of a release tag/);
    assert.equal(results["tag-signed"].status, "unknown");
    assert.match(results["tag-signed"].detail, /old pin has no \.github\/release-signers; pass --signers/);
    const given = await upgrade({ from, signers: [OWNER] }, { over: { [compare]: { status: "ahead" } } });
    assert.equal(given.results["tag-signed"].status, "pass");
  });

  it("leaves the signer not verified when the old pin's signers file can't be read or parsed", async () => {
    const { deps } = world();
    for (const readAt of [async () => Promise.reject(status(502)), async () => ({ text: "not a fingerprint\n" })]) {
      const report = byId(
        await upgradeVerify({
          repository: REPO,
          from: OLD,
          to: COMMIT,
          signersPath: ".github/release-signers",
          deps: { ...deps, readAt },
        })
      );
      assert.equal(report["tag-signed"].status, "unknown");
    }
  });

  it("can't verify anything without the tag list, and reads every page", async () => {
    const tags = `/repos/${REPO}/tags?per_page=100&page=1`;
    const offline = await upgrade({}, { over: { [tags]: new Error("fetch failed") } });
    assert.deepEqual(
      offline.report.results.map((r) => [r.id, r.status]),
      [["to-release", "unknown"]]
    );
    const gone = await upgrade({}, { over: { [tags]: status(404) } });
    assert.equal(gone.report.results[0].status, "fail");

    const full = Array.from({ length: 100 }, (_, i) => ({ name: `v0.0.${i}`, commit: { sha: "f".repeat(40) } }));
    const paged = await upgrade(
      {},
      {
        over: {
          [tags]: full,
          [`/repos/${REPO}/tags?per_page=100&page=2`]: [{ name: TAG, commit: { sha: COMMIT } }],
        },
      }
    );
    assert.equal(paged.results["to-release"].status, "pass");
    const endless = await upgrade(
      {},
      {
        over: Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [`/repos/${REPO}/tags?per_page=100&page=${i + 1}`, full])
        ),
      }
    );
    assert.equal(endless.report.results[0].status, "unknown");
  });
});

describe("ci-kit release verify and verify-upgrade", () => {
  const run = async (
    argv,
    { root = mkdtempSync(join(tmpdir(), "ci-kit-verify-cli-")), env = {}, input, writeSummary = () => {} } = {}
  ) => {
    const out = [];
    const err = [];
    const { deps } = world(input);
    try {
      const code = await runRelease({
        argv,
        root,
        env,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        writeSummary,
        remote: deps,
      });
      return { code, text: out.join("\n"), errText: err.join("\n") };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const withSigners = () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-verify-cli-"));
    writeFileSync(join(root, "signers"), `${OWNER}\n`);
    writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.4.0", repository: "github:o/r" }));
    return root;
  };

  it("exits 0 when every remote check passes, naming the state it judged", async () => {
    const { code, text } = await run(["verify", "--signers", "signers"], { root: withSigners() });
    assert.equal(code, 0, text);
    assert.match(text, /^ci-kit release verify v1\.4\.0 of o\/r: remote availability \(read-only\)$/m);
    assert.match(text, /Ready: all 8 check\(s\) passed\./);
    assert.ok(!text.includes("Tagging is yours"));
  });

  it("exits 3 with an Actions warning per check it couldn't verify, and 1 on a failure", async () => {
    const unknown = await run(["verify", "--tag", TAG, "--repository", REPO], { env: { GITHUB_ACTIONS: "true" } });
    assert.equal(unknown.code, 3, unknown.text);
    assert.match(
      unknown.text,
      /^::warning title=ci-kit release verify::tag-signed: GitHub verifies the signature, but the expected signers can't be read/m
    );
    const failed = await run(["verify", "--tag", TAG], {
      env: { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: REPO },
      input: { attest: () => ({ status: "fail" }) },
    });
    assert.equal(failed.code, 1);
    assert.match(
      failed.text,
      /^::error title=ci-kit release verify::attestation: gh attestation verify rejected the attached r-1\.4\.0\.tgz\.sigstore\.json$/m
    );
  });

  it("runs verify-upgrade and reports upgrade provenance", async () => {
    const { code, text } = await run(["verify-upgrade", "--from", OLD, "--to", COMMIT, "--repository", REPO]);
    assert.equal(code, 0, text);
    assert.match(text, /verify-upgrade bbbbbbbbbbbb → cccccccccccc of o\/r: upgrade provenance \(read-only\)/);
    assert.match(text, /\| from-release \| note \| bbbbbbbbbbbb is v1\.3\.0 \|/);
  });

  it("--json: one document on stdout, golden, with the same exit codes (0, 1, 3)", async () => {
    const json = async (argv, options) => {
      const result = await run([...argv, "--json"], { env: { GITHUB_ACTIONS: "true" }, ...options });
      const document = JSON.parse(result.text);
      assertContract("release", document);
      assert.doesNotMatch(result.text, /^::/m, "no workflow command beside the document");
      return { code: result.code, document };
    };
    const passed = await json(["verify", "--signers", "signers"], { root: withSigners() });
    assert.deepEqual([passed.code, passed.document.ok, passed.document.command], [0, true, "verify"]);
    assertGolden("release", passed.document);
    const unknown = await json(["verify", "--tag", TAG, "--repository", REPO]);
    assert.deepEqual([unknown.code, unknown.document.ok, unknown.document.failed], [3, false, 0]);
    assert.ok(unknown.document.unknown > 0);
    const upgrade = await json(["verify-upgrade", "--from", OLD, "--to", COMMIT, "--repository", REPO]);
    assert.deepEqual([upgrade.code, upgrade.document.command], [0, "verify-upgrade"]);
    const failed = await json(["verify", "--tag", TAG, "--repository", REPO], {
      input: { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: status(404) } },
    });
    assert.deepEqual([failed.code, failed.document.ok], [1, false]);
    assert.ok(failed.document.failed > 0);

    // The job summary is written first: one that can't be written fails before any document.
    const printed = [];
    await assert.rejects(
      runRelease({
        argv: ["verify", "--signers", "signers", "--json"],
        root: withSigners(),
        env: {},
        out: (line) => printed.push(line),
        writeSummary: () => {
          throw new Error("EACCES: the job summary can't be written");
        },
        remote: world().deps,
      }),
      /EACCES/
    );
    assert.deepEqual(printed, [], "no document before a summary that failed");
  });

  it("names the repository from a package.json over 1 MiB that release check accepts (#134 review)", async () => {
    const root = withSigners();
    const big = { version: "1.4.0", repository: "github:o/r", description: "x".repeat(1024 * 1024 + 10) };
    writeFileSync(join(root, "package.json"), JSON.stringify(big));
    const { code, text } = await run(["verify", "--tag", TAG, "--signers", "signers"], { root });
    assert.equal(code, 0, text);
    assert.match(text, /^ci-kit release verify v1\.4\.0 of o\/r: /m);
  });

  it("exits 2 without a repository or a release tag", async () => {
    const none = await run(["verify", "--tag", TAG], { env: { GITHUB_REPOSITORY: "not a repo" } });
    assert.equal(none.code, 2);
    // 2.0: a usage error goes to stderr, and nothing to stdout.
    assert.equal(none.text, "");
    assert.match(none.errText, /no repository/);
    assert.ok(!none.errText.includes("not a repo"));
    const noTag = await run(["verify", "--repository", REPO]);
    assert.equal(noTag.code, 2);
    assert.match(noTag.errText, /no release tag/);
  });
});

describe("version order", () => {
  it("orders releases and prereleases as SemVer does", () => {
    const ordered = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0",
      "1.0.1",
      "1.10.0",
      "2.0.0",
    ];
    for (let i = 0; i + 1 < ordered.length; i++) {
      assert.ok(compareVersions(ordered[i], ordered[i + 1]) < 0, `${ordered[i]} < ${ordered[i + 1]}`);
      assert.ok(compareVersions(ordered[i + 1], ordered[i]) > 0, `${ordered[i + 1]} > ${ordered[i]}`);
    }
    assert.equal(compareVersions("1.0.0+build", "1.0.0"), 0);
    // Exactly, beyond Number's precision.
    assert.ok(compareVersions("1.0.0-rc.9007199254740993", "1.0.0-rc.9007199254740992") > 0);
    assert.ok(compareVersions("9007199254740993.0.0", "9007199254740992.0.0") > 0);
    assert.ok(compareVersions("1.9007199254740992.0", "1.9007199254740993.0") < 0);
  });
});
