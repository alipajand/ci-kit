// R15 (#113, section 2): records, against the real API, how `GET /repos/{owner}/{repo}/activity`
// pages, ends, filters and ages out, and how the timeline and a branch's pull requests read, for
// the retention assumption A (docs/design/R15-agent-capability-engine.md, "The retention
// assumption"). Read-only, against this repository, with the caller's token. It records counts,
// orders, types, statuses and page shapes; no id, login, commit, branch name other than `main`,
// or absolute time: times are kept only as differences and ages in whole days.
//
//   GITHUB_TOKEN=$(env -u GH_TOKEN -u GITHUB_TOKEN gh auth token --hostname github.com) node scripts/activity-trial.mjs > "$(mktemp docs/evidence/activity-trial/results.XXXXXX)"
//
// then replace results.json only after a successful run (docs/evidence/activity-trial/README.md):
// redirecting straight into the record would empty it before a refused or failed run.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Whether a merged pull request's merge and its final close share a second, from its timeline
 * (oldest first). A merged pull request can't reopen, so the last `closed` event is the final
 * close: a close, a reopen and a merge compare the merge with the close that came with it, not the
 * earlier one (#125 review). Null when either is missing, when the timeline isn't `complete` (a
 * capped listing can keep an earlier close and the merge but not the final close), and when the
 * last close listed comes before the merge, which is then an earlier close (#126 review).
 */
export function mergedAndClosedSameSecond(events, { complete = true } = {}) {
  if (!complete) return null;
  const mergedAt = events.findIndex((event) => event.type === "merged");
  const closedAt = events.findLastIndex((event) => event.type === "closed");
  if (mergedAt === -1 || closedAt === -1 || closedAt < mergedAt) return null;
  return Math.floor(events[mergedAt].time / 1000) === Math.floor(events[closedAt].time / 1000);
}

/** The only API origin the trial reads: its record is of GitHub.com, and the token goes nowhere else. */
export const TRIAL_ORIGIN = "https://api.github.com";

/**
 * The environment's API origin, checked before the token is sent: unset, or GitHub.com's own,
 * else an error naming the variable (never its value's credentials) (#125 review).
 */
export function trialOrigin(env) {
  const configured = env.GITHUB_API_URL;
  if (configured === undefined || configured === "") return TRIAL_ORIGIN;
  let origin;
  try {
    origin = new URL(configured).origin;
  } catch {
    origin = null;
  }
  if (origin !== TRIAL_ORIGIN || new URL(configured).pathname.replace(/\/$/, "") !== "") {
    throw new Error(`the activity trial reads only ${TRIAL_ORIGIN}; unset GITHUB_API_URL to run it`);
  }
  return TRIAL_ORIGIN;
}

// Node runs the main module from its real path, so compare real paths: a run through a linked
// directory (macOS's /tmp, say) must still run the trial, never exit 0 having read nothing.
/**
 * The recorded cases whose read failed, by path: a listing `reason` of `read-failed`, as `listAll`
 * gives it or as the activity reader words it, or a single read's "a read failed (HTTP …)". A cap
 * or an anomaly is an observation the record keeps; a failed read isn't, so the trial stops before
 * printing a record that would replace a complete one (#125 review). `errors` holds the deliberate
 * error probes and isn't checked.
 */
export function failedReads(cases) {
  const failed = [];
  const walk = (value, path) => {
    if (Array.isArray(value)) return value.forEach((item, at) => walk(item, `${path}[${at}]`));
    if (value === null || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (path === "" && key === "errors") continue;
      const where = path ? `${path}.${key}` : key;
      if (key === "reason" && typeof item === "string" && /(^|\()(read-failed\b|a read failed\b)/.test(item))
        failed.push(path);
      else walk(item, where);
    }
  };
  walk(cases, "");
  return failed;
}

/**
 * The required requests that failed, from the trial's own request log: every read goes through
 * its `get` and `page`, so a failure there is seen whatever a case records of it (#125 review).
 * A 404 is an answer the readers interpret (an absent branch, no file), and a request made by the
 * deliberate error probes is expected to fail; anything else that isn't 200 is a failed read.
 */
export function failedRequests(requests, probes) {
  return requests
    .filter((request, at) => !probes.has(at) && request.status !== 200 && request.status !== 404)
    .map((request) => `${request.path} (${request.status ?? "no answer"})`);
}

const invoked = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
const root = new URL("..", import.meta.url).href.replace(/\/$/, "");
const { api, apiPage, listAll } = await import(`${root}/src/github.mjs`);
const { apiActivityReader, ACTIVITY_TYPES } = await import(`${root}/src/agent/activity.mjs`);
const { headCheck, openIntervals, draftHistory } = await import(`${root}/src/agent/replay.mjs`);

const token = process.env.GITHUB_TOKEN;
const name = "alipajand/ci-kit";
const requests = [];
// The indexes of the requests the deliberate error probes make (case 7).
const probes = new Set();
const scrub = (path) =>
  path
    .split("?")[0]
    .replace(/[0-9a-f]{40}/g, "<commit>")
    .replace(/\/(issues|pulls)\/\d+/, "/$1/<number>")
    .replace(/\/git\/ref\/heads\/.+$/, "/git/ref/heads/<branch>")
    .replace(/-does-not-exist-[0-9a-f]+/, "-does-not-exist");
const page = async (path, t) => {
  try {
    const answer = await apiPage(path, t);
    requests.push({
      path: scrub(path),
      status: 200,
      items: Array.isArray(answer.body) ? answer.body.length : null,
      next: answer.next !== null,
    });
    return answer;
  } catch (error) {
    requests.push({ path: scrub(path), status: error.status ?? null });
    throw error;
  }
};
const get = async (path, t) => {
  try {
    const body = await api(path, t);
    requests.push({ path: scrub(path), status: 200 });
    return body;
  } catch (error) {
    requests.push({ path: scrub(path), status: error.status ?? null });
    throw error;
  }
};
const reader = apiActivityReader({ token, get, page });
const DAY = 86400000;
const now = Date.now();
const days = (ms) => Math.floor(ms / DAY);

if (invoked) {
  // Pinned before the first request, so an inherited origin never receives the token.
  process.env.GITHUB_API_URL = trialOrigin(process.env);
  const repoBody = await get(`/repos/${name}`, token);
  const repository = { name, id: repoBody.id };
  const created = Date.parse(repoBody.created_at);

  const shape = (listing) => ({
    status: listing.status,
    reason: listing.reason,
    entries: listing.entries.length,
    unrecognized: listing.unrecognized,
    equalSecondNeighbours: listing.ties,
    types: Object.fromEntries(
      [...ACTIVITY_TYPES, "unrecognized"]
        .map((type) => [type, listing.entries.filter((entry) => entry.type === type).length])
        .filter(([, count]) => count > 0)
    ),
    newestAgeDays: listing.entries.length ? days(now - listing.entries[0].time) : null,
    oldestAgeDays: listing.entries.length ? days(now - listing.entries.at(-1).time) : null,
    oldestAfterRepositoryCreationDays: listing.entries.length ? days(listing.entries.at(-1).time - created) : null,
  });

  const cases = {};

  // 1. The unfiltered listing, to its end.
  const all = await reader.activity(repository);
  cases.unfiltered = { ...shape(all), refs: new Set(all.entries.map((entry) => entry.ref)).size };

  // 2. Filtered to main: every filtered entry is in the unfiltered listing, and within the
  // unfiltered listing's span the two agree exactly.
  const main = await reader.activity(repository, { ref: "refs/heads/main" });
  const ids = new Set(all.entries.map((entry) => entry.id));
  const unfilteredMain = all.entries.filter((entry) => entry.ref === "refs/heads/main").map((entry) => entry.id);
  cases.filteredMain = {
    ...shape(main),
    everyFilteredEntryInUnfiltered: main.entries.every((entry) => ids.has(entry.id)),
    sameEntriesAsUnfilteredForTheRef:
      JSON.stringify(main.entries.map((entry) => entry.id)) === JSON.stringify(unfilteredMain),
  };

  // 3. Filtered to a branch whose newest entry is a deletion (a merged pull request's head): its
  // entries, oldest first, and agreement with the unfiltered listing.
  const byRef = new Map();
  for (const entry of all.entries) {
    if (!byRef.has(entry.ref)) byRef.set(entry.ref, []);
    byRef.get(entry.ref).push(entry);
  }
  const deletedRefs = [...byRef.entries()].filter(
    ([ref, entries]) => ref !== "refs/heads/main" && entries[0].type === "branch_deletion"
  );
  cases.deletedBranches = { count: deletedRefs.length, sampled: [] };
  for (const [ref] of deletedRefs.slice(0, 5)) {
    const filtered = await reader.activity(repository, { ref });
    cases.deletedBranches.sampled.push({
      status: filtered.status,
      sequenceOldestFirst: [...filtered.entries].reverse().map((entry) => entry.type),
      sameEntriesAsUnfilteredForTheRef:
        JSON.stringify(filtered.entries.map((entry) => entry.id)) ===
        JSON.stringify(byRef.get(ref).map((entry) => entry.id)),
      oldestIsCreation: filtered.entries.at(-1)?.type === "branch_creation",
    });
  }

  // 4. A name never used: the listing is empty and complete. This can't show a name was never
  // used, only what an unused name answers.
  const never = await reader.activity(repository, { ref: `refs/heads/ci-kit-trial/never-used-${now.toString(16)}` });
  cases.neverUsedRef = { status: never.status, entries: never.entries.length };

  // 5. Paging with a small page: cursors, a terminal page without `next`, no repeated entries.
  const small = [];
  let next = `/repos/${name}/activity?ref=refs%2Fheads%2Fmain&per_page=2`;
  for (let n = 0; n < 4 && next; n++) {
    const answer = await page(next, token);
    small.push({
      items: answer.body.length,
      next: answer.next !== null,
      cursorKey: answer.next
        ? [...new URL(answer.next).searchParams.keys()].filter((k) => k !== "per_page" && k !== "ref")
        : [],
    });
    next = answer.next
      ? `/repos/${name}/activity?ref=refs%2Fheads%2Fmain&per_page=2&after=${encodeURIComponent(new URL(answer.next).searchParams.get("after"))}`
      : null;
  }
  cases.smallPages = small;

  // 6. listAll at full size over the unfiltered listing: pages and whether it ended.
  const listed = await listAll(`/repos/${name}/activity`, { token, get: page, repositoryId: repository.id });
  cases.listAllUnfiltered = {
    complete: listed.complete,
    pages: listed.pages,
    reason: listed.reason ?? null,
    items: listed.items.length,
  };

  // 7. Errors: an activity type GitHub doesn't know, and a repository that doesn't exist.
  const status = async (path) => {
    probes.add(requests.length);
    try {
      await get(path, token);
      return 200;
    } catch (error) {
      return error.status ?? null;
    }
  };
  cases.errors = {
    unknownActivityTypeFilter: await status(`/repos/${name}/activity?activity_type=teleport&per_page=1`),
    missingRepository: await status(`/repos/${name}-does-not-exist-${now.toString(16)}/activity?per_page=1`),
  };

  // 8. The head check on main: the newest entry of any type ends at the head.
  const head = await reader.head(repository, "main");
  cases.headCheckMain = { status: headCheck(main, head).status, reason: headCheck(main, head).reason ?? null };

  // 9. A merged pull request's timeline: its open intervals and draft history reconstruct, and
  // `merged` and `closed` share a second.
  const pulls = await listAll(`/repos/${name}/pulls?state=closed&sort=created&direction=desc`, {
    token,
    get: page,
    repositoryId: repository.id,
    maxPages: 1,
  });
  const merged = pulls.items.filter((item) => item.merged_at).slice(0, 5);
  cases.mergedTimelines = [];
  for (const raw of merged) {
    const pr = await reader.pullRequest(repository, raw.number);
    const timeline = await reader.timeline(repository, raw.number);
    const intervals = openIntervals(pr.pull, timeline);
    const draft = draftHistory(pr.pull, timeline);
    cases.mergedTimelines.push({
      timeline: timeline.status,
      unrecognized: timeline.unrecognized,
      intervals: intervals.status,
      intervalCount: intervals.intervals?.length ?? null,
      draftHistory: draft.status,
      opening: draft.opening ?? null,
      mergedAndClosedSameSecond: mergedAndClosedSameSecond(timeline.events, {
        complete: timeline.status === "complete",
      }),
    });
  }

  // 10. A merged pull request's head branch: its pull requests by head (state=all).
  const sampleHead = merged[0]?.head?.ref;
  if (sampleHead) {
    const forHead = await reader.pullsForHead(repository, sampleHead);
    cases.pullsForDeletedHead = { status: forHead.status, reason: forHead.reason, pulls: forHead.pulls.length };
  }

  // A read that failed is no observation: print nothing, so the staged rerun keeps the last record.
  const failed = [
    ...failedRequests(requests, probes),
    ...failedReads({ ...cases, pullsListing: { reason: pulls.reason ?? null } }),
  ];
  if (failed.length > 0) {
    console.error(`the activity trial stopped: a read failed (${failed.join(", ")})`);
    process.exit(1);
  }
  console.log(
    JSON.stringify(
      {
        recorded: new Date(now).toISOString().slice(0, 10),
        repository: name,
        repositoryAgeDays: days(now - created),
        tokenKind: "a user token (gh auth token --hostname github.com)",
        cases,
        requests,
      },
      null,
      2
    )
  );
}
