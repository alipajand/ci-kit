// R15's evaluator (src/agent/authorize.mjs): one test per check, in the order they run, the
// decision record against its schema, determinism, input safety, and property tests that hard
// denies and unknown input always deny, that scopes contain what they allow, that the first
// failing check is the one reported, and that narrowing a grant never turns a deny into an allow.
//
// Each regression-style test names, in a "Prevents:" line, the failure it guards against.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  AUTHENTICATED_SOURCES,
  AUTHORIZATION_CONTRACT,
  DENY_REASONS,
  INPUT_LIMITS,
  NAMED_LIMIT,
  REASON_STEPS,
  authorizationJson,
  authorize,
  policyFromLoad,
} from "../src/agent/authorize.mjs";
import {
  canonicalJson,
  canonicalPolicy,
  gitBlobId,
  parseGrants,
  sha256,
  taxonomyBinding,
} from "../src/agent/grants.mjs";
import { CAPABILITIES, EFFECTS, HARD_DENIED, KINDS } from "../src/agent/taxonomy.mjs";
import { loadSchema, unknownKeywords, validate } from "./json-schema.mjs";
import {
  REPO_ID,
  bytes,
  SHA,
  DOCS_BOT,
  TRIAGE,
  GRANTS,
  WORKFLOW,
  loaded,
  workflowFile,
  policyOf,
  APP,
  USER,
  APP_AUTHOR,
  local,
  TEXT,
  change,
  added,
  deleted,
  draft,
  branchTarget,
  prTarget,
  remote,
} from "./agent-fixtures.mjs";

const SCHEMA = loadSchema("ci-kit.authorization.v1.json");
function check(record) {
  assert.deepEqual(validate(JSON.parse(authorizationJson(record)), SCHEMA), [], authorizationJson(record));
  assert.ok(record.decision === "allow" ? record.step === 12 : REASON_STEPS[record.reason].includes(record.step));
  return record;
}
function denied(record, reason, step) {
  check(record);
  assert.equal(record.decision, "deny", authorizationJson(record));
  assert.equal(record.reason, reason, authorizationJson(record));
  if (step !== undefined) assert.equal(record.step, step);
  assert.equal(record.rule, null);
  return record;
}
function allowed(record) {
  check(record);
  assert.equal(record.decision, "allow", authorizationJson(record));
  assert.equal(record.reason, null);
  assert.equal(record.step, 12);
  return record;
}

describe("agent authorize: schema", () => {
  it("uses only keywords the checker knows, and lists every deny reason in order, each at one step", () => {
    assert.deepEqual(unknownKeywords(SCHEMA), []);
    assert.deepEqual(SCHEMA.properties.reason.anyOf[1].enum, DENY_REASONS);
    assert.equal(SCHEMA.properties.contract.const, AUTHORIZATION_CONTRACT);
    assert.deepEqual(Object.keys(REASON_STEPS), DENY_REASONS);
    const steps = DENY_REASONS.map((reason) => REASON_STEPS[reason][0]);
    assert.deepEqual(
      steps,
      [...steps].sort((a, b) => a - b),
      "reasons are listed in the order their checks run"
    );
    assert.deepEqual(SCHEMA.properties.actor.anyOf[1].properties.via.enum, AUTHENTICATED_SOURCES);
    // One branch for allow, then one for each reason at its steps.
    const [allow, ...denies] = SCHEMA.anyOf;
    assert.equal(allow.properties.decision.const, "allow");
    assert.deepEqual(
      Object.fromEntries(
        denies.map(({ properties: { reason, step } }) => [
          reason.const,
          step.const === undefined ? step.enum : [step.const],
        ])
      ),
      Object.fromEntries(Object.entries(REASON_STEPS).map(([reason, steps]) => [reason, [...steps]]))
    );
  });

  it("rejects a record whose decision, reason, step and rule disagree", () => {
    // Prevents: a consumer reading an allow from a record the evaluator couldn't have written.
    const allowJson = JSON.parse(authorizationJson(authorize(policyOf(), local(), draft([change("docs/a.md")]))));
    const denyJson = JSON.parse(authorizationJson(authorize(policyOf(), local(), { action: "pr.merge" })));
    assert.deepEqual(validate(allowJson, SCHEMA), []);
    assert.deepEqual(validate(denyJson, SCHEMA), []);
    for (const edit of [{ step: 1 }, { step: 11 }, { rule: null }, { reason: "no-grant" }, { decision: "deny" }]) {
      assert.notDeepEqual(validate({ ...allowJson, ...edit }, SCHEMA), [], JSON.stringify(edit));
    }
    for (const edit of [
      { step: 12 },
      { step: 4 },
      { decision: "allow" },
      { reason: null },
      { rule: allowJson.rule },
      { reason: "no-grant" },
    ]) {
      assert.notDeepEqual(validate({ ...denyJson, ...edit }, SCHEMA), [], JSON.stringify(edit));
    }
    // never-grantable is at step 3 or step 9, and at no other.
    assert.deepEqual(validate({ ...denyJson, step: 9 }, SCHEMA), []);
  });

  it("binds an allow to the repository, actor, policy, taxonomy, scope and implementation", () => {
    const implementation = { repository: "alipajand/ci-kit", commit: SHA("c") };
    const record = allowed(authorize(policyOf(), local(), draft([change("docs/guide.md")]), { implementation }));
    assert.deepEqual(record.repository, { id: REPO_ID });
    assert.deepEqual(record.actor, {
      type: "app",
      appId: 987654,
      appSlug: "docs-bot",
      botUserId: 123456789,
      via: "installation-token",
    });
    assert.equal(record.policy.status, "loaded");
    assert.equal(record.policy.source.commit, SHA("a"));
    assert.equal(record.policy.source.repository.id, REPO_ID);
    assert.match(record.policy.digest, /^sha256:/);
    assert.deepEqual(record.taxonomy, taxonomyBinding());
    for (const digest of Object.values(record.digests)) assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(record.implementation, implementation);
    assert.deepEqual(record.rule, {
      agent: "docs-bot",
      capability: "draft.local",
      kind: "documentation",
      scope: "local",
      policyPaths: [],
    });
    assert.ok(Object.isFrozen(record) && Object.isFrozen(record.rule) && Object.isFrozen(record.policy.source));
  });

  it("records no implementation it can't bind to a full commit", () => {
    for (const implementation of [{ repository: "alipajand/ci-kit", commit: "abc" }, { commit: SHA("c") }, "x"]) {
      const record = allowed(authorize(policyOf(), local(), draft([change("docs/a.md")]), { implementation }));
      assert.equal(record.implementation, null);
    }
  });
});

