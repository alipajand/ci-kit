#!/usr/bin/env node
/**
 * ci-kit command line. The same commands the actions run, for local use and for workflows that
 * prefer a pinned checkout of ci-kit over `uses:`.
 *
 *   ci-kit lint   [--root <dir>] [--config <path>] [--json]
 *   ci-kit plan   [--root <dir>] [--config <path>] [--config-source workspace|base]
 *                                                           (reads the Actions environment)
 *   ci-kit result [--root <dir>] [--config <path>] [--config-source workspace|base] [--sha <sha>]
 *                 [--plan-evidence off|verify|recompute] [--plan-authenticity off|api]
 *                 [--bootstrap allow|require-inventory] [--run-evidence off|write] [--run-evidence-path <file>] [--json]
 *                                                           (NEEDS='${{ toJSON(needs) }}')
 *   ci-kit merge-conflict [--fail]                           (GITHUB_TOKEN, the event payload)
 *   ci-kit settings [--root <dir>] [--config <path>] [--repository <owner/name>] [--branch <name>]
 *                   [--check <name>] [--json]               (GITHUB_TOKEN; read-only)
 *   ci-kit release check [--root <dir>] [--tag vX.Y.Z] [--branch <name>] [--only <check,...>]
 *                        [--signers <file>] [--sbom <file>] [--tarball <file>] [--no-runtime-deps] [--json]
 *                                                           (dry run: local git and npm, no network)
 *   ci-kit release verify [--tag vX.Y.Z] [--repository <owner/name>] [--branch <name>] [--signers <file>] [--json]
 *   ci-kit release verify-upgrade --from <sha> --to <sha> [--repository <owner/name>] [--signers <file>] [--json]
 *                                                           (GITHUB_TOKEN optional, gh; read-only)
 *   ci-kit discover [--root <dir>] [--json]                 (static: reads files, runs nothing)
 *   ci-kit init [--root <dir>] [--force] [--dry-run] [--json]
 *   ci-kit generate [--root <dir>] [--config <path>] [--write] [--dry-run] [--json]
 *   ci-kit validate [--root <dir>] [--config <path>] [--json]
 *   ci-kit doctor [--root <dir>] [--config <path>] [--json]
 *   ci-kit explain --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>]
 *                  [--config <path>] [--json]
 *   ci-kit explain <path> [--ref <rev>] [--branch <name>] [--label <name>]... [--root <dir>]
 *                  [--config <path>] [--json]                (what owns one path, and what it selects)
 *   ci-kit diff --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>]
 *               [--config <path>] [--json]               (the plan with the base's config and the head's)
 *   ci-kit diagnose [--needs <file>] [--run-id <id> [--attempt <n>]] [--repository <owner/name>] [--event <name>]
 *                   [--branch <name>] [--draft|--ready] [[--label <name>]... | --no-labels] [--log <file>] [--root <dir>]
 *                   [--config <path>] [--json]     (GITHUB_TOKEN with --run-id; read-only)
 *   ci-kit migrate [--root <dir>] [--config <path>] [--to <version>] [--dry-run] [--json]
 *   ci-kit upgrade --to vX.Y.Z [--repository <owner/name>] [--branch <name>] [--signers <file>]
 *                  [--root <dir>] [--dry-run] [--json]   (GITHUB_TOKEN optional, gh; writes only
 *                                                         after the release verifies)
 *   ci-kit policy check [--repository <owner/name>] [--branch <name>] [--config <path>] [--check <name>]
 *                       [--policy <path>] [--policy-repository <owner/name> --policy-ref <sha>] [--json]
 *                                                       (GITHUB_TOKEN optional; read-only GET requests)
 *          (the convention commands, src/cli.mjs: strict arguments, a contract id on --json,
 *           exit 0 ok, 1 findings, 2 usage, 3 configuration, 4 environment or I/O)
 *   ci-kit verify-evidence <evidence.json> --repo <owner/name> --sha <sha> [--base <sha>] [--workflow <path>]
 *                          [--workflow-blob <sha>] [--config-digest <sha256:hex>] [--run-id <id>] [--attempt <n>] [--json]
 *                                     (offline: reads the file only; `ci-kit verify <evidence.json> ...` is the same)
 *   ci-kit agent authorize --action <capability> [--kind <kind>] [--repository <owner/name>]
 *                          [--base <rev> --head <rev>] [--path <path>]... [--branch <name>] [--pull-request <n>]
 *                          [--issue <n>] [--artifact <file>] [--config <path>] [--root <dir>] [--json]
 *                                     (GITHUB_TOKEN; read-only: decides, never writes; R15)
 *   ci-kit mcp [--root <dir>]
 *                                     (an MCP server on stdin and stdout: read-only tools, R17)
 *   ci-kit verify [--config <path>] [--run-id <id>] [--check-name <name>] [--app-id <id>]
 *                 [--approve-policy <pr> --head-sha <sha>] [--no-check]
 *                                     (GITHUB_REPOSITORY, GITHUB_TOKEN, a workflow_run event)
 */

