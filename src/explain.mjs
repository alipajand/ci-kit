/**
 * `ci-kit explain`: why each planned job runs or is skipped for a change, worked out locally from
 * two commits (#21). It plans the change as a ready pull request from `--head` into `--base`,
 * with the planner the plan action runs (`planJobs`), the base's and the head's workspace and
 * component graphs together, and the working tree's config. Then it traces each affected
 * workspace back to a changed file, through the dependencies between them, and each job to the
 * workspaces and paths that select it.
 *
 * Read-only and offline: git reads the two commits, nothing is written. A plan in CI can still
 * differ: there the config may come from the base (`config-source: base`), and a draft, a merge
 * conflict or a label changes the mode (`--branch` and `--label` stand in for the last two).
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mergeComponentGraphs, readComponentsAtCommit } from "./adapters/index.mjs";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, loadConfig, repositoryPath } from "./config.mjs";
import { changedFilesBetween, isPlainBranch, revParse } from "./github.mjs";
import { matchesAny } from "./glob.mjs";
import { plannedEdges } from "./graph.mjs";
import { planJobs, selectJobs } from "./plan.mjs";
import { mergeWorkspaces, ownersOf, readWorkspacesAtCommit } from "./workspaces.mjs";

export const EXPLAIN_USAGE = usageText(
  "ci-kit explain --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]"
);

// A revision for git rev-parse: no option-like start, no `{` (the `^{commit}` peel is added).
export const REVISION = /^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,199}$/;

/**
 * Why each workspace in `graph` is affected by `changedFiles`: a Map of name → `{ via: "file",
 * file }` (it owns a changed file), `{ via: "reads", file }` (a changed root file is one its
 * component reads, one of its `inputs`), `{ via: "input", file }` (a `workspaceInputs` glob
 * matches one), `{ via: "uncertain", reason }` (a declared edge of its names nothing the base's graph has, so
 * every change affects it) or `{ via: "dependency", on }` (it depends on an affected workspace).
 * A dependency through an edge the config declares, or one `crossEcosystemEdges` derives, also
 * gives its `kind`. The edges are the planner's (`plannedEdges`), so the names are the plan's.
 * The first cause found wins.
 */
export function affectedCauses(config, changedFiles, graph) {
  const causes = new Map();
  for (const file of changedFiles) {
    for (const owner of ownersOf(graph, file)) {
      if (!causes.has(owner.name)) causes.set(owner.name, { via: "file", file });
    }
    // A root file a component reads (its `inputs`) affects it, as in the plan (`selectJobs`).
    for (const ws of graph) {
      if (!causes.has(ws.name) && ws.inputs?.includes(file)) causes.set(ws.name, { via: "reads", file });
    }
    for (const [name, patterns] of Object.entries(config.workspaceInputs)) {
      if (!causes.has(name) && matchesAny(patterns, file)) causes.set(name, { via: "input", file });
    }
  }
  const { edges, uncertain } = plannedEdges(config, graph);
  for (const { name, reason } of uncertain) {
    if (!causes.has(name)) causes.set(name, { via: "uncertain", reason });
  }
  // The manifests' edges come first, in the graph's order and each workspace's `deps` order.
  const manifestEdges = graph.reduce((count, ws) => count + ws.deps.length, 0);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [index, edge] of edges.entries()) {
      if (causes.has(edge.from) || !causes.has(edge.to)) continue;
      causes.set(edge.from, { via: "dependency", on: edge.to, ...(index < manifestEdges ? {} : { kind: edge.kind }) });
      grew = true;
    }
  }
  return causes;
}

/**
 * The explanation of a plan: per job, the affected workspaces and the changed files that select
 * it. Outside `impact` mode the mode alone decides, and each job says so.
 */
export function explainPlan(config, { plan, changedFiles, causes }) {
  const named = new Set(Object.values(config.jobs).flatMap((selector) => selector.workspaces.filter((n) => n !== "*")));
  const affected = [...causes.keys()];
  return Object.entries(config.jobs).map(([id, selector]) => {
    const runs = plan.jobs[id] === true;
    if (plan.mode !== "impact") {
      return { id, runs, workspaces: [], files: [], reason: `the plan is ${plan.mode}: ${plan.reason}` };
    }
    const workspaces = [
      ...new Set(
        selector.workspaces.flatMap((name) =>
          name === "*" ? affected.filter((ws) => !named.has(ws)) : causes.has(name) ? [name] : []
        )
      ),
    ].sort();
    const files = changedFiles.filter((file) => matchesAny(selector.paths, file));
    const parts = [
      ...(workspaces.length > 0 ? [`affected workspace(s) ${workspaces.join(", ")}`] : []),
      ...(files.length > 0 ? [`${files.length} changed file(s) match its paths`] : []),
    ];
    return { id, runs, workspaces, files, reason: parts.length > 0 ? parts.join("; ") : "nothing it selects changed" };
  });
}

/**
 * The workspace and component graph a change from `baseSha` to `headSha` is planned with: the
 * base's and the head's together, as the plan action reads them (`{ graph, unknown }`). Throws
 * when git can't read a manifest at either commit.
 */
