/**
 * The trusted history of the grants file (R15, "Grants file": "A removed entry still marks its
 * identity as an agent"). Revoking a grant removes what an identity may do, never the scrutiny of
 * what it did, so `agent check` and revalidation treat as an agent every identity named in any
 * version of the grants file in the trusted source's history: the base branch's history of the
 * file, and for each `source` entry that history has held, the policy repository's history up to
 * the commit it was pinned at. ci-kit doesn't follow a second redirect, as the loader doesn't.
 *
 * The history is read through the commits API, filtered to the grants file's path, from the
 * trusted commit, every page followed to its end (`listAll`), and each version through the
 * contents API with its blob checked against its bytes and the commit's trees (the loader's
 * `file` read). The filtered listing simplifies history as `git log -- <path>` does, so it may
 * name versions that only a merged branch held. That only adds identities, which adds scrutiny
 * and grants nothing. A version that was the file at any commit of that history is the file at
 * some listed commit, or at the trusted commit itself, which is read too.
 *
 * `complete` is the only answer that lets an identity no version names be a person's. Anything
 * this module can't read completely (a capped or failed listing, a version that isn't JSON or
 * whose identities can't be read, a policy repository that can't be read, more versions or
 * sources than the limits) makes the history `unknown`, with the identities read so far: those
 * are still agents. Former identities never match a grant; they only make a pull request
 * classifiable and its pushes auditable (src/agent/classify.mjs).
 *
 * No I/O of its own: every read goes through `reader` (`apiGrantsReader`, src/agent/grants.mjs).
 */

import { gitBlobId, parseGrants, strictJsonProblem } from "./grants.mjs";
import { GRANTS_PATH } from "./taxonomy.mjs";

/** The most versions, policy-repository sources and identities one history may hold. */
export const HISTORY_LIMITS = Object.freeze({ versions: 500, sources: 20, identities: 1000 });

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
const readFailure = (error) =>
  error?.unverifiable
    ? error.message
    : `a read failed${Number.isSafeInteger(error?.status) ? ` (HTTP ${error.status})` : ""}`;

/**
 * The identities a historical version names, from its parsed JSON, without the schema: an
 * invalid version still names identities, and each adds scrutiny. `null` when an entry under
 * `agents` has an identity this can't read, so the version is unreadable.
 */
export function identitiesIn(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !Object.hasOwn(raw, "agents")) {
    return [];
  }
  if (!Array.isArray(raw.agents)) {
    return null;
  }
  const found = [];
  for (const agent of raw.agents) {
    const identity = agent?.identity;
    if (identity?.type === "user" && positiveId(identity.userId)) {
      found.push({ type: "user", userId: identity.userId });
    } else if (
      identity?.type === "app" &&
      positiveId(identity.appId) &&
      (identity.botUserId === undefined || positiveId(identity.botUserId)) &&
      (identity.appSlug === undefined || typeof identity.appSlug === "string")
    ) {
      found.push({
        type: "app",
        appId: identity.appId,
        appSlug: typeof identity.appSlug === "string" ? identity.appSlug : null,
        botUserId: identity.botUserId ?? null,
      });
    } else {
      return null;
    }
  }
  return found;
}

/**
 * What one version of the grants file says for the history: `{ kind, identities, redirect }`, or
 * `{ kind: "unreadable", reason }`. A valid file names its agents; a redirect names its pinned
 * commit; an invalid file that is still JSON names whatever identities it holds, and a `source`
 * in it that is well formed is followed too, since following it only adds identities.
 */
