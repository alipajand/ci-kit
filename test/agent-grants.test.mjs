// R15's grants file (src/agent/grants.mjs): the parser and validator, the trusted loader, digests,
// and property tests that no grants file, valid or not, can grant a hard-denied capability.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  GRANTS_LIMITS,
  NO_GRANTS,
  apiGrantsReader,
  canonicalJson,
  canonicalPolicy,
  gitBlobId,
  loadGrants,
  parseGrants,
  sha256,
  strictJsonProblem,
  taxonomyBinding,
} from "../src/agent/grants.mjs";
import { CAPABILITIES, GRANTS_PATH, HARD_DENIED, KINDS, TAXONOMY_ID } from "../src/agent/taxonomy.mjs";
import { loadSchema, unknownKeywords, validate } from "./json-schema.mjs";

const ROOT = join(import.meta.dirname, "..");
const bytes = (value) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const SHA = (char) => char.repeat(40);

const DOCS_BOT = {
  id: "docs-bot",
  identity: { type: "app", appId: 987654, appSlug: "docs-bot", botUserId: 123456789 },
  capabilities: ["read", "artifact.write", "draft.local", "branch.push-draft", "pr.open-draft", "comment"],
  kinds: ["documentation", "tests"],
  local: { allow: ["docs/**", "test/**"], deny: ["docs/evidence/**"] },
  remote: { allow: ["docs/**"], deny: ["docs/evidence/**"] },
  policyPaths: [],
  branches: { prefix: "agent/docs-bot/" },
};
const TRIAGE = {
  id: "triage",
  identity: { type: "user", userId: 1234567 },
  capabilities: ["read", "comment"],
  kinds: ["issue", "review"],
};
const GRANTS = { version: 1, agents: [DOCS_BOT, TRIAGE], alwaysDenied: ["infra/prod/**"] };
const clone = (value) => structuredClone(value);
const problemsOf = (doc) => {
  const parsed = parseGrants(bytes(doc));
  assert.equal(parsed.kind, "invalid", JSON.stringify(doc).slice(0, 200));
  return parsed.problems;
};

describe("agent grants: schema", () => {
  const schema = loadSchema("ci-kit.agent-grants.v1.json");

  it("uses only keywords the checker knows, and names the taxonomy's vocabulary", () => {
    assert.deepEqual(unknownKeywords(schema), []);
    assert.deepEqual(
      schema.$defs.agent.properties.capabilities.items.enum,
      CAPABILITIES.map((c) => c.id)
    );
    assert.deepEqual(
      schema.$defs.agent.properties.kinds.items.enum,
      KINDS.map((k) => k.id)
    );
    for (const { id } of HARD_DENIED) {
      assert.ok(!schema.$defs.agent.properties.capabilities.items.enum.includes(id), id);
    }
  });

  it("accepts the design's example and a redirect, and nothing with an unknown key", () => {
    assert.deepEqual(validate(GRANTS, schema), []);
    assert.deepEqual(validate({ version: 1, source: { repository: "acme/policy", ref: SHA("a") } }, schema), []);
    assert.notDeepEqual(validate({ ...GRANTS, extra: true }, schema), []);
    assert.notDeepEqual(validate({ version: 1, source: { repository: "acme/policy", ref: "main" } }, schema), []);
  });

  it("ships in the npm package", () => {
    const files = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).files;
    assert.ok(files.includes("schema/") && files.includes("src/"));
  });
});

