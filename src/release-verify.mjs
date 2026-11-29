/**
 * Authoritative remote availability of a release, after the owner tagged it and the release
 * workflow published it: `ci-kit release verify` and `ci-kit release verify-upgrade`.
 *
 * Read-only. Every request is a GET through src/github.mjs (`api`, `downloadAsset`, and
 * `readFileAtCommit`), plus `gh attestation verify` (also run from src/github.mjs) when gh is
 * installed. Nothing creates, moves or deletes a tag, a ref, a release or an asset. A check that
 * can't run (no network, no gh, a rate limit, a field GitHub doesn't return) is "not verified",
 * never "pass".
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api, downloadAsset, ghAttestationVerify, readFileAtCommit } from "./github.mjs";
import { readTarball } from "./pack.mjs";
import { isReleaseTag } from "./release.mjs";
import { checkSbom } from "./sbom.mjs";
import { parseSigners, signedByExpected } from "./signature.mjs";

export const VERIFY_CHECKS = [
  ["tag-signed", "the tag exists, annotated, and is signed by an expected key"],
  ["tag-commit", "the tag's commit is on the release branch"],
  ["release-immutable", "the release is published and immutable"],
  ["release-workflow", "release.yml published it from the tag"],
  ["assets", "every asset matches SHA256SUMS"],
  ["sbom", "the published SBOM matches the tarball and the lockfile"],
  ["attestation", "the tarball's provenance verifies against release.yml at the tag"],
  ["sbom-attestation", "the tarball's SBOM attestation verifies"],
];

export const RELEASE_WORKFLOW = ".github/workflows/release.yml";
const SLSA = "https://slsa.dev/provenance/v1";
const CYCLONEDX = "https://cyclonedx.org/bom";
const SHA256SUMS_LINE = /^([0-9a-f]{64}) [ *]([A-Za-z0-9._+-]+)$/;

const pass = (detail) => ({ status: "pass", detail });
const fail = (detail) => ({ status: "fail", detail });
const unknown = (detail) => ({ status: "unknown", detail });
const safe = (text) => (/^[\w./@+-]+$/.test(text ?? "") ? text : "(a name with unexpected characters)");

/** A failed request as a result: a 404 is a fact (it isn't there, or the token can't see it). */
function requestFailed(error, what) {
  if (error?.status === 404) return fail(`${what} isn't there (or isn't visible to the token)`);
  return unknown(`couldn't read ${what}: ${error?.status ? `HTTP ${error.status}` : "no answer from GitHub"}`);
}

/** The default dependencies: the real API, download and gh. Tests pass their own. */
export function remoteDeps({ token, root }) {
  return {
    get: (path) => api(path, token),
    download: (path) => downloadAsset(path, token),
    attest: (options) => ghAttestationVerify(options),
    readAt: ({ sha, path, repository }) => readFileAtCommit({ root, sha, path, repository, token }),
  };
}

/**
 * Verifies the published release `tag` of `repository`. `signers` is the list of expected
 * fingerprints, or an Error saying why there is none. With `expectCommit`, the tag must point at
 * that commit. Returns `{ commit, results }`.
 */