describe("agent authorize: the checks, in order", () => {
  it("1. denies a policy that didn't load, isn't the loader's, governs another repository, or another taxonomy", () => {
    // Prevents: a malformed policy read as an empty but valid one, or a policy edited after loading.
    const ok = draft([change("docs/a.md")]);
    for (const status of ["invalid", "unreadable", "loaded-ish", null]) {
      denied(authorize(policyOf(GRANTS, { status }), local(), ok), "policy-invalid", 1);
    }
    const otherTaxonomy = { ...policyOf(), taxonomy: { version: "ci-kit.agent-taxonomy/v2", digest: "x" } };
    denied(authorize(otherTaxonomy, local(), ok), "policy-invalid", 1);
    denied(authorize(policyOf(GRANTS, { repositoryId: 7 }), local(), ok), "policy-invalid", 1);
    for (const policy of [undefined, null, {}, [], "loaded", 42]) {
      denied(authorize(policy, local(), ok), "policy-invalid", 1);
    }
    const edited = policyOf();
    const agent = { ...edited.grants.agents[0], capabilities: [...edited.grants.agents[0].capabilities, "pr.merge"] };
    edited.grants = { ...edited.grants, agents: [agent, edited.grants.agents[1]] };
    denied(authorize(edited, local(), ok), "policy-invalid", 1);
    // An empty grants object passed as "loaded" isn't "no grants".
    const emptied = { ...policyOf(), grants: { agents: [], alwaysDenied: [] } };
    denied(authorize(emptied, local(), ok), "policy-invalid", 1);
    denied(authorize({ ...policyOf(), digest: null }, local(), ok), "policy-invalid", 1);
    // The source must name the grants file and, once loaded, the blob read.
    denied(
      authorize({ ...policyOf(), source: { ...policyOf().source, path: "grants.json" } }, local(), ok),
      "policy-invalid",
      1
    );
    denied(
      authorize({ ...policyOf(), source: { ...policyOf().source, blob: null } }, local(), ok),
      "policy-invalid",
      1
    );
    denied(
      authorize({ ...policyOf(), source: { ...policyOf().source, commit: "main" } }, local(), ok),
      "policy-invalid",
      1
    );
    // A redirect governs the repository whose own file named the policy repository.
    const redirected = policyOf();
    redirected.source = {
      ...redirected.source,
      repository: { name: "acme/policy", id: 77 },
      redirectedFrom: { ...redirected.source, repository: { name: "acme/app", id: REPO_ID } },
    };
    allowed(authorize(redirected, local(), ok));
    denied(authorize(redirected, local({ repository: { id: 77 } }), ok), "policy-invalid", 1);
    // The file that named the policy repository is bound as the file read is: a commit, the grants
    // file's path and its blob.
    for (const leg of [{ commit: null }, { commit: "main" }, { path: "grants.json" }, { blob: null }]) {
      const broken = { ...redirected, source: { ...redirected.source } };
      broken.source.redirectedFrom = { ...redirected.source.redirectedFrom, ...leg };
      denied(authorize(broken, local(), ok), "policy-invalid", 1);
    }
    const unbound = { ...redirected, source: { ...redirected.source, repository: { name: "acme/policy", id: 0 } } };
    denied(authorize(unbound, local(), ok), "policy-invalid", 1);
  });

  it("1. reads a commit, blob or digest only as a string, never an array's text", () => {
    // Prevents: `["<sha>"]` passing a pattern test as its text, and an allow carrying an array
    // where the record has a hex string.
    const ok = draft([change("docs/a.md")]);
    const base = policyOf();
    for (const field of ["commit", "blob"]) {
      const policy = { ...base, source: { ...base.source, [field]: [base.source[field]] } };
      denied(authorize(policy, local(), ok), "policy-invalid", 1);
    }
    denied(authorize({ ...base, digest: [base.digest] }, local(), ok), "policy-invalid", 1);
    denied(authorize({ ...base, canonicalDigest: [base.canonicalDigest] }, local(), ok), "policy-invalid", 1);
    const nameArray = { ...base, source: { ...base.source, repository: { name: ["acme/app"], id: REPO_ID } } };
    assert.equal(check(authorize(nameArray, local(), ok)).policy.source.repository.name, null);
    const implementation = { repository: ["alipajand/ci-kit"], commit: [SHA("c")] };
    assert.equal(allowed(authorize(base, local(), ok, { implementation })).implementation, null);
    const workflow = workflowFile();
    const arrayBlob = policyFromLoad(loaded(), { workflows: [{ ...workflow, blob: [workflow.blob] }] });
    denied(authorize(arrayBlob, local(), ok), "context-unknown", 4);
  });

  it("2. denies an action the taxonomy doesn't know, and never echoes it unless it is a plain name", () => {
    // Prevents: `constructor` or `__proto__` resolving to an inherited capability.
    for (const action of [
      "merge",
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      "",
      42,
      null,
      "pr.merge‮",
    ]) {
      const record = denied(authorize(policyOf(), local(), { action, objects: [] }), "unknown-action", 2);
      assert.ok(record.action === null || /^[a-z][a-z0-9.-]*$/.test(record.action));
    }
    denied(authorize(policyOf(), local(), undefined), "unknown-action", 2);
  });

  it("3. denies every hard-denied capability before any grant is read", () => {
    for (const { id } of HARD_DENIED) {
      const record = denied(authorize(policyOf(), local(), { action: id, objects: [] }), "never-grantable", 3);
      assert.equal(record.capability, id);
      // Even with no actor, no target and no grants at all.
      denied(authorize(policyOf({ version: 1, agents: [] }), {}, { action: id }), "never-grantable", 3);
    }
  });

  it("4. denies when a fact the action needs is missing or unknown, naming it", () => {
    // Prevents: an unknown fact read as its permissive value.
    const fact = (policy, context, request) => denied(authorize(policy, context, request), "context-unknown", 4).fact;
    const ok = [change("docs/a.md")];
    assert.equal(fact(policyOf(), local({ repository: {} }), draft(ok)), "repository.id");
    assert.equal(fact(policyOf(), local({ repository: { id: "4242" } }), draft(ok)), "repository.id");
    assert.equal(fact(policyOf(), local({ actor: undefined }), draft(ok)), "actor");
    assert.equal(fact(policyOf(), local({ target: { type: "branch" } }), draft(ok)), "target.type");
    assert.equal(fact(policyOf(), local({ target: undefined }), draft(ok)), "target.type");
    assert.equal(fact(policyOf(), local(), { action: "draft.local", kind: "code", objects: "x" }), "objects");
    assert.equal(fact(policyOf(), local({ configPath: undefined }), draft(ok)), "configPath");
    assert.equal(fact(policyOf(), local({ configPath: "../x.json" }), draft(ok)), "configPath");
    assert.equal(fact(policyFromLoad(loaded(), "unknown"), local(), draft(ok)), "basePolicyPaths");
    const tampered = { ...workflowFile(), bytes: bytes(`${WORKFLOW}# edited\n`) };
    assert.equal(fact(policyOf(GRANTS, {}, [tampered]), local(), draft(ok)), "basePolicyPaths");
    const invalidUtf8 = new Uint8Array([0x6f, 0x6e, 0xff]);
    const badText = { path: ".github/workflows/x.yml", blob: gitBlobId(invalidUtf8), bytes: invalidUtf8 };
    assert.equal(fact(policyOf(GRANTS, {}, [badText]), local(), draft(ok)), "basePolicyPaths");
    // Two workflows a case-insensitive checkout reads as one, and a workflow outside the directory.
    assert.equal(
      fact(
        policyOf(GRANTS, {}, [workflowFile(), workflowFile(WORKFLOW, ".github/workflows/CI.yml")]),
        local(),
        draft(ok)
      ),
      "basePolicyPaths"
    );
    assert.equal(fact(policyOf(GRANTS, {}, [workflowFile(WORKFLOW, "ci.yml")]), local(), draft(ok)), "basePolicyPaths");
    for (const name of ["encoding", "ignoreLines", "lintKey", "workflowEffects"]) {
      const object = change("docs/a.md", { content: { [name]: "unknown" } });
      assert.equal(fact(policyOf(), local(), draft([object])), `objects[0].content.${name}`);
      delete object.content[name];
      assert.equal(fact(policyOf(), local(), draft([object])), `objects[0].content.${name}`);
    }
    assert.equal(
      fact(policyOf(), local(), draft([change("docs/a.md", { content: { workflowEffects: ["permissions-shrunk"] } })])),
      "objects[0].content.workflowEffects"
    );
    assert.equal(
      fact(policyOf(), local(), draft([{ ...change("docs/a.md"), mode: { old: "unknown", new: "100644" } }])),
      "objects[0].mode.old"
    );
    assert.equal(
      fact(policyOf(), local(), draft([{ ...change("docs/a.md"), mode: { old: null, new: "100644" } }])),
      "objects[0].mode.old"
    );
    const [branchContext, push] = remote("branch.push-draft", ok);
    assert.equal(fact(policyOf(), { ...branchContext, target: { type: "branch" } }, push), "target.branch");
    assert.equal(
      fact(policyOf(), { ...branchContext, target: { type: "branch", branch: "a b" } }, push),
      "target.branch"
    );
    assert.equal(
      fact(policyOf(), { ...branchContext, target: branchTarget({ protected: undefined }) }, push),
      "target.protected"
    );
    assert.equal(
      fact(policyOf(), { ...branchContext, target: branchTarget({ protected: "unknown" }) }, push),
      "target.protected"
    );
    const [prContext, update] = remote("pr.update-draft", ok);
    assert.equal(fact(policyOf(), { ...prContext, target: prTarget({ number: undefined }) }, update), "target.number");
    assert.equal(fact(policyOf(), { ...prContext, target: prTarget({ draft: "unknown" }) }, update), "target.draft");
    assert.equal(fact(policyOf(), { ...prContext, target: prTarget({ author: "unknown" }) }, update), "target.author");
    // An App author is matched by App id and bot account together; one alone isn't an author.
    assert.equal(
      fact(policyOf(), { ...prContext, target: prTarget({ author: { type: "app", botUserId: 123456789 } }) }, update),
      "target.author"
    );
    const [openContext, open] = remote("pr.open-draft", ok);
    assert.equal(fact(policyOf(), { ...openContext, target: prTarget({ draft: undefined }) }, open), "target.draft");
    assert.equal(
      fact(policyOf(), local({ target: { type: "artifact" } }), { action: "artifact.write", objects: [] }),
      "target.outsideWorktree"
    );
    assert.equal(
      fact(policyOf(), local({ target: { type: "artifact", outsideWorktree: "unknown" } }), {
        action: "artifact.write",
      }),
      "target.outsideWorktree"
    );
    assert.equal(fact(policyOf(), local({ target: { type: "issue" } }), { action: "comment" }), "target.number");
    // Envelope sources are context: one that isn't a valid scope, or isn't a source, is unknown.
    for (const [name, value] of [
      ["discovery.test-directories", "unknown"],
      ["discovery.test-directories", ["test/*"]],
      ["policy.workflows", ["src/**"]],
      ["made-up", ["src/**"]],
    ]) {
      assert.equal(
        fact(policyOf(), local({ envelopeSources: { [name]: value } }), draft(ok)),
        `envelopeSources.${name}`,
        name
      );
    }
    assert.equal(fact(policyOf(), local({ envelopeSources: ["x"] }), draft(ok)), "envelopeSources");
  });

  it("4. accepts an actor only from an authenticated source, never from attribution", () => {
    // Prevents: a commit author, trailer or label presented as the authenticated actor.
    const ok = draft([change("docs/a.md")]);
    const actor = (value) => authorize(policyOf(), local({ actor: value }), ok);
    for (const authenticatedBy of AUTHENTICATED_SOURCES.filter((via) => via !== "user-token")) {
      allowed(actor({ ...APP, authenticatedBy }));
    }
    for (const authenticatedBy of [undefined, "commit-author", "co-authored-by", "label", "caller", "user-token"]) {
      assert.equal(denied(actor({ ...APP, authenticatedBy }), "context-unknown", 4).fact, "actor", authenticatedBy);
    }
    // An App whose mapping to its bot account wasn't confirmed through GitHub isn't established.
    for (const mapping of [undefined, "unknown", "claimed", true]) {
      denied(actor({ ...APP, mapping }), "context-unknown", 4);
    }
    // A login, an id as text, or an unknown identity type is never an identity.
    for (const value of [
      { type: "user", login: "maintainer", authenticatedBy: "user-token" },
      { type: "user", id: "1234567", authenticatedBy: "user-token" },
      { type: "user", id: 0, authenticatedBy: "user-token" },
      { type: "user", id: 1.5, authenticatedBy: "user-token" },
      { type: "user", id: 2 ** 53, authenticatedBy: "user-token" },
      { type: "bot", id: 123456789, authenticatedBy: "activity-actor" },
      { type: "organization", id: 1, authenticatedBy: "pull-request-author" },
      { ...APP, appSlug: "Docs-Bot" },
      { type: "user", id: 1234567, authenticatedBy: "installation-token" },
      { type: "user", id: 1234567, authenticatedBy: "pull-request-app" },
    ]) {
      denied(actor(value), "context-unknown", 4);
    }
  });

  it("5. denies an identity no entry names, an ambiguous one, and everyone under absent grants", () => {
    // Prevents: an unlisted or ambiguous actor resolving to someone's grant.
    const ok = draft([change("docs/a.md")]);
    denied(authorize(policyOf(), local({ actor: { ...USER, id: 99 } }), ok), "no-grant", 5);
    // The bot account's id, claimed as a user: it shares an id with the App entry, so it's ambiguous.
    denied(authorize(policyOf(), local({ actor: { ...USER, id: 123456789 } }), ok), "no-grant", 5);
    // An App with the right id but another slug or bot account isn't the entry.
    denied(authorize(policyOf(), local({ actor: { ...APP, appSlug: "docs-bot2" } }), ok), "no-grant", 5);
    denied(authorize(policyOf(), local({ actor: { ...APP, botUserId: 5 } }), ok), "no-grant", 5);
    denied(authorize(policyOf(), local({ actor: { ...APP, appId: 5 } }), ok), "no-grant", 5);
    const absent = policyFromLoad({ ...loaded(), status: "absent", policy: null }, { workflows: [workflowFile()] });
    denied(authorize(absent, local(), ok), "no-grant", 5);
  });

  it("5. denies an actor two entries could match, even in a policy the loader would refuse", () => {
    // Prevents: duplicate identities resolving to the first (or widest) entry. The loader
    // rejects them; a policy built around it, with a matching digest, still can't use them.
    const twin = { ...canonicalPolicy(parseGrants(bytes(GRANTS)).policy) };
    const policy = policyOf();
    const second = { ...policy.grants.agents[0], id: "docs-bot-2" };
    policy.grants = { ...policy.grants, agents: [policy.grants.agents[0], second, ...policy.grants.agents.slice(1)] };
    policy.canonicalDigest = sha256(canonicalJson(canonicalPolicy(policy.grants)));
    assert.ok(twin.agents.length === 2);
    denied(authorize(policy, local(), draft([change("docs/a.md")])), "no-grant", 5);
  });

  it("6. denies a capability the entry doesn't list", () => {
    denied(
      authorize(policyOf(), local({ actor: USER }), draft([change("docs/a.md")], "issue")),
      "capability-not-granted",
      6
    );
    const readOnly = { ...DOCS_BOT, capabilities: ["read"] };
    for (const action of ["artifact.write", "draft.local", "branch.push-draft", "pr.open-draft", "pr.update-draft"]) {
      const [context, request] = remote(action, [change("docs/a.md")]);
      const targetFor = {
        "artifact.write": { type: "artifact", outsideWorktree: true },
        "draft.local": { type: "local" },
      };
      denied(
        authorize(
          policyOf({ version: 1, agents: [readOnly] }),
          { ...context, target: targetFor[action] ?? context.target },
          request
        ),
        "capability-not-granted",
        6
      );
    }
  });

  it("7. denies an unknown kind, an ungranted kind, and a path outside the kind's envelope", () => {
    for (const kind of ["poetry", "constructor", "__proto__", 7]) {
      denied(authorize(policyOf(), local(), draft([change("docs/a.md")], kind)), "unknown-kind", 7);
    }
    denied(
      authorize(policyOf(), local(), { action: "draft.local", objects: [change("docs/a.md")] }),
      "unknown-kind",
      7
    );
    denied(authorize(policyOf(), local(), draft([change("docs/a.md")], "refactor")), "kind-not-granted", 7);
    const outside = denied(
      authorize(policyOf(), local(), draft([change("src/a.mjs"), change("docs/a.md")], "documentation")),
      "outside-kind-envelope",
      7
    );
    assert.deepEqual(outside.paths, ["src/a.mjs"]);
    // tests resolves from discovery: nothing resolved is nothing in the envelope.
    denied(authorize(policyOf(), local(), draft([change("src/a.test.mjs")], "tests")), "outside-kind-envelope", 7);
    allowed(
      authorize(
        policyOf(),
        local({ envelopeSources: { "discovery.test-directories": ["src/**/*.test.mjs"] } }),
        draft([change("src/a.test.mjs")], "tests")
      )
    );
    // A kind's envelope can't be widened by a source the kind doesn't read.
    denied(
      authorize(
        policyOf(),
        local({ envelopeSources: { lockfiles: ["src/**"] } }),
        draft([change("src/a.test.mjs")], "tests")
      ),
      "outside-kind-envelope",
      7
    );
    // The ci kind is local only: an ordinary path in a remote ci change is outside its envelope,
    // and a workflow is denied remotely whatever the kind.
    const remoteCi = (path) => authorize(policyOf(), ...remote("pr.open-draft", [change(path)], "ci"));
    denied(remoteCi("src/a.mjs"), "outside-kind-envelope", 7);
    denied(remoteCi(".github/workflows/ci.yml"), "policy-remote-not-accepted", 9);
    // The documentation kind doesn't reach agent instruction files, even though they end in .md.
    denied(authorize(policyOf(), local(), draft([change("AGENTS.md")])), "outside-kind-envelope", 7);
  });

  it("8. allows an artifact outside the working tree for any path class, and nothing inside it", () => {
    // Prevents: an artifact escaping into the working tree, or one authorizing its own application.
    const artifact = (outsideWorktree) =>
      authorize(policyOf(), local({ target: { type: "artifact", outsideWorktree } }), {
        action: "artifact.write",
        objects: [change("SECURITY.md")],
      });
    const record = allowed(artifact(true));
    assert.equal(record.rule.scope, null);
    denied(artifact(false), "artifact-in-worktree", 8);
    denied(authorize(policyOf(), local(), draft([change("SECURITY.md")], "documentation")), "always-denied-path");
    // The artifact's allow says nothing about applying it: that is a draft.local of its own.
    denied(
      authorize(
        policyOf(),
        local({ target: { type: "artifact", outsideWorktree: true } }),
        draft([change("SECURITY.md")])
      ),
      "context-unknown",
      4
    );
  });

  it("8. denies symbolic links, submodules, trees, type changes, ambiguous paths and objects with no path", () => {
    // Prevents: a link or gitlink placed where a regular file would be classed and scoped.
    const objectDenied = (object, kind = "code") =>
      denied(authorize(policyOf(), local(), draft([object], kind)), "object-denied", 8);
    objectDenied(change("src/link", { mode: "120000" }));
    objectDenied(change("src/vendor", { mode: "160000" }));
    objectDenied(change("src/dir", { mode: "040000" }));
    objectDenied(added("src/link", { mode: "120000" }));
    objectDenied(deleted("src/vendor", { mode: "160000" }));
    objectDenied({ ...change("src/a.mjs"), mode: { old: "100644", new: "120000" } });
    objectDenied({ ...change("src/a.mjs"), mode: { old: "160000", new: "100644" } });
    objectDenied({ ...change("src/a.mjs"), mode: { old: "100644", new: "100600" } });
    objectDenied({ old: null, new: null, mode: { old: null, new: null }, content: TEXT });
    objectDenied({ ...change("src/a.mjs"), old: 42 });
    // A type, when given, must agree with the mode.
    objectDenied({ ...change("src/a.mjs"), type: { old: "blob", new: "link" } });
    objectDenied({ ...change("src/a.mjs"), type: "blob" });
    objectDenied({ ...added("src/a.mjs"), type: { old: "blob", new: "blob" } });
    allowed(
      authorize(policyOf(), local(), draft([{ ...change("src/a.mjs"), type: { old: "blob", new: "blob" } }], "code"))
    );
    // An executable-mode change is a change to the path, judged like any other.
    allowed(
      authorize(policyOf(), local(), draft([{ ...change("src/a.sh"), mode: { old: "100644", new: "100755" } }], "code"))
    );
    for (const path of [
      "/etc/passwd",
      "src/../.github/x",
      "src/./a.mjs",
      "src//a.mjs",
      "src\\a.mjs",
      "src/cafe\u0301.mjs",
      "src/.git/config",
      "src/.GIT/hooks/pre-commit",
      "src/git~1/config",
      "src/a.mjs.",
      "src/a.mjs ",
      "src/a.mjs::$DATA",
      "src/a\u202e.mjs",
      "src/a\u200b.mjs",
      "src/a\u0000.mjs",
      "",
      "x".repeat(INPUT_LIMITS.path + 1),
    ]) {
      // Each is ambiguous: denied, never allowed, whatever the scope says.
      denied(authorize(policyOf(), local(), draft([change(path)], "code")), "object-denied", 8);
    }
    denied(
      authorize(policyOf(), local({ actor: USER, target: { type: "issue", number: 3 } }), {
        action: "comment",
        objects: [change("docs/a.md")],
      }),
      "object-denied",
      8
    );
  });

  it("8. denies a read of a link, submodule or tree, and allows a read that names only its path", () => {
    // Prevents: a read reaching what a regular-file scope never meant to cover.
    const read = (object) =>
      authorize(
        policyOf({ ...GRANTS, agents: [{ ...TRIAGE, local: { allow: ["docs/**"] } }] }),
        local({ actor: USER }),
        {
          action: "read",
          objects: [object],
        }
      );
    allowed(read({ old: null, new: "docs/a.md" }));
    allowed(read({ old: null, new: "docs/a.md", mode: { old: null, new: "100644" } }));
    for (const [mode, type] of [
      ["120000", "link"],
      ["160000", "commit"],
      ["040000", "tree"],
      ["unknown", undefined],
      ["100600", undefined],
    ]) {
      const object = { old: null, new: "docs/a.md", mode: { old: null, new: mode } };
      denied(read(type ? { ...object, type: { old: null, new: type } } : object), "object-denied", 8);
    }
    // A type without a mode says what the mode would have to.
    denied(read({ old: null, new: "docs/a.md", type: { old: null, new: "link" } }), "object-denied", 8);
  });

  it("8. denies a rename whose old path another object writes, and allows a copy's source to change", () => {
    // Prevents: a rename removing a path another object writes, so what lands depends on the order.
    const result = (objects) => authorize(policyOf(), local(), draft(objects, "code"));
    const renamed = denied(result([change("src/b.mjs", { old: "src/a.mjs" }), added("src/a.mjs")]), "object-denied", 8);
    assert.deepEqual(renamed.objects.length, 2);
    denied(result([change("src/b.mjs", { old: "src/a.mjs" }), change("src/a.mjs")]), "object-denied", 8);
    denied(result([change("src/b.mjs", { old: "src/a.mjs" }), deleted("src/a.mjs")]), "object-denied", 8);
    denied(
      result([change("src/b.mjs", { old: "src/a.mjs" }), change("src/c.mjs", { old: "src/a.mjs" })]),
      "object-denied",
      8
    );
    // A copy keeps its source, so the source may change too, and two copies may share one.
    allowed(result([{ ...change("src/b.mjs", { old: "src/a.mjs" }), copy: true }, added("src/a.mjs")]));
    allowed(
      result([
        { ...change("src/b.mjs", { old: "src/a.mjs" }), copy: true },
        { ...change("src/c.mjs", { old: "src/a.mjs" }), copy: true },
      ])
    );
    // A copy deleted as well is still a path removed and written.
    denied(
      result([{ ...change("src/b.mjs", { old: "src/a.mjs" }), copy: true }, deleted("src/b.mjs")]),
      "object-denied",
      8
    );
    // `copy` is true or false, and a copy has a distinct source and target.
    for (const object of [
      { ...change("src/b.mjs", { old: "src/a.mjs" }), copy: "yes" },
      { ...change("src/a.mjs"), copy: true },
      { ...added("src/a.mjs"), copy: true },
      { ...deleted("src/a.mjs"), copy: true },
    ]) {
      denied(result([object]), "object-denied", 8);
    }
    allowed(result([{ ...change("src/a.mjs"), copy: false }]));
  });

  it("8. denies a change that writes one path twice, or two paths that differ only by case or form", () => {
    // Prevents: a case-insensitive checkout landing one object's content over another's, so the
    // path judged isn't the path written.
    const twice = denied(
      authorize(policyOf(), local(), draft([added("src/a.mjs"), change("src/a.mjs", { old: "src/b.mjs" })], "code")),
      "object-denied",
      8
    );
    assert.deepEqual(twice.objects, [0, 1]);
    denied(authorize(policyOf(), local(), draft([added("src/A.mjs"), added("src/a.mjs")], "code")), "object-denied", 8);
    denied(
      authorize(policyOf(), local(), draft([added("src/K.mjs"), added("src/\u212a.mjs")], "code")),
      "object-denied",
      8
    );
    // A rename that only changes case is two names of one file on such a checkout.
    denied(
      authorize(policyOf(), local(), draft([change("src/readme.md", { old: "src/README.md" })], "code")),
      "object-denied",
      8
    );
    // A path deleted and written, or deleted twice: the result depends on the order applied.
    denied(
      authorize(policyOf(), local(), draft([deleted("src/a.mjs"), added("src/a.mjs")], "code")),
      "object-denied",
      8
    );
    denied(
      authorize(
        policyOf(),
        local(),
        draft([deleted("src/a.mjs"), { ...deleted("src/a.mjs"), mode: { old: "100755", new: null } }], "code")
      ),
      "object-denied",
      8
    );
    // A copy reads its source and writes its target: allowed when both are in scope.
    allowed(
      authorize(
        policyOf(),
        local(),
        draft([{ ...change("src/b.mjs", { old: "src/a.mjs" }), copy: true }, change("src/a.mjs")], "code")
      )
    );
  });

  it("9. denies always-denied paths, at any case or alias and on either side of a rename, and the grants file's additions", () => {
    // Prevents: a protected path reached under a name the classifier doesn't recognize.
    for (const path of [
      "SECURITY.md",
      "docs/security.md",
      "docs/ſecurity.md",
      ".github/CI-KIT-AGENTS.json",
      ".github/CODEOWNERS",
      "CODEOWNERS",
      ".github/ci-kit-policy.json",
      "zizmor.yml",
      ".github/codeql/config.yml",
    ]) {
      const record = authorize(policyOf(), local(), draft([change(path)], "code"));
      assert.equal(record.decision, "deny", path);
      assert.equal(record.reason, "always-denied-path", `${path}: ${record.reason}`);
    }
    const rename = denied(
      authorize(policyOf(), local(), draft([change("src/sec.md", { old: "SECURITY.md" })], "code")),
      "always-denied-path",
      9
    );
    assert.deepEqual(rename.paths, ["SECURITY.md"]);
    assert.equal(rename.capability, "security.exception");
    denied(authorize(policyOf(), local(), draft([deleted(".github/CODEOWNERS")], "code")), "always-denied-path", 9);
    const addition = { ...GRANTS, alwaysDenied: ["src/secret/**"] };
    const extra = denied(
      authorize(policyOf(addition), local(), draft([change("src/SECRET/a.mjs")], "code")),
      "always-denied-path",
      9
    );
    assert.equal(extra.capability, null);
    // Always denied wins over every grant: an exact policyPaths entry and a broad scope.
    const broad = {
      ...DOCS_BOT,
      local: { allow: ["src/**", ".github/**"] },
      policyPaths: [".github/workflows/ci.yml"],
    };
    denied(
      authorize(policyOf({ version: 1, agents: [broad] }), local(), draft([change(".github/CODEOWNERS")], "code")),
      "always-denied-path",
      9
    );
  });

  it("9. denies a binary file at a policy path, and allows a fully classified binary asset", () => {
    // Prevents: binary content at a path ci-kit reads as text, and a blanket deny of documentation images.
    const binary = { content: { encoding: "binary" } };
    allowed(authorize(policyOf(), local(), draft([added("docs/diagram.png", binary)])));
    allowed(authorize(policyOf(), ...remote("pr.open-draft", [added("docs/diagram.png", binary)])));
    denied(
      authorize(policyOf(), local(), draft([change(".github/workflows/ci.yml", binary)], "ci")),
      "binary-policy-path",
      9
    );
    denied(authorize(policyOf(), local(), draft([change("AGENTS.md", binary)], "ci")), "outside-kind-envelope", 7);
    const anyKind = {
      ...DOCS_BOT,
      kinds: KINDS.map((k) => k.id),
      local: { allow: ["**/*.json"] },
      policyPaths: [".github/ci-kit.json"],
    };
    denied(
      authorize(
        policyOf({ version: 1, agents: [anyKind] }),
        local(),
        draft([change(".github/ci-kit.json", binary)], "code")
      ),
      "outside-kind-envelope",
      7
    );
    // A binary policy file renamed to an ordinary path is still a binary policy file.
    denied(
      authorize(
        policyOf(),
        local(),
        draft([change("scripts/x.bin", { old: ".github/workflows/ci.yml", ...binary })], "ci")
      ),
      "outside-kind-envelope",
      7
    );
    denied(
      authorize(policyOf(), local(), draft([change("docs/a.png", { content: { encoding: "unknown" } })])),
      "context-unknown",
      4
    );
  });

  it("9. denies content that amounts to a hard deny, even under an exact policy grant", () => {
    // Prevents: a workflow's permissions widened (or its block removed) or a check suppressed
    // under a grant that names the file exactly.
    const ci = (content) =>
      authorize(policyOf(), local(), draft([change(".github/workflows/ci.yml", { content })], "ci"));
    allowed(ci({}));
    for (const { id, capability } of EFFECTS) {
      assert.equal(denied(ci({ workflowEffects: [id] }), "never-grantable", 9).capability, capability, id);
    }
    assert.equal(denied(ci({ ignoreLines: "added" }), "never-grantable", 9).capability, "checks.suppress");
    const code = (content) => authorize(policyOf(), local(), draft([change("src/a.mjs", { content })], "code"));
    assert.equal(denied(code({ ignoreLines: "added" }), "never-grantable", 9).capability, "checks.suppress");
    assert.equal(denied(code({ lintKey: "changed" }), "never-grantable", 9).capability, "checks.suppress");
    // Every object with such content is named, and the first one's capability.
    const both = denied(
      authorize(
        policyOf(),
        local(),
        draft([
          change("docs/a.md", { content: { ignoreLines: "added" } }),
          change("docs/b.md", { content: { lintKey: "changed" } }),
        ])
      ),
      "never-grantable",
      9
    );
    assert.equal(both.objects.length, 2);
  });

  it("9. denies remote mutation of a policy path, including a local action the base's workflows use", () => {
    // Prevents: a broad remote scope reaching code the base's workflows run.
    const open = (path, kind = "code") => authorize(policyOf(), ...remote("pr.open-draft", [change(path)], kind));
    denied(open("scripts/setup/action.yml"), "policy-remote-not-accepted", 9);
    denied(open("scripts/setup/run.sh"), "policy-remote-not-accepted", 9);
    denied(open(".github/workflows/ci.yml"), "policy-remote-not-accepted", 9);
    allowed(open("scripts/other.sh"));
    for (const action of ["branch.push-draft", "pr.update-draft"]) {
      denied(
        authorize(policyOf(), ...remote(action, [change("scripts/setup/run.sh")], "code")),
        "policy-remote-not-accepted",
        9
      );
    }
    // A base workflow the evaluator can't read for its local actions places no path lower.
    const opaque = workflowFile("jobs:\n  a:\n    steps:\n      - uses: ${{ x }}\n", ".github/workflows/x.yml");
    denied(
      authorize(
        policyOf(GRANTS, {}, [workflowFile(), opaque]),
        ...remote("pr.open-draft", [change("scripts/other.sh")], "code")
      ),
      "always-denied-path",
      9
    );
  });

  it("9. reads each base workflow on its own, so one can't hide another's local actions", () => {
    // Prevents (independent review of 93a105d): the workflows joined into one text, where a file
    // ending inside a quoted scalar or an open flow collection swallowed the next file's
    // `uses: ./scripts/setup`, making the local action ordinary and pushable.
    const open = (workflows) =>
      authorize(
        policyOf(GRANTS, {}, workflows),
        ...remote("branch.push-draft", [change("scripts/setup/run.sh")], "code")
      );
    for (const text of ['jobs:\n  a:\n    steps:\n      - run: "echo\n', "jobs:\n  a:\n    with: {a: 1\n"]) {
      denied(open([workflowFile(text, ".github/workflows/a.yml"), workflowFile()]), "policy-remote-not-accepted", 9);
    }
    // Only .yml and .yaml files are workflows; anything else in the list makes the base unknown.
    const readme = workflowFile("# Workflows\n- 'ci.yml: runs tests\n", ".github/workflows/README.md");
    assert.equal(denied(open([readme, workflowFile()]), "context-unknown", 4).fact, "basePolicyPaths");
    allowed(
      authorize(
        policyOf(GRANTS, {}, [workflowFile(WORKFLOW, ".github/workflows/ci.yaml")]),
        ...remote("branch.push-draft", [change("scripts/other.sh")], "code")
      )
    );
  });

  it("9. names the grants file's always-denied additions as such, whatever the kind", () => {
    // Prevents (independent review): step 7 reporting a kind rule for a path no grant can reach.
    const record = denied(authorize(policyOf(), local(), draft([change("infra/prod/x.tf")])), "always-denied-path", 9);
    assert.deepEqual(record.paths, ["infra/prod/x.tf"]);
  });

  it("classes a large change against a long base workflow in one pass", () => {
    // Prevents (independent review): the base's workflows re-read for every path.
    const long = [WORKFLOW, ...Array.from({ length: 2000 }, (_, i) => `# line ${i}`)].join("\n");
    const objects = Array.from({ length: 5000 }, (_, i) => change(`docs/f${i}.md`));
    allowed(authorize(policyOf(GRANTS, {}, [workflowFile(long)]), local(), draft(objects)));
  });

  it("10. denies an empty scope and any path outside the grant, by sorted name, as written", () => {
    // Prevents: a path-scoped action with no path, or a rename, reaching outside its grant.
    denied(authorize(policyOf(), local(), draft([])), "empty-scope", 10);
    denied(authorize(policyOf(), local(), draft(undefined)), "empty-scope", 10);
    for (const action of ["branch.push-draft", "pr.open-draft", "pr.update-draft"]) {
      denied(authorize(policyOf(), ...remote(action, [])), "empty-scope", 10);
    }
    denied(
      authorize(
        policyOf({ ...GRANTS, agents: [DOCS_BOT, { ...TRIAGE, local: { allow: ["docs/**"] } }] }),
        local({ actor: USER }),
        {
          action: "read",
          objects: [],
        }
      ),
      "empty-scope",
      10
    );
    const outside = denied(
      authorize(policyOf(), local(), draft([change("README.md"), change("docs/a.md"), change("CONTRIBUTING.md")])),
      "path-not-granted",
      10
    );
    assert.deepEqual(outside.paths, ["CONTRIBUTING.md", "README.md"]);
    // A rename out of the scope, and into it.
    denied(
      authorize(policyOf(), local(), draft([change("lib/a.mjs", { old: "src/a.mjs" })], "code")),
      "path-not-granted"
    );
    denied(
      authorize(policyOf(), local(), draft([change("src/a.mjs", { old: "lib/a.mjs" })], "code")),
      "path-not-granted"
    );
    // Allow matches as written; deny matches without regard to case.
    denied(authorize(policyOf(), local(), draft([change("Docs/a.md")])), "path-not-granted", 10);
    denied(authorize(policyOf(), local(), draft([change("docs/EVIDENCE/a.md")])), "path-not-granted", 10);
    // A policy path needs its exact entry, and the deny list still applies to it.
    allowed(authorize(policyOf(), local(), draft([change(".github/workflows/ci.yml")], "ci")));
    const other = denied(
      authorize(policyOf(), local(), draft([change(".github/workflows/release.yml")], "ci")),
      "path-not-granted",
      10
    );
    assert.deepEqual(other.paths, [".github/workflows/release.yml"]);
    const denyWorkflows = { ...DOCS_BOT, local: { ...DOCS_BOT.local, deny: [".github/workflows/**"] } };
    denied(
      authorize(
        policyOf({ version: 1, agents: [denyWorkflows] }),
        local(),
        draft([change(".github/workflows/ci.yml")], "ci")
      ),
      "path-not-granted",
      10
    );
    const many = Array.from({ length: 30 }, (_, i) => change(`lib/f${String(i).padStart(2, "0")}.mjs`));
    assert.equal(
      denied(authorize(policyOf(), local(), draft(many, "code")), "path-not-granted").paths.length,
      NAMED_LIMIT
    );
  });

  it("10. never lets a local grant reach a remote mutation", () => {
    // Prevents: local-to-remote escalation.
    const localOnly = { ...DOCS_BOT, remote: { allow: [] } };
    const policy = policyOf({ version: 1, agents: [localOnly] });
    allowed(authorize(policy, local(), draft([change("docs/a.md")])));
    for (const action of ["branch.push-draft", "pr.open-draft", "pr.update-draft"]) {
      denied(authorize(policy, ...remote(action, [change("docs/a.md")])), "path-not-granted", 10);
    }
    // A policy path granted exactly for local drafting is never pushed.
    denied(
      authorize(policyOf(), ...remote("branch.push-draft", [change("AGENTS.md")], "ci")),
      "policy-remote-not-accepted",
      9
    );
  });

  it("11. denies a branch outside the prefix or protected, and a pull request that isn't the agent's draft", () => {
    // Prevents: a push to a protected or foreign branch, or an update to someone else's or a ready pull request.
    const push = (target) =>
      authorize(
        policyOf(),
        ...remote("branch.push-draft", [change("docs/a.md")], "documentation", branchTarget(target))
      );
    allowed(push({ branch: "agent/docs-bot/fix-typo", protected: false }));
    denied(push({ branch: "agent/other/fix" }), "target-denied", 11);
    denied(push({ branch: "main" }), "target-denied", 11);
    denied(push({ branch: "agent/docs-bot" }), "target-denied", 11);
    denied(push({ protected: true }), "target-denied", 11);
    const noPrefix = { ...DOCS_BOT, branches: undefined };
    denied(
      authorize(policyOf({ version: 1, agents: [noPrefix] }), ...remote("branch.push-draft", [change("docs/a.md")])),
      "target-denied",
      11
    );
    const open = (draftState) =>
      authorize(
        policyOf(),
        ...remote("pr.open-draft", [change("docs/a.md")], "documentation", prTarget({ draft: draftState }))
      );
    allowed(open(true));
    denied(open(false), "target-denied", 11);
    const update = (target) =>
      authorize(policyOf(), ...remote("pr.update-draft", [change("docs/a.md")], "documentation", prTarget(target)));
    allowed(update({}));
    denied(update({ draft: false }), "target-denied", 11);
    denied(update({ author: { type: "user", id: 1234567 } }), "target-denied", 11);
    denied(update({ author: { type: "user", id: 123456789 } }), "target-denied", 11);
    denied(update({ author: { ...APP_AUTHOR, appId: 1 } }), "target-denied", 11);
    denied(update({ author: { ...APP_AUTHOR, botUserId: 1 } }), "target-denied", 11);
    // A user agent's own pull request.
    const userAgent = {
      ...TRIAGE,
      capabilities: ["pr.update-draft"],
      kinds: ["documentation"],
      remote: { allow: ["docs/**"] },
    };
    const userUpdate = (author) =>
      authorize(
        policyOf({ version: 1, agents: [userAgent] }),
        local({ actor: { ...USER, authenticatedBy: "activity-actor" }, target: prTarget({ author }) }),
        { action: "pr.update-draft", kind: "documentation", objects: [change("docs/a.md")] }
      );
    allowed(userUpdate({ type: "user", id: 1234567 }));
    denied(userUpdate({ type: "user", id: 7 }), "target-denied", 11);
  });

  it("allows read and comment within the grant, and only there", () => {
    const read = (path, actor = USER) =>
      authorize(
        policyOf({ ...GRANTS, agents: [DOCS_BOT, { ...TRIAGE, local: { allow: ["docs/**"] } }] }),
        local({ actor }),
        { action: "read", objects: [{ old: null, new: path }] }
      );
    allowed(read("docs/a.md"));
    denied(read("src/a.mjs"), "path-not-granted", 10);
    allowed(
      authorize(policyOf(), local({ actor: USER, target: { type: "issue", number: 3 } }), {
        action: "comment",
        objects: [],
      })
    );
    allowed(
      authorize(policyOf(), local({ actor: USER, target: { type: "pull-request", number: 3 } }), { action: "comment" })
    );
    denied(
      authorize(policyOf(), local({ actor: USER, target: { type: "branch", number: 3 } }), { action: "comment" }),
      "context-unknown",
      4
    );
  });

  it("denies, after the grant is revoked at the source, what it allowed before, and never reads a record", () => {
    // Prevents: an earlier allow record replayed as a credential after revocation.
    const request = draft([change("docs/a.md")]);
    const before = allowed(authorize(policyOf(), local(), request));
    const revoked = policyOf({ ...GRANTS, agents: [TRIAGE] });
    denied(authorize(revoked, local(), request), "no-grant", 5);
    denied(authorize(revoked, local({ authorization: before }), { ...request, authorization: before }), "no-grant", 5);
    denied(authorize(revoked, local(), request, { authorization: before, record: before }), "no-grant", 5);
    const narrowed = { ...DOCS_BOT, local: { allow: ["src/**"] } };
    denied(authorize(policyOf({ ...GRANTS, agents: [narrowed, TRIAGE] }), local(), request), "path-not-granted", 10);
  });
});

