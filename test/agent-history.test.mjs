// R15's trusted grants history (src/agent/history.mjs): every version of the grants file in the
// trusted source's history, every policy-repository source it named, and `unknown` whenever any
// of it can't be read completely. "Revocation removes authorization, not scrutiny."

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { apiGrantsReader, gitBlobId } from "../src/agent/grants.mjs";
import { HISTORY_LIMITS, identitiesIn, loadGrantsHistory, mergeIdentities, versionOf } from "../src/agent/history.mjs";
import { DOCS_BOT, GRANTS, SHA, TRIAGE, bytes } from "./agent-fixtures.mjs";

const ROOT = join(import.meta.dirname, "..");
const BASE = { name: "acme/app", id: 4242 };
const POLICY = { name: "acme/policy", id: 5151 };
const REVOKED = { id: "old", identity: { type: "user", userId: 777 }, capabilities: ["read"], kinds: ["issue"] };

/** A load as `loadGrants` gives it, from `commit` of acme/app, or a redirect from it. */
const load = (commit = SHA("1"), redirectedFrom = null) => ({
  status: "loaded",
  source: redirectedFrom
    ? { repository: POLICY, commit: SHA("a"), redirectedFrom: { repository: BASE, commit } }
    : { repository: BASE, commit },
});

/**
 * A reader over `repos`: `{ [name]: { id, history: { [tip]: [commits newest first] },
 * files: { [commit]: document | null } } }`. A document that is a string is the file's raw text.
 */
function reader(repos, { listing = {} } = {}) {
  const calls = [];
  return {
    calls,
    async repository(name) {
      calls.push(["repository", name]);
      const repo = repos[name];
      if (!repo) throw Object.assign(new Error("HTTP 404"), { status: 404 });
      return { id: repo.id, fullName: name, defaultBranch: "main" };
    },
    async fileCommits(name, id, commit) {
      calls.push(["fileCommits", name, id, commit]);
      if (listing[name]) return listing[name];
      return { items: repos[name].history[commit] ?? [], complete: true, pages: 1 };
    },
    async file(name, commit) {
      calls.push(["file", name, commit]);
      const doc = repos[name].files[commit];
      if (doc === undefined) throw Object.assign(new Error("HTTP 502"), { status: 502 });
      if (doc === null) return null;
      const content = bytes(doc);
      return { bytes: content, blob: gitBlobId(content) };
    },
  };
}

const withAgents = (...agents) => ({ version: 1, agents });

describe("agent grants history: versions", () => {
  it("reads identities from a valid file, a redirect and an invalid file that is still JSON", () => {
    assert.deepEqual(versionOf(bytes(GRANTS)).identities, [DOCS_BOT.identity, TRIAGE.identity]);
    assert.deepEqual(versionOf(bytes({ version: 1, source: { repository: "acme/policy", ref: SHA("a") } })), {
      kind: "redirect",
      identities: [],
      redirect: { repository: "acme/policy", ref: SHA("a") },
    });
    const invalid = versionOf(bytes({ version: 1, agents: [{ identity: { type: "user", userId: 9 } }] }));
    assert.deepEqual(invalid, { kind: "invalid", identities: [{ type: "user", userId: 9 }], redirect: null });
    const both = versionOf(bytes({ version: 1, agents: [], source: { repository: "acme/policy", ref: SHA("b") } }));
    assert.deepEqual(both.redirect, { repository: "acme/policy", ref: SHA("b") });
  });

  it("can't read a version that isn't JSON, or an agent whose identity it can't read", () => {
    assert.equal(versionOf(bytes("{ not json")).kind, "unreadable");
    assert.equal(versionOf(new Uint8Array([0xff, 0xfe])).kind, "unreadable");
    assert.equal(versionOf(bytes({ agents: [{ identity: { type: "user", userId: "9" } }] })).kind, "unreadable");
    assert.equal(versionOf(bytes({ agents: [{}] })).kind, "unreadable");
    assert.equal(versionOf(bytes({ agents: "everyone" })).kind, "unreadable");
    assert.deepEqual(identitiesIn([]), []);
    assert.deepEqual(identitiesIn({ version: 1 }), []);
  });

  it("merges identities and records conflicting mappings", () => {
    const app = { type: "app", appId: 1, appSlug: "a", botUserId: 10 };
    assert.deepEqual(mergeIdentities([app, { ...app, botUserId: null }]), {
      identities: [app],
      conflicts: [],
      conflictAccounts: [],
    });
    assert.deepEqual(mergeIdentities([{ ...app, botUserId: null }, app]).identities, [app]);
    assert.deepEqual(mergeIdentities([app, { ...app, botUserId: 11 }]).conflicts, ["app:1"]);
    assert.deepEqual(mergeIdentities([app, { ...app, appSlug: "b" }]).conflicts, ["app:1"]);
    // One account id that is both a person's entry and an App's bot account.
    assert.deepEqual(mergeIdentities([app, { type: "user", userId: 10 }]).conflicts, ["app:1", "user:10"]);
  });

  // #122 review: every account a conflicting record named is kept, not only the merged one.
  it("keeps every account id a conflicting App named, and checks collisions against all of them", () => {
    const app = { type: "app", appId: 1, appSlug: "a", botUserId: 10 };
    const moved = mergeIdentities([app, { ...app, botUserId: 11 }]);
    assert.deepEqual(moved.identities, [app]);
    assert.deepEqual(moved.conflictAccounts, [10, 11]);
    // Account 11 was the App's only in a later version; a user entry with it collides too.
    const shared = mergeIdentities([app, { ...app, botUserId: 11 }, { type: "user", userId: 11 }]);
    assert.deepEqual(shared.conflicts, ["app:1", "user:11"]);
    assert.deepEqual(shared.conflictAccounts, [10, 11]);
  });
});

