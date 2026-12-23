/**
 * What `ci-kit agent authorize` reads before it calls `authorize` (R15, "The evaluator" and
 * "Identity and attribution"): the authenticated identity, the target's state, the base's
 * workflows and config, and the changed objects with their content facts. Every read is a fact
 * or `unknown`; nothing is taken from the caller that GitHub or git can answer, and a read that
 * fails is never turned into a value.
 *
 * - Identity: `GET /user`, for a user token, gives the account's numeric `id` and `type`. Only a
 *   `User` is accepted. An App installation token can't read `GET /user`; its identity would come
 *   from the GraphQL `viewer`'s `databaseId`, which GitHub doesn't document for installation
 *   tokens, so until a recorded response confirms it an App's identity is `unknown` and every
 *   action denies. The caller can't name an identity.
 * - Branch protection: `GET /repos/{owner}/{repo}/branches/{branch}` (`protected`) and
 *   `GET /repos/{owner}/{repo}/rules/branches/{branch}` (rulesets). A branch that doesn't exist
 *   yet is protected when a ruleset covers it, and `unknown` otherwise: classic protection
 *   patterns can only be listed with admin access.
 * - A pull request: `GET /repos/{owner}/{repo}/pulls/{number}` (draft state, author).
 * - The base: every file in `.github/workflows` at the trusted commit, through the contents API
 *   with its blob id and bytes, and the config there for its `resultJob`.
 * - The changed objects: between two commits of the local clone, the base one in the history of
 *   the default branch's tip (`GET /repos/{owner}/{repo}/compare/{base}...{tip}`). Every commit,
 *   tree and blob is read with `git cat-file` and checked against its id, so an object store the
 *   agent can write can't stand one object in for another; the facts are from src/agent/facts.mjs.
 *
 * API reads go through src/github.mjs; git runs with `--no-replace-objects` and reads only.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  api,
  apiApp,
  apiBotUser,
  apiUser,
  filterOverrides,
  GIT,
  INDEX_READ_BYTES,
  isPlainBranch,
  isolatedGitEnv,
  isPlainPath,
  listPages,
  readFileViaApi,
} from "../github.mjs";
import { DEFAULT_CONFIG_PATH, parseConfig, repositoryPath } from "../config.mjs";
import { changeGraph } from "../explain.mjs";
import { isCiKit, jobSteps } from "../plan-job.mjs";
import {
  fieldKeys,
  readableMapping,
  readWorkflow,
  scalarOf,
  scalarValue,
  stepKeysReadable,
  textLines,
  unreadableJob,
  unreadableStructure,
} from "../workflow.mjs";
import { RESOLVED_SOURCES, resolveEnvelopeSources } from "./envelope.mjs";
import { encodingOf, ignoreLinesFact, lintKeyFact, workflowEffectsFact } from "./facts.mjs";
import { gitBlobId } from "./grants.mjs";
import { kindOf, pathKey } from "./taxonomy.mjs";

/**
 * The most workflow files, changed objects and blob bytes the command reads, and the most entries
 * a directory listing may hold before it counts as cut off (the contents API lists at most 1,000).
 */
export const CONTEXT_LIMITS = Object.freeze({
  workflows: 100,
  objects: 3000,
  blobBytes: 16 * 1024 * 1024,
  listing: 1000,
  trees: 10000,
  expansions: 20000,
  localActions: 20,
});

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const segments = (name) => name.split("/").map(encodeURIComponent).join("/");
const unknownBecause = (why) => ({ unknown: why });
const failure = (error) =>
  Number.isSafeInteger(error?.status) ? `a read failed (HTTP ${error.status})` : "a read failed";

/**
 * The reads `collect` makes through the API with `token`: each returns a value, or throws. `get`
 * is the API call, for tests.
 */