export async function releaseVerify({ repository, tag, branch = "main", signers, expectCommit, deps }) {
  const { get, download, attest, readAt } = deps;
  const repo = `/repos/${repository}`;
  const results = {};
  let commit;

  // The tag: annotated, signed by an expected key, pointing at a commit.
  try {
    const ref = await get(`${repo}/git/ref/tags/${tag}`);
    if (ref?.object?.type !== "tag" || !/^[0-9a-f]{40}$/.test(ref.object.sha ?? "")) {
      results["tag-signed"] = fail(`${tag} is a lightweight tag, which can't be signed`);
    } else {
      const object = await get(`${repo}/git/tags/${ref.object.sha}`);
      if (object?.object?.type === "commit" && /^[0-9a-f]{40}$/.test(object.object.sha ?? "")) {
        commit = object.object.sha;
      }
      const verification = object?.verification ?? {};
      if (!commit) {
        results["tag-signed"] = fail(`${tag} doesn't point at a commit`);
      } else if (expectCommit && commit !== expectCommit) {
        results["tag-signed"] = fail(`${tag} points at ${commit.slice(0, 12)}, not ${expectCommit.slice(0, 12)}`);
      } else if (verification.verified !== true) {
        results["tag-signed"] = fail(
          `GitHub doesn't verify the tag's signature (${safe(verification.reason ?? "no reason")})`
        );
      } else if (signers instanceof Error) {
        results["tag-signed"] = unknown(`GitHub verifies the signature, but ${signers.message}`);
      } else {
        const signer = signedByExpected(verification.signature, signers);
        results["tag-signed"] = signer.ok
          ? pass(`${tag} → ${commit.slice(0, 12)}, GitHub-verified, ${signer.detail}`)
          : fail(signer.detail);
      }
    }
  } catch (error) {
    results["tag-signed"] = requestFailed(error, `tag ${tag}`);
  }

  if (commit) {
    try {
      const compare = await get(`${repo}/compare/${commit}...${branch}`);
      results["tag-commit"] = ["identical", "ahead"].includes(compare?.status)
        ? pass(`${commit.slice(0, 12)} is on ${branch}`)
        : compare?.status === "behind" || compare?.status === "diverged"
          ? fail(`${commit.slice(0, 12)} isn't on ${branch} (${compare.status})`)
          : unknown("GitHub's compare gave no status");
    } catch (error) {
      results["tag-commit"] = requestFailed(error, `the compare with ${branch}`);
    }
  } else {
    results["tag-commit"] = fail("no tagged commit to look for");
  }

  // The release: published, immutable, made by release.yml for this tag.
  let release;
  try {
    release = await get(`${repo}/releases/tags/${tag}`);
    if (release?.tag_name !== tag) {
      results["release-immutable"] = fail("the release doesn't name the tag");
    } else if (release.draft !== false) {
      results["release-immutable"] = fail("the release is still a draft");
    } else if (release.immutable === true) {
      results["release-immutable"] = pass(`published, immutable${release.prerelease ? ", a prerelease" : ""}`);
    } else if (release.immutable === false) {
      results["release-immutable"] = fail("the release isn't immutable");
    } else {
      results["release-immutable"] = unknown("GitHub didn't say whether the release is immutable");
    }
  } catch (error) {
    results["release-immutable"] = requestFailed(error, `the release for ${tag}`);
  }

  if (commit) {
    try {
      const runs = await get(`${repo}/actions/workflows/release.yml/runs?event=push&head_sha=${commit}&per_page=20`);
      const ok = (runs?.workflow_runs ?? []).find(
        (run) => run.head_branch === tag && run.path === RELEASE_WORKFLOW && run.conclusion === "success"
      );
      results["release-workflow"] = ok
        ? pass(`run ${Number(ok.id) || "?"} of ${RELEASE_WORKFLOW} succeeded for ${tag}`)
        : fail(`no successful ${RELEASE_WORKFLOW} run for ${tag} at ${commit.slice(0, 12)}`);
    } catch (error) {
      results["release-workflow"] = requestFailed(error, "the release workflow's runs");
    }
  } else {
    results["release-workflow"] = fail("no tagged commit to look for");
  }

  // The assets against SHA256SUMS, downloaded and hashed here, and against GitHub's own digests.
  const downloaded = new Map();
  if (!release) {
    results.assets = results["release-immutable"].status === "fail" ? fail("no release") : unknown("no release read");
  } else {
    results.assets = await checkAssets(release.assets ?? [], { repo, download, downloaded });
  }

  const tarballName = [...downloaded.keys()].find((name) => name.endsWith(".tgz"));
  const sbomName = [...downloaded.keys()].find((name) => name.endsWith(".cdx.json"));
  const tarballBytes = tarballName && downloaded.get(tarballName);

  if (!tarballBytes) {
    results.sbom = results.assets.status === "unknown" ? unknown("no tarball read") : fail("no verified tarball");
  } else if (!sbomName) {
    results.sbom = unknown("the release has no SBOM asset (releases before 1.4.0 don't)");
  } else {
    try {
      const tarball = readTarball(tarballBytes);
      const lockFile = commit && (await readAt({ sha: commit, path: "package-lock.json", repository }));
      if (!lockFile) {
        results.sbom = commit ? fail("there is no package-lock.json at the tag") : fail("no tagged commit");
      } else {
        const check = checkSbom({
          sbom: JSON.parse(downloaded.get(sbomName).toString("utf8")),
          pkg: tarball.manifest,
          lock: JSON.parse(lockFile.text),
          tarball,
        });
        results.sbom = check.ok ? pass(check.detail) : fail(check.detail);
      }
    } catch (error) {
      results.sbom = error?.status
        ? requestFailed(error, "package-lock.json at the tag")
        : fail("the SBOM, tarball or lockfile can't be read");
    }
  }

  // Provenance: gh checks the Sigstore bundle, the workflow identity, the tag ref and the commit.
  for (const [id, predicateType, needsSbom] of [
    ["attestation", SLSA, false],
    ["sbom-attestation", CYCLONEDX, true],
  ]) {
    if (!tarballBytes || !commit) {
      results[id] =
        results.assets.status === "unknown" ? unknown("no tarball read") : fail("no verified tarball or commit");
      continue;
    }
    if (needsSbom && !sbomName) {
      results[id] = unknown("the release has no SBOM, so no SBOM attestation is expected");
      continue;
    }
    const scratch = mkdtempSync(join(tmpdir(), "ci-kit-verify-"));
    try {
      const file = join(scratch, tarballName);
      writeFileSync(file, tarballBytes);
      const verdict = attest({
        file,
        repository,
        workflow: RELEASE_WORKFLOW,
        sourceRef: `refs/tags/${tag}`,
        sourceDigest: commit,
        predicateType,
      });
      results[id] =
        verdict.status === "pass"
          ? pass(`gh attestation verify: ${RELEASE_WORKFLOW} at refs/tags/${tag}, commit ${commit.slice(0, 12)}`)
          : verdict.status === "fail"
            ? fail("gh attestation verify rejected it")
            : unknown(verdict.why ?? "gh couldn't verify it");
    } catch (error) {
      results[id] = unknown(`couldn't run gh attestation verify (${error?.message ? "refused" : "error"})`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  return {
    commit,
    results: VERIFY_CHECKS.map(([id, title]) => ({ id, title, ...results[id] })),
  };
}

async function checkAssets(assets, { repo, download, downloaded }) {
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const sumsAsset = byName.get("SHA256SUMS");
  if (!sumsAsset) return fail("the release has no SHA256SUMS");
  let sums;
  try {
    sums = (await download(`${repo}/releases/assets/${Number(sumsAsset.id)}`)).toString("utf8");
  } catch (error) {
    return requestFailed(error, "SHA256SUMS");
  }
  const lines = sums.split(/\r?\n/).filter((line) => line.trim() !== "");
  const listed = new Map();
  for (const line of lines) {
    const match = SHA256SUMS_LINE.exec(line.trim());
    if (!match) return fail("SHA256SUMS has a line that isn't `<sha256>  <name>`");
    listed.set(match[2], match[1]);
  }
  if ([...listed.keys()].filter((name) => name.endsWith(".tgz")).length !== 1) {
    return fail("SHA256SUMS doesn't list exactly one tarball");
  }
  if (sumsAsset.digest && sumsAsset.digest !== `sha256:${sha256(Buffer.from(sums))}`) {
    return fail("SHA256SUMS doesn't match GitHub's digest of it");
  }
  const problems = [];
  for (const [name, digest] of listed) {
    const asset = byName.get(name);
    if (!asset) {
      problems.push(`${safe(name)} is listed but not attached`);
      continue;
    }
    if (asset.digest && asset.digest !== `sha256:${digest}`) problems.push(`${safe(name)}: GitHub's digest differs`);
    try {
      const bytes = await download(`${repo}/releases/assets/${Number(asset.id)}`);
      if (sha256(bytes) !== digest) {
        problems.push(`${safe(name)}: the download doesn't match SHA256SUMS`);
      } else {
        downloaded.set(name, bytes);
      }
    } catch (error) {
      const result = requestFailed(error, safe(name));
      if (result.status === "unknown") return result;
      problems.push(result.detail);
    }
  }
  // Anything attached is listed, SHA256SUMS itself, or a Sigstore bundle (checked by gh).
  const unlisted = assets.filter(
    (asset) => asset.name !== "SHA256SUMS" && !listed.has(asset.name) && !asset.name.endsWith(".sigstore.json")
  );
  if (unlisted.length > 0) problems.push(`${unlisted.length} attached asset(s) SHA256SUMS doesn't list`);
  return problems.length === 0
    ? pass(`${listed.size} listed asset(s) downloaded and hashed: ${[...listed.keys()].map(safe).join(", ")}`)
    : fail(problems.join("; "));
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Compares two `X.Y.Z[-pre]` versions: negative, zero or positive. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = v.split("+")[0].split(/-(.*)/s);
    return { nums: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** The release tags (`vX.Y.Z`) and the commits they point at, from the tags API. */
async function releaseTags(get, repository) {
  const tags = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await get(`/repos/${repository}/tags?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("the tags API didn't return a list");
    for (const entry of batch) {
      if (isReleaseTag(entry?.name) && /^[0-9a-f]{40}$/.test(entry?.commit?.sha ?? "")) {
        tags.push({ name: entry.name, commit: entry.commit.sha });
      }
    }
    if (batch.length < 100) return tags;
  }
  throw new Error("more than 1000 tags");
}

export const UPGRADE_CHECKS = [
  ["to-release", "the new pin is the commit of a release tag"],
  ["from-release", "the old pin is the commit of a release tag"],
  ["ancestry", "the new pin descends from the old one"],
];

/**
 * Upgrade provenance: may a workflow move its pin from `from` to `to`? `to` must be the commit of
 * a release tag that `releaseVerify` passes (signed by an expected key, published, immutable,
 * assets matching SHA256SUMS, provenance from release.yml at that tag and commit), a newer
 * version than `from`'s, and a descendant of `from`.
 *
 * The expected signers come from `signers` (`--signers`), else from .github/release-signers at
 * the old pin: the release a consumer already trusts names who may sign the next one.
 */
export async function upgradeVerify({ repository, from, to, branch = "main", signers, signersPath, deps }) {
  const { get, readAt } = deps;
  const rows = {};
  let tags;
  try {
    tags = await releaseTags(get, repository);
  } catch (error) {
    const result = error?.status ? requestFailed(error, "the tags") : unknown("couldn't list the tags");
    return { results: [{ id: "to-release", title: UPGRADE_CHECKS[0][1], ...result }] };
  }
  const newest = (sha) =>
    tags.filter((tag) => tag.commit === sha).sort((a, b) => compareVersions(b.name.slice(1), a.name.slice(1)))[0];
  const toTag = newest(to);
  const fromTag = newest(from);
  rows["to-release"] = toTag
    ? pass(`${to.slice(0, 12)} is ${toTag.name}`)
    : fail(`${to.slice(0, 12)} isn't the commit of a release tag`);
  rows["from-release"] = fromTag
    ? { status: "note", detail: `${from.slice(0, 12)} is ${fromTag.name}` }
    : { status: "note", detail: `${from.slice(0, 12)} isn't the commit of a release tag` };

  try {
    const compare = await get(`/repos/${repository}/compare/${from}...${to}`);
    const status = compare?.status;
    rows.ancestry =
      status === "ahead"
        ? pass(`${to.slice(0, 12)} is ${Number(compare.ahead_by) || "some"} commit(s) ahead of ${from.slice(0, 12)}`)
        : status === "identical"
          ? fail("the two pins are the same commit")
          : status === "behind"
            ? fail("the new pin is older than the old one: a downgrade")
            : status === "diverged"
              ? fail("the new pin doesn't descend from the old one")
              : unknown("GitHub's compare gave no status");
  } catch (error) {
    rows.ancestry = requestFailed(error, "the compare of the two pins");
  }
  if (toTag && fromTag && compareVersions(toTag.name.slice(1), fromTag.name.slice(1)) <= 0) {
    rows.ancestry = fail(`${toTag.name} isn't newer than ${fromTag.name}`);
  }

  let expected = signers;
  if (expected === undefined) {
    try {
      const file = await readAt({ sha: from, path: signersPath, repository });
      expected = file ? parseSigners(file.text) : new Error(`the old pin has no ${signersPath}; pass --signers`);
    } catch (error) {
      expected = new Error(
        error?.status ? `${signersPath} at the old pin can't be read` : `${signersPath} at the old pin isn't valid`
      );
    }
  }

  const upgrade = UPGRADE_CHECKS.map(([id, title]) => ({ id, title, ...rows[id] }));
  if (!toTag) return { results: upgrade };
  const verified = await releaseVerify({
    repository,
    tag: toTag.name,
    branch,
    signers: expected,
    expectCommit: to,
    deps,
  });
  return { tag: toTag.name, results: [...upgrade, ...verified.results] };
}
