/**
 * The GitHub Actions environment: the event context, step outputs and summaries, action inputs,
 * the REST API and git. Node built-ins only, so no action needs an install.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { outputFileText, plainText } from "./encode.mjs";

/** An action input (`with:`), as the runner passes it: `INPUT_<NAME>`. */
export function input(name, fallback = "") {
  const value = process.env[`INPUT_${name.toUpperCase()}`];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
}

/**
 * Like `input`, but only an unset input takes `fallback`: one set to an empty or blank value is
 * "", for the caller to refuse. The runner applies an `action.yml` default only when the input is
 * omitted, so an empty value is one the workflow supplied (an expression that resolved to ""),
 * and must not silently select the default.
 */
export function presentInput(name, fallback) {
  const value = process.env[`INPUT_${name.toUpperCase()}`];
  return value === undefined ? fallback : value.trim();
}

/** The event payload, or an empty object outside Actions. */
export function eventPayload() {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path || !existsSync(path)) {
    return {};
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * The run's context. `baseRef` is the pull request's base branch, or the branch a push or a manual
 * run is on. A called workflow (`workflow_call`) sees its caller's event.
 */
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function runContext(env = process.env, payload = eventPayload()) {
  const event = env.GITHUB_EVENT_NAME ?? "";
  const pull = payload.pull_request ?? null;
  return {
    event,
    baseRef: event === "pull_request" ? (pull?.base?.ref ?? env.GITHUB_BASE_REF ?? "") : (env.GITHUB_REF_NAME ?? ""),
    draft: event === "pull_request" && pull?.draft === true,
    prNumber: Number.isSafeInteger(pull?.number) && pull.number > 0 ? pull.number : null,
    // The pull request's labels when the event fired: a run triggered by labeling sees the label.
    labels:
      event === "pull_request" && Array.isArray(pull?.labels)
        ? pull.labels.map((label) => label?.name).filter((name) => typeof name === "string")
        : [],
    before: payload.before ?? "",
    after: payload.after ?? "",
    repository: REPOSITORY.test(env.GITHUB_REPOSITORY ?? "") ? env.GITHUB_REPOSITORY : "",
    runSha: env.GITHUB_SHA ?? "",
    mergeGroup: mergeGroupOf(event, payload),
  };
}

const GROUP_SHA = /^[0-9a-f]{40,64}$/;

/**
 * A `merge_group` run's base commit, head commit and target branch, from the event payload
 * (`merge_group.base_sha`, `head_sha`, `base_ref`), or null on any other event. A value that
 * isn't a full commit SHA (an all-zero one included) or a plain `refs/heads/` branch becomes "",
 * so nothing else reaches git, a log or a plan reason, and the merge group plans every job.
 */
export function mergeGroupOf(event, payload) {
  if (event !== "merge_group") {
    return null;
  }
  const group = payload?.merge_group;
  const sha = (value) => (typeof value === "string" && GROUP_SHA.test(value) && !/^0+$/.test(value) ? value : "");
  const ref = typeof group?.base_ref === "string" ? group.base_ref : "";
  const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "";
  return {
    baseSha: sha(group?.base_sha),
    headSha: sha(group?.head_sha),
    baseRef: isPlainBranch(branch) ? branch : "",
  };
}

/**
 * Writes `outputs` to `$GITHUB_OUTPUT` (src/encode.mjs `outputFileText`: a value with a line break
 * goes in a heredoc, so it reads back the same and can't add a key). Outside Actions it prints
 * them, each line as plain text.
 */
export function setOutputs(outputs) {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, outputFileText(outputs));
  } else {
    // Shown, never read back: framed with LF on every platform, so no line ends in a CR shown as `?`.
    const text = outputFileText(outputs, { windows: false });
    for (const line of text.split("\n").slice(0, -1)) process.stdout.write(`${plainText(line)}\n`);
  }
}

// The workflow-command and Markdown encoders moved to src/encode.mjs; these names stay importable here.
export { codeBlock, errorText, escapeData, escapeProperty } from "./encode.mjs";

/** The bytes the step's job summary holds: 0 when there is none, null when it can't be read. */
export function summarySize() {
  if (!process.env.GITHUB_STEP_SUMMARY) return 0;
  try {
    return statSync(process.env.GITHUB_STEP_SUMMARY).size;
  } catch {
    return null;
  }
}

/** Appends Markdown to the job summary, when there is one. */
export function summary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
}

// The query may hold percent-encoded bytes (`%2F`), so a branch name can be a filter value; the
// path itself stays plain. The repository itself (`/repos/<owner>/<name>`, its id and default
// branch) is one of them.
const API_PATH =
  /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?(\?(?:[A-Za-z0-9_=&.-]|%[0-9A-F]{2})*)?$/;
const REPOSITORY_ROOT = /^\/repos\/[^/]+\/[^/]+$/;

// Paths outside a repository that this module reads itself (R15, "Identity and attribution"),
// each built here from a literal and an App slug of GitHub's form, and read with GET only, through
// `fixedGet`, which no caller of `request` or `api` can reach.
const APP_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,32}[a-z0-9])?$/;
const FIXED_PATHS = [/^\/user$/, /^\/apps\/[a-z0-9-]+$/, /^\/users\/[a-z0-9-]+%5Bbot%5D$/];

/**
 * One request to the REST API with the run's token. Only `/repos/<owner>/<name>` and
 * `/repos/<owner>/<name>/…` paths made of plain characters are allowed, so nothing read from the
 * event file can redirect or extend the request.
 *
 * `signal` cancels it (an `AbortSignal`: the request, the body read included, rejects with its
 * reason). `observe`, when given, is called once per request with what it cost (`observation`),
 * whether or not an answer arrived. A failure before a whole answer arrived that isn't a
 * cancellation (DNS, TLS, a reset connection, a body cut off) is marked `network: true`: the
 * failures an idempotent read may retry (`isTransient`).
 */
async function request(method, path, token, body, options = {}) {
  // A `.` or `..` segment is refused, in the path or as a query value. `..` inside a segment is
  // plain text: a file name (`ci..json`), a check name, or a compare of two commits (`a...b`).
  // The bare repository path is read only: no method but GET reaches it.
  const bare = REPOSITORY_ROOT.test(path.split("?")[0]);
  if (!API_PATH.test(path) || (bare && method !== "GET") || dotSegment(path)) {
    throw new Error("refusing an unexpected API path");
  }
  return send(method, path, token, body, options);
}

const dotSegment = (path) => path.split(/[/?&=]/).some((segment) => segment === ".." || segment === ".");

/** A GET of one of the fixed paths this module builds (`apiUser`, `apiApp`, `apiBotUser`). */
function fixedGet(path, token) {
  if (!FIXED_PATHS.some((pattern) => pattern.test(path)) || dotSegment(path)) {
    throw new Error("refusing an unexpected API path");
  }
  return send("GET", path, token, undefined, {});
}

/** Sends one request to a path a gate above has already allowed. */
async function send(method, path, token, body, { observe, signal, link = false } = {}) {
  const base = new URL(process.env.GITHUB_API_URL || "https://api.github.com");
  if (base.protocol !== "https:") {
    throw new Error("GITHUB_API_URL must be https");
  }
  const url = new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base.origin);
  const started = performance.now();
  const network = (error) => {
    if (error !== null && typeof error === "object" && error.name !== "AbortError" && !signal?.aborted) {
      error.network = true;
    }
    return error;
  };
  const httpError = (response, githubMessage) => {
    const error = new Error(`HTTP ${response.status} for ${path.split("?")[0]}`);
    error.status = response.status;
    // GitHub's own message, kept only to tell answers like "Branch not protected" apart; it is
    // compared, never printed.
    error.githubMessage = githubMessage;
    return error;
  };
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        "x-github-api-version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    // No answer at all: a metered request is still counted.
    observe?.(observation(null, path, 0, performance.now() - started));
    throw network(error);
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    // The status and headers arrived, the body didn't: still a request, of unknown size. An
    // error answer stays an error of its status.
    observe?.(observation(response, path, null, performance.now() - started));
    throw response.ok ? network(error) : httpError(response, "");
  }
  observe?.(observation(response, path, Buffer.byteLength(text), performance.now() - started));
  if (!response.ok) {
    let message = "";
    try {
      const answer = JSON.parse(text);
      message = typeof answer?.message === "string" ? answer.message.slice(0, 200) : "";
    } catch {
      // Not JSON: no message to compare.
    }
    throw httpError(response, message);
  }
  const parsed = JSON.parse(text);
  // `link`: the answer with its `Link` header, the only header a caller reads (`apiPage`).
  return link ? { body: parsed, link: response.headers.get("link") } : parsed;
}

/**
 * Whether a failed read may be tried once more: a network failure (`request`'s `network`), or a
 * gateway's 502, 503 or 504. Never a rate limit (403, 429), an authorization failure (401, 403),
 * another HTTP error, a cancellation, an answer that isn't JSON, or a check the caller made.
 */