describe("agent grants: parsing", () => {
  it("turns the design's example into a frozen, canonical policy", () => {
    const parsed = parseGrants(bytes(GRANTS));
    assert.equal(parsed.kind, "grants");
    const { policy } = parsed;
    assert.ok(Object.isFrozen(policy) && Object.isFrozen(policy.agents) && policy.agents.every(Object.isFrozen));
    // Agents sorted by identity (apps first, then users, by number); lists sorted and unique.
    assert.deepEqual(
      policy.agents.map((a) => a.id),
      ["docs-bot", "triage"]
    );
    assert.deepEqual(policy.agents[0].capabilities, [
      "artifact.write",
      "branch.push-draft",
      "comment",
      "draft.local",
      "pr.open-draft",
      "read",
    ]);
    assert.deepEqual(
      policy.agents[0].local.allow.map((e) => e.text),
      ["docs/**", "test/**"]
    );
    assert.equal(policy.agents[0].branchPrefix, "agent/docs-bot/");
    assert.deepEqual(policy.agents[1].local, { allow: [], deny: [] });
    assert.deepEqual(
      policy.alwaysDenied.map((e) => e.text),
      ["infra/prod/**"]
    );
  });

  it("gives two files that grant the same thing one canonical form, whatever their order", () => {
    const reordered = clone(GRANTS);
    reordered.agents.reverse();
    reordered.agents[1].capabilities.reverse();
    reordered.agents[1].local.allow.reverse();
    const a = canonicalJson(canonicalPolicy(parseGrants(bytes(GRANTS)).policy));
    const b = canonicalJson(canonicalPolicy(parseGrants(bytes(reordered)).policy));
    assert.equal(a, b);
    // Different bytes still have different byte digests: a record binds to what was read.
    assert.notEqual(sha256(bytes(GRANTS)), sha256(bytes(reordered)));
    assert.equal(sha256(bytes(GRANTS)), sha256(bytes(GRANTS)));
    assert.match(sha256("x"), /^sha256:[0-9a-f]{64}$/);
  });

  it("reads a file that holds only a source as a redirect", () => {
    const parsed = parseGrants(bytes({ version: 1, source: { repository: "acme/policy", ref: SHA("a") } }));
    assert.deepEqual(parsed, { kind: "redirect", source: { repository: "acme/policy", ref: SHA("a") } });
    for (const doc of [
      { version: 1, source: { repository: "acme/policy", ref: SHA("a") }, agents: [] },
      { version: 1, source: { repository: "acme/policy", ref: SHA("a") }, alwaysDenied: [] },
      { version: 1, source: { repository: "acme/policy", ref: "main" } },
      { version: 1, source: { repository: "acme/policy", ref: SHA("a").slice(0, 12) } },
      { version: 1, source: { repository: "acme", ref: SHA("a") } },
      { version: 1, source: { repository: "acme/policy", ref: SHA("a"), path: "x.json" } },
      { version: 2, source: { repository: "acme/policy", ref: SHA("a") } },
    ]) {
      problemsOf(doc);
    }
  });

  it("refuses bytes that aren't strict UTF-8 JSON", () => {
    const invalid = (input) => assert.equal(parseGrants(input).kind, "invalid", String(input).slice(0, 60));
    invalid("{}"); // not bytes
    invalid(bytes("{"));
    invalid(bytes(""));
    invalid(bytes(`﻿${JSON.stringify(GRANTS)}`));
    invalid(new Uint8Array([0x7b, 0xff, 0x7d]));
    invalid(bytes(`${JSON.stringify(GRANTS)} x`));
    invalid(bytes(" ".repeat(GRANTS_LIMITS.bytes + 1)));
    invalid(bytes(`${"[".repeat(GRANTS_LIMITS.depth + 2)}${"]".repeat(GRANTS_LIMITS.depth + 2)}`));
  });

  it("refuses nesting past the depth limit in the scanner itself, and accepts it at the limit (CodeRabbit)", () => {
    const nested = (n) => `${"[".repeat(n)}${"]".repeat(n)}`;
    // The innermost value of n nested arrays sits at depth n - 1.
    assert.equal(strictJsonProblem(nested(GRANTS_LIMITS.depth + 1)), null);
    assert.match(strictJsonProblem(nested(GRANTS_LIMITS.depth + 2)), /nesting too deep/);
    const objects = (n) => `${'{"a":'.repeat(n)}1${"}".repeat(n)}`;
    assert.equal(strictJsonProblem(objects(GRANTS_LIMITS.depth)), null);
    assert.match(strictJsonProblem(objects(GRANTS_LIMITS.depth + 1)), /nesting too deep/);
  });

  it("refuses a key repeated in any object, which JSON.parse would silently resolve", () => {
    assert.match(parseGrants(bytes('{"version":1,"version":1,"agents":[]}')).problems[0].message, /"version" twice/);
    const nested = JSON.stringify(GRANTS).replace(
      '"capabilities":["read","comment"]',
      '"capabilities":["read"],"capabilities":["read","comment"]'
    );
    assert.equal(parseGrants(bytes(nested)).kind, "invalid");
    assert.equal(strictJsonProblem('{"a":{"b":1,"c":2},"d":[{"b":1},{"b":2}]}'), null);
    assert.match(strictJsonProblem('{"a":1,"\\u0061":2}'), /twice/);
    for (const text of ["{", "[1,]", '{"a" 1}', '{"a":1,}', "01", "'a'", "NaN", '"\\x"', "[1 2]", '{"a":1}{}']) {
      assert.notEqual(strictJsonProblem(text), null, text);
    }
  });

  it("refuses each hard-denied capability, by name, in any entry", () => {
    for (const { id } of HARD_DENIED) {
      const doc = clone(GRANTS);
      doc.agents[1].capabilities.push(id);
      const problems = problemsOf(doc);
      assert.ok(
        problems.some((p) => p.pointer === "/agents/1/capabilities/2" && p.message.includes(`${id} is hard-denied`)),
        id
      );
    }
  });

  it("refuses unknown names, malformed ids, wildcards and inheritance", () => {
    const broken = [
      (d) => (d.version = 2),
      (d) => delete d.agents,
      (d) => (d.agents[0].capabilities = ["read", "admin"]),
      (d) => (d.agents[0].capabilities = ["Read"]),
      (d) => (d.agents[0].capabilities = ["__proto__"]),
      (d) => (d.agents[0].kinds = ["docs"]),
      (d) => (d.agents[0].kinds = ["constructor"]),
      (d) => (d.agents[1].identity = { type: "user", userId: "*" }),
      (d) => (d.agents[1].identity = { type: "user", userId: 0 }),
      (d) => (d.agents[1].identity = { type: "user", userId: -5 }),
      (d) => (d.agents[1].identity = { type: "user", userId: 1.5 }),
      (d) => (d.agents[1].identity = { type: "user", userId: 2 ** 60 }),
      (d) => (d.agents[1].identity = { type: "user", login: "octocat" }),
      (d) => (d.agents[1].identity = { type: "team", userId: 5 }),
      (d) => (d.agents[1].identity = { type: "user", userId: 5, login: "octocat" }),
      (d) => delete d.agents[0].identity.botUserId,
      (d) => delete d.agents[0].identity.appSlug,
      (d) => (d.agents[0].identity.appSlug = "Docs-Bot"),
      (d) => (d.agents[0].identity.appSlug = "docs-bot[bot]"),
      (d) => (d.agents[0].inherits = "triage"),
      (d) => (d.agents[0].expires = "2027-01-01"),
      (d) => (d.agents[0].id = "Docs Bot"),
      (d) => (d.defaults = { capabilities: ["read"] }),
    ];
    for (const change of broken) {
      const doc = clone(GRANTS);
      change(doc);
      problemsOf(doc);
    }
    // `__proto__` written as a key in the file itself, not through an object literal.
    problemsOf(
      JSON.stringify(GRANTS).replace('"id":"triage"', '"__proto__":{"capabilities":["pr.merge"]},"id":"triage"')
    );
  });

  it("refuses duplicate entries, duplicate identities and identities that could be one account", () => {
    const cases = [
      (d) => d.agents.push({ ...clone(TRIAGE), id: "triage-2" }), // the same userId
      (d) => d.agents.push({ ...clone(TRIAGE), identity: { type: "user", userId: 7 } }), // the same id label
      (d) =>
        d.agents.push({
          ...clone(DOCS_BOT),
          id: "b2",
          identity: { ...DOCS_BOT.identity, appSlug: "other", botUserId: 1 },
        }),
      (d) =>
        d.agents.push({ ...clone(DOCS_BOT), id: "b2", identity: { ...DOCS_BOT.identity, appId: 1, botUserId: 1 } }),
      (d) =>
        d.agents.push({ ...clone(DOCS_BOT), id: "b2", identity: { ...DOCS_BOT.identity, appId: 1, appSlug: "other" } }),
      // An App's bot account named again as a user: one account, two entries.
      (d) => d.agents.push({ ...clone(TRIAGE), id: "bot-as-user", identity: { type: "user", userId: 123456789 } }),
      (d) => d.agents[1].capabilities.push("read"),
      (d) => d.agents[1].kinds.push("issue"),
      (d) => d.agents[0].local.allow.push("docs/**"),
      (d) => d.agents[0].remote.deny.push("docs/evidence/**"),
    ];
    for (const change of cases) {
      const doc = clone(GRANTS);
      change(doc);
      problemsOf(doc);
    }
  });

  it("refuses scope entries the restricted language rejects, anywhere", () => {
    for (const [where, value] of [
      ["local.allow", "docs/*.md"],
      ["local.deny", "../secret/**"],
      ["remote.allow", "**"],
      ["remote.deny", "docs/{a,b}/**"],
      ["policyPaths", ".github/workflows/*.yml"],
      ["alwaysDenied", "infra/[a-z]/**"],
    ]) {
      const doc = clone(GRANTS);
      if (where === "alwaysDenied") doc.alwaysDenied.push(value);
      else if (where === "policyPaths") doc.agents[0].policyPaths.push(value);
      else {
        const [side, list] = where.split(".");
        doc.agents[0][side][list].push(value);
      }
      assert.ok(problemsOf(doc).length > 0, where);
    }
    const tooMany = clone(GRANTS);
    tooMany.agents[0].local.allow = Array.from({ length: GRANTS_LIMITS.list + 1 }, (_, i) => `d${i}/**`);
    problemsOf(tooMany);
  });

  it("takes only exact, grantable policy paths, never an always-denied one", () => {
    const withPolicy = (paths) => {
      const doc = clone(GRANTS);
      doc.agents[0].policyPaths = paths;
      return doc;
    };
    const ok = parseGrants(bytes(withPolicy([".github/workflows/docs.yml", "AGENTS.md"])));
    assert.equal(ok.kind, "grants");
    assert.deepEqual(ok.policy.agents[0].policyPaths, [".github/workflows/docs.yml", "AGENTS.md"]);
    for (const path of [
      ".github/workflows/**",
      "**/*.yml",
      ".github/ci-kit-agents.json",
      "CODEOWNERS",
      "SECURITY.md",
      ".github/CODEOWNERS",
      ".github/zizmor.yml",
    ]) {
      problemsOf(withPolicy([path]));
    }
  });

  it("takes a branch prefix git allows, ending with a slash", () => {
    for (const prefix of [
      "agent/docs-bot",
      "agent/../x/",
      "agent/x.lock/",
      "/agent/",
      "agent//x/",
      ".agent/",
      "agent/*/",
      "agent bot/",
    ]) {
      const doc = clone(GRANTS);
      doc.agents[0].branches.prefix = prefix;
      problemsOf(doc);
    }
  });

  it("caps the number of agents", () => {
    const doc = { version: 1, agents: [] };
    for (let i = 1; i <= GRANTS_LIMITS.agents + 1; i++) {
      doc.agents.push({ id: `a${i}`, identity: { type: "user", userId: i }, capabilities: ["read"], kinds: ["issue"] });
    }
    const many = { pointer: "/agents", message: `holds more than ${GRANTS_LIMITS.agents} agents` };
    assert.deepEqual(problemsOf(doc), [many]);
    // Refused before the schema walks the list: a broken entry adds nothing (CodeRabbit).
    assert.deepEqual(problemsOf({ ...doc, agents: [...doc.agents.slice(1), { id: "Bad Id" }] }), [many]);
    doc.agents.pop();
    assert.equal(parseGrants(bytes(doc)).kind, "grants");
  });
});

