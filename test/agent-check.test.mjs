// `ci-kit agent check` (src/agent/check.mjs, R15; #113): the eight-step audit of an
// agent-authored pull request, over a real clone and fake GitHub readers. It runs no pull request
// code, writes nothing, and every fact it can't read or order is `unknown`, never `allow`.
// Each block names the #113 finding or design rule it holds.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHECK_CONTRACT,
  CHECK_LIMITS,
  agentCheck,
  decisionOf,
  declaredKind,
  evaluatorActor,
  verdictOf,
} from "../src/agent/check.mjs";
import { runAgent } from "../src/agent/command.mjs";
import { loadGrants } from "../src/agent/grants.mjs";
import { EXIT } from "../src/cli.mjs";
import {
  AGENT,
  ASSUMED,
  BRANCH,
  GRANTS,
  PERSON,
  REPO,
  T,
  USER_ID,
  ZERO,
  activityReader,
  contextReader,
  entry,
  grantsReader,
  listing,
  pullOf,
  scenario,
} from "./agent-history-fixtures.mjs";
import { assertContract, assertGolden, capture } from "./cli-helpers.mjs";
async function check(c, { activity = {}, grants = {}, context = {}, assumptions = ASSUMED } = {}) {
  const readers = {
    grants: grantsReader({ base: c.M0, ...grants }),
    context: contextReader(context),
    activity: activityReader(c, activity),
  };
  const result = await agentCheck({
    repository: REPO,
    number: 7,
    root: c.root,
    readers,
    env: {},
    assumptions,
    loadGrants,
  });
  assertContract("agent-check", result.document);
  return { ...result, reads: readers.activity.reads };
}
const byStep = (document, step) => document.decisions.filter((decision) => decision.step === step);