export function apiContextReader({
  token,
  get = api,
  user = () => apiUser(token),
  app = (slug) => apiApp(slug, token),
  botUser = (slug) => apiBotUser(slug, token),
} = {}) {
  return {
    /** `GET /apps/{slug}`: the App's numeric id. */
    async app(slug) {
      const body = await app(slug);
      return { id: body?.id, slug: body?.slug };
    },
    /** `GET /users/{slug}[bot]`: the App's bot account. */
    async botUser(slug) {
      const body = await botUser(slug);
      return { id: body?.id, type: body?.type };
    },
    async identity() {
      const body = await user();
      return { id: body?.id, type: body?.type };
    },
    async branch(repository, name) {
      try {
        const body = await get(`/repos/${segments(repository)}/branches/${segments(name)}`, token);
        return { exists: true, protected: body?.protected };
      } catch (error) {
        if (error?.status === 404) return { exists: false };
        throw error;
      }
    },
    /** `{ items, complete }`: the rules every ruleset applies to the branch. */
    async branchRules(repository, name) {
      return listPages(`/repos/${segments(repository)}/rules/branches/${segments(name)}`, { token, get });
    },
    async pullRequest(repository, number) {
      const body = await get(`/repos/${segments(repository)}/pulls/${number}`, token);
      return {
        number: body?.number,
        state: body?.state,
        draft: body?.draft,
        author: { id: body?.user?.id, type: body?.user?.type },
      };
    },
    /**
     * Whether commit `sha` is in the history of commit `tip` of `repository`:
     * `GET /repos/{owner}/{repo}/compare/{sha}...{tip}` is `ahead` or `identical`, from `sha` itself.
     * A commit GitHub serves only from the fork network, or one off the tip's history, isn't.
     */
    async ancestor(repository, sha, tip) {
      if (!COMMIT.test(sha ?? "") || !COMMIT.test(tip ?? "")) return false;
      const body = await get(`/repos/${segments(repository)}/compare/${sha}...${tip}?per_page=1`, token);
      return (body?.status === "ahead" || body?.status === "identical") && body?.merge_base_commit?.sha === sha;
    },
    async issue(repository, number) {
      const body = await get(`/repos/${segments(repository)}/issues/${number}`, token);
      return { number: body?.number };
    },
    async directory(repository, commit, path) {
      try {
        const body = await get(`/repos/${segments(repository)}/contents/${segments(path)}?ref=${commit}`, token);
        return Array.isArray(body) ? body.map((entry) => ({ type: entry?.type, path: entry?.path })) : null;
      } catch (error) {
        if (error?.status !== 404) throw error;
        // 404 is "no such directory" only when the commit itself is visible.
        await get(`/repos/${segments(repository)}/commits/${commit}`, token);
        return [];
      }
    },
    async file(repository, commit, path) {
      const read = await readFileViaApi({ sha: commit, path, repository, token, get });
      return read === null ? null : { bytes: read.bytes, blob: read.blob };
    },
    /**
     * `GET /repos/{owner}/{repo}/commits/{sha}/check-runs?check_name={name}`: every check run of
     * that name on the commit, with its App, status, conclusion and `external_id`, or null when the
     * listing isn't complete or its total_count is missing or disagrees (R14, `verification.recomputation`).
     */
    async checkRuns(repository, sha, name) {
      if (!COMMIT.test(sha ?? "")) return null;
      const listed = await listPages(
        `/repos/${segments(repository)}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&filter=all`,
        { token, get, key: "check_runs" }
      );
      // Complete only with a count that matches what was listed: an answer with no total_count
      // can't show an empty listing is empty, and an empty one must not read as no verifier run
      // (#128 review). An explicit total_count of 0 with no runs is complete.
      if (!listed.complete || listed.total === null || listed.total !== listed.items.length) return null;
      // A record whose name can't be read isn't a run of another name: the listing is unreadable,
      // never `not-active` (#128 review).
      if (listed.items.some((run) => typeof run?.name !== "string")) return null;
      return listed.items.map((run) => ({
        name: run?.name,
        app: { id: run?.app?.id },
        status: run?.status,
        conclusion: run?.conclusion,
        external_id: run?.external_id,
      }));
    },
  };
}

/** The actor from `GET /user`: a `User` with a positive id, or `{ unknown }`. */
export async function actorOf(reader) {
  try {
    const { id, type } = await reader.identity();
    if (type === "User" && Number.isSafeInteger(id) && id > 0) {
      return { actor: { type: "user", id, authenticatedBy: "user-token" }, via: "GET /user" };
    }
    return {
      actor: null,
      via: "GET /user",
      unknown: type === "Bot" ? "the token is a bot account's, whose App mapping isn't established" : "no account id",
    };
  } catch (error) {
    return {
      actor: null,
      via: "GET /user",
      unknown:
        error?.status === 403
          ? "the token can't read GET /user (an App installation token's identity isn't established yet)"
          : failure(error),
    };
  }
}

