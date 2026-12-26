// Properties of run evidence's canonical form (#26, src/run-evidence.mjs): the same body gives the
// same bytes however its keys were inserted, sealed evidence parses back to itself, and no single
// byte of it can change without verify-evidence rejecting the file. fast-check prints a seed and
// the smallest failing input when a property breaks.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { parseRunEvidence, sealEvidence, verifyRunEvidence } from "../src/run-evidence.mjs";

const COMMIT = "1".repeat(40);

/** A JSON value with the contract's kinds of leaves: strings, safe integers, booleans, null. */
const leaf = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null), fc.string({ unit: "binary" }));
const { value } = fc.letrec((tie) => ({
  value: fc.oneof({ depthSize: "small" }, leaf, tie("array"), tie("object")),
  array: fc.array(tie("value"), { maxLength: 4 }),
  object: fc.dictionary(fc.string(), tie("value"), { maxKeys: 5 }),
}));

/** The same value with every object's keys inserted in another order. */
function shuffled(input, seed) {
  if (Array.isArray(input)) return input.map((item, index) => shuffled(item, seed + index));
  if (input === null || typeof input !== "object") return input;
  const keys = Object.keys(input);
  const order = keys
    .map((key, index) => [((index + 1) * 2654435761 + seed) % 4294967296, key])
    .sort((a, b) => a[0] - b[0]);
  return Object.fromEntries(order.map(([, key]) => [key, shuffled(input[key], seed + 1)]));
}

/** A valid passing evidence body with an arbitrary reason and job set. */
const evidenceBody = fc
  .record({
    reason: fc.string({ unit: "binary" }),
    jobs: fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/), { minLength: 1, maxLength: 6 }),
    id: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
    attempt: fc.integer({ min: 1, max: 99 }),
  })
  .map(({ reason, jobs, id, attempt }) => ({
    contract: "ci-kit.evidence/v1",
    ciKit: "1.7.0",
    producer: { action: "", ref: "" },
    repository: { name: "acme/repo", id: 42 },
    run: { id, attempt, job: "result" },
    event: "push",
    commit: COMMIT,
    base: { ref: "main", sha: "" },
    pullRequest: null,
    workflow: {
      path: ".github/workflows/ci.yml",
      ref: "acme/repo/.github/workflows/ci.yml@refs/heads/main",
      commit: COMMIT,
      blob: "2".repeat(40),
    },
    config: { source: "workspace", path: ".github/ci-kit.json", commit: "", digest: `sha256:${"3".repeat(64)}` },
    plan: {
      job: "changes",
      result: "success",
      mode: "full",
      reason,
      jobs: Object.fromEntries(jobs.map((job) => [job, true])),
      configDigest: `sha256:${"3".repeat(64)}`,
      evidenceDigest: `sha256:${"4".repeat(64)}`,
      usable: true,
      problems: [],
    },
    results: Object.fromEntries(["changes", ...jobs].map((job) => [job, "success"])),
    verdict: "pass",
  }));

describe("run evidence: canonical form (properties)", () => {
  it("seals one body to one text, whatever order its keys were inserted in", async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string(), value, { maxKeys: 8 }), fc.nat(), (body, seed) => {
        assert.equal(sealEvidence(shuffled(body, seed)).text, sealEvidence(body).text);
      })
    );
  });

  it("parses sealed evidence back to the same text, and verifies it", async () => {
    await fc.assert(
      fc.property(evidenceBody, (body) => {
        const { text } = sealEvidence(body);
        assert.equal(parseRunEvidence(Buffer.from(`${text}\n`)).text, text);
        const verdict = verifyRunEvidence(Buffer.from(`${text}\n`), { repository: "acme/repo", sha: COMMIT });
        assert.deepEqual(verdict.problems, []);
      }),
      { numRuns: 50 }
    );
  });

  it("rejects the file when any one byte changes", async () => {
    await fc.assert(
      fc.property(evidenceBody, fc.nat(), fc.integer({ min: 1, max: 255 }), (body, at, delta) => {
        const bytes = Buffer.from(`${sealEvidence(body).text}\n`);
        const index = at % bytes.length;
        bytes[index] = (bytes[index] + delta) % 256;
        const verdict = verifyRunEvidence(bytes, { repository: "acme/repo", sha: COMMIT });
        assert.equal(verdict.ok, false, `byte ${index}`);
      }),
      { numRuns: 200 }
    );
  });
});
