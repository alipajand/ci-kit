/**
 * `ci-kit agent authorize` (R15, stage 4): whether an agent may take one action, decided by
 * `authorize` against the grants from their trusted source, and printed as a
 * `ci-kit.authorization/v1` record inside the command's `ci-kit.agent/v1` document.
 *
 * It decides and reports; it never writes, pushes, opens, comments or changes anything, locally
 * or on GitHub. The identity is the token's, read from GitHub; the grants come from the default
 * branch, or from a pull request's base; the facts come from the API and the local clone. No
 * option names an identity, a grants file or a fact, so a caller can't widen what is allowed.
 *
 * Exit codes (src/cli.mjs): 0 allow, 1 deny, 2 usage, 4 an error ci-kit didn't expect.
 *
 * `ci-kit agent check` (src/agent/check.mjs) audits a pull request instead: 0 allowed or not
 * applicable, 1 denied or unknown, 2 usage, 3 an invalid grants file, 4 one that couldn't be read.
 *
 * `ci-kit agent draft` (src/agent/draft.mjs) writes reviewable drafts from a contract into a
 * directory the caller names, and nothing else, once R15 allows it for the token's identity
 * against the trusted grants (a contract's digest authorizes nothing): 0 drafted, 1 refused, 3 an
 * invalid grants file, 4 one or an identity that couldn't be read. `ci-kit agent publish`
 * (src/agent/publish.mjs) checks what opening the draft pull request would need and always
 * refuses the remote write.
 */

import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "../cli.mjs";
import { repositoryPath } from "../config.mjs";
import { verifierImplementation } from "../implementation.mjs";
import { authorize, policyFromLoad } from "./authorize.mjs";
import {
  actorOf,
  apiContextReader,
  baseOf,
  commitOf,
  envelopeAtBase,
  isPlainBranch,
  objectsBetween,
  outsideWorktree,
  protectionOf,
  pullRequestTarget,
  resultJobOf,
} from "./context.mjs";
import { apiActivityReader } from "./activity.mjs";
import { agentCheck } from "./check.mjs";
import { apiGrantsReader, loadGrants } from "./grants.mjs";
import { IMPORTERS, importFindings, raisedBy } from "./findings/index.mjs";
import {
  PLAN_FILE_LIMIT,
  checkContribution,
  contractFits,
  planContribution,
  readBounded,
  readClaim,
} from "./plan-command.mjs";
import { runDraft } from "./draft.mjs";
import { PUBLISH_CHECKS, REMOTE_DISABLED, printPublish, publishChecks, publishPaths } from "./publish.mjs";

export const AGENT_USAGE = usageText(
  "ci-kit agent authorize --action <capability> [--kind <kind>] [--repository <owner/name>] " +
    "[--base <rev> --head <rev>] [--path <path>]... [--branch <name>] [--pull-request <n>] [--issue <n>] " +
    "[--artifact <file>] [--config <path>] [--root <dir>] [--json]\n" +
    "       ci-kit agent check --pull-request <n> [--repository <owner/name>] [--root <dir>] [--json]\n" +
    "       ci-kit agent plan --kind <kind> --scope <entry>... [--issue <n>] [--branch <name>] " +
    "[--repository <owner/name>] [--root <dir>] [--json]\n" +
    "       ci-kit agent plan --check <contract.json> [--head <sha>] [--pull-request <n>] [--evidence <file>]... " +
    "[--repository <owner/name>] [--root <dir>] [--json]\n" +
    "       ci-kit agent findings import --tool <policy|diagnose|ark|context-doctor|pr-reviewer> --file <json> " +
    "[--contract <contract.json>] [--json]\n" +
    "       ci-kit agent draft --contract <contract.json> --out <dir> [--head <rev>] [--repository <owner/name>] " +
    "[--root <dir>] [--force] [--dry-run] [--json]\n" +
    "       ci-kit agent publish --contract <contract.json> --draft <dir> [--repository <owner/name>] [--root <dir>] " +
    "[--json]"
);

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NUMBER = /^[1-9][0-9]{0,9}$/;