/** Whether `branch` is protected (branch protection or a ruleset), `false`, or `"unknown"`. */
export async function protectionOf(reader, repository, branch) {
  try {
    const [state, rules] = await Promise.all([
      reader.branch(repository, branch),
      reader.branchRules(repository, branch),
    ]);
    if (!Array.isArray(rules?.items)) return "unknown";
    if (rules.items.length > 0) return true;
    if (rules.complete !== true) return "unknown";
    if (state?.exists === true && typeof state.protected === "boolean") return state.protected;
    // A new branch: classic protection patterns can't be listed without admin access.
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Whether the grants entry for an App is its mapping as GitHub gives it now (R15, "Grants file"):
 * `GET /apps/{appSlug}` names `appId`, and `GET /users/{appSlug}[bot]` is a `Bot` with id
 * `botUserId`. `true`, `false` for a mismatch, or `"unknown"` when a read fails.
 */
export async function appMappingOf(reader, identity) {
  try {
    const [app, bot] = await Promise.all([reader.app(identity.appSlug), reader.botUser(identity.appSlug)]);
    return app?.id === identity.appId && bot?.type === "Bot" && bot?.id === identity.botUserId;
  } catch {
    return "unknown";
  }
}

/**
 * The pull request's draft state and author as the evaluator's target facts. A `User` author is
 * its numeric id. A `Bot` author is an App only through a grants entry whose `botUserId` it is,
 * once that entry's mapping is confirmed through GitHub; otherwise the author is `unknown`.
 */
export async function pullRequestTarget(reader, repository, number, { grants = null } = {}) {
  const unknown = { type: "pull-request", number, draft: "unknown", author: "unknown" };
  try {
    const pull = await reader.pullRequest(repository, number);
    if (pull?.number !== number || pull.state !== "open") {
      return unknown;
    }
    const { id, type } = pull.author ?? {};
    const valid = Number.isSafeInteger(id) && id > 0;
    let author = "unknown";
    if (valid && type === "User") {
      author = { type: "user", id };
    } else if (valid && type === "Bot") {
      const entries = (grants?.agents ?? [])
        .map((agent) => agent.identity)
        .filter((identity) => identity?.type === "app" && identity.botUserId === id);
      if (entries.length === 1 && (await appMappingOf(reader, entries[0])) === true) {
        author = { type: "app", appId: entries[0].appId, botUserId: id };
      }
    }
    return {
      type: "pull-request",
      number,
      draft: typeof pull.draft === "boolean" ? pull.draft : "unknown",
      author,
    };
  } catch {
    return unknown;
  }
}

// The ci-kit actions that take a `config:` input.
const CONFIG_ACTIONS = ["plan", "result", "lint", "merge-conflict", "verify", "policy"];

/**
 * The config paths the base's workflows give ci-kit, `{ paths }`, or `{ unknown }`. A path counts
 * when any step or reusable-workflow call passes a `config` input (in any case): a fork renamed
 * away from `ci-kit`, or a local wrapper, passes it on as ci-kit's own step does, and counting a
 * path that isn't ci-kit's only makes the config ambiguous, which denies. A ci-kit step (its
 * repository named in any case) that gives none reads the default. Each of these is unknown, since
 * its config could go unclassed: a workflow that names ci-kit but can't be read with certainty;
 * inputs (`with:`) that aren't a plain block mapping (a flow mapping, an alias, an expression); a
 * `config` input given twice, empty of a value ci-kit can decode, an expression, YAML's null, or a
 * path that isn't plain.
 */
export function configPathsOf(workflows) {
  const paths = new Set();
  const locals = new Set();
  for (const { path, bytes } of workflows) {
    const text = new TextDecoder("utf-8").decode(bytes);
    // Anything that could hand a config on: ci-kit by name, a local action, or a `config` key in any
    // form (a flow mapping included).
    const mentions = /ci-kit|config|uses:\s*["']?[$.]\//i.test(text);
    let wf;
    try {
      wf = readWorkflow(text);
    } catch {
      wf = null;
    }
    if (wf === null || unreadableStructure(wf).length > 0) {
      if (mentions) return unknownBecause(`${path} names ci-kit but can't be read with certainty`);
      continue;
    }
    const scalarText = textLines(wf.lines);
    for (const job of wf.jobs) {
      if (unreadableJob(wf, job) !== "") {
        if (mentions) return unknownBecause(`${path} names ci-kit in a job that can't be read with certainty`);
        continue;
      }
      // Whatever passes inputs: a job that calls a reusable workflow, and each step that uses one.
      const callers = [];
      if (job.keys.has("uses") || job.keys.has("with")) {
        callers.push({ uses: scalarOf(job.keys.get("uses")), with: job.keys.get("with") });
      }
      // Steps are read only from a block list: a flow list (`steps: [ … ]`) or an alias holds steps
      // ci-kit wouldn't see.
      const steps = job.keys.get("steps");
      // A step that opens with a bare `-` (its keys on the lines below) isn't one jobSteps starts.
      // A line of scalar text (a `run: |` script) is never a step start.
      const bare = (line, k) =>
        !scalarText.has(steps.line + 1 + k) && /^-(?:[ \t]*(?:#.*)?$|\t)/.test(line.trimStart());
      if (steps !== undefined && (steps.inline !== "" || wf.lines.slice(steps.line + 1, steps.end).some(bare))) {
        return unknownBecause(`${path} lists steps ci-kit can't read with certainty`);
      }
      for (const step of jobSteps(wf, job)) {
        // A key stepFields skips (`with :`) could be the inputs.
        if (step.fields === null || !stepKeysReadable(wf.lines, step.line)) {
          return unknownBecause(`${path} has a step ci-kit can't read with certainty`);
        }
        if (step.fields.has("uses") || step.fields.has("with")) {
          callers.push({ uses: step.uses, with: step.fields.get("with") });
        }
      }
      for (const caller of callers) {
        if (!readableMapping(wf.lines, caller.with)) {
          return unknownBecause(`${path} passes inputs ci-kit can't read with certainty`);
        }
        const configs = [...fieldKeys(wf.lines, caller.with)].filter(([key]) => /^config$/i.test(key));
        const ciKit = CONFIG_ACTIONS.some((name) => isCiKit(caller.uses.toLowerCase(), name));
        // A local action other than ci-kit's own may run ci-kit itself: baseOf reads it. A local
        // reusable workflow is one of the workflows read here already.
        if (!ciKit && /^\.\//.test(caller.uses) && !/^\.\/\.github\/workflows\//i.test(caller.uses)) {
          locals.add(caller.uses);
        }
        if (configs.length > 1) return unknownBecause(`${path} gives one step more than one config input`);
        if (configs.length === 0) {
          if (ciKit) paths.add(DEFAULT_CONFIG_PATH);
          continue;
        }
        const value = scalarValue(wf.lines, configs[0][1]);
        if (value === null || value.includes("${{") || /^(?:~|null)$|^[*&!{[]/i.test(value.trim())) {
          return unknownBecause(`${path} gives a config path ci-kit can't resolve`);
        }
        try {
          paths.add(value.trim() === "" ? DEFAULT_CONFIG_PATH : repositoryPath(value.trim()));
        } catch {
          return unknownBecause(`${path} gives a config path that isn't plain`);
        }
      }
    }
  }
  return { paths, locals };
}

/**
 * The base's workflows at `commit`, `{ workflows: [{ path, blob, bytes }], configPath, config }`,
 * or `{ unknown }`. Each file's bytes are checked against its blob id. The config path is the one
 * the base's workflows give ci-kit (the default when none does); `requested`, the caller's
 * `--config`, can only add to them. More than one, or one that can't be resolved, leaves the config
 * path null (`configUnknown` says why): one path can't stand for several.
 */
export async function baseOf(reader, repository, commit, requested) {
  if (!COMMIT.test(commit ?? "")) {
    return unknownBecause("no trusted commit");
  }
  try {
    const entries = await reader.directory(repository, commit, ".github/workflows");
    if (!Array.isArray(entries)) return unknownBecause(".github/workflows isn't a directory");
    if (entries.length >= CONTEXT_LIMITS.listing) return unknownBecause("the workflow listing may be cut off");
    // GitHub runs the `.yml` and `.yaml` files directly in the folder. A name that is one in
    // another case, or one that isn't a regular file (a link, a submodule), can't be placed.
    const named = entries.filter((entry) => /\.ya?ml$/i.test(entry?.path ?? ""));
    if (named.some((entry) => entry?.type !== "file" || !/\.ya?ml$/.test(entry.path))) {
      return unknownBecause("a workflow name ci-kit can't place (another case, a link or a submodule)");
    }
    const files = named;
    if (files.length > CONTEXT_LIMITS.workflows) {
      return unknownBecause(`more than ${CONTEXT_LIMITS.workflows} workflow files`);
    }
    const workflows = [];
    for (const { path } of files) {
      if (!isPlainPath(path) || !/^\.github\/workflows\/[^/]+$/.test(path)) {
        return unknownBecause("a workflow path ci-kit won't read");
      }
      const file = await reader.file(repository, commit, path);
      if (file === null || !COMMIT.test(file.blob ?? "") || gitBlobId(file.bytes, file.blob.length) !== file.blob) {
        return unknownBecause("a workflow's bytes don't match its blob id");
      }
      workflows.push({ path, blob: file.blob, bytes: file.bytes });
    }
    const given = configPathsOf(workflows);
    if (given.unknown) {
      return { workflows, configPath: null, config: null, configUnknown: given.unknown };
    }
    const wrapped = await localActionsProblem(reader, repository, commit, given.locals);
    if (wrapped !== null) {
      return { workflows, configPath: null, config: null, configUnknown: wrapped };
    }
    // The default applies when the base gives no path; `--config` only adds to what applies.
    const paths = new Set(given.paths.size > 0 ? given.paths : [DEFAULT_CONFIG_PATH]);
    if (requested !== undefined) paths.add(requested);
    if (paths.size > 1) {
      const shown = [...paths].sort().slice(0, 5).join(", ");
      return { workflows, configPath: null, config: null, configUnknown: `more than one config path: ${shown}` };
    }
    const [configPath] = paths;
    const config = await reader.file(repository, commit, configPath);
    return { workflows, configPath, config };
  } catch (error) {
    return unknownBecause(failure(error));
  }
}

/**
 * The kind envelope sources at the trusted commit `commit`, the one the grants and the base's
 * policy paths were read at (`base`, from `baseOf` at that commit), as `agent plan` resolves them
 * (src/agent/envelope.mjs). `{ sources, notes }`. Every execution path that decides a mutation of
 * a kind (`agent plan` and `--check`, `agent authorize`, `agent draft`, `agent publish`, `agent
 * check` and pre-write revalidation) resolves them here or from the same inputs, so a kind gets
 * the same envelope wherever it is decided (#27).
 *
 * The inputs are the trusted base's, never the head's or the working tree's: the config is
 * `base.config`, read through the API at `commit` and held to its blob id; the component graph and
 * the file listing are read from the clone at `commit` itself, never the head or the working tree,
 * so a branch that edits its config or adds a directory can't widen its own envelope. The listing
 * goes through `listAtCommit` and the graph through src/github.mjs's readers with `isolated`, so
 * neither sees a caller's `GIT_*` variable or fetches a missing object lazily (#27): the two agree
 * on what the clone holds. git checks the trees it reads against their ids, and ci-kit checks each
 * blob it reads (`readBlob`, src/github.mjs). A config that isn't there, doesn't match its blob id or doesn't parse, a graph or a
 * listing the clone can't give at `commit` (a clone that doesn't hold it), and an incomplete graph
 * make the source `unknown`, which denies that kind's mutations as `context-unknown`.
 *
 * The audit and revalidation judge past events against the current grants ("Historical audit
 * boundaries", docs/design/R15-agent-capability-engine.md): the envelope is part of that current
 * policy, so it is resolved at the commit the current grants were read at, never at an event's
 * base or head. The events' changed objects stay the historical facts, read between the commits
 * each event names.
 */
export function envelopeAtBase({ clone, commit, base, kind }) {
  // A kind that names no source the clone resolves reads nothing, and so notes nothing.
  if (!(kindOf(kind)?.envelope.sources ?? []).some((name) => RESOLVED_SOURCES.includes(name))) {
    return { sources: {}, notes: [] };
  }
  const notes = [];
  let config = null;
  const file = base?.unknown ? null : (base?.config ?? null);
  if (file && COMMIT.test(file.blob ?? "") && gitBlobId(file.bytes, file.blob.length) === file.blob) {
    try {
      // Strict UTF-8, as planning decodes it: bytes that aren't valid UTF-8 leave the config unread.
      config = parseConfig(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes), base.configPath ?? undefined);
    } catch (error) {
      notes.push(`the base's config can't be read: ${error.message}`);
    }
  } else if (file) {
    notes.push("the base's config doesn't match its blob id");
  }
  let graph = null;
  let graphUnknown = [];
  if (config !== null) {
    try {
      if (!COMMIT.test(commit ?? "")) throw new Error("the base commit isn't known");
      ({ graph, unknown: graphUnknown } = changeGraph(clone, config, commit, commit, { isolated: true }));
    } catch (error) {
      notes.push(`the clone can't read the base's graph at ${commit} (${error.message})`);
      graph = null;
    }
  }
  const envelope = resolveEnvelopeSources({
    kind,
    config,
    graph,
    graphUnknown,
    listFiles: () => listAtCommit(clone, commit),
  });
  return { sources: envelope.sources, notes: [...notes, ...envelope.notes] };
}

/**
 * Every path in the tree of `commit` in the clone, sorted; throws when the clone doesn't hold the
 * commit or git can't list it. Through `git` below, so no caller's `GIT_*` variable (a `GIT_DIR`
 * naming another repository, say) chooses what is listed, as for the changed-object reads. Every
 * path that resolves the `tests` envelope lists through it (`agent plan` too). A missing tree in a
 * partial clone isn't fetched (`GIT_NO_LAZY_FETCH`): the listing then fails, and the source is
 * unknown.
 */
export function listAtCommit(clone, commit) {
  if (!COMMIT.test(commit ?? "")) throw new Error("the base commit isn't known");
  if (git(clone, ["cat-file", "-e", `${commit}^{commit}`]) === null) {
    throw new Error(`commit ${commit.slice(0, 9)} isn't in the clone`);
  }
  const listed = git(clone, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit], CONTEXT_LIMITS.blobBytes);
  if (listed === null) throw new Error(`git couldn't list the root at ${commit.slice(0, 9)}`);
  const files = listed.toString("utf8").split("\0").filter(Boolean);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * `envelopeAtBase` once per kind, for a caller that evaluates several kinds against the same base
 * (`agent check` and revalidation judge each pull request by its own declared kind). `of(kind)`
 * gives `{ sources, notes }`; a kind that isn't a string (no kind, as for a merge) has none.
 */
export function envelopeResolver({ clone, commit, base }) {
  const resolved = new Map();
  const of = (kind) => {
    const key = typeof kind === "string" ? kind : "";
    if (!resolved.has(key)) {
      resolved.set(key, key === "" ? { sources: {}, notes: [] } : envelopeAtBase({ clone, commit, base, kind: key }));
    }
    return resolved.get(key);
  };
  return { of };
}

/**
 * Null when no local action the base's workflows use (`locals`, its `uses:` values) could hand
 * ci-kit a config of its own, or the reason one could. Each action's `action.yml` (or
 * `action.yaml`) is read at `commit` and checked against its blob id. One that names ci-kit, gives
 * a `config` input, or uses another local action could run ci-kit with a config the workflows
 * don't show; one that can't be read can't be placed. Both are unknown.
 */
async function localActionsProblem(reader, repository, commit, locals) {
  if (locals.size > CONTEXT_LIMITS.localActions) {
    return `more than ${CONTEXT_LIMITS.localActions} local actions`;
  }
  for (const uses of [...locals].sort()) {
    let dir;
    try {
      dir = repositoryPath(uses.slice(2).replace(/\/+$/, ""));
    } catch {
      return `the local action ${uses} isn't a plain path`;
    }
    let file = null;
    for (const name of ["action.yml", "action.yaml"]) {
      file = await reader.file(repository, commit, `${dir}/${name}`);
      if (file !== null) break;
    }
    if (file === null || !COMMIT.test(file.blob ?? "") || gitBlobId(file.bytes, file.blob.length) !== file.blob) {
      return `the local action ${uses} can't be read and checked against its blob id`;
    }
    const text = new TextDecoder("utf-8").decode(file.bytes);
    if (/ci-kit|\bconfig["']?\s*:|uses:\s*["']?[$.]\//i.test(text)) {
      return `the local action ${uses} could run ci-kit with a config of its own`;
    }
  }
  return null;
}

/** The base config's result job, or null when it can't be read. */
export function resultJobOf(config) {
  if (config === null) return "result";
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(config.bytes));
    const job = value?.resultJob ?? "result";
    return typeof job === "string" && job.length > 0 ? job : null;
  } catch {
    return null;
  }
}

// Submodules are never hidden, whatever a config or `.gitmodules` says, and no command runs the
// file-system monitor a config names (`ls-files` and `status` would).
const ALWAYS = ["-c", "diff.ignoreSubmodules=none", "-c", "core.fsmonitor=false"];

/**
 * Runs read-only git in `root`, giving its stdout as bytes, or null when it fails (with `strict`,
 * the failure is thrown, with git's exit `status`). `config` is more `-c` options.
 */
function git(
  root,
  args,
  maxBuffer = CONTEXT_LIMITS.blobBytes,
  input = undefined,
  { strict = false, config = [] } = {}
) {
  // No GIT_* variable of the caller's reaches git: none can move the repository, its objects or
  // its config.
  // A partial clone never fetches a missing object either: that object is unknown, not read.
  const env = isolatedGitEnv();
  try {
    return execFileSync("git", [...GIT, ...ALWAYS, ...config, "-C", root, ...args], {
      env,
      maxBuffer,
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    });
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

/** The full commit SHA `rev` names in the clone at `root`, or null. */
export function commitOf(root, rev) {
  if (typeof rev !== "string" || rev.startsWith("-") || rev.length === 0 || rev.length > 255) return null;
  const out = git(root, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]);
  const sha = out?.toString("utf8").trim();
  return COMMIT.test(sha ?? "") ? sha : null;
}

/** The git object id of `bytes` as an object of `type`, by the hash an id of `length` names. */
const objectId = (type, bytes, length) =>
  createHash(length === 64 ? "sha256" : "sha1")
    .update(`${type} ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");

/**
 * The objects `ids` names, read through one `git cat-file --batch`, as a map from id to
 * `{ type, bytes }`. An object git doesn't have, or whose bytes don't hash to its id, is left out:
 * git doesn't hash a commit or tree it reads, so a written object store could otherwise stand one
 * object in for another. Null when git fails.
 */
function readObjects(root, ids) {
  const out = git(root, ["cat-file", "--batch"], 64 * 1024 * 1024, `${ids.join("\n")}\n`);
  if (out === null) return null;
  const objects = new Map();
  let at = 0;
  for (const id of ids) {
    const end = out.indexOf(0x0a, at);
    if (end < 0) return null;
    const header = out.subarray(at, end).toString("utf8").split(" ");
    at = end + 1;
    if (header[0] !== id) return null;
    if (header[1] === "missing" || header.length !== 3) continue;
    const size = Number(header[2]);
    if (!Number.isSafeInteger(size) || at + size + 1 > out.length) return null;
    const bytes = out.subarray(at, at + size);
    at += size + 1;
    if (objectId(header[1], bytes, id.length) === id) objects.set(id, { type: header[1], bytes });
  }
  return objects;
}

/** A tree object's entries, name to `{ mode, id }` with the mode as six digits, or null. */
function treeEntries(bytes, length) {
  const entries = new Map();
  const size = length / 2;
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    const nul = bytes.indexOf(0, space + 1);
    if (space < 0 || nul < 0 || nul + 1 + size > bytes.length) return null;
    const mode = bytes.subarray(at, space).toString("latin1");
    let name;
    try {
      // `ignoreBOM` keeps a leading U+FEFF, which the path classifier refuses, in the name.
      name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(space + 1, nul));
    } catch {
      return null;
    }
    if (!/^[0-7]{5,6}$/.test(mode) || name === "" || name === "." || name === ".." || name.includes("/")) {
      return null;
    }
    if (entries.has(name)) return null;
    entries.set(name, { mode: mode.padStart(6, "0"), id: bytes.subarray(nul + 1, nul + 1 + size).toString("hex") });
    at = nul + 1 + size;
  }
  return entries;
}

const TREE = "040000";

/**
 * Every path whose entry differs between commits `base` and `head`, `{ changes: [{ path, oldMode,
 * newMode, oldId, newId }] }` (null on the side where it is absent), or `{ unknown }`. It walks
 * the two trees itself, as `git diff --raw --no-renames` would, and descends only where their ids
 * differ; each commit and tree it reads is checked against its id. A submodule is an entry like
 * any other: no setting or `.gitmodules` hides it.
 */
export function changesBetween(root, base, head) {
  const commits = readObjects(root, [base, head]);
  const treeOf = (id) => {
    const commit = commits?.get(id);
    if (commit?.type !== "commit") return null;
    const tree = /^tree ([0-9a-f]+)\n/.exec(commit.bytes.toString("latin1"))?.[1];
    return tree?.length === id.length ? tree : null;
  };
  const roots = [treeOf(base), treeOf(head)];
  if (roots.includes(null)) return unknownBecause("a commit couldn't be read and checked against its id");
  const changes = [];
  let trees = 0;
  // Directory pairs are counted as they are queued, so the queue itself stays within the bound.
  let scheduled = 1;
  let pending = [{ path: "", old: roots[0], now: roots[1] }];
  while (pending.length > 0) {
    const ids = [...new Set(pending.flatMap(({ old, now }) => [old, now]).filter((id) => id !== null))];
    trees += ids.length;
    if (trees > CONTEXT_LIMITS.trees) return unknownBecause(`more than ${CONTEXT_LIMITS.trees} trees to read`);
    const read = readObjects(root, ids);
    if (read === null) return unknownBecause("git couldn't read the trees");
    // Each tree is parsed once; a tree many paths share is still walked once per path, so the
    // paths queued are counted too.
    const parsed = new Map();
    const entriesOf = (id) => {
      if (id === null) return new Map();
      if (!parsed.has(id)) {
        const tree = read.get(id);
        parsed.set(id, tree?.type === "tree" ? treeEntries(tree.bytes, base.length) : null);
      }
      return parsed.get(id);
    };
    const next = [];
    for (const { path, old, now } of pending) {
      const before = entriesOf(old);
      const after = entriesOf(now);
      if (before === null || after === null)
        return unknownBecause("a tree couldn't be read and checked against its id");
      for (const name of new Set([...before.keys(), ...after.keys()])) {
        const a = before.get(name);
        const b = after.get(name);
        if (a && b && a.mode === b.mode && a.id === b.id) continue;
        const full = path === "" ? name : `${path}/${name}`;
        const aTree = a?.mode === TREE;
        const bTree = b?.mode === TREE;
        if (aTree || bTree) {
          if (++scheduled > CONTEXT_LIMITS.expansions) {
            return unknownBecause(`more than ${CONTEXT_LIMITS.expansions} directories to compare`);
          }
          next.push({ path: full, old: aTree ? a.id : null, now: bTree ? b.id : null });
        }
        const was = a && !aTree ? a : null;
        const is = b && !bTree ? b : null;
        if (was || is) {
          if (changes.length >= CONTEXT_LIMITS.objects) {
            return unknownBecause(`more than ${CONTEXT_LIMITS.objects} changed objects`);
          }
          changes.push({
            path: full,
            oldMode: was?.mode ?? null,
            newMode: is?.mode ?? null,
            oldId: was?.id ?? null,
            newId: is?.id ?? null,
          });
        }
      }
    }
    pending = next;
  }
  changes.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return { changes };
}

/**
 * The objects changed from commit `base` to commit `head` in the clone at `root`, each with its
 * old and new path and mode and its content facts, or `{ unknown }`. `configPath` names the
 * config whose `lint` key is a fact; `resultJob` is the base config's result job (null when that
 * config can't be read, which makes every workflow's effects unknown).
 */
export function objectsBetween(root, base, head, { configPath, resultJob }) {
  const between = changesBetween(root, base, head);
  if (between.unknown) return between;
  const objects = [];
  const blobOf = (sha) => blobAt(root, sha);
  const configKey = pathKey(configPath);
  const defaultKey = pathKey(".github/ci-kit.json");
  for (const { path, oldMode, newMode, oldId, newId } of between.changes) {
    const old = oldId === null ? null : path;
    const now = newId === null ? null : path;
    const mode = { old: oldMode, new: newMode };
    const regular = (value) => value === null || value === "100644" || value === "100755";
    let content;
    if (!regular(mode.old) || !regular(mode.new)) {
      // A link, submodule or tree is denied by its mode; its content isn't read.
      content = { encoding: "text", ignoreLines: "none", lintKey: "unchanged", workflowEffects: [] };
    } else {
      const before = old === null ? null : blobOf(oldId);
      const after = now === null ? null : blobOf(newId);
      if (before === undefined || after === undefined) {
        content = { encoding: "unknown", ignoreLines: "unknown", lintKey: "unknown", workflowEffects: "unknown" };
      } else {
        const encoding = encodingOf(after ?? before);
        const key = pathKey(path);
        const isConfig = key === configKey || key === defaultKey;
        const isWorkflow = key.startsWith(".github/workflows/");
        content =
          encoding === "binary"
            ? { encoding, ignoreLines: "none", lintKey: "unchanged", workflowEffects: [] }
            : {
                encoding,
                ignoreLines: ignoreLinesFact(before, after),
                lintKey: isConfig ? lintKeyFact(before, after) : "unchanged",
                workflowEffects: !isWorkflow
                  ? []
                  : resultJob === null
                    ? "unknown"
                    : workflowEffectsFact(before, after, { resultJob }),
              };
      }
    }
    objects.push({ old, new: now, mode, content });
  }
  return { objects };
}

/** The bytes of blob `sha` in the clone at `root`, checked against its id, or undefined. */
export function blobAt(root, sha) {
  const bytes = git(root, ["cat-file", "blob", sha]);
  return bytes !== null && gitBlobId(bytes, sha.length) === sha ? new Uint8Array(bytes) : undefined;
}

/** Whether commit `ancestor` is in the history of commit `head` in the clone: true, false or "unknown". */
export function isAncestorOf(root, ancestor, head) {
  if (!COMMIT.test(ancestor ?? "") || !COMMIT.test(head ?? "")) return "unknown";
  // `merge-base --is-ancestor` exits 0 for yes and 1 for no; anything else (a missing object, a
  // git that fails) is unknown, never no.
  try {
    git(root, ["merge-base", "--is-ancestor", ancestor, head], undefined, undefined, { strict: true });
    return true;
  } catch (error) {
    return error?.status === 1 ? false : "unknown";
  }
}

/**
 * The clone's working state, read-only: `{ head, branch, clean, changes }`. `head` is HEAD's full
 * commit (null when it can't be read), `branch` the branch HEAD is on (null when detached),
 * `clean` true when nothing is staged, changed or untracked (ignored files don't count), false
 * otherwise, and "unknown" when git can't say; `changes` counts the entries `git status` listed.
 * Git takes no optional lock and runs no file-system monitor and no filter driver, the clone's or a
 * submodule's (#147), so reading writes nothing and runs no program a config names. "unknown" too
 * when a driver can't be turned off (`filterOverrides`).
 */
export function worktreeOf(root) {
  const head = commitOf(root, "HEAD");
  const ref = git(root, ["symbolic-ref", "-q", "HEAD"])?.toString("utf8").trim();
  const branch = typeof ref === "string" && ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  const config = filterOverrides(root, (dir, args) => git(dir, args, INDEX_READ_BYTES));
  const status =
    config === null
      ? null
      : git(
          root,
          [
            "-c",
            "core.fsmonitor=false",
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=none",
          ],
          undefined,
          undefined,
          { config }
        );
  if (status === null) return { head, branch, clean: "unknown", changes: 0 };
  // With -z a rename or copy carries its old path as one more field, which isn't an entry.
  const fields = status.toString("utf8").split("\0").filter(Boolean);
  let changes = 0;
  for (let i = 0; i < fields.length; i++) {
    changes++;
    if (/^[RC]/.test(fields[i])) i++;
  }
  return { head, branch, clean: changes === 0, changes };
}

/**
 * Whether `file` would be written outside every place git keeps this clone: its working tree, its
 * git directory and the common one, every linked worktree, its hooks directory (wherever
 * `core.hooksPath` puts it), its object directories (alternates too), and every config file git
 * reads for it. Paths are compared through every
 * link, in their canonical form and folded to lower case, so a case-insensitive file system can't
 * name a place inside by another spelling. An existing target that is a link, isn't a regular
 * file, or has another name (a hard link) is `unknown`, and so is anything that can't be
 * established. The writer checks again when it writes.
 */
export function outsideWorktree(root, file) {
  if (typeof file !== "string" || file.length === 0) return "unknown";
  const read = (args) => git(root, args)?.toString("utf8");
  const top = read(["rev-parse", "--show-toplevel"])?.trim();
  const gitDir = read(["rev-parse", "--absolute-git-dir"])?.trim();
  const common = read(["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim();
  const listed = read(["worktree", "list", "--porcelain", "-z"]);
  // Where git runs hooks from and reads objects and config: `core.hooksPath` can name a directory
  // anywhere, alternates add object directories, and `include.path` adds config files.
  const hooks = read(["rev-parse", "--path-format=absolute", "--git-path", "hooks"])?.trim();
  const objects = read(["rev-parse", "--path-format=absolute", "--git-path", "objects"])?.trim();
  const origins = read(["config", "--list", "--show-origin", "-z"]);
  if (!top || !gitDir || !common || !hooks || !objects || typeof listed !== "string" || typeof origins !== "string") {
    return "unknown";
  }
  const worktrees = listed
    .split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  // Each config file git read, and each one an `include.path` names (even one that sets nothing).
  const configFiles = [];
  const fields = origins.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (!fields[i].startsWith("file:")) continue;
    const from = resolve(root, fields[i].slice("file:".length));
    configFiles.push(from);
    const [key, ...rest] = fields[i + 1].split("\n");
    if (/^include(?:if\..*)?\.path$/i.test(key)) {
      const value = rest.join("\n");
      configFiles.push(value.startsWith("~/") ? join(homedir(), value.slice(2)) : resolve(dirname(from), value));
    }
  }
  try {
    // Every object store git reads, through alternates of alternates, as git follows them (at most
    // five deep); a deeper chain can't be placed.
    const alternates = [];
    let level = [objects];
    for (let depth = 0; level.length > 0; depth++) {
      const found = [];
      for (const store of level) {
        let text;
        try {
          text = readFileSync(join(store, "info", "alternates"), "utf8");
        } catch (error) {
          if (error?.code === "ENOENT") continue;
          return "unknown";
        }
        for (const line of text.split("\n")) {
          if (line.trim() === "" || line.startsWith("#")) continue;
          // Git reads a line that starts with `"` as a C-quoted path; ci-kit doesn't decode one.
          if (line.startsWith('"')) return "unknown";
          // Git keeps a path's leading and trailing white space (a CR too); ci-kit doesn't guess it.
          if (line !== line.trim()) return "unknown";
          const next = resolve(store, line);
          if (next === objects || alternates.includes(next)) continue;
          alternates.push(next);
          found.push(next);
        }
      }
      if (found.length > 0 && depth >= 5) return "unknown";
      level = found;
    }
    const canonical = (path) => {
      try {
        return realpathSync.native(path);
      } catch {
        return resolve(path);
      }
    };
    const fold = (path) => path.toLowerCase();
    const target = resolve(root, file);
    const parent = fold(realpathSync.native(dirname(target)));
    try {
      const stat = lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) return "unknown";
    } catch (error) {
      if (error?.code !== "ENOENT") return "unknown";
    }
    const within = (place) => {
      const way = relative(fold(canonical(place)), parent);
      return !(way === ".." || way.startsWith(`..${sep}`) || isAbsolute(way));
    };
    const name = fold(join(parent, basename(target)));
    if (configFiles.some((path) => fold(canonical(path)) === name)) return false;
    return ![top, gitDir, common, hooks, objects, ...alternates, ...worktrees].some(within);
  } catch {
    return "unknown";
  }
}

export { isPlainBranch };