/**
 * A reader over a fake GitHub: repositories by name, refs, pull requests, and files by
 * `repo@commit`. It records every read, and fails the test if asked for a commit it doesn't know.
 */
function fakeReader({ repos = {}, tips = {}, pulls = {}, files = {}, failures = {} } = {}) {
  const reads = [];
  const fail = (what) => {
    if (failures[what]) throw failures[what];
  };
  return {
    reads,
    reader: {
      async repository(name) {
        reads.push(["repository", name]);
        fail(`repository:${name}`);
        return repos[name];
      },
      async branchTip(name, branch) {
        reads.push(["branchTip", name, branch]);
        fail(`branchTip:${name}`);
        return tips[`${name}#${branch}`];
      },
      async pullRequest(name, number) {
        reads.push(["pullRequest", name, number]);
        fail(`pullRequest:${name}`);
        return pulls[`${name}#${number}`];
      },
      async file(name, commit, path) {
        reads.push(["file", name, commit, path]);
        fail(`file:${name}@${commit}`);
        const content = files[`${name}@${commit}`];
        if (content === undefined) throw new Error(`the test reader doesn't know ${name}@${commit}`);
        if (content === null) return null;
        const data = content instanceof Uint8Array ? content : bytes(content);
        return { bytes: data, blob: gitBlobId(data) };
      },
    },
  };
}

const REPO = "acme/app";
const BASE = SHA("b");
const HEAD = SHA("c");
const OLD = SHA("d");
const world = (over = {}) => ({
  repos: {
    [REPO]: { id: 42, fullName: REPO, defaultBranch: "main" },
    "acme/policy": { id: 43, fullName: "acme/policy", defaultBranch: "main" },
  },
  tips: { [`${REPO}#main`]: BASE },
  pulls: { [`${REPO}#7`]: { baseRef: "main", baseSha: OLD }, [`${REPO}#8`]: { baseRef: "release", baseSha: SHA("e") } },
  files: { [`${REPO}@${BASE}`]: GRANTS, [`${REPO}@${OLD}`]: GRANTS },
  ...over,
});

