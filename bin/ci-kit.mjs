#!/usr/bin/env node
/**
 * ci-kit command line. The same commands the actions run, for local use and for workflows that
 * prefer a pinned checkout of ci-kit over `uses:`.
 *
 *   ci-kit lint   [--root <dir>] [--config <path>]
 *   ci-kit plan   [--root <dir>] [--config <path>] [--config-source workspace|base]
 *                                                           (reads the Actions environment)
 *   ci-kit result [--root <dir>] [--config <path>] [--config-source workspace|base] [--sha <sha>]
 *                 [--plan-evidence off|verify|recompute] [--bootstrap allow|require-inventory]
 *                                                           (NEEDS='${{ toJSON(needs) }}')
 *   ci-kit merge-conflict [--fail]                           (GITHUB_TOKEN, the event payload)
 *   ci-kit settings [--root <dir>] [--config <path>] [--repository <owner/name>] [--branch <name>]
 *                   [--check <name>]                        (GITHUB_TOKEN; read-only)
 *   ci-kit discover [--root <dir>] [--json]                 (static: reads files, runs nothing)
 */

import { resolve } from "node:path";
import { runDiscover, runLint, runMergeConflict, runPlan, runResult, runSettings } from "../src/commands.mjs";
import { DEFAULT_CONFIG_PATH } from "../src/config.mjs";
import { eventPayload } from "../src/github.mjs";

const USAGE =
  "usage: ci-kit lint|plan|result|merge-conflict|settings|discover [--root <dir>] [--config <path>] " +
  "[--config-source workspace|base] [--plan-evidence off|verify|recompute] " +
  "[--bootstrap allow|require-inventory] [--sha <sha>] [--fail] " +
  "[--repository <owner/name>] [--branch <name>] [--check <name>] [--json]";

class UsageError extends Error {}

/** An option's value: the fallback when the option is absent, an error when its value is. */
function arg(args, name, fallback = "") {
  const index = args.indexOf(`--${name}`);
  if (index === -1) {
    return fallback;
  }
  if (index + 1 >= args.length) {
    throw new UsageError(`--${name} needs a value`);
  }
  return args[index + 1];
}

async function main(argv) {
  try {
    return await run(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`ci-kit: ${error.message}\n${USAGE}\n`);
      return 2;
    }
    throw error;
  }
}

async function run(argv) {
  const [command, ...args] = argv;
  const root = resolve(arg(args, "root", process.cwd()));
  const configPath = arg(args, "config", DEFAULT_CONFIG_PATH);
  const configSource = arg(args, "config-source", "workspace");
  const token = process.env.GITHUB_TOKEN ?? "";
  switch (command) {
    case "lint":
      return runLint({ root, configPath });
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
        bootstrap: arg(args, "bootstrap", "allow"),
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
      });
    case "discover":
      return runDiscover({ root, json: args.includes("--json") });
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
    process.stdout.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
);
