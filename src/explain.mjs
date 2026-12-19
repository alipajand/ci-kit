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
 *
 * `ci-kit explain <path>` (#19) explains one repository path instead: the components that own it,
 * the chain of edges from them to each dependent, each edge's kind and provenance, and the jobs a
 * pull request changing only that path selects, and why. It plans that change with `planJobs`,
 * over the graph at `--ref` (default `HEAD`), and takes every reason from `selectJobs`, so for
 * that change, graph and config it explains exactly the plan's selection. It is a simulation: a
 * pull request's plan also reads the base's graph and every file it changes, and can select more. A directory stands for every file git
 * tracks below it, and a path the commit doesn't have for a file added there. Its `--json`
 * document is `ci-kit.explain-path/v1`.
 */

import { join, resolve } from "node:path";
import { commitReader, mergeComponentGraphs, readComponentsAtCommit } from "./adapters/index.mjs";
import { readCheckoutFile } from "./adapters/reader.mjs";
import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, MAX_CONFIG_BYTES, loadConfig, repositoryPath } from "./config.mjs";
import { changedFilesBetween, isPlainBranch, pathAtCommit, revParse } from "./github.mjs";
import { matchesAny } from "./glob.mjs";
import { edgeKey, plannedEdges, readGraph } from "./graph.mjs";
import { planJobs, selectJobs } from "./plan.mjs";
import { mergeWorkspaces, ownersOf, readWorkspacesAtCommit } from "./workspaces.mjs";

export const EXPLAIN_USAGE = usageText(
  "ci-kit explain --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]\n" +
    "       ci-kit explain <path> [--ref <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]"
);