describe("agent authorize: every kind and capability", () => {
  // One representative change per kind, inside its envelope, and the envelope sources it needs.
  const SAMPLE = {
    code: "src/a.mjs",
    "bug-fix": "src/a.mjs",
    refactor: "src/a.mjs",
    tests: "test/a.test.mjs",
    documentation: "docs/a.md",
    "security-remediation": "src/a.mjs",
    infrastructure: "deploy/Dockerfile",
    "database-migration": "db/migrations/001.sql",
    ci: ".github/workflows/ci.yml",
    issue: null,
    review: null,
    adr: "docs/adr/0001.md",
    "release-preparation": "CHANGELOG.md",
  };
  const SOURCES = {
    "discovery.test-directories": ["test/**"],
    "adapter-roots.docker": ["deploy/**"],
    "config.migration-directories": ["db/migrations/**"],
    "config.adr-directory": ["docs/adr/**"],
  };
  const everything = {
    ...DOCS_BOT,
    kinds: KINDS.map((kind) => kind.id),
    local: { allow: ["src/**", "test/**", "docs/**", "deploy/**", "db/**", "CHANGELOG.md"] },
    remote: { allow: ["src/**", "test/**", "docs/**", "deploy/**", "db/**", "CHANGELOG.md"] },
    policyPaths: [".github/workflows/ci.yml"],
  };
  const targetFor = {
    read: { type: "local" },
    "artifact.write": { type: "artifact", outsideWorktree: true },
    "draft.local": { type: "local" },
    "branch.push-draft": branchTarget(),
    "pr.open-draft": prTarget(),
    "pr.update-draft": prTarget(),
    comment: { type: "issue", number: 4 },
  };

  it("decides each capability for each kind as the taxonomy says", () => {
    const policy = policyOf({ version: 1, agents: [everything] });
    const seen = new Set();
    for (const kind of KINDS) {
      for (const { id: action, mutation } of CAPABILITIES) {
        const path = SAMPLE[kind.id];
        const objects =
          action === "comment" || path === null ? [] : [action === "read" ? { old: null, new: path } : change(path)];
        const record = check(
          authorize(policy, local({ target: targetFor[action], envelopeSources: SOURCES }), {
            action,
            kind: kind.id,
            objects,
          })
        );
        let expected = "allow";
        if (
          path === null &&
          ["read", "draft.local", "branch.push-draft", "pr.open-draft", "pr.update-draft"].includes(action)
        ) {
          expected = "empty-scope";
        } else if (mutation === "remote" && kind.localOnly) {
          // The ci kind's only paths are policy paths, which no remote mutation reaches.
          expected = "policy-remote-not-accepted";
        } else if (action === "read" && kind.id === "ci") {
          expected = "path-not-granted";
        }
        assert.equal(record.decision === "allow" ? "allow" : record.reason, expected, `${kind.id} / ${action}`);
        seen.add(`${kind.id}/${action}`);
      }
    }
    assert.equal(seen.size, KINDS.length * CAPABILITIES.length);
  });
});

