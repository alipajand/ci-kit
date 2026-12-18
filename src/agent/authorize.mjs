/**
 * R15's evaluator (docs/design/R15-agent-capability-engine.md, "The evaluator"):
 * `authorize(policy, context, request)`, whose decision is written as `ci-kit.authorization/v1`
 * (schema/ci-kit.authorization.v1.json).
 *
 * Pure and total: no I/O, no clock, no environment, no randomness, and no input makes it throw.
 * The command that calls it reads and validates the policy and the context; `authorize` checks
 * them again and treats whatever it can't use as unknown. Deny by default: an allow needs every
 * check below to pass, and the first deny wins, in this order:
 *
 *  1. `policy-invalid`: the grants didn't load (invalid or unreadable), aren't the policy the
 *     loader gave, describe another repository, or were read under another taxonomy.
 *  2. `unknown-action`: the action isn't in the taxonomy.
 *  3. `never-grantable`: a hard-denied capability. No grant is read before this answer.
 *  4. `context-unknown`: a fact the action needs is missing, malformed or unknown (it is named).
 *  5. `no-grant`: the actor doesn't resolve to exactly one entry by type and numeric id.
 *  6. `capability-not-granted`.
 *  7. `unknown-kind`, `kind-not-granted`, `outside-kind-envelope`. A path step 9 denies whatever
 *     the kind (an always-denied path; a policy path in a remote mutation) is left to step 9.
 *  8. `artifact-in-worktree` (for `artifact.write`), `object-denied` (a path that isn't a plain,
 *     NFC, unambiguous repository path; two paths a case-insensitive checkout reads as one; a
 *     path written twice; a symbolic link, submodule or tree; a type that disagrees with its mode;
 *     an object with no path).
 *  9. For a mutation: `always-denied-path`, `binary-policy-path`, `never-grantable` (a content fact
 *     that amounts to a hard deny: an added `ci-kit-ignore` line or a changed `lint` key is
 *     `checks.suppress`, a workflow effect is the capability the taxonomy gives it), and
 *     `policy-remote-not-accepted` (a grantable policy path in a remote mutation).
 * 10. `empty-scope`, `path-not-granted` (the first paths outside the grant, sorted).
 * 11. `target-denied`.
 * 12. `allow`, naming the entry and the scope it used.
 *
 * Inputs are read once, into a private snapshot, before anything is decided: only own data
 * properties of plain objects and arrays, and the bytes of a byte array. An accessor, a proxy, a
 * class instance, a sparse array, an inherited property or a shared byte buffer can't change what
 * a later check reads, and whatever the snapshot can't take is unknown. The record shares nothing
 * with the input, and is frozen.
 *
 * The decision doesn't depend on the order of agents, scope entries, objects or paths, and the
 * record serializes to the same bytes for the same inputs (`authorizationJson`). A record is a
 * log, not a credential: nothing accepts one in place of a decision, and nothing here reads one.
 */

import { types } from "node:util";
import { canonicalJson, canonicalPolicy, gitBlobId, NO_GRANTS, sha256, taxonomyBinding } from "./grants.mjs";
import { denies, inScope, isScopePath, parseScope } from "./scope.mjs";
import {
  capabilityOf,
  capabilityStatus,
  EFFECTS,
  ENVELOPE_SOURCES,
  GRANTS_PATH,
  kindOf,
  pathClassifier,
  pathKey,
} from "./taxonomy.mjs";

export const AUTHORIZATION_CONTRACT = "ci-kit.authorization/v1";
export const AUTHORIZATION_SCHEMA = "ci-kit.authorization.v1.json";

/** Every reason a decision can deny with, in the order the checks run. */
export const DENY_REASONS = Object.freeze([
  "policy-invalid",
  "unknown-action",
  "never-grantable",
  "context-unknown",
  "no-grant",
  "capability-not-granted",
  "unknown-kind",
  "kind-not-granted",
  "outside-kind-envelope",
  "artifact-in-worktree",
  "object-denied",
  "always-denied-path",
  "binary-policy-path",
  "policy-remote-not-accepted",
  "empty-scope",
  "path-not-granted",
  "target-denied",
]);

/**
 * The steps each reason is decided at. `never-grantable` is two: a requested hard-denied
 * capability (step 3), and a change whose content amounts to one (step 9).
 */
export const REASON_STEPS = Object.freeze({
  "policy-invalid": Object.freeze([1]),
  "unknown-action": Object.freeze([2]),
  "never-grantable": Object.freeze([3, 9]),
  "context-unknown": Object.freeze([4]),
  "no-grant": Object.freeze([5]),
  "capability-not-granted": Object.freeze([6]),
  "unknown-kind": Object.freeze([7]),
  "kind-not-granted": Object.freeze([7]),
  "outside-kind-envelope": Object.freeze([7]),
  "artifact-in-worktree": Object.freeze([8]),
  "object-denied": Object.freeze([8]),
  "always-denied-path": Object.freeze([9]),
  "binary-policy-path": Object.freeze([9]),
  "policy-remote-not-accepted": Object.freeze([9]),
  "empty-scope": Object.freeze([10]),
  "path-not-granted": Object.freeze([10]),
  "target-denied": Object.freeze([11]),
});

/**
 * Where an actor's identity was read, each a numeric id GitHub authenticates (R15, "Identity and
 * attribution"). Self-declared attribution (commit metadata, trailers, labels, an agent's own
 * statement) is never one of them, so it can't match a grant.
 */
export const AUTHENTICATED_SOURCES = Object.freeze([
  "user-token",
  "installation-token",
  "pull-request-author",
  "pull-request-app",
  "activity-actor",
  "timeline-actor",
]);

/** How many paths or objects a reason names, at most. */
export const NAMED_LIMIT = 20;