export function versionOf(bytes) {
  const parsed = parseGrants(bytes);
  if (parsed.kind === "grants") {
    return {
      kind: "grants",
      identities: parsed.policy.agents.map(({ identity }) => ({ ...identity })),
      redirect: null,
    };
  }
  if (parsed.kind === "redirect") {
    return { kind: "redirect", identities: [], redirect: { ...parsed.source } };
  }
  let raw;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (strictJsonProblem(text) !== null) {
      throw new Error("not strict JSON");
    }
    raw = JSON.parse(text);
  } catch {
    return { kind: "unreadable", reason: "isn't strict JSON in UTF-8, so the identities it named can't be read" };
  }
  const identities = identitiesIn(raw);
  if (identities === null) {
    return { kind: "unreadable", reason: "names an agent whose identity can't be read" };
  }
  const source = raw?.source;
  const redirect =
    source !== null &&
    typeof source === "object" &&
    typeof source.repository === "string" &&
    typeof source.ref === "string" &&
    REPOSITORY.test(source.repository) &&
    COMMIT.test(source.ref)
      ? { repository: source.repository, ref: source.ref }
      : null;
  return { kind: "invalid", identities, redirect };
}

/** The key one identity is held under, and the ids it claims. */
const identityKey = (identity) => (identity.type === "app" ? `app:${identity.appId}` : `user:${identity.userId}`);

/**
 * Merges the identities of every version: one record per user id and per App id. An App whose
 * versions disagree about its bot account or slug, or an account id that is both a user entry
 * and an App's bot account, is a conflicting mapping: recorded, and every identity it touches is
 * `unknown` to the classifier. `conflictAccounts` holds every account id any conflicting record
 * named in any version, not only the one merged, so an account a version once gave a conflicting
 * App is never read as a person's (#122 review).
 */
export function mergeIdentities(identities) {
  const byKey = new Map();
  const conflicts = new Set();
  // Every account id each key named in some version, and every key each account id was named by.
  const accountsOf = new Map();
  const keysOf = new Map();
  for (const identity of identities) {
    const key = identityKey(identity);
    const account = identity.type === "app" ? identity.botUserId : identity.userId;
    if (account !== null && account !== undefined) {
      if (!accountsOf.has(key)) accountsOf.set(key, new Set());
      accountsOf.get(key).add(account);
      if (!keysOf.has(account)) keysOf.set(account, new Set());
      keysOf.get(account).add(key);
    }
    const held = byKey.get(key);
    if (!held) {
      byKey.set(key, { ...identity });
      continue;
    }
    if (identity.type !== "app") continue;
    for (const field of ["botUserId", "appSlug"]) {
      if (identity[field] === null) continue;
      if (held[field] === null) {
        held[field] = identity[field];
      } else if (held[field] !== identity[field]) {
        conflicts.add(key);
      }
    }
  }
  const merged = [...byKey.values()];
  // An account id two keys named, in any versions, is a conflict for both.
  for (const keys of keysOf.values()) {
    if (keys.size > 1) for (const key of keys) conflicts.add(key);
  }
  const conflictAccounts = new Set();
  for (const key of conflicts) for (const account of accountsOf.get(key) ?? []) conflictAccounts.add(account);
  const order = (identity) => `${identity.type}:${String(identity.appId ?? identity.userId).padStart(20, "0")}`;
  return {
    identities: merged.sort((a, b) => order(a).localeCompare(order(b))).map(Object.freeze),
    conflicts: [...conflicts].sort(),
    conflictAccounts: [...conflictAccounts].sort((a, b) => a - b),
  };
}

/**
 * The grants file's history for the source `load` (a `loadGrants` answer) was read from. `load`'s
 * own source names the trusted commit: the base repository's commit, or, when the file there
 * redirected, the commit it redirected from (`redirectedFrom`). The history starts there, so it
 * never reads a commit the trusted source didn't name.
 *
 * Returns `{ status: "complete" | "unknown", reason, identities, conflicts, versions, sources }`.
 * Never throws.
 */
