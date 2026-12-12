/**
 * The GitHub reads R15's historical audit and revalidation make (`agent check` steps 1, 5, 6 and
 * 8; "Revalidation before every mutation"; the acknowledgement): the repository's activity, a
 * branch's pull requests, a pull request's timeline, reviews and commits, a reviewer's
 * permission, commit containment and the head ref. Each read is bound to the repository it was
 * asked about (its numeric id), and each answer is evidence with a status: `complete` only when
 * every page was read to its end (`listAll`) and every entry was well formed. Anything else is
 * `unknown`, with a reason, and an incomplete listing is never an empty one.
 *
 * This module reads and normalizes; it decides nothing. The replay (src/agent/replay.mjs) is
 * pure and takes these answers as input, so the audit and revalidation share one decision path.
 *
 * Every request goes through src/github.mjs, read-only (`apiPage`, `api`).
 */

import { api, apiPage, encodeQueryValue, isPlainBranch, listAll } from "../github.mjs";

/** The activity types GitHub documents for `GET /repos/{owner}/{repo}/activity`. */
export const ACTIVITY_TYPES = Object.freeze([
  "push",
  "force_push",
  "branch_creation",
  "branch_deletion",
  "pr_merge",
  "merge_queue_merge",
]);

/** Timeline events the replay reads: the draft, open and head transitions, and reviews. */
export const TIMELINE_EVENTS = Object.freeze([
  "ready_for_review",
  "convert_to_draft",
  "closed",
  "reopened",
  "merged",
  "reviewed",
  "committed",
  "head_ref_force_pushed",
  "head_ref_deleted",
  "head_ref_restored",
  "base_ref_changed",
  // GitHub's own retarget of a stacked pull request when its base branch is deleted: a base change
  // the replay must see, whether or not a `base_ref_changed` comes with it (#125 review).
  "automatic_base_change_succeeded",
  "review_dismissed",
  // Enabling auto-merge and adding to a merge queue are pr.merge, hard-denied: their actors are read
  // so `agent check` can judge them (#126 review).
  "auto_merge_enabled",
  "added_to_merge_queue",
]);

/**
 * Timeline events GitHub documents that change none of the state the replay reconstructs. An
 * event in neither list is unrecognized: the timeline still reads, and the replay treats it as
 * `unknown` wherever the draft or open state matters, since a new event could be a transition.
 */
export const TIMELINE_IGNORED = Object.freeze([
  "added_to_project",
  "added_to_project_v2",
  "assigned",
  "auto_merge_disabled",
  "auto_rebase_enabled",
  "auto_squash_enabled",
  "automatic_base_change_failed",
  "base_ref_deleted",
  "base_ref_force_pushed",
  "comment_deleted",
  "commented",
  "connected",
  "converted_from_draft",
  "converted_note_to_issue",
  "converted_to_discussion",
  "cross-referenced",
  "demilestoned",
  "deployed",
  "deployment_environment_changed",
  "disconnected",
  "issue_type_added",
  "issue_type_changed",
  "issue_type_removed",
  "labeled",
  "locked",
  "marked_as_duplicate",
  "mentioned",
  "milestoned",
  "moved_columns_in_project",
  "parent_issue_added",
  "parent_issue_removed",
  "pinned",
  "project_v2_item_status_changed",
  "referenced",
  "removed_from_merge_queue",
  "removed_from_project",
  "removed_from_project_v2",
  "renamed",
  "review_request_removed",
  "review_requested",
  "sub_issue_added",
  "sub_issue_removed",
  "subscribed",
  "transferred",
  "unassigned",
  "unlabeled",
  "unlocked",
  "unmarked_as_duplicate",
  "unpinned",
  "unsubscribed",
  "user_blocked",
]);

/** GitHub lists at most 250 commits of a pull request: a listing that long may be cut off. */
export const PULL_COMMITS_CAP = 250;

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO = /^0+$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const EVENT_NAME = /^[a-z_-]{1,64}$/;
const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
const segments = (name) => name.split("/").map(encodeURIComponent).join("/");
const failure = (error) => `a read failed${Number.isSafeInteger(error?.status) ? ` (HTTP ${error.status})` : ""}`;

/**
 * Milliseconds since the epoch for a timestamp in GitHub's form (`2026-12-11T03:24:36Z`, with an
 * optional fraction), or null. A date that doesn't round-trip (`2026-02-30`) is refused.
 */
