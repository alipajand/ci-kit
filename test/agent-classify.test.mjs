// R15's historical identity classification (src/agent/classify.mjs): current, former and
// unmatched agents, people, and `unknown`; self-declared attribution only adds scrutiny; an
// unknown classification never becomes `not-applicable`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { attributionOf, classifyIdentity, classifyPullRequest } from "../src/agent/classify.mjs";
import { mergeIdentities } from "../src/agent/history.mjs";
import { DOCS_BOT, TRIAGE, loaded } from "./agent-fixtures.mjs";

const ROOT = join(import.meta.dirname, "..");
// CI pins FC_SEED; a failing property replays with FC_SEED=<seed> npm test (as properties.test.js).
const SEED = process.env.FC_SEED;
if (SEED !== undefined && SEED !== "" && !/^-?[0-9]{1,10}$/.test(SEED)) throw new Error("FC_SEED must be an integer");
const RUNS = SEED === undefined || SEED === "" ? {} : { seed: Number(SEED) };
const current = loaded().policy;
const mapped = new Map([["docs-bot", true]]);
const REVOKED_USER = { type: "user", userId: 777 };
const REVOKED_APP = { type: "app", appId: 5000, appSlug: "old-bot", botUserId: 50001 };

/** A complete history naming the current entries and the revoked ones. */
const history = (extra = [], status = "complete") => {
  const merged = mergeIdentities([DOCS_BOT.identity, TRIAGE.identity, REVOKED_USER, REVOKED_APP, ...extra]);
  return {
    status,
    identities: merged.identities,
    conflicts: merged.conflicts,
    conflictAccounts: merged.conflictAccounts,
  };
};
const role = (subject, options = {}) =>
  classifyIdentity(subject, { current, history: history(), mappings: mapped, ...options }).role;

