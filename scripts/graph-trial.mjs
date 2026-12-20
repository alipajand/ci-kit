#!/usr/bin/env node
/**
 * The real-API trial of the component-graph reconstruction (#26; its record is docs/evidence/graph-trial/README.md).
 * Not part of the package, and not run by CI: it needs a token and the network.
 *
 * For each case (a repository, a base and a head commit, and a `components` selection) it builds
 * the same pull request graph twice from the same commits and compares them:
 *
 * - the planner's: the base read through git (`readComponentsAtCommit`), the head from a checkout
 *   (`readComponentsInCheckout`), merged by `mergeComponentGraphs`, exactly as `ci-kit plan` does
 *   (src/commands.mjs). The checkout is the head's tree as git checks it out (`read-tree` into a
 *   scratch index, then `checkout-index`), never `git archive`, whose `export-ignore` and
 *   `export-subst` attributes would drop or rewrite files a checkout has; with an empty directory
 *   for each submodule, as actions/checkout leaves one;
 * - the verifier's: `componentGraphs` (src/verify-graph.mjs) through `verifierApi` against the
 *   real GitHub git database API, metered by `meteredApi` (src/github.mjs), the script's only
 *   network access.
 *
 * Then it plans both with `planJobs` for the files `git diff` lists between the two commits, with
 * one job per component the planner found and a catch-all job, and records the repository, the
 * commits, the config, each graph's digest, the selected jobs, the parity and what the API reads
 * cost.
 *
 * It never runs the repositories' code: it reads git objects from a bare repository the caller
 * fetched (`--repos`, one `<owner>__<name>.git` each; docs/evidence/graph-trial/README.md), and
 * the adapters read manifests as text. Nothing it reads is executed, and no hook or filter of the
 * repository is configured.
 *
 *   GITHUB_TOKEN=… node scripts/graph-trial.mjs --cases <cases.json> --repos <dir> --out <results.json>
 *     [--only <id,…>] [--burst <id> --concurrency <n>] [--faults <id>]
 *
 * `--faults <id>` runs one case's reconstruction against the real API under the verification's
 * limits, each time with one thing made to fail: a graph budget smaller than the case needs, a
 * deadline shorter than its reads, and a transient network failure injected into one request
 * (once, then twice in a row). It records what each attempt cost and whether the reconstruction
 * stopped, cancelled what was in flight and counted the retry, without changing any limit's code.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeComponentGraphs, readComponentsAtCommit, readComponentsInCheckout } from "../src/adapters/index.mjs";
import { parseConfig } from "../src/config.mjs";
import { GIT, changedFilesBetween, meteredApi, verifierApi } from "../src/github.mjs";
import { planJobs } from "../src/plan.mjs";
import { GRAPH_LIMITS, componentGraphs } from "../src/verify-graph.mjs";

const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The most jobs a trial config names: one per component, the first this many by name. */
const MAX_JOBS = 60;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) {
      throw new Error(`unexpected argument ${argv[i]}`);
    }
    out[argv[i].slice(2)] = argv[i + 1];
  }
  return out;
}

