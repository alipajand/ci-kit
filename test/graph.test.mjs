/**
 * The cross-language dependency graph (src/graph.mjs, #19): one graph across the ecosystem
 * adapters, whose edges carry a kind and their provenance, the config's declared edges
 * (`workspaceDependencies`), the derived edges between ecosystems (`crossEcosystemEdges`), and the
 * bounded closure the planner follows.
 *
 * Threat: a declared edge names a component, and on a pull request the component graph comes in
 * part from the pull request's own manifests. A pull request that renamed the component, dropped
 * the edge from its own config, or declared a component to give an unresolved edge a target could
 * take a change away from the jobs that depend on it.
 * Defence: declared edges come from the config (`config-source: base` reads the base's), an edge
 * resolves only to a name the base's graph has, and an unresolved edge makes its dependent
 * uncertain: affected by every change. Adding an edge never removes a selected job
 * (test/properties.test.js).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkoutReader, commitReader, memoryReader, readComponents } from "../src/adapters/index.mjs";
import { loadConfig, normalizeConfig } from "../src/config.mjs";
import {
  EDGE_KINDS,
  GRAPH_VERSION,
  MAX_DEPTH,
  closure,
  crossEcosystemEdges,
  declaredEdges,
  lineNaming,
  plannedEdges,
  readGraph,
  trustedNames,
} from "../src/graph.mjs";
import { planJobs, selectJobs } from "../src/plan.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { migratedFixture } from "./helpers.mjs";

const ECOSYSTEMS = migratedFixture("ecosystems");
const MIXED = join(ECOSYSTEMS, "mixed");
const GOLDEN = JSON.parse(readFileSync(join(ECOSYSTEMS, "mixed.graph.json"), "utf8"));
const CONFIG = loadConfig(MIXED);
const RAW = JSON.parse(readFileSync(join(MIXED, ".github/ci-kit.json"), "utf8"));

const ws = (name, dir, deps = [], extra = {}) => ({ name, dir, deps, ...extra });
const names = (set) => [...set].sort();
const selected = (jobs) =>
  Object.keys(jobs)
    .filter((job) => jobs[job])
    .sort();

describe("the cross-language graph", () => {
  it("reads the mixed fixture's golden graph, in the checkout and at a commit", () => {
    assert.deepEqual(readGraph(checkoutReader(MIXED), CONFIG), GOLDEN);
    const { root, base } = pullRequestCheckout({ "README.md": "x\n" }, { fixture: MIXED });
    assert.deepEqual(readGraph(commitReader(root, base), CONFIG), GOLDEN);
    assert.equal(GOLDEN.version, GRAPH_VERSION);
    assert.deepEqual(GOLDEN.unknown, []);
    assert.deepEqual(GOLDEN.uncertain, []);
  });

  it("joins four ecosystems with edges of each kind they need, each with its provenance", () => {
    const ecosystem = new Map(GOLDEN.nodes.map((node) => [node.name, node.components[0].ecosystem]));
    const across = GOLDEN.edges
      .map((edge) => `${ecosystem.get(edge.from)} → ${ecosystem.get(edge.to)} (${edge.kind})`)
      .sort();
    assert.deepEqual(across, [
      "docker → go (build)",
      "docker → go (build)",
      "go → go (build)",
      "node → go (generated)",
      "node → node (build)",
      "terraform → docker (runtime)",
      "terraform → terraform (build)",
    ]);
    for (const edge of GOLDEN.edges) {
      assert.ok(EDGE_KINDS.includes(edge.kind), edge.kind);
      assert.equal(typeof edge.provenance.file, "string");
    }
    const require = GOLDEN.edges.find((edge) => edge.from === "example.com/mixed/api");
    assert.deepEqual(require.provenance, { file: "services/api/go.mod", line: 5 });
    const lines = readFileSync(join(MIXED, "services/api/go.mod"), "utf8").split("\n");
    assert.match(lines[require.provenance.line - 1], /^require example\.com\/mixed\/common /);
  });

  it("reads workspaces too, with a line for each dependency their manifest names", () => {
    const reader = memoryReader({
      "apps/web/package.json": '{\n  "name": "web",\n  "dependencies": {\n    "ui": "*"\n  }\n}\n',
      "apps/ui/package.json": '{ "name": "ui" }\n',
    });
    const graph = readGraph(
      reader,
      normalizeConfig({ version: 1, workspaces: ["apps/*"], jobs: { a: { workspaces: ["*"] } } })
    );
    assert.deepEqual(graph.nodes, [
      { name: "ui", components: [{ ecosystem: "workspaces", dir: "apps/ui", manifest: "apps/ui/package.json" }] },
      { name: "web", components: [{ ecosystem: "workspaces", dir: "apps/web", manifest: "apps/web/package.json" }] },
    ]);
    assert.deepEqual(graph.edges, [
      { from: "web", to: "ui", kind: "build", provenance: { file: "apps/web/package.json", line: 4 } },
    ]);
  });

  it("lists a declared edge it can't resolve as uncertain, and what an adapter can't read as unknown", () => {
    const config = normalizeConfig({
      ...RAW,
      workspaceDependencies: { "infra/lambda": ["ghost"], "@mixed/app": [{ on: "api" }] },
    });
    const graph = readGraph(checkoutReader(MIXED), config, { configPath: "ci/ci-kit.json" });
    assert.deepEqual(graph.uncertain, [
      { name: "infra/lambda", reason: `workspaceDependencies: "ghost" names nothing in the base's graph` },
    ]);
    assert.deepEqual(
      graph.edges.filter((edge) => edge.provenance.file === "ci/ci-kit.json"),
      [
        { from: "@mixed/app", to: "api", kind: "declared", provenance: { file: "ci/ci-kit.json" } },
        { from: "infra/lambda", to: "ghost", kind: "declared", provenance: { file: "ci/ci-kit.json" } },
      ]
    );
    const broken = memoryReader({ "go.mod": "module example.com/x\nrequire (\n" });
    const unknown = readGraph(
      broken,
      normalizeConfig({ version: 1, components: ["go"], jobs: { a: { workspaces: ["*"] } } })
    );
    assert.equal(unknown.unknown.length, 1);
    assert.equal(unknown.unknown[0].ecosystem, "go");
  });

  it("lists a name only the config gives as a node, so every edge's ends are nodes", () => {
    const config = normalizeConfig({
      version: 1,
      workspaceInputs: { spec: ["spec/**"] },
      workspaceDependencies: { client: ["spec"] },
      jobs: { a: { workspaces: ["*"] } },
    });
    const graph = readGraph(memoryReader({}), config);
    assert.deepEqual(graph.nodes, [
      { name: "client", components: [] },
      { name: "spec", components: [] },
    ]);
    assert.deepEqual(graph.edges, [
      { from: "client", to: "spec", kind: "declared", provenance: { file: ".github/ci-kit.json" } },
    ]);
    assert.deepEqual(graph.uncertain, []);
    const names = new Set(graph.nodes.map((node) => node.name));
    for (const edge of graph.edges) assert.ok(names.has(edge.from) && names.has(edge.to), edge.from);
    // Every edge's ends are nodes in the mixed fixture too, with an unresolved target among them.
    const mixed = readGraph(
      checkoutReader(MIXED),
      normalizeConfig({ ...RAW, workspaceDependencies: { "infra/lambda": ["ghost"] } })
    );
    const mixedNames = new Set(mixed.nodes.map((node) => node.name));
    for (const edge of mixed.edges) assert.ok(mixedNames.has(edge.from) && mixedNames.has(edge.to), edge.to);
    assert.deepEqual(
      mixed.nodes.find((node) => node.name === "ghost"),
      { name: "ghost", components: [] }
    );
  });

  it("finds a dependency's line only where the manifest names it as a whole", () => {
    assert.equal(lineNaming("require (\n\texample.com/a/b v1\n)\n", "example.com/a/b"), 2);
    assert.equal(lineNaming("require example.com/a/bc v1\n", "example.com/a/b"), 0);
    assert.equal(lineNaming('"@x/ui-kit": "*",\n"@x/ui": "*"', "@x/ui"), 2);
    assert.equal(lineNaming("a\r\nb\rc", "c"), 3);
    assert.equal(lineNaming(null, "a"), 0);
    assert.equal(lineNaming("a", ""), 0);
  });

  it("reads each manifest once, the lines included", () => {
    const reader = checkoutReader(MIXED);
    const reads = new Map();
    const counting = {
      ...reader,
      read: (path) => {
        reads.set(path, (reads.get(path) ?? 0) + 1);
        return reader.read(path);
      },
    };
    assert.deepEqual(readGraph(counting, CONFIG), GOLDEN);
    assert.deepEqual(
      [...reads].filter(([, count]) => count > 1),
      []
    );
  });
});

describe("declared and derived edges", () => {
  it("declares an edge for each entry, `declared` unless it names its kind", () => {
    const config = normalizeConfig({
      version: 1,
      jobs: { a: { workspaces: ["*"] } },
      workspaceDependencies: { web: ["api", { on: "spec", kind: "generated" }] },
    });
    assert.deepEqual(declaredEdges(config), [
      { from: "web", to: "api", kind: "declared", provenance: { file: ".github/ci-kit.json" } },
      { from: "web", to: "spec", kind: "generated", provenance: { file: ".github/ci-kit.json" } },
    ]);
    const proto = normalizeConfig(
      JSON.parse('{"version":1,"jobs":{"a":{"workspaces":["*"]}},"workspaceDependencies":{"__proto__":["x"]}}')
    );
    assert.deepEqual(
      declaredEdges(proto).map((edge) => [edge.from, edge.to]),
      [["__proto__", "x"]]
    );
  });

  it("derives an edge from a Docker image to each other ecosystem's component in a directory its build reads", () => {
    const components = [
      ws("api", "services/api", [], { ecosystem: "docker", manifest: "compose.yaml" }),
      ws("root-image", "", [], { ecosystem: "docker" }),
      ws("base", "services/api/base", [], { ecosystem: "docker" }),
      ws("example.com/api", "services/api", [], { ecosystem: "go" }),
      ws("gen", "services/api/gen", [], { ecosystem: "go" }),
      ws("apiary", "services/apiary", [], { ecosystem: "go" }),
      ws("shared", "services", [], { ecosystem: "node" }),
      ws("tool", "services/api/tool"),
    ];
    assert.deepEqual(crossEcosystemEdges(components), [
      { from: "api", to: "example.com/api", kind: "build", provenance: { file: "compose.yaml" } },
      { from: "api", to: "gen", kind: "build", provenance: { file: "compose.yaml" } },
      { from: "api", to: "tool", kind: "build", provenance: { file: "compose.yaml" } },
    ]);
    const nested = [ws("base", "services/api/base", [], { ecosystem: "docker" }), ws("x", "services/api/base/x")];
    assert.deepEqual(crossEcosystemEdges(nested), [{ from: "base", to: "x", kind: "build", provenance: {} }]);
  });

  it("resolves a declared edge only to a name of the base's graph or of workspaceInputs", () => {
    const config = normalizeConfig({
      version: 1,
      jobs: { a: { workspaces: ["*"] } },
      workspaceInputs: { db: ["db/**"] },
      workspaceDependencies: { web: ["api", "head-only", "db", "ghost", "virtual"], virtual: ["api"] },
    });
    const components = [
      ws("api", "api", [], { graphs: [0] }),
      ws("head-only", "new", [], { graphs: [1] }),
      ws("web", "web", [], { graphs: [0, 1] }),
    ];
    assert.deepEqual(names(trustedNames(config, components)), ["api", "db", "web"]);
    const { uncertain } = plannedEdges(config, components);
    assert.deepEqual(
      uncertain.map((item) => item.reason),
      ['"head-only"', '"ghost"', '"virtual"'].map(
        (name) => `workspaceDependencies: ${name} names nothing in the base's graph`
      )
    );
    assert.deepEqual(
      uncertain.map((item) => item.name),
      ["web", "web", "web"]
    );
    // Without `graphs`, the graph is the only one: all of it is trusted.
    assert.ok(trustedNames(config, [ws("head-only", "new")]).has("head-only"));
  });

  it("follows the derived edges only with crossEcosystemEdges", () => {
    const components = [
      ws("img", "svc", [], { ecosystem: "docker" }),
      ws("svc", "svc", ["lib"], { ecosystem: "go" }),
      ws("lib", "lib", [], { ecosystem: "go" }),
    ];
    const raw = { version: 1, jobs: { image: { workspaces: ["img"] }, go: { workspaces: ["svc", "lib"] } } };
    const lib = ["lib/lib.go"];
    assert.deepEqual(selectJobs(normalizeConfig(raw), lib, components).jobs, { image: false, go: true });
    const on = selectJobs(normalizeConfig({ ...raw, crossEcosystemEdges: true }), lib, components);
    assert.deepEqual(on.jobs, { image: true, go: true });
    assert.equal(on.reason, "affects img, lib, svc");
  });
});

describe("closure", () => {
  const edge = (from, to) => ({ from, to, kind: "build" });

  it("reaches every dependent, transitively, with the edge that first reached each", () => {
    const edges = [edge("b", "a"), edge("c", "b"), edge("d", "a"), edge("c", "d"), edge("x", "y")];
    const { affected, via, truncated } = closure(edges, ["a"]);
    assert.deepEqual(names(affected), ["a", "b", "c", "d"]);
    assert.equal(truncated, false);
    assert.equal(via.get("a"), null);
    assert.deepEqual(via.get("c"), edge("c", "b"));
  });

  it("ends on a cycle", () => {
    const { affected, truncated } = closure([edge("a", "b"), edge("b", "a"), edge("c", "c")], ["a", "a", "c"]);
    assert.deepEqual(names(affected), ["a", "b", "c"]);
    assert.equal(truncated, false);
  });

  it("follows a chain maxDepth edges deep, and reports a longer one as truncated", () => {
    const chain = (length) => Array.from({ length }, (_, index) => edge(`n${index + 1}`, `n${index}`));
    assert.deepEqual(closure(chain(3), ["n0"], { maxDepth: 3 }).truncated, false);
    const cut = closure(chain(4), ["n0"], { maxDepth: 3 });
    assert.equal(cut.truncated, true);
    assert.deepEqual(names(cut.affected), ["n0", "n1", "n2", "n3"]);
    assert.equal(closure(chain(MAX_DEPTH), ["n0"]).truncated, false);
    assert.equal(closure(chain(MAX_DEPTH + 1), ["n0"]).truncated, true);
  });

  it("keeps names that are object keys apart", () => {
    const { affected } = closure([edge("__proto__", "constructor")], ["constructor"]);
    assert.deepEqual(names(affected), ["__proto__", "constructor"]);
  });
});

describe("planning the mixed fixture", () => {
  const { components, unknown } = readComponents(checkoutReader(MIXED), CONFIG.components);
  const plan = (config, changedFiles) =>
    planJobs(config, { event: "pull_request", baseRef: "develop", changedFiles, workspaces: components, unknown });

  it("follows a change across ecosystems, through declared and derived edges", () => {
    const common = plan(CONFIG, ["libs/common/common.go"]);
    assert.equal(common.mode, "impact", common.reason);
    assert.deepEqual(selected(common.jobs), ["build-image", "plan-infra", "test-go", "test-web"]);
    assert.equal(
      common.reason,
      "affects @mixed/app, @mixed/client, api, example.com/mixed/api, example.com/mixed/common, infra/lambda"
    );
    assert.deepEqual(selected(plan(CONFIG, ["web/app/index.js"]).jobs), ["test-web"]);
    assert.deepEqual(selected(plan(CONFIG, ["infra/network/main.tf"]).jobs), ["plan-infra"]);
    assert.deepEqual(selected(plan(CONFIG, ["services/api/openapi.yaml"]).jobs), [
      "build-image",
      "plan-infra",
      "test-go",
      "test-web",
    ]);
  });

  it("plans as before without the declared edges", () => {
    const plain = normalizeConfig({ ...RAW, workspaceDependencies: {}, crossEcosystemEdges: false });
    assert.deepEqual(selected(plan(plain, ["libs/common/common.go"]).jobs), ["build-image", "test-go"]);
  });

  it("treats a component with an unresolved declared edge as affected by every change, and says so", () => {
    const config = normalizeConfig({ ...RAW, workspaceDependencies: { "infra/lambda": ["ghost"] } });
    const web = plan(config, ["web/app/index.js"]);
    assert.equal(web.mode, "impact");
    assert.deepEqual(selected(web.jobs), ["plan-infra", "test-web"]);
    assert.equal(
      web.reason,
      `affects @mixed/app, infra/lambda; uncertain: infra/lambda (workspaceDependencies: "ghost" names nothing in the base's graph)`
    );
  });

  it("plans full for a chain of dependents too long to follow", () => {
    const chain = Array.from({ length: MAX_DEPTH + 2 }, (_, index) =>
      ws(`n${index}`, `n${index}`, index === 0 ? [] : [`n${index - 1}`])
    );
    const config = normalizeConfig({ version: 1, jobs: { a: { workspaces: ["*"] } } });
    const long = planJobs(config, { event: "pull_request", baseRef: "x", changedFiles: ["n0/a"], workspaces: chain });
    assert.equal(long.mode, "full");
    assert.equal(long.reason, `a chain of dependents longer than ${MAX_DEPTH} edges`);
    assert.equal(
      planJobs(config, { event: "pull_request", baseRef: "x", changedFiles: ["n0/a"], workspaces: chain.slice(0, -1) })
        .mode,
      "impact"
    );
  });

  it("prints an uncertain name without control characters", () => {
    const config = normalizeConfig({
      version: 1,
      jobs: { a: { workspaces: ["*"] } },
      // `a/b` is mapped, so the plan is impact and its reason reaches the uncertainty.
      workspaceInputs: { a: ["a/**"], "w\r\n::error::x": ["a/**"] },
      workspaceDependencies: { "x\n::error::y": ["z\u2028"], "p\u0085q": ["r\u001b"] },
    });
    const result = planJobs(config, { event: "pull_request", baseRef: "x", changedFiles: ["a/b"], workspaces: [] });
    assert.equal(result.mode, "impact");
    assert.match(result.reason, /; uncertain: /);
    // Neither the affected names nor the uncertain ones and their reasons carry a control
    // character, so no line of the log the reason goes into can start a workflow command.
    assert.doesNotMatch(result.reason, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    assert.match(result.reason, /^affects a, p\?q, w\?\?::error::x, x\?::error::y; uncertain: /);
  });
});

describe("the mixed fixture on a pull request", () => {
  const ENV = { GITHUB_EVENT_NAME: "pull_request" };
  const BASE = ["--config-source", "base"];
  const plan = (changes, options = {}) => {
    const { root, base, head } = pullRequestCheckout(changes, { ...options, fixture: MIXED });
    const result = run("plan", root, { payload: pr(base, head), env: ENV, args: BASE });
    assert.equal(result.status, 0, result.stdout);
    return { ...result.outputs, jobs: JSON.parse(result.outputs.jobs) };
  };
  const COMMON = { "libs/common/common.go": 'package common\n\nconst Greeting = "hi"\n' };
  const configText = (patch) => `${JSON.stringify({ ...RAW, ...patch }, null, 2)}\n`;

  it("runs every job a change to the Go library reaches, in every ecosystem", () => {
    const result = plan(COMMON);
    assert.equal(result.mode, "impact", result.reason);
    assert.deepEqual(result.jobs, { "test-go": true, "build-image": true, "plan-infra": true, "test-web": true });
  });

  it("still follows a declared edge when the pull request renames its target", () => {
    const result = plan({
      ...COMMON,
      "services/api/go.mod": "module example.com/mixed/renamed\n\ngo 1.22\n\nrequire example.com/mixed/common v0.0.0\n",
    });
    assert.equal(result.mode, "impact", result.reason);
    assert.equal(result.jobs["test-web"], true, "on the base, @mixed/client is generated from example.com/mixed/api");
  });

  it("still follows a declared edge when the pull request drops it from its own config", () => {
    const result = plan({ ...COMMON, ".github/ci-kit.json": configText({ workspaceDependencies: {} }) });
    assert.equal(result.jobs["test-web"], true, "the base's config declares the edge");
    assert.equal(result.jobs["plan-infra"], true);
  });

  it("keeps an edge uncertain when only the pull request declares a component for its target", () => {
    const ghost = configText({ workspaceDependencies: { "infra/lambda": ["ghost"] } });
    const result = plan(
      { "web/ghost/package.json": '{ "name": "ghost" }\n', "web/app/index.js": "export {};\n" },
      { onBase: { ".github/ci-kit.json": ghost } }
    );
    assert.equal(result.mode, "full", "web/ghost is a new component, which places no file");
    const honest = plan({ "web/app/index.js": "export {};\n" }, { onBase: { ".github/ci-kit.json": ghost } });
    assert.equal(honest.mode, "impact", honest.reason);
    assert.equal(honest.jobs["plan-infra"], true);
    const declared = plan(
      { "web/ghost/package.json": '{ "name": "ghost" }\n', "web/app/index.js": "export {};\n" },
      {
        onBase: {
          ".github/ci-kit.json": configText({
            workspaceDependencies: { "infra/lambda": ["ghost"] },
            noImpact: ["docs/**", "*.md", "web/ghost/**"],
          }),
        },
      }
    );
    assert.equal(declared.mode, "impact", declared.reason);
    assert.equal(declared.jobs["plan-infra"], true, "ghost is only the pull request's: the edge stays unresolved");
    assert.match(declared.reason, /uncertain: infra\/lambda/);
  });
});
