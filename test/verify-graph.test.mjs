import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import fc from "fast-check";
import {
  ADAPTER_IDS,
  checkoutReader,
  commitReader,
  mergeComponentGraphs,
  readComponents,
} from "../src/adapters/index.mjs";
import { MAX_MANIFEST_BYTES, treeReader } from "../src/adapters/reader.mjs";
import { loadConfig, parseConfig } from "../src/config.mjs";
import { GIT_READ_BYTES, VERIFIER_LIMITS, quotaShortfall, requestBudget, verifierApi } from "../src/github.mjs";
import { planBeforeSelection, planJobs } from "../src/plan.mjs";
import { POLICY_INPUTS, unreconstructedInput } from "../src/verify.mjs";
import {
  CACHE_LIMITS,
  GRAPH_LIMITS,
  componentGraphs,
  componentsAtCommit,
  graphSession,
  objectCache,
} from "../src/verify-graph.mjs";
import { filesOf, gitStore, link, submodule } from "./git-api.mjs";
import { BASE, HEAD, PULL, R, RUN, changed, file, httpError, job, verify } from "./verifier-fake.mjs";
import { migratedFixture } from "./helpers.mjs";
import { withVersion } from "../src/migrate.mjs";
import { OWN_TAG } from "../src/pins.mjs";

const ECOSYSTEMS = migratedFixture("ecosystems");
const MIXED = join(ECOSYSTEMS, "mixed");
const MIXED_CONFIG = loadConfig(MIXED);
const MIXED_RAW = readFileSync(join(MIXED, ".github/ci-kit.json"), "utf8");
// generate pins ci-kit by its release tag; the verifier's version-skew check compares commits, so
// these tests pin the plan step to the placeholder commit, as the verifier's own template does.
const MIXED_WORKFLOW = readFileSync(
  join(import.meta.dirname, "fixtures/generate/ecosystems-mixed.yml"),
  "utf8"
).replace(`alipajand/ci-kit/plan@${OWN_TAG}`, `alipajand/ci-kit/plan@${"0".repeat(40)}`);

const store = gitStore();
after(() => store.cleanup());

/** `componentsAtCommit`'s graph without its read statistics. */
const graphOf = async (api, sha, selection, limits) => {
  const { stats, ...graph } = await componentsAtCommit(api, sha, selection, limits);
  assert.ok(stats.requests >= 1 && stats.passes >= 1);
  return graph;
};

/** The planner's pull request graph: the base read with git, the head with git too. */
const plannerGraph = (base, head, selection) =>
  mergeComponentGraphs(
    readComponents(commitReader(store.root, base), selection),
    readComponents(commitReader(store.root, head), selection)
  );

/** The plan `planJobs` makes for `changedFiles` with `components` as the graph. */
const planWith = (config, components, changedFiles) =>
  planJobs(config, {
    event: "pull_request",
    baseRef: "develop",
    draft: false,
    conflict: false,
    changedFiles,
    workspaces: components.components,
    unknown: components.unknown,
    labels: [],
    untrusted: "",
  });

/** A tree for `treeReader`: `{ dir: [entries] }`, with blob texts in `texts`. */
const tree = (dirs, texts = {}) => ({
  entries(dir) {
    if (!Object.hasOwn(dirs, dir)) {
      throw new Error(`asked for ${dir}, which no parent lists`);
    }
    return dirs[dir];
  },
  text(path) {
    const value = texts[path];
    if (value instanceof Error) {
      throw value;
    }
    return value;
  },
});
const blob = (name, size = 1) => ({ name, type: "blob", mode: "100644", sha: "1".repeat(40), size });
const dirEntry = (name) => ({ name, type: "tree", mode: "040000", sha: "2".repeat(40) });