/** The arguments, checked: `{ options }` or `{ error }`. */
function parseAgentArgs(argv, env) {
  const [command, ...rest] = argv;
  if (command === "check") {
    const { options, error } = parseArgs(rest, { values: ["pull-request", "repository", "root"], flags: ["json"] });
    if (error) return { error };
    const repository = options.repository ?? env.GITHUB_REPOSITORY ?? "";
    if (!REPOSITORY.test(repository)) return { error: "needs --repository owner/name (or GITHUB_REPOSITORY)" };
    if (!NUMBER.test(options["pull-request"] ?? "")) return { error: "needs --pull-request <n>" };
    return { options: { ...options, command, repository, number: Number(options["pull-request"]) } };
  }
  if (command === "findings") {
    const [verb, ...more] = rest;
    if (verb !== "import") return { error: "needs a findings subcommand: import" };
    const { options, error } = parseArgs(more, { values: ["tool", "file", "contract"], flags: ["json"] });
    if (error) return { error };
    if (!Object.hasOwn(IMPORTERS, options.tool ?? "")) {
      return { error: `needs --tool, one of ${Object.keys(IMPORTERS).join(", ")}` };
    }
    if (options.file === undefined) return { error: "needs --file <json>, the tool's output" };
    // The contract with findings appended is JSON: printed only in the --json document, under
    // `contract`, never as a text summary that would drop it (#128 review).
    if (options.contract !== undefined && !options.json) {
      return { error: "--contract needs --json: the updated contract is the document's contract" };
    }
    return { options: { ...options, command } };
  }
  if (command === "draft") {
    const { options, error } = parseArgs(rest, {
      values: ["contract", "out", "head", "repository", "root"],
      flags: ["force", "dry-run", "json"],
    });
    if (error) return { error };
    const repository = options.repository ?? env.GITHUB_REPOSITORY ?? "";
    if (!REPOSITORY.test(repository)) return { error: "needs --repository owner/name (or GITHUB_REPOSITORY)" };
    if (options.contract === undefined) return { error: "needs --contract <contract.json>" };
    if (options.out === undefined) return { error: "needs --out <dir>, the directory the drafts go in" };
    return { options: { ...options, command, repository } };
  }
  if (command === "publish") {
    const { options, error } = parseArgs(rest, {
      values: ["contract", "draft", "repository", "root"],
      flags: ["json"],
    });
    if (error) return { error };
    const repository = options.repository ?? env.GITHUB_REPOSITORY ?? "";
    if (!REPOSITORY.test(repository)) return { error: "needs --repository owner/name (or GITHUB_REPOSITORY)" };
    if (options.contract === undefined) return { error: "needs --contract <contract.json>" };
    if (options.draft === undefined) return { error: "needs --draft <dir>, the directory ci-kit agent draft wrote" };
    return { options: { ...options, command, repository } };
  }
  if (command === "plan") {
    const { options, error } = parseArgs(rest, {
      values: ["kind", "issue", "branch", "check", "head", "pull-request", "repository", "root"],
      lists: ["scope", "evidence"],
      flags: ["json"],
    });
    if (error) return { error };
    const repository = options.repository ?? env.GITHUB_REPOSITORY ?? "";
    if (!REPOSITORY.test(repository)) return { error: "needs --repository owner/name (or GITHUB_REPOSITORY)" };
    for (const name of ["pull-request", "issue"]) {
      if (options[name] !== undefined && !NUMBER.test(options[name])) return { error: `--${name} must be a number` };
    }
    if (options.check !== undefined) {
      for (const name of ["kind", "scope", "issue", "branch"]) {
        if (options[name] !== undefined) return { error: `--check takes the task from the contract, not --${name}` };
      }
      if (options.head !== undefined && !/^[0-9a-f]{40}$/.test(options.head))
        return { error: "--head must be a full commit SHA" };
      if (options["pull-request"] !== undefined && options.head === undefined) {
        return { error: "--pull-request needs --head, the head the contract is checked at" };
      }
      // Evidence is checked against the head it is evidence for: without one, a document for any
      // commit would read as consistent (#128 review).
      if (options.evidence !== undefined && options.head === undefined) {
        return { error: "--evidence needs --head, the commit the evidence must be for" };
      }
      return { options: { ...options, command, repository, evidence: options.evidence ?? [] } };
    }
    for (const name of ["head", "pull-request", "evidence"]) {
      if (options[name] !== undefined) return { error: `--${name} goes with --check` };
    }
    if (options.kind === undefined) return { error: "needs --kind <kind>" };
    if (options.branch !== undefined && !isPlainBranch(options.branch))
      return { error: "--branch isn't a plain branch name" };
    return { options: { ...options, command, repository, scope: options.scope ?? [] } };
  }
  if (command !== "authorize") {
    return {
      error:
        command === undefined
          ? "needs a subcommand: authorize, check, plan, findings, draft or publish"
          : `unknown argument ${JSON.stringify(printable(command).slice(0, 40))}`,
    };
  }
  const { options, error } = parseArgs(rest, {
    values: [
      "action",
      "kind",
      "repository",
      "base",
      "head",
      "branch",
      "pull-request",
      "issue",
      "artifact",
      "config",
      "root",
    ],
    lists: ["path"],
    flags: ["json"],
  });
  if (error) return { error };
  if (options.action === undefined) return { error: "needs --action <capability>" };
  const repository = options.repository ?? env.GITHUB_REPOSITORY ?? "";
  if (!REPOSITORY.test(repository)) return { error: "needs --repository owner/name (or GITHUB_REPOSITORY)" };
  if ((options.base === undefined) !== (options.head === undefined)) {
    return { error: "--base and --head go together" };
  }
  for (const name of ["pull-request", "issue"]) {
    if (options[name] !== undefined && !NUMBER.test(options[name])) return { error: `--${name} must be a number` };
  }
  if (options["pull-request"] !== undefined && options.issue !== undefined) {
    return { error: "--pull-request and --issue can't both be given" };
  }
  if (options.branch !== undefined && !isPlainBranch(options.branch)) {
    return { error: "--branch isn't a plain branch name" };
  }
  // `--config` can only add a config path to the ones the base's workflows give, never replace them.
  let configPath;
  try {
    configPath = options.config === undefined ? undefined : repositoryPath(options.config);
  } catch {
    return { error: "--config must be a plain path inside the repository" };
  }
  return { options: { ...options, repository, configPath, paths: options.path ?? [] } };
}

