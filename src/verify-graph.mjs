/**
 * The component graphs the protected verifier reconstructs (#26): the ecosystem adapters'
 * components and edges at the base's tip and at the pull request's head, read through the API, so
 * the verifier plans from the same graph the planner does without checking out or running any of
 * the pull request's code.
 *
 * It adds no graph logic of its own. The adapters (`readComponents`, src/adapters/index.mjs) read
 * each commit through `treeReader` (src/adapters/reader.mjs), which answers as the planner's
 * readers do, with the same limit on a file: `commitReader`'s for the base and `checkoutReader`'s
 * (1 MiB) for the head, which the plan action reads from its commit with that limit;
 * `mergeComponentGraphs` keeps both graphs as the planner does; and `planJobs` derives the edges and follows the closure (src/graph.mjs). Only how the
 * bytes arrive differs: git objects addressed by SHA from the commit down, never a path at a
 * branch.
 *
 * The adapters are synchronous and decide what to read from what they have read, so a commit is
 * read in passes. Each pass runs the adapters over what has been fetched; a directory or file not
 * fetched yet throws, and is noted. Then everything noted is fetched and the adapters run again.
 * A pass that notes nothing read every file and directory its answer depends on, already fetched,
 * so it is the answer a reader of the whole commit gives. Every pass fetches something new, so the
 * passes end; the limits below end them sooner.
 *
 * Anything that isn't a clear, complete answer throws: an API error, an answer of an unexpected
 * shape, a tree GitHub truncates below the root, a blob whose bytes don't hash to its SHA, or a
 * limit reached. The verifier then requires every job. What a reader of a commit would itself
 * refuse (a path through a symbolic link, a file larger than its limit, a submodule)
 * the adapters report as unknown, as they do in the plan, and a change that reaches it plans
 * `full`.
 */

import { createHash } from "node:crypto";
import { mergeComponentGraphs, readComponents } from "./adapters/index.mjs";
import { MAX_MANIFEST_BYTES, treeReader } from "./adapters/reader.mjs";
import { GIT_READ_BYTES } from "./github.mjs";

/**
 * The most the verifier reads to reconstruct the component graphs of one verification, the base's
 * and the head's together. The request budget and the time are the acceptance decision's
 * provisional limits (docs/evidence/graph-trial/README.md, "Cost"), not an accepted production budget.
 */
export const GRAPH_LIMITS = Object.freeze({
  /**
   * API requests (trees and blobs) sent to GitHub, every attempt counted (a retry is one); an
   * answer from the cache isn't one. Shared by the base and the head.
   */
  requests: 400,
  /** Milliseconds on a monotonic clock for the whole reconstruction, every request included. */
  ms: 120_000,
  /** Passes of the adapters over what has been fetched. */
  passes: 64,
  /** Bytes of blobs. */
  bytes: 32 * 1024 * 1024,
  /** Tree entries. */
  entries: 100_000,
});

const OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Each mode git records, and the object type it goes with. */
const MODES = Object.freeze({
  100644: "blob",
  100755: "blob",
  120000: "blob",
  "040000": "tree",
  160000: "commit",
});

/**
 * The most one verification keeps of the git objects it has read (`objectCache`), so a tree or a
 * blob the base and the head share is fetched once.
 */
export const CACHE_LIMITS = Object.freeze({
  /** Objects kept. */
  entries: 20_000,
  /** Bytes kept, measured: each answer is kept as its JSON text, and charged its UTF-8 length. */
  bytes: 64 * 1024 * 1024,
});

const KINDS = new Set(["tree", "treeAt", "blob"]);

/**
 * A bounded cache of the git database API's answers for one verification of one repository.
 *
 * It keys an answer by the repository (the security context the token reads in) and the
 * object's own SHA: a git object can't change, so the same key always names the same bytes. It
 * holds only answers that arrived: an error, a timeout or a rate-limit answer is never kept, so it
 * is asked again or fails the read. A kept answer is checked again at each use, exactly as a
 * fetched one is (a blob's bytes against its SHA, a tree's shape), so the cache can't stand in for
 * a check. When it is full it keeps nothing more and every miss is fetched: it never evicts, and
 * it lives only as long as the verification that made it. An answer is kept as its JSON text and
 * charged that text's bytes, so `limits.bytes` bounds what the cache holds, not an estimate of
 * it; each use parses a fresh copy. `stats` counts `hits`, `misses`, answers `kept` or `refused`
 * for lack of room, and the `bytes` kept.
 */
