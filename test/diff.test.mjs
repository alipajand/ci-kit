// `ci-kit diff` (#21, src/diff.mjs): how the head's config plans a change differently from the
// base's. The golden --json document, the text form, the exit codes, and the plans it compares
// against the planner's own. `UPDATE_GOLDEN=1 node --test test/diff.test.mjs` rewrites the golden.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXIT } from "../src/cli.mjs";
import { configChanges, jobChanges, runDiff } from "../src/diff.mjs";
import { FIXTURE } from "./helpers.mjs";
import { runExplain } from "../src/explain.mjs";
import { pullRequestCheckout } from "./cli.mjs";
import { assertContract, assertGolden, capture, cli } from "./cli-helpers.mjs";

const CONFIG = ".github/ci-kit.json";

/** The base's config: the fixture's, with a job for .github so a config change plans impact. */
function baseConfig() {
  const config = JSON.parse(readFileSync(join(FIXTURE, CONFIG), "utf8"));
  config.jobs.ci = { paths: [".github/**"] };
  return config;
}

/** The head's config: one job widened, one narrowed, one dropped, one added, and a full label. */
function headConfig() {
  const config = baseConfig();
  config.jobs.migrations.paths.push("packages/shared/**");
  config.jobs["test-api"] = { workspaces: ["worker"] };
  delete config.jobs.worker;
  config.jobs.docs = { paths: ["docs/**"] };
  config.fullLabels = ["full-ci"];
  return config;
}

const configText = (config) => `${JSON.stringify(config, null, 2)}\n`;

/** A pull request that changes a shared package and the config, from baseConfig to `config`. */
const checkout = (config = headConfig(), options = {}) =>
  pullRequestCheckout(
    { "packages/shared/src/util.ts": "export const changed = 1;\n", [CONFIG]: configText(config) },
    { onBase: { [CONFIG]: configText(baseConfig()) }, ...options }
  );

