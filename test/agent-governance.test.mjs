// R15's governance checks (src/agent/governance.mjs): four recommended additions to
// ci-kit.policy/v1 that only the CLI makes. A repository without agent grants passes each; with
// grants, a check that can't read what it needs is unknown; none ever changes ok or the exit code.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GOVERNANCE_CHECKS, governanceChecks } from "../src/agent/governance.mjs";
import { loadSchema, validate } from "./json-schema.mjs";

const REPO = "acme/app";
const USER = { type: "user", userId: 501 };
const APP = { type: "app", appId: 77, appSlug: "helper", botUserId: 900 };
const OWNERS = ".github/ @acme/admins\nSECURITY.md @acme/sec\ndocs/SECURITY.md @acme/sec\n";
// The commit the grants and CODEOWNERS were read at, and its files.
const COMMIT = "c".repeat(40);
const FILES = { value: ["src/index.mjs", "docs/guide.md", ".github/ci-kit-agents.json", "SECURITY.md"] };

const loaded =
  (identities, path = ".github/ci-kit-agents.json") =>
  async () => ({
    status: "loaded",
    source: { path, ref: "main", commit: COMMIT },
    policy: { agents: identities.map((identity, i) => ({ id: `a${i}`, identity })) },
  });

function settings({ rules = [], classic = null, rulesets = [], codeowners = OWNERS, errors = [] } = {}) {
  return {
    codeownersErrors: errors instanceof Error ? { unknown: errors.message } : { value: { errors } },
    rules: rules instanceof Error ? { unknown: rules.message } : { value: rules },
    classic: { value: classic },
    rulesets: rulesets instanceof Error ? { unknown: rulesets.message } : { value: rulesets },
    codeowners:
      codeowners instanceof Error
        ? { unknown: codeowners.message }
        : { value: codeowners === null ? null : { path: ".github/CODEOWNERS", text: codeowners } },
  };
}

/** The API, answering an account and its role on the repository. */
const api =
  (role, { login = "agent-bot", id = USER.userId } = {}) =>
  async (path) => {
    if (path === `/user/${USER.userId}`) return { login, id };
    if (path === `/repos/${REPO}/collaborators/${login}/permission`) {
      if (role instanceof Error) throw role;
      // A built-in role's name, or a raw answer ({ permission, role_name, user }).
      if (typeof role === "object") return { user: { id }, ...role };
      const permission = { maintain: "write", triage: "read" }[role] ?? role;
      return { user: { id }, permission, role_name: role };
    }
    throw Object.assign(new Error("not found"), { status: 404 });
  };

const run = (options) =>
  governanceChecks({
    repository: REPO,
    branch: "main",
    commit: COMMIT,
    files: FILES,
    settings: settings(),
    token: "t",
    get: api("write"),
    ...options,
  });
const byId = (checks) => Object.fromEntries(checks.map((c) => [c.id, [c.status, c.detail]]));
const status = (checks) => Object.fromEntries(checks.map((c) => [c.id, c.status]));