export function objectCache({ repository, limits = CACHE_LIMITS } = {}) {
  if (
    typeof repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error("an object cache needs the repository it reads");
  }
  const kept = new Map();
  let bytes = 0;
  const stats = { hits: 0, misses: 0, kept: 0, refused: 0, bytes: 0 };
  return {
    stats,
    /** The answer for `kind` (`tree`, `treeAt`, `blob`) of object `sha` in `owner`: kept, or `fetch()`ed. */
    async read(owner, kind, sha, fetch) {
      if (owner !== repository) {
        throw new Error("refusing an object of another repository from this verification's cache");
      }
      if (!KINDS.has(kind) || !OBJECT.test(sha ?? "")) {
        throw new Error("refusing an unexpected object for the cache");
      }
      const key = `${kind}\0${sha}`;
      if (kept.has(key)) {
        stats.hits += 1;
        return JSON.parse(kept.get(key));
      }
      stats.misses += 1;
      const answer = await fetch();
      const text = JSON.stringify(answer) ?? "null";
      const size = Buffer.byteLength(text);
      if (kept.size < limits.entries && bytes + size <= limits.bytes) {
        kept.set(key, text);
        bytes += size;
        stats.kept += 1;
        stats.bytes = bytes;
      } else {
        stats.refused += 1;
      }
      return answer;
    },
  };
}

/**
 * One reconstruction's shared bounds: its request budget (`requests`, at most `limits.requests`)
 * and its time (`limits.ms`, measured with `performance.now()`, a monotonic clock). When the time
 * is up, `signal` aborts, which cancels the request in flight, its retry pause included; `fetch`
 * also stops waiting for a request that ignores it. `close()` ends the session: it clears the
 * timer and cancels anything still outstanding. `stats`: `requests` sent, `retries` among them.
 */
export function graphSession({
  limits = GRAPH_LIMITS,
  requests = limits.requests,
  now = () => performance.now(),
} = {}) {
  const ms = Number.isSafeInteger(limits.ms) && limits.ms > 0 ? limits.ms : GRAPH_LIMITS.ms;
  const allowed = Number.isSafeInteger(requests) && requests >= 0 ? Math.min(requests, limits.requests) : 0;
  const controller = new AbortController();
  const started = now();
  const late = () => new Error(`reading it took more than ${ms} ms`);
  // The timer keeps the process alive until it fires or `close()` clears it, so a request that
  // holds nothing open, and never answers, still ends in that failure rather than in a process
  // that exits with the read pending.
  const timer = setTimeout(() => controller.abort(late()), ms);
  const stats = { requests: 0, retries: 0 };
  const take = () => {
    if (stats.requests >= allowed) {
      throw new Error(`reading it would take more than ${allowed} API requests`);
    }
    stats.requests += 1;
  };
  const check = () => {
    if (!controller.signal.aborted && now() - started >= ms) {
      controller.abort(late());
    }
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error ? controller.signal.reason : late();
    }
  };
  return {
    signal: controller.signal,
    stats,
    requests: allowed,
    elapsed: () => now() - started,
    check,
    /**
     * One request: `call({ signal, onRetry })` within the budget and the time left. Its answer
     * counts only if it arrives in time: the deadline is checked again once it has.
     */
    async fetch(call) {
      check();
      take();
      let stop;
      const aborted = new Promise((_, reject) => {
        stop = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort", stop, { once: true });
      });
      const pending = Promise.resolve().then(() =>
        call({
          signal: controller.signal,
          onRetry: () => {
            check();
            take();
            stats.retries += 1;
          },
        })
      );
      pending.catch(() => {});
      try {
        const answer = await Promise.race([pending, aborted]);
        check();
        return answer;
      } finally {
        controller.signal.removeEventListener("abort", stop);
      }
    },
    close() {
      clearTimeout(timer);
      if (!controller.signal.aborted) {
        controller.abort(new Error("the reconstruction ended"));
      }
    },
  };
}

/** Thrown by the reader for what hasn't been fetched yet. Never leaves this module. */
class Pending extends Error {}

/** A tree entry as the reader takes it, from one the API returned, or throws. */
function entryOf(raw, name) {
  const mode = typeof raw?.mode === "string" ? raw.mode : "";
  if (!Object.hasOwn(MODES, mode) || raw.type !== MODES[mode] || !OBJECT.test(raw.sha ?? "")) {
    throw new Error("the API returned a tree entry of an unexpected shape");
  }
  if (typeof name !== "string" || name === "" || name === "." || name === ".." || /[/\0]/.test(name)) {
    throw new Error("the API returned a tree entry with an unexpected name");
  }
  const entry = { name, type: raw.type, mode, sha: raw.sha };
  if (raw.type === "blob") {
    if (!Number.isSafeInteger(raw.size) || raw.size < 0) {
      throw new Error("the API returned a blob entry without its size");
    }
    entry.size = raw.size;
  }
  return entry;
}