const git = (root, ...rest) =>
  execFileSync("git", [...GIT, "-c", "core.hooksPath=/dev/null", ...rest], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

const digest = (value) => `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

/**
 * The head as actions/checkout leaves it: the tree's files and links, with an empty directory per
 * submodule. Written by `checkout-index` from a scratch index of the commit's tree, as a checkout
 * writes them; `git archive` would apply `export-ignore` and `export-subst`, which a checkout
 * doesn't. Exported for the regression test (test/graph-trial.test.mjs).
 */
export function checkout(root, sha) {
  if (!SHA.test(sha ?? "")) {
    throw new Error("checkout needs a full commit SHA");
  }
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-trial-"));
  const scratch = mkdtempSync(join(tmpdir(), "ci-kit-trial-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };
    const run = (...rest) => {
      const done = spawnSync("git", [...GIT, "-c", "core.hooksPath=/dev/null", ...rest], {
        cwd: root,
        env,
        maxBuffer: 256 * 1024 * 1024,
      });
      if (done.status !== 0) {
        throw new Error(`git ${rest[0]} failed for ${sha}: ${done.stderr}`);
      }
    };
    run("read-tree", sha);
    // The committed bytes, as a Linux runner's checkout writes them: no line-ending conversion
    // from the machine's own git config (core.autocrlf is on by default on Windows).
    run("-c", "core.autocrlf=false", "-c", "core.eol=lf", `--work-tree=${dir}`, "checkout-index", "--all", "--force");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  for (const line of git(root, "ls-tree", "-r", "-z", sha).split("\0").filter(Boolean)) {
    const [meta, path] = line.split("\t");
    if (meta.startsWith("160000 ")) {
      mkdirSync(join(dir, path), { recursive: true });
    }
  }
  return dir;
}

/** The planner's graph for the pull request base..head, as `ci-kit plan` reads it. */
function plannerGraph(root, base, head, selection) {
  const dir = checkout(root, head);
  try {
    return mergeComponentGraphs(
      readComponentsAtCommit(root, base, selection),
      readComponentsInCheckout(dir, selection)
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A trial config: the case's components, one job per component the planner found, and a catch-all. */
function trialConfig(trial, graph) {
  const names = [...new Set(graph.components.map((component) => component.name))].sort().slice(0, MAX_JOBS);
  const jobs = {};
  names.forEach((name, i) => {
    jobs[`c${String(i + 1).padStart(3, "0")}`] = { workspaces: [name] };
  });
  // Every other file maps to one catch-all job, as in most real configs, so a root file doesn't
  // make the plan full and the component jobs are selected by impact.
  jobs.rest = { paths: ["**"] };
  const raw = {
    workflow: ".github/workflows/ci.yml",
    // A pull request into main plans by its changes, not in full.
    fullBranches: [],
    components: trial.components,
    ...(trial.crossEcosystemEdges ? { crossEcosystemEdges: true } : {}),
    jobs,
  };
  return { raw, config: parseConfig(JSON.stringify(raw), "the trial config") };
}

const plan = (config, graph, changedFiles, untrusted = "") =>
  planJobs(config, {
    event: "pull_request",
    baseRef: "main",
    draft: false,
    conflict: false,
    changedFiles,
    workspaces: graph.components,
    unknown: graph.unknown,
    labels: [],
    untrusted,
  });

const selected = (planned) =>
  Object.entries(planned.jobs)
    .filter(([, runs]) => runs)
    .map(([job]) => job)
    .sort();

function percentile(values, p) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * How much of the rate limit the requests used, by GitHub's own count: within each reset window,
 * the highest "used" less the lowest, plus one. Other traffic on the same token in that window
 * counts too, so this is at most the cost, and equal to it on a quiet token.
 */
function consumed(records) {
  const windows = new Map();
  for (const record of records) {
    if (record.used === null) {
      continue;
    }
    const seen = windows.get(record.reset) ?? [];
    seen.push(record.used);
    windows.set(record.reset, seen);
  }
  if (windows.size === 0) {
    return null;
  }
  return [...windows.values()].reduce((sum, used) => sum + Math.max(...used) - Math.min(...used) + 1, 0);
}

/** What the metered requests cost. */
function cost(records, wallMs, stats) {
  const remaining = records.map((record) => record.remaining).filter((value) => value !== null);
  const ms = records.map((record) => record.ms);
  const statuses = {};
  for (const record of records) {
    statuses[record.status] = (statuses[record.status] ?? 0) + 1;
  }
  const kinds = {};
  for (const record of records) {
    const kind = /\/git\/(trees|blobs)\//.exec(record.path)?.[1] ?? "other";
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  return {
    requests: records.length,
    byKind: kinds,
    statuses,
    bytes: records.reduce((sum, record) => sum + record.bytes, 0),
    largestResponse: Math.max(0, ...records.map((record) => record.bytes)),
    latencyMs: {
      p50: percentile(ms, 50),
      p95: percentile(ms, 95),
      max: Math.max(0, ...ms),
      sum: ms.reduce((a, b) => a + b, 0),
    },
    wallMs,
    cache: stats
      ? {
          hits: stats.cached,
          withoutCache: stats.requests + stats.cached,
          saved: stats.cached,
          hitRate:
            stats.requests + stats.cached > 0 ? Number((stats.cached / (stats.requests + stats.cached)).toFixed(3)) : 0,
        }
      : null,
    rateLimit: {
      resource: records.find((record) => record.resource)?.resource ?? null,
      limit: records.find((record) => record.limit !== null)?.limit ?? null,
      consumed: consumed(records),
      remainingAfter: remaining.length > 0 ? Math.min(...remaining) : null,
      retryAfter: records.find((record) => record.retryAfter !== null)?.retryAfter ?? null,
    },
  };
}

/** The verifier's reconstruction of one case through the real API, metered. */
async function reconstruct(trial, selection, token) {
  const meter = meteredApi();
  const api = verifierApi({ repository: trial.repository, token, get: meter.get });
  const started = Date.now();
  try {
    const read = await componentGraphs(api, {
      baseSha: trial.base,
      headSha: trial.head,
      selection,
      repository: trial.repository,
    });
    return { graph: read.graph, stats: read.stats, cost: cost(meter.records, Date.now() - started, read.stats) };
  } catch (error) {
    return {
      failure: `${String(error?.message ?? error).slice(0, 200)}${error?.cause?.code ? ` (${error.cause.code})` : ""}`,
      cost: cost(meter.records, Date.now() - started, null),
    };
  }
}

async function runCase(trial, repos, token) {
  if (!REPOSITORY.test(trial.repository) || !SHA.test(trial.base) || !SHA.test(trial.head)) {
    throw new Error(`case ${trial.id}: a repository and two full commit SHAs`);
  }
  const root = join(repos, `${trial.repository.replace("/", "__")}.git`);
  for (const sha of [trial.base, trial.head]) {
    git(root, "cat-file", "-e", `${sha}^{commit}`);
  }
  const changedFiles = changedFilesBetween(root, trial.base, trial.head);
  if (changedFiles === null) {
    throw new Error(`case ${trial.id}: git diff failed`);
  }
  const selection = parseConfig(
    JSON.stringify({ components: trial.components, jobs: { all: { paths: ["**"] } } }),
    "the case"
  ).components;
  const planner = plannerGraph(root, trial.base, trial.head, selection);
  const { raw, config } = trialConfig(trial, planner);
  const verifier = await reconstruct(trial, selection, token);
  const plannerPlan = plan(config, planner, changedFiles);
  const verifierPlan = verifier.failure
    ? plan(
        config,
        { components: [], unknown: [] },
        changedFiles,
        `the component graphs couldn't be read completely (${verifier.failure})`
      )
    : plan(config, verifier.graph, changedFiles);
  const graphParity = verifier.failure ? null : digest(verifier.graph) === digest(planner);
  const planParity = JSON.stringify(plannerPlan) === JSON.stringify(verifierPlan);
  return {
    id: trial.id,
    categories: trial.categories,
    repository: trial.repository,
    base: trial.base,
    head: trial.head,
    notes: trial.notes ?? "",
    config: raw,
    configDigest: digest(raw),
    changedFiles: changedFiles.length,
    planner: {
      graphDigest: digest(planner),
      components: planner.components.length,
      unknown: planner.unknown.length,
      unknownReasons: [...new Set(planner.unknown.map((entry) => entry.reason))].slice(0, 5),
      plan: { mode: plannerPlan.mode, reason: plannerPlan.reason, selected: selected(plannerPlan) },
    },
    verifier: verifier.failure
      ? {
          failure: verifier.failure,
          plan: { mode: verifierPlan.mode, reason: verifierPlan.reason, selected: selected(verifierPlan) },
        }
      : {
          graphDigest: digest(verifier.graph),
          components: verifier.graph.components.length,
          unknown: verifier.graph.unknown.length,
          plan: { mode: verifierPlan.mode, reason: verifierPlan.reason, selected: selected(verifierPlan) },
        },
    parity: verifier.failure
      ? verifierPlan.mode === "full"
        ? "conservative (full)"
        : "MISMATCH"
      : graphParity && planParity
        ? "equal"
        : "MISMATCH",
    graphParity,
    planParity,
    cost: verifier.cost,
  };
}