export function timeOf(text) {
  if (typeof text !== "string" || !TIME.test(text)) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  const back = new Date(ms).toISOString();
  return back.slice(0, 19) === text.slice(0, 19) ? ms : null;
}

/** An account as GitHub gave it: `{ id, type, login }`, or `{ unknown }`. */
function accountOf(user) {
  if (user === null || user === undefined) return { unknown: "no account" };
  if (!positiveId(user.id) || typeof user.type !== "string") return { unknown: "an account without an id or type" };
  return { id: user.id, type: user.type, login: typeof user.login === "string" ? user.login : null };
}

const binding = (repository) => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository?.name ?? "") || !positiveId(repository?.id)) {
    throw new Error("a read needs the repository's name and numeric id");
  }
  return { name: repository.name, id: repository.id };
};

const incomplete = (listing) =>
  `the listing wasn't read to its end (${listing.reason}${listing.status ? `, HTTP ${listing.status}` : ""})`;

/**
 * One activity entry, normalized: `{ id, type, before, after, ref, time, actor }`, where `type` is
 * `unrecognized` for a type GitHub doesn't document, or null when the entry is malformed.
 */
export function activityEntry(raw) {
  if (raw === null || typeof raw !== "object") return null;
  const time = timeOf(raw.timestamp);
  if (
    !positiveId(raw.id) ||
    time === null ||
    !COMMIT.test(raw.before ?? "") ||
    !COMMIT.test(raw.after ?? "") ||
    typeof raw.ref !== "string" ||
    !raw.ref.startsWith("refs/") ||
    typeof raw.activity_type !== "string"
  ) {
    return null;
  }
  return {
    id: raw.id,
    type: ACTIVITY_TYPES.includes(raw.activity_type) ? raw.activity_type : "unrecognized",
    before: ZERO.test(raw.before) ? null : raw.before,
    after: ZERO.test(raw.after) ? null : raw.after,
    ref: raw.ref,
    time,
    actor: accountOf(raw.actor),
  };
}

/** One timeline event, normalized, or null when a relevant one is malformed. */
export function timelineEvent(raw) {
  const name = typeof raw?.event === "string" ? raw.event : null;
  if (name === null) return null;
  if (TIMELINE_IGNORED.includes(name)) return { type: "ignored" };
  if (!TIMELINE_EVENTS.includes(name)) {
    return { type: "unrecognized", name: EVENT_NAME.test(name) ? name : "unrecognized" };
  }
  if (name === "committed") {
    return COMMIT.test(raw.sha ?? "") ? { type: name, commit: raw.sha } : null;
  }
  if (name === "reviewed") {
    const time = timeOf(raw.submitted_at);
    const user = accountOf(raw.user);
    // A pending review has no submission time: it is no event yet.
    if (raw.state === "pending") return { type: "ignored" };
    if (!positiveId(raw.id) || time === null || user.unknown || !COMMIT.test(raw.commit_id ?? "")) return null;
    return { type: name, id: raw.id, time, actor: user, commit: raw.commit_id, state: String(raw.state ?? "") };
  }
  const time = timeOf(raw.created_at);
  const actor = accountOf(raw.actor);
  if (!positiveId(raw.id) || time === null || actor.unknown) return null;
  const commit = COMMIT.test(raw.commit_id ?? "") ? raw.commit_id : null;
  return { type: name, id: raw.id, time, actor, commit };
}

