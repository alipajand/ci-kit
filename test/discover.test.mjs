// Static repository discovery (#17): golden output for one fixture tree per ecosystem, the scan
// bounds, the minimal manifest readers, and proof that discovery never leaves the root or spawns
// a process. `UPDATE_GOLDEN=1 node --test test/discover.test.mjs` rewrites the golden files;
// review the diff before committing it.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { checkoutReader, scanAdapter } from "../src/adapters/index.mjs";
import { readSolution } from "../src/adapters/dotnet.mjs";
import { readGemspecName } from "../src/adapters/ruby.mjs";
import { runDiscover } from "../src/commands.mjs";
import { migratedFixture } from "./helpers.mjs";
import {
  DISCOVERY_VERSION,
  LIMITS,
  SKIPPED_DIRS,
  createReader,
  discover,
  discoverRepository,
  listRepository,
  readGoMod,
  readGoWork,
  readGradleSettings,
  readMavenPom,
  readPnpmWorkspace,
  readToml,
} from "../src/discover.mjs";

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "bin/ci-kit.mjs");
// The trees as 2.0 reads them: their configs gain the "version" key 2.0 requires (#44).
const TREES = migratedFixture("discover/trees");
const EXPECTED = join(import.meta.dirname, "fixtures/discover/expected");
const FIXTURES = readdirSync(TREES).sort();
const RUNS = { numRuns: 40, ...(process.env.FC_SEED ? { seed: Number(process.env.FC_SEED) } : {}) };