export async function loadGrantsHistory({ load, reader }) {
  const versions = [];
  const sources = [];
  const identities = [];
  // Distinct identities: the limit is on what the history names, not on how often (#122 review).
  const distinct = new Set();
  const finish = (status, reason = null) => {
    const merged = mergeIdentities(identities);
    return Object.freeze({
      status,
      reason,
      identities: Object.freeze(merged.identities),
      conflicts: Object.freeze(merged.conflicts),
      conflictAccounts: Object.freeze(merged.conflictAccounts),
      versions: Object.freeze(versions.map(Object.freeze)),
      sources: Object.freeze(sources.map(Object.freeze)),
    });
  };
  const origin = load?.source?.redirectedFrom ?? load?.source;
  const name = origin?.repository?.name;
  const id = origin?.repository?.id;
  if (!REPOSITORY.test(name ?? "") || !positiveId(id) || !COMMIT.test(origin?.commit ?? "")) {
    return finish("unknown", "the trusted source wasn't read, so its history can't be");
  }
  const queue = [{ repository: { name, id }, commit: origin.commit, pinned: false }];
  const queued = new Set([`${id}@${origin.commit}`]);
  while (queue.length > 0) {
    const source = queue.shift();
    if (sources.length >= HISTORY_LIMITS.sources) {
      return finish("unknown", `the history names more than ${HISTORY_LIMITS.sources} grants sources`);
    }
    sources.push({ repository: source.repository, commit: source.commit, pinned: source.pinned });
    let listing;
    try {
      // The repository is read again: the id it answers with is the one the listing is bound to.
      const repo = await reader.repository(source.repository.name);
      if (repo?.id !== source.repository.id) {
        return finish("unknown", `${source.repository.name} isn't the repository the grants were read from`);
      }
      listing = await reader.fileCommits(source.repository.name, source.repository.id, source.commit, GRANTS_PATH);
    } catch (error) {
      return finish("unknown", `the grants file's history ${readFailure(error)}`);
    }
    if (listing?.complete !== true || !Array.isArray(listing.items)) {
      return finish(
        "unknown",
        `the grants file's history in ${source.repository.name} wasn't listed to its end (${listing?.reason ?? "no answer"})`
      );
    }
    if (listing.items.some((sha) => !COMMIT.test(sha ?? "")) || new Set(listing.items).size !== listing.items.length) {
      return finish("unknown", "the grants file's history listed a commit twice or not as a full SHA");
    }
    const commits = [...new Set([source.commit, ...listing.items])];
    if (versions.length + commits.length > HISTORY_LIMITS.versions) {
      return finish("unknown", `the grants file has more than ${HISTORY_LIMITS.versions} versions`);
    }
    for (const commit of commits) {
      let file;
      try {
        file = await reader.file(source.repository.name, commit, GRANTS_PATH);
      } catch (error) {
        return finish("unknown", `a version of the grants file ${readFailure(error)}`);
      }
      const where = { repository: source.repository, commit };
      if (file === null) {
        versions.push({ ...where, blob: null, kind: "absent" });
        continue;
      }
      // The bytes must be the blob the tree named: a reply with the right id and other content is
      // never parsed as a version (#122 review).
      if (
        !(file.bytes instanceof Uint8Array) ||
        typeof file.blob !== "string" ||
        gitBlobId(file.bytes, file.blob.length) !== file.blob
      ) {
        return finish("unknown", `the grants file at ${commit} isn't the blob its tree names`);
      }
      const version = versionOf(file.bytes);
      versions.push({ ...where, blob: file.blob, kind: version.kind });
      if (version.kind === "unreadable") {
        return finish("unknown", `the grants file at ${commit} ${version.reason}`);
      }
      for (const identity of version.identities) {
        identities.push(identity);
        distinct.add(identityKey(identity));
      }
      if (distinct.size > HISTORY_LIMITS.identities) {
        return finish("unknown", `the history names more than ${HISTORY_LIMITS.identities} identities`);
      }
      // One redirect only: a pinned repository's own `source` was never in effect.
      if (version.redirect && !source.pinned) {
        let target;
        try {
          target = await reader.repository(version.redirect.repository);
        } catch (error) {
          return finish("unknown", `a policy repository the grants named ${readFailure(error)}`);
        }
        if (!positiveId(target?.id) || !REPOSITORY.test(target?.fullName ?? "")) {
          return finish("unknown", "a policy repository the grants named gave an unexpected answer");
        }
        const key = `${target.id}@${version.redirect.ref}`;
        if (!queued.has(key)) {
          queued.add(key);
          queue.push({
            repository: { name: target.fullName, id: target.id },
            commit: version.redirect.ref,
            pinned: true,
          });
        }
      }
    }
  }
  return finish("complete");
}