describe("agent authorize: input safety", () => {
  it("reads each input once, so an accessor or a proxy can't answer differently to a later check", () => {
    // Prevents: a getter that reports `protected: false` to one check and `true` to another, or
    // a proxy that hides a field from a validator and shows it to a decision.
    let reads = 0;
    const target = {
      type: "branch",
      branch: "agent/docs-bot/fix",
      get protected() {
        reads += 1;
        return reads === 1 ? false : true;
      },
    };
    denied(
      authorize(policyOf(), local({ target }), {
        action: "branch.push-draft",
        kind: "documentation",
        objects: [change("docs/a.md")],
      }),
      "context-unknown",
      4
    );
    assert.equal(reads, 0, "an accessor is never called");
    const proxied = new Proxy(draft([change("docs/a.md")]), {});
    denied(authorize(policyOf(), local(), proxied), "unknown-action", 2);
    denied(authorize(policyOf(), new Proxy(local(), {}), draft([change("docs/a.md")])), "context-unknown", 4);
    denied(authorize(new Proxy(policyOf(), {}), local(), draft([change("docs/a.md")])), "policy-invalid", 1);
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    denied(
      authorize(policyOf(), local({ actor: revocable.proxy }), draft([change("docs/a.md")])),
      "context-unknown",
      4
    );
  });

  it("ignores inherited properties and keeps a __proto__ key as data", () => {
    // Prevents: prototype pollution granting a capability, kind or fact.
    const inherited = Object.create({ action: "draft.local", kind: "documentation", objects: [change("docs/a.md")] });
    denied(authorize(policyOf(), local(), inherited), "unknown-action", 2);
    const context = JSON.parse(JSON.stringify(local()));
    const polluted = JSON.parse('{"__proto__": {"protected": false, "outsideWorktree": true}, "type": "artifact"}');
    context.target = polluted;
    denied(authorize(policyOf(), context, { action: "artifact.write" }), "context-unknown", 4);
    Object.prototype.outsideWorktree = true;
    Object.prototype.protected = false;
    try {
      denied(
        authorize(policyOf(), local({ target: { type: "artifact" } }), { action: "artifact.write" }),
        "context-unknown",
        4
      );
      denied(
        authorize(policyOf(), local({ target: { type: "branch", branch: "agent/docs-bot/x" } }), {
          action: "branch.push-draft",
          kind: "documentation",
          objects: [change("docs/a.md")],
        }),
        "context-unknown",
        4
      );
    } finally {
      delete Object.prototype.outsideWorktree;
      delete Object.prototype.protected;
    }
    // A class instance isn't plain data.
    class Target {
      type = "artifact";
      outsideWorktree = true;
    }
    denied(authorize(policyOf(), local({ target: new Target() }), { action: "artifact.write" }), "context-unknown", 4);
    // A sparse array of objects is unknown, not a shorter list.
    const sparse = [change("docs/a.md")];
    sparse[2] = change("docs/b.md");
    denied(authorize(policyOf(), local(), draft(sparse)), "context-unknown", 4);
  });

  it("isn't changed by the caller's later edits, and shares nothing with its input", () => {
    // Prevents: a record that changes when the input it came from is changed, and a workflow's
    // bytes changed between the hash check and the read.
    const workflow = workflowFile();
    const buffer = Buffer.from(workflow.bytes);
    const policy = policyOf(GRANTS, {}, [{ ...workflow, bytes: buffer }]);
    const objects = [change("docs/a.md")];
    const record = allowed(authorize(policy, local(), draft(objects)));
    const text = authorizationJson(record);
    buffer.fill(0);
    objects[0].new = "SECURITY.md";
    policy.source.commit = SHA("b");
    assert.equal(authorizationJson(record), text);
    assert.throws(() => {
      "use strict";
      record.policy.source.commit = SHA("b");
    }, TypeError);
  });

  it("ignores a non-enumerable fact, and denies a detached byte buffer or a grants shape the loader never gives", () => {
    // Prevents: a hidden property read as a fact, bytes that can't be copied read as hashed, and
    // grants in another shape decided on before the digest check.
    const target = { type: "artifact" };
    Object.defineProperty(target, "outsideWorktree", { value: true, enumerable: false });
    denied(authorize(policyOf(), local({ target }), { action: "artifact.write" }), "context-unknown", 4);
    const workflow = workflowFile();
    const detached = new Uint8Array(workflow.bytes);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    denied(
      authorize(policyOf(GRANTS, {}, [{ ...workflow, bytes: detached }]), local(), draft([change("docs/a.md")])),
      "policy-invalid",
      1
    );
    const reshaped = (edit) => {
      const policy = policyOf();
      policy.grants = edit(structuredClone(policy.grants));
      return authorize(policy, local(), draft([change("docs/a.md")]));
    };
    for (const edit of [
      () => "grants",
      (grants) => ({ ...grants, alwaysDenied: "x" }),
      (grants) => ({ ...grants, alwaysDenied: [{ text: "a/../b" }] }),
      (grants) => ({ ...grants, agents: [{ ...grants.agents[0], local: { allow: ["docs/**"], deny: [] } }] }),
      (grants) => ({ ...grants, agents: [{ ...grants.agents[0], branchPrefix: 7 }] }),
      (grants) => ({ ...grants, agents: [{ ...grants.agents[0], identity: { type: "team", id: 1 } }] }),
      (grants) => ({ ...grants, agents: [{ ...grants.agents[0], capabilities: "read" }] }),
    ]) {
      denied(reshaped(edit), "policy-invalid", 1);
    }
  });

  it("reads a config file named unknown as a path, and a missing config path as unknown", () => {
    // Prevents: the word standing for an unknown fact being confused with a file of that name.
    const ok = draft([change("docs/a.md")]);
    allowed(authorize(policyOf(), local({ configPath: "unknown" }), ok));
    const config = { ...DOCS_BOT, kinds: ["code"], local: { allow: ["unknown", "src/**"] } };
    const policy = policyOf({ version: 1, agents: [config] });
    // The file named unknown is the config, a grantable policy path, so a local grant needs it named.
    const named = authorize(policy, local({ configPath: "unknown" }), draft([change("unknown")], "code"));
    assert.equal(check(named).decision, "deny");
    assert.notEqual(named.reason, "context-unknown");
    denied(authorize(policyOf(), local({ configPath: undefined }), ok), "context-unknown", 4);
    denied(authorize(policyOf(), local({ configPath: 7 }), ok), "context-unknown", 4);
  });

  it("stops reading an array longer than the nodes left, without walking it", () => {
    // Prevents: an oversized list costing a descriptor and a copy per element before it is denied.
    const long = new Array(INPUT_LIMITS.nodes + 1).fill(0);
    const started = process.hrtime.bigint();
    denied(authorize(policyOf(), local({ extra: long }), draft([change("docs/a.md")])), "context-unknown", 4);
    denied(authorize(policyOf(), local(), { ...draft([change("docs/a.md")]), extra: long }), "context-unknown", 4);
    // Many small values that together pass the budget stop the copy too.
    const wide = Array.from({ length: 1000 }, () => new Array(1000).fill(0));
    denied(authorize(policyOf(), local({ extra: wide }), draft([change("docs/a.md")])), "context-unknown", 4);
    assert.ok(process.hrtime.bigint() - started < 30_000_000_000n);
  });

  it("bounds strings, property names and byte arrays together, before any is copied or hashed", () => {
    // Prevents: a few huge values or names, each one node, costing a copy, a hash or a decode
    // before the deny.
    const ok = draft([change("docs/a.md")]);
    const half = INPUT_LIMITS.size / 2 + 1;
    denied(authorize(policyOf(), local({ a: "x".repeat(half), b: "y".repeat(half) }), ok), "context-unknown", 4);
    // The unit is a UTF-16 code unit, whatever the character.
    denied(
      authorize(policyOf(), local({ a: "\u20ac".repeat(half), b: "\u20ac".repeat(half) }), ok),
      "context-unknown",
      4
    );
    // A name counts as a value does, even with an empty value.
    denied(
      authorize(policyOf(), local({ envelopeSources: { ["x".repeat(INPUT_LIMITS.size + 1)]: [] } }), ok),
      "context-unknown",
      4
    );
    const big = new Uint8Array(INPUT_LIMITS.size + 1);
    const workflow = workflowFile();
    denied(
      authorize(policyFromLoad(loaded(), { workflows: [{ ...workflow, bytes: big }] }), local(), ok),
      "policy-invalid",
      1
    );
    // An own `byteLength` on the array is never what is counted.
    const disguised = new Uint8Array(INPUT_LIMITS.size + 1);
    Object.defineProperty(disguised, "byteLength", { value: 1 });
    denied(authorize(policyOf(), local({ blob: disguised }), ok), "context-unknown", 4);
    // Under the budget, the same shapes are read as usual, and a byte array is copied exactly.
    allowed(authorize(policyOf(), local({ a: "x".repeat(1000), blob: new Uint8Array(1000) }), ok));
    const shared = new Uint8Array(new SharedArrayBuffer(8, { maxByteLength: 64 }));
    shared.set([1, 2, 3]);
    allowed(authorize(policyOf(), local({ blob: shared }), ok));
  });

  it("digests the envelope sources as facts, never their raw value", () => {
    // Prevents: a byte array where a scope list belongs being spelled out byte by byte in the
    // context digest, for a call that may never read it.
    const read = (envelopeSources) =>
      authorize(policyOf(), local({ actor: USER, envelopeSources }), { action: "comment" });
    const asBytes = read({ lockfiles: new Uint8Array(100_000) });
    const asText = read({ lockfiles: "not a list" });
    assert.equal(asBytes.digests.context, asText.digests.context);
    assert.equal(read({ lockfiles: ["src/**"] }).digests.context === asText.digests.context, false);
    // A mutation denies a source that isn't a scope list, naming it.
    const mutation = authorize(
      policyOf(),
      local({ envelopeSources: { lockfiles: new Uint8Array(8) } }),
      draft([change("docs/a.md")])
    );
    assert.equal(denied(mutation, "context-unknown", 4).fact, "envelopeSources.lockfiles");
  });

  it("denies, without throwing, an input too deep, too large, cyclic or of an unexpected type", () => {
    let deep = { leaf: true };
    for (let i = 0; i < INPUT_LIMITS.depth + 2; i++) deep = { deep };
    const cyclic = local();
    cyclic.target.self = cyclic;
    for (const context of [local({ extra: deep }), cyclic, local({ repository: { id: 10n } })]) {
      const record = check(authorize(policyOf(), context, draft([change("docs/a.md")])));
      assert.equal(record.decision, "deny");
    }
    denied(
      authorize(policyOf(), local({ repository: { id: Number.NaN } }), draft([change("docs/a.md")])),
      "context-unknown",
      4
    );
    denied(authorize(policyOf(), local(), draft([change("docs/a.md"), () => {}])), "context-unknown", 4);
  });
});

