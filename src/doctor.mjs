/**
 * `ci-kit doctor`: a local, read-only health check of a repository's ci-kit setup (#21). Each
 * check passes, warns or fails; any failure exits 1. It reads files and runs `git rev-parse`, and
 * makes no network request: the repository settings GitHub holds are `ci-kit settings`' job.
 *
 * - environment: the Node.js version, and the root is a git repository with a commit.
 * - wiring: the config loads, its workflow exists, and `ci-kit lint` finds nothing.
 * - pins: every ci-kit action is pinned to one release, by its full commit SHA or an exact release
 *   tag of alipajand/ci-kit this ci-kit knows (a SHA only, with the config's `lint.requireSha`),
 *   and none to the all-zero placeholder.
 * - governance hints (warnings only): the config comes from the base (`config-source: base`),
 *   CODEOWNERS gives the config and the workflows an owner, and a protected verifier is wired.
 */

import { lstatSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { MAX_MANIFEST_BYTES, readCheckoutFile } from "./adapters/reader.mjs";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, loadConfig, repositoryPath } from "./config.mjs";
import { revParse } from "./github.mjs";
import { lintRepository, stepConfigSource } from "./lint.mjs";
import { ZERO_SHA, findPins, isCiKitRepository, releaseTagOf, workflowFiles } from "./pins.mjs";
import { CODEOWNERS_PATHS, ownersFor } from "./settings.mjs";

export const DOCTOR_USAGE = usageText("ci-kit doctor [--root <dir>] [--config <path>] [--json]");
export const DOCTOR_CHECKS = [
  "node",
  "git",
  "config",
  "workflow",
  "lint",
  "pins",
  "config-source",
  "codeowners",
  "verifier",
];
export const MIN_NODE = 22;

const pass = (detail) => ({ status: "pass", detail });
const warn = (detail) => ({ status: "warn", detail });
const fail = (detail) => ({ status: "fail", detail });
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The checks for `root`, in DOCTOR_CHECKS order: [{ id, status, detail }]. */
export function diagnose({ root, configPath = DEFAULT_CONFIG_PATH, nodeVersion = process.versions.node }) {
  const results = {};
  const major = Number(String(nodeVersion).split(".")[0]);
  results.node =
    major >= MIN_NODE
      ? pass(`Node.js ${nodeVersion}`)
      : fail(`Node.js ${printable(nodeVersion)}: the CLI needs ${MIN_NODE} or newer`);

  const head = revParse(root, "HEAD");
  results.git = head
    ? pass(`a git repository at ${head.slice(0, 12)}`)
    : fail("not a git repository with a commit: the plan compares commits with git");

  // Present by its own entry, not its target: a dangling link is there, and its read refuses it,
  // rather than reading as "no file" (#134 review).
  const present = (path) => {
    try {
      lstatSync(join(root, path));
      return true;
    } catch (error) {
      return error.code !== "ENOENT" && error.code !== "ENOTDIR";
    }
  };
  let config = null;
  if (!present(configPath)) {
    results.config = fail(`no ${configPath}: ci-kit init writes one`);
  } else {
    try {
      config = loadConfig(root, configPath);
      results.config = pass(`${configPath} loads`);
    } catch (error) {
      results.config = fail(printable(error.message));
    }
  }

  const workflows = workflowFiles(root);
  if (!config) {
    results.workflow = fail("no valid config to name the workflow");
  } else if (workflows.includes(config.workflow)) {
    results.workflow = pass(`${config.workflow} exists`);
  } else {
    results.workflow = fail(`${printable(config.workflow)}, the config's workflow, doesn't exist`);
  }

  const findings = lintRepository(root, configPath);
  results.lint =
    findings.length === 0
      ? pass(`no findings in ${plural(workflows.length, "workflow")}`)
      : fail(
          `${plural(findings.length, "finding")}: run ci-kit lint (${[...new Set(findings.map((f) => f.rule))].join(", ")})`
        );

  // Read as lint reads them (#106, P3): no symbolic link on the path, a regular file, capped.
  const unreadable = [];
  const texts = new Map();
  for (const path of workflows) {
    try {
      const text = readCheckoutFile(root, path, { maxBytes: MAX_MANIFEST_BYTES });
      if (text !== null) texts.set(path, text);
    } catch (error) {
      unreadable.push(`${path} (${error.message})`);
    }
  }
  const pins = [...texts].flatMap(([path, text]) => findPins(text, isCiKitRepository).map((pin) => ({ ...pin, path })));
  // An exact release tag ci-kit knows, of alipajand/ci-kit itself, is pinned as lint takes it,
  // unless the config asks for SHAs. It names the same release as its commit, when that is known.
  const requireSha = config?.lint.requireSha === true;
  const tagged = (pin) => (pin.sha === null && !requireSha ? releaseTagOf(pin.repository, pin.ref) : null);
  const unpinned = pins.filter((pin) => pin.sha === null && tagged(pin) === null);
  const zero = pins.filter((pin) => pin.sha === ZERO_SHA);
  const identity = (pin) => pin.sha ?? tagged(pin)?.sha ?? tagged(pin)?.tag;
  const commits = new Set(pins.filter((pin) => pin.sha !== ZERO_SHA).map(identity));
  const tags = pins.filter((pin) => tagged(pin) !== null);
  if (unreadable.length > 0) {
    results.pins = fail(`can't read ${printable(unreadable[0])}, so its ci-kit pins can't be checked`);
  } else if (pins.length === 0) {
    results.pins = warn("no workflow uses a ci-kit action");
  } else if (unpinned.length > 0) {
    const first = unpinned[0];
    results.pins = fail(
      `${plural(unpinned.length, "ci-kit action")} not pinned to a full commit SHA` +
        `${requireSha ? " (lint.requireSha)" : " or a ci-kit release tag this ci-kit knows"} (${first.path}:${first.line})`
    );
  } else if (zero.length > 0) {
    results.pins = fail(
      `${plural(zero.length, "ci-kit action")} pinned to the all-zero placeholder: ci-kit upgrade --to vX.Y.Z --signers <file>`
    );
  } else if (commits.size > 1) {
    results.pins = warn(`ci-kit actions pinned at ${commits.size} different releases: pin them all to one release`);
  } else if (tags.length > 0) {
    results.pins = pass(`${plural(pins.length, "ci-kit action")} pinned to release ${tagged(tags[0]).tag}`);
  } else {
    results.pins = pass(`${plural(pins.length, "ci-kit action")} pinned to ${[...commits][0].slice(0, 12)}`);
  }

  // The plan step's own input, read as lint reads it: text in a run block or a comment isn't it.
  const planned = config && texts.get(config.workflow);
  const source = planned ? stepConfigSource(planned, config.planJob, "plan") : null;
  results["config-source"] = !planned
    ? warn("no planned workflow to read")
    : source === null
      ? warn(`job ${printable(config.planJob)} has no ci-kit plan step to read config-source from`)
      : source.uncertain
        ? warn(
            source.why === "pin"
              ? "the plan step gives no config-source and its pin is no release ci-kit knows by its commit (a comment or a " +
                  "tag only claims one, and a local action may wrap any release), so its default isn't known (1.x " +
                  "reads the pull request's own config): set config-source: base (docs/guides/trusted-config.md)"
              : source.why === "step"
                ? "ci-kit can't read the plan step, so it can't tell which config it reads: write the step as plain block YAML"
                : "ci-kit can't read the plan step's config-source with certainty: write it as a plain `config-source: base`"
          )
        : source.source === "base"
          ? pass(
              source.verified
                ? "the plan step reads the config from the base"
                : "the plan step's config-source: base reads the config from the base on every release since 1.4.0; its " +
                    "pin is no release ci-kit knows by its commit, so that release isn't confirmed"
            )
          : warn(
              source.why === "old"
                ? "the plan step is pinned to a release before 1.4.0, which has no config-source input and reads the pull " +
                    "request's own config: move the pin to 1.4.0 or later (docs/guides/trusted-config.md)"
                : source.why === "pin"
                  ? "the plan step gives no config-source and is pinned to a 1.x release, which reads the pull request's own " +
                    "config: set config-source: base (docs/guides/trusted-config.md)"
                  : "the plan reads the pull request's own config: set config-source: base (docs/guides/trusted-config.md)"
            );

  const owners = CODEOWNERS_PATHS.find(present);
  if (!owners) {
    results.codeowners = warn(`no CODEOWNERS (${CODEOWNERS_PATHS.join(", ")}) to require review of the config`);
  } else {
    let text;
    try {
      text = readCheckoutFile(root, owners, { maxBytes: MAX_MANIFEST_BYTES }) ?? "";
    } catch (error) {
      text = null;
      results.codeowners = warn(`can't read ${owners} (${printable(error.message)})`);
    }
    if (text !== null) {
      const policy = [configPath, ...(config ? [config.workflow] : [])];
      const uncovered = policy.filter((path) => ownersFor(text, path).length === 0);
      results.codeowners =
        uncovered.length === 0
          ? pass(`${owners} gives ${policy.join(" and ")} an owner`)
          : warn(`${owners} gives no owner to ${uncovered.map(printable).join(", ")}`);
    }
  }

  const verifier = [...texts.values()].some((text) =>
    findPins(text, isCiKitRepository).some((pin) => pin.path === "/verify")
  );
  results.verifier = verifier
    ? pass("a workflow runs the protected verifier (ci-kit/verify)")
    : warn("no protected verifier: see docs/VERIFIER_SETUP.md");

  return DOCTOR_CHECKS.map((id) => ({ id, ...results[id] }));
}