/** Limits on what the snapshot reads; a larger input is unknown. */
// `size` bounds the input's strings, property names and byte arrays together, in units: a UTF-16
// code unit of a string or name, a byte of a byte array. Each is counted before it is copied,
// hashed or decoded. A string's UTF-8 form is at most three bytes a unit.
export const INPUT_LIMITS = Object.freeze({
  depth: 64,
  nodes: 1_000_000,
  size: 64 * 1024 * 1024,
  objects: 100_000,
  path: 4096,
});

// A typed array's own byte length, from the intrinsic getter: an own `byteLength` property the
// caller set on the array is never read.
const byteLengthOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength").get;
// The intrinsic copy into a typed array, from the source's internal slots.
const setBytes = Object.getPrototypeOf(Uint8Array.prototype).set;

const LOCAL_MUTATION = new Set(["draft.local"]);
const REMOTE_MUTATION = new Set(["branch.push-draft", "pr.open-draft", "pr.update-draft"]);
const mutates = (action) => LOCAL_MUTATION.has(action) || REMOTE_MUTATION.has(action);

/** The target types each grantable action acts on. */
const TARGET_TYPES = Object.freeze({
  read: ["local"],
  "artifact.write": ["artifact"],
  "draft.local": ["local"],
  "branch.push-draft": ["branch"],
  "pr.open-draft": ["pull-request"],
  "pr.update-draft": ["pull-request"],
  comment: ["issue", "pull-request"],
});

// Git's tree modes, and the object type each one is. Only regular files pass step 8.
const MODE_TYPES = new Map([
  ["100644", "blob"],
  ["100755", "blob"],
  ["120000", "link"],
  ["160000", "commit"],
  ["040000", "tree"],
]);
const FILE_MODES = new Set(["100644", "100755"]);
const ENCODINGS = new Set(["text", "binary"]);
const IGNORE_LINES = new Set(["none", "added"]);
const LINT_KEY = new Set(["unchanged", "changed"]);
const EFFECT_CAPABILITY = new Map(EFFECTS.map((effect) => [effect.id, effect.capability]));
const NAME = /^[a-z][a-z0-9.-]{0,63}$/;
const HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,254}$/;
const APP_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,32}[a-z0-9])?$/;
// A workflow GitHub runs: a `.yml` or `.yaml` file directly in `.github/workflows/`. The command
// passes only those; anything else in the list makes the base policy paths unknown.
const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;

// What the snapshot puts where it can't take a value: never a string, number, boolean, null,
// array or plain object, so every typed check below reads it as unknown.
const UNUSABLE = Symbol("unusable");

// What a changed object's path is when it isn't a string. A NUL can't be in a path the scope
// language places, so no real path is mistaken for it, and step 8 denies it.
const INVALID_PATH = "\u0000invalid";

// The envelope sources the context may resolve: the taxonomy's, less the policy ones, which the
// base's workflows decide.
const CONTEXT_SOURCES = new Set(ENVELOPE_SOURCES.filter((name) => !name.startsWith("policy.")));

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => (isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
// A string the pattern matches: `RegExp.test` would read an array, such as `["…"]`, as its text.
const textMatches = (pattern, value) => typeof value === "string" && pattern.test(value);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (list) => [...new Set(list)].sort(byText);
const ascending = (list) => [...new Set(list)].sort((a, b) => a - b);

/**
 * A private copy of `value`: plain data only, read once. An object must have `Object.prototype`
 * or no prototype, and an array `Array.prototype`; their own enumerable data properties are
 * copied (symbol keys and non-enumerable properties are dropped, as JSON drops them). A byte array
 * (a `Uint8Array`, a `Buffer`) is copied into a new `Uint8Array` from its internal slots, so a
 * caller that keeps the buffer can't change what was hashed. Anything else (a proxy, an accessor,
 * a sparse array, a class instance, a function, a bigint, a cycle, too deep, too many values or
 * too many bytes of strings and byte arrays together) becomes
 * UNUSABLE, which every check reads as unknown. Returns `{ value, complete }`: `complete` is false
 * when anything, anywhere in the input, was left out, and `decide` then denies the whole input.
 */
function snapshot(root) {
  let nodes = 0;
  let size = 0;
  // Past either budget, nothing more is read: the copy stops, and the input is denied.
  const exhausted = () => nodes > INPUT_LIMITS.nodes || size > INPUT_LIMITS.size;
  let complete = true;
  const ancestors = new Set();
  // Every value read goes through `copy`, which notes whether anything was left out.
  const copy = (value, depth) => {
    const taken = take(value, depth);
    if (taken === UNUSABLE) complete = false;
    return taken;
  };
  const take = (value, depth) => {
    nodes += 1;
    if (exhausted() || depth > INPUT_LIMITS.depth) {
      return UNUSABLE;
    }
    if (typeof value === "string") {
      size += value.length;
      return exhausted() ? UNUSABLE : value;
    }
    if (value === null || typeof value === "boolean" || value === undefined) {
      return value;
    }
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : UNUSABLE;
    }
    if (typeof value !== "object" || types.isProxy(value) || ancestors.has(value)) {
      return UNUSABLE;
    }
    if (types.isUint8Array(value)) {
      const measured = byteLengthOf.call(value);
      size += measured;
      if (exhausted()) return UNUSABLE;
      try {
        // Exactly the bytes counted, from the typed array's internal slots: no iterator or getter
        // of the caller's runs, and a buffer that grew since it was measured doesn't fit, and throws.
        const bytes = new Uint8Array(measured);
        setBytes.call(bytes, value);
        return byteLengthOf.call(value) === measured ? bytes : UNUSABLE;
      } catch {
        return UNUSABLE;
      }
    }
    const prototype = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      return UNUSABLE;
    }
    // An array longer than the nodes left is too large before any of it is read: its length is an
    // own data property of a real array, so reading it runs nothing of the caller's.
    if (array && value.length > INPUT_LIMITS.nodes - nodes) {
      return UNUSABLE;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    ancestors.add(value);
    try {
      if (array) {
        const length = descriptors.length.value;
        const out = [];
        for (let index = 0; index < length; index++) {
          const descriptor = descriptors[index];
          if (descriptor === undefined || !("value" in descriptor)) {
            return UNUSABLE;
          }
          out.push(copy(descriptor.value, depth + 1));
          if (exhausted()) return UNUSABLE;
        }
        return out;
      }
      const out = Object.create(null);
      for (const key of Object.keys(descriptors)) {
        const descriptor = descriptors[key];
        if (!descriptor.enumerable) {
          continue;
        }
        if (!("value" in descriptor)) {
          return UNUSABLE;
        }
        // A name is read, hashed and digested like a value, so it is counted like one.
        size += key.length;
        if (exhausted()) return UNUSABLE;
        out[key] = copy(descriptor.value, depth + 1);
        // Out of budget: stop here, rather than build the rest of a copy that is denied anyway.
        if (exhausted()) return UNUSABLE;
      }
      // No prototype: a key such as `__proto__` stays an own data property, and nothing inherited
      // reaches a check.
      return out;
    } finally {
      ancestors.delete(value);
    }
  };
  let value;
  try {
    value = copy(root, 0);
  } catch {
    value = UNUSABLE;
    complete = false;
  }
  return { value, complete };
}

