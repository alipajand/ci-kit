/**
 * Run evidence, `ci-kit.evidence/v1` (#26, schema/ci-kit.evidence.v1.json): a portable record of
 * one CI result verdict, which the result action writes as a file and an output (`evidence:
 * write`) and `ci-kit verify-evidence` checks offline, later and elsewhere.
 *
 * It names the repository (name and numeric id), the run and attempt, the event, the commit and
 * its base, the workflow file (path, ref, commit and git blob id), the config the judge used
 * (where it came from and the SHA-256 digest of its bytes), the plan as the judge saw it (mode,
 * reason, jobs, the config digest the plan reported, whether the verdict went by it and if not
 * why), every job's result, the verdict, and the ci-kit version. Plan evidence (src/evidence.mjs)
 * records what the plan saw; run evidence records what the judge decided, and binds the two
 * through the config digest and the plan evidence's digest.
 *
 * Four properties, kept apart. Run evidence gives the first and none of the others:
 *
 * 1. **Evidence consistency** (this file, `verifyRunEvidence`). The document is in canonical form,
 *    its `digest` is the SHA-256 of its canonical body, its fields agree with each other (the
 *    plan's config digest is the judge's, a passing verdict has no failed job, the workflow path
 *    is the one its ref names, ...), and with whatever the reader checks it against: the
 *    repository, commit, base, workflow, config digest, run and attempt they expect. That catches
 *    a corrupted, truncated or hand-edited file, and evidence replayed from another repository,
 *    commit, run or attempt. It does not say who wrote the file: anyone can write a consistent
 *    document and compute its digest. The digest is a checksum over the body, not a signature.
 * 2. **API-based provenance** is `plan-authenticity: api` (src/authenticity.mjs): inside the run,
 *    the judge ties the *plan's* evidence to this run's plan step through the workflow file and
 *    the jobs API. Run evidence records the outcome (`plan.usable`, `plan.problems`); it carries
 *    no proof of it a later reader could check without the API.
 * 3. **Cryptographic authentication** comes only from outside ci-kit: an `actions/attest`
 *    (Sigstore) attestation over the evidence file, made in the run and checked with
 *    `gh attestation verify` (docs/TRUST_MODEL.md, "Run evidence"). ci-kit signs nothing.
 * 4. **Independent recomputation** is `plan-evidence: recompute` (the judge replans) and the
 *    protected verifier (src/verify.mjs), which recompute the plan from the base's policy. A
 *    reader of run evidence can't recompute anything from it: it holds the config's digest, not
 *    the config, and the job results as the judge received them.
 *
 * Canonical form: `canonicalJson` (src/evidence.mjs): object keys sorted by UTF-16 code unit at
 * every level, no insignificant whitespace, strings as `JSON.stringify` writes them, and numbers
 * only as safe integers (no fraction, exponent or `-0`). One verdict has one serialization: a
 * document that differs from the canonical form of its own parse (reordered or duplicate keys,
 * escaped characters that needn't be, `1.0`, whitespace) is rejected. The file is that text and
 * one line feed. There is no timestamp: identical inputs give identical bytes.
 */

import { createHash } from "node:crypto";
import { closeSync, constants, openSync, writeSync } from "node:fs";
import { CI_KIT_VERSION, canonicalJson, digestOf, parseEvidence } from "./evidence.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

export const EVIDENCE_CONTRACT = "ci-kit.evidence/v1";

export const EVIDENCE_SCHEMA = "ci-kit.evidence.v1.json";

/** The result action's `evidence` input: `off` (the 1.x default) writes nothing. */
export const RUN_EVIDENCE = ["off", "write"];

/** The default file name, under `RUNNER_TEMP` (else the root). */
export const EVIDENCE_FILE = "ci-kit-evidence.json";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ID = /^[1-9][0-9]{0,15}$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A positive safe integer from an environment string, or null. */
const integerOf = (text) => (ID.test(text ?? "") && Number.isSafeInteger(Number(text)) ? Number(text) : null);

/**
 * The git blob id of `text`'s UTF-8 bytes: SHA-1 for a repository with 40-character commit ids,
 * SHA-256 for one with 64 (`commit`'s length says which).
 */
