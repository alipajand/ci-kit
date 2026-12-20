// The convention commands (#21, src/cli.mjs): strict arguments, a contract id and a schema for
// every --json document, the shared exit codes, dry runs and idempotent writes that never
// overwrite without a flag. Each command has a golden --json test and an exit-code test; the
// commands that came before keep their arguments and behaviour.
// `UPDATE_GOLDEN=1 node --test test/cli-conventions.test.mjs` rewrites the golden files.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  CONVENTION_COMMANDS,
  EXIT,
  applyWrites,
  contractOf,
  jsonText,
  parseArgs,
  planWrite,
  readTarget,
  schemaOf,
  unifiedDiff,
  writeTarget,
} from "../src/cli.mjs";
import { DOCTOR_CHECKS, diagnose, runDoctor } from "../src/doctor.mjs";
import { MISSING_VERSION, normalizeConfig } from "../src/config.mjs";
import { withVersion } from "../src/migrate.mjs";
import { affectedCauses, explainPlan, runExplain } from "../src/explain.mjs";
import { INIT_FILES, runInit, starterConfig, starterWorkflow, templateText } from "../src/init.mjs";
import { MODES, planJobs } from "../src/plan.mjs";
import { findPins, isCiKitRepository } from "../src/pins.mjs";
import { runValidate, validateConfigText, validatorPointer } from "../src/validate.mjs";
import { pr, pullRequestCheckout } from "./cli.mjs";
import { loadSchema, unknownKeywords, validate } from "./json-schema.mjs";

import { assertContract, assertGolden, capture, cli, gitRepository, temp } from "./cli-helpers.mjs";
import { migratedFixture } from "./helpers.mjs";

const STARTER = Object.fromEntries(INIT_FILES.map((path) => [path, templateText(path)]));
// What init writes: the template, its ci-kit pins on this release's tag.
const WRITTEN = { ...STARTER, [INIT_FILES[1]]: starterWorkflow() };

