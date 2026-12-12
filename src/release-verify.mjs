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

// GitHub's reasons for `verified: false` that mean it couldn't check the signature, not that the
// signature is bad.
const UNAVAILABLE_REASONS = new Set(["gpgverify_unavailable", "gpgverify_error"]);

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
 * Release tags of this repository that point at a commit on `main` only through a merge's second
 * parent (a pull request's head) instead of a commit on its first-parent history. Each was accepted
 * as it is: a published, immutable release's tag can't move. Only these exact tag and commit pairs
 * pass; any other tag off the first-parent history fails (#110).
 */
export const ACCEPTED_TAG_DEVIATIONS = {
  "alipajand/ci-kit": {
    // The merge of the changelog correction (806915c) has it as its second parent.
    "v1.4.1": "8600f3076d8c06243cb2931a6568e89290848429",
    // The head of #109; the accepted commit was its merge, 09bf481, with the same tree (#34).
    "v1.7.0": "48957f268b1d96efa1ea31fa4c4a7ce92f9ff409",
  },
};

/** The most compare pages read to walk a branch's first parents back to a tag's commit. */
export const FIRST_PARENT_PAGES = 10;

/**
 * Whether `commit` is on `branch`'s first-parent history: a commit the branch itself pointed to,
 * not one it reached through a merge's second parent. GitHub's compare of `commit...branch` lists
 * the commits the branch has that `commit` doesn't, each with its parents; following first parents
 * from the branch's tip either reaches `commit` or leaves that list somewhere else. A list longer
 * than `FIRST_PARENT_PAGES` pages is not verified, never passed.
 */
async function tagCommitOn({ get, repo, repository, tag, commit, branch }) {
  const short = commit.slice(0, 12);
  const path = `${repo}/compare/${commit}...${branch}`;
  const compare = await get(path);
  if (compare?.status === "behind" || compare?.status === "diverged") {
    return fail(`${short} isn't on ${branch} (${compare.status})`);
  }
  if (compare?.status === "identical") return pass(`${short} is on ${branch}`);
  if (compare?.status !== "ahead") return unknown("GitHub's compare gave no status");

  const total = compare.total_commits;
  let commits = compare.commits;
  if (!Number.isSafeInteger(total) || total < 1 || !Array.isArray(commits)) {
    return unknown("GitHub's compare listed no commits to follow");
  }
  if (commits.length < total) {
    commits = [];
    for (let page = 1; commits.length < total; page++) {
      if (page > FIRST_PARENT_PAGES) {
        return unknown(
          `${branch} is more than ${FIRST_PARENT_PAGES * 100} commits past ${short}: its first parents weren't followed`
        );
      }
      const listed = (await get(`${path}?per_page=100&page=${page}`))?.commits;
      if (!Array.isArray(listed) || listed.length === 0)
        return unknown("GitHub's compare listed fewer commits than it counted");
      commits.push(...listed);
    }
  }

  const bySha = new Map();
  for (const entry of commits) {
    if (typeof entry?.sha === "string" && Array.isArray(entry.parents)) bySha.set(entry.sha, entry);
  }
  const parented = new Set([...bySha.values()].flatMap((entry) => entry.parents.map((parent) => parent?.sha)));
  const tips = [...bySha.keys()].filter((sha) => !parented.has(sha));
  if (bySha.size !== commits.length || tips.length !== 1) {
    return unknown("GitHub's compare didn't list one branch tip to follow");
  }
  let at = tips[0];
  for (let steps = 0; steps <= bySha.size; steps++) {
    const first = bySha.get(at)?.parents?.[0]?.sha;
    if (first === commit) return pass(`${short} is on ${branch}'s first-parent history`);
    if (!bySha.has(first)) break;
    at = first;
  }
  // Own properties only, so no repository or tag name reaches a prototype's.
  const deviations = Object.hasOwn(ACCEPTED_TAG_DEVIATIONS, String(repository).toLowerCase())
    ? ACCEPTED_TAG_DEVIATIONS[String(repository).toLowerCase()]
    : {};
  const accepted = branch === "main" && Object.hasOwn(deviations, tag) ? deviations[tag] : undefined;
  if (accepted === commit) {
    return pass(`${short} is on ${branch} only through a merge's second parent: an accepted deviation (#110)`);
  }
  return fail(
    `${short} is on ${branch} only through a merge's second parent (a pull request's head, say), not on its first-parent history`
  );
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
      } else if (verification.verified !== true && UNAVAILABLE_REASONS.has(verification.reason)) {
        results["tag-signed"] = unknown(`GitHub couldn't check the tag's signature (${verification.reason})`);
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

  // Without a commit, the checks that need one are unknown when the tag couldn't be read, and fail
  // when it was read and named no usable commit.
  const tagUnread = !commit && results["tag-signed"].status === "unknown";
  const noCommit = () => (tagUnread ? unknown("the tag couldn't be read") : fail("no tagged commit to look for"));

  if (commit) {
    try {
      results["tag-commit"] = await tagCommitOn({ get, repo, repository, tag, commit, branch });
    } catch (error) {
      results["tag-commit"] = requestFailed(error, `the compare with ${branch}`);
    }
  } else {
    results["tag-commit"] = noCommit();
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
        (run) =>
          run.head_branch === tag &&
          [RELEASE_WORKFLOW, `${RELEASE_WORKFLOW}@${tag}`, `${RELEASE_WORKFLOW}@refs/tags/${tag}`].includes(run.path) &&
          run.conclusion === "success"
      );
      results["release-workflow"] = ok
        ? pass(`run ${Number(ok.id) || "?"} of ${RELEASE_WORKFLOW} succeeded for ${tag}`)
        : fail(`no successful ${RELEASE_WORKFLOW} run for ${tag} at ${commit.slice(0, 12)}`);
    } catch (error) {
      results["release-workflow"] = requestFailed(error, "the release workflow's runs");
    }
  } else {
    results["release-workflow"] = noCommit();
  }

  // The assets against SHA256SUMS, downloaded and hashed here, and against GitHub's own digests.
  // What is attached is kept apart from what was downloaded and verified, and from what couldn't
  // be read: an attached file that didn't answer is never taken for one that isn't there.
  const downloaded = new Map();
  const unread = new Set();
  const attached = new Set((release?.assets ?? []).map((asset) => asset.name));
  if (!release) {
    results.assets = results["release-immutable"].status === "fail" ? fail("no release") : unknown("no release read");
  } else {
    results.assets = await checkAssets(release.assets ?? [], { repo, download, downloaded, unread });
  }
  /** An attached asset that wasn't verified: unknown when it couldn't be read, else a failure. */
  const unverified = (name) =>
    unread.has(name)
      ? unknown(`the attached ${safe(name)} couldn't be read`)
      : fail(`the attached ${safe(name)} didn't verify`);

  const tarballName = [...downloaded.keys()].find((name) => name.endsWith(".tgz"));
  const sbomName = [...attached].find((name) => name.endsWith(".cdx.json"));
  const tarballBytes = tarballName && downloaded.get(tarballName);
  // The attached SBOM, parsed before any other gate: one that downloaded and isn't JSON is a
  // confirmed failure of both SBOM checks, whatever else couldn't be read (the tarball, the
  // commit, the lockfile), and the SBOM attestation checks its predicate against a parsed one
  // whatever the lockfile check finds (#133 review).
  const sbomBytes = sbomName ? downloaded.get(sbomName) : undefined;
  let sbomDocument;
  let sbomBroken = false;
  if (sbomBytes) {
    try {
      sbomDocument = JSON.parse(sbomBytes.toString("utf8"));
    } catch {
      sbomBroken = true;
    }
  }

  if (sbomBroken) {
    results.sbom = fail("the attached SBOM isn't JSON");
  } else if (!tarballBytes) {
    results.sbom = results.assets.status === "unknown" ? unknown("no tarball read") : fail("no verified tarball");
  } else if (!sbomName) {
    results.sbom = unknown("the release has no SBOM asset (releases before 1.4.0 don't)");
  } else if (!downloaded.has(sbomName)) {
    results.sbom = unverified(sbomName);
  } else if (!commit) {
    results.sbom = noCommit();
  } else {
    let lockFile;
    try {
      lockFile = await readAt({ sha: commit, path: "package-lock.json", repository });
    } catch (error) {
      // A link or a submodule at the path is a confirmed failure; a 404 is a missing file;
      // anything else (no answer, a 5xx) leaves the check unknown.
      results.sbom = error?.notAFile
        ? fail("package-lock.json at the tag isn't a regular file")
        : requestFailed(error, "package-lock.json at the tag");
    }
    if (!results.sbom) {
      try {
        if (!lockFile) throw Object.assign(new Error("missing"), { missing: true });
        const tarball = readTarball(tarballBytes);
        const check = checkSbom({
          sbom: sbomDocument,
          pkg: tarball.manifest,
          lock: JSON.parse(lockFile.text),
          tarball,
        });
        results.sbom = check.ok ? pass(check.detail) : fail(check.detail);
      } catch (error) {
        results.sbom = error?.missing
          ? fail("there is no package-lock.json at the tag")
          : fail("the SBOM, tarball or lockfile can't be read");
      }
    }
  }

  // Provenance: gh checks the Sigstore bundle, the workflow identity, the tag ref and the commit.
  // When the release attaches a bundle, gh verifies that attached bundle, not GitHub's copy. The
  // SBOM attestation must also carry the attached SBOM as its predicate.
  for (const [id, predicateType, bundleSuffix] of [
    ["attestation", SLSA, ".sigstore.json"],
    ["sbom-attestation", CYCLONEDX, ".sbom.sigstore.json"],
  ]) {
    if (predicateType === CYCLONEDX && sbomBroken) {
      // Downloaded but not JSON: nothing for the predicate to match (#133 review).
      results[id] = fail("the attached SBOM isn't JSON");
      continue;
    }
    if (!tarballBytes) {
      results[id] = results.assets.status === "unknown" ? unknown("no tarball read") : fail("no verified tarball");
      continue;
    }
    if (!commit) {
      results[id] = noCommit();
      continue;
    }
    if (predicateType === CYCLONEDX && !sbomName) {
      results[id] = unknown("the release has no SBOM, so no SBOM attestation is expected");
      continue;
    }
    if (predicateType === CYCLONEDX && !downloaded.has(sbomName)) {
      results[id] = unverified(sbomName);
      continue;
    }
    const bundleName = `${tarballName}${bundleSuffix}`;
    const bundleBytes = downloaded.get(bundleName);
    // GitHub's copy stands in only when no bundle is attached, never for one that didn't verify.
    if (attached.has(bundleName) && !bundleBytes) {
      results[id] = unverified(bundleName);
      continue;
    }
    const scratch = mkdtempSync(join(tmpdir(), "ci-kit-verify-"));
    try {
      const file = join(scratch, tarballName);
      writeFileSync(file, tarballBytes);
      const bundle = bundleBytes && join(scratch, "bundle.sigstore.json");
      if (bundle) writeFileSync(bundle, bundleBytes);
      const verdict = attest({
        file,
        ...(bundle ? { bundle } : {}),
        repository,
        workflow: RELEASE_WORKFLOW,
        sourceRef: `refs/tags/${tag}`,
        sourceDigest: commit,
        predicateType,
      });
      const source = bundle ? `the attached ${safe(bundleName)}` : "GitHub's copy (no bundle attached)";
      const matches =
        predicateType !== CYCLONEDX ||
        (verdict.predicates ?? []).some((predicate) => canonical(predicate) === canonical(sbomDocument));
      results[id] =
        verdict.status === "pass" && matches
          ? pass(
              `gh attestation verify, ${source}: ${RELEASE_WORKFLOW} at refs/tags/${tag}, commit ${commit.slice(0, 12)}${predicateType === CYCLONEDX ? ", the attested SBOM is the attached one" : ""}`
            )
          : verdict.status === "pass"
            ? fail("the attested SBOM isn't the attached one")
            : verdict.status === "fail"
              ? fail(`gh attestation verify rejected ${source}`)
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

async function checkAssets(assets, { repo, download, downloaded, unread }) {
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
  const unavailable = [];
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
      if (result.status === "unknown") unread.add(name);
      (result.status === "unknown" ? unavailable : problems).push(result.detail);
    }
  }
  // Anything attached is listed, SHA256SUMS itself, or one of the tarball's two Sigstore bundles,
  // which SHA256SUMS can't list (they are made after it) and gh verifies as attached.
  const tarball = [...listed.keys()].find((name) => name.endsWith(".tgz"));
  const bundles = new Set([`${tarball}.sigstore.json`, `${tarball}.sbom.sigstore.json`]);
  const unlisted = assets.filter(
    (asset) => asset.name !== "SHA256SUMS" && !listed.has(asset.name) && !bundles.has(asset.name)
  );
  if (unlisted.length > 0) problems.push(`${unlisted.length} attached asset(s) SHA256SUMS doesn't list`);
  for (const asset of assets.filter((entry) => bundles.has(entry.name))) {
    try {
      const bytes = await download(`${repo}/releases/assets/${Number(asset.id)}`);
      if (asset.digest && asset.digest !== `sha256:${sha256(bytes)}`) {
        problems.push(`${safe(asset.name)}: GitHub's digest differs`);
      } else {
        downloaded.set(asset.name, bytes);
      }
    } catch (error) {
      const result = requestFailed(error, safe(asset.name));
      if (result.status === "unknown") unread.add(asset.name);
      (result.status === "unknown" ? unavailable : problems).push(result.detail);
    }
  }
  // A confirmed mismatch outweighs a download that didn't answer.
  if (problems.length > 0) return fail(problems.join("; "));
  if (unavailable.length > 0) return unknown(unavailable.join("; "));
  return pass(`${listed.size} listed asset(s) downloaded and hashed: ${[...listed.keys()].map(safe).join(", ")}`);
}

/** JSON with sorted keys, to compare two documents whatever their key order. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Compares two `X.Y.Z[-pre]` versions: negative, zero or positive. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = v.split("+")[0].split(/-(.*)/s);
    return { nums: core.split(".").map(BigInt), pre: pre ? pre.split(".") : [] };
  };
  // Exact, as BigInt: 9007199254740993 and 9007199254740992 are different numbers.
  const order = (p, q) => (p < q ? -1 : p > q ? 1 : 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return order(x.nums[i], y.nums[i]);
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) return order(BigInt(p), BigInt(q));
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
