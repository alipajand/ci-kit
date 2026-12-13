/**
 * R15's governance checks (docs/design/R15-agent-capability-engine.md, "Governance checks"):
 * whether the layers the engine relies on are in place, as four additions to `ci-kit.policy/v1`.
 * The `ci-kit policy check` command injects them (bin/ci-kit.mjs); the `policy` action doesn't,
 * since no action reaches src/agent/, so the action's report is unchanged.
 *
 * Each check is `recommended`: it never changes `ok` or the exit code (whether they become
 * `required` is the owner's decision). A repository without a grants file, or with one that grants
 * no agent, gets `pass` with "no agent grants". Otherwise a check that can't read what it needs is
 * `unknown`, never `pass`. Reads go through the `get` src/github.mjs gives; nothing is written.
 */

import { assignableOwners, codeownersMatcher, ownersFor } from "../settings.mjs";
import { apiGrantsReader, loadGrants as defaultLoadGrants } from "./grants.mjs";
import { SECURITY_POLICY_PATHS } from "./taxonomy.mjs";

export const GOVERNANCE_CHECKS = ["agent-grants-owned", "agent-no-bypass", "agent-role", "agent-no-self-review"];

const LEVEL = "recommended";
// Bypass actor types an agent App can't be: a deploy key, and those only an account holds. For a
// user agent only Integration and DeployKey are safe. Any other type, one GitHub adds later
// included, makes the check unknown rather than pass.
const NOT_AN_APP = ["DeployKey", "RepositoryRole", "Team", "OrganizationAdmin", "EnterpriseOwner"];
const NOT_A_USER = ["Integration", "DeployKey"];
const BUILT_IN_ROLES = ["admin", "maintain", "write", "triage", "read"];
const POWERFUL = ["admin", "maintain"];
const APPROVERS = ["admin", "maintain", "write"];
// The legacy `permission` a custom role reports: its base role, folded (maintain to write, triage
// to read). Whether an approval at that permission counts.
const APPROVING_PERMISSION = { admin: true, write: true, read: false, none: false };

const check = (id, status, detail) => ({ id, level: LEVEL, status, detail });

/** Several agents' results as one: any fail, then any unknown, then pass. */
function combine(results) {
  const failed = results.filter((r) => r.status === "fail");
  if (failed.length > 0) return { status: "fail", detail: failed.map((r) => r.detail).join("; ") };
  const unknown = results.filter((r) => r.status === "unknown");
  if (unknown.length > 0) return { status: "unknown", detail: unknown.map((r) => r.detail).join("; ") };
  return null;
}

const nameOf = (identity) => (identity.type === "app" ? `App ${identity.appId}` : `user ${identity.userId}`);

/**
 * A user agent's role on the repository, read now: `{ role, permission }` or `{ unknown }`. `role` is
 * a built-in role's name, or null for a custom role, whose base `permission` is still reported.
 */
async function roleOf(identity, { repository, token, get }) {
  try {
    const user = await get(`/user/${identity.userId}`, token);
    const login = user?.login;
    if (typeof login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(login) || user?.id !== identity.userId) {
      return { unknown: "an unexpected answer for the account" };
    }
    try {
      const found = await get(`/repos/${repository}/collaborators/${login}/permission`, token);
      if (found?.user?.id !== identity.userId) return { login, unknown: "the permission answer isn't for the account" };
      const permission = found?.permission;
      const name = found?.role_name ?? permission;
      if (typeof name !== "string" || name === "" || !Object.hasOwn(APPROVING_PERMISSION, permission)) {
        return { login, unknown: "an unexpected answer for the permission" };
      }
      return { login, role: BUILT_IN_ROLES.includes(name) ? name : null, permission };
    } catch (error) {
      return { login, unknown: error?.status ? `HTTP ${error.status}` : "no answer" };
    }
  } catch (error) {
    return { unknown: error?.status ? `HTTP ${error.status}` : "no answer" };
  }
}

/**
 * Which approval a pull request into the branch needs: "any" (an approval from anyone who can
 * write), "code-owner" (only a code owner's), false, or `{ unknown }`. An approval of the last push
 * by someone other than its pusher is "any", even with a count of 0 (#129 review). A required code
 * owner review alone is "code-owner": only an agent that is a code owner, or in an owning team,
 * satisfies it (#129 review).
 */
