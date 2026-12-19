// The kind envelope sources `ci-kit agent plan` resolves at the base (#27, src/agent/envelope.mjs),
// and what they are read from: discovery's test directories and the adapters' component roots.
// Fail closed: a source that resolves to nothing adds no entry; one that can't be read is unknown.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adapterRoots } from "../src/adapters/index.mjs";
import { parseConfig } from "../src/config.mjs";
import { TEST_DIRECTORY_NAMES, testDirectories } from "../src/discover.mjs";
import { RESOLVED_SOURCES, resolveEnvelopeSources } from "../src/agent/envelope.mjs";
import { ENVELOPE_SOURCES, KINDS } from "../src/agent/taxonomy.mjs";

const config = (extra = {}) => parseConfig(JSON.stringify({ version: 1, jobs: { test: { paths: ["**"] } }, ...extra }));
const never = () => {
  throw new Error("not listed");
};

describe("testDirectories", () => {
  it("names each conventionally named directory that holds a file, outermost only", () => {
    assert.deepEqual(
      testDirectories([
        "README.md",
        "test/app.test.js",
        "test/unit/deep/x.js",
        "packages/a/tests/a.py",
        "packages/a/src/__tests__/a.test.ts",
        "src/test/java/AppTest.java",
        "spec/a_spec.rb",
        "specs/b.md",
        "Tests/Upper.cs",
        "testing/x.js",
        "src/app.test.js",
        "node_modules/x/test/index.js",
        "vendor/y/tests/a.go",
      ]),
      ["packages/a/src/__tests__", "packages/a/tests", "spec", "specs", "src/test", "test"]
    );
    assert.deepEqual(TEST_DIRECTORY_NAMES, ["__tests__", "spec", "specs", "test", "tests"]);
  });

  it("names none for a file named like a test directory, or no files", () => {
    assert.deepEqual(testDirectories(["test", "tests.md", "a/spec"]), []);
    assert.deepEqual(testDirectories([]), []);
  });
});

describe("adapterRoots", () => {
  const graph = [
    { ecosystem: "docker", name: "web", dir: "docker/web" },
    { ecosystem: "docker", name: "web-debug", dir: "docker/web" },
    { ecosystem: "docker", name: "root", dir: "" },
    { ecosystem: "docker", name: "dot", dir: "." },
    { ecosystem: "docker", name: "new", dir: "docker/new", placesFiles: false },
    { ecosystem: "terraform", name: "infra", dir: "infra/prod" },
    { name: "app", dir: "apps/app" },
  ];
  it("lists an ecosystem's component directories once, without the root or a head-only one", () => {
    assert.deepEqual(adapterRoots(graph, "docker"), ["docker/web"]);
    assert.deepEqual(adapterRoots(graph, "terraform"), ["infra/prod"]);
    assert.deepEqual(adapterRoots(graph, "node"), []);
  });
});