/**
 * The real API's `get`, metered, with a network failure injected into the requests `failAt`
 * names (1-based), as `request` reports one, and a count of the requests started, settled and
 * cancelled.
 */
function faulty(failAt = []) {
  const meter = meteredApi();
  const counts = { started: 0, settled: 0, cancelled: 0, injected: 0 };
  const get = async (path, token, options) => {
    counts.started += 1;
    const n = counts.started;
    try {
      if (failAt.includes(n)) {
        counts.injected += 1;
        throw Object.assign(new Error("fetch failed (injected)"), { network: true });
      }
      return await meter.get(path, token, options);
    } catch (error) {
      if (error?.name === "AbortError" || options?.signal?.aborted) {
        counts.cancelled += 1;
      }
      throw error;
    } finally {
      counts.settled += 1;
    }
  };
  return { get, meter, counts };
}

async function faultRun(trial, selection, token, { failAt, limits, requests }) {
  const { get, meter, counts } = faulty(failAt);
  const api = verifierApi({ repository: trial.repository, token, get });
  const started = performance.now();
  let outcome;
  try {
    const read = await componentGraphs(api, {
      baseSha: trial.base,
      headSha: trial.head,
      selection,
      repository: trial.repository,
      limits,
      requests,
    });
    outcome = { completed: true, graphDigest: digest(read.graph), stats: read.stats };
  } catch (error) {
    outcome = { completed: false, failure: String(error?.message ?? error).slice(0, 200) };
  }
  const ms = Math.round(performance.now() - started);
  const atFailure = { ...counts };
  // Anything still in flight after the reconstruction returned would settle here.
  await new Promise((done) => setTimeout(done, 3000));
  return {
    ...outcome,
    ms,
    attempts: atFailure.started,
    // A request cancelled before its headers is recorded with status 0: an attempt, not an answer.
    answered: meter.records.filter((record) => record.status !== 0).length,
    injected: atFailure.injected,
    cancelled: atFailure.cancelled,
    inFlightAfterReturn: atFailure.started - atFailure.settled,
    startedAfterReturn: counts.started - atFailure.started,
    statuses: cost(meter.records, ms, null).statuses,
  };
}