/** A branch name git accepts and the checks can compare: no `..`, `.lock`, `//` or trailing `/` or `.`. */
const plainBranch = (name) =>
  typeof name === "string" &&
  BRANCH.test(name) &&
  !name.includes("..") &&
  !name.includes("//") &&
  !name.endsWith("/") &&
  !name.endsWith(".") &&
  !name.split("/").some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"));

/** A printable action or kind name, or null: a record never echoes arbitrary text. */
const shownName = (value) => (typeof value === "string" && NAME.test(value) ? value : null);

/**
 * The policy `authorize` takes, from `loadGrants`'s result and the trusted base's policy paths:
 * `{ status, grants, source, digest, canonicalDigest, taxonomy, basePolicyPaths }`.
 * `basePolicyPaths` is `{ workflows: [{ path, blob, bytes }] }`, every workflow file at the base's
 * commit with the blob id GitHub gave and its bytes, or `"unknown"` when one couldn't be read.
 */
export function policyFromLoad(loaded, basePolicyPaths = "unknown") {
  return {
    status: own(loaded, "status"),
    grants: own(loaded, "policy"),
    source: own(loaded, "source"),
    digest: own(loaded, "digest"),
    canonicalDigest: own(loaded, "canonicalDigest"),
    taxonomy: own(loaded, "taxonomy"),
    basePolicyPaths,
  };
}

/** One source binding, copied field by field; a field that isn't the loader's shape is null. */
function bindingOf(value) {
  const repository = own(value, "repository");
  return {
    repository: {
      name: textMatches(REPOSITORY, own(repository, "name")) ? repository.name : null,
      id: positiveId(own(repository, "id")) ? repository.id : null,
    },
    ref: plainBranch(own(value, "ref")) ? value.ref : null,
    commit: textMatches(HEX, own(value, "commit")) ? value.commit : null,
    path: isScopePath(own(value, "path")) ? value.path : null,
    via: shownName(own(value, "via")),
    blob: textMatches(HEX, own(value, "blob")) ? value.blob : null,
  };
}

/** The source binding as `loadGrants` gives it, or null when it has no repository. */
function sourceOf(source) {
  if (!isObject(source) || !isObject(own(source, "repository"))) {
    return null;
  }
  const from = own(source, "redirectedFrom");
  return { ...bindingOf(source), redirectedFrom: isObject(from) ? bindingOf(from) : null };
}

/** The repository the grants govern: the one whose default branch held the file (or the redirect). */
function governedRepository(source) {
  return source?.redirectedFrom ? source.redirectedFrom.repository.id : (source?.repository.id ?? null);
}

/**
 * The grants rebuilt from their texts: each scope entry parsed again, so nothing but the canonical
 * text of a grant reaches a decision. Null when the grants aren't the shape `parseGrants` gives.
 */
function grantsOf(grants) {
  if (!isObject(grants) || !Array.isArray(own(grants, "agents")) || !Array.isArray(own(grants, "alwaysDenied"))) {
    return null;
  }
  const texts = (list) =>
    Array.isArray(list) && list.every((entry) => isObject(entry)) ? list.map((entry) => own(entry, "text")) : null;
  const scope = (value) => {
    const allow = texts(own(value, "allow"));
    const deny = texts(own(value, "deny"));
    if (allow === null || deny === null) {
      return null;
    }
    const a = parseScope(allow);
    const d = parseScope(deny);
    return a.problems.length + d.problems.length > 0 ? null : { allow: a.entries, deny: d.entries };
  };
  const strings = (list) => Array.isArray(list) && list.every((item) => typeof item === "string");
  const agents = [];
  for (const agent of grants.agents) {
    const identity = identityOf(own(agent, "identity"));
    const local = scope(own(agent, "local"));
    const remote = scope(own(agent, "remote"));
    const prefix = own(agent, "branchPrefix");
    if (
      identity === null ||
      local === null ||
      remote === null ||
      typeof own(agent, "id") !== "string" ||
      !strings(own(agent, "capabilities")) ||
      !strings(own(agent, "kinds")) ||
      !strings(own(agent, "policyPaths")) ||
      !(prefix === null || typeof prefix === "string")
    ) {
      return null;
    }
    agents.push({
      id: agent.id,
      identity,
      capabilities: agent.capabilities.filter((name) => capabilityStatus(name) === "grantable"),
      kinds: agent.kinds.filter((name) => kindOf(name) !== undefined),
      local,
      remote,
      policyPaths: agent.policyPaths,
      branchPrefix: prefix,
    });
  }
  const alwaysDenied = texts(grants.alwaysDenied);
  const parsed = parseScope(alwaysDenied ?? [null]);
  if (parsed.problems.length > 0) {
    return null;
  }
  return { agents, alwaysDenied: parsed.entries };
}

