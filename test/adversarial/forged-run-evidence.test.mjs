/**
 * Threat: someone hands over run evidence (`ci-kit.evidence/v1`) that doesn't describe a passing
 * CI result of the commit it is shown for: a field edited after the run (a failed job made
 * successful, the commit, config digest or workflow blob swapped), evidence replayed from another
 * run, attempt, commit or repository, or a file that is truncated, reordered or re-encoded so two
 * readers could parse it differently.
 * Defence: `ci-kit verify-evidence` (src/run-evidence.mjs) accepts only the canonical bytes of a
 * document whose digest is its body's SHA-256, whose fields agree (a passing verdict has no failed
 * job, a usable plan used the judge's config digest), that names the repository and commit asked
 * about, and every other expectation given (base, workflow, workflow blob, config digest, run,
 * attempt, pull request head).
 * Limitation: these are consistency checks. Someone who edits fields and recomputes the digest
 * writes a document that passes every check it agrees with: only an expectation the forger
 * didn't match catches it, and nothing in the file says who wrote it. Authenticity needs an
 * attestation over the file (`actions/attest`, checked with `gh attestation verify`), which
 * ci-kit doesn't make or check (docs/TRUST_MODEL.md, "Run evidence"). The tests marked as
 * limitations pin that.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalJson } from "../../src/evidence.mjs";
import { bodyDigest, buildRunEvidence, sealEvidence, verifyRunEvidence } from "../../src/run-evidence.mjs";

const COMMIT = "1".repeat(40);
const BASE = "2".repeat(40);
const HEAD = "3".repeat(40);
const BLOB = "4".repeat(40);
const CONFIG = `sha256:${"5".repeat(64)}`;
const PLAN_EVIDENCE = `sha256:${"6".repeat(64)}`;

/** An honest passing verdict on a pull request that ran test-api and skipped test-web. */
function honest() {
  return buildRunEvidence({
    identity: {
      repository: { name: "acme/repo", id: 42 },
      run: { id: 1001, attempt: 2, job: "result" },
      commit: COMMIT,
    },
    context: { event: "pull_request", baseRef: "main" },
    payload: { pull_request: { number: 7, base: { sha: BASE }, head: { sha: HEAD } } },
    env: { GITHUB_ACTION_REPOSITORY: "alipajand/ci-kit", GITHUB_ACTION_REF: "v1.7.0" },
    workflow: {
      path: ".github/workflows/ci.yml",
      ref: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
      commit: COMMIT,
      blob: BLOB,
    },
    source: { origin: "base", path: ".github/ci-kit.json", sha: BASE, digest: CONFIG },
    config: { planJob: "changes", jobs: { "test-api": {}, "test-web": {} } },
    needs: {
      changes: {
        result: "success",
        outputs: { mode: "impact", reason: "apps/api changed", "test-api": "true", "test-web": "false" },
      },
      "test-api": { result: "success" },
      "test-web": { result: "skipped" },
    },
    verdict: { ok: true, plan: { usable: true, problems: [] } },
  });
}

/** The honest body with the plan's reported digests filled in (no evidence output in `honest`). */
function body() {
  const b = honest();
  return { ...b, plan: { ...b.plan, configDigest: CONFIG, evidenceDigest: PLAN_EVIDENCE } };
}

const EXPECTED = { repository: "acme/repo", sha: COMMIT };
const check = (text, expected = EXPECTED) => verifyRunEvidence(Buffer.from(text), expected);
const checks = (text, expected) => check(text, expected).problems.map((problem) => problem.check);

/** Every leaf of a value, as [path, value]. */
function* leaves(value, path = []) {
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) yield* leaves(child, [...path, key]);
  } else {
    yield [path, value];
  }
}

const edited = (value) =>
  typeof value === "string"
    ? `${value}x`
    : typeof value === "number"
      ? value + 1
      : typeof value === "boolean"
        ? !value
        : 0;

function withLeaf(document, path, value) {
  const copy = structuredClone(document);
  let at = copy;
  for (const key of path.slice(0, -1)) at = at[key];
  at[path.at(-1)] = value;
  return copy;
}

