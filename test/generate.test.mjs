// ci-kit generate (src/generate.mjs): the golden workflow for each fixture repository, the
// rules every generated workflow keeps (ci-kit lint, the reviewed pins, a failing step where
// generate can't know a command), and the file handling (dry run, --write never overwrites, a
// second run is a no-op). `UPDATE_GOLDEN=1 node --test test/generate.test.mjs` rewrites the
// golden files under test/fixtures/generate/; review the diff before committing it. CI runs
// actionlint and zizmor on those files too.

import assert from "node:assert/strict";
import { OWN_TAG } from "../src/pins.mjs";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXIT, unifiedDiff } from "../src/cli.mjs";
import { parseConfig } from "../src/config.mjs";
import {
  CONTRACT,
  GENERATE_USAGE,
  generateFiles,
  loadPins,
  PIN_TABLE,
  readConfigFile,
  renderWorkflow,
  runGenerate,
} from "../src/generate.mjs";
import { evaluateTemplate, literal, OPAQUE } from "../src/expression.mjs";
import { lintWorkflow } from "../src/lint.mjs";
import { verifyAllSucceeded, verifyResults } from "../src/result.mjs";
import { assertContract, assertGolden } from "./cli-helpers.mjs";
import { migratedFixture } from "./helpers.mjs";
import { loadSchema, unknownKeywords, validate } from "./json-schema.mjs";

const ROOT = join(import.meta.dirname, "..");
const FIXTURES = join(ROOT, "test/fixtures");
const GOLDEN = join(FIXTURES, "generate");
const BIN = join(ROOT, "bin/ci-kit.mjs");
const SCHEMA = loadSchema("ci-kit.generate.v1.json");

// The fixture repositories, as [golden name, directory]. ambiguous is broken on purpose (an
// unknown config key) and is checked on its own below. wiring holds configs that set `manual`,
// `remerge` or both (#169).
const BROKEN = new Set(["discover/trees/ambiguous"]);
const REPOSITORIES = ["discover/trees", "ecosystems", "wiring"].flatMap((group) =>
  readdirSync(migratedFixture(group), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !BROKEN.has(`${group}/${entry.name}`))
    .map((entry) => entry.name)
    .sort()
    .map((name) => [`${group.split("/").at(-1)}-${name}`, join(migratedFixture(group), name)])
);