/** The `--json` contract of `ci-kit explain <path>`: its own, beside `ci-kit.explain/v1`. */
export const PATH_CONTRACT = "explain-path";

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
 * when git can't read a manifest at either commit. `options.isolated` runs every git read in
 * `isolatedGitEnv()` (src/github.mjs), as the agent commands read the trusted base (#27).
 */
export function changeGraph(root, config, baseSha, headSha, options = {}) {
  const workspaces =
    config.workspaces.length > 0
      ? mergeWorkspaces(
          readWorkspacesAtCommit(root, baseSha, config.workspaces, options),
          readWorkspacesAtCommit(root, headSha, config.workspaces, options)
        )
      : [];
  const components =
    config.components.length > 0
      ? mergeComponentGraphs(
          readComponentsAtCommit(root, baseSha, config.components, options),
          readComponentsAtCommit(root, headSha, config.components, options)
        )
      : { components: [], unknown: [] };
  return { graph: [...workspaces, ...components.components], unknown: components.unknown };
}

/** The plan input of a ready pull request into `branch` (one outside `fullBranches` when ""). */
const pullRequestInput = ({ branch = "", labels = [], changedFiles, graph, unknown = [] }) => ({
  event: "pull_request",
  baseRef: branch,
  draft: false,
  conflict: false,
  changedFiles,
  workspaces: graph,
  unknown,
  labels,
});

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A path the user named, as a repository-relative path: "" for the root (`.`), no leading `./` or
 * trailing `/`. null when it isn't one: empty, absolute, with a `.` or `..` segment, a backslash or
 * a control character, or longer than 4096 characters.
 */
export function explainedPath(value) {
  if (typeof value !== "string" || value === "" || value.length > 4096 || /[\u0000-\u001f\u007f\\]/.test(value)) {
    return null;
  }
  if (value.startsWith("/")) {
    return null;
  }
  const clean = value.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (clean === "" || clean === ".") {
    return "";
  }
  return clean.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ? null : clean;
}

/**
 * The explanation of a pull request that changes only `changedFiles` (the files one path stands
 * for), over `graph` (`{ name, dir, deps, ecosystem?, inputs? }`, one commit's workspaces and
 * components) and `unknown`. Everything it says comes from the planner: the mode and each job's
 * `runs` from `planJobs`, and the owners, causes, chains and selecting names from `selectJobs`,
 * on the same input. `provenance` maps an edge's key (`edgeKey`) to where `readGraph` found it,
 * and `manifests` a component's `name\0ecosystem\0dir` to its manifest.
 *
 * `{ plan, owners, affected, jobs, uncertain, unknown, unplaced, truncated }`, every list sorted.
 */
export function explainPath(
  config,
  {
    changedFiles,
    graph,
    unknown = [],
    branch = "",
    labels = [],
    configPath = DEFAULT_CONFIG_PATH,
    provenance = new Map(),
    manifests = new Map(),
  }
) {
  const input = pullRequestInput({ branch, labels, changedFiles, graph, unknown });
  const plan = planJobs(config, input);
  const selection = selectJobs(config, changedFiles, graph, unknown, { explain: true });

  const owned = new Map();
  for (const file of changedFiles) {
    for (const owner of ownersOf(graph, file)) {
      const ecosystem = owner.ecosystem ?? "workspaces";
      const key = `${owner.name}\0${ecosystem}\0${owner.dir}`;
      if (!owned.has(key)) {
        const manifest = manifests.get(key) ?? (ecosystem === "workspaces" ? `${owner.dir}/package.json` : null);
        owned.set(key, { name: owner.name, ecosystem, dir: owner.dir, manifest, files: 0 });
      }
      owned.get(key).files += 1;
    }
  }
  const owners = [...owned.values()].sort(
    (a, b) => compare(a.name, b.name) || compare(a.ecosystem, b.ecosystem) || compare(a.dir, b.dir)
  );

  const describeEdge = (edge) => ({
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    source: edge.source,
    provenance: edge.source === "declared" ? { file: configPath } : (provenance.get(edgeKey(edge)) ?? {}),
  });
  const chainOf = (name) => {
    const chain = [name];
    for (let edge = selection.via.get(name); edge; edge = selection.via.get(edge.to)) {
      chain.unshift(edge.to);
    }
    return chain;
  };
  const affected = [...selection.affected].sort(compare).map((name) => {
    const edge = selection.via.get(name);
    if (!edge) {
      return { name, ...selection.causes.get(name), chain: [name] };
    }
    return { name, via: "dependency", on: edge.to, edge: describeEdge(edge), chain: chainOf(name) };
  });

  const jobs = Object.entries(config.jobs).map(([id, selector]) => {
    const runs = plan.jobs[id] === true;
    if (plan.mode !== "impact") {
      return { id, runs, workspaces: [], files: [], patterns: [], reason: `the plan is ${plan.mode}: ${plan.reason}` };
    }
    const { workspaces, files } = selection.selected[id];
    const patterns = selector.paths.filter((pattern) => files.some((file) => matchesAny([pattern], file)));
    const wildcard =
      selector.workspaces.includes("*") && workspaces.some((name) => !selector.workspaces.includes(name));
    const parts = [
      ...(workspaces.length > 0
        ? [`affected workspace(s) ${workspaces.join(", ")}${wildcard ? ' (through "*")' : ""}`]
        : []),
      ...(files.length > 0 ? [`${files.length} changed file(s) match its paths ${patterns.join(", ")}`] : []),
    ];
    return {
      id,
      runs,
      workspaces,
      files,
      patterns,
      reason: parts.length > 0 ? parts.join("; ") : "nothing it selects changed",
    };
  });

  return {
    plan,
    owners,
    affected,
    jobs,
    uncertain: [...selection.uncertain]
      .map(({ name, reason }) => ({ name, reason }))
      .sort((a, b) => compare(a.name, b.name) || compare(a.reason, b.reason)),
    unknown: selection.unknown
      .map(({ ecosystem, dir, manifest, reason }) => ({ ecosystem, dir, manifest, reason }))
      .sort(
        (a, b) =>
          compare(a.ecosystem, b.ecosystem) ||
          compare(a.dir, b.dir) ||
          compare(a.manifest, b.manifest) ||
          compare(a.reason, b.reason)
      ),
    unplaced: selection.unplaced,
    truncated: selection.truncated,
  };
}

/**
 * The workspace and component graph of one commit (`{ graph, unknown }`), read as the plan reads
 * the base's, and what `readGraph` says of it there: each edge's provenance and each component's
 * manifest. Throws when git can't read a manifest.
 */
export function commitGraph(root, config, sha, configPath = DEFAULT_CONFIG_PATH) {
  const workspaces = config.workspaces.length > 0 ? readWorkspacesAtCommit(root, sha, config.workspaces) : [];
  const components =
    config.components.length > 0
      ? readComponentsAtCommit(root, sha, config.components)
      : { components: [], unknown: [] };
  const read = readGraph(commitReader(root, sha), config, { configPath });
  return {
    graph: [...workspaces, ...components.components],
    unknown: components.unknown,
    provenance: new Map(read.edges.map((edge) => [edgeKey(edge), edge.provenance])),
    manifests: new Map(
      read.nodes.flatMap((node) => node.components.map((c) => [`${node.name}\0${c.ecosystem}\0${c.dir}`, c.manifest]))
    ),
  };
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

const where = (provenance) =>
  provenance.file ? `${provenance.file}${provenance.line ? `:${provenance.line}` : ""}` : "no file recorded";

/** One affected name of a path's explanation, as a line of text. */
const describePathCause = (item) =>
  item.via === "dependency"
    ? `depends on ${item.on} (${item.edge.kind}, ${item.edge.source} edge, ${where(item.edge.provenance)}); chain ${item.chain.join(" → ")}`
    : item.via === "uncertain"
      ? `uncertain: ${item.reason}; the planner treats it as affected by every change`
      : describeCause(item);

export function runExplain({ argv = [], root: cwd = process.cwd(), out = STDIO.out, err = STDIO.err } = {}) {
  const { options, positionals, error } = parseArgs(argv, {
    values: ["root", "config", "base", "head", "branch", "ref"],
    lists: ["label"],
    flags: ["json"],
    positionals: 1,
  });
  const usage = (message) => {
    err(`ci-kit explain: ${printable(message)}`);
    err(EXPLAIN_USAGE);
    return EXIT.usage;
  };
  if (error) return usage(error);
  const pathMode = positionals.length > 0;
  let path;
  if (pathMode) {
    if (options.base !== undefined || options.head !== undefined) {
      return usage("give a path or --base, not both (--head goes with --base)");
    }
    path = explainedPath(positionals[0]);
    if (path === null) return usage("the path must be a plain repository-relative path, such as web/app or .");
  } else if (options.ref !== undefined) {
    return usage("--ref goes with a path");
  } else if (options.base === undefined) {
    return usage("--base or a path is required");
  }
  const head = options.head ?? "HEAD";
  const ref = options.ref ?? "HEAD";
  if (pathMode ? !REVISION.test(ref) : !REVISION.test(options.base) || !REVISION.test(head)) {
    return usage(pathMode ? "--ref must be a plain git revision" : "--base and --head must be plain git revisions");
  }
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
  const contract = contractOf(pathMode ? PATH_CONTRACT : "explain");
  const failWith = (code, message) => {
    if (options.json) {
      out(jsonText({ version: contract, ok: false, error: printable(message) }));
    } else {
      err(`ci-kit explain: ${printable(message)}`);
    }
    return code;
  };

  // A config that's there but can't be read is an I/O error (4); a missing or invalid one is a
  // configuration error (3), as validate says.
  // Probed as loadConfig reads it (#106, P3): a link, a file that isn't regular or one over the
  // cap is an I/O refusal (4), not a missing config.
  try {
    readCheckoutFile(root, configPath, { maxBytes: MAX_CONFIG_BYTES });
  } catch (problem) {
    if (problem.code !== "ENOENT") {
      return failWith(EXIT.environment, `can't read ${configPath} (${problem.code ?? problem.message ?? "error"})`);
    }
  }
  let config;
  try {
    config = loadConfig(root, configPath);
  } catch (problem) {
    return failWith(EXIT.config, problem.message);
  }
  if (pathMode) {
    try {
      return explainPathCommand({ options, path, ref, labels, root, config, configPath, contract, out, failWith });
    } catch (problem) {
      // Nothing here is expected to throw; if something does, the document still names its contract.
      return failWith(EXIT.environment, problem instanceof Error ? problem.message : String(problem));
    }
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

  const plan = planJobs(
    config,
    pullRequestInput({ branch: options.branch ?? "", labels, changedFiles, graph, unknown })
  );
  const selection = selectJobs(config, changedFiles, graph, unknown);
  const causes = affectedCauses(config, changedFiles, graph);
  const jobs = explainPlan(config, { plan, changedFiles, causes });
  const affected = [...causes].map(([name, cause]) => ({ name, ...cause })).sort((a, b) => (a.name < b.name ? -1 : 1));
  const document = {
    version: contract,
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
    out(printable(`always-run ${id}: not selected by the plan (docs/CONFIGURATION.md, Modes, says when it runs)`));
  return EXIT.ok;
}

/** `ci-kit explain <path>`: the path at `ref`, planned as a pull request that changes only it. */
function explainPathCommand({ options, path, ref, labels, root, config, configPath, contract, out, failWith }) {
  const sha = revParse(root, ref);
  if (!sha) {
    return failWith(EXIT.environment, "git can't resolve --ref to a commit here");
  }
  let found;
  let read;
  try {
    found = pathAtCommit(root, sha, path);
    read = commitGraph(root, config, sha, configPath);
  } catch {
    return failWith(EXIT.environment, "git can't list the path or read the workspace or component manifests at --ref");
  }
  // A path the commit doesn't have is explained as a file added there.
  const changedFiles = found.kind === "absent" ? [path] : found.files;
  const branch = options.branch ?? "";
  const explained = explainPath(config, {
    changedFiles,
    graph: read.graph,
    unknown: read.unknown,
    branch,
    labels,
    configPath,
    provenance: read.provenance,
    manifests: read.manifests,
  });
  const { plan } = explained;
  const document = {
    version: contract,
    ok: true,
    path,
    kind: found.kind,
    ref: sha,
    branch: options.branch ?? null,
    labels,
    config: configPath,
    changedFiles,
    mode: plan.mode,
    reason: plan.reason,
    owners: explained.owners,
    affected: explained.affected,
    jobs: explained.jobs,
    alwaysRun: config.alwaysRun,
    uncertain: explained.uncertain,
    unknown: explained.unknown,
    unplaced: explained.unplaced,
    truncated: explained.truncated,
  };
  if (options.json) {
    out(jsonText(document));
    return EXIT.ok;
  }
  const what =
    found.kind === "directory"
      ? `a directory, ${changedFiles.length} file(s)`
      : found.kind === "file"
        ? "a file"
        : "not in that commit: explained as a file added there";
  out(
    printable(
      `explain ${path === "" ? "." : path} (${what}) at ${sha.slice(0, 12)}, as a pull request into ` +
        `${options.branch ?? "a branch outside fullBranches"} that changes only it`
    )
  );
  if (explained.owners.length === 0) out("owner: none (no workspace or component owns it)");
  for (const owner of explained.owners) {
    const files = found.kind === "directory" ? `, ${owner.files} of its file(s)` : "";
    out(
      printable(
        `owner ${owner.name}: ${owner.ecosystem === "workspaces" ? "workspace" : `${owner.ecosystem} component`} at ${owner.dir}` +
          `${owner.manifest ? ` (${owner.manifest})` : ""}${files}`
      )
    );
  }
  out(`mode ${plan.mode}: ${printable(plan.reason)}`);
  for (const item of explained.affected) out(`affected ${printable(item.name)}: ${printable(describePathCause(item))}`);
  // What each finding does to the plan: it plans every job, unless a mode decided before the
  // selection (Markdown only, a draft) stands, and then it changes nothing.
  const effect =
    plan.mode === "full"
      ? "so the plan runs every job"
      : `which would make the plan run every job, but the plan is ${plan.mode} before it selects jobs`;
  for (const item of explained.unknown) {
    out(
      printable(
        `unknown ${item.manifest}: ${item.reason}; ci-kit can't read this ${item.ecosystem} component, ${effect}`
      )
    );
  }
  for (const file of explained.unplaced.slice(0, 20))
    out(printable(`unplaced ${file}: no workspace, input or job path, ${effect}`));
  if (explained.truncated) out(`truncated: a chain of dependents is too long to follow, ${effect}`);
  for (const job of explained.jobs)
    out(`job ${printable(job.id)}: ${job.runs ? "runs" : "skipped"} (${printable(job.reason)})`);
  for (const id of config.alwaysRun)
    out(printable(`always-run ${id}: not selected by the plan (docs/CONFIGURATION.md, Modes, says when it runs)`));
  return EXIT.ok;
}