describe("ci-kit diff", () => {
  it("golden: a config change that widens, drops and adds jobs", async () => {
    const { root, base, head } = checkout();
    const { code, json } = await capture(runDiff, { argv: ["--base", base, "--head", head, "--json"], root });
    assert.equal(code, EXIT.ok);
    assertContract("diff", json);
    assert.equal(json.differs, true);
    assert.deepEqual(
      json.jobs.filter((job) => job.change !== "same").map(({ id, change }) => [id, change]),
      [
        ["test-api", "skipped"],
        ["migrations", "runs"],
        ["docs", "added"],
        ["worker", "removed"],
      ]
    );
    assertGolden("diff", { ...json, base: "<base>", head: "<head>" });
  });

  it("compares the plans the planner makes with each commit's config", async () => {
    const { root, base, head } = checkout();
    const { json } = await capture(runDiff, { argv: ["--base", base, "--head", head, "--json"], root });
    // The head's plan is explain's plan with the head's config in the working tree.
    const explained = await capture(runExplain, { argv: ["--base", base, "--head", head, "--json"], root });
    assert.equal(json.plans.head.mode, explained.json.mode);
    assert.deepEqual(
      Object.entries(json.plans.head.jobs),
      explained.json.jobs.map((job) => [job.id, job.runs])
    );
  });

  it("says nothing differs when the config doesn't change, and follows --branch and --label", async () => {
    const { root, base, head } = checkout(baseConfig());
    const { json } = await capture(runDiff, { argv: ["--base", base, "--head", head, "--json"], root });
    assert.equal(json.differs, false);
    assert.deepEqual(json.changes, []);
    assert.ok(json.jobs.every((job) => job.change === "same"));
    const text = await capture(runDiff, { argv: ["--base", base, "--head", head], root });
    assert.match(text.out, /^config \.github\/ci-kit\.json: valid on the base, valid on the head, 0 change\(s\)$/m);
    assert.match(text.out, /^the head's config plans this change the same$/m);

    // A label only the head's config names makes only its plan full.
    const labelled = checkout();
    const full = await capture(runDiff, {
      argv: ["--base", labelled.base, "--head", labelled.head, "--label", "full-ci", "--json"],
      root: labelled.root,
    });
    assert.equal(full.json.plans.base.mode, "impact");
    assert.equal(full.json.plans.head.mode, "full");
    assert.equal(full.json.plans.head.reason, "label full-ci requests full verification");
    const main = await capture(runDiff, {
      argv: ["--base", labelled.base, "--head", labelled.head, "--branch", "main", "--json"],
      root: labelled.root,
    });
    assert.deepEqual(
      [main.json.branch, main.json.plans.base.mode, main.json.plans.head.mode],
      ["main", "full", "full"]
    );
  });

  it("prints the differences as text, one plain line each", async () => {
    const { root, base, head } = checkout();
    const { code, out, err } = await capture(runDiff, { argv: ["--base", base, "--head", head], root });
    assert.equal(code, EXIT.ok);
    assert.equal(err, "");
    assert.match(out, /^diff: [0-9a-f]{12} → [0-9a-f]{12}, 2 changed file\(s\), into a branch outside fullBranches$/m);
    assert.match(out, /^changed \/jobs\/test-api\/workspaces$/m);
    assert.match(out, /^changed \/jobs\/migrations\/paths$/m);
    assert.match(out, /^added \/jobs\/docs$/m);
    assert.match(out, /^removed \/jobs\/worker$/m);
    assert.match(out, /^base config plans impact: /m);
    assert.match(out, /^job test-api: runs → skipped$/m);
    assert.match(out, /^job migrations: skipped → runs$/m);
    assert.match(out, /^job docs: added, skipped$/m);
    assert.match(out, /^job worker: removed \(ran: no\)$/m);
    assert.match(out, /^the head's config plans this change differently$/m);
  });

  it("plans the adoption pull request as config-source base does: every job runs", async () => {
    const { root, base, head } = checkout(headConfig(), { onBase: {}, notOnBase: [CONFIG] });
    const { code, json } = await capture(runDiff, { argv: ["--base", base, "--head", head, "--json"], root });
    assert.equal(code, EXIT.ok);
    assertContract("diff", json);
    assert.deepEqual(json.configs, { base: { status: "missing" }, head: { status: "valid" } });
    assert.deepEqual(
      json.changes.map(({ pointer, change }) => [pointer, change]),
      [["", "added"]]
    );
    assert.equal(json.plans.base.mode, "full");
    assert.equal(json.plans.base.reason, `no trusted config: ${CONFIG} isn't on the base yet`);
    assert.ok(Object.values(json.plans.base.jobs).every(Boolean));
    assert.ok(json.jobs.every((job) => job.change === "same" || job.change === "skipped"));
  });

  it("reads a null kept in both legacy configs as unchanged, not as a key the head added", async () => {
    // The validator keeps a legacy "$schema": null; before fac094b diff listed it as added.
    const withNull = (config) => ({ $schema: null, ...config });
    const { root, base, head } = checkout(withNull(headConfig()), {
      onBase: { [CONFIG]: configText(withNull(baseConfig())) },
    });
    const { code, json } = await capture(runDiff, { argv: ["--base", base, "--head", head, "--json"], root });
    assert.equal(code, EXIT.ok);
    assertContract("diff", json);
    assert.ok(!json.changes.some((change) => change.pointer === "/$schema"), JSON.stringify(json.changes));
    const plain = checkout(headConfig());
    const expected = await capture(runDiff, {
      argv: ["--base", plain.base, "--head", plain.head, "--json"],
      root: plain.root,
    });
    assert.deepEqual(json.changes, expected.json.changes);
  });

  it("exits 0, 2 (usage), 3 (config) or 4 (git can't resolve, compare or read)", () => {
    const { root, base, head } = checkout();
    assert.equal(cli(["diff", "--root", root, "--base", base, "--head", head]).status, EXIT.ok);
    assert.equal(cli(["diff", "--root", root]).status, EXIT.usage);
    assert.equal(cli(["diff", "--root", root, "--base", "-x"]).status, EXIT.usage);
    assert.equal(cli(["diff", "--root", root, "--base", base, "--base", base]).status, EXIT.usage);
    assert.equal(cli(["diff", "--root", root, "--base", base, "--branch", "a b"]).status, EXIT.usage);
    assert.equal(cli(["diff", "--root", root, "--base", base, "--label", "x".repeat(51)]).status, EXIT.usage);
    assert.equal(cli(["diff", "--root", root, "--base", base, "--config", "../c.json"]).status, EXIT.usage);
    const usage = cli(["diff", "--root", root, "--json"]);
    assert.equal(usage.stdout, "", "a usage error prints no document");
    assert.match(usage.stderr, /^ci-kit diff: --base is required$/m);

    // No config on the head: the plan fails there.
    const missing = cli(["diff", "--root", root, "--base", base, "--head", head, "--config", "none.json", "--json"]);
    assert.equal(missing.status, EXIT.config);
    const document = JSON.parse(missing.stdout);
    assertContract("diff", document);
    assert.deepEqual(document.configs, { base: { status: "missing" }, head: { status: "missing" } });
    assert.match(document.error, /^the head has no none\.json: the plan fails there, so every job runs$/);

    const unknown = cli(["diff", "--root", root, "--base", "no-such-ref", "--json"]);
    assert.equal(unknown.status, EXIT.environment);
    assertContract("diff", JSON.parse(unknown.stdout));
    assert.match(JSON.parse(unknown.stdout).error, /can't resolve --base/);
    assert.equal(cli(["diff", "--root", root, "--base", base, "--head", "no-such-ref"]).status, EXIT.environment);
    // A directory at the config path is each side's answer, not a failed read: the plan refuses
    // it as it refuses an invalid config, and the document keeps both sides' statuses (#133 review).
    const directory = cli(["diff", "--root", root, "--base", base, "--head", head, "--config", "packages", "--json"]);
    assert.equal(directory.status, EXIT.config);
    const refused = JSON.parse(directory.stdout);
    assertContract("diff", refused);
    assert.deepEqual(refused.configs, {
      base: { status: "invalid", error: "the base's config isn't a regular file" },
      head: { status: "invalid", error: "the head's config isn't a regular file" },
    });
    assert.match(refused.error, /^the base's config isn't a regular file \(the plan fails on it, so every job runs\)$/);
  });

  it("is a configuration error when either commit's config doesn't validate", async () => {
    for (const [side, options] of [
      ["head", {}],
      ["base", { onBase: { [CONFIG]: "{" } }],
    ]) {
      const config = side === "head" ? { jobs: { "bad id!": { paths: ["**"] } } } : headConfig();
      const { root, base, head } = checkout(config, options);
      const { code, json, err } = await capture(runDiff, { argv: ["--base", base, "--head", head, "--json"], root });
      assert.equal(code, EXIT.config, side);
      assertContract("diff", json);
      assert.equal(json.configs[side].status, "invalid", side);
      assert.match(
        json.error,
        new RegExp(`^the ${side}'s config doesn't validate: .*\\(the plan fails on it, so every job runs\\)$`)
      );
      assert.equal(err, "");
      const text = await capture(runDiff, { argv: ["--base", base, "--head", head], root });
      assert.equal(text.code, EXIT.config);
      assert.equal(text.out, "");
      assert.match(text.err, /^ci-kit diff: /);
    }
  });
});

describe("diff: a head config the checkout readers refuse", () => {
  it("is a configuration error when the head's config is larger than ci-kit reads from a checkout", async () => {
    // Git reads it, so it would plan here; every checkout read (config-source workspace, lint)
    // refuses it once it merges, so diff doesn't report a plan for it (#103).
    const config = headConfig();
    config.$comment = " ".repeat(1024 * 1024);
    const { root, base, head } = checkout(config);
    const { code, json } = await capture(runDiff, { argv: ["--base", base, "--head", head, "--json"], root });
    assert.equal(code, EXIT.config);
    assertContract("diff", json);
    assert.equal(json.configs.head.status, "invalid");
    assert.equal(json.configs.base.status, "valid");
    assert.match(json.error, /^the head's config is larger than 1048576 bytes, more than ci-kit reads from a checkout/);
  });
});

describe("diff: config changes and job changes", () => {
  it("compares objects key by key and anything else whole", () => {
    assert.deepEqual(configChanges({ a: 1, b: [1], c: { d: 1 } }, { a: 1, b: [1, 2], c: { d: 2, e: 3 }, f: true }), [
      { pointer: "/b", change: "changed", base: [1], head: [1, 2] },
      { pointer: "/c/d", change: "changed", base: 1, head: 2 },
      { pointer: "/c/e", change: "added", head: 3 },
      { pointer: "/f", change: "added", head: true },
    ]);
    assert.deepEqual(configChanges({ "a/b~": 1, x: { y: 1 } }, { x: 1 }), [
      { pointer: "/x", change: "changed", base: { y: 1 }, head: 1 },
      { pointer: "/a~1b~0", change: "removed", base: 1 },
    ]);
    assert.deepEqual(configChanges(null, { a: 1 }), [{ pointer: "", change: "added", head: { a: 1 } }]);
    assert.deepEqual(configChanges({ a: [1] }, { a: [1] }), []);
    // A null inside a config is a value: unchanged, or changed to and from something else.
    assert.deepEqual(configChanges({ $schema: null, a: 1 }, { $schema: null, a: 1 }), []);
    assert.deepEqual(configChanges({ $schema: null }, { $schema: "x" }), [
      { pointer: "/$schema", change: "changed", base: null, head: "x" },
    ]);
    assert.deepEqual(configChanges({ a: { b: 1 } }, { a: null }), [
      { pointer: "/a", change: "changed", base: { b: 1 }, head: null },
    ]);
    // Only a missing base config, the bootstrap, is one change at the root.
    assert.deepEqual(configChanges(undefined, { a: null }), [{ pointer: "", change: "added", head: { a: null } }]);
  });

  it("names each job either plan has, the head's first", () => {
    const base = { jobs: { a: true, b: false, c: true, d: true } };
    const head = { jobs: { e: false, a: true, b: true, c: false } };
    assert.deepEqual(jobChanges(base, head), [
      { id: "e", base: null, head: false, change: "added" },
      { id: "a", base: true, head: true, change: "same" },
      { id: "b", base: false, head: true, change: "runs" },
      { id: "c", base: true, head: false, change: "skipped" },
      { id: "d", base: true, head: null, change: "removed" },
    ]);
  });
});
