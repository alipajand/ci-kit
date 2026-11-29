/**
 * Where the ci-kit configuration comes from, and so who controls it.
 *
 * - `workspace` (the default): the checkout. On a `pull_request` run that is the pull request's
 *   own merge commit, so the pull request can edit the policy that plans and judges it.
 * - `base`: on a `pull_request` run, the pull request's base commit (`pull_request.base.sha` from
 *   the event, which GitHub writes). A change to the config then applies only once it's merged.
 *   Every other event reads the checkout, which is already on the branch it runs for.
 *
 * The choice is an action input, set in the workflow, never a config key: a config can't vouch
 * for itself. With `base`, a base commit that has no config is the adoption pull request
 * ("bootstrap"): the plan runs every job and the judge requires every job in `needs` to succeed,
 * which is at least as strict as any configuration could be. Anything else that goes wrong
 * throws, so the plan fails (every job runs) and the judge fails.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig, repositoryPath } from "./config.mjs";
import { digestOf } from "./evidence.mjs";
import { readFileAtCommit, revParse } from "./github.mjs";

export const CONFIG_SOURCES = ["workspace", "base"];

const COMMIT_SHA = /^[0-9a-f]{40,64}$/;

// A checkout with core.autocrlf (Windows) holds the config with CRLF, the commit with LF: the
// same config, so line endings alone don't make the notice that the pull request changes it.
const lf = (text) => text.replace(/\r\n/g, "\n");

/**
 * @param {{ root: string, configPath: string, source?: string, event: string, payload: object,
 *   repository?: string, token?: string, readAt?: typeof readFileAtCommit }} input
 * @returns {Promise<{ origin: "workspace" | "base" | "bootstrap", config: object | null,
 *   path: string, sha: string, via: string, changed: boolean, digest: string }>}
 *   `config` is null only for `bootstrap`; `changed` says the checkout's copy differs from the
 *   base's; `digest` is the `sha256:` digest of the config file's bytes (empty for `bootstrap`),
 *   which plan evidence binds to.
 */
export async function resolveConfig({
  root,
  configPath,
  source = "workspace",
  event,
  payload,
  repository = "",
  token = "",
  readAt = readFileAtCommit,
}) {
  if (!CONFIG_SOURCES.includes(source)) {
    throw new Error(`ci-kit: config-source must be ${CONFIG_SOURCES.join(" or ")}`);
  }
  if (source === "workspace" || event !== "pull_request") {
    const text = readCheckoutConfig(root, configPath);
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
  const config = parseConfig(found.text, `${path} at the base commit ${sha.slice(0, 9)}`);
  let head = null;
  try {
    head = readFileSync(join(root, path), "utf8");
  } catch {
    // No config in the checkout: the pull request deletes it, or there is no checkout at all (a
    // result job that doesn't check out), which has nothing to compare.
  }
  return {
    origin: "base",
    config,
    path,
    sha,
    via: found.via,
    changed: head === null ? revParse(root, "HEAD") !== "" : lf(head) !== lf(found.text),
    digest: digestOf(found.text),
  };
}

/** The checkout's config text, or the same error `loadConfig` gives. */
function readCheckoutConfig(root, configPath) {
  try {
    return readFileSync(join(root, configPath), "utf8");
  } catch (error) {
    throw new Error(`ci-kit config: cannot read ${configPath} (${error.code ?? error.message})`);
  }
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
