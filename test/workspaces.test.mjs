import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { listTreeDirs, readBlobAtCommit } from "../src/github.mjs";
import { mergeWorkspaces, ownersOf, readWorkspacesAtCommit, scanWorkspaces } from "../src/workspaces.mjs";
import { pullRequestCheckout } from "./cli.mjs";
import { CONFIG, WORKSPACES } from "./helpers.mjs";

describe("workspaces", () => {
  it("reads the same graph from a commit as from its checkout", () => {
    const { root, base } = pullRequestCheckout({ "docs/note.md": "x\n" });
    assert.deepEqual(readWorkspacesAtCommit(root, base, CONFIG.workspaces), WORKSPACES);
    assert.deepEqual(readWorkspacesAtCommit(root, base, ["nowhere/*", "apps/api"]), [
      { name: "api", dir: "apps/api", deps: [] },
    ]);
  });

  it("lists directories and reads files at a commit, and refuses one the clone doesn't hold", () => {
    const { root, base } = pullRequestCheckout({ "docs/note.md": "x\n" });
    assert.deepEqual(listTreeDirs(root, base, "apps"), ["api", "web", "worker"]);
    assert.ok(listTreeDirs(root, base, "").includes("packages"));
    assert.deepEqual(listTreeDirs(root, base, "missing"), []);
    assert.equal(readBlobAtCommit(root, base, "apps/missing/package.json"), null);
    assert.match(readBlobAtCommit(root, base, "apps/api/package.json"), /"name": ?"api"/);
    assert.throws(() => listTreeDirs(root, "f".repeat(40), "apps"), /isn't in the clone/);
    assert.throws(() => readBlobAtCommit(root, "HEAD", "x"), /isn't a full SHA/);
  });

  it("merges graphs: both names of a directory, the union of the dependencies", () => {
    const base = [
      { name: "api", dir: "apps/api", deps: ["lib"] },
      { name: "lib", dir: "packages/lib", deps: [] },
    ];
    const head = [
      { name: "api-x", dir: "apps/api", deps: [] },
      { name: "lib", dir: "packages/lib", deps: ["util"] },
    ];
    const merged = mergeWorkspaces(base, head);
    assert.deepEqual(
      merged.map((ws) => `${ws.name}@${ws.dir}:${ws.deps.join("+")}:${ws.graphs.join("+")}`),
      ["api@apps/api:lib:0", "lib@packages/lib:util:0+1", "api-x@apps/api::1"]
    );
    assert.deepEqual(
      ownersOf(merged, "apps/api/a.ts").map((ws) => ws.name),
      ["api", "api-x"]
    );
    assert.deepEqual(ownersOf(merged, "apps/apiary/a.ts"), []);
  });

  it("gives a file the longest-matching owner in each graph, so a nested manifest can't take it away", () => {
    const base = [{ name: "api", dir: "apps/api", deps: [] }];
    const head = [
      { name: "api", dir: "apps/api", deps: [] },
      { name: "inner", dir: "apps/api/inner", deps: [] },
    ];
    const owners = (graph, path) => ownersOf(graph, path).map((ws) => ws.name);
    assert.deepEqual(owners(mergeWorkspaces(base, head), "apps/api/inner/a.ts"), ["api", "inner"]);
    assert.deepEqual(owners(mergeWorkspaces(base, head), "apps/api/a.ts"), ["api"]);
    // One graph (a push, or no base graph): the longest match alone, as before.
    assert.deepEqual(owners(head, "apps/api/inner/a.ts"), ["inner"]);
  });

  it("refuses a nested glob, and skips a directory without a manifest", () => {
    const io = { listDirs: () => ["a", "b"], readManifest: (dir) => (dir === "x/a" ? '{"name":"a"}' : null) };
    assert.deepEqual(scanWorkspaces(["x/*"], io), [{ name: "a", dir: "x/a", deps: [] }]);
    assert.throws(() => scanWorkspaces(["x/*/y"], io), /is not supported/);
  });
});
