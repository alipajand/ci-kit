/**
 * The GitHub Actions environment: the event context, step outputs and summaries, action inputs,
 * the REST API and git. Node built-ins only, so no action needs an install.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

/** An action input (`with:`), as the runner passes it: `INPUT_<NAME>`. */
export function input(name, fallback = "") {
  const value = process.env[`INPUT_${name.toUpperCase()}`];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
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
  };
}

/** Single-line value for `$GITHUB_OUTPUT`: newlines would start a new key. */
const oneLine = (value) => String(value).replace(/[\r\n]+/g, " ");

/** Appends `key=value` lines to `$GITHUB_OUTPUT` (and prints them outside Actions). */
export function setOutputs(outputs) {
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${oneLine(value)}`)
    .join("\n");
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${text}\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
}

/**
 * A workflow command's message, escaped as the runner unescapes it: a CR or LF in an error or a
 * path can't start a line of its own, and so can't be read as another workflow command.
 */
export const escapeData = (text) => String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/** A workflow command's property value (`file=`, `title=`), escaped as the runner expects. */
export const escapeProperty = (text) => escapeData(text).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** Appends Markdown to the job summary, when there is one. */
export function summary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
}

const API_PATH = /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+(\?[A-Za-z0-9_=&.-]*)?$/;

/**
 * A GET against the REST API with the run's token. Only `/repos/<owner>/<name>/…` paths made of
 * plain characters are allowed, so nothing read from the event file can redirect or extend the
 * request.
 */
export async function api(path, token = process.env.GITHUB_TOKEN) {
  if (!API_PATH.test(path) || path.split(/[/?&=]/).some((segment) => segment === ".." || segment === ".")) {
    throw new Error("refusing an unexpected API path");
  }
  const base = new URL(process.env.GITHUB_API_URL || "https://api.github.com");
  if (base.protocol !== "https:") {
    throw new Error("GITHUB_API_URL must be https");
  }
  const url = new URL(`${base.pathname.replace(/\/$/, "")}${path}`, base.origin);
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} for ${path.split("?")[0]}`);
    error.status = response.status;
    // GitHub's own message, kept only to tell answers like "Branch not protected" apart; it is
    // compared, never printed.
    error.githubMessage = await response
      .json()
      .then((body) => (typeof body?.message === "string" ? body.message.slice(0, 200) : ""))
      .catch(() => "");
    throw error;
  }
  return response.json();
}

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

const gitRead = (root, args) =>
  spawnSync("git", [...GIT, ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });

/** Throws unless `sha` is a full commit SHA the clone holds. */
function requireCommit(root, sha) {
  if (!COMMIT_SHA.test(sha ?? "")) {
    throw new Error("refusing a commit that isn't a full SHA");
  }
  if (gitRead(root, ["cat-file", "-e", `${sha}^{commit}`]).status !== 0) {
    throw new Error(`commit ${sha.slice(0, 9)} isn't in the clone`);
  }
}

/**
 * The names of the directories directly under `dir` ("" for the root) at commit `sha`, or an
 * empty list when there is no such directory. Throws when the clone doesn't hold the commit.
 */
export function listTreeDirs(root, sha, dir) {
  return listTree(root, sha, dir)
    .filter((entry) => entry.type === "tree")
    .map((entry) => entry.name);
}

/**
 * The names of the regular files directly in `dir` at commit `sha` (no symbolic links or
 * submodules), or [] when the commit has no such directory.
 */