describe("resolveEnvelopeSources", () => {
  it("resolves exactly the sources the taxonomy names that discovery, the adapters or the config give", () => {
    assert.ok(RESOLVED_SOURCES.every((name) => ENVELOPE_SOURCES.includes(name)));
    const named = new Set(KINDS.flatMap((kind) => kind.envelope.sources));
    assert.ok(RESOLVED_SOURCES.every((name) => named.has(name)));
  });

  it("gives each directory as a subtree entry", () => {
    const resolved = (kind, inputs) =>
      resolveEnvelopeSources({ kind, config: null, graph: null, listFiles: never, ...inputs });
    assert.deepEqual(resolved("tests", { listFiles: () => ["test/a.js", "pkg/tests/b.js"] }), {
      sources: { "discovery.test-directories": ["pkg/tests/**", "test/**"] },
      notes: [],
    });
    assert.deepEqual(
      resolved("infrastructure", {
        graph: [
          { ecosystem: "docker", dir: "deploy" },
          { ecosystem: "terraform", dir: "infra" },
        ],
      }),
      { sources: { "adapter-roots.docker": ["deploy/**"], "adapter-roots.terraform": ["infra/**"] }, notes: [] }
    );
    const withDirs = config({ migrationDirectories: ["db/migrations", "db/migrations"], adrDirectory: "docs/adr" });
    assert.deepEqual(resolved("database-migration", { config: withDirs }).sources, {
      "config.migration-directories": ["db/migrations/**"],
    });
    assert.deepEqual(resolved("adr", { config: withDirs }).sources, { "config.adr-directory": ["docs/adr/**"] });
  });

  it("resolves only the kind's own sources, and nothing for a kind with none or an unknown kind", () => {
    for (const kind of ["code", "documentation", "issue", "review", "ci", "nope", undefined]) {
      assert.deepEqual(
        resolveEnvelopeSources({ kind, config: config({ adrDirectory: "docs/adr" }), graph: [], listFiles: never }),
        { sources: {}, notes: [] },
        String(kind)
      );
    }
  });

  it("fails closed: a source read as empty adds no entry and says why", () => {
    const empty = (kind, inputs) =>
      resolveEnvelopeSources({ kind, config: null, graph: null, listFiles: never, ...inputs });
    const cases = [
      ["tests", { listFiles: () => ["src/a.test.js"] }, /no test directory at the base/],
      ["infrastructure", { graph: [{ ecosystem: "docker", dir: "" }] }, /selects no docker component outside the root/],
      ["database-migration", { config: config() }, /sets no migrationDirectories/],
      ["adr", { config: config() }, /sets no adrDirectory/],
    ];
    for (const [kind, inputs, note] of cases) {
      const { sources, notes } = empty(kind, inputs);
      assert.equal(sources["discovery.test-directories"], undefined);
      assert.equal(sources["adapter-roots.docker"], undefined);
      assert.ok(!Object.values(sources).some((entries) => entries.length === 0 || entries === "unknown"), kind);
      assert.ok(
        notes.some((line) => note.test(line)),
        `${kind}: ${notes.join("; ")}`
      );
    }
  });

  it("fails closed: a source that wasn't read, or was read incompletely, is unknown and says why", () => {
    const unread = (kind, inputs) =>
      resolveEnvelopeSources({ kind, config: null, graph: null, listFiles: never, ...inputs });
    const cases = [
      ["tests", {}, "discovery.test-directories", /is unknown \(the base's files can't be listed: not listed\)/],
      ["tests", { listFiles: () => "test/a.js" }, "discovery.test-directories", /isn't a list of paths/],
      ["infrastructure", {}, "adapter-roots.docker", /the base's component graph wasn't read/],
      [
        "infrastructure",
        { graph: [{ ecosystem: "docker", dir: "deploy" }], graphUnknown: [{ ecosystem: "docker", dir: "broken" }] },
        "adapter-roots.docker",
        /the docker adapter couldn't read every component at the base: broken/,
      ],
      ["database-migration", {}, "config.migration-directories", /the base's config wasn't read/],
      ["adr", {}, "config.adr-directory", /the base's config wasn't read/],
    ];
    for (const [kind, inputs, name, note] of cases) {
      const { sources, notes } = unread(kind, inputs);
      assert.equal(sources[name], "unknown", `${kind}: ${JSON.stringify(sources)}`);
      assert.ok(
        notes.some((line) => note.test(line)),
        `${kind}: ${notes.join("; ")}`
      );
    }
    // An unknown component of another ecosystem leaves this one's resolved.
    const { sources } = unread("infrastructure", {
      graph: [
        { ecosystem: "docker", dir: "deploy" },
        { ecosystem: "terraform", dir: "infra" },
      ],
      graphUnknown: [{ ecosystem: "terraform", dir: "broken" }],
    });
    assert.deepEqual(sources, { "adapter-roots.docker": ["deploy/**"], "adapter-roots.terraform": "unknown" });
  });

  it("drops a directory the scope language rejects, and notes it", () => {
    const { sources, notes } = resolveEnvelopeSources({
      kind: "database-migration",
      config: config({ migrationDirectories: ["db/.git", "db/migrations"] }),
      graph: null,
      listFiles: never,
    });
    assert.deepEqual(sources, { "config.migration-directories": ["db/migrations/**"] });
    assert.ok(notes.some((line) => /rejects: db\/\.git\/\*\*/.test(line)));
  });
});