describe("treeReader: a commit's tree, read as commitReader reads it", () => {
  const reader = treeReader(
    tree(
      {
        "": [
          blob("go.work"),
          dirEntry("svc"),
          { name: "linked", type: "blob", mode: "120000", sha: "3".repeat(40), size: 3 },
          { name: "vendor", type: "commit", mode: "160000", sha: "4".repeat(40) },
          { name: "big.json", type: "blob", mode: "100644", sha: "5".repeat(40), size: MAX_MANIFEST_BYTES + 1 },
          { name: "run.sh", type: "blob", mode: "100755", sha: "6".repeat(40), size: 2 },
        ],
        svc: [blob("go.mod"), { name: "link.mod", type: "blob", mode: "120000", sha: "7".repeat(40), size: 6 }],
      },
      { "go.work": "use ./svc\n", "svc/go.mod": "module svc\n", "run.sh": "x\n", "big.json": new Error("fetched") }
    )
  );

  it("reads, lists and answers absent as the commit reader does", () => {
    assert.equal(reader.read("go.work"), "use ./svc\n");
    assert.equal(reader.read("svc/go.mod"), "module svc\n");
    assert.equal(reader.read("run.sh"), "x\n");
    assert.equal(reader.read("missing"), null);
    assert.equal(reader.read("missing/go.mod"), null);
    assert.equal(reader.read("go.work/go.mod"), null, "a path through a regular file is absent");
    assert.equal(reader.read("vendor/go.mod"), null, "nothing is read below a submodule");
    assert.deepEqual(reader.listDirs(""), ["svc"]);
    assert.deepEqual(reader.listFiles(""), ["big.json", "go.work", "run.sh"]);
    assert.deepEqual(reader.listLinks(""), ["linked"]);
    assert.deepEqual(reader.listFiles("svc"), ["go.mod"]);
    assert.deepEqual(reader.listLinks("svc"), ["link.mod"]);
    assert.deepEqual(reader.listDirs("missing"), []);
    assert.deepEqual(reader.listDirs("vendor"), []);
  });

  it("refuses a symbolic link at any depth, dangling or not", () => {
    assert.throws(() => reader.read("linked"), /symbolic link/);
    assert.throws(() => reader.read("linked/go.mod"), /symbolic link/);
    assert.throws(() => reader.read("svc/link.mod"), /symbolic link/);
    assert.throws(() => reader.listDirs("linked"), /symbolic link/);
  });

  it("refuses a path that isn't plain repository-relative segments", () => {
    for (const path of ["../go.mod", "/go.mod", "svc//go.mod", "svc/./go.mod", "svc\\go.mod", "C:go.mod", "a\0b"]) {
      assert.throws(() => reader.read(path), /plain repository-relative/, path);
      assert.throws(() => reader.listFiles(path), /plain repository-relative/, path);
    }
  });

  it("refuses a directory, a submodule, the root and a file over the size cap, without fetching it", () => {
    assert.throws(() => reader.read("svc"), /isn't a regular file/);
    assert.throws(() => reader.read("vendor"), /isn't a regular file/);
    assert.throws(() => reader.read(""), /isn't a regular file/);
    assert.throws(() => reader.read("big.json"), new RegExp(`larger than ${MAX_MANIFEST_BYTES} bytes`));
  });

  it("passes on an error from the tree, never reading it as absent", () => {
    const broken = treeReader({
      entries: (dir) => {
        if (dir === "svc") {
          throw new Error("HTTP 502");
        }
        return [dirEntry("svc"), blob("go.mod")];
      },
      text: () => {
        throw new Error("HTTP 500");
      },
    });
    assert.throws(() => broken.read("svc/go.mod"), /HTTP 502/);
    assert.throws(() => broken.listFiles("svc"), /HTTP 502/);
    assert.throws(() => broken.read("go.mod"), /HTTP 500/);
  });
});

describe("component graph reconstruction: planner/verifier parity", () => {
  for (const id of [...ADAPTER_IDS, "mixed"]) {
    it(`reads the ${id} fixture through the API exactly as the planner reads it, whole tree or truncated`, async () => {
      const dir = join(ECOSYSTEMS, id);
      const selection = loadConfig(dir).components;
      const sha = store.commit(filesOf(dir));
      const planner = readComponents(commitReader(store.root, sha), selection);
      assert.deepEqual(readComponents(checkoutReader(dir), selection), planner, "the checkout reads the same graph");
      assert.ok(planner.components.length >= 4, "a fixture worth the name");
      const whole = store.api();
      assert.deepEqual(await graphOf(whole, sha, selection), planner);
      assert.equal(whole.count.tree, 1);
      assert.equal(whole.count.treeAt, 0, "one recursive listing, no tree by tree reads");
      const truncated = store.api({ truncate: true });
      assert.deepEqual(await graphOf(truncated, sha, selection), planner);
      assert.ok(truncated.count.treeAt >= 1, "a truncated listing is read tree by tree");
    });
  }

  it("reads a tree whose paths hold a newline as the planner does", async () => {
    const dir = join(ECOSYSTEMS, "go");
    const selection = loadConfig(dir).components;
    const sha = store.commit({ ...filesOf(dir), "docs/line\nbreak.md": "x\n", "odd\ndir/go.mod": "module odd\n" });
    assert.match(store.git(["ls-tree", "-r", "--name-only", "-z", sha]), /docs\/line\nbreak\.md\0/);
    const planner = readComponents(commitReader(store.root, sha), selection);
    assert.deepEqual(await graphOf(store.api(), sha, selection), planner);
    assert.deepEqual(await graphOf(store.api({ truncate: true }), sha, selection), planner);
  });

  it("reads only the blobs the adapters ask for", async () => {
    const files = { ...filesOf(join(ECOSYSTEMS, "go")), "docs/huge.txt": "x".repeat(4096) };
    const sha = store.commit(files);
    const api = store.api();
    await graphOf(api, sha, [{ adapter: "go", include: [] }]);
    assert.ok(api.count.blob > 0 && api.count.blob < Object.keys(files).length, String(api.count.blob));
  });
});

describe("component graph reconstruction: base and head", () => {
  const baseFiles = filesOf(MIXED);
  const base = store.commit(baseFiles);
  const selection = MIXED_CONFIG.components;

  // Each head changes the graph one way; the verifier's union must equal the planner's, and so
  // must every plan made from it.
  const heads = {
    "adds a component": {
      ...baseFiles,
      "services/billing/go.mod": "module example.com/mixed/billing\n\nrequire example.com/mixed/common v0.0.0\n",
      "services/billing/main.go": "package main\n",
      "go.work": `${baseFiles["go.work"].trimEnd()}\nuse ./services/billing\n`,
    },
    "removes a component": Object.fromEntries(
      Object.entries(baseFiles).filter(([path]) => !path.startsWith("web/client/"))
    ),
    "renames a component": Object.fromEntries(
      Object.entries(baseFiles).map(([path, text]) => [path.replace(/^infra\/network\//, "infra/net/"), text])
    ),
    "adds a cross-language dependency": {
      ...baseFiles,
      "services/api/Dockerfile": `${baseFiles["services/api/Dockerfile"]}COPY web/client /srv/client\n`,
    },
    "drops an edge": {
      ...baseFiles,
      "services/api/go.mod": baseFiles["services/api/go.mod"].replace(/^.*mixed\/common.*$/gm, ""),
    },
  };
  const changes = [
    ["libs/common/common.go"],
    ["web/app/index.js"],
    ["web/client/index.js"],
    ["infra/network/main.tf"],
    ["infra/net/main.tf"],
    ["services/api/openapi.yaml"],
    ["services/billing/main.go"],
    ["compose.yaml"],
    ["docs/index.md"],
    ["services/api/Dockerfile", "web/app/package.json"],
  ];

  for (const [name, files] of Object.entries(heads)) {
    it(`unites the base's graph and a head that ${name}, as the planner does, and plans alike`, async () => {
      const head = store.commit(files, base);
      const expected = plannerGraph(base, head, selection);
      const { graph, stats } = await componentGraphs(store.api(), { baseSha: base, headSha: head, selection });
      assert.deepEqual(graph, expected);
      assert.ok(stats.requests > 2);
      for (const changedFiles of changes) {
        assert.deepEqual(
          planWith(MIXED_CONFIG, graph, changedFiles),
          planWith(MIXED_CONFIG, expected, changedFiles),
          `${name}: ${changedFiles}`
        );
      }
    });
  }

  it("keeps a component only the head declares from placing files (GHSA-22rh-jppg-7h4h)", async () => {
    const head = store.commit(heads["adds a component"], base);
    const { graph } = await componentGraphs(store.api(), { baseSha: base, headSha: head, selection });
    const billing = graph.components.find((component) => component.name === "example.com/mixed/billing");
    assert.equal(billing?.placesFiles, false);
    assert.equal(planWith(MIXED_CONFIG, graph, ["services/billing/main.go"]).mode, "full");
  });

  it("follows declared, derived and transitive edges across ecosystems", async () => {
    const { graph } = await componentGraphs(store.api(), { baseSha: base, headSha: base, selection });
    const plan = planWith(MIXED_CONFIG, graph, ["libs/common/common.go"]);
    // common → api (go) → the api image (docker, derived) → infra/lambda (declared, runtime);
    // api → @mixed/client (declared, generated).
    assert.equal(plan.mode, "impact", plan.reason);
    assert.deepEqual(plan.jobs, { "build-image": true, "plan-infra": true, "test-go": true, "test-web": true });
    const web = planWith(MIXED_CONFIG, graph, ["web/app/index.js"]);
    assert.deepEqual(web.jobs, { "build-image": false, "plan-infra": false, "test-go": false, "test-web": true });
  });
});

describe("component graph reconstruction: manifests it can't read", () => {
  const selection = [
    { adapter: "go", include: [] },
    { adapter: "node", include: [] },
    { adapter: "rust", include: [] },
  ];
  const parity = async (files) => {
    const sha = store.commit(files);
    const planner = readComponents(commitReader(store.root, sha), selection);
    assert.deepEqual(await graphOf(store.api(), sha, selection), planner);
    return planner;
  };

  it("reports a malformed manifest as unknown, as the planner does", async () => {
    const graph = await parity({
      "go.work": "go 1.22\n\nuse (\n\t./a\n\t./b\n)\n",
      "a/go.mod": "module a\n\nrequire b v0.0.0\n",
      "b/go.mod": "module (\n",
      "package.json": '{ "workspaces": ["web/*"] }',
      "web/x/package.json": "{ not json",
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "crates/one/Cargo.toml": "[package\nname = 1\n",
    });
    assert.ok(graph.unknown.length >= 3, JSON.stringify(graph.unknown));
  });

  it("reports a missing manifest as the planner does", async () => {
    await parity({
      "go.work": "go 1.22\n\nuse ./missing\nuse ./a\n",
      "a/go.mod": "module a\n",
      "package.json": '{ "workspaces": ["web/*", "gone"] }',
      "web/x/index.js": "",
    });
  });

  it("refuses a manifest behind a symbolic link, and nothing below a submodule is read", async () => {
    const graph = await parity({
      "go.work": "go 1.22\n\nuse ./a\nuse ./linked\nuse ./vendored\n",
      "a/go.mod": "module a\n",
      linked: link("a"),
      "a/link.mod": link("go.mod"),
      vendored: submodule(),
      "package.json": '{ "workspaces": ["web/*"] }',
      "web/x/package.json": link("../../package.json"),
    });
    assert.ok(
      graph.unknown.some((item) => /symbolic link/.test(item.reason)),
      JSON.stringify(graph.unknown)
    );
  });

  it("treats a manifest over the size cap as unknown, without fetching it", async () => {
    const sha = store.commit({
      "go.work": "go 1.22\n\nuse ./a\n",
      "a/go.mod": `module a\n//${"x".repeat(MAX_MANIFEST_BYTES)}\n`,
    });
    const api = store.api();
    const graph = await graphOf(api, sha, selection);
    assert.ok(
      graph.unknown.some((item) => /larger than/.test(item.reason)),
      JSON.stringify(graph.unknown)
    );
    assert.equal(api.count.blob, 1, "only go.work is fetched");
  });

  it("reads each commit with its planner reader's limit: commitReader's for the base, the checkout's for the head", async () => {
    const files = {
      "go.work": "go 1.22\n\nuse ./a\n",
      "a/go.mod": `module a\n//${"x".repeat(MAX_MANIFEST_BYTES)}\n`,
    };
    const sha = store.commit(files);
    const checkout = mkdtempSync(join(tmpdir(), "ci-kit-checkout-"));
    try {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(checkout, path)), { recursive: true });
        writeFileSync(join(checkout, path), text);
      }
      const planBase = readComponents(commitReader(store.root, sha), selection);
      const planHead = readComponents(checkoutReader(checkout), selection);
      assert.equal(planBase.unknown.length, 0, "git reads a base manifest over 1 MiB");
      assert.ok(
        planHead.unknown.some((item) => /larger than/.test(item.reason)),
        JSON.stringify(planHead.unknown)
      );
      const { stats, ...base } = await componentsAtCommit(store.api(), sha, selection, GRAPH_LIMITS, {
        maxBytes: GIT_READ_BYTES,
      });
      assert.deepEqual(base, planBase);
      assert.ok(stats.largest > MAX_MANIFEST_BYTES);
      // The same commit as base and head: the head is read again, with the checkout's limit.
      const api = store.api();
      const { graph } = await componentGraphs(api, { baseSha: sha, headSha: sha, selection });
      assert.deepEqual(graph, mergeComponentGraphs(planBase, planHead));
      assert.equal(api.count.tree, 2);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("plans an oversized base manifest and an in-limit head as the planner does", async () => {
    const big = {
      "go.work": "go 1.22\n\nuse ./a\nuse ./b\n",
      "a/go.mod": `module a\n//${"x".repeat(MAX_MANIFEST_BYTES)}\n`,
      "a/a.go": "package a\n",
      "b/go.mod": "module b\n\nrequire a v0.0.0\n",
      "b/b.go": "package b\n",
    };
    const small = { ...big, "a/go.mod": "module a\n" };
    const base = store.commit(big);
    const head = store.commit(small, base);
    const checkout = mkdtempSync(join(tmpdir(), "ci-kit-checkout-"));
    try {
      for (const [path, text] of Object.entries(small)) {
        mkdirSync(dirname(join(checkout, path)), { recursive: true });
        writeFileSync(join(checkout, path), text);
      }
      // The planner: the base through git (16 MiB), the head from the checkout (1 MiB).
      const planner = mergeComponentGraphs(
        readComponents(commitReader(store.root, base), selection),
        readComponents(checkoutReader(checkout), selection)
      );
      assert.equal(planner.unknown.length, 0, JSON.stringify(planner.unknown));
      const { graph } = await componentGraphs(store.api(), { baseSha: base, headSha: head, selection });
      assert.deepEqual(graph, planner);
      const config = parseConfig(
        JSON.stringify({
          version: 1,
          components: ["go"],
          jobs: { "test-a": { workspaces: ["a"] }, "test-b": { workspaces: ["b"] } },
        })
      );
      for (const changed of [["a/go.mod"], ["a/a.go"], ["b/b.go"]]) {
        const plan = planWith(config, graph, changed);
        assert.deepEqual(plan, planWith(config, planner, changed), changed.join());
        assert.equal(plan.mode, "impact", `${changed}: ${plan.reason}`);
      }
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("refuses a base manifest larger than a git read, as commitReader does", async () => {
    const sha = store.commit({
      "go.work": "go 1.22\n\nuse ./a\n",
      "a/go.mod": `module a\n//${"x".repeat(GIT_READ_BYTES)}\n`,
    });
    const planBase = readComponents(commitReader(store.root, sha), selection);
    assert.ok(
      planBase.unknown.some((item) => item.dir === "a"),
      JSON.stringify(planBase.unknown)
    );
    const { graph } = await componentGraphs(store.api(), { baseSha: sha, headSha: sha, selection });
    assert.deepEqual(
      graph.unknown.map(({ dir, manifest }) => ({ dir, manifest })),
      planBase.unknown.map(({ dir, manifest }) => ({ dir, manifest }))
    );
  });
});

describe("component graph reconstruction: the API's answers", () => {
  const selection = [{ adapter: "go", include: [] }];
  const files = filesOf(join(ECOSYSTEMS, "go"));
  const sha = store.commit(files);
  const fails = (options, pattern, limits) =>
    assert.rejects(componentsAtCommit(store.api(options), sha, selection, limits), pattern);
  const editing = (kind, change) => ({ edit: (asked, object, answer) => (asked === kind ? change(answer) : answer) });

  it("fails on an API error, a missing object or an unexpected answer", async () => {
    const http = (status) => () => {
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    };
    await fails(editing("tree", http(500)), /HTTP 500/);
    await fails(editing("blob", http(404)), /HTTP 404/);
    await fails(
      editing("tree", () => ({ message: "Not Found" })),
      /didn't name the commit's tree/
    );
    await fails(
      editing("tree", ({ sha: _sha, ...answer }) => answer),
      /didn't name the commit's tree/
    );
    await fails(
      editing("tree", (answer) => ({ ...answer, truncated: undefined })),
      /didn't return the commit's tree/
    );
    await assert.rejects(componentsAtCommit(store.api(), "HEAD", selection), /isn't a full SHA/);
    await assert.rejects(componentsAtCommit(store.api(), "9".repeat(40), selection), /HTTP 404/);
  });

  it("reads a truncated listing tree by tree, and fails when a tree below it is truncated too", async () => {
    await fails(
      { truncate: true, ...editing("treeAt", (answer) => ({ ...answer, truncated: answer.tree.length < 3 })) },
      /complete tree/
    );
    await fails(
      { truncate: true, ...editing("treeAt", (answer) => ({ ...answer, sha: "8".repeat(40) })) },
      /complete tree/
    );
  });

  it("reads a truncated root again by the tree SHA the listing names, and requires the answer to name it", async () => {
    const root = store.git(["rev-parse", `${sha}^{tree}`]).trim();
    const asked = [];
    const api = store.api({
      truncate: true,
      edit: (kind, object, answer) => (kind === "treeAt" && asked.push(object), answer),
    });
    await componentsAtCommit(api, sha, selection);
    assert.equal(asked[0], root);
    await fails(
      {
        truncate: true,
        edit: (kind, object, answer) =>
          kind === "treeAt" && object === root ? { ...answer, sha: "8".repeat(40) } : answer,
      },
      /complete tree/
    );
  });

  it("doesn't fetch a blob that can't fit what is left of the byte budget", async () => {
    const whole = store.api();
    const { stats } = await componentsAtCommit(whole, sha, selection);
    const exact = store.api();
    await componentsAtCommit(exact, sha, selection, { ...GRAPH_LIMITS, bytes: stats.bytes });
    assert.equal(exact.count.blob, whole.count.blob, "an exact fit is read");
    const over = store.api();
    await assert.rejects(
      componentsAtCommit(over, sha, selection, { ...GRAPH_LIMITS, bytes: stats.bytes - 1 }),
      /bytes of manifests/
    );
    assert.equal(over.count.blob, whole.count.blob - 1, "the blob that doesn't fit isn't fetched");
  });

  it("refuses a tree entry that could leave the repository or isn't a git entry", async () => {
    const tamper = (change) =>
      editing("tree", (answer) => ({ ...answer, tree: [...answer.tree, change(answer.tree)] }));
    const any = (entries) => entries.find((entry) => entry.type === "blob");
    for (const [entry, pattern] of [
      [(tree) => ({ ...any(tree), path: "../outside" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "cmd/../go.mod" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "nowhere/go.mod" }), /doesn't have/],
      [(tree) => ({ ...any(tree), path: "" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "/go.work" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "/x/go.mod" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "x/" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "a//b" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "./x" }), /unexpected path/],
      [(tree) => ({ ...any(tree), path: "x", mode: "100644", type: "tree" }), /unexpected shape/],
      [(tree) => ({ ...any(tree), path: "x", mode: "100600" }), /unexpected shape/],
      [(tree) => ({ ...any(tree), path: "x", sha: "not-a-sha" }), /unexpected shape/],
      [(tree) => ({ ...any(tree), path: "x", size: -1 }), /without its size/],
      [(tree) => ({ ...any(tree) }), /listed a name twice/],
    ]) {
      await fails(tamper(entry), pattern);
    }
    // Tree by tree, a name is one segment.
    await fails(
      {
        truncate: true,
        ...editing("treeAt", (answer) => ({ ...answer, tree: [...answer.tree, { ...answer.tree[0], path: "a/b" }] })),
      },
      /unexpected name/
    );
  });

  it("refuses a blob whose bytes don't hash to its SHA, or of an unexpected shape", async () => {
    const forged = Buffer.from("module evil\n").toString("base64");
    for (const [change, pattern] of [
      [(answer) => ({ ...answer, content: forged, size: answer.size }), /don't match its SHA|unexpected shape/],
      [(answer) => ({ ...answer, encoding: "utf-8" }), /unexpected shape/],
      [(answer) => ({ ...answer, content: "%%%" }), /unexpected shape/],
      [(answer) => ({ ...answer, size: answer.size + 1 }), /unexpected shape/],
      [(answer) => ({ ...answer, sha: "0".repeat(40) }), /unexpected shape/],
      [() => null, /unexpected shape/],
    ]) {
      await fails(editing("blob", change), pattern);
    }
  });

  it("stops at each limit instead of reading on", async () => {
    await fails({}, /more than 2 API requests/, { ...GRAPH_LIMITS, requests: 2 });
    await fails({}, /more than 1 passes/, { ...GRAPH_LIMITS, passes: 1 });
    await fails({}, /bytes of manifests/, { ...GRAPH_LIMITS, bytes: 10 });
    await fails({}, /tree entries/, { ...GRAPH_LIMITS, entries: 3 });
    await fails({ truncate: true }, /more than 3 API requests/, { ...GRAPH_LIMITS, requests: 3 });
  });

  it("reads through verifierApi's commit-addressed paths only", async () => {
    const { routes } = store.routes({}, [sha]);
    const asked = [];
    const api = verifierApi({
      repository: "o/r",
      token: "t",
      get: async (path) => {
        asked.push(path);
        const route = routes[path.split("?")[0]];
        return route(path);
      },
    });
    const graph = await graphOf(api, sha, selection);
    assert.deepEqual(graph, readComponents(commitReader(store.root, sha), selection));
    assert.equal(asked[0], `${R}/git/trees/${sha}?recursive=1`);
    assert.ok(
      asked.slice(1).every((path) => /^\/repos\/o\/r\/git\/blobs\/[0-9a-f]{40}$/.test(path)),
      asked.join("\n")
    );
    assert.throws(() => api.blob("main"), /full SHA/);
    assert.throws(() => api.treeAt("../x"), /full SHA/);
  });
});

describe("verifier with the component graph reconstructed (#26)", () => {
  const baseFiles = filesOf(MIXED);
  const base = store.commit(baseFiles);
  const headOf = (changes) => store.commit({ ...baseFiles, ...changes }, base);
  const MIXED_JOBS = (results = {}) =>
    [
      ["Change impact", "success"],
      ["build-image", "skipped"],
      ["plan-infra", "skipped"],
      ["test-go", "skipped"],
      ["test-web", "skipped"],
      ["CI result", "success"],
    ].map(([name, result]) => job(name, results[name] ?? result));
  const scenario = (head, changedFiles, { jobs, routes = {}, workflow = MIXED_WORKFLOW, options } = {}) => {
    const served = store.routes({ [BASE]: base, [HEAD]: head }, [base, head], options);
    return {
      served,
      scenario: {
        files: changedFiles.map((name) => changed(name)),
        jobs,
        routes: {
          [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", MIXED_RAW),
          [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", workflow),
          ...served.routes,
          ...routes,
        },
      },
    };
  };
  // The fixture workflow pins plan to the placeholder commit: the verifier runs that same one.
  const SAME = { repository: "alipajand/ci-kit", commit: "0".repeat(40) };
  const reconstruct = { componentGraph: "reconstruct", implementation: SAME };

  it("plans from the graphs it reads: a run that ran exactly the impact plan passes", async () => {
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    const { scenario: s } = scenario(head, ["web/app/index.js"], { jobs: MIXED_JOBS({ "test-web": "success" }) });
    const { code, text } = await verify(s, reconstruct);
    assert.equal(code, 0, text);
    assert.match(text, /Component graph: \d+ components, 0 unknown, read at b{9} and a{9}/);
    assert.match(text, /Plan \(recomputed\): impact/);
  });

  it("reads no graph when the primary rate limit is below its floor, or unknown: every job is required", async () => {
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    for (const [rate, why] of [
      [
        { limit: 5000, remaining: 999, resource: "core", reset: 1 },
        /999 of the primary rate limit's 5000 requests are left, fewer than 1000/,
      ],
      [{ limit: 15000, remaining: 2999, resource: "core", reset: 1 }, /fewer than 3000/],
      [null, /remaining quota isn't known/],
    ]) {
      const { scenario: s } = scenario(head, ["web/app/index.js"], { jobs: MIXED_JOBS({ "test-web": "success" }) });
      const { code, text, asked } = await verify({ ...s, rate }, reconstruct);
      assert.equal(code, 1, text);
      assert.match(text, /the component graphs weren't read \(/);
      assert.match(text, why);
      assert.match(text, /Plan \(recomputed\): full/);
      assert.ok(!asked.some((path) => path.includes("/git/")), asked.join("\n"));
    }
  });

  it("fails a run that skipped a job only a cross-ecosystem or declared edge selects", async () => {
    const head = headOf({ "libs/common/common.go": "package common\n\nconst X = 2\n" });
    const ran = { "build-image": "success", "test-go": "success", "test-web": "success" };
    const { scenario: s } = scenario(head, ["libs/common/common.go"], { jobs: MIXED_JOBS(ran) });
    const { code, text } = await verify(s, reconstruct);
    assert.equal(code, 1, text);
    assert.match(text, /FAIL plan-infra: skipped \(required\)/);
    const { scenario: all } = scenario(head, ["libs/common/common.go"], {
      jobs: MIXED_JOBS({ ...ran, "plan-infra": "success" }),
    });
    assert.equal((await verify(all, reconstruct)).code, 0);
  });

  it("keeps 1.4.1's full plan by default, without reading a tree (GHSA-65r6-pc6f-g83v)", async () => {
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    const { scenario: s } = scenario(head, ["web/app/index.js"], { jobs: MIXED_JOBS({ "test-web": "success" }) });
    const { code, text, asked } = await verify(s);
    assert.equal(code, 1, text);
    assert.match(text, /components is set and the verifier doesn't read the component graphs: every job is required/);
    assert.ok(!asked.some((path) => path.includes("/git/")), asked.join("\n"));
    assert.equal((await verify(s, { componentGraph: "partial" })).code, 1);
    assert.match((await verify(s, { componentGraph: "partial" })).text, /componentGraph must be full or reconstruct/);
  });

  it("requires every job for a pull request that declares a component to place its own files", async () => {
    const head = headOf({
      "services/billing/go.mod": "module example.com/mixed/billing\n",
      "services/billing/main.go": "package main\n",
    });
    const { scenario: s } = scenario(head, ["services/billing/go.mod", "services/billing/main.go"], {
      jobs: MIXED_JOBS({ "test-go": "success" }),
    });
    const { code, text } = await verify(s, reconstruct);
    assert.equal(code, 1, text);
    assert.match(text, /Plan \(recomputed\): full/);
  });

  it("checks every matrix leg of a job the component graph selects", async () => {
    const workflow = MIXED_WORKFLOW.replace(
      "  test-web:\n    needs: changes\n",
      "  test-web:\n    needs: changes\n    strategy:\n      matrix:\n        node: [22, 24]\n"
    );
    assert.notEqual(workflow, MIXED_WORKFLOW);
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    const legs = (...names) =>
      MIXED_JOBS().flatMap((entry) =>
        entry.name === "test-web" ? names.map((leg) => job(`test-web (${leg})`, "success")) : [entry]
      );
    const one = scenario(head, ["web/app/index.js"], { workflow, jobs: legs("22") }).scenario;
    const { code, text } = await verify(one, reconstruct);
    assert.equal(code, 1, text);
    assert.match(text, /the run has 1 of job "test-web"'s 2 matrix legs/);
    const both = scenario(head, ["web/app/index.js"], { workflow, jobs: legs("22", "24") }).scenario;
    const passed = await verify(both, reconstruct);
    assert.equal(passed.code, 0, passed.text);
  });

  it("never passes an impact run when any one read of the graphs fails", async () => {
    // Incomplete reconstruction can't produce a wrong success: fail each request in turn; the
    // plan is then full, and a run that skipped jobs fails.
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    const jobs = MIXED_JOBS({ "test-web": "success" });
    const probe = scenario(head, ["web/app/index.js"], { jobs });
    await verify(probe.scenario, reconstruct);
    const total = probe.served.count.tree + probe.served.count.treeAt + probe.served.count.blob;
    assert.ok(total >= 5, String(total));
    for (let failAt = 1; failAt <= total; failAt++) {
      let seen = 0;
      const broken = scenario(head, ["web/app/index.js"], {
        jobs,
        options: {
          edit: (kind, sha, answer) => {
            if (++seen === failAt) {
              // An error a read isn't retried for (a 502 is: see "retries a transient failure once").
              throw Object.assign(new Error("HTTP 500"), { status: 500 });
            }
            return answer;
          },
        },
      });
      const { code, text } = await verify(broken.scenario, reconstruct);
      assert.equal(code, 1, `request ${failAt}: ${text}`);
      assert.match(text, /the component graphs couldn't be read completely \(HTTP 500\): every job is required/);
    }
  });

  it("requires every job when a graph read meets a rate limit, primary or secondary", async () => {
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    for (const status of [403, 429]) {
      let seen = 0;
      const limited = scenario(head, ["web/app/index.js"], {
        jobs: MIXED_JOBS({ "test-web": "success" }),
        options: {
          edit: (kind, sha, answer) => {
            if (++seen === 2) {
              throw Object.assign(new Error(`HTTP ${status}`), { status });
            }
            return answer;
          },
        },
      });
      const { code, text } = await verify(limited.scenario, reconstruct);
      assert.equal(code, 1, text);
      assert.match(text, new RegExp(`couldn't be read completely \\(HTTP ${status}\\): every job is required`));
    }
  });

  it("requires every job at a limit, and for a truncated tree below a truncated listing", async () => {
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    const jobs = MIXED_JOBS({ "test-web": "success" });
    const limited = await verify(scenario(head, ["web/app/index.js"], { jobs }).scenario, {
      ...reconstruct,
      graphLimits: { ...GRAPH_LIMITS, requests: 3 },
    });
    assert.equal(limited.code, 1);
    assert.match(limited.text, /more than 3 API requests\): every job is required/);
    const truncated = scenario(head, ["web/app/index.js"], {
      jobs,
      options: {
        truncate: true,
        edit: (kind, sha, answer) => (kind === "treeAt" ? { ...answer, truncated: true } : answer),
      },
    });
    const { code, text } = await verify(truncated.scenario, reconstruct);
    assert.equal(code, 1);
    assert.match(text, /complete tree\): every job is required/);
  });

  it("reads nothing when another input already requires every job", async () => {
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    const labelled = scenario(head, ["web/app/index.js"], { jobs: MIXED_JOBS({ "test-web": "success" }) });
    labelled.scenario.routes[`${R}/contents/.github/ci-kit.json`] = file(
      ".github/ci-kit.json",
      JSON.stringify({ ...JSON.parse(MIXED_RAW), fullLabels: ["ci:full"] })
    );
    labelled.scenario.pull = { ...PULL, labels: [{ name: "ci:full" }] };
    labelled.scenario.run = RUN;
    const { code, asked } = await verify(labelled.scenario, reconstruct);
    assert.equal(code, 1);
    assert.ok(!asked.some((path) => path.includes("/git/")), asked.join("\n"));
  });

  it("reads nothing for a plan made before selection: a pull request into a full branch", async () => {
    const head = headOf({ "web/app/index.js": "export const x = 2;\n" });
    const full = scenario(head, ["web/app/index.js"], { jobs: MIXED_JOBS({ "test-web": "success" }) });
    full.scenario.routes[`${R}/contents/.github/ci-kit.json`] = file(
      ".github/ci-kit.json",
      JSON.stringify({ ...JSON.parse(MIXED_RAW), fullBranches: ["main", "develop"] })
    );
    const { code, text, asked } = await verify(full.scenario, reconstruct);
    assert.equal(code, 1);
    assert.match(text, /Plan \(recomputed\): full \(pull request into develop\)/);
    assert.ok(!asked.some((path) => path.includes("/git/")), asked.join("\n"));
    // A scoped branch still reads the graphs.
    const scoped = scenario(head, ["web/app/index.js"], { jobs: MIXED_JOBS({ "test-web": "success" }) });
    const again = await verify(scoped.scenario, reconstruct);
    assert.equal(again.code, 0, again.text);
    assert.ok(again.asked.some((path) => path.includes("/git/")));
  });
});

describe("verifier with the component graph reconstructed: version skew (#26)", () => {
  const baseFiles = filesOf(MIXED);
  const base = store.commit(baseFiles);
  const head = store.commit({ ...baseFiles, "web/app/index.js": "export const x = 2;\n" }, base);
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const PIN = "alipajand/ci-kit/plan@0000000000000000000000000000000000000000";
  const pinned = (uses) => MIXED_WORKFLOW.replace(PIN, uses);
  const IMPACT = [
    ["Change impact", "success"],
    ["build-image", "skipped"],
    ["plan-infra", "skipped"],
    ["test-go", "skipped"],
    ["test-web", "success"],
    ["CI result", "success"],
  ].map(([name, result]) => job(name, result));
  const EVERY = IMPACT.map((entry) => ({ ...entry, conclusion: "success" }));
  const scenario = ({ workflow = pinned(`${PIN.split("@")[0]}@${A}`), headWorkflow, jobs = IMPACT } = {}) => {
    const served = store.routes({ [BASE]: base, [HEAD]: head }, [base, head]);
    return {
      files: [changed("web/app/index.js")],
      jobs,
      routes: {
        [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", MIXED_RAW),
        [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", workflow),
        ...served.routes,
      },
      headRoutes: headWorkflow === undefined ? {} : { [`${R}/contents/.github/workflows/ci.yml`]: headWorkflow },
    };
  };
  const at = (commit, repository = "alipajand/ci-kit") => ({
    componentGraph: "reconstruct",
    implementation: { repository, commit },
  });
  const readsNoGraph = (asked) => assert.ok(!asked.some((path) => path.includes("/git/")), asked.join("\n"));

  it("reads the graphs and plans impact only when the planner is pinned to the verifier's own commit", async () => {
    const same = await verify(scenario(), at(A));
    assert.equal(same.code, 0, same.text);
    assert.match(same.text, /Component graph: \d+ components/);
    assert.match(same.text, /Plan \(recomputed\): impact/);
  });

  for (const [name, workflow, implementation, why] of [
    [
      "a different release: the planner upgraded",
      pinned(`alipajand/ci-kit/plan@${B} # v1.8.0`),
      at(A),
      /planner runs ci-kit at b{40}, the verifier at a{40}/,
    ],
    [
      "a different release: the planner rolled back",
      pinned(`alipajand/ci-kit/plan@${A} # v1.6.0`),
      at(B),
      /planner runs ci-kit at a{40}, the verifier at b{40}/,
    ],
    [
      "two commits reporting the same version",
      pinned(`alipajand/ci-kit/plan@${B} # v1.7.0`),
      at(A),
      /planner runs ci-kit at b{40}/,
    ],
    [
      "a fork's commit",
      pinned(`someone/ci-kit/plan@${A}`),
      at(A),
      /from .someone\/ci-kit., the verifier from .alipajand\/ci-kit./,
    ],
    ["a tag", pinned("alipajand/ci-kit/plan@v1.7.0"), at(A), /only a full commit SHA names one implementation/],
    ["a branch", pinned("alipajand/ci-kit/plan@main"), at(A), /only a full commit SHA names one implementation/],
    ["a local plan action", pinned("./plan"), at(A), /a local action/],
    [
      "a verifier that can't name its own commit",
      pinned(`alipajand/ci-kit/plan@${A}`),
      { componentGraph: "reconstruct", implementation: null },
      /verifier's own implementation isn't pinned/,
    ],
    [
      "a verifier pinned to a tag",
      pinned(`alipajand/ci-kit/plan@${A}`),
      at("v1.7.0"),
      /verifier's own implementation isn't pinned/,
    ],
  ]) {
    it(`requires every job, reading no graph, for ${name}`, async () => {
      const skewed = await verify(scenario({ workflow }), implementation);
      assert.equal(skewed.code, 1, skewed.text);
      assert.match(skewed.text, why);
      assert.match(skewed.text, /can't establish that the run's planner is its own ci-kit/);
      assert.match(skewed.text, /Plan \(recomputed\): full/);
      readsNoGraph(skewed.asked);
      // "Every job" is a requirement, not a failure: a run that ran every job still passes.
      const all = await verify(scenario({ workflow, jobs: EVERY }), implementation);
      assert.equal(all.code, 0, all.text);
    });
  }

  it("requires every job when it can't read the workflow the run executed, or it isn't the base's", async () => {
    const missing = await verify(scenario({ headWorkflow: httpError(404, "Not Found") }), at(A));
    assert.equal(missing.code, 1, missing.text);
    assert.match(missing.text, /couldn't be read at the head/);
    readsNoGraph(missing.asked);
    const failing = await verify(scenario({ headWorkflow: httpError(502, "Bad Gateway") }), at(A));
    assert.equal(failing.code, 1, failing.text);
    assert.match(failing.text, /couldn't be read at the head \(HTTP 502/);
    const other = await verify(
      scenario({ headWorkflow: file(".github/workflows/ci.yml", pinned(`alipajand/ci-kit/plan@${A}`) + "\n") }),
      at(A)
    );
    assert.equal(other.code, 1, other.text);
    assert.match(other.text, /at the head isn't the base's/);
    readsNoGraph(other.asked);
  });

  it("requires every job for a plan job that calls a reusable workflow, and fails its inventory", async () => {
    const workflow = pinned(`alipajand/ci-kit/plan@${A}`).replace(
      /  changes:\n[\s\S]*?\n(?=  build-image:)/,
      `  changes:\n    name: Change impact\n    uses: someone/workflows/.github/workflows/plan.yml@${A}\n\n`
    );
    const { code, text, asked } = await verify(scenario({ workflow, jobs: EVERY }), at(A));
    assert.equal(code, 1, text);
    assert.match(text, /calls a reusable workflow/);
    readsNoGraph(asked);
  });

  it("never reads the plan's own evidence or outputs to establish the planner", async () => {
    // A run whose plan job claims the verifier's commit, by outputs and evidence, changes nothing.
    const claims = IMPACT.map((entry) =>
      entry.name === "Change impact"
        ? {
            ...entry,
            outputs: { evidence: JSON.stringify({ producer: { action: "alipajand/ci-kit", actionRef: A } }) },
          }
        : entry
    );
    const { code, text, asked } = await verify(
      scenario({ workflow: pinned("alipajand/ci-kit/plan@v1.7.0"), jobs: claims }),
      at(A)
    );
    assert.equal(code, 1, text);
    assert.match(text, /only a full commit SHA/);
    readsNoGraph(asked);
  });
});

describe("component graph reconstruction: bounded cost (#26)", () => {
  const files = filesOf(MIXED);
  const base = store.commit(files);
  const head = store.commit({ ...files, "web/app/index.js": "export const y = 1;\n" }, base);
  const selection = MIXED_CONFIG.components;
  const REPO = "o/r";
  /** An API that records every object it was asked for, by kind and SHA. */
  const recorded = (options = {}) => {
    const keys = [];
    const api = store.api({
      ...options,
      edit: (kind, sha, answer) => {
        keys.push(`${kind}:${sha}`);
        return options.edit ? options.edit(kind, sha, answer) : answer;
      },
    });
    return { api, keys };
  };

  for (const truncate of [false, true]) {
    it(`fetches an object the base and the head share once, to the same graph${truncate ? " (tree by tree)" : ""}`, async () => {
      const plain = recorded({ truncate });
      const without = await componentGraphs(plain.api, { baseSha: base, headSha: head, selection });
      const cached = recorded({ truncate });
      const withCache = await componentGraphs(cached.api, {
        baseSha: base,
        headSha: head,
        selection,
        repository: REPO,
      });
      assert.deepEqual(withCache.graph, without.graph);
      assert.equal(JSON.stringify(withCache.graph), JSON.stringify(plannerGraph(base, head, selection)));
      assert.equal(new Set(cached.keys).size, cached.keys.length, "no object is fetched twice");
      assert.ok(
        withCache.stats.requests < without.stats.requests,
        `${withCache.stats.requests} < ${without.stats.requests}`
      );
      assert.equal(withCache.stats.requests + withCache.stats.cached, without.stats.requests);
      assert.equal(withCache.stats.requests, cached.keys.length);
    });
  }

  it("keys answers by repository and object, and refuses anything else", async () => {
    const cache = objectCache({ repository: REPO });
    const sha = "1".repeat(40);
    let fetched = 0;
    const fetch = async () => (fetched++, { sha, tree: [], truncated: false });
    await cache.read(REPO, "treeAt", sha, fetch);
    await cache.read(REPO, "treeAt", sha, fetch);
    assert.equal(fetched, 1);
    await cache.read(REPO, "tree", sha, fetch);
    assert.equal(fetched, 2, "a recursive listing and a single tree are different answers");
    await assert.rejects(cache.read("o/other", "treeAt", sha, fetch), /another repository/);
    await assert.rejects(cache.read(REPO, "contents", sha, fetch), /unexpected object/);
    await assert.rejects(cache.read(REPO, "blob", "main", fetch), /unexpected object/);
    assert.throws(() => objectCache({}), /needs the repository/);
    assert.throws(() => objectCache({ repository: "../x" }), /needs the repository/);
    // A kept answer is a copy: a caller that changes what it got can't change what the next one gets.
    const first = await cache.read(REPO, "treeAt", sha, fetch);
    first.tree.push({ path: "planted" });
    assert.deepEqual((await cache.read(REPO, "treeAt", sha, fetch)).tree, []);
    // Charged what it holds: each answer's JSON text, measured.
    const bytes = 2 * Buffer.byteLength(JSON.stringify({ sha, tree: [], truncated: false }));
    assert.deepEqual(cache.stats, { hits: 3, misses: 2, kept: 2, refused: 0, bytes });
  });

  it("keeps no error, timeout or rate-limit answer: the next read asks again", async () => {
    const cache = objectCache({ repository: REPO });
    const sha = "2".repeat(40);
    for (const status of [403, 429, 502]) {
      await assert.rejects(
        cache.read(REPO, "blob", sha, async () => {
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        }),
        new RegExp(`HTTP ${status}`)
      );
    }
    let fetched = 0;
    await cache.read(REPO, "blob", sha, async () => (fetched++, { sha, content: "", encoding: "base64", size: 0 }));
    assert.equal(fetched, 1);
    assert.equal(cache.stats.kept, 1);
  });

  it("checks a kept answer at every use: a corrupt blob from the cache fails the read, never passes", async () => {
    // A blob the head's graph needs, kept corrupt before the head is read: the read takes it from
    // the cache, never from the API, and still refuses it by its SHA.
    const probe = recorded();
    await componentsAtCommit(probe.api, head, selection);
    const needed = probe.keys.find((key) => key.startsWith("blob:"));
    assert.ok(needed, probe.keys.join("\n"));
    const blobSha = needed.slice("blob:".length);
    const cache = objectCache({ repository: REPO });
    const real = await store.api().blob(blobSha);
    const corrupt = { ...real, content: Buffer.from("x".repeat(real.size)).toString("base64") };
    await cache.read(REPO, "blob", blobSha, async () => corrupt);
    const asked = recorded();
    await assert.rejects(
      componentsAtCommit(asked.api, head, selection, GRAPH_LIMITS, { cache, repository: REPO }),
      /don't match its SHA/
    );
    assert.ok(!asked.keys.includes(needed), "the corrupt blob was fetched instead of taken from the cache");
    assert.ok(cache.stats.hits >= 1);
  });

  it("stays within its bounds when full: it keeps nothing more and fetches every miss", async () => {
    const full = recorded();
    const read = await componentGraphs(full.api, {
      baseSha: base,
      headSha: head,
      selection,
      repository: REPO,
      cacheLimits: { entries: 1, bytes: CACHE_LIMITS.bytes },
    });
    assert.equal(JSON.stringify(read.graph), JSON.stringify(plannerGraph(base, head, selection)));
    assert.ok(read.stats.cached <= 1);
    const tiny = await componentGraphs(recorded().api, {
      baseSha: base,
      headSha: head,
      selection,
      repository: REPO,
      cacheLimits: { entries: CACHE_LIMITS.entries, bytes: 0 },
    });
    assert.equal(tiny.stats.cached, 0);
    assert.deepEqual(tiny.graph, read.graph);
  });

  it("counts only requests that reach the API against the budget", async () => {
    // The head's requests once the base filled the cache: a budget of exactly that passes with the
    // cache and fails without it.
    const read = async (limits, cache) => {
      const api = recorded().api;
      const options = cache ? { cache, repository: REPO } : {};
      if (cache) {
        await componentsAtCommit(api, base, selection, GRAPH_LIMITS, options);
      }
      return componentsAtCommit(api, head, selection, limits, options);
    };
    const probe = await read(GRAPH_LIMITS, objectCache({ repository: REPO }));
    assert.ok(probe.stats.cached > 0);
    const limits = { ...GRAPH_LIMITS, requests: probe.stats.requests };
    const within = await read(limits, objectCache({ repository: REPO }));
    assert.equal(within.stats.requests, probe.stats.requests);
    await assert.rejects(read(limits, null), new RegExp(`more than ${probe.stats.requests} API requests`));
  });

  it("fails the read when it outlasts its time, a request that never answers included", async () => {
    const never = {
      tree: () => new Promise(() => {}),
      treeAt: () => new Promise(() => {}),
      blob: () => new Promise(() => {}),
    };
    const started = Date.now();
    await assert.rejects(
      componentsAtCommit(never, base, selection, { ...GRAPH_LIMITS, ms: 30 }),
      /took more than 30 ms/
    );
    assert.ok(Date.now() - started < 5000);
    const slow = store.api();
    const late = {
      tree: slow.tree,
      treeAt: slow.treeAt,
      blob: (sha) => new Promise((resolve) => setTimeout(() => resolve(slow.blob(sha)), 40)),
    };
    await assert.rejects(
      componentsAtCommit(late, base, selection, { ...GRAPH_LIMITS, ms: 20 }),
      /took more than 20 ms/
    );
  });

  it("fails the read on a primary or secondary rate limit, and on an abuse answer with retry-after", async () => {
    for (const [status, message] of [
      [403, "API rate limit exceeded"],
      [403, "You have exceeded a secondary rate limit"],
      [429, "Too Many Requests"],
    ]) {
      let seen = 0;
      const api = store.api({
        edit: (kind, sha, answer) => {
          if (++seen === 3) {
            throw Object.assign(new Error(`HTTP ${status}`), { status, githubMessage: message });
          }
          return answer;
        },
      });
      await assert.rejects(
        componentGraphs(api, { baseSha: base, headSha: head, selection, repository: REPO }),
        new RegExp(`HTTP ${status}`)
      );
    }
  });
});

describe("component graph reconstruction: shared budget, deadline and retry (#26)", () => {
  const files = filesOf(MIXED);
  const base = store.commit(files);
  const head = store.commit({ ...files, "web/app/index.js": "export const z = 1;\n" }, base);
  const selection = MIXED_CONFIG.components;
  const REPO = "o/r";
  // verifierApi over the store's objects; `fail(path, attempt)` may throw for a request.
  const served = (fail = () => {}) => {
    const { routes } = store.routes({}, [base, head]);
    const tries = new Map();
    const signals = [];
    const budget = requestBudget();
    const api = verifierApi({
      repository: REPO,
      token: "t",
      budget,
      retry: { delayMs: 0 },
      get: async (path, _token, options = {}) => {
        signals.push(options.signal);
        const attempt = (tries.get(path) ?? 0) + 1;
        tries.set(path, attempt);
        fail(path, attempt);
        return routes[path.split("?")[0]](path);
      },
    });
    return { api, budget, tries, signals };
  };

  it("has the provisional limits the acceptance decision set", () => {
    assert.equal(GRAPH_LIMITS.requests, 400);
    assert.equal(GRAPH_LIMITS.ms, 120_000);
    assert.equal(CACHE_LIMITS.bytes, 64 * 1024 * 1024);
    assert.equal(CACHE_LIMITS.entries, 20_000);
    assert.equal(VERIFIER_LIMITS.requests, 500);
    assert.equal(VERIFIER_LIMITS.reserve, 100);
    assert.equal(VERIFIER_LIMITS.quotaFloor, 1000);
    assert.equal(VERIFIER_LIMITS.quotaShare, 0.2);
    assert.equal(VERIFIER_LIMITS.attempts, 2);
  });

  it("shares one request budget between the base and the head", async () => {
    const probe = await componentGraphs(served().api, { baseSha: base, headSha: head, selection, repository: REPO });
    const baseOnly = await componentsAtCommit(served().api, base, selection, GRAPH_LIMITS, {});
    assert.ok(probe.stats.requests > baseOnly.stats.requests, JSON.stringify(probe.stats));
    // Enough for either commit alone, not for both.
    const requests = probe.stats.requests - 1;
    assert.ok(requests >= baseOnly.stats.requests);
    await assert.rejects(
      componentGraphs(served().api, { baseSha: base, headSha: head, selection, repository: REPO, requests }),
      new RegExp(`more than ${requests} API requests`)
    );
    // Never more than the graph limit, whatever is offered.
    const capped = graphSession({ requests: 10_000 });
    try {
      assert.equal(capped.requests, GRAPH_LIMITS.requests);
    } finally {
      capped.close();
    }
  });

  it("retries a transient failure once, counting the retry against both budgets", async () => {
    let failed = "";
    const once = served((path, attempt) => {
      if (!failed && path.includes("/git/blobs/") && attempt === 1) {
        failed = path;
        throw Object.assign(new TypeError("fetch failed"), { network: true });
      }
    });
    const read = await componentGraphs(once.api, { baseSha: base, headSha: head, selection, repository: REPO });
    assert.equal(read.stats.retries, 1);
    assert.equal(once.tries.get(failed), 2);
    const sent = [...once.tries.values()].reduce((sum, n) => sum + n, 0);
    assert.equal(read.stats.requests, sent);
    assert.equal(once.budget.spent, sent);
    // A second failure of the same read isn't retried again: the read fails, and every job is required.
    const twice = served((path) => {
      if (path.includes("/git/blobs/")) {
        throw Object.assign(new Error("HTTP 503"), { status: 503 });
      }
    });
    await assert.rejects(
      componentGraphs(twice.api, { baseSha: base, headSha: head, selection, repository: REPO }),
      /HTTP 503/
    );
    assert.equal(Math.max(...twice.tries.values()), 2);
  });

  it("doesn't retry a rate limit, an authorization failure, a malformed answer or an integrity mismatch", async () => {
    for (const [error, pattern] of [
      [Object.assign(new Error("HTTP 403"), { status: 403 }), /HTTP 403/],
      [Object.assign(new Error("HTTP 429"), { status: 429 }), /HTTP 429/],
      [Object.assign(new Error("HTTP 401"), { status: 401 }), /HTTP 401/],
      [Object.assign(new Error("HTTP 500"), { status: 500 }), /HTTP 500/],
      [new SyntaxError("Unexpected token"), /Unexpected token/],
    ]) {
      const one = served((path) => {
        if (path.includes("/git/blobs/")) {
          throw error;
        }
      });
      await assert.rejects(
        componentGraphs(one.api, { baseSha: base, headSha: head, selection, repository: REPO }),
        pattern
      );
      assert.equal(Math.max(...one.tries.values()), 1, String(error));
    }
    // An answer whose bytes don't match its SHA isn't asked for again.
    const { routes } = store.routes({}, [base, head]);
    const tries = new Map();
    const api = verifierApi({
      repository: REPO,
      token: "t",
      retry: { delayMs: 0 },
      get: async (path) => {
        tries.set(path, (tries.get(path) ?? 0) + 1);
        const answer = await routes[path.split("?")[0]](path);
        return path.includes("/git/blobs/") && answer.size > 0
          ? { ...answer, content: Buffer.from("x".repeat(answer.size)).toString("base64") }
          : answer;
      },
    });
    await assert.rejects(componentsAtCommit(api, head, selection), /don't match its SHA/);
    assert.equal(Math.max(...tries.values()), 1);
  });

  it("cancels the outstanding request at the deadline, and a retry's pause with it", async () => {
    let signal = null;
    const hanging = {
      tree: (sha, options) =>
        new Promise((_, reject) => {
          signal = options.signal;
          options.signal.addEventListener("abort", () => reject(options.signal.reason));
        }),
      treeAt: () => new Promise(() => {}),
      blob: () => new Promise(() => {}),
    };
    await assert.rejects(
      componentsAtCommit(hanging, head, selection, { ...GRAPH_LIMITS, ms: 30 }),
      /took more than 30 ms/
    );
    assert.ok(signal?.aborted, "the request in flight was cancelled");
    // A transient failure whose retry would outlast the deadline: the pause is cancelled too.
    const pausing = verifierApi({
      repository: REPO,
      token: "t",
      retry: { delayMs: 60_000, maxDelayMs: 60_000 },
      get: () => Promise.reject(Object.assign(new TypeError("fetch failed"), { network: true })),
    });
    const started = performance.now();
    await assert.rejects(
      componentsAtCommit(pausing, head, selection, { ...GRAPH_LIMITS, ms: 40 }),
      /took more than 40 ms/
    );
    assert.ok(performance.now() - started < 5000);
  });

  it("checks the deadline on a monotonic clock, again once an answer arrives", async () => {
    // The clock passes the deadline while the last request is answered: the answer arrives, and
    // the read still fails.
    let clock = 0;
    const objects = store.api();
    const ticking = {
      tree: async (sha) => ((clock += 10), objects.tree(sha)),
      treeAt: async (sha) => ((clock += 10), objects.treeAt(sha)),
      blob: async (sha) => ((clock += 10), objects.blob(sha)),
    };
    const probe = await componentsAtCommit(store.api(), head, selection);
    const ms = probe.stats.requests * 10 - 5;
    const session = graphSession({ limits: { ...GRAPH_LIMITS, ms }, now: () => clock });
    try {
      await assert.rejects(
        componentsAtCommit(ticking, head, selection, GRAPH_LIMITS, { session }),
        new RegExp(`took more than ${ms} ms`)
      );
      // Every request was answered: the deadline was found once the last answer arrived.
      assert.equal(session.stats.requests, probe.stats.requests);
    } finally {
      session.close();
    }
  });

  it("checks the deadline after the last local pass, and after merging the graphs", async () => {
    // A clock that stands still until the last API answer has arrived and passed its own check,
    // then jumps past the deadline at the `after`-th reading: the time spent in local work.
    const probe = await componentGraphs(store.api(), { baseSha: base, headSha: head, selection });
    const timed = (total, after) => {
      const objects = store.api();
      let answered = 0;
      let readings = 0;
      const count = (read) => async (sha) => {
        const answer = await read(sha);
        answered += 1;
        return answer;
      };
      return {
        api: { tree: count(objects.tree), treeAt: count(objects.treeAt), blob: count(objects.blob) },
        now: () => (answered >= total && ++readings >= after ? 1e12 : 0),
      };
    };
    const limits = { ...GRAPH_LIMITS, ms: 600_000 };
    // One commit: after the last answer's check, the next reading is the check after the pass.
    const alone = await componentsAtCommit(store.api(), head, selection);
    const one = timed(alone.stats.requests, 2);
    const session = graphSession({ limits, now: one.now });
    try {
      await assert.rejects(
        componentsAtCommit(one.api, head, selection, limits, { session }),
        /took more than 600000 ms/
      );
    } finally {
      session.close();
    }
    // Both commits: after the last answer's check, the head's own check and its elapsed time, the
    // next reading is the check after the merge.
    const both = timed(probe.stats.requests, 4);
    await assert.rejects(
      componentGraphs(both.api, { baseSha: base, headSha: head, selection, limits, now: both.now }),
      /took more than 600000 ms/
    );
  });

  it("keeps the mandatory checks' reserve out of what only narrows the plan", async () => {
    const budget = requestBudget({ requests: 10, reserve: 4 });
    await budget.optional(async () => {
      for (let i = 0; i < 6; i++) {
        budget.take();
      }
      assert.throws(() => budget.take(), /keeps its last 4 of 10 API requests/);
    });
    assert.equal(budget.optionalLeft, 0);
    for (let i = 0; i < 4; i++) {
      budget.take();
    }
    assert.throws(() => budget.take(), /more than 10 API requests/);
    assert.throws(() => requestBudget({ requests: -1 }), /whole numbers/);
  });

  it("starts only with the core quota at the floor: 1000 or 20% of the limit, the larger", () => {
    assert.equal(quotaShortfall({ limit: 5000, remaining: 1000, resource: "core" }), "");
    assert.match(quotaShortfall({ limit: 5000, remaining: 999, resource: "core" }), /fewer than 1000/);
    assert.equal(quotaShortfall({ limit: 15000, remaining: 3000, resource: "core" }), "");
    assert.match(quotaShortfall({ limit: 15000, remaining: 2999, resource: "core" }), /fewer than 3000/);
    assert.match(quotaShortfall(null), /isn't known/);
    assert.match(quotaShortfall({ limit: 5000, remaining: null, resource: "core" }), /isn't known/);
    assert.match(quotaShortfall({ limit: 5000, remaining: 4000, resource: "search" }), /isn't the core API's/);
  });
});

describe("planBeforeSelection", () => {
  const input = { event: "pull_request", baseRef: "develop", changedFiles: ["web/app/index.js"], labels: [] };
  const config = parseConfig(JSON.stringify({ ...JSON.parse(MIXED_RAW), markdownOnly: true }));
  it("answers the plans planJobs makes before it reads the graph, and null otherwise", () => {
    assert.equal(planBeforeSelection(config, input), null);
    for (const change of [
      { baseRef: "main" },
      { draft: true },
      { conflict: true },
      { untrusted: "no config" },
      { changedFiles: null },
      { changedFiles: ["README.md"] },
      { event: "push" },
    ]) {
      const early = planBeforeSelection(config, { ...input, ...change });
      assert.ok(early, JSON.stringify(change));
      assert.deepEqual(planJobs(config, { ...input, ...change, workspaces: [] }), early);
    }
  });
});

describe("component graph reconstruction keeps the policy inputs' contract", () => {
  it("has no production activation: the verify action, the CLI and the published contracts can't turn it on", () => {
    // Turning it on is a later decision (#26). Until then only a test passes `componentGraph`.
    const root = join(import.meta.dirname, "..");
    const actions = JSON.parse(readFileSync(join(root, "schema/ci-kit.actions.v2.json"), "utf8"));
    for (const path of ["verify/action.yml", "verify/index.mjs", "src/action.mjs", "bin/ci-kit.mjs"]) {
      assert.doesNotMatch(
        readFileSync(join(root, path), "utf8"),
        /componentGraph|component-graph|graphLimits|reconstruct/i,
        path
      );
    }
    assert.doesNotMatch(JSON.stringify(actions), /componentGraph|component-graph|reconstruct/i);
    assert.doesNotMatch(JSON.stringify(parseConfig(MIXED_RAW)), /componentGraph|reconstruct/i);
  });

  it("settles components and crossEcosystemEdges only for the reconstruction that reads them", () => {
    const config = parseConfig(MIXED_RAW);
    assert.match(unreconstructedInput(config), /doesn't reconstruct "components" yet/);
    assert.equal(unreconstructedInput(config, POLICY_INPUTS, { reconstructs: ["component-graph"] }), "");
    assert.match(
      unreconstructedInput(config, POLICY_INPUTS, { reconstructs: ["something-else"] }),
      /doesn't reconstruct "components" yet/
    );
    // Both keys stay `full` until the reconstruction is on by default.
    for (const key of ["components", "crossEcosystemEdges"]) {
      assert.equal(POLICY_INPUTS[key].handling, "full");
      assert.equal(POLICY_INPUTS[key].reconstructedBy, "component-graph");
    }
    // An unknown key still requires every job, whatever is reconstructed.
    assert.match(
      unreconstructedInput({ ...config, later: 1 }, POLICY_INPUTS, { reconstructs: ["component-graph"] }),
      /doesn't know the config key "later"/
    );
  });

  it("plans every published 1.x config the same with the reconstruction on, once migrated (#44)", () => {
    const compat = join(import.meta.dirname, "fixtures/compat");
    for (const name of [
      "v1.0.0-full",
      "v1.0.0-markdown-on",
      "v1.0.0-minimal",
      "v1.3.0-exact-plan",
      "v1.3.2-full-labels",
    ]) {
      const fixture = JSON.parse(readFileSync(join(compat, `${name}.json`), "utf8"));
      const config = parseConfig(JSON.stringify(withVersion(fixture.config ?? fixture)));
      assert.equal(
        unreconstructedInput(config, POLICY_INPUTS, { reconstructs: ["component-graph"] }),
        unreconstructedInput(config),
        name
      );
    }
  });
});

// The acceptance evidence docs/VERIFIER.md ("Component-graph reconstruction: acceptance") cites,
// beyond the parity, tamper and limit tests above. None of it turns the reconstruction on.
describe("component graph reconstruction: acceptance (#26)", () => {
  const RUNS = {
    numRuns: 8,
    ...(/^-?[0-9]{1,10}$/.test(process.env.FC_SEED ?? "") ? { seed: Number(process.env.FC_SEED) } : {}),
  };

  it("reads a SHA-256 repository as the planner does", async () => {
    const sha256 = gitStore({ objectFormat: "sha256" });
    try {
      // The mixed fixture holds every adapter's ecosystem; the SHA-1 parity tests above read each one.
      for (const id of ["mixed"]) {
        const dir = join(ECOSYSTEMS, id);
        const selection = loadConfig(dir).components;
        const sha = sha256.commit(filesOf(dir));
        assert.match(sha, /^[0-9a-f]{64}$/);
        const planner = readComponents(commitReader(sha256.root, sha), selection);
        assert.deepEqual(await graphOf(sha256.api(), sha, selection), planner, id);
        assert.deepEqual(await graphOf(sha256.api({ truncate: true }), sha, selection), planner, `${id}, truncated`);
        // The object format changes no component, edge or unknown.
        assert.deepEqual(planner, readComponents(commitReader(store.root, store.commit(filesOf(dir))), selection), id);
      }
    } finally {
      sha256.cleanup();
    }
  });

  it("reads the same commits to the same graph every time, with the same requests", async () => {
    const files = filesOf(MIXED);
    const base = store.commit(files);
    const head = store.commit({ ...files, "web/app/index.js": "export const y = 1;\n" }, base);
    const selection = MIXED_CONFIG.components;
    const reads = [];
    for (const options of [{}, {}, { truncate: true }, { truncate: true }]) {
      const api = store.api(options);
      // Time isn't determined; everything else is.
      const { graph, stats } = await componentGraphs(api, { baseSha: base, headSha: head, selection });
      const { ms, ...counts } = stats;
      assert.ok(Number.isSafeInteger(ms) && ms >= 0);
      reads.push({ graph, stats: counts, count: { ...api.count }, truncate: Boolean(options.truncate) });
    }
    assert.deepEqual(reads[0], reads[1]);
    assert.deepEqual(reads[2], reads[3]);
    assert.deepEqual(reads[0].graph, reads[2].graph, "a truncated listing reads the same graph");
    assert.equal(JSON.stringify(reads[0].graph), JSON.stringify(plannerGraph(base, head, selection)));
  });

  it("plans what the planner plans for generated heads: edited, broken, moved and deleted manifests", async () => {
    const baseFiles = filesOf(MIXED);
    const base = store.commit(baseFiles);
    const selection = MIXED_CONFIG.components;
    const paths = Object.keys(baseFiles).sort();
    const edit = fc.constantFrom("delete", "break", "touch", "move", "empty");
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.tuple(fc.constantFrom(...paths), edit), { minLength: 1, maxLength: 4, selector: ([p]) => p }),
        fc.subarray(paths, { minLength: 0, maxLength: 3 }),
        async (edits, alsoChanged) => {
          const files = { ...baseFiles };
          for (const [path, kind] of edits) {
            if (kind === "delete") delete files[path];
            if (kind === "break") files[path] = "{ [ not: a manifest\n\u0000";
            if (kind === "touch") files[path] = `${files[path]}\n`;
            if (kind === "empty") files[path] = "";
            if (kind === "move") {
              files[`moved/${path}`] = files[path];
              delete files[path];
            }
          }
          const head = store.commit(files, base);
          const expected = plannerGraph(base, head, selection);
          const { graph } = await componentGraphs(store.api({ truncate: edits.length % 2 === 0 }), {
            baseSha: base,
            headSha: head,
            selection,
          });
          assert.deepEqual(graph, expected);
          const changedFiles = [
            ...new Set([
              ...edits.flatMap(([path, kind]) => (kind === "move" ? [path, `moved/${path}`] : [path])),
              ...alsoChanged,
            ]),
          ];
          assert.deepEqual(planWith(MIXED_CONFIG, graph, changedFiles), planWith(MIXED_CONFIG, expected, changedFiles));
        }
      ),
      RUNS
    );
  });
});