export function gitBlobId(text, commit = "") {
  const bytes = Buffer.from(text, "utf8");
  return createHash(commit.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

/** The SHA-256 digest of the canonical body: every field but `digest`. */
export function bodyDigest(document) {
  const { digest: _ignored, ...body } = document;
  return digestOf(canonicalJson(body));
}

/** The canonical text of a document with its `digest` set, and that digest. */
export function sealEvidence(body) {
  const { digest: _ignored, ...rest } = body;
  const digest = digestOf(canonicalJson(rest));
  const text = canonicalJson({ ...rest, digest });
  return { text, digest, document: { ...rest, digest } };
}

/**
 * The config digest the plan reported, from its `evidence` output: `{ digest, evidenceDigest }`,
 * or `{ problem }` when there is none to read. The judge with `run-evidence: write` requires it to be
 * its own config's digest (`configBindingProblems`).
 */
export function planConfigDigest(outputs) {
  const parsed = parseEvidence(outputs?.evidence);
  if (parsed.problem) {
    return { problem: parsed.problem };
  }
  return { digest: parsed.evidence.config.digest, evidenceDigest: parsed.digest };
}

/**
 * Whether the plan used the config the judge used, by digest. A plan job that didn't succeed is
 * unusable anyway and isn't asked. Absent or unreadable plan evidence, or another digest, is a
 * problem: the plan is unusable and every planned job must have succeeded (fail closed).
 */
export function configBindingProblems(needs, config, source) {
  const planJob = needs?.[config.planJob];
  if (planJob?.result !== "success") {
    return [];
  }
  const found = planConfigDigest(planJob.outputs);
  if (found.problem) {
    return [`run-evidence: write needs the plan's config digest, from its evidence output (${found.problem})`];
  }
  if (found.digest !== source.digest) {
    return [`the plan used the config ${found.digest || "with no digest"}, the judge ${source.digest || "none"}`];
  }
  return [];
}

/**
 * The run's identity for the evidence, from the Actions environment, or `{ problem }` when a
 * value is missing or malformed: evidence that can't name its run isn't written, and the verdict
 * fails.
 */
export function runOf(env) {
  const repositoryId = integerOf(env.GITHUB_REPOSITORY_ID);
  const runId = integerOf(env.GITHUB_RUN_ID);
  const attempt = integerOf(env.GITHUB_RUN_ATTEMPT);
  const missing = [
    ["GITHUB_REPOSITORY", REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")],
    ["GITHUB_REPOSITORY_ID", repositoryId !== null],
    ["GITHUB_RUN_ID", runId !== null],
    ["GITHUB_RUN_ATTEMPT", attempt !== null],
    ["GITHUB_JOB", Boolean(env.GITHUB_JOB)],
    ["GITHUB_SHA", SHA.test(env.GITHUB_SHA ?? "")],
    ["GITHUB_WORKFLOW_SHA", SHA.test(env.GITHUB_WORKFLOW_SHA ?? "")],
  ]
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  if (missing.length > 0) {
    return { problem: `the run doesn't name ${missing.join(", ")}` };
  }
  return {
    repository: { name: env.GITHUB_REPOSITORY, id: repositoryId },
    run: { id: runId, attempt, job: env.GITHUB_JOB },
    commit: env.GITHUB_SHA,
  };
}

/** The base commit and branch of the run: the pull request's, the push's previous tip, the merge group's. */
export function baseOf(context, payload) {
  let sha = "";
  if (context.event === "pull_request") {
    sha = payload?.pull_request?.base?.sha ?? "";
  } else if (context.event === "push") {
    sha = context.before ?? "";
  } else if (context.event === "merge_group") {
    sha = context.mergeGroup?.baseSha ?? "";
  }
  const ref = context.event === "merge_group" ? (context.mergeGroup?.baseRef ?? "") : context.baseRef;
  // An all-zero `before` (a new branch) names no commit.
  return { ref: typeof ref === "string" ? ref : "", sha: SHA.test(sha) && !/^0+$/.test(sha) ? sha : "" };
}

/**
 * The evidence body for one verdict (everything but `digest`). Pure: the same inputs give the
 * same object, and `sealEvidence` the same bytes.
 *
 * @param {{ identity: { repository: object, run: object, commit: string }, context: object,
 *   payload: object, env: object, workflow: { path: string, ref: string, commit: string,
 *   blob: string }, source: { origin: string, path: string, sha: string, digest: string },
 *   config: object | null, needs: object, verdict: { ok: boolean, plan?: { usable: boolean,
 *   problems: string[] } } }} input
 */
export function buildRunEvidence({ identity, context, payload, env, workflow, source, config, needs, verdict }) {
  const pull =
    context.event === "pull_request"
      ? {
          number:
            Number.isSafeInteger(payload?.pull_request?.number) && payload.pull_request.number > 0
              ? payload.pull_request.number
              : null,
          head: typeof payload?.pull_request?.head?.sha === "string" ? payload.pull_request.head.sha : "",
        }
      : null;
  let plan = null;
  if (config) {
    const planJob = needs?.[config.planJob];
    const outputs = isObject(planJob?.outputs) ? planJob.outputs : {};
    const reported = planJob?.result === "success" ? planConfigDigest(outputs) : {};
    const text = (value) => (typeof value === "string" ? value : "");
    plan = {
      job: config.planJob,
      result: text(planJob?.result) || "missing",
      mode: text(outputs.mode),
      reason: text(outputs.reason),
      jobs: Object.fromEntries(
        Object.keys(config.jobs)
          .sort()
          .map((job) => [job, outputs[job] === "true" ? true : outputs[job] === "false" ? false : null])
      ),
      configDigest: reported.digest ?? "",
      evidenceDigest: reported.evidenceDigest ?? "",
      usable: verdict.plan?.usable === true,
      problems: verdict.plan?.problems ?? [],
    };
  }
  const results = Object.fromEntries(
    Object.keys(isObject(needs) ? needs : {})
      .sort()
      .map((job) => [job, typeof needs[job]?.result === "string" ? needs[job].result : "missing"])
  );
  return {
    contract: EVIDENCE_CONTRACT,
    ciKit: CI_KIT_VERSION,
    producer: { action: env.GITHUB_ACTION_REPOSITORY ?? "", ref: env.GITHUB_ACTION_REF ?? "" },
    repository: identity.repository,
    run: identity.run,
    event: context.event,
    commit: identity.commit,
    base: baseOf(context, payload),
    pullRequest: pull,
    workflow,
    config: {
      source: source.origin,
      path: source.path,
      commit: source.sha ?? "",
      digest: source.digest ?? "",
    },
    plan,
    results,
    verdict: verdict.ok ? "pass" : "fail",
  };
}

/**
 * Writes the evidence file: the canonical text and a line feed. Refuses a symbolic link at the
 * path (`O_NOFOLLOW` where the platform has it), so a planted link can't redirect the write.
 */
export function writeEvidenceFile(path, text) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, flags, 0o644);
  try {
    writeSync(fd, `${text}\n`);
  } finally {
    closeSync(fd);
  }
}

// --- Offline verification -------------------------------------------------------------------

/**
 * Parses an evidence file's bytes: `{ document, text }` or `{ problems }`. Each problem is
 * `{ check, message }`. The bytes must be UTF-8 without a byte order mark, and be the canonical
 * text, optionally followed by one line feed.
 */
export function parseRunEvidence(bytes) {
  const fail = (check, message) => ({ problems: [{ check, message }] });
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail("encoding", "the file isn't UTF-8");
  }
  if (text.startsWith("﻿")) {
    return fail("encoding", "the file starts with a byte order mark");
  }
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  let document;
  try {
    document = JSON.parse(body);
  } catch {
    return fail("encoding", "the file isn't one JSON document (truncated or malformed)");
  }
  if (!isObject(document)) {
    return fail("encoding", "the evidence isn't a JSON object");
  }
  if (document.contract !== EVIDENCE_CONTRACT) {
    return fail(
      "contract",
      `the contract is ${JSON.stringify(document.contract ?? null).slice(0, 60)}, not ${EVIDENCE_CONTRACT}`
    );
  }
  let canonical;
  try {
    canonical = canonicalJson(document);
  } catch {
    return fail("encoding", "the evidence can't be put in canonical form");
  }
  if (canonical !== body || hasNonInteger(document)) {
    return fail(
      "encoding",
      "the evidence isn't in canonical form (key order, duplicate keys, whitespace, string escapes or numbers)"
    );
  }
  return { document, text: body };
}

