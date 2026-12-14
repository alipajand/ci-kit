/**
 * The MCP server's tools (R17, #30). Each is a thin wrapper over a command's own logic: it turns
 * the tool's arguments, already checked against its input schema, into that command's options,
 * runs it with `--json` against the server's root and returns the command's own document, so a
 * tool answers exactly what `ci-kit <command> --json` prints, with the same contract id
 * (`ci-kit.<command>/v1`) and exit code.
 *
 * Every tool here reads; none writes, runs repository code or publishes. `policy_check`,
 * `diagnose` with `runId`, `agent_plan` and `agent_plan_check` read GitHub's API through
 * src/github.mjs, with the token the server's environment holds (`GITHUB_TOKEN`); no argument
 * takes a token. Every path argument is resolved by src/mcp/paths.mjs inside the root.
 */

import { runAgent } from "../agent/command.mjs";
import { governanceChecks } from "../agent/governance.mjs";
import { MAX_ENTRY_LENGTH } from "../agent/scope.mjs";
import { KINDS } from "../agent/taxonomy.mjs";
import { printable } from "../cli.mjs";
import { runDiscover } from "../commands.mjs";
import { runDiagnose } from "../diagnose.mjs";
import { runExplain } from "../explain.mjs";
import { CHECK_NAME, runPolicy } from "../policy.mjs";
import { MAX_EVIDENCE_FILE, runVerifyEvidence } from "../verify-evidence.mjs";

// The shapes the commands check, so a client sees them in the schema; the command checks again.
const REVISION = "^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,199}$";
const BRANCH = "^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$";
const REPOSITORY = "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$";
const SHA = "^[0-9a-f]{40}([0-9a-f]{24})?$";
const COMMIT = "^[0-9a-f]{40}$";
const ID = { type: "integer", minimum: 1, maximum: 9007199254740991 };

const path = (description) => ({ type: "string", minLength: 1, maxLength: 4096, description });
const pattern = (regex, description, maxLength = 255) => ({ type: "string", pattern: regex, maxLength, description });
const LABELS = {
  type: "array",
  maxItems: 50,
  items: { type: "string", minLength: 1, maxLength: 50, pattern: "^[^\\u0000-\\u001f\\u007f]+$" },
  description: "Pull request labels, each a label name of at most 50 printable characters.",
};
const CONFIG = path("The config path, repository-relative (default .github/ci-kit.json).");
const object = (properties, required = []) => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

/** What every tool returns as structured content: the command's exit code and its document. */
export const OUTPUT_SCHEMA = Object.freeze({
  type: "object",
  required: ["exitCode", "document"],
  properties: {
    exitCode: {
      type: "integer",
      description: "The command's exit code: 0 ok, 1 findings, 2 usage, 3 configuration, 4 environment or I/O.",
    },
    document: {
      type: ["object", "null"],
      description: "The command's --json document (its version is the contract id), or null when it printed none.",
    },
    error: { type: "string", description: "Why there is no document: the command's own message, one plain line." },
  },
  additionalProperties: false,
});

/** Adds `--name value` to `argv` when `value` is given. */
function option(argv, name, value) {
  if (value !== undefined) argv.push(`--${name}`, String(value));
}

/**
 * Runs a command with its output captured: `{ exitCode, document, error? }`. The document is what
 * it printed to stdout, parsed; without one, `error` holds what it printed to stderr.
 */