/**
 * What `ci-kit agent --json` prints, past `version` and `ok: false`, when it stopped on an error it
 * didn't expect (exit 4): each subcommand's own contract, never another's. For `check`, a
 * `ci-kit.agent-check/v1` document whose verdict is `unknown`, with nothing it didn't establish;
 * for `plan`, a `ci-kit.agent-plan/v1` document with the error as its one problem; for `findings`,
 * a `ci-kit.agent-findings/v1` document with nothing imported; for `draft`, a
 * `ci-kit.agent-draft/v1` document with nothing drafted or written and the error; for `publish`,
 * a `ci-kit.agent-publish/v1` document whose checks are unknown (remote still fails, as it always
 * does) and whose problems carry the error; for `authorize`, the
 * `ci-kit.agent/v1` envelope. The repository and number are the parsed arguments', never an
 * unchecked echo.
 */
export function agentFailureDocument(argv, message, env = process.env) {
  if (argv[0] === "plan") {
    return {
      version: contractOf("agent-plan"),
      ok: false,
      command: argv.includes("--check") ? "check" : "plan",
      problems: [message],
      notes: [],
    };
  }
  if (argv[0] === "findings") {
    return { version: contractOf("agent-findings"), ok: false, command: "findings import", notes: [], error: message };
  }
  if (argv[0] === "draft") {
    return {
      version: contractOf("agent-draft"),
      ok: false,
      command: "draft",
      dryRun: argv.includes("--dry-run"),
      contract: null,
      head: null,
      files: [],
      authorizations: [],
      problems: [],
      notes: [],
      error: message,
    };
  }
  if (argv[0] === "publish") {
    return {
      version: contractOf("agent-publish"),
      ok: false,
      command: "publish",
      published: false,
      remote: "disabled",
      contract: null,
      head: null,
      checks: PUBLISH_CHECKS.map((check) =>
        check === "remote"
          ? { check, status: "fail", reasons: [REMOTE_DISABLED] }
          : { check, status: "unknown", reasons: [message] }
      ),
      authorizations: [],
      problems: [message, `remote: ${REMOTE_DISABLED}`],
      notes: [],
    };
  }
  if (argv[0] !== "check") return { command: "authorize", authorization: null, notes: [], error: message };
  const { options } = parseAgentArgs(argv, env);
  return {
    version: contractOf("agent-check"),
    command: "check",
    repository: { name: options?.repository ?? "", id: null },
    pullRequest: { number: options?.number ?? 0 },
    assumptions: { gapFree: false, ageUniform: false },
    notes: [],
    verdict: "unknown",
    grants: null,
    decisions: [],
    error: message,
  };
}