describe("agent classify: one identity", () => {
  // A deleted account's events are shown as GitHub's `ghost` User (id 10137). A deleted agent
  // machine user would otherwise read as a person, so it is unknown, whatever the source.
  it("classifies GitHub's deleted-account placeholder as unknown, never a person", () => {
    for (const via of ["activity-actor", "timeline-actor", "pull-request-author", "commit-author"]) {
      const answer = classifyIdentity(
        { via, type: "User", id: 10137, login: "ghost" },
        { current, history: history(), mappings: mapped }
      );
      assert.equal(answer.role, "unknown", via);
      assert.match(answer.reason, /deleted account/);
    }
    // An App's id is another namespace: App 10137 isn't the placeholder.
    assert.equal(role({ via: "pull-request-app", appId: 10137 }), "agent-unmatched");
  });

  // #122 review: an account a conflicting App named only in some version is never a person's.
  it("never classifies an account a conflicting App named in any version as a person's", () => {
    const app = { type: "app", appId: 6000, appSlug: "moved-bot", botUserId: 60001 };
    const h = history([app, { ...app, botUserId: 60002 }]);
    for (const id of [60001, 60002]) {
      assert.equal(role({ via: "activity-actor", type: "User", id }, { history: h }), "agent-unmatched", String(id));
    }
  });

  it("matches a current user or App entry by its numeric id", () => {
    const triage = classifyIdentity(
      { via: "activity-actor", type: "User", id: TRIAGE.identity.userId },
      { current, history: history(), mappings: mapped }
    );
    assert.deepEqual(
      { ...triage },
      {
        via: "activity-actor",
        role: "current-agent",
        entry: "triage",
        reason: "matches one entry of the current grants",
      }
    );
    assert.equal(role({ via: "activity-actor", type: "Bot", id: DOCS_BOT.identity.botUserId }), "current-agent");
    assert.equal(role({ via: "pull-request-app", appId: DOCS_BOT.identity.appId }), "current-agent");
  });

  it("keeps a revoked identity an agent: former, never a person's", () => {
    assert.equal(role({ via: "activity-actor", type: "User", id: 777 }), "former-agent");
    assert.equal(role({ via: "commit-author", type: "Bot", id: 50001 }), "former-agent");
    assert.equal(role({ via: "pull-request-app", appId: 5000 }), "former-agent");
    // Even while the history is incomplete, what it did name stays an agent.
    assert.equal(
      role({ via: "activity-actor", type: "User", id: 777 }, { history: history([], "unknown") }),
      "former-agent"
    );
    // And while the current grants can't be read.
    assert.equal(role({ via: "activity-actor", type: "User", id: 777 }, { current: null }), "former-agent");
  });

  it("is agent-unmatched for a Bot or App no entry names, or an App entry whose mapping isn't confirmed", () => {
    assert.equal(role({ via: "activity-actor", type: "Bot", id: 49699333 }), "agent-unmatched");
    assert.equal(role({ via: "pull-request-app", appId: 31337 }), "agent-unmatched");
    for (const mapping of [false, "unknown", undefined]) {
      const mappings = new Map(mapping === undefined ? [] : [["docs-bot", mapping]]);
      assert.equal(
        role({ via: "activity-actor", type: "Bot", id: DOCS_BOT.identity.botUserId }, { mappings }),
        "agent-unmatched"
      );
    }
  });

  it("is agent-unmatched for an id an entry shares without a full match", () => {
    // A user entry's id read as a Bot account, and an App's bot id read as a User account.
    assert.equal(role({ via: "activity-actor", type: "Bot", id: TRIAGE.identity.userId }), "agent-unmatched");
    assert.equal(role({ via: "activity-actor", type: "User", id: DOCS_BOT.identity.botUserId }), "agent-unmatched");
  });

  it("is agent-unmatched for an identity a conflicting mapping in the history touches", () => {
    const conflicted = history([{ ...REVOKED_APP, botUserId: 50002 }]);
    assert.equal(role({ via: "activity-actor", type: "Bot", id: 50001 }, { history: conflicted }), "agent-unmatched");
    assert.equal(role({ via: "pull-request-app", appId: 5000 }, { history: conflicted }), "agent-unmatched");
  });

  it("is a person only for a User no version names, with the history complete and the grants read", () => {
    assert.equal(role({ via: "activity-actor", type: "User", id: 42 }), "person");
    assert.equal(role({ via: "activity-actor", type: "User", id: 42 }, { history: history([], "unknown") }), "unknown");
    assert.equal(role({ via: "activity-actor", type: "User", id: 42 }, { history: null }), "unknown");
    assert.equal(role({ via: "activity-actor", type: "User", id: 42 }, { current: null }), "unknown");
    assert.equal(role({ via: "pull-request-app", appId: 31337 }, { history: history([], "unknown") }), "unknown");
  });

  it("is unknown for an identity that wasn't read, isn't authenticated, or isn't a User or Bot", () => {
    assert.equal(role({ via: "activity-actor", unknown: "the actor's type couldn't be read" }), "unknown");
    assert.equal(role({ via: "activity-actor", type: "User", id: 0 }), "unknown");
    assert.equal(role({ via: "activity-actor", type: "User", id: "42" }), "unknown");
    assert.equal(role({ via: "activity-actor", type: "Organization", id: 42 }), "unknown");
    assert.equal(role({ via: "trailer", type: "User", id: TRIAGE.identity.userId }), "unknown");
    assert.equal(role(null), "unknown");
  });

  it("never classifies an identity any version names as a person's (property)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2 ** 31 }),
        fc.constantFrom("User", "Bot"),
        fc.constantFrom("activity-actor", "commit-author", "pull-request-author", "timeline-actor"),
        fc.boolean(),
        fc.constantFrom("complete", "unknown"),
        (id, type, via, asApp, status) => {
          const identity = asApp
            ? { type: "app", appId: id + 1, appSlug: "x-bot", botUserId: id }
            : { type: "user", userId: id };
          const h = { ...history([identity], status) };
          const answer = classifyIdentity({ via, type, id }, { current, history: h, mappings: new Map() });
          return answer.role !== "person";
        }
      ),
      RUNS
    );
  });
});

