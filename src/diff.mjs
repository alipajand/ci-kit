/**
 * `ci-kit diff`: what the head's config changes about the plan (#21). It reads the config at the
 * base commit and at the head commit (from git, not the working tree) and plans the same change,
 * from `--head` into `--base` as a ready pull request, with each: the base's config is what
 * `config-source: base` plans the pull request with, the head's is what plans it with
 * `config-source: workspace` and what plans every change once it is merged. It reports where the
 * two configs differ, with their defaults filled in, and each job whose plan differs.
 *
 * A base without the config is the adoption pull request: with `config-source: base` the plan
 * runs every job then (bootstrap), and the base's plan here says so. A head without the config,
 * or a config that doesn't parse or validate on either side, is a configuration error (exit 3):
 * the plan fails on it in CI, so every job runs.
 *
 * Read-only and offline, as `explain` is: git reads the two commits, nothing is written.
 */

import { resolve } from "node:path";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, MAX_CONFIG_BYTES, parseConfig, repositoryPath } from "./config.mjs";
import { REVISION, changeGraph } from "./explain.mjs";
import { changedFilesBetween, isPlainBranch, readBlobAtCommit, revParse } from "./github.mjs";
import { planJobs } from "./plan.mjs";

export const DIFF_USAGE = usageText(
  "ci-kit diff --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]"
);

/** How a config value differs from the base's to the head's. */
export const CONFIG_CHANGES = ["added", "removed", "changed"];

/**
 * How a job's plan differs: `added` and `removed` (only one config has the job), `runs` (it is
 * skipped with the base's config and runs with the head's), `skipped` (the other way round), and
 * `same`.
 */
