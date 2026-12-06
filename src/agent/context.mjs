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
 * - The changed objects: `git diff --raw -z --no-renames` between two commits of the local clone,
 *   each blob read with `git cat-file` and checked against its id, and the facts from
 *   src/agent/facts.mjs.
 *
 * API reads go through src/github.mjs; git runs with `--no-replace-objects` and reads only.
 */

import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  api,
  apiApp,
  apiBotUser,
  apiUser,
  GIT,
  isPlainBranch,
  isPlainPath,
  listPages,
  readFileViaApi,
} from "../github.mjs";
import { DEFAULT_CONFIG_PATH, repositoryPath } from "../config.mjs";
import { isCiKit, jobSteps } from "../plan-job.mjs";
import { fieldKeys, readWorkflow, scalarValue, unreadableJob, unreadableStructure } from "../workflow.mjs";
import { encodingOf, ignoreLinesFact, lintKeyFact, workflowEffectsFact } from "./facts.mjs";
import { gitBlobId } from "./grants.mjs";
import { pathKey } from "./taxonomy.mjs";

/**
 * The most workflow files, changed objects and blob bytes the command reads, and the most entries
 * a directory listing may hold before it counts as cut off (the contents API lists at most 1,000).
 */
export const CONTEXT_LIMITS = Object.freeze({
  workflows: 100,
  objects: 3000,
  blobBytes: 16 * 1024 * 1024,
  listing: 1000,
});

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO = /^0+$/;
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
    /** Whether `sha` is a commit of `repository`: `GET /repos/{owner}/{repo}/commits/{sha}`. */
    async commit(repository, sha) {
      const body = await get(`/repos/${segments(repository)}/commits/${sha}`, token);
      return body?.sha === sha;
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
 * The config paths the base's workflows give ci-kit's actions, `{ paths }`, or `{ unknown }`: a
 * step's `config:` input, the default when a step leaves it out. A workflow that names ci-kit but
 * can't be read with certainty, an input ci-kit can't decode, an expression, or a path that isn't
 * plain is unknown: its config would go unclassed.
 */
export function configPathsOf(workflows) {
  const paths = new Set();
  for (const { path, bytes } of workflows) {
    const text = new TextDecoder("utf-8").decode(bytes);
    const mentions = /ci-kit|uses:\s*["']?[$.]\//i.test(text);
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
    for (const job of wf.jobs) {
      if (unreadableJob(wf, job) !== "" && mentions) {
        return unknownBecause(`${path} names ci-kit in a job that can't be read with certainty`);
      }
      for (const step of jobSteps(wf, job)) {
        if (step.fields === null) {
          if (mentions) return unknownBecause(`${path} names ci-kit in a step that can't be read`);
          continue;
        }
        if (!CONFIG_ACTIONS.some((name) => isCiKit(step.uses, name))) continue;
        const entry = fieldKeys(wf.lines, step.fields.get("with")).get("config");
        const value = entry ? scalarValue(wf.lines, entry) : "";
        if (value === null || value.includes("${{")) {
          return unknownBecause(`${path} gives ci-kit a config path ci-kit can't resolve`);
        }
        try {
          paths.add(value.trim() === "" ? DEFAULT_CONFIG_PATH : repositoryPath(value.trim()));
        } catch {
          return unknownBecause(`${path} gives ci-kit a config path that isn't plain`);
        }
      }
    }
  }
  return { paths };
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
    const paths = new Set(given.paths);
    if (requested !== undefined) paths.add(requested);
    if (paths.size === 0) paths.add(DEFAULT_CONFIG_PATH);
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

/** Runs read-only git in `root`, giving its stdout as bytes, or null when it fails. */
function git(root, args, maxBuffer = CONTEXT_LIMITS.blobBytes) {
  // No GIT_* variable of the caller's reaches git: none can move the repository, its objects or
  // its config. Submodules are never hidden, whatever a config or `.gitmodules` says.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  try {
    return execFileSync("git", [...GIT, "-c", "diff.ignoreSubmodules=none", "-C", root, ...args], {
      env,
      maxBuffer,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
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

const MODE = /^[0-7]{6}$/;

/**
 * The objects changed from commit `base` to commit `head` in the clone at `root`, each with its
 * old and new path and mode and its content facts, or `{ unknown }`. `configPath` names the
 * config whose `lint` key is a fact; `resultJob` is the base config's result job (null when that
 * config can't be read, which makes every workflow's effects unknown).
 */
export function objectsBetween(root, base, head, { configPath, resultJob }) {
  const raw = git(
    root,
    ["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "--abbrev=64", base, head],
    64 * 1024 * 1024
  );
  if (raw === null) {
    return unknownBecause("git couldn't diff the two commits");
  }
  const fields = raw.toString("utf8").split("\0");
  if (fields.at(-1) === "") fields.pop();
  const objects = [];
  const blobOf = (sha) => {
    if (ZERO.test(sha)) return null;
    const bytes = git(root, ["cat-file", "blob", sha]);
    return bytes !== null && gitBlobId(bytes, sha.length) === sha ? new Uint8Array(bytes) : undefined;
  };
  const configKey = pathKey(configPath);
  const defaultKey = pathKey(".github/ci-kit.json");
  for (let i = 0; i < fields.length; i += 2) {
    const meta = fields[i].match(/^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/);
    const path = fields[i + 1];
    if (!meta || typeof path !== "string" || !MODE.test(meta[1]) || !MODE.test(meta[2])) {
      return unknownBecause("git's diff couldn't be read");
    }
    if (objects.length >= CONTEXT_LIMITS.objects) {
      return unknownBecause(`more than ${CONTEXT_LIMITS.objects} changed objects`);
    }
    const [, oldMode, newMode, oldSha, newSha, status] = meta;
    const old = status === "A" ? null : path;
    const now = status === "D" ? null : path;
    const mode = { old: old === null ? null : oldMode, new: now === null ? null : newMode };
    const regular = (value) => value === null || value === "100644" || value === "100755";
    let content;
    if (!regular(mode.old) || !regular(mode.new)) {
      // A link, submodule or tree is denied by its mode; its content isn't read.
      content = { encoding: "text", ignoreLines: "none", lintKey: "unchanged", workflowEffects: [] };
    } else {
      const before = old === null ? null : blobOf(oldSha);
      const after = now === null ? null : blobOf(newSha);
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

/**
 * Whether `file` would be written outside every place git keeps this clone: its working tree, its
 * git directory and the common one, and every linked worktree. Paths are compared through every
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
  if (!top || !gitDir || !common || typeof listed !== "string") return "unknown";
  const worktrees = listed
    .split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
  try {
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
      return !(way === ".." || way.startsWith("../") || way.startsWith("..\\") || isAbsolute(way));
    };
    return ![top, gitDir, common, ...worktrees].some(within);
  } catch {
    return "unknown";
  }
}

export { isPlainBranch };