export const isTransient = (error) => error?.network === true || [502, 503, 504].includes(error?.status);

// Where GitHub's API redirects a release asset download. The redirect is followed only to these
// hosts, and without the token.
const ASSET_HOSTS = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const PREDICATES = new Set(["https://slsa.dev/provenance/v1", "https://cyclonedx.org/bom"]);
const ASSET_PATH = /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/assets\/\d+$/;

/**
 * Downloads a release asset (`/repos/<owner>/<name>/releases/assets/<id>`) with a GET and returns
 * its bytes, at most `maxBytes`. The API answers with a redirect to GitHub's asset storage; it is
 * followed once, only to a GitHub asset host, over https, with no Authorization header.
 */
export async function downloadAsset(path, token = process.env.GITHUB_TOKEN, { maxBytes = 16 * 1024 * 1024 } = {}) {
  if (!ASSET_PATH.test(path)) {
    throw new Error("refusing an unexpected release asset path");
  }
  const base = new URL(process.env.GITHUB_API_URL || "https://api.github.com");
  if (base.protocol !== "https:") {
    throw new Error("GITHUB_API_URL must be https");
  }
  const first = await fetch(new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base.origin), {
    redirect: "manual",
    headers: {
      accept: "application/octet-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "x-github-api-version": "2022-11-28",
    },
  });
  // A response that isn't read is cancelled, so its connection isn't held while verification goes on.
  const discard = (unread) => unread.body?.cancel().catch(() => {});
  let response = first;
  if (first.status >= 300 && first.status < 400) {
    await discard(first);
    const location = new URL(first.headers.get("location") ?? "", "https://invalid.invalid");
    if (location.protocol !== "https:" || !ASSET_HOSTS.has(location.hostname)) {
      throw new Error("the asset download redirected somewhere other than GitHub's asset storage");
    }
    response = await fetch(location, { redirect: "error", headers: { accept: "application/octet-stream" } });
  }
  if (!response.ok) {
    await discard(response);
    const error = new Error(`HTTP ${response.status} for ${path}`);
    error.status = response.status;
    throw error;
  }
  const tooLarge = () => new Error(`the asset is larger than ${maxBytes} bytes`);
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    await discard(response);
    throw tooLarge();
  }
  // Counted as it streams, so a body with no (or a false) Content-Length stops at the cap.
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, size);
}

/**
 * `gh attestation verify` for `file`: was it attested by `workflow` (a path in `repository`)
 * running for `sourceRef` at commit `sourceDigest`, with `predicateType`? With `bundle` (an
 * absolute path), gh verifies that Sigstore bundle instead of the copy it would fetch from GitHub.
 * Returns `{ status, predicates }`: "pass" with the verified statements' predicates, "fail", or
 * "unknown" when gh isn't installed, isn't signed in, can't reach GitHub or answers with output
 * that can't be read. gh does its own (read-only) API calls; nothing else here runs it.
 */