describe("agent classify: attribution", () => {
  it("names an agent through a trailer, the label or the body line, recording no text", () => {
    const answer = attributionOf({
      messages: ["fix\n\nCo-authored-by: helper[bot] <1+helper[bot]@users.noreply.github.com>", "Generated-by: a tool"],
      labels: ["ci-kit/agent", "bug"],
      body: "Summary\nci-kit-agent: docs-bot\n",
    });
    assert.deepEqual(JSON.parse(JSON.stringify(answer)), {
      claimed: true,
      claims: [
        { source: "body", key: "ci-kit-agent" },
        { source: "label", key: "ci-kit/agent" },
        { source: "trailer", key: "co-authored-by" },
        { source: "trailer", key: "generated-by" },
      ],
    });
  });

  it("names an agent by a slug the grants history knows, as a whole word only", () => {
    const named = attributionOf({
      messages: ["Co-authored-by: docs-bot <x@example.com>"],
      labels: [],
      body: "",
      slugs: ["docs-bot"],
    });
    assert.equal(named.claimed, true);
    const other = attributionOf({
      messages: ["Co-authored-by: my-docs-bot2 <x@example.com>"],
      labels: [],
      body: "",
      slugs: ["docs-bot"],
    });
    assert.equal(other.claimed, false);
    // A slug that isn't of GitHub's form never reaches a pattern.
    assert.equal(
      attributionOf({ messages: ["Co-authored-by: a.* <x>"], labels: [], body: "", slugs: [".*"] }).claimed,
      false
    );
  });

  it("claims nothing for a person's trailer, and is unknown when a source wasn't read", () => {
    assert.equal(
      attributionOf({ messages: ["Signed-off-by: A <a@example.com>"], labels: [], body: "" }).claimed,
      false
    );
    assert.equal(attributionOf({ messages: null, labels: [], body: "" }).claimed, "unknown");
    assert.equal(attributionOf({ messages: [], labels: null, body: "" }).claimed, "unknown");
    assert.equal(attributionOf({ messages: [], labels: [], body: 7 }).claimed, "unknown");
    // A source that was read and names an agent decides it, whatever wasn't read.
    assert.equal(attributionOf({ messages: null, labels: ["ci-kit/agent"], body: null }).claimed, true);
  });
});

describe("agent classify: the pull request", () => {
  const person = { role: "person" };
  const none = { claimed: false, claims: [] };
  const read = { status: "complete" };
  const classify = (input) => classifyPullRequest({ history: read, ...input });

  it("is agent when any identity is a current, former or unmatched agent", () => {
    for (const agent of ["current-agent", "former-agent", "agent-unmatched"]) {
      const answer = classify({ roles: [person, { role: agent }], complete: true, attribution: none });
      assert.equal(answer.classification, "agent");
    }
    // An agent found while a listing is incomplete is still an agent, and not complete.
    const partial = classify({ roles: [{ role: "former-agent" }], complete: false, attribution: none });
    assert.deepEqual([partial.classification, partial.complete], ["agent", false]);
  });

  // #122 review: an agent found in a history that wasn't read completely stays an agent, and the
  // result isn't complete, so a later step reports unknown.
  it("is not complete when the grants file's history wasn't read completely, or wasn't given", () => {
    for (const history of [{ status: "unknown" }, undefined]) {
      const agent = classifyPullRequest({
        roles: [{ role: "former-agent" }],
        complete: true,
        attribution: none,
        history,
      });
      assert.deepEqual([agent.classification, agent.complete], ["agent", false]);
      const people = classifyPullRequest({ roles: [person], complete: true, attribution: none, history });
      assert.deepEqual([people.classification, people.complete], ["unknown", false]);
    }
  });

  it("never reports no authenticated identity as complete, even with a claim", () => {
    for (const attribution of [none, { claimed: true, claims: [] }]) {
      const answer = classify({ roles: [], complete: true, attribution });
      assert.deepEqual(
        [answer.classification, answer.complete, answer.reason],
        ["unknown", false, "no authenticated identity was read"]
      );
    }
  });

  it("is unknown, never not-applicable, when an identity, a listing or attribution can't be read", () => {
    const cases = [
      { roles: [person, { role: "unknown" }], complete: true, attribution: none },
      { roles: [person], complete: false, attribution: none },
      { roles: null, complete: true, attribution: none },
      { roles: [person], complete: true, attribution: { claimed: "unknown" } },
      { roles: [], complete: true, attribution: none },
    ];
    for (const input of cases) {
      assert.equal(classify(input).classification, "unknown", JSON.stringify(input));
    }
  });

  it("is agent-claimed when only attribution names an agent, and not-applicable otherwise", () => {
    const claimed = classify({ roles: [person], complete: true, attribution: { claimed: true } });
    assert.deepEqual([claimed.classification, claimed.attribution], ["agent-claimed", "agent-claimed"]);
    const clear = classify({ roles: [person, person], complete: true, attribution: none });
    assert.deepEqual([clear.classification, clear.complete], ["not-applicable", true]);
  });
});

describe("agent classify: no other source", () => {
  it("is pure: no file, environment, network or clock", () => {
    const code = readFileSync(join(ROOT, "src/agent/classify.mjs"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(code, /process\.env|node:|fetch\(|Date\.|Math\.random|^import /m);
  });
});