describe("agent governance checks", () => {
  it("passes each check without agent grants, and is unknown when the grants can't be read", async () => {
    for (const answer of [{ status: "absent" }, { status: "loaded", source: { path: "x" }, policy: { agents: [] } }]) {
      const checks = await run({ loadGrants: async () => answer });
      assert.deepEqual(
        checks.map((c) => [c.id, c.level, c.status, c.detail]),
        GOVERNANCE_CHECKS.map((id) => [id, "recommended", "pass", "no agent grants"])
      );
    }
    const unread = await run({ loadGrants: async () => ({ status: "unreadable", reason: "HTTP 502" }) });
    assert.ok(unread.every((c) => c.status === "unknown" && /HTTP 502/.test(c.detail)));
    const thrown = await run({ loadGrants: async () => Promise.reject(new Error("boom")) });
    assert.ok(thrown.every((c) => c.status === "unknown"));
    const invalid = await run({ loadGrants: async () => ({ status: "invalid" }) });
    assert.ok(invalid.every((c) => c.status === "fail"));
  });

  it("holds every check to the published schema's check shape", async () => {
    const schema = loadSchema("ci-kit.policy.v1.json");
    for (const check of await run({ loadGrants: loaded([USER, APP]) })) {
      assert.deepEqual(validate(check, { ...schema.$defs.check, $defs: schema.$defs }), [], check.id);
    }
  });

  it("agent-grants-owned: CODEOWNERS owns the grants file and the security policy", async () => {
    assert.deepEqual(byId(await run({ loadGrants: loaded([USER]) }))["agent-grants-owned"][0], "pass");
    const partial = await run({ loadGrants: loaded([USER]), settings: settings({ codeowners: ".github/ @x\n" }) });
    assert.match(byId(partial)["agent-grants-owned"][1], /no owner to SECURITY\.md, docs\/SECURITY\.md/);
    const none = await run({ loadGrants: loaded([USER]), settings: settings({ codeowners: null }) });
    assert.equal(status(none)["agent-grants-owned"], "fail");
    const unread = await run({ loadGrants: loaded([USER]), settings: settings({ codeowners: new Error("HTTP 403") }) });
    assert.equal(status(unread)["agent-grants-owned"], "unknown");
  });

  it("agent-no-bypass: an agent App on a bypass list fails; a role it may hold, or a hidden list, is unknown", async () => {
    const rulesets = (actors) => settings({ rulesets: [{ id: 1, bypass_actors: actors }] });
    const app = { actor_type: "Integration", actor_id: APP.appId };
    assert.equal(
      status(await run({ loadGrants: loaded([APP]), settings: rulesets([app]) }))["agent-no-bypass"],
      "fail"
    );
    assert.equal(
      status(
        await run({ loadGrants: loaded([APP]), settings: rulesets([{ actor_type: "Integration", actor_id: 1 }]) })
      )["agent-no-bypass"],
      "pass"
    );
    const role = rulesets([{ actor_type: "RepositoryRole", actor_id: 5 }]);
    assert.equal(status(await run({ loadGrants: loaded([USER]), settings: role }))["agent-no-bypass"], "unknown");
    assert.equal(status(await run({ loadGrants: loaded([APP]), settings: role }))["agent-no-bypass"], "pass");
    const hidden = settings({ rulesets: [{ id: 1 }] });
    assert.equal(status(await run({ loadGrants: loaded([USER]), settings: hidden }))["agent-no-bypass"], "unknown");
    const unread = settings({ rulesets: new Error("HTTP 403") });
    assert.equal(status(await run({ loadGrants: loaded([USER]), settings: unread }))["agent-no-bypass"], "unknown");
  });

  it("agent-role: admin or maintain fails, an unread role or an App's is unknown", async () => {
    const role = async (answer, identities = [USER]) =>
      status(await run({ loadGrants: loaded(identities), get: api(answer) }))["agent-role"];
    assert.equal(await role("write"), "pass");
    assert.equal(await role("admin"), "fail");
    assert.equal(await role("maintain"), "fail");
    assert.equal(await role(Object.assign(new Error("x"), { status: 403 })), "unknown");
    assert.equal(await role("write", [APP]), "unknown");
    assert.equal(await role("admin", [USER, APP]), "fail");
    // An account answer that isn't the agent's id is never taken as its role.
    const other = await run({ loadGrants: loaded([USER]), get: api("read", { id: 1 }) });
    assert.equal(status(other)["agent-role"], "unknown");
  });

  it("agent-no-self-review: an agent whose approval counts toward a required review fails", async () => {
    const review = { type: "pull_request", parameters: { required_approving_review_count: 1 } };
    const at = async (answer, s = settings({ rules: [review] })) =>
      status(await run({ loadGrants: loaded([USER]), get: api(answer), settings: s }))["agent-no-self-review"];
    assert.equal(await at("write"), "fail");
    assert.equal(await at("read"), "pass");
    assert.equal(await at("triage"), "pass");
    assert.equal(await at("write", settings()), "pass");
    assert.equal(await at("write", settings({ rules: new Error("HTTP 403") })), "unknown");
    const classic = settings({ classic: { required_pull_request_reviews: { required_approving_review_count: 2 } } });
    assert.equal(await at("admin", classic), "fail");
    assert.equal(
      status(await run({ loadGrants: loaded([APP]), settings: settings({ rules: [review] }) }))["agent-no-self-review"],
      "unknown"
    );
  });
});