describe("agent grants history: the trusted source", () => {
  it("names a revoked identity that only an earlier version held", async () => {
    const r = reader({
      "acme/app": {
        id: BASE.id,
        history: { [SHA("1")]: [SHA("1"), SHA("2")] },
        files: { [SHA("1")]: withAgents(DOCS_BOT), [SHA("2")]: withAgents(DOCS_BOT, REVOKED) },
      },
    });
    const history = await loadGrantsHistory({ load: load(), reader: r });
    assert.equal(history.status, "complete");
    assert.deepEqual(
      history.identities.map((identity) => identity.userId ?? identity.appId),
      [DOCS_BOT.identity.appId, 777]
    );
    assert.deepEqual(
      history.versions.map((version) => version.kind),
      ["grants", "grants"]
    );
  });

  it("reads the trusted commit itself, and a version where the file was deleted", async () => {
    const r = reader({
      "acme/app": {
        id: BASE.id,
        history: { [SHA("1")]: [SHA("2"), SHA("3")] },
        files: { [SHA("1")]: null, [SHA("2")]: null, [SHA("3")]: withAgents(REVOKED) },
      },
    });
    const history = await loadGrantsHistory({ load: load(), reader: r });
    assert.equal(history.status, "complete");
    assert.deepEqual(
      history.versions.map((version) => [version.commit, version.kind]),
      [
        [SHA("1"), "absent"],
        [SHA("2"), "absent"],
        [SHA("3"), "grants"],
      ]
    );
    assert.deepEqual(history.identities, [{ type: "user", userId: 777 }]);
  });

  it("follows every source transition to its pinned commit, and no second redirect", async () => {
    const r = reader({
      "acme/app": {
        id: BASE.id,
        history: { [SHA("1")]: [SHA("1"), SHA("2"), SHA("3")] },
        files: {
          [SHA("1")]: { version: 1, source: { repository: "acme/policy", ref: SHA("a") } },
          [SHA("2")]: { version: 1, source: { repository: "acme/policy", ref: SHA("b") } },
          [SHA("3")]: withAgents(TRIAGE),
        },
      },
      "acme/policy": {
        id: POLICY.id,
        history: { [SHA("a")]: [SHA("a"), SHA("b")], [SHA("b")]: [SHA("b"), SHA("c")] },
        files: {
          [SHA("a")]: withAgents(DOCS_BOT),
          [SHA("b")]: withAgents(REVOKED),
          [SHA("c")]: { version: 1, source: { repository: "acme/elsewhere", ref: SHA("d") } },
        },
      },
    });
    const history = await loadGrantsHistory({ load: load(SHA("1"), true), reader: r });
    assert.equal(history.status, "complete", history.reason);
    assert.deepEqual(
      history.sources.map((source) => [source.repository.name, source.commit, source.pinned]),
      [
        ["acme/app", SHA("1"), false],
        ["acme/policy", SHA("a"), true],
        ["acme/policy", SHA("b"), true],
      ]
    );
    assert.deepEqual(history.identities.map((identity) => identity.type).sort(), ["app", "user", "user"]);
    assert.ok(!r.calls.some(([, name]) => name === "acme/elsewhere"), "a second redirect is never followed");
  });

  it("starts from the commit a redirect came from, never from the policy repository's pin", async () => {
    const r = reader({
      "acme/app": { id: BASE.id, history: { [SHA("1")]: [SHA("1")] }, files: { [SHA("1")]: withAgents(TRIAGE) } },
    });
    await loadGrantsHistory({ load: load(SHA("1"), true), reader: r });
    assert.deepEqual(r.calls[1], ["fileCommits", "acme/app", BASE.id, SHA("1")]);
  });

  it("is unknown, keeping the identities read so far, when any of it can't be read completely", async () => {
    const repos = () => ({
      "acme/app": {
        id: BASE.id,
        history: { [SHA("1")]: [SHA("1"), SHA("2")] },
        files: { [SHA("1")]: withAgents(TRIAGE), [SHA("2")]: withAgents(REVOKED) },
      },
    });
    const capped = await loadGrantsHistory({
      load: load(),
      reader: reader(repos(), { listing: { "acme/app": { items: [SHA("1")], complete: false, reason: "cap" } } }),
    });
    assert.equal(capped.status, "unknown");
    assert.match(capped.reason, /wasn't listed to its end \(cap\)/);

    const failed = repos();
    delete failed["acme/app"].files[SHA("2")];
    const partial = await loadGrantsHistory({ load: load(), reader: reader(failed) });
    assert.equal(partial.status, "unknown");
    assert.match(partial.reason, /HTTP 502/);
    assert.deepEqual(partial.identities, [{ type: "user", userId: TRIAGE.identity.userId }]);

    const garbled = repos();
    garbled["acme/app"].files[SHA("2")] = "{ broken";
    const unreadable = await loadGrantsHistory({ load: load(), reader: reader(garbled) });
    assert.equal(unreadable.status, "unknown");
    assert.match(unreadable.reason, /isn't strict JSON/);
  });

  it("is unknown when the trusted source wasn't read, or the repository's id changed", async () => {
    for (const bad of [
      null,
      { status: "unreadable", source: null },
      { version: 1, source: { repository: BASE, commit: "x" } },
    ]) {
      assert.equal((await loadGrantsHistory({ load: bad, reader: reader({}) })).status, "unknown");
    }
    const moved = reader({ "acme/app": { id: 1, history: {}, files: {} } });
    const history = await loadGrantsHistory({ load: load(), reader: moved });
    assert.equal(history.status, "unknown");
    assert.match(history.reason, /isn't the repository/);
  });

  it("is unknown when a policy repository can't be read", async () => {
    const r = reader({
      "acme/app": {
        id: BASE.id,
        history: { [SHA("1")]: [SHA("1")] },
        files: { [SHA("1")]: { version: 1, source: { repository: "acme/gone", ref: SHA("a") } } },
      },
    });
    const history = await loadGrantsHistory({ load: load(), reader: r });
    assert.equal(history.status, "unknown");
    assert.match(history.reason, /policy repository/);
  });

  it("is unknown for a listing that repeats a commit or isn't full SHAs", async () => {
    for (const items of [[SHA("2"), SHA("2")], ["abc"]]) {
      const r = reader(
        { "acme/app": { id: BASE.id, history: {}, files: { [SHA("1")]: withAgents(TRIAGE) } } },
        { listing: { "acme/app": { items, complete: true } } }
      );
      assert.equal((await loadGrantsHistory({ load: load(), reader: r })).status, "unknown");
    }
  });

  it("is unknown past its version limit", async () => {
    const commits = Array.from({ length: HISTORY_LIMITS.versions + 1 }, (_, n) => n.toString(16).padStart(40, "0"));
    const r = reader(
      { "acme/app": { id: BASE.id, history: {}, files: {} } },
      { listing: { "acme/app": { items: commits, complete: true } } }
    );
    const history = await loadGrantsHistory({ load: load(), reader: r });
    assert.equal(history.status, "unknown");
    assert.match(history.reason, /more than 500 versions/);
  });

  it("is never complete with an identity a listed version names left out", async () => {
    // Whatever version fails, the identities of every version read before it are kept.
    for (let fail = 0; fail < 3; fail++) {
      const files = {
        [SHA("1")]: withAgents(TRIAGE),
        [SHA("2")]: withAgents(REVOKED),
        [SHA("3")]: withAgents(DOCS_BOT),
      };
      delete files[[SHA("1"), SHA("2"), SHA("3")][fail]];
      const history = await loadGrantsHistory({
        load: load(),
        reader: reader({ "acme/app": { id: BASE.id, history: { [SHA("1")]: [SHA("1"), SHA("2"), SHA("3")] }, files } }),
      });
      assert.equal(history.status, "unknown");
      assert.equal(history.identities.length, fail);
    }
  });
});

describe("agent grants history: the API reader", () => {
  // The fixtures are api.github.com's: a GITHUB_API_URL the suite inherits must not change them.
  let inherited;
  before(() => {
    inherited = process.env.GITHUB_API_URL;
    delete process.env.GITHUB_API_URL;
  });
  after(() => {
    if (inherited === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = inherited;
  });

  it("lists the file's commits from the trusted commit, every page, bound to the repository's id", async () => {
    const asked = [];
    const r = apiGrantsReader({
      token: "t",
      page: async (path) => {
        asked.push(path);
        return path.includes("after=")
          ? { body: [{ sha: SHA("3") }], next: null }
          : {
              body: [{ sha: SHA("1") }, { sha: SHA("2") }],
              next: `https://api.github.com/repositories/4242/commits?sha=${SHA("1")}&path=.github%2Fci-kit-agents.json&per_page=100&after=c`,
            };
      },
    });
    const listing = await r.fileCommits("acme/app", 4242, SHA("1"), ".github/ci-kit-agents.json");
    assert.deepEqual(listing, { items: [SHA("1"), SHA("2"), SHA("3")], complete: true, pages: 2 });
    assert.deepEqual(asked, [
      `/repos/acme/app/commits?sha=${SHA("1")}&path=.github%2Fci-kit-agents.json&per_page=100`,
      `/repos/acme/app/commits?sha=${SHA("1")}&path=.github%2Fci-kit-agents.json&per_page=100&after=c`,
    ]);
    await assert.rejects(r.fileCommits("acme/app", 4242, "main", ".github/ci-kit-agents.json"), /full SHA/);
  });
});

describe("agent grants history: no other source", () => {
  it("reads no file, environment or network of its own", () => {
    const code = readFileSync(join(ROOT, "src/agent/history.mjs"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(
      code,
      /process\.env|node:fs|node:http|node:https|node:net|fetch\(|node:child_process|github\.mjs/
    );
  });
});

describe("agent grants history: the independent review (#122)", () => {
  it("reads a redirect's fields as strings only, and never throws on another type", () => {
    const odd = versionOf(bytes({ version: 1, agents: [], source: { repository: { toString: 0 }, ref: SHA("a") } }));
    assert.equal(odd.kind, "invalid");
    assert.equal(odd.redirect, null);
    const ref = versionOf(bytes({ version: 1, agents: [], source: { repository: "acme/policy", ref: [SHA("a")] } }));
    assert.equal(ref.redirect, null);
    // A well-formed redirect in an otherwise invalid file is still followed.
    const kept = versionOf(bytes({ version: 1, agents: [], source: { repository: "acme/policy", ref: SHA("a") } }));
    assert.deepEqual(kept.redirect, { repository: "acme/policy", ref: SHA("a") });
  });

  it("is unknown for a version whose bytes aren't the blob its tree names", async () => {
    const r = reader({
      "acme/app": { id: BASE.id, history: { [SHA("1")]: [SHA("1")] }, files: { [SHA("1")]: withAgents(DOCS_BOT) } },
    });
    const file = r.file;
    r.file = async (...args) => {
      const answer = await file(...args);
      return { ...answer, bytes: bytes(withAgents(DOCS_BOT, TRIAGE)) };
    };
    const history = await loadGrantsHistory({ load: load(), reader: r });
    assert.equal(history.status, "unknown");
    assert.match(history.reason, /isn't the blob its tree names/);
  });

  it("checks a SHA-256 repository's blob ids with SHA-256", async () => {
    const r = reader({
      "acme/app": { id: BASE.id, history: { [SHA("1")]: [SHA("1")] }, files: { [SHA("1")]: withAgents(DOCS_BOT) } },
    });
    const file = r.file;
    r.file = async (...args) => {
      const answer = await file(...args);
      return { ...answer, blob: gitBlobId(answer.bytes, 64) };
    };
    const history = await loadGrantsHistory({ load: load(), reader: r });
    assert.equal(history.status, "complete", history.reason);
  });

  it("limits distinct identities, so versions that keep naming the same ones stay readable", async () => {
    const many = Array.from({ length: 60 }, (_, n) => ({
      ...TRIAGE,
      id: `agent-${n}`,
      identity: { type: "user", userId: 1000 + n },
    }));
    const commits = Array.from({ length: 17 }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
    const files = Object.fromEntries(commits.map((sha) => [sha, withAgents(...many)]));
    const r = reader({ "acme/app": { id: BASE.id, history: { [commits[0]]: commits }, files } });
    const history = await loadGrantsHistory({ load: load(commits[0]), reader: r });
    assert.equal(history.status, "complete", history.reason);
    assert.equal(history.identities.length, 60);
  });
});