/** One case's reconstruction under each injected fault (`--faults`). */
async function faults(trial, repos, token) {
  const selection = parseConfig(
    JSON.stringify({ components: trial.components, jobs: { all: { paths: ["**"] } } }),
    "the case"
  ).components;
  const planner = plannerGraph(
    join(repos, `${trial.repository.replace("/", "__")}.git`),
    trial.base,
    trial.head,
    selection
  );
  const runs = {
    budget: await faultRun(trial, selection, token, { limits: GRAPH_LIMITS, requests: 20 }),
    deadline: await faultRun(trial, selection, token, { limits: { ...GRAPH_LIMITS, ms: 2000 } }),
    retried: await faultRun(trial, selection, token, { failAt: [5], limits: GRAPH_LIMITS }),
    retryFailed: await faultRun(trial, selection, token, { failAt: [5, 6], limits: GRAPH_LIMITS }),
  };
  return { id: trial.id, repository: trial.repository, limits: GRAPH_LIMITS, plannerDigest: digest(planner), runs };
}

/** `concurrency` reconstructions of one case at once: what a burst of verifications meets. */
async function burst(trial, repos, token, concurrency) {
  const selection = parseConfig(
    JSON.stringify({ components: trial.components, jobs: { all: { paths: ["**"] } } }),
    "the case"
  ).components;
  const started = Date.now();
  const runs = await Promise.all(Array.from({ length: concurrency }, () => reconstruct(trial, selection, token)));
  return {
    id: trial.id,
    concurrency,
    wallMs: Date.now() - started,
    completed: runs.filter((run) => !run.failure).length,
    failures: runs.filter((run) => run.failure).map((run) => run.failure),
    requests: runs.reduce((sum, run) => sum + run.cost.requests, 0),
    statuses: runs.reduce((all, run) => {
      for (const [status, n] of Object.entries(run.cost.statuses)) {
        all[status] = (all[status] ?? 0) + n;
      }
      return all;
    }, {}),
    latencyMsP95: Math.max(...runs.map((run) => run.cost.latencyMs.p95 ?? 0)),
    graphDigests: [...new Set(runs.filter((run) => !run.failure).map((run) => digest(run.graph)))],
  };
}

async function main() {
  const options = args(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error("set GITHUB_TOKEN");
  }
  const cases = JSON.parse(readFileSync(options.cases, "utf8"));
  const only = options.only ? new Set(options.only.split(",")) : null;
  if (options.faults) {
    const trial = cases.find((entry) => entry.id === options.faults);
    const result = await faults(trial, options.repos, token);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (options.burst) {
    const trial = cases.find((entry) => entry.id === options.burst);
    const result = await burst(trial, options.repos, token, Number(options.concurrency ?? 4));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const previous = options.out
    ? (() => {
        try {
          return JSON.parse(readFileSync(options.out, "utf8"));
        } catch {
          return null;
        }
      })()
    : null;
  const results = [];
  for (const trial of cases) {
    if (only && !only.has(trial.id)) {
      const kept = previous?.cases?.find((entry) => entry.id === trial.id);
      if (kept) {
        results.push(kept);
      }
      continue;
    }
    const result = await runCase(trial, options.repos, token);
    process.stderr.write(
      `${result.id}: ${result.parity}, ${result.cost.requests} requests, ${result.cost.bytes} bytes, ` +
        `${result.planner.plan.selected.length}/${Object.keys(result.config.jobs).length} jobs\n`
    );
    results.push(result);
  }
  const out = {
    format: "ci-kit.graph-trial/v1",
    limits: GRAPH_LIMITS,
    api: "https://api.github.com (git database API: /git/trees, /git/blobs)",
    cases: results,
  };
  if (options.out) {
    writeFileSync(options.out, `${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  }
}

// Run as a script, not when a test imports it.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`graph-trial: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