describe("agent authorize: determinism", () => {
  it("gives the same bytes whatever the order of agents, entries and objects", () => {
    const objects = [change("docs/a.md"), added("docs/b.md"), change("docs/c.md", { old: "docs/old.md" })];
    const reordered = {
      ...GRANTS,
      agents: [TRIAGE, { ...DOCS_BOT, local: { ...DOCS_BOT.local, allow: [...DOCS_BOT.local.allow].reverse() } }],
    };
    const first = authorizationJson(authorize(policyOf(), local(), draft(objects)));
    const second = authorizationJson(authorize(policyOf(reordered), local(), draft([...objects].reverse())));
    // The grants' bytes differ, so the byte digest differs; the decision, rule and scope don't.
    const strip = (text) => {
      const value = JSON.parse(text);
      delete value.policy.digest;
      delete value.policy.source.blob;
      return canonicalJson(value);
    };
    assert.equal(strip(first), strip(second));
    assert.equal(first, authorizationJson(authorize(policyOf(), local(), draft(objects))));
  });

  it("binds every input that can change the decision into a digest", () => {
    const base = authorize(policyOf(), local(), draft([change("docs/a.md")]));
    const scope = authorize(policyOf(), local(), draft([change("docs/b.md")]));
    const context = authorize(
      policyOf(),
      local({ actor: { ...APP, authenticatedBy: "activity-actor" } }),
      draft([change("docs/a.md")])
    );
    const workflows = authorize(
      policyOf(GRANTS, {}, [workflowFile(), workflowFile(WORKFLOW, ".github/workflows/b.yml")]),
      local(),
      draft([change("docs/a.md")])
    );
    assert.notEqual(base.digests.scope, scope.digests.scope);
    assert.notEqual(base.digests.context, context.digests.context);
    assert.notEqual(base.digests.basePolicyPaths, workflows.digests.basePolicyPaths);
  });

  it("holds no clock time and reads no environment, file, network or randomness", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = (await readFile(new URL("../src/agent/authorize.mjs", import.meta.url), "utf8")).replace(
      /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
      ""
    );
    for (const banned of [
      /\bDate\b/,
      /\bprocess\b/,
      /Math\.random/,
      /performance\./,
      /from "node:(?!util")/,
      /from "\.\.\/github\.mjs"/,
      /\bfetch\(/,
      /\bimport\(/,
      /\bloadGrants\b|\bapiGrantsReader\b/,
    ]) {
      assert.doesNotMatch(source, banned);
    }
  });
});