/** Runs `ci-kit generate` in process: { code, out, err } with the lines joined. */
function run(argv, root = ROOT) {
  const out = [];
  const err = [];
  const code = runGenerate({ argv, root, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A copy of `dir` in a temporary directory, without its workflows when `bare`. */
function copy(dir, { bare = false } = {}) {
  const to = join(mkdtempSync(join(tmpdir(), "ci-kit-generate-")), "repo");
  cpSync(dir, to, { recursive: true, verbatimSymlinks: true });
  if (bare) {
    rmSync(join(to, ".github/workflows"), { recursive: true, force: true });
  }
  return to;
}

const workflowOf = (generated) => generated.files.find((file) => file.path.startsWith(".github/workflows/"));
const configOf = (generated, dir) => {
  const derived = generated.files.find((file) => file.path === generated.config.path);
  return parseConfig(derived ? derived.content : readFileSync(join(dir, generated.config.path), "utf8"));
};

// The template's pin for each action: `uses: <action>@<sha> # <comment>`.
const TEMPLATE_PINS = new Map(
  [
    ...readFileSync(join(ROOT, "templates/.github/workflows/ci.yml"), "utf8").matchAll(/uses: (\S+)@(\S+) # (.+)$/gm),
  ].map(([, action, sha, comment]) => [action, { sha, comment }])
);

describe("ci-kit generate: the golden workflows", () => {
  for (const [name, dir] of REPOSITORIES) {
    it(`generates ${name}`, () => {
      const generated = generateFiles(dir);
      const workflow = workflowOf(generated);
      const goldens = [[`${name}.yml`, workflow.content]];
      if (generated.config.source === "derived") {
        goldens.push([
          `${name}.ci-kit.json`,
          generated.files.find((file) => file.path === generated.config.path).content,
        ]);
      }
      for (const [file, text] of goldens) {
        const golden = join(GOLDEN, file);
        if (process.env.UPDATE_GOLDEN) {
          mkdirSync(GOLDEN, { recursive: true });
          writeFileSync(golden, text);
        }
        assert.equal(text, readFileSync(golden, "utf8"), file);
      }
      if (generated.config.source === "file") {
        assert.ok(!existsSync(join(GOLDEN, `${name}.ci-kit.json`)), `${name}: a stale derived config`);
      }
    });
  }

  it("has a golden for each fixture repository and nothing else", () => {
    const expected = REPOSITORIES.flatMap(([name, dir]) =>
      generateFiles(dir).config.source === "derived" ? [`${name}.ci-kit.json`, `${name}.yml`] : [`${name}.yml`]
    ).sort();
    assert.deepEqual(readdirSync(GOLDEN).sort(), expected);
  });

  it("is deterministic: the same files twice, with no timestamp", () => {
    for (const [, dir] of REPOSITORIES) {
      assert.deepEqual(generateFiles(dir), generateFiles(dir));
    }
    for (const file of readdirSync(GOLDEN)) {
      assert.doesNotMatch(readFileSync(join(GOLDEN, file), "utf8"), /\b20\d\d-\d\d-\d\d/, file);
    }
  });
});

describe("ci-kit generate: every generated workflow", () => {
  const pins = loadPins();

  for (const [name, dir] of REPOSITORIES) {
    it(`${name} passes ci-kit lint with its config`, () => {
      const generated = generateFiles(dir);
      const config = configOf(generated, dir);
      const workflow = workflowOf(generated);
      assert.equal(workflow.path, config.workflow);
      assert.deepEqual(lintWorkflow(workflow.path, workflow.content, config), []);
    });

    it(`${name} uses only the reviewed pins`, () => {
      const text = workflowOf(generateFiles(dir)).content;
      const uses = [...text.matchAll(/^\s*(?:- )?uses: (.*)$/gm)].map(([, value]) => value);
      assert.ok(uses.length > 0);
      for (const value of uses) {
        // ci-kit's own actions: this release's tag, exactly, and nothing else of alipajand/ci-kit.
        if (value.startsWith("alipajand/ci-kit/")) {
          assert.match(
            value,
            new RegExp(`^alipajand/ci-kit/(plan|result|merge-conflict|lint)@${OWN_TAG.replaceAll(".", "\\.")}$`),
            name
          );
          continue;
        }
        const [, action, sha, comment] = value.match(/^(\S+)@([0-9a-f]{40}) # (.+)$/) ?? [];
        assert.ok(action, `${name}: ${value} isn't pinned by full SHA with a comment`);
        assert.deepEqual({ sha, comment }, pins[action], `${name}: ${action}`);
      }
      assert.doesNotMatch(text, /\bdocker:\/\//);
    });

    it(`${name} gives every step it couldn't write one that fails`, () => {
      const text = workflowOf(generateFiles(dir)).content;
      const steps = text.split(/\n(?= {6}- name: )/);
      for (const step of steps.filter((part) => /^ {6}- name: .*\(not generated\)/m.test(part))) {
        assert.match(step, /echo "::error::ci-kit generate [^"]+"\n {10}exit 1(\n|$)/, step);
      }
      // Each test step runs a command, never nothing.
      for (const step of steps.filter((part) => /^ {6}- name: Test /m.test(part))) {
        assert.match(step, /run: \|\n {10}\S/, step);
      }
    });
  }

  it("fails a step for each component without a test command (docker has none)", () => {
    const text = workflowOf(generateFiles(join(migratedFixture("discover/trees"), "docker"))).content;
    assert.equal(text.match(/^ {6}- name: .*\(not generated\)$/gm).length, 3);
    assert.equal(text.match(/^ {10}exit 1$/gm).length, 3);
    assert.doesNotMatch(text, /- name: Test [^\n]*\n {8}run: \|\n {10}(?!echo)/);
  });

  it("fails the install step for a package manager without a reviewed one", () => {
    for (const manager of ["bun", "yarn"]) {
      const generated = generateFiles(join(migratedFixture("discover/trees"), manager));
      assert.match(
        workflowOf(generated).content,
        /- name: Install dependencies \(not generated\)\n {8}run: \|\n {10}echo "::error::ci-kit generate has no reviewed install step/
      );
      assert.ok(generated.notes.some((note) => note.includes(`${manager}: no reviewed install step`)));
    }
  });
});

describe("ci-kit generate: the pin table", () => {
  it("pins every action by full SHA, each the template uses equal to the template's pin", () => {
    const pins = loadPins();
    assert.deepEqual(Object.keys(pins).sort(), Object.keys(pins));
    for (const [action, pin] of Object.entries(pins)) {
      assert.match(pin.sha, /^[0-9a-f]{40}$/);
      if (TEMPLATE_PINS.has(action)) {
        assert.deepEqual(pin, TEMPLATE_PINS.get(action), action);
      } else {
        // A setup action only generated workflows use: pinned to its release tag's commit.
        assert.match(pin.comment, /^v\d+\.\d+\.\d+$/, action);
      }
    }
    assert.deepEqual(
      Object.keys(pins).filter((action) => !TEMPLATE_PINS.has(action)),
      ["astral-sh/setup-uv", "hashicorp/setup-terraform", "opentofu/setup-opentofu"]
    );
  });

  it("rejects a malformed table", () => {
    const table = (actions) => JSON.stringify({ actions });
    const good = { sha: "a".repeat(40), comment: "v1.0.0" };
    for (const actions of [
      { "actions/checkout": { sha: "v4", comment: "v4" } },
      { "actions/checkout": { sha: "A".repeat(40), comment: "v4" } },
      { "actions/checkout": { ...good, comment: "" } },
      { "actions/checkout": { ...good, comment: "v1\nrun: x" } },
      { "../checkout": good },
      { checkout: good },
    ]) {
      assert.throws(() => loadPins(table(actions)), undefined, JSON.stringify(actions));
    }
    assert.throws(() => loadPins("{"));
    assert.throws(() => loadPins("[]"));
    assert.deepEqual(loadPins(table({ "actions/checkout": good })), { "actions/checkout": good });
  });

  it("is read from the checkout, never resolved over the network", () => {
    assert.equal(PIN_TABLE, join(ROOT, "src/action-pins.json"));
    assert.doesNotMatch(readFileSync(join(ROOT, "src/generate.mjs"), "utf8"), /\bfetch\(|node:https?|github\.mjs/);
  });
});

describe("ci-kit generate: files", () => {
  it("golden: the --json document of a dry run that derives the config (test/fixtures/cli/generate.json)", () => {
    const dir = copy(join(migratedFixture("discover/trees"), "go"));
    const result = run(["--root", dir, "--json"]);
    assert.equal(result.code, EXIT.ok);
    assert.equal(result.err, "");
    const json = JSON.parse(result.out);
    assertContract("generate", json);
    // The workflow's diff is the golden workflow's, held by the workflow goldens above.
    const workflow = json.files.find((file) => file.path === ".github/workflows/ci.yml");
    const golden = readFileSync(join(GOLDEN, "trees-go.yml"), "utf8");
    assert.equal(workflow.diff, unifiedDiff(workflow.path, null, golden));
    assertGolden("generate", {
      ...json,
      files: json.files.map((file) =>
        file === workflow ? { ...file, diff: "<test/fixtures/generate/trees-go.yml>" } : file
      ),
    });
  });

  it("dry-runs by default: prints the files and writes nothing", () => {
    const dir = copy(join(migratedFixture("discover/trees"), "go"));
    const result = run(["--root", dir]);
    assert.equal(result.code, EXIT.ok);
    assert.match(result.out, /^generate: would create \.github\/ci-kit\.json$/m);
    assert.match(result.out, /^generate: would create \.github\/workflows\/ci\.yml$/m);
    assert.match(result.out, /^ {10}go -C /m);
    assert.match(result.out, /dry run, nothing written/);
    assert.ok(!existsSync(join(dir, ".github")));
    assert.deepEqual(run(["--root", dir, "--dry-run"]), result);

    // --write --dry-run: what --write would do, exiting as it would, still writing nothing.
    const preview = run(["--root", dir, "--write", "--dry-run", "--json"]);
    assert.equal(preview.code, EXIT.ok);
    const json = JSON.parse(preview.out);
    assert.equal(json.dryRun, true);
    assert.deepEqual(
      json.files.map(({ action, written }) => [action, written]),
      [
        ["create", false],
        ["create", false],
      ]
    );
    assert.ok(!existsSync(join(dir, ".github")));
  });

  for (const [name, dir] of REPOSITORIES) {
    it(`${name}: --write, then a second run is a no-op`, () => {
      const repo = copy(dir, { bare: true });
      const first = run(["--root", repo, "--write"]);
      assert.equal(first.code, EXIT.ok, first.err);
      assert.match(first.out, /^generate: created \.github\/workflows\/ci\.yml$/m);
      assert.match(first.out, /^generate: \d file\(s\) written\.$/m);
      const written = readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8");
      assert.equal(written, workflowOf(generateFiles(dir)).content);

      for (const argv of [["--write"], []]) {
        const again = run(["--root", repo, ...argv]);
        assert.equal(again.code, EXIT.ok, again.err);
        assert.doesNotMatch(again.out, /would create|created|exists with other content/);
        assert.match(again.out, /^generate: \.github\/workflows\/ci\.yml is unchanged$/m);
      }
      assert.equal(readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8"), written);
      // The derived config it wrote is a valid config.
      parseConfig(readFileSync(join(repo, ".github/ci-kit.json"), "utf8"));
    });
  }

  it("never overwrites a file with other content: shows the diff, and --write writes nothing", () => {
    const repo = copy(join(migratedFixture("discover/trees"), "npm"));
    const before = readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8");
    const dry = run(["--root", repo]);
    assert.equal(dry.code, EXIT.ok);
    assert.match(dry.out, /ci\.yml exists with other content; generate never overwrites it/);
    assert.match(dry.out, /^--- a\/\.github\/workflows\/ci\.yml$/m);
    assert.match(dry.out, /^\+\+\+ b\/\.github\/workflows\/ci\.yml$/m);

    const refused = run(["--root", repo, "--write"]);
    assert.equal(refused.code, EXIT.findings);
    assert.match(refused.out, /nothing written/);
    assert.equal(readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8"), before);
    // --write --dry-run exits as --write would.
    assert.equal(run(["--root", repo, "--write", "--dry-run"]).code, EXIT.findings);

    // A derived config is not written either when the workflow is kept.
    const derived = copy(join(migratedFixture("discover/trees"), "go"));
    mkdirSync(join(derived, ".github/workflows"), { recursive: true });
    writeFileSync(join(derived, ".github/workflows/ci.yml"), "name: mine\n");
    const json = JSON.parse(run(["--root", derived, "--write", "--json"]).out);
    assert.deepEqual(validate(json, SCHEMA), []);
    assert.equal(json.ok, false);
    assert.match(json.error, /ci\.yml exists with other content; nothing written/);
    assert.deepEqual(
      json.files.map(({ path, action, written }) => [path, action, written]),
      [
        [".github/ci-kit.json", "create", false],
        [".github/workflows/ci.yml", "kept", false],
      ]
    );
    assert.ok(!existsSync(join(derived, ".github/ci-kit.json")));
    assert.equal(readFileSync(join(derived, ".github/workflows/ci.yml"), "utf8"), "name: mine\n");
  });

  it(
    "reads only the repository's own config: no symbolic link, no other kind of file",
    {
      skip: process.platform === "win32",
    },
    () => {
      const repo = copy(join(migratedFixture("discover/trees"), "go"));
      const elsewhere = mkdtempSync(join(tmpdir(), "ci-kit-generate-policy-"));
      writeFileSync(join(elsewhere, "policy.json"), JSON.stringify({ version: 1, jobs: { all: { paths: ["**"] } } }));
      mkdirSync(join(repo, "ci"));
      symlinkSync(join(elsewhere, "policy.json"), join(repo, "ci/policy.json"));
      const linked = run(["--root", repo, "--config", "ci/policy.json", "--write"]);
      assert.equal(linked.code, EXIT.environment);
      assert.match(linked.err, /symbolic link/);
      // A directory below the config's path that is a link counts too.
      symlinkSync(elsewhere, join(repo, "linked"));
      assert.equal(run(["--root", repo, "--config", "linked/policy.json"]).code, EXIT.environment);
      mkdirSync(join(repo, "ci/dir.json"));
      const directory = run(["--root", repo, "--config", "ci/dir.json"]);
      assert.equal(directory.code, EXIT.environment);
      assert.match(directory.err, /isn't a regular file/);
      assert.ok(!existsSync(join(repo, ".github/workflows/ci.yml")));
      // The default config genuinely absent: discovery as before.
      assert.equal(run(["--root", repo]).code, EXIT.ok);
    }
  );

  it(
    "reads the config it checked: a path swapped after the check is refused, not read",
    { skip: process.platform === "win32" },
    () => {
      const make = () => {
        const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-swap-"));
        const elsewhere = mkdtempSync(join(tmpdir(), "ci-kit-generate-swap-policy-"));
        mkdirSync(join(repo, "ci"));
        writeFileSync(join(repo, "ci/ci-kit.json"), '{"version":1,"jobs":{}}');
        mkdirSync(join(elsewhere, "ci"));
        writeFileSync(join(elsewhere, "ci/ci-kit.json"), '{"version":1,"jobs":{"all":{"paths":["**"]}}}');
        return { repo, elsewhere };
      };
      const refused = (repo, between, message) =>
        assert.throws(
          () => readConfigFile(repo, "ci/ci-kit.json", { between }),
          (error) => error.exit === EXIT.environment && message.test(error.message)
        );
      // The file itself becomes a link: the open doesn't follow it.
      const file = make();
      refused(
        file.repo,
        () => {
          rmSync(join(file.repo, "ci/ci-kit.json"));
          symlinkSync(join(file.elsewhere, "ci/ci-kit.json"), join(file.repo, "ci/ci-kit.json"));
        },
        /own config: ci\/ci-kit\.json became a symbolic link/
      );
      // A directory on the way becomes a link: the second check sees it.
      const directory = make();
      refused(
        directory.repo,
        () => {
          renameSync(join(directory.repo, "ci"), join(directory.repo, "old"));
          symlinkSync(join(directory.elsewhere, "ci"), join(directory.repo, "ci"));
        },
        /own config: .*symbolic link/
      );
      // Another file put in its place: not the file the check saw.
      const replaced = make();
      refused(
        replaced.repo,
        () => {
          renameSync(join(replaced.repo, "ci/ci-kit.json"), join(replaced.repo, "ci/old.json"));
          writeFileSync(join(replaced.repo, "ci/ci-kit.json"), '{"version":1,"jobs":{"all":{"paths":["**"]}}}');
        },
        /ci\/ci-kit\.json changed while generate read it/
      );
      // A named pipe put in its place: the open doesn't wait for a writer, and it isn't a file.
      const fifo = make();
      refused(
        fifo.repo,
        () => {
          rmSync(join(fifo.repo, "ci/ci-kit.json"));
          assert.equal(spawnSync("mkfifo", [join(fifo.repo, "ci/ci-kit.json")]).status, 0);
        },
        /ci\/ci-kit\.json isn't a regular file/
      );
      // Removed after the check: an I/O error, not a missing config (no discovery over it).
      const removed = make();
      refused(
        removed.repo,
        () => rmSync(join(removed.repo, "ci/ci-kit.json")),
        /can't read ci\/ci-kit\.json \(ENOENT\)/
      );
      // Nothing swapped: the text is read.
      assert.equal(readConfigFile(make().repo, "ci/ci-kit.json"), '{"version":1,"jobs":{}}');
    }
  );

  it("writes nothing when the config changed after generate read it", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-edited-"));
    mkdirSync(join(repo, ".github"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "r", private: true }));
    const config = JSON.stringify({ version: 1, jobs: { t: { paths: ["**"] } } });
    writeFileSync(join(repo, ".github/ci-kit.json"), config);
    const runWith = (beforeWrite, argv = ["--write"]) => {
      const err = [];
      const code = runGenerate({ argv, root: repo, out: () => {}, err: (line) => err.push(line), beforeWrite });
      return { code, err: err.join("\n") };
    };
    const edited = runWith(() =>
      writeFileSync(join(repo, ".github/ci-kit.json"), JSON.stringify({ version: 1, jobs: {} }))
    );
    assert.equal(edited.code, EXIT.environment);
    assert.match(edited.err, /\.github\/ci-kit\.json changed after generate read it; nothing written/);
    assert.ok(!existsSync(join(repo, ".github/workflows/ci.yml")));
    // Removed is changed too.
    writeFileSync(join(repo, ".github/ci-kit.json"), config);
    assert.equal(runWith(() => rmSync(join(repo, ".github/ci-kit.json"))).code, EXIT.environment);
    assert.ok(!existsSync(join(repo, ".github/workflows/ci.yml")));
    // A dry run doesn't check again (it writes nothing), and an untouched config is written from.
    writeFileSync(join(repo, ".github/ci-kit.json"), config);
    let checked = false;
    assert.equal(runWith(() => (checked = true), ["--write", "--dry-run"]).code, EXIT.ok);
    assert.equal(checked, false);
    assert.equal(runWith(() => {}).code, EXIT.ok);
    assert.ok(existsSync(join(repo, ".github/workflows/ci.yml")));
  });

  it("refuses to write through a symbolic link", { skip: process.platform === "win32" }, () => {
    const repo = copy(join(migratedFixture("discover/trees"), "go"));
    const elsewhere = mkdtempSync(join(tmpdir(), "ci-kit-generate-elsewhere-"));
    symlinkSync(elsewhere, join(repo, ".github"));
    const result = run(["--root", repo, "--write"]);
    assert.equal(result.code, EXIT.environment);
    assert.match(result.err, /symbolic link/);
    assert.deepEqual(readdirSync(elsewhere), []);
  });
});

describe("ci-kit generate: the command", () => {
  it("prints the ci-kit.generate/v1 contract with --json", () => {
    for (const [, dir] of REPOSITORIES.slice(0, 3)) {
      const result = run(["--root", dir, "--json"]);
      const json = JSON.parse(result.out);
      assert.deepEqual(validate(json, SCHEMA), []);
      assert.equal(json.version, CONTRACT);
      assert.equal(json.dryRun, true);
    }
    const broken = run(["--root", join(migratedFixture("discover/trees"), "ambiguous"), "--json"]);
    assert.equal(broken.code, EXIT.config);
    const json = JSON.parse(broken.out);
    assert.deepEqual(validate(json, SCHEMA), []);
    assert.equal(json.ok, false);
    assert.match(json.error, /unknown key/);
    assert.deepEqual(unknownKeywords(SCHEMA), []);
  });

  it("exits 2 on a usage error, with the usage", () => {
    for (const argv of [
      ["--force"],
      ["extra"],
      ["--root"],
      ["--root", "--json"],
      ["--json", "--json"],
      ["--write", "--write"],
    ]) {
      const result = run(argv);
      assert.equal(result.code, EXIT.usage, JSON.stringify(argv));
      assert.ok(result.err.endsWith(GENERATE_USAGE), JSON.stringify(argv));
      assert.equal(result.out, "");
    }
    assert.match(GENERATE_USAGE, /^usage: ci-kit generate .*\nexit codes: 0 ok; 1 findings/);
  });

  it("exits 3 on a config it can't generate from", () => {
    const ambiguous = run(["--root", join(migratedFixture("discover/trees"), "ambiguous")]);
    assert.equal(ambiguous.code, EXIT.config);
    assert.match(ambiguous.err, /unknown key/);
    // A manual entry point on an event other than workflow_dispatch, which has no sha input.
    const repo = copy(migratedFixture("monorepo"));
    const raw = JSON.parse(readFileSync(join(repo, ".github/ci-kit.json"), "utf8"));
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ ...raw, manual: { ...raw.manual, event: "repository_dispatch" } })
    );
    const other = run(["--root", repo]);
    assert.equal(other.code, EXIT.config);
    assert.match(other.err, /manual\.event isn't workflow_dispatch/);
    assert.doesNotMatch(other.err, /repository_dispatch/, "the event name isn't echoed");
    // A config path outside the repository, or one that doesn't exist.
    assert.equal(run(["--root", migratedFixture("monorepo"), "--config", "../x.json"]).code, EXIT.config);
    assert.equal(
      run(["--root", join(migratedFixture("discover/trees"), "go"), "--config", ".github/other.json"]).code,
      EXIT.config
    );
  });

  it("exits 3 when discovery finds nothing to plan", () => {
    const empty = mkdtempSync(join(tmpdir(), "ci-kit-generate-empty-"));
    const result = run(["--root", empty]);
    assert.equal(result.code, EXIT.config);
    assert.match(result.err, /no \.github\/ci-kit\.json/);
  });

  it("exits 4 when the root can't be read", () => {
    // A missing directory inside a fresh one: never a fixed path in the shared temp dir.
    const result = run(["--root", join(mkdtempSync(join(tmpdir(), "ci-kit-generate-absent-")), "nowhere")]);
    assert.equal(result.code, EXIT.environment, result.err);
  });

  it("refuses a config it would have to write unsafely", () => {
    const repo = copy(join(migratedFixture("discover/trees"), "go"));
    mkdirSync(join(repo, ".github"), { recursive: true });
    const write = (config) =>
      writeFileSync(join(repo, ".github/ci-kit.json"), JSON.stringify({ version: 1, ...config }));
    const jobs = { all: { paths: ["**"] } };
    for (const [config, message] of [
      [{ fullBranches: ["main' || true"] }, /fullBranches/],
      [{ fullBranches: ["release/*"] }, /fullBranches/],
      [{ workflow: ".github/ci.yml" }, /workflow must be/],
      [
        {
          fullBranches: ["main"],
          release: { jobs: ["e2e"] },
          manual: { event: "schedule", jobs: ["e2e"] },
        },
        /manual\.event/,
      ],
    ]) {
      write({ workflow: ".github/workflows/ci.yml", jobs, ...config });
      const result = run(["--root", repo]);
      assert.equal(result.code, EXIT.config, JSON.stringify(config));
      assert.match(result.err, message);
    }
  });

  it("never writes an unsafe command or name into the workflow", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-unsafe-"));
    const pkg = (dir, manifest) => {
      mkdirSync(join(repo, dir), { recursive: true });
      writeFileSync(join(repo, dir, "package.json"), JSON.stringify(manifest));
    };
    pkg("", { name: "root", private: true, workspaces: ["packages/*"] });
    pkg("packages/a", { name: "a", scripts: { test: "echo ${{ secrets.TOKEN }}" } });
    pkg("packages/b", { name: "b\n  run: evil", scripts: { test: "node test.js" } });
    writeFileSync(join(repo, "package-lock.json"), "{}");
    mkdirSync(join(repo, ".github"));
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, workspaces: ["packages/*"], jobs: { all: { workspaces: ["*"] } } })
    );
    const generated = generateFiles(repo);
    const text = workflowOf(generated).content;
    assert.doesNotMatch(text, /secrets\.TOKEN|evil/);
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, configOf(generated, repo)), []);
    // The node adapter runs a script by its name, never the script's text.
    assert.match(text, /^ {10}npm run test --workspace a$/m);
    assert.match(text, /Test packages\/b \(not generated\)/);

    // A command that isn't one line of plain text gets a failing step, not a run line.
    const config = parseConfig(JSON.stringify({ version: 1, jobs: { t: { workspaces: ["x", "y"] } } }));
    const inventory = {
      components: [
        { ecosystem: "go", name: "x", dir: "x", test: "go test ${{ secrets.TOKEN }}" },
        { ecosystem: "go", name: "y", dir: "y\nrun: evil", test: "go test\nrm -rf /" },
      ],
      unknown: [],
      nodeManager: "npm",
    };
    const rendered = renderWorkflow({
      config,
      configPath: ".github/ci-kit.json",
      inventory,
      pins: loadPins(),
      root: repo,
    });
    assert.doesNotMatch(rendered.text, /secrets\.TOKEN|evil|rm -rf/);
    assert.match(rendered.text, /Test x \(not generated\)/);
    assert.match(rendered.text, /Test a component \(not generated\)/);
    assert.equal(rendered.notes.filter((note) => note.includes("isn't one line of plain text")).length, 2);
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", rendered.text, config), []);
  });

  it("generates the template's config: always-run, release, paths-only and label jobs fail until filled in", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-template-"));
    mkdirSync(join(repo, ".github"));
    const config = JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8"));
    config.fullLabels = ["full-ci"];
    writeFileSync(join(repo, ".github/ci-kit.json"), JSON.stringify({ version: 1, ...config }));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "shop", private: true, workspaces: ["apps/*"] }));
    mkdirSync(join(repo, "apps/api"), { recursive: true });
    writeFileSync(
      join(repo, "apps/api/package.json"),
      JSON.stringify({ name: "api", scripts: { test: "node --test" } })
    );

    const generated = generateFiles(repo);
    const text = workflowOf(generated).content;
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, configOf(generated, repo)), []);
    for (const job of ["build", "agents", "e2e", "migrations", "test-web"]) {
      const body = text.split(`\n  ${job}:\n`)[1].split(/\n {2}\S/)[0];
      assert.match(body, /exit 1/, job);
    }
    assert.match(
      text,
      /types: \[opened, synchronize, reopened, ready_for_review, converted_to_draft, labeled, unlabeled\]/
    );
    assert.match(text, /npm run test --workspace api/);
    assert.match(text, /No component is left for the catch-all selector/);
    // e2e is a release job: it runs on a ready pull request into a full branch, after the
    // always-run jobs passed. Checked on its own body, not anywhere in the workflow.
    const e2e = text.split("\n  e2e:\n")[1].split(/\n {2}\S/)[0];
    const condition = e2e.match(/^ {4}if: \$\{\{ (.*) \}\}$/m)?.[1] ?? "";
    for (const part of [
      "github.event_name == 'pull_request'",
      "github.event.pull_request.draft != true",
      "github.base_ref == 'main'",
      "needs.agents.result == 'success'",
      "needs.build.result == 'success'",
    ]) {
      assert.ok(condition.includes(part), `e2e: ${part}`);
    }
    assert.match(e2e, /^ {4}needs: \[agents, build\]$/m);
    assert.match(text, /^ {4}needs: \[changes, agents, build, migrations, test-api, test-web, e2e\]$/m);
  });

  it("never renders an empty expression or trigger when there is no full branch", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-branches-"));
    mkdirSync(join(repo, ".github"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "r", private: true }));
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, fullBranches: [], jobs: { t: { paths: ["**"] } } })
    );
    const generated = generateFiles(repo);
    const text = workflowOf(generated).content;
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, configOf(generated, repo)), []);
    assert.doesNotMatch(text, /&& \(\)|branches: \[\]|^ {2}push:/m);
    // Rendered directly (past generate's checks), a release job's guard is still an expression.
    const config = parseConfig(
      JSON.stringify({ version: 1, fullBranches: [], jobs: { t: { paths: ["**"] } }, release: { jobs: ["e2e"] } })
    );
    const { text: direct } = renderWorkflow({
      config,
      configPath: ".github/ci-kit.json",
      inventory: { components: [], unknown: [], nodeManager: "npm" },
      pins: loadPins(),
      root: repo,
    });
    assert.match(direct.split("\n  e2e:\n")[1], /^ {4}if: \$\{\{ .* && false \}\}$/m);
  });

  it("refuses release jobs without a full branch: the pull request that adopts ci-kit could never pass", () => {
    // On that pull request the base has no config, and CI result requires every job in needs to
    // succeed. A release job whose guard is `false` is skipped, so the verdict fails.
    const skipped = verifyAllSucceeded(
      { changes: { result: "success" }, t: { result: "success" }, e2e: { result: "skipped" } },
      {},
      "no trusted config"
    );
    assert.equal(skipped.ok, false);
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-release-"));
    mkdirSync(join(repo, ".github"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "r", private: true }));
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, fullBranches: [], jobs: { t: { paths: ["**"] } }, release: { jobs: ["e2e"] } })
    );
    const result = run(["--root", repo, "--write"]);
    assert.equal(result.code, EXIT.config);
    assert.match(result.err, /release\.jobs is set but fullBranches is empty/);
    assert.match(result.err, /Name the branches release jobs run for in fullBranches, or adopt without release\.jobs/);
    assert.ok(!existsSync(join(repo, ".github/workflows/ci.yml")));
    // With a full branch the release job runs on a pull request into it, the adoption one included.
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, fullBranches: ["main"], jobs: { t: { paths: ["**"] } }, release: { jobs: ["e2e"] } })
    );
    assert.equal(run(["--root", repo]).code, EXIT.ok);
  });

  it("refuses a planned job named like a plan job output", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-reserved-"));
    mkdirSync(join(repo, ".github"));
    // The runner keeps outputs by name ignoring case, so a case variant collides too.
    for (const id of ["evidence", "mode", "Evidence", "MODE"]) {
      writeFileSync(
        join(repo, ".github/ci-kit.json"),
        JSON.stringify({ version: 1, jobs: { [id]: { paths: ["**"] } } })
      );
      const result = run(["--root", repo]);
      assert.equal(result.code, EXIT.config, id);
      assert.match(result.err, new RegExp(`job ${id} has the name of a plan job output`));
    }
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, jobs: { Test: { paths: ["a/**"] }, test: { paths: ["b/**"] } } })
    );
    const twins = run(["--root", repo]);
    assert.equal(twins.code, EXIT.config);
    assert.match(twins.err, /differ only in case/);
    // Job ids ignore case across every group: the plan and result jobs, always-run, planned and
    // release jobs. The validator accepts these (it checks exact repeats only); generate doesn't.
    const crossGroup = [
      [{ planJob: "Test", jobs: { test: { paths: ["**"] } } }, /jobs Test \(planJob\) and test \(jobs\)/],
      [{ resultJob: "Result", alwaysRun: ["result"] }, /jobs result \(alwaysRun\) and Result \(resultJob\)/],
      [{ jobs: { E2E: { paths: ["**"] } }, release: { jobs: ["e2e"] } }, /jobs E2E \(jobs\) and e2e \(release.jobs\)/],
      [{ alwaysRun: ["Lint"], release: { jobs: ["lint"] } }, /jobs Lint \(alwaysRun\) and lint \(release.jobs\)/],
      [{ planJob: "CHANGES", resultJob: "changes" }, /jobs CHANGES \(planJob\) and changes \(resultJob\)/],
    ];
    for (const [config, message] of crossGroup) {
      writeFileSync(
        join(repo, ".github/ci-kit.json"),
        JSON.stringify({ version: 1, jobs: { t: { paths: ["**"] } }, ...config })
      );
      const result = run(["--root", repo]);
      assert.equal(result.code, EXIT.config, JSON.stringify(config));
      assert.match(result.err, message);
    }
    // A reserved name is refused only for a planned job: an always-run job named Mode is no output.
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, alwaysRun: ["Mode"], jobs: { t: { paths: ["**"] } } })
    );
    assert.doesNotMatch(run(["--root", repo]).err, /plan job output/);
    // A name that only contains a reserved one is fine.
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, jobs: { "evidence-check": { paths: ["**"] } } })
    );
    assert.equal(run(["--root", repo]).code, EXIT.ok);
  });

  it("decides a release job as the judge does, or runs it where the judge accepts either result", () => {
    // GitHub compares strings ignoring case and has no case-sensitive comparison, while the judge
    // matches fullBranches exactly. The workflow condition must hold wherever the judge requires
    // the job (it never skips one that had to run); where it runs a job the judge doesn't
    // require, the judge passes a success and fails a failure, so it never passes a failure.
    const config = parseConfig(
      JSON.stringify({ version: 1, fullBranches: ["main"], jobs: { t: { paths: ["**"] } }, release: { jobs: ["e2e"] } })
    );
    const inventory = { components: [], unknown: [], nodeManager: "npm" };
    const { text } = renderWorkflow({
      config,
      configPath: ".github/ci-kit.json",
      inventory,
      pins: loadPins(),
      root: ROOT,
    });
    const condition = text.split("\n  e2e:\n")[1].match(/^ {4}if: \$\{\{ (.*) \}\}$/m)[1];
    const base = condition.match(/\(github\.base_ref == [^)]*\)|github\.base_ref == '[^']*'|\bfalse\b/)[0];
    for (const baseRef of ["main", "Main", "MAIN", "dev"]) {
      const runs = evaluateTemplate(`\${{ ${base} }}`, (path) =>
        path.join(".") === "github.base_ref" ? literal(baseRef) : OPAQUE
      ).value.value;
      const judge = (result) =>
        verifyResults(
          config,
          { changes: { result: "failure" }, t: { result: "success" }, e2e: { result } },
          { event: "pull_request", baseRef, draft: false }
        ).ok;
      const required = !judge("skipped");
      if (required) assert.equal(runs, true, `${baseRef}: the judge requires e2e, so the workflow runs it`);
      if (runs && !required) {
        assert.equal(judge("success"), true, baseRef);
        assert.equal(judge("failure"), false, baseRef);
      }
      assert.equal(required, baseRef === "main", baseRef);
      assert.equal(runs, baseRef.toLowerCase() === "main", baseRef);
    }
  });

  it("generates the monorepo fixture, which sets manual and remerge (#169)", () => {
    const dir = migratedFixture("monorepo");
    const generated = generateFiles(dir);
    const workflow = workflowOf(generated);
    assert.deepEqual(lintWorkflow(workflow.path, workflow.content, configOf(generated, dir)), []);
    assert.match(workflow.content, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}sha:$/m);
    assert.ok(generated.notes.some((note) => /remerge, which ci-kit ignores since 1\.3\.2/.test(note)));
  });

  it("notes the overlap a manual run keeps when a full branch can head a pull request (#172 review)", () => {
    const notesFor = (fullBranches, jobs) =>
      renderWorkflow({
        config: parseConfig(
          JSON.stringify({
            version: 1,
            fullBranches,
            jobs: { t: { paths: ["**"] } },
            alwaysRun: ["build"],
            release: { jobs: ["e2e", "visual"] },
            manual: { event: "workflow_dispatch", jobs, pinnedSha: true },
          })
        ),
        configPath: ".github/ci-kit.json",
        inventory: { components: [], unknown: [], nodeManager: "npm" },
        pins: loadPins(),
        root: ROOT,
      }).notes.filter((note) => note.startsWith("a manual run from one full branch"));
    // Two full branches: a promotion pull request's head is a full branch's tip, so it's noted.
    const [note, ...more] = notesFor(["main", "release"], ["e2e"]);
    assert.deepEqual(more, []);
    assert.match(note, /\(main, release\)/);
    // One full branch, or no manual job: nothing to note.
    assert.deepEqual(notesFor(["main"], ["e2e"]), []);
    assert.deepEqual(notesFor(["main", "release"], []), []);
  });

  it("wires a manual entry point: the judge's manual jobs run on a manual run, the other release jobs skip (#169)", () => {
    const render = (manual) => {
      const config = parseConfig(
        JSON.stringify({
          version: 1,
          fullBranches: ["main"],
          jobs: { t: { paths: ["**"] } },
          alwaysRun: ["build"],
          release: { jobs: ["e2e", "visual"] },
          ...(manual ? { manual } : {}),
        })
      );
      const inventory = { components: [], unknown: [], nodeManager: "npm" };
      const { text } = renderWorkflow({
        config,
        configPath: ".github/ci-kit.json",
        inventory,
        pins: loadPins(),
        root: ROOT,
      });
      assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, config), []);
      return { config, text };
    };
    const header = (text, id) => text.split(`\n  ${id}:\n`)[1].split("\n    steps:\n")[0];
    // The evaluator has no status functions: `!cancelled()` holds in a run nobody cancelled.
    const condition = (text, id) => header(text, id).match(/^ {4}if: \$\{\{ !cancelled\(\) && (.*) \}\}$/m)[1];
    const evaluate = (expression, context) =>
      evaluateTemplate(`\${{ ${expression} }}`, (path) =>
        path.join(".") in context ? literal(context[path.join(".")]) : OPAQUE
      ).value.value;

    // Without manual: no workflow_dispatch trigger, no sha input, the concurrency group as before.
    const without = render(null);
    assert.doesNotMatch(without.text, /workflow_dispatch|inputs\.sha|manual-/);

    for (const pinnedSha of [true, false]) {
      const { config, text } = render({ event: "workflow_dispatch", jobs: ["e2e"], pinnedSha });
      // The trigger, with the sha input only under pinnedSha, and CI result given that input.
      assert.match(text, /^ {2}workflow_dispatch:$/m);
      assert.equal(/^ {4}inputs:\n {6}sha:\n/m.test(text), pinnedSha);
      assert.equal(/^ {10}sha: \$\{\{ inputs\.sha \}\} # empty on every other event$/m.test(text), pinnedSha);
      // Every other part of the workflow is the same as without manual.
      const strip = (workflow) =>
        workflow
          .replace(/\n {2}# A manual run[\s\S]*?\n(?=\n)/, "\n")
          .replace(/\n# A newer push[\s\S]*?\n {2}cancel-in-progress/, "\nCONCURRENCY")
          .replace(/\n {4}# A release job[^\n]*\n/g, "\n")
          .replace(/\n {4}if: [^\n]*dispatch[^\n]*/g, "")
          .replace(/\n {4}if: [^\n]*base_ref[^\n]*/g, "")
          .replace(/\n {10}# A manual run's pinned commit[^\n]*\n {10}sha: [^\n]*/, "");
      assert.equal(strip(text), strip(without.text));

      const group = text.match(/^ {2}group: (.*)$/m)[1];
      for (const event of ["pull_request", "push", "merge_group", "workflow_dispatch"]) {
        const context = {
          "github.event_name": event,
          "github.workflow": "CI",
          "github.event.pull_request.number": event === "pull_request" ? 7 : null,
          "github.sha": "abc",
          "github.run_id": 42,
        };
        const expected = { pull_request: "CI-pr-7", workflow_dispatch: "CI-manual-42" }[event] ?? "CI-abc";
        assert.equal(
          evaluateTemplate(group, (path) => (path.join(".") in context ? literal(context[path.join(".")]) : OPAQUE))
            .value.value,
          expected,
          event
        );
      }

      // The release jobs on each event, after build passed: each runs wherever the judge requires
      // it, and skips wherever the judge requires it skipped.
      for (const [event, baseRef] of [
        ["pull_request", "main"],
        ["pull_request", "dev"],
        ["push", "main"],
        ["merge_group", "main"],
        ["workflow_dispatch", "main"],
        // A manual run from a branch that isn't full, such as an open pull request's head branch.
        ["workflow_dispatch", "feature"],
      ]) {
        const ref = { pull_request: "refs/pull/7/merge", merge_group: "refs/heads/gh-readonly-queue/main/pr-7" };
        const context = {
          "github.event_name": event,
          "github.base_ref": event === "pull_request" ? baseRef : "",
          "github.ref": ref[event] ?? `refs/heads/${baseRef}`,
          "github.event.pull_request.draft": event === "pull_request" ? false : null,
          "needs.build.result": "success",
        };
        const runs = Object.fromEntries(["e2e", "visual"].map((id) => [id, evaluate(condition(text, id), context)]));
        const sha = "a".repeat(40);
        const judge = (e2e, visual) =>
          verifyResults(
            config,
            {
              changes: { result: "failure" },
              build: { result: "success" },
              t: { result: "success" },
              e2e: { result: e2e },
              visual: { result: visual },
            },
            { event, baseRef, draft: false, sha, runSha: sha }
          ).ok;
        const where = `${event} into ${baseRef}`;
        if (event === "workflow_dispatch" && baseRef !== "main") {
          // Its CI result check would share the name a pull request's required check matches, on
          // a commit that may be an open pull request's head: the manual job skips, and the
          // verdict fails, so it can never pass in the pull request's place.
          assert.deepEqual(runs, { e2e: false, visual: false }, where);
          assert.equal(judge("skipped", "skipped"), false, where);
        } else if (event === "workflow_dispatch") {
          assert.deepEqual(runs, { e2e: true, visual: false }, where);
          assert.equal(judge("success", "skipped"), true, where);
          assert.equal(judge("skipped", "skipped"), false, where);
          assert.equal(judge("success", "success"), false, where);
        } else {
          const release = event === "pull_request" && baseRef === "main";
          assert.deepEqual(runs, { e2e: release, visual: release }, where);
          assert.equal(judge(release ? "success" : "skipped", release ? "success" : "skipped"), true, where);
        }
      }
    }

    // No manual job: a manual run skips every release job, as the judge requires.
    const none = render({ event: "workflow_dispatch", jobs: [] });
    assert.match(none.text, /# no release job; CI result requires every release job to be skipped\./);
    for (const id of ["e2e", "visual"]) {
      assert.doesNotMatch(condition(none.text, id), /workflow_dispatch/);
    }
  });

  it("wires a draft profile as the template does: the plan runs on a draft, profile jobs follow it (#23)", () => {
    const render = (draft) => {
      const config = parseConfig(
        JSON.stringify({
          version: 1,
          jobs: { a: { paths: ["a/**"] }, b: { paths: ["b/**"] } },
          ...(draft ? { draft } : {}),
        })
      );
      const inventory = { components: [], unknown: [], nodeManager: "npm" };
      const { text } = renderWorkflow({
        config,
        configPath: ".github/ci-kit.json",
        inventory,
        pins: loadPins(),
        root: ROOT,
      });
      return { config, text };
    };
    const header = (text, id) => text.split(`\n  ${id}:\n`)[1].split("\n    steps:\n")[0];
    const condition = (text, id) => header(text, id).match(/^ {4}if: \$\{\{ !cancelled\(\) && (.*) \}\}$/m)[1];

    // Without a profile, nothing changes: the plan job and every job skip a draft.
    const without = render(null);
    assert.match(header(without.text, "changes"), /^ {4}if: github\.event\.pull_request\.draft != true$/m);
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", without.text, without.config), []);

    const { config, text } = render({ jobs: ["a"] });
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, config), []);
    assert.doesNotMatch(header(text, "changes"), /^ {4}if:/m, "the plan job runs on a draft");
    for (const draft of [false, true]) {
      for (const plan of ["success", "failure"]) {
        for (const selected of ["true", "false"]) {
          const context = {
            "github.event.pull_request.draft": draft,
            "needs.changes.result": plan,
            "needs.changes.outputs.a": selected,
            "needs.changes.outputs.b": selected,
          };
          const runs = (id) =>
            evaluateTemplate(`\${{ ${condition(text, id)} }}`, (path) =>
              path.join(".") in context ? literal(context[path.join(".")]) : OPAQUE
            ).value.value;
          const asBefore = plan !== "success" || selected !== "false";
          const where = JSON.stringify(context);
          // The profile job: as before on a ready pull request; on a draft, only as a successful plan says.
          assert.equal(runs("a"), draft ? plan === "success" && selected === "true" : asBefore, where);
          // Any other job still skips every draft.
          assert.equal(runs("b"), !draft && asBefore, where);
        }
      }
    }
    // And CI result still fails every draft, whatever ran.
    const judged = verifyResults(
      config,
      {
        changes: { result: "success", outputs: { mode: "impact", a: "true", b: "false" } },
        a: { result: "success" },
        b: { result: "skipped" },
      },
      { event: "pull_request", baseRef: "main", draft: true }
    );
    assert.equal(judged.ok, false);
  });

  it("passes another config path to the plan, result and lint actions", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-config-"));
    mkdirSync(join(repo, "ci"));
    writeFileSync(
      join(repo, "ci/policy.json"),
      JSON.stringify({ version: 1, jobs: { t: { paths: ["**"] } }, alwaysRun: ["workflow-rules"] })
    );
    const result = run(["--root", repo, "--config", "ci/policy.json", "--json"]);
    assert.equal(result.code, EXIT.ok, result.out);
    const text = workflowOf(generateFiles(repo, { configPath: "ci/policy.json" })).content;
    for (const action of ["plan", "result", "lint"]) {
      const step = text.split(`uses: alipajand/ci-kit/${action}@`)[1].split(/\n\n|\n {2}\S/)[0];
      assert.match(step, /^ {10}config: ci\/policy\.json$/m, action);
      if (action !== "lint") assert.match(step, /^ {10}config-source: base$/m, action);
    }
    // The default path is the actions' default: nothing to pass.
    assert.doesNotMatch(
      workflowOf(generateFiles(join(migratedFixture("ecosystems"), "go"))).content,
      /^ {10}config: /m
    );
  });

  it("reads the test command of a workspace only the config names, and installs it in its own directory", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-workspace-"));
    mkdirSync(join(repo, ".github"));
    mkdirSync(join(repo, "tools/cli"), { recursive: true });
    // The root manifest declares no workspaces: only the config names tools/cli.
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "root", private: true }));
    writeFileSync(
      join(repo, "tools/cli/package.json"),
      JSON.stringify({ name: "cli", scripts: { test: "node --test" } })
    );
    writeFileSync(join(repo, "tools/cli/package-lock.json"), "{}");
    for (const config of [
      { workspaces: ["tools/*"], jobs: { cli: { workspaces: ["cli"] } } },
      // Found twice (a config workspace and an adapter include): the known command is kept.
      {
        workspaces: ["tools/*"],
        components: [{ adapter: "node", include: ["tools/cli"] }],
        jobs: { cli: { workspaces: ["cli"] } },
      },
    ]) {
      writeFileSync(join(repo, ".github/ci-kit.json"), JSON.stringify({ version: 1, ...config }));
      const generated = generateFiles(repo);
      const text = workflowOf(generated).content;
      assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, configOf(generated, repo)), []);
      assert.match(text, /^ {10}npm --prefix tools\/cli run test$/m);
      assert.doesNotMatch(text, /- name: .*\(not generated\)/);
      // Its lockfile is in its own directory, so that is where it's installed; nothing at the root.
      assert.match(text, /- name: Install dependencies\n {8}run: \|\n {10}npm ci --prefix tools\/cli\n/);
      assert.ok(!generated.notes.some((note) => note.includes("package-lock.json")), generated.notes.join("\n"));
    }
    // A directory the adapters read as a literal one is included as one, whatever its plain
    // characters: `tools/*` finds tools/.cli and tools/cli~, and each test command is read, not a
    // failing placeholder.
    rmSync(join(repo, "tools/cli"), { recursive: true });
    for (const [dir, name] of [
      ["tools/.cli", "dotted"],
      ["tools/cli~", "tilde"],
    ]) {
      mkdirSync(join(repo, dir));
      writeFileSync(join(repo, dir, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }));
    }
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, workspaces: ["tools/*"], jobs: { cli: { workspaces: ["dotted", "tilde"] } } })
    );
    const literal = generateFiles(repo);
    const text = workflowOf(literal).content;
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, configOf(literal, repo)), []);
    assert.match(text, /^ {10}npm --prefix tools\/\.cli run test$/m);
    assert.match(text, /^ {10}npm --prefix 'tools\/cli~' run test$/m);
    assert.doesNotMatch(text, /- name: .*\(not generated\)/);
  });

  it("installs with the package manager the node adapter's commands use, workspaces declared or not", () => {
    // A standalone package (no workspaces) that declares pnpm: the adapter runs `pnpm run test`, so
    // the install is pnpm's, not npm ci without a package-lock.json.
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-manager-"));
    mkdirSync(join(repo, ".github"));
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "app", packageManager: "pnpm@10.0.0", scripts: { test: "node --test" } })
    );
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(
      join(repo, ".github/ci-kit.json"),
      JSON.stringify({ version: 1, components: ["node"], jobs: { app: { workspaces: ["app"] } } })
    );
    const generated = generateFiles(repo);
    const text = workflowOf(generated).content;
    assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, configOf(generated, repo)), []);
    assert.match(
      text,
      /- name: Install dependencies\n {8}run: \|\n {10}corepack enable\n {10}pnpm install --frozen-lockfile\n/
    );
    assert.match(text, /^ {10}pnpm run test$/m);
    assert.doesNotMatch(text, /npm ci/);
    assert.ok(!generated.notes.some((note) => note.includes("lock")), generated.notes.join("\n"));
    // Without a declaration or a lockfile of another manager, npm stays the choice for both.
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app", scripts: { test: "node --test" } }));
    rmSync(join(repo, "pnpm-lock.yaml"));
    writeFileSync(join(repo, "package-lock.json"), "{}");
    const npm = workflowOf(generateFiles(repo)).content;
    assert.match(npm, /- name: Install dependencies\n {8}run: \|\n {10}npm ci\n/);
    assert.match(npm, /^ {10}npm run test$/m);
  });

  // `run: npm ci --prefix 'tools/cli: beta'` is a plain scalar YAML can't read (`: ` starts a
  // mapping, ` #` a comment); a block scalar keeps the line as written. Windows allows no `:` in a
  // file name, so there only the ` #` directory is made.
  const hazards = ["cli #beta", ...(process.platform === "win32" ? [] : ["cli: beta"])];
  for (const name of hazards)
    it(`writes every run as a block scalar, so a quoted directory ${JSON.stringify(name)} stays one YAML string`, () => {
      const dir = `tools/${name}`;
      const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-yaml-"));
      mkdirSync(join(repo, ".github"));
      mkdirSync(join(repo, dir), { recursive: true });
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "root", private: true }));
      writeFileSync(join(repo, dir, "package.json"), JSON.stringify({ name: "cli", scripts: { test: "node --test" } }));
      writeFileSync(join(repo, dir, "package-lock.json"), "{}");
      writeFileSync(
        join(repo, ".github/ci-kit.json"),
        JSON.stringify({
          version: 1,
          components: [{ adapter: "node", include: ["tools/*"] }],
          jobs: { cli: { workspaces: ["cli"] } },
        })
      );
      const generated = generateFiles(repo);
      const text = workflowOf(generated).content;
      assert.deepEqual(lintWorkflow(".github/workflows/ci.yml", text, configOf(generated, repo)), []);
      // Each step's `run` value, decoded as YAML does: a `|` block is its indented lines; anything
      // else is a plain scalar, which must not hold `: ` or ` #`.
      const lines = text.split("\n");
      const runs = [];
      lines.forEach((line, index) => {
        const run = /^( *)run:(.*)$/.exec(line);
        if (!run) return;
        const value = run[2].trim();
        if (value !== "|") {
          assert.doesNotMatch(value, /: | #/, `line ${index + 1} is a plain scalar YAML misreads: ${line}`);
          runs.push(value);
          return;
        }
        const body = [];
        for (let at = index + 1; at < lines.length && (lines[at].startsWith(`${run[1]}  `) || lines[at] === ""); at++) {
          body.push(lines[at].slice(run[1].length + 2));
        }
        runs.push(body.join("\n").trimEnd());
      });
      assert.ok(runs.includes(`npm ci --prefix '${dir}'`), runs.join("\n---\n"));
      assert.ok(runs.includes(`npm --prefix '${dir}' run test`), runs.join("\n---\n"));
    });

  it("keeps a module discovery finds outside the adapter's own scan in the derived config", () => {
    const repo = mkdtempSync(join(tmpdir(), "ci-kit-generate-nested-"));
    mkdirSync(join(repo, "tools/cli"), { recursive: true });
    writeFileSync(join(repo, "go.mod"), "module example.com/root\n\ngo 1.22\n");
    // An independent module: no go.work names it and no replace reaches it.
    writeFileSync(join(repo, "tools/cli/go.mod"), "module example.com/cli\n\ngo 1.22\n");
    const generated = generateFiles(repo);
    const config = configOf(generated, repo);
    assert.deepEqual(config.components, [{ adapter: "go", include: ["tools/cli"] }]);
    assert.deepEqual(Object.keys(config.jobs).sort(), ["test-root", "test-tools-cli"]);
    assert.match(workflowOf(generated).content, /^ {10}go -C tools\/cli test \.\/\.\.\.$/m);
    // A second run reads the config the first wrote and plans the same components.
    const written = copy(repo);
    assert.equal(run(["--root", written, "--write"]).code, EXIT.ok);
    const again = run(["--root", written]);
    assert.equal(again.code, EXIT.ok, again.err);
    assert.match(again.out, /ci\.yml is unchanged/);
  });

  it("sets up the tools the runner image lacks, and installs a project before its tests", () => {
    const text = (name) => readFileSync(join(GOLDEN, `${name}.yml`), "utf8");
    const job = (name, id) =>
      text(name)
        .split(`\n  ${id}:\n`)[1]
        .split(/\n {2}\S/)[0];
    assert.match(
      job("ecosystems-python", "test-api"),
      /uses: astral-sh\/setup-uv@[\s\S]*enable-cache: false[\s\S]*uv run/
    );
    assert.match(
      job("ecosystems-python", "test-report"),
      /pipx install poetry==[\d.]+[\s\S]*poetry -C tools\/report install\n {10}poetry -C tools\/report run pytest/
    );
    assert.match(
      job("ecosystems-ruby", "test-rest"),
      /BUNDLE_GEMFILE=engines\/admin\/Gemfile bundle install\n[\s\S]*BUNDLE_GEMFILE=engines\/admin\/Gemfile bundle exec/
    );
    const terraform = text("ecosystems-terraform");
    assert.match(terraform, /uses: hashicorp\/setup-terraform@/);
    assert.match(terraform, /uses: opentofu\/setup-opentofu@/);
    assert.doesNotMatch(terraform, /terraform: the runner image/);
    for (const [, command] of terraform.matchAll(/^ {10}((?:terraform|tofu) .*)$/gm)) {
      assert.match(command, /^(terraform|tofu) -chdir=(\S+) init -backend=false -input=false && \1 -chdir=\2 test$/);
    }
  });

  it(
    "writes neither file when the workflow can't be staged",
    {
      skip: process.platform === "win32" || process.getuid?.() === 0,
    },
    () => {
      const repo = copy(join(migratedFixture("discover/trees"), "go"));
      mkdirSync(join(repo, ".github/workflows"), { recursive: true });
      chmodSync(join(repo, ".github/workflows"), 0o555);
      try {
        const result = run(["--root", repo, "--write", "--json"]);
        assert.equal(result.code, EXIT.environment);
        const json = JSON.parse(result.out);
        assert.deepEqual(validate(json, SCHEMA), []);
        assert.deepEqual(json.config, { path: ".github/ci-kit.json", source: "derived" });
        // Both files are staged before either is published: the workflow's failure writes
        // neither, and a second run writes both.
        assert.deepEqual(json.files, []);
        assert.ok(!existsSync(join(repo, ".github/ci-kit.json")));
        assert.deepEqual(readdirSync(join(repo, ".github")).sort(), ["workflows"], "no temporary file is left");
      } finally {
        chmodSync(join(repo, ".github/workflows"), 0o755);
      }
      const again = run(["--root", repo, "--write", "--json"]);
      assert.equal(again.code, EXIT.ok, again.err);
      assert.deepEqual(
        JSON.parse(again.out).files.map(({ path, written }) => [path, written]),
        [
          [".github/ci-kit.json", true],
          [".github/workflows/ci.yml", true],
        ]
      );
    }
  );

  it("runs from the CLI", () => {
    const result = spawnSync(
      process.execPath,
      [BIN, "generate", "--root", join(migratedFixture("ecosystems"), "go"), "--json"],
      {
        encoding: "utf8",
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(validate(JSON.parse(result.stdout), SCHEMA), []);
    const usage = spawnSync(process.execPath, [BIN, "generate", "--nope"], { encoding: "utf8" });
    assert.equal(usage.status, EXIT.usage);
  });
});