/** git's id of a blob holding `bytes`: SHA-1, or SHA-256 in a repository that uses it. */
function blobId(bytes, length) {
  const hash = createHash(length === 64 ? "sha256" : "sha1");
  hash.update(`blob ${bytes.length}\0`);
  hash.update(bytes);
  return hash.digest("hex");
}

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);

/**
 * The component graph `selection` (the normalized `components` config) reads at commit `sha`, as
 * `readComponents` returns it (`{ components, unknown }`), with `stats` (`{ requests, retries,
 * cached, passes, bytes, largest, ms }`: `requests` sent to the API, retries included, answers
 * taken from the `cache`, `largest` the size of the largest file read). `api` is `verifierApi`
 * (src/github.mjs): `tree`, `treeAt` and `blob`. `maxBytes` is the largest file the reader reads
 * (`treeReader`). `cache` (`objectCache`, for `repository`) and `session` (`graphSession`) are
 * shared by the commits of one verification; without a session the commit gets its own, of
 * `limits`. Throws when the graph can't be read completely within them, its time included.
 */
export async function componentsAtCommit(
  api,
  sha,
  selection,
  limits = GRAPH_LIMITS,
  { maxBytes, cache = null, repository = "", session = null } = {}
) {
  if (!OBJECT.test(sha ?? "")) {
    throw new Error("refusing a commit that isn't a full SHA");
  }
  const own = session ? null : graphSession({ limits });
  try {
    return await readCommit(api, sha, selection, limits, { maxBytes, cache, repository, session: session ?? own });
  } finally {
    own?.close();
  }
}

async function readCommit(api, sha, selection, limits, { maxBytes, cache, repository, session }) {
  const stats = { requests: 0, retries: 0, cached: 0, passes: 0, bytes: 0, largest: 0, ms: 0 };
  const startedAt = session.elapsed();
  const sent = session.stats.requests;
  const retried = session.stats.retries;
  let entries = 0;
  const fetchOne = (call) => session.fetch(call);
  const counted = () => {
    stats.requests = session.stats.requests - sent;
    stats.retries = session.stats.retries - retried;
    stats.ms = Math.round(session.elapsed() - startedAt);
  };
  const ask = async (kind, object, call) => {
    if (!cache) {
      return fetchOne(call);
    }
    const before = cache.stats.hits;
    const answer = await cache.read(repository, kind, object, () => fetchOne(call));
    stats.cached += cache.stats.hits - before;
    return answer;
  };
  const dirs = new Map();
  const blobs = new Map();
  const add = (dir, list) => {
    entries += list.length;
    if (entries > limits.entries) {
      throw new Error(`it has more than ${limits.entries} tree entries`);
    }
    if (new Set(list.map((entry) => entry.name)).size !== list.length) {
      throw new Error("the API listed a name twice in one tree");
    }
    dirs.set(dir, list);
  };
  const flat = (answer, expected) => {
    if (answer?.truncated !== false || !Array.isArray(answer?.tree) || (expected && answer.sha !== expected)) {
      throw new Error("the API didn't return a complete tree");
    }
    return answer.tree.map((raw) => entryOf(raw, raw?.path));
  };

  // The commit's root tree, named by its own SHA: a truncated listing is read again by that SHA,
  // and the answer must name the same tree, as each subtree's does.
  const top = await ask("tree", sha, (options) => api.tree(sha, options));
  if (!OBJECT.test(top?.sha ?? "")) {
    throw new Error("the API didn't name the commit's tree");
  }
  if (top.truncated === false && Array.isArray(top.tree)) {
    // The whole tree at once: each entry under its directory, every directory listed (an empty
    // one too), and nothing under a directory the tree doesn't have.
    const byDir = new Map([["", []]]);
    const listed = top.tree.map((raw) => {
      const path = typeof raw?.path === "string" ? raw.path : "";
      // Repository-relative segments only, checked before the path is split: "/go.work" would
      // otherwise split into the root and a valid name.
      if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
        throw new Error("the API returned a tree entry with an unexpected path");
      }
      return { path, entry: entryOf(raw, nameOf(path)) };
    });
    for (const { path, entry } of listed) {
      if (entry.type === "tree") {
        byDir.set(path, []);
      }
    }
    for (const { path, entry } of listed) {
      const list = byDir.get(parentOf(path));
      if (!list) {
        throw new Error("the API listed a path below a directory its tree doesn't have");
      }
      list.push(entry);
    }
    for (const [dir, list] of byDir) {
      add(dir, list);
    }
  } else if (top.truncated === true) {
    // GitHub truncates a large recursive listing: read the trees one at a time, as needed.
    add("", flat(await ask("treeAt", top.sha, (options) => api.treeAt(top.sha, options)), top.sha));
  } else {
    throw new Error("the API didn't return the commit's tree");
  }

  const loadDir = async (dir) => {
    const entry = dirs.get(parentOf(dir))?.find((item) => item.name === nameOf(dir) && item.type === "tree");
    if (!entry) {
      throw new Error("a directory was asked for before its parent listed it");
    }
    add(dir, flat(await ask("treeAt", entry.sha, (options) => api.treeAt(entry.sha, options)), entry.sha));
  };
  const loadBlob = async (path, entry) => {
    // The tree gives each blob's size: one that can't fit what is left of the budget isn't fetched.
    if (stats.bytes + entry.size > limits.bytes) {
      throw new Error(`it has more than ${limits.bytes} bytes of manifests`);
    }
    const answer = await ask("blob", entry.sha, (options) => api.blob(entry.sha, options));
    const content = typeof answer?.content === "string" ? answer.content.replace(/\n/g, "") : null;
    if (
      answer?.encoding !== "base64" ||
      content === null ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(content) ||
      answer.sha !== entry.sha ||
      answer.size !== entry.size
    ) {
      throw new Error("the API returned a blob of an unexpected shape");
    }
    const bytes = Buffer.from(content, "base64");
    if (bytes.length !== entry.size || blobId(bytes, entry.sha.length) !== entry.sha) {
      throw new Error("a blob's bytes don't match its SHA");
    }
    stats.bytes += bytes.length;
    stats.largest = Math.max(stats.largest, bytes.length);
    blobs.set(path, bytes.toString("utf8"));
  };

  while (stats.passes < limits.passes) {
    stats.passes += 1;
    const wantDirs = new Set();
    const wantBlobs = new Map();
    const reader = treeReader(
      {
        entries(dir) {
          if (dirs.has(dir)) {
            return dirs.get(dir);
          }
          wantDirs.add(dir);
          throw new Pending(`${dir} isn't fetched yet`);
        },
        text(path, entry) {
          if (blobs.has(path)) {
            return blobs.get(path);
          }
          wantBlobs.set(path, entry);
          throw new Pending(`${path} isn't fetched yet`);
        },
      },
      { maxBytes }
    );
    let graph = null;
    let failure = null;
    try {
      graph = readComponents(reader, selection);
    } catch (error) {
      failure = error;
    }
    if (wantDirs.size === 0 && wantBlobs.size === 0) {
      if (failure) {
        throw failure;
      }
      // The adapters' last pass is local work the timer can't interrupt: a graph it finished
      // after the deadline doesn't count either.
      session.check();
      counted();
      return { ...graph, stats };
    }
    for (const dir of [...wantDirs].sort()) {
      await loadDir(dir);
    }
    for (const [path, entry] of wantBlobs) {
      await loadBlob(path, entry);
    }
  }
  throw new Error(`the adapters needed more than ${limits.passes} passes`);
}