describe("agent grants: the trusted loader", () => {
  it("reads the default branch's tip for a local command, bound to the repository, commit and blob", async () => {
    const { reader, reads } = fakeReader(world());
    const loaded = await loadGrants({ repository: REPO, trust: { kind: "default-branch" }, reader });
    assert.equal(loaded.status, "loaded");
    assert.equal(loaded.contract, "ci-kit.agent-grants/v1");
    assert.deepEqual(loaded.source, {
      repository: { name: REPO, id: 42 },
      ref: "main",
      commit: BASE,
      path: GRANTS_PATH,
      via: "default-branch",
      blob: gitBlobId(bytes(GRANTS)),
    });
    assert.equal(loaded.digest, sha256(bytes(GRANTS)));
    assert.equal(loaded.canonicalDigest, sha256(canonicalJson(canonicalPolicy(parseGrants(bytes(GRANTS)).policy))));
    assert.deepEqual(loaded.taxonomy, taxonomyBinding());
    assert.equal(loaded.taxonomy.version, TAXONOMY_ID);
    assert.deepEqual(reads, [
      ["repository", REPO],
      ["branchTip", REPO, "main"],
      ["file", REPO, BASE, GRANTS_PATH],
      ["repository", REPO],
    ]);
  });

  it("refuses grants read while the default branch changed (CodeRabbit)", async () => {
    for (const changed of [
      { id: 42, fullName: REPO, defaultBranch: "trunk" },
      { id: 99, fullName: REPO, defaultBranch: "main" },
      { id: 42, fullName: "acme/renamed", defaultBranch: "main" },
    ]) {
      for (const trust of [{ kind: "default-branch" }, { kind: "pull-request", number: 7 }]) {
        const { reader } = fakeReader(world());
        let asked = 0;
        const repository = async (name) => (++asked === 1 ? reader.repository(name) : changed);
        const loaded = await loadGrants({ repository: REPO, trust, reader: { ...reader, repository } });
        assert.equal(loaded.status, "unreadable", JSON.stringify([changed, trust]));
        assert.match(loaded.reason, /default branch changed/);
      }
    }
  });

  it("refuses a redirect whose repository changed its default branch during the pinned read (CodeRabbit)", async () => {
    const PIN = SHA("f");
    const redirect = { version: 1, source: { repository: "acme/policy", ref: PIN } };
    for (const pinned of [GRANTS, null]) {
      const { reader } = fakeReader(
        world({ files: { [`${REPO}@${BASE}`]: redirect, [`acme/policy@${PIN}`]: pinned } })
      );
      let pinRead = false;
      const file = async (name, commit, path) => {
        if (name === "acme/policy") pinRead = true;
        return reader.file(name, commit, path);
      };
      const repository = async (name) =>
        name === REPO && pinRead ? { id: 42, fullName: REPO, defaultBranch: "trunk" } : reader.repository(name);
      const loaded = await loadGrants({
        repository: REPO,
        trust: { kind: "default-branch" },
        reader: { ...reader, file, repository },
      });
      assert.deepEqual([loaded.status, loaded.policy], ["unreadable", null], String(pinned));
      assert.match(loaded.reason, /default branch changed/);
    }
  });

  it("copies a Buffer's bytes, whose slice() shares memory, directly and through a redirect (CodeRabbit)", async () => {
    const PIN = SHA("f");
    const redirect = { version: 1, source: { repository: "acme/policy", ref: PIN } };
    for (const files of [{}, { [`${REPO}@${BASE}`]: redirect, [`acme/policy@${PIN}`]: GRANTS }]) {
      const { reader } = fakeReader(world({ files: { ...world().files, ...files } }));
      const retained = [];
      // The reader answers with a Buffer, as readFileViaApi does, and keeps it.
      const file = async (...args) => {
        const read = await reader.file(...args);
        if (read === null) return null;
        const buffer = Buffer.from(read.bytes);
        retained.push(buffer);
        return { bytes: buffer, blob: read.blob };
      };
      // It overwrites every Buffer it gave while the repository is re-read, after each blob check.
      const repository = async (name) => {
        for (const buffer of retained) buffer.fill(0x20);
        return reader.repository(name);
      };
      const loaded = await loadGrants({
        repository: REPO,
        trust: { kind: "default-branch" },
        reader: { ...reader, file, repository },
      });
      assert.equal(loaded.status, "loaded", JSON.stringify(Object.keys(files)));
      assert.equal(loaded.digest, sha256(bytes(GRANTS)));
      assert.equal(loaded.canonicalDigest, sha256(canonicalJson(canonicalPolicy(parseGrants(bytes(GRANTS)).policy))));
    }
  });

  it("hashes, digests and parses one copy of the bytes the reader gave", async () => {
    const { reader } = fakeReader(world());
    let given;
    const file = async (...args) => (given = await reader.file(...args));
    // The reader changes its bytes after the blob id was checked, while the repository is re-read.
    const repository = async (name) => {
      if (given) given.bytes.fill(0x20);
      return reader.repository(name);
    };
    const loaded = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: { ...reader, file, repository },
    });
    assert.equal(loaded.status, "loaded");
    assert.equal(loaded.digest, sha256(bytes(GRANTS)));
  });

  it("reads a pull request's base commit only when that base is the default branch", async () => {
    const { reader, reads } = fakeReader(world());
    const base = await loadGrants({ repository: REPO, trust: { kind: "pull-request", number: 7 }, reader });
    assert.equal(base.status, "loaded");
    assert.deepEqual([base.source.commit, base.source.via], [OLD, "pull-request-base"]);
    // A pull request into another branch is judged by the default branch's grants.
    const other = await loadGrants({ repository: REPO, trust: { kind: "pull-request", number: 8 }, reader });
    assert.deepEqual([other.source.commit, other.source.via], [BASE, "default-branch"]);
    assert.ok(!reads.some(([kind, , commit]) => kind === "file" && commit === SHA("e")));
  });

  it("judges a base whose name the API paths can't carry by the default branch's grants (CodeRabbit)", async () => {
    const pulls = {
      [`${REPO}#9`]: { baseRef: "release/v1+build", baseSha: SHA("e") },
      [`${REPO}#10`]: { baseRef: "", baseSha: SHA("e") },
      [`${REPO}#11`]: { baseRef: 5, baseSha: SHA("e") },
    };
    const { reader, reads } = fakeReader(world({ pulls }));
    const other = await loadGrants({ repository: REPO, trust: { kind: "pull-request", number: 9 }, reader });
    assert.equal(other.status, "loaded");
    assert.deepEqual([other.source.commit, other.source.via], [BASE, "default-branch"]);
    assert.ok(!reads.some(([, , commit]) => commit === SHA("e")));
    for (const number of [10, 11]) {
      const loaded = await loadGrants({ repository: REPO, trust: { kind: "pull-request", number }, reader });
      assert.equal(loaded.status, "unreadable", String(number));
    }
  });

  it("never reads the pull request's own grants: a head that widens them changes nothing", async () => {
    // The head's file would grant pr.open-draft on everything; the base has no grants at all.
    const head = clone(GRANTS);
    head.agents[1].capabilities.push("pr.open-draft");
    const { reader, reads } = fakeReader(world({ files: { [`${REPO}@${OLD}`]: null, [`${REPO}@${HEAD}`]: head } }));
    const loaded = await loadGrants({
      repository: REPO,
      trust: { kind: "pull-request", number: 7, head: HEAD },
      reader,
    });
    assert.equal(loaded.status, "absent");
    assert.equal(loaded.policy, NO_GRANTS);
    assert.ok(!reads.some(([kind, , commit]) => kind === "file" && commit === HEAD));
  });

  it("ignores any source a caller tries to name", async () => {
    const { reader, reads } = fakeReader(world());
    for (const trust of [
      { kind: "default-branch", commit: HEAD },
      { kind: "default-branch", path: "local-grants.json" },
      { kind: "default-branch", repository: "evil/grants" },
    ]) {
      const loaded = await loadGrants({ repository: REPO, trust, reader, path: "x.json", commit: HEAD });
      assert.deepEqual([loaded.status, loaded.source.commit, loaded.source.path], ["loaded", BASE, GRANTS_PATH]);
    }
    assert.ok(
      reads.every(
        ([kind, name, commit, path]) => kind !== "file" || (name === REPO && commit === BASE && path === GRANTS_PATH)
      )
    );
    for (const trust of [
      undefined,
      {},
      { kind: "local-file" },
      { kind: "commit", sha: HEAD },
      { kind: "pull-request" },
      { kind: "pull-request", number: "7" },
      { kind: "pull-request", number: 0 },
    ]) {
      const loaded = await loadGrants({ repository: REPO, trust, reader });
      assert.equal(loaded.status, "unreadable", JSON.stringify(trust));
      assert.equal(loaded.policy, null);
    }
    assert.equal(
      (await loadGrants({ repository: "not a repo", trust: { kind: "default-branch" }, reader })).status,
      "unreadable"
    );
  });

  it("tells a confirmed absent file from a malformed, unreadable or unverifiable one", async () => {
    const absent = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(world({ files: { [`${REPO}@${BASE}`]: null } })).reader,
    });
    assert.equal(absent.status, "absent");
    assert.equal(absent.source.blob, null);

    const invalid = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(world({ files: { [`${REPO}@${BASE}`]: "{" } })).reader,
    });
    assert.equal(invalid.status, "invalid");
    assert.equal(invalid.policy, null);
    assert.equal(invalid.digest, sha256(bytes("{")));

    const denied = Object.assign(new Error("Resource not accessible by integration: secret-ish body"), { status: 403 });
    const unreadable = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(world({ failures: { [`file:${REPO}@${BASE}`]: denied } })).reader,
    });
    assert.deepEqual(
      [unreadable.status, unreadable.reason, unreadable.policy],
      ["unreadable", "a read failed (HTTP 403)", null]
    );
    assert.ok(!JSON.stringify(unreadable).includes("secret-ish"));

    for (const failure of ["repository", "branchTip"]) {
      const loaded = await loadGrants({
        repository: REPO,
        trust: { kind: "default-branch" },
        reader: fakeReader(world({ failures: { [`${failure}:${REPO}`]: new Error("network") } })).reader,
      });
      assert.equal(loaded.status, "unreadable", failure);
    }
    const noPull = await loadGrants({
      repository: REPO,
      trust: { kind: "pull-request", number: 9 },
      reader: fakeReader(world()).reader,
    });
    assert.equal(noPull.status, "unreadable");
  });

  it("refuses answers it can't bind: no id, a strange branch, bytes that don't match the blob", async () => {
    const bad = [
      world({ repos: { [REPO]: { fullName: REPO, defaultBranch: "main" } } }),
      world({ repos: { [REPO]: { id: 42, fullName: REPO, defaultBranch: "../main" } } }),
      world({ repos: { [REPO]: { id: "42", fullName: REPO, defaultBranch: "main" } } }),
      world({ tips: { [`${REPO}#main`]: "main" } }),
    ];
    for (const state of bad) {
      const loaded = await loadGrants({
        repository: REPO,
        trust: { kind: "default-branch" },
        reader: fakeReader(state).reader,
      });
      assert.equal(loaded.status, "unreadable");
    }
    const { reader } = fakeReader(world());
    const tampered = { ...reader, file: async () => ({ bytes: bytes(GRANTS), blob: gitBlobId(bytes("{}")) }) };
    const loaded = await loadGrants({ repository: REPO, trust: { kind: "default-branch" }, reader: tampered });
    assert.deepEqual(
      [loaded.status, loaded.reason],
      ["unreadable", "the grants file's bytes don't hash to the blob id GitHub gave"]
    );
    const noBlob = { ...reader, file: async () => ({ bytes: bytes(GRANTS) }) };
    assert.equal(
      (await loadGrants({ repository: REPO, trust: { kind: "default-branch" }, reader: noBlob })).status,
      "unreadable"
    );
    const pullBad = fakeReader(world({ pulls: { [`${REPO}#7`]: { baseRef: "main", baseSha: "abc" } } })).reader;
    assert.equal(
      (await loadGrants({ repository: REPO, trust: { kind: "pull-request", number: 7 }, reader: pullBad })).status,
      "unreadable"
    );
  });

  it("follows one redirect to a pinned policy-repository commit, and binds to it", async () => {
    const PIN = SHA("f");
    const redirect = { version: 1, source: { repository: "acme/policy", ref: PIN } };
    const { reader, reads } = fakeReader(
      world({ files: { [`${REPO}@${BASE}`]: redirect, [`acme/policy@${PIN}`]: GRANTS } })
    );
    const loaded = await loadGrants({ repository: REPO, trust: { kind: "default-branch" }, reader });
    assert.equal(loaded.status, "loaded");
    assert.deepEqual(loaded.source.repository, { name: "acme/policy", id: 43 });
    assert.deepEqual([loaded.source.commit, loaded.source.via, loaded.source.ref], [PIN, "policy-repository", null]);
    assert.equal(loaded.source.redirectedFrom.commit, BASE);
    assert.equal(loaded.source.redirectedFrom.digest, sha256(bytes(redirect)));
    assert.equal(loaded.digest, sha256(bytes(GRANTS)));
    // The pinned commit, never the policy repository's branch.
    assert.ok(!reads.some(([kind, name]) => kind === "branchTip" && name === "acme/policy"));
    // So the policy repository's default branch needn't be a name ci-kit can read (CodeRabbit).
    const odd = world({
      repos: {
        ...world().repos,
        "acme/policy": { id: 43, fullName: "acme/policy", defaultBranch: "release/v1+build" },
      },
      files: { [`${REPO}@${BASE}`]: redirect, [`acme/policy@${PIN}`]: GRANTS },
    });
    const pinned = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(odd).reader,
    });
    assert.equal(pinned.status, "loaded");
    assert.equal(pinned.source.commit, PIN);
  });

  it("refuses a second redirect, a pin with no grants file, and an unreadable pin", async () => {
    const PIN = SHA("f");
    const redirect = { version: 1, source: { repository: "acme/policy", ref: PIN } };
    const chained = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(
        world({
          files: {
            [`${REPO}@${BASE}`]: redirect,
            [`acme/policy@${PIN}`]: { version: 1, source: { repository: "acme/other", ref: SHA("0") } },
          },
        })
      ).reader,
    });
    assert.equal(chained.status, "invalid");
    assert.match(chained.problems[0].message, /one redirect only/);
    // A redirect back to the repository itself is still one redirect.
    const self = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(
        world({
          files: {
            [`${REPO}@${BASE}`]: { version: 1, source: { repository: REPO, ref: OLD } },
            [`${REPO}@${OLD}`]: { version: 1, source: { repository: REPO, ref: BASE } },
          },
        })
      ).reader,
    });
    assert.equal(self.status, "invalid");
    const empty = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(world({ files: { [`${REPO}@${BASE}`]: redirect, [`acme/policy@${PIN}`]: null } })).reader,
    });
    assert.deepEqual([empty.status, empty.policy], ["invalid", null]);
    const malformed = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(world({ files: { [`${REPO}@${BASE}`]: redirect, [`acme/policy@${PIN}`]: "[]" } })).reader,
    });
    assert.equal(malformed.status, "invalid");
    const unreadable = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(
        world({
          files: { [`${REPO}@${BASE}`]: redirect },
          failures: { [`file:acme/policy@${PIN}`]: Object.assign(new Error("x"), { status: 404 }) },
        })
      ).reader,
    });
    assert.deepEqual([unreadable.status, unreadable.reason], ["unreadable", "a read failed (HTTP 404)"]);
    const missingRepo = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: fakeReader(
        world({ files: { [`${REPO}@${BASE}`]: { version: 1, source: { repository: "acme/gone", ref: PIN } } } })
      ).reader,
    });
    assert.equal(missingRepo.status, "unreadable");
  });

  it("gives the same result, and the same digests, for the same inputs", async () => {
    const run = () =>
      loadGrants({ repository: REPO, trust: { kind: "default-branch" }, reader: fakeReader(world()).reader });
    assert.equal(canonicalJson(await run()), canonicalJson(await run()));
  });
});

