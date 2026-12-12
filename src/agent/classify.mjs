/**
 * Historical identity classification for `agent check` and revalidation (R15, "Identity and
 * attribution" and `agent check` step 1). Pure: no I/O, no clock. The command reads the identities
 * and the grants history first (src/agent/history.mjs) and hands them here.
 *
 * Each authenticated identity a pull request or a branch carries (the author, the App that opened
 * it, each commit's linked account, each push's actor) gets one role:
 *
 * - `current-agent`: exactly one entry of the current grants matches it fully. An App entry
 *   counts only once its mapping is confirmed through GitHub (`mappings`, `appMappingOf`).
 * - `former-agent`: no current entry names it, and some version of the grants file did. A revoked
 *   agent matches no grant, and is never a person's.
 * - `agent-unmatched`: it is agent-linked (a `Bot` account, an id an entry shares without a full
 *   match, an App entry whose mapping isn't confirmed, a conflicting mapping in the history), but
 *   no single entry matches it. Scrutiny applies, and every decision about it is `unknown`.
 * - `person`: a `User` account that no current or former entry names, with the history complete,
 *   the current grants readable, and no conflict touching it. ci-kit can't tell this from an
 *   agent using that person's credentials, and doesn't claim to.
 * - `unknown`: anything else: an identity that wasn't read, an account of another type, or a
 *   `User` no entry names while the history or the current grants can't be read completely.
 *
 * Self-declared attribution (trailers, labels, the body) never authenticates and never matches a
 * grant. It only adds scrutiny: `attributionOf` reports whether it names an agent, and a pull
 * request it marks is `agent-claimed`, which runs the same checks.
 */

/** Where an identity was read: each a numeric id GitHub authenticates. */
export const IDENTITY_SOURCES = Object.freeze([
  "pull-request-author",
  "pull-request-app",
  "commit-author",
  "commit-committer",
  "activity-actor",
  "timeline-actor",
  "review-author",
]);

const positiveId = (value) => Number.isSafeInteger(value) && value > 0;
/**
 * GitHub's placeholder for a deleted account (`ghost`, a User): every event of an account that no
 * longer exists is shown as its. Who acted isn't established, and a deleted agent machine user
 * would otherwise read as a person, so it is `unknown`, never `person`.
 */
const DELETED_ACCOUNT_ID = 10137;
const appKey = (appId) => `app:${appId}`;
const userKey = (userId) => `user:${userId}`;

/**
 * The role of one identity. `subject` is `{ via, type, id }` for an account (`type` as GitHub
 * gave it: `User`, `Bot`, …) or `{ via, appId }` for the App a pull request was opened through,
 * or `{ via, unknown }` when it couldn't be read. `current` is the current grants' policy
 * (`loadGrants().policy`, null when they couldn't be read), `history` a `loadGrantsHistory`
 * answer, and `mappings` a `Map` from an App entry's `appSlug` to `appMappingOf`'s answer.
 *
 * Returns `{ via, role, entry, reason }`, where `entry` is the matching current entry's id.
 */