/** A grant's identity as `parseGrants` gives it, or null. */
function identityOf(identity) {
  const type = own(identity, "type");
  if (type === "user" && positiveId(own(identity, "userId"))) {
    return { type, userId: identity.userId };
  }
  if (
    type === "app" &&
    positiveId(own(identity, "appId")) &&
    positiveId(own(identity, "botUserId")) &&
    textMatches(APP_SLUG, own(identity, "appSlug"))
  ) {
    return { type, appId: identity.appId, appSlug: identity.appSlug, botUserId: identity.botUserId };
  }
  return null;
}

/** The base's workflows, each checked against its blob id, or null when that can't be established. */
function workflowsOf(base) {
  const workflows = own(base, "workflows");
  if (!Array.isArray(workflows)) {
    return null;
  }
  const seen = new Set();
  const read = [];
  for (const workflow of workflows) {
    const path = own(workflow, "path");
    const blob = own(workflow, "blob");
    const bytes = own(workflow, "bytes");
    if (
      !isScopePath(path) ||
      !WORKFLOW_PATH.test(path) ||
      seen.has(pathKey(path)) ||
      !textMatches(HEX, blob) ||
      !(bytes instanceof Uint8Array) ||
      gitBlobId(bytes, blob.length) !== blob
    ) {
      return null;
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return null;
    }
    seen.add(pathKey(path));
    read.push({ path, blob, text });
  }
  read.sort((a, b) => byText(a.path, b.path));
  return read;
}

/**
 * The actor as an identity a grant can match, or null when it isn't established: a numeric id
 * read from a source GitHub authenticates (AUTHENTICATED_SOURCES), and for an App, a mapping to
 * its bot account the command confirmed through GitHub. A login is never read.
 */
function actorOf(actor) {
  const via = own(actor, "authenticatedBy");
  if (!AUTHENTICATED_SOURCES.includes(via)) {
    return null;
  }
  const type = own(actor, "type");
  if (type === "user" && positiveId(own(actor, "id"))) {
    // A pull request's App is an App's id, never an account's.
    return via === "pull-request-app" || via === "installation-token" ? null : { type, id: actor.id, via };
  }
  if (
    type === "app" &&
    positiveId(own(actor, "appId")) &&
    positiveId(own(actor, "botUserId")) &&
    textMatches(APP_SLUG, own(actor, "appSlug")) &&
    own(actor, "mapping") === "verified" &&
    via !== "user-token"
  ) {
    return { type, appId: actor.appId, appSlug: actor.appSlug, botUserId: actor.botUserId, via };
  }
  return null;
}

/** Whether a grant's identity is the actor, and whether it shares any id with the actor. */
function identityMatch(identity, actor) {
  const accountId = actor.type === "user" ? actor.id : actor.botUserId;
  if (identity.type === "user") {
    return { full: actor.type === "user" && identity.userId === accountId, overlaps: identity.userId === accountId };
  }
  const overlaps =
    identity.botUserId === accountId ||
    (actor.type === "app" && (identity.appId === actor.appId || identity.appSlug === actor.appSlug));
  const full =
    actor.type === "app" &&
    identity.appId === actor.appId &&
    identity.appSlug === actor.appSlug &&
    identity.botUserId === actor.botUserId;
  return { full, overlaps };
}

/** The target, with each fact a value, `"unknown"`, or absent (undefined). */
function targetOf(target) {
  const author = own(target, "author");
  const authorOf = () => {
    if (author === undefined) return undefined;
    if (own(author, "type") === "user" && positiveId(own(author, "id"))) return { type: "user", id: author.id };
    if (own(author, "type") === "app" && positiveId(own(author, "appId")) && positiveId(own(author, "botUserId"))) {
      return { type: "app", appId: author.appId, botUserId: author.botUserId };
    }
    return "unknown";
  };
  const boolean = (value) => (value === undefined ? undefined : typeof value === "boolean" ? value : "unknown");
  const branch = own(target, "branch");
  const number = own(target, "number");
  const type = own(target, "type");
  return {
    type: type === undefined ? undefined : (shownName(type) ?? "unknown"),
    branch: branch === undefined ? undefined : plainBranch(branch) ? branch : "unknown",
    // Whether `branch` is a name and not the word "unknown" standing for one.
    branchKnown: plainBranch(branch),
    protected: boolean(own(target, "protected")),
    number: number === undefined ? undefined : positiveId(number) ? number : "unknown",
    draft: boolean(own(target, "draft")),
    author: authorOf(),
    outsideWorktree: boolean(own(target, "outsideWorktree")),
  };
}