import { resolve } from "node:path";
import { agentFailureDocument, runAgent } from "../src/agent/command.mjs";
import { governanceChecks } from "../src/agent/governance.mjs";
import {
  runDiscover,
  runLint,
  runMergeConflict,
  runPlan,
  runRelease,
  runResult,
  runSettings,
  runVerify,
} from "../src/commands.mjs";
import { DEFAULT_CONFIG_PATH, repositoryPath } from "../src/config.mjs";
import { EXIT, contractOf, jsonText, printable } from "../src/cli.mjs";
import { runDiff } from "../src/diff.mjs";
import { runDiagnose } from "../src/diagnose.mjs";
import { runDoctor } from "../src/doctor.mjs";
import { runExplain } from "../src/explain.mjs";
import { runGenerate } from "../src/generate.mjs";
import { errorText, escapeData, eventPayload } from "../src/github.mjs";
import { runInit } from "../src/init.mjs";
import { runMcp } from "../src/mcp/server.mjs";
import { runMigrate } from "../src/migrate.mjs";
import { runPolicy } from "../src/policy.mjs";
import { isReleaseTag } from "../src/release.mjs";
import { runUpgrade } from "../src/upgrade.mjs";
import { runValidate } from "../src/validate.mjs";
import { runVerifyEvidence } from "../src/verify-evidence.mjs";

const USAGE =
  "usage: ci-kit lint|plan|result|merge-conflict|settings|verify|verify-evidence|discover|init|generate|validate|doctor|explain|diff|diagnose|migrate|upgrade|policy|agent|mcp|release check|release verify|release verify-upgrade [--root <dir>] [--config <path>] " +
  "[--config-source workspace|base] [--plan-evidence off|verify|recompute] [--plan-authenticity off|api] " +
  "[--bootstrap allow|require-inventory] [--sha <sha>] [--fail] " +
  "[--repository <owner/name>] [--branch <name>] [--check <name>] [--run-id <id>] [--check-name <name>] [--app-id <id>] " +
  "[--approve-policy <pr> --head-sha <sha>] [--no-check] [--tag vX.Y.Z] [--only <check,...>] [--json]";

/** The value of `--name`: `fallback` when the option is absent, an error when it has no value. */
function arg(args, name, fallback = "") {
  const index = args.indexOf(`--${name}`);
  if (index === -1) {
    return fallback;
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`ci-kit: --${name} needs a value`);
  }
  return value;
}

/** The commands that follow src/cli.mjs's conventions. Each parses its own arguments. */
const CONVENTION_COMMANDS = {
  init: runInit,
  generate: runGenerate,
  validate: runValidate,
  doctor: runDoctor,
  explain: runExplain,
  diff: runDiff,
  diagnose: runDiagnose,
  migrate: runMigrate,
  upgrade: runUpgrade,
  // The CLI adds R15's agent governance checks; the policy action doesn't (no action reaches src/agent/).
  policy: (options) => runPolicy({ ...options, governance: governanceChecks }),
  "verify-evidence": runVerifyEvidence,
  agent: runAgent,
};

/** The config path a validate or migrate run names, for its failure document: the default when it's not plain. */
function configArgument(args) {
  const index = args.indexOf("--config");
  if (index === -1) return DEFAULT_CONFIG_PATH;
  try {
    return repositoryPath(args[index + 1]);
  } catch {
    return DEFAULT_CONFIG_PATH;
  }
}

/**
 * What a convention command's `--json` document holds, past `version` and `ok: false`, when it
 * stopped on an error it didn't expect: each schema's required properties, empty.
 */