export function classifyIdentity(subject, { current, history, mappings = new Map() }) {
  const via = IDENTITY_SOURCES.includes(subject?.via) ? subject.via : "unknown";
  // `grantLinked` marks an unmatched agent some grant names (a shared id, an App entry whose mapping
  // isn't confirmed, a conflicting mapping), apart from a Bot or App no grant names (#126 review).
  const answer = (role, reason, entry = null, grantLinked = false) =>
    Object.freeze({ via, role, entry, reason, ...(grantLinked ? { grantLinked: true } : {}) });
  if (via === "unknown") {
    return answer("unknown", "the identity's source isn't one GitHub authenticates");
  }
  if (typeof subject?.unknown === "string") {
    return answer("unknown", subject.unknown);
  }
  const isApp = via === "pull-request-app";
  const id = isApp ? subject.appId : subject.id;
  if (!positiveId(id)) {
    return answer("unknown", "the identity has no numeric id");
  }
  if (!isApp && id === DELETED_ACCOUNT_ID) {
    return answer("unknown", "GitHub's placeholder for a deleted account, so who acted isn't established");
  }
  const agents = Array.isArray(current?.agents) ? current.agents : null;
  // Current entries this identity shares an id with, and those it matches fully.
  const sharing = [];
  const matching = [];
  for (const agent of agents ?? []) {
    const identity = agent.identity;
    if (identity.type === "user") {
      if (!isApp && identity.userId === id) {
        sharing.push(agent);
        if (subject.type === "User") matching.push(agent);
      }
      continue;
    }
    const shares = isApp ? identity.appId === id : identity.botUserId === id;
    if (!shares) continue;
    sharing.push(agent);
    const confirmed = mappings.get(identity.appSlug) === true;
    if (confirmed && (isApp || subject.type === "Bot")) matching.push(agent);
  }
  const formerKeys = new Set();
  const conflicted = new Set(history?.conflicts ?? []);
  // An account id a conflicting App or user entry named in any version (#122 review).
  let touchesConflict = !isApp && (history?.conflictAccounts ?? []).includes(id);
  for (const identity of history?.identities ?? []) {
    const key = identity.type === "app" ? appKey(identity.appId) : userKey(identity.userId);
    const names = isApp
      ? identity.type === "app" && identity.appId === id
      : identity.type === "user"
        ? identity.userId === id
        : identity.botUserId === id;
    if (names) {
      formerKeys.add(key);
      if (conflicted.has(key)) touchesConflict = true;
    }
  }
  if (touchesConflict) {
    return answer("agent-unmatched", "the grants file's history maps this identity to more than one entry", null, true);
  }
  if (matching.length === 1 && sharing.length === 1) {
    return answer("current-agent", "matches one entry of the current grants", matching[0].id);
  }
  if (sharing.length > 0) {
    const pending = sharing.some(
      (agent) => agent.identity.type === "app" && mappings.get(agent.identity.appSlug) !== true
    );
    return answer(
      "agent-unmatched",
      pending
        ? "shares an id with an App entry whose mapping isn't confirmed through GitHub"
        : "shares an id with an entry of the current grants without matching it",
      null,
      true
    );
  }
  if (formerKeys.size > 0) {
    return answer("former-agent", "named by an earlier version of the grants file, and by no current entry");
  }
  if (isApp) {
    return history?.status === "complete" && agents !== null
      ? answer("agent-unmatched", "an App no version of the grants file names")
      : answer("unknown", "an App, while the grants or their history couldn't be read completely");
  }
  if (subject.type === "Bot") {
    return answer("agent-unmatched", "a Bot account no entry of the grants names");
  }
  if (subject.type !== "User") {
    return answer("unknown", "an account whose type isn't User or Bot");
  }
  if (agents === null) {
    return answer("unknown", "the current grants couldn't be read");
  }
  if (history?.status !== "complete") {
    return answer("unknown", "the grants file's history couldn't be read completely");
  }
  return answer("person", "a User account no version of the grants file names");
}

// Trailers that declare who or what wrote a commit. Each names an agent when its value holds a
// `[bot]` account, or a slug some version of the grants names; `Generated-by` and `Assisted-by`
// declare a tool by their key alone.
const NAMING_TRAILERS = new Set(["co-authored-by", "authored-by", "on-behalf-of"]);
const TOOL_TRAILERS = new Set(["generated-by", "assisted-by", "agent"]);
const TRAILER = /^([A-Za-z][A-Za-z-]{0,40}):[ \t]*(\S.*)$/;
const APP_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,32}[a-z0-9])?$/;

/**
 * What self-declared attribution says, from the commit messages, the pull request's labels and
 * its body: `{ claimed: true | false | "unknown", claims: [{ source, key }] }`. `claimed` is
 * `"unknown"` when a source couldn't be read completely (`messages` or `labels` null), unless a
 * source that was read already names an agent. The claims record only where and under which key,
 * never the text, which is the contributor's.
 *
 * It names an agent with: a trailer listed above; the label `ci-kit/agent`; a body line
 * `ci-kit-agent: <name>`. This is a starting point, not a complete inventory.
 */
