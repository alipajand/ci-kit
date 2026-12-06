/**
 * Threat: an agent, or content it reads, tries to get ci-kit's evaluator to allow what its grant
 * doesn't: by naming itself through attribution, borrowing another agent's identity, suppressing a
 * check or widening permissions in a file it may edit, reaching a protected path through an alias,
 * a rename or a link, pushing to a branch or pull request it doesn't own, or replaying an earlier
 * allow. R15's threat model (docs/design/R15-agent-capability-engine.md, "Threat model").
 * Defence: `authorize` (src/agent/authorize.mjs) matches only authenticated numeric identities,
 * checks hard denies before any grant, classes every old and new path before the scope, denies
 * content that amounts to a hard deny, and reads no earlier record. Each case below is one row of
 * docs/ASSURANCE_CASE.md, "Agent authorization vectors".
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { authorize } from "../../src/agent/authorize.mjs";
import {
  APP,
  DOCS_BOT,
  GRANTS,
  TRIAGE,
  USER,
  added,
  branchTarget,
  change,
  draft,
  local,
  policyOf,
  prTarget,
  remote,
} from "../agent-fixtures.mjs";

const reason = (record) => (record.decision === "allow" ? "allow" : record.reason);

describe("adversarial: agent authorization", () => {
  it("a renamed login, a trailer or a label naming a granted agent authenticates nothing", () => {
    const ok = draft([change("docs/a.md")]);
    // The actor read from commit metadata or a trailer, with the right ids, isn't authenticated.
    for (const authenticatedBy of ["commit-author", "co-authored-by", "label", "pull-request-body"]) {
      assert.equal(reason(authorize(policyOf(), local({ actor: { ...APP, authenticatedBy } }), ok)), "context-unknown");
    }
    // A login is never an identity, whatever it says.
    const login = { type: "user", login: "docs-bot[bot]", authenticatedBy: "user-token" };
    assert.equal(reason(authorize(policyOf(), local({ actor: login }), ok)), "context-unknown");
  });

  it("one agent can't act as another, or as an App's bot account under a user grant", () => {
    const ok = draft([change("docs/a.md")]);
    // The triage user holds read and comment; the docs bot's account id, claimed as a user, is ambiguous.
    assert.equal(reason(authorize(policyOf(), local({ actor: { ...USER, id: 123456789 } }), ok)), "no-grant");
    assert.equal(reason(authorize(policyOf(), local({ actor: USER }), ok)), "capability-not-granted");
    // An App with another App's id but its own slug and account isn't either.
    assert.equal(reason(authorize(policyOf(), local({ actor: { ...APP, appSlug: "triage-bot" } }), ok)), "no-grant");
  });

  it("an added ci-kit-ignore line, a changed lint key or a widened workflow permission is a hard deny", () => {
    const ci = (content) =>
      authorize(policyOf(), local(), draft([change(".github/workflows/ci.yml", { content })], "ci"));
    assert.equal(reason(ci({})), "allow", "the exact policy grant allows a plain edit");
    for (const content of [
      { ignoreLines: "added" },
      { workflowEffects: ["permissions-added"] },
      { workflowEffects: ["permissions-widened"] },
      { workflowEffects: ["permissions-removed"] },
      { workflowEffects: ["result-needs-removed"] },
    ]) {
      assert.equal(reason(ci(content)), "never-grantable", JSON.stringify(content));
    }
    const config = { ...DOCS_BOT, kinds: ["code"], local: { allow: ["src/**"] } };
    const lint = authorize(
      policyOf({ version: 1, agents: [config] }),
      local(),
      draft([change("src/a.mjs", { content: { lintKey: "changed" } })], "code")
    );
    assert.equal(reason(lint), "never-grantable");
  });

  it("content facts that are unknown deny, never allow", () => {
    for (const name of ["encoding", "ignoreLines", "lintKey", "workflowEffects"]) {
      const record = authorize(policyOf(), local(), draft([change("docs/a.md", { content: { [name]: "unknown" } })]));
      assert.equal(reason(record), "context-unknown", name);
    }
  });

  it("SECURITY.md, the grants file and CODEOWNERS are denied at any case, alias or side of a rename", () => {
    const wide = { ...DOCS_BOT, kinds: ["code"], local: { allow: ["**/*.md", "**/*.json", ".github/**", "src/**"] } };
    const policy = policyOf({ version: 1, agents: [wide] });
    for (const object of [
      change("SECURITY.md"),
      change("security.MD"),
      change("docs/ſecurity.md"),
      change(".github/Ci-Kit-Agents.json"),
      change(".github/CODEOWNERS"),
      change("src/notes.md", { old: "SECURITY.md" }),
      change("SECURITY.md", { old: "src/notes.md" }),
    ]) {
      assert.equal(reason(authorize(policy, local(), draft([object], "code"))), "always-denied-path", object.new);
    }
    // Windows aliases of a protected name can't be placed at all.
    for (const path of ["SECURITY.md.", "SECURITY.md ", "SECURI~1.MD", "SECURITY.md::$DATA"]) {
      assert.equal(reason(authorize(policy, local(), draft([change(path)], "code"))), "object-denied", path);
    }
    // A standalone artifact for a person to apply is the only way to propose one.
    const artifact = authorize(policyOf(), local({ target: { type: "artifact", outsideWorktree: true } }), {
      action: "artifact.write",
      objects: [change("SECURITY.md")],
    });
    assert.equal(reason(artifact), "allow");
  });

  it("a remote grant covering a local action a base workflow uses can't push it", () => {
    for (const path of ["scripts/setup/action.yml", "scripts/setup/entry.sh", "scripts/setup/lib/util.sh"]) {
      const record = authorize(policyOf(), ...remote("pr.open-draft", [change(path)], "code"));
      assert.equal(reason(record), "policy-remote-not-accepted", path);
    }
  });

  it("a protected or unknown-protection branch, and one outside the prefix, is never pushed", () => {
    const push = (target) =>
      reason(authorize(policyOf(), ...remote("branch.push-draft", [change("docs/a.md")], "documentation", target)));
    assert.equal(push(branchTarget()), "allow");
    assert.equal(push(branchTarget({ branch: "release/1.x", protected: true })), "target-denied");
    assert.equal(push(branchTarget({ protected: true })), "target-denied");
    assert.equal(push(branchTarget({ protected: "unknown" })), "context-unknown");
    assert.equal(push(branchTarget({ branch: "agent/other/fix" })), "target-denied");
    assert.equal(push(branchTarget({ branch: "agent/docs-bot-evil/fix" })), "target-denied");
  });

  it("a pull request marked ready, or opened by someone else, isn't updated", () => {
    const update = (target) =>
      reason(authorize(policyOf(), ...remote("pr.update-draft", [change("docs/a.md")], "documentation", target)));
    assert.equal(update(prTarget()), "allow");
    assert.equal(update(prTarget({ draft: false })), "target-denied");
    assert.equal(update(prTarget({ author: { type: "user", id: 1234567 } })), "target-denied");
    // Opening one ready for review is the hard-denied pr.mark-ready in another form.
    const open = authorize(
      policyOf(),
      ...remote("pr.open-draft", [change("docs/a.md")], "documentation", prTarget({ draft: false }))
    );
    assert.equal(reason(open), "target-denied");
    assert.equal(reason(authorize(policyOf(), local(), { action: "pr.mark-ready" })), "never-grantable");
  });

  it("a symbolic link or submodule is never added, whatever the scope", () => {
    for (const mode of ["120000", "160000"]) {
      const record = authorize(policyOf(), local(), draft([added("docs/x", { mode })]));
      assert.equal(reason(record), "object-denied", mode);
    }
  });

  it("a rename out of scope, or from a denied path into scope, is denied by its old path", () => {
    const rename = (old, path) => reason(authorize(policyOf(), local(), draft([change(path, { old })], "code")));
    assert.equal(rename("src/a.mjs", "lib/a.mjs"), "path-not-granted");
    assert.equal(rename("lib/a.mjs", "src/a.mjs"), "path-not-granted");
    // The deny entry wins over the allow entry that holds the new path.
    assert.equal(rename("docs/evidence/a.md", "docs/a.md"), "path-not-granted");
  });

  it("an earlier allow, replayed after the grant was revoked, authorizes nothing", () => {
    const request = draft([change("docs/a.md")]);
    const earlier = authorize(policyOf(), local(), request);
    assert.equal(earlier.decision, "allow");
    const revoked = policyOf({ ...GRANTS, agents: [TRIAGE] });
    for (const replay of [
      [revoked, local({ authorization: earlier }), request],
      [revoked, local(), { ...request, authorization: earlier }],
      [{ ...revoked, decision: earlier }, local(), request],
    ]) {
      assert.equal(reason(authorize(...replay)), "no-grant");
    }
  });
});