/** A temporary tree from `{ path: text }`; returns its real path. */
function tree(files) {
  // The native real path, as the readers resolve the root (#106 P2): on Windows a temp directory
  // under an 8.3 short name (RUNNER~1) has another long name, and the races below compare paths.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ci-kit-discover-")));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const reasons = (document) => document.unknown.map((item) => `${item.path}: ${item.reason}`);

describe("discovery golden output", () => {
  it("has a fixture for every ecosystem discovery reads", () => {
    assert.deepEqual(FIXTURES, [
      "ambiguous",
      "bun",
      "docker",
      "dotnet",
      "go",
      "gradle",
      "maven",
      "npm",
      "pnpm",
      "python",
      "ruby",
      "rust",
      "terraform",
      "yarn",
    ]);
  });

  // The goldens describe the fixture trees as written. Discovery reads the migrated copy, whose
  // config holds the "version" key 2.0 requires (#44): the golden's byte count, with those bytes.
  const addedBytes = (name) => {
    const config = (root) => join(root, name, ".github/ci-kit.json");
    const original = join(import.meta.dirname, "fixtures/discover/trees");
    return existsSync(config(original)) ? statSync(config(TREES)).size - statSync(config(original)).size : 0;
  };

  for (const name of FIXTURES) {
    it(`${name}: matches expected/${name}.json`, () => {
      const document = discoverRepository(join(TREES, name));
      document.scan.bytesRead -= addedBytes(name);
      const text = `${JSON.stringify(document, null, 2)}\n`;
      const golden = join(EXPECTED, `${name}.json`);
      if (process.env.UPDATE_GOLDEN) {
        mkdirSync(EXPECTED, { recursive: true });
        writeFileSync(golden, text);
      }
      assert.equal(text, readFileSync(golden, "utf8"));
    });
  }

  it("reads each JavaScript layout's workspaces and suggests ci-kit's", () => {
    const of = (name) => discoverRepository(join(TREES, name));
    assert.deepEqual(of("npm").suggestion, {
      workspaces: ["apps/*", "packages/*"],
      confidence: "declared",
      basis: "package.json",
    });
    assert.deepEqual(of("npm").config.workspacesMatchSuggestion, true);
    // `libs/**` and a negation aren't ci-kit patterns, so the members are spelled out.
    assert.deepEqual(of("pnpm").suggestion.workspaces, ["apps/site", "libs/core/util"]);
    assert.equal(of("pnpm").suggestion.confidence, "inferred");
    assert.deepEqual(of("yarn").workspaces[0].members, ["packages/a", "packages/b"]);
    assert.equal(of("yarn").workspaces[0].tool, "yarn");
    assert.equal(of("yarn").workspaces[0].toolConfidence, "inferred");
    assert.equal(of("bun").workspaces[0].tool, "bun");
  });

  it("reads the other ecosystems' workspaces", () => {
    const members = (name) => discoverRepository(join(TREES, name)).workspaces.map((ws) => [ws.tool, ws.members]);
    assert.deepEqual(members("go"), [["go", ["lib", "services/api"]]]);
    assert.deepEqual(members("rust"), [["cargo", ["crates/cli", "crates/core"]]]);
    assert.deepEqual(members("python"), [["uv", ["packages/a", "packages/b"]]]);
    assert.deepEqual(members("gradle"), [["gradle", ["app", "lib/core"]]]);
    assert.deepEqual(members("maven"), [["maven", ["a", "b"]]]);
    assert.deepEqual(members("dotnet"), [
      ["dotnet", ["src/Acme.Api", "src/Acme.Core", "tests/Acme.Api.Tests"]],
      ["dotnet", ["tools/Acme.Gen"]],
    ]);
    assert.deepEqual(members("ruby"), [], "Bundler has no workspaces: each gem and bundle is a component");
  });

  it("finds every component the dotnet and ruby adapters find in their acceptance fixtures, by the same name", () => {
    // Regression: discovery read neither ecosystem, so a .NET or Ruby repository came back with no
    // ecosystem, no component and nothing unknown, as if it were empty.
    for (const id of ["dotnet", "ruby"]) {
      const fixture = join(migratedFixture("ecosystems"), id);
      const document = discoverRepository(fixture);
      assert.deepEqual(
        document.ecosystems.map((item) => [item.id, item.confidence]),
        [[id, "declared"]]
      );
      assert.deepEqual(document.unknown, [], id);
      const found = new Map(document.components.map((item) => [item.dir, item]));
      const adapter = scanAdapter(id, checkoutReader(fixture), { include: ["apps/*", "tools/*"] });
      assert.ok(adapter.components.length > 0, id);
      for (const expected of adapter.components) {
        const item = found.get(expected.dir === "" ? "." : expected.dir);
        assert.ok(item, `${id}: discovery has no component in ${expected.dir}`);
        assert.equal(item.ecosystem, id);
        assert.equal(item.manifest, expected.manifest);
        // A Ruby application has no gem name: the adapter names it after its directory.
        assert.equal(item.name ?? baseOf(expected.dir), expected.name, expected.dir);
      }
    }
  });

  it("reports what it can't read as unknown, never as a guess", () => {
    const document = discoverRepository(join(TREES, "ambiguous"));
    assert.equal(document.suggestion.workspaces, null);
    assert.equal(document.config.status, "invalid");
    assert.deepEqual(reasons(document), [
      ".: lockfiles for npm and yarn: which one the repository uses is ambiguous",
      ".github/workflows/flow.yml: no jobs read (not block-style YAML, or not a workflow)",
      "broken/package.json: not valid JSON",
      "go/go.mod: no module line",
      "gradle/settings.gradle: an include whose projects aren't string literals: the project directories aren't certain",
      "gradle/settings.gradle: an includeBuild (composite build): the project directories aren't certain",
      'maven/pom.xml: member "../../outside" points outside the repository',
      'maven/pom.xml: member "missing" has no pom.xml',
      "maven/pom.xml: modules declared in a profile",
      "maven/pom.xml: no plain artifactId",
      "package.json: packageManager isn't <npm|pnpm|yarn|bun>@<version>",
      "package.json: scripts.test isn't a single-line command of at most 500 characters",
      "pnpm-workspace.yaml: packages isn't a plain list",
      "rust/Cargo.toml: package.name isn't a plain string",
      "rust/Cargo.toml: workspace members or exclude aren't a plain list of strings",
    ]);
    const root = document.components.find((item) => item.manifest === "package.json");
    assert.deepEqual(root.commands, { build: "tsc" });
  });
});

describe("discovery scan bounds", () => {
  it("never follows a symbolic link, inside the root or out of it", () => {
    const outside = tree({ "package.json": '{"name":"outside"}', "Cargo.toml": '[package]\nname = "outside"\n' });
    const root = tree({ "package.json": '{"name":"inside"}' });
    symlinkSync(outside, join(root, "linked-dir"));
    symlinkSync(join(outside, "Cargo.toml"), join(root, "Cargo.toml"));
    symlinkSync(join(root, "package.json"), join(root, "again.json"));
    const document = discoverRepository(root);
    assert.deepEqual(
      document.components.map((item) => item.name),
      ["inside"]
    );
    assert.equal(document.scan.symlinks, 3);
    assert.deepEqual(reasons(document), [".: 3 symbolic links weren't followed"]);
    // A link it didn't follow could be a package.json: no workspace suggestion from this scan.
    assert.equal(document.suggestion.workspaces, null);
    assert.match(document.suggestion.basis, /symbolic links it didn't follow/);
  });

  it("skips dependency and VCS directories", () => {
    const root = tree({
      "package.json": '{"name":"app"}',
      "node_modules/left-pad/package.json": '{"name":"left-pad"}',
      "vendor/github.com/x/go.mod": "module github.com/x\n",
      ".git/config": "",
      "rust/target/debug/Cargo.toml": '[package]\nname = "built"\n',
    });
    const document = discoverRepository(root);
    assert.deepEqual(
      document.components.map((item) => item.name),
      ["app"]
    );
    assert.equal(document.scan.dirsSkipped, 4);
    assert.ok(SKIPPED_DIRS.includes("node_modules"));
  });

  it("stops at the depth limit and the entry limit, and says so", () => {
    const root = tree({ "a/b/c/package.json": '{"name":"deep"}', "package.json": '{"name":"top"}' });
    const shallow = discoverRepository(root, { limits: { ...LIMITS, maxDepth: 2 } });
    assert.deepEqual(
      shallow.components.map((item) => item.name),
      ["top"]
    );
    assert.deepEqual(reasons(shallow), [".: 1 directories below the depth limit weren't read"]);
    // The root has two entries and the budget one: it isn't listed in part, in whatever order the
    // file system returns entries, but not at all.
    const truncated = discoverRepository(root, { limits: { ...LIMITS, maxEntries: 1 } });
    assert.equal(truncated.scan.truncated, true);
    assert.equal(truncated.scan.entries, 0);
    assert.deepEqual(truncated.components, []);
    assert.deepEqual(reasons(truncated), [".: the scan stopped at 0 entries: findings may be incomplete"]);
    assert.equal(truncated.suggestion.workspaces, null);
    assert.match(truncated.suggestion.basis, /^the scan is incomplete \(the entry limit\)/);
  });

  it("reads a directory only as far as the entry budget, and lists one that fits whole", () => {
    const root = tree({ "package.json": '{"name":"top"}', "a/x": "", "a/y": "", "a/z": "" });
    const listing = listRepository(root, { ...LIMITS, maxEntries: 3 });
    assert.deepEqual(listing.files, ["package.json"]);
    assert.equal(listing.scan.entries, 2);
    assert.equal(listing.scan.truncated, true);
    const fits = listRepository(root, { ...LIMITS, maxEntries: 5 });
    assert.deepEqual(fits.files, ["a/x", "a/y", "a/z", "package.json"]);
    assert.equal(fits.scan.truncated, false);
  });

  it("fails on a root it can't list, and notes a directory below it that it can't", () => {
    // EACCES is injected rather than made with chmod, so the test holds when it runs as root.
    const root = tree({ "package.json": '{"name":"top"}', "locked/package.json": '{"name":"locked"}' });
    const fs = createRequire(import.meta.url)("node:fs");
    const original = fs.opendirSync;
    const denied = new Set([join(root, "locked")]);
    fs.opendirSync = function (path, ...rest) {
      if (denied.has(path)) {
        throw Object.assign(new Error(`EACCES: permission denied, opendir '${path}'`), { code: "EACCES" });
      }
      return original.call(this, path, ...rest);
    };
    syncBuiltinESMExports();
    try {
      const document = discoverRepository(root);
      assert.equal(document.scan.dirsUnreadable, 1);
      assert.deepEqual(
        document.components.map((item) => item.name),
        ["top"]
      );
      assert.equal(document.suggestion.workspaces, null);
      assert.match(document.suggestion.basis, /directories it couldn't list/);
      denied.add(root);
      assert.throws(() => listRepository(root), { code: "EACCES" });
      const lines = [];
      assert.equal(runDiscover({ root, out: (line) => lines.push(line) }), 2);
      assert.deepEqual(lines, ["::error::ci-kit discover: can't read the root directory (EACCES)."]);
    } finally {
      fs.opendirSync = original;
      syncBuiltinESMExports();
    }
  });

  it("never parses a file over the size cap, and stops at the byte budget, shallowest first", () => {
    const root = tree({
      "package.json": '{"name":"top"}',
      "big/package.json": `{"name":"big","description":"${"x".repeat(200)}"}`,
      "a/package.json": '{"name":"a"}',
      "b/c/package.json": '{"name":"c"}',
    });
    const capped = discoverRepository(root, { limits: { ...LIMITS, maxFileBytes: 100 } });
    assert.deepEqual(reasons(capped).slice(0, 1), ["big/package.json: not read: larger than 100 bytes"]);
    assert.equal(capped.suggestion.workspaces, null);
    const budget = discoverRepository(root, { limits: { ...LIMITS, maxTotalBytes: 30 } });
    assert.deepEqual(
      budget.components.map((item) => item.name),
      ["top", "a"]
    );
    assert.ok(budget.scan.bytesRead <= 30);
    assert.ok(reasons(budget).includes("b/c/package.json: not read: the 30-byte read budget is spent"));
  });

  it("reads only listed files, and not a file swapped for a link after the listing", () => {
    const outside = tree({ "secret.json": "{}" });
    const root = tree({ "package.json": "{}" });
    const { read } = createReader(root, ["package.json"]);
    assert.deepEqual(read("../secret.json"), { skipped: "not listed" });
    rmSync(join(root, "package.json"));
    symlinkSync(join(outside, "secret.json"), join(root, "package.json"));
    // With O_NOFOLLOW the open refuses the link; without it (Windows) the open follows it, and the
    // check after the open finds the path isn't the file it opened. Either way nothing is read.
    assert.deepEqual(read("package.json"), {
      skipped: constants.O_NOFOLLOW === undefined ? "replaced while it was opened" : "a symbolic link now",
    });
    rmSync(join(root, "package.json"));
    mkdirSync(join(root, "package.json"));
    assert.deepEqual(read("package.json"), { skipped: "not a regular file" });
  });

  it("opens a FIFO swapped in after the listing without blocking, and doesn't read it", (t) => {
    if (process.platform === "win32") {
      // Git Bash's mkfifo makes an MSYS emulation, not a FIFO Windows opens as one.
      t.skip("Windows has no FIFOs");
      return;
    }
    const root = tree({ "package.json": "{}" });
    rmSync(join(root, "package.json"));
    if (spawnSync("mkfifo", [join(root, "package.json")]).status !== 0) {
      t.skip("no mkfifo here");
      return;
    }
    const { read } = createReader(root, ["package.json"]);
    assert.deepEqual(read("package.json"), { skipped: "not a regular file" });
  });

  it("doesn't read a file removed or replaced just after the open", () => {
    const root = tree({ "package.json": '{"name":"inside"}', "other.json": "{}" });
    const { read } = createReader(root, ["package.json", "other.json"]);
    const fs = createRequire(import.meta.url)("node:fs");
    const original = fs.openSync;
    fs.openSync = function (path, ...rest) {
      const fd = original.call(this, path, ...rest);
      if (path === join(root, "package.json")) {
        rmSync(path);
      } else if (path === join(root, "other.json")) {
        rmSync(path);
        writeFileSync(path, '{"name":"new"}');
      }
      return fd;
    };
    syncBuiltinESMExports();
    try {
      assert.deepEqual(read("package.json"), { skipped: "replaced while it was opened" });
      assert.deepEqual(read("other.json"), { skipped: "replaced while it was opened" });
    } finally {
      fs.openSync = original;
      syncBuiltinESMExports();
    }
  });

  it("doesn't read a file swapped for a link between the check and the open, without O_NOFOLLOW", () => {
    // Where the platform has no O_NOFOLLOW (Windows), the open follows a link that appears after
    // the check; the opened file then isn't the one checked, and isn't read.
    const outside = tree({ "secret.json": '{"name":"secret"}' });
    const root = tree({ "package.json": '{"name":"inside"}' });
    const { read } = createReader(root, ["package.json"]);
    const fs = createRequire(import.meta.url)("node:fs");
    const original = fs.openSync;
    fs.openSync = function (path, flags, ...rest) {
      if (path === join(root, "package.json")) {
        rmSync(path);
        symlinkSync(join(outside, "secret.json"), path);
        return original.call(this, path, flags & ~(fs.constants.O_NOFOLLOW ?? 0), ...rest);
      }
      return original.call(this, path, flags, ...rest);
    };
    syncBuiltinESMExports();
    try {
      assert.deepEqual(read("package.json"), { skipped: "replaced while it was opened" });
    } finally {
      fs.openSync = original;
      syncBuiltinESMExports();
    }
  });

  it("doesn't read through a listed directory swapped for a link after the listing", () => {
    const outside = tree({ "package.json": '{"name":"outside"}' });
    const root = tree({ "a/package.json": '{"name":"a"}' });
    const { read } = createReader(root, ["a/package.json"]);
    renameSync(join(root, "a"), join(root, "a.moved"));
    symlinkSync(outside, join(root, "a"));
    assert.deepEqual(read("a/package.json"), { skipped: "a parent directory is a symbolic link now" });
  });

  it("doesn't descend into a directory swapped for a link after its parent was listed", () => {
    const outside = tree({ "package.json": '{"name":"outside"}' });
    const root = tree({ "a/package.json": '{"name":"a"}', "package.json": '{"name":"top"}' });
    const fs = createRequire(import.meta.url)("node:fs");
    const original = fs.opendirSync;
    let swapped = false;
    fs.opendirSync = function (path, ...rest) {
      const handle = original.call(this, path, ...rest);
      if (!swapped && path === root) {
        // Once the root's entries are read (`a` is a directory then), swap `a` for a link.
        const close = handle.closeSync.bind(handle);
        handle.closeSync = () => {
          close();
          swapped = true;
          renameSync(join(root, "a"), join(root, "a.moved"));
          symlinkSync(outside, join(root, "a"));
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    let document;
    try {
      document = discoverRepository(root);
    } finally {
      fs.opendirSync = original;
      syncBuiltinESMExports();
    }
    assert.ok(swapped);
    assert.deepEqual(
      document.components.map((item) => item.name),
      ["top"]
    );
    assert.deepEqual(reasons(document), [".: 1 symbolic links weren't followed"]);
  });

  it("is deterministic: the same tree, in any listing order, gives the same document", () => {
    const files = { "b/package.json": '{"name":"b"}', "a/package.json": '{"name":"a"}', "package.json": "{}" };
    const read = (path) => ({ text: files[path] });
    const one = discover({ files: Object.keys(files), read });
    const two = discover({ files: Object.keys(files).reverse(), read });
    assert.equal(JSON.stringify(one), JSON.stringify(two));
    assert.equal(one.version, DISCOVERY_VERSION);
  });
});

describe("discovery manifest readers", () => {
  it("pnpm-workspace.yaml: block and flow lists, or unsupported", () => {
    assert.deepEqual(readPnpmWorkspace("packages: ['a/*', \"b\"]\n"), { packages: ["a/*", "b"], unsupported: null });
    assert.deepEqual(readPnpmWorkspace("catalog:\n  x: 1\n"), { packages: [], unsupported: null });
    // A block sequence at the key's own indent, then the next key.
    assert.deepEqual(readPnpmWorkspace("packages:\n- a # first\n- 'b'\nfoo: x\n- c\n"), {
      packages: ["a", "b"],
      unsupported: null,
    });
    assert.deepEqual(readPnpmWorkspace("packages:\n  - a\n\n  # note\n  - b\n"), {
      packages: ["a", "b"],
      unsupported: null,
    });
    assert.equal(readPnpmWorkspace("packages:\n-\n").unsupported, "packages isn't a plain list");
    assert.equal(readPnpmWorkspace("packages: [[a]]\n").unsupported, "packages isn't a plain list");
    assert.equal(readPnpmWorkspace("packages: [*alias]\n").unsupported, "packages isn't a plain list");
    assert.equal(readPnpmWorkspace("packages: &anchor\n  - a\n").unsupported, "packages isn't a plain list");
    assert.equal(readPnpmWorkspace("packages:\n  - *alias\n").unsupported, "packages isn't a plain list");
    assert.equal(readPnpmWorkspace("packages:\n  key: value\n").unsupported, "packages isn't a plain list");
    // A quoted key is the same key; a packages key it can't read is never an empty list.
    assert.deepEqual(readPnpmWorkspace('"packages": ["apps/*"]\n'), { packages: ["apps/*"], unsupported: null });
    assert.deepEqual(readPnpmWorkspace("'packages':\n  - a\n"), { packages: ["a"], unsupported: null });
    for (const text of ["{packages: [a]}\n", "? packages\n: [a]\n", '"pack\\x61ges": [a]\n', "packages : [a]\n"]) {
      const read = readPnpmWorkspace(text);
      assert.ok(read.packages === null || read.packages.length > 0, text);
    }
  });

  it("TOML: strings and string lists, and says which keys it couldn't read", () => {
    const { values, unsupported } = readToml(
      [
        'title = "a # not a comment"',
        '[a."b"]',
        'list = [\'x\', "y\\"z",]',
        "number = 1",
        "inline = { x = 1 }",
        'text = """',
        "skipped",
        '"""',
        "after = 'ok'",
        "[[bin]]",
        'name = "tool"',
        "= broken",
      ].join("\n")
    );
    assert.equal(values.get("title"), "a # not a comment");
    assert.deepEqual(values.get("a.b.list"), ["x", 'y"z']);
    assert.equal(values.get("a.b.after"), "ok");
    assert.equal(values.get("[[bin]].name"), "tool");
    assert.deepEqual(sortedSet(unsupported), ["a.b.inline", "a.b.number", "a.b.text"]);
    assert.ok(readToml("x = [1, 2]").unsupported.has("x"));
    assert.ok(readToml("x = 'a' 'b'").unsupported.has("x"));
  });

  it("TOML: decodes every escape TOML 1.0 has, and leaves any other unread instead of changing it", () => {
    const { values, unsupported } = readToml(
      [
        'a = "cli\\u002Dapp"',
        'b = "\\U0001F600 \\b\\t\\n\\f\\r\\"\\\\"',
        "c = [\"x\\u0041\", '\\u0041']",
        'd = "\\x41"',
        'e = "\\e"',
        'f = "\\uD800"',
        'g = "\\u12"',
        'h = ["ok", "\\q"]',
      ].join("\n")
    );
    assert.equal(values.get("a"), "cli-app");
    assert.equal(values.get("b"), '\u{1F600} \b\t\n\f\r"\\');
    assert.deepEqual(values.get("c"), ["xA", "\\u0041"]);
    assert.deepEqual(sortedSet(unsupported), ["d", "e", "f", "g", "h"]);
  });

  it("TOML: a multi-line array, quoted brackets and all", () => {
    const { values } = readToml('[workspace]\nmembers = [\n  "a]", # one\n  "[b",\n  \'c\',\n]\nafter = "x"\n');
    assert.deepEqual(values.get("workspace.members"), ["a]", "[b", "c"]);
    assert.equal(values.get("workspace.after"), "x");
  });

  it("go.mod and go.work", () => {
    assert.deepEqual(readGoMod("// c\nmodule example.com/x // trailing\n"), { module: "example.com/x" });
    assert.deepEqual(readGoWork('use ./one\nuse (\n  ./two\n  "./three"\n)\n'), {
      uses: ["./one", "./two", "./three"],
      unsupported: [],
    });
    // The inline and block forms read their argument the same way: quoted, with spaces, or raw.
    assert.deepEqual(
      readGoWork('go 1.22\nuse "./my lib" // c\nuse(\n  `./raw dir`\n  "./q\\"x" // c\n)\nuse ./a//b\n'),
      { uses: ["./my lib", "./raw dir", './q"x', "./a"], unsupported: [] }
    );
    assert.deepEqual(readGoWork('use "./open\nuse a b\nuse "\\x"\nuse (\n  a b\n  "c\n)\n').unsupported, [
      "a use line discovery can't read",
      "a use line discovery can't read",
      "a use line discovery can't read",
      "a use line discovery can't read",
      "a use line discovery can't read",
    ]);
  });

  it("go.work: whitespace other than a space or a tab makes the line unsupported, and never hangs", () => {
    // A vertical tab, a form feed or a no-break space between two arguments used to stop the
    // bare-word tokenizer without moving it forward.
    const started = Date.now();
    for (const space of ["\u000b", "\f", " ", " "]) {
      assert.deepEqual(readGoWork(`use ./a${space}./b\n`), {
        uses: [],
        unsupported: ["a use line discovery can't read"],
      });
      assert.deepEqual(readGoWork(`use (\n  ./a${space}./b\n)\n`).unsupported, ["a use line discovery can't read"]);
    }
    assert.ok(Date.now() - started < 1000);
    // Spaces, tabs and quoted paths read as before.
    assert.deepEqual(readGoWork('use\t./a\nuse "./b c"\n'), { uses: ["./a", "./b c"], unsupported: [] });
  });

  it("Gradle settings: literal includes in Groovy and Kotlin; anything else is unsupported", () => {
    assert.deepEqual(readGradleSettings("rootProject.name = 'r'\ninclude ':a', ':b:c'\ninclude(\n  \":d\",\n)\n"), {
      name: "r",
      projects: [":a", ":b:c", ":d"],
      unsupported: [],
      relocated: [],
      relocatedAll: false,
    });
    const dynamic = readGradleSettings(
      'include(":a")\nproject(":a").projectDir = file("x")\nval s = "//not a comment"\n'
    );
    assert.deepEqual(dynamic.projects, [":a"]);
    assert.deepEqual(dynamic.unsupported, ["a projectDir override"]);
    assert.deepEqual([dynamic.relocated, dynamic.relocatedAll], [["a"], false]);
    const every = readGradleSettings(
      "include 'a'\nrootProject.children.each { it.projectDir = file(\"x/${it.name}\") }\n"
    );
    assert.deepEqual([every.relocated, every.relocatedAll], [[], true]);
    assert.equal(
      readGradleSettings('include("$name")').unsupported[0],
      "an include whose projects aren't string literals"
    );
  });

  it("Maven: the project's own artifactId, not its parent's or a dependency's", () => {
    assert.deepEqual(
      readMavenPom(
        "<project><parent><artifactId>p</artifactId></parent><build><plugins><plugin><artifactId>x</artifactId></plugin></plugins></build><artifactId>own</artifactId><modules><module>m</module></modules></project>"
      ),
      { name: "own", modules: ["m"], unsupported: [] }
    );
    assert.deepEqual(readMavenPom("<project><build/><artifactId>own</artifactId></project>").name, "own");
    assert.deepEqual(readMavenPom("<project><!-- open <artifactId>x</artifactId></project>"), {
      name: null,
      modules: [],
      unsupported: ["an unclosed comment"],
    });
    assert.deepEqual(readMavenPom("<project><build><artifactId>x</artifactId></project>").unsupported, [
      "an unclosed <build>",
    ]);
    assert.equal(readMavenPom("<project><artifactId><x/></artifactId></project>").name, null);
  });

  it("parses a hostile manifest at the size cap in linear time", () => {
    const size = LIMITS.maxFileBytes;
    const fill = (unit) => unit.repeat(Math.floor(size / unit.length));
    const cases = [
      () => readMavenPom(fill("<!--")),
      () => readMavenPom(`<project>${fill("<build>")}`),
      () => readMavenPom(`<project>${fill("<profiles>")}`),
      () => readMavenPom(`<project><artifactId>${fill(" ")}x`),
      () => readMavenPom(`<project><modules>${fill("<module>")}`),
      () => readGradleSettings(fill("include ")),
      () => readGradleSettings(fill("include ':a'x")),
      () => readPnpmWorkspace(`packages:\n  - a${fill(" ")}x\n`),
      () => readPnpmWorkspace(`packages: ${fill(" ")}x`),
      () => readToml(fill("a = [")),
      () => readToml(`members = [\n${fill('"a",\n')}]`),
      () => readSolution(`Microsoft Visual Studio Solution File, Format Version 12.00\n${fill('Project("{')}`, "a.sln"),
      () => readSolution(`<Solution>${fill('<Project Path="a/a.csproj" />')}</Solution>`, "a.slnx"),
      () => readGemspecName(fill("s.name = ")),
      () => readGemspecName(fill('"#{')),
      () => readGemspecName(fill("Gem::Specification.new(")),
      () => readGemspecName(`${fill("Gem::Specification.new { ").slice(0, size / 2)}${"} ".repeat(10_000)}`),
      () => readGemspecName(`${fill("Gem::Specification.new do ").slice(0, size / 2)}${"end\n".repeat(10_000)}`),
    ];
    for (const parse of cases) {
      const started = process.hrtime.bigint();
      parse();
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      assert.ok(ms < 2000, `${parse} took ${Math.round(ms)} ms`);
    }
  });

  it(".NET: each project file is a component, and a solution's projects are its members", () => {
    const sln = (...paths) =>
      [
        "Microsoft Visual Studio Solution File, Format Version 12.00",
        ...paths.map(
          (path, i) =>
            `Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "p${i}", "${path}", "{0000000${i}-0000-0000-0000-000000000000}"`
        ),
        "",
      ].join("\n");
    const files = {
      "All.sln": sln("src\\A\\A.csproj", "src\\Missing\\Missing.csproj"),
      "bad/Props.sln": sln("$(Root)\\x.csproj"),
      "bad/Outside.sln": sln("..\\..\\x.csproj"),
      "bad/NotOne.sln": "just text\n",
      "bad/Broken.slnx": "<Solution><Project /></Solution>",
      "src/A/A.csproj": "<Project />",
      "src/B/B.fsproj": "<Project />",
      "src/B/B.Tests.csproj": "<Project />",
      "src/C/.csproj": "<Project />",
      "src/D/packages.lock.json": "{}",
    };
    const document = discover({ files: Object.keys(files), read: (path) => ({ text: files[path] }) });
    assert.deepEqual(
      document.components.map((item) => [item.ecosystem, item.dir, item.name]),
      [
        ["dotnet", "src/A", "A"],
        ["dotnet", "src/B", "B.Tests"],
        ["dotnet", "src/B", "B"],
        ["dotnet", "src/C", null],
      ]
    );
    assert.deepEqual(document.ecosystems, [
      { id: "dotnet", confidence: "declared", tools: ["dotnet", "nuget"], components: 4 },
    ]);
    assert.deepEqual(
      document.workspaces.map((item) => [item.manifest, item.patterns, item.members]),
      [["All.sln", ["src/A/A.csproj", "src/Missing/Missing.csproj"], ["src/A"]]]
    );
    assert.deepEqual(reasons(document), [
      'All.sln: project "src/Missing/Missing.csproj" has no project file',
      "bad/Broken.slnx: a <Project> without a Path: the solution's projects aren't certain",
      "bad/NotOne.sln: not a Visual Studio solution file: the solution's projects aren't certain",
      `bad/Outside.sln: the project "..\\\\..\\\\x.csproj" isn't an MSBuild project file ci-kit can read: the solution's projects aren't certain`,
      `bad/Props.sln: the project "$(Root)\\\\x.csproj" isn't an MSBuild project file ci-kit can read: the solution's projects aren't certain`,
      "src/B: project files B.Tests.csproj and B.fsproj: which one owns the directory's files is ambiguous",
      "src/C/.csproj: a project file with no name before its extension",
    ]);
  });

  it("Ruby: each gemspec is a gem, a bundle without one an application, and a name ci-kit can't read is unknown", () => {
    const spec = (name) => `Gem::Specification.new do |s|\n  s.name = ${name}\nend\n`;
    const files = {
      Gemfile: 'gem "a", path: "gems/a"\n',
      "Gemfile.lock": "",
      "gems/a/a.gemspec": spec('"a"'),
      "gems/b/b.gemspec": 'Gem::Specification.new("b", "1.0") { |s| s.summary = "b" }\n',
      "gems/dynamic/dynamic.gemspec": spec("File.basename(__dir__)"),
      "gems/none/none.gemspec": "Gem::Specification.new do |s|\nend\n",
      "gems/odd/odd.gemspec": spec('"not a gem name!"'),
      "gems/evaled/evaled.gemspec": `Gem::Specification.new { |s| s.name = "a"; eval('s.name = "b"') }\n`,
      "gems/deep/deep.gemspec": `x = ${'"#{'.repeat(100)}\n`,
      "gems/two/one.gemspec": spec('"one"'),
      "gems/two/two.gemspec": spec('"two"'),
      "apps/web/Gemfile": "",
      "apps/web/gems.rb": "",
      "apps/api/gems.rb": "",
      "apps/api/gems.locked": "",
      "gems/big/big.gemspec": spec('"big"'),
    };
    const read = (path) => (path === "gems/big/big.gemspec" ? { skipped: "over the size cap" } : { text: files[path] });
    const document = discover({ files: Object.keys(files), read });
    assert.deepEqual(
      document.components.map((item) => [item.dir, item.manifest, item.name]),
      [
        [".", "Gemfile", null],
        ["apps/api", "apps/api/gems.rb", null],
        ["apps/web", "apps/web/Gemfile", null],
        ["gems/a", "gems/a/a.gemspec", "a"],
        ["gems/b", "gems/b/b.gemspec", "b"],
        ["gems/deep", "gems/deep/deep.gemspec", null],
        ["gems/dynamic", "gems/dynamic/dynamic.gemspec", null],
        ["gems/evaled", "gems/evaled/evaled.gemspec", null],
        ["gems/none", "gems/none/none.gemspec", null],
        ["gems/odd", "gems/odd/odd.gemspec", null],
        ["gems/two", "gems/two/one.gemspec", "one"],
        ["gems/two", "gems/two/two.gemspec", "two"],
      ],
      "an unread gemspec is no component, and its directory is no application either"
    );
    assert.deepEqual(document.ecosystems, [{ id: "ruby", confidence: "declared", tools: ["bundler"], components: 12 }]);
    assert.deepEqual(
      document.lockfiles.map((item) => [item.path, item.manager]),
      [
        ["Gemfile.lock", "bundler"],
        ["apps/api/gems.locked", "bundler"],
      ]
    );
    assert.deepEqual(reasons(document), [
      "apps/web: both a Gemfile and a gems.rb: which one Bundler reads is ambiguous",
      "gems/big/big.gemspec: not read: over the size cap",
      `gems/deep/deep.gemspec: not Ruby ci-kit can read: strings interpolated more than 64 deep`,
      "gems/dynamic/dynamic.gemspec: the gem's name isn't a string ci-kit can read",
      "gems/evaled/evaled.gemspec: it calls eval, which ci-kit doesn't follow",
      "gems/none/none.gemspec: no gem name ci-kit can read",
      "gems/odd/odd.gemspec: the gem's name isn't one RubyGems takes",
      "gems/two: gemspecs one.gemspec and two.gemspec: which gem owns the directory's files is ambiguous",
    ]);
  });

  it("rejects workspace patterns ci-kit's matcher would read differently", () => {
    const files = {
      "package.json": JSON.stringify({ version: 1, workspaces: ["{a,b}/*", "/abs", "../up", "c/**x"] }),
      "a/x/package.json": '{"name":"x"}',
    };
    const document = discover({ files: Object.keys(files), read: (path) => ({ text: files[path] }) });
    assert.equal(document.suggestion.workspaces, null);
    assert.deepEqual(reasons(document), [
      'package.json: member "../up" points outside the repository',
      'package.json: member "/abs" points outside the repository',
      'package.json: unsupported member pattern "c/**x"',
      'package.json: unsupported member pattern "{a,b}/*"',
    ]);
  });

  it("leaves the suggestion unknown for nested or conflicting workspace roots", () => {
    const run = (files) => discover({ files: Object.keys(files), read: (path) => ({ text: files[path] }) });
    const nested = run({
      "package.json": '{"version":1,"workspaces":["apps/*"]}',
      "apps/a/package.json": '{"name":"a","workspaces":["x/*"]}',
    });
    assert.equal(nested.suggestion.workspaces, null);
    assert.ok(
      reasons(nested).includes(
        "apps/a/package.json: a workspace root below the repository root: ci-kit reads one workspace graph"
      )
    );
    const conflicting = run({
      "package.json": '{"version":1,"workspaces":["apps/*"]}',
      "pnpm-workspace.yaml": "packages:\n  - libs/*\n",
      "apps/a/package.json": '{"name":"a"}',
      "libs/b/package.json": '{"name":"b"}',
    });
    assert.equal(conflicting.suggestion.workspaces, null);
    assert.ok(reasons(conflicting).includes(".: package.json and pnpm-workspace.yaml declare different workspaces"));
    const agreeing = run({
      "package.json": '{"packageManager":"pnpm@9.0.0","workspaces":["apps/*"]}',
      "pnpm-workspace.yaml": "packages: [apps/*]\n",
      "yarn.lock": "",
      "apps/a/package.json": '{"name":"a"}',
    });
    assert.deepEqual(agreeing.suggestion, {
      workspaces: ["apps/*"],
      confidence: "declared",
      basis: "pnpm-workspace.yaml",
    });
    assert.ok(reasons(agreeing).includes(".: packageManager says pnpm, but the lockfile here is yarn's"));
  });

  it("notes a scripts entry that isn't a short, single-line string", () => {
    const files = { "package.json": JSON.stringify({ name: "x", scripts: { lint: "x".repeat(501), test: 1 } }) };
    const document = discover({ files: Object.keys(files), read: (path) => ({ text: files[path] }) });
    assert.deepEqual(document.components[0].commands, {});
    assert.equal(document.unknown.length, 2);
  });

  it("checks every competing workspace declaration, and compares member lists exactly", () => {
    const run = (files) => discover({ files: Object.keys(files), read: (path) => ({ text: files[path] }) });
    // The member lists agree, but package.json has a pattern ci-kit can't read.
    const hidden = run({
      "package.json": '{"version":1,"workspaces":["apps/*","{libs,tools}/*"]}',
      "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
      "apps/web/package.json": '{"name":"web"}',
    });
    assert.deepEqual(hidden.suggestion, {
      workspaces: null,
      confidence: "unknown",
      basis: "package.json has patterns ci-kit can't read",
    });
    // `a`, `b` and `a<LF>b` are three directories: ["a", "b"] isn't ["a\nb"].
    const lf = run({
      "package.json": '{"version":1,"workspaces":["a","b"]}',
      "pnpm-workspace.yaml": 'packages:\n  - "a*b"\n',
      "a/package.json": '{"name":"a"}',
      "b/package.json": '{"name":"b"}',
      "a\nb/package.json": '{"name":"ab"}',
    });
    assert.equal(lf.suggestion.workspaces, null);
    assert.equal(lf.suggestion.basis, "conflicting workspace declarations");
  });

  it("withholds the default directory of a Gradle project a projectDir override may move", () => {
    const files = {
      "settings.gradle": "include ':app', ':lib'\nproject(':app').projectDir = file('custom/app')\n",
      "app/build.gradle": "",
      "lib/build.gradle": "",
      "custom/app/build.gradle": "",
    };
    const document = discover({ files: Object.keys(files), read: (path) => ({ text: files[path] }) });
    assert.deepEqual(document.workspaces[0].members, ["lib"]);
    assert.ok(
      reasons(document).includes(
        `settings.gradle: project ":app" may have a projectDir override: its directory isn't known`
      )
    );
  });

  it("finds the configured workflow in the listing, even one too big to read", () => {
    const files = {
      ".github/ci-kit.json": JSON.stringify({ version: 1, jobs: { test: { paths: ["**"] } } }),
      ".github/workflows/ci.yml": "",
    };
    const read = (path) => (path.endsWith(".yml") ? { skipped: "larger than 1 bytes" } : { text: files[path] });
    const document = discover({ files: Object.keys(files), read });
    assert.equal(document.config.status, "valid");
    assert.equal(document.config.workflowFound, true);
    assert.ok(reasons(document).includes(".github/workflows/ci.yml: not read: larger than 1 bytes"));
    const missing = discover({ files: [".github/ci-kit.json"], read });
    assert.equal(missing.config.workflowFound, false);
  });

  it("withholds the suggestion when the scan is incomplete, and keeps it for a complete one", () => {
    const scan = { entries: 1, truncated: false, symlinks: 0, dirsSkipped: 0, dirsTooDeep: 0, dirsUnreadable: 0 };
    const read = () => ({ skipped: "unreadable" });
    assert.deepEqual(discover({ files: [], read, scan }).suggestion, {
      workspaces: [],
      confidence: "declared",
      basis: "no JavaScript workspaces are declared",
    });
    for (const omission of [{ truncated: true }, { dirsTooDeep: 1 }, { dirsUnreadable: 1 }, { symlinks: 1 }]) {
      const suggestion = discover({ files: [], read, scan: { ...scan, ...omission } }).suggestion;
      assert.equal(suggestion.workspaces, null, JSON.stringify(omission));
      assert.match(suggestion.basis, /^the scan is incomplete/);
    }
  });
});

const sortedSet = (set) => [...set].sort();

describe("ci-kit discover", () => {
  it("prints the document with --json, and a line per finding otherwise", () => {
    const lines = [];
    assert.equal(runDiscover({ root: join(TREES, "npm"), json: true, out: (line) => lines.push(line) }), 0);
    assert.equal(JSON.parse(lines.join("\n")).version, DISCOVERY_VERSION);
    lines.length = 0;
    assert.equal(runDiscover({ root: join(TREES, "npm"), out: (line) => lines.push(line) }), 0);
    assert.deepEqual(lines, [
      "discover: 1 ecosystem, 3 components, 1 workspace, 1 workflow, 0 unknowns (6 files scanned)",
      "ecosystem node (declared): npm",
      "component node . npm-root",
      "component node apps/web @npm/web",
      "component node packages/ui @npm/ui",
      "workspace node package.json: 2 members",
      "workflow .github/workflows/ci.yml: 4 jobs",
      "config .github/ci-kit.json: valid",
      'suggest workspaces: ["apps/*","packages/*"]',
    ]);
  });

  it("starts every human-readable line with a fixed word, whatever a manifest says", () => {
    const root = tree({ "package.json": JSON.stringify({ name: "\n::error::injected\r\u2028" }) });
    const lines = [];
    runDiscover({ root, out: (line) => lines.push(line) });
    for (const line of lines.join("\n").split(/\r?\n|\r|\u2028/)) {
      assert.match(line, /^(discover:|ecosystem|component|workspace|workflow|config|suggest|unknown) /);
    }
    assert.ok(lines.includes("component node . ?::error::injected??"));
  });

  it("prints no `##[` command marker from a manifest, as text or as JSON", () => {
    const name = "x##[warning]y###[group]z";
    const root = tree({ "package.json": JSON.stringify({ name }) });
    const text = [];
    runDiscover({ root, out: (line) => text.push(line) });
    const json = [];
    runDiscover({ root, json: true, out: (line) => json.push(line) });
    for (const output of [text.join("\n"), json.join("\n")]) {
      assert.ok(!output.includes("##["), output);
    }
    assert.ok(text.includes("component node . x#?[warning]y##?[group]z"));
    assert.equal(JSON.parse(json.join("\n")).components[0].name, name);
  });

  it("fails when an option is given without its value", () => {
    for (const args of [["--root"], ["--json", "--root"], ["--root", "--json"]]) {
      const result = spawnSync(process.execPath, [CLI, "discover", ...args], {
        encoding: "utf8",
        cwd: join(TREES, "npm"),
      });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "::error::ci-kit: --root needs a value\n");
    }
    // A directory whose name starts with `-` is still a value.
    const root = tree({ "-dir/package.json": '{"name":"dash"}' });
    const result = spawnSync(process.execPath, [CLI, "discover", "--json", "--root", "-dir"], {
      encoding: "utf8",
      cwd: root,
    });
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout).components[0].name, "dash");
  });

  it("exits 2 when the root can't be read, and the CLI wires the command", () => {
    const lines = [];
    assert.equal(runDiscover({ root: join(TREES, "missing"), out: (line) => lines.push(line) }), 2);
    assert.match(lines[0], /^::error::ci-kit discover: can't read the root directory \(ENOENT\)\.$/);
    const file = join(TREES, "npm/package.json");
    assert.equal(runDiscover({ root: file, out: () => {} }), 2);
    const result = spawnSync(process.execPath, [CLI, "discover", "--root", join(TREES, "go"), "--json"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), discoverRepository(join(TREES, "go")));
  });
});

describe("discovery runs nothing", () => {
  it("spawns no child process (every child_process entry point is trapped)", () => {
    const childProcess = createRequire(import.meta.url)("node:child_process");
    const names = ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"];
    const saved = Object.fromEntries(names.map((name) => [name, childProcess[name]]));
    const calls = [];
    for (const name of names) {
      childProcess[name] = (...args) => {
        calls.push(name);
        throw new Error(`discovery called child_process.${name}`);
      };
    }
    syncBuiltinESMExports();
    try {
      for (const name of FIXTURES) {
        discoverRepository(join(TREES, name));
      }
      runDiscover({ root: join(TREES, "ambiguous"), out: () => {} });
    } finally {
      Object.assign(childProcess, saved);
      syncBuiltinESMExports();
    }
    assert.deepEqual(calls, []);
  });

  it("works under Node's permission model with read access only: no child process, worker or write", () => {
    const flag = process.allowedNodeEnvironmentFlags.has("--permission") ? "--permission" : "--experimental-permission";
    // The trees are a migrated copy in the temporary directory (#44). Discovery resolves its root as
    // the operating system does (realpathSync.native), which on Windows expands a short 8.3 name
    // such as RUNNER~1 that Node.js's own realpathSync keeps: allow both spellings.
    const reads = [...new Set([ROOT, realpathSync(TREES), realpathSync.native(TREES)])];
    const allow = reads.flatMap((path) => [`--allow-fs-read=${path}`, `--allow-fs-read=${path}/*`]);
    const trees = realpathSync.native(TREES);
    const run = (args) => spawnSync(process.execPath, [flag, ...allow, ...args], { encoding: "utf8" });
    // The sandbox does refuse a child process...
    const denied = run(["-e", "require('node:child_process').execFileSync(process.execPath, ['-v'])"]);
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /ERR_ACCESS_DENIED/);
    // ...and discovery runs to the end inside it.
    for (const name of FIXTURES) {
      const result = run([CLI, "discover", "--root", join(trees, name), "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), discoverRepository(join(TREES, name)));
    }
  });
});

// Generated trees for the bound properties: a few directory names (some skipped), manifest file
// names with arbitrary or manifest-shaped contents, and symbolic links into and out of the root.
const SEGMENTS = ["a", "b", "node_modules", ".git", "c d", "é"];
const NAMES = [
  "package.json",
  "pnpm-workspace.yaml",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "go.work",
  "pom.xml",
  "settings.gradle",
  "build.gradle.kts",
  "yarn.lock",
  "App.csproj",
  "App.sln",
  "App.slnx",
  "app.gemspec",
  "Gemfile",
  "notes.txt",
];
const CONTENT = fc.oneof(
  fc.string({ maxLength: 120 }),
  fc.json({ maxDepth: 2 }),
  fc.constantFrom(
    '{"name":"x","workspaces":["*","a/*","!b","../c"]}',
    "packages:\n  - '*'\n  - a/**\n",
    '[workspace]\nmembers = ["*", "a/*"]\n[package]\nname = "x"\n',
    "use (\n  .\n  ../..\n  ./a\n)\n",
    "include ':a', ':b:c'\nincludeBuild '..'\n",
    "<project><artifactId>x</artifactId><modules><module>../..</module><module>a</module></modules></project>",
    'Microsoft Visual Studio Solution File, Format Version 12.00\nProject("{A}") = "a", "a\\App.csproj", "{B}"\nProject("{A}") = "b", "..\\..\\b.csproj", "{C}"\n',
    '<Solution><Project Path="a/App.csproj" /><Project Path="$(X)/b.csproj" /></Solution>',
    'Gem::Specification.new do |s|\n  s.name = "app#{1}"\n  s.add_dependency "x"\nend\n',
    '"#{"#{"#{'
  )
);
const ENTRY = fc.record({
  dir: fc.array(fc.constantFrom(...SEGMENTS), { maxLength: 5 }),
  kind: fc.constantFrom("file", "file", "file", "link-out", "link-in", "link-dir-out"),
  name: fc.constantFrom(...NAMES),
  content: CONTENT,
});
const BOUNDS = fc.record({
  maxDepth: fc.integer({ min: 0, max: 4 }),
  maxEntries: fc.integer({ min: 1, max: 40 }),
  maxFileBytes: fc.integer({ min: 0, max: 200 }),
  maxTotalBytes: fc.integer({ min: 0, max: 600 }),
});

describe("discovery bound properties", () => {
  it("any generated tree: the scan stays within its caps and never reads outside the root", async () => {
    const outside = tree({
      "package.json": '{"name":"outside","workspaces":["*"]}',
      "Cargo.toml": '[package]\nname = "o"\n',
    });
    await fc.assert(
      fc.property(fc.array(ENTRY, { maxLength: 25 }), BOUNDS, (entries, limits) => {
        const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ci-kit-discover-prop-")));
        try {
          for (const entry of entries) {
            const dir = join(root, ...entry.dir);
            const path = join(dir, entry.name);
            try {
              mkdirSync(dir, { recursive: true });
              if (entry.kind === "file") {
                // Exclusive: never write through a link an earlier entry put here.
                writeFileSync(path, entry.content, { flag: "wx" });
              } else if (entry.kind === "link-out") {
                symlinkSync(join(outside, "package.json"), path);
              } else if (entry.kind === "link-in") {
                symlinkSync(root, path);
              } else {
                symlinkSync(outside, join(dir, "linked"));
              }
            } catch {
              // A path that clashes with an earlier entry: skip it.
            }
          }
          const listing = listRepository(root, limits);
          assert.ok(listing.scan.entries <= limits.maxEntries);
          for (const file of listing.files) {
            assert.ok(realpathSync(join(root, file)).startsWith(`${root}${sep}`), file);
            assert.ok(file.split("/").length - 1 <= limits.maxDepth, file);
            assert.ok(!file.split("/").some((segment) => SKIPPED_DIRS.includes(segment)), file);
          }
          const reader = createReader(root, listing.files, limits);
          const reads = [];
          const read = (file) => {
            const got = reader.read(file);
            reads.push([file, got]);
            return got;
          };
          const document = discover({ files: listing.files, read, scan: listing.scan, limits });
          let bytes = 0;
          for (const [file, got] of reads) {
            assert.ok(listing.files.includes(file), file);
            if (got.text !== undefined) {
              const size = Buffer.byteLength(readFileSync(join(root, file)));
              assert.ok(size <= limits.maxFileBytes, file);
              bytes += size;
            }
          }
          assert.equal(new Set(reads.map(([file]) => file)).size, reads.length, "each file is read at most once");
          assert.ok(bytes <= limits.maxTotalBytes);
          assert.equal(reader.state.bytesRead, bytes);
          assert.deepEqual(discoverRepository(root, { limits }).components, document.components);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }),
      RUNS
    );
  });

  it("any listing and contents: discover never throws and every list comes back sorted", async () => {
    const listing = fc.dictionary(
      fc
        .array(fc.constantFrom("a", "b", ".github/workflows", "x/y"), { maxLength: 2 })
        .chain((dirs) =>
          fc.constantFrom(...NAMES, "ci.yml", ".github/ci-kit.json").map((name) => [...dirs, name].join("/"))
        ),
      CONTENT,
      { maxKeys: 15 }
    );
    await fc.assert(
      fc.property(listing, (files) => {
        const reads = [];
        const document = discover({
          files: Object.keys(files),
          read: (path) => {
            reads.push(path);
            return { text: files[path] };
          },
        });
        assert.ok(reads.every((path) => Object.hasOwn(files, path)));
        const keys = (items, key) => items.map((item) => item[key]);
        const isSorted = (list) => list.every((item, i) => i === 0 || list[i - 1] <= item);
        assert.ok(isSorted(keys(document.ecosystems, "id")));
        assert.ok(isSorted(keys(document.lockfiles, "path")));
        assert.ok(isSorted(keys(document.workflows, "path")));
        assert.ok(isSorted(document.unknown.map((item) => `${item.path}\0${item.reason}`)));
        assert.ok(isSorted(document.components.map((item) => item.dir)));
        assert.ok(document.suggestion.workspaces === null || Array.isArray(document.suggestion.workspaces));
      }),
      { ...RUNS, numRuns: 300 }
    );
  });
});