describe("cli conventions", () => {
  it("parses arguments strictly", () => {
    const spec = { values: ["root"], flags: ["json"], lists: ["label"] };
    assert.deepEqual(parseArgs(["--root", "a", "--json", "--label", "x", "--label", "y"], spec), {
      options: { root: "a", json: true, label: ["x", "y"] },
      positionals: [],
    });
    assert.match(parseArgs(["--nope"], spec).error, /unknown argument "--nope"/);
    assert.match(parseArgs(["stray"], spec).error, /unknown argument "stray"/);
    assert.match(parseArgs(["--root"], spec).error, /--root needs a value/);
    assert.match(parseArgs(["--root", "--json"], spec).error, /--root needs a value/);
    assert.match(parseArgs(["--root", "a", "--root", "b"], spec).error, /--root given twice/);
    assert.match(parseArgs(["--json", "--json"], spec).error, /--json given twice/);
    // A control character in an unknown argument isn't echoed.
    assert.doesNotMatch(parseArgs(["--a\nb"], spec).error, /\n/);
  });

  it("names a contract and a schema for every convention command", () => {
    for (const { name, contracts = [name], labels = [`ci-kit ${name}`] } of CONVENTION_COMMANDS) {
      assert.equal(contracts[0], name);
      // docs/COMPATIBILITY.md names each contract's command line by its label (CodeRabbit, #126).
      assert.equal(labels.length, contracts.length, name);
      assert.equal(labels[0], `ci-kit ${name}`);
      for (const label of labels) assert.ok(label.startsWith(`ci-kit ${name}`), label);
      for (const contract of contracts) {
        const schema = loadSchema(schemaOf(contract));
        assert.equal(schema.properties.version.const, contractOf(contract));
        assert.equal(
          schema.$id,
          `https://raw.githubusercontent.com/alipajand/ci-kit/main/schema/${schemaOf(contract)}`
        );
        assert.deepEqual(unknownKeywords(schema), [], contract);
      }
    }
    assert.deepEqual(loadSchema(schemaOf("doctor")).$defs.check.properties.id.enum, DOCTOR_CHECKS);
    assert.deepEqual(loadSchema(schemaOf("explain")).properties.mode.enum, MODES);
    assert.deepEqual(loadSchema(schemaOf("explain-path")).properties.mode.enum, MODES);
    assert.deepEqual(Object.values(EXIT), [0, 1, 2, 3, 4]);
  });

  it("writes JSON without a runner command marker", () => {
    assert.equal(jsonText({ a: "##[x" }), '{\n  "a": "\\u0023#[x"\n}');
    assert.deepEqual(JSON.parse(jsonText({ a: "##[x" })), { a: "##[x" });
  });

  it("makes unified diffs", () => {
    assert.equal(unifiedDiff("f", "a\n", "a\n"), "");
    assert.equal(unifiedDiff("f", null, "a\nb\n"), "--- /dev/null\n+++ b/f\n@@ -0,0 +1,2 @@\n+a\n+b\n");
    const before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n";
    const after = before.replace("2\n", "two\n").replace("11\n", "eleven\n");
    assert.equal(
      unifiedDiff("f", before, after),
      [
        "--- a/f",
        "+++ b/f",
        "@@ -1,5 +1,5 @@",
        " 1",
        "-2",
        "+two",
        " 3",
        " 4",
        " 5",
        "@@ -8,5 +8,5 @@",
        " 8",
        " 9",
        " 10",
        "-11",
        "+eleven",
        " 12",
        "",
      ].join("\n")
    );
    // Close changes share a hunk; removing everything leaves an empty side.
    assert.match(unifiedDiff("f", "a\nb\nc\n", "a\nB\nc\nd\n"), /^@@ -1,3 \+1,4 @@$/m);
    assert.equal(unifiedDiff("f", "a\n", ""), "--- a/f\n+++ b/f\n@@ -1,1 +0,0 @@\n-a\n");
  });

  it("shows a final newline added or removed", () => {
    const marker = "\\ No newline at end of file";
    assert.equal(
      unifiedDiff("f", "a", "a\n"),
      ["--- a/f", "+++ b/f", "@@ -1,1 +1,1 @@", "-a", marker, "+a", ""].join("\n")
    );
    assert.equal(
      unifiedDiff("f", "a\n", "a"),
      ["--- a/f", "+++ b/f", "@@ -1,1 +1,1 @@", "-a", "+a", marker, ""].join("\n")
    );
    // An unchanged last line without a newline keeps its marker as context.
    assert.equal(
      unifiedDiff("f", "x\nend", "y\nend"),
      ["--- a/f", "+++ b/f", "@@ -1,2 +1,2 @@", "-x", "+y", " end", marker, ""].join("\n")
    );
    assert.equal(
      unifiedDiff("f", null, "a"),
      ["--- /dev/null", "+++ b/f", "@@ -0,0 +1,1 @@", "+a", marker, ""].join("\n")
    );
  });

  it("writes only plain paths inside the root, never through a symbolic link", () => {
    const root = temp();
    assert.throws(() => writeTarget(root, "../x"), { code: "EUNSAFE" });
    assert.throws(() => writeTarget(root, "/etc/x"), { code: "EUNSAFE" });
    assert.throws(() => writeTarget(root, "a//b"), { code: "EUNSAFE" });
    const outside = temp();
    symlinkSync(outside, join(root, ".github"));
    assert.throws(() => writeTarget(root, ".github/ci-kit.json"), { code: "EUNSAFE" });
    assert.equal(writeTarget(root, "a/b.json"), join(root, "a/b.json"));
  });

  it("plans idempotent writes and replaces a different file only when allowed", () => {
    const root = temp();
    const first = applyWrites(root, [planWrite(root, "a/b.txt", "one\n")]);
    assert.deepEqual(first, [
      { path: "a/b.txt", action: "create", diff: unifiedDiff("a/b.txt", null, "one\n"), written: true },
    ]);
    assert.equal(planWrite(root, "a/b.txt", "one\n").action, "unchanged");
    const kept = applyWrites(root, [planWrite(root, "a/b.txt", "two\n")]);
    assert.equal(kept[0].action, "kept");
    assert.equal(kept[0].written, false);
    assert.match(kept[0].diff, /^-one$/m);
    assert.equal(readFileSync(join(root, "a/b.txt"), "utf8"), "one\n");
    const dry = applyWrites(root, [planWrite(root, "a/b.txt", "two\n", { replace: true })], { dryRun: true });
    assert.deepEqual([dry[0].action, dry[0].written], ["overwrite", false]);
    assert.equal(readFileSync(join(root, "a/b.txt"), "utf8"), "one\n");
    applyWrites(root, [planWrite(root, "a/b.txt", "two\n", { replace: true })]);
    assert.equal(readFileSync(join(root, "a/b.txt"), "utf8"), "two\n");
    assert.deepEqual(readdirSync(join(root, "a")), ["b.txt"], "no temporary file is left");
  });

  it("never replaces a file that appeared after a create was planned, and writes nothing then", () => {
    const root = temp();
    const plans = [planWrite(root, "a.txt", "mine\n"), planWrite(root, "b.txt", "mine\n")];
    assert.deepEqual(
      plans.map((plan) => plan.action),
      ["create", "create"]
    );
    writeFileSync(join(root, "b.txt"), "theirs\n");
    assert.throws(
      () => applyWrites(root, plans),
      (error) => {
        assert.equal(error.code, "ECHANGED");
        assert.equal(error.path, "b.txt");
        assert.deepEqual(error.files, [], "every target is checked before the first write");
        return true;
      }
    );
    assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "theirs\n");
    assert.deepEqual(readdirSync(root), ["b.txt"], "nothing written, no temporary file left");
  });

  it("checks each file again right before it is replaced, and says what it wrote first", () => {
    for (const [action, seed] of [
      ["create", null],
      ["overwrite", "old\n"],
    ]) {
      const root = temp();
      if (seed !== null) {
        writeFileSync(join(root, "a.txt"), seed);
        writeFileSync(join(root, "b.txt"), seed);
      }
      const plans = ["a.txt", "b.txt"].map((path) => planWrite(root, path, "mine\n", { replace: true }));
      assert.deepEqual(
        plans.map((plan) => plan.action),
        [action, action]
      );
      // b.txt changes after a.txt is in place: the upfront check passed, the last one doesn't.
      const written = (path) => path === "a.txt" && writeFileSync(join(root, "b.txt"), "theirs\n");
      assert.throws(
        () => applyWrites(root, plans, { written }),
        (error) => {
          assert.equal(error.code, "ECHANGED");
          assert.deepEqual(
            error.files.map((file) => [file.path, file.action, file.written]),
            [["a.txt", action, true]]
          );
          assert.ok(!("before" in error.files[0]) && !("content" in error.files[0]));
          return true;
        }
      );
      assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "mine\n");
      assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "theirs\n", "the concurrent write is kept");
      assert.deepEqual(readdirSync(root).sort(), ["a.txt", "b.txt"], "no temporary file is left");
    }
  });

  it("planWrite with expect refuses a file that no longer holds the text read earlier", () => {
    const root = temp();
    writeFileSync(join(root, "a.txt"), "seen\n");
    assert.equal(planWrite(root, "a.txt", "new\n", { replace: true, expect: "seen\n" }).action, "overwrite");
    assert.throws(() => planWrite(root, "a.txt", "new\n", { expect: "older\n" }), { code: "ECHANGED", path: "a.txt" });
    assert.throws(() => planWrite(root, "b.txt", "new\n", { expect: "was there\n" }), { code: "ECHANGED" });
    assert.equal(planWrite(root, "b.txt", "new\n", { expect: null }).action, "create");
  });

  it("a failure keeps its own error when the temporary file can't be removed either", () => {
    const root = temp();
    writeFileSync(join(root, "a.txt"), "old\n");
    writeFileSync(join(root, "b.txt"), "old\n");
    const plans = ["a.txt", "b.txt"].map((path) => planWrite(root, path, "mine\n", { replace: true }));
    const written = (path) => path === "a.txt" && writeFileSync(join(root, "b.txt"), "theirs\n");
    const remove = () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    assert.throws(
      () => applyWrites(root, plans, { written, remove }),
      (error) => {
        assert.equal(error.code, "ECHANGED", "not the cleanup's EBUSY");
        assert.deepEqual(
          error.files.map((file) => file.path),
          ["a.txt"]
        );
        return true;
      }
    );
    assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "theirs\n");
  });

  it("leaves a file at the old predictable temporary name alone, and reports a file in place when only cleanup failed", () => {
    const root = temp();
    // Before #82 the temporary file was <target>.ci-kit-<pid>.tmp, so a file planted there failed
    // the write. The name is random now: the write goes ahead and the planted file is untouched.
    const stray = join(root, `a.txt.ci-kit-${process.pid}.tmp`);
    writeFileSync(stray, "not ours\n");
    applyWrites(root, [planWrite(root, "a.txt", "mine\n")]);
    assert.equal(readFileSync(stray, "utf8"), "not ours\n");
    assert.deepEqual(readdirSync(root).sort(), ["a.txt", `a.txt.ci-kit-${process.pid}.tmp`]);
    rmSync(stray);
    rmSync(join(root, "a.txt"));

    const plans = [planWrite(root, "a.txt", "mine\n"), planWrite(root, "b.txt", "mine\n")];
    const remove = () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    assert.throws(
      () => applyWrites(root, plans, { remove }),
      (error) => {
        assert.equal(error.code, "EBUSY");
        assert.deepEqual(
          error.files.map((file) => [file.path, file.written]),
          [["a.txt", true]]
        );
        return true;
      }
    );
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "mine\n");
  });

  it("gives every convention command a usage error, exit 2, on stderr", () => {
    for (const { name } of CONVENTION_COMMANDS) {
      const result = cli([name, "--no-such-option"]);
      assert.equal(result.status, EXIT.usage, name);
      assert.equal(result.stdout, "", name);
      assert.match(result.stderr, new RegExp(`^ci-kit ${name}: unknown argument`), name);
      assert.match(result.stderr, /exit codes: 0 ok; 1 findings/, name);
    }
  });

  it("turns an error a convention command didn't expect into exit 4", () => {
    const root = temp();
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    // A directory where a workflow file should be: lint can't read it.
    mkdirSync(join(root, ".github/workflows/odd.yml"));
    writeFileSync(join(root, ".github/ci-kit.json"), STARTER[".github/ci-kit.json"]);
    const result = cli(["doctor", "--root", root]);
    assert.equal(result.status, EXIT.environment);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^ci-kit doctor: \.github\/workflows\/odd\.yml isn't a regular file/);
    // With --json the document still comes, so a reader has one to parse.
    const json = cli(["doctor", "--root", root, "--json"]);
    assert.equal(json.status, EXIT.environment);
    const document = JSON.parse(json.stdout);
    assertContract("doctor", document);
    assert.equal(document.ok, false);
    assert.match(document.error, /odd\.yml isn't a regular file/);
  });
});

describe("the commands that came before keep their arguments and behaviour", () => {
  it("prints the usage line, with every command, and exits 2 for an unknown one", () => {
    const result = cli(["no-such-command"]);
    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      /^usage: ci-kit lint\|plan\|result\|merge-conflict\|settings\|verify\|verify-evidence\|discover\|init\|generate\|validate\|doctor\|explain\|diff\|diagnose\|migrate\|upgrade\|policy\|agent\|mcp\|release check\|release verify\|release verify-upgrade /
    );
  });

  it("lints as before: text output, exit 0 or 1", () => {
    const clean = gitRepository(STARTER);
    assert.deepEqual(cli(["lint", "--root", clean]), { status: 0, stdout: "ci-kit lint: no findings.\n", stderr: "" });
    const broken = gitRepository({
      ...STARTER,
      ".github/workflows/ci.yml": STARTER[".github/workflows/ci.yml"].replace(/^ {4}if: always\(\)$/m, ""),
    });
    const result = cli(["lint", "--root", broken]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^::error file=\.github\/workflows\/ci\.yml,line=\d+,title=ci-kit result-job::/m);
  });

  it("keeps an option without a value an error that fails the step (exit 1, ::error)", () => {
    const result = cli(["lint", "--root"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "::error::ci-kit: --root needs a value\n");
  });

  it("keeps discover's contract and release's usage exit", () => {
    const root = gitRepository(STARTER);
    const discovered = cli(["discover", "--root", root, "--json"]);
    assert.equal(discovered.status, 0);
    assert.equal(JSON.parse(discovered.stdout).version, "ci-kit.discovery/v1");
    const release = cli(["release", "nope"]);
    assert.equal(release.status, 2);
    // 2.0 moves release's usage error to stderr, as the onboarding commands print theirs.
    assert.match(release.stderr, /^ci-kit release: the release commands are check, verify and verify-upgrade$/m);
    assert.equal(release.stdout, "");
  });
});

