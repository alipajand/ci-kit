/**
 * `ci-kit verify-evidence <evidence.json> --repo <owner/name> --sha <sha>` (#26): checks saved run
 * evidence (`ci-kit.evidence/v1`, src/run-evidence.mjs) offline. `ci-kit verify <evidence.json>`
 * is the same command: `ci-kit verify` with options only is still the protected verifier
 * (src/verify.mjs), which a file argument never reaches.
 *
 * It reads one file and nothing else: no network, no git. It passes (exit 0) only when the bytes
 * are the canonical encoding of a `ci-kit.evidence/v1` document whose digest is its body's, whose
 * fields agree with each other, which names the repository and commit given (and the base,
 * event, workflow, workflow blob, config digest, run, attempt and pull request head, for each one
 * given), and whose verdict is pass. Anything else exits 1 with every problem found.
 *
 * What a pass means: the file is intact and consistent with what you checked it against. It
 * doesn't mean CI result wrote it: anyone can write a consistent document. To know who did, check
 * an attestation over the file (`gh attestation verify`, docs/TRUST_MODEL.md, "Run evidence").
 */

import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { verifyRunEvidence } from "./run-evidence.mjs";

/**
 * The most evidence the MCP server reads (src/mcp/tools.mjs): far more than any run's evidence.
 * The standalone CLI reads any file of any size, a pipe or standard input included, as it always
 * has (#136 review; the v1.9.0 audit kept pipes readable for the CLI).
 */
export const MAX_EVIDENCE_FILE = 16 * 1024 * 1024;

/**
 * The bytes of the evidence file at `path`. Unbounded (`max` Infinity, the CLI), it is read as 1.8.0
 * read it, so a pipe or `/dev/stdin` works. Bounded (the MCP server), it is opened without
 * blocking, so a named pipe can't hold the server forever, then read only when it is a regular
 * file, and at most `max` bytes. Throws an error with a `code` or a `why` otherwise (#136 review).
 */
function readEvidenceFile(path, max) {
  if (max === Infinity) return readFileSync(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Object.assign(new Error("not a regular file"), { why: "not a regular file" });
    if (stat.size > max) throw Object.assign(new Error("too large"), { code: "EFBIG" });
    const chunks = [];
    let total = 0;
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const read = readSync(fd, chunk, 0, Math.min(chunk.length, max + 1 - total), null);
      if (read === 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, read)));
      total += read;
      if (total > max) throw Object.assign(new Error("too large"), { code: "EFBIG" });
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export const VERIFY_EVIDENCE_USAGE = usageText(
  "ci-kit verify-evidence <evidence.json> --repo <owner/name> --sha <sha> [--repo-id <id>] [--base <sha>] " +
    "[--event <name>] [--workflow <path>] [--workflow-blob <sha>] [--config-digest <sha256:hex>] " +
    "[--run-id <id>] [--attempt <n>] [--head-sha <sha>] [--json]"
);

const VALUES = [
  "repo",
  "sha",
  "repo-id",
  "base",
  "event",
  "workflow",
  "workflow-blob",
  "config-digest",
  "run-id",
  "attempt",
  "head-sha",
];

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ID = /^[1-9][0-9]{0,15}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Each value option's shape: a malformed expectation is a usage error, never a silent mismatch. */
const SHAPES = {
  repo: REPOSITORY,
  sha: SHA,
  "repo-id": ID,
  base: SHA,
  event: /^[a-z_]{1,64}$/,
  workflow: /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/,
  "workflow-blob": SHA,
  "config-digest": DIGEST,
  "run-id": ID,
  attempt: ID,
  "head-sha": SHA,
};

/**
 * `ci-kit verify-evidence`. `maxBytes` bounds the file it reads: unbounded for the CLI, and
 * MAX_EVIDENCE_FILE when the MCP server runs it.
 */
export function runVerifyEvidence({
  argv = [],
  root: cwd = process.cwd(),
  out = STDIO.out,
  err = STDIO.err,
  maxBytes = Infinity,
} = {}) {
  const usage = (message) => {
    err(`ci-kit verify-evidence: ${printable(message)}`);
    err(VERIFY_EVIDENCE_USAGE);
    return EXIT.usage;
  };
  // The file is the one argument that isn't an option, and it comes first.
  const file = typeof argv[0] === "string" && !argv[0].startsWith("--") ? argv[0] : undefined;
  const { options, error } = parseArgs(file === undefined ? argv : argv.slice(1), {
    values: VALUES,
    flags: ["json"],
  });
  if (error) return usage(error);
  if (file === undefined) return usage("name the evidence file first");
  for (const required of ["repo", "sha"]) {
    if (options[required] === undefined) return usage(`--${required} is required`);
  }
  for (const [name, shape] of Object.entries(SHAPES)) {
    if (options[name] !== undefined && !shape.test(options[name])) {
      return usage(`--${name} doesn't look like ${name === "repo" ? "owner/name" : `a ${name}`}`);
    }
  }

  let bytes;
  try {
    bytes = readEvidenceFile(resolve(cwd, file), maxBytes);
  } catch (problem) {
    const message = `the evidence file can't be read (${problem.why ?? problem.code ?? "error"})`;
    report({ ok: false, problems: [{ check: "read", message }], document: null });
    return EXIT.environment;
  }
  const verdict = verifyRunEvidence(bytes, {
    repository: options.repo,
    sha: options.sha,
    repositoryId: options["repo-id"],
    base: options.base,
    event: options.event,
    workflow: options.workflow,
    workflowBlob: options["workflow-blob"],
    configDigest: options["config-digest"],
    runId: options["run-id"],
    attempt: options.attempt,
    headSha: options["head-sha"],
  });
  report(verdict);
  return verdict.ok ? EXIT.ok : EXIT.findings;

  function report({ ok, problems, document }) {
    // A summary only of a document that has the contract's shape: its fields are then known.
    const shaped = document && !problems.some((problem) => problem.check === "shape");
    const summary = shaped && {
      digest: document.digest,
      repository: document.repository.name,
      commit: document.commit,
      run: { id: document.run.id, attempt: document.run.attempt },
      verdict: document.verdict,
    };
    if (options.json) {
      out(jsonText({ version: contractOf("verify-evidence"), ok, evidence: summary || null, problems }));
      return;
    }
    for (const problem of problems) {
      out(printable(`FAIL ${problem.check}: ${problem.message}`));
    }
    if (ok) {
      out(
        printable(
          `ok: ${summary.repository} ${summary.commit} run ${summary.run.id} attempt ${summary.run.attempt}, ` +
            `verdict pass (${summary.digest}). Consistent, not authenticated: check an attestation for who wrote it.`
        )
      );
    }
  }
}