// Property tests.
const anyCapability = fc.constantFrom(...CAPABILITIES.map((c) => c.id), ...HARD_DENIED.map((h) => h.id));
const anyKind = fc.constantFrom(...KINDS.map((k) => k.id), "poetry", undefined);
const anyPath = fc.constantFrom(
  "docs/a.md",
  "docs/evidence/x.md",
  "docs/EVIDENCE/y.md",
  "src/a.mjs",
  "SECURITY.md",
  ".github/workflows/ci.yml",
  ".github/ci-kit-agents.json",
  "scripts/setup/action.yml",
  "AGENTS.md",
  "README.md",
  "lib/b.mjs",
  "infra/prod/main.tf"
);
const anyObject = fc.record({
  old: fc.option(anyPath, { nil: null }),
  new: fc.option(anyPath, { nil: null }),
  mode: fc.record({
    old: fc.constantFrom("100644", "100755", "120000", "160000", null, "unknown"),
    new: fc.constantFrom("100644", "100755", "120000", "160000", null, "unknown"),
  }),
  content: fc.record({
    encoding: fc.constantFrom("text", "binary", "unknown"),
    ignoreLines: fc.constantFrom("none", "added", "unknown"),
    lintKey: fc.constantFrom("unchanged", "changed", "unknown"),
    workflowEffects: fc.oneof(fc.subarray(EFFECTS.map((e) => e.id)), fc.constant("unknown")),
  }),
});
const anyTarget = fc.record({
  type: fc.constantFrom("local", "artifact", "branch", "pull-request", "issue"),
  branch: fc.constantFrom("agent/docs-bot/x", "main", "agent/other/y"),
  protected: fc.constantFrom(true, false, "unknown"),
  number: fc.constantFrom(1, 9),
  draft: fc.constantFrom(true, false, "unknown"),
  author: fc.constantFrom(APP_AUTHOR, { type: "user", id: 1234567 }, "unknown"),
  outsideWorktree: fc.constantFrom(true, false, "unknown"),
});
const anyActor = fc.constantFrom(
  APP,
  USER,
  { ...APP, mapping: "unknown" },
  { ...USER, id: 5 },
  { ...USER, authenticatedBy: "commit-author" }
);
const anyGrantsDoc = fc.record({
  version: fc.constant(1),
  agents: fc.array(
    fc.record({
      id: fc.constantFrom("a", "b", "c"),
      identity: fc.constantFrom(DOCS_BOT.identity, TRIAGE.identity, { type: "user", userId: 5 }),
      capabilities: fc.subarray(CAPABILITIES.map((c) => c.id)),
      kinds: fc.subarray(KINDS.map((k) => k.id)),
      local: fc.record({ allow: fc.subarray(["**/*.md", "docs/**", "src/**", ".github/**", "SECURITY.md"]) }),
      remote: fc.record({ allow: fc.subarray(["**/*.md", "docs/**", "src/**", ".github/**", "SECURITY.md"]) }),
      policyPaths: fc.subarray([".github/workflows/ci.yml", "AGENTS.md"]),
    }),
    { maxLength: 3 }
  ),
});