export function ghAttestationVerify({
  file,
  bundle,
  repository,
  workflow,
  sourceRef,
  sourceDigest,
  predicateType,
  run = spawnSync,
}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "") || !COMMIT_SHA.test(sourceDigest ?? "")) {
    throw new Error("refusing an unexpected repository or commit for gh attestation verify");
  }
  if (!/^refs\/tags\/v[0-9A-Za-z.+-]+$/.test(sourceRef ?? "") || !/^[A-Za-z0-9_./-]+\.ya?ml$/.test(workflow ?? "")) {
    throw new Error("refusing an unexpected ref or workflow for gh attestation verify");
  }
  const absolute = (path) => typeof path === "string" && path.startsWith("/");
  if (!PREDICATES.has(predicateType) || !absolute(file) || (bundle !== undefined && !absolute(bundle))) {
    throw new Error("refusing an unexpected predicate type, file or bundle for gh attestation verify");
  }
  const args = [
    "attestation",
    "verify",
    file,
    "--repo",
    repository,
    "--signer-workflow",
    `${repository}/${workflow}`,
    "--source-ref",
    sourceRef,
    "--source-digest",
    sourceDigest,
    "--predicate-type",
    predicateType,
    "--deny-self-hosted-runners",
    ...(bundle === undefined ? [] : ["--bundle", bundle]),
    "--format",
    "json",
  ];
  const result = run("gh", args, {
    encoding: "utf8",
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  if (result.error) {
    return { status: "unknown", why: result.error.code === "ENOENT" ? "gh isn't installed" : "gh couldn't run" };
  }
  if (result.status === 0) {
    let verified;
    try {
      verified = JSON.parse(`${result.stdout ?? ""}`);
    } catch {
      return { status: "unknown", why: "gh's answer can't be read" };
    }
    const statements = Array.isArray(verified) ? verified.map((entry) => entry?.verificationResult?.statement) : [];
    if (statements.length === 0 || statements.some((statement) => statement?.predicateType !== predicateType)) {
      return { status: "unknown", why: "gh's answer can't be read" };
    }
    return { status: "pass", predicates: statements.map((statement) => statement.predicate) };
  }
  const stderr = `${result.stderr ?? ""}`;
  if (
    /gh auth login|not logged in|authentication|HTTP 401|HTTP 403|rate limit|dial tcp|no such host|timeout|connection/i.test(
      stderr
    )
  ) {
    return { status: "unknown", why: "gh couldn't reach GitHub or isn't signed in" };
  }
  return { status: "fail" };
}

/** A GET against the REST API with the run's token (see `request`). */
export const api = (path, token = process.env.GITHUB_TOKEN, options = {}) =>
  request("GET", path, token, undefined, options);

/**
 * `GET /user`: the account a user token belongs to (R15, "Identity and attribution"). An App
 * installation token can't read it, and gets an error, never an identity.
 */
export const apiUser = (token = process.env.GITHUB_TOKEN) => fixedGet("/user", token);

/** Refuses a slug that isn't of GitHub's App-slug form, before any request is built from it. */
function appSlug(slug) {
  if (typeof slug !== "string" || !APP_SLUG.test(slug)) {
    throw new Error("refusing an App slug of an unexpected form");
  }
  return slug;
}

/** `GET /apps/{slug}`: the App GitHub names by that slug, whose `id` is its App id. */
export const apiApp = (slug, token = process.env.GITHUB_TOKEN) => fixedGet(`/apps/${appSlug(slug)}`, token);

/** `GET /users/{slug}[bot]`: the App's bot account, whose `id` is its bot user id and `type` is `Bot`. */
export const apiBotUser = (slug, token = process.env.GITHUB_TOKEN) =>
  fixedGet(`/users/${appSlug(slug)}%5Bbot%5D`, token);

/**
 * What one metered request cost: its status (0 for no answer), body bytes (null when the body
 * couldn't be read), milliseconds and the rate limit after it.
 */
function observation(response, path, bytes, ms) {
  const header = (name) => {
    const value = Number(response?.headers.get(name));
    return response?.headers.has(name) && Number.isSafeInteger(value) ? value : null;
  };
  return {
    // The path without its query: what kind of object was read, never a value from the query.
    path: path.split("?")[0],
    status: response?.status ?? 0,
    bytes,
    ms: Math.round(ms),
    limit: header("x-ratelimit-limit"),
    remaining: header("x-ratelimit-remaining"),
    used: header("x-ratelimit-used"),
    // When the window resets (epoch seconds): "used" restarts then, so a count spans windows by it.
    reset: header("x-ratelimit-reset"),
    resource: /^[a-z_]{1,40}$/.test(response?.headers.get("x-ratelimit-resource") ?? "")
      ? response.headers.get("x-ratelimit-resource")
      : null,
    retryAfter: header("retry-after"),
  };
}

/**
 * A GET like `api` that records what each request cost, for measuring the protected verifier's
 * reads (#26: the component graphs' API cost). `records` holds one `observation` per request, a
 * failed one included; nothing in it is a token or a response body.
 */
export function meteredApi() {
  const records = [];
  return {
    records,
    get: (path, token = process.env.GITHUB_TOKEN, { observe, signal } = {}) =>
      request("GET", path, token, undefined, {
        signal,
        observe: (record) => {
          records.push(record);
          observe?.(record);
        },
      }),
  };
}

/** A POST against the REST API with the run's token (see `request`). */
export const apiPost = (path, body, token = process.env.GITHUB_TOKEN) => request("POST", path, token, body);

/** A PATCH against the REST API with the run's token (see `request`). */
export const apiPatch = (path, body, token = process.env.GITHUB_TOKEN) => request("PATCH", path, token, body);

/**
 * Leads every git command: ignore `refs/replace/*`, which would let anything that wrote to the
 * clone before the plan swap one object (a config blob, a commit) for another.
 */
export const GIT = ["--no-replace-objects"];

/** `git rev-parse`, or "" when the revision doesn't exist (a shallow checkout). */
export function revParse(root, rev) {
  try {
    return execFileSync("git", [...GIT, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const COMMIT_SHA = /^[0-9a-f]{40,64}$/;

/**
 * The files changed between two commits, or null when either is unknown or isn't a full commit
 * SHA (the values come from the event payload, so nothing else reaches git's command line).
 * Names come back verbatim (`-z`): without it git quotes a name with non-ASCII characters, a
 * tab or a newline (`"\303\244.ts"`), and no glob for the real name matches it.
 * `threeDot` compares `head` with its merge base with `base`, as a pull request's "Files changed"
 * does.
 */
export function changedFilesBetween(root, base, head, { threeDot = false } = {}) {
  if (!COMMIT_SHA.test(base ?? "") || /^0+$/.test(base) || !COMMIT_SHA.test(head ?? "")) {
    return null;
  }
  const range = threeDot ? [`${base}...${head}`] : [base, head];
  try {
    return execFileSync("git", [...GIT, "diff", "--name-only", "-z", "--no-renames", ...range], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * The most a git read returns. A larger answer fails, so `commitReader` (src/adapters/reader.mjs)
 * refuses a blob larger than this, and the verifier's `treeReader` of the base does too.
 */
export const GIT_READ_BYTES = 16 * 1024 * 1024;

/**
 * The environment of an isolated git read: the caller's, less every `GIT_*` variable (none can
 * move the repository, its objects or its config), with no lazy fetch of an object a partial clone
 * lacks (that object is unknown, not read) and no prompt. The agent commands read the trusted base
 * this way (src/agent/context.mjs, #27); the planner doesn't, so a partial clone it plans from
 * still fetches what it reads.
 */
export const isolatedGitEnv = (env = process.env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([name]) => !/^GIT_/i.test(name))),
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
});

// What points git at one repository: none of it may reach a read of a submodule, as git itself
// clears it for one.
const REPOSITORY_ENV =
  /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|PREFIX)$/i;

/** `env` without the variables that name a repository, for a git command in a submodule. */
export const submoduleGitEnv = (env = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !REPOSITORY_ENV.test(name)));

/** The most `filterOverrides`' reads return: past it (some 500,000 files) the state is unknown. */
export const INDEX_READ_BYTES = 64 * 1024 * 1024;

/**
 * The `-c` options that keep `git status` in `root` from running a filter driver (#147). To compare
 * a file whose timestamps changed, git runs the `filter.<driver>.clean` or `process` program the
 * config names, which whoever wrote the config chose. `status` also runs in each submodule, whose
 * own config can name others, and hands these options down to it, so the drivers of every checked
 * out submodule are included.
 *
 * With its programs emptied, a driver filters nothing: git compares a file as it is on disk. One
 * that a driver would have cleaned to what is committed counts as changed, and one whose bytes are
 * what is committed doesn't, though a driver added since would clean it to something else.
 *
 * `read(dir, args, { nested })` runs git in `dir`, with no file-system monitor (`ls-files` would
 * run it), and gives its stdout, or null when it fails; `nested` is true in a submodule. Returns
 * null when a program could be missed or can't be turned off: a read that failed, or a driver or a
 * submodule whose name isn't UTF-8, or a driver's with an `=`, where `-c` would split it. Don't run
 * `status` then.
 *
 * The config is read before `status` runs, which reads it again: a driver another process adds in
 * between can still run. Whoever can write the config at that moment is outside what this guards
 * against, a clone prepared beforehand.
 */
export function filterOverrides(root, read) {
  const drivers = new Set();
  const seen = new Set();
  const visit = (dir, nested) => {
    const text = (args) => read(dir, args, { nested })?.toString("utf8") ?? null;
    // Bytes that aren't UTF-8 decode to this, so the name can't be given back to git.
    const garbled = (name) => name.includes("\ufffd");
    const names = text(["config", "--list", "--name-only", "-z"]);
    // Less only the line feed git ends it with: a directory's name can end in any other byte, or in
    // a line feed of its own, and a submodule looked for in another directory would be missed.
    const top = text(["rev-parse", "--show-toplevel"])?.replace(/\n$/, "");
    // The whole index, by names from the top, read from `dir` as `status` is: from the top itself,
    // git could find another repository (`core.worktree` can name a directory with its own .git).
    const index = text(["--no-literal-pathspecs", "ls-files", "--stage", "-z", "--full-name", "--", ":/"]);
    if (names === null || index === null || !top || garbled(top)) return false;
    for (const name of names.split("\0")) {
      const [, driver, key] = /^filter\.(.*)\.([^.]+)$/s.exec(name) ?? [];
      if (driver === undefined) continue;
      if (!driver.includes("=") && !garbled(driver)) drivers.add(driver);
      // Only these name a program `status` runs.
      else if (key === "clean" || key === "process") return false;
    }
    for (const entry of index.split("\0")) {
      const path = /^160000 [^\t]*\t(.+)$/s.exec(entry)?.[1];
      if (path === undefined) continue;
      if (garbled(path)) return false;
      const submodule = join(top, path);
      if (!existsSync(join(submodule, ".git"))) continue;
      const real = realpathSync(submodule);
      if (seen.has(real)) continue;
      seen.add(real);
      if (!visit(submodule, true)) return false;
    }
    return true;
  };
  try {
    if (!visit(root, false)) return null;
  } catch {
    return null;
  }
  return [...drivers].flatMap((driver) => [
    "-c",
    `filter.${driver}.clean=`,
    "-c",
    `filter.${driver}.process=`,
    "-c",
    `filter.${driver}.required=false`,
  ]);
}

/**
 * Runs a read-only git command. An answer larger than `GIT_READ_BYTES` sets `error` (ENOBUFS) but
 * can still leave `status` 0, so any `error` reads as a failed status: the limit is the same on
 * every run, and no caller takes an answer past it. `isolated` runs it in `isolatedGitEnv()`.
 */
const gitRead = (root, args, { isolated = false, encoding = "utf8" } = {}) => {
  const result = spawnSync("git", [...GIT, ...args], {
    cwd: root,
    encoding,
    maxBuffer: GIT_READ_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
    ...(isolated ? { env: isolatedGitEnv() } : {}),
  });
  return result.error ? { ...result, status: null } : result;
};

/**
 * The text of blob `oid`, held to its id: git checks a tree or a commit it parses against its id,
 * but hands back a blob's bytes unchecked, so an object store that holds other bytes under the id
 * (another `GIT_OBJECT_DIRECTORY`, a forged loose object) would be read as the committed file
 * (#27). A mismatch throws, like a failed read. Decoded as UTF-8, as before.
 */
function readBlob(root, oid, path, sha, options) {
  const blob = gitRead(root, ["cat-file", "blob", oid], { ...options, encoding: "buffer" });
  if (blob.status !== 0 || !Buffer.isBuffer(blob.stdout)) {
    throw new Error(`git couldn't read ${path} at ${sha.slice(0, 9)}`);
  }
  const bytes = blob.stdout;
  const id = createHash(oid.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
  if (id !== oid) {
    throw new Error(`${path} at ${sha.slice(0, 9)} doesn't match its blob id`);
  }
  return bytes.toString("utf8");
}

/** Throws unless `sha` is a full commit SHA the clone holds. */
function requireCommit(root, sha, options = {}) {
  if (!COMMIT_SHA.test(sha ?? "")) {
    throw new Error("refusing a commit that isn't a full SHA");
  }
  if (gitRead(root, ["cat-file", "-e", `${sha}^{commit}`], options).status !== 0) {
    throw new Error(`commit ${sha.slice(0, 9)} isn't in the clone`);
  }
}

/**
 * The names of the directories directly under `dir` ("" for the root) at commit `sha`, or an
 * empty list when there is no such directory. Throws when the clone doesn't hold the commit.
 */
export function listTreeDirs(root, sha, dir, options = {}) {
  return listTree(root, sha, dir, options)
    .filter((entry) => entry.type === "tree")
    .map((entry) => entry.name);
}

/**
 * The names of the regular files directly in `dir` at commit `sha` (no symbolic links or
 * submodules), or [] when the commit has no such directory.
 */
export function listTreeFiles(root, sha, dir, options = {}) {
  return listTree(root, sha, dir, options)
    .filter((entry) => entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"))
    .map((entry) => entry.name);
}

/** The names of the submodules directly in `dir` at commit `sha`, or [] when there is no such directory. */
export function listTreeSubmodules(root, sha, dir, options = {}) {
  return listTree(root, sha, dir, options)
    .filter((entry) => entry.type === "commit")
    .map((entry) => entry.name);
}

/** The names of the symbolic links directly in `dir` at commit `sha`, or [] when there is no such directory. */
export function listTreeLinks(root, sha, dir, options = {}) {
  return listTree(root, sha, dir, options)
    .filter((entry) => entry.mode === "120000")
    .map((entry) => entry.name);
}

/** `options.isolated`: every git read runs in `isolatedGitEnv()`. */
function listTree(root, sha, given, options = {}) {
  requireCommit(root, sha, options);
  // git names a tree entry without a leading `./` or a trailing `/`, so the directory is compared
  // in that form: `./apps` is `apps`, as `sha:./apps` was (#140 review). A path above the root throws.
  const normal = posix.normalize(given || ".").replace(/\/+$/, "");
  if (normal === ".." || normal.startsWith("../")) {
    throw new Error(`refusing ${given}: it isn't inside the repository`);
  }
  const dir = normal === "." ? "" : normal;
  const tree = dir ? `${sha}:${dir}` : `${sha}^{tree}`;
  if (dir) {
    // Absent only when its parent tree, read whole, has no entry for it: a tree object the clone
    // lacks (a partial clone whose fetch failed) throws instead of listing as empty (#140 review).
    const entry = gitRead(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", sha, "--", dir], options);
    if (entry.status !== 0) {
      throw new Error(`git couldn't list ${dir} at ${sha.slice(0, 9)}`);
    }
    if (!entry.stdout.split("\0").some((line) => line.endsWith(`\t${dir}`))) {
      return [];
    }
  }
  const listed = gitRead(root, ["ls-tree", "-z", tree], options);
  if (listed.status !== 0) {
    throw new Error(`git couldn't list ${dir || "the root"} at ${sha.slice(0, 9)}`);
  }
  return listed.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.match(/^(\d+) (\w+) [0-9a-f]+\t(.*)$/s))
    .filter(Boolean)
    .map((match) => ({ mode: match[1], type: match[2], name: match[3] }));
}

/**
 * What `path` (repository-relative, "" for the root) is at commit `sha`, and the files it stands
 * for: `{ kind: "file", files: [path] }` for a file (a symbolic link or a submodule included),
 * `{ kind: "directory", files }` for a directory, with every path git tracks below it, sorted,
 * or `{ kind: "absent", files: [] }`. The path is matched literally (`--literal-pathspecs`), never
 * as a glob. Throws when the clone doesn't hold the commit or git can't list it.
 */
export function pathAtCommit(root, sha, path) {
  requireCommit(root, sha);
  const literal = (args) => gitRead(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", ...args]);
  let kind = "directory";
  if (path !== "") {
    const entry = literal([sha, "--", path]);
    if (entry.status !== 0) {
      throw new Error(`git couldn't list ${path} at ${sha.slice(0, 9)}`);
    }
    const match = entry.stdout.split("\0").find((line) => line.endsWith(`\t${path}`));
    if (!match) {
      return { kind: "absent", files: [] };
    }
    kind = match.split(" ")[1] === "tree" ? "directory" : "file";
  }
  if (kind === "file") {
    return { kind, files: [path] };
  }
  const listed = literal(["-r", "--name-only", sha, ...(path === "" ? [] : ["--", path])]);
  if (listed.status !== 0) {
    throw new Error(`git couldn't list ${path || "the root"} at ${sha.slice(0, 9)}`);
  }
  const files = listed.stdout.split("\0").filter(Boolean);
  return { kind, files: files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}

/**
 * The refusal of an entry at a path that isn't a regular file (a symbolic link, a submodule, a
 * directory): a confirmed answer about the commit, not a failed read, so `notAFile` is set for a
 * caller that reports the two apart (`ci-kit diff`, `release verify`).
 */
const notAFile = (message) => Object.assign(new Error(message), { notAFile: true });

/**
 * The text of `path` at commit `sha`, or null when the commit has no such file. A symbolic link
 * (mode 120000) or a submodule there throws: its blob is a target path, not the file's text (#106,
 * P5). With `maxBytes` (below `GIT_READ_BYTES`), a blob larger than that throws before it is read.
 * The blob is held to its id (`readBlob`). With `isolated`, every git read runs in `isolatedGitEnv()`.
 */
export function readBlobAtCommit(root, sha, path, { maxBytes = GIT_READ_BYTES, isolated = false } = {}) {
  const options = { isolated };
  requireCommit(root, sha, options);
  // The tree entry decides first, whether or not its object is in the clone: absent only when the
  // lookup succeeds and lists nothing, so a submodule whose commit isn't fetched is refused, not
  // read as no file (#133 review). Literal: a leading ":" or a "*" isn't pathspec magic.
  const entry = gitRead(root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", sha, "--", path], options);
  if (entry.status !== 0) {
    throw new Error(`git couldn't read the tree of ${sha.slice(0, 9)}`);
  }
  if (entry.stdout === "") {
    return null;
  }
  const [mode, type, oid] = entry.stdout.split("\t")[0].split(" ");
  if (mode === "120000") {
    throw notAFile(`${path} at ${sha.slice(0, 9)} is a symbolic link, not a file`);
  }
  if (type !== "blob") {
    throw notAFile(`${path} at ${sha.slice(0, 9)} isn't a file`);
  }
  // An entry git lists in a form it never writes is no answer about the file.
  if (!/^[0-9a-f]{40,64}$/.test(oid ?? "")) {
    throw new Error(`git listed ${path} at ${sha.slice(0, 9)} in an unexpected form`);
  }
  if (maxBytes < GIT_READ_BYTES) {
    const size = gitRead(root, ["cat-file", "-s", oid], options);
    const bytes = size.status === 0 && /^\d+\n?$/.test(size.stdout) ? Number(size.stdout) : NaN;
    if (!Number.isSafeInteger(bytes)) {
      throw new Error(`git couldn't read ${path} at ${sha.slice(0, 9)}`);
    }
    if (bytes > maxBytes) {
      throw new Error(`${path} is larger than ${maxBytes} bytes`);
    }
  }
  return readBlob(root, oid, path, sha, options);
}

/**
 * The text of `path` at commit `sha` (`{ text, via, blob }`, `blob` the git blob id of the file
 * when the reader reports one), or null when the commit has no such file. Reads from git
 * when the commit is in the clone (a full plan checkout), otherwise from the contents API with
 * the run's token (a shallow result job). Anything that isn't a clear answer throws, so a caller
 * can't mistake an error for "no file". `sha` must be a full commit SHA and `path` a plain
 * repository path (`repositoryPath` in config.mjs): both reach git's command line and a URL.
 */
export async function readFileAtCommit({ root, sha, path, repository, token }) {
  if (!COMMIT_SHA.test(sha ?? "")) {
    throw new Error("refusing a commit that isn't a full SHA");
  }
  if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(path ?? "") || path.split("/").some((s) => /^\.\.?$/.test(s))) {
    throw new Error("refusing an unexpected repository path");
  }
  const git = (...args) => gitRead(root, args);
  if (git("cat-file", "-e", `${sha}^{commit}`).status === 0) {
    // Absent only when the tree lookup succeeds and lists nothing: a missing tree or blob object
    // is an error, not "no file".
    const entry = git("ls-tree", "-z", "--full-tree", sha, "--", path);
    if (entry.status !== 0) {
      throw new Error(`git couldn't read the tree of ${sha.slice(0, 9)}`);
    }
    if (entry.stdout === "") {
      return null;
    }
    const [mode, type, oid] = entry.stdout.split("\t")[0].split(" ");
    // A symbolic link's blob is its target path, not the file's text (#106, P5).
    if (mode === "120000") {
      throw notAFile(`${path} at ${sha.slice(0, 9)} is a symbolic link, not a file`);
    }
    if (type !== "blob") {
      throw notAFile(`${path} at ${sha.slice(0, 9)} isn't a file (${mode} ${type})`);
    }
    if (!/^[0-9a-f]{40,64}$/.test(oid ?? "")) {
      throw new Error(`git listed ${path} at ${sha.slice(0, 9)} in an unexpected form`);
    }
    return { text: readBlob(root, oid, path, sha), via: "git", blob: oid };
  }
  if (!repository) {
    throw new Error(`commit ${sha.slice(0, 9)} isn't in the clone, and there is no repository to ask the API`);
  }
  const read = await readFileViaApi({ sha, path, repository, token });
  return read === null ? null : { text: read.text, via: read.via, blob: read.blob };
}

const PLAIN_PATH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

/** Whether `path` is a plain repository path: plain segments, none of them `.` or `..`. */
export const isPlainPath = (path) =>
  PLAIN_PATH.test(path ?? "") && !path.split("/").some((segment) => /^\.\.?$/.test(segment));

/**
 * The text of `path` at commit `sha` (and its `bytes`), read through the contents API only, or null
 * when the commit has no such file. Anything else (not a file, too large to be returned inline, an API error)
 * throws. `get` is the API call, for tests.
 */
export async function readFileViaApi({ sha, path, repository, token, get = api }) {
  if (!COMMIT_SHA.test(sha ?? "")) {
    throw new Error("refusing a commit that isn't a full SHA");
  }
  if (!isPlainPath(path)) {
    throw new Error("refusing an unexpected repository path");
  }
  if (!REPOSITORY.test(repository ?? "")) {
    throw new Error("the repository must look like owner/name");
  }
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  let body;
  try {
    body = await get(`/repos/${repository}/contents/${encoded}?ref=${sha}`, token);
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    // The contents API answers 404 for a missing file and for a commit it can't see alike: only
    // a commit it does see makes the 404 mean "no file". Any error here throws.
    await get(`/repos/${repository}/commits/${sha}`, token);
    return null;
  }
  // A directory (a listing) or an entry the API names as something else isn't a file; a file it
  // won't return inline (too large) is no answer.
  if (Array.isArray(body) || (typeof body?.type === "string" && body.type !== "file")) {
    throw notAFile(`the contents API says ${path} at ${sha.slice(0, 9)} isn't a file`);
  }
  if (body?.type !== "file" || body.encoding !== "base64" || typeof body.content !== "string") {
    throw new Error(`the contents API didn't return ${path} at ${sha.slice(0, 9)} as a base64 file`);
  }
  // The contents API follows a symbolic link to a file in the repository and answers with the
  // target as a "file": an answer for another path is that, and is refused (#133 review). The git
  // reader refuses the link entry itself; this API can't show it when it reports the asked path.
  if (body.path !== undefined && body.path !== path) {
    throw notAFile(`the contents API answered for another path than ${path} at ${sha.slice(0, 9)} (a symbolic link)`);
  }
  const blob = typeof body.sha === "string" && /^[0-9a-f]{40,64}$/.test(body.sha) ? body.sha : "";
  // `bytes` too, for a caller that must check the encoding or the blob id itself (R15's grants).
  const bytes = Buffer.from(body.content, "base64");
  return { text: bytes.toString("utf8"), via: "api", blob, bytes };
}

const BRANCH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

/** Whether `name` is a branch name `readSettings` can put in an API path. */
export const isPlainBranch = (name) => BRANCH.test(name ?? "") && !name.split("/").some((part) => /^\.\.?$/.test(part));

/**
 * The settings of `branch` in `repository` that `assessSettings` (settings.mjs) checks, read
 * with `token`. Read-only GETs. Each answer is `{ value }`, or `{ unknown: why }` when the token
 * couldn't read it; nothing is guessed. `get` is the API call, for tests. Files (CODEOWNERS, its
 * errors, `files`) are read at `ref`, a full commit SHA of the branch, when one is given, so they
 * come from the same commit as whatever else the caller read; otherwise at the branch's name.
 */
export async function readSettings({ repository, branch, token, get = api, files = [], ref = "" }) {
  if (!REPOSITORY.test(repository ?? "")) {
    throw new Error("the repository must look like owner/name");
  }
  if (!isPlainBranch(branch)) {
    throw new Error("the branch name has characters ci-kit won't put in an API path");
  }
  if (ref && !COMMIT_SHA.test(ref)) {
    throw new Error("refusing a commit that isn't a full SHA");
  }
  // The ref files are read at: the commit, or the branch's name, which the contents API can't take
  // with a / in it.
  const at = ref || (branch.includes("/") ? "" : branch);
  const read = async (path, { absent } = {}) => {
    try {
      return { value: await get(path, token) };
    } catch (error) {
      if (absent && error.status === 404 && absent(error)) {
        return { value: null };
      }
      return { unknown: error.status ? `HTTP ${error.status}` : "no answer" };
    }
  };
  const repo = `/repos/${repository}`;
  let rules = await read(`${repo}/rules/branches/${branch}?per_page=100`);
  const isRule = (rule) => rule !== null && typeof rule === "object" && typeof rule.type === "string";
  if (!rules.unknown && (!Array.isArray(rules.value) || !rules.value.every(isRule))) {
    rules = { unknown: "an unexpected answer" };
  } else if (!rules.unknown && rules.value.length >= 100) {
    rules = { unknown: "more than one page of rules" };
  }
  const classic = await read(`${repo}/branches/${branch}/protection`, {
    absent: (error) => error.githubMessage === "Branch not protected",
  });

  let rulesets = { value: [] };
  const ids = [...new Set((rules.value ?? []).map((rule) => rule.ruleset_id).filter(Number.isInteger))];
  for (const id of ids) {
    const detail = await read(`${repo}/rulesets/${id}`);
    if (detail.unknown) {
      rulesets = detail;
      break;
    }
    rulesets.value.push(detail.value);
  }
  if (rules.unknown) {
    rulesets = { unknown: rules.unknown };
  }

  // The contents API answers 404 for a missing file and for a repository or ref the token can't
  // see alike. A 404 means "no file" only once the branch's top directory has been read.
  const top = at ? await read(`${repo}/contents?ref=${at}`) : { unknown: "a branch name with a /" };
  const seen = Array.isArray(top.value);
  const isBase64File = (body) =>
    body?.type === "file" &&
    body.encoding === "base64" &&
    typeof body.content === "string" &&
    // Buffer.from skips what isn't base64 and tolerates bad padding, so a corrupt answer would
    // decode to the wrong text: only content that is its own canonical encoding counts.
    Buffer.from(body.content.replace(/[\r\n]/g, ""), "base64").toString("base64") ===
      body.content.replace(/[\r\n]/g, "");

  let codeowners = { value: null };
  for (const path of ["/.github/CODEOWNERS", "/CODEOWNERS", "/docs/CODEOWNERS"]) {
    const query = at ? `?ref=${at}` : "";
    const found = await read(`${repo}/contents${path}${query}`, { absent: () => seen });
    if (found.unknown) {
      codeowners = found;
      break;
    }
    if (found.value) {
      if (!isBase64File(found.value)) {
        codeowners = { unknown: `${path.slice(1)} isn't a base64 file` };
      } else {
        codeowners = {
          value: { path: path.slice(1), text: Buffer.from(found.value.content, "base64").toString("utf8") },
        };
      }
      break;
    }
  }
  if (!at && !codeowners.unknown) {
    codeowners = { unknown: "CODEOWNERS is read from the default branch only for a branch name with a /" };
  }

  // GitHub's own check of CODEOWNERS: an owner that doesn't exist or can't write is reported here,
  // and GitHub assigns no review to them.
  let codeownersErrors = { unknown: "no CODEOWNERS to check" };
  if (codeowners.value) {
    codeownersErrors = await read(`${repo}/codeowners/errors?ref=${at || branch}`);
    if (codeownersErrors.value && !Array.isArray(codeownersErrors.value.errors)) {
      codeownersErrors = { unknown: "an unexpected answer" };
    }
  }

  // The branch's copies of `files`, to compare with the checkout's: null for a file it doesn't have.
  let branchFiles = { value: {} };
  for (const path of files) {
    if (!at || !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(path)) {
      branchFiles = {
        unknown: `can't read ${at ? "that path" : "a branch name with a /"} through the API`,
      };
      break;
    }
    const found = await read(`${repo}/contents/${path}?ref=${at}`, { absent: () => seen });
    if (found.unknown) {
      branchFiles = found;
      break;
    }
    if (found.value && !isBase64File(found.value)) {
      branchFiles = { unknown: `${path} isn't a base64 file` };
      break;
    }
    branchFiles.value[path] = found.value ? Buffer.from(found.value.content, "base64").toString("utf8") : null;
  }

  const collaborators = await read(`${repo}/collaborators?permission=push&affiliation=all&per_page=100`);
  const writers = collaborators.unknown
    ? collaborators
    : Array.isArray(collaborators.value) && collaborators.value.length < 100
      ? { value: collaborators.value.length }
      : { unknown: "more than one page of collaborators" };

  return { rules, classic, rulesets, codeowners, codeownersErrors, branchFiles, writers };
}

/** At most this many workflow files are read; a directory with more is unknown, never cut short. */
export const MAX_WORKFLOWS = 100;

/** The most entries the contents API lists for a directory: a listing this long may be cut short. */
export const CONTENTS_LISTING_LIMIT = 1000;

/**
 * What `ci-kit policy check` (policy.mjs) reads besides readSettings, all through GET requests at
 * one commit of `branch`: the branch (its commit, and the summary of classic branch protection
 * that any token that can read the repository sees), every workflow file in `.github/workflows`,
 * the paths of every file in the commit's tree, the config at `configPath`, and the policy file. The policy file is read at the branch's commit,
 * or, with `policyRepository`, at `policyRef` (a full commit SHA) of that repository: both
 * trusted refs, never the checkout. Each answer is `{ value }` or `{ unknown: why }`; a file that
 * isn't there is `{ value: null }` once the commit was seen. `get` is the API call, for tests.
 */
export async function readPolicyInputs({
  repository,
  branch,
  token,
  get = api,
  configPath,
  policyPath,
  policyRepository = "",
  policyRef = "",
}) {
  if (!REPOSITORY.test(repository ?? "")) {
    throw new Error("the repository must look like owner/name");
  }
  if (!isPlainBranch(branch)) {
    throw new Error("the branch name has characters ci-kit won't put in an API path");
  }
  for (const path of [configPath, policyPath]) {
    if (!isPlainPath(path)) {
      throw new Error("refusing an unexpected repository path");
    }
  }
  if (policyRepository && (!REPOSITORY.test(policyRepository) || !COMMIT_SHA.test(policyRef))) {
    throw new Error("a policy repository needs owner/name and a full commit SHA");
  }
  const why = (error) => (error?.status ? `HTTP ${error.status}` : "no answer");
  const file = async (args) => {
    try {
      const found = await readFileViaApi({ token, get, ...args });
      return { value: found ? { path: args.path, text: found.text } : null };
    } catch (error) {
      return { unknown: error.status ? why(error) : "an unexpected answer" };
    }
  };

  let summary;
  try {
    const body = await get(`/repos/${repository}/branches/${branch}`, token);
    const sha = body?.commit?.sha;
    summary = COMMIT_SHA.test(sha ?? "")
      ? { value: { sha, protection: body.protection ?? null } }
      : { unknown: "an unexpected answer" };
  } catch (error) {
    summary = {
      unknown:
        error?.status === 404 ? `HTTP 404: no branch ${branch}, or the token can't see the repository` : why(error),
    };
  }
  const sha = summary.value?.sha;
  const unread = { unknown: summary.unknown ? `the branch: ${summary.unknown}` : "" };

  let workflows = unread;
  if (sha) {
    workflows = await (async () => {
      let listing;
      try {
        listing = await get(`/repos/${repository}/contents/.github/workflows?ref=${sha}`, token);
      } catch (error) {
        if (error.status !== 404) return { unknown: why(error) };
        // A 404 means "no directory" only for a commit the token can see.
        try {
          await get(`/repos/${repository}/commits/${sha}`, token);
        } catch (seen) {
          return { unknown: why(seen) };
        }
        return { value: [] };
      }
      if (!Array.isArray(listing)) return { unknown: ".github/workflows isn't a directory" };
      if (listing.length >= CONTENTS_LISTING_LIMIT) {
        return { unknown: `.github/workflows lists ${CONTENTS_LISTING_LIMIT} entries or more, maybe not all of them` };
      }
      const names = listing
        .filter((entry) => entry?.type === "file" && /\.ya?ml$/.test(entry.name ?? ""))
        .map((entry) => `.github/workflows/${entry.name}`);
      if (names.length > MAX_WORKFLOWS) return { unknown: `more than ${MAX_WORKFLOWS} workflow files` };
      if (!names.every(isPlainPath)) return { unknown: "a workflow file name ci-kit won't put in an API path" };
      const read = [];
      for (const path of names.sort()) {
        const found = await file({ sha, path, repository });
        if (found.unknown) return { unknown: `${path}: ${found.unknown}` };
        // Listed at this commit, yet not there to read: the listing and the read disagree.
        if (!found.value) return { unknown: `${path}: listed, but not there to read` };
        read.push(found.value);
      }
      return { value: read };
    })();
  }

  // Every file's path at the commit, for the files CODEOWNERS must cover that are already there.
  let tree = unread;
  if (sha) {
    try {
      const body = await get(`/repos/${repository}/git/trees/${sha}?recursive=1`, token);
      tree =
        body?.truncated !== false || !Array.isArray(body.tree)
          ? { unknown: body?.truncated ? "the tree is too large to list in one answer" : "an unexpected answer" }
          : {
              value: body.tree
                .filter((entry) => entry?.type === "blob" && typeof entry.path === "string")
                .map((entry) => entry.path),
            };
    } catch (error) {
      tree = { unknown: why(error) };
    }
  }

  const config = sha ? await file({ sha, path: configPath, repository }) : unread;
  let policy;
  if (policyRepository) {
    policy = await file({ sha: policyRef, path: policyPath, repository: policyRepository });
  } else {
    policy = sha ? await file({ sha, path: policyPath, repository }) : unread;
  }
  return { summary, workflows, tree, config, policy };
}

/** Percent-encodes every byte outside `[A-Za-z0-9_.-]`, for a query value `API_PATH` accepts. */
export const encodeQueryValue = (value) =>
  [...Buffer.from(String(value), "utf8")]
    .map((byte) =>
      /[A-Za-z0-9_.-]/.test(String.fromCharCode(byte))
        ? String.fromCharCode(byte)
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
    )
    .join("");

/**
 * A GET like `api` that also gives the answer's `rel="next"` link: `{ body, next }`, where `next`
 * is the link's URL as GitHub wrote it, null on a page without one, or false when the header
 * can't be read (`nextLink`). Nothing else of the header
 * is read, and `next` is never requested as it is: `listAll` checks it and rebuilds the path.
 */
export async function apiPage(path, token = process.env.GITHUB_TOKEN, options = {}) {
  const { body, link } = await request("GET", path, token, undefined, { ...options, link: true });
  return { body, next: nextLink(link) };
}

/**
 * The `rel="next"` URL of a `Link` header: the URL, null when there is no header or no link in
 * it is `next`, or false when the header can't be read (too long, a link-value or parameter that
 * doesn't parse, more than one `next`). False isn't "no next page": `listAll` reports the listing
 * as incomplete, so a header ci-kit misreads can never end a listing early as if it were complete.
 * Parameters are read in any order, and `rel` quoted or as a token, as RFC 8288 allows.
 */
export function nextLink(header) {
  if (header === undefined || header === null || header === "") {
    return null;
  }
  if (typeof header !== "string" || header.length > 8192) {
    return false;
  }
  const nexts = [];
  for (const part of header.split(/,(?=\s*<)/)) {
    const value =
      /^\s*<([^<>\s]*)>((?:\s*;\s*[A-Za-z0-9!#$&+.^_`|~-]+\*?\s*=\s*(?:"[^"\\]*"|[A-Za-z0-9!#$%&'*+.^_`|~-]+))*)\s*$/.exec(
        part
      );
    if (value === null) {
      return false;
    }
    const params = [...value[2].matchAll(/;\s*([A-Za-z0-9!#$&+.^_`|~-]+\*?)\s*=\s*(?:"([^"]*)"|([^\s;]+))/g)];
    const rels = params.filter(([, name]) => name.toLowerCase() === "rel");
    if (rels.length > 1) {
      return false;
    }
    const rel = rels.length === 1 ? (rels[0][2] ?? rels[0][3]) : "";
    if (rel.toLowerCase().split(/\s+/).includes("next")) {
      nexts.push(value[1]);
    }
  }
  if (nexts.length > 1) {
    return false;
  }
  return nexts.length === 1 ? nexts[0] : null;
}

/** How many pages `listAll` reads at most, and how long a cursor it follows. */
export const PAGE_LIMITS = Object.freeze({ pages: 50, perPage: 100, cursor: 512 });

// The query keys a `next` link may add to the request's own: the page size and one position.
const POSITION_KEYS = ["page", "after", "before"];

/**
 * The path for a `next` link of a listing that began at `path`, or null when the link isn't one
 * this listing would produce. GitHub writes a listing's `next` link either as the same
 * `/repos/{owner}/{repo}/…` path or as `/repositories/{id}/…`; the latter counts only when `id`
 * is the repository's numeric id (`repositoryId`), so a link can't move the listing to another
 * repository. The rest of the path must be the request's, the query must hold the request's own
 * filters unchanged plus the page size and exactly one position (`page`, `after` or `before`),
 * and the URL must be on the API's own origin. The path is rebuilt from the request's path and
 * the position, re-encoded, so nothing else of the link reaches a request.
 */
export function followPath(path, next, { repositoryId = null, perPage = PAGE_LIMITS.perPage } = {}) {
  const base = new URL(process.env.GITHUB_API_URL || "https://api.github.com");
  let url;
  try {
    url = new URL(next);
  } catch {
    return null;
  }
  const prefix = base.pathname.replace(/\/$/, "");
  if (url.origin !== base.origin || url.username || url.password || url.hash || !url.pathname.startsWith(prefix)) {
    return null;
  }
  const [route, query = ""] = path.split("?");
  const own = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(route);
  if (!own) {
    return null;
  }
  const rest = own[3] ?? "";
  const linked = url.pathname.slice(prefix.length);
  const byName = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(linked);
  const byId = /^\/repositories\/([1-9][0-9]{0,15})(\/.*)?$/.exec(linked);
  const sameRepository = byName
    ? byName[1].toLowerCase() === own[1].toLowerCase() &&
      byName[2].toLowerCase() === own[2].toLowerCase() &&
      (byName[3] ?? "") === rest
    : byId !== null &&
      Number.isSafeInteger(repositoryId) &&
      repositoryId > 0 &&
      Number(byId[1]) === repositoryId &&
      (byId[2] ?? "") === rest;
  if (!sameRepository) {
    return null;
  }
  // The decoded key and value pairs, sorted, compared as pairs: joining them as text would let
  // `ref=main&actor=1` equal one filter whose value is `1&ref=main` (#122 review).
  const filters = (params) =>
    JSON.stringify(
      [...params]
        .filter(([key]) => key !== "per_page" && !POSITION_KEYS.includes(key))
        .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    );
  const params = url.searchParams;
  const positions = POSITION_KEYS.filter((key) => params.has(key));
  if (
    positions.length !== 1 ||
    params.getAll(positions[0]).length !== 1 ||
    params.getAll("per_page").join() !== String(perPage) ||
    filters(params) !== filters(new URLSearchParams(query))
  ) {
    return null;
  }
  const [key] = positions;
  const value = params.get(key);
  if (key === "page" ? !/^[1-9][0-9]{0,5}$/.test(value) : value.length === 0 || value.length > PAGE_LIMITS.cursor) {
    return null;
  }
  return `${route}?${query ? `${query}&` : ""}per_page=${perPage}&${key}=${encodeQueryValue(value)}`;
}

/**
 * Every item of a list endpoint, following its `rel="next"` links (`followPath`) to the page
 * without one, for at most `maxPages` pages. Never throws, and never turns an incomplete listing
 * into a short one: the answer is `{ items, complete: true, pages }` only when the last page read
 * had no `next` link, and otherwise `{ items, complete: false, pages, reason }`, where `reason` is
 * `cap` (the page limit was reached with a `next` link still there), `read-failed` (with
 * `status`, the HTTP status when there was one), `malformed-page` (an answer that isn't the list),
 * `unexpected-link` (a `next` link this listing wouldn't produce) or `repeated-page` (a `next`
 * link already followed). `key` names the array in an object answer. `get` is `apiPage`, for tests.
 */
export async function listAll(
  path,
  { token, get = apiPage, key = "", repositoryId = null, maxPages = PAGE_LIMITS.pages } = {}
) {
  const items = [];
  const seen = new Set();
  let current = `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE_LIMITS.perPage}`;
  for (let pages = 1; pages <= maxPages; pages++) {
    let page;
    try {
      page = await get(current, token);
    } catch (error) {
      return {
        items,
        complete: false,
        pages: pages - 1,
        reason: "read-failed",
        status: Number.isSafeInteger(error?.status) ? error.status : null,
      };
    }
    const list = key ? page?.body?.[key] : page?.body;
    // A page longer than the size asked for isn't the listing's: spreading a very long one would
    // also throw outside this function's answers (#122 review).
    if (
      !Array.isArray(list) ||
      list.length > PAGE_LIMITS.perPage ||
      (page.next !== null && typeof page.next !== "string")
    ) {
      return { items, complete: false, pages, reason: "malformed-page" };
    }
    for (const item of list) items.push(item);
    if (page.next === null) {
      return { items, complete: true, pages };
    }
    const next = followPath(path, page.next, { repositoryId });
    if (next === null) {
      return { items, complete: false, pages, reason: "unexpected-link" };
    }
    if (seen.has(next)) {
      return { items, complete: false, pages, reason: "repeated-page" };
    }
    seen.add(next);
    current = next;
  }
  return { items, complete: false, pages: maxPages, reason: "cap" };
}

/**
 * Every item of a list endpoint, 100 per page, for at most `maxPages` pages. `key` names the
 * array in an object answer (`{ total_count, jobs }`). `complete` is false when the last page
 * read was full, so more may exist; `total` is the answer's `total_count`, when every page read
 * gave the same one, and null otherwise.
 */
export async function listPages(path, { token, get = api, key = "", maxPages = 30 } = {}) {
  const items = [];
  let total = null;
  let counted = true;
  for (let page = 1; page <= maxPages; page++) {
    const body = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, token);
    const list = key ? body?.[key] : body;
    if (!Array.isArray(list)) {
      throw new Error(`an unexpected answer from ${path.split("?")[0]}`);
    }
    // Every page states its own count, and they agree: a page without one, or with another, leaves
    // the total unknown, never carried forward from an earlier page (#128 review).
    if (key) {
      const stated = Number.isSafeInteger(body.total_count) ? body.total_count : null;
      counted = counted && stated !== null && (page === 1 || stated === total);
      total = counted ? stated : null;
    }
    items.push(...list);
    if (list.length < 100) {
      return { items, complete: true, total };
    }
  }
  return { items, complete: false, total };
}

const CHECK_CONCLUSIONS = ["success", "failure"];
const CHECK_NAME = /^[A-Za-z0-9 _.:()/-]{1,100}$/;
const BRANCH_NAME = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const POSITIVE = (value) => Number.isSafeInteger(value) && value > 0;

/** A check run's body: a completed run with a title, a summary and the details. */
function checkBody({ conclusion, title, summary, text, detailsUrl, externalId }) {
  if (!CHECK_CONCLUSIONS.includes(conclusion)) {
    throw new Error("refusing an unexpected check conclusion");
  }
  // Only the verifier's base record (#112, src/verify.mjs `VERIFIED_BASE`).
  if (externalId !== undefined && !/^ci-kit-verify:base=([0-9a-f]{40}|[0-9a-f]{64})$/.test(externalId)) {
    throw new Error("refusing an unexpected check external id");
  }
  return {
    ...(externalId === undefined ? {} : { external_id: externalId }),
    status: "completed",
    conclusion,
    output: {
      title: String(title ?? "").slice(0, 200),
      summary: String(summary ?? "").slice(0, 2000),
      text: String(text ?? "").slice(0, 60000),
    },
    ...(detailsUrl ? { details_url: detailsUrl } : {}),
  };
}

/**
 * The protected verifier's API budget for one verification (#26; docs/evidence/graph-trial/README.md, "Cost").
 * Provisional, as the acceptance decision set them.
 */
export const VERIFIER_LIMITS = Object.freeze({
  /** Requests one verification makes, every attempt counted: a retry is a request. */
  requests: 500,
  /**
   * Of those, the requests only the mandatory checks may use: the run's jobs and its attempt,
   * and the verifier's own check run. What only narrows the plan (the workspace and component
   * graphs) stops short of them, and then every job is required.
   * 100, the reserve the acceptance decision approved: an inferred count of the mandatory
   * checks (32 attempts) was never measured or accepted, so it doesn't replace it (#26).
   */
  reserve: 100,
  /** The primary rate limit's remaining quota below which the component graphs aren't read. */
  quotaFloor: 1000,
  /** The same, as a share of the limit: the larger of the two applies. */
  quotaShare: 0.2,
  /** Tries of an idempotent read that failed transiently (`isTransient`): one retry. */
  attempts: 2,
  /** The pause before a retry: this many milliseconds, times a random 0.5 to 1.5, at most `maxDelayMs`. */
  delayMs: 250,
  maxDelayMs: 1000,
});

/**
 * Why the primary rate limit `rate` (`requestBudget`'s) leaves too little to start reading the
 * component graphs, or "": the core API's remaining quota must be at least `quotaFloor` and at
 * least `quotaShare` of the limit. An unknown quota, or another resource's, is a reason.
 */
export function quotaShortfall(rate, { quotaFloor, quotaShare } = VERIFIER_LIMITS) {
  if (!Number.isSafeInteger(rate?.limit) || !Number.isSafeInteger(rate?.remaining) || rate.limit <= 0) {
    return "the primary rate limit's remaining quota isn't known";
  }
  if (rate.resource !== "core") {
    return "the rate limit the API reported isn't the core API's";
  }
  const floor = Math.max(quotaFloor, Math.ceil(rate.limit * quotaShare));
  if (rate.remaining < floor) {
    return `${rate.remaining} of the primary rate limit's ${rate.limit} requests are left, fewer than ${floor}`;
  }
  return "";
}

/**
 * A count of one verification's API requests, at most `requests`, each attempt counted before it
 * is sent. Within `optional(fn)` a request is refused once only `reserve` are left, so the
 * mandatory checks keep them. `rate` is the primary rate limit as the latest answer reported it
 * (`{ limit, remaining, resource, reset }`), or null before any answer reported one.
 */
export function requestBudget({ requests = VERIFIER_LIMITS.requests, reserve = VERIFIER_LIMITS.reserve } = {}) {
  if (!Number.isSafeInteger(requests) || requests < 0 || !Number.isSafeInteger(reserve) || reserve < 0) {
    throw new Error("a request budget needs whole numbers of requests");
  }
  let spent = 0;
  let optional = 0;
  let rate = null;
  return {
    requests,
    reserve,
    get spent() {
      return spent;
    },
    /** Requests left for what only narrows the plan: none within the reserve. */
    get optionalLeft() {
      return Math.max(0, requests - reserve - spent);
    },
    get rate() {
      return rate;
    },
    /** Counts one request, or throws when the budget (or, within `optional`, the reserve) is reached. */
    take() {
      if (spent >= requests) {
        throw Object.assign(new Error(`the verification would make more than ${requests} API requests`), {
          budget: true,
        });
      }
      if (optional > 0 && spent >= requests - reserve) {
        throw Object.assign(
          new Error(`the verification keeps its last ${reserve} of ${requests} API requests for the mandatory checks`),
          { budget: true }
        );
      }
      spent += 1;
    },
    /** Runs `fn` with its requests limited to what the reserve leaves. */
    async optional(fn) {
      optional += 1;
      try {
        return await fn();
      } finally {
        optional -= 1;
      }
    },
    /** Takes the rate limit an answer reported (`observation`). */
    observe(record) {
      if (Number.isSafeInteger(record?.limit) && Number.isSafeInteger(record?.remaining)) {
        rate = {
          limit: record.limit,
          remaining: record.remaining,
          resource: record.resource ?? null,
          reset: record.reset ?? null,
        };
      }
    },
  };
}

/**
 * The API calls the protected verifier (verify.mjs) makes, bound to one repository and token.
 * Every identifier is checked before it reaches a path: run and pull request numbers are positive
 * integers, commits full SHAs, repository paths and branches plain, and a branch name is
 * percent-encoded into a query. `get`, `post` and `patch` are the API calls, for tests. The only
 * writes are the verifier's own check run (POST it in progress, then PATCH it complete).
 *
 * Every request, a retry included, is counted against `budget` (`requestBudget`) before it is
 * sent. A read that fails transiently (`isTransient`) is tried once more after a pause of
 * `retry.delayMs` (`VERIFIER_LIMITS`) times a random 0.5 to 1.5 (`random`), never a write. The
 * git database reads (`tree`, `treeAt`, `blob`) take `{ signal, onRetry }`: `signal` cancels the
 * request and its retry, and `onRetry` is called before a retry is sent, so a caller with a
 * budget of its own counts it too.
 */
export function verifierApi({
  repository,
  token,
  get = api,
  post = apiPost,
  patch = apiPatch,
  budget = requestBudget(),
  retry = {},
  random = Math.random,
}) {
  if (!REPOSITORY.test(repository ?? "")) {
    throw new Error("the repository must look like owner/name");
  }
  const repo = `/repos/${repository}`;
  const attempts = retry.attempts ?? VERIFIER_LIMITS.attempts;
  const delayMs = retry.delayMs ?? VERIFIER_LIMITS.delayMs;
  const maxDelayMs = retry.maxDelayMs ?? VERIFIER_LIMITS.maxDelayMs;
  // One GET, counted before each attempt. A transient failure is tried again, `attempts` in all,
  // after a short pause with jitter; the retry is a request like any other, counted by `budget`
  // and first by `onRetry` (the component graphs' own budget, which may refuse it), and `signal`
  // cancels it, the pause included. Anything else fails at once.
  const read = async (path, { signal, onRetry } = {}) => {
    for (let attempt = 1; ; attempt += 1) {
      budget.take();
      try {
        return await get(path, token, { signal, observe: budget.observe });
      } catch (error) {
        if (attempt >= attempts || !isTransient(error) || signal?.aborted) {
          throw error;
        }
      }
      onRetry?.();
      const pause = Math.min(maxDelayMs, Math.round(delayMs * (0.5 + random())));
      if (pause > 0) {
        await sleep(pause, undefined, signal ? { signal } : {});
      }
    }
  };
  // For `listPages` and `readFileViaApi`, which pass the token this API already holds.
  const reader = (path) => read(path);
  const number = (value, what) => {
    if (!POSITIVE(value)) {
      throw new Error(`refusing a ${what} that isn't a positive integer`);
    }
    return value;
  };
  const commit = (sha) => {
    if (!COMMIT_SHA.test(sha ?? "")) {
      throw new Error("refusing a commit that isn't a full SHA");
    }
    return sha;
  };
  const checkName = (name) => {
    if (!CHECK_NAME.test(name ?? "")) {
      throw new Error("refusing an unexpected check name");
    }
    return name;
  };
  return {
    /** The budget this API's requests are counted against (`requestBudget`). */
    budget,
    /** GET /actions/runs/{id}: the workflow run. */
    run: (id) => read(`${repo}/actions/runs/${number(id, "run id")}`),
    /** Every job of the run's latest attempt. */
    jobs: (id) =>
      listPages(`${repo}/actions/runs/${number(id, "run id")}/jobs?filter=latest`, {
        token,
        get: reader,
        key: "jobs",
        maxPages: 10,
      }),
    /** Every job of one attempt of the run. */
    attemptJobs: (id, attempt) =>
      listPages(`${repo}/actions/runs/${number(id, "run id")}/attempts/${number(attempt, "run attempt")}/jobs`, {
        token,
        get: reader,
        key: "jobs",
        maxPages: 10,
      }),
    /** The completed pull_request runs of any workflow on head commit `sha`, newest first. */
    runsForHead: (sha) =>
      listPages(`${repo}/actions/runs?event=pull_request&status=completed&head_sha=${commit(sha)}`, {
        token,
        get: reader,
        key: "workflow_runs",
        maxPages: 3,
      }),
    /** The open pull requests whose head is `owner:branch` (a fork's owner for a fork). */
    pullsForHead: (owner, branch) => {
      if (!/^[A-Za-z0-9_-]{1,39}$/.test(owner ?? "") || typeof branch !== "string" || branch === "") {
        throw new Error("refusing an unexpected head owner or branch");
      }
      return listPages(`${repo}/pulls?state=open&head=${encodeQueryValue(`${owner}:${branch}`)}`, {
        token,
        get: reader,
        maxPages: 3,
      });
    },
    /** GET /pulls/{number}: the pull request, with `mergeable` and `changed_files`. */
    pull: (n) => read(`${repo}/pulls/${number(n, "pull request number")}`),
    /** GET /git/trees/{sha}?recursive=1: every path of the commit's tree, with `truncated`. */
    tree: (sha, options) => read(`${repo}/git/trees/${commit(sha)}?recursive=1`, options),
    /**
     * GET /git/trees/{sha}: the entries directly in one tree (a commit's root tree when `sha` is a
     * commit), for a recursive listing GitHub truncated. Each tree is addressed by its own SHA.
     */
    treeAt: (sha, options) => read(`${repo}/git/trees/${commit(sha)}`, options),
    /** GET /git/blobs/{sha}: one blob, base64-encoded, addressed by its SHA. */
    blob: (sha, options) => read(`${repo}/git/blobs/${commit(sha)}`, options),
    /** GET /branches/{branch}: the branch, and the commit at its tip. */
    branch: (name) => {
      if (!BRANCH_NAME.test(name ?? "") || name.split("/").some((part) => /^\.\.?$/.test(part))) {
        throw new Error("refusing an unexpected branch name");
      }
      return read(`${repo}/branches/${name}`);
    },
    /** GET /compare/{base}...{head}: how `head` relates to `base` (`ahead`, `identical`, …). */
    compare: (base, head) => read(`${repo}/compare/${commit(base)}...${commit(head)}?per_page=1`),
    /** The text of `path` at `sha`, or null when there is no such file. */
    file: (sha, path) => readFileViaApi({ sha, path, repository, token, get: reader }),
    /** The entries of directory `path` ("" for the root) at `sha`, or null when it doesn't exist. */
    directory: async (sha, path) => {
      if (path !== "" && !isPlainPath(path)) {
        throw new Error("refusing an unexpected repository path");
      }
      const encoded = path === "" ? "" : `/${path.split("/").map(encodeURIComponent).join("/")}`;
      try {
        const body = await read(`${repo}/contents${encoded}?ref=${commit(sha)}`);
        if (!Array.isArray(body)) {
          throw new Error(`the contents API didn't list ${path || "the root"} as a directory`);
        }
        return body;
      } catch (error) {
        if (error.status === 404) {
          return null;
        }
        throw error;
      }
    },
    /** Every check run named `name` on `sha`, from any App and of every attempt. */
    checks: (sha, name) =>
      listPages(
        `${repo}/commits/${commit(sha)}/check-runs?check_name=${encodeQueryValue(checkName(name))}&filter=all`,
        {
          token,
          get: reader,
          key: "check_runs",
          maxPages: 3,
        }
      ),
    /**
     * POST /check-runs: the verifier's check run on `sha`, in progress. It is completed with
     * `updateCheck` only once the verdict and the check's own identity are known, so a write that
     * fails leaves it unfinished, never passing.
     */
    createCheck: (sha, { name, title, summary, detailsUrl }) => {
      budget.take();
      return post(
        `${repo}/check-runs`,
        {
          name: checkName(name),
          head_sha: commit(sha),
          status: "in_progress",
          output: { title: String(title ?? "").slice(0, 200), summary: String(summary ?? "").slice(0, 2000) },
          ...(detailsUrl ? { details_url: detailsUrl } : {}),
        },
        token
      );
    },
    /** PATCH /check-runs/{id}: completes the verifier's own check run with its verdict. */
    updateCheck: (id, fields) => {
      const path = `${repo}/check-runs/${number(id, "check run id")}`;
      const body = checkBody(fields);
      budget.take();
      return patch(path, body, token);
    },
  };
}