describe("ci-kit init", () => {
  it("golden: a dry run in an empty repository creates the config and the workflow", async () => {
    const root = temp();
    const { code, json } = await capture(runInit, { argv: ["--dry-run", "--json"], root });
    assert.equal(code, EXIT.ok);
    assertContract("init", json);
    assert.deepEqual(readdirSync(root), [], "a dry run writes nothing");
    for (const file of json.files) assert.equal(file.diff, unifiedDiff(file.path, null, WRITTEN[file.path]));
    assertGolden("init", { ...json, files: json.files.map((file) => ({ ...file, diff: "<the whole template>" })) });
  });

  it("writes the template once, then leaves it alone; --force replaces a changed file after its diff", async () => {
    const root = temp();
    const first = await capture(runInit, { argv: [], root });
    assert.equal(first.code, EXIT.ok);
    assert.match(first.out, /^init: create \.github\/ci-kit\.json$/m);
    assert.match(first.out, /^init: 2 file\(s\) written\.$/m);
    for (const path of INIT_FILES) assert.equal(readFileSync(join(root, path), "utf8"), WRITTEN[path]);
    const again = await capture(runInit, { argv: ["--json"], root });
    assert.deepEqual(
      again.json.files.map((file) => [file.action, file.written]),
      [
        ["unchanged", false],
        ["unchanged", false],
      ]
    );
    const mine = STARTER[".github/ci-kit.json"].replace('"main"', '"trunk"');
    writeFileSync(join(root, ".github/ci-kit.json"), mine);
    const kept = await capture(runInit, { argv: [], root });
    assert.equal(kept.code, EXIT.ok);
    assert.match(kept.out, /^init: kept \(differs from the template; --force replaces it\) \.github\/ci-kit\.json$/m);
    assert.match(kept.out, /^-  "fullBranches": \["trunk"\],$/m);
    assert.equal(readFileSync(join(root, ".github/ci-kit.json"), "utf8"), mine);
    const dry = await capture(runInit, { argv: ["--force", "--dry-run"], root });
    assert.match(dry.out, /^init: would overwrite \.github\/ci-kit\.json$/m);
    assert.match(dry.out, /^init: dry run, nothing written\.$/m);
    assert.equal(readFileSync(join(root, ".github/ci-kit.json"), "utf8"), mine);
    const forced = await capture(runInit, { argv: ["--force"], root });
    assert.match(forced.out, /^init: overwrite \.github\/ci-kit\.json$/m);
    assert.equal(readFileSync(join(root, ".github/ci-kit.json"), "utf8"), STARTER[".github/ci-kit.json"]);
  });

  it("shows a new file's content in a text dry run", async () => {
    const root = temp();
    const { code, out } = await capture(runInit, { argv: ["--dry-run"], root });
    assert.equal(code, EXIT.ok);
    assert.match(
      out,
      /^init: would create \.github\/ci-kit\.json\n--- \/dev\/null\n\+\+\+ b\/\.github\/ci-kit\.json$/m
    );
    assert.match(out, /^\+\+\+ b\/\.github\/workflows\/ci\.yml$/m);
    assert.match(out, /^\+  "fullBranches": \["main"\],$/m);
    assert.deepEqual(readdirSync(root), []);
    // A real run lists the files it creates without printing them whole.
    const real = await capture(runInit, { argv: [], root });
    assert.doesNotMatch(real.out, /^\+\+\+ /m);
  });

  it("writes a discovered workspace whose name holds a replacement pattern as it is", () => {
    const names = ["a$&b", "c$'d", "e$`f"];
    const config = starterConfig(temp(), { discover: () => ({ suggestion: { workspaces: names } }) });
    assert.deepEqual(JSON.parse(config.text).workspaces, names);
  });

  it(
    "writes nothing when a later file can't be staged",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async () => {
      const root = temp();
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      chmodSync(join(root, ".github/workflows"), 0o555);
      try {
        const { code, json } = await capture(runInit, { argv: ["--json"], root });
        assert.equal(code, EXIT.environment);
        assertContract("init", json);
        // Every file is staged before any is published, so the workflow's failure writes neither.
        assert.deepEqual(json.files, []);
        assert.deepEqual(readdirSync(join(root, ".github")).sort(), ["workflows"], "no temporary file is left");
        const text = await capture(runInit, { argv: [], root });
        assert.equal(text.out, "");
        assert.match(text.err, /^ci-kit init: can't read or write the files \(EACCES\)$/);
      } finally {
        chmodSync(join(root, ".github/workflows"), 0o755);
      }
      const { code } = await capture(runInit, { argv: [], root });
      assert.equal(code, EXIT.ok);
      assert.deepEqual(readdirSync(join(root, ".github")).sort(), ["ci-kit.json", "workflows"]);
    }
  );

  it("starts with discovery's workspaces when the root declares them", () => {
    const root = temp();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", private: true, workspaces: ["services/*"] }));
    const config = starterConfig(root);
    assert.equal(config.workspaces.from, "discovery");
    assert.equal(JSON.parse(config.text).workspaces.join(), "services/*");
    assert.deepEqual(validateConfigText(config.text).errors, []);
    assert.equal(
      starterConfig(root, {
        discover: () => {
          throw new Error("x");
        },
      }).workspaces.from,
      "template"
    );
  });

  it("exits 0, 2 or 4 (a write through a symbolic link)", () => {
    const root = temp();
    assert.equal(cli(["init", "--root", root, "--dry-run"]).status, EXIT.ok);
    assert.equal(cli(["init", "--root", root, "--force", "--force"]).status, EXIT.usage);
    symlinkSync(temp(), join(root, ".github"));
    const linked = cli(["init", "--root", root, "--json"]);
    assert.equal(linked.status, EXIT.environment);
    const document = JSON.parse(linked.stdout);
    assertContract("init", document);
    assert.match(document.error, /symbolic link/);
    assert.equal(cli(["init", "--root", root]).stderr.includes("symbolic link"), true);
  });
});

describe("ci-kit validate", () => {
  it("golden: valid, legacy (refused since 2.0), invalid and unparsable configs", async () => {
    const cases = {
      valid: STARTER[".github/ci-kit.json"],
      legacy: JSON.stringify({ jobs: { test: { paths: ["src/**"] } } }),
      invalid: JSON.stringify({ version: 1, jobs: { test: { paths: ["src/**"] } }, extra: true }),
      "cross-field": JSON.stringify({ version: 1, jobs: { test: { paths: ["a/**"] } }, alwaysRun: ["test"] }),
      "legacy-warning": JSON.stringify({ $schema: 5, jobs: { test: { paths: ["a/**"], workspaces: null } } }),
      "versioned-nested": JSON.stringify({ version: 1, jobs: { test: { paths: ["a/**"], bogus: 1 } } }),
      "not-json": "{",
    };
    const documents = {};
    for (const [name, text] of Object.entries(cases)) {
      const root = temp();
      mkdirSync(join(root, ".github"));
      writeFileSync(join(root, ".github/ci-kit.json"), text);
      const { code, json } = await capture(runValidate, { argv: ["--json"], root });
      assertContract("validate", json);
      assert.equal(code, json.ok ? EXIT.ok : EXIT.config, name);
      documents[name] =
        name === "not-json"
          ? { ...json, errors: json.errors.map((problem) => ({ ...problem, message: "<parser message>" })) }
          : json;
    }
    assertGolden("validate", documents);
  });

  it("exits 0, 2, 3 (invalid or missing) or 4 (unreadable)", () => {
    const root = gitRepository(STARTER);
    assert.equal(cli(["validate", "--root", root]).status, EXIT.ok);
    assert.match(
      cli(["validate", "--root", root]).stdout,
      /^validate: \.github\/ci-kit\.json is valid \(version 1\)\.$/m
    );
    assert.equal(cli(["validate", "--root", root, "--config", "../x.json"]).status, EXIT.usage);
    const missing = cli(["validate", "--root", root, "--config", "nope.json"]);
    assert.equal(missing.status, EXIT.config);
    assert.match(missing.stdout, /^::error file=nope\.json,title=ci-kit validate::there is no config here/m);
    // A config without version, which 2.0 refuses (#44): every schema problem is an error too.
    writeFileSync(join(root, "legacy.json"), JSON.stringify({ $schema: 5, jobs: { test: { paths: ["a/**"] } } }));
    const legacy = cli(["validate", "--root", root, "--config", "legacy.json"]);
    assert.equal(legacy.status, EXIT.config);
    assert.match(legacy.stdout, /^::error file=legacy\.json,title=ci-kit validate::\/\$schema: must be string$/m);
    assert.match(
      legacy.stdout,
      /^::error file=legacy\.json,title=ci-kit validate::version is required: .*ci-kit migrate/m
    );
    assert.doesNotMatch(legacy.stdout, /::warning/);
    writeFileSync(join(root, "nested.json"), JSON.stringify({ version: 1, jobs: { test: { paths: ["a/**"], x: 1 } } }));
    assert.match(
      cli(["validate", "--root", root, "--config", "nested.json"]).stdout,
      /^::error file=nested\.json,title=ci-kit validate::\/jobs\/test\/x: unknown key "x"$/m
    );
    writeFileSync(join(root, "bad.json"), '{"version":1,"jobs":{}}');
    const bad = cli(["validate", "--root", root, "--config", "bad.json"]);
    assert.equal(bad.status, EXIT.config);
    assert.match(bad.stdout, /jobs must name at least one planned job/);
    mkdirSync(join(root, "dir.json"));
    const unreadable = cli(["validate", "--root", root, "--config", "dir.json", "--json"]);
    assert.equal(unreadable.status, EXIT.environment);
    assertContract("validate", JSON.parse(unreadable.stdout));
  });
});

/**
 * The value `pointer` names in `value`, or undefined: a pointer must resolve, by RFC 6901. A
 * non-empty pointer starts with `/`, `~` is only `~0` or `~1`, and an array takes only a canonical
 * index in range (never `length`).
 */
function at(value, pointer) {
  if (pointer === "") return { value };
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return undefined;
  let current = value;
  for (const token of pointer
    .slice(1)
    .split("/")
    .map((t) => t.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(token) || Number(token) >= current.length) return undefined;
    } else if (current === null || typeof current !== "object" || !Object.hasOwn(current, token)) {
      return undefined;
    }
    current = current[token];
  }
  return { value: current };
}

describe("the pointer resolver these tests use", () => {
  it("holds pointers to RFC 6901", () => {
    assert.deepEqual(at({ a: ["x"] }, "/a/0"), { value: "x" });
    assert.deepEqual(at({ "a/b~": 1 }, "/a~1b~0"), { value: 1 });
    assert.equal(at({ a: [] }, "/a/length"), undefined);
    assert.equal(at({ a: ["x"] }, "/a/1"), undefined);
    assert.equal(at({ a: ["x", "y"] }, "/a/01"), undefined);
    assert.equal(at({ a: 1 }, "xa"), undefined);
    assert.equal(at({ "a~2": 1 }, "/a~2"), undefined);
  });
});

describe("ci-kit validate: JSON pointers (#16)", () => {
  const job = { paths: ["a/**"] };
  const cases = [
    [{ version: 1, jobs: { test: job }, extra: true }, ["/extra"]],
    [{ version: 1, jobs: { test: job }, alwaysRun: ["test"] }, ["/alwaysRun/0"]],
    // A name listed twice in one group: the second one is the one that failed.
    [{ version: 1, jobs: { test: job }, alwaysRun: ["build", "build"] }, ["/alwaysRun/1"]],
    [{ version: 1, jobs: { test: job }, release: { jobs: ["build", "build"] } }, ["/release/jobs/1"]],
    [{ version: 1, jobs: { test: job }, alwaysRun: ["build"], release: { jobs: ["build"] } }, ["/release/jobs/0"]],
    // A key that holds a dot is one token, and an array's length is no value in it.
    [
      { version: 1, jobs: { test: job }, workspaceInputs: { a: ["src/**"], "a.length": false } },
      ["/workspaceInputs/a.length", "/workspaceInputs/a.length"],
    ],
    [{ version: 1, jobs: { test: job }, release: { jobs: ["test"] } }, ["/release/jobs/0"]],
    [{ version: 1, jobs: { test: job }, planJob: "test" }, ["/planJob"]],
    [{ version: 1, jobs: { test: job }, resultJob: "test" }, ["/resultJob"]],
    [{ version: 1, jobs: { a: { workspaces: ["*"] }, b: { workspaces: ["*"] } } }, ["/jobs"]],
    [{ version: 1, jobs: { a: job }, release: { jobs: ["r"] }, manual: { jobs: ["q"] } }, ["/manual/jobs/0"]],
    [{ version: 1, jobs: { a: job }, components: ["node", "node"] }, ["/components/1"]],
    [{ version: 1, jobs: { a: { ...job, bogus: 1 } } }, ["/jobs/a/bogus", "/jobs/a/bogus"]],
    [{ version: 2, jobs: { a: job } }, ["/version", "/version"]],
    [{ version: 1, jobs: { a: job }, fullBranches: null }, ["/fullBranches", "/fullBranches"]],
    [{ version: 1, jobs: { "a/b~c": job } }, ["/jobs/a~1b~0c", ""]],
    // No version, which 2.0 refuses (#44): the whole document, by the schema and the validator.
    [{ jobs: { a: job } }, ["", ""]],
    [[], ["", ""]],
  ];
  for (const [config, pointers] of cases) {
    it(`${JSON.stringify(config).slice(0, 70)} → ${pointers.join(", ")}`, () => {
      const verdict = validateConfigText(JSON.stringify(config));
      assert.equal(verdict.ok, false);
      assert.deepEqual(
        verdict.errors.map((problem) => problem.pointer),
        pointers
      );
      for (const problem of verdict.errors) assert.ok(at(config, problem.pointer), `${problem.pointer} resolves`);
    });
  }

  it("names only places that exist, and the whole document for a message that names none", () => {
    assert.equal(validatorPointer('job id "x y" must be a workflow job id', { jobs: {} }), "");
    assert.equal(validatorPointer("jobs.gone must be an object", { jobs: {} }), "/jobs");
    assert.equal(validatorPointer('job "x" is in both jobs and alwaysRun', { jobs: {} }), "");
    assert.equal(validatorPointer('manual.jobs names "x", which isn\'t in release.jobs', {}), "");
    assert.equal(validatorPointer("!", {}), "");
  });

  it("points into the one anyOf branch a value's shape allows", () => {
    const branch = validateConfigText(JSON.stringify({ version: 1, jobs: { a: job }, manual: { pinnedSha: "yes" } }));
    assert.deepEqual(
      branch.errors.filter((problem) => problem.source === "schema"),
      [{ pointer: "/manual/pinnedSha", message: "must be boolean", source: "schema" }]
    );
    // A value of a type no branch takes: no branch is the one it meant.
    const neither = validateConfigText(JSON.stringify({ version: 1, jobs: { a: job }, manual: 5 }));
    assert.deepEqual(
      neither.errors.filter((problem) => problem.source === "schema"),
      [{ pointer: "/manual", message: "must match one of 2 alternatives", source: "schema" }]
    );
    assert.deepEqual(validateConfigText(JSON.stringify({ version: 1, jobs: { a: job }, manual: false })).errors, []);
  });

  it("checks a deep value and a long list without running out of stack", () => {
    const depth = 100000;
    const deep = `{"version":1,"jobs":{"a":{"paths":["a/**"]}},"manual":${'{"x":'.repeat(depth)}1${"}".repeat(depth)}}`;
    const verdict = validateConfigText(deep);
    assert.equal(verdict.ok, false);
    assert.deepEqual(
      verdict.errors.filter((problem) => problem.source === "schema"),
      [{ pointer: "/manual/x", message: 'unknown key "x"', source: "schema" }]
    );
    const long = validateConfigText(
      JSON.stringify({ version: 1, jobs: { a: job }, fullBranches: Array(200000).fill(1) })
    );
    assert.equal(long.ok, false);
    assert.equal(long.errors.filter((problem) => problem.source === "schema").length, 200000);
  });

  it("refuses a config without version, with every schema problem an error and no warning (2.0, #44)", () => {
    const legacy = validateConfigText(JSON.stringify({ $schema: 5, jobs: { a: job } }));
    assert.deepEqual(legacy, {
      ok: false,
      declaredVersion: null,
      errors: [
        { pointer: "", message: "must have version", source: "schema" },
        { pointer: "/$schema", message: "must be string", source: "schema" },
        { pointer: "", message: MISSING_VERSION, source: "validator" },
      ],
      warnings: [],
    });
    // A schema stricter than the validator: the versioned config fails on it alone.
    const schema = { type: "object", properties: { planJob: { const: "plan" } } };
    const versioned = validateConfigText(JSON.stringify({ version: 1, jobs: { a: job } }), { schema });
    assert.equal(versioned.ok, true);
    const stricter = validateConfigText(JSON.stringify({ version: 1, jobs: { a: job }, planJob: "x" }), { schema });
    assert.deepEqual(stricter, {
      ok: false,
      declaredVersion: null,
      errors: [{ pointer: "/planJob", message: 'must be "plan"', source: "schema" }],
      warnings: [],
    });
  });

  it("every released config validates once migrated, with no error and no warning", () => {
    for (const file of readdirSync(join(import.meta.dirname, "fixtures/compat")).filter((f) => f.endsWith(".json"))) {
      const text = readFileSync(join(import.meta.dirname, "fixtures/compat", file), "utf8");
      const raw = JSON.parse(text);
      if (!raw.config) continue;
      const verdict = validateConfigText(JSON.stringify(withVersion(raw.config)));
      assert.deepEqual([verdict.errors, verdict.warnings], [[], []], file);
      if (!Object.hasOwn(raw.config, "version")) {
        assert.equal(validateConfigText(JSON.stringify(raw.config)).ok, false, `${file} is refused unmigrated`);
      }
    }
  });
});

describe("ci-kit action pins", () => {
  const zero = "0".repeat(40);
  const sha = "a".repeat(40);
  it("reads uses: lines, not the text of a block scalar", () => {
    const text = [
      "jobs:",
      "  plan:",
      "    steps:",
      "      - run: |",
      `          echo "uses: alipajand/ci-kit/plan@${zero}"`,
      `          uses: alipajand/ci-kit/plan@${zero}`,
      "",
      `          uses: alipajand/ci-kit/plan@${zero}`,
      `      - uses: alipajand/ci-kit/plan@${sha} # v1.4.0`,
      "      - name: >-",
      `          uses: alipajand/ci-kit/lint@${zero}`,
      `        uses: alipajand/ci-kit/lint@${sha}`,
      "        with:",
      "          script: |2",
      `            uses: alipajand/ci-kit/result@${zero}`,
      "      - |",
      `        uses: alipajand/ci-kit/result@${zero}`,
      `      - uses: "alipajand/ci-kit/result@${sha}"`,
    ].join("\n");
    assert.deepEqual(
      findPins(text, isCiKitRepository).map((pin) => [pin.line, pin.path, pin.sha]),
      [
        [9, "/plan", sha],
        [12, "/lint", sha],
        [18, "/result", sha],
      ]
    );
  });
});

describe("ci-kit doctor", () => {
  it("golden: a starter repository with placeholder pins and no CODEOWNERS", async () => {
    const root = gitRepository(STARTER);
    const { code, json } = await capture(runDoctor, { argv: ["--json"], root, nodeVersion: "22.0.0" });
    assert.equal(code, EXIT.findings);
    assertContract("doctor", json);
    assertGolden("doctor", {
      ...json,
      checks: json.checks.map((check) => ({ ...check, detail: check.detail.replace(/[0-9a-f]{12}/, "<sha>") })),
    });
  });

  it("passes a repository pinned to one release, with owners and a verifier", () => {
    const sha = "a".repeat(40);
    const pinned = (text) => text.replaceAll("0".repeat(40), sha);
    const root = gitRepository({
      ...STARTER,
      ".github/workflows/ci.yml": pinned(STARTER[".github/workflows/ci.yml"]),
      ".github/workflows/ci-kit-verify.yml": pinned(templateText(".github/workflows/ci-kit-verify.yml")),
      ".github/CODEOWNERS": "* @owner\n",
    });
    const checks = Object.fromEntries(diagnose({ root, nodeVersion: "24.1.0" }).map((check) => [check.id, check]));
    for (const check of Object.values(checks)) assert.equal(check.status, "pass", `${check.id}: ${check.detail}`);
    assert.match(checks.pins.detail, /^6 ci-kit actions pinned to aaaaaaaaaaaa$/);
  });

  it("takes no pin comment as evidence of the plan step's release (#138)", () => {
    const workflow = STARTER[".github/workflows/ci.yml"];
    const PLACEHOLDER = `@${"0".repeat(40)} # vX.Y.Z: replace with a release tag or commit SHA`;
    const PLAN_INPUT =
      "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n";
    assert.ok(workflow.includes(PLACEHOLDER) && workflow.includes(PLAN_INPUT));
    const source = (text) =>
      diagnose({
        root: gitRepository({ ...STARTER, ".github/workflows/ci.yml": text, ".github/CODEOWNERS": "* @owner\n" }),
        nodeVersion: "24.1.0",
      }).find((check) => check.id === "config-source");
    const at = (sha, comment, text = workflow) => text.replaceAll(PLACEHOLDER, `@${sha} # ${comment}`);
    const V190 = "997561f9956683ba732f400d56f2048efc3fd2e3";
    const omitted = workflow.replace(PLAN_INPUT, "");
    // v1.9.0's commit commented as 2.0 runs v1.9.0, whose default is the pull request's own config.
    const misled = source(at(V190, "v2.0.0", omitted));
    assert.equal(misled.status, "warn", misled.detail);
    assert.match(misled.detail, /pinned to a 1\.x release/);
    // A commit ci-kit doesn't know, commented as 2.0: not known, never a pass.
    const claimed = source(at("a".repeat(40), "v2.0.0", omitted));
    assert.equal(claimed.status, "warn", claimed.detail);
    assert.match(claimed.detail, /its pin is no release ci-kit knows by its commit/);
    // v1.3.0's commit has no config-source input, whatever the step and the comment say.
    const old = source(at("6522385e29306252a8c6cf22b91a38eadf976a70", "v1.9.0"));
    assert.equal(old.status, "warn", old.detail);
    assert.match(old.detail, /before 1\.4\.0/);
    // Controls: `base` written out on v1.9.0's commit is confirmed; on an unknown commit it passes
    // and says the release isn't confirmed.
    assert.deepEqual(
      { ...source(at(V190, "v1.9.0")) },
      { id: "config-source", status: "pass", detail: "the plan step reads the config from the base" }
    );
    // A local `./plan` wrapper that omits the input may run any release (#138 final review).
    const wrapper = source(omitted.replace(/alipajand\/ci-kit\/plan@[0-9a-f]{40}[^\n]*/, "./plan"));
    assert.equal(wrapper.status, "warn", wrapper.detail);
    assert.match(wrapper.detail, /may wrap any release/);
    const unconfirmed = source(at("a".repeat(40), "v2.0.0"));
    assert.equal(unconfirmed.status, "pass");
    assert.match(unconfirmed.detail, /isn't confirmed/);
  });

  it("fails an old Node.js, a broken config, unpinned and mixed pins; warns on governance gaps", () => {
    const workflow = STARTER[".github/workflows/ci.yml"];
    const at = (results) => Object.fromEntries(results.map((check) => [check.id, check]));
    const mixed = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/workflows/ci.yml": workflow
            .replace("0".repeat(40), "a".repeat(40))
            .replaceAll("0".repeat(40), "b".repeat(40)),
          CODEOWNERS: "* @a\n.github/ @\n.github/ci-kit.json\n",
        }),
        nodeVersion: "20.9.0",
      })
    );
    assert.equal(mixed.node.status, "fail");
    assert.equal(mixed.pins.status, "warn");
    assert.match(mixed.pins.detail, /2 different releases/);
    assert.equal(mixed.codeowners.status, "warn");
    assert.match(mixed.codeowners.detail, /gives no owner to \.github\/ci-kit\.json/);
    const unpinned = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/workflows/ci.yml": workflow.replace(`plan@${"0".repeat(40)}`, "plan@v1"),
        }),
      })
    );
    assert.equal(unpinned.pins.status, "fail");
    assert.match(
      unpinned.pins.detail,
      /not pinned to a full commit SHA or a ci-kit release tag this ci-kit knows \(\.github\/workflows\/ci\.yml:\d+\)/
    );
    // Every ci-kit pin at one release: by an exact tag ci-kit knows, or by that tag and its commit.
    const allAt = (ref) => workflow.replace(/(alipajand\/ci-kit\/[a-z-]+)@\S+(?: #.*)?$/gm, `$1@${ref}`);
    const byTag = at(diagnose({ root: gitRepository({ ...STARTER, ".github/workflows/ci.yml": allAt("v1.9.0") }) }));
    assert.equal(byTag.pins.status, "pass", byTag.pins.detail);
    assert.match(byTag.pins.detail, /pinned to release v1\.9\.0/);
    const both = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/workflows/ci.yml": allAt("v1.9.0").replace(
            "plan@v1.9.0",
            "plan@997561f9956683ba732f400d56f2048efc3fd2e3 # v1.9.0"
          ),
        }),
      })
    );
    assert.equal(both.pins.status, "pass", both.pins.detail);
    // A later tag, or v1.8.0 beside v1.9.0, isn't one release ci-kit knows.
    const later = at(diagnose({ root: gitRepository({ ...STARTER, ".github/workflows/ci.yml": allAt("v99.0.0") }) }));
    assert.equal(later.pins.status, "fail");
    const two = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/workflows/ci.yml": allAt("v1.9.0").replace("plan@v1.9.0", "plan@v1.8.0"),
        }),
      })
    );
    assert.equal(two.pins.status, "warn");
    // The config's lint.requireSha takes no tag.
    const strictConfig = JSON.parse(STARTER[".github/ci-kit.json"]);
    strictConfig.lint = { ...strictConfig.lint, requireSha: true };
    const strict = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/ci-kit.json": JSON.stringify(strictConfig),
          ".github/workflows/ci.yml": allAt("v1.9.0"),
        }),
      })
    );
    assert.equal(strict.pins.status, "fail");
    assert.match(strict.pins.detail, /lint\.requireSha/);
    const broken = at(diagnose({ root: gitRepository({ ".github/ci-kit.json": "{" }) }));
    assert.equal(broken.config.status, "fail");
    assert.equal(broken.workflow.status, "fail");
    assert.equal(broken.pins.status, "warn");
    assert.equal(broken["config-source"].status, "warn");
    const none = at(diagnose({ root: temp() }));
    assert.match(none.config.detail, /ci-kit init writes one/);
    // No commit for the plan to compare: a failure, as the README says.
    assert.equal(none.git.status, "fail");
    const uncommitted = temp();
    execFileSync("git", ["init", "-q"], { cwd: uncommitted });
    assert.equal(at(diagnose({ root: uncommitted })).git.status, "fail");
    // config-source is the plan step's own input: the same words in a run block don't count.
    const decoy = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/workflows/ci.yml": workflow
            .replaceAll("config-source: base", "config-source: workspace")
            .replace(
              "    steps:\n",
              "    steps:\n      - run: |\n          cat <<'EOF'\n          config-source: base\n          EOF\n"
            ),
        }),
      })
    );
    assert.equal(decoy["config-source"].status, "warn");
    assert.match(decoy["config-source"].detail, /reads the pull request's own config/);
    const noPlanStep = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/workflows/ci.yml": workflow.replace(/ci-kit\/plan@/g, "ci-kit/other@"),
        }),
      })
    );
    assert.equal(noPlanStep["config-source"].status, "warn");
    assert.match(noPlanStep["config-source"].detail, /has no ci-kit plan step/);
    const workspaceSource = at(
      diagnose({
        root: gitRepository({
          ...STARTER,
          ".github/workflows/ci.yml": workflow.replaceAll("config-source: base", "config-source: workspace"),
        }),
      })
    );
    assert.equal(workspaceSource["config-source"].status, "warn");
    // An omitted input is the pinned release's default, not this ci-kit's: base on a known 2.x commit, the pull
    // request's own config in 1.x, and unknown when the pin names no release (#138 review).
    const omitted = (comment) =>
      at(
        diagnose({
          root: gitRepository({
            ...STARTER,
            ".github/workflows/ci.yml": workflow
              .replace(/^ +config-source: base\n/gm, "")
              .replaceAll("# vX.Y.Z: replace with a release tag or commit SHA", comment),
          }),
        })
      )["config-source"];
    // A `# v2.0.0` comment on a commit ci-kit doesn't know is a claim, not evidence (#138).
    assert.equal(omitted("# v2.0.0").status, "warn");
    assert.match(omitted("# v2.0.0").detail, /its pin is no release ci-kit knows by its commit/);
    assert.equal(omitted("# v1.9.0").status, "warn");
    assert.match(omitted("# v1.9.0").detail, /pinned to a 1\.x release, which reads the pull request's own config/);
    assert.equal(omitted("# a release").status, "warn");
    assert.match(
      omitted("# a release").detail,
      /its pin is no release ci-kit knows by its commit .*so its default isn't known/
    );
    // The input's name whatever its case, and a release that has no such input (#138 second review).
    const written = (to, comment) =>
      at(
        diagnose({
          root: gitRepository({
            ...STARTER,
            ".github/workflows/ci.yml": workflow
              .replaceAll("config-source: base", to)
              .replaceAll("# vX.Y.Z: replace with a release tag or commit SHA", comment),
          }),
        })
      )["config-source"];
    assert.equal(written("Config-Source: workspace", "# v2.0.0").status, "warn");
    assert.match(written("Config-Source: workspace", "# v2.0.0").detail, /reads the pull request's own config/);
    assert.equal(written("config-source: base", "# v1.3.2").status, "warn");
    assert.match(
      written("config-source: base", "# v1.3.2").detail,
      /a release before 1\.4\.0, which has no config-source input/
    );
    assert.equal(written("config-source: base", "# v1.4.0").status, "pass");
    // An input ci-kit can't read with certainty is never a pass: a spaced key, an expression.
    for (const written of ["config-source : base", "config-source: ${{ vars.SOURCE }}"]) {
      const unread = at(
        diagnose({
          root: gitRepository({
            ...STARTER,
            ".github/workflows/ci.yml": workflow.replaceAll("config-source: base", written),
          }),
        })
      )["config-source"];
      assert.equal(unread.status, "warn", written);
      assert.match(unread.detail, /can't read the plan step's config-source with certainty/, written);
    }
  });

  it("exits 0, 1, 2 or 4 (no root)", () => {
    const sha = "a".repeat(40);
    const good = gitRepository({
      ...STARTER,
      ".github/workflows/ci.yml": STARTER[".github/workflows/ci.yml"].replaceAll("0".repeat(40), sha),
    });
    const ok = cli(["doctor", "--root", good]);
    assert.equal(ok.status, EXIT.ok, ok.stdout);
    assert.match(ok.stdout, /^doctor: no check failed, 2 warning\(s\)\.$/m);
    assert.equal(cli(["doctor", "--root", gitRepository(STARTER)]).status, EXIT.findings);
    assert.equal(cli(["doctor", "--config", "/abs.json"]).status, EXIT.usage);
    const gone = cli(["doctor", "--root", join(temp(), "nope"), "--json"]);
    assert.equal(gone.status, EXIT.environment);
    assertContract("doctor", JSON.parse(gone.stdout));
    assert.equal(cli(["doctor", "--root", join(temp(), "nope")]).status, EXIT.environment);
  });
});