function approvalsRequired(settings) {
  if (settings.rules?.unknown) return { unknown: `couldn't read the branch rules (${settings.rules.unknown})` };
  if (settings.classic?.unknown) return { unknown: `couldn't read branch protection (${settings.classic.unknown})` };
  const rules = (settings.rules?.value ?? []).filter((rule) => rule.type === "pull_request");
  const reviews = settings.classic?.value?.required_pull_request_reviews;
  const any =
    rules.some(
      (rule) =>
        (rule.parameters?.required_approving_review_count ?? 0) > 0 ||
        rule.parameters?.require_last_push_approval === true ||
        (rule.parameters?.required_reviewers ?? []).some((reviewer) => (reviewer?.minimum_approvals ?? 1) > 0)
    ) ||
    (reviews?.required_approving_review_count ?? 0) > 0 ||
    reviews?.require_last_push_approval === true;
  if (any) return "any";
  const codeOwner =
    rules.some((rule) => rule.parameters?.require_code_owner_review === true) ||
    reviews?.require_code_owner_reviews === true;
  return codeOwner ? "code-owner" : false;
}

// Patterns that match every path: a later line with one owns everything an earlier line could.
const CATCH_ALL = new Set(["*", "**", "/**"]);

/**
 * The CODEOWNERS lines that may still own a path under GitHub's last-match rule (#129 review), as
 * `{ owners, certain }`. A line a later line overrides entirely (the same pattern, or a catch-all)
 * owns nothing and is left out. `certain` is set when a file of the commit's tree (`files`) takes
 * its owners from the line: its owners own that file. Only lines `wanted` names are witnessed, and
 * the file is matched as settings.mjs's `ownerLine` matches it (the last matching line), with each
 * pattern parsed once and the scan stopped once every wanted line has a witness.
 */
function liveLines(text, files, wanted) {
  const lines = [];
  text.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) return;
    const [pattern, ...owners] = line.split(/\s+/);
    lines.push({ number: index + 1, pattern, owners });
  });
  // One backward pass: a line is live unless a later line has its pattern or a catch-all one.
  const later = new Set();
  let catchAll = false;
  const overridden = new Set();
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (catchAll || later.has(lines[i].pattern)) overridden.add(i);
    later.add(lines[i].pattern);
    if (CATCH_ALL.has(lines[i].pattern)) catchAll = true;
  }
  const live = lines.filter((_, i) => !overridden.has(i));
  const pending = new Set(live.filter(wanted).map((entry) => entry.number));
  const witnessed = new Set();
  if (pending.size > 0) {
    const matchers = lines.map((entry) => codeownersMatcher(entry.pattern));
    for (const file of files) {
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!matchers[i](file)) continue;
        if (pending.delete(lines[i].number)) witnessed.add(lines[i].number);
        break;
      }
      if (pending.size === 0) break;
    }
  }
  return live.map((entry) => ({ owners: entry.owners, certain: witnessed.has(entry.number) }));
}

/**
 * The four checks for `repository`. `settings` is readSettings' answer (rules, classic protection,
 * rulesets, CODEOWNERS), already read by `policy check`. Never throws.
 */
export async function governanceChecks(options) {
  try {
    return await checks(options);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return GOVERNANCE_CHECKS.map((id) => check(id, "unknown", `the check failed (${why})`));
  }
}