/** A pull request from the pulls API, normalized, or null when malformed. */
export function pullOf(raw, repositoryId) {
  const created = timeOf(raw?.created_at);
  const closed = raw?.closed_at === null ? null : timeOf(raw?.closed_at);
  const merged = raw?.merged_at === null || raw?.merged_at === undefined ? null : timeOf(raw.merged_at);
  if (
    !positiveId(raw?.number) ||
    !["open", "closed"].includes(raw.state) ||
    typeof raw.draft !== "boolean" ||
    created === null ||
    (raw.closed_at !== null && closed === null) ||
    (raw.merged_at !== null && raw.merged_at !== undefined && merged === null) ||
    typeof raw.head?.ref !== "string" ||
    !COMMIT.test(raw.head?.sha ?? "") ||
    typeof raw.base?.ref !== "string" ||
    !COMMIT.test(raw.base?.sha ?? "")
  ) {
    return null;
  }
  return {
    number: raw.number,
    state: raw.state,
    draft: raw.draft,
    author: accountOf(raw.user),
    createdAt: created,
    closedAt: closed,
    mergedAt: merged,
    head: { ref: raw.head.ref, sha: raw.head.sha, repositoryId: raw.head.repo?.id ?? null },
    base: { ref: raw.base.ref, sha: raw.base.sha, repositoryId: raw.base.repo?.id ?? null },
    body: typeof raw.body === "string" ? raw.body : raw.body === null ? "" : null,
    // A label without a name is a label that wasn't read: the list is unknown (null), never shorter.
    labels:
      Array.isArray(raw.labels) && raw.labels.every((label) => typeof label?.name === "string")
        ? raw.labels.map((label) => label.name)
        : null,
    sameRepository: raw.head.repo?.id === repositoryId && raw.base.repo?.id === repositoryId,
  };
}

/**
 * The reads, through the API with `token`. `get` and `page` are `api` and `apiPage`, for tests.
 * Each returns an answer with a status and never throws for a failed read, except where noted.
 */
