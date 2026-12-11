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

import { ownersFor } from "../settings.mjs";
import { apiGrantsReader, loadGrants as defaultLoadGrants } from "./grants.mjs";
import { SECURITY_POLICY_PATHS } from "./taxonomy.mjs";

export const GOVERNANCE_CHECKS = ["agent-grants-owned", "agent-no-bypass", "agent-role", "agent-no-self-review"];

const LEVEL = "recommended";
const ROLE_ACTORS = ["RepositoryRole", "Team", "OrganizationAdmin"];
const POWERFUL = ["admin", "maintain"];
const APPROVERS = ["admin", "maintain", "write"];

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

/** A user agent's role on the repository, read now: `{ role, login }` or `{ unknown }`. */
async function roleOf(identity, { repository, token, get }) {
  try {
    const user = await get(`/user/${identity.userId}`, token);
    const login = user?.login;
    if (typeof login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(login) || user?.id !== identity.userId) {
      return { unknown: "an unexpected answer for the account" };
    }
    const found = await get(`/repos/${repository}/collaborators/${login}/permission`, token);
    const role = found?.role_name ?? found?.permission;
    if (typeof role !== "string") return { unknown: "an unexpected answer for the permission" };
    return { role, login };
  } catch (error) {
    return { unknown: error?.status ? `HTTP ${error.status}` : "no answer" };
  }
}

/** Whether a pull request into the branch needs an approval: true, false or `{ unknown }`. */
function approvalsRequired(settings) {
  if (settings.rules?.unknown) return { unknown: `couldn't read the branch rules (${settings.rules.unknown})` };
  if (settings.classic?.unknown) return { unknown: `couldn't read branch protection (${settings.classic.unknown})` };
  const fromRules = (settings.rules?.value ?? []).some(
    (rule) => rule.type === "pull_request" && (rule.parameters?.required_approving_review_count ?? 0) > 0
  );
  const fromClassic =
    (settings.classic?.value?.required_pull_request_reviews?.required_approving_review_count ?? 0) > 0;
  return fromRules || fromClassic;
}

/**
 * The four checks for `repository`. `settings` is readSettings' answer (rules, classic protection,
 * rulesets, CODEOWNERS), already read by `policy check`. Never throws.
 */
export async function governanceChecks({ repository, settings, token, get, loadGrants = defaultLoadGrants, reader }) {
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

  // agent-grants-owned: CODEOWNERS owns where the grants are read from and the security policy.
  const owned = [...new Set([grants.source?.path, ...SECURITY_POLICY_PATHS].filter((p) => typeof p === "string"))];
  if (settings.codeowners?.unknown) {
    results.push(check("agent-grants-owned", "unknown", `couldn't read CODEOWNERS (${settings.codeowners.unknown})`));
  } else if (!settings.codeowners?.value) {
    results.push(check("agent-grants-owned", "fail", "no CODEOWNERS file, so nobody owns the agent grants"));
  } else {
    const { path, text } = settings.codeowners.value;
    const uncovered = owned.filter((file) => ownersFor(text, file).length === 0);
    results.push(
      uncovered.length > 0
        ? check("agent-grants-owned", "fail", `${path} gives no owner to ${uncovered.join(", ")}`)
        : check("agent-grants-owned", "pass", `${path} owns ${owned.join(", ")}`)
    );
  }

  // agent-no-bypass: no agent is a bypass actor on the branch's rulesets.
  if (settings.rulesets?.unknown) {
    results.push(check("agent-no-bypass", "unknown", `couldn't read the rulesets (${settings.rulesets.unknown})`));
  } else {
    const rulesets = settings.rulesets?.value ?? [];
    const hidden = rulesets.filter((ruleset) => !Array.isArray(ruleset.bypass_actors));
    const actors = rulesets.flatMap((ruleset) => ruleset.bypass_actors ?? []);
    const apps = identities.filter((identity) => identity.type === "app");
    const users = identities.filter((identity) => identity.type !== "app");
    const bypassing = apps.filter((app) =>
      actors.some((actor) => actor?.actor_type === "Integration" && actor?.actor_id === app.appId)
    );
    const roles = actors.filter((actor) => ROLE_ACTORS.includes(actor?.actor_type));
    if (bypassing.length > 0) {
      results.push(check("agent-no-bypass", "fail", `${bypassing.map(nameOf).join(", ")} can bypass the rulesets`));
    } else if (hidden.length > 0) {
      results.push(check("agent-no-bypass", "unknown", `${hidden.length} ruleset(s) don't show their bypass list`));
    } else if (users.length > 0 && roles.length > 0) {
      const kinds = [...new Set(roles.map((actor) => actor.actor_type))].join(", ");
      results.push(
        check(
          "agent-no-bypass",
          "unknown",
          `the rulesets let a ${kinds} bypass them; whether an agent holds it isn't read`
        )
      );
    } else {
      results.push(check("agent-no-bypass", "pass", "no agent can bypass the branch's rulesets"));
    }
  }

  // agent-role and agent-no-self-review: each agent's role, read now.
  const roles = [];
  for (const identity of identities) {
    roles.push({
      identity,
      ...(identity.type === "app"
        ? { unknown: "an App's installation permissions aren't read" }
        : await roleOf(identity, { repository, token, get })),
    });
  }
  const roleResults = roles.map(({ identity, role, unknown }) =>
    unknown !== undefined
      ? { status: "unknown", detail: `${nameOf(identity)}: ${unknown}` }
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

  const required = approvalsRequired(settings);
  if (required?.unknown) {
    results.push(check("agent-no-self-review", "unknown", required.unknown));
  } else if (required === false) {
    results.push(check("agent-no-self-review", "pass", "no approval is required, so no agent can satisfy one"));
  } else {
    const reviewResults = roles.map(({ identity, role, unknown }) =>
      unknown !== undefined
        ? { status: "unknown", detail: `${nameOf(identity)}: ${unknown}` }
        : APPROVERS.includes(role)
          ? { status: "fail", detail: `${nameOf(identity)} has ${role}, so its approval counts` }
          : { status: "pass" }
    );
    const reviewVerdict = combine(reviewResults);
    results.push(
      reviewVerdict
        ? check("agent-no-self-review", reviewVerdict.status, reviewVerdict.detail)
        : check("agent-no-self-review", "pass", "no agent's approval counts toward a required review")
    );
  }
  return results;
}