export const JOB_CHANGES = ["added", "removed", "runs", "skipped", "same"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A JSON pointer segment (RFC 6901). */
const segment = (key) => String(key).replaceAll("~", "~0").replaceAll("/", "~1");

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Where `head` differs from `base`, both configs with their defaults filled in (or a null `base`:
 * there is none): [{ pointer, change, base?, head? }], in the head's key order and then the
 * removed keys. Objects are compared key by key; any other value, a list included, as a whole.
 */
export function configChanges(base, head) {
  // Only the whole config can be missing; a null inside one is a value like any other.
  if (base === null || base === undefined) return [{ pointer: "", change: "added", head }];
  return valueChanges(base, head, "");
}

function valueChanges(base, head, pointer) {
  if (!isObject(base) || !isObject(head)) {
    return same(base, head) ? [] : [{ pointer, change: "changed", base, head }];
  }
  const changes = [];
  for (const [key, value] of Object.entries(head)) {
    const at = `${pointer}/${segment(key)}`;
    if (!Object.hasOwn(base, key)) changes.push({ pointer: at, change: "added", head: value });
    else changes.push(...valueChanges(base[key], value, at));
  }
  for (const [key, value] of Object.entries(base)) {
    if (!Object.hasOwn(head, key))
      changes.push({ pointer: `${pointer}/${segment(key)}`, change: "removed", base: value });
  }
  return changes;
}

/** Each job either plan names, the head's first: [{ id, base, head, change }] (null: no such job). */
export function jobChanges(basePlan, headPlan) {
  const ids = [...new Set([...Object.keys(headPlan.jobs), ...Object.keys(basePlan.jobs)])];
  return ids.map((id) => {
    const base = Object.hasOwn(basePlan.jobs, id) ? basePlan.jobs[id] : null;
    const head = Object.hasOwn(headPlan.jobs, id) ? headPlan.jobs[id] : null;
    const change =
      base === null ? "added" : head === null ? "removed" : base === head ? "same" : head ? "runs" : "skipped";
    return { id, base, head, change };
  });
}

const describeJob = ({ id, base, head, change }) =>
  change === "added"
    ? `job ${id}: added, ${head ? "runs" : "skipped"}`
    : change === "removed"
      ? `job ${id}: removed (ran: ${base ? "yes" : "no"})`
      : `job ${id}: ${base ? "runs" : "skipped"} → ${head ? "runs" : "skipped"}`;

export function runDiff({ argv = [], root: cwd = process.cwd(), out = STDIO.out, err = STDIO.err } = {}) {
  const { options, error } = parseArgs(argv, {
    values: ["root", "config", "base", "head", "branch"],
    lists: ["label"],
    flags: ["json"],
  });
  const usage = (message) => {
    err(`ci-kit diff: ${printable(message)}`);
    err(DIFF_USAGE);
    return EXIT.usage;
  };
  if (error) return usage(error);
  if (options.base === undefined) return usage("--base is required");
  const head = options.head ?? "HEAD";
  if (!REVISION.test(options.base) || !REVISION.test(head)) {
    return usage("--base and --head must be plain git revisions");
  }
  if (options.branch !== undefined && !isPlainBranch(options.branch)) {
    return usage("--branch isn't a plain branch name");
  }
  const labels = options.label ?? [];
  if (labels.some((label) => label.length > 50 || /[\u0000-\u001f\u007f]/.test(label))) {
    return usage("--label must be a label name of at most 50 printable characters");
  }
  let configPath;
  try {
    configPath = repositoryPath(options.config ?? DEFAULT_CONFIG_PATH);
  } catch {
    return usage("--config must be a plain path inside the repository");
  }
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const failWith = (code, message, configs) => {
    if (options.json) {
      out(
        jsonText({
          version: contractOf("diff"),
          ok: false,
          error: printable(message),
          ...(configs ? { configs } : {}),
        })
      );
    } else {
      err(`ci-kit diff: ${printable(message)}`);
    }
    return code;
  };

  const baseSha = revParse(root, options.base);
  const headSha = revParse(root, head);
  if (!baseSha || !headSha) {
    return failWith(EXIT.environment, `git can't resolve ${baseSha ? "--head" : "--base"} to a commit here`);
  }
  const texts = {};
  const configs = {};
  const statuses = {};
  for (const [side, sha] of [
    ["base", baseSha],
    ["head", headSha],
  ]) {
    try {
      texts[side] = readBlobAtCommit(root, sha, configPath);
    } catch (problem) {
      if (!problem?.notAFile) {
        return failWith(EXIT.environment, `git can't read ${configPath} at the two commits`);
      }
      // A link or a submodule at the config's path is that side's answer: the plan refuses it
      // as it refuses an invalid config, so it is reported the same way (#133 review).
      statuses[side] = { status: "invalid", error: printable(`the ${side}'s config isn't a regular file`) };
    }
  }
  for (const side of ["base", "head"]) {
    if (statuses[side]) {
      continue;
    }
    if (texts[side] === null) {
      statuses[side] = { status: "missing" };
      continue;
    }
    // The head's copy is the one every checkout read takes once it merges (config-source
    // workspace, lint), and they read at most MAX_CONFIG_BYTES: git reads more, so a larger head
    // config would plan here and fail there. The base's is read through git in CI, as here.
    if (side === "head" && Buffer.byteLength(texts.head, "utf8") > MAX_CONFIG_BYTES) {
      statuses.head = {
        status: "invalid",
        error: `the head's config is larger than ${MAX_CONFIG_BYTES} bytes, more than ci-kit reads from a checkout`,
      };
      continue;
    }
    try {
      configs[side] = parseConfig(texts[side], configPath);
      statuses[side] = { status: "valid" };
    } catch (problem) {
      statuses[side] = {
        status: "invalid",
        error: printable(`the ${side}'s config doesn't validate: ${problem.message}`),
      };
    }
  }
  if (statuses.head.status === "missing") {
    return failWith(EXIT.config, `the head has no ${configPath}: the plan fails there, so every job runs`, statuses);
  }
  const invalid = ["base", "head"].find((side) => statuses[side].status === "invalid");
  if (invalid) {
    return failWith(EXIT.config, `${statuses[invalid].error} (the plan fails on it, so every job runs)`, statuses);
  }

  const changedFiles = changedFilesBetween(root, baseSha, headSha, { threeDot: true });
  if (changedFiles === null) {
    return failWith(EXIT.environment, "git can't compare the two commits (no merge base in this clone?)");
  }
  const planWith = (config, untrusted = "") => {
    const { graph, unknown } = changeGraph(root, config, baseSha, headSha);
    const plan = planJobs(config, {
      event: "pull_request",
      baseRef: options.branch ?? "",
      draft: false,
      conflict: false,
      changedFiles,
      workspaces: graph,
      unknown,
      labels,
      untrusted,
    });
    return { mode: plan.mode, reason: plan.reason, jobs: plan.jobs };
  };
  let plans;
  try {
    plans = {
      // No config on the base: config-source base plans the adoption pull request with every job.
      base: configs.base
        ? planWith(configs.base)
        : planWith(configs.head, `no trusted config: ${configPath} isn't on the base yet`),
      head: planWith(configs.head),
    };
  } catch {
    return failWith(EXIT.environment, "git can't read the workspace or component manifests at the two commits");
  }
  const changes = configChanges(configs.base ?? null, configs.head);
  const jobs = jobChanges(plans.base, plans.head);
  const differs = plans.base.mode !== plans.head.mode || jobs.some((job) => job.change !== "same");
  const document = {
    version: contractOf("diff"),
    ok: true,
    base: baseSha,
    head: headSha,
    branch: options.branch ?? null,
    labels,
    config: configPath,
    configs: statuses,
    changedFiles,
    changes,
    plans,
    jobs,
    differs,
  };
  if (options.json) {
    out(jsonText(document));
    return EXIT.ok;
  }
  out(
    `diff: ${baseSha.slice(0, 12)} → ${headSha.slice(0, 12)}, ${changedFiles.length} changed file(s), ` +
      `into ${options.branch ? printable(options.branch) : "a branch outside fullBranches"}`
  );
  out(
    `config ${configPath}: ${statuses.base.status} on the base, ${statuses.head.status} on the head, ` +
      `${changes.length} change(s)`
  );
  for (const change of changes) out(`${change.change} ${printable(change.pointer || "/")}`);
  for (const side of ["base", "head"]) {
    out(`${side} config plans ${plans[side].mode}: ${printable(plans[side].reason)}`);
  }
  for (const job of jobs.filter((item) => item.change !== "same")) out(printable(describeJob(job)));
  out(differs ? "the head's config plans this change differently" : "the head's config plans this change the same");
  return EXIT.ok;
}