const FAILURE_DOCUMENT = {
  init: (args, message) => ({ dryRun: args.includes("--dry-run"), files: [], error: message, notes: [] }),
  generate: (args, message) => ({
    dryRun: !args.includes("--write") || args.includes("--dry-run"),
    config: null,
    files: [],
    notes: [],
    error: message,
  }),
  validate: (args, message) => ({
    config: configArgument(args),
    declaredVersion: null,
    // Not "file": the config may have been read, and it isn't the config that failed.
    errors: [{ pointer: "", message, source: "internal" }],
    warnings: [],
  }),
  doctor: (_args, message) => ({ checks: [], error: message }),
  explain: (_args, message) => ({ error: message }),
  diff: (_args, message) => ({ error: message }),
  diagnose: (_args, message) => ({ error: message }),
  migrate: (args, message) => ({ config: configArgument(args), dryRun: args.includes("--dry-run"), error: message }),
  policy: (_args, message) => ({ checks: [], failed: 0, unknown: 0, error: message }),
  "verify-evidence": (_args, message) => ({ evidence: null, problems: [{ check: "read", message }] }),
  // `agent check`, `agent plan` and `agent findings import` print their own contracts, whose
  // versions replace this one: the spread puts the document's own `version` last.
  agent: (args, message) => agentFailureDocument(args, message),
  upgrade: (args, message) => ({
    dryRun: args.includes("--dry-run"),
    // upgrade checks --to before anything that can throw; the fallback only keeps the shape.
    tag: isReleaseTag(args[args.indexOf("--to") + 1]) ? args[args.indexOf("--to") + 1] : "v0.0.0",
    repository: null,
    commit: null,
    checks: [],
    files: [],
    other: [],
    notes: [],
    error: message,
  }),
};

/**
 * A convention command; an error it didn't expect is an environment or I/O error (exit 4). With
 * `--json` it still prints its document, so a reader always has one to parse.
 */
async function runConvention(command, args) {
  try {
    return await CONVENTION_COMMANDS[command]({ argv: args, root: process.cwd() });
  } catch (error) {
    const message = printable(error instanceof Error ? error.message : String(error));
    if (args.includes("--json")) {
      const document = { version: contractOf(command), ok: false, ...FAILURE_DOCUMENT[command](args, message) };
      process.stdout.write(`${jsonText(document)}\n`);
    }
    process.stderr.write(`ci-kit ${command}: ${message}\n`);
    return EXIT.environment;
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (Object.hasOwn(CONVENTION_COMMANDS, command)) {
    return runConvention(command, args);
  }
  if (command === "verify" && args.length > 0 && !args[0].startsWith("--")) {
    // `ci-kit verify <evidence.json> --repo <owner/name> --sha <sha>` (#26): a file argument is
    // saved run evidence. The protected verifier takes options only, so it never sees one.
    return runConvention("verify-evidence", args);
  }
  switch (command) {
    // Before the shared options below: the MCP server parses its own, strictly (src/cli.mjs).
    case "mcp":
      return runMcp({ argv: args, root: process.cwd() });
  }
  const root = resolve(arg(args, "root", process.cwd()));
  const configPath = arg(args, "config", DEFAULT_CONFIG_PATH);
  const configSource = arg(args, "config-source", "workspace");
  const token = process.env.GITHUB_TOKEN ?? "";
  switch (command) {
    case "lint":
      return runLint({ root, configPath, json: args.includes("--json") });
    case "plan":
      return runPlan({ root, configPath, configSource, token, payload: eventPayload() });
    case "result":
      return runResult({
        root,
        configPath,
        configSource,
        token,
        needsJson: process.env.NEEDS,
        sha: arg(args, "sha", process.env.PINNED_SHA ?? ""),
        planEvidence: arg(args, "plan-evidence", "off"),
        planAuthenticity: arg(args, "plan-authenticity", "off"),
        bootstrap: arg(args, "bootstrap", "allow"),
        runEvidence: arg(args, "run-evidence", "off"),
        runEvidencePath: arg(args, "run-evidence-path", ""),
        json: args.includes("--json"),
        payload: eventPayload(),
      });
    case "merge-conflict":
      return runMergeConflict({ token, fail: args.includes("--fail"), payload: eventPayload() });
    case "settings":
      return runSettings({
        root,
        configPath,
        repository: arg(args, "repository", process.env.GITHUB_REPOSITORY ?? ""),
        branch: arg(args, "branch", "main"),
        check: arg(args, "check", ""),
        token,
        json: args.includes("--json"),
      });
    case "release":
      return runRelease({ argv: args, root: process.cwd() });
    case "discover":
      return runDiscover({ root, json: args.includes("--json") });
    case "verify":
      return runVerify({
        configPath,
        token,
        payload: eventPayload(),
        runId: arg(args, "run-id", ""),
        checkName: arg(args, "check-name", "ci-kit verify"),
        appId: arg(args, "app-id", ""),
        approve: arg(args, "approve-policy", ""),
        headSha: arg(args, "head-sha", ""),
        check: !args.includes("--no-check"),
      });
    default:
      process.stderr.write(`${USAGE}\n`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    process.stdout.write(`::error::${escapeData(errorText(error instanceof Error ? error.message : String(error)))}\n`);
    process.exitCode = 1;
  }
);