/** The target facts the action acts on. */
async function targetOf(action, options, { reader, root, grants }) {
  const number = (value) => (value === undefined ? undefined : Number(value));
  switch (action) {
    case "branch.push-draft":
      return options.branch === undefined
        ? { type: "branch" }
        : {
            type: "branch",
            branch: options.branch,
            protected: await protectionOf(reader, options.repository, options.branch),
          };
    case "pr.open-draft":
      // ci-kit only ever opens a draft: the requested state.
      return { type: "pull-request", draft: true };
    case "pr.update-draft":
      return options["pull-request"] === undefined
        ? { type: "pull-request" }
        : pullRequestTarget(reader, options.repository, number(options["pull-request"]), { grants });
    case "comment": {
      const target = options.issue !== undefined ? "issue" : "pull-request";
      const n = number(options.issue ?? options["pull-request"]);
      if (n === undefined) return { type: target };
      try {
        const found = await reader.issue(options.repository, n);
        return { type: target, number: found?.number === n ? n : "unknown" };
      } catch {
        return { type: target, number: "unknown" };
      }
    }
    case "artifact.write":
      return { type: "artifact", outsideWorktree: outsideWorktree(root, options.artifact) };
    default:
      return { type: "local" };
  }
}

/**
 * Runs `ci-kit agent <argv>`. `reader` and `grantsReader` are the API reads (tests pass their
 * own); `root` is the clone that `--base`/`--head` and `--artifact` are read in.
 */
/** Whether readBounded's error is a file that couldn't be read (exit 4), not one that isn't valid (2). */
const unreadable = (error) => /can't be read|isn't a regular file|larger than/.test(error);

/**
 * `agent findings import`: a tool's JSON output as findings, and with `--contract` the contract
 * with them appended (findings are asserted and outside the digest, so it doesn't change). Reads
 * the two files and nothing else. Exit 0 once imported (output it can't read is an `unknown`
 * finding, not an error), 2 for a usage error, a contract that isn't strict JSON, whose findings
 * aren't a list, or that would outgrow PLAN_FILE_LIMIT, 4 for a file that can't be read (one over
 * the limit included).
 */
