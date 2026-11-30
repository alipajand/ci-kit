/**
 * A fake GitHub for the release commands' tests: one published release, v1.4.0 of o/r, as the
 * API answers for it, with every answer replaceable. Shared by test/release-verify.test.mjs and
 * test/upgrade.test.mjs.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// The signature of ci-kit's v1.3.1 tag (public), so the fake tag is "signed by" the owner's key.
export const SIGNATURE = readFileSync(join(import.meta.dirname, "fixtures", "release", "v1.3.1.sig"), "utf8");
export const OWNER = "63DFB662BD99D9B0D42497BFC64162BF1DC9041E";
export const OTHER = "0123456789ABCDEF0123456789ABCDEF01234567";
export const REPO = "o/r";
export const TAG = "v1.4.0";
export const TAG_OBJECT = "1".repeat(40);
export const COMMIT = "c".repeat(40);
export const OLD = "b".repeat(40);
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A one-file gzipped package tarball: package/package.json. */
export function tarball(manifest) {
  const body = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(512);
  header.write("package/package.json", 0);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("0", 156);
  header.write("ustar\0", 257);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return gzipSync(Buffer.concat([header, body, pad, Buffer.alloc(1024)]));
}

export const MANIFEST = { name: "r", version: "1.4.0", files: ["lib/"] };
export const LOCK = { lockfileVersion: 3, packages: { "": { name: "r", version: "1.4.0" } } };
export const SBOM = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  metadata: { component: { name: "r", version: "1.4.0" } },
  components: [],
};

/**
 * A published release as GitHub's API answers for it (the shapes of the real v1.3.1 answers),
 * with `over` replacing an answer by path: a value, or an Error with a `status`.
 */
// What gh attestation verify answers for a good attestation: the verified statement's predicate.
export const attested = (options) => ({
  status: "pass",
  predicates: [options.predicateType.includes("cyclonedx") ? SBOM : {}],
});

export function world({ over = {}, assets: assetOver = {}, sums, attest = attested, lock = LOCK, repo = REPO } = {}) {
  const files = {
    "r-1.4.0.tgz": tarball(MANIFEST),
    "r-1.4.0.cdx.json": Buffer.from(JSON.stringify(SBOM)),
    "r-1.4.0.tgz.sigstore.json": Buffer.from('{"provenance":1}'),
    "r-1.4.0.tgz.sbom.sigstore.json": Buffer.from('{"sbom":1}'),
    ...assetOver,
  };
  const listed = Object.entries(files).filter(([name]) => !name.endsWith(".sigstore.json"));
  const sumsText = sums ?? listed.map(([name, bytes]) => `${sha256(bytes)}  ${name}`).join("\n") + "\n";
  const all = { ...files, SHA256SUMS: Buffer.from(sumsText) };
  const ids = Object.keys(all);
  const release = {
    tag_name: TAG,
    draft: false,
    prerelease: false,
    immutable: true,
    assets: ids.map((name, index) => ({
      id: index + 1,
      name,
      digest: `sha256:${sha256(all[name])}`,
    })),
  };
  const answers = {
    [`/repos/${repo}/git/ref/tags/${TAG}`]: { ref: `refs/tags/${TAG}`, object: { type: "tag", sha: TAG_OBJECT } },
    [`/repos/${repo}/git/tags/${TAG_OBJECT}`]: {
      tag: TAG,
      object: { type: "commit", sha: COMMIT },
      verification: { verified: true, reason: "valid", signature: SIGNATURE },
    },
    [`/repos/${repo}/compare/${COMMIT}...main`]: { status: "identical" },
    [`/repos/${repo}/releases/tags/${TAG}`]: release,
    [`/repos/${repo}/actions/workflows/release.yml/runs?event=push&head_sha=${COMMIT}&per_page=20`]: {
      workflow_runs: [
        { id: 7, head_branch: "v1.3.9", path: ".github/workflows/release.yml", conclusion: "success" },
        { id: 8, head_branch: TAG, path: ".github/workflows/release.yml", conclusion: "success" },
      ],
    },
    [`/repos/${repo}/tags?per_page=100&page=1`]: [
      { name: TAG, commit: { sha: COMMIT } },
      { name: "v1.3.0", commit: { sha: OLD } },
      { name: "latest", commit: { sha: COMMIT } },
    ],
    [`/repos/${repo}/compare/${OLD}...${COMMIT}`]: { status: "ahead", ahead_by: 3 },
    ...over,
  };
  const calls = { get: [], download: [], attest: [], readAt: [] };
  const deps = {
    get: async (path) => {
      calls.get.push(path);
      const answer = answers[path];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw Object.assign(new Error("HTTP 404"), { status: 404 });
      return structuredClone(answer);
    },
    download: async (path) => {
      calls.download.push(path);
      const id = Number(path.split("/").at(-1));
      const answer = over[`asset:${ids[id - 1]}`];
      if (answer instanceof Error) throw answer;
      return answer ?? all[ids[id - 1]];
    },
    attest: (options) => {
      calls.attest.push(options);
      return attest(options);
    },
    readAt: async (request) => {
      calls.readAt.push(request);
      if (request.path === "package-lock.json") return lock === null ? null : { text: JSON.stringify(lock) };
      if (request.path === ".github/release-signers" && request.sha === OLD) return { text: `${OWNER}\n` };
      return null;
    },
  };
  return { deps, calls, release };
}

export const status = (status, detail = "x") => Object.assign(new Error(detail), { status });