/** One changed object, normalized; a fact it doesn't carry usably is `missing`, `unknown` or `invalid`. */
function objectOf(raw) {
  const side = (value) =>
    value === null || value === undefined ? null : typeof value === "string" ? value : INVALID_PATH;
  const pair = (value, read) => ({ old: read(own(value, "old")), new: read(own(value, "new")) });
  const modeSide = (value) =>
    value === null || value === undefined
      ? null
      : MODE_TYPES.has(value)
        ? value
        : value === "unknown"
          ? "unknown"
          : "invalid";
  const typeSide = (value) =>
    value === null || value === undefined
      ? null
      : ["blob", "link", "commit", "tree"].includes(value)
        ? value
        : "invalid";
  const content = own(raw, "content");
  const effects = own(content, "workflowEffects");
  const fact = (value, allowed) => (allowed.has(value) ? value : value === undefined ? "missing" : "unknown");
  const type = own(raw, "type");
  const copy = own(raw, "copy");
  return {
    old: side(own(raw, "old")),
    new: side(own(raw, "new")),
    // An object that moves a path is a rename, which removes its old path, unless it says it is a
    // copy, which keeps it: a caller that can't tell gets the reading that denies more.
    copy: copy === undefined || copy === false ? false : copy === true ? true : "invalid",
    mode: pair(own(raw, "mode"), modeSide),
    // `type` is optional: the mode says what the object is, and a type, when given, must agree.
    type: type === undefined ? null : isObject(type) ? pair(type, typeSide) : { old: "invalid", new: "invalid" },
    content: {
      encoding: fact(own(content, "encoding"), ENCODINGS),
      ignoreLines: fact(own(content, "ignoreLines"), IGNORE_LINES),
      lintKey: fact(own(content, "lintKey"), LINT_KEY),
      workflowEffects:
        Array.isArray(effects) && effects.every((effect) => EFFECT_CAPABILITY.has(effect))
          ? sortedUnique(effects)
          : effects === undefined
            ? "missing"
            : "unknown",
    },
  };
}

const objectKey = (object) =>
  canonicalJson([object.old, object.new, object.copy, object.mode, object.type, object.content]);

/** A digest of a JSON value's canonical form. */
const digestOf = (value) => sha256(canonicalJson(value));

/** The record for an input `authorize` couldn't evaluate at all. */
function unevaluated() {
  return freeze({
    contract: AUTHORIZATION_CONTRACT,
    decision: "deny",
    reason: "context-unknown",
    step: 4,
    fact: "input",
    capability: null,
    paths: [],
    objects: [],
    detail: "the input couldn't be evaluated",
    rule: null,
    action: null,
    kind: null,
    repository: null,
    actor: null,
    target: {},
    policy: { status: null, source: null, digest: null, canonicalDigest: null },
    taxonomy: taxonomyBinding(),
    digests: { scope: null, context: null, basePolicyPaths: null },
    implementation: null,
  });
}

/**
 * The decision for `request` by `context.actor` under `policy`, as a frozen
 * `ci-kit.authorization/v1` record. `options.implementation` (`{ repository, commit }`, the
 * ci-kit that decided, by full commit SHA) is recorded when given; the caller passes it, so the
 * evaluator reads nothing about itself. Never throws.
 */
export function authorize(policy, context, request, options = {}) {
  try {
    return decide(snapshot(policy), snapshot(context), snapshot(request), snapshot(options).value);
  } catch {
    // Unreachable by design; a deny with no bindings if it isn't.
    return unevaluated();
  }
}

