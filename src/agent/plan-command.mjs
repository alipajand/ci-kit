/**
 * `ci-kit agent plan` (R14): the contribution contract for a task, derived from trusted reads, and
 * `ci-kit agent plan --check`, which recomputes a submitted contract and reports consistency,
 * freshness, the scope of the change, each evidence level and the protected verifier's
 * recomputation, each as its own result (src/agent/contribution.mjs holds the pure parts).
 *
 * Read-only. Every derived field comes from the default branch's tip, read through the API (the
 * grants, the base's workflows and config, CODEOWNERS), from the clone at that commit (the
 * workspace and component graph) and from the token's own identity. No option names a grants or
 * policy source, an identity or a base: a caller can't widen what is allowed.
 *
 * Without a pinned verifier App in trusted policy (none is read in this version), recomputation
 * is `not-active` when no verifier check run is on the head, and `unknown` when one is: it is never
 * `pass`. Evidence provenance (level 4) is always `unknown`.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { jsonText } from "../cli.mjs";
import { parseConfig } from "../config.mjs";
import { isPlainBranch } from "../github.mjs";
import { changeGraph } from "../explain.mjs";
import { verifierImplementation } from "../implementation.mjs";
import { CODEOWNERS_PATHS, ownersFor } from "../settings.mjs";
import { ownersOf, withDependents } from "../workspaces.mjs";
import { authorizationJson, authorize, policyFromLoad } from "./authorize.mjs";
import { declaredKind } from "./check.mjs";
import { resolveEnvelopeSources } from "./envelope.mjs";
import {
  buildContribution,
  checkVerdict,
  evidenceLevels,
  freshnessOf,
  recomputationFor,
  requiredOf,
} from "./contribution.mjs";
import { actorOf, appMappingOf, baseOf, listAtCommit, objectsBetween, protectionOf, resultJobOf } from "./context.mjs";
import { classifyIdentity } from "./classify.mjs";
import { loadGrantsHistory } from "./history.mjs";
import { UNESTABLISHED, headCheck, nameWitness } from "./replay.mjs";
import { gitBlobId, sha256, strictJsonCheck, taxonomyBinding } from "./grants.mjs";
import { allows, entriesIntersect, parseScope, scopeWithin } from "./scope.mjs";
import { encodingOf, ignoreLinesFact } from "./facts.mjs";
import { raisedBy } from "./findings/index.mjs";
import { kindOf, pathClassifier, pathKey, policyGlobs } from "./taxonomy.mjs";
import { couldMatch, postChange, preChange, scopeProblem, shapeOf } from "./verification.mjs";

const { version: CI_KIT_VERSION } = createRequire(import.meta.url)("../../package.json");

/** The largest contract or evidence file `--check` reads. */
export const PLAN_FILE_LIMIT = 1024 * 1024;

/**
 * Whether a contract, saved as ci-kit prints it with the newline a tool such as `jq .contract`
 * adds, is a file `--check` and the next import read: at most PLAN_FILE_LIMIT bytes (#128 review).
 */
export const contractFits = (contract) => new TextEncoder().encode(`${jsonText(contract)}\n`).length <= PLAN_FILE_LIMIT;