describe("agent governance checks: code owners (#129 review)", () => {
  it("counts a required code owner review as a required approval", async () => {
    const rule = {
      type: "pull_request",
      parameters: { required_approving_review_count: 0, require_code_owner_review: true },
    };
    // The agent is a code owner, so its approval satisfies the review (a non-owner's doesn't: below).
    const codeowners = `${OWNERS}src/ @agent-bot\n`;
    const ruled = await run({ loadGrants: loaded([USER]), settings: settings({ rules: [rule], codeowners }) });
    assert.deepEqual(byId(ruled)["agent-no-self-review"], [
      "fail",
      "user 501 has write and is a code owner, so its approval counts",
    ]);
    const classic = {
      required_pull_request_reviews: { required_approving_review_count: 0, require_code_owner_reviews: true },
    };
    const protectedBranch = await run({ loadGrants: loaded([USER]), settings: settings({ classic, codeowners }) });
    assert.equal(status(protectedBranch)["agent-no-self-review"], "fail");
    const off = {
      type: "pull_request",
      parameters: { required_approving_review_count: 0, require_code_owner_review: false },
    };
    const none = await run({ loadGrants: loaded([USER]), settings: settings({ rules: [off] }) });
    assert.equal(status(none)["agent-no-self-review"], "pass");
  });

  it("fails grants whose only owner is an agent, whatever the case of its login", async () => {
    const own = (codeowners) => settings({ codeowners });
    const agentOnly = await run({ loadGrants: loaded([USER]), settings: own("* @Agent-Bot\n") });
    assert.equal(status(agentOnly)["agent-grants-owned"], "fail");
    assert.match(byId(agentOnly)["agent-grants-owned"][1], /only an agent as owner/);
    const app = await run({ loadGrants: loaded([APP]), settings: own("* @helper[bot]\n") });
    assert.equal(status(app)["agent-grants-owned"], "fail");
    const shared = await run({ loadGrants: loaded([USER]), settings: own("* @agent-bot @alice\n") });
    assert.equal(status(shared)["agent-grants-owned"], "pass");
    const team = await run({ loadGrants: loaded([USER]), settings: own("* @agent-bot @acme/admins\n") });
    assert.equal(status(team)["agent-grants-owned"], "pass");
  });

  it("is unknown when no owner is certainly not an agent", async () => {
    const own = (codeowners) => settings({ codeowners });
    const email = await run({ loadGrants: loaded([USER]), settings: own("* agent@example.com\n") });
    assert.equal(status(email)["agent-grants-owned"], "unknown");
    const unread = await run({
      loadGrants: loaded([USER]),
      settings: own("* @alice\n"),
      get: async () => Promise.reject(Object.assign(new Error("x"), { status: 502 })),
    });
    assert.equal(status(unread)["agent-grants-owned"], "unknown");
    const teamWhileUnread = await run({
      loadGrants: loaded([USER]),
      settings: own("* @acme/admins\n"),
      get: async () => Promise.reject(Object.assign(new Error("x"), { status: 502 })),
    });
    assert.equal(status(teamWhileUnread)["agent-grants-owned"], "pass");
  });
});

