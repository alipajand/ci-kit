// `ci-kit migrate` and `ci-kit upgrade` (#21, #32): goldens, exit codes, and the ways an upgrade
// must refuse to move a pin. upgrade runs against test/release-world.mjs's fake GitHub; a refusal
// leaves every workflow byte as it was.
// `UPDATE_GOLDEN=1 node --test test/migrate-upgrade.test.mjs` rewrites the golden files.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXIT } from "../src/cli.mjs";
import { MIGRATIONS, migrateConfig, runMigrate } from "../src/migrate.mjs";
import { findPins, isCiKitRepository, repin } from "../src/pins.mjs";
import { runUpgrade } from "../src/upgrade.mjs";
import { assertContract, assertGolden, capture, cli, temp } from "./cli-helpers.mjs";
import { COMMIT, OLD, OWNER, TAG, TAG_OBJECT, status, world } from "./release-world.mjs";

const JOB = { paths: ["src/**"] };

/** A root holding `files` (path → text). */
function repository(files) {
  const root = temp();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const configRoot = (config) =>
  repository({ ".github/ci-kit.json": typeof config === "string" ? config : `${JSON.stringify(config, null, 2)}\n` });
const configText = (root) => readFileSync(join(root, ".github/ci-kit.json"), "utf8");

describe("ci-kit migrate", () => {
  it("has no step while version 1 is the only config version", () => {
    assert.deepEqual(Object.keys(MIGRATIONS), []);
  });

  it("golden: a legacy and a versioned config are already at version 1", async () => {
    const documents = {};
    for (const [name, config] of [
      ["legacy", { jobs: { test: JOB } }],
      ["versioned", { version: 1, jobs: { test: JOB } }],
    ]) {
      const root = configRoot(config);
      const before = configText(root);
      const { code, json } = await capture(runMigrate, { argv: ["--json"], root });
      assert.equal(code, EXIT.ok, name);
      assertContract("migrate", json);
      assert.deepEqual([json.from, json.to, json.steps, json.files], [1, 1, [], []]);
      assert.equal(configText(root), before, "nothing written");
      documents[name] = json;
    }
    assertGolden("migrate", documents);
  });

  it("exits 2 on a usage error, 3 on a config it can't migrate, 0 otherwise", async () => {
    const root = configRoot({ jobs: { test: JOB } });
    assert.equal(cli(["migrate", "--root", root]).status, EXIT.ok);
    assert.match(cli(["migrate", "--root", root]).stdout, /^note: .* already version 1/m);
    for (const argv of [["--to", "2"], ["--to", "abc"], ["--to", "0"], ["--bogus"], ["--config", "../x.json"]]) {
      assert.equal((await capture(runMigrate, { argv, root })).code, EXIT.usage, argv.join(" "));
    }
    for (const [config, pattern] of [
      [{ jobs: {} }, /doesn't load, so it isn't migrated/],
      [{ version: 2, jobs: { test: JOB } }, /version 2, newer than this ci-kit reads/],
      [{ version: "1", jobs: { test: JOB } }, /isn't a positive integer/],
      ["{", /not valid JSON/],
      ["[]", /must be a JSON object/],
    ]) {
      const bad = configRoot(config);
      const { code, json } = await capture(runMigrate, { argv: ["--json"], root: bad });
      assert.equal(code, EXIT.config, JSON.stringify(config));
      assertContract("migrate", json);
      assert.equal(json.ok, false);
      assert.match(json.error, pattern);
    }
    const missing = await capture(runMigrate, { argv: [], root: temp() });
    assert.equal(missing.code, EXIT.config);
    assert.match(missing.err, /there is no \.github\/ci-kit\.json/);
    const unreadable = temp();
    mkdirSync(join(unreadable, ".github/ci-kit.json"), { recursive: true });
    const refused = await capture(runMigrate, { argv: [], root: unreadable });
    assert.equal(refused.code, EXIT.environment);
    // The reader's reason, not only its code (#134 review).
    assert.match(refused.err, /\.github\/ci-kit\.json isn't a regular file/);
    const big = temp();
    mkdirSync(join(big, ".github"));
    writeFileSync(join(big, ".github/ci-kit.json"), " ".repeat(1024 * 1024 + 1));
    const oversized = await capture(runMigrate, { argv: [], root: big });
    assert.equal(oversized.code, EXIT.environment);
    assert.match(oversized.err, /\.github\/ci-kit\.json is larger than 1048576 bytes/);
  });

  describe("chains steps (a fake version 2 and 3)", () => {
    const versions = [1, 2, 3];
    const migrations = {
      1: ({ jobs, ...rest }) => ({ ...rest, version: 2, jobs, renamed: true }),
      2: (config) => ({ ...config, version: 3 }),
    };
    const check = (config) => {
      if (!config.jobs) throw new Error("no jobs");
    };
    const run = (root, argv, extra = {}) => capture(runMigrate, { argv, root, versions, migrations, check, ...extra });

    it("migrateConfig walks from → to and leaves its input alone", () => {
      const input = { jobs: { test: JOB } };
      const { config, steps } = migrateConfig(input, { from: 1, to: 3, migrations });
      assert.deepEqual(steps, [1, 2]);
      assert.deepEqual(config, { version: 3, jobs: { test: JOB }, renamed: true });
      assert.deepEqual(input, { jobs: { test: JOB } });
      assert.throws(() => migrateConfig(input, { from: 1, to: 2, migrations: {} }), /no migration from version 1/);
      assert.throws(
        () => migrateConfig(input, { from: 1, to: 2, migrations: { 1: (c) => c } }),
        /didn't produce version 2/
      );
    });

    it("dry run: the diff, nothing written; then the write, and a second run is a no-op", async () => {
      const root = configRoot({ jobs: { test: JOB } });
      const before = configText(root);
      const dry = await run(root, ["--dry-run", "--json"]);
      assert.equal(dry.code, EXIT.ok);
      assertContract("migrate", dry.json);
      assert.deepEqual([dry.json.from, dry.json.to, dry.json.steps, dry.json.legacy], [1, 3, [1, 2], true]);
      assert.equal(dry.json.files[0].written, false);
      assert.match(dry.json.files[0].diff, /^\+  "version": 3,$/m);
      assert.equal(configText(root), before);

      const partial = await run(root, ["--to", "2"]);
      assert.equal(partial.code, EXIT.ok);
      assert.match(partial.out, /^migrated \.github\/ci-kit\.json \(version 1 → 2\)$/m);
      assert.equal(JSON.parse(configText(root)).version, 2);
      assert.equal((await run(root, ["--to", "1"])).code, EXIT.usage, "no going back");

      assert.equal((await run(root, [])).code, EXIT.ok);
      assert.equal(JSON.parse(configText(root)).version, 3);
      const again = await run(root, ["--json"]);
      assert.deepEqual([again.json.steps, again.json.files], [[], []]);
    });

    it("writes nothing when a step is missing (4) or its result wouldn't load (3)", async () => {
      const root = configRoot({ jobs: { test: JOB } });
      const before = configText(root);
      assert.equal((await run(root, [], { migrations: { 1: migrations[1] } })).code, EXIT.environment);
      const broken = await run(root, ["--json"], { migrations: { 1: () => ({ version: 2 }), 2: migrations[2] } });
      assert.equal(broken.code, EXIT.config);
      assert.match(broken.json.error, /migrated config wouldn't load, so nothing is written: no jobs/);
      assert.equal(configText(root), before);
    });
  });
});

const REPO = "o/ci-kit";
const PLACEHOLDER = "0".repeat(40);
const OTHER_PIN = "a".repeat(40);
const WORKFLOW = [
  "jobs:",
  "  changes:",
  "    steps:",
  `      - uses: o/ci-kit/plan@${OLD} # v1.3.0`,
  "  ci-result:",
  "    steps:",
  `      - uses: "o/ci-kit/result@${OLD}"  # v1.3.0 the judge`,
  `      - uses: fork/ci-kit/lint@${OTHER_PIN} # v1.2.0`,
  "      - uses: actions/checkout@0123456789012345678901234567890123456789 # v4",
  "",
].join("\n");
const PATH = ".github/workflows/ci.yml";

function upgradeRoot(text = WORKFLOW, extra = {}) {
  return repository({ [PATH]: text, ...extra });
}
const workflowText = (root) => readFileSync(join(root, PATH), "utf8");

/** Runs upgrade against the fake GitHub: { code, out, err, json, calls }. */
async function upgrade(root, argv, worldOptions = {}) {
  const { deps, calls } = world({ repo: REPO, ...worldOptions });
  const result = await capture(runUpgrade, { argv: ["--repository", REPO, ...argv], root, deps, env: {} });
  return { ...result, calls };
}

/** An upgrade that must refuse: the exit code, a check that says why, and no byte written. */
async function refuses(worldOptions, { code = EXIT.findings, check, argv = [], text = WORKFLOW, extra } = {}) {
  const root = upgradeRoot(text, extra);
  const result = await upgrade(root, ["--to", TAG, "--json", ...argv], worldOptions);
  assert.equal(result.code, code, result.out);
  assertContract("upgrade", result.json);
  assert.equal(result.json.ok, false);
  assert.deepEqual(result.json.files, []);
  assert.equal(workflowText(root), text, "nothing written");
  if (check) {
    const results = result.json.checks.flatMap((entry) => entry.results);
    const wanted = results.find((entry) => entry.id === check);
    assert.ok(wanted, `${check} in ${results.map((entry) => entry.id)}`);
    assert.equal(wanted.status, code === EXIT.findings ? "fail" : "unknown", wanted.detail);
  }
  return result;
}

describe("ci-kit upgrade", () => {
  it("repin moves a pin and its version comment, nothing else on the line", () => {
    const lines = findPins(WORKFLOW, isCiKitRepository)
      .filter((pin) => pin.repository === REPO)
      .map((pin) => pin.line);
    const moved = repin(WORKFLOW.replaceAll("\n", "\r\n"), lines, { sha: COMMIT, tag: TAG });
    assert.match(moved, new RegExp(`^      - uses: o/ci-kit/plan@${COMMIT} # ${TAG}\\r$`, "m"));
    assert.match(moved, new RegExp(`^      - uses: "o/ci-kit/result@${COMMIT}"  # ${TAG} the judge\\r$`, "m"));
    assert.match(moved, new RegExp(`fork/ci-kit/lint@${OTHER_PIN} # v1.2.0\\r$`, "m"));
    assert.equal(moved.split("\r\n").length, WORKFLOW.split("\n").length);
    assert.equal(repin("uses: nope\n", [1], { sha: COMMIT, tag: TAG }), "uses: nope\n");
  });

  it("golden: a dry run verifies, shows the diff and writes nothing; the run writes; a rerun is a no-op", async () => {
    const root = upgradeRoot();
    const dry = await upgrade(root, ["--to", TAG, "--dry-run", "--json"]);
    assert.equal(dry.code, EXIT.ok, dry.out);
    assertContract("upgrade", dry.json);
    assert.equal(workflowText(root), WORKFLOW, "a dry run writes nothing");
    assert.deepEqual(dry.json.other, [{ path: PATH, line: 8, repository: "fork/ci-kit" }]);
    assert.deepEqual(
      dry.json.checks.map((entry) => entry.from),
      [OLD]
    );
    for (const result of dry.json.checks[0].results) {
      assert.ok(["pass", "note"].includes(result.status), `${result.id}: ${result.detail}`);
    }
    assert.equal(dry.json.files[0].written, false);
    assertGolden("upgrade", dry.json);

    const run = await upgrade(root, ["--to", TAG]);
    assert.equal(run.code, EXIT.ok, run.out);
    assert.match(run.out, /^wrote \.github\/workflows\/ci\.yml$/m);
    const text = workflowText(root);
    assert.equal(text, repin(WORKFLOW, [4, 7], { sha: COMMIT, tag: TAG }));
    assert.match(text, new RegExp(`fork/ci-kit/lint@${OTHER_PIN} # v1.2.0`));

    const again = await upgrade(root, ["--to", TAG, "--json"]);
    assert.equal(again.code, EXIT.ok);
    assert.match(again.json.notes[0], /already .* nothing to verify or write/);
    assert.equal(workflowText(root), text);
  });

  it("exits 2 on a usage error, before any request", async () => {
    const root = upgradeRoot();
    for (const argv of [[], ["--to", "1.4.0"], ["--to", TAG, "--repository", "x"], ["--to", TAG, "--branch", "-x"]]) {
      const { code } = await capture(runUpgrade, { argv, root, deps: world().deps, env: {} });
      assert.equal(code, EXIT.usage, argv.join(" "));
    }
    // Two repositories named ci-kit and no --repository: which pins move is the caller's choice.
    const { code, err } = await capture(runUpgrade, { argv: ["--to", TAG], root, deps: world().deps, env: {} });
    assert.equal(code, EXIT.usage);
    assert.match(err, /from 2 repositories: pass --repository/);
    assert.equal(cli(["upgrade", "--to", TAG, "--skip-verify"]).status, EXIT.usage, "there is no way to skip it");
  });

  it("names the workflow it can't read, and why (#134 review)", async () => {
    const root = upgradeRoot(WORKFLOW, { ".github/workflows/big.yml": " ".repeat(1024 * 1024 + 1) });
    const result = await upgrade(root, ["--to", TAG, "--json"]);
    assert.equal(result.code, EXIT.environment);
    assert.match(result.json.error, /^\.github\/workflows\/big\.yml is larger than 1048576 bytes$/);
    assert.ok(
      Object.values(result.calls).every((list) => list.length === 0),
      "nothing is read from GitHub"
    );
    assert.equal(workflowText(root), WORKFLOW);
  });

  it(
    "names a linked workflow instead of skipping it, even with no other pin (#134 review)",
    { skip: process.platform === "win32" },
    async () => {
      const root = temp();
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      const away = temp();
      writeFileSync(join(away, "ci.yml"), WORKFLOW);
      symlinkSync(join(away, "ci.yml"), join(root, ".github/workflows/linked.yml"));
      const result = await capture(runUpgrade, { argv: ["--to", TAG, "--json"], root, deps: world().deps, env: {} });
      assert.equal(result.code, EXIT.environment);
      assert.match(JSON.parse(result.out).error, /linked\.yml/);
      assert.equal(readFileSync(join(away, "ci.yml"), "utf8"), WORKFLOW, "nothing is written through the link");
    }
  );

  it("refuses a repin that would grow a workflow past 1 MiB, writing nothing (#134 review)", async () => {
    const head = ["jobs:", "  changes:", "    steps:", `      - uses: o/ci-kit/plan@${OLD}`, "# "].join("\n");
    const text = head + "x".repeat(1024 * 1024 - head.length - 1) + "\n";
    assert.equal(Buffer.byteLength(text), 1024 * 1024);
    const root = upgradeRoot(text);
    const result = await upgrade(root, ["--to", TAG, "--json"]);
    assert.equal(result.code, EXIT.environment);
    assert.match(result.json.error, /would be larger than 1048576 bytes/);
    assert.equal(workflowText(root), text, "the workflow is unchanged");
  });

  it("does nothing, exit 0, when no workflow pins the repository", async () => {
    const none = await capture(runUpgrade, {
      argv: ["--to", TAG, "--json"],
      root: temp(),
      deps: world().deps,
      env: {},
    });
    assert.equal(none.code, EXIT.ok);
    assertContract("upgrade", none.json);
    assert.match(none.json.notes[0], /no workflow pins a ci-kit action/);
    const fork = await capture(runUpgrade, {
      argv: ["--to", TAG, "--repository", "nobody/ci-kit", "--json"],
      root: upgradeRoot(),
      deps: world().deps,
      env: {},
    });
    assert.match(fork.json.notes[0], /no workflow pins nobody\/ci-kit/);
  });

  describe("refuses to move a pin, and writes nothing, when", () => {
    it("the tag moved: the tags API names another commit for it (to-release fails)", async () => {
      await refuses(
        {
          over: {
            [`/repos/${REPO}/tags?per_page=100&page=1`]: [
              { name: TAG, commit: { sha: "d".repeat(40) } },
              { name: "v1.3.0", commit: { sha: OLD } },
            ],
          },
        },
        { check: "to-release" }
      );
    });

    it("the tag moved between two reads (tag-signed fails: not the commit resolved)", async () => {
      const moved = "e".repeat(40);
      const { deps } = world({ repo: REPO });
      let reads = 0;
      const get = async (path) => {
        if (path === `/repos/${REPO}/git/ref/tags/${TAG}` && reads++ > 0) {
          return { ref: `refs/tags/${TAG}`, object: { type: "tag", sha: moved } };
        }
        if (path === `/repos/${REPO}/git/tags/${moved}`) {
          return { object: { type: "commit", sha: "d".repeat(40) }, verification: { verified: true } };
        }
        return deps.get(path);
      };
      const root = upgradeRoot();
      const { code, json } = await capture(runUpgrade, {
        argv: ["--repository", REPO, "--to", TAG, "--json"],
        root,
        deps: { ...deps, get },
        env: {},
      });
      assert.equal(code, EXIT.findings);
      const signed = json.checks[0].results.find((entry) => entry.id === "tag-signed");
      assert.equal(signed.status, "fail");
      assert.match(signed.detail, /points at d{12}, not c{12}/);
      assert.equal(workflowText(root), WORKFLOW);
    });

    it("the attestation is missing (gh rejects it)", async () => {
      await refuses({ attest: () => ({ status: "fail" }) }, { check: "attestation" });
    });

    it("the attestation can't be checked (no gh): exit 4", async () => {
      await refuses(
        { attest: () => ({ status: "unknown", why: "gh isn't installed" }) },
        { code: EXIT.environment, check: "attestation" }
      );
    });

    it("the provenance names another repository", async () => {
      // gh verifies the attestation against the repository asked for; this one was made elsewhere.
      await refuses(
        {
          attest: (options) =>
            options.repository === "someone-else/ci-kit" ? { status: "pass", predicates: [{}] } : { status: "fail" },
        },
        { check: "attestation" }
      );
    });

    it("the repository asked for isn't the one that released the tag", async () => {
      // The pins name o/ci-kit; fork/ci-kit has no such release, so its tag isn't there.
      const root = upgradeRoot();
      const { code, json } = await capture(runUpgrade, {
        argv: ["--repository", "fork/ci-kit", "--to", TAG, "--json"],
        root,
        deps: world({ repo: REPO }).deps,
        env: {},
      });
      assert.equal(code, EXIT.findings);
      assert.match(json.checks[0].results[0].detail, /isn't a tag of fork\/ci-kit/);
      assert.equal(workflowText(root), WORKFLOW);
    });

    it("an asset's bytes don't match its digest", async () => {
      await refuses({ over: { "asset:r-1.4.0.tgz": Buffer.from("tampered") } }, { check: "assets" });
    });

    it("the new pin doesn't descend from the old one, or the tag's signer isn't expected", async () => {
      await refuses(
        { over: { [`/repos/${REPO}/compare/${OLD}...${COMMIT}`]: { status: "diverged" } } },
        { check: "ancestry" }
      );
      const root = upgradeRoot(undefined, { "signers.txt": `${"0".repeat(40)}\n` });
      const other = await upgrade(root, ["--to", TAG, "--signers", "signers.txt", "--json"]);
      assert.equal(other.code, EXIT.findings);
      assert.equal(other.json.checks[0].results.find((entry) => entry.id === "tag-signed").status, "fail");
      assert.equal(workflowText(root), WORKFLOW);
    });

    it("GitHub doesn't answer (exit 4), or the tag is lightweight or absent (exit 1)", async () => {
      await refuses(
        { over: { [`/repos/${REPO}/tags?per_page=100&page=1`]: status(502) } },
        { code: EXIT.environment, check: "to-release" }
      );
      await refuses(
        { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: status(500) } },
        { code: EXIT.environment, check: "to-tag" }
      );
      await refuses(
        { over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: { object: { type: "commit", sha: COMMIT } } } },
        { check: "to-tag" }
      );
      await refuses({ over: { [`/repos/${REPO}/git/ref/tags/${TAG}`]: status(404) } }, { check: "to-tag" });
      await refuses({ over: { [`/repos/${REPO}/git/tags/${TAG_OBJECT}`]: status(404) } }, { check: "to-tag" });
      await refuses({ over: { [`/repos/${REPO}/git/tags/${TAG_OBJECT}`]: { object: {} } } }, { check: "to-tag" });
    });

    it("the commit is also a newer release than the one asked for", async () => {
      await refuses(
        {
          over: {
            [`/repos/${REPO}/tags?per_page=100&page=1`]: [
              { name: TAG, commit: { sha: COMMIT } },
              { name: "v1.4.1", commit: { sha: COMMIT } },
              { name: "v1.3.0", commit: { sha: OLD } },
            ],
          },
        },
        { check: "to-tag" }
      );
    });
  });

  describe("a pin no release vouches for (the template's placeholder)", () => {
    const placeholder = `jobs:\n  a:\n    steps:\n      - uses: o/ci-kit/plan@${PLACEHOLDER} # vX.Y.Z: replace with a release commit SHA\n`;

    it("needs --signers: exit 4, nothing written", async () => {
      const result = await refuses({}, { code: EXIT.environment, text: placeholder });
      assert.match(result.json.error, /pass --signers <file>/);
    });

    it("with --signers, verifies the release itself and moves the pin", async () => {
      const root = upgradeRoot(placeholder, { "signers.txt": `${OWNER}\n` });
      const result = await upgrade(root, ["--to", TAG, "--signers", "signers.txt", "--json"]);
      assert.equal(result.code, EXIT.ok, JSON.stringify(result.json.checks));
      assertContract("upgrade", result.json);
      assert.deepEqual(
        result.json.checks.map((entry) => entry.from),
        [null]
      );
      assert.equal(workflowText(root), `jobs:\n  a:\n    steps:\n      - uses: o/ci-kit/plan@${COMMIT} # ${TAG}\n`);
    });

    it("a --signers file that can't be used is a configuration error (3)", async () => {
      await refuses({}, { code: EXIT.config, text: placeholder, argv: ["--signers", "missing.txt"] });
    });
  });

  // Windows has no mode bits that stop the owner reading a file, and root reads one anyway.
  it("an unreadable workflow is an environment error (4)", { skip: process.platform === "win32" }, async () => {
    const root = temp();
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, ".github/workflows/ci.yml"), WORKFLOW);
    const { chmodSync } = await import("node:fs");
    chmodSync(join(root, ".github/workflows/ci.yml"), 0o000);
    const { code } = await capture(runUpgrade, { argv: ["--to", TAG], root, deps: world().deps, env: {} });
    chmodSync(join(root, ".github/workflows/ci.yml"), 0o644);
    assert.equal(code, process.getuid?.() === 0 ? EXIT.usage : EXIT.environment);
  });
});

describe("ci-kit upgrade writes safely (#69 review)", () => {
  it("a text-mode dry run prints a valid unified diff, each line made printable on its own", async () => {
    // A comment beside the pin with an ESC, a command marker and a CR: context lines of the diff.
    const text = WORKFLOW.replace("  changes:\n", "  changes:\n    # see \u001b[31mred\u001b[0m ##[warning]x\r\n");
    const root = upgradeRoot(text);
    const dry = await upgrade(root, ["--to", TAG, "--dry-run"]);
    assert.equal(dry.code, EXIT.ok, dry.err);
    const lines = dry.out.split("\n");
    const at = lines.indexOf(`--- a/${PATH}`);
    assert.ok(at >= 0, dry.out);
    assert.equal(lines[at + 1], `+++ b/${PATH}`);
    assert.match(lines[at + 2], /^@@ -\d+,\d+ \+\d+,\d+ @@$/);
    assert.ok(lines.includes(`-      - uses: o/ci-kit/plan@${OLD} # v1.3.0`), dry.out);
    assert.ok(lines.includes(`+      - uses: o/ci-kit/plan@${COMMIT} # ${TAG}`), dry.out);
    assert.ok(lines.includes("     # see ?[31mred?[0m #?[warning]x"), dry.out);
    for (const line of lines) {
      assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f]|##\[/, JSON.stringify(line));
      assert.doesNotMatch(line.trimStart(), /^::/);
    }
    assert.equal(workflowText(root), text, "a dry run writes nothing");
  });

  it("stops before any write when a workflow changed while the release was verified", async () => {
    const root = upgradeRoot();
    const { deps } = world({ repo: REPO });
    const edited = `${WORKFLOW}# saved during the verification\n`;
    let saved = false;
    const get = async (path) => {
      if (!saved) {
        saved = true;
        writeFileSync(join(root, PATH), edited);
      }
      return deps.get(path);
    };
    const { code, json } = await capture(runUpgrade, {
      argv: ["--repository", REPO, "--to", TAG, "--json"],
      root,
      deps: { ...deps, get },
      env: {},
    });
    assert.equal(code, EXIT.environment);
    assertContract("upgrade", json);
    assert.equal(json.ok, false);
    assert.deepEqual(json.files, []);
    assert.match(json.error, /\.github\/workflows\/ci\.yml changed after ci-kit read it; run the command again/);
    assert.deepEqual(json.notes, ["nothing was written"]);
    assert.equal(workflowText(root), edited, "the edit made during the verification is kept");
  });

  it("checks every file again right before replacing it, and reports a partial upgrade", async () => {
    const second = ".github/workflows/release.yml";
    const root = upgradeRoot(WORKFLOW, { [second]: WORKFLOW });
    const theirs = `${WORKFLOW}# saved between the two writes\n`;
    // The first file is written; the second changes before its turn.
    const written = (path) => {
      if (path === PATH) writeFileSync(join(root, second), theirs);
    };
    const { deps } = world({ repo: REPO });
    const run = (argv) =>
      capture(runUpgrade, {
        argv: ["--repository", REPO, "--to", TAG, ...argv],
        root,
        deps,
        env: {},
        writeHooks: { written },
      });
    const { code, json } = await run(["--json"]);
    assert.equal(code, EXIT.environment);
    assertContract("upgrade", json);
    assert.equal(json.ok, false);
    assert.deepEqual(
      json.files.map((file) => [file.path, file.action, file.written]),
      [[PATH, "overwrite", true]]
    );
    assert.match(json.error, /release\.yml changed after ci-kit read it/);
    assert.deepEqual(json.notes, [`partially applied: 1 workflow(s) written before the failure: ${PATH}`]);
    assert.equal(workflowText(root), repin(WORKFLOW, [4, 7], { sha: COMMIT, tag: TAG }));
    assert.equal(readFileSync(join(root, second), "utf8"), theirs, "the second file's edit is kept");
  });

  it("reports the files written before a write fails, in text mode too", async () => {
    const second = ".github/workflows/release.yml";
    const root = upgradeRoot(WORKFLOW, { [second]: WORKFLOW });
    const remove = () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    // The second file vanishes after the first is written: its plan no longer holds.
    const written = (path) => {
      if (path === PATH) writeFileSync(join(root, second), "");
    };
    const { deps } = world({ repo: REPO });
    const { code, out, err } = await capture(runUpgrade, {
      argv: ["--repository", REPO, "--to", TAG],
      root,
      deps,
      env: {},
      writeHooks: { remove, written },
    });
    assert.equal(code, EXIT.environment);
    assert.match(out, /^wrote \.github\/workflows\/ci\.yml$/m);
    assert.match(out, /^note: partially applied: 1 workflow\(s\) written before the failure/m);
    assert.match(err, /release\.yml changed after ci-kit read it/);
  });
});
