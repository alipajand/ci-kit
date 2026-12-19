/**
 * Where the ci-kit configuration comes from, and so who controls it.
 *
 * - `base` (the default since 2.0.0, #44): on a `pull_request` run, the pull request's base commit (`pull_request.base.sha` from
 *   the event, which GitHub writes). A change to the config then applies only once it's merged.
 *   On a `merge_group` run, the merge group's base commit (`merge_group.base_sha`), when its
 *   config opts in to merge queue planning (`mergeQueue: { "plan": "impact" }`); otherwise, and
 *   whenever that config can't be read, the checkout, exactly as before (`mergeGroupConfig`).
 *   Every other event reads the checkout, which is already on the branch it runs for.
 * - `workspace`: the checkout. On a `pull_request` run that is the pull request's own merge
 *   commit, so the pull request can edit the policy that plans and judges it. It is an explicit
 *   opt-out, which ci-kit lint reports (`workspace-config`); 1.x made it the default.
 *
 * The choice is an action input, set in the workflow, never a config key: a config can't vouch
 * for itself. With `base`, a base commit that has no config is the adoption pull request
 * ("bootstrap"): the plan runs every job and the judge requires every job in `needs` to succeed,
 * which is at least as strict as any configuration could be. Anything else that goes wrong
 * throws, so the plan fails (every job runs) and the judge fails.
 */

import { parseConfig, readConfigText, repositoryPath } from "./config.mjs";
import { digestOf } from "./evidence.mjs";
import { readFileAtCommit, revParse } from "./github.mjs";

export const CONFIG_SOURCES = ["workspace", "base"];

/** The source a plan or result step reads when it gives no `config-source` (1.x: `workspace`). */
export const DEFAULT_CONFIG_SOURCE = "base";

const COMMIT_SHA = /^[0-9a-f]{40,64}$/;

// A checkout with core.autocrlf (Windows) holds the config with CRLF, the commit with LF: the
// same config, so line endings alone don't make the notice that the pull request changes it.
const lf = (text) => text.replace(/\r\n/g, "\n");

/**
 * @param {{ root: string, configPath: string, source?: string, event: string, payload: object,
 *   repository?: string, token?: string, readAt?: typeof readFileAtCommit }} input
 * @returns {Promise<{ origin: "workspace" | "base" | "bootstrap", config: object | null,
 *   path: string, sha: string, via: string, changed: boolean, unreadable?: string,
 *   digest: string }>}
 *   `config` is null only for `bootstrap`; `changed` says the checkout's copy differs from the
 *   base's; `unreadable` (origin `base` only) is why the checkout holds a copy that can't be read
 *   from a checkout (a symbolic link, too large), or ""; `digest` is the `sha256:` digest of the config file's bytes (empty for `bootstrap`),
 *   which plan evidence binds to.
 */
export async function resolveConfig({
  root,
  configPath,
  source = DEFAULT_CONFIG_SOURCE,
  event,
  payload,
  repository = "",
  token = "",
  readAt = readFileAtCommit,
}) {
  if (!CONFIG_SOURCES.includes(source)) {
    throw new Error(`ci-kit: config-source must be ${CONFIG_SOURCES.join(" or ")}`);
  }
  if (source === "base" && event === "merge_group") {
    // The base decides first, so a queued pull request that deletes or breaks the checkout's
    // config is still planned by the base that opted in; otherwise the checkout, as before.
    const base = await mergeGroupConfig({ configPath, payload, repository, token, readAt, root });
    if (base) {
      return base;
    }
  }
  if (source === "workspace" || event !== "pull_request") {
    const text = readConfigText(root, configPath);
    return {
      origin: "workspace",
      config: parseConfig(text, configPath),
      path: configPath,
      sha: "",
      via: "",
      changed: false,
      digest: digestOf(text),
    };
  }
  const path = repositoryPath(configPath);
  const sha = payload?.pull_request?.base?.sha ?? "";
  if (!COMMIT_SHA.test(sha)) {
    throw new Error("ci-kit: config-source base needs the pull request's base commit (pull_request.base.sha)");
  }
  const found = await readAt({ root, sha, path, repository, token });
  if (found === null) {
    return { origin: "bootstrap", config: null, path, sha, via: "", changed: true, digest: "" };
  }
  const config = parseBaseConfig(found.text, `${path} at the base commit ${sha.slice(0, 9)}`);
  return {
    origin: "base",
    config,
    path,
    sha,
    via: found.via,
    ...changedFromBase(root, path, found.text),
    digest: digestOf(found.text),
  };
}