/** Whether a value holds a number that isn't a safe integer: the contract has no other. */
function hasNonInteger(value) {
  if (typeof value === "number") return !Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.some(hasNonInteger);
  if (isObject(value)) return Object.values(value).some(hasNonInteger);
  return false;
}

/** The problems with a parsed document's own content: digest, schema, and its fields' agreement. */
export function internalProblems(document) {
  const problems = [];
  const add = (check, message) => problems.push({ check, message });
  if (typeof document.digest !== "string" || !DIGEST.test(document.digest)) {
    add("digest", "the evidence has no sha256 digest");
  } else if (bodyDigest(document) !== document.digest) {
    add("digest", "the digest isn't the SHA-256 of the evidence's canonical body: a field was changed");
  }
  const schemaProblems = validate(document, loadSchema(EVIDENCE_SCHEMA));
  for (const problem of schemaProblems.slice(0, 10)) {
    add("shape", `${problem.pointer || "/"}: ${problem.message}`);
  }
  if (schemaProblems.length > 0) {
    return problems;
  }
  const { workflow, repository, plan, config, results } = document;
  if (!workflow.ref.startsWith(`${repository.name}/${workflow.path}@`)) {
    add("consistency", "the workflow's ref doesn't name its path in this repository");
  }
  if ((document.event === "pull_request") !== (document.pullRequest !== null)) {
    add("consistency", "a pull request is named on a run that isn't one, or missing on one that is");
  }
  if ((config.source === "bootstrap") !== (plan === null)) {
    add("consistency", "a bootstrap verdict has no plan, and every other verdict has one");
  }
  if (config.source === "bootstrap" ? config.digest !== "" : !DIGEST.test(config.digest)) {
    add("consistency", "the config digest doesn't fit its source");
  }
  if (config.source === "base" && config.commit === "") {
    add("consistency", "a config from the base names no base commit");
  }
  if (plan && plan.usable) {
    // The binding: a verdict that went by the plan did so with the plan's own config.
    if (plan.configDigest !== config.digest) {
      add("config", "the verdict went by a plan made from another config (its config digest isn't the judge's)");
    }
    if (plan.result !== "success" || plan.problems.length > 0) {
      add("consistency", "a usable plan has problems, or its job didn't succeed");
    }
    // Writing run evidence reads the plan's evidence: a usable plan had one, and so a digest.
    if (plan.evidenceDigest === "") {
      add("consistency", "a usable plan names no plan evidence digest");
    }
  }
  if (plan && plan.result !== (results[plan.job] ?? "missing")) {
    add("consistency", `the plan job's result is ${plan.result}, but its recorded result isn't`);
  }
  if (plan && !plan.usable && plan.problems.length === 0) {
    add("consistency", "an unusable plan names no problem");
  }
  if (document.verdict === "pass") {
    const jobs = Object.entries(results);
    if (jobs.length === 0) {
      add("verdict", "a passing verdict with no job results");
    }
    for (const [job, result] of jobs) {
      if (result !== "success" && result !== "skipped") {
        add("verdict", `a passing verdict with ${job}: ${result}`);
      }
    }
    if (plan) {
      for (const [job, run] of Object.entries(plan.jobs)) {
        // A usable plan's selected jobs, and with an unusable plan every planned job, had to succeed.
        if ((run === true || !plan.usable) && results[job] !== "success") {
          add("verdict", `a passing verdict with ${job}: ${results[job] ?? "missing"}, which had to succeed`);
        }
      }
    }
  }
  return problems;
}

