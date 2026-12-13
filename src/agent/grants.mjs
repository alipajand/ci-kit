/**
 * R15's grants file, `ci-kit.agent-grants/v1` (docs/design/R15-agent-capability-engine.md, "Grants
 * file"): its parser and validator, and its trusted loader.
 *
 * The loader reads the grants from exactly one place, which nothing the agent or the caller
 * controls can choose: `.github/ci-kit-agents.json` at the default branch's tip, or at a pull
 * request's base commit when that base is the default branch (read from the pull request through
 * the API, never taken from the caller); and, when that file holds only a `source`, the same path
 * at the full commit SHA it pins in a policy repository. A second redirect is invalid. There is no
 * path, environment variable, flag or local file that selects another source, and the pull
 * request's own copy is never read, so a pull request can't authorize itself.
 *
 * The outcome is one of four, kept apart because each is reported differently:
 * - `loaded`: a valid file, with the policy below.
 * - `absent`: the trusted commit has no grants file (confirmed: the commit itself was read). Nobody
 *   is granted anything; this is "no grants", not an error.
 * - `invalid`: the file isn't strict UTF-8 JSON, fails the schema, names a hard-denied or unknown
 *   capability, an ambiguous scope entry or a duplicate identity, redirects twice, or redirects to a
 *   commit without a grants file. Every action denies (`policy-invalid`).
 * - `unreadable`: a read failed, was incomplete, or returned bytes that don't hash to the blob id
 *   GitHub gave. Every action denies; nothing is guessed.
 *
 * The policy is a frozen, canonical representation: agents sorted by identity, every list sorted
 * and unique, scope entries parsed. Its `digest` is the SHA-256 of the exact bytes read, bound to
 * the repository's numeric id, the commit and the blob id; `canonicalDigest` hashes the canonical
 * representation, so two files that grant the same thing in another order share it.
 *
 * No hard-denied capability can be in a policy: a file that names one is invalid, and the
 * representation is built only from grantable names. Pure apart from the injected reader;
 * `apiGrantsReader` is the only one ci-kit uses, and its reads go through src/github.mjs.
 */

import { createHash } from "node:crypto";
import { api, apiPage, encodeQueryValue, isPlainBranch, listAll, readFileViaApi } from "../github.mjs";
import { loadSchema, validate } from "../json-schema.mjs";
import { parseScope } from "./scope.mjs";
import { GRANTS_PATH, TAXONOMY_ID, capabilityStatus, isKnownKind, pathClass, taxonomyDocument } from "./taxonomy.mjs";

export const GRANTS_CONTRACT = "ci-kit.agent-grants/v1";
export const GRANTS_SCHEMA = "ci-kit.agent-grants.v1.json";

/** Limits on what the parser reads: a grants file is short, and a larger one is refused. */
export const GRANTS_LIMITS = Object.freeze({ bytes: 256 * 1024, agents: 100, list: 256, depth: 32 });

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** SHA-256 of `bytes` (a string is read as UTF-8), as `sha256:<hex>`. */
export const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** JSON with object keys sorted and no insignificant whitespace: the same value gives the same bytes. */
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The taxonomy's version and the digest of its canonical document, which a record binds to. */
export const taxonomyBinding = () =>
  Object.freeze({ version: TAXONOMY_ID, digest: sha256(canonicalJson(taxonomyDocument())) });

/**
 * The git object id of a blob holding `bytes`: SHA-1 for a 40-character id, SHA-256 for a
 * 64-character one, as git computes it (`blob <length>\0<bytes>`).
 */