describe("ci-kit explain", () => {
  const checkout = () =>
    pullRequestCheckout({
      "packages/shared/src/util.ts": "export const changed = 1;\n",
      "db/migrations/2.sql": "select 2;\n",
    });

  it("golden: a shared package change traced to the jobs it selects", async () => {
    const { root, base, head } = checkout();
    const { code, json } = await capture(runExplain, { argv: ["--base", base, "--head", head, "--json"], root });
    assert.equal(code, EXIT.ok);
    assertContract("explain", json);
    assert.equal(json.mode, "impact");
    // The explanation agrees with the plan: a job runs exactly when something selects it.
    for (const job of json.jobs) assert.equal(job.runs, job.workspaces.length > 0 || job.files.length > 0, job.id);
    assertGolden("explain", { ...json, base: "<base>", head: "<head>" });
  });

  it("says when the mode alone decides, and prints the trace as text", async () => {
    const { root, base, head } = checkout();
    const full = await capture(runExplain, {
      argv: ["--base", base, "--head", head, "--branch", "main", "--json"],
      root,
    });
    assert.equal(full.json.mode, "full");
    for (const job of full.json.jobs) assert.equal(job.reason, "the plan is full: pull request into main");
    const text = await capture(runExplain, { argv: ["--base", base, "--head", head, "--label", "x"], root });
    assert.match(text.out, /^mode impact: affects /m);
    assert.match(text.out, /^affected @acme\/shared: owns packages\/shared\/src\/util\.ts$/m);
    assert.match(text.out, /^affected api: its workspaceInputs match db\/migrations\/2\.sql$/m);
    assert.match(text.out, /^job migrations: runs \(1 changed file\(s\) match its paths\)$/m);
    assert.match(text.out, /^always-run build: /m);
    const unplaced = pullRequestCheckout({ "tools/x.sh": "echo\n" });
    const out = await capture(runExplain, {
      argv: ["--base", unplaced.base, "--head", unplaced.head],
      root: unplaced.root,
    });
    assert.match(out.out, /^unplaced tools\/x\.sh: no workspace, input or job path$/m);
  });

  it("exits 0, 2 (usage), 3 (config) or 4 (git can't resolve or compare)", () => {
    const { root, base, head } = checkout();
    assert.equal(cli(["explain", "--root", root, "--base", base, "--head", head]).status, EXIT.ok);
    assert.equal(cli(["explain", "--root", root]).status, EXIT.usage);
    assert.equal(cli(["explain", "--root", root, "--base", "-x"]).status, EXIT.usage);
    assert.equal(cli(["explain", "--root", root, "--base", base, "--branch", "a b"]).status, EXIT.usage);
    assert.equal(cli(["explain", "--root", root, "--base", base, "--label", "x".repeat(51)]).status, EXIT.usage);
    assert.equal(cli(["explain", "--root", root, "--base", base, "--config", "../c.json"]).status, EXIT.usage);
    const config = cli(["explain", "--root", root, "--base", base, "--config", "none.json", "--json"]);
    assert.equal(config.status, EXIT.config);
    assertContract("explain", JSON.parse(config.stdout));
    // A config that is there but can't be read is an I/O error; one that doesn't parse is a config error.
    mkdirSync(join(root, "dir.json"));
    const unreadable = cli(["explain", "--root", root, "--base", base, "--config", "dir.json", "--json"]);
    assert.equal(unreadable.status, EXIT.environment);
    assert.match(JSON.parse(unreadable.stdout).error, /^can't read dir\.json \(dir\.json isn't a regular file\)$/);
    writeFileSync(join(root, "bad.json"), "{");
    assert.equal(cli(["explain", "--root", root, "--base", base, "--config", "bad.json"]).status, EXIT.config);
    const unknown = cli(["explain", "--root", root, "--base", "no-such-ref", "--json"]);
    assert.equal(unknown.status, EXIT.environment);
    assert.match(JSON.parse(unknown.stdout).error, /can't resolve --base/);
    assert.equal(cli(["explain", "--root", root, "--base", base, "--head", "no-such-ref"]).status, EXIT.environment);
  });

  describe("across ecosystems (#19)", () => {
    const MIXED = join(migratedFixture("ecosystems"), "mixed");
    const mixedConfig = JSON.parse(readFileSync(join(MIXED, ".github/ci-kit.json"), "utf8"));
    const explainMixed = async (changes, options) => {
      const { root, base, head } = pullRequestCheckout(changes, { fixture: MIXED, ...options });
      const result = await capture(runExplain, { argv: ["--base", base, "--head", head, "--json"], root });
      const text = await capture(runExplain, { argv: ["--base", base, "--head", head], root });
      rmSync(root, { recursive: true, force: true });
      assert.equal(result.code, EXIT.ok);
      assertContract("explain", result.json);
      return { json: result.json, out: text.out };
    };

    it("traces declared and derived edges, with their kind, as the plan follows them", async () => {
      const { json, out } = await explainMixed({ "libs/common/common.go": "package common\n\n// changed\n" });
      assert.equal(json.mode, "impact");
      for (const job of json.jobs) assert.equal(job.runs, job.workspaces.length > 0, job.id);
      assert.deepEqual(
        json.jobs.map((job) => [job.id, job.runs]),
        [
          ["test-go", true],
          ["build-image", true],
          ["plan-infra", true],
          ["test-web", true],
        ]
      );
      const by = Object.fromEntries(json.affected.map(({ name, ...cause }) => [name, cause]));
      assert.deepEqual(by["example.com/mixed/common"], { via: "file", file: "libs/common/common.go" });
      // A manifest's edge (go.mod) has no kind; a declared or derived one says which.
      assert.deepEqual(by["example.com/mixed/api"], { via: "dependency", on: "example.com/mixed/common" });
      assert.deepEqual(by["@mixed/client"], { via: "dependency", on: "example.com/mixed/api", kind: "generated" });
      assert.deepEqual(by["infra/lambda"], { via: "dependency", on: "api", kind: "runtime" });
      // The image builds libs/common, so its component owns the changed file.
      assert.deepEqual(by.api, { via: "file", file: "libs/common/common.go" });
      assert.deepEqual(by["@mixed/app"], { via: "dependency", on: "@mixed/client" });
      assert.match(out, /^affected infra\/lambda: depends on api \(runtime\)$/m);
      assert.match(out, /^affected @mixed\/app: depends on @mixed\/client$/m);
    });

    it("gives a derived edge's kind, and follows derived edges only with crossEcosystemEdges, as the plan does", () => {
      const graph = [
        { name: "image", ecosystem: "docker", dir: "svc", deps: [] },
        { name: "svc/x", ecosystem: "go", dir: "svc/x", deps: ["lib"] },
        { name: "lib", ecosystem: "go", dir: "lib", deps: [] },
      ];
      const config = (extra) =>
        normalizeConfig({ version: 1, components: ["go", "docker"], jobs: { all: { workspaces: ["*"] } }, ...extra });
      const derived = affectedCauses(config({ crossEcosystemEdges: true }), ["lib/a.go"], graph);
      assert.deepEqual(Object.fromEntries(derived), {
        lib: { via: "file", file: "lib/a.go" },
        "svc/x": { via: "dependency", on: "lib" },
        image: { via: "dependency", on: "svc/x", kind: "build" },
      });
      // Off by default, as in the plan: the image isn't affected.
      assert.deepEqual([...affectedCauses(config({}), ["lib/a.go"], graph).keys()], ["lib", "svc/x"]);
    });

    it("traces a root file a component reads, and its declared dependents, as the plan does", () => {
      // compose.yaml is one of the image's inputs, and another job's paths place it, so the plan
      // stays impact; the client, declared to depend on the image, runs.
      const graph = [
        { name: "api", ecosystem: "docker", dir: "svc", deps: [], inputs: ["compose.yaml"] },
        { name: "client", ecosystem: "node", dir: "web", deps: [] },
      ];
      const config = normalizeConfig({
        version: 1,
        components: ["docker", "node"],
        workspaceDependencies: { client: [{ on: "api", kind: "runtime" }] },
        jobs: { "test-client": { workspaces: ["client"] }, compose: { paths: ["compose.yaml"] } },
      });
      const changedFiles = ["compose.yaml"];
      const plan = planJobs(config, { event: "pull_request", baseRef: "x", changedFiles, workspaces: graph });
      assert.equal(plan.mode, "impact");
      assert.equal(plan.jobs["test-client"], true);
      const causes = affectedCauses(config, changedFiles, graph);
      assert.deepEqual(Object.fromEntries(causes), {
        api: { via: "reads", file: "compose.yaml" },
        client: { via: "dependency", on: "api", kind: "runtime" },
      });
      const jobs = explainPlan(config, { plan, changedFiles, causes });
      for (const job of jobs) assert.equal(job.runs, job.workspaces.length > 0 || job.files.length > 0, job.id);
      assert.deepEqual(jobs.find((job) => job.id === "test-client").workspaces, ["client"]);
    });

    it("says why an uncertain name is affected", async () => {
      const config = { ...mixedConfig, workspaceDependencies: { "infra/lambda": ["ghost"] } };
      const { json, out } = await explainMixed(
        { "web/client/index.js": "export const changed = 1;\n" },
        { onBase: { ".github/ci-kit.json": `${JSON.stringify(config, null, 2)}\n` } }
      );
      const reason = `workspaceDependencies: "ghost" names nothing in the base's graph`;
      assert.match(json.reason, /; uncertain: infra\/lambda /);
      assert.deepEqual(
        json.affected.find((item) => item.name === "infra/lambda"),
        { name: "infra/lambda", via: "uncertain", reason }
      );
      assert.equal(json.jobs.find((job) => job.id === "plan-infra").runs, true);
      for (const job of json.jobs) assert.equal(job.runs, job.workspaces.length > 0, job.id);
      assert.match(
        out,
        /^affected infra\/lambda: uncertain, so every change affects it: workspaceDependencies: "ghost" /m
      );
    });
  });

  it("plans as the plan action would for the same pull request", async () => {
    const { root, base, head } = checkout();
    const { json } = await capture(runExplain, { argv: ["--base", base, "--head", head, "--json"], root });
    const { computePlan } = await import("../src/commands.mjs");
    const { loadConfig } = await import("../src/config.mjs");
    const { runContext } = await import("../src/github.mjs");
    const payload = pr(base, head);
    const context = runContext({ GITHUB_EVENT_NAME: "pull_request" }, payload);
    const { plan } = await computePlan({
      root,
      config: loadConfig(root),
      context,
      payload,
      checkConflict: false,
      say: () => {},
    });
    assert.equal(json.mode, plan.mode);
    assert.deepEqual(Object.fromEntries(json.jobs.map((job) => [job.id, job.runs])), plan.jobs);
    rmSync(root, { recursive: true, force: true });
  });
});