/** The policy for a generated grants document, or null when the loader would refuse it. */
function generatedPolicy(doc) {
  const parsed = parseGrants(bytes(doc));
  return parsed.kind === "grants" ? policyOf(doc) : null;
}

describe("agent authorize: properties", () => {
  it("denies every hard-denied capability for every grants file, actor and context", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...HARD_DENIED.map((h) => h.id)),
        fc.oneof(anyGrantsDoc, fc.anything()),
        anyTarget,
        anyActor,
        fc.array(anyObject, { maxLength: 3 }),
        (action, doc, target, actor, objects) => {
          const policy = generatedPolicy(doc) ?? policyOf();
          const record = check(authorize(policy, local({ target, actor }), { action, kind: "code", objects }));
          assert.equal(record.decision, "deny");
          assert.equal(record.reason, "never-grantable");
          assert.equal(record.capability, action);
        }
      ),
      { numRuns: 300 }
    );
  });

  it("never throws, and returns a valid deny, for arbitrary input", async () => {
    await fc.assert(
      fc.property(fc.anything(), fc.anything(), fc.anything(), fc.anything(), (policy, context, request, options) => {
        const record = authorize(policy, context, request, options);
        assert.deepEqual(validate(JSON.parse(authorizationJson(record)), SCHEMA), []);
        assert.equal(record.decision, "deny");
      }),
      { numRuns: 300 }
    );
  });

  it("allows a mutation only with every fact known, no hard deny in the change, and every path in scope", async () => {
    const MUTATIONS = ["draft.local", "branch.push-draft", "pr.open-draft", "pr.update-draft"];
    await fc.assert(
      fc.property(
        anyGrantsDoc,
        anyCapability,
        anyKind,
        anyTarget,
        anyActor,
        fc.array(anyObject, { maxLength: 4 }),
        (doc, action, kind, target, actor, objects) => {
          const policy = generatedPolicy(doc);
          if (policy === null) return;
          const record = check(authorize(policy, local({ target, actor }), { action, kind, objects }));
          if (record.decision !== "allow") return;
          assert.ok(
            CAPABILITIES.some((c) => c.id === action),
            action
          );
          assert.notEqual(actor.mapping, "unknown");
          assert.ok(AUTHENTICATED_SOURCES.includes(actor.authenticatedBy));
          if (!MUTATIONS.includes(action)) return;
          const agent = doc.agents.find((a) => a.id === record.rule.agent);
          const scope = MUTATIONS.slice(1).includes(action) ? agent.remote : agent.local;
          for (const object of objects) {
            assert.ok(!Object.values(object.content).includes("unknown"));
            assert.ok(!Object.values(object.mode).includes("unknown"));
            assert.deepEqual(object.content.workflowEffects, []);
            assert.equal(object.content.ignoreLines, "none");
            assert.equal(object.content.lintKey, "unchanged");
            for (const path of [object.old, object.new].filter((p) => p !== null)) {
              for (const never of ["SECURITY.md", ".github/ci-kit-agents.json", "infra/prod/main.tf"]) {
                assert.notEqual(path.toLowerCase(), never.toLowerCase(), path);
              }
              // An independent containment oracle: an exact path, a directory prefix, or a suffix.
              const contained =
                (agent.policyPaths.includes(path) && action === "draft.local") ||
                scope.allow.some((entry) =>
                  entry.startsWith("**/*")
                    ? path.endsWith(entry.slice(4))
                    : entry.endsWith("/**")
                      ? path.startsWith(entry.slice(0, -2))
                      : path === entry
                );
              assert.ok(contained, `${path} in ${JSON.stringify(scope.allow)}`);
              if (MUTATIONS.slice(1).includes(action)) {
                assert.ok(![".github/workflows/ci.yml", "AGENTS.md", "scripts/setup/action.yml"].includes(path), path);
              }
            }
          }
          if (action === "branch.push-draft") assert.equal(target.protected, false);
          if (action === "pr.update-draft") assert.equal(target.draft, true);
          if (action === "pr.open-draft") assert.equal(target.draft, true);
        }
      ),
      { numRuns: 500 }
    );
  });

  it("never turns a deny into an allow by removing a capability, kind or allow entry, or adding a deny", async () => {
    const ALLOW = ["docs/**", "src/**", "scripts/**", "**/*.md", "lib/b.mjs"];
    await fc.assert(
      fc.property(
        fc.subarray(ALLOW),
        fc.subarray(DOCS_BOT.capabilities),
        fc.subarray(DOCS_BOT.kinds),
        fc.subarray(["docs/evidence/**", "src/**", "**/*.md"]),
        anyCapability,
        anyKind,
        fc.array(anyObject, { maxLength: 3 }),
        anyTarget,
        (allow, capabilities, kinds, deny, action, kind, objects, target) => {
          const wide = { ...DOCS_BOT, local: { allow: ALLOW }, remote: { allow: ALLOW } };
          const narrow = { ...wide, capabilities, kinds, local: { allow, deny }, remote: { allow, deny } };
          const decide = (agent) =>
            authorize(policyOf({ version: 1, agents: [agent] }), local({ target }), { action, kind, objects }).decision;
          if (decide(narrow) === "allow") {
            assert.equal(decide(wide), "allow");
          }
        }
      ),
      { numRuns: 300 }
    );
  });

  it("denies when any one required fact of an allowed request is removed or made unknown", async () => {
    // Every path to the allow below, with one fact taken away: the result must be a deny.
    const cases = [
      ["draft.local", local(), draft([change("docs/a.md")])],
      ["branch.push-draft", ...remote("branch.push-draft", [change("docs/a.md")])],
      ["pr.open-draft", ...remote("pr.open-draft", [change("docs/a.md")])],
      ["pr.update-draft", ...remote("pr.update-draft", [change("docs/a.md")])],
      ["artifact.write", local({ target: { type: "artifact", outsideWorktree: true } }), { action: "artifact.write" }],
      ["comment", local({ target: { type: "issue", number: 2 } }), { action: "comment" }],
    ];
    for (const [, context, request] of cases) allowed(authorize(policyOf(), context, request));
    const leaves = (value, prefix = []) =>
      value !== null && typeof value === "object" && !(value instanceof Uint8Array)
        ? Object.entries(value).flatMap(([key, item]) => leaves(item, [...prefix, key]))
        : [prefix];
    const without = (root, path, replacement) => {
      const copy = structuredClone(root);
      let node = copy;
      for (const key of path.slice(0, -1)) node = node[key];
      if (replacement === undefined) delete node[path.at(-1)];
      else node[path.at(-1)] = replacement;
      return copy;
    };
    // Facts an action doesn't read: only a mutation reads the config path.
    const unread = (action, path) =>
      (path[0] === "configPath" &&
        !["draft.local", "branch.push-draft", "pr.open-draft", "pr.update-draft"].includes(action)) ||
      (action === "pr.open-draft" && path[0] === "target" && ["number", "author"].includes(path[1]));
    await fc.assert(
      fc.property(
        fc.constantFrom(...cases),
        fc.nat(),
        fc.constantFrom(undefined, "unknown", null, 0, ""),
        ([, context, request], pick, replacement) => {
          const facts = [
            ...leaves(context).map((path) => ["context", path]),
            ...leaves(request).map((path) => ["request", path]),
          ].filter(([, path]) => !unread(request.action, path));
          const [which, path] = facts[pick % facts.length];
          // A config file named "unknown" is a path like any other, not the fact taken away.
          fc.pre(!(path[0] === "configPath" && replacement === "unknown"));
          const nextContext = which === "context" ? without(context, path, replacement) : context;
          const nextRequest = which === "request" ? without(request, path, replacement) : request;
          assert.equal(
            authorize(policyOf(), nextContext, nextRequest).decision,
            "deny",
            `${which}.${path.join(".")}=${replacement}`
          );
        }
      ),
      { numRuns: 400 }
    );
  });

  it("reports the first failing check, whatever else fails after it", async () => {
    // Prevents: a later, weaker reason masking an earlier one, or the reason depending on input order.
    const FAULTS = {
      policy: 1,
      action: [2, 3],
      repository: 4,
      actor: [5, 6],
      kind: 7,
      link: 8,
      protectedPath: 9,
      deniedPath: 10,
      protectedBranch: 11,
    };
    await fc.assert(
      fc.property(
        fc.record({
          policy: fc.boolean(),
          action: fc.constantFrom(null, 2, 3),
          repository: fc.boolean(),
          actor: fc.constantFrom(null, 5, 6),
          kind: fc.boolean(),
          link: fc.boolean(),
          protectedPath: fc.boolean(),
          deniedPath: fc.boolean(),
          protectedBranch: fc.boolean(),
        }),
        fc.boolean(),
        (faults, reverse) => {
          const objects = [change("docs/a.md")];
          if (faults.link) objects.push(change("docs/link", { mode: "120000" }));
          if (faults.protectedPath) objects.push(change("docs/SECURITY.md"));
          if (faults.deniedPath) objects.push(change("docs/evidence/a.md"));
          if (reverse) objects.reverse();
          const policy = faults.policy ? policyOf(GRANTS, { status: "invalid" }) : policyOf();
          const actor = faults.actor === 5 ? { ...USER, id: 99 } : faults.actor === 6 ? USER : APP;
          const context = local({
            actor,
            repository: faults.repository ? {} : { id: REPO_ID },
            target: branchTarget({ protected: faults.protectedBranch }),
          });
          const action = faults.action === 2 ? "push" : faults.action === 3 ? "pr.merge" : "branch.push-draft";
          const kind = faults.kind ? "poetry" : "documentation";
          const steps = Object.entries(faults)
            .filter(([, value]) => value)
            .map(([name, value]) => (Array.isArray(FAULTS[name]) ? value : FAULTS[name]));
          const record = check(authorize(policy, context, { action, kind, objects }));
          if (steps.length === 0) {
            assert.equal(record.decision, "allow");
          } else {
            assert.equal(record.step, Math.min(...steps), JSON.stringify(faults));
          }
        }
      ),
      { numRuns: 400 }
    );
  });

  it("gives the same bytes for the same inputs, however they are ordered or copied", async () => {
    await fc.assert(
      fc.property(
        anyCapability,
        anyKind,
        anyTarget,
        anyActor,
        fc.array(anyObject, { maxLength: 4 }),
        (action, kind, target, actor, objects) => {
          const once = authorizationJson(authorize(policyOf(), local({ target, actor }), { action, kind, objects }));
          const again = authorizationJson(
            authorize(structuredClone(policyOf()), structuredClone(local({ target, actor })), {
              action,
              kind,
              objects: structuredClone(objects).reverse(),
            })
          );
          assert.equal(once, again);
        }
      ),
      { numRuns: 300 }
    );
  });
});