describe("ci-kit agent check: the audit", () => {
  it("allows a documentation pull request inside the grant under assumed retention, exit 0", async () => {
    const c = scenario();
    const { exit, document } = await check(c);
    assert.equal(exit, 0, JSON.stringify(document.decisions, null, 2));
    assert.equal(document.version, CHECK_CONTRACT);
    assert.equal(document.verdict, "allow");
    assert.equal(document.classification.classification, "agent");
    assert.deepEqual(document.kind, { status: "complete", kind: "documentation", reason: null });
    // Step 6: the creation (against its rule (a) baseline), the opening, then the push and the
    // update of the pull request open when it landed.
    const events = byStep(document, 6).map((d) => `${d.event.kind}:${d.action}:${d.decision}`);
    assert.deepEqual(events, [
      "creation:branch.push-draft:allow",
      "opening:pr.open-draft:allow",
      "push:branch.push-draft:allow",
      "push:pr.update-draft:allow",
    ]);
    // Step 7 names the base it compared against.
    assert.deepEqual(document.cumulative, {
      base: { ref: "main", sha: c.M0 },
      basis: "current-base",
      decision: "evaluated",
    });
    assert.equal(byStep(document, 7)[0].decision, "allow");
    // Every allow is within the current grant, never "was authorized then".
    assert.ok(document.decisions.every((d) => d.withinCurrentGrant === true));
  });

  it("golden: the document for that pull request", async () => {
    const c = scenario();
    const { document } = await check(c);
    // Commit ids depend on time; the golden holds the shape and the decisions.
    const text = JSON.stringify(document).replaceAll(c.M0, "<M0>").replaceAll(c.C1, "<C1>").replaceAll(c.C2, "<C2>");
    const stable = JSON.parse(text);
    for (const decision of stable.decisions) {
      if (decision.authorization) decision.authorization = { decision: decision.authorization.decision };
    }
    assertGolden("agent-check", stable);
  });

  it("is unknown in production, where neither retention assumption is established (#113 finding 2)", async () => {
    const c = scenario();
    const { exit, document, reads } = await check(c, { assumptions: { gapFree: false, ageUniform: false } });
    assert.equal(exit, 1);
    assert.equal(document.verdict, "unknown");
    assert.deepEqual(document.assumptions, { gapFree: false, ageUniform: false });
    const creation = byStep(document, 6).find((d) => d.event.kind === "creation");
    assert.equal(creation.decision, "unknown");
    assert.match(creation.reason, /assumption A1/);
    // Without A1 no baseline rule can use the base branch's evidence, so it isn't read.
    assert.equal(
      reads.some(([what, ref]) => what === "activity" && ref === "refs/heads/main"),
      false
    );
    // The push's own direct difference doesn't depend on retention.
    const push = byStep(document, 6).find((d) => d.event.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "allow");
  });

  it("denies a push outside the grant over its direct difference, whatever came before", async () => {
    const c = scenario({ second: { "README.md": "# app, edited by an agent\n" } });
    const { exit, document } = await check(c);
    assert.equal(exit, 1);
    assert.equal(document.verdict, "deny");
    const push = byStep(document, 6).find((d) => d.event.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
    assert.equal(push.authorization.reason, "path-not-granted");
    assert.deepEqual(push.authorization.paths, ["README.md"]);
    assert.equal(push.withinCurrentGrant, false);
  });

  it("reports the current-base verdict and names the base, so a base advance can change step 7 (#113 finding 3)", async () => {
    // The agent's push adds README.md, outside its grant. Against M0 the cumulative change holds it.
    const before = scenario({ second: { "README.md": "# app, edited by an agent\n" } });
    const first = await check(before);
    assert.equal(first.document.cumulative.base.sha, before.M0);
    assert.equal(byStep(first.document, 7)[0].decision, "deny");
    // A person lands the same README.md on main (M1). Against the current base the cumulative
    // change no longer holds it, so step 7 allows; the document names M1 so the reader knows
    // which base that verdict is against, and the push's own decision in step 6 still denies.
    const after = scenario({
      second: { "README.md": "# app, edited by an agent\n" },
      advance: { "README.md": "# app, edited by an agent\n" },
    });
    const second = await check(after);
    assert.equal(second.document.cumulative.base.sha, after.M1);
    assert.equal(second.document.cumulative.basis, "current-base");
    assert.equal(byStep(second.document, 7)[0].decision, "allow");
    const push = byStep(second.document, 6).find((d) => d.event.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
    assert.equal(second.document.verdict, "deny");
  });

  it("judges each push against the pull requests open when it landed, from the timeline (#113 finding 1)", async () => {
    const c = scenario();
    // Closed at minute 8 and reopened at minute 12: the push at minute 10 updated no open pull
    // request, so it has no pr.update-draft decision, and step 7 has no agent update to judge.
    const timeline = {
      status: "complete",
      reason: null,
      events: [
        { type: "closed", id: 1, time: T(8), actor: PERSON, commit: null },
        { type: "reopened", id: 2, time: T(12), actor: PERSON, commit: null },
      ],
      unrecognized: [],
    };
    const { document } = await check(c, { activity: { timeline } });
    const actions = byStep(document, 6).map((d) => `${d.event.kind}:${d.action}`);
    assert.deepEqual(actions, ["creation:branch.push-draft", "opening:pr.open-draft", "push:branch.push-draft"]);
    assert.equal(document.cumulative.decision, "opening");
    // A transition in the push's own second can't be ordered: unknown, never a smaller set.
    const tied = {
      ...timeline,
      events: [
        { type: "closed", id: 1, time: T(10) + 300, actor: PERSON, commit: null },
        { type: "reopened", id: 2, time: T(12), actor: PERSON, commit: null },
      ],
    };
    const unordered = await check(c, { activity: { timeline: tied } });
    assert.equal(unordered.document.verdict, "unknown");
    assert.ok(byStep(unordered.document, 6).some((d) => d.action === "pr.update-draft" && d.decision === "unknown"));
  });

  it("is unknown when the branch's head isn't what its activity ends at, of any type (#113 finding 5)", async () => {
    const c = scenario();
    // The newest activity on the head ref is a force push to another commit than the head.
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2),
      entry(3, 11, "force_push", c.C2, c.C1, PERSON)
    );
    const { document } = await check(c, { activity: { branchActivity } });
    assert.equal(document.verdict, "unknown");
    assert.ok(byStep(document, 6).some((d) => /newest activity doesn't end at the branch's head/.test(d.reason)));
  });

  it("denies a ready transition by the agent (step 8), and passes one by a person", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const ready = (actor) => ({
      status: "complete",
      reason: null,
      events: [{ type: "ready_for_review", id: 3, time: T(15), actor, commit: null }],
      unrecognized: [],
    });
    const agent = await check(c, { activity: { pull, timeline: ready(AGENT) } });
    const step8 = byStep(agent.document, 8);
    assert.equal(step8.length, 1);
    assert.equal(step8[0].decision, "deny");
    assert.equal(step8[0].action, "pr.mark-ready");
    const person = await check(c, { activity: { pull, timeline: ready(PERSON) } });
    assert.deepEqual(byStep(person.document, 8), []);
    assert.equal(person.document.verdict, "allow");
  });

  it("denies an agent's non-draft opening", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const { document } = await check(c, { activity: { pull } });
    const opening = byStep(document, 6).find((d) => d.event.kind === "opening");
    assert.equal(opening.decision, "deny");
    assert.match(opening.reason, /non-draft/);
  });

  // #113 review: the App a pull request was opened through is an authenticated opener.
  it("judges the opening by the agent App it was opened through, even when a person is the author", async () => {
    const c = scenario();
    const app = { appId: 55, appSlug: "docs-app", botUserId: 5500 };
    const grants = {
      ...GRANTS,
      agents: [...GRANTS.agents, { ...GRANTS.agents[0], id: "docs-app", identity: { type: "app", ...app } }],
    };
    const pull = { ...pullOf(c, { author: PERSON, draft: false }), app: { appId: 55 } };
    const { document } = await check(c, {
      activity: { pull },
      grants: { grants },
      context: { apps: { "docs-app": app } },
    });
    const opening = byStep(document, 6).find((d) => d.event.kind === "opening");
    assert.ok(opening, "the App's opening is an agent event");
    assert.deepEqual([opening.decision, opening.actor.entry], ["deny", "docs-app"]);
    assert.notEqual(document.verdict, "allow");
  });

  it("is unknown, not deny, for an opening whose draft state can't be established (#113 review)", async () => {
    const c = scenario();
    const pull = pullOf(c, { draft: false });
    const { document } = await check(c, {
      activity: { pull, timeline: { status: "unknown", reason: "a page failed", events: null, unrecognized: [] } },
    });
    const opening = byStep(document, 6).find((d) => d.event.kind === "opening");
    assert.equal(opening.decision, "unknown");
    // replay names the draft history it couldn't establish (#125 review).
    assert.match(opening.reason, /draft history isn't established/);
  });

  it("never allows an agent pull request whose identities weren't all read (#113 review)", async () => {
    const c = scenario();
    const { document, exit } = await check(c, {
      activity: { commits: { status: "unknown", reason: "cap", commits: null } },
    });
    assert.equal(document.classification.complete, false);
    assert.equal(document.verdict, "unknown");
    assert.equal(exit, 1);
    assert.match(byStep(document, 1)[0].reason, /classification is incomplete/);
  });

  it("judges a creation against the default branch when no pull request was open, not the pull's base (#113 review)", async () => {
    const c = scenario();
    const own = pullOf(c);
    const pull = { ...own, base: { ...own.base, ref: "develop" } };
    const { document } = await check(c, {
      activity: { pull, heads: { [BRANCH]: c.C2, main: c.M0, develop: c.M0 } },
    });
    const creation = byStep(document, 6).find((d) => d.event.kind === "creation" && d.action === "branch.push-draft");
    // develop isn't protected, so its baseline would be unknown; main's establishes the creation.
    assert.equal(creation.decision, "allow", creation.reason);
    const opening = byStep(document, 6).find((d) => d.event.kind === "opening");
    assert.equal(opening.decision, "unknown", "the opening is judged against its own base, develop");
  });

  it("is not-applicable, exit 0, for a person's pull request with complete listings", async () => {
    const c = scenario();
    const pull = pullOf(c, { author: PERSON, body: "A person's change.\n", labels: [] });
    const commits = {
      status: "complete",
      reason: null,
      commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
      entry(2, 10, "push", c.C1, c.C2, PERSON)
    );
    const { exit, document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(exit, 0);
    assert.equal(document.verdict, "not-applicable");
    assert.equal(document.ok, true);
    assert.deepEqual(document.decisions, []);
  });

  it("is unknown, never not-applicable, when a listing behind the classification is incomplete", async () => {
    const c = scenario();
    const pull = pullOf(c, { author: PERSON, body: "A person's change.\n", labels: [] });
    const commits = { status: "unknown", reason: "GitHub lists at most 250 commits of a pull request", commits: [] };
    const branchActivity = listing(entry(1, 5, "branch_creation", ZERO, c.C1, PERSON));
    const { exit, document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(exit, 1);
    assert.equal(document.verdict, "unknown");
    assert.match(document.notes.join("\n"), /250 commits/);
  });

  it("classifies a person's pull request with an agent attribution as agent-claimed, and audits it", async () => {
    const c = scenario();
    const pull = pullOf(c, { author: PERSON, labels: ["ci-kit/agent", "ci-kit/kind:documentation"] });
    const commits = {
      status: "complete",
      reason: null,
      commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
      entry(2, 10, "push", c.C1, c.C2, PERSON)
    );
    const { document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(document.classification.classification, "agent-claimed");
    assert.notEqual(document.verdict, "not-applicable");
  });

  it("exits 3 for an invalid grants file and 4 for one it couldn't read, with no decision", async () => {
    const c = scenario();
    const invalid = await check(c, { grants: { grants: { version: 1, agents: "everyone" } } });
    assert.equal(invalid.exit, 3);
    assert.equal(invalid.document.grants.status, "invalid");
    assert.deepEqual(invalid.document.decisions, []);
    const unreadable = await check(c, { grants: { fileError: Object.assign(new Error("HTTP 502"), { status: 502 }) } });
    assert.equal(unreadable.exit, 4);
    assert.equal(unreadable.document.grants.status, "unreadable");
    assert.equal(unreadable.document.repository.id, null);
  });

  it("is unknown when the pull request itself can't be read", async () => {
    const c = scenario();
    const { exit, document } = await check(c, {
      activity: { pullRequest: { status: "unknown", reason: "HTTP 502" } },
    });
    assert.equal(exit, 1);
    assert.equal(document.verdict, "unknown");
    assert.match(document.notes.join("\n"), /HTTP 502/);
  });

  it("is unknown for a head branch in another repository", async () => {
    const c = scenario();
    const pull = { ...pullOf(c), sameRepository: false };
    const { document } = await check(c, { activity: { pull } });
    assert.equal(document.verdict, "unknown");
    assert.match(document.notes.join("\n"), /another repository/);
  });

  it("is unknown past the cap on the branch's pull requests, and when the base's tip can't be read", async () => {
    const c = scenario();
    const pulls = {
      status: "complete",
      reason: null,
      pulls: Array.from({ length: CHECK_LIMITS.pulls + 1 }, (_, i) =>
        pullOf(c, { number: 100 + i, author: PERSON, createdAt: T(20) })
      ),
    };
    const capped = await check(c, { activity: { pulls } });
    assert.ok(byStep(capped.document, 5).some((d) => /more than 50 pull requests/.test(d.reason)));
    const noTip = await check(c, { activity: { heads: { [BRANCH]: c.C2, main: { unknown: "HTTP 502" } } } });
    assert.equal(noTip.document.cumulative.base.sha, null);
    assert.ok(byStep(noTip.document, 7).some((d) => /tip wasn't read \(HTTP 502\)/.test(d.reason)));
  });

  it("denies a revoked agent's push: revocation removes authorization, not scrutiny", async () => {
    const c = scenario();
    const FORMER = { id: 777, type: "User", login: "renamed-later" };
    const older = {
      ["f".repeat(40)]: {
        version: 1,
        agents: [{ ...GRANTS.agents[0], id: "old-agent", identity: { type: "user", userId: 777 } }],
      },
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1),
      entry(2, 10, "push", c.C1, c.C2, FORMER)
    );
    const { document } = await check(c, { grants: { older }, activity: { branchActivity } });
    assert.equal(document.history.versions, 2);
    const push = byStep(document, 6).find((d) => d.event.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.actor.role, "former-agent");
    assert.equal(push.decision, "deny");
    assert.equal(push.authorization.reason, "no-grant");
    assert.equal(document.verdict, "deny");
  });

  it("audits an agent's push to a person's pull request: the activity actor, not the author, decides", async () => {
    const c = scenario({ second: { "README.md": "# app, edited by an agent\n" } });
    const pull = pullOf(c, { author: PERSON });
    const commits = {
      status: "complete",
      reason: null,
      commits: [
        { sha: c.C2, message: "two\n\nCo-authored-by: maintainer <m@example.com>", author: PERSON, committer: PERSON },
      ],
    };
    const branchActivity = listing(
      entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
      entry(2, 10, "push", c.C1, c.C2)
    );
    const { document } = await check(c, { activity: { pull, commits, branchActivity } });
    assert.equal(document.classification.classification, "agent");
    const push = byStep(document, 6).find((d) => d.event.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
    assert.equal(push.authorization.reason, "path-not-granted");
  });

  it("never reads the pull request's code to run it: only git objects in the clone and the API", async () => {
    const c = scenario({ second: { "docs/guide.md": "# Guide\n", "scripts/postinstall.sh": "exit 1\n" } });
    const { document } = await check(c);
    // The script is judged as a path outside the grant; nothing ran it.
    const push = byStep(document, 6).find((d) => d.event.kind === "push" && d.action === "branch.push-draft");
    assert.equal(push.decision, "deny");
  });
});

describe("ci-kit agent check: step 4, the declared kind", () => {
  const pull = (body, labels) => ({ body, labels });
  it("needs exactly one body line and one label, agreeing on a known kind", () => {
    assert.equal(declaredKind(pull("ci-kit-kind: documentation\n", ["ci-kit/kind:documentation"])).status, "complete");
    const cases = [
      [pull("no line\n", ["ci-kit/kind:documentation"]), /no ci-kit-kind: line/],
      [pull("ci-kit-kind: documentation\nci-kit-kind: code\n", []), /more than one ci-kit-kind: line/],
      [pull("ci-kit-kind: documentation\n", []), /no ci-kit\/kind: label/],
      [pull("ci-kit-kind: documentation\n", ["ci-kit/kind:documentation", "ci-kit/kind:code"]), /more than one/],
      [pull("ci-kit-kind: code\n", ["ci-kit/kind:documentation"]), /different kinds/],
      [pull("ci-kit-kind: release\n", ["ci-kit/kind:release"]), /taxonomy knows/],
    ];
    for (const [value, reason] of cases) {
      const kind = declaredKind(value);
      assert.equal(kind.status, "deny", JSON.stringify(value));
      assert.match(kind.reason, reason);
    }
    assert.equal(declaredKind({ body: null, labels: [] }).status, "unknown");
    assert.equal(declaredKind({ body: "", labels: null }).status, "unknown");
  });

  it("denies a missing kind in the audit, exit 1", async () => {
    const c = scenario();
    const { exit, document } = await check(c, { activity: { pull: pullOf(c, { body: "No kind.\n" }) } });
    assert.equal(exit, 1);
    assert.equal(byStep(document, 4)[0].decision, "deny");
  });
});

describe("ci-kit agent check: actors and verdicts", () => {
  it("gives a current agent its entry's identity, a former agent its own account, and others none", () => {
    const current = { agents: [{ id: "docs-agent", identity: { type: "user", userId: USER_ID } }] };
    assert.deepEqual(
      evaluatorActor({ role: "current-agent", entry: "docs-agent", via: "activity-actor" }, AGENT, current),
      {
        type: "user",
        id: USER_ID,
        authenticatedBy: "activity-actor",
      }
    );
    assert.equal(evaluatorActor({ role: "current-agent", entry: "gone", via: "activity-actor" }, AGENT, current), null);
    assert.deepEqual(evaluatorActor({ role: "former-agent", via: "activity-actor" }, { id: 777 }, current), {
      type: "user",
      id: 777,
      authenticatedBy: "activity-actor",
    });
    assert.equal(evaluatorActor({ role: "former-agent", via: "activity-actor" }, { id: "777" }, current), null);
    // A former App stays an App: its id is never read as a user's (#113 review).
    assert.equal(
      evaluatorActor({ role: "former-agent", via: "pull-request-app" }, { appId: USER_ID }, current).type,
      "app"
    );
    assert.equal(evaluatorActor({ role: "agent-unmatched" }, AGENT, current), null);
    assert.equal(evaluatorActor({ role: "unknown" }, AGENT, current), null);
    const app = {
      agents: [{ id: "bot", identity: { type: "app", appId: 9, appSlug: "bot", botUserId: 99 } }],
    };
    assert.deepEqual(evaluatorActor({ role: "current-agent", entry: "bot", via: "pull-request-app" }, {}, app), {
      type: "app",
      appId: 9,
      appSlug: "bot",
      botUserId: 99,
      mapping: "verified",
      authenticatedBy: "pull-request-app",
    });
  });

  it("reads a deny for a fact it couldn't read as unknown, and keeps every other deny (#113)", () => {
    assert.deepEqual(decisionOf({ decision: "allow" }), { decision: "allow", withinCurrentGrant: true });
    assert.deepEqual(decisionOf({ decision: "deny", reason: "context-unknown" }), {
      decision: "unknown",
      withinCurrentGrant: null,
    });
    for (const reason of ["never-grantable", "no-grant", "path-not-granted", "policy-invalid", undefined]) {
      assert.deepEqual(decisionOf({ decision: "deny", reason }), { decision: "deny", withinCurrentGrant: false });
    }
  });

  it("any deny is a deny, else any unknown is unknown, else allow", () => {
    assert.equal(verdictOf([]), "allow");
    assert.equal(verdictOf([{ decision: "allow" }, { decision: "unknown" }]), "unknown");
    assert.equal(verdictOf([{ decision: "unknown" }, { decision: "deny" }]), "deny");
  });
});

describe("ci-kit agent check: the command", () => {
  it("needs --pull-request, refuses options that would name a fact, and exits 2 for usage", async () => {
    for (const argv of [
      ["check"],
      ["check", "--pull-request", "0"],
      ["check", "--pull-request", "7", "--grants", "x.json"],
      ["check", "--pull-request", "7", "--assume-gap-free"],
    ]) {
      const result = await capture(runAgent, { argv, env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" } });
      assert.equal(result.code, EXIT.usage, `${argv.join(" ")}: ${result.out}`);
    }
  });

  it("runs the audit with the injected readers and prints the document", async () => {
    const c = scenario();
    const result = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root, "--json"],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c),
    });
    assertContract("agent-check", result.json);
    // In production the retention assumptions aren't established: the creation is unknown.
    assert.equal(result.code, EXIT.findings);
    assert.equal(result.json.verdict, "unknown");
    assert.deepEqual(result.json.assumptions, { gapFree: false, ageUniform: false });
    const text = await capture(runAgent, {
      argv: ["check", "--pull-request", "7", "--root", c.root],
      env: { GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "t" },
      grantsReader: grantsReader({ base: c.M0 }),
      reader: contextReader(),
      activityReader: activityReader(c),
    });
    assert.equal(text.code, EXIT.findings);
    assert.match(text.out, /^unknown: /m);
  });
});

// #113 review, finding B: an identity that appears only in the pull request's timeline is still on
// it. A person's pull request that an agent marks ready, converts, reviews or closes is an agent
// pull request, so step 8 runs and the transition is judged; it never ends not-applicable.
describe("ci-kit agent check: timeline-only actors (finding B)", () => {
  /** A person's pull request: authored, created and pushed by a person, with complete listings. */
  function personal(c, { draft = true } = {}) {
    return {
      pull: pullOf(c, { author: PERSON, draft }),
      commits: {
        status: "complete",
        reason: null,
        commits: [{ sha: c.C2, message: "two", author: PERSON, committer: PERSON }],
      },
      branchActivity: listing(
        entry(1, 5, "branch_creation", ZERO, c.C1, PERSON),
        entry(2, 10, "push", c.C1, c.C2, PERSON)
      ),
    };
  }
  const timeline = (events, unrecognized = []) => ({ status: "complete", reason: null, events, unrecognized });
  const ready = (actor, id = 3) => ({ type: "ready_for_review", id, time: T(15), actor, commit: null });

  it("a current agent that only marked a person's pull request ready: agent, and step 8 denies it", async () => {
    const c = scenario();
    const { document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(AGENT)]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.notEqual(document.verdict, "not-applicable");
    const step8 = byStep(document, 8);
    assert.deepEqual(
      step8.map((d) => [d.action, d.decision]),
      [["pr.mark-ready", "deny"]]
    );
    assert.equal(document.verdict, "deny");
  });

  it("a former agent's ready transition: scrutiny survives revocation, and it is denied", async () => {
    const c = scenario();
    const FORMER = { id: 777, type: "User", login: "renamed-later" };
    const older = {
      ["f".repeat(40)]: {
        version: 1,
        agents: [{ ...GRANTS.agents[0], id: "old-agent", identity: { type: "user", userId: 777 } }],
      },
    };
    const { document } = await check(c, {
      grants: { older },
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(FORMER)]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.equal(byStep(document, 8)[0]?.decision, "deny");
  });

  it("an agent App's bot account marking ready: agent, and denied", async () => {
    const c = scenario();
    const app = { appId: 55, appSlug: "docs-app", botUserId: 5500 };
    const grants = {
      ...GRANTS,
      agents: [...GRANTS.agents, { ...GRANTS.agents[0], id: "docs-app", identity: { type: "app", ...app } }],
    };
    const BOT = { id: 5500, type: "Bot", login: "docs-app[bot]" };
    const { document } = await check(c, {
      grants: { grants },
      context: { apps: { "docs-app": app } },
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(BOT)]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.equal(byStep(document, 8)[0]?.decision, "deny");
  });

  it("an agent that only converted the pull request to a draft still makes it an agent pull request", async () => {
    const c = scenario();
    const convert = { type: "convert_to_draft", id: 4, time: T(14), actor: AGENT, commit: null };
    const { document } = await check(c, {
      activity: { ...personal(c, { draft: true }), timeline: timeline([convert]) },
    });
    assert.equal(document.classification.classification, "agent");
    assert.notEqual(document.verdict, "not-applicable");
  });

  // Independent review: a review bot or a stale bot no grant names is on many people's pull
  // requests. Reviewing, closing or reopening isn't a transition step 8 judges, so it never makes
  // a person's pull request an agent's.
  it("a review bot's review, or a bot's close and reopen, leaves a person's pull request not-applicable", async () => {
    const c = scenario();
    const BOT = { id: 136622811, type: "Bot", login: "coderabbitai[bot]" };
    const events = [
      { type: "reviewed", id: 5, time: T(12), actor: BOT, commit: c.C2, state: "commented" },
      { type: "closed", id: 6, time: T(13), actor: BOT, commit: null },
      { type: "reopened", id: 7, time: T(14), actor: BOT, commit: null },
      { type: "reviewed", id: 8, time: T(15), actor: AGENT, commit: c.C2, state: "commented" },
    ];
    const { exit, document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline(events) },
    });
    assert.equal(document.verdict, "not-applicable", JSON.stringify(document.classification));
    assert.equal(exit, 0);
  });

  it("an ungranted bot that marks a person's pull request ready is still scrutinized, never not-applicable", async () => {
    const c = scenario();
    const BOT = { id: 9900, type: "Bot", login: "stranger[bot]" };
    const { document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(BOT)]) },
    });
    assert.notEqual(document.verdict, "not-applicable");
  });

  it("a person's ready transition on a person's pull request stays not-applicable", async () => {
    const c = scenario();
    const { exit, document } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(PERSON)]) },
    });
    assert.equal(exit, 0);
    assert.equal(document.verdict, "not-applicable");
  });

  it("an incomplete timeline, or an event ci-kit doesn't recognize, is unknown, never not-applicable", async () => {
    const c = scenario();
    const incomplete = await check(c, {
      activity: {
        ...personal(c),
        timeline: { status: "unknown", reason: "a page failed", events: [], unrecognized: [] },
      },
    });
    assert.equal(incomplete.exit, 1);
    assert.equal(incomplete.document.verdict, "unknown");
    assert.match(incomplete.document.notes.join("\n"), /timeline: a page failed/);
    const novel = await check(c, { activity: { ...personal(c), timeline: timeline([], ["some_new_event"]) } });
    assert.equal(novel.exit, 1);
    assert.equal(novel.document.verdict, "unknown");
  });

  it("reads the pull request's own timeline once, and judges the transitions it classified", async () => {
    const c = scenario();
    const { reads } = await check(c, {
      activity: { ...personal(c, { draft: false }), timeline: timeline([ready(AGENT)]) },
    });
    assert.equal(reads.filter(([what, number]) => what === "timeline" && number === 7).length, 1);
  });
});

// #122 review: the classification takes the grants file's history. An agent pull request whose
// history wasn't read completely is still an agent's, and can't end allowed.
describe("ci-kit agent check: an incomplete grants history", () => {
  it("classifies the agent's pull request as agent, incomplete, and never allows it", async () => {
    const c = scenario();
    const listing = { items: [c.M0], complete: false, pages: 1, reason: "cap" };
    const { exit, document } = await check(c, { grants: { listing } });
    assert.equal(document.history.status, "unknown");
    assert.deepEqual([document.classification.classification, document.classification.complete], ["agent", false]);
    assert.ok(byStep(document, 1).some((d) => d.decision === "unknown"));
    assert.notEqual(document.verdict, "allow");
    assert.equal(exit, 1);
  });
});