function runFindings(options, { out, err }) {
  const read = readBounded(options.file);
  if (read.error) {
    err(`ci-kit agent: ${printable(read.error)}`);
    return EXIT.environment;
  }
  let contract;
  if (options.contract !== undefined) {
    const claim = readClaim(options.contract);
    if (claim.error) {
      err(`ci-kit agent: ${printable(claim.error)}`);
      return unreadable(claim.error) ? EXIT.environment : EXIT.usage;
    }
    if (claim.claim === null || typeof claim.claim !== "object" || Array.isArray(claim.claim)) {
      err("ci-kit agent: the contract isn't a JSON object");
      return EXIT.usage;
    }
    contract = claim.claim;
  }
  // A contract whose findings aren't a list is refused, not repaired: replacing them would drop
  // the review the malformed value raises, and a caller can keep only `.contract` (#128 review).
  if (contract !== undefined && contract.findings !== undefined && !Array.isArray(contract.findings)) {
    err("ci-kit agent: the contract's findings aren't a list");
    return EXIT.usage;
  }
  const imported = importFindings(options.tool, read.bytes);
  const notes = [];
  if (contract !== undefined) {
    contract = { ...contract, findings: [...(contract.findings ?? []), ...imported.findings] };
    // The next import, or `agent plan --check`, reads a contract file of at most PLAN_FILE_LIMIT
    // bytes: one that outgrows it is refused here, with its findings kept, not printed for a later
    // read to refuse (#128 review). Measured as ci-kit prints it, with the newline `jq` adds.
    if (!contractFits(contract)) {
      err(`ci-kit agent: the contract with these findings would be larger than ${PLAN_FILE_LIMIT} bytes`);
      return EXIT.usage;
    }
  }
  const raised = raisedBy(contract === undefined ? imported.findings : contract.findings);
  const document = {
    version: contractOf("agent-findings"),
    ok: true,
    command: "findings import",
    tool: options.tool,
    format: imported.format,
    digest: imported.digest,
    findings: imported.findings,
    raised,
    ...(contract === undefined ? {} : { contract }),
    notes,
  };
  if (options.json) {
    out(jsonText(document));
    return EXIT.ok;
  }
  out(printable(`${options.tool}: ${imported.findings.length} finding(s), format ${imported.format}`));
  for (const item of imported.findings) {
    const where = item.path === null ? "" : ` ${item.path}`;
    out(printable(`  ${item.severity} ${item.id}${where}: ${item.text}`));
  }
  out(printable(`raises: review ${raised.review ? "yes" : "no"}, verification ${raised.verification}`));
  for (const text of notes) out(`  note: ${printable(text)}`);
  return EXIT.ok;
}