function decide(policyRead, contextRead, requestRead, options) {
  const policy = policyRead.value;
  const context = contextRead.value;
  const request = requestRead.value;
  const taxonomy = taxonomyBinding();
  const action = own(request, "action");
  const kindName = own(request, "kind");
  const rawObjects = own(request, "objects");
  const objectsKnown =
    rawObjects === undefined || (Array.isArray(rawObjects) && rawObjects.length <= INPUT_LIMITS.objects);
  const objects = (objectsKnown && Array.isArray(rawObjects) ? rawObjects.map(objectOf) : []).sort((a, b) =>
    byText(objectKey(a), objectKey(b))
  );
  const repositoryId = own(own(context, "repository"), "id");
  const actor = actorOf(own(context, "actor"));
  const target = targetOf(own(context, "target"));
  const configPathRaw = own(context, "configPath");
  const configPath =
    typeof configPathRaw === "string" && isScopePath(configPathRaw.replace(/^\.\//, ""))
      ? configPathRaw.replace(/^\.\//, "")
      : null;
  const envelopeRaw = own(context, "envelopeSources");
  // The envelope sources as facts: each a valid scope list of a source the taxonomy names, or
  // "unknown". Only these are read and digested, never the raw value (a byte array, say, which
  // canonical JSON would spell out byte by byte). No source at all is the same fact as none given,
  // so a kind that names none has the context digest 1.8.0 gave it, on every path (#27).
  const envelope =
    isObject(envelopeRaw) && Object.keys(envelopeRaw).length > 0
      ? Object.fromEntries(
          Object.entries(envelopeRaw)
            .sort(([a], [b]) => byText(a, b))
            .map(([name, value]) => [
              name,
              CONTEXT_SOURCES.has(name) &&
              Array.isArray(value) &&
              value.every((entry) => typeof entry === "string") &&
              parseScope(value).problems.length === 0
                ? value
                : "unknown",
            ])
        )
      : envelopeRaw === undefined || (isObject(envelopeRaw) && Object.keys(envelopeRaw).length === 0)
        ? null
        : "unknown";
  const workflows = workflowsOf(own(policy, "basePolicyPaths"));
  const source = sourceOf(own(policy, "source"));
  const status = own(policy, "status");
  const implementation = own(options, "implementation");
  const shownTarget = Object.fromEntries(
    Object.entries(target).filter(([key, value]) => value !== undefined && key !== "branchKnown")
  );

  const record = {
    contract: AUTHORIZATION_CONTRACT,
    decision: "deny",
    reason: null,
    step: null,
    fact: null,
    capability: null,
    paths: [],
    objects: [],
    detail: null,
    rule: null,
    action: shownName(action),
    kind: kindName === undefined || kindName === null ? null : shownName(kindName),
    repository: positiveId(repositoryId) ? { id: repositoryId } : null,
    actor,
    target: shownTarget,
    policy: {
      status: ["loaded", "absent", "invalid", "unreadable"].includes(status) ? status : null,
      source,
      digest: textMatches(DIGEST, own(policy, "digest")) ? policy.digest : null,
      canonicalDigest: textMatches(DIGEST, own(policy, "canonicalDigest")) ? policy.canonicalDigest : null,
    },
    taxonomy,
    digests: {
      scope: objectsKnown ? digestOf(objects) : null,
      context: digestOf({
        repository: positiveId(repositoryId) ? { id: repositoryId } : null,
        actor,
        target,
        configPath,
        envelopeSources: envelope,
      }),
      basePolicyPaths:
        workflows === null ? null : digestOf({ workflows: workflows.map(({ path, blob }) => ({ path, blob })) }),
    },
    implementation:
      textMatches(REPOSITORY, own(implementation, "repository")) && textMatches(HEX, own(implementation, "commit"))
        ? { repository: implementation.repository.toLowerCase(), commit: implementation.commit }
        : null,
  };
  const deny = (reason, fields = {}, step = REASON_STEPS[reason][0]) => {
    const out = { ...record, step, reason, ...fields };
    out.paths = (out.paths ?? []).slice(0, NAMED_LIMIT);
    out.objects = (out.objects ?? []).slice(0, NAMED_LIMIT);
    return freeze(out);
  };

  // 1. The policy: loaded under this taxonomy, the loader's own, and about this repository.
  let grants = null;
  if (!policyRead.complete) {
    return deny("policy-invalid", { detail: "the policy holds a value that isn't plain data" });
  }
  if (
    own(own(policy, "taxonomy"), "version") !== taxonomy.version ||
    own(own(policy, "taxonomy"), "digest") !== taxonomy.digest
  ) {
    return deny("policy-invalid", { detail: "the grants were read under another taxonomy" });
  }
  if (status === "loaded") {
    grants = grantsOf(own(policy, "grants"));
    let expected = null;
    try {
      expected = grants && digestOf(canonicalPolicy(policy.grants));
    } catch {
      expected = null;
    }
    if (grants === null || expected === null || record.policy.canonicalDigest !== expected) {
      return deny("policy-invalid", { detail: "the grants aren't the policy the loader gave" });
    }
    if (record.policy.digest === null) {
      return deny("policy-invalid", { detail: "the grants have no digest of the bytes read" });
    }
  } else if (status === "absent") {
    grants = { agents: [], alwaysDenied: NO_GRANTS.alwaysDenied };
  } else {
    return deny("policy-invalid", {
      detail: status === "invalid" ? "the grants file is invalid" : "the grants couldn't be read",
    });
  }
  const governed = governedRepository(source);
  // Each leg of the binding: the file read, and for a redirect the default branch's file that
  // named it, at a commit, at the grants file's path and, where it was read, with its blob id.
  const bound = (leg, read) =>
    positiveId(leg.repository.id) && leg.commit !== null && leg.path === GRANTS_PATH && (!read || leg.blob !== null);
  const origin = source?.redirectedFrom ?? null;
  if (!positiveId(governed) || !bound(source, status === "loaded") || (origin !== null && !bound(origin, true))) {
    return deny("policy-invalid", { detail: "the grants aren't bound to a repository, commit and grants file" });
  }
  if (positiveId(repositoryId) && repositoryId !== governed) {
    return deny("policy-invalid", { detail: "the grants govern another repository" });
  }

  // 2. The action is known. 3. Hard denies, before any grant is read.
  const capabilityState = capabilityStatus(action);
  if (capabilityState === "unknown") {
    return deny("unknown-action", { detail: "the action isn't in the taxonomy" });
  }
  if (capabilityState === "hard-denied") {
    return deny("never-grantable", { capability: action, detail: "no grant can enable a hard-denied capability" });
  }
  const capability = capabilityOf(action);
  const mutation = mutates(action);
  const remote = REMOTE_MUTATION.has(action);

  // 4. Every fact the action needs is present and known.
  const unknown = (fact, detail = `${fact} is missing or unknown`) => deny("context-unknown", { fact, detail });
  if (!contextRead.complete) return unknown("context", "the context holds a value that isn't plain data");
  if (!requestRead.complete) return unknown("request", "the request holds a value that isn't plain data");
  if (!positiveId(repositoryId)) return unknown("repository.id");
  if (actor === null) return unknown("actor", "the actor isn't an authenticated numeric identity");
  if (!TARGET_TYPES[action].includes(target.type)) {
    return unknown("target.type", `${action} acts on ${TARGET_TYPES[action].join(" or ")}, not this target`);
  }
  if (!objectsKnown) return unknown("objects");
  if (action === "artifact.write" && typeof target.outsideWorktree !== "boolean") {
    return unknown("target.outsideWorktree");
  }
  if (action === "branch.push-draft") {
    if (!target.branchKnown) return unknown("target.branch");
    if (typeof target.protected !== "boolean") return unknown("target.protected");
  }
  if (action === "pr.open-draft" && typeof target.draft !== "boolean") return unknown("target.draft");
  if (action === "pr.update-draft") {
    if (!positiveId(target.number)) return unknown("target.number");
    if (typeof target.draft !== "boolean") return unknown("target.draft");
    if (!isObject(target.author)) return unknown("target.author");
  }
  if (action === "comment" && !positiveId(target.number)) return unknown("target.number");
  if (mutation) {
    if (configPath === null) return unknown("configPath");
    if (workflows === null) return unknown("basePolicyPaths");
    if (envelope === "unknown") return unknown("envelopeSources");
    for (const [name, value] of Object.entries(envelope ?? {})) {
      if (value === "unknown") return unknown(`envelopeSources.${name}`);
    }
    for (const [index, object] of objects.entries()) {
      for (const side of ["old", "new"]) {
        if (object.mode[side] === "unknown" || (object[side] !== null && object.mode[side] === null)) {
          return unknown(`objects[${index}].mode.${side}`);
        }
      }
      for (const [name, value] of Object.entries(object.content)) {
        if (value === "unknown" || value === "missing") return unknown(`objects[${index}].content.${name}`);
      }
    }
  }

  // 5. The actor resolves to exactly one entry, and shares no id with any other.
  const matches = grants.agents.map((agent) => ({ agent, ...identityMatch(agent.identity, actor) }));
  const full = matches.filter((match) => match.full);
  const overlapping = matches.filter((match) => match.overlaps && !match.full);
  if (full.length !== 1 || overlapping.length > 0) {
    return deny("no-grant", {
      detail:
        full.length === 0 && overlapping.length === 0 ? "no entry names this identity" : "the identity is ambiguous",
    });
  }
  const agent = full[0].agent;

  // 6. The capability.
  if (!agent.capabilities.includes(action)) {
    return deny("capability-not-granted", { detail: `the entry doesn't grant ${action}` });
  }

  // Paths every later step reads: each object's old and new paths, sorted and unique. A path
  // this can't place is classed always denied; step 8 names it first.
  const allPaths = sortedUnique(objects.flatMap((object) => [object.old, object.new]).filter((p) => p !== null));
  // Each base workflow is read on its own, so one that ends inside a quoted scalar can't hide
  // the next one's local actions; the base is read once per decision, not once per path. Only
  // a mutation classes paths, and a mutation's config path is known (step 4).
  let classify = null;
  const classes = new Map();
  const placeable = (path) => path.length <= INPUT_LIMITS.path && isScopePath(path);
  const classOf = (path) => {
    if (!classes.has(path)) {
      classify ??= pathClassifier({ configPath, workflowTexts: workflows.map((workflow) => workflow.text) });
      classes.set(
        path,
        placeable(path) ? classify(path) : { class: "always-denied", reason: "ambiguous-path", capability: null }
      );
    }
    return classes.get(path);
  };
  const alwaysDeniedPath = (path) => classOf(path).class === "always-denied" || denies(grants.alwaysDenied, path);

  // 7. The kind: known, granted, and, for a mutation, an envelope that holds every path.
  const kindChecked = capability.checks.includes("kind");
  if (kindChecked || (kindName !== undefined && kindName !== null)) {
    const kind = kindOf(kindName);
    if (kind === undefined) {
      return deny("unknown-kind", { detail: "the kind isn't in the taxonomy" });
    }
    if (!agent.kinds.includes(kind.id)) {
      return deny("kind-not-granted", { detail: `the entry doesn't grant the kind ${kind.id}` });
    }
    if (mutation) {
      const literal = parseScope(kind.envelope.paths).entries;
      // Each source was validated at step 4. One that is absent resolves to nothing, and adds nothing.
      const resolved = kind.envelope.sources
        .filter((name) => Array.isArray(own(envelope, name)))
        .flatMap((name) => parseScope(envelope[name]).entries);
      // A path step 9 denies for every kind (always denied; a policy path in a remote mutation)
      // is left to step 9, so the reason names the rule that can't be granted.
      const settledLater = (path) => {
        const placed = classOf(path);
        return alwaysDeniedPath(path) || (remote && placed.class === "grantable-policy");
      };
      const inEnvelope = (path) => {
        if (settledLater(path)) return true;
        if (remote && kind.localOnly) return false;
        const placed = classOf(path);
        if (placed.class === "grantable-policy") {
          return kind.envelope.policy === "exact" && ["workflow", "local-action"].includes(placed.reason);
        }
        if (placed.class !== "ordinary") return false;
        return kind.envelope.ordinary || inScope({ allow: [...literal, ...resolved], deny: [] }, path);
      };
      const outside = allPaths.filter((path) => !inEnvelope(path));
      if (outside.length > 0) {
        return deny("outside-kind-envelope", {
          paths: outside,
          detail: `a path is outside the envelope of the kind ${kind.id}`,
        });
      }
    }
  }

  // 8. The changed objects.
  if (action === "artifact.write") {
    if (target.outsideWorktree !== true) {
      return deny("artifact-in-worktree", { detail: "an artifact must be written outside the working tree" });
    }
  } else if (action === "comment") {
    if (objects.length > 0) {
      return deny("object-denied", { objects: objects.map((_, index) => index), detail: "a comment changes no path" });
    }
  } else {
    const denied = [];
    objects.forEach((object, index) => {
      const sides = ["old", "new"].filter((side) => object[side] !== null);
      const typed = (side) =>
        object.type === null ||
        (object[side] === null
          ? object.type[side] === null
          : object.type[side] === null || object.type[side] === MODE_TYPES.get(object.mode[side]));
      const ok =
        sides.length > 0 &&
        sides.every((side) => placeable(object[side])) &&
        // A mutation names the mode of every side; a read may leave it out, but a mode it gives
        // must be a regular file's, so a read can't reach a link, a submodule or a tree.
        sides.every((side) => FILE_MODES.has(object.mode[side]) || (!mutation && object.mode[side] === null)) &&
        // A copy has a source and a target, and they differ.
        (object.copy === false ||
          (object.copy === true && object.old !== null && object.new !== null && object.old !== object.new)) &&
        (!mutation || ["old", "new"].every((side) => (object[side] === null) === (object.mode[side] === null))) &&
        ["old", "new"].every(typed);
      if (!ok) denied.push(index);
    });
    if (denied.length > 0) {
      return deny("object-denied", {
        objects: denied,
        detail: "an object isn't a regular file at a plain repository path",
      });
    }
    // One change can't write a path twice, or two paths a case-insensitive checkout reads as one:
    // which content lands there would depend on the order it is applied in.
    const written = new Map();
    const removed = new Map();
    const keys = new Map();
    const repeated = [];
    const remove = (path, index) => {
      if (removed.has(path)) repeated.push(removed.get(path), index);
      removed.set(path, index);
    };
    objects.forEach((object, index) => {
      if (object.new !== null) {
        if (written.has(object.new)) repeated.push(written.get(object.new), index);
        written.set(object.new, index);
        // A rename removes its old path, so another object can't write it.
        if (object.old !== null && object.old !== object.new && !object.copy) remove(object.old, index);
      } else {
        remove(object.old, index);
      }
      for (const path of [object.old, object.new]) {
        if (path === null) continue;
        const key = pathKey(path);
        if (keys.has(key) && keys.get(key).path !== path) repeated.push(keys.get(key).index, index);
        if (!keys.has(key)) keys.set(key, { path, index });
      }
    });
    // A path both deleted and written: which one lands depends on the order.
    for (const [path, index] of removed) {
      if (written.has(path)) repeated.push(written.get(path), index);
    }
    if (repeated.length > 0) {
      return deny("object-denied", {
        objects: ascending(repeated),
        detail:
          "the change writes or removes one path twice, removes a path it writes, or names two paths that differ only by case or Unicode form",
      });
    }
  }

  // 9. Path classes and content, for a mutation, before any scope is read.
  if (mutation) {
    const alwaysDenied = allPaths.filter(alwaysDeniedPath);
    if (alwaysDenied.length > 0) {
      const first = classOf(alwaysDenied[0]);
      return deny("always-denied-path", {
        paths: alwaysDenied,
        capability: first.class === "always-denied" ? first.capability : null,
        detail:
          first.class === "always-denied"
            ? `an always-denied path (${first.reason})`
            : "a path the grants file adds to the always-denied class",
      });
    }
    const binary = objects
      .map((object, index) => ({ object, index }))
      .filter(
        ({ object }) =>
          object.content.encoding === "binary" &&
          [object.old, object.new].some((path) => path !== null && classOf(path).class !== "ordinary")
      );
    if (binary.length > 0) {
      return deny("binary-policy-path", {
        objects: binary.map(({ index }) => index),
        detail: "a binary file at a policy path",
      });
    }
    const suppressing = [];
    objects.forEach((object, index) => {
      if (object.content.ignoreLines === "added") {
        suppressing.push({ index, capability: "checks.suppress", why: "an added ci-kit-ignore line" });
      }
      if (object.content.lintKey === "changed") {
        suppressing.push({ index, capability: "checks.suppress", why: "a changed lint key" });
      }
      for (const effect of object.content.workflowEffects) {
        suppressing.push({ index, capability: EFFECT_CAPABILITY.get(effect), why: `a workflow effect (${effect})` });
      }
    });
    if (suppressing.length > 0) {
      return deny(
        "never-grantable",
        {
          capability: suppressing[0].capability,
          objects: ascending(suppressing.map(({ index }) => index)),
          detail: `the change amounts to a hard-denied capability: ${suppressing[0].why}`,
        },
        9
      );
    }
    if (remote) {
      const policyPaths = allPaths.filter((path) => classOf(path).class === "grantable-policy");
      if (policyPaths.length > 0) {
        return deny("policy-remote-not-accepted", {
          paths: policyPaths,
          detail: "remote mutation of a grantable policy path isn't accepted in this version",
        });
      }
    }
  }

  // 10. The scope.
  let scopeName = null;
  const viaPolicyPaths = [];
  if (capability.checks.includes("paths")) {
    if (allPaths.length === 0) {
      return deny("empty-scope", { detail: "a path-scoped action names no path" });
    }
    scopeName = remote ? "remote" : "local";
    const scope = agent[scopeName];
    const outside = allPaths.filter((path) => {
      if (mutation && classOf(path).class === "grantable-policy") {
        // Only an exact `policyPaths` entry reaches a policy path, and the deny list still applies.
        const granted = agent.policyPaths.includes(path) && !denies(scope.deny, path);
        if (granted) viaPolicyPaths.push(path);
        return !granted;
      }
      return !inScope(scope, path);
    });
    if (outside.length > 0) {
      return deny("path-not-granted", { paths: outside, detail: `a path is outside the ${scopeName} grant` });
    }
  }

  // 11. The target.
  const targetDenied = (detail) => deny("target-denied", { detail });
  if (action === "branch.push-draft") {
    if (agent.branchPrefix === null || !target.branch.startsWith(agent.branchPrefix)) {
      return targetDenied("the branch doesn't start with the entry's prefix");
    }
    if (target.protected !== false) {
      return targetDenied("the branch is protected");
    }
  }
  if (action === "pr.open-draft" && target.draft !== true) {
    return targetDenied("a pull request must be opened as a draft");
  }
  if (action === "pr.update-draft") {
    if (target.draft !== true) {
      return targetDenied("the pull request isn't a draft");
    }
    const author = target.author;
    const opened =
      (actor.type === "user" && author.type === "user" && author.id === actor.id) ||
      (actor.type === "app" &&
        author.type === "app" &&
        author.appId === actor.appId &&
        author.botUserId === actor.botUserId);
    if (!opened) {
      return targetDenied("the pull request wasn't opened by this agent");
    }
  }

  // 12. Allow.
  return freeze({
    ...record,
    decision: "allow",
    step: 12,
    detail: "every check passed",
    rule: {
      agent: agent.id,
      capability: action,
      kind: kindOf(kindName)?.id ?? null,
      scope: scopeName,
      policyPaths: sortedUnique(viaPolicyPaths),
    },
  });
}

/** A deep-frozen copy. */
function freeze(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(freeze));
  if (isObject(value)) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, freeze(item)])));
  }
  return value;
}

/** The record's canonical bytes: the same decision gives the same text on every platform. */
export const authorizationJson = (record) => `${canonicalJson(record)}\n`;