/**
 * The pull request's component graph, as the planner merges it: the base tip's and the head's
 * (`mergeComponentGraphs`), each read with `componentsAtCommit`, through one `objectCache` when
 * `repository` names the repository both are read in, so an object they share is fetched once,
 * and within one `graphSession`: one budget of `requests` (at most `limits.requests`) and one
 * deadline for both. Returns `{ graph, stats }` (`stats`: `requests`, `retries`, `cached`,
 * `bytes`, `ms`), or throws when either can't be read completely within them, the merge included.
 * `now` is the session's monotonic clock, for tests.
 */
export async function componentGraphs(
  api,
  {
    baseSha,
    headSha,
    selection,
    limits = GRAPH_LIMITS,
    requests = limits.requests,
    repository = "",
    cacheLimits = CACHE_LIMITS,
    now,
  }
) {
  const cache = repository ? objectCache({ repository, limits: cacheLimits }) : null;
  const session = graphSession({ limits, requests, ...(now ? { now } : {}) });
  const options = { cache, repository, session };
  try {
    // The planner reads the base with `commitReader` and the head from its commit (the plan
    // action) or the checkout (the CLI), each with its own limit on a file. The base's graph serves for the same commit as the head only when
    // it read no file larger than the head's limit.
    const base = await componentsAtCommit(api, baseSha, selection, limits, { ...options, maxBytes: GIT_READ_BYTES });
    const head =
      headSha === baseSha && base.stats.largest <= MAX_MANIFEST_BYTES
        ? base
        : await componentsAtCommit(api, headSha, selection, limits, { ...options, maxBytes: MAX_MANIFEST_BYTES });
    // Merging is local work too: the deadline is checked once it is done.
    const graph = mergeComponentGraphs(base, head);
    session.check();
    const stats = {
      requests: session.stats.requests,
      retries: session.stats.retries,
      cached: base.stats.cached + (head === base ? 0 : head.stats.cached),
      bytes: base.stats.bytes + (head === base ? 0 : head.stats.bytes),
      ms: Math.round(session.elapsed()),
    };
    return { graph, stats };
  } finally {
    session.close();
  }
}