export function apiActivityReader({ token, get = api, page = apiPage } = {}) {
  const list = (path, repository, options = {}) =>
    listAll(path, { token, get: page, repositoryId: repository.id, ...options });
  // A listing by name is bound to the numeric id only once the name is read to be that id: a
  // renamed or replaced repository would otherwise answer for it. One read per repository and
  // reader; null when it is, else the reason (#124 review).
  const confirmations = new Map();
  const confirm = (repo) => {
    const key = `${repo.id}:${repo.name.toLowerCase()}`;
    if (!confirmations.has(key)) {
      confirmations.set(
        key,
        get(`/repos/${segments(repo.name)}`, token).then(
          (body) => (body?.id === repo.id ? null : "the repository's id isn't the one the evidence is bound to"),
          (error) => {
            // A failed read isn't an answer: a later read asks again (a concurrent one shares it).
            confirmations.delete(key);
            return `the repository wasn't read (${failure(error)})`;
          }
        )
      );
    }
    return confirmations.get(key);
  };

  return {
    /**
     * `GET /repos/{owner}/{repo}`: the repository's id, and whether its fork network is only
     * itself (`fork: false`, `forks_count: 0`), which a head listing by name needs to be complete.
     */
    async repository(repository) {
      const repo = binding(repository);
      try {
        const body = await get(`/repos/${segments(repo.name)}`, token);
        if (body?.id !== repo.id) {
          return { status: "unknown", reason: "the repository's id isn't the one the evidence is bound to" };
        }
        if (typeof body.fork !== "boolean" || !Number.isSafeInteger(body.forks_count)) {
          return { status: "unknown", reason: "the repository's fork network wasn't readable" };
        }
        return {
          status: "complete",
          defaultBranch: typeof body.default_branch === "string" ? body.default_branch : null,
          forkNetwork: body.fork === false && body.forks_count === 0 ? "alone" : "shared",
        };
      } catch (error) {
        return { status: "unknown", reason: failure(error) };
      }
    },

    /**
     * The repository's activity, newest first, every page: filtered to `ref` (a full ref name)
     * when given, unfiltered otherwise. Entries must be well formed, unique, on `ref` when
     * filtered, and newest first by time; equal times keep GitHub's order but are flagged, since
     * the listing's order within a second isn't documented.
     */
    async activity(repository, { ref = null } = {}) {
      const repo = binding(repository);
      if (ref !== null && !(typeof ref === "string" && ref.startsWith("refs/heads/") && isPlainBranch(ref.slice(11)))) {
        throw new Error("refusing a ref that isn't a plain branch ref");
      }
      const query = ref === null ? "" : `?ref=${encodeQueryValue(ref)}`;
      const answer = { repository: repo, ref, entries: [], unrecognized: 0, ties: 0 };
      const mismatch = await confirm(repo);
      if (mismatch) return { ...answer, status: "unknown", reason: mismatch };
      const listing = await list(`/repos/${segments(repo.name)}/activity${query}`, repo);
      if (!listing.complete) return { ...answer, status: "unknown", reason: incomplete(listing) };
      const seen = new Set();
      let previous = null;
      for (const raw of listing.items) {
        const entry = activityEntry(raw);
        if (entry === null) return { ...answer, status: "unknown", reason: "an activity entry is malformed" };
        if (seen.has(entry.id)) return { ...answer, status: "unknown", reason: "an activity entry is listed twice" };
        if (ref !== null && entry.ref !== ref) {
          return { ...answer, status: "unknown", reason: "the filtered listing holds another ref's entry" };
        }
        if (previous !== null && entry.time > previous.time) {
          return { ...answer, status: "unknown", reason: "the listing isn't newest first" };
        }
        if (previous !== null && entry.time === previous.time) answer.ties += 1;
        if (entry.type === "unrecognized") answer.unrecognized += 1;
        seen.add(entry.id);
        answer.entries.push(entry);
        previous = entry;
      }
      return { ...answer, status: "complete", reason: null };
    },

    /**
     * The pull requests whose head is `branch` of this repository, oldest first, every state:
     * `GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&state=all&sort=created&direction=asc`.
     * Oldest first, so a pull request opened while the pages are read lands after them rather
     * than shifting one. Complete only when the repository's fork network is itself alone: a
     * pull request in another repository of the network can have this branch as its head.
     */
    async pullsForHead(repository, branch) {
      const repo = binding(repository);
      if (!isPlainBranch(branch)) throw new Error("refusing a branch name that isn't plain");
      const owner = repo.name.split("/")[0];
      const network = await this.repository(repo);
      const answer = { repository: repo, branch, pulls: [] };
      if (network.status !== "complete") return { ...answer, status: "unknown", reason: network.reason };
      const listing = await list(
        `/repos/${segments(repo.name)}/pulls?head=${encodeQueryValue(`${owner}:${branch}`)}&state=all&sort=created&direction=asc`,
        repo
      );
      if (!listing.complete) return { ...answer, status: "unknown", reason: incomplete(listing) };
      const numbers = new Set();
      for (const raw of listing.items) {
        const pull = pullOf(raw, repo.id);
        if (pull === null) return { ...answer, status: "unknown", reason: "a pull request is malformed" };
        if (numbers.has(pull.number)) return { ...answer, status: "unknown", reason: "a pull request is listed twice" };
        if (pull.head.ref !== branch || !pull.sameRepository) {
          return {
            ...answer,
            status: "unknown",
            reason: "a listed pull request's head isn't this repository's branch",
          };
        }
        numbers.add(pull.number);
        answer.pulls.push(pull);
      }
      if (network.forkNetwork !== "alone") {
        return {
          ...answer,
          status: "unknown",
          reason: "the repository has forks, whose pull requests aren't all listed",
        };
      }
      return { ...answer, status: "complete", reason: null };
    },

    /** `GET /repos/{owner}/{repo}/pulls/{number}`, normalized, with the App it was opened through. */
    async pullRequest(repository, number) {
      const repo = binding(repository);
      if (!positiveId(number)) throw new Error("refusing a pull request number that isn't positive");
      try {
        const [read, issueRead] = await Promise.allSettled([
          get(`/repos/${segments(repo.name)}/pulls/${number}`, token),
          get(`/repos/${segments(repo.name)}/issues/${number}`, token),
        ]);
        if (read.status === "rejected") throw read.reason;
        const pull = pullOf(read.value, repo.id);
        if (pull === null || pull.number !== number) {
          return { status: "unknown", reason: "the pull request is malformed" };
        }
        // The App comes from the issue: when that read fails, the pull request's validated detail
        // is still evidence (its declarations and draft state), kept as `detail` beside the unknown
        // answer so a caller can hold it to the listings (#126 review).
        if (issueRead.status === "rejected") {
          return { status: "unknown", reason: failure(issueRead.reason), detail: pull };
        }
        const issue = issueRead.value;
        if (issue?.number !== number) {
          return { status: "unknown", reason: "the pull request is malformed", detail: pull };
        }
        const app = issue.performed_via_github_app;
        return {
          status: "complete",
          pull: {
            ...pull,
            app:
              app === null || app === undefined
                ? null
                : positiveId(app.id)
                  ? { appId: app.id }
                  : { unknown: "no App id" },
          },
        };
      } catch (error) {
        return { status: "unknown", reason: failure(error) };
      }
    },

    /**
     * The pull request's timeline, oldest first, every page. Relevant events must be well formed;
     * events GitHub documents that change nothing the replay reads are dropped; others are kept
     * as `unrecognized`, with a count.
     */
    async timeline(repository, number) {
      const repo = binding(repository);
      if (!positiveId(number)) throw new Error("refusing a pull request number that isn't positive");
      const answer = { repository: repo, number, events: [], unrecognized: [] };
      const mismatch = await confirm(repo);
      if (mismatch) return { ...answer, status: "unknown", reason: mismatch };
      const listing = await list(`/repos/${segments(repo.name)}/issues/${number}/timeline`, repo);
      // The pages read before a later one failed are still validated and kept, and so is every
      // valid event after a malformed or repeated one: an agent's approval among them is judged.
      // The first such problem leaves the timeline unknown, so nothing is replayed from it (#126
      // review).
      const ids = new Set();
      let problem = null;
      for (const raw of listing.items) {
        const event = timelineEvent(raw);
        if (event === null) {
          problem ??= "a timeline event is malformed";
          continue;
        }
        if (event.type === "ignored") continue;
        if (event.type === "unrecognized") {
          answer.unrecognized.push(event.name);
          continue;
        }
        // A committed event has no id: its commit is its key (#124 review).
        const id = event.type === "committed" ? event.commit : event.id;
        if (id !== undefined) {
          const key = `${event.type}:${id}`;
          if (ids.has(key)) {
            problem ??= "a timeline event is listed twice";
            continue;
          }
          ids.add(key);
        }
        answer.events.push(event);
      }
      answer.unrecognized = [...new Set(answer.unrecognized)].sort();
      if (problem !== null) return { ...answer, status: "unknown", reason: problem };
      if (!listing.complete) return { ...answer, status: "unknown", reason: incomplete(listing) };
      return { ...answer, status: "complete", reason: null };
    },

    /** The pull request's submitted reviews, every page: `{ id, actor, commit, state, time }`. */
    async reviews(repository, number) {
      const repo = binding(repository);
      if (!positiveId(number)) throw new Error("refusing a pull request number that isn't positive");
      const answer = { repository: repo, number, reviews: [] };
      const mismatch = await confirm(repo);
      if (mismatch) return { ...answer, status: "unknown", reason: mismatch };
      const listing = await list(`/repos/${segments(repo.name)}/pulls/${number}/reviews`, repo);
      if (!listing.complete) return { ...answer, status: "unknown", reason: incomplete(listing) };
      const ids = new Set();
      for (const raw of listing.items) {
        if (raw?.state === "PENDING") continue;
        const time = timeOf(raw?.submitted_at);
        const actor = accountOf(raw?.user);
        if (!positiveId(raw?.id) || time === null || actor.unknown || !COMMIT.test(raw?.commit_id ?? "")) {
          return { ...answer, status: "unknown", reason: "a review is malformed" };
        }
        if (ids.has(raw.id)) return { ...answer, status: "unknown", reason: "a review is listed twice" };
        ids.add(raw.id);
        answer.reviews.push({ id: raw.id, actor, commit: raw.commit_id, state: String(raw.state), time });
      }
      return { ...answer, status: "complete", reason: null };
    },

    /**
     * The pull request's commits, with each one's linked accounts and message. GitHub lists at
     * most 250, so a listing of 250 or more is `unknown`.
     */
    async pullCommits(repository, number) {
      const repo = binding(repository);
      if (!positiveId(number)) throw new Error("refusing a pull request number that isn't positive");
      const answer = { repository: repo, number, commits: [] };
      const mismatch = await confirm(repo);
      if (mismatch) return { ...answer, status: "unknown", reason: mismatch };
      const listing = await list(`/repos/${segments(repo.name)}/pulls/${number}/commits`, repo);
      if (!listing.complete) return { ...answer, status: "unknown", reason: incomplete(listing) };
      if (listing.items.length >= PULL_COMMITS_CAP) {
        return {
          ...answer,
          status: "unknown",
          reason: `GitHub lists at most ${PULL_COMMITS_CAP} commits of a pull request`,
        };
      }
      const shas = new Set();
      for (const raw of listing.items) {
        if (!COMMIT.test(raw?.sha ?? "") || typeof raw?.commit?.message !== "string") {
          return { ...answer, status: "unknown", reason: "a commit is malformed" };
        }
        if (shas.has(raw.sha)) return { ...answer, status: "unknown", reason: "a commit is listed twice" };
        shas.add(raw.sha);
        answer.commits.push({
          sha: raw.sha,
          message: raw.commit.message,
          author: raw.author ? accountOf(raw.author) : { unknown: "not linked to an account" },
          committer: raw.committer ? accountOf(raw.committer) : { unknown: "not linked to an account" },
        });
      }
      return { ...answer, status: "complete", reason: null };
    },

    /**
     * Whether `reviewer` (an account read from a review) has write access now:
     * `GET /repos/{owner}/{repo}/collaborators/{login}/permission`, bound to the account's id, so
     * a renamed or reused login can't stand in for it. `true`, `false` or `"unknown"`.
     */
    async writeAccess(repository, reviewer) {
      const repo = binding(repository);
      if (!positiveId(reviewer?.id) || !LOGIN.test(reviewer?.login ?? "")) return "unknown";
      try {
        const body = await get(
          `/repos/${segments(repo.name)}/collaborators/${encodeURIComponent(reviewer.login)}/permission`,
          token
        );
        if (body?.user?.id !== reviewer.id) return "unknown";
        // The base permission decides write access first: a custom role keeps its base level
        // (#124 review). A custom role on a read base stays unknown.
        const base = body?.permission;
        const role = body?.role_name ?? null;
        if (["admin", "write"].includes(base) || ["admin", "maintain", "write"].includes(role)) return true;
        if (["read", "none"].includes(base) && (role === null || ["read", "triage", "none"].includes(role)))
          return false;
        return "unknown";
      } catch {
        // GitHub answers 404 for a repository the token can't see as for a missing account:
        // it establishes nothing, so it is unknown, never "no access" (#124 review).
        return "unknown";
      }
    },

    /**
     * Whether commit `sha` is in the history of commit `tip`: the compare is `ahead` or
     * `identical` from `sha` itself. `true`, `false` or `"unknown"`.
     */
    async contains(repository, sha, tip) {
      const repo = binding(repository);
      if (!COMMIT.test(sha ?? "") || !COMMIT.test(tip ?? "")) return "unknown";
      try {
        const body = await get(`/repos/${segments(repo.name)}/compare/${sha}...${tip}?per_page=1`, token);
        if (!["ahead", "identical", "behind", "diverged"].includes(body?.status)) return "unknown";
        return (body.status === "ahead" || body.status === "identical") && body.merge_base_commit?.sha === sha;
      } catch {
        // A 404 can mean a commit the repository lacks or a repository the token can't see: a
        // failed read stays unknown (#124 review; the design's rule for failed reads).
        return "unknown";
      }
    },

    /**
     * The merge base of two commits: `GET /repos/{owner}/{repo}/compare/{a}...{b}`'s
     * `merge_base_commit`. `{ sha }` or `{ unknown }`.
     */
    async mergeBase(repository, a, b) {
      const repo = binding(repository);
      if (!COMMIT.test(a ?? "") || !COMMIT.test(b ?? "")) return { unknown: "not two full commits" };
      try {
        const body = await get(`/repos/${segments(repo.name)}/compare/${a}...${b}?per_page=1`, token);
        const sha = body?.merge_base_commit?.sha;
        return COMMIT.test(sha ?? "") ? { sha } : { unknown: "the compare named no merge base" };
      } catch (error) {
        return { unknown: failure(error) };
      }
    },

    /**
     * The branch's current head: `GET /repos/{owner}/{repo}/git/ref/heads/{branch}`, a commit, or
     * `{ absent: true }` for a confirmed 404 (the repository itself read), or `{ unknown }`.
     */
    async head(repository, branch) {
      const repo = binding(repository);
      if (!isPlainBranch(branch)) throw new Error("refusing a branch name that isn't plain");
      try {
        const body = await get(`/repos/${segments(repo.name)}/git/ref/heads/${segments(branch)}`, token);
        if (
          body?.ref !== `refs/heads/${branch}` ||
          body?.object?.type !== "commit" ||
          !COMMIT.test(body.object.sha ?? "")
        ) {
          // A prefix match answers with a list, or another ref: no head for this name.
          return { unknown: "the ref isn't this branch's commit" };
        }
        return { sha: body.object.sha };
      } catch (error) {
        if (error?.status !== 404) return { unknown: failure(error) };
        const network = await this.repository(repo);
        return network.status === "complete" ? { absent: true } : { unknown: network.reason };
      }
    },
  };
}