export async function runAgent({
  argv = [],
  env = process.env,
  root = process.cwd(),
  out = STDIO.out,
  err = STDIO.err,
  reader,
  grantsReader,
  activityReader,
} = {}) {
  const { options, error } = parseAgentArgs(argv, env);
  if (error) {
    err(`ci-kit agent: ${printable(error)}`);
    err(AGENT_USAGE);
    return EXIT.usage;
  }
  if (options.command === "findings") return runFindings(options, { out, err });
  if (options.command === "draft" || options.command === "publish") {
    const read = readClaim(options.contract);
    if (read.error) {
      err(`ci-kit agent: ${printable(read.error)}`);
      return unreadable(read.error) ? EXIT.environment : EXIT.usage;
    }
    const token = env.GITHUB_TOKEN ?? "";
    const readers = {
      grants: grantsReader ?? apiGrantsReader({ token }),
      context: reader ?? apiContextReader({ token }),
    };
    if (options.command === "draft") {
      return runDraft({
        options,
        claim: read.claim,
        cwd: root,
        out,
        repository: options.repository,
        env,
        readers,
        loadGrants,
      });
    }
    const paths = publishPaths(options, root);
    const result = await publishChecks({
      repository: options.repository,
      claim: read.claim,
      dir: paths.dir,
      root: paths.root,
      from: root,
      env,
      readers,
      loadGrants,
    });
    return printPublish(result, { json: options.json === true, out });
  }
  const token = env.GITHUB_TOKEN ?? "";
  const reads = reader ?? apiContextReader({ token });
  const clone = options.root ?? root;
  if (options.command === "plan") {
    const injected = {
      grants: grantsReader ?? apiGrantsReader({ token }),
      context: reads,
      activity: activityReader ?? apiActivityReader({ token }),
    };
    let result;
    if (options.check !== undefined) {
      const read = readClaim(options.check);
      if (read.error) {
        err(`ci-kit agent: ${printable(read.error)}`);
        return unreadable(read.error) ? EXIT.environment : EXIT.usage;
      }
      result = await checkContribution({
        repository: options.repository,
        claim: read.claim,
        head: options.head,
        number: options["pull-request"] === undefined ? undefined : Number(options["pull-request"]),
        evidence: options.evidence.map((path) => ({
          path,
          expected: { repository: options.repository, ...(options.head ? { sha: options.head } : {}) },
        })),
        root: clone,
        env,
        readers: injected,
        loadGrants,
      });
    } else {
      result = await planContribution({
        repository: options.repository,
        task: {
          issue: options.issue === undefined ? null : Number(options.issue),
          kind: options.kind,
          scope: options.scope,
          branch: options.branch,
        },
        root: clone,
        env,
        readers: injected,
        loadGrants,
      });
    }
    const command = options.check !== undefined ? "check" : "plan";
    const document = { version: contractOf("agent-plan"), command, ...result.document };
    if (options.json) {
      out(jsonText(document));
    } else if (command === "plan") {
      out(printable(document.ok ? "contract: accepted" : "contract: rejected"));
      if (document.contract) {
        out(printable(`  base: ${document.contract.base.ref} ${document.contract.base.sha}`));
        const required = document.contract.verification.required;
        out(
          printable(
            `  verification: ${required.mode} (${required.basis}): ${required.jobs.join(", ") || "no planned job"}`
          )
        );
      }
      for (const text of document.problems) out(`  problem: ${printable(text)}`);
      for (const text of document.notes) out(`  note: ${printable(text)}`);
    } else {
      out(
        printable(
          `${document.ok ? "pass" : "fail"}: consistency ${document.consistency ?? "unknown"}, freshness ${document.freshness ?? "unknown"}, recomputation ${document.recomputation ?? "unknown"}`
        )
      );
      for (const text of document.problems) out(`  problem: ${printable(text)}`);
      for (const text of document.notes) out(`  note: ${printable(text)}`);
    }
    return result.exit;
  }
  if (options.command === "check") {
    const { exit, document } = await agentCheck({
      repository: options.repository,
      number: options.number,
      root: clone,
      env,
      loadGrants,
      readers: {
        grants: grantsReader ?? apiGrantsReader({ token }),
        context: reads,
        activity: activityReader ?? apiActivityReader({ token }),
      },
    });
    if (options.json) {
      out(jsonText(document));
    } else {
      out(
        printable(
          `${document.verdict}: pull request #${options.number}${document.classification ? ` (${document.classification.classification})` : ""}`
        )
      );
      for (const item of document.decisions ?? []) {
        // A push made while no pull request was open is judged by the audited pull request's kind:
        // a conditional judgement, said in the text as the JSON says it (#126 review).
        const basis =
          item.kindFrom === "audited-pull-request"
            ? " (judged by this pull request's kind: no pull request was open on the head when it landed)"
            : "";
        out(
          printable(
            `  step ${item.step}: ${item.decision}${item.action ? ` ${item.action}` : ""}: ${item.reason}${basis}`
          )
        );
      }
      // Whether step 7 judged the change, apart from the base it read: `cumulative.decision` is
      // "evaluated" only when the evaluator ran for at least one updater, even if a later pass left
      // its result unknown (#126 review).
      if (document.cumulative?.decision === "evaluated" && document.cumulative.base?.sha)
        out(printable(`  step 7 evaluated against the current base ${document.cumulative.base.sha}`));
      else if (document.cumulative?.decision === "opening")
        out("  step 7: no agent push landed while the pull request was open; the opening's decision stands");
      else if (document.cumulative?.base?.sha)
        out(printable(`  step 7 not evaluated (the current base read was ${document.cumulative.base.sha})`));
      for (const text of document.notes) out(`  note: ${printable(text)}`);
    }
    return exit;
  }
  const notes = [];
  const note = (text) => notes.push(printable(text));

  // The grants and the base are always the default branch's tip: the current policy. A pull
  // request's base can be any older commit (a closed one's is frozen), so `--pull-request` names
  // only the target, never where the grants are read.
  const loaded = await loadGrants({
    repository: options.repository,
    trust: { kind: "default-branch" },
    reader: grantsReader ?? apiGrantsReader({ token }),
  });
  if (loaded.status !== "loaded" && loaded.status !== "absent") {
    note(`the grants are ${loaded.status}${loaded.reason ? `: ${loaded.reason}` : ""}`);
    for (const problem of loaded.problems.slice(0, 20)) note(`grants ${problem.pointer || "/"}: ${problem.message}`);
  }
  // The repository the grants govern, and the commit they were read at, from the loader.
  const governed = loaded.source?.redirectedFrom ?? loaded.source;
  const base = await baseOf(reads, options.repository, governed?.commit, options.configPath);
  if (base.unknown) note(`the base's policy paths are unknown: ${base.unknown}`);
  if (base.configUnknown) note(`the config path is unknown: ${base.configUnknown}`);
  const configPath = base.unknown ? undefined : (base.configPath ?? undefined);
  const resultJob = base.unknown || base.configPath === null ? null : resultJobOf(base.config);
  const identity = await actorOf(reads);
  if (identity.unknown) note(`the identity is unknown: ${identity.unknown}`);

  let objects = options.paths.map((path) => ({ old: null, new: path }));
  if (options.base !== undefined) {
    const from = commitOf(clone, options.base);
    const to = commitOf(clone, options.head);
    // The change starts from a commit in the history of the default branch the grants were read
    // at: not one of another clone, a fork, or a branch that already carries the agent's work.
    let bound = false;
    if (from) {
      try {
        bound = (await reads.ancestor(options.repository, from, governed?.commit)) === true;
      } catch {
        bound = false;
      }
    }
    const diff = !(from && to)
      ? { unknown: "--base or --head isn't a commit in the clone" }
      : !bound
        ? { unknown: `--base isn't in the history of ${options.repository}'s default branch` }
        : configPath === undefined
          ? { unknown: "the config path is unknown, so its lint key can't be read" }
          : objectsBetween(clone, from, to, { configPath, resultJob });
    if (diff.unknown) {
      note(`the changed objects are unknown: ${diff.unknown}`);
      objects = "unknown";
    } else {
      objects = [...objects, ...diff.objects];
    }
  }
  // The kind's envelope sources, at the commit the grants and the base's policy paths were read
  // at, as agent plan, draft and publish resolve them (#27): without them a sourced kind (tests,
  // adr, infrastructure, database-migration) has an empty envelope here and nowhere else.
  const envelope = envelopeAtBase({ clone, commit: governed?.commit, base, kind: options.kind });
  for (const text of envelope.notes) note(text);
  const context = {
    repository: { id: governed?.repository?.id },
    actor: identity.actor ?? undefined,
    target: await targetOf(options.action, options, {
      reader: reads,
      root: clone,
      // Only grants that loaded name an App whose pull request this could be.
      grants: loaded.status === "loaded" ? loaded.policy : null,
    }),
    configPath,
    envelopeSources: envelope.sources,
  };
  // The ci-kit that decided, when it runs as a pinned action: recorded, never read for the decision.
  const implementation = verifierImplementation(env);
  const record = authorize(
    policyFromLoad(loaded, base.unknown ? "unknown" : { workflows: base.workflows }),
    context,
    { action: options.action, kind: options.kind, objects },
    { implementation }
  );
  const ok = record.decision === "allow";
  if (options.json) {
    out(jsonText({ version: contractOf("agent"), ok, command: "authorize", authorization: record, notes }));
  } else {
    const head = ok
      ? `allow: ${record.rule.agent} may ${record.action}${record.rule.kind ? ` (${record.rule.kind})` : ""}`
      : `deny: ${record.reason} (step ${record.step}): ${record.detail}`;
    out(printable(head));
    if (record.fact) out(`  fact: ${printable(record.fact)}`);
    if (record.capability) out(`  capability: ${printable(record.capability)}`);
    for (const path of record.paths) out(`  path: ${printable(path)}`);
    for (const text of notes) out(`  note: ${text}`);
  }
  return ok ? EXIT.ok : EXIT.findings;
}