/**
 * The base commit's config, parsed. An error says which copy it is about: on a pull request the
 * checkout's config can be valid while the base's isn't (a pull request that adds `version` to a
 * base that has none), and the message alone would send its author to the file they just fixed.
 */
function parseBaseConfig(text, where) {
  try {
    return parseConfig(text, where);
  } catch (error) {
    if (error.message.includes(where)) {
      throw error;
    }
    throw new Error(
      `${error.message}. This is ${where}, the base branch's copy, which config-source base reads: ` +
        "a fix in the pull request's own copy applies once it is merged",
      { cause: error }
    );
  }
}

/**
 * Whether the checkout's config differs from the base's text, a deleted one included, and why
 * the checkout's copy can't be read when it is there but can't be (`unreadable`, else "").
 */
function changedFromBase(root, path, baseText) {
  let head = null;
  let unreadable = "";
  try {
    head = readConfigText(root, path);
  } catch (error) {
    // No config in the checkout: the change deletes it, or there is no checkout at all (a result
    // job that doesn't check out), which has nothing to compare. A copy that is there but can't
    // be read (a symbolic link, one too large) compares as missing too, and says why: the plan
    // keeps the base's copy, but a plan, result or lint that reads the checkout fails on it.
    if (!/\(ENOENT\)$/.test(error.message)) {
      unreadable = error.message.replace(/^ci-kit config: /, "");
    }
  }
  return {
    changed: head === null ? revParse(root, "HEAD") !== "" : lf(head) !== lf(baseText),
    unreadable,
  };
}

/**
 * The config for a `merge_group` run under `config-source: base`. The merge group's base commit
 * (`merge_group.base_sha`, the target branch's tip that GitHub built the group on) holds the
 * trusted config. When that config opts in to `mergeQueue: { "plan": "impact" }`, it is the
 * config, with origin `base`, and the checkout's copy is only compared with it (a queued pull
 * request that deletes or breaks it is still planned). In every other case the result is null
 * and the caller reads the checkout, the same answer as before merge queue planning existed: a
 * base SHA that isn't a full commit SHA, a base commit with no config, a config that doesn't read
 * or doesn't parse, or one that doesn't opt in. The checkout's origin is `workspace`, which
 * `mergeQueuePlan` never scopes, so each of those plans every job, and a merge group's own copy
 * of the config can't opt itself in.
 */
async function mergeGroupConfig({ configPath, payload, repository, token, readAt, root }) {
  const sha = payload?.merge_group?.base_sha ?? "";
  if (typeof sha !== "string" || !COMMIT_SHA.test(sha) || /^0+$/.test(sha)) {
    return null;
  }
  let path;
  let found;
  let config;
  try {
    path = repositoryPath(configPath);
    found = await readAt({ root, sha, path, repository, token });
    if (found === null) {
      return null;
    }
    config = parseConfig(found.text, `${path} at the merge group's base commit ${sha.slice(0, 9)}`);
  } catch {
    // Unreadable or invalid on the base: plan as if the base hadn't opted in, which runs everything.
    return null;
  }
  if (config.mergeQueue?.plan !== "impact") {
    return null;
  }
  return {
    origin: "base",
    config,
    path,
    sha,
    via: found.via,
    ...changedFromBase(root, path, found.text),
    digest: digestOf(found.text),
  };
}

/** One line describing where the config came from, for the log and the summary. */
export function describeSource({ origin, path, sha, via }) {
  switch (origin) {
    case "base":
      return `Config: ${path} from the base commit ${sha.slice(0, 9)} (${via}).`;
    case "bootstrap":
      return `Config: no ${path} on the base commit ${sha.slice(0, 9)}, so there is no trusted config yet.`;
    default:
      return `Config: ${path} from the checkout.`;
  }
}