export function attributionOf({ messages, labels, body, slugs = [] }) {
  const claims = [];
  // Only slugs of GitHub's form: a slug from an invalid version can't reach a pattern.
  const known = [
    ...new Set(slugs.filter((slug) => typeof slug === "string" && APP_SLUG.test(slug)).map((s) => s.toLowerCase())),
  ];
  const namesAgent = (value) => {
    const text = value.toLowerCase();
    if (text.includes("[bot]")) return true;
    // A slug as a whole word: `docs-bot` names that App, `my-docs-bot2` doesn't.
    return text.split(/[^a-z0-9-]+/).some((word) => known.includes(word));
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    for (const line of String(message).split(/\r?\n/)) {
      const match = TRAILER.exec(line.trim());
      if (!match) continue;
      const key = match[1].toLowerCase();
      if (TOOL_TRAILERS.has(key) || (NAMING_TRAILERS.has(key) && namesAgent(match[2]))) {
        claims.push({ source: "trailer", key });
      }
    }
  }
  for (const label of Array.isArray(labels) ? labels : []) {
    if (label === "ci-kit/agent") claims.push({ source: "label", key: "ci-kit/agent" });
  }
  if (typeof body === "string" && /^ci-kit-agent:[ \t]*\S/im.test(body)) {
    claims.push({ source: "body", key: "ci-kit-agent" });
  }
  const unread = !Array.isArray(messages) || !Array.isArray(labels) || (body !== null && typeof body !== "string");
  const unique = [...new Map(claims.map((claim) => [`${claim.source}:${claim.key}`, claim])).values()].sort((a, b) =>
    `${a.source}:${a.key}`.localeCompare(`${b.source}:${b.key}`)
  );
  return Object.freeze({
    claimed: unique.length > 0 ? true : unread ? "unknown" : false,
    claims: Object.freeze(unique.map(Object.freeze)),
  });
}

const AGENT_ROLES = new Set(["current-agent", "former-agent", "agent-unmatched"]);

/**
 * The pull request's classification from its identities' roles (`classifyIdentity`), whether
 * every listing they came from was complete, the grants file's history the roles were classified
 * with (`loadGrantsHistory`), and its attribution (`attributionOf`):
 *
 * - `agent`: some identity is a current or former agent, or agent-linked. `complete` is false
 *   when another identity, a listing or the history couldn't be read, so later steps report
 *   `unknown`: a caller must read `complete` as well as the classification.
 * - `unknown`: no identity is an agent, and one couldn't be classified, a listing (the pushes,
 *   the commits) wasn't complete, or attribution couldn't be read. Never `not-applicable`.
 * - `agent-claimed`: every identity is a person's, and attribution names an agent.
 * - `not-applicable`: every identity is a person's, every listing was complete, and attribution
 *   names none.
 */
export function classifyPullRequest({ roles, complete, attribution, history }) {
  const list = Array.isArray(roles) ? roles : [];
  const agents = list.filter((role) => AGENT_ROLES.has(role?.role));
  const unread = list.filter((role) => role?.role === "unknown" || role?.role === "agent-unmatched");
  // A history that wasn't read completely leaves an agent found in it an agent, and the result
  // incomplete (#122 review). No authenticated identity at all is never complete.
  const listed = complete === true && Array.isArray(roles) && list.length > 0 && history?.status === "complete";
  const summary = (classification, reason) =>
    Object.freeze({
      classification,
      reason,
      complete: listed && unread.length === 0 && attribution?.claimed !== "unknown",
      attribution:
        attribution?.claimed === true ? "agent-claimed" : attribution?.claimed === false ? "none" : "unknown",
    });
  if (agents.length > 0) {
    return summary("agent", "an authenticated identity is a current, former or unmatched agent");
  }
  if (list.length === 0) {
    return summary("unknown", "no authenticated identity was read");
  }
  if (history?.status !== "complete") {
    return summary("unknown", "the grants file's history wasn't read completely");
  }
  if (!listed) {
    return summary("unknown", "an identity listing wasn't read completely");
  }
  if (unread.length > 0) {
    return summary("unknown", "an identity couldn't be classified");
  }
  if (attribution?.claimed === true) {
    return summary("agent-claimed", "self-declared attribution names an agent");
  }
  if (attribution?.claimed !== false) {
    return summary("unknown", "attribution couldn't be read completely");
  }
  return summary("not-applicable", "every authenticated identity is a person's, and nothing claims an agent");
}