export async function captured(run, options) {
  const out = [];
  const err = [];
  const exitCode = await run({ ...options, out: (line) => out.push(line), err: (line) => err.push(line) });
  let document = null;
  try {
    const parsed = JSON.parse(out.join("\n"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) document = parsed;
  } catch {
    // Not a document: a usage error, or a command that couldn't start.
  }
  if (document !== null) return { exitCode, document };
  const message = [...err, ...out]
    .map((line) => printable(line))
    .join(" ")
    .slice(0, 4000);
  return { exitCode, document: null, error: message || "the command printed nothing" };
}

/** A read-only tool. `call(args, ctx)` gets arguments its schema accepted. */
const read = (definition) => ({ effect: "read", openWorld: false, ...definition });

export const TOOLS = Object.freeze([
  read({
    name: "discover",
    title: "Discover the repository",
    description:
      "Static repository discovery (ci-kit discover --json, ci-kit.discovery/v1): ecosystems, components, workspaces, lockfiles, workflows and the config, from the files alone. Runs nothing and writes nothing.",
    inputSchema: object({}),
    call: (args, ctx) =>
      captured(runDiscover, { root: ctx.root, json: true, ...(ctx.deps.limits ? { limits: ctx.deps.limits } : {}) }),
  }),
  read({
    name: "explain_change",
    title: "Explain the plan for a change",
    description:
      "Why each planned job runs or is skipped for the change from base to head, planned as a ready pull request (ci-kit explain --base --json, ci-kit.explain/v1). Reads git, writes nothing.",
    inputSchema: object(
      {
        base: pattern(REVISION, "The base revision (a branch, tag or commit).", 200),
        head: pattern(REVISION, "The head revision (default HEAD).", 200),
        branch: pattern(BRANCH, "The pull request's base branch name."),
        labels: LABELS,
        config: CONFIG,
      },
      ["base"]
    ),
    async call(args, ctx) {
      const argv = [];
      option(argv, "base", args.base);
      option(argv, "head", args.head);
      return explain(argv, args, ctx);
    },
  }),
  read({
    name: "explain_path",
    title: "Explain one path",
    description:
      "What owns one repository path, the chain of edges to each dependent and the jobs a pull request changing only that path selects (ci-kit explain <path> --json, ci-kit.explain-path/v1). Reads git, writes nothing.",
    inputSchema: object(
      {
        path: path("A repository-relative file or directory, or . for the whole repository."),
        ref: pattern(REVISION, "The revision whose graph is read (default HEAD).", 200),
        branch: pattern(BRANCH, "The pull request's base branch name."),
        labels: LABELS,
        config: CONFIG,
      },
      ["path"]
    ),
    async call(args, ctx) {
      const target = ctx.path("path", { kind: "any", allowRoot: true });
      const argv = [target === "" ? "." : target];
      option(argv, "ref", args.ref);
      return explain(argv, args, ctx);
    },
  }),
  read({
    name: "policy_check",
    title: "Check the repository's governance",
    description:
      "Whether the branch rules, CODEOWNERS, workflows and config hold what CI result relies on, with the agent governance checks (ci-kit policy check --json, ci-kit.policy/v1). Read-only GET requests to GitHub with the server's GITHUB_TOKEN, if any.",
    openWorld: true,
    inputSchema: object({
      repository: pattern(REPOSITORY, "owner/name (default: the server's GITHUB_REPOSITORY)."),
      branch: pattern(BRANCH, "The branch (default main)."),
      config: CONFIG,
      // The CLI's own rule (src/policy.mjs): printable, at most 255 code points (#136 review).
      check: pattern(CHECK_NAME.source, "The result job's required check name.", 255),
      policy: path("The policy file's path in the repository (default .github/ci-kit-policy.json)."),
      policyRepository: pattern(REPOSITORY, "A repository to read the policy file from, with policyRef."),
      policyRef: pattern("^[0-9a-f]{40,64}$", "The full commit SHA of policyRepository to read it at.", 64),
    }),
    async call(args, ctx) {
      const argv = ["check"];
      option(argv, "repository", args.repository);
      option(argv, "branch", args.branch);
      option(argv, "config", args.config === undefined ? undefined : ctx.plain("config"));
      option(argv, "check", args.check);
      option(argv, "policy", args.policy === undefined ? undefined : ctx.plain("policy"));
      option(argv, "policy-repository", args.policyRepository);
      option(argv, "policy-ref", args.policyRef);
      argv.push("--json");
      return captured(runPolicy, {
        argv,
        env: ctx.env,
        governance: governanceChecks,
        ...(ctx.deps.get ? { get: ctx.deps.get } : {}),
      });
    },
  }),
  read({
    name: "diagnose",
    // With runId it reads the jobs API, so it is open-world even when a call only reads a file.
    openWorld: true,
    title: "Diagnose a run",
    description:
      "Why a run is in the state CI result found, and what to do (ci-kit diagnose --json, ci-kit.diagnose/v1), from a saved toJSON(needs) file in the repository, the jobs API (runId, with the server's GITHUB_TOKEN), or both. Read-only.",
    inputSchema: object({
      needs: path("A saved toJSON(needs) of the result job, repository-relative."),
      runId: { ...ID, description: "A workflow run id, read from the jobs API." },
      attempt: { type: "integer", minimum: 1, maximum: 9999, description: "The run attempt, with runId." },
      repository: pattern(REPOSITORY, "owner/name, with runId (default: the server's GITHUB_REPOSITORY)."),
      event: pattern("^[a-z_]{1,40}$", "The event name (default pull_request, or the run's).", 40),
      branch: pattern(BRANCH, "The pull request's base branch name."),
      draft: { type: "boolean", description: "Whether the pull request is a draft (default: the run's, else false)." },
      labels: LABELS,
      noLabels: { type: "boolean", description: "The pull request has no labels (instead of labels)." },
      log: path("A saved job log, repository-relative: a redacted excerpt is added."),
      config: CONFIG,
    }),
    async call(args, ctx) {
      const argv = [];
      option(argv, "needs", args.needs === undefined ? undefined : ctx.path("needs"));
      option(argv, "run-id", args.runId);
      option(argv, "attempt", args.attempt);
      option(argv, "repository", args.repository);
      option(argv, "event", args.event);
      option(argv, "branch", args.branch);
      if (args.draft !== undefined) argv.push(args.draft ? "--draft" : "--ready");
      for (const label of args.labels ?? []) option(argv, "label", label);
      // An empty labels list is the pull request's labels too: none, not the API's (#136 review).
      if (args.noLabels === true || (Array.isArray(args.labels) && args.labels.length === 0)) argv.push("--no-labels");
      option(argv, "log", args.log === undefined ? undefined : ctx.path("log"));
      option(argv, "config", args.config === undefined ? undefined : ctx.path("config", { kind: "file-or-absent" }));
      argv.push("--json");
      return captured(runDiagnose, {
        argv,
        root: ctx.root,
        env: ctx.env,
        ...(ctx.deps.get ? { get: ctx.deps.get } : {}),
      });
    },
  }),
  read({
    name: "verify_evidence",
    title: "Verify saved run evidence",
    description:
      "Check saved run evidence (ci-kit.evidence/v1) offline against a repository and commit (ci-kit verify-evidence --json, ci-kit.verify-evidence/v1). Reads the one file and nothing else.",
    inputSchema: object(
      {
        file: path("The evidence file, repository-relative."),
        repo: pattern(REPOSITORY, "The repository the evidence must name, owner/name."),
        sha: pattern(SHA, "The commit the evidence must name (the run's GITHUB_SHA).", 64),
        repoId: { ...ID, description: "The repository's numeric id." },
        base: pattern(SHA, "The base commit.", 64),
        event: pattern("^[a-z_]{1,64}$", "The event name.", 64),
        workflow: pattern("^\\.github/workflows/[A-Za-z0-9_.-]+\\.ya?ml$", "The workflow path."),
        workflowBlob: pattern(SHA, "The workflow file's blob id at the commit.", 64),
        configDigest: pattern("^sha256:[0-9a-f]{64}$", "sha256: and the hex SHA-256 of the config file.", 71),
        runId: { ...ID, description: "The run id." },
        attempt: { ...ID, description: "The run attempt." },
        headSha: pattern(SHA, "The pull request's head commit.", 64),
      },
      ["file", "repo", "sha"]
    ),
    async call(args, ctx) {
      const argv = [ctx.path("file")];
      option(argv, "repo", args.repo);
      option(argv, "sha", args.sha);
      option(argv, "repo-id", args.repoId);
      option(argv, "base", args.base);
      option(argv, "event", args.event);
      option(argv, "workflow", args.workflow);
      option(argv, "workflow-blob", args.workflowBlob);
      option(argv, "config-digest", args.configDigest);
      option(argv, "run-id", args.runId);
      option(argv, "attempt", args.attempt);
      option(argv, "head-sha", args.headSha);
      argv.push("--json");
      // The server reads at most 16 MiB of evidence; the standalone CLI has no limit (#136 review).
      return captured(runVerifyEvidence, { argv, root: ctx.root, maxBytes: MAX_EVIDENCE_FILE });
    },
  }),
  read({
    name: "agent_plan",
    title: "Plan a contribution",
    description:
      "The contribution contract for a task: what it may touch and what must be proven before review (ci-kit agent plan --json, ci-kit.agent-plan/v1 with a ci-kit.contribution/v1 contract), derived from the default branch's tip through GitHub's API with the server's GITHUB_TOKEN. Read-only.",
    openWorld: true,
    inputSchema: object(
      {
        kind: { type: "string", enum: KINDS.map((kind) => kind.id), description: "The task's kind." },
        scope: {
          type: "array",
          maxItems: 100,
          items: { type: "string", minLength: 1, maxLength: MAX_ENTRY_LENGTH },
          description:
            "Scope entries in R15's restricted scope language (an exact path, dir/**, **/*.suffix); empty for issue and review, which change no path.",
        },
        issue: { ...ID, maximum: 9999999999, description: "The issue the task is for." },
        branch: pattern(BRANCH, "The branch the contribution goes to."),
        repository: pattern(REPOSITORY, "owner/name (default: the server's GITHUB_REPOSITORY)."),
      },
      ["kind", "scope"]
    ),
    async call(args, ctx) {
      const argv = ["plan"];
      option(argv, "kind", args.kind);
      for (const entry of args.scope) option(argv, "scope", entry);
      option(argv, "issue", args.issue);
      option(argv, "branch", args.branch);
      option(argv, "repository", args.repository);
      argv.push("--json");
      return captured(runAgent, { argv, root: ctx.root, env: ctx.env, ...ctx.deps.agent });
    },
  }),
  read({
    name: "agent_plan_check",
    title: "Check a contribution contract",
    description:
      "Recompute a contribution contract someone hands you, and check a change and evidence against it (ci-kit agent plan --check --json, ci-kit.agent-plan/v1), through GitHub's API with the server's GITHUB_TOKEN. Read-only.",
    openWorld: true,
    inputSchema: object(
      {
        contract: path("The contract file (ci-kit.contribution/v1), repository-relative."),
        head: pattern(COMMIT, "The head commit the change is checked at.", 40),
        pullRequest: { ...ID, maximum: 9999999999, description: "The pull request the contract is for (with head)." },
        evidence: {
          type: "array",
          maxItems: 20,
          items: path("An evidence file, repository-relative."),
          description: "Evidence files (ci-kit.evidence/v1) to check.",
        },
        repository: pattern(REPOSITORY, "owner/name (default: the server's GITHUB_REPOSITORY)."),
      },
      ["contract"]
    ),
    async call(args, ctx) {
      const argv = ["plan"];
      option(argv, "check", ctx.absolute("contract"));
      option(argv, "head", args.head);
      option(argv, "pull-request", args.pullRequest);
      for (const index of (args.evidence ?? []).keys()) option(argv, "evidence", ctx.absolute("evidence", index));
      option(argv, "repository", args.repository);
      argv.push("--json");
      return captured(runAgent, { argv, root: ctx.root, env: ctx.env, ...ctx.deps.agent });
    },
  }),
]);

/** `explain`'s shared options, after its base or path. */
function explain(argv, args, ctx) {
  option(argv, "branch", args.branch);
  for (const label of args.labels ?? []) option(argv, "label", label);
  option(argv, "config", args.config === undefined ? undefined : ctx.path("config", { kind: "file-or-absent" }));
  argv.push("--json");
  return captured(runExplain, { argv, root: ctx.root });
}

/**
 * The tools a later version may add that change the repository (R16's local drafting). This
 * version ships none, and no flag enables mutation: a call to one is refused with "mutation is
 * disabled".
 */
export const RESERVED_MUTATIONS = Object.freeze(["agent_draft"]);