describe("agent governance checks: where they run", () => {
  // That no action can reach them is test/agent-taxonomy.test.mjs's import-boundary check.
  it("are injected by the CLI's policy check, and not by the action's command wiring", async () => {
    const { readFileSync } = await import("node:fs");
    const bin = readFileSync(new URL("../bin/ci-kit.mjs", import.meta.url), "utf8");
    assert.match(bin, /policy: \(options\) => runPolicy\(\{ \.\.\.options, governance: governanceChecks \}\)/);
    const commands = readFileSync(new URL("../src/commands.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(commands, /governance/);
  });
});

describe("agent governance checks: the independent review's regressions", () => {
  const review = { type: "pull_request", parameters: { required_approving_review_count: 1 } };

  it("a custom role: agent-role is unknown unless it is based on admin, and its base permission decides review", async () => {
    const custom = (permission) => ({ permission, role_name: "senior-dev" });
    const at = async (answer) =>
      status(await run({ loadGrants: loaded([USER]), get: api(answer), settings: settings({ rules: [review] }) }));
    assert.deepEqual(await at(custom("write")), {
      "agent-grants-owned": "pass",
      "agent-no-bypass": "pass",
      "agent-role": "unknown",
      "agent-no-self-review": "fail",
    });
    assert.equal((await at(custom("admin")))["agent-role"], "fail");
    assert.equal((await at(custom("read")))["agent-no-self-review"], "pass");
    // An empty role name, an unexpected permission, or an answer for another account is unknown.
    assert.equal((await at({ permission: "write", role_name: "" }))["agent-role"], "unknown");
    assert.equal((await at({ permission: "owner", role_name: "admin" }))["agent-role"], "unknown");
    assert.equal((await at({ permission: "admin", role_name: "admin", user: { id: 2 } }))["agent-role"], "unknown");
    assert.equal((await at({ permission: "admin", role_name: "admin", user: undefined }))["agent-role"], "unknown");
  });

  it("a bypass actor type that isn't known to exclude the agent is unknown, never pass", async () => {
    const rulesets = (actors) => settings({ rulesets: [{ id: 1, bypass_actors: actors }] });
    const at = async (identities, type) =>
      status(await run({ loadGrants: loaded(identities), settings: rulesets([{ actor_type: type, actor_id: 9 }]) }))[
        "agent-no-bypass"
      ];
    assert.equal(await at([USER], "EnterpriseOwner"), "unknown");
    assert.equal(await at([USER], "SomethingNew"), "unknown");
    assert.equal(await at([USER], "DeployKey"), "pass");
    assert.equal(await at([USER], "Integration"), "pass");
    assert.equal(await at([APP], "EnterpriseOwner"), "pass");
    assert.equal(await at([APP], "SomethingNew"), "unknown");
  });

  it("reads classic protection's review bypass allowances", async () => {
    const allow = (allowances) =>
      settings({
        classic: {
          required_pull_request_reviews: {
            required_approving_review_count: 1,
            bypass_pull_request_allowances: allowances,
          },
        },
      });
    const at = async (identities, allowances) =>
      status(await run({ loadGrants: loaded(identities), settings: allow(allowances), get: api("read") }))[
        "agent-no-bypass"
      ];
    assert.equal(await at([APP], { apps: [{ id: APP.appId }] }), "fail");
    assert.equal(await at([USER], { users: [{ id: USER.userId }] }), "fail");
    assert.equal(await at([USER], { teams: [{ slug: "devs" }] }), "unknown");
    assert.equal(await at([APP], { teams: [{ slug: "devs" }], users: [{ id: 1 }] }), "pass");
    const unread = settings({ classic: null });
    unread.classic = { unknown: "HTTP 403" };
    assert.equal(status(await run({ loadGrants: loaded([USER]), settings: unread }))["agent-no-bypass"], "unknown");
  });

  it("judges only the default branch the grants are read from; agent-role is the repository's", async () => {
    const checks = await run({ loadGrants: loaded([USER]), branch: "release", get: api("admin") });
    assert.deepEqual(status(checks), {
      "agent-grants-owned": "unknown",
      "agent-no-bypass": "unknown",
      "agent-role": "fail",
      "agent-no-self-review": "unknown",
    });
    assert.match(byId(checks)["agent-grants-owned"][1], /isn't the default branch the grants are read from \(main\)/);
    const noRef = async () => ({
      status: "loaded",
      source: { path: "x" },
      policy: { agents: [{ id: "a", identity: USER }] },
    });
    assert.equal(status(await run({ loadGrants: noRef }))["agent-grants-owned"], "unknown");
  });

  it("agent-grants-owned uses GitHub's CODEOWNERS errors, as the codeowners check does", async () => {
    const at = async (errors) =>
      byId(await run({ loadGrants: loaded([USER]), settings: settings({ errors }) }))["agent-grants-owned"];
    const owner = (line, column) => ({ kind: "Unknown owner", line, column });
    assert.deepEqual((await at([owner(1, 10)]))[0], "fail");
    assert.match((await at([owner(1, 10)]))[1], /GitHub can assign no owner of \.github\/ci-kit-agents\.json/);
    assert.equal((await at([{ kind: "Invalid pattern", line: 2 }]))[0], "unknown");
    assert.equal((await at(new Error("HTTP 403")))[0], "unknown");
    assert.equal((await at([owner(3, 1)]))[0], "unknown", "line 3 owns docs/SECURITY.md");
    assert.equal((await at([owner(9, 1)]))[0], "pass", "an error on a line that owns none of these paths");
  });

  it("counts a ruleset's required reviewers as a required approval", async () => {
    const rules = [{ type: "pull_request", parameters: { required_reviewers: [{ minimum_approvals: 1 }] } }];
    const at = async (r) =>
      status(await run({ loadGrants: loaded([USER]), settings: settings({ rules: r }) }))["agent-no-self-review"];
    assert.equal(await at(rules), "fail");
    assert.equal(
      await at([{ type: "pull_request", parameters: { required_reviewers: [{ minimum_approvals: 0 }] } }]),
      "pass"
    );
  });

  it("never throws: a failure anywhere is unknown for each check", async () => {
    const broken = {
      get rules() {
        throw new Error("boom");
      },
    };
    const checks = await run({ loadGrants: loaded([USER]), settings: broken });
    assert.deepEqual(
      checks.map((c) => [c.id, c.status]),
      GOVERNANCE_CHECKS.map((id) => [id, "unknown"])
    );
  });
});

describe("agent governance checks: the #129 CodeRabbit review", () => {
  it("counts an approval of the last push as a required approval, even with a count of 0", async () => {
    const at = async (s) => status(await run({ loadGrants: loaded([USER]), settings: s }))["agent-no-self-review"];
    const rule = {
      type: "pull_request",
      parameters: { required_approving_review_count: 0, require_last_push_approval: true },
    };
    assert.equal(await at(settings({ rules: [rule] })), "fail");
    const classic = {
      required_pull_request_reviews: { required_approving_review_count: 0, require_last_push_approval: true },
    };
    assert.equal(await at(settings({ classic })), "fail");
    const off = {
      type: "pull_request",
      parameters: { required_approving_review_count: 0, require_last_push_approval: false },
    };
    assert.equal(await at(settings({ rules: [off] })), "pass");
  });

  it("agent-grants-owned is unknown unless the grants were read at the commit CODEOWNERS was", async () => {
    // CODEOWNERS at one commit names a person; the grants come from a later tip.
    const later = async () => ({
      status: "loaded",
      source: { path: ".github/ci-kit-agents.json", ref: "main", commit: "d".repeat(40) },
      policy: { agents: [{ id: "a", identity: USER }] },
    });
    const skewed = byId(await run({ loadGrants: later }))["agent-grants-owned"];
    assert.equal(skewed[0], "unknown");
    assert.match(skewed[1], /weren't read at the commit CODEOWNERS was read at/);
    assert.equal(status(await run({ loadGrants: loaded([USER]), commit: null }))["agent-grants-owned"], "unknown");
    assert.equal(status(await run({ loadGrants: loaded([USER]) }))["agent-grants-owned"], "pass");
  });

  it("agent-no-bypass: an admin agent bypasses classic protection that doesn't enforce administrators", async () => {
    const classic = (enforce) =>
      settings({
        classic: {
          required_pull_request_reviews: { required_approving_review_count: 1, bypass_pull_request_allowances: {} },
          ...(enforce === undefined ? {} : { enforce_admins: { enabled: enforce } }),
        },
      });
    const at = async (role, s, identities = [USER]) =>
      byId(await run({ loadGrants: loaded(identities), settings: s, get: api(role) }))["agent-no-bypass"];
    assert.deepEqual(await at("admin", classic(false)), ["fail", "user 501 can bypass the branch's rules"]);
    assert.equal((await at("admin", classic(undefined)))[0], "fail");
    assert.equal((await at({ permission: "admin", role_name: "boss" }, classic(false)))[0], "fail");
    // A custom role may carry "bypass branch protections"; an unread role is unknown.
    assert.equal((await at({ permission: "write", role_name: "lead" }, classic(false)))[0], "unknown");
    assert.match((await at(new Error("x"), classic(false)))[1], /doesn't bind administrators/);
    assert.equal((await at("write", classic(false)))[0], "pass");
    assert.equal((await at("admin", classic(true)))[0], "pass");
    assert.equal((await at("admin", settings()))[0], "pass", "no classic protection to bypass");
    assert.equal((await at("admin", classic(false), [APP]))[0], "pass", "an App isn't a repository administrator");
  });

  it("agent-no-self-review: only a code owner satisfies a required code owner review alone", async () => {
    const rule = {
      type: "pull_request",
      parameters: { required_approving_review_count: 0, require_code_owner_review: true },
    };
    const at = async (codeowners, options = {}) =>
      byId(await run({ loadGrants: loaded([USER]), settings: settings({ rules: [rule], codeowners }), ...options }))[
        "agent-no-self-review"
      ];
    assert.deepEqual(await at("* @alice\n"), ["pass", "no agent's approval counts toward a required review"]);
    assert.deepEqual(await at("* @alice\ndocs/ @Agent-Bot\n"), [
      "fail",
      "user 501 has write and is a code owner, so its approval counts",
    ]);
    assert.equal((await at("* @acme/devs\n"))[0], "unknown", "the agent may be in an owning team");
    assert.equal((await at("* agent@example.com\n"))[0], "unknown", "an email may be the agent's");
    assert.equal((await at(null))[0], "pass", "no CODEOWNERS file, no code owner");
    assert.equal((await at(new Error("HTTP 403")))[0], "unknown");
    assert.equal((await at("* @Agent-Bot\n", { get: api("read") }))[0], "pass", "a read role's approval never counts");
    assert.equal((await at("* @alice\n", { commit: "e".repeat(40) }))[0], "unknown");
    // GitHub's last-match rule: a line a later line wholly overrides owns nothing.
    assert.equal((await at("* @Agent-Bot\n* @alice\n"))[0], "pass", "a later catch-all overrides the agent's line");
    assert.equal((await at("docs/ @agent-bot\ndocs/ @alice\n"))[0], "pass", "the same pattern later overrides it");
    assert.equal((await at("* @acme/devs\n* @alice\n"))[0], "pass", "an overridden team owns nothing");
    assert.equal((await at("* @agent-bot\ndocs/ @alice\n"))[0], "fail", "src/index.mjs still takes the agent's line");
    // A line no listed file takes its owners from may own a file not yet added.
    const unseen = await at("* @alice\nlib/ @agent-bot\n");
    assert.equal(unseen[0], "unknown");
    assert.match(unseen[1], /no file of the commit is known to take its owners from/);
    assert.equal((await at("* @alice\ndocs/ @agent-bot\n", { files: { unknown: "HTTP 502" } }))[0], "unknown");
    // With an approval count as well, any writer's approval counts, code owner or not.
    const both = {
      type: "pull_request",
      parameters: { required_approving_review_count: 1, require_code_owner_review: true },
    };
    const counted = await run({
      loadGrants: loaded([USER]),
      settings: settings({ rules: [both], codeowners: "* @alice\n" }),
    });
    assert.equal(status(counted)["agent-no-self-review"], "fail");
  });

  it("reads only the files it needs to witness an agent's line (#129 review)", async () => {
    const rule = {
      type: "pull_request",
      parameters: { required_approving_review_count: 0, require_code_owner_review: true },
    };
    // A tree listing that counts the files read from it.
    const counted = (paths) => {
      const read = new Set();
      const value = new Proxy(paths, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) read.add(key);
          return Reflect.get(target, key, receiver);
        },
      });
      return { files: { value }, read };
    };
    const paths = ["src/index.mjs", ...Array.from({ length: 5000 }, (_, i) => `docs/page${i}.md`)];
    const at = async (codeowners, listing) =>
      status(
        await run({
          loadGrants: loaded([USER]),
          settings: settings({ rules: [rule], codeowners }),
          files: listing.files,
        })
      )["agent-no-self-review"];
    const witnessed = counted(paths);
    assert.equal(await at("* @alice\nsrc/ @agent-bot\n", witnessed), "fail");
    assert.equal(witnessed.read.size, 1, "the first file witnesses the agent's line: the scan stops there");
    const unneeded = counted(paths);
    assert.equal(await at("* @alice\n", unneeded), "pass");
    assert.equal(unneeded.read.size, 0, "no live line names an agent: nothing to witness");
    const overridden = counted(paths);
    assert.equal(await at("src/ @agent-bot\n* @alice\n", overridden), "pass");
    assert.equal(overridden.read.size, 0, "the agent's line is overridden: nothing to witness");
  });
});