const decoder = new TextDecoder("utf-8", { fatal: true });
const FS = Object.freeze({ openSync, fstatSync, readSync, closeSync });
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * A file's bytes, bounded and regular, or `{ error }`. Like every file named on the command line it
 * is read where it points, but through one descriptor (#128 review): opened without blocking, so a
 * named pipe can't hang the read; judged by that descriptor, so a path swapped after the check
 * isn't the one read; and read to at most one byte past the limit, whatever the size said, so a
 * file that grows, or one whose size the system reports as 0 (`/proc`), is refused, not read whole.
 * `fs` is the file system calls, which tests replace.
 */
export function readBounded(path, { fs = FS } = {}) {
  const tooLarge = { error: `${path} is larger than ${PLAN_FILE_LIMIT} bytes` };
  try {
    const fd = fs.openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { error: `${path} isn't a regular file` };
      if (stat.size > PLAN_FILE_LIMIT) return tooLarge;
      const bytes = new Uint8Array(PLAN_FILE_LIMIT + 1);
      let total = 0;
      for (;;) {
        const read = fs.readSync(fd, bytes, total, bytes.length - total, null);
        if (read === 0) break;
        total += read;
        if (total > PLAN_FILE_LIMIT) return tooLarge;
      }
      return { bytes: bytes.slice(0, total) };
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return { error: `${path} can't be read (${error.code ?? "error"})` };
  }
}

/** A contract file, parsed strictly (UTF-8, no duplicate keys): `{ claim }` or `{ error }`. */
export function readClaim(path) {
  const read = readBounded(path);
  if (read.error) return read;
  let text;
  try {
    text = decoder.decode(read.bytes);
  } catch {
    return { error: "the contract isn't UTF-8" };
  }
  // The parser's diagnostic can quote the file (a repeated key, a token JSON.parse shows): only
  // its offset is reported, so the error is the same whatever the file holds (#128 review).
  const problem = strictJsonCheck(text);
  if (problem) {
    const { offset } = problem;
    return { error: `the contract isn't strict JSON${offset === null ? "" : ` (at offset ${offset})`}` };
  }
  return { claim: JSON.parse(text) };
}

/** The workspaces and components the scope can reach, with their dependents. */
function affectedOf(entries, graph, unknown) {
  const reached = new Set();
  for (const entry of entries) {
    if (entry.form === "exact") {
      // ownersOf gives the workspaces themselves: their names are what withDependents follows.
      for (const ws of ownersOf(graph, entry.path)) reached.add(ws.name);
      continue;
    }
    const { prefix } = shapeOf(entry);
    for (const ws of graph) {
      const root = ws.dir === "" ? "" : `${ws.dir}/`;
      if (root.startsWith(prefix) || prefix.startsWith(root)) reached.add(ws.name);
    }
  }
  const all = withDependents(graph, [...reached]);
  const byName = new Map(graph.map((ws) => [ws.name, ws]));
  const names = [...all].sort();
  return {
    workspaces: names.filter((name) => !byName.get(name)?.ecosystem),
    components: names.filter((name) => byName.get(name)?.ecosystem),
    uncertain: unknown.length > 0,
  };
}

/** The code owners of every scope entry: an exact path's, or every line that could reach an entry. */
function reviewOf(entries, codeowners) {
  if (codeowners === null) return [];
  return entries.map((entry) => {
    if (entry.form === "exact") return { path: entry.text, owners: ownersFor(codeowners, entry.path).sort() };
    // A directory or suffix entry: the union of every line's owners. More reviewers, never fewer.
    const owners = new Set();
    for (const raw of codeowners.split("\n")) {
      const line = raw.replace(/\s+#.*$/, "").trim();
      if (!line || line.startsWith("#")) continue;
      for (const name of line.split(/\s+/).slice(1)) owners.add(name);
    }
    return { path: entry.text, owners: [...owners].sort() };
  });
}

/** CODEOWNERS at `commit`, in GitHub's order: `{ path, text, digest }`, `{ absent }` or `{ unknown }`. */
async function codeownersAt(reads, repository, commit) {
  for (const path of CODEOWNERS_PATHS) {
    try {
      const file = await reads.file(repository, commit, path);
      if (file === null) continue;
      if (!COMMIT.test(file.blob ?? "") || gitBlobId(file.bytes, file.blob.length) !== file.blob) {
        return { unknown: `${path}'s bytes don't match its blob id` };
      }
      return { path, text: decoder.decode(file.bytes), digest: sha256(file.bytes) };
    } catch (error) {
      return { unknown: `${path} can't be read (${error?.status ?? "error"})` };
    }
  }
  return { absent: true };
}

/**
 * Every derived field of a contract for `task` (`{ issue, kind, scope, branch }`), read now:
 * `{ derived, problems, notes, context }`, or `{ exit, notes }` when the grants are invalid (3) or
 * unreadable (4). `identityOverride` replaces the caller's identity (`--check --pull-request`, where
 * the contract's identity is bound to the pull request's agent identities instead).
 */
export async function derive({ repository, task, root, env, readers, loadGrants, identityOf }) {
  const notes = [];
  const problems = [];
  const loaded = await loadGrants({ repository, trust: { kind: "default-branch" }, reader: readers.grants });
  if (loaded.status === "invalid" || loaded.status === "unreadable") {
    notes.push(`the grants are ${loaded.status}${loaded.reason ? `: ${loaded.reason}` : ""}`);
    for (const problem of loaded.problems ?? []) notes.push(`grants ${problem.pointer || "/"}: ${problem.message}`);
    return { exit: loaded.status === "invalid" ? 3 : 4, notes };
  }
  const governed = loaded.source?.redirectedFrom ?? loaded.source;
  const commit = governed?.commit;
  const ref = governed?.ref;
  const base = await baseOf(readers.context, repository, commit, undefined);
  if (base.unknown) notes.push(`the base's policy paths are unknown: ${base.unknown}`);
  if (base.configUnknown) notes.push(`the config path is unknown: ${base.configUnknown}`);
  let config = null;
  const configFile = base.config ?? null;
  if (
    configFile &&
    COMMIT.test(configFile.blob ?? "") &&
    gitBlobId(configFile.bytes, configFile.blob.length) === configFile.blob
  ) {
    try {
      config = parseConfig(decoder.decode(configFile.bytes), base.configPath);
    } catch (error) {
      notes.push(`the base's config can't be read: ${error.message}`);
    }
  } else if (!base.unknown) {
    notes.push("the base's config wasn't read and checked against its blob id");
  }
  const parsed = parseScope(task.scope);
  let graph = [];
  let unknown = [];
  let graphUnknown = null;
  if (config) {
    try {
      ({ graph, unknown } = changeGraph(root, config, commit, commit, { isolated: true }));
    } catch (error) {
      graphUnknown = `the clone can't read the base's graph at ${commit} (${error.message})`;
      notes.push(graphUnknown);
    }
  }
  const floor = kindOf(task.kind)?.floor ?? "full";
  // The kind's envelope sources at the base: test directories, adapter roots, config directories.
  // One read as empty adds nothing, so its kind's paths stay outside the envelope; one that can't
  // be read is unknown. The listing ignores the caller's GIT_* variables, as on every path (#27).
  const envelope = resolveEnvelopeSources({
    kind: task.kind,
    config,
    graph: config && !graphUnknown ? graph : null,
    graphUnknown: unknown,
    listFiles: () => listAtCommit(root, commit),
  });
  notes.push(...envelope.notes);
  const envelopeSources = envelope.sources;
  let pre;
  if (config === null || graphUnknown) {
    // Nothing can be planned without the base's config and graph: everything runs. With the config
    // known, "everything" is every job it configures; without it, no job can be named, and a
    // contract that lists none would read as needing nothing (#128 review).
    pre = config
      ? {
          mode: "full",
          basis: "full",
          jobs: Object.fromEntries(Object.keys(config.jobs).map((j) => [j, true])),
          alwaysRun: config.alwaysRun,
        }
      : { mode: "full", basis: "full", jobs: {}, alwaysRun: [] };
    if (config === null)
      problems.push("the base's config wasn't read, so the jobs full verification runs can't be listed");
    const problem = scopeProblem(task.scope, task.kind);
    if (problem) problems.push(problem);
  } else {
    pre = preChange(config, { scope: task.scope, kind: task.kind, baseRef: ref, workspaces: graph, unknown });
    if (pre.error) {
      problems.push(pre.error);
      pre = {
        mode: "full",
        basis: "full",
        jobs: Object.fromEntries(Object.keys(config.jobs).map((j) => [j, true])),
        alwaysRun: config.alwaysRun,
      };
    }
  }
  // The identity: the token's own, or (`--check --pull-request`) the contract's, once it is bound to
  // the pull request read under the trusted repository id.
  const identity = identityOf
    ? await identityOf({ name: repository, id: governed?.repository?.id }, loaded)
    : await actorOf(readers.context);
  if (identity.unknown) notes.push(`the identity is unknown: ${identity.unknown}`);
  const actor = identity.actor ?? null;
  const entries = parsed.entries;
  // The actions the contribution needs: draft.local, and the remote ones when it leaves the machine.
  // A kind that changes no path (issue, review) needs `comment` instead, on the task's issue or, for
  // a review, the pull request it names: the path-free action R14 gives these kinds. Asked to change
  // a path or leave the machine as well, it is also held to the path actions, which deny it.
  const pathFree = floor === "none";
  const changes = !pathFree || entries.length > 0 || Boolean(task.branch);
  const actions = [
    ...(pathFree ? ["comment"] : []),
    ...(changes ? ["draft.local", ...(task.branch ? ["branch.push-draft", "pr.open-draft"] : [])] : []),
  ];
  // The planned objects: each exact path, and for a directory or suffix entry a path inside it, so
  // the evaluator's own steps run (the whole entry is held to the grant by scopeWithin below). A
  // planned path is a regular file with no content yet: the change's real objects, with their modes
  // and content facts, are judged by `--check --head` and by revalidation before every write.
  // Its content facts are an empty new file's, computed as objectsBetween computes them; a planned
  // workflow or config can't have its effects known before the change, so they are unknown.
  const empty = new Uint8Array(0);
  const configKey = pathKey(base.configPath ?? ".github/ci-kit.json");
  const planned = (path) => {
    const key = pathKey(path);
    const policyContent =
      key.startsWith(".github/workflows/") || key === configKey || key === pathKey(".github/ci-kit.json");
    return {
      old: null,
      new: path,
      mode: { old: null, new: "100644" },
      content: {
        encoding: encodingOf(empty),
        ignoreLines: ignoreLinesFact(null, empty),
        lintKey: policyContent ? "unknown" : "unchanged",
        workflowEffects: policyContent ? "unknown" : [],
      },
    };
  };
  const objects = entries.map((entry) => {
    if (entry.form === "exact") return planned(entry.path);
    const { prefix, suffix } = shapeOf(entry);
    return planned(`${prefix}ci-kit-scope-probe${suffix}`);
  });
  const policy = policyFromLoad(loaded, base.unknown ? "unknown" : { workflows: base.workflows });
  const implementation = verifierImplementation(env);
  const capabilities = [];
  for (const action of actions) {
    const target =
      action === "branch.push-draft"
        ? {
            type: "branch",
            branch: task.branch,
            protected: await protectionOf(readers.context, repository, task.branch),
          }
        : action === "pr.open-draft"
          ? { type: "pull-request", draft: true }
          : action === "comment"
            ? { type: task.kind === "review" ? "pull-request" : "issue", number: task.issue ?? undefined }
            : { type: "local" };
    const record = authorize(
      policy,
      {
        repository: { id: governed?.repository?.id },
        actor: actor ?? undefined,
        target,
        configPath: base.configPath ?? undefined,
        envelopeSources,
      },
      { action, kind: task.kind, objects },
      { implementation }
    );
    capabilities.push({
      contract: "ci-kit.authorization/v1",
      action,
      decision: record.decision,
      digest: capabilityDigest(record),
    });
    if (record.decision !== "allow") {
      problems.push(`${action} is denied: ${record.reason} (step ${record.step}): ${record.detail}`);
      continue;
    }
    // A path-free action has no scope to hold the entries to: it allows only when there are none.
    if (record.rule.scope === null) continue;
    const agent = loaded.policy?.agents?.find((item) => item.id === record.rule.agent);
    const scope = agent?.[record.rule.scope];
    const within = scope ? scopeWithin(entries, scope) : { within: false, outside: entries.map((e) => e.text) };
    if (!within.within)
      problems.push(`${action}: scope entries outside the ${record.rule.scope} grant: ${within.outside.join(", ")}`);
  }
  const codeowners = await codeownersAt(readers.context, repository, commit);
  if (codeowners.unknown) notes.push(`CODEOWNERS: ${codeowners.unknown}`);
  const policies = [
    {
      kind: "agent-grants",
      path: loaded.source?.path ?? ".github/ci-kit-agents.json",
      source: "base",
      digest: loaded.digest ?? null,
    },
    ...(base.configPath
      ? [
          {
            kind: "config",
            path: base.configPath,
            source: "base",
            digest: configFile ? sha256(configFile.bytes) : null,
          },
        ]
      : []),
    {
      kind: "codeowners",
      path: codeowners.path ?? ".github/CODEOWNERS",
      source: "base",
      digest: codeowners.digest ?? null,
    },
  ];
  // What a directory or suffix entry can't hold however it is granted: every always-denied or
  // grantable-policy glob it could reach, denied per object at every write. An exact entry is
  // classed exactly, and an exact policy path (kind ci) is a policy change.
  let exclusions = [];
  let policyChange = false;
  if (base.unknown || !Array.isArray(base.workflows)) {
    exclusions = ["**"];
    notes.push("the base's policy paths are unknown, so every path in scope is excluded");
  } else {
    // A base workflow that isn't UTF-8 can't be classed (the evaluator reads it as unknown too):
    // its policy paths are unknown, never a thrown error (#128 review).
    let workflowTexts = null;
    try {
      workflowTexts = base.workflows.map((file) => decoder.decode(file.bytes));
    } catch {
      workflowTexts = null;
    }
    if (workflowTexts === null) {
      exclusions = ["**"];
      notes.push("a base workflow isn't UTF-8, so its policy paths are unknown and every path in scope is excluded");
    }
    const configPath = base.configPath ?? ".github/ci-kit.json";
    const { known, globs } =
      workflowTexts === null ? { known: false, globs: [] } : policyGlobs({ configPath, workflowTexts });
    if (!known) exclusions = ["**"];
    else {
      const reached = new Set();
      // The grants' own always-denied entries too, matched as the evaluator matches them (folded):
      // the evaluator denies each at every write, so the contract names them (#128 review).
      const alwaysDenied = loaded.policy?.alwaysDenied ?? [];
      for (const entry of entries.filter((item) => item.form !== "exact")) {
        const { prefix, suffix } = shapeOf(entry);
        const folded = { prefix: pathKey(prefix), suffix: pathKey(suffix) };
        for (const glob of globs) if (couldMatch(glob, folded)) reached.add(glob);
        for (const denied of alwaysDenied) if (entriesIntersect(entry, denied)) reached.add(pathKey(denied.text));
      }
      exclusions = [...reached].sort();
    }
    if (workflowTexts !== null) {
      const classOf = pathClassifier({ configPath, workflowTexts });
      policyChange = entries.some(
        (entry) => entry.form === "exact" && classOf(entry.path).class === "grantable-policy"
      );
    }
  }
  const binding = taxonomyBinding();
  const derived = {
    repository: { name: repository, id: governed?.repository?.id ?? 0 },
    base: { ref: ref ?? "", sha: commit ?? "" },
    ciKit: { version: CI_KIT_VERSION, commit: implementation?.commit ?? null },
    taxonomy: { version: binding.version ?? "ci-kit.agent-taxonomy/v1", digest: binding.digest },
    policies,
    identity: actor
      ? { type: actor.type, id: actor.type === "app" ? actor.appId : actor.id, authenticated: true }
      : "unknown",
    capabilities,
    affected: graphUnknown ? { workspaces: [], components: [], uncertain: true } : affectedOf(entries, graph, unknown),
    required: requiredOf(pre, floor),
    exclusions,
    review: reviewOf(entries, codeowners.text ?? null),
    policyChange,
  };
  if (codeowners.unknown) problems.push("CODEOWNERS can't be read, so review.required can't be derived");
  if (actor === null) problems.push("the identity is unknown, so no capability can be decided for it");
  return {
    derived,
    problems,
    notes,
    context: {
      loaded,
      base,
      config,
      commit,
      ref,
      governed,
      policy,
      implementation,
      actor,
      graph,
      unknown,
      pre,
      envelopeSources,
    },
  };
}

/**
 * A decision record's digest for the contract, without where the identity was authenticated from:
 * the same identity decided the same way digests the same whether its token (`agent plan`) or the
 * pull request it opened (`--check --pull-request`) established it. The actor's id and type, the
 * decision, its reason, rule, paths and objects all stay in.
 */
export function capabilityDigest(record) {
  const actor = record.actor && typeof record.actor === "object" ? { ...record.actor } : record.actor;
  if (actor && typeof actor === "object") delete actor.via;
  const digests = record.digests && typeof record.digests === "object" ? { ...record.digests, context: null } : null;
  return sha256(new TextEncoder().encode(authorizationJson({ ...record, actor, digests })));
}

/** The contract for a task: `{ exit, document }`. */
export async function planContribution({ repository, task, root, env, readers, loadGrants }) {
  const result = await derive({ repository, task, root, env, readers, loadGrants });
  if (result.exit)
    return { exit: result.exit, document: { ok: false, contract: null, problems: [], notes: result.notes } };
  const contract = buildContribution({ derived: result.derived, task: taskOf(task) });
  // A contract `--check` can't read isn't accepted: a scope repeated past the read budget, say,
  // which planning reads once but the contract keeps as given (#128 review).
  if (!contractFits(contract))
    result.problems.push(`the contract would be larger than the ${PLAN_FILE_LIMIT} bytes --check reads`);
  const ok = result.problems.length === 0;
  return { exit: ok ? 0 : 1, document: { ok, contract, problems: result.problems, notes: result.notes } };
}

const taskOf = (task) => ({
  issue: task.issue === undefined || task.issue === null ? null : { number: task.issue },
  kind: task.kind,
  scope: [...task.scope],
  ...(task.branch ? { branch: task.branch } : {}),
});

/**
 * `--check`: recompute the contract `claim` and compare. `head` (with `--head`) is the change to
 * hold to the scope; `number` (with `--pull-request`) binds the identity, the kind and freshness
 * to the pull request; `evidence` are evidence files with what the reader expects of each.
 */
export async function checkContribution({
  repository,
  claim,
  head,
  number,
  evidence = [],
  root,
  env,
  readers,
  loadGrants,
  assumptions = UNESTABLISHED,
}) {
  const notes = [];
  const problems = [];
  if (claim === null || typeof claim !== "object" || Array.isArray(claim)) {
    return { exit: 1, document: { ok: false, problems: ["the contract isn't a JSON object"], notes } };
  }
  const declaredBranch = claim.task?.branch;
  if (declaredBranch !== undefined && !(typeof declaredBranch === "string" && isPlainBranch(declaredBranch))) {
    problems.push("task.branch isn't a plain branch name");
  }
  const task = {
    issue: claim.task?.issue?.number ?? null,
    kind: claim.task?.kind,
    scope: Array.isArray(claim.task?.scope) ? claim.task.scope : [],
    // A branch that isn't plain is never read or decided for: it would name another API path.
    branch: typeof declaredBranch === "string" && isPlainBranch(declaredBranch) ? declaredBranch : undefined,
  };
  let pullFacts;
  let pullRepo;
  const identityOf =
    number === undefined
      ? undefined
      : async (repo, loaded) => {
          const read = Number.isSafeInteger(repo.id)
            ? await readers.activity.pullRequest(repo, number)
            : { status: "unknown", reason: "the repository's id wasn't read" };
          if (read.status !== "complete") {
            pullFacts = null;
            problems.push(`the pull request can't be read: ${read.reason}`);
            return { actor: null, unknown: "the pull request wasn't read" };
          }
          const pull = read.pull;
          pullFacts = { baseRef: pull.base?.ref, head: pull.head?.sha };
          if (pull.sameRepository === true) pullRepo = repo;
          // The pull request is the contract's: its head is the branch the contract planned, in this
          // repository (a fork's branch was never pushed under the grant's branch rules).
          if (pull.sameRepository !== true) problems.push("the pull request's head isn't in this repository");
          if (task.branch === undefined) problems.push("the contract plans no branch, so no pull request is its");
          else if (pull.head?.ref !== task.branch) problems.push("the pull request's head branch isn't the contract's");
          const kind = declaredKind(pull);
          if (kind.status !== "complete") problems.push(`the pull request's kind: ${kind.reason}`);
          else if (kind.kind !== task.kind) problems.push("the pull request's declared kind isn't the contract's");
          // The contract's identity is bound to the pull request's opener, by the identifier GitHub
          // authenticates: the author's user id, or the App it was opened through.
          const identity = claim?.agent?.identity;
          const bound =
            identity !== "unknown" &&
            ((identity?.type === "user" && pull.author?.type === "User" && pull.author.id === identity.id) ||
              (identity?.type === "app" && pull.app?.appId === identity.id));
          if (!bound) {
            problems.push("the contract's identity didn't open the pull request");
            return { actor: null, unknown: "the contract's identity isn't bound to the pull request" };
          }
          if (identity.type === "user") {
            return { actor: { type: "user", id: identity.id, authenticatedBy: "pull-request-author" } };
          }
          // An App is an actor the evaluator can match only through its grants entry, once that
          // entry's mapping (its slug and bot account) is confirmed through GitHub now, as R15's
          // agent check confirms it (#128 review). No single entry, a mismatch or a failed read is
          // unknown: the capabilities are then decided for no identity.
          const apps = (loaded?.policy?.agents ?? []).filter(
            (agent) => agent.identity.type === "app" && agent.identity.appId === identity.id
          );
          if (apps.length !== 1) return { actor: null, unknown: "the App isn't exactly one entry of the grants" };
          const entry = apps[0].identity;
          const mapping = await appMappingOf(readers.context, entry);
          if (mapping !== true) {
            return {
              actor: null,
              unknown:
                mapping === false
                  ? "the App's mapping in the grants isn't GitHub's"
                  : "the App's mapping couldn't be confirmed through GitHub",
            };
          }
          return {
            actor: {
              type: "app",
              appId: entry.appId,
              appSlug: entry.appSlug,
              botUserId: entry.botUserId,
              mapping: "verified",
              authenticatedBy: "pull-request-app",
            },
          };
        };
  const result = await derive({ repository, task, root, env, readers, loadGrants, identityOf });
  // Every agent push to the head is the contract's identity's (R14, "Before and after a pull request
  // exists"; R15 agent check steps 1 and 6). The content check below judges what the head holds, not
  // who pushed it, so it can't stand in for this (#113 review, finding A).
  let pushes;
  if (number !== undefined) {
    pushes =
      pullRepo === undefined || task.branch === undefined || result.context?.loaded?.status !== "loaded"
        ? { status: "unknown", reasons: ["the pull request's pushes weren't read"] }
        : await bindPushes({
            claim,
            loaded: result.context.loaded,
            repo: pullRepo,
            branch: task.branch,
            head,
            readers,
            assumptions,
          });
    if (pushes.status === "deny")
      problems.push(`a push to the head isn't the contract's identity's: ${pushes.reasons.join("; ")}`);
    else if (pushes.status === "unknown")
      problems.push(
        `not every push to the head is shown to be the contract's identity's: ${pushes.reasons.join("; ")}`
      );
  }
  if (result.exit) return { exit: result.exit, document: { ok: false, problems, notes: result.notes } };
  notes.push(...result.notes);
  problems.push(...result.problems);
  const { context } = result;

  // The change, held to the scope and judged by the evaluator over its actual objects.
  let after;
  if (head !== undefined) {
    const objects =
      COMMIT.test(context.commit ?? "") && configPathKnown(context)
        ? objectsBetween(root, context.commit, head, {
            configPath: context.base.configPath,
            resultJob: resultJobOf(context.base.config),
          })
        : { unknown: "the base's config path isn't known" };
    if (objects.unknown) {
      problems.push(`the change can't be read: ${objects.unknown}`);
    } else {
      const entries = parseScope(task.scope).entries;
      const outside = objects.objects
        .flatMap((object) => [object.old, object.new])
        .filter((path) => typeof path === "string" && !allows(entries, path));
      if (outside.length > 0)
        problems.push(`paths outside task.scope: ${[...new Set(outside)].sort().slice(0, 20).join(", ")}`);
      const actor = context.actor;
      // A contract that names a branch is checked as the push it plans; one with none planned only
      // a local draft (draft.local), so its change is judged as that, on a local target (#128 review).
      // A kind that changes no path passes with no change, and any change is judged as a draft,
      // which its empty envelope denies.
      const action = task.branch ? "branch.push-draft" : "draft.local";
      const pathFree = kindOf(task.kind)?.floor === "none";
      const record =
        pathFree && objects.objects.length === 0
          ? null
          : authorize(
              context.policy,
              {
                repository: { id: context.governed?.repository?.id },
                actor: actor ?? undefined,
                target: task.branch
                  ? {
                      type: "branch",
                      branch: task.branch,
                      protected: await protectionOf(readers.context, repository, task.branch),
                    }
                  : { type: "local" },
                configPath: context.base.configPath ?? undefined,
                envelopeSources: context.envelopeSources,
              },
              { action, kind: task.kind, objects: objects.objects },
              { implementation: context.implementation }
            );
      if (record !== null && record.decision !== "allow")
        problems.push(`the change is denied: ${record.reason} (step ${record.step}): ${record.detail}`);
      // After the change: the union of the contract's requirement, the floors of every kind the
      // change touches and the actual change's plan. A change that needs more than the contract
      // planned fails: the contract understated it, and a narrower plan is never accepted.
      if (context.config && context.pre && !context.pre.error) {
        const changedFiles = [
          ...new Set(
            objects.objects.flatMap((object) => [object.old, object.new]).filter((p) => typeof p === "string")
          ),
        ].sort();
        // The change's plan reads the base's and the head's graphs together, as the plan action
        // does: a component root or an unreadable manifest only the head adds counts (#128 review).
        let changed;
        try {
          changed = changeGraph(root, context.config, context.commit, head, { isolated: true });
        } catch (error) {
          changed = { error: error.message };
          problems.push(`the change's graph can't be read at --head (${error.message})`);
        }
        const computed = postChange(context.config, {
          required: context.pre,
          kind: task.kind,
          changedFiles,
          baseRef: context.ref,
          workspaces: changed.error ? context.graph : changed.graph,
          unknown: changed.error ? context.unknown : changed.unknown,
        });
        const selected = (plan) =>
          Object.keys(plan.jobs ?? {})
            .filter((job) => plan.jobs[job])
            .sort();
        after = { mode: computed.mode, jobs: selected(computed), floors: computed.floors };
        const planned = new Set(selected(context.pre));
        const more = after.jobs.filter((job) => !planned.has(job));
        if (computed.mode === "full" && context.pre.mode !== "full") {
          problems.push(
            `the change needs full verification, which the contract doesn't plan (floors: ${after.floors.join(", ")})`
          );
        } else if (more.length > 0) {
          problems.push(`the change needs jobs the contract doesn't plan: ${more.join(", ")}`);
        }
      } else {
        notes.push("the after-change requirement can't be computed without the base's config and graph");
      }
    }
  }

  // Each of the contract identity's own pushes, held to the contract over its own difference (#128
  // review): the head's content can be in scope after a push that wasn't (a path added outside the
  // scope and removed again), and a report on the head must not stand for that push. A push whose
  // objects aren't in the clone, a force-push's discarded commit included, is unknown.
  if (pushes !== undefined && Array.isArray(pushes.own) && pushes.own.length > 0) {
    const checked =
      COMMIT.test(context.commit ?? "") && configPathKnown(context)
        ? await pushContent({
            own: pushes.own,
            base: context.commit,
            objectsOf: (from, to) =>
              objectsBetween(root, from, to, {
                configPath: context.base.configPath,
                resultJob: resultJobOf(context.base.config),
              }),
            scope: parseScope(task.scope).entries,
            judge: async (objects) =>
              authorize(
                context.policy,
                {
                  repository: { id: context.governed?.repository?.id },
                  actor: context.actor ?? undefined,
                  target: {
                    type: "branch",
                    branch: task.branch,
                    protected: task.branch ? await protectionOf(readers.context, repository, task.branch) : "unknown",
                  },
                  configPath: context.base.configPath ?? undefined,
                  envelopeSources: context.envelopeSources,
                },
                { action: "branch.push-draft", kind: task.kind, objects },
                { implementation: context.implementation }
              ),
          })
        : ["the contract identity's pushes can't be read: the base's config path isn't known"];
    problems.push(...checked);
  }

  // Each evidence document's levels, each its own result.
  const levels = [];
  for (const item of evidence) {
    // Evidence holds only for the head it names: a document checked against no commit, or against
    // another head than the one this report evaluates, is stale evidence (#128 review).
    if (head === undefined || item.expected?.sha !== head) {
      problems.push("an evidence document is checked only against --head, the commit this report evaluates");
      continue;
    }
    const read = readBounded(item.path);
    if (read.error) {
      problems.push(read.error);
      continue;
    }
    levels.push(
      evidenceLevels(read.bytes, evidenceExpectation(read.bytes, item.expected, { claim, head }), {
        execution: "unknown",
      })
    );
  }

  // The verifier's recomputation on the head: no App is pinned in trusted policy in this version.
  let recomputation = { result: "not-active", reason: "no head to read check runs for" };
  if (head !== undefined) {
    let runs = null;
    try {
      runs = await readers.context.checkRuns?.(repository, head, "ci-kit verify");
    } catch {
      runs = null;
    }
    recomputation = recomputationFor(runs ?? null, { baseSha: claim?.base?.sha, appId: 0 });
    if (recomputation.result === "unknown" && Array.isArray(runs) && runs.length > 0) {
      notes.push(
        "a verifier check run is on the head, but no verifier App is pinned in trusted policy: it can't count"
      );
    }
  }

  const recomputed = buildContribution({ derived: result.derived, task: taskOf(task) });
  // The tip is the default branch's, the one derive read the grants at, never the branch the
  // contract names: a contract planned on another branch, or for a default branch since renamed or
  // switched, is stale whatever that branch's tip is (#128 review).
  let tip;
  const defaultRef = typeof context.ref === "string" && context.ref !== "" ? context.ref : null;
  try {
    const sha = defaultRef === null ? null : await readers.grants.branchTip(repository, defaultRef);
    tip = COMMIT.test(sha ?? "")
      ? { sha }
      : { unknown: defaultRef === null ? "the default branch wasn't read" : "an unexpected branch tip" };
  } catch (error) {
    tip = { unknown: `${error?.status ?? "error"}` };
  }
  // The default branch can change after derive read it while the old branch keeps its tip: read the
  // repository again, after the tip, and take the tip only when it still names the branch and the
  // repository derive read (#128 review).
  if (tip.sha !== undefined) {
    try {
      const again = await readers.grants.repository(repository);
      if (again?.id !== context.governed?.repository?.id || again?.defaultBranch !== defaultRef) {
        tip = { unknown: "the repository's default branch changed while it was read" };
      }
    } catch (error) {
      tip = { unknown: `the repository couldn't be read again (${error?.status ?? "error"})` };
    }
  }
  const freshness = freshnessOf(claim, {
    tip,
    policies: recomputed.policies,
    binding: { ref: defaultRef, repositoryId: context.governed?.repository?.id ?? null },
    ...(number !== undefined ? { pull: pullFacts, head } : {}),
  });
  // Consistency is recomputed at the current tip: a contract for an older base is stale, and its
  // consistency can't be recomputed from a trusted source (no option names another base).
  const verdict = checkVerdict({
    claim,
    recomputed,
    freshness,
    recomputation,
    evidence: levels,
    problems,
  });
  const consistency = recomputed.base.sha === claim?.base?.sha ? verdict.consistency : "unknown";
  // The asserted findings only add: review, or full verification over the derived requirement.
  // They are reported, never compared, and they can't make a contract pass or fail.
  // Only an omitted list is empty: an explicit null isn't a list, and raises review (#128 review).
  const findings = raisedBy(claim?.findings === undefined ? [] : claim.findings);
  if (findings.malformed > 0)
    notes.push(`${findings.malformed} finding(s) aren't as an importer writes them; they raise review`);
  if (findings.verification === "full" && claim?.verification?.required?.basis !== "full") {
    notes.push("a finding raises verification to full, above the contract's derived requirement");
  }
  return {
    exit: verdict.ok ? 0 : 1,
    document: {
      ok: verdict.ok,
      consistency,
      freshness: verdict.freshness,
      recomputation: recomputation.result,
      evidence: levels,
      ...(after ? { after } : {}),
      ...(pushes ? { pushes: { status: pushes.status, reasons: pushes.reasons } } : {}),
      // What this report evaluated (#128 review): a report is point-in-time, and holds only for this
      // base, this head and this pull request. A consumer rejects it for any other head.
      checked: {
        base: COMMIT.test(context.commit ?? "") ? context.commit : null,
        head: head ?? null,
        pullRequest: number ?? null,
      },
      findings,
      problems: verdict.problems,
      notes,
    },
  };
}

/**
 * The pull request's pushes, bound to the contract's identity: the reads `pushBinding` judges. The
 * identity's entry, the grants file's history and each App entry's mapping are read as R15's
 * `agent check` reads them, and the head ref's activity, the branch's head and its pull requests.
 */
async function bindPushes({ claim, loaded, repo, branch, head, readers, assumptions }) {
  const current = loaded.policy;
  const history = await loadGrantsHistory({ load: loaded, reader: readers.grants });
  const mappings = new Map();
  for (const agent of current.agents) {
    if (agent.identity.type === "app")
      mappings.set(agent.identity.appSlug, await appMappingOf(readers.context, agent.identity));
  }
  const [activity, branchHead, pulls] = await Promise.all([
    readers.activity.activity(repo, { ref: `refs/heads/${branch}` }),
    readers.activity.head(repo, branch),
    readers.activity.pullsForHead(repo, branch),
  ]);
  return pushBinding({
    identity: claim?.agent?.identity,
    current,
    history,
    mappings,
    activity,
    branchHead,
    pulls,
    head,
    assumptions,
  });
}

/**
 * The contract identity's own pushes held to the contract (#128 review), each over its own
 * difference: `before` to `after`, a creation from `base`. Every old and new path must be inside the
 * scope, and the evaluator must allow the push as `branch.push-draft` for the contract's kind. A
 * deletion, or a push that changes nothing, writes no content. Returns the problems, one per push that fails or can't be read.
 */
export async function pushContent({ own, base, objectsOf, scope, judge }) {
  const problems = [];
  for (const push of own) {
    if (push.type === "branch_deletion") continue;
    const from = push.before === null || push.before === undefined ? base : push.before;
    if (!COMMIT.test(from ?? "") || !COMMIT.test(push.after ?? "")) {
      problems.push(`activity ${push.id}: the contract identity's push names no commit, so its change can't be read`);
      continue;
    }
    const objects = objectsOf(from, push.after);
    if (objects.unknown) {
      problems.push(`activity ${push.id}: the contract identity's push can't be read: ${objects.unknown}`);
      continue;
    }
    // A push that changes nothing (a branch created at the base, say) writes no content to judge.
    if (objects.objects.length === 0) continue;
    const outside = [
      ...new Set(
        objects.objects
          .flatMap((object) => [object.old, object.new])
          .filter((path) => typeof path === "string" && !allows(scope, path))
      ),
    ].sort();
    if (outside.length > 0) {
      problems.push(
        `activity ${push.id}: the contract identity's push changed paths outside task.scope: ${outside.slice(0, 20).join(", ")}`
      );
    }
    const record = await judge(objects.objects);
    if (record.decision !== "allow") {
      problems.push(
        `activity ${push.id}: the contract identity's push is denied: ${record.reason} (step ${record.step}): ${record.detail}`
      );
    }
  }
  return problems;
}

/**
 * Whether every agent push to the head branch is the contract's identity's: `{ status, reasons }`,
 * `bound`, `deny` or `unknown`. Pure.
 *
 * - The contract's identity must match exactly one current entry (a user by `userId`, an App by
 *   `appId`).
 * - The listing must be current: R15's head check, ending at `--head`.
 * - It must be the branch name's whole history: W1, which needs assumption A1. Without A1, which
 *   production doesn't establish, the binding is `unknown`: an aged-out push can't be shown to be
 *   the identity's.
 * - The grants file's history must be complete: a conflict in an unread version can't be seen.
 * - Each entry's actor is classified with the grants history. The contract's entry passes, and so
 *   does a person (R15 audits a person's push). Another current entry, or a revoked one, is a deny.
 *   An unmatched agent, or an actor that can't be classified, is `unknown`.
 *
 * Once the listing is shown current and complete, `own` lists the contract identity's own entries
 * (`{ id, type, before, after }`, oldest first), whose content `pushContent` holds to the contract.
 */
export function pushBinding({ identity, current, history, mappings, activity, branchHead, pulls, head, assumptions }) {
  const unknown = (reason) => Object.freeze({ status: "unknown", reasons: [reason] });
  const entries = (current?.agents ?? []).filter((agent) =>
    identity?.type === "user"
      ? agent.identity.type === "user" && agent.identity.userId === identity.id
      : identity?.type === "app" && agent.identity.type === "app" && agent.identity.appId === identity.id
  );
  if (entries.length !== 1) return unknown("the contract's identity isn't exactly one entry of the current grants");
  // A conflict in a version that wasn't read can't be seen, so no push can be shown bound.
  if (history?.status !== "complete") return unknown("the grants file's history wasn't read completely");
  const consistent = headCheck(activity, branchHead);
  if (consistent.status !== "complete") return unknown(consistent.reason);
  if (consistent.head !== head) return unknown("the head ref's newest activity doesn't end at --head");
  const witness = nameWitness({ activity, head: branchHead, pulls, assumptions });
  if (witness.status !== "complete")
    return unknown(`the branch's push history isn't shown complete: ${witness.reason}`);
  const denies = [];
  const unknowns = [];
  const own = [];
  for (const entry of [...activity.entries].reverse()) {
    const role = classifyIdentity({ via: "activity-actor", ...entry.actor }, { current, history, mappings });
    if (role.role === "person") continue;
    if (role.role === "current-agent") {
      if (role.entry !== entries[0].id) denies.push(`activity ${entry.id} is entry ${role.entry}'s`);
      else own.push(Object.freeze({ id: entry.id, type: entry.type, before: entry.before, after: entry.after }));
    } else if (role.role === "former-agent") {
      // Revocation removes authorization, not scrutiny (R15): a revoked identity's push is a deny.
      denies.push(`activity ${entry.id} is a revoked agent identity's`);
    } else if (role.role === "agent-unmatched") {
      unknowns.push(`activity ${entry.id} is an agent identity no single current entry matches`);
    } else {
      unknowns.push(`activity ${entry.id}'s actor couldn't be classified: ${role.reason}`);
    }
  }
  // The contract identity's own pushes, oldest first: `--check` holds each one's own difference to
  // the contract (#128 review). They are returned beside the binding, never printed.
  const mine = Object.freeze(own);
  if (denies.length > 0) return Object.freeze({ status: "deny", reasons: [...denies, ...unknowns], own: mine });
  if (unknowns.length > 0) return Object.freeze({ status: "unknown", reasons: unknowns, own: mine });
  return Object.freeze({ status: "bound", reasons: [], own: mine });
}

/**
 * What an evidence document must say to be evidence for this contract's change at `head` (#128
 * review): the repository, the contract's config digest, and the head. A `pull_request` run's
 * commit is GitHub's merge commit, which ci-kit can't recompute offline, so such a document binds
 * to the head through its pull request's head, and to the contract's base; any other run's commit
 * must be the head itself. The checks are consistency only (level 2): nothing here authenticates
 * who wrote the document.
 */
export function evidenceExpectation(bytes, expected = {}, { claim, head }) {
  let document = null;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    document = null;
  }
  const config = (Array.isArray(claim?.policies) ? claim.policies : []).find((p) => p?.kind === "config")?.digest;
  const common = { ...expected, ...(typeof config === "string" ? { configDigest: config } : {}) };
  if (document?.event === "pull_request") {
    return {
      ...common,
      sha: typeof document.commit === "string" ? document.commit : "",
      headSha: head,
      ...(typeof claim?.base?.sha === "string" ? { base: claim.base.sha } : {}),
    };
  }
  return { ...common, sha: head };
}

/** Whether the base's config path is known, so the change's objects can be read. */
const configPathKnown = (context) => !context.base.unknown && typeof context.base.configPath === "string";