describe("adversarial: forged run evidence", () => {
  const sealed = sealEvidence(body());

  it("accepts the honest evidence", () => {
    assert.deepEqual(check(sealed.text).problems, []);
    assert.deepEqual(check(`${sealed.text}\n`).problems, [], "with the file's line feed");
  });

  it("rejects every field edited without recomputing the digest", () => {
    for (const [path, value] of leaves(sealed.document)) {
      if (path[0] === "digest") continue;
      const forged = withLeaf(sealed.document, path, edited(value));
      // An edited contract id is another contract, rejected before its digest is read.
      assert.ok(checks(canonicalJson(forged)).includes(path[0] === "contract" ? "contract" : "digest"), path.join("."));
    }
    // A failed job turned into a success, the classic edit.
    const failing = sealEvidence({ ...body(), results: { ...body().results, "test-api": "failure" }, verdict: "fail" });
    const forged = {
      ...failing.document,
      results: { ...failing.document.results, "test-api": "success" },
      verdict: "pass",
    };
    assert.deepEqual(checks(canonicalJson(forged)), ["digest"]);
  });

  it("rejects a swapped commit, even with the digest recomputed", () => {
    const swapped = sealEvidence({ ...body(), commit: "9".repeat(40) });
    assert.deepEqual(checks(swapped.text), ["commit"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, sha: "9".repeat(40) }), ["commit"]);
  });

  it("rejects a swapped config digest: the verdict then went by a plan of another config", () => {
    const swapped = sealEvidence({ ...body(), config: { ...body().config, digest: `sha256:${"7".repeat(64)}` } });
    assert.deepEqual(checks(swapped.text), ["config"]);
    // Both digests swapped together agree with each other: only the reader's own digest catches it.
    const both = sealEvidence({
      ...body(),
      config: { ...body().config, digest: `sha256:${"7".repeat(64)}` },
      plan: { ...body().plan, configDigest: `sha256:${"7".repeat(64)}` },
    });
    assert.deepEqual(checks(both.text), [], "limitation: self-consistent");
    assert.deepEqual(checks(both.text, { ...EXPECTED, configDigest: CONFIG }), ["config"]);
  });

  it("rejects a swapped workflow blob or path against the reader's expectation", () => {
    const blob = sealEvidence({ ...body(), workflow: { ...body().workflow, blob: "8".repeat(40) } });
    assert.deepEqual(checks(blob.text), [], "limitation: self-consistent");
    assert.deepEqual(checks(blob.text, { ...EXPECTED, workflowBlob: BLOB }), ["workflow"]);
    const path = sealEvidence({ ...body(), workflow: { ...body().workflow, path: ".github/workflows/other.yml" } });
    assert.deepEqual(checks(path.text), ["consistency"], "the ref names ci.yml");
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, workflow: ".github/workflows/other.yml" }), ["workflow"]);
  });

  it("rejects a passing verdict its own results contradict, digest recomputed", () => {
    const failed = sealEvidence({ ...body(), results: { ...body().results, "test-api": "failure" } });
    assert.deepEqual(checks(failed.text), ["verdict", "verdict"]);
    const skipped = sealEvidence({ ...body(), results: { ...body().results, "test-api": "skipped" } });
    assert.deepEqual(checks(skipped.text), ["verdict"], "a selected job skipped");
    const unusable = sealEvidence({ ...body(), plan: { ...body().plan, usable: false, problems: ["x"] } });
    assert.deepEqual(checks(unusable.text), ["verdict"], "every job had to succeed, test-web was skipped");
    const silent = sealEvidence({ ...body(), plan: { ...body().plan, usable: false } });
    assert.ok(checks(silent.text).includes("consistency"), "an unusable plan names its problem");
    const empty = sealEvidence({ ...body(), plan: { ...body().plan, problems: ["x"] } });
    assert.ok(checks(empty.text).includes("consistency"), "a usable plan has no problem");
    const undigested = sealEvidence({ ...body(), plan: { ...body().plan, evidenceDigest: "" } });
    assert.deepEqual(checks(undigested.text), ["consistency"], "a usable plan read the plan's evidence");
    const contradicted = sealEvidence({ ...body(), results: { ...body().results, changes: "skipped" } });
    assert.deepEqual(checks(contradicted.text), ["consistency"], "the plan job's result twice, differently");
    const unrecorded = sealEvidence({ ...body(), results: { "test-api": "success", "test-web": "skipped" } });
    assert.deepEqual(checks(unrecorded.text), ["consistency"], "the plan job's result missing from the results");
    const pushed = sealEvidence({ ...body(), event: "push" });
    assert.deepEqual(checks(pushed.text), ["consistency"], "a pull request on a push run");
    const bootstrap = sealEvidence({ ...body(), config: { ...body().config, source: "bootstrap" } });
    assert.deepEqual(checks(bootstrap.text), ["consistency", "consistency"]);
    const nobase = sealEvidence({ ...body(), config: { ...body().config, commit: "" } });
    assert.deepEqual(checks(nobase.text), ["consistency"]);
    const none = sealEvidence({ ...body(), results: {}, plan: { ...body().plan, jobs: {} } });
    assert.deepEqual(checks(none.text), ["consistency", "verdict"], "no results, the plan job's included");
  });

  it("rejects replay from another repository, commit, run, attempt or pull request", () => {
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, repository: "acme/other" }), ["repository"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, repository: "ACME/REPO" }), [], "GitHub names ignore case");
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, repositoryId: "43" }), ["repository"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, sha: BASE }), ["commit"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, base: COMMIT }), ["base"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, event: "push" }), ["event"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, runId: "1002" }), ["run"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, attempt: "1" }), ["run"]);
    assert.deepEqual(checks(sealed.text, { ...EXPECTED, headSha: BASE }), ["pull-request"]);
    assert.deepEqual(checks(sealed.text, { repository: "acme/repo", sha: "" }), ["commit"]);
    // Limitation: evidence from another run of the same commit is good evidence for that commit,
    // unless the reader names the run (--run-id, --attempt).
    const rerun = sealEvidence({ ...body(), run: { id: 2002, attempt: 1, job: "result" } });
    assert.deepEqual(checks(rerun.text), []);
    assert.deepEqual(checks(rerun.text, { ...EXPECTED, runId: "1001", attempt: "2" }), ["run", "run"]);
  });

  it("rejects a truncated, reordered, duplicated or re-encoded file", () => {
    const text = sealed.text;
    for (const cut of [1, 10, text.length / 2, text.length - 1]) {
      assert.deepEqual(checks(text.slice(0, Math.floor(cut))), ["encoding"], `cut at ${cut}`);
    }
    assert.deepEqual(checks(""), ["encoding"]);
    const parsed = JSON.parse(text);
    const reordered = JSON.stringify({ digest: parsed.digest, ...parsed });
    assert.notEqual(reordered, text);
    assert.deepEqual(checks(reordered), ["encoding"], "keys out of order");
    assert.deepEqual(checks(JSON.stringify(parsed, null, 2)), ["encoding"], "whitespace");
    assert.deepEqual(checks(`{"verdict":"fail",${text.slice(1)}`), ["encoding"], "a duplicate key");
    assert.deepEqual(checks(text.replace('"verdict":"pass"', '"verdict":"p\\u0061ss"')), ["encoding"], "an escape");
    assert.deepEqual(checks(text.replace('"attempt":2', '"attempt":2.0')), ["encoding"], "2.0");
    assert.deepEqual(checks(text.replace('"attempt":2', '"attempt":2e0')), ["encoding"], "2e0");
    const fraction = sealEvidence({ ...body(), run: { ...body().run, attempt: 2.5 } });
    assert.deepEqual(checks(fraction.text), ["encoding"], "only safe integers");
    assert.deepEqual(checks(`${text}\r\n`), ["encoding"], "CRLF");
    assert.deepEqual(checks(`${text}\n\n`), ["encoding"], "two line feeds");
    assert.deepEqual(checks(`﻿${text}`), ["encoding"], "a byte order mark");
    assert.deepEqual(
      verifyRunEvidence(Buffer.from([0x7b, 0xff, 0x7d]), EXPECTED).problems.map((p) => p.check),
      ["encoding"],
      "not UTF-8"
    );
    assert.deepEqual(checks("[1]"), ["encoding"], "not an object");
  });

  it("rejects an unknown contract version, a missing digest, and a field the contract doesn't have", () => {
    for (const contract of ["ci-kit.evidence/v2", "ci-kit.evidence/v0", "", 1]) {
      const other = sealEvidence({ ...body(), contract });
      assert.deepEqual(checks(other.text), ["contract"], String(contract));
    }
    const { contract: _contract, ...uncontracted } = body();
    assert.deepEqual(checks(sealEvidence(uncontracted).text), ["contract"], "no contract");
    const { digest: _digest, ...nodigest } = sealed.document;
    assert.deepEqual(checks(canonicalJson(nodigest)), ["digest", "shape"]);
    const extra = sealEvidence({ ...body(), signature: "trust me" });
    assert.ok(checks(extra.text).includes("shape"), "a closed contract");
    assert.equal(bodyDigest(extra.document), extra.digest);
  });
});