const MARK = { pass: "ok  ", warn: "warn", fail: "FAIL" };

export function runDoctor({
  argv = [],
  root: cwd = process.cwd(),
  out = STDIO.out,
  err = STDIO.err,
  nodeVersion,
} = {}) {
  const { options, error } = parseArgs(argv, { values: ["root", "config"], flags: ["json"] });
  let configPath;
  if (!error) {
    try {
      configPath = repositoryPath(options.config ?? DEFAULT_CONFIG_PATH);
    } catch {
      configPath = undefined;
    }
  }
  if (error || configPath === undefined) {
    err(`ci-kit doctor: ${printable(error ?? "--config must be a plain path inside the repository")}`);
    err(DOCTOR_USAGE);
    return EXIT.usage;
  }
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  let isDirectory = false;
  try {
    isDirectory = statSync(root).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    if (options.json) {
      out(
        jsonText({ version: contractOf("doctor"), ok: false, checks: [], error: "the root isn't a readable directory" })
      );
    } else {
      err("ci-kit doctor: the root isn't a readable directory");
    }
    return EXIT.environment;
  }
  const checks = diagnose({ root, configPath, ...(nodeVersion ? { nodeVersion } : {}) });
  const ok = checks.every((check) => check.status !== "fail");
  if (options.json) {
    out(jsonText({ version: contractOf("doctor"), ok, checks }));
  } else {
    for (const check of checks) out(printable(`${MARK[check.status]} ${check.id}: ${check.detail}`));
    const failed = checks.filter((check) => check.status === "fail").length;
    const warned = checks.filter((check) => check.status === "warn").length;
    out(
      failed > 0
        ? `doctor: ${plural(failed, "check")} failed, ${warned} warning(s).`
        : `doctor: no check failed, ${warned} warning(s).`
    );
  }
  return ok ? EXIT.ok : EXIT.findings;
}