async function checks({
  repository,
  branch,
  commit,
  files,
  settings,
  token,
  get,
  loadGrants = defaultLoadGrants,
  reader,
}) {
  let grants;
  try {
    grants = await loadGrants({
      repository,
      trust: { kind: "default-branch" },
      reader: reader ?? apiGrantsReader({ token, get }),
    });
  } catch (error) {
    grants = { status: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
  const all = (status, detail) => GOVERNANCE_CHECKS.map((id) => check(id, status, detail));
  if (grants.status === "absent") return all("pass", "no agent grants");
  if (grants.status === "unreadable") return all("unknown", `couldn't read the agent grants (${grants.reason})`);
  if (grants.status !== "loaded") return all("fail", "the agent grants file isn't valid, so no agent is authorized");
  const agents = grants.policy?.agents ?? [];
  if (agents.length === 0) return all("pass", "no agent grants");
  const identities = agents.map((agent) => agent.identity);
  const results = [];
  // The grants are the default branch's: its CODEOWNERS and rules govern them, and another branch's
  // say nothing about them. agent-role is the repository's, whatever the branch.
  const elsewhere =
    branch !== grants.source?.ref
      ? `the checked branch isn't the default branch the grants are read from (${grants.source?.ref ?? "unknown"})`
      : null;
  // CODEOWNERS is the checked commit's: it says who owns the grants only when the grants were read at
  // that commit, not at a tip the branch reached later (#129 review).
  const skewed =
    typeof commit !== "string" || commit !== grants.source?.commit
      ? `the grants weren't read at the commit CODEOWNERS was read at (${commit ?? "unknown"})`
      : null;

  // Each agent's role and login, read now: agent-role and agent-no-self-review judge the role, and
  // agent-grants-owned the login, since an agent can't be the owner that guards its own grants.
  const roles = [];
  for (const identity of identities) {
    roles.push({
      identity,
      ...(identity.type === "app"
        ? {
            login: typeof identity.appSlug === "string" ? `${identity.appSlug}[bot]` : undefined,
            unknown: "an App's installation permissions aren't read",
          }
        : await roleOf(identity, { repository, token, get })),
    });
  }
  const agentLogins = new Set(roles.filter((r) => typeof r.login === "string").map((r) => r.login.toLowerCase()));
  const loginsUnread = roles.some((r) => r.identity.type !== "app" && typeof r.login !== "string");
  // An owner that is certainly not an agent: a team (an agent in it is agent-no-self-review's
  // concern), or a user whose login is none of the agents', when every agent's login was read. An
  // email may be anyone's, an agent's included.
  const personOwner = (owner) =>
    /^@[^/\s]+\/[^/\s]+$/.test(owner) ||
    (/^@[^/\s]+$/.test(owner) && !loginsUnread && !agentLogins.has(owner.slice(1).toLowerCase()));
  const agentOwner = (owner) => /^@[^/\s]+$/.test(owner) && agentLogins.has(owner.slice(1).toLowerCase());

  // agent-grants-owned: CODEOWNERS owns where the grants are read from and the security policy.
  const owned = [...new Set([grants.source?.path, ...SECURITY_POLICY_PATHS].filter((p) => typeof p === "string"))];
  if (elsewhere || skewed) {
    results.push(check("agent-grants-owned", "unknown", elsewhere ?? skewed));
  } else if (settings.codeowners?.unknown) {
    results.push(check("agent-grants-owned", "unknown", `couldn't read CODEOWNERS (${settings.codeowners.unknown})`));
  } else if (!settings.codeowners?.value) {
    results.push(check("agent-grants-owned", "fail", "no CODEOWNERS file, so nobody owns the agent grants"));
  } else {
    const { path, text } = settings.codeowners.value;
    const uncovered = owned.filter((file) => ownersFor(text, file).length === 0);
    const errors = settings.codeownersErrors?.value?.errors;
    if (uncovered.length > 0) {
      results.push(check("agent-grants-owned", "fail", `${path} gives no owner to ${uncovered.join(", ")}`));
    } else if (!Array.isArray(errors)) {
      const why = settings.codeownersErrors?.unknown ?? "no answer";
      results.push(check("agent-grants-owned", "unknown", `couldn't check that GitHub can assign the owners (${why})`));
    } else {
      const assigned = owned.map((file) => ({ file, ...assignableOwners(text, file, errors) }));
      const none = assigned.filter((entry) => entry.owners.length === 0).map((entry) => entry.file);
      const unsure = assigned.filter((entry) => entry.owners.length > 0 && entry.unsure).map((entry) => entry.file);
      // Owned only by agents: the agent would review changes to its own grants (#129 review).
      const byAgents = assigned
        .filter((entry) => entry.owners.length > 0 && entry.owners.every(agentOwner))
        .map((entry) => entry.file);
      const unconfirmed = assigned
        .filter((entry) => entry.owners.length > 0 && !entry.owners.some(personOwner))
        .map((entry) => entry.file);
      results.push(
        none.length > 0
          ? check(
              "agent-grants-owned",
              "fail",
              `GitHub can assign no owner of ${none.join(", ")} (see ${path}'s errors)`
            )
          : byAgents.length > 0
            ? check("agent-grants-owned", "fail", `${path} gives ${byAgents.join(", ")} only an agent as owner`)
            : unsure.length > 0
              ? check(
                  "agent-grants-owned",
                  "unknown",
                  `${path}'s errors may void the lines owning ${unsure.join(", ")}`
                )
              : unconfirmed.length > 0
                ? check(
                    "agent-grants-owned",
                    "unknown",
                    `whether an owner of ${unconfirmed.join(", ")} other than an agent exists isn't known`
                  )
                : check("agent-grants-owned", "pass", `${path} owns ${owned.join(", ")}`)
      );
    }
  }

  // agent-no-bypass: no agent can bypass the branch's rulesets or its classic review requirement.
  if (elsewhere) {
    results.push(check("agent-no-bypass", "unknown", elsewhere));
  } else if (settings.rulesets?.unknown) {
    results.push(check("agent-no-bypass", "unknown", `couldn't read the rulesets (${settings.rulesets.unknown})`));
  } else if (settings.classic?.unknown) {
    results.push(check("agent-no-bypass", "unknown", `couldn't read branch protection (${settings.classic.unknown})`));
  } else {
    const rulesets = settings.rulesets?.value ?? [];
    const hidden = rulesets.filter((ruleset) => !Array.isArray(ruleset.bypass_actors));
    const actors = rulesets.flatMap((ruleset) => ruleset.bypass_actors ?? []);
    const allowances = settings.classic?.value?.required_pull_request_reviews?.bypass_pull_request_allowances ?? {};
    const apps = identities.filter((identity) => identity.type === "app");
    const users = identities.filter((identity) => identity.type !== "app");
    const listed = (list, id) => (Array.isArray(list) ? list : []).some((entry) => entry?.id === id);
    const bypassing = [
      ...apps.filter(
        (app) =>
          actors.some((actor) => actor?.actor_type === "Integration" && actor?.actor_id === app.appId) ||
          listed(allowances.apps, app.appId)
      ),
      ...users.filter((user) => listed(allowances.users, user.userId)),
    ];
    const opaque = actors.filter(
      (actor) =>
        (users.length > 0 && !NOT_A_USER.includes(actor?.actor_type)) ||
        (apps.length > 0 && actor?.actor_type !== "Integration" && !NOT_AN_APP.includes(actor?.actor_type))
    );
    const teams = users.length > 0 && Array.isArray(allowances.teams) && allowances.teams.length > 0;
    // Classic protection binds administrators only when it enforces them: otherwise an admin, or a
    // custom role that may carry "bypass branch protections", bypasses it unlisted (#129 review).
    const classic = settings.classic?.value;
    const adminsExempt = classic !== null && typeof classic === "object" && classic.enforce_admins?.enabled !== true;
    const userRoles = adminsExempt ? roles.filter((r) => r.identity.type !== "app") : [];
    for (const r of userRoles) {
      if (r.unknown === undefined && (r.role === "admin" || (r.role === null && r.permission === "admin"))) {
        bypassing.push(r.identity);
      }
    }
    const adminUnsure = userRoles.filter(
      (r) => r.unknown !== undefined || (r.role === null && r.permission !== "admin")
    );
    if (bypassing.length > 0) {
      results.push(
        check("agent-no-bypass", "fail", `${bypassing.map(nameOf).join(", ")} can bypass the branch's rules`)
      );
    } else if (hidden.length > 0) {
      results.push(check("agent-no-bypass", "unknown", `${hidden.length} ruleset(s) don't show their bypass list`));
    } else if (opaque.length > 0 || teams) {
      const kinds = [...new Set([...opaque.map((actor) => String(actor?.actor_type)), ...(teams ? ["Team"] : [])])];
      results.push(
        check(
          "agent-no-bypass",
          "unknown",
          `the branch lets a ${kinds.join(", ")} bypass it; whether an agent holds it isn't read`
        )
      );
    } else if (adminUnsure.length > 0) {
      results.push(
        check(
          "agent-no-bypass",
          "unknown",
          `branch protection doesn't bind administrators, and whether ${adminUnsure.map((r) => nameOf(r.identity)).join(", ")} can bypass it isn't known`
        )
      );
    } else {
      results.push(check("agent-no-bypass", "pass", "no agent can bypass the branch's rulesets or review requirement"));
    }
  }

  // agent-role and agent-no-self-review: each agent's role, read above.
  const roleResults = roles.map(({ identity, role, permission, unknown }) =>
    unknown !== undefined
      ? { status: "unknown", detail: `${nameOf(identity)}: ${unknown}` }
      : role === null
        ? permission === "admin"
          ? { status: "fail", detail: `${nameOf(identity)} has a custom role based on admin` }
          : { status: "unknown", detail: `${nameOf(identity)} has a custom role, which may be based on maintain` }
        : POWERFUL.includes(role)
          ? { status: "fail", detail: `${nameOf(identity)} has ${role}` }
          : { status: "pass" }
  );
  const roleVerdict = combine(roleResults);
  results.push(
    roleVerdict
      ? check("agent-role", roleVerdict.status, roleVerdict.detail)
      : check("agent-role", "pass", "no agent has admin or maintain")
  );

  const required = elsewhere ? { unknown: elsewhere } : approvalsRequired(settings);
  if (required?.unknown) {
    results.push(check("agent-no-self-review", "unknown", required.unknown));
  } else if (required === false) {
    results.push(check("agent-no-self-review", "pass", "no approval is required, so no agent can satisfy one"));
  } else {
    // Only a code owner's approval is required: an agent's counts only if it is one (#129 review).
    const logins = new Set(roles.filter((r) => typeof r.login === "string").map((r) => `@${r.login}`.toLowerCase()));
    const codeOwners = required === "code-owner" ? ownership(settings, skewed, files, logins) : null;
    const reviewResults = roles.map(({ identity, role, permission, login, unknown }) => {
      if (unknown !== undefined) return { status: "unknown", detail: `${nameOf(identity)}: ${unknown}` };
      if (!(role === null ? APPROVING_PERMISSION[permission] : APPROVERS.includes(role))) return { status: "pass" };
      const has = role ?? `a custom role based on ${permission}`;
      if (codeOwners === null)
        return { status: "fail", detail: `${nameOf(identity)} has ${has}, so its approval counts` };
      if (codeOwners.unknown) return { status: "unknown", detail: `${nameOf(identity)}: ${codeOwners.unknown}` };
      const named = (owners) => owners.some((owner) => owner.toLowerCase() === `@${login}`.toLowerCase());
      if (named(codeOwners.owners)) {
        return {
          status: "fail",
          detail: `${nameOf(identity)} has ${has} and is a code owner, so its approval counts`,
        };
      }
      if (named(codeOwners.possible)) {
        return {
          status: "unknown",
          detail: `${nameOf(identity)}: CODEOWNERS names it on a line no file of the commit is known to take its owners from`,
        };
      }
      if (codeOwners.unsure.length > 0) {
        return {
          status: "unknown",
          detail: `${nameOf(identity)}: whether it is one of the code owners ${codeOwners.unsure.join(", ")} isn't read`,
        };
      }
      return { status: "pass" };
    });
    const reviewVerdict = combine(reviewResults);
    results.push(
      reviewVerdict
        ? check("agent-no-self-review", reviewVerdict.status, reviewVerdict.detail)
        : check("agent-no-self-review", "pass", "no agent's approval counts toward a required review")
    );
  }
  return results;
}

/**
 * The code owners of the checked commit, for a required code owner review, under GitHub's
 * last-match rule: `{ owners, possible, unsure }` or `{ unknown }`. `owners` own a file of the
 * commit's tree (`files`, policy check's listing); `possible` are named on a line a later line
 * doesn't wholly override but no listed file takes its owners from (a file not yet added may);
 * `unsure` are the teams and emails, on either kind of line, an agent may be behind. No
 * CODEOWNERS file means no code owner, so no approval an agent can give.
 */
function ownership(settings, skewed, files, logins) {
  if (skewed) return { unknown: skewed };
  if (settings.codeowners?.unknown) return { unknown: `couldn't read CODEOWNERS (${settings.codeowners.unknown})` };
  const text = settings.codeowners?.value?.text;
  if (typeof text !== "string") return { owners: [], possible: [], unsure: [] };
  const lines = liveLines(text, Array.isArray(files?.value) ? files.value : [], (line) =>
    line.owners.some((owner) => logins.has(owner.toLowerCase()))
  );
  const owners = lines.filter((line) => line.certain).flatMap((line) => line.owners);
  const possible = lines.filter((line) => !line.certain).flatMap((line) => line.owners);
  const unsure = [...new Set([...owners, ...possible].filter((owner) => !/^@[^/\s]+$/.test(owner)))];
  return { owners, possible, unsure };
}