export function changeGraph(root, config, baseSha, headSha) {
  const workspaces =
    config.workspaces.length > 0
      ? mergeWorkspaces(
          readWorkspacesAtCommit(root, baseSha, config.workspaces),
          readWorkspacesAtCommit(root, headSha, config.workspaces)
        )
      : [];
  const components =
    config.components.length > 0
      ? mergeComponentGraphs(
          readComponentsAtCommit(root, baseSha, config.components),
          readComponentsAtCommit(root, headSha, config.components)
        )
      : { components: [], unknown: [] };
  return { graph: [...workspaces, ...components.components], unknown: components.unknown };
}

const describeCause = (cause) =>
  cause.via === "dependency"
    ? `depends on ${cause.on}${cause.kind ? ` (${cause.kind})` : ""}`
    : cause.via === "reads"
      ? `reads ${cause.file}`
      : cause.via === "input"
        ? `its workspaceInputs match ${cause.file}`
        : cause.via === "uncertain"
          ? `uncertain, so every change affects it: ${cause.reason}`
          : `owns ${cause.file}`;

export function runExplain({ argv = [], root: cwd = process.cwd(), out = STDIO.out, err = STDIO.err } = {}) {
  const { options, error } = parseArgs(argv, {
    values: ["root", "config", "base", "head", "branch"],
    lists: ["label"],
    flags: ["json"],
  });
  const usage = (message) => {
    err(`ci-kit explain: ${printable(message)}`);
    err(EXPLAIN_USAGE);
    return EXIT.usage;
  };
  if (error) return usage(error);
  if (options.base === undefined) return usage("--base is required");
  const head = options.head ?? "HEAD";
  if (!REVISION.test(options.base) || !REVISION.test(head))
    return usage("--base and --head must be plain git revisions");
  if (options.branch !== undefined && !isPlainBranch(options.branch))
    return usage("--branch isn't a plain branch name");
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
  const failWith = (code, message) => {
    if (options.json) {
      out(jsonText({ version: contractOf("explain"), ok: false, error: printable(message) }));
    } else {
      err(`ci-kit explain: ${printable(message)}`);
    }
    return code;
  };

  // A config that's there but can't be read is an I/O error (4); a missing or invalid one is a
  // configuration error (3), as validate says.
  try {
    readFileSync(join(root, configPath));
  } catch (problem) {
    if (problem.code !== "ENOENT") {
      return failWith(EXIT.environment, `can't read ${configPath} (${problem.code ?? "error"})`);
    }
  }
  let config;
  try {
    config = loadConfig(root, configPath);
  } catch (problem) {
    return failWith(EXIT.config, problem.message);
  }
  const baseSha = revParse(root, options.base);
  const headSha = revParse(root, head);
  if (!baseSha || !headSha) {
    return failWith(EXIT.environment, `git can't resolve ${baseSha ? "--head" : "--base"} to a commit here`);
  }
  const changedFiles = changedFilesBetween(root, baseSha, headSha, { threeDot: true });
  if (changedFiles === null) {
    return failWith(EXIT.environment, "git can't compare the two commits (no merge base in this clone?)");
  }
  let graph;
  let unknown;
  try {
    ({ graph, unknown } = changeGraph(root, config, baseSha, headSha));
  } catch {
    return failWith(EXIT.environment, "git can't read the workspace or component manifests at the two commits");
  }

  const plan = planJobs(config, {
    event: "pull_request",
    baseRef: options.branch ?? "",
    draft: false,
    conflict: false,
    changedFiles,
    workspaces: graph,
    unknown,
    labels,
  });
  const selection = selectJobs(config, changedFiles, graph, unknown);
  const causes = affectedCauses(config, changedFiles, graph);
  const jobs = explainPlan(config, { plan, changedFiles, causes });
  const affected = [...causes].map(([name, cause]) => ({ name, ...cause })).sort((a, b) => (a.name < b.name ? -1 : 1));
  const document = {
    version: contractOf("explain"),
    ok: true,
    base: baseSha,
    head: headSha,
    branch: options.branch ?? null,
    labels,
    config: configPath,
    mode: plan.mode,
    reason: plan.reason,
    changedFiles,
    affected,
    jobs,
    alwaysRun: config.alwaysRun,
    unplaced: selection.unplaced,
    unknown: selection.unknown.map(({ ecosystem, dir, manifest, reason }) => ({ ecosystem, dir, manifest, reason })),
  };
  if (options.json) {
    out(jsonText(document));
    return EXIT.ok;
  }
  out(
    `explain: ${baseSha.slice(0, 12)} → ${headSha.slice(0, 12)}, ${changedFiles.length} changed file(s), ` +
      `into ${options.branch ? printable(options.branch) : "a branch outside fullBranches"}`
  );
  out(`mode ${plan.mode}: ${printable(plan.reason)}`);
  for (const item of affected) out(`affected ${printable(item.name)}: ${printable(describeCause(item))}`);
  for (const path of selection.unplaced.slice(0, 20))
    out(`unplaced ${printable(path)}: no workspace, input or job path`);
  for (const job of jobs) out(`job ${printable(job.id)}: ${job.runs ? "runs" : "skipped"} (${printable(job.reason)})`);
  for (const id of config.alwaysRun)
    out(printable(`always-run ${id}: not selected by the plan (the README's Modes says when it runs)`));
  return EXIT.ok;
}