export function gitBlobId(bytes, length = 40) {
  const algorithm = length === 64 ? "sha256" : "sha1";
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * Null when `text` is one JSON value with no object holding a key twice, or the reason it isn't.
 * `JSON.parse` keeps the last of two equal keys silently, so a file could show a reviewer one grant
 * and give another; such a file is ambiguous and rejected. Nesting deeper than `depth` is refused.
 * With `integers` (the default, for a grants file or a contract) every number must be an exact
 * integer; without it any JSON number is read, as another tool's report can carry a fraction.
 */
export function strictJsonProblem(text, options = {}) {
  return strictJsonCheck(text, options)?.message ?? null;
}

const LITERAL = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/**
 * strictJsonProblem's check, with the offset apart from the message: `null`, or `{ message, offset }`,
 * where `offset` is where the parser stopped (null when only `JSON.parse` refused the text). A
 * caller that must not quote the file reports `offset` alone, never a number read from `message`,
 * which can quote a key (#128 review).
 */
export function strictJsonCheck(text, { depth: maxDepth = GRANTS_LIMITS.depth, integers = true } = {}) {
  let at = 0;
  const fail = (why) => {
    throw Object.assign(new SyntaxError(`${why} at offset ${at}`), { offset: at });
  };
  const space = () => {
    while (at < text.length && " \t\n\r".includes(text[at])) at++;
  };
  const string = () => {
    const start = at;
    at++;
    while (at < text.length && text[at] !== '"') {
      if (text[at] === "\\") at++;
      at++;
    }
    if (at >= text.length) fail("an unterminated string");
    at++;
    return JSON.parse(text.slice(start, at));
  };
  const value = (depth) => {
    if (depth > maxDepth) fail("nesting too deep");
    space();
    const char = text[at];
    if (char === "{") {
      at++;
      const keys = new Set();
      space();
      if (text[at] === "}") {
        at++;
        return;
      }
      for (;;) {
        space();
        if (text[at] !== '"') fail("a key that isn't a string");
        const key = string();
        if (keys.has(key)) fail(`the key ${JSON.stringify(key).slice(0, 80)} twice`);
        keys.add(key);
        space();
        if (text[at] !== ":") fail("a missing colon");
        at++;
        value(depth + 1);
        space();
        if (text[at] === ",") {
          at++;
        } else if (text[at] === "}") {
          at++;
          return;
        } else {
          fail("a missing comma or brace");
        }
      }
    }
    if (char === "[") {
      at++;
      space();
      if (text[at] === "]") {
        at++;
        return;
      }
      for (;;) {
        value(depth + 1);
        space();
        if (text[at] === ",") {
          at++;
        } else if (text[at] === "]") {
          at++;
          return;
        } else {
          fail("a missing comma or bracket");
        }
      }
    }
    if (char === '"') {
      string();
      return;
    }
    // The whole token, however long: a sticky match from `at`, never a window that cuts a long
    // number short (#128 review).
    LITERAL.lastIndex = at;
    const literal = LITERAL.exec(text);
    if (!literal) fail("an unexpected character");
    // Every number in a grants file is an id: a plain integer that converts exactly. A fraction,
    // an exponent or a value past 2^53 - 1 could round to another account's id.
    const number = /^-?\d/.test(literal[0]);
    if (integers && number && (!/^-?(?:0|[1-9]\d*)$/.test(literal[0]) || !Number.isSafeInteger(Number(literal[0])))) {
      fail("a number that isn't an exact integer");
    }
    at += literal[0].length;
  };
  try {
    value(0);
    space();
    if (at !== text.length) fail("text after the value");
    JSON.parse(text);
    return null;
  } catch (error) {
    return {
      message: String(error.message ?? error).slice(0, 200),
      offset: Number.isSafeInteger(error?.offset) ? error.offset : null,
    };
  }
}

const positiveId = (value) => Number.isSafeInteger(value) && value > 0;

/** Problems in one list that must be unique: `[index, message]` for each repeat. */
function repeats(list, pointer, key = (item) => item) {
  const seen = new Set();
  const found = [];
  list.forEach((item, index) => {
    const id = key(item);
    if (seen.has(id)) {
      found.push({ pointer: `${pointer}/${index}`, message: "repeats an earlier entry" });
    }
    seen.add(id);
  });
  return found;
}

/** The parsed form of a `{ allow, deny }` scope, with problems at `pointer`. */
function scopeOf(raw, pointer, problems) {
  const side = (name) => {
    const list = raw?.[name] ?? [];
    const { entries, problems: rejected } = parseScope(list);
    for (const { index, error } of rejected) {
      problems.push({ pointer: `${pointer}/${name}/${index}`, message: error });
    }
    problems.push(...repeats(list, `${pointer}/${name}`));
    if (list.length > GRANTS_LIMITS.list) {
      problems.push({ pointer: `${pointer}/${name}`, message: `holds more than ${GRANTS_LIMITS.list} entries` });
    }
    return entries;
  };
  return Object.freeze({ allow: side("allow"), deny: side("deny") });
}

/** The key two entries of one identity share. An App's bot account is an account too. */
const identityKeys = (identity) =>
  identity.type === "app"
    ? [`app:${identity.appId}`, `slug:${identity.appSlug}`, `account:${identity.botUserId}`]
    : [`account:${identity.userId}`];

const identityOrder = (identity) =>
  identity.type === "app"
    ? `app:${String(identity.appId).padStart(20, "0")}`
    : `user:${String(identity.userId).padStart(20, "0")}`;

/**
 * The policy a parsed grants document describes, or the problems that make it invalid. `raw` has
 * passed the strict JSON check; this applies the schema and every check the schema can't state.
 */
function grantsPolicy(raw) {
  // Too many agents is refused before anything walks them.
  if (Array.isArray(raw?.agents) && raw.agents.length > GRANTS_LIMITS.agents) {
    return { problems: [{ pointer: "/agents", message: `holds more than ${GRANTS_LIMITS.agents} agents` }] };
  }
  const problems = [];
  // A hard-denied capability gets its own answer, before the schema's generic one.
  (Array.isArray(raw?.agents) ? raw.agents : []).forEach((agent, index) => {
    (Array.isArray(agent?.capabilities) ? agent.capabilities : []).forEach((name, at) => {
      if (capabilityStatus(name) === "hard-denied") {
        problems.push({
          pointer: `/agents/${index}/capabilities/${at}`,
          message: `${String(name)} is hard-denied: no grants file can enable it`,
        });
      }
    });
  });
  problems.push(...validate(raw, loadSchema(GRANTS_SCHEMA)));
  if (problems.length > 0) {
    return { problems };
  }
  problems.push(...repeats(raw.agents, "/agents", (agent) => agent.id));
  const owners = new Map();
  const agents = raw.agents.map((agent, index) => {
    const at = `/agents/${index}`;
    const { identity } = agent;
    for (const [name, value] of Object.entries(identity)) {
      if (name !== "type" && name !== "appSlug" && !positiveId(value)) {
        problems.push({ pointer: `${at}/identity/${name}`, message: "must be a positive integer id" });
      }
    }
    for (const key of identityKeys(identity)) {
      if (owners.has(key)) {
        problems.push({
          pointer: `${at}/identity`,
          message: `names the same identity as /agents/${owners.get(key)} (${key.split(":")[0]})`,
        });
      }
      owners.set(key, index);
    }
    problems.push(...repeats(agent.capabilities, `${at}/capabilities`), ...repeats(agent.kinds, `${at}/kinds`));
    for (const [name, list] of [
      ["capabilities", agent.capabilities],
      ["kinds", agent.kinds],
    ]) {
      if (list.length > GRANTS_LIMITS.list) {
        problems.push({ pointer: `${at}/${name}`, message: `holds more than ${GRANTS_LIMITS.list} entries` });
      }
    }
    const prefix = agent.branches?.prefix;
    if (prefix !== undefined && (prefix.includes("..") || prefix.split("/").some((part) => part.endsWith(".lock")))) {
      problems.push({ pointer: `${at}/branches/prefix`, message: "isn't a prefix git allows in a branch name" });
    }
    const local = scopeOf(agent.local, `${at}/local`, problems);
    const remote = scopeOf(agent.remote, `${at}/remote`, problems);
    const policyList = agent.policyPaths ?? [];
    const { entries: policyEntries, problems: policyRejected } = parseScope(policyList);
    for (const { index: entry, error } of policyRejected) {
      problems.push({ pointer: `${at}/policyPaths/${entry}`, message: error });
    }
    problems.push(...repeats(policyList, `${at}/policyPaths`));
    policyEntries.forEach((entry) => {
      const pointer = `${at}/policyPaths/${policyList.indexOf(entry.text)}`;
      if (entry.form !== "exact") {
        problems.push({
          pointer,
          message: "a policy path must be named exactly: a directory or suffix never reaches one",
        });
      } else if (pathClass(entry.path).class === "always-denied") {
        problems.push({ pointer, message: `${entry.path} is always denied: no grant reaches it` });
      }
    });
    return {
      id: agent.id,
      identity: Object.freeze({ ...identity }),
      capabilities: Object.freeze(
        [...new Set(agent.capabilities)].filter((name) => capabilityStatus(name) === "grantable").sort()
      ),
      kinds: Object.freeze([...new Set(agent.kinds)].filter(isKnownKind).sort()),
      local,
      remote,
      policyPaths: Object.freeze(policyEntries.filter((entry) => entry.form === "exact").map((entry) => entry.path)),
      branchPrefix: agent.branches?.prefix ?? null,
    };
  });
  const alwaysDenied = scopeOf({ deny: raw.alwaysDenied ?? [] }, "", problems).deny;
  for (const problem of problems) {
    problem.pointer = problem.pointer.replace(/^\/deny/, "/alwaysDenied");
  }
  if (problems.length > 0) {
    return { problems };
  }
  agents.sort((a, b) => identityOrder(a.identity).localeCompare(identityOrder(b.identity)));
  return { policy: Object.freeze({ agents: Object.freeze(agents.map(Object.freeze)), alwaysDenied }) };
}

/**
 * The grants in `bytes`, the exact bytes of a grants file. Returns one of:
 * `{ kind: "grants", policy }`, `{ kind: "redirect", source: { repository, ref } }`, or
 * `{ kind: "invalid", problems: [{ pointer, message }] }`. Never throws for any input.
 */
export function parseGrants(bytes) {
  const invalid = (message, pointer = "") => ({ kind: "invalid", problems: [{ pointer, message }] });
  if (!(bytes instanceof Uint8Array)) {
    return invalid("the grants file wasn't read as bytes");
  }
  if (bytes.length > GRANTS_LIMITS.bytes) {
    return invalid(`the grants file is larger than ${GRANTS_LIMITS.bytes} bytes`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return invalid("the grants file isn't valid UTF-8");
  }
  if (text.startsWith("﻿")) {
    return invalid("the grants file starts with a byte order mark");
  }
  const problem = strictJsonProblem(text);
  if (problem) {
    return invalid(`the grants file isn't strict JSON: ${problem}`);
  }
  const raw = JSON.parse(text);
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && Object.hasOwn(raw, "source")) {
    const problems = validate(raw, loadSchema(GRANTS_SCHEMA));
    if (problems.length > 0 || Object.hasOwn(raw, "agents") || Object.hasOwn(raw, "alwaysDenied")) {
      return {
        kind: "invalid",
        problems:
          problems.length > 0 ? problems : [{ pointer: "/source", message: "a source must be the file's only entry" }],
      };
    }
    return { kind: "redirect", source: Object.freeze({ repository: raw.source.repository, ref: raw.source.ref }) };
  }
  const { policy, problems } = grantsPolicy(raw);
  return policy ? { kind: "grants", policy } : { kind: "invalid", problems };
}

/** The canonical form of a policy, for its digest: entries in their canonical order and form. */
export function canonicalPolicy(policy) {
  const scope = ({ allow, deny }) => ({
    allow: allow.map((entry) => entry.text),
    deny: deny.map((entry) => entry.text),
  });
  return {
    agents: policy.agents.map((agent) => ({
      id: agent.id,
      identity: agent.identity,
      capabilities: agent.capabilities,
      kinds: agent.kinds,
      local: scope(agent.local),
      remote: scope(agent.remote),
      policyPaths: agent.policyPaths,
      branchPrefix: agent.branchPrefix,
    })),
    alwaysDenied: policy.alwaysDenied.map((entry) => entry.text),
  };
}

/** The empty policy: the answer for a confirmed absent grants file. */
export const NO_GRANTS = Object.freeze({ agents: Object.freeze([]), alwaysDenied: Object.freeze([]) });

/** A short, printable reason from a read error, with no response body or token in it. */
function readFailure(error) {
  const status = Number.isSafeInteger(error?.status) ? ` (HTTP ${error.status})` : "";
  return `a read failed${status}`;
}

/**
 * A repository answer the loader can bind to: a positive id, and with `branch`, a plain default
 * branch. A policy repository is read only at a pinned commit, so its default branch isn't needed.
 */
async function repositoryOf(reader, name, { branch = true } = {}) {
  const repo = await reader.repository(name);
  if (
    !positiveId(repo?.id) ||
    (branch && !isPlainBranch(repo?.defaultBranch)) ||
    !REPOSITORY.test(repo?.fullName ?? "")
  ) {
    throw Object.assign(new Error("an unexpected repository answer"), { unverifiable: true });
  }
  return { name: repo.fullName, id: repo.id, defaultBranch: repo.defaultBranch };
}

/** The grants file at `commit`, its blob id checked against its bytes, or null when absent. */
async function fileAt(reader, repository, commit) {
  const file = await reader.file(repository, commit, GRANTS_PATH);
  if (file === null) {
    return null;
  }
  const blob = file?.blob;
  if (!(file?.bytes instanceof Uint8Array) || typeof blob !== "string" || !COMMIT.test(blob)) {
    throw Object.assign(new Error("the grants file came back without its bytes and blob id"), { unverifiable: true });
  }
  // A copy the reader can't change: the bytes hashed are the bytes digested and parsed. Not
  // `slice()`, which on a Buffer (what `readFileViaApi` returns) shares the reader's memory.
  const bytes = Uint8Array.from(file.bytes);
  if (gitBlobId(bytes, blob.length) !== blob) {
    throw Object.assign(new Error("the grants file's bytes don't hash to the blob id GitHub gave"), {
      unverifiable: true,
    });
  }
  return { bytes, blob };
}

/**
 * Loads the grants for `repository` (owner/name) from its trusted source. `trust` says which
 * commit is trusted, and is never a commit the caller names:
 * - `{ kind: "default-branch" }`: the default branch's tip, for a local command.
 * - `{ kind: "pull-request", number }`: the pull request's base commit, read from the pull request
 *   through the API, when its base is the default branch; the default branch's tip otherwise.
 * `reader` answers four reads (`apiGrantsReader` in practice; a test passes its own). The
 * repository is read again after the file, and after a redirect's target, and a changed default
 * branch is unreadable. A change undone between two reads can't be seen.
 *
 * Returns `{ contract, status, source, digest, canonicalDigest, taxonomy, policy, problems, reason }`
 * (`status`: `loaded`, `absent`, `invalid` or `unreadable`). Never throws.
 */
export async function loadGrants({ repository, trust, reader }) {
  const taxonomy = taxonomyBinding();
  const result = (status, fields = {}) =>
    Object.freeze({
      contract: GRANTS_CONTRACT,
      status,
      source: null,
      digest: null,
      canonicalDigest: null,
      taxonomy,
      policy: status === "absent" ? NO_GRANTS : null,
      problems: [],
      reason: null,
      ...fields,
    });
  if (!REPOSITORY.test(repository ?? "")) {
    return result("unreadable", { reason: "the repository must look like owner/name" });
  }
  if (trust?.kind !== "default-branch" && !(trust?.kind === "pull-request" && positiveId(trust.number))) {
    return result("unreadable", { reason: "the trusted source must be the default branch or a pull request's base" });
  }
  let source;
  let file;
  let repo;
  // The default branch could change while the grants are read: read the repository again, and
  // accept what was read only when it still names the same default branch.
  const unchanged = async () => {
    const again = await repositoryOf(reader, repository);
    if (again.id !== repo.id || again.name !== repo.name || again.defaultBranch !== repo.defaultBranch) {
      throw Object.assign(new Error("the repository's default branch changed while the grants were read"), {
        unverifiable: true,
      });
    }
  };
  try {
    repo = await repositoryOf(reader, repository);
    let commit;
    let via = "default-branch";
    if (trust.kind === "pull-request") {
      const pull = await reader.pullRequest(repo.name, trust.number);
      // The base's name is only compared with the default branch, which is plain: a base that
      // isn't the default branch never reaches a URL, so any name GitHub allows is judged by the
      // default branch's grants (CodeRabbit, #115).
      if (typeof pull?.baseRef !== "string" || pull.baseRef === "" || !COMMIT.test(pull?.baseSha ?? "")) {
        throw Object.assign(new Error("an unexpected pull request answer"), { unverifiable: true });
      }
      if (pull.baseRef === repo.defaultBranch) {
        commit = pull.baseSha;
        via = "pull-request-base";
      }
    }
    commit ??= await reader.branchTip(repo.name, repo.defaultBranch);
    if (!COMMIT.test(commit ?? "")) {
      throw Object.assign(new Error("an unexpected branch tip"), { unverifiable: true });
    }
    source = {
      repository: { name: repo.name, id: repo.id },
      ref: repo.defaultBranch,
      commit,
      path: GRANTS_PATH,
      via,
    };
    file = await fileAt(reader, repo.name, commit);
    await unchanged();
  } catch (error) {
    return result("unreadable", {
      source: source ?? null,
      reason: error?.unverifiable ? error.message : readFailure(error),
    });
  }
  if (file === null) {
    return result("absent", { source: Object.freeze({ ...source, blob: null }) });
  }
  source = { ...source, blob: file.blob };
  const digest = sha256(file.bytes);
  const parsed = parseGrants(file.bytes);
  if (parsed.kind === "invalid") {
    return result("invalid", { source: Object.freeze(source), digest, problems: parsed.problems });
  }
  if (parsed.kind === "grants") {
    return result("loaded", {
      source: Object.freeze(source),
      digest,
      canonicalDigest: sha256(canonicalJson(canonicalPolicy(parsed.policy))),
      policy: parsed.policy,
    });
  }
  // One redirect, to a pinned commit of the policy repository. Its file can't redirect again.
  const redirectedFrom = Object.freeze({ ...source, digest });
  let pinned;
  let target;
  try {
    const policyRepo = await repositoryOf(reader, parsed.source.repository, { branch: false });
    pinned = {
      repository: { name: policyRepo.name, id: policyRepo.id },
      ref: null,
      commit: parsed.source.ref,
      path: GRANTS_PATH,
      via: "policy-repository",
      redirectedFrom,
    };
    target = await fileAt(reader, policyRepo.name, parsed.source.ref);
    // The redirect is this repository's delegation: it must still hold once the target is read.
    await unchanged();
  } catch (error) {
    return result("unreadable", {
      source: Object.freeze(pinned ?? { redirectedFrom }),
      reason: error?.unverifiable ? error.message : readFailure(error),
    });
  }
  if (target === null) {
    return result("invalid", {
      source: Object.freeze({ ...pinned, blob: null }),
      problems: [{ pointer: "/source", message: "the pinned commit of the policy repository has no grants file" }],
    });
  }
  pinned = Object.freeze({ ...pinned, blob: target.blob });
  const targetDigest = sha256(target.bytes);
  const again = parseGrants(target.bytes);
  if (again.kind === "redirect") {
    return result("invalid", {
      source: pinned,
      digest: targetDigest,
      problems: [
        { pointer: "/source", message: "the policy repository's grants file redirects again: one redirect only" },
      ],
    });
  }
  if (again.kind === "invalid") {
    return result("invalid", { source: pinned, digest: targetDigest, problems: again.problems });
  }
  return result("loaded", {
    source: pinned,
    digest: targetDigest,
    canonicalDigest: sha256(canonicalJson(canonicalPolicy(again.policy))),
    policy: again.policy,
  });
}

const segments = (name) => name.split("/").map(encodeURIComponent).join("/");
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// A regular file's tree entry: 100644, or 100755 when executable. 120000 is a symbolic link and
// 160000 a submodule.
const REGULAR_MODES = new Set(["100644", "100755"]);

/**
 * The reader `loadGrants` uses: read-only GETs through src/github.mjs with `token`. `get` is the
 * API call, for tests.
 * - `repository`: `GET /repos/{owner}/{repo}` (its numeric id, name and default branch).
 * - `branchTip`: `GET /repos/{owner}/{repo}/git/ref/heads/{branch}` (a commit object only).
 * - `pullRequest`: `GET /repos/{owner}/{repo}/pulls/{number}` (its base ref and base commit).
 * - `file`: the contents API at a full commit SHA, via `readFileViaApi` (null only when the commit
 *   is visible and has no such file), then `GET /repos/{owner}/{repo}/git/trees/{sha}` from the
 *   commit down the file's path, one tree at a time: the entry must be a regular file whose blob
 *   is the one read. A truncated or malformed tree, a missing or duplicate name, a symbolic link
 *   or a submodule is unverifiable.
 */
export function apiGrantsReader({ token, get = api, page = apiPage } = {}) {
  return {
    /**
     * The commits that changed `path`, newest first, from `commit`:
     * `GET /repos/{owner}/{repo}/commits?sha={commit}&path={path}`, every page followed
     * (`listAll`, bound to the repository's id). `{ items: [sha], complete, reason }`; an entry
     * without a full SHA is kept as it came, for the caller to refuse.
     */
    async fileCommits(name, repositoryId, commit, path) {
      if (!COMMIT.test(commit ?? "")) {
        throw new Error("refusing a commit that isn't a full SHA");
      }
      const listing = await listAll(`/repos/${segments(name)}/commits?sha=${commit}&path=${encodeQueryValue(path)}`, {
        token,
        get: page,
        repositoryId,
      });
      return { ...listing, items: listing.items.map((item) => item?.sha) };
    },
    async repository(name) {
      const body = await get(`/repos/${segments(name)}`, token);
      return { id: body?.id, fullName: body?.full_name, defaultBranch: body?.default_branch };
    },
    async branchTip(name, branch) {
      if (!isPlainBranch(branch)) {
        throw new Error("refusing a branch name that isn't plain");
      }
      const body = await get(`/repos/${segments(name)}/git/ref/heads/${segments(branch)}`, token);
      if (body?.ref !== `refs/heads/${branch}` || body?.object?.type !== "commit") {
        throw Object.assign(new Error("the default branch's ref isn't a commit"), { unverifiable: true });
      }
      return body.object.sha;
    },
    async pullRequest(name, number) {
      const body = await get(`/repos/${segments(name)}/pulls/${number}`, token);
      return { baseRef: body?.base?.ref, baseSha: body?.base?.sha };
    },
    async file(name, commit, path) {
      const read = await readFileViaApi({ sha: commit, path, repository: name, token, get });
      if (read === null) {
        return null;
      }
      // The contents API follows a symbolic link to a file in the same repository and answers with
      // the target's bytes. The commit's trees say what the entry itself is: walked from the commit
      // one tree at a time, each directory must be a tree and the file a regular blob whose id is
      // the one read. A tree read one level at a time isn't capped as the contents listing is.
      const names = path.split("/");
      let tree = commit;
      for (const [index, part] of names.entries()) {
        const body = await get(`/repos/${segments(name)}/git/trees/${tree}`, token);
        const matches =
          body?.truncated === false && Array.isArray(body.tree) ? body.tree.filter((item) => item?.path === part) : [];
        const entry = matches.length === 1 ? matches[0] : undefined;
        if (index < names.length - 1) {
          if (entry?.type !== "tree" || entry.mode !== "040000" || !OBJECT_ID.test(entry.sha ?? "")) {
            throw Object.assign(new Error(`${path} isn't below a directory in the commit's tree`), {
              unverifiable: true,
            });
          }
          tree = entry.sha;
        } else if (entry?.type !== "blob" || !REGULAR_MODES.has(entry.mode) || entry.sha !== read.blob) {
          throw Object.assign(new Error(`${path} isn't a regular file in the commit's tree`), {
            unverifiable: true,
          });
        }
      }
      return { bytes: read.bytes, blob: read.blob };
    },
  };
}