describe("agent grants: the API reader", () => {
  const routes = (map) => {
    const asked = [];
    const get = async (path) => {
      asked.push(path);
      if (!(path in map)) throw Object.assign(new Error(`no route ${path}`), { status: 404 });
      const answer = map[path];
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { get, asked };
  };

  const GITHUB_TREE = "d".repeat(40);
  const trees = (content, { root, github } = {}) => ({
    [`/repos/${REPO}/git/trees/${BASE}`]: root ?? {
      sha: "c".repeat(40),
      truncated: false,
      tree: [
        { path: "README.md", mode: "100644", type: "blob", sha: "1".repeat(40) },
        { path: ".github", mode: "040000", type: "tree", sha: GITHUB_TREE },
      ],
    },
    [`/repos/${REPO}/git/trees/${GITHUB_TREE}`]: github ?? {
      sha: GITHUB_TREE,
      truncated: false,
      tree: [
        { path: "workflows", mode: "040000", type: "tree", sha: "2".repeat(40) },
        { path: "ci-kit-agents.json", mode: "100644", type: "blob", sha: gitBlobId(content) },
      ],
    },
  });
  const fileAnswer = (content) => ({
    [`/repos/${REPO}`]: { id: 42, full_name: REPO, default_branch: "main" },
    [`/repos/${REPO}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { type: "commit", sha: BASE } },
    [`/repos/${REPO}/contents/.github/ci-kit-agents.json?ref=${BASE}`]: {
      type: "file",
      encoding: "base64",
      content: Buffer.from(content).toString("base64"),
      sha: gitBlobId(content),
    },
  });
  const loadWith = (map) =>
    loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: apiGrantsReader({ get: routes(map).get }),
    });

  it("reads fixed, read-only endpoints, the contents API and the trees at the full commit only", async () => {
    const content = bytes(GRANTS);
    const { get, asked } = routes({
      ...fileAnswer(content),
      ...trees(content),
      [`/repos/${REPO}/pulls/7`]: { base: { ref: "main", sha: OLD } },
    });
    const reader = apiGrantsReader({ token: "t", get });
    const loaded = await loadGrants({ repository: REPO, trust: { kind: "default-branch" }, reader });
    assert.equal(loaded.status, "loaded");
    assert.deepEqual(await reader.pullRequest(REPO, 7), { baseRef: "main", baseSha: OLD });
    assert.deepEqual(asked, [
      `/repos/${REPO}`,
      `/repos/${REPO}/git/ref/heads/main`,
      `/repos/${REPO}/contents/.github/ci-kit-agents.json?ref=${BASE}`,
      `/repos/${REPO}/git/trees/${BASE}`,
      `/repos/${REPO}/git/trees/${GITHUB_TREE}`,
      `/repos/${REPO}`,
      `/repos/${REPO}/pulls/7`,
    ]);
  });

  it("refuses a grants path that is a symbolic link, whose target the contents API returns (CodeRabbit)", async () => {
    const content = bytes(GRANTS);
    const github = (entries) => ({ sha: GITHUB_TREE, truncated: false, tree: entries });
    const blob = (fields) => ({
      path: "ci-kit-agents.json",
      mode: "100644",
      type: "blob",
      sha: gitBlobId(content),
      ...fields,
    });
    for (const entries of [
      [blob({ mode: "120000" })],
      [blob({ sha: "e".repeat(40) })],
      [blob({ type: "commit", mode: "160000" })],
      [blob({}), blob({})],
      [],
    ]) {
      const loaded = await loadWith({ ...fileAnswer(content), ...trees(content, { github: github(entries) }) });
      assert.equal(loaded.status, "unreadable", JSON.stringify(entries));
    }
    assert.equal(
      (await loadWith({ ...fileAnswer(content), ...trees(content, { github: github([blob({ mode: "100755" })]) }) }))
        .status,
      "loaded"
    );
  });

  it("refuses a linked or truncated .github, and needs no directory listing (CodeRabbit)", async () => {
    const content = bytes(GRANTS);
    const root = (entry, truncated = false) => ({ sha: "c".repeat(40), truncated, tree: entry ? [entry] : [] });
    const github = { path: ".github", mode: "040000", type: "tree", sha: GITHUB_TREE };
    for (const answer of [
      root({ ...github, mode: "120000", type: "blob" }),
      root(github, true),
      root({ ...github, sha: "not-an-id" }),
      root(null),
      { sha: "c".repeat(40) },
    ]) {
      const loaded = await loadWith({ ...fileAnswer(content), ...trees(content, { root: answer }) });
      assert.equal(loaded.status, "unreadable", JSON.stringify(answer));
    }
    const truncated = {
      sha: GITHUB_TREE,
      truncated: true,
      tree: trees(content)[`/repos/${REPO}/git/trees/${GITHUB_TREE}`].tree,
    };
    assert.equal(
      (await loadWith({ ...fileAnswer(content), ...trees(content, { github: truncated }) })).status,
      "unreadable"
    );
    // A .github with more than 1,000 entries, past what the contents listing returns, still loads.
    const crowded = {
      sha: GITHUB_TREE,
      truncated: false,
      tree: [
        ...Array.from({ length: 1500 }, (_, i) => ({
          path: `a${i}.yml`,
          mode: "100644",
          type: "blob",
          sha: "3".repeat(40),
        })),
        { path: "ci-kit-agents.json", mode: "100644", type: "blob", sha: gitBlobId(content) },
      ],
    };
    assert.equal((await loadWith({ ...fileAnswer(content), ...trees(content, { github: crowded }) })).status, "loaded");
  });

  it("refuses a number that isn't an exact integer, which could round to another id (CodeRabbit)", () => {
    for (const literal of ["7.00000000000000001", "7.0", "7e0", "70e-1", "9007199254740993", "-0.5"]) {
      assert.match(strictJsonProblem(`{"userId": ${literal}}`), /isn't an exact integer/, literal);
    }
    for (const literal of ["7", "0", "-1", "9007199254740991"]) {
      assert.equal(strictJsonProblem(`{"userId": ${literal}}`), null, literal);
    }
  });

  it("reads a number token whole, however long (#128 review)", () => {
    const long = `0.${"0".repeat(400)}1`;
    assert.equal(strictJsonProblem(`{"ignored": ${long}}`, { integers: false }), null);
    assert.equal(strictJsonProblem(`[${"9".repeat(500)}e-${"1".repeat(300)}]`, { integers: false }), null);
    // Grants keep the exact-integer rule, and a long id is refused as one, not as a cut token.
    assert.match(strictJsonProblem(`{"userId": ${long}}`), /isn't an exact integer/);
    assert.match(strictJsonProblem(`{"userId": 1${"0".repeat(500)}}`), /isn't an exact integer/);
  });

  it("confirms an absent file by reading the commit, and refuses a ref that isn't a commit", async () => {
    const { get } = routes({
      [`/repos/${REPO}`]: { id: 42, full_name: REPO, default_branch: "main" },
      [`/repos/${REPO}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { type: "commit", sha: BASE } },
      [`/repos/${REPO}/commits/${BASE}`]: { sha: BASE },
    });
    const absent = await loadGrants({
      repository: REPO,
      trust: { kind: "default-branch" },
      reader: apiGrantsReader({ get }),
    });
    assert.equal(absent.status, "absent");
    // A 404 for the file and for the commit alike is not "absent".
    const { get: blind } = routes({
      [`/repos/${REPO}`]: { id: 42, full_name: REPO, default_branch: "main" },
      [`/repos/${REPO}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { type: "commit", sha: BASE } },
    });
    assert.equal(
      (
        await loadGrants({
          repository: REPO,
          trust: { kind: "default-branch" },
          reader: apiGrantsReader({ get: blind }),
        })
      ).status,
      "unreadable"
    );
    const { get: tag } = routes({
      [`/repos/${REPO}`]: { id: 42, full_name: REPO, default_branch: "main" },
      [`/repos/${REPO}/git/ref/heads/main`]: { ref: "refs/heads/main", object: { type: "tag", sha: BASE } },
    });
    assert.equal(
      (await loadGrants({ repository: REPO, trust: { kind: "default-branch" }, reader: apiGrantsReader({ get: tag }) }))
        .status,
      "unreadable"
    );
    await assert.rejects(apiGrantsReader({ get: tag }).branchTip(REPO, "../x"), /isn't plain/);
  });
});

describe("agent grants: hard denies hold for every file (property)", () => {
  const names = [
    ...CAPABILITIES.map((c) => c.id),
    ...HARD_DENIED.map((c) => c.id),
    "admin",
    "__proto__",
    "constructor",
    "*",
    "",
  ];
  const agent = fc.record(
    {
      id: fc.constantFrom("a", "b", "c", "Bad Id"),
      identity: fc.oneof(
        fc.record({ type: fc.constant("user"), userId: fc.oneof(fc.integer({ min: -2, max: 5 }), fc.constant("*")) }),
        fc.record({
          type: fc.constant("app"),
          appId: fc.integer({ min: 0, max: 5 }),
          appSlug: fc.constantFrom("a-bot", "b-bot", "B"),
          botUserId: fc.integer({ min: 0, max: 5 }),
        })
      ),
      capabilities: fc.array(fc.constantFrom(...names), { maxLength: 6 }),
      kinds: fc.array(fc.constantFrom(...KINDS.map((k) => k.id), "unknown"), { maxLength: 3 }),
      local: fc.record(
        { allow: fc.array(fc.constantFrom("docs/**", "**/*.md", "*", "src/a.mjs"), { maxLength: 2 }) },
        { requiredKeys: [] }
      ),
      policyPaths: fc.array(
        fc.constantFrom("AGENTS.md", ".github/ci-kit-agents.json", "CODEOWNERS", ".github/workflows/ci.yml"),
        { maxLength: 2 }
      ),
    },
    { requiredKeys: ["id", "identity", "capabilities", "kinds"] }
  );
  const document = fc.oneof(
    fc.record({ version: fc.constantFrom(1, 2), agents: fc.array(agent, { maxLength: 4 }) }),
    fc.anything().map((value) => (typeof value === "object" && value !== null ? value : { value }))
  );
  const hardDenied = new Set(HARD_DENIED.map((c) => c.id));

  it("never puts a hard-denied capability in a policy, and rejects any file that names one", async () => {
    await fc.assert(
      fc.property(document, (doc) => {
        const parsed = parseGrants(bytes(doc));
        const named = JSON.stringify(doc ?? null);
        if (parsed.kind === "grants") {
          for (const entry of parsed.policy.agents) {
            for (const capability of entry.capabilities) assert.ok(!hardDenied.has(capability), capability);
          }
          for (const id of hardDenied) {
            assert.ok(!named.includes(`"${id}"`) || !doc.agents?.some((a) => a.capabilities?.includes(id)), id);
          }
          // Every always-denied path stays out of every policy path list.
          for (const entry of parsed.policy.agents) {
            assert.ok(
              !entry.policyPaths.includes(".github/ci-kit-agents.json") && !entry.policyPaths.includes("CODEOWNERS")
            );
          }
        }
        const naming = (a) => Array.isArray(a?.capabilities) && a.capabilities.some((c) => hardDenied.has(c));
        if (Array.isArray(doc?.agents) && doc.agents.some(naming)) {
          assert.equal(parsed.kind, "invalid");
        }
      }),
      { numRuns: 3000 }
    );
  });

  it("never throws, whatever the bytes", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 300 }), (data) => {
        const parsed = parseGrants(data);
        assert.ok(["grants", "redirect", "invalid"].includes(parsed.kind));
      }),
      { numRuns: 2000 }
    );
  });
});

/**
 * `code` without its comments. String and template literals are kept whole, so a `/*` or `//` inside
 * one (scope.mjs has `"**\/*"` and `"/**\/*"`) doesn't start a comment that hides the code after it.
 */
function withoutComments(code) {
  let out = "";
  let at = 0;
  while (at < code.length) {
    const char = code[at];
    if (char === '"' || char === "'" || char === "`") {
      const start = at++;
      while (at < code.length && code[at] !== char) at += code[at] === "\\" ? 2 : 1;
      out += code.slice(start, ++at);
    } else if (code.startsWith("//", at)) {
      while (at < code.length && code[at] !== "\n") at++;
    } else if (code.startsWith("/*", at)) {
      const end = code.indexOf("*/", at + 2);
      at = end === -1 ? code.length : end + 2;
    } else {
      out += char;
      at++;
    }
  }
  return out;
}

describe("agent grants: no other source", () => {
  const FORBIDDEN = /process\.env|node:fs|node:http|node:https|node:net|fetch\(|node:child_process/;

  it("reads no file, environment or network outside the injected reader and src/github.mjs", () => {
    for (const file of ["src/agent/grants.mjs", "src/agent/scope.mjs"]) {
      assert.doesNotMatch(withoutComments(readFileSync(join(ROOT, file), "utf8")), FORBIDDEN, file);
    }
    // The code between scope.mjs's two comment-like literals is still checked (CodeRabbit, #115).
    const scope = withoutComments(readFileSync(join(ROOT, "src/agent/scope.mjs"), "utf8"));
    assert.ok(scope.includes('text.startsWith("**/*")') && scope.includes('text.indexOf("/**/*")'));
  });

  it("strips comments only, never code after a literal that looks like one (CodeRabbit)", () => {
    const fixture = [
      'if (text.startsWith("**/*")) fetch(url);',
      "const nested = text.indexOf('/**/*') + `//${x}`;",
      "const env = process.env.TOKEN;",
      "// fetch( in a line comment",
      "/* process.env in a block comment */",
    ].join("\n");
    const code = withoutComments(fixture);
    assert.ok(code.includes("fetch(url)") && code.includes("process.env.TOKEN"));
    assert.ok(!code.includes("line comment") && !code.includes("block comment"));
    assert.throws(() => assert.doesNotMatch(code, FORBIDDEN));
    assert.doesNotMatch(withoutComments(fixture.split("\n").slice(3).join("\n")), FORBIDDEN);
  });
});