// #106, P3: the CLI's own reads of the checkout go through the component reader, as the plan's
// do: a symbolic link on the path, a file that isn't regular or one over the cap isn't read.
describe("the CLI commands' checkout reads (#106, P3)", () => {
  const LEGACY = JSON.stringify({ jobs: { test: { paths: ["src/**"] } } });
  // 2.0 refuses a config without version, so the control that loads names it.
  const VERSIONED = JSON.stringify({ version: 1, jobs: { test: { paths: ["src/**"] } } });

  it("validate refuses a config that is a symbolic link, or over the cap, as an I/O error, never reading it", () => {
    const outside = temp();
    writeFileSync(join(outside, "ci-kit.json"), LEGACY);
    const root = temp();
    symlinkSync(join(outside, "ci-kit.json"), join(root, "linked.json"));
    const linked = cli(["validate", "--root", root, "--config", "linked.json", "--json"]);
    assert.equal(linked.status, EXIT.environment);
    assert.match(JSON.parse(linked.stdout).errors[0].message, /symbolic link/);
    writeFileSync(join(root, "big.json"), `${LEGACY}${" ".repeat(1024 * 1024)}`);
    assert.equal(cli(["validate", "--root", root, "--config", "big.json"]).status, EXIT.environment);
    writeFileSync(join(root, "plain.json"), VERSIONED);
    assert.equal(cli(["validate", "--root", root, "--config", "plain.json"]).status, EXIT.ok);
    assert.equal(cli(["validate", "--root", root, "--config", "none.json"]).status, EXIT.config);
  });

  // readTarget, the read migrate, upgrade, init and generate plan from: bounded like every other
  // checkout read, so a FIFO can't hang a command and a huge file isn't read whole.
  it("readTarget refuses a link, a directory, a FIFO and an oversized file, and reads a missing one as null", () => {
    const outside = temp();
    writeFileSync(join(outside, "x.json"), "{}");
    const root = temp();
    symlinkSync(join(outside, "x.json"), join(root, "linked.json"));
    mkdirSync(join(root, "dir.json"));
    writeFileSync(join(root, "big.json"), " ".repeat(1024 * 1024 + 1));
    writeFileSync(join(root, "plain.json"), "{}\n");
    for (const path of ["linked.json", "dir.json", "big.json"]) {
      assert.throws(() => readTarget(root, path), { code: "EUNSAFE" }, path);
    }
    assert.equal(readTarget(root, "plain.json"), "{}\n");
    // The cap is inclusive: exactly 1 MiB is read (#134 review).
    writeFileSync(join(root, "edge.json"), " ".repeat(1024 * 1024));
    assert.equal(readTarget(root, "edge.json").length, 1024 * 1024);
    assert.equal(readTarget(root, "none.json"), null);
    assert.equal(readTarget(root, "none/deeper.json"), null);
    assert.equal(readTarget(join(root, "not-yet"), "a.json"), null);
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [join(root, "fifo.json")]);
      assert.throws(() => readTarget(root, "fifo.json"), { code: "EUNSAFE" });
      // migrate stops with an I/O error on a FIFO config instead of blocking on it.
      mkdirSync(join(root, ".github"));
      execFileSync("mkfifo", [join(root, ".github", "ci-kit.json")]);
      const migrated = cli(["migrate", "--root", root], { timeout: 20000 });
      assert.equal(migrated.status, EXIT.environment, migrated.stderr);
    }
  });

  it("explain refuses a linked config as an I/O error", () => {
    const outside = temp();
    writeFileSync(join(outside, "ci-kit.json"), LEGACY);
    const root = gitRepository({ "src/a.js": "1\n" });
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    symlinkSync(join(outside, "ci-kit.json"), join(root, "linked.json"));
    const linked = cli(["explain", "--root", root, "--base", base, "--config", "linked.json", "--json"]);
    assert.equal(linked.status, EXIT.environment);
    assert.match(
      JSON.parse(linked.stdout).error,
      /^can't read linked\.json \(linked\.json is or passes through a symbolic link\)$/
    );
  });

  it("doctor warns for a linked CODEOWNERS instead of matching the link's target", () => {
    const outside = temp();
    writeFileSync(join(outside, "CODEOWNERS"), "* @someone\n");
    const root = gitRepository({ ".github/ci-kit.json": LEGACY });
    symlinkSync(join(outside, "CODEOWNERS"), join(root, ".github/CODEOWNERS"));
    const codeowners = () => diagnose({ root }).find((check) => check.id === "codeowners");
    assert.equal(codeowners().status, "warn");
    assert.match(codeowners().detail, /^can't read \.github\/CODEOWNERS \(.*symbolic link\)$/);
    rmSync(join(root, ".github/CODEOWNERS"));
    writeFileSync(join(root, ".github/CODEOWNERS"), "* @someone\n");
    assert.equal(codeowners().status, "pass");
  });

  it("doctor refuses a dangling linked config or CODEOWNERS, rather than reading it as absent (#134 review)", () => {
    const root = gitRepository({ ".github/ci-kit.json": LEGACY, CODEOWNERS: "* @someone\n" });
    const check = (id) => diagnose({ root }).find((item) => item.id === id);
    symlinkSync(join(temp(), "gone"), join(root, ".github/CODEOWNERS"));
    // GitHub reads .github/CODEOWNERS first: the root file mustn't stand in for a broken one.
    assert.equal(check("codeowners").status, "warn");
    assert.match(check("codeowners").detail, /^can't read \.github\/CODEOWNERS/);
    rmSync(join(root, ".github/ci-kit.json"));
    symlinkSync(join(temp(), "gone.json"), join(root, ".github/ci-kit.json"));
    assert.equal(check("config").status, "fail");
    assert.doesNotMatch(check("config").detail, /ci-kit init writes one/);
  });
});