/**
 * Where a parsed document differs from what the reader expects. `expected.repository` (required)
 * is compared without case, as GitHub names are; everything else exactly. An expectation left
 * empty isn't checked.
 *
 * @param {object} document
 * @param {{ repository: string, sha: string, repositoryId?: string, base?: string,
 *   event?: string, workflow?: string, workflowBlob?: string, configDigest?: string,
 *   runId?: string, attempt?: string, headSha?: string }} expected
 */
export function expectationProblems(document, expected) {
  const problems = [];
  const differ = (check, what, found, wanted) => {
    if (wanted !== undefined && wanted !== "" && String(found) !== wanted) {
      const shown = typeof found === "number" ? wanted : JSON.stringify(wanted);
      problems.push({ check, message: `${what} is ${JSON.stringify(found)}, not ${shown}` });
    }
  };
  const name = document.repository?.name ?? "";
  if (name.toLowerCase() !== (expected.repository ?? "").toLowerCase()) {
    problems.push({
      check: "repository",
      message: `the repository is ${JSON.stringify(name)}, not ${JSON.stringify(expected.repository)}`,
    });
  }
  differ("repository", "the repository id", document.repository?.id, expected.repositoryId);
  differ("commit", "the commit", document.commit, expected.sha ?? "");
  if (!expected.sha) {
    problems.push({ check: "commit", message: "no commit to check against (--sha)" });
  }
  differ("base", "the base commit", document.base?.sha, expected.base);
  differ("event", "the event", document.event, expected.event);
  differ("workflow", "the workflow path", document.workflow?.path, expected.workflow);
  differ("workflow", "the workflow blob", document.workflow?.blob, expected.workflowBlob);
  differ("config", "the config digest", document.config?.digest, expected.configDigest);
  differ("run", "the run id", document.run?.id, expected.runId);
  differ("run", "the run attempt", document.run?.attempt, expected.attempt);
  if (expected.headSha) {
    differ("pull-request", "the pull request head", document.pullRequest?.head ?? "", expected.headSha);
  }
  return problems;
}

/**
 * Checks evidence bytes offline: canonical form, contract, digest, schema, internal agreement,
 * the reader's expectations, and a passing verdict. Returns `{ ok, problems, document }`;
 * `document` is null when the bytes don't parse. Consistency only: it never authenticates the
 * writer (see the top of this file).
 */
export function verifyRunEvidence(bytes, expected) {
  const parsed = parseRunEvidence(bytes);
  if (parsed.problems) {
    return { ok: false, problems: parsed.problems, document: null };
  }
  const { document } = parsed;
  const problems = internalProblems(document);
  if (!problems.some((problem) => problem.check === "shape")) {
    problems.push(...expectationProblems(document, expected));
    if (document.verdict !== "pass" && !problems.some((problem) => problem.check === "verdict")) {
      problems.push({ check: "verdict", message: "the run's verdict is fail" });
    }
  }
  return { ok: problems.length === 0, problems, document };
}