export function listTreeFiles(root, sha, dir) {
  return listTree(root, sha, dir)
    .filter((entry) => entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755"))
    .map((entry) => entry.name);
}

/** The names of the symbolic links directly in `dir` at commit `sha`, or [] when there is no such directory. */
export function listTreeLinks(root, sha, dir) {
  return listTree(root, sha, dir)
    .filter((entry) => entry.mode === "120000")
    .map((entry) => entry.name);
}

function listTree(root, sha, dir) {
  requireCommit(root, sha);
  const tree = dir ? `${sha}:${dir}` : `${sha}^{tree}`;
  if (gitRead(root, ["cat-file", "-e", tree]).status !== 0) {
    return [];
  }
  const listed = gitRead(root, ["ls-tree", "-z", tree]);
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

/** The text of `path` at commit `sha`, or null when the commit has no such file. */
export function readBlobAtCommit(root, sha, path) {
  requireCommit(root, sha);
  const object = `${sha}:${path}`;
  if (gitRead(root, ["cat-file", "-e", object]).status !== 0) {
    return null;
  }
  const blob = gitRead(root, ["cat-file", "blob", object]);
  if (blob.status !== 0) {
    throw new Error(`git couldn't read ${path} at ${sha.slice(0, 9)}`);
  }
  return blob.stdout;
}

/**
 * The text of `path` at commit `sha`, or null when the commit has no such file. Reads from git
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
    if (type !== "blob" || !/^[0-9a-f]{40,64}$/.test(oid ?? "")) {
      throw new Error(`${path} at ${sha.slice(0, 9)} isn't a file (${mode} ${type})`);
    }
    const blob = git("cat-file", "blob", oid);
    if (blob.status !== 0) {
      throw new Error(`git couldn't read ${path} at ${sha.slice(0, 9)}`);
    }
    return { text: blob.stdout, via: "git" };
  }
  if (!repository) {
    throw new Error(`commit ${sha.slice(0, 9)} isn't in the clone, and there is no repository to ask the API`);
  }
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  let body;
  try {
    body = await api(`/repos/${repository}/contents/${encoded}?ref=${sha}`, token);
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    // The contents API answers 404 for a missing file and for a commit it can't see alike: only
    // a commit it does see makes the 404 mean "no file". Any error here throws.
    await api(`/repos/${repository}/commits/${sha}`, token);
    return null;
  }
  if (body?.type !== "file" || body.encoding !== "base64" || typeof body.content !== "string") {
    throw new Error(`the contents API didn't return ${path} at ${sha.slice(0, 9)} as a base64 file`);
  }
  return { text: Buffer.from(body.content, "base64").toString("utf8"), via: "api" };
}

const BRANCH = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;

/** Whether `name` is a branch name `readSettings` can put in an API path. */
export const isPlainBranch = (name) => BRANCH.test(name ?? "") && !name.split("/").some((part) => /^\.\.?$/.test(part));

/**
 * The settings of `branch` in `repository` that `assessSettings` (settings.mjs) checks, read
 * with `token`. Read-only GETs. Each answer is `{ value }`, or `{ unknown: why }` when the token
 * couldn't read it; nothing is guessed. `get` is the API call, for tests.
 */
export async function readSettings({ repository, branch, token, get = api, files = [] }) {
  if (!REPOSITORY.test(repository ?? "")) {
    throw new Error("the repository must look like owner/name");
  }
  if (!isPlainBranch(branch)) {
    throw new Error("the branch name has characters ci-kit won't put in an API path");
  }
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
  const top = branch.includes("/")
    ? { unknown: "a branch name with a /" }
    : await read(`${repo}/contents?ref=${branch}`);
  const seen = Array.isArray(top.value);
  const isBase64File = (body) =>
    body?.type === "file" && body.encoding === "base64" && typeof body.content === "string";

  let codeowners = { value: null };
  for (const path of ["/.github/CODEOWNERS", "/CODEOWNERS", "/docs/CODEOWNERS"]) {
    const query = branch.includes("/") ? "" : `?ref=${branch}`;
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
  if (branch.includes("/") && !codeowners.unknown) {
    codeowners = { unknown: "CODEOWNERS is read from the default branch only for a branch name with a /" };
  }

  // GitHub's own check of CODEOWNERS: an owner that doesn't exist or can't write is reported here,
  // and GitHub assigns no review to them.
  let codeownersErrors = { unknown: "no CODEOWNERS to check" };
  if (codeowners.value) {
    codeownersErrors = await read(`${repo}/codeowners/errors?ref=${branch}`);
    if (codeownersErrors.value && !Array.isArray(codeownersErrors.value.errors)) {
      codeownersErrors = { unknown: "an unexpected answer" };
    }
  }

  // The branch's copies of `files`, to compare with the checkout's: null for a file it doesn't have.
  let branchFiles = { value: {} };
  for (const path of files) {
    if (branch.includes("/") || !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(path)) {
      branchFiles = {
        unknown: `can't read ${branch.includes("/") ? "a branch name with a /" : "that path"} through the API`,
      };
      break;
    }
    const found = await read(`${repo}/contents/${path}?ref=${branch}`, { absent: () => seen });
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
