import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ADAPTERS,
  ADAPTER_IDS,
  ADAPTER_VERSION,
  SYMLINK,
  checkoutReader,
  commitReader,
  memoryReader,
  mergeComponentGraphs,
  readComponents,
  readComponentsAtCommit,
  scanAdapter,
} from "../src/adapters/index.mjs";
import { imageKey, readDockerfile } from "../src/adapters/docker.mjs";
import { msbuildPath, readSolution } from "../src/adapters/dotnet.mjs";
import { readGoDirectives } from "../src/adapters/go.mjs";
import { accessorOf, scanScript, tokenizeGradle } from "../src/adapters/jvm.mjs";
import { readXml } from "../src/adapters/xml.mjs";
import { expandGlob, expandMembers, MAX_RECURSIVE_DIRS, parsePattern, resolveRel } from "../src/adapters/patterns.mjs";
import { normalizeName } from "../src/adapters/python.mjs";
import { MAX_INTERPOLATION_DEPTH, tokenizeRuby } from "../src/adapters/ruby.mjs";
import { crateKey } from "../src/adapters/rust.mjs";
import { tokenizeHcl } from "../src/adapters/terraform.mjs";
import { isOpaque, readYaml } from "../src/adapters/yaml.mjs";
import { cachedReader, MAX_MANIFEST_BYTES, tryRead } from "../src/adapters/reader.mjs";
import { loadConfig, normalizeConfig } from "../src/config.mjs";
import { readToml } from "../src/discover.mjs";
import { planJobs, selectJobs } from "../src/plan.mjs";
import { ownersOf } from "../src/workspaces.mjs";
import { pullRequestCheckout } from "./cli.mjs";
import { migratedFixture } from "./helpers.mjs";

const ECOSYSTEMS = migratedFixture("ecosystems");
const golden = (id) => JSON.parse(readFileSync(join(ECOSYSTEMS, `${id}.expected.json`), "utf8"));
const includeOf = (id) => loadConfig(join(ECOSYSTEMS, id)).components.find((item) => item.adapter === id).include;
const scanOf = (id, reader) => ({
  detect: ADAPTERS[id].detect(reader),
  ...scanAdapter(id, reader, { include: includeOf(id) }),
});
const scan = (id, files, include = []) => scanAdapter(id, memoryReader(files), { include });
const unknownOf = (id, files, include) => scan(id, files, include).unknown.map((item) => `${item.dir}: ${item.reason}`);

describe("adapter/v1", () => {
  it("every adapter implements the interface, frozen", () => {
    assert.deepEqual(Object.keys(ADAPTERS).sort(), [...ADAPTER_IDS]);
    for (const [id, adapter] of Object.entries(ADAPTERS)) {
      assert.equal(adapter.id, id);
      assert.equal(adapter.version, ADAPTER_VERSION);
      assert.ok(Object.isFrozen(adapter) && Object.isFrozen(adapter.capabilities));
      for (const fn of ["detect", "components", "dependencies", "commands"]) {
        assert.equal(typeof adapter[fn], "function", `${id}.${fn}`);
      }
      for (const key of ["manifests", "tools", "members", "dependencies", "commands"]) {
        assert.ok(Array.isArray(adapter.capabilities[key]) && adapter.capabilities[key].length > 0, `${id}.${key}`);
      }
      assert.deepEqual(adapter.detect(memoryReader({})), { detected: false, tools: [], evidence: [] });
      assert.deepEqual(adapter.components(memoryReader({})), { components: [], unknown: [] });
    }
  });

  for (const id of ADAPTER_IDS) {
    it(`reads the ${id} fixture's golden components, edges and commands, in the checkout and at a commit`, () => {
      const expected = golden(id);
      assert.deepEqual(scanOf(id, checkoutReader(join(ECOSYSTEMS, id))), expected);
      const { root, base } = pullRequestCheckout({ "README.md": "x\n" }, { fixture: join(ECOSYSTEMS, id) });
      assert.deepEqual(scanOf(id, commitReader(root, base)), expected);
      assert.ok(expected.components.length >= 4 && expected.edges.length >= 3, "a fixture worth the name");
      assert.deepEqual(expected.unknown, []);
    });
  }
});

describe("adapter readers", () => {
  it("a commit reader refuses a commit the clone doesn't hold, so the plan fails", () => {
    const { root, base } = pullRequestCheckout({ "README.md": "x\n" }, { fixture: join(ECOSYSTEMS, "go") });
    assert.throws(() => commitReader(root, "f".repeat(40)), /isn't in the clone/);
    assert.throws(() => commitReader(root, "HEAD"), /isn't a full SHA/);
    assert.throws(() => readComponentsAtCommit(root, "e".repeat(40), [{ adapter: "go", include: [] }]));
    assert.equal(commitReader(root, base).read("missing/go.mod"), null);
    assert.deepEqual(commitReader(root, base).listDirs("missing"), []);
  });

  it("a checkout reader refuses symbolic links, oversized files and non-files", () => {
    const outside = mkdtempSync(join(tmpdir(), "ci-kit-outside-"));
    writeFileSync(join(outside, "package.json"), '{"name":"stolen"}');
    const root = mkdtempSync(join(tmpdir(), "ci-kit-links-"));
    writeFileSync(join(root, "package.json"), '{"name":"root","workspaces":["apps/*","linked"]}');
    mkdirSync(join(root, "apps/a"), { recursive: true });
    symlinkSync(join(outside, "package.json"), join(root, "apps/a/package.json"));
    symlinkSync(outside, join(root, "apps/b"));
    symlinkSync(outside, join(root, "linked"));
    mkdirSync(join(root, "apps/c/package.json"), { recursive: true });
    mkdirSync(join(root, "apps/d"));
    writeFileSync(join(root, "apps/d/package.json"), " ".repeat(MAX_MANIFEST_BYTES + 1));
    const reader = checkoutReader(root);
    assert.deepEqual(reader.listDirs("apps"), ["a", "c", "d"], "a linked directory isn't listed");
    assert.throws(() => reader.listDirs("apps/a/package.json"), /symbolic link/);
    const found = scanAdapter("node", reader);
    assert.deepEqual(
      found.components.map((item) => item.name),
      ["root"]
    );
    assert.deepEqual(
      found.unknown.map((item) => item.dir),
      ["apps/a", "apps/c", "apps/d", "linked"]
    );
    assert.match(found.unknown[0].reason, /symbolic link/);
    assert.match(found.unknown[1].reason, /isn't a regular file/);
    assert.match(found.unknown[2].reason, /larger than/);
  });

  it("a checkout reader refuses a symbolic link whose target is missing, never reads it as absent", () => {
    // Regression: realpath fails with ENOENT on a dangling link, which read as "no such file". The
    // Windows runner found it: there a link to /etc/hosts dangles.
    const root = mkdtempSync(join(tmpdir(), "ci-kit-dangling-"));
    const missing = join(tmpdir(), `ci-kit-missing-${process.pid}`, "nothing");
    mkdirSync(join(root, "apps"));
    symlinkSync(missing, join(root, "apps/package.json"), "file");
    symlinkSync(missing, join(root, "linked"), "dir");
    // On Windows a junction is a link to Node too; elsewhere the type is ignored.
    symlinkSync(missing, join(root, "junction"), "junction");
    writeFileSync(join(root, "file.json"), "{}");
    const reader = checkoutReader(root);
    assert.throws(() => reader.read("junction/package.json"), /junction\/package\.json is or passes through/);
    assert.throws(() => reader.listDirs("junction"), /symbolic link/);
    // A path through a file is absent, as it is in git, never an error naming the checkout.
    assert.equal(reader.read("file.json/package.json"), null);
    assert.deepEqual(reader.listDirs("file.json/x"), []);
    assert.throws(() => reader.read("apps/package.json"), /apps\/package\.json is or passes through a symbolic link/);
    assert.throws(
      () => reader.read("linked/package.json"),
      /linked\/package\.json is or passes through a symbolic link/
    );
    assert.throws(() => reader.listDirs("linked"), /symbolic link/);
    assert.deepEqual(
      tryRead(reader, "apps/package.json").error,
      "unreadable: apps/package.json is or passes through a symbolic link"
    );
    // A path that really isn't there is still absent.
    assert.equal(reader.read("apps/missing/package.json"), null);
    assert.equal(reader.read("nowhere.json"), null);
    assert.deepEqual(reader.listDirs("nowhere"), []);
  });

  it("every reader refuses a link anywhere on a path, and a path that isn't plain, alike", () => {
    // The checkout, a commit and a test's memory are the same tree here, and must answer alike: a
    // path one or more levels below a linked directory throws (git, which finds no tree below a
    // link, used to read it as absent), and so does a path that could leave the repository.
    const root = mkdtempSync(join(tmpdir(), "ci-kit-contract-"));
    mkdirSync(join(root, "real/sub/deep"), { recursive: true });
    writeFileSync(join(root, "real/sub/deep/package.json"), "{}");
    writeFileSync(join(root, "real/package.json"), "{}");
    symlinkSync("real", join(root, "link"), "dir");
    writeFileSync(join(root, "file.json"), "{}");
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.symlinks=true",
          ...args,
        ],
        { cwd: root, encoding: "utf8" }
      ).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "tree");
    const readers = {
      checkout: checkoutReader(root),
      commit: commitReader(root, git("rev-parse", "HEAD")),
      memory: memoryReader({
        "real/sub/deep/package.json": "{}",
        "real/package.json": "{}",
        "file.json": "{}",
        link: SYMLINK,
      }),
    };
    for (const [name, reader] of Object.entries(readers)) {
      assert.equal(reader.read("real/sub/deep/package.json"), "{}", name);
      assert.equal(reader.read("real/missing/package.json"), null, name);
      // A path through a regular file is absent everywhere, never an error.
      assert.equal(reader.read("file.json/package.json"), null, name);
      assert.equal(reader.read("file.json/x/package.json"), null, name);
      assert.deepEqual(reader.listDirs("file.json"), [], name);
      assert.deepEqual(reader.listDirs("file.json/x"), [], name);
      assert.deepEqual(reader.listFiles("file.json/x"), [], name);
      assert.deepEqual(reader.listLinks(""), ["link"], name);
      for (const path of ["link", "link/package.json", "link/sub/deep/package.json"]) {
        assert.throws(() => reader.read(path), /is or passes through a symbolic link/, `${name}: ${path}`);
      }
      for (const dir of ["link", "link/sub", "link/sub/deep"]) {
        assert.throws(() => reader.listDirs(dir), /symbolic link/, `${name}: ${dir}`);
        assert.throws(() => reader.listFiles(dir), /symbolic link/, `${name}: ${dir}`);
        assert.throws(() => reader.listLinks(dir), /symbolic link/, `${name}: ${dir}`);
      }
      for (const path of [
        "../outside",
        "real/../../outside",
        "/etc/hosts",
        "C:/x",
        "real\\x",
        "./real",
        "real//x",
        "a\0b",
      ]) {
        assert.throws(() => reader.read(path), /isn't plain repository-relative/, `${name}: ${JSON.stringify(path)}`);
        assert.throws(
          () => reader.listDirs(path),
          /isn't plain repository-relative/,
          `${name}: ${JSON.stringify(path)}`
        );
      }
    }
  });

  it("a cached reader reads once and remembers errors, and tryRead says which", () => {
    let reads = 0;
    const reader = cachedReader({
      read: (path) => {
        reads++;
        if (path === "bad") {
          throw new Error("boom");
        }
        return path === "x" ? "text" : null;
      },
      listDirs: () => ["a"],
    });
    assert.deepEqual(tryRead(reader, "x"), { text: "text" });
    assert.deepEqual(tryRead(reader, "x"), { text: "text" });
    assert.deepEqual(tryRead(reader, "none"), { absent: true });
    assert.deepEqual(tryRead(reader, "bad"), { error: "unreadable: boom" });
    assert.deepEqual(tryRead(reader, "bad"), { error: "unreadable: boom" });
    assert.equal(reads, 3);
    assert.deepEqual(reader.listDirs(""), ["a"]);
  });

  it("lists a directory's regular files, in the checkout, at a commit and in memory", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-files-"));
    mkdirSync(join(root, "src/sub"), { recursive: true });
    writeFileSync(join(root, "src/b.csproj"), "<Project/>");
    writeFileSync(join(root, "src/a.sln"), "x");
    symlinkSync(join(root, "src/a.sln"), join(root, "src/linked.sln"));
    assert.deepEqual(checkoutReader(root).listFiles("src"), ["a.sln", "b.csproj"], "no directory, no link");
    assert.deepEqual(checkoutReader(root).listLinks("src"), ["linked.sln"]);
    // At a commit, a link is listed as one and refused when read, not read as its target's path.
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "x");
    const linked = commitReader(root, git("rev-parse", "HEAD"));
    assert.deepEqual(linked.listFiles("src"), ["a.sln", "b.csproj"]);
    assert.deepEqual(linked.listLinks("src"), ["linked.sln"]);
    assert.throws(() => linked.read("src/linked.sln"), /symbolic link/);
    // The listing is cached per directory, and a caller changing its copy doesn't change the cache.
    linked.listLinks("src").push("extra.sln");
    assert.deepEqual(linked.listLinks("src"), ["linked.sln"]);
    assert.throws(() => linked.read("src/linked.sln"), /symbolic link/);
    assert.equal(linked.read("src/a.sln"), "x");
    const memoryLinks = memoryReader({ "a.sln": SYMLINK, "b.sln": "" });
    assert.deepEqual([memoryLinks.listFiles(""), memoryLinks.listLinks("")], [["b.sln"], ["a.sln"]]);
    assert.throws(() => memoryLinks.read("a.sln"), /symbolic link/);
    assert.deepEqual(checkoutReader(root).listFiles("missing"), []);
    const { root: clone, base } = pullRequestCheckout({ "README.md": "x\n" }, { fixture: join(ECOSYSTEMS, "dotnet") });
    assert.deepEqual(commitReader(clone, base).listFiles("src/Acme.Core"), ["Acme.Core.csproj", "Guard.cs"]);
    assert.deepEqual(commitReader(clone, base).listFiles("missing"), []);
    const memory = memoryReader({ "src/b.csproj": "", "src/a.sln": "", "src/sub/c.csproj": "" });
    assert.deepEqual(memory.listFiles("src"), ["a.sln", "b.csproj"]);
    assert.deepEqual(memory.listDirs("src"), ["sub"]);
    let lists = 0;
    const cached = cachedReader({
      read: () => null,
      listDirs: () => [],
      listFiles: () => {
        lists++;
        return ["x.csproj"];
      },
    });
    assert.deepEqual(cached.listFiles(""), ["x.csproj"]);
    assert.deepEqual(cached.listFiles(""), ["x.csproj"]);
    assert.equal(lists, 1);
  });
});

describe("member patterns", () => {
  it("parses directories, wildcards, a final ** and negations, and refuses the rest", () => {
    assert.deepEqual(parsePattern("./apps/api/"), { negative: false, literal: "apps/api" });
    assert.deepEqual(parsePattern("!old"), { negative: true, literal: "old" });
    assert.deepEqual(parsePattern("."), { negative: false, literal: "" });
    assert.deepEqual(parsePattern("../outside"), { negative: false, literal: null });
    assert.deepEqual(parsePattern("libs/py-*"), { negative: false, segments: ["libs", "py-*"], prefix: "libs" });
    assert.deepEqual(parsePattern("packages/**").segments, ["packages", "**"]);
    for (const bad of ["a/**/b", "a/b**", "{a,b}/*", "a/?/b", "../*", "", "!", 7]) {
      assert.ok(parsePattern(bad).unsupported, String(bad));
    }
    assert.equal(resolveRel("a/b", "../../.."), null);
    assert.equal(resolveRel("a", "C:\\x"), null);
    assert.equal(resolveRel("a/b", ".."), "a");
  });

  it("expands against a reader, skipping dot directories and node_modules", () => {
    const reader = memoryReader({
      "libs/py-a/x": "",
      "libs/py-b/x": "",
      "libs/other/x": "",
      "libs/.hidden/x": "",
      "deep/a/b/c/x": "",
      "deep/node_modules/z/x": "",
    });
    assert.deepEqual(expandGlob(reader, ["libs", "py-*"]), ["libs/py-a", "libs/py-b"]);
    assert.deepEqual(expandGlob(reader, ["deep", "**"]), ["deep", "deep/a", "deep/a/b", "deep/a/b/c"]);
    const found = expandMembers(reader, ["libs/*", "!libs/other", "tools", "!tools", "../x", "a/{b}"]);
    assert.deepEqual(found.literal, []);
    assert.deepEqual(found.globbed, ["libs/py-a", "libs/py-b"]);
    assert.deepEqual(
      found.unknown.map((item) => item.dir),
      [""],
      "a brace pattern could name any directory, so the whole repository is unknown"
    );
  });

  it("gives up on a ** that would visit too many directories", () => {
    const files = {};
    for (let i = 0; i <= MAX_RECURSIVE_DIRS; i++) {
      files[`big/d${i}/x`] = "";
    }
    const found = expandMembers(memoryReader(files), ["big/**"]);
    assert.deepEqual(found.unknown, [
      { dir: "big", reason: `"big/**": a ** pattern matches more than ${MAX_RECURSIVE_DIRS} directories` },
    ]);
  });
});

describe("node adapter", () => {
  const pkg = (value) => JSON.stringify(value);

  it("reads the root workspaces field as a list or { packages }, and pnpm-workspace.yaml", () => {
    const tree = (workspaces) => ({
      "package.json": pkg({ workspaces }),
      "a/package.json": pkg({ name: "a", dependencies: { b: "^1" } }),
      "b/package.json": pkg({ name: "b" }),
    });
    for (const workspaces of [["a", "b"], { packages: ["*"] }]) {
      assert.deepEqual(scan("node", tree(workspaces)).edges, [{ from: "a", to: "b" }]);
    }
    assert.deepEqual(unknownOf("node", tree("a")), [": workspaces isn't a list of strings (or { packages: [...] })"]);
    assert.deepEqual(unknownOf("node", { "package.json": "{", "pnpm-workspace.yaml": "packages: *x\n" }), [
      ": not valid JSON",
      ": packages isn't a plain list",
    ]);
    assert.deepEqual(unknownOf("node", { "pnpm-workspace.yaml": new Error("io") }), [": unreadable: io"]);
    // A flow-mapping or explicit packages key is valid YAML ci-kit doesn't read, not an empty
    // workspace; a quoted key is the same key.
    for (const yaml of ["{ packages: [a] }\n", "? packages\n: [a]\n"]) {
      assert.deepEqual(unknownOf("node", { "pnpm-workspace.yaml": yaml }), [
        ": packages isn't a key discovery can read",
      ]);
    }
    for (const yaml of ['"packages": ["a"]\n', "'packages':\n  - a\n"]) {
      assert.deepEqual(unknownOf("node", { "pnpm-workspace.yaml": yaml }), [
        "a: no package.json where a workspace or the config's include names",
      ]);
    }
    assert.deepEqual(unknownOf("node", { "pnpm-workspace.yaml": "catalog:\n  react: ^18\n" }), []);
  });

  it("reports a literal member with no package.json, but not a glob match", () => {
    const files = { "package.json": pkg({ workspaces: ["a", "p/*"] }), "p/x/README.md": "" };
    assert.deepEqual(unknownOf("node", files), ["a: no package.json where a workspace or the config's include names"]);
    assert.deepEqual(unknownOf("node", { "p/x/README.md": "" }, ["missing", "p/*"]), [
      "missing: no package.json where a workspace or the config's include names",
    ]);
  });

  it("follows path protocols and workspace aliases, and refuses odd names and non-objects", () => {
    const found = scan("node", {
      "package.json": pkg({ workspaces: ["p/*"] }),
      "p/a/package.json": pkg({
        name: "a",
        dependencies: { x: "file:../b", y: "workspace:c@*", z: "workspace:../d" },
        devDependencies: ["not", "an", "object"],
      }),
      "p/b/package.json": pkg({ name: "b" }),
      "p/c/package.json": pkg({ name: "c" }),
      "p/d/package.json": pkg({ name: "d", dependencies: { d: "workspace:*" } }),
      "p/e/package.json": pkg({ name: "bad\nname" }),
      "p/f/package.json": "[1]",
      "p/g/package.json": pkg({ version: "1" }),
    });
    assert.deepEqual(
      found.edges.map((edge) => `${edge.from}>${edge.to}`),
      ["p/a>p/b", "p/a>p/c", "p/a>p/d"]
    );
    assert.deepEqual(
      found.unknown.map((item) => `${item.dir}: ${item.reason}`),
      ["p/e: name isn't a package name", "p/f: not a JSON object"]
    );
  });

  it("names the package manager from packageManager or the lockfile, and builds its commands", () => {
    const tree = (extra) => ({
      "package.json": pkg({ name: "root", workspaces: ["a"], scripts: { test: "t" }, ...extra.root }),
      "a/package.json": pkg({ name: "a", scripts: { build: "b", lint: 1 } }),
      ...extra.files,
    });
    const commandsWith = (extra) => scan("node", tree(extra)).commands;
    assert.deepEqual(commandsWith({}), { "": { test: "npm run test" }, a: { build: "npm run build --workspace a" } });
    assert.equal(commandsWith({ root: { packageManager: "yarn@4.1.0" } }).a.build, "yarn workspace a run build");
    assert.equal(commandsWith({ files: { "bun.lockb": "\0" } }).a.build, "bun run --filter a build");
    assert.equal(commandsWith({ files: { "pnpm-lock.yaml": "" } }).a.build, "pnpm --filter a run build");
    // A package only the config's include names isn't a workspace: it runs in its own directory.
    const included = (extra) =>
      scan(
        "node",
        {
          ...tree(extra),
          "tools/my report/package.json": pkg({ name: "report", scripts: { test: "t" } }),
          ...extra.files,
        },
        ["tools/*"]
      ).commands["tools/my report"].test;
    assert.equal(included({}), "npm --prefix 'tools/my report' run test");
    assert.equal(included({ files: { "pnpm-lock.yaml": "" } }), "pnpm --dir 'tools/my report' run test");
    assert.equal(included({ root: { packageManager: "yarn@4.1.0" } }), "yarn --cwd 'tools/my report' run test");
    assert.equal(included({ files: { "bun.lock": "" } }), "bun --cwd 'tools/my report' run test");
    assert.deepEqual(ADAPTERS.node.detect(memoryReader(tree({ files: { "yarn.lock": "" } }))), {
      detected: true,
      tools: ["yarn"],
      evidence: ["package.json"],
    });
  });
});

describe("python adapter", () => {
  it("normalizes names as PEP 503 does, and reads dotted and archive dependencies", () => {
    assert.equal(normalizeName("Zope.Interface__x"), "zope-interface-x");
    const found = scan("python", {
      "pyproject.toml": [
        "[project]",
        'name = "root"',
        'dependencies = ["Zope.Interface>=5", "  ; nothing"]',
        "[tool.poetry.dependencies]",
        '"zope.interface" = { path = "zi" }',
        'wheel = { path = "dist/w-1.0-py3-none-any.whl" }',
        'gone = { path = "../../outside" }',
      ].join("\n"),
      "zi/pyproject.toml": '[project]\nname = "zope.interface"\n',
    });
    assert.deepEqual(found.edges, [{ from: "", to: "zi" }]);
    assert.deepEqual(found.unknown, []);
  });

  it("reports what it can't read as unknown", () => {
    const unknown = (pyproject, extra = {}) => unknownOf("python", { "pyproject.toml": pyproject, ...extra });
    assert.deepEqual(unknown("[project\n"), [": not TOML ci-kit can read"]);
    assert.deepEqual(unknown('[project]\nname = """x"""\n'), [": project.name isn't a value ci-kit can read"]);
    assert.deepEqual(unknown('[project]\nname = "-bad-"\n'), [": the project name isn't a valid name"]);
    assert.deepEqual(unknown('[project]\ndependencies = "x"\n'), [
      ": project.dependencies isn't a list of requirements",
    ]);
    assert.deepEqual(unknown("[tool.uv.sources]\nx = { path = 1 }\n"), [": tool.uv.sources.x.path isn't a string"]);
    assert.deepEqual(unknown('[tool.uv.workspace]\nmembers = "a"\n'), [
      ": tool.uv.workspace.members isn't a list of strings",
    ]);
    assert.deepEqual(unknown('[tool.uv.workspace]\nmembers = ["a", "b/*"]\n', { "b/c/x.py": "" }), [
      "a: no pyproject.toml where a member or path dependency points",
    ]);
    assert.deepEqual(unknown('[tool.uv.workspace]\nmembers = ["a"]\n', { "a/pyproject.toml": "nonsense" }), [
      "a: not TOML ci-kit can read",
    ]);
    // A list written as a table, or an array of dependency tables, isn't read as nothing.
    assert.deepEqual(unknown("[tool.uv.workspace]\nmembers = {}\n"), [
      ": tool.uv.workspace.members is a table, not a list",
    ]);
    assert.deepEqual(unknown('[dependency-groups.dev]\nx = ["a"]\n'), [
      ": dependency-groups.dev is a table, not a list",
    ]);
    assert.deepEqual(unknown('[[tool.poetry.dependencies.core]]\npath = "packages/core"\n'), [
      ": tool.poetry.dependencies.core is an array of tables, which ci-kit doesn't read",
    ]);
    assert.deepEqual(unknown('[[tool.other]]\nx = "y"\n'), [], "an unrelated array of tables is fine");
  });

  it("reads dotted group and extra names, and escaped dependency names", () => {
    const found = scan(
      "python",
      {
        "api/pyproject.toml": [
          "[project]",
          'name = "acme-api"',
          "[project.optional-dependencies]",
          '"extra.x" = ["acme-util"]',
          "[dependency-groups]",
          '"test.unit" = ["acme-core"]',
          'dev = ["\\u0061cme-lib"]',
        ].join("\n"),
        "core/pyproject.toml": '[project]\nname = "acme-core"\n',
        "lib/pyproject.toml": '[project]\nname = "acme-lib"\n',
        "util/pyproject.toml": '[project]\nname = "acme-util"\n',
      },
      ["api", "core", "lib", "util"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.edges.map((edge) => `${edge.from}>${edge.to}`),
      ["api>core", "api>lib", "api>util"]
    );
  });

  it("keeps a directory required when a path dependency reaches a glob match, before or after", () => {
    const tree = (order) => ({
      "pyproject.toml": '[tool.uv.workspace]\nmembers = ["packages/*"]\n',
      "packages/gone/README.md": "",
      [order]: '[project]\nname = "a"\n[tool.uv.sources]\ngone = { path = "../gone" }\n',
    });
    // packages/z reaches packages/gone after the walk has read it as an optional glob match.
    assert.deepEqual(unknownOf("python", tree("packages/z/pyproject.toml")), [
      "packages/gone: no pyproject.toml where a member or path dependency points",
    ]);
    const before = {
      "pyproject.toml":
        '[project]\nname = "root"\n[tool.uv.sources]\ngone = { path = "packages/gone" }\n[tool.uv.workspace]\nmembers = ["packages/*"]\n',
      "packages/gone/README.md": "",
    };
    assert.deepEqual(unknownOf("python", before), [
      "packages/gone: no pyproject.toml where a member or path dependency points",
    ]);
  });

  it("still requires a manifest where a path points, when a glob listed the directory first", () => {
    assert.deepEqual(
      unknownOf("python", {
        "pyproject.toml": '[tool.uv.workspace]\nmembers = ["pkgs/*"]\n',
        "pkgs/a/pyproject.toml": '[project]\nname = "a"\n[tool.uv.sources]\nb = { path = "../b" }\n',
        "pkgs/b/b.py": "",
      }),
      ["pkgs/b: no pyproject.toml where a member or path dependency points"]
    );
  });

  it("names the tool and builds conventional commands", () => {
    const found = scan(
      "python",
      {
        "pyproject.toml": '[project]\nname = "app"\ndependencies = ["pytest", "ruff"]\n',
        "lib/pyproject.toml": '[project]\nname = "lib"\n',
      },
      ["lib"]
    );
    assert.deepEqual(found.commands, {
      "": { build: "python -m build .", test: "python -m pytest .", lint: "ruff check ." },
      lib: { build: "python -m build lib" },
    });
    const detect = (files) => ADAPTERS.python.detect(memoryReader(files)).tools;
    assert.deepEqual(detect({ "pyproject.toml": "", "poetry.lock": "" }), ["poetry"]);
    assert.deepEqual(detect({ "pyproject.toml": "", "uv.lock": "" }), ["uv"]);
    assert.deepEqual(detect({ "pyproject.toml": "" }), ["pip"]);
  });
});

describe("go adapter", () => {
  it("reads directives, blocks, comments and quoted paths", () => {
    assert.deepEqual(
      readGoDirectives('module "example.com/a" // c\n\nrequire (\n\t`example.com/b` v1 // indirect\n)\n'),
      {
        directives: [
          { verb: "module", args: ["example.com/a"] },
          { verb: "require", args: ["example.com/b", "v1"] },
        ],
      }
    );
    const bad = (text) => readGoDirectives(text).unknown;
    assert.equal(bad("require (\n"), "the require block isn't closed");
    assert.equal(bad("frobnicate x\n"), "line 1 isn't a directive ci-kit knows");
    assert.equal(bad(")\n"), "line 1 isn't a directive ci-kit knows");
    assert.equal(bad("require (\n a ( b\n)\n"), "line 2 isn't a directive");
    assert.equal(bad("module\n"), "line 1 isn't a directive");
    assert.equal(bad('module "a\\q"\n'), "line 1 has a string Go can't read");
  });

  it("reads a root module without go.work, includes, and go.work replaces", () => {
    const root = scan(
      "go",
      {
        "go.mod":
          "module example.com/root\n\nrequire example.com/lib v1\n\nreplace example.com/x => github.com/x/y v1\n",
        "lib/go.mod": "module example.com/lib\n",
        "tools/a/go.mod": "module example.com/a\n\nrequire example.com/root v0\n",
      },
      ["lib", "tools/*"]
    );
    assert.deepEqual(
      root.components.map((item) => `${item.dir}=${item.name}`),
      ["=example.com/root", "lib=example.com/lib", "tools/a=example.com/a"]
    );
    assert.deepEqual(root.edges, [
      { from: "", to: "lib" },
      { from: "tools/a", to: "" },
    ]);
    assert.deepEqual(root.commands[""].test, "go -C . test ./...");
    const work = scan("go", {
      "go.work": "go 1.22\nuse ./a\nuse ../outside\nreplace example.com/b => ./b\n",
      "a/go.mod": "module example.com/a\nrequire example.com/b v0\n",
      "b/go.mod": "module example.com/b\n",
    });
    assert.deepEqual(work.edges, [{ from: "a", to: "b" }]);
  });

  it("reports what it can't read as unknown", () => {
    const unknown = (files) => unknownOf("go", files);
    assert.deepEqual(unknown({ "go.work": "use ./a\n" }), ["a: no go.mod where a use or replace points"]);
    assert.deepEqual(unknown({ "go.work": "module x\n" }), [": a module directive in go.work"]);
    assert.deepEqual(unknown({ "go.work": "replace a =>\n" }), [": a replace directive without a target"]);
    assert.deepEqual(unknown({ "go.mod": "go 1.22\n" }), [": no single valid module path"]);
    assert.deepEqual(unknown({ "go.mod": "module a\nuse ./b\n" }), [": a use directive in go.mod"]);
    assert.deepEqual(unknown({ "go.mod": "module a\nreplace b\n" }), [": a replace directive without a target"]);
    assert.deepEqual(unknown({ "go.mod": new Error("io") }), [": unreadable: io"]);
    assert.deepEqual(
      unknownOf("go", { "go.mod": "module a\nreplace b => ./pkg/b\n", "pkg/b/b.go": "" }, ["pkg/*"]),
      ["pkg/b: no go.mod where a use or replace points"],
      "a replace target the include glob listed first is still required"
    );
    // A require is a module path and a version; a trailing comment doesn't count.
    assert.deepEqual(unknown({ "go.mod": "module a\nrequire example.com/lib\n" }), [
      ": a require directive that isn't a module path and a version",
    ]);
    assert.deepEqual(unknown({ "go.mod": "module a\nrequire (\n\texample.com/lib v1.0.0 extra\n)\n" }), [
      ": a require directive that isn't a module path and a version",
    ]);
    assert.deepEqual(unknown({ "go.mod": "module a\nrequire example.com/lib v1.0.0 // indirect\n" }), []);
  });

  it("keeps a directory required when a replace reaches a glob match", () => {
    const files = {
      "go.work": "use ./app\n",
      "app/go.mod": "module example.com/app\nreplace example.com/missing => ../libs/missing\n",
      "libs/missing/README.md": "",
    };
    const found = scanAdapter("go", memoryReader(files), { include: ["libs/*"] });
    assert.deepEqual(
      found.unknown.map((item) => `${item.dir}: ${item.reason}`),
      ["libs/missing: no go.mod where a use or replace points"]
    );
  });

  it("runs a module outside the root go.work's use list with workspace mode off", () => {
    // Go finds the root go.work from any directory below it and refuses a module it doesn't use.
    const files = {
      "go.work": "go 1.22\nuse ./app\nreplace example.com/lib => ./lib\n",
      "app/go.mod": "module example.com/app\nrequire example.com/lib v0\n",
      "lib/go.mod": "module example.com/lib\n",
      "tools/cli/go.mod": "module example.com/cli\n",
    };
    const { commands } = scan("go", files, ["tools/cli"]);
    assert.deepEqual(commands.app.test, "go -C app test ./...");
    assert.deepEqual(commands.lib.test, "GOWORK=off go -C lib test ./...");
    assert.deepEqual(commands["tools/cli"], {
      build: "GOWORK=off go -C tools/cli build ./...",
      lint: "GOWORK=off go -C tools/cli vet ./...",
      test: "GOWORK=off go -C tools/cli test ./...",
    });
    // Without a go.work there is no workspace to leave.
    const alone = scan(
      "go",
      { "go.mod": "module example.com/root\n", "tools/cli/go.mod": "module example.com/cli\n" },
      ["tools/cli"]
    );
    assert.deepEqual(alone.commands["tools/cli"].test, "go -C tools/cli test ./...");
  });

  it("decides workspace mode by the nearest go.work above a module, its use paths from its own directory", () => {
    // Go uses the nearest go.work (cmd/go's findWorkspaceFile), not the root one: tools/go.work
    // governs tools/cli and tools/lib, and its `use ./cli` means tools/cli.
    const files = {
      "go.work": "go 1.22\nuse ./app\n",
      "app/go.mod": "module example.com/app\n",
      "tools/go.work": "go 1.22\nuse (\n  ./cli\n  ./lib\n)\n",
      "tools/cli/go.mod": "module example.com/cli\nrequire example.com/lib v0\n",
      "tools/lib/go.mod": "module example.com/lib\n",
      "tools/extra/go.mod": "module example.com/extra\n",
      "tools/self/go.work": "go 1.22\nuse .\n",
      "tools/self/go.mod": "module example.com/self\n",
      "tools/bad/go.work": "use (\n",
      "tools/bad/go.mod": "module example.com/bad\n",
    };
    const { commands } = scan("go", files, ["tools/cli", "tools/lib", "tools/extra", "tools/self", "tools/bad"]);
    assert.equal(commands.app.test, "go -C app test ./...");
    assert.equal(commands["tools/cli"].test, "go -C tools/cli test ./...");
    assert.equal(commands["tools/lib"].build, "go -C tools/lib build ./...");
    // tools/go.work is the nearest for tools/extra too, and doesn't use it.
    assert.equal(commands["tools/extra"].test, "GOWORK=off go -C tools/extra test ./...");
    // A go.work in the module's own directory is the nearest; `use .` is that directory.
    assert.equal(commands["tools/self"].test, "go -C tools/self test ./...");
    // A go.work ci-kit can't read leaves the command to Go, which fails rather than pass.
    assert.equal(commands["tools/bad"].test, "go -C tools/bad test ./...");
  });
});

describe("rust adapter", () => {
  const cargo = (lines) => `${lines.join("\n")}\n`;

  it("compares crate names as crates.io does, and reads target, renamed, inherited and patched dependencies", () => {
    assert.equal(crateKey("Acme-Core"), "acme_core");
    const found = scan("rust", {
      "Cargo.toml": cargo([
        "[workspace]",
        'members = ["a", "b/*"]',
        "[workspace.dependencies]",
        'shared = { path = "lib/shared", package = "acme_shared" }',
        "[patch.'https://example.com/x.git']",
        'patched = { path = "vendor/patched" }',
        '[replace."old:0.1.0"]',
        'path = "vendor/old"',
      ]),
      "a/Cargo.toml": cargo([
        "[package]",
        'name = "a"',
        "[target.'cfg(target_os = \"linux\")'.dev_dependencies]",
        "c = { path = '../b/c' }",
        "[dependencies.renamed]",
        'package = "Acme-Shared"',
        "[build-dependencies]",
        "shared = { workspace = true }",
        'patched = "1"',
        'old = "0.1"',
      ]),
      "b/c/Cargo.toml": '[package]\nname = "c"\n',
      "b/d/notes.txt": "",
      "lib/shared/Cargo.toml": '[package]\nname = "acme-shared"\n',
      "vendor/patched/Cargo.toml": '[package]\nname = "patched"\n',
      "vendor/old/Cargo.toml": '[package]\nname = "old"\n',
    });
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.edges.map((edge) => `${edge.from}>${edge.to}`),
      ["a>b/c", "a>lib/shared", "a>vendor/old", "a>vendor/patched"]
    );
    assert.deepEqual(ADAPTERS.rust.detect(memoryReader({ "Cargo.lock": "" })), {
      detected: false,
      tools: [],
      evidence: [],
    });
  });

  it("reads a root package without a workspace, its path dependencies, and exclude", () => {
    const single = scan("rust", {
      "Cargo.toml": '[package]\nname = "app"\n[dependencies]\nlib = { path = "lib" }\nfar = { path = "../../far" }\n',
      "lib/Cargo.toml": '[package]\nname = "lib"\n',
    });
    assert.deepEqual(
      single.components.map((item) => item.dir),
      ["", "lib"]
    );
    assert.deepEqual(single.edges, [{ from: "", to: "lib" }]);
    assert.equal(single.commands[""].test, "cargo test --manifest-path Cargo.toml");
    const excluded = scan("rust", {
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/old", "../x"]\n',
      "crates/new/Cargo.toml": '[package]\nname = "new"\n',
      "crates/old/Cargo.toml": "not toml",
    });
    assert.deepEqual(
      excluded.components.map((item) => item.name),
      ["new"]
    );
    assert.deepEqual(excluded.unknown, []);
  });

  it("reports what it can't read as unknown", () => {
    const unknown = (root, extra = {}) => unknownOf("rust", { "Cargo.toml": root, ...extra });
    assert.deepEqual(unknown("[package\n"), [": not TOML ci-kit can read"]);
    assert.deepEqual(unknown('[package]\nname = "a b"\n'), [": the package name isn't a valid crate name"]);
    assert.deepEqual(unknown('[package]\nversion = "1"\n'), [": no [package] name"], "a root package needs a name");
    assert.deepEqual(unknown('package.version = "1"\n'), [": no [package] name"]);
    assert.deepEqual(
      unknown('[workspace]\n\n[workspace.package]\nversion = "1"\n'),
      [],
      "a virtual workspace has none"
    );
    // A root package with no name and a valid member: the root is unknown, the member still reads.
    const mixed = scan("rust", {
      "Cargo.toml": '[package]\nversion = "1"\n\n[workspace]\nmembers = ["crates/a"]\n',
      "crates/a/Cargo.toml": '[package]\nname = "a"\n',
    });
    assert.deepEqual(
      mixed.components.map((item) => `${item.dir}=${item.name}`),
      ["crates/a=a"]
    );
    assert.deepEqual(
      mixed.unknown.map((item) => `${item.dir}: ${item.reason}`),
      [": no [package] name"]
    );
    assert.deepEqual(unknown("[dependencies]\nx = { path = 1 }\n"), [": dependencies.x.path isn't a string"]);
    assert.deepEqual(unknown('[dependencies]\nx = { package = "a b" }\n'), [
      ": dependencies.x.package isn't a crate name",
    ]);
    assert.deepEqual(unknown("[patch.crates-io]\nx = { path = true }\n"), [": patch.crates-io.x.path isn't a string"]);
    assert.deepEqual(unknown('[dependencies]\nx = """\n1\n"""\n'), [": dependencies.x isn't a value ci-kit can read"]);
    assert.deepEqual(unknown('[workspace]\nmembers = "a"\n'), [": workspace.members isn't a list of strings"]);
    assert.deepEqual(unknown('[workspace]\nmembers = ["a", "b/{c,d}"]\n'), [
      ': the member pattern "b/{c,d}" isn\'t one ci-kit reads',
      "a: no Cargo.toml where a member or path dependency points",
    ]);
    assert.deepEqual(
      unknown('[workspace]\nmembers = ["a", "b", "c"]\n', {
        "a/Cargo.toml": '[package]\nname = "a"\n[workspace]\n',
        "b/Cargo.toml": "[dependencies]\n",
        "c/Cargo.toml": new Error("io"),
      }),
      ["a: a nested [workspace], whose members ci-kit doesn't read", "b: no [package] name", "c: unreadable: io"]
    );
  });

  it("reads [replace] keys in the name@version and source-qualified forms, and reports one it can't name", () => {
    const found = scan("rust", {
      "Cargo.toml": cargo([
        "[workspace]",
        'members = ["app"]',
        "[replace]",
        '"bar@0.2.0" = { path = "vendor/bar" }',
        '"https://github.com/acme/baz.git#baz" = { path = "vendor/baz" }',
        '"gone@1.0.0" = { path = "vendor/gone" }',
        '[replace."registry+https://github.com/rust-lang/crates.io-index#foo@0.1.0"]',
        'path = "vendor/foo"',
      ]),
      "app/Cargo.toml": cargo([
        "[package]",
        'name = "app"',
        "[dependencies]",
        'bar = "0.2"',
        'baz = "1"',
        'foo = "0.1"',
      ]),
      "vendor/bar/Cargo.toml": '[package]\nname = "bar"\n',
      "vendor/baz/Cargo.toml": '[package]\nname = "baz"\n',
      "vendor/foo/Cargo.toml": '[package]\nname = "foo"\n',
    });
    assert.deepEqual(
      found.edges.map((edge) => `${edge.from}>${edge.to}`),
      ["app>vendor/bar", "app>vendor/baz", "app>vendor/foo"]
    );
    // A path an `@` key points at must hold a package, as a `:` key's must.
    assert.deepEqual(
      found.unknown.map((item) => `${item.dir}: ${item.reason}`),
      ["vendor/gone: no Cargo.toml where a member or path dependency points"]
    );
    const reason = ": a [replace] key isn't a package ID ci-kit can read";
    for (const key of ["https://github.com/acme/q.git", "https://github.com/acme/q.git#0.1.0", "a.b", "q@1@2"]) {
      assert.deepEqual(
        unknownOf("rust", { "Cargo.toml": `[replace]\n"${key}" = { path = "vendor/q" }\n` }),
        [reason],
        key
      );
    }
  });

  it("reports workspace members or exclude written as a table as unknown, not as no members", () => {
    for (const [key, body] of [
      ["members", "[workspace.members]\na = 1\n"],
      ["members", "[[workspace.members]]\na = 1\n"],
      ["members", "[workspace]\nmembers = {}\n"],
      ["members", '[workspace]\nmembers.a = "x"\n'],
      ["exclude", '[workspace]\nmembers = ["a"]\nexclude = { a = "b" }\n'],
      ["exclude", "[[workspace.exclude]]\n"],
      ["members", "[workspace]\n[workspace.members.extra]\n"],
      ["members", "[[workspace.members.extra]]\n"],
      ["members", "[workspace.members.a.b]\n"],
      ["exclude", '[workspace]\nmembers = ["a"]\n[workspace.exclude.extra]\n'],
      ["exclude", "[workspace]\n[[workspace.exclude.x]]\n"],
    ]) {
      assert.deepEqual(unknownOf("rust", { "Cargo.toml": body }), [`: workspace.${key} isn't a list of strings`], body);
    }
    // A sibling whose name only starts the same isn't one of them.
    const sibling = scan("rust", {
      "Cargo.toml": '[workspace]\nmembers = ["a"]\n[workspace.membersx]\n',
      "a/Cargo.toml": '[package]\nname = "a"\n',
    });
    assert.deepEqual(sibling.unknown, []);
    assert.deepEqual(
      sibling.components.map((item) => item.name),
      ["a"]
    );
  });

  it("applies exclude to the workspace's members only, so a glob include and a literal one agree", () => {
    const files = {
      "Cargo.toml": '[workspace]\nmembers = ["apps/server"]\nexclude = ["apps/server/tools/tool"]\n',
      "apps/server/Cargo.toml": '[package]\nname = "server"\n',
      "apps/server/tools/tool/Cargo.toml": '[package]\nname = "tool"\n[dependencies]\nserver = { path = "../.." }\n',
    };
    const globbed = scan("rust", files, ["apps/server/tools/*"]);
    assert.deepEqual(globbed, scan("rust", files, ["apps/server/tools/tool"]));
    assert.deepEqual(
      globbed.components.map((item) => item.name),
      ["server", "tool"]
    );
    assert.deepEqual(globbed.edges, [{ from: "apps/server/tools/tool", to: "apps/server" }]);
    // Without the include, exclude still takes it out of the members' glob.
    const members = scan("rust", {
      ...files,
      "Cargo.toml": files["Cargo.toml"].replace('"apps/server"]', '"apps/server", "apps/server/tools/*"]'),
    });
    assert.deepEqual(
      members.components.map((item) => item.name),
      ["server"]
    );
  });
});

describe("jvm adapter", () => {
  const pom = (artifact, body = "") =>
    `<?xml version="1.0"?>\n<project xmlns="http://maven.apache.org/POM/4.0.0"><artifactId>${artifact}</artifactId>${body}</project>\n`;
  const edgesOf = (found) => found.edges.map((edge) => `${edge.from}>${edge.to}`);

  it("reads well-formed XML strictly", () => {
    const { root } = readXml(
      '﻿<?xml version="1.0"?><!-- c --><m:project xmlns:m="x" a=\'1\'><a>x &amp; &#65;&#x42; <![CDATA[<y>]]></a><b/></m:project>\n'
    );
    assert.equal(root.name, "project");
    assert.equal(root.children[0].text, "x & AB <y>");
    assert.equal(root.children[1].name, "b");
    assert.equal(readXml('<p a="&#9;&amp;&#x10000;">&#xD;</p>').root.text, "\r");
    assert.equal(readXml('<p a="1" b="2" m:a="3"/>').error, undefined);
    const errors = {
      '<!DOCTYPE p [<!ENTITY x "y">]><p/>': /DOCTYPE/,
      "<p>&x;</p>": /entity/,
      "<p>&amp</p>": /entity/,
      "<p>&#0;</p>": /entity/,
      "<p>&#1;</p>": /entity/,
      "<p>&#xD800;</p>": /entity/,
      "<p>&#xFFFE;</p>": /entity/,
      '<p a="&x;"/>': /entity/,
      "<p a='&amp'/>": /entity/,
      "<p></q>": /doesn't close/,
      "</p>": /doesn't close/,
      "<p>": /isn't closed/,
      "<p><!-- x</p>": /a comment that isn't closed/,
      "<p><![CDATA[x</p>": /CDATA/,
      "<?xml": /processing instruction/,
      "x<p/>": /outside the root/,
      "<![CDATA[x]]><p/>": /outside the root/,
      "<p/><q/>": /more than one root/,
      "": /no root element/,
      "< p/>": /a tag ci-kit can't read/,
      "<p a=1/>": /<p> tag ci-kit can't read/,
      "<p></ p>": /closing tag/,
      '<p a="1" a="2"/>': /a repeated a attribute/,
      "<p a='1' b=\"2\" a='3'></p>": /a repeated a attribute/,
      [`${"<a>".repeat(250)}${"</a>".repeat(250)}`]: /too deep/,
    };
    for (const [text, error] of Object.entries(errors)) {
      assert.match(readXml(text).error, error, text);
    }
  });

  it("tokenizes Groovy and Kotlin without comments, and marks templated strings", () => {
    const { tokens } = tokenizeGradle('a("x\\"y") // c\n/* c */ b \'$z\' "$v" """t\n""" \'q\'');
    assert.deepEqual(tokens, [
      { id: "a" },
      { p: "(" },
      { s: 'x"y', literal: true },
      { p: ")" },
      { id: "b", nl: true },
      { s: "$z", literal: true },
      { s: "$v", literal: false },
      { s: "t\n", literal: true },
      { s: "q", literal: true },
    ]);
    // \u and the simple escapes decode; anything else, or a backslash in a triple-quoted string, isn't a literal.
    assert.deepEqual(tokenizeGradle("\"li\\u0062\" \"\\$x\\t\" \"a\\qb\" '''a\\b'''").tokens, [
      { s: "lib", literal: true },
      { s: "$x\t", literal: true },
      { s: "a\\qb", literal: false },
      { s: "a\\b", literal: false },
    ]);
    // A token that starts a line is marked: after a line break, a line comment, or a block
    // comment that holds one, but not after a block comment on one line.
    assert.deepEqual(tokenizeGradle("a /* c */ b /* \n */ c\r\n d").tokens, [
      { id: "a" },
      { id: "b" },
      { id: "c", nl: true },
      { id: "d", nl: true },
    ]);
    assert.match(tokenizeGradle("/* x").error, /comment/);
    assert.match(tokenizeGradle('"x\n"').error, /string/);
    assert.match(tokenizeGradle('"""x').error, /string/);
    assert.equal(accessorOf(":my-libs:core_io"), "myLibs.coreIo");
  });

  it("reads Maven modules, profile modules, parents, plugins and extensions", () => {
    const found = scan(
      "jvm",
      {
        "pom.xml": pom(
          "root",
          "<modules><module>a</module><module>./b/pom.xml</module></modules>" +
            "<profiles><profile><modules><module>c</module></modules></profile></profiles>"
        ),
        "a/pom.xml": pom("a", "<build><plugins><plugin><artifactId>tool</artifactId></plugin></plugins></build>"),
        "b/pom.xml": pom(
          "b",
          "<build><extensions><extension><artifactId>a</artifactId></extension></extensions></build>"
        ),
        "c/pom.xml": pom(
          "c",
          "<parent><artifactId>base</artifactId><relativePath>../base/pom.xml</relativePath></parent>" +
            "<dependencies><dependency><groupId>x</groupId></dependency></dependencies>"
        ),
        "base/pom.xml": pom("base"),
        "tool/pom.xml": pom(
          "tool",
          "<parent><artifactId>far</artifactId><relativePath>../../far</relativePath></parent>"
        ),
      },
      ["tool"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.components.map((item) => `${item.dir}=${item.name}`),
      ["=root", "a=a", "b=b", "base=base", "c=c", "tool=tool"]
    );
    assert.deepEqual(edgesOf(found), ["a>tool", "b>a", "c>base"]);
    assert.deepEqual(found.commands[""], { build: "mvn verify", test: "mvn test" });
    assert.equal(scan("jvm", { "pom.xml": pom("r"), mvnw: "" }).commands[""].build, "./mvnw verify");
    assert.deepEqual(ADAPTERS.jvm.detect(memoryReader({ "pom.xml": pom("r") })), {
      detected: true,
      tools: ["maven"],
      evidence: ["pom.xml"],
    });
    // A parent at the default `..` that isn't there is fetched, not missing.
    assert.deepEqual(
      unknownOf("jvm", {
        "pom.xml": pom("r", "<modules><module>a/b</module></modules>"),
        "a/b/pom.xml": pom("b", "<parent><artifactId>p</artifactId></parent>"),
      }),
      []
    );
  });

  it("reports the Maven it can't read as unknown", () => {
    const unknown = (root, extra = {}, include = []) => unknownOf("jvm", { "pom.xml": root, ...extra }, include);
    assert.deepEqual(unknown("<project>"), [": not XML ci-kit can read: the <project> element isn't closed"]);
    assert.deepEqual(unknown("<settings/>"), [": the root element isn't <project>"]);
    assert.deepEqual(unknown(pom("${name}")), [": the artifactId isn't a literal name"]);
    assert.deepEqual(unknown("<project/>"), [": the artifactId isn't a literal name"]);
    for (const module of ["${dir}", "a/build.xml", "", ".", "../out"]) {
      assert.deepEqual(
        unknown(pom("r", `<modules><module>${module}</module></modules>`)),
        [`: the module ${JSON.stringify(module)} isn't a directory ci-kit can read`],
        module
      );
    }
    assert.deepEqual(
      unknown(pom("r", "<dependencies><dependency><artifactId>${x}</artifactId></dependency></dependencies>")),
      [": a <dependency> artifactId that isn't a literal name"]
    );
    assert.deepEqual(unknown(pom("r", "<parent><relativePath>${p}</relativePath></parent>")), [
      ": the parent's relativePath \"${p}\" isn't one ci-kit can read",
    ]);
    assert.deepEqual(
      unknown(pom("r", "<modules><module>a</module></modules>"), {
        "a/pom.xml": pom("a", "<parent><relativePath>../gone</relativePath></parent>"),
      }),
      ["gone: no pom.xml where a Maven module or parent points"]
    );
    assert.deepEqual(
      unknown(pom("r", "<modules><module>a</module><module>b</module></modules>"), { "b/pom.xml": new Error("io") }, [
        "c",
        "x/*",
        "bad dir",
      ]),
      [
        ': the member pattern "bad dir" isn\'t one ci-kit reads',
        "a: no pom.xml where a Maven module or parent points",
        "b: unreadable: io",
        "c: no pom.xml or Gradle project where the config's include points",
      ]
    );
  });

  it("keeps a module's missing pom unknown even when Gradle builds the directory", () => {
    const files = {
      "pom.xml": pom("r", "<modules><module>app</module></modules>"),
      "settings.gradle": "include 'app', 'g'\n",
    };
    assert.deepEqual(unknownOf("jvm", files), ["app: no pom.xml where a Maven module or parent points"]);
    assert.deepEqual(unknownOf("jvm", { "settings.gradle": "include 'g'\n" }, ["g"]), []);
  });

  it("selects each Maven component through its own reactor", () => {
    const found = scan(
      "jvm",
      {
        "pom.xml": pom("r", "<modules><module>a</module></modules>"),
        "a/pom.xml": pom("a", "<modules><module>b</module></modules>"),
        "a/b/pom.xml": pom("b"),
        "s/pom.xml": pom("s"),
        "n/pom.xml": pom("n", "<modules><module>m</module><module>../o</module></modules>"),
        "n/m/pom.xml": pom("m"),
        "o/pom.xml": pom("o"),
      },
      ["s", "n"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(Object.fromEntries(Object.entries(found.commands).map(([dir, item]) => [dir, item.test])), {
      "": "mvn test",
      a: "mvn -pl a -am test",
      "a/b": "mvn -pl a/b -am test",
      n: "mvn -f n/pom.xml test",
      "n/m": "mvn -f n/pom.xml -pl m -am test",
      o: "mvn -f n/pom.xml -pl ../o -am test",
      s: "mvn -f s/pom.xml test",
    });
  });

  it("activates the fewest profiles that reach a module only profiles list, within its reactor", () => {
    const profile = (id, modules) =>
      `<profile>${id === null ? "" : `<id>${id}</id>`}<modules>${modules.map((m) => `<module>${m}</module>`).join("")}</modules></profile>`;
    const found = scan(
      "jvm",
      {
        "pom.xml": pom(
          "r",
          `<modules><module>a</module></modules><profiles>${profile("x", ["p"])}${profile("y", ["p", "a"])}${profile(null, ["q"])}</profiles>`
        ),
        "a/pom.xml": pom("a"),
        "p/pom.xml": pom("p", `<profiles>${profile("deep", ["d"])}</profiles>`),
        "p/d/pom.xml": pom("d"),
        "q/pom.xml": pom("q"),
        // n lists o in a profile, but o's reactor is the root: n's profile isn't activated.
        "n/pom.xml": pom("n", `<profiles>${profile("other", ["../q"])}</profiles>`),
      },
      ["n"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(Object.fromEntries(Object.entries(found.commands).map(([dir, item]) => [dir, item.test])), {
      "": "mvn test",
      a: "mvn -pl a -am test",
      n: "mvn -f n/pom.xml test",
      p: "mvn -pl p -am -P x test",
      "p/d": "mvn -pl p/d -am -P deep,x test",
      q: "mvn -pl q -am -P default test",
    });
    // Alternative profiles (java8, java17) that set incompatible properties: only the first is
    // activated. A module a default path also reaches needs no profile at all.
    const alternatives = scan("jvm", {
      "pom.xml": pom(
        "r",
        `<modules><module>agg</module></modules><profiles>${profile("java8", ["m", "v"])}${profile("java17", ["v", "m"])}</profiles>`.replace(
          /<profile><id>(java8|java17)<\/id>/g,
          (all, id) => `${all}<properties><release>${id.slice(4)}</release></properties>`
        )
      ),
      "agg/pom.xml": pom("agg", "<modules><module>../m</module></modules>"),
      "m/pom.xml": pom("m"),
      "v/pom.xml": pom("v"),
    });
    assert.deepEqual(alternatives.unknown, []);
    assert.deepEqual(alternatives.commands.m.test, "mvn -pl m -am test");
    assert.deepEqual(alternatives.commands.v.test, "mvn -pl v -am -P java8 test");
    // -P applies to every pom: java8 at the root and java17 in agg would activate both at the root.
    const nested = scan("jvm", {
      "pom.xml": pom("r", `<profiles>${profile("java8", ["agg"])}${profile("java17", ["agg"])}</profiles>`),
      "agg/pom.xml": pom("agg", `<profiles>${profile("java17", ["leaf"])}</profiles>`),
      "agg/leaf/pom.xml": pom("leaf"),
    });
    assert.deepEqual(nested.unknown, []);
    assert.equal(nested.commands.agg.test, "mvn -pl agg -am -P java8 test");
    assert.equal(nested.commands["agg/leaf"].test, "mvn -pl agg/leaf -am -P java17 test");
    // The same with 11 more root profiles listing agg: still java17 alone for leaf.
    const extras = Array.from({ length: 11 }, (_, at) => profile(`e${at}`, ["agg"])).join("");
    const many = scan("jvm", {
      "pom.xml": pom("r", `<profiles>${profile("java8", ["agg"])}${profile("java17", ["agg"])}${extras}</profiles>`),
      "agg/pom.xml": pom("agg", `<profiles>${profile("java17", ["leaf"])}</profiles>`),
      "agg/leaf/pom.xml": pom("leaf"),
    });
    assert.equal(many.commands.agg.test, "mvn -pl agg -am -P java8 test");
    assert.equal(many.commands["agg/leaf"].test, "mvn -pl agg/leaf -am -P java17 test");
    // A chain of poms, each listing the next only in the profiles `hops` names.
    const chainOf = (hops) => {
      const files = {};
      hops.forEach((ids, at) => {
        const dir = Array.from({ length: at }, (_, i) => `c${i + 1}`).join("/");
        files[dir ? `${dir}/pom.xml` : "pom.xml"] = pom(
          `c${at}`,
          `<profiles>${ids.map((id) => profile(id, [`c${at + 1}`])).join("")}</profiles>`
        );
      });
      files[`${Array.from({ length: hops.length }, (_, i) => `c${i + 1}`).join("/")}/pom.xml`] = pom("leaf");
      return scan("jvm", files);
    };
    const testOf = (found, depth) =>
      found.commands[Array.from({ length: depth }, (_, i) => `c${i + 1}`).join("/")]?.test;
    // Two ids one pom declares are never both activated: java17 and third cover these six hops.
    const layout = [
      ["java8", "java17"],
      ["java8", "java17"],
      ["java8", "third"],
      ["java8", "third"],
      ["java17"],
      ["third"],
    ];
    const short = chainOf(layout);
    assert.deepEqual(short.unknown, []);
    assert.match(testOf(short, 6), / -P java17,third test$/);
    // Where every set that reaches a module holds two ids one pom declares, it gets no command.
    const forced = scan("jvm", {
      "pom.xml": pom("r", `<profiles>${profile("java8", ["a"])}${profile("java17", ["c"])}</profiles>`),
      "a/pom.xml": pom("a", `<profiles>${profile("java17", ["b"])}</profiles>`),
      "a/b/pom.xml": pom("b"),
      "c/pom.xml": pom("c"),
    });
    assert.deepEqual(forced.unknown, []);
    assert.equal(forced.commands.a.test, "mvn -pl a -am -P java8 test");
    assert.equal(forced.commands["a/b"], undefined);
    assert.equal(forced.commands.c.test, "mvn -pl c -am -P java17 test");
    // A search too long for its budget gives no command either, never a guess: the same layout
    // with 18 more hops, each its own profile.
    const long = chainOf([...layout, ...Array.from({ length: 18 }, (_, at) => [`p${at + 1}`])]);
    assert.deepEqual(long.unknown, []);
    assert.match(testOf(long, 6), / -P java17,third test$/);
    assert.equal(testOf(long, 24), undefined);
    // Sets a clash rejects count against the budget too: 999 root profiles list agg, and the one
    // agg needs for leaf is the root's thousandth, so every reaching set clashes. It stops early.
    const wide = Array.from({ length: 999 }, (_, at) => profile(`w${at}`, ["agg"])).join("");
    const started = performance.now();
    const clashing = scan("jvm", {
      "pom.xml": pom("r", `<profiles>${wide}${profile("last", ["other"])}</profiles>`),
      "agg/pom.xml": pom("agg", `<profiles>${profile("last", ["leaf"])}</profiles>`),
      "agg/leaf/pom.xml": pom("leaf"),
      "other/pom.xml": pom("other"),
    });
    assert.equal(clashing.commands["agg/leaf"], undefined);
    assert.equal(clashing.commands.agg.test, "mvn -pl agg -am -P w0 test");
    assert.ok(performance.now() - started < 2000, "the profile search stays within its budget");
    // Only the poms in the leaf's build can clash: a standalone pom the config includes may
    // declare both ids, and a parent in the build that declares both still rejects them.
    const standalone = {
      "pom.xml": pom("r", `<profiles>${profile("one", ["agg"])}</profiles>`),
      "agg/pom.xml": pom("agg", `<profiles>${profile("two", ["leaf"])}</profiles>`),
      "agg/leaf/pom.xml": pom("leaf"),
      "other/pom.xml": pom("other", `<profiles>${profile("one", ["x"])}${profile("two", ["y"])}</profiles>`),
      "other/x/pom.xml": pom("x"),
      "other/y/pom.xml": pom("y"),
    };
    const apart = scan("jvm", standalone, ["other"]);
    assert.deepEqual(apart.unknown, []);
    assert.equal(apart.commands["agg/leaf"].test, "mvn -pl agg/leaf -am -P one,two test");
    assert.equal(apart.commands["other/y"].test, "mvn -f other/pom.xml -pl y -am -P two test");
    const parented = scan("jvm", {
      ...standalone,
      "agg/pom.xml": pom(
        "agg",
        `<parent><artifactId>other</artifactId><relativePath>../other/pom.xml</relativePath></parent><profiles>${profile("two", ["leaf"])}</profiles>`
      ),
    });
    assert.equal(parented.commands["agg/leaf"], undefined);
    assert.deepEqual(unknownOf("jvm", { "pom.xml": pom("r", `<profiles>${profile("${env}", ["a"])}</profiles>`) }), [
      ": a profile with modules whose id isn't a literal name",
    ]);
  });

  it("reads Gradle projects, builds, relocations, accessors, scripts and subprojects", () => {
    const found = scan("jvm", {
      "settings.gradle":
        "include ':a', 'a:x', 'b:c'\ninclude(':d')\nincludeBuild('logic')\nproject(':d').projectDir = file('lib/d')\nrootProject.include\n",
      gradlew: "",
      "a/build.gradle":
        "dependencies { implementation project(':b:c'); implementation project('x') }\napply from: \"$rootDir/lib/d/common.gradle\"\n",
      "a/x/build.gradle": "",
      "lib/d/common.gradle":
        "dependencies { implementation project(':b') }\napply from: \"$rootDir/lib/d/common.gradle\"\n",
      "b/c/own.gradle": "",
      "b/build.gradle.kts": "subprojects { }\n",
      "b/c/build.gradle.kts":
        'dependencies { implementation(projects.d) }\napply(from = file("$projectDir/own.gradle"))\nproject()\n',
      "lib/d/build.gradle.kts": 'evaluationDependsOn(":a")\n',
      "logic/build.gradle.kts": "",
      "buildSrc/src/Main.kt": "",
    });
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.components.map((item) => `${item.dir}=${item.name}`),
      ["a=:a", "a/x=:a:x", "b=:b", "b/c=:b:c", "buildSrc=buildSrc", "lib/d=:d", "logic=logic"]
    );
    // project('x') in :a is :a:x.
    assert.deepEqual(edgesOf(found), [
      "a>a/x",
      "a>b",
      "a>b/c",
      "a>buildSrc",
      "a>lib/d",
      "a>logic",
      "a/x>buildSrc",
      "a/x>logic",
      "b>buildSrc",
      "b>logic",
      "b/c>b",
      "b/c>buildSrc",
      "b/c>lib/d",
      "b/c>logic",
      "lib/d>a",
      "lib/d>buildSrc",
      "lib/d>logic",
    ]);
    assert.deepEqual(found.commands.a, {
      build: "./gradlew :a:build",
      lint: "./gradlew :a:check",
      test: "./gradlew :a:test",
    });
    assert.deepEqual(found.commands.logic, { build: "./gradlew -p logic build" });
    const moved = scan("jvm", {
      "settings.gradle":
        "include ':a'\nproject(':a').projectDir = file('moved')\ninclude ':a:b', ':x:y'\nproject(':x').projectDir = file('m')\n",
    });
    assert.deepEqual(
      moved.components.map((item) => `${item.dir}=${item.name}`),
      ["m=:x", "moved=:a", "moved/b=:a:b", "x/y=:x:y"]
    );
    assert.deepEqual(ADAPTERS.jvm.detect(memoryReader({ "build.gradle": "" })).tools, ["gradle"]);
  });

  it("reads a Kotlin trailing comma in a call", () => {
    const found = scan("jvm", {
      "settings.gradle.kts": 'include(":app",)\ninclude(\n    ":a",\n    ":b",\n)\n',
      "app/build.gradle.kts": 'dependencies {\n    implementation(project(":a",))\n}\n',
    });
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.components.map((item) => item.name),
      [":a", ":app", ":b"]
    );
    assert.deepEqual(edgesOf(found), ["app>a"]);
  });

  it("reads many project(...) calls in one script in linear time", () => {
    // Each call's closing ) is found from its argument on, not from the script's first token. The
    // test counts the scan's token reads, not the time it takes, so a slow runner can't fail it:
    // a scan from the first token reads about calls² / 2 tokens, one from the argument a few per
    // token.
    const script = (calls) =>
      `dependencies {\n${'    implementation(project(":lib"))\n'.repeat(calls)}}\nproject(":lib") {\n}\n`;
    const readsFor = (calls) => {
      const text = script(calls);
      const { tokens } = tokenizeGradle(text);
      let reads = 0;
      const counted = new Proxy(tokens, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) {
            reads++;
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const scanned = scanScript(counted, text, "app", ":app");
      assert.equal(scanned.unknown, undefined);
      assert.deepEqual([...scanned.configures], [":lib"]);
      return { reads, tokens: tokens.length };
    };
    const small = readsFor(2000);
    const large = readsFor(4000);
    // A bounded number of reads per token, and twice the calls no more than twice the reads.
    assert.ok(large.reads <= 8 * large.tokens, `${large.reads} reads of ${large.tokens} tokens`);
    assert.ok(large.reads <= 2.2 * small.reads, `${small.reads} reads, then ${large.reads} for twice the calls`);
    // The whole adapter, on a script that large, still reads the edges.
    const found = scan("jvm", {
      "settings.gradle.kts": 'include(":app", ":lib")\n',
      "app/build.gradle.kts": script(40000),
    });
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(edgesOf(found), ["app>lib", "lib>app"]);
  });

  it("reads a project path's decoded spelling on another project", () => {
    const found = scan("jvm", {
      "settings.gradle.kts": 'include(":app", ":lib")\n',
      "app/build.gradle.kts": 'evaluationDependsOn(other.project(":li\\u0062").path)\n',
      "lib/build.gradle.kts": 'evaluationDependsOn(project(":lib").project("\\u003aapp").path)\n',
    });
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(edgesOf(found), ["app>lib", "lib>app"]);
  });

  it("reports a project(...) or accessor naming a project the settings don't include", () => {
    // A settings plugin may add :parent:feature: its files belong to :parent, and the consumer's
    // dependency on it can't be placed, so the build is unknown.
    const found = scan("jvm", {
      "settings.gradle.kts": 'plugins { id("acme.projects") }\ninclude(":parent", ":consumer")\n',
      "consumer/build.gradle.kts":
        'dependencies {\n    implementation(project(":parent:feature"))\n    implementation(projects.parent.extra)\n}\n',
      "build.gradle.kts": 'dependencies { implementation(project(":parent:feature")) }\n',
    });
    assert.deepEqual(
      found.unknown.map((item) => `${item.dir}: ${item.manifest}: ${item.reason}`),
      [
        ": build.gradle.kts: a project(...) naming :parent:feature, a project the settings don't include",
        "consumer: consumer/build.gradle.kts: a project(...) naming :parent:feature, a project the settings don't include",
        "consumer: consumer/build.gradle.kts: an accessor projects.parent.extra that names a project the settings don't include",
      ]
    );
    // An accessor names its longest known prefix. Anything after it may be a child project a plugin
    // adds and moves under another component: Gradle generates a getter for each child, so even
    // projects.parent.dependencyProject may be :parent:dependency-project. Unknown.
    const accessor = (expression) =>
      unknownOf("jvm", {
        "settings.gradle.kts": 'include(":parent", ":consumer")\n',
        "consumer/build.gradle.kts": `dependencies { implementation(${expression}) }\n`,
      });
    assert.deepEqual(accessor("projects.parent"), []);
    for (const expression of [
      "projects.parent.feature",
      "projects.parent.feature.path",
      "projects.parent.path",
      "projects.parent.dependencyProject",
    ]) {
      assert.deepEqual(
        accessor(expression),
        [`consumer: an accessor ${expression} that names a project the settings don't include`],
        expression
      );
    }
    assert.deepEqual(
      scan("jvm", {
        "settings.gradle.kts": 'include(":a")\n',
        "a/build.gradle.kts": "dependencies { implementation(projects.gone) }\n",
      }).unknown.map((item) => `${item.dir}: ${item.reason}`),
      ["a: an accessor projects.gone that names no project the settings include"]
    );
    // Quoted paths that aren't project(...) calls, such as task paths, still only add impact.
    assert.deepEqual(
      scan("jvm", {
        "settings.gradle.kts": 'include(":a", ":b")\n',
        "a/build.gradle.kts": 'tasks.named("check") { dependsOn(":b:test") }\n',
      }).unknown,
      []
    );
  });

  it("places a project(...) block on rootProject and keeps its reverse edge", () => {
    const found = scan("jvm", {
      "settings.gradle.kts": 'include(":app", ":conventions")\n',
      "conventions/build.gradle.kts": 'rootProject.project(":app") {\n    version = "1"\n}\n',
    });
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(edgesOf(found), ["app>conventions", "conventions>app"]);
  });

  it("reads the root build and configure blocks as edges", () => {
    const found = scan("jvm", {
      "settings.gradle": "include ':app', ':lib', ':other', ':p:q:r'\n",
      "build.gradle": "project(':app') {\n  dependencies { implementation project(':lib') }\n}\nsubprojects { }\n",
      "other/build.gradle": "project(':app') { }\n",
      "p/build.gradle": "subprojects { }\n",
    });
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(edgesOf(found), [
      "app>lib",
      "app>other",
      "lib>app",
      "other>app",
      "other>lib",
      "p>app",
      "p>lib",
      "p/q>app",
      "p/q>lib",
      "p/q>p",
      "p/q/r>app",
      "p/q/r>lib",
      "p/q/r>p",
    ]);
  });

  it("reports the Gradle it can't read as unknown", () => {
    const settings = (text, extra = {}) => unknownOf("jvm", { "settings.gradle.kts": text, ...extra });
    const notRead = {
      "include(names)": "an include whose projects aren't string literals",
      'include("a b")': "an include whose projects aren't string literals",
      'include("$x")': "an include whose projects aren't string literals",
      "includeBuild(dir)": "an includeBuild whose directory isn't a string literal in the repository",
      'includeBuild("../x")': "an includeBuild whose directory isn't a string literal in the repository",
      'includeFlat("x")': "includeFlat, which ci-kit doesn't read",
      'apply(from = "gradle/projects.gradle.kts")':
        "a settings script applied from another file, which ci-kit doesn't read",
      'rootProject.buildFileName = "x.gradle"': "buildFileName, which ci-kit doesn't read",
      'project(":a").projectDir = File(rootDir, "x")':
        'a projectDir that isn\'t project(":x").projectDir = file("dir")',
      'project(":a").projectDir = file("apps").resolve("a")':
        'a projectDir that isn\'t project(":x").projectDir = file("dir")',
      'project(":a").projectDir = file("x") + "y"': 'a projectDir that isn\'t project(":x").projectDir = file("dir")',
      // An infix call continues the expression: Gradle uses apps/a, not apps.
      'project(":a").projectDir = file("apps") child "a"':
        'a projectDir that isn\'t project(":x").projectDir = file("dir")',
      'project(":a").projectDir = file("apps") as File':
        'a projectDir that isn\'t project(":x").projectDir = file("dir")',
      // So does a cast on the next line: Kotlin allows a newline before as, and the cast may fail.
      'project(":a").projectDir = file("apps")\n    as? SpecialFile ?: file("apps/a")':
        'a projectDir that isn\'t project(":x").projectDir = file("dir")',
      'rootProject.children.each { it.projectDir = file("x") }':
        'a projectDir that isn\'t project(":x").projectDir = file("dir")',
      '"x': "not Gradle code ci-kit can read: a string that isn't closed",
      'include ":a" + suffix': "an include whose projects aren't string literals",
      'include(":a",,)': "an include whose projects aren't string literals",
      'include(":a", x)': "an include whose projects aren't string literals",
    };
    for (const [text, reason] of Object.entries(notRead)) {
      assert.deepEqual(settings(text), [`: ${reason}`], text);
    }
    assert.deepEqual(settings("", { "settings.gradle": "" }), [": both settings.gradle and settings.gradle.kts"]);
    assert.deepEqual(settings(new Error("io")), [": unreadable: io"]);
    assert.deepEqual(
      settings(
        'include(":a", ":b", ":c", ":d", ":e")\nincludeBuild("x")\nincludeBuild("y")\nincludeBuild(".")\nproject(":e").projectDir = file(".")',
        {
          "a/build.gradle.kts": "project(name)\n",
          "b/build.gradle.kts": 'apply(from = "https://example.com/x.gradle")\n',
          "c/build.gradle": 'apply from: "$buildDir/x.gradle"\n',
          "d/build.gradle.kts": "/*",
          "y/settings.gradle": "",
          "y/settings.gradle.kts": "",
        }
      ),
      [
        ": a directory ci-kit can't place for :e",
        ": an included build ci-kit can't place",
        "a: a project(...) whose path isn't a string literal",
        "b: an applied script whose path ci-kit can't resolve",
        "c: an applied script whose path ci-kit can't resolve",
        "d: not Gradle code ci-kit can read: a comment that isn't closed",
        "x: no Gradle build where an includeBuild points",
        "y: both settings.gradle and settings.gradle.kts",
      ]
    );
    const build = (text, extra = {}) =>
      unknownOf("jvm", { "settings.gradle": "include 'a'\n", "a/build.gradle": text, ...extra });
    assert.deepEqual(build("apply from: 'gone.gradle'\n"), ["a: the applied script a/gone.gradle isn't there"]);
    assert.deepEqual(build("apply from: 'x.gradle'\n", { "a/x.gradle": new Error("io") }), [
      "a: the applied script a/x.gradle is unreadable: io",
    ]);
    assert.deepEqual(build("apply from: 'x.gradle'\n", { "a/x.gradle": "'" }), [
      "a: the applied script a/x.gradle isn't Gradle code ci-kit can read: a string that isn't closed",
    ]);
    assert.deepEqual(build("apply from: 'x.gradle'\n", { "a/x.gradle": "project(name)\n" }), [
      "a: the applied script a/x.gradle has a project(...) whose path isn't a string literal",
    ]);
    const chain = Object.fromEntries(
      Array.from({ length: 70 }, (_, n) => [`a/s${n}.gradle`, `apply from: 's${n + 1}.gradle'\n`])
    );
    assert.deepEqual(build("apply from: 's0.gradle'\n", chain), ["a: more applied scripts than ci-kit reads"]);
    // A literal that only starts the path, joined to something ci-kit can't read, resolves nothing,
    // even when a file has the literal's name.
    assert.deepEqual(build("apply from: 'deps-' + flavor + '.gradle'\n", { "a/deps-": "" }), [
      "a: an applied script whose path ci-kit can't resolve",
    ]);
    assert.deepEqual(build("apply from: file('x.gradle') + y\n", { "a/x.gradle": "" }), [
      "a: an applied script whose path ci-kit can't resolve",
    ]);
    // A name on the same line continues the expression; in apply(from = ...) only ) or , ends it.
    assert.deepEqual(build("apply from: 'deps-' as String\n", { "a/deps-": "" }), [
      "a: an applied script whose path ci-kit can't resolve",
    ]);
    for (const kts of [
      'apply(from = "deps-" as String + flavor + ".gradle")\n',
      'apply(from = "deps-"\n    as String)\n',
      'apply(from = file("deps-")\n    child "x")\n',
    ]) {
      assert.deepEqual(
        unknownOf("jvm", { "settings.gradle.kts": 'include("a")\n', "a/build.gradle.kts": kts, "a/deps-": "" }),
        ["a: an applied script whose path ci-kit can't resolve"],
        kts
      );
    }
    // A statement on the next line ends the unparenthesized form.
    assert.deepEqual(build("apply from: 'x.gradle'\nversion = '1'\n", { "a/x.gradle": "" }), []);
    assert.deepEqual(
      unknownOf("jvm", {
        "settings.gradle.kts": 'include("a")\n',
        "a/build.gradle.kts": 'apply(from = "deps-" + flavor + ".gradle")\n',
        "a/deps-": "",
      }),
      ["a: an applied script whose path ci-kit can't resolve"]
    );
    assert.deepEqual(build("gradle.rootProject.project(':b') { }\n"), [
      "a: a project(...) block on another project, whose target ci-kit can't place",
    ]);
    assert.deepEqual(build("other.project(':b'\n"), [
      "a: a project(...) block on another project, whose target ci-kit can't place",
    ]);
    // On another project, project("x") is the receiver's child: ci-kit can't place it.
    const elsewhere = "a: a project(...) on another project, whose path ci-kit can't place";
    assert.deepEqual(build("evaluationDependsOn(parent.project('core').path)\n"), [elsewhere]);
    assert.deepEqual(build("x.project(path: 'core')\n"), [elsewhere]);
    assert.deepEqual(build("x.project(':b', y)\n"), [elsewhere]);
    assert.deepEqual(build("x.project(name)\n"), [elsewhere]);
    // An absolute path is the same project from anywhere, and reads as a reference.
    const absolute = scan("jvm", {
      "settings.gradle": "include 'a', 'b'\n",
      "a/build.gradle": "evaluationDependsOn(other.project(':b').path)\nx.project(path: ':b')\n",
    });
    assert.deepEqual(absolute.unknown, []);
    assert.deepEqual(edgesOf(absolute), ["a>b"]);
    // A script applied to another project, or through an apply { } block, isn't this project's.
    const target = "a: an apply with a to target, which ci-kit doesn't place";
    assert.deepEqual(build("apply from: 'x.gradle', to: project(':b')\n", { "a/x.gradle": "" }), [target]);
    assert.deepEqual(build("apply to: project(':b'), from: 'x.gradle'\n", { "a/x.gradle": "" }), [target]);
    assert.deepEqual(build("apply plugin: 'java', to: [project(':b')]\n"), [target]);
    assert.deepEqual(build("apply from: file('x.gradle'), to: project(':b')\n", { "a/x.gradle": "" }), [target]);
    assert.deepEqual(
      unknownOf("jvm", {
        "settings.gradle.kts": 'include("a")\n',
        "a/build.gradle.kts": 'apply(from = "x.gradle", to = project(":b"))\n',
        "a/x.gradle": "",
      }),
      [target]
    );
    // Past the arguments ci-kit walks back over, a to: counts as an apply's.
    const many = Array.from({ length: 300 }, (_, n) => n).join(", ");
    assert.deepEqual(build(`foo(${many}, to: 1)\n`), [target]);
    assert.deepEqual(build("apply {\n    from('x.gradle')\n}\n", { "a/x.gradle": "" }), [
      "a: an apply { } block, which ci-kit doesn't read",
    ]);
    // A map may name a script, or a target, that ci-kit doesn't see: Gradle takes any map.
    const map = "a: an apply whose arguments ci-kit doesn't read";
    assert.deepEqual(build("apply([from: 'x.gradle', to: project(':b')])\n", { "a/x.gradle": "" }), [map]);
    assert.deepEqual(build("def opts = [from: 'x.gradle']\napply(opts)\n", { "a/x.gradle": "" }), [map]);
    assert.deepEqual(build("apply opts\n"), [map]);
    assert.deepEqual(
      unknownOf("jvm", {
        "settings.gradle.kts": 'include("a")\n',
        "a/build.gradle.kts": 'apply(mapOf("from" to "x.gradle"))\n',
        "a/x.gradle": "",
      }),
      [map]
    );
    assert.deepEqual(build("apply plugin: 'java', from: 'x.gradle'\n", { "a/x.gradle": "" }), [
      "a: an apply whose from isn't its first argument, which ci-kit doesn't read",
    ]);
    for (const text of ["include 'a'\napply(opts)\n", "include 'a'\napply plugin: 'x', from: 'y.gradle'\n"]) {
      assert.deepEqual(
        unknownOf("jvm", { "settings.gradle": text, "a/build.gradle": "" }),
        [": a settings script applied from another file, which ci-kit doesn't read"],
        text
      );
    }
    assert.deepEqual(
      unknownOf("jvm", { "settings.gradle": "include 'a'\napply { from 'x.gradle' }\n", "a/build.gradle": "" }),
      [": a settings script applied from another file, which ci-kit doesn't read"]
    );
    // Other named to: arguments, and apply on a receiver, are read as before.
    assert.deepEqual(
      build(
        "apply plugin: 'java'\napply from: 'x.gradle'\nmap(a: 1, to: 2)\ntasks { a 1, to: 2 }\nlist[0, to: 1]\njava.apply { }\n" +
          "plugins { id 'x' version '1' apply false }\napply<JavaPlugin>()\napply(false)\napply(plugin: 'java')\n",
        { "a/x.gradle": "" }
      ),
      []
    );
    assert.deepEqual(build('dependencies { implementation(project(":lib-" + variant)) }\n'), [
      "a: a project(...) whose path isn't a string literal",
    ]);
    assert.deepEqual(build("configure(subprojects) { }\n"), [
      "a: a configure block, whose targets ci-kit doesn't read",
    ]);
    assert.deepEqual(build("rootProject.allprojects { }\n"), [
      "a: a allprojects block on another project, whose targets ci-kit doesn't read",
    ]);
    assert.deepEqual(build("", { "build.gradle": "project(name)\n" }), [
      ": a project(...) whose path isn't a string literal",
    ]);
    // A listing that fails where buildSrc would be is unknown, not a crash.
    const files = { "settings.gradle": "include 'a'\n", "a/build.gradle": "" };
    const reader = memoryReader(files);
    const failing = {
      ...reader,
      listDirs: (dir) => {
        if (dir === "") throw new Error("io");
        return reader.listDirs(dir);
      },
    };
    assert.deepEqual(
      scanAdapter("jvm", failing, { include: [] }).unknown.map((item) => `${item.dir}: ${item.reason}`),
      ["buildSrc: unreadable: io"]
    );
    // One directory, two components: neither is trusted.
    const both = scan("jvm", {
      "pom.xml": pom("r", "<modules><module>a</module></modules>"),
      "a/pom.xml": pom("a"),
      "settings.gradle": "include 'a'\n",
    });
    assert.deepEqual(
      both.unknown.map((item) => `${item.dir}: ${item.reason}`),
      ["a: a/pom.xml (a) claims the same directory"]
    );
    assert.deepEqual(
      both.components.map((item) => item.dir),
      [""]
    );
  });
});

describe("dotnet adapter", () => {
  const csproj = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>\n`;
  const item = (name, include, extra = "") => `<ItemGroup><${name} Include="${include}"${extra} /></ItemGroup>`;
  const sln = (...projects) =>
    [
      "\uFEFF",
      "Microsoft Visual Studio Solution File, Format Version 12.00",
      ...projects.flatMap(([type, path]) => [
        `Project("{${type}}") = "x", "${path}", "{1B4E2C6A-3D5F-4A7B-8C9D-0E1F2A3B4C51}"`,
        "EndProject",
      ]),
      "Global",
      "EndGlobal",
    ].join("\r\n");
  const CS = "FAE04EC0-301F-11D3-BF4B-00C04F79EFBC";
  const FOLDER = "2150E333-8FDC-42A3-9474-1A3956D46DE8";
  const edgesOf = (found) => found.edges.map((edge) => `${edge.from}>${edge.to}`);

  it("reads MSBuild paths: backslashes, the project's own directory, and what leaves the repository", () => {
    assert.deepEqual(msbuildPath("src/a", "..\\b\\b.csproj"), { path: "src/b/b.csproj" });
    assert.deepEqual(msbuildPath("src/a", "$(MSBuildThisFileDirectory)..\\b\\b.csproj"), { path: "src/b/b.csproj" });
    assert.deepEqual(msbuildPath("src/a", "$(MSBuildProjectDirectory)/x.cs"), { path: "src/a/x.cs" });
    assert.deepEqual(msbuildPath("src/a", "..\\shared\\**\\*.cs"), { path: "src/shared", glob: true });
    assert.deepEqual(msbuildPath("src/a", "*.cs"), { path: "src/a", glob: true });
    assert.deepEqual(msbuildPath("", "x.cs"), { path: "x.cs" });
    assert.deepEqual(msbuildPath("src/a", "$(MSBuildExtensionsPath)\\x.targets"), { outside: true });
    assert.deepEqual(msbuildPath("src/a", "$(NuGetPackageRoot)x/1.0/x.dll"), { outside: true });
    assert.deepEqual(msbuildPath("src/a", "C:\\tools\\x.dll"), { outside: true });
    assert.deepEqual(msbuildPath("src/a", "/opt/x.dll"), { outside: true });
    assert.deepEqual(msbuildPath("src/a", "..\\..\\..\\x.csproj"), { outside: true });
    assert.match(msbuildPath("src/a", "$(Shared)\\x.csproj").unknown, /property/);
    assert.match(msbuildPath("src/a", "@(Items)").unknown, /property/);
    assert.match(msbuildPath("src/a", "%(Identity).cs").unknown, /property/);
    assert.match(msbuildPath("src/a", "  ").unknown, /empty/);
    // $(MSBuildProjectDirectory) has no trailing separator; $(MSBuildThisFileDirectory) has one.
    assert.match(msbuildPath("src/App", "$(MSBuildProjectDirectory).Shared/Shared.csproj").unknown, /property/);
    assert.deepEqual(msbuildPath("src/a", "$(MSBuildProjectDirectory)"), { unknown: "an empty path" });
    assert.deepEqual(msbuildPath("src/a", "$(MSBuildThisFileDirectory)x.props", { thisDir: "build" }), {
      path: "build/x.props",
    });
    assert.deepEqual(msbuildPath("build", "$(MSBuildProjectDirectory)\\x.cs", { projectDir: "src/a" }), {
      path: "src/a/x.cs",
    });
    // %XX escapes decode after the property check; an escaped * is a character, not a wildcard.
    assert.deepEqual(msbuildPath("src/a", "..\\shared%2Dfiles\\Used.cs"), { path: "src/shared-files/Used.cs" });
    assert.deepEqual(msbuildPath("", "a%3Bb.cs"), { path: "a;b.cs" });
    assert.deepEqual(msbuildPath("", "a%2A.cs"), { path: "a*.cs" });
    assert.deepEqual(msbuildPath("", "a%2Db.csproj", { escaped: false }), { path: "a%2Db.csproj" });
    assert.match(msbuildPath("", "a%00.cs").unknown, /control character/);
    // A wildcard outside the repository is still a wildcard.
    assert.deepEqual(msbuildPath("src/a", "/opt/*.props"), { outside: true, glob: true });
    assert.deepEqual(msbuildPath("src/a", "..\\..\\..\\*.targets"), { outside: true, glob: true });
    // After an external prefix, only a version property may follow.
    assert.match(msbuildPath("src/a", "$(NuGetPackageRoot)$(CustomTargets)").unknown, /property/);
    assert.deepEqual(msbuildPath("src/a", "$(MSBuildExtensionsPath)\\$(MSBuildToolsVersion)\\Microsoft.Common.props"), {
      outside: true,
    });
    // So is a wildcard after an external prefix.
    assert.deepEqual(msbuildPath("src/a", "$(MSBuildExtensionsPath)\\Imports\\*.props"), { outside: true, glob: true });
  });

  it("reads .sln and .slnx solutions, skipping solution folders, and refuses the rest", () => {
    assert.deepEqual(readSolution(sln([CS, "src\\A\\A.csproj"], [FOLDER, "src"], [CS, "B.vbproj"]), "s/x.sln"), {
      projects: ["s/src/A/A.csproj", "s/B.vbproj"],
    });
    assert.deepEqual(
      readSolution(
        '<Solution><Folder Name="/src/"><Project Path="src/A/A.csproj" /></Folder><Project Path="b\\B.fsproj"/></Solution>',
        "x.slnx"
      ),
      { projects: ["src/A/A.csproj", "b/B.fsproj"] }
    );
    const unknowns = {
      "x.sln": [
        ["Project", /not a Visual Studio solution/],
        [`Microsoft Visual Studio Solution File, Format Version 12.00\nProject("{${CS}}") = "x"`, /a Project line/],
        [sln([CS, "web/"]), /isn't an MSBuild project file/],
        [sln([CS, "$(Root)\\A.csproj"]), /isn't an MSBuild project file/],
        [sln([CS, "..\\A.csproj"]), /isn't an MSBuild project file/],
        [sln([CS, "src\\*.csproj"]), /isn't an MSBuild project file/],
      ],
      "x.slnx": [
        ["<Solution>", /not XML/],
        ["<Project/>", /isn't <Solution>/],
        ["<Solution><Project/></Solution>", /without a Path/],
        ['<Solution><Project Path="a.txt"/></Solution>', /isn't an MSBuild project file/],
        ['<Solution><Project Path="a.csproj" Path="b.csproj"/></Solution>', /repeated Path/],
      ],
    };
    for (const [path, cases] of Object.entries(unknowns)) {
      for (const [text, reason] of cases) {
        assert.match(readSolution(text, path).unknown, reason, text);
      }
    }
  });

  it("reads XML attributes strictly", () => {
    const { root } = readXml(`<p a="1 &amp; 2" b='x' c:d="y"/>`);
    assert.deepEqual({ ...root.attributes }, { a: "1 & 2", b: "x", "c:d": "y" });
    assert.match(readXml('<p a="&bad;"/>').error, /entity/);
    assert.match(readXml('<p a="1" a="2"/>').error, /repeated a/);
    assert.match(readXml('<p a="<"/>').error, /tag ci-kit can't read/);
  });

  it("reads references, packages by name, PackageId or AssemblyName, imports, items and nested directories", () => {
    const found = scan(
      "dotnet",
      {
        "App.sln": sln([CS, "src\\App\\App.csproj"], [CS, "src\\Lib\\Lib.csproj"]),
        "src/App/App.csproj": csproj(
          item("ProjectReference", "..\\Lib\\Lib.csproj;..\\Tool\\Tool.csproj") +
            item("PackageReference", "MY.PKG", ' Version="1"') +
            item("PackageReference", "Gen.Assembly") +
            item("PackageReference", "Outside.Package") +
            '<Import Project="$(MSBuildExtensionsPath)\\x.targets" /><Import Sdk="Microsoft.NET.Sdk" Project="Sdk.targets" />' +
            '<Import Sdk="Microsoft.NET.Sdk" />'
        ),
        "src/Lib/Lib.csproj": csproj(item("Compile", "..\\Shared\\**\\*.cs")),
        "src/Lib/Inner/Inner.csproj": csproj(),
        "src/Shared/Shared.csproj": csproj(),
        "src/Shared/Deep/Deep.csproj": csproj(),
        "src/Tool/Tool.csproj": csproj("<PropertyGroup><PackageId>my.pkg</PackageId></PropertyGroup>"),
        "src/Gen/Gen.csproj": csproj("<PropertyGroup><AssemblyName>gen.assembly</AssemblyName></PropertyGroup>"),
        "src/Ref/Ref.csproj": csproj(
          item("Reference", "Ref", "") +
            '<ItemGroup><Reference Include="X"><HintPath>..\\Gen\\lib\\x.dll</HintPath></Reference></ItemGroup>'
        ),
        "src/Imp/Imp.csproj": csproj('<Import Project="..\\Tool\\build\\tool.targets" />' + item("None", "C:\\x.txt")),
      },
      ["src/Gen", "src/Ref", "src/Imp", "src/Lib/Inner", "src/Shared/*"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.components.map((component) => `${component.dir}=${component.name}`),
      [
        "src/App=App",
        "src/Gen=Gen",
        "src/Imp=Imp",
        "src/Lib=Lib",
        "src/Lib/Inner=Inner",
        "src/Ref=Ref",
        "src/Shared/Deep=Deep",
        "src/Tool=Tool",
      ]
    );
    assert.deepEqual(edgesOf(found), [
      "src/App>src/Gen",
      "src/App>src/Lib",
      "src/App>src/Tool",
      "src/Imp>src/Tool",
      "src/Lib>src/Lib/Inner",
      "src/Lib>src/Shared/Deep",
      "src/Lib/Inner>src/Lib",
      "src/Ref>src/Gen",
    ]);
    assert.deepEqual(scan("dotnet", { "Root.csproj": csproj(), "a/A.csproj": csproj() }, ["a"]).edges, [
      { from: "", to: "a" },
      { from: "a", to: "" },
    ]);
  });

  it("reports what it can't read as unknown", () => {
    const cases = [
      [{ "A.csproj": "<Project>" }, [], [": not XML ci-kit can read: the <Project> element isn't closed"]],
      [{ "A.csproj": "<Other/>" }, [], [": the root element isn't <Project>"]],
      [
        { "A.csproj": csproj(item("ProjectReference", "$(Root)\\B.csproj")) },
        [],
        [/ProjectReference "\$\(Root\)\\\\B.csproj"/],
      ],
      [{ "A.csproj": csproj(item("ProjectReference", "..\\B.csproj")) }, [], [/ProjectReference/]],
      [{ "A.csproj": csproj(item("ProjectReference", "b\\*.csproj")) }, [], [/ProjectReference/]],
      [{ "A.csproj": csproj(item("ProjectReference", "b\\B.txt")) }, [], [/ProjectReference/]],
      [
        { "A.csproj": csproj(item("PackageReference", "$(Pkg)")) },
        [],
        [/PackageReference "\$\(Pkg\)" holds a property/],
      ],
      [{ "A.csproj": csproj('<Import Project="$(Shared)\\x.targets" />') }, [], [/Import/]],
      [{ "a/A.csproj": csproj('<Import Project="..\\*.targets" />') }, ["a"], [/Import "\.\.\\\\\*\.targets"/]],
      [{ "A.csproj": csproj('<Import Project="..\\outside.targets" />') }, [], []],
      [{ "A.csproj": csproj('<Import Project="/opt/*.props" />') }, [], [/Import "\/opt\/\*\.props"/]],
      [
        { "A.csproj": csproj('<Import Project="$(X).props" Sdk="Microsoft.NET.Sdk" />') },
        [],
        [/Import "\$\(X\)\.props"/],
      ],
      [{ "A.csproj": csproj('<Import Project="Sdk.props" Sdk="Microsoft.NET.Sdk" />') }, [], []],
      // A wildcard import is unknown outside the repository too: after an SDK property, or in an SDK.
      [
        { "A.csproj": csproj('<Import Project="$(MSBuildExtensionsPath)\\Imports\\*.props" />') },
        [],
        [/Import "\$\(MSBuildExtensionsPath\)\\\\Imports\\\\\*\.props"/],
      ],
      [{ "A.csproj": csproj('<Import Project="*.targets" Sdk="Microsoft.NET.Sdk" />') }, [], [/Import "\*\.targets"/]],
      [
        { "A.csproj": csproj("<PropertyGroup><PackageId>Acme%00$(MSBuildProjectName)</PackageId></PropertyGroup>") },
        [],
        [/the PackageId "Acme%00\$\(MSBuildProjectName\)" escapes a control character/],
      ],
      [{ "App.sln": SYMLINK, "A.csproj": csproj() }, [], [": a symbolic link, which ci-kit doesn't follow"]],
      [{ "b/B.csproj": SYMLINK }, ["b"], ["b: a symbolic link, which ci-kit doesn't follow"]],
      [
        { "A.csproj": csproj(), "Directory.Build.props": new Error("io") },
        [],
        [": Directory.Build.props is unreadable: io"],
      ],
      [
        { "A.csproj": csproj('<Import Project="x.props" />'), "x.props": "<Other/>" },
        [],
        [/imported x.props isn't an MSBuild file/],
      ],
      [
        { "A.csproj": csproj('<Import Project="x.props" />'), "x.props": "<Project>" },
        [],
        [/imported x.props isn't a file ci-kit can read: the <Project>/],
      ],
      [
        { "A.csproj": csproj('<Import Project="x.props" />'), "x.props": new Error("io") },
        [],
        [/imported x.props isn't a file ci-kit can read: unreadable: io/],
      ],
      [
        {
          "A.csproj": csproj('<Import Project="x.props" />'),
          "x.props": `<Project>${item("ProjectReference", "$(X)")}</Project>`,
        },
        [],
        [/^: in the imported x.props, the ProjectReference "\$\(X\)"/],
      ],
      [
        {
          "A.csproj": csproj('<Import Project="i0.props" />'),
          ...Object.fromEntries(
            Array.from({ length: 70 }, (_, n) => [
              `i${n}.props`,
              `<Project><Import Project="i${n + 1}.props" /></Project>`,
            ])
          ),
        },
        [],
        [": more imported files than ci-kit reads"],
      ],
      [{ "A.csproj": csproj(item("Compile", "$(Gen)\\x.cs")) }, [], [/the item "\$\(Gen\)\\\\x.cs"/]],
      // An alias with a property may be the name a PackageReference uses: Acme.$(Flavor) is Acme.Core.
      [
        { "A.csproj": csproj("<PropertyGroup><PackageId>Acme.$(Flavor)</PackageId></PropertyGroup>") },
        [],
        [': the PackageId "Acme.$(Flavor)" holds a property ci-kit doesn\'t read'],
      ],
      [
        {
          "A.csproj": csproj(),
          "Directory.Build.props":
            "<Project><PropertyGroup><AssemblyName>$(Prefix).$(MSBuildProjectName)</AssemblyName></PropertyGroup></Project>",
        },
        [],
        [
          /in the imported Directory.Build.props, the AssemblyName "\$\(Prefix\)\.\$\(MSBuildProjectName\)" holds a property/,
        ],
      ],
      // A property that moves Directory.Build.targets or adds an import names a file ci-kit wouldn't read.
      [
        {
          "a/A.csproj": csproj(
            "<PropertyGroup><DirectoryBuildTargetsPath>..\\build\\x.targets</DirectoryBuildTargetsPath></PropertyGroup>"
          ),
        },
        ["a"],
        ["a: the property DirectoryBuildTargetsPath chooses a file MSBuild imports, which ci-kit doesn't follow"],
      ],
      [
        {
          "A.csproj": csproj(),
          "Directory.Build.props":
            "<Project><PropertyGroup><CustomAfterMicrosoftCommonTargets>x.targets</CustomAfterMicrosoftCommonTargets></PropertyGroup></Project>",
        },
        [],
        [/in the imported Directory.Build.props, the property CustomAfterMicrosoftCommonTargets chooses a file/],
      ],
      // MSBuild's property names ignore case, in a project and in an imported file.
      [
        {
          "a/A.csproj": csproj(
            "<PropertyGroup><directorybuildtargetspath>..\\build\\x.targets</directorybuildtargetspath></PropertyGroup>"
          ),
        },
        ["a"],
        ["a: the property directorybuildtargetspath chooses a file MSBuild imports, which ci-kit doesn't follow"],
      ],
      [
        {
          "A.csproj": csproj(),
          "Directory.Build.props":
            "<Project><PropertyGroup><CUSTOMAFTERMICROSOFTCOMMONTARGETS>x.targets</CUSTOMAFTERMICROSOFTCOMMONTARGETS></PropertyGroup></Project>",
        },
        [],
        [/in the imported Directory.Build.props, the property CUSTOMAFTERMICROSOFTCOMMONTARGETS chooses a file/],
      ],
      [
        { "A.csproj": csproj("<PropertyGroup><packageid>Acme.$(Flavor)</packageid></PropertyGroup>") },
        [],
        [/the packageid "Acme\.\$\(Flavor\)" holds a property/],
      ],
      [
        { "A.csproj": csproj('<Import Project="a.props;$(X)\\b.props" />'), "a.props": "<Project/>" },
        [],
        [/the Import "a\.props;\$\(X\)\\\\b\.props" isn't a path/],
      ],
      [
        {
          "A.csproj": csproj(
            '<ItemGroup><Reference Include="x"><HintPath>$(Lib)x.dll</HintPath></Reference></ItemGroup>'
          ),
        },
        [],
        [/the item/],
      ],
      [
        { "A.csproj": csproj(item("ProjectReference", "b\\B.csproj")) },
        [],
        ["b: no project file where a solution or ProjectReference points"],
      ],
      [{ "x.sln": sln([CS, "a\\A.csproj"]) }, [], ["a: no project file where a solution or ProjectReference points"]],
      [{ "x.sln": "nope" }, [], [": not a Visual Studio solution file"]],
      [{ "a/A.csproj": csproj(), "a/B.csproj": csproj() }, ["a"], ["a: a/A.csproj is in the same directory"]],
      [
        { "a/A.csproj": csproj(), "a/B.fsproj": csproj(), "a/C.vbproj": csproj() },
        ["a"],
        ["a: a/A.csproj is in the same directory", "a: another project file is in the same directory"],
      ],
      [{ "b/readme.md": "x" }, ["b"], ["b: no project or solution file where the config's include points"]],
      [
        { "A.csproj": csproj(item("ProjectReference", "we ird\\B.csproj")), "we ird/B.csproj": csproj() },
        [],
        ["we ird: the directory name isn't one ci-kit reads"],
      ],
      [{ "A.csproj": new Error("boom") }, [], [": unreadable: boom"]],
    ];
    for (const [files, include, expected] of cases) {
      const got = unknownOf("dotnet", files, include);
      assert.equal(got.length, expected.length, JSON.stringify(got));
      expected.forEach((want, at) =>
        typeof want === "string" ? assert.equal(got[at], want) : assert.match(got[at], want)
      );
    }
    const conflict = scan("dotnet", { "a/A.csproj": csproj(), "a/B.csproj": csproj() }, ["a"]);
    assert.deepEqual(conflict.components, [], "neither project owns the directory");
  });

  it("reads imported files and the nearest Directory.Build files in the project's context", () => {
    const found = scan(
      "dotnet",
      {
        "app/App.csproj": csproj('<Import Project="..\\build\\Common.props" />'),
        "build/Build.csproj": csproj(),
        // Items resolve from the project (app), $(MSBuildThisFileDirectory) and imports from this file.
        "build/Common.props":
          '<Project><ItemGroup><Compile Include="../shared/Used.cs" /><None Include="$(MSBuildThisFileDirectory)tool.json" /></ItemGroup><Import Project="More.props" /><Import Project="Missing.props" /></Project>',
        "build/More.props":
          '<Project><ItemGroup><ProjectReference Include="..\\lib\\Lib.csproj" /></ItemGroup><Import Project="Common.props" /></Project>',
        "shared/Shared.csproj": csproj(),
        "lib/Lib.csproj": csproj(),
        // lib's nearest Directory.Build.props is its own, so the root one doesn't apply to it.
        "lib/Directory.Build.props": "<Project/>",
        "Directory.Build.props":
          '<Project><ItemGroup><Analyzer Include="$(MSBuildThisFileDirectory)tools/an/An.dll" /></ItemGroup></Project>',
        "tools/an/An.csproj": csproj(),
      },
      ["app", "build", "shared", "tools/an"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.components.map((item) => item.dir),
      ["app", "build", "lib", "shared", "tools/an"]
    );
    assert.deepEqual(edgesOf(found), [
      "app>build",
      "app>lib",
      "app>shared",
      "app>tools/an",
      "build>tools/an",
      "shared>tools/an",
    ]);
  });

  it("reads $(MSBuildProjectName) in an alias, and each file of an Import's list", () => {
    const found = scan(
      "dotnet",
      {
        "app/App.csproj": csproj(
          item("PackageReference", "Acme.Lib") + '<Import Project="..\\build\\a.props;..\\build\\b.props" />'
        ),
        "lib/Lib.csproj": csproj(
          "<PropertyGroup><AssemblyName>Acme.$(MSBuildProjectName)</AssemblyName></PropertyGroup>"
        ),
        // An alias's %XX escapes decode, as MSBuild's do: Acme%2E$(MSBuildProjectName) is Acme.Core.
        "core/Core.csproj": csproj(
          "<PropertyGroup><PackageId>Acme%2E$(MSBuildProjectName)</PackageId></PropertyGroup>"
        ),
        "web/Web.csproj": csproj(item("PackageReference", "Acme.Core")),
        "build/a.props": "<Project/>",
        // The second file of the list adds an item in shared: MSBuild imports both.
        "build/b.props": '<Project><ItemGroup><Compile Include="..\\shared\\x.cs" /></ItemGroup></Project>',
        "shared/Shared.csproj": csproj(),
        // An escaped ; stays inside one name.
        "tool/Tool.csproj": csproj('<Import Project="..\\one%3Bname.props" />'),
        "one;name.props": '<Project><ItemGroup><None Include="..\\shared\\y.txt" /></ItemGroup></Project>',
      },
      ["app", "core", "lib", "shared", "tool", "web"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(edgesOf(found), ["app>lib", "app>shared", "tool>shared", "web>core"]);
  });

  it("reads item, property and metadata names in any case, as MSBuild does", () => {
    const found = scan(
      "dotnet",
      {
        "app/App.csproj": csproj(
          '<ItemGroup><projectreference Include="..\\lib\\Lib.csproj" /><PACKAGEREFERENCE Include="Acme.Core" />' +
            '<compile Include="..\\shared\\x.cs" /><Reference Include="Tool"><hintpath>..\\tool\\t.dll</hintpath></Reference></ItemGroup>'
        ),
        "lib/Lib.csproj": csproj(),
        "core/Core.csproj": csproj("<PropertyGroup><packageid>Acme.Core</packageid></PropertyGroup>"),
        "shared/Shared.csproj": csproj(),
        "tool/Tool.csproj": csproj(),
      },
      ["app", "core", "lib", "shared", "tool"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(edgesOf(found), ["app>core", "app>lib", "app>shared", "app>tool"]);
  });

  it("reports a solution that is gone by the time it's read", () => {
    const listed = { ...memoryReader({}), listFiles: (dir) => (dir === "" ? ["x.sln"] : []) };
    assert.deepEqual(
      scanAdapter("dotnet", listed).unknown.map((item) => `${item.manifest}: ${item.reason}`),
      ["x.sln: the solution isn't there any more"]
    );
  });

  it("detects solutions and project files at the root, and builds dotnet commands", () => {
    assert.deepEqual(ADAPTERS.dotnet.detect(memoryReader({ "global.json": "{}" })), {
      detected: false,
      tools: [],
      evidence: [],
    });
    assert.deepEqual(
      ADAPTERS.dotnet.detect(
        memoryReader({ "b.csproj": "", "a.slnx": "", "Directory.Packages.props": "", "global.json": "{}" })
      ),
      { detected: true, tools: ["dotnet"], evidence: ["a.slnx", "b.csproj", "global.json", "Directory.Packages.props"] }
    );
    const broken = {
      read: () => null,
      listDirs: () => [],
      listFiles: () => {
        throw new Error("boom");
      },
    };
    assert.deepEqual(ADAPTERS.dotnet.detect(broken), { detected: false, tools: [], evidence: [] });
    assert.deepEqual(
      scanAdapter("dotnet", broken).unknown.map((item) => `${item.manifest}: ${item.reason}`),
      [".: unreadable: boom"]
    );
    assert.deepEqual(ADAPTERS.dotnet.commands(memoryReader({}), [{ dir: "a", name: "A", manifest: "a/A.fsproj" }]), {
      a: {
        build: "dotnet build a/A.fsproj",
        lint: "dotnet format a/A.fsproj --verify-no-changes",
        test: "dotnet test a/A.fsproj",
      },
    });
    // A file name that isn't one plain shell word is quoted.
    const quoted = ADAPTERS.dotnet.commands(memoryReader({}), [{ dir: "a", name: "x", manifest: "a/My App's.csproj" }]);
    assert.equal(quoted.a.build, "dotnet build 'a/My App'\\''s.csproj'");
    // A root project file that starts with - would read as a switch: it gets ./ in front.
    const dashed = ADAPTERS.dotnet.commands(memoryReader({}), [{ dir: "", name: "-Tools", manifest: "-Tools.csproj" }]);
    assert.deepEqual(dashed[""], {
      build: "dotnet build ./-Tools.csproj",
      lint: "dotnet format ./-Tools.csproj --verify-no-changes",
      test: "dotnet test ./-Tools.csproj",
    });
    // One that starts with @ would read as a response file.
    const at = ADAPTERS.dotnet.commands(memoryReader({}), [{ dir: "", name: "@Tools", manifest: "@Tools.csproj" }]);
    assert.equal(at[""].build, "dotnet build ./@Tools.csproj");
  });
});

describe("ruby adapter", () => {
  const spec = (name, body = "") => `Gem::Specification.new do |s|\n  s.name = "${name}"\n${body}end\n`;
  const edgesOf = (found) => found.edges.map((edge) => `${edge.from}>${edge.to}`);

  it("tokenizes Ruby without evaluating it: heredocs, % literals, regular expressions, labels and symbols", () => {
    const { tokens } = tokenizeRuby(
      'a = <<~A + <<-\'B\'\n  x #{y}\n  A\n  raw #{z}\n  B\nx = c ? "a" : :b\ny = { path: "p", "k": 1, :s => 2 }\nz = a / b\nw = f(/re"/) % 3\n`ls`; %q(a(b)); %w[a b]; %r{x}i; %s(sym); ?c; $: << "lib"; @v; Foo::Bar\n=begin\ngem "hidden"\n=end\na.\n  b\nc\n  .d\n__END__\ngem "after"'
    );
    const strings = tokens.filter((token) => token.s !== undefined).map((token) => `${token.s}:${token.literal}`);
    assert.deepEqual(strings, [
      "  x #{y}\n:false",
      "  raw #{z}\n:true",
      "a:true",
      "p:true",
      "ls:false",
      "a(b):true",
      "a b:false",
      "c:true",
      "lib:true",
    ]);
    assert.deepEqual(
      tokens
        .filter((token) => token.key !== undefined || token.sym !== undefined)
        .map((token) => token.key ?? `:${token.sym}`),
      [":b", "path", "k", ":s", ":sym"]
    );
    assert.equal(tokens.filter((token) => token.re !== undefined).length, 2);
    assert.ok(!tokens.some((token) => token.id === "gem"), "comments and __END__ are dropped");
    assert.equal(tokens.filter((token) => token.nl).length, 8, "a trailing . or a leading . continues the line");
    const errors = {
      "foo /x/": /a \/ after a name/,
      '"abc': /string/,
      "'abc": /string/,
      '"#{a': /string/,
      "%q(abc": /% literal/,
      "x = /abc": /regular expression/,
      ':"abc': /symbol/,
      "<<~X\nnope": /heredoc/,
      "a = <<~X": /heredoc/,
      "=begin\nx": /=begin/,
    };
    for (const [text, error] of Object.entries(errors)) {
      assert.match(tokenizeRuby(text).error, error, text);
    }
    assert.deepEqual(tokenizeRuby("﻿a \\\nb\r\nc").tokens, [{ id: "a" }, { id: "b" }, { nl: true }, { id: "c" }]);
    assert.deepEqual(
      tokenizeRuby("a = <<~A, <<-B\n  gems/a\n  A\n  gems/b\n  B\n")
        .tokens.filter((token) => token.s !== undefined)
        .map((token) => `${JSON.stringify(token.s)}:${token.literal}`),
      ['"  gems/a\\n":false', '"  gems/b\\n":true'],
      "a <<~ body loses indentation ci-kit doesn't work out; every body keeps its newlines"
    );
    assert.deepEqual(tokenizeRuby("\"a\\\"b\\\\c\\#d\" 'e\\'f\\g'").tokens, [
      { s: 'a"b\\c#d', literal: true },
      { s: "e'f\\g", literal: true },
    ]);
  });

  it("reads strings interpolated inside strings to a fixed depth, and refuses deeper ones without overflowing", () => {
    // Regression: each `"#{` nested a call, so a 512 KB gemspec of them overflowed the stack and
    // the adapter (and discovery) threw instead of reporting the file as unknown.
    const nested = (depth) => `x = ${'"#{'.repeat(depth)}y${'}"'.repeat(depth)}\n`;
    assert.equal(tokenizeRuby(nested(MAX_INTERPOLATION_DEPTH)).error, undefined);
    assert.equal(
      tokenizeRuby(nested(MAX_INTERPOLATION_DEPTH + 1)).error,
      `strings interpolated more than ${MAX_INTERPOLATION_DEPTH} deep`
    );
    assert.match(tokenizeRuby('"#{'.repeat(200_000)).error, /interpolated more than/);
    const found = scan("ruby", {
      Gemfile: 'gem "a", path: "gems/a"\n',
      "gems/a/a.gemspec": `Gem::Specification.new do |s|\n  s.name = "a"\n  s.summary = ${'"#{'.repeat(100_000)}\nend\n`,
    });
    assert.deepEqual(found.unknown, [
      {
        dir: "gems/a",
        manifest: "gems/a/a.gemspec",
        reason: `not Ruby ci-kit can read: strings interpolated more than ${MAX_INTERPOLATION_DEPTH} deep`,
      },
    ]);
  });

  it("reads path gems, gemspec paths, path blocks, eval_gemfile, required files and applications", () => {
    const found = scan(
      "ruby",
      {
        Gemfile:
          'source "https://rubygems.org"\ngem "a", path: "gems/a"\ngem("b", "~> 1", :path => "gems/b")\ngemspec path: "gems/c", name: "c"\npath "engines" do\n  gem "d"\nend\neval_gemfile "more.rb"\neval_gemfile "more.rb"\ngem "rails", github: "rails/rails"\ngem "x", require: false if true\n',
        "more.rb": 'gem "e", path: "gems/e"\n',
        "gems/a/a.gemspec": spec("a", '  s.add_dependency "B"\n'),
        "gems/b/b.gemspec":
          'require_relative "lib/b/version"\nrequire "b/extra"\nrequire "json"\nGem::Specification.new("b") { |s| s.version = B::VERSION }\n',
        "gems/b/lib/b/version.rb": 'module B\n  VERSION = "1.0"\nend\n',
        "gems/b/lib/b/extra.rb": "module B; end\n",
        "gems/c/c.gemspec": spec("c", '  s.add_runtime_dependency("shared".freeze)\n'),
        "gems/e/e.gemspec": spec("e", '  require_relative "../../shared/version"\n'),
        "shared/version.rb": 'VERSION = "2"\n',
        "shared/shared.gemspec": spec("shared"),
        "engines/d/d.gemspec": spec("d"),
        "engines/d/inner/inner.gemspec": spec("inner"),
        "engines/group/f/f.gemspec": spec("f"),
        "apps/web/Gemfile": 'gem "a", path: "../../gems/a"\n',
        "apps/docs/README.md": "",
      },
      ["apps/*", "shared"]
    );
    assert.deepEqual(found.unknown, []);
    assert.deepEqual(
      found.components.map((component) => `${component.dir}=${component.name}`),
      [
        "apps/web=web",
        "engines/d=d",
        "engines/d/inner=inner",
        "engines/group/f=f",
        "gems/a=a",
        "gems/b=b",
        "gems/c=c",
        "gems/e=e",
        "shared=shared",
      ]
    );
    assert.deepEqual(edgesOf(found), [
      "apps/web>gems/a",
      "engines/d>engines/d/inner",
      "engines/d/inner>engines/d",
      "gems/a>gems/b",
      "gems/c>shared",
      "gems/e>shared",
    ]);
    assert.deepEqual(
      scan("ruby", { "root.gemspec": spec("root"), Gemfile: 'gemspec\ngem "a", path: "a"\n', "a/a.gemspec": spec("a") })
        .edges,
      [
        { from: "", to: "a" },
        { from: "a", to: "" },
      ]
    );
  });

  it("reports what it can't read as unknown", () => {
    const cases = [
      [{ Gemfile: "gem name\n" }, [], [/a gem whose name or version isn't a string/]],
      [{ Gemfile: 'gem "a", version\n' }, [], [/a gem whose name or version/]],
      [{ Gemfile: 'gem "a", path: dir\n' }, [], [/a gem path: that isn't a string/]],
      [{ Gemfile: 'gem "a", path: "../a"\n' }, [], [/the gem path: "\.\.\/a" isn't a directory in the repository/]],
      [{ Gemfile: 'gem "a", **opts\n' }, [], [/a gem whose name or version/]],
      [{ Gemfile: 'gem "a", "#{k}" => "b"\n' }, [], [/a gem option ci-kit can't read/]],
      [{ Gemfile: 'gem "a", :"#{k}" => "a"\n' }, [], [/a gem option ci-kit can't read/]],
      [{ Gemfile: 'gem "a", path: <<~P\n  a\n  P\n' }, [], [/a gem path: that isn't a string/]],
      [
        { Gemfile: 'gem "a", path: "a"\n', "a/a.gemspec": spec("b") },
        [],
        [/the gem "a" points at a, whose gemspec names "b"/],
      ],
      [{ Gemfile: 'gem "a", path: "a"\n', "a/Gemfile": "" }, ["a"], ["a: no gemspec where a Gemfile's path points"]],
      // The requirement comes from a component read after apps/a, by a literal include or a glob.
      ...[["apps/a", "apps/z"], ["apps/*"]].map((include) => [
        { "apps/a/Gemfile": "", "apps/z/Gemfile": 'gem "a", path: "../a"\n' },
        include,
        ["apps/a: no gemspec where a Gemfile's path points"],
      ]),
      [
        {
          Gemfile: 'gem "a", path: "a"\neval_gemfile "a/Gemfile.shared"\n',
          "a/a.gemspec": spec("a"),
          "a/Gemfile.shared": "",
        },
        [],
        [": it reads a/Gemfile.shared, inside the component a, and a change there reaches more than that component"],
      ],
      [
        { Gemfile: 'eval_gemfile "a.rb"\n', "a.rb": 'eval_gemfile "Gemfile"\n' },
        [],
        [/a\.rb: eval_gemfile "Gemfile" evaluates a file that is still being evaluated/],
      ],
      [{ Gemfile: "", ".bundle/config": new Error("boom") }, [], [": unreadable: boom"]],
      [{ Gemfile: 'gem "a", path: "a"\n' }, [], ["a: no gemspec where a Gemfile's path points"]],
      [{ Gemfile: 'gemspec glob: "*.gemspec"\n' }, [], [/a gemspec call/]],
      // Bundler's glob: picks a gemspec below the path, maybe not the one ci-kit reads.
      [
        { Gemfile: 'gem "a", path: "a", glob: "*/*.gemspec"\n', "a/a.gemspec": spec("a") },
        [],
        [/a gem path: with a glob: ci-kit doesn't resolve/],
      ],
      // gemspec name: must name the gemspec there; a matching name reads as before.
      [
        { Gemfile: 'gemspec path: "libs/a", name: "other"\n', "libs/a/a.gemspec": spec("a") },
        [],
        [/the gem "other" points at libs\/a, whose gemspec names "a"/],
      ],
      [{ Gemfile: 'gemspec path: "libs/a", name: "a"\n', "libs/a/a.gemspec": spec("a") }, [], []],
      // Bundler compares the names exactly: one that differs only in case doesn't select it.
      [
        { Gemfile: 'gemspec path: "libs/a", name: "A"\n', "libs/a/a.gemspec": spec("a") },
        [],
        [/the gem "A" points at libs\/a, whose gemspec names "a"/],
      ],
      [
        { Gemfile: 'gem "A", path: "a"\n', "a/a.gemspec": spec("a") },
        [],
        [/the gem "A" points at a, whose gemspec names "a"/],
      ],
      // Bundler's default glob also looks one directory below a path: for a gemspec of the name.
      [
        { Gemfile: 'gem "a", path: "gems/a"\n', "gems/a/a.gemspec": spec("a"), "gems/a/nested/a.gemspec": spec("A") },
        [],
        [/gems\/a: Bundler may take the gem "a" from gems\/a\/nested\/a\.gemspec, below gems\/a/],
      ],
      [
        { Gemfile: "gemspec\n", "a.gemspec": spec("a"), "sub/a.gemspec": spec("a") },
        [],
        [': Bundler may take the gem "a" from sub/a.gemspec, below ., which ci-kit doesn\'t read for it'],
      ],
      [
        { Gemfile: 'gem "a", path: "gems/a"\n', "gems/a/a.gemspec": spec("a"), "gems/a/n/x.gemspec": "spec name\n" },
        [],
        [/Bundler may take the gem "a" from gems\/a\/n\/x\.gemspec/],
      ],
      [
        { Gemfile: 'gem "a", path: "gems/a"\n', "gems/a/a.gemspec": spec("a"), "gems/a/n/x.gemspec": SYMLINK },
        [],
        [/Bundler may take the gem "a" from gems\/a\/n\/x\.gemspec/],
      ],
      // A link in the path may be a directory the glob reads through.
      [
        { Gemfile: 'gem "a", path: "gems/a"\n', "gems/a/a.gemspec": spec("a"), "gems/a/shared": SYMLINK },
        [],
        [/Bundler may take the gem "a" from gems\/a\/shared \(a symbolic link, which ci-kit doesn't follow\)/],
      ],
      // Another gem's gemspec below, or one in a dot directory, isn't a candidate.
      [
        {
          Gemfile: 'gem "a", path: "gems/a"\n',
          "gems/a/a.gemspec": spec("a"),
          "gems/a/vendor/b.gemspec": spec("b"),
          "gems/a/.git/a.gemspec": spec("a"),
          "gems/a/.cache": SYMLINK,
        },
        [],
        [],
      ],
      [{ Gemfile: 'gemspec path: "../x"\n' }, [], [/gemspec path:/]],
      [{ Gemfile: "path dir do\nend\n" }, [], [/a path block/]],
      [{ Gemfile: 'path "../x" do\nend\n' }, [], [/the path "\.\.\/x"/]],
      [{ Gemfile: 'path "engines" do\nend\n' }, [], ["engines: no gemspec where a path block points"]],
      [{ Gemfile: "eval_gemfile file\n" }, [], [/an eval_gemfile ci-kit can't read/]],
      [{ Gemfile: 'eval_gemfile "x.rb"\n' }, [], [/no file where eval_gemfile "x\.rb" points/]],
      [{ Gemfile: 'eval_gemfile "x.rb"\n', "x.rb": "gem name\n" }, [], [/x\.rb: a gem whose name/]],
      [{ Gemfile: 'instance_eval File.read("x")\n' }, [], [/it calls instance_eval/]],
      [{ Gemfile: 'send :gem, "a"\n' }, [], [/it calls send/]],
      [{ Gemfile: 'require_relative "x"\n' }, [], [/no file where require_relative "x" points/]],
      [{ Gemfile: 'require_relative "../x"\n' }, [], [/leaves the repository/]],
      [{ Gemfile: "require name\n" }, [], [/a require ci-kit can't read/]],
      // An explicit relative or absolute require is read from Ruby's working directory.
      ...['"./shared/version"', '"../x"', '"/opt/x"', '"~/x"'].map((target) => [
        { Gemfile: `require ${target}\n` },
        [],
        [`: the require ${target} names a path from Ruby's working directory`],
      ]),
      [{ Gemfile: 'require_relative "x"\n', "x.rb": 'gem "a"\n' }, [], [/x\.rb: it calls gem/]],
      [{ Gemfile: 'require_relative "x"\n', "x.rb": '"abc' }, [], [/x\.rb: not Ruby ci-kit can read/]],
      [{ Gemfile: '$LOAD_PATH.unshift "../other/lib"\n' }, [], [/a load path other than the gem's own lib/]],
      [
        { "a/a.gemspec": spec("a", '  $LOAD_PATH.unshift File.expand_path("../lib", __dir__)\n') },
        ["a"],
        [/a load path other than the gem's own lib/],
      ],
      [
        { "a/a.gemspec": spec("a", '  lib = File.join(__dir__, "..", "b", "lib")\n  $: << lib\n') },
        ["a"],
        [/a load path other than the gem's own lib/],
      ],
      [{ "a/a.gemspec": spec("a", '  $: << File.expand_path("lib", base)\n') }, ["a"], [/a load path other/]],
      [{ "a/a.gemspec": spec("a", "  $: << File.join(dir)\n") }, ["a"], [/a load path other/]],
      [{ "a/a.gemspec": spec("a", "  $: << Dir.pwd\n") }, ["a"], [/a load path other/]],
      // A relative path with no base is Ruby's working directory, which ci-kit can't know.
      [{ "a/a.gemspec": spec("a", '  $: << File.expand_path("lib")\n') }, ["a"], [/a load path other/]],
      [{ "a/a.gemspec": spec("a", '  $: << File.join("lib")\n') }, ["a"], [/a load path other/]],
      [{ "a/a.gemspec": spec("a", '  $: << "lib"\n') }, ["a"], [/a load path other/]],
      [{ "a/a.gemspec": spec("a", '  here = "lib"\n  $: << here\n') }, ["a"], [/a load path other/]],
      // A variable is accepted only when its assignment is the File call and nothing more.
      ...[
        '  here = File.join(__dir__, "lib") + "/../../b/lib"\n  $: << here\n',
        '  here = File.join(__dir__, "lib"), "x"\n  $: << here\n',
        '  here = File.join(__dir__, "lib").sub("a", "b")\n  $: << here\n',
        '  a = File.join(__dir__, "lib")\n  $: << a + a\n',
        "  $: << :lib\n",
      ].map((body) => [{ "a/a.gemspec": spec("a", body) }, ["a"], [/a load path other/]]),
      [{ "a/a.gemspec": spec("a", '  dir = ENV["X"]\n  $: << dir\n') }, ["a"], [/a load path other/]],
      [{ "a/a.gemspec": spec("a", '  dir ||= "lib"\n  $: << dir\n') }, ["a"], [/a load path other/]],
      [{ "a/a.gemspec": spec("a", "  $LOAD_PATH.unshift(dir)\n") }, ["a"], [/a load path other/]],
      [{ Gemfile: "foo /x/\n" }, [], [/not Ruby ci-kit can read: a \/ after a name/]],
      [{ Gemfile: "", "gems.rb": "" }, [], [": Gemfile is in the same directory"]],
      [{ Gemfile: "", ".bundle/config": '---\nBUNDLE_GEMFILE: "other/Gemfile"\n' }, [], [/BUNDLE_GEMFILE/]],
      [{ "a.gemspec": "Gem::Specification.new do |s|\nend\n" }, [], [/no gem name ci-kit can read/]],
      [{ "a.gemspec": "Gem::Specification.new do |s|\n  s.name = NAME\nend\n" }, [], [/the gem's name isn't a string/]],
      [{ "a.gemspec": "Gem::Specification.new(name) do |s|\nend\n" }, [], [/the gem's name isn't a string/]],
      [{ "a.gemspec": spec("a", '  s.name = "b"\n') }, [], [/more than one gem name/]],
      [{ "a.gemspec": spec("-a") }, [], [/isn't one RubyGems takes/]],
      [{ "a.gemspec": spec("a", "  s.add_dependency dep\n") }, [], [/a add_dependency whose name isn't a string/]],
      [
        { "a.gemspec": spec("a", '  s.dependencies << Gem::Dependency.new("b")\n') },
        [],
        [/it calls Dependency|it calls dependencies/],
      ],
      [{ "a.gemspec": "Gem::Specification.load('b.gemspec')\n" }, [], [/it calls load/]],
      [{ "a.gemspec": "x", "b.gemspec": "y" }, [], [": a.gemspec is in the same directory"]],
      [{ "a.gemspec": new Error("boom") }, [], [/unreadable: boom/]],
      [{ "x/README.md": "" }, ["x"], ["x: no gemspec or Gemfile where the config's include points"]],
      [{ Gemfile: 'gem "a", path: "we ird"\n' }, [], [/isn't a directory in the repository ci-kit can read/]],
      [{ Gemfile: SYMLINK }, [], [": a symbolic link, which ci-kit doesn't follow"]],
      [
        { Gemfile: 'gem "a", path: "a"\n', "a/a.gemspec": SYMLINK },
        [],
        ["a: no gemspec where a Gemfile's path points", "a: a symbolic link, which ci-kit doesn't follow"],
      ],
      [
        { Gemfile: 'path "e" do\nend\n', "e/a/a.gemspec": SYMLINK },
        [],
        ["e/a: a symbolic link, which ci-kit doesn't follow"],
      ],
      [{ "x/Gemfile": SYMLINK }, ["x"], ["x: a symbolic link, which ci-kit doesn't follow"]],
    ];
    const listedButGone = {
      ...memoryReader({ "a/x": "" }),
      listFiles: (dir) => (dir === "a" ? ["a.gemspec", "Gemfile"] : []),
    };
    assert.deepEqual(
      scanAdapter("ruby", listedButGone, { include: ["a"] }).unknown.map((item) => `${item.manifest}: ${item.reason}`),
      [
        "a/Gemfile: listed in its directory, but there is no file to read",
        "a/a.gemspec: listed in its directory, but there is no file to read",
      ]
    );
    // A gemspec listed below a path but gone when read is still a candidate Bundler may take.
    const base = memoryReader({
      Gemfile: 'gem "a", path: "gems/a"\n',
      "gems/a/a.gemspec": spec("a"),
      "gems/a/n/keep": "",
    });
    const nestedGone = {
      ...base,
      listFiles: (dir) => (dir === "gems/a/n" ? ["x.gemspec"] : base.listFiles(dir)),
    };
    assert.deepEqual(
      scanAdapter("ruby", nestedGone, {}).unknown.map((item) => item.reason),
      ['Bundler may take the gem "a" from gems/a/n/x.gemspec, below gems/a, which ci-kit doesn\'t read for it']
    );
    assert.deepEqual(
      unknownOf(
        "ruby",
        {
          "a/a.gemspec": spec(
            "a",
            '  lib = File.join __dir__, "lib"\n  own = File.expand_path("lib", File.dirname(__FILE__))\n  $: << lib << own\n  $LOAD_PATH.unshift File.expand_path("lib", __dir__)\n  $: << File.expand_path("../lib", __FILE__)\n  $: << File.join(File.dirname(__FILE__), "lib")\n'
          ),
        },
        ["a"]
      ),
      [],
      "the gem's own lib, however it is spelled"
    );
    for (const [files, include, expected] of cases) {
      const got = unknownOf("ruby", files, include);
      assert.equal(got.length, expected.length, `${JSON.stringify(files)} → ${JSON.stringify(got)}`);
      expected.forEach((want, at) =>
        typeof want === "string" ? assert.equal(got[at], want) : assert.match(got[at], want)
      );
    }
    let depth = {};
    for (let at = 0; at < 12; at++) {
      depth[`g${at}.rb`] = `eval_gemfile "g${at + 1}.rb"\n`;
    }
    assert.match(unknownOf("ruby", { Gemfile: 'eval_gemfile "g0.rb"\n', ...depth })[0], /nests too deep/);
    depth = { Gemfile: 'path "e" do\nend\n', "e/a/a.gemspec": spec("a") };
    const broken = {
      ...memoryReader(depth),
      listDirs: () => {
        throw new Error("boom");
      },
    };
    assert.match(scanAdapter("ruby", broken).unknown[0].reason, /unreadable: boom/);
  });

  it("detects Bundler at the root, and builds conventional commands", () => {
    assert.deepEqual(ADAPTERS.ruby.detect(memoryReader({ ".ruby-version": "3.3" })), {
      detected: false,
      tools: [],
      evidence: [],
    });
    assert.deepEqual(ADAPTERS.ruby.detect(memoryReader({ "gems.rb": "", "a.gemspec": "", "gems.locked": "" })), {
      detected: true,
      tools: ["bundler"],
      evidence: ["gems.rb", "a.gemspec", "gems.locked"],
    });
    assert.deepEqual(ADAPTERS.ruby.detect(memoryReader({ Gemfile: SYMLINK })), {
      detected: true,
      tools: ["bundler"],
      evidence: ["Gemfile"],
    });
    const broken = {
      read: () => null,
      listDirs: () => [],
      listFiles: () => {
        throw new Error("boom");
      },
    };
    assert.deepEqual(ADAPTERS.ruby.detect(broken), { detected: false, tools: [], evidence: [] });
    assert.deepEqual(
      scanAdapter("ruby", broken).unknown.map((item) => `${item.manifest}: ${item.reason}`),
      [".: unreadable: boom"]
    );
    const reader = memoryReader({ "root.gemspec": "", "a/gems.rb": "" });
    assert.deepEqual(
      ADAPTERS.ruby.commands(reader, [
        { dir: "", name: "root", manifest: "root.gemspec" },
        { dir: "a", name: "a", manifest: "a/gems.rb" },
      ]),
      {
        "": { build: "gem build ./root.gemspec", lint: "bundle exec rubocop .", test: "bundle exec rake test" },
        a: {
          lint: "BUNDLE_GEMFILE=a/gems.rb bundle exec rubocop ./a",
          test: "BUNDLE_GEMFILE=a/gems.rb bundle exec rake -C ./a test",
        },
      }
    );
    assert.deepEqual(
      ADAPTERS.ruby.commands(memoryReader({ "b/Gemfile": "" }), [{ dir: "b", name: "b", manifest: "b/it's.gemspec" }]),
      {
        b: {
          build: "(cd ./b && gem build './it'\\''s.gemspec')",
          lint: "BUNDLE_GEMFILE=b/Gemfile bundle exec rubocop ./b",
          test: "BUNDLE_GEMFILE=b/Gemfile bundle exec rake -C ./b test",
        },
      }
    );
    const proto = ADAPTERS.ruby.commands(memoryReader({}), [
      { dir: "-x", name: "x", manifest: "-x/-x.gemspec" },
      { dir: "__proto__", name: "p", manifest: "__proto__/p.gemspec" },
    ]);
    assert.deepEqual(Object.keys(proto), ["-x", "__proto__"], "a directory named __proto__ is an own key");
    assert.equal(Object.getPrototypeOf(proto), Object.prototype);
    assert.deepEqual(proto["-x"], {
      build: "(cd ./-x && gem build ./-x.gemspec)",
      lint: "bundle exec rubocop ./-x",
      test: "bundle exec rake -C ./-x test",
    });
  });
});

describe("compose YAML", () => {
  const value = (text) => {
    const got = readYaml(text);
    assert.equal(got.error, undefined, got.error);
    return JSON.parse(JSON.stringify(got.value));
  };

  it("reads block mappings and sequences, quoted and flow scalars, and comments", () => {
    const text = [
      "--- # the project",
      "name: acme",
      "services:",
      "  api: &api",
      "    build:",
      "      context: '.'",
      '      dockerfile: "services/api/Dockerfile"',
      '    ports: [8080, "9090:90"]',
      "    labels: { team: core }",
      "    depends_on:",
      "      - db # the database",
      "      - name: cache",
      "        optional: true",
      "  db:",
      "    image: postgres:16",
      "    command: ~",
      "",
    ].join("\n");
    assert.deepEqual(value(text), {
      name: "acme",
      services: {
        api: {
          build: { context: ".", dockerfile: "services/api/Dockerfile" },
          ports: ["8080", "9090:90"],
          labels: { team: "core" },
          depends_on: ["db", { name: "cache", optional: "true" }],
        },
        db: { image: "postgres:16", command: null },
      },
    });
    assert.deepEqual(value('a: "tab\\tnew\\nline \\u00e9"\n'), { a: "tab\tnew\nline é" });
    assert.deepEqual(value(""), null);
  });

  it("reads an alias, a tag, a block scalar or a nested flow collection as opaque", () => {
    const got = readYaml("a: *x\nb: !reset null\nc: |\n  text\nd: [[1]]\n<<: *base\n").value;
    for (const key of ["a", "b", "c", "d", "<<"]) {
      assert.ok(isOpaque(got[key]), key);
    }
  });

  it("reads an alias or a tag in a flow collection as opaque, as in a block", () => {
    const got = readYaml('a: {build: base, image: *base, t: !reset x, q: "*lit", n: &n}\nb: [*x, &y z, "!q"]\n').value;
    assert.ok(isOpaque(got.a.image) && isOpaque(got.a.t) && isOpaque(got.b[0]));
    assert.equal(got.a.build, "base");
    assert.equal(got.a.q, "*lit", "a quoted entry stays a string");
    assert.equal(got.a.n, null, "an anchor alone labels nothing");
    assert.deepEqual(got.b.slice(1), ["z", "!q"]);
    assert.match(readYaml("a: {*k: v}\n").error ?? "", /an alias, tag or anchor as a flow mapping key/);
  });

  it("refuses what it can't read", () => {
    const refuses = (text, pattern) => assert.match(readYaml(text).error ?? "", pattern, text);
    refuses("services:\n\tapi: {}\n", /line 2: a tab in indentation/);
    refuses("a: 1\n---\nb: 2\n", /a second document/);
    refuses("---\n---\nservices: {}\n", /line 2: a second document/);
    assert.deepEqual(value("---\nservices: {}\n"), { services: {} }, "one leading --- is read");
    refuses("%YAML 1.2\na: 1\n", /a directive/);
    refuses("? a\n: b\n", /a complex key/);
    refuses("a: 1\na: 2\n", /the key "a" is given twice/);
    refuses("a: 'x\n  y'\n", /a quoted scalar that isn't closed on its line/);
    refuses("a: b\n  c\n", /a value that continues on the next line/);
    refuses('a: "\\q"\n', /a double-quoted escape ci-kit doesn't read/);
    refuses("- - a\n", /a sequence inside a sequence entry/);
    refuses("a:\n  b: 1\n c: 2\n", /indentation that doesn't fit/);
  });
});

describe("docker adapter", () => {
  const compose = (services) => ({ "compose.yaml": `services:\n${services}` });

  it("reads a Dockerfile's images and sources, statically", () => {
    const text = [
      "# syntax=docker/dockerfile:1.7",
      "# escape=`",
      "FROM golang:1.23 AS build",
      "COPY --from=build /a /b",
      "COPY --from=acme/tools:1 /bin/tool /bin/",
      "RUN --mount=type=bind,source=src,target=/s `",
      "    --mount=type=bind,from=acme/cache,target=/c `",
      "    --mount=type=cache,target=/root/.cache make",
      "ADD https://example.com/x.tgz /x/",
      'COPY ["a", "b c", "/d/"]',
      "COPY --chown=1:1 --link <<EOF lib/ /e/",
      "inline",
      "EOF",
      "FROM 0",
      "FROM scratch",
      "",
    ].join("\n");
    assert.deepEqual(readDockerfile(text), {
      images: ["golang:1.23", "acme/tools:1", "acme/cache"],
      sources: ["src", "a", "b c", "lib/"],
    });
    assert.deepEqual(readDockerfile("FROM x\nRUN a \\\n\n  # note\n  --b\n"), { images: ["x"], sources: [] });
  });

  it("refuses a Dockerfile it can't read", () => {
    const refuses = (text, pattern) => assert.match(readDockerfile(text).unknown ?? "", pattern, text);
    refuses("# syntax=acme/frontend:1\nFROM x\n", /a # syntax= frontend other than Docker's own/);
    refuses("# escape=|\nFROM x\n", /an escape directive/);
    refuses("# syntax=docker/dockerfile:1\n# syntax=docker/dockerfile:1\nFROM x\n", /given twice/);
    refuses("FROM x\nRUN <<EOF\necho\n", /a heredoc \(<<EOF\) that isn't closed/);
    refuses("FROM x\nCOPY --frobnicate a b\n", /a COPY flag ci-kit doesn't know/);
    refuses("FROM x\nRUN --wat=1 echo\n", /a RUN flag ci-kit doesn't know/);
    refuses('FROM x\nRUN --mount="type=bind,source=a" echo\n', /a RUN --mount with a quote/);
    refuses('FROM x\nCOPY ["a", 1]\n', /in JSON form that isn't a list of strings/);
    refuses("FROM x\nCOPY a\n", /without a source and a destination/);
    refuses("FROM\n", /a FROM without an image/);
    refuses("FROM x\nONBUILD COPY . /app\n", /an ONBUILD instruction/);
    refuses("FROM x\nRUN a `\n  --b\n", /an instruction ci-kit doesn't know \(--B\)/);
  });

  it("matches image references as Docker names them", () => {
    assert.equal(imageKey("acme/base:1.2"), "acme/base");
    assert.equal(imageKey("docker.io/library/Alpine@sha256:abc"), "alpine");
    assert.equal(imageKey("localhost:5000/acme/base"), "localhost:5000/acme/base");
  });

  it("makes an image with a root context one component per directory it reads", () => {
    const files = {
      ...compose("  api:\n    build: .\n"),
      Dockerfile:
        "FROM x\nCOPY go.mod ./\nCOPY cmd/api/main.go ./cmd/api/\nCOPY lib* ./\nCOPY pkg/*/x ./\nRUN --mount=type=bind,target=/w make\n",
      "go.mod": "",
      "cmd/api/main.go": "",
      "lib/a": "",
      "libs/b": "",
      "pkg/a/x": "",
      ".git/HEAD": "",
    };
    assert.deepEqual(
      scan("docker", files).components.map((item) => item.dir),
      ["cmd", "cmd/api", "lib", "libs", "pkg"],
      "the bind mount reads the whole context: every top-level directory but .git"
    );
    const narrow = { ...files, Dockerfile: "FROM x\nCOPY go.mod ./\nCOPY cmd/api/main.go ./cmd/api/\nCOPY l[i]b ./\n" };
    assert.deepEqual(
      scan("docker", narrow).components.map((item) => item.dir),
      ["cmd", "cmd/api", "lib", "libs", "pkg"],
      "[ matches anything"
    );
    const literal = { ...files, "a.b1/x": "", "axb2/x": "", "a+b/x": "", Dockerfile: "FROM x\nCOPY a.b* a+* ./\n" };
    assert.deepEqual(
      scan("docker", literal).components.map((item) => item.dir),
      ["a+b", "a.b1"],
      "a wildcard's other characters are literal: . and + aren't regular expression syntax"
    );
    const only = { ...files, Dockerfile: "FROM x\nCOPY go.mod cmd/api/main.go ./\n" };
    assert.deepEqual(
      scan("docker", only).components.map((item) => item.dir),
      ["cmd/api"],
      "a file is its directory; a root file, none"
    );
  });

  it("adds the Dockerfile's directory outside the context, and local named contexts", () => {
    const files = {
      ...compose(
        "  web:\n    build:\n      context: web\n      dockerfile: ../docker/web.Dockerfile\n      additional_contexts:\n        - ui=./libs/ui\n        - base=docker-image://alpine:3\n        - remote=https://github.com/acme/x.git\n"
      ),
      "docker/web.Dockerfile": "FROM x\nCOPY --from=ui . /ui\n",
      "web/index.html": "",
      "libs/ui/a.js": "",
    };
    assert.deepEqual(
      scan("docker", files).components.map((item) => `${item.name}@${item.dir}`),
      ["web@docker", "web@libs/ui", "web@web"]
    );
  });

  it("joins an image to the images it is built from, and to a service named as a context", () => {
    const files = {
      ...compose(
        [
          "  base:",
          "    image: ${REGISTRY:-ghcr.io}/acme/base:${TAG:-1}",
          "    build: base",
          "  tools:",
          "    image: acme/tools",
          "    build: tools",
          "  api:",
          "    build:",
          "      context: api",
          "      additional_contexts:",
          "        tools: service:tools",
          "  worker:",
          "    build: worker",
          "",
        ].join("\n")
      ),
      "base/Dockerfile": "FROM alpine\n",
      "tools/Dockerfile": "FROM alpine\n",
      "api/Dockerfile": "FROM ghcr.io/acme/base:2\nCOPY --from=tools /bin/t /bin/\n",
      "worker/Dockerfile": "FROM ghcr.io/acme/base\nRUN --mount=type=bind,from=acme/tools:3,target=/t true\n",
    };
    assert.deepEqual(scan("docker", files).edges, [
      { from: "api", to: "base" },
      { from: "api", to: "tools" },
      { from: "worker", to: "base" },
      { from: "worker", to: "tools" },
    ]);
    const graph = readComponents(memoryReader(files), [{ adapter: "docker", include: [] }]);
    assert.deepEqual(graph.components.find((item) => item.name === "api").deps, ["base", "tools"]);
  });

  it("joins an edge to every component at its directories, when images share one", () => {
    const files = {
      ...compose(
        "  a:\n    build: .\n  b:\n    build: .\n    dockerfile: b.Dockerfile\n  base:\n    image: acme/base\n    build: base\n"
      ),
      Dockerfile: "FROM acme/base\nCOPY src ./\n",
      "b.Dockerfile": "FROM alpine\nCOPY src ./\n",
      "base/Dockerfile": "FROM alpine\n",
      "src/x": "",
    };
    const graph = readComponents(memoryReader(files), [{ adapter: "docker", include: [] }]);
    assert.deepEqual(
      graph.components.map((item) => `${item.name}@${item.dir}:${item.deps}`),
      ["base@base:", "a@src:base", "b@src:base"],
      "a and b both read src; a is built on base, so b is taken along (more, never less)"
    );
  });

  it("names an included Dockerfile's image by its directory, and builds it with docker build", () => {
    const files = {
      "jobs/seed/Dockerfile": "FROM alpine\n",
      "jobs/a b/Dockerfile": "FROM alpine\n",
      Dockerfile: "FROM alpine\nCOPY tools/ /tools/\n",
      "tools/x": "",
    };
    const got = scan("docker", files, ["jobs/*", "."]);
    assert.deepEqual(
      got.components.map((item) => `${item.name}@${item.dir}`),
      ["seed@jobs/seed", ".@tools"]
    );
    assert.deepEqual(got.commands, {
      tools: { build: "docker build -f Dockerfile ." },
      "jobs/seed": { build: "docker build -f jobs/seed/Dockerfile jobs/seed" },
    });
    assert.deepEqual(
      got.unknown.map((item) => `${item.dir}: ${item.reason}`),
      ["jobs/a b: the directory name isn't one ci-kit reads"]
    );
  });

  it("detects a Compose file or a root Dockerfile", () => {
    assert.deepEqual(
      ADAPTERS.docker.detect(memoryReader({ "docker-compose.yml": "services: {}\n", "docker-bake.hcl": "" })),
      {
        detected: true,
        tools: ["docker"],
        evidence: ["docker-compose.yml", "docker-bake.hcl"],
      }
    );
    assert.equal(ADAPTERS.docker.detect(memoryReader({ ".dockerignore": "" })).detected, false);
  });

  it("reports what it can't read as unknown, which plans full", () => {
    const cases = [
      [
        { "compose.yaml": "include:\n  - x.yaml\nservices: {}\n" },
        [],
        [": a top-level include, which ci-kit doesn't follow"],
      ],
      [
        compose("  a:\n    extends: b\n    build: a\n"),
        [],
        [": services.a has extends, which can bring in a build ci-kit doesn't see"],
      ],
      [
        compose("  a:\n    <<: *x\n    build: a\n"),
        [],
        [": services.a has <<, which can bring in a build ci-kit doesn't see"],
      ],
      [
        compose("  a:\n    build:\n      context: a\n      dockerfile_inline: FROM x\n"),
        [],
        [": services.a.build has dockerfile_inline"],
      ],
      [compose("  a:\n    build: ${DIR}\n"), [], [": services.a.build.context has a variable"]],
      [
        compose("  a:\n    build: ../a\n"),
        [],
        [": services.a.build.context is outside the repository or not a relative path"],
      ],
      [compose("  a:\n    build: *b\n"), [], [": services.a.build is an alias"]],
      [compose('  "a b":\n    build: a\n'), [], [': the service name "a b" isn\'t one ci-kit reads']],
      [
        compose("  a:\n    build:\n      context: a\n      dockerfile: ../../D\n"),
        [],
        [": services.a.build.dockerfile is outside the repository or not a relative path"],
      ],
      [
        {
          ...compose("  a:\n    build:\n      context: a\n      additional_contexts:\n        - x\n"),
          "a/Dockerfile": "FROM x\n",
        },
        [],
        [": services.a.build.additional_contexts has an entry ci-kit can't read"],
      ],
      [{ "compose.yaml": "services:\n\ta: {}\n" }, [], [": not YAML ci-kit can read (line 2: a tab in indentation)"]],
      [{ ...compose("  a:\n    build: a\n"), "a/x": "" }, [], ["a: no Dockerfile where the build points"]],
      [
        { ...compose("  a:\n    build: a\n"), "a/Dockerfile": SYMLINK },
        [],
        ["a: unreadable: a/Dockerfile is or passes through a symbolic link"],
      ],
      [
        { ...compose("  a:\n    build: .\n"), Dockerfile: "FROM x\nCOPY ../etc /etc\n" },
        [],
        [': a source outside the context ("../etc")'],
      ],
      [
        { ...compose("  a:\n    build: .\n"), Dockerfile: "FROM x\nCOPY $SRC /src\n" },
        [],
        [': a source with a variable ("$SRC") from a context at the root'],
      ],
      [{ "a/x": "" }, ["a"], ["a: no Dockerfile in a directory the config's include names"]],
      [
        {
          ...compose("  a:\n    build: .\n"),
          Dockerfile: "FROM x\nCOPY src/link/x ./\n",
          "src/link": SYMLINK,
          "src/y": "",
        },
        [],
        [": a source through a symbolic link (src/link) from a context at the root"],
      ],
      [
        {
          ...compose("  a:\n    build:\n      context: a\n      additional_contexts:\n        ui: ./ui\n"),
          "a/Dockerfile": "FROM x\n",
          ui: SYMLINK,
        },
        [],
        ["a: ui is a symbolic link, which ci-kit doesn't follow"],
      ],
      [
        {
          ...compose("  a:\n    build: a\n  b:\n    build: b\n    image: acme/b\n"),
          "a/Dockerfile": "ARG B\nFROM $B\n",
          "b/Dockerfile": "FROM x\n",
        },
        [],
        ['a: an image with a variable ("$B"), which may be one another service builds'],
      ],
    ];
    for (const [files, include, expected] of cases) {
      assert.deepEqual(unknownOf("docker", files, include), expected, JSON.stringify(files));
    }
    // A variable image with no service naming its image can't be one this repository builds.
    assert.deepEqual(
      unknownOf("docker", { ...compose("  a:\n    build: a\n"), "a/Dockerfile": "ARG B\nFROM $B\n" }),
      []
    );
    // A remote build has no context here.
    assert.deepEqual(scan("docker", compose("  a:\n    build: https://github.com/acme/a.git#main\n")), {
      adapter: "docker",
      version: ADAPTER_VERSION,
      components: [],
      edges: [],
      commands: {},
      unknown: [],
    });
  });
});

describe("docker adapter review fixes", () => {
  const compose = (services) => ({ "compose.yaml": `services:\n${services}` });

  it("makes the root files an image reads its inputs, which select its job without placing them", () => {
    const files = {
      ...compose("  api:\n    build: .\n  base:\n    build: base\n"),
      Dockerfile: "FROM node:22\nCOPY package.json ./\nCOPY src ./src\n",
      "base/Dockerfile": "FROM x\nCOPY *.json lock* ./\n",
      "package.json": "{}",
      "tsconfig.json": "{}",
      "src/a.js": "",
      "base/x": "",
    };
    const got = scan("docker", files);
    assert.deepEqual(
      (got.inputs ?? []).map((item) => `${item.dir}:${item.path}`),
      [
        "base:compose.yaml",
        "src:.dockerignore",
        "src:Dockerfile",
        "src:Dockerfile.dockerignore",
        "src:compose.yaml",
        "src:package.json",
      ],
      "a context below the root owns its files: base's wildcard reads base/, not the root"
    );
    const onlyRoot = { ...files, Dockerfile: "FROM node:22\nCOPY *.json ./\n" };
    const api = scan("docker", onlyRoot);
    assert.deepEqual(
      api.components.map((item) => `${item.name}@${item.dir}`),
      ["api@", "base@base"],
      "an image that reads only root files is a component at the root, which owns no file"
    );
    assert.deepEqual(
      api.inputs.filter((item) => item.dir === "").map((item) => item.path),
      [".dockerignore", "Dockerfile", "Dockerfile.dockerignore", "compose.yaml", "package.json", "tsconfig.json"]
    );
    const config = normalizeConfig({
      version: 1,
      components: ["docker"],
      jobs: { image: { workspaces: ["api"] }, node: { paths: ["package.json"] } },
    });
    for (const tree of [files, onlyRoot]) {
      const graph = readComponents(memoryReader(tree), config.components);
      const plan = planJobs(config, {
        event: "pull_request",
        changedFiles: ["package.json"],
        workspaces: graph.components,
      });
      assert.equal(plan.mode, "impact");
      assert.deepEqual(plan.jobs, { image: true, node: true }, "the image job runs for a root file its build copies");
    }
    const graph = readComponents(memoryReader(files), config.components);
    const unmapped = planJobs(config, {
      event: "pull_request",
      changedFiles: ["tsconfig.json"],
      workspaces: graph.components,
    });
    assert.equal(unmapped.mode, "full", "a root file no build reads and no job maps still plans full");
    const merged = mergeComponentGraphs(graph, readComponents(memoryReader(onlyRoot), config.components));
    assert.ok(
      merged.components.find((item) => item.name === "api" && item.dir === "").inputs.includes("tsconfig.json")
    );
  });

  it("matches a variable image name across Docker Hub's spellings", () => {
    const files = {
      ...compose(
        "  base:\n    image: docker.io/acme/base:${TAG:-1}\n    build: base\n  lib:\n    image: ${REG:-docker.io}/library/lib\n    build: lib\n  api:\n    build: api\n  other:\n    build: other\n"
      ),
      "base/Dockerfile": "FROM alpine\n",
      "lib/Dockerfile": "FROM alpine\n",
      "api/Dockerfile": "FROM acme/base:1\nCOPY --from=lib /x /x\n",
      "other/Dockerfile": "FROM ghcr.io/acme/base:1\n",
    };
    assert.deepEqual(scan("docker", files).edges, [
      { from: "api", to: "base" },
      { from: "api", to: "lib" },
    ]);
    const prefixed = {
      ...compose("  app:\n    image: ${PREFIX:-index}.docker.io/library/app\n    build: app\n  api:\n    build: api\n"),
      "app/Dockerfile": "FROM alpine\n",
      "api/Dockerfile": "FROM app\n",
    };
    assert.deepEqual(scan("docker", prefixed).edges, [{ from: "api", to: "app" }], "a variable Hub host");
  });

  it("reads the image a cache mount is taken from, and nothing from a cache mount without one", () => {
    assert.deepEqual(
      readDockerfile("FROM x\nRUN --mount=type=cache,from=acme/base:1,target=/c --mount=type=cache,target=/d make\n"),
      { images: ["x", "acme/base:1"], sources: [] }
    );
    const files = {
      ...compose("  base:\n    image: acme/base:1\n    build: base\n  api:\n    build: api\n"),
      "base/Dockerfile": "FROM alpine\n",
      "api/Dockerfile": "FROM alpine\nRUN --mount=type=cache,from=acme/base:1,target=/c make\n",
    };
    assert.deepEqual(scan("docker", files).edges, [{ from: "api", to: "base" }]);
  });

  it("reads a project's first Compose file with its override file", () => {
    const files = {
      ...compose("  api:\n    build:\n      context: api\n  db:\n    image: postgres\n"),
      "compose.override.yaml":
        "services:\n  api:\n    build:\n      additional_contexts:\n        ui: ./libs/ui\n  db:\n    build: db\n",
      "api/Dockerfile": "FROM x\n",
      "db/Dockerfile": "FROM x\n",
      "libs/ui/a.js": "",
    };
    const got = scan("docker", files);
    assert.deepEqual(
      got.components.map((item) => `${item.name}@${item.dir}:${item.manifest}`),
      ["api@api:compose.yaml", "db@db:compose.yaml", "api@libs/ui:compose.yaml"],
      "the override keeps api's context and adds a named context; the root Dockerfile isn't read"
    );
    assert.equal(got.commands.api.build, "docker compose -f compose.yaml -f compose.override.yaml build api");
    assert.deepEqual(got.unknown, []);
    assert.ok(got.inputs.some((item) => item.dir === "api" && item.path === "compose.override.yaml"));
    const alone = { "compose.override.yaml": "services:\n  db:\n    build: db\n", "db/Dockerfile": "FROM x\n" };
    assert.deepEqual(
      scan("docker", alone).components.map((item) => `${item.name}@${item.dir}`),
      ["db@db"],
      "an override file with no first file is read on its own"
    );
    assert.deepEqual(unknownOf("docker", { ...files, "docker-compose.override.yml": "services: {}\n" }), [
      ": two Compose override files (compose.override.yaml, docker-compose.override.yml), of which Compose reads one",
    ]);
  });

  it("refuses an opaque service and a service: context with a variable", () => {
    assert.deepEqual(unknownOf("docker", compose("  api: *api\n")), [": services.api is an alias"]);
    assert.deepEqual(unknownOf("docker", compose("  api: !reset {}\n")), [": services.api is a tag"]);
    assert.deepEqual(
      unknownOf("docker", {
        ...compose(
          "  api:\n    build:\n      context: api\n      additional_contexts:\n        base: service:${BASE:-base}\n"
        ),
        "api/Dockerfile": "FROM x\n",
      }),
      [": services.api.build.additional_contexts.base names a service with a variable"]
    );
  });

  it("reports a directory it can't list as unknown, instead of stopping", () => {
    const files = {
      ...compose("  api:\n    build:\n      context: api\n      additional_contexts:\n        a: ./locked/assets\n"),
      "api/Dockerfile": "FROM x\n",
      "locked/assets/a": "",
    };
    const inner = memoryReader(files);
    const locked = {
      ...inner,
      listLinks: (dir) => {
        if (dir === "locked") {
          throw new Error("EACCES: permission denied, scandir 'locked'");
        }
        return inner.listLinks(dir);
      },
    };
    const got = scanAdapter("docker", locked);
    assert.deepEqual(
      got.unknown.map((item) => `${item.dir}: ${item.reason}`),
      [": unreadable: EACCES: permission denied, scandir 'locked'"]
    );
    const tf = { ...memoryReader({ "main.tf": "" }), listFiles: () => assert.fail("listing fails") };
    assert.match(scanAdapter("terraform", tf).unknown[0].reason, /^unreadable: /);
  });

  it("builds a directory that starts with - or is named __proto__ as an operand of its own", () => {
    const got = scan("docker", { "-x/Dockerfile": "FROM x\n", "__proto__/Dockerfile": "FROM x\n" }, [
      "-x",
      "__proto__",
    ]);
    assert.ok(Object.hasOwn(got.commands, "__proto__"));
    assert.deepEqual(JSON.parse(JSON.stringify(got.commands)), {
      "-x": { build: "docker build -f -x/Dockerfile ./-x" },
      ["__proto__"]: { build: "docker build -f __proto__/Dockerfile __proto__" },
    });
  });

  it("reads a nested interpolation default as one variable", () => {
    const files = {
      ...compose("  base:\n    image: acme/base:${TAG:-${DEFAULT_TAG:-1}}\n    build: base\n  api:\n    build: api\n"),
      "base/Dockerfile": "FROM alpine\n",
      "api/Dockerfile": "FROM acme/base:1\n",
    };
    assert.deepEqual(scan("docker", files).edges, [{ from: "api", to: "base" }]);
  });

  it("keeps the earlier image when a flow-style override sets it to null", () => {
    assert.deepEqual(JSON.parse(JSON.stringify(readYaml("a: {image: null, b: ~, c: 'null', d: Null}\n").value)), {
      a: { image: null, b: null, c: "null", d: null },
    });
    const files = {
      "compose.yaml": "services:\n  base:\n    image: acme/base:1\n    build: base\n  api:\n    build: api\n",
      "compose.override.yaml": "services:\n  base: {image: null}\n",
      "base/Dockerfile": "FROM alpine\n",
      "api/Dockerfile": "FROM acme/base:1\n",
    };
    assert.deepEqual(scan("docker", files).edges, [{ from: "api", to: "base" }]);
  });
});

describe("terraform adapter", () => {
  const module = (name, source) => `module "${name}" {\n  source = "${source}"\n}\n`;

  it("tokenizes HCL strings, template sequences and heredocs without evaluating them", () => {
    const got = tokenizeHcl('a = "x${b}y" # note\nb = <<-EOT\n  ${c("d")}\n  EOT\nc = "$${literal}"\n');
    assert.deepEqual(
      got.tokens.filter((token) => token.type === "string" || token.type === "heredoc").map((token) => token.parts),
      [
        [{ text: "x" }, { expr: "b" }, { text: "y" }],
        [{ text: "  " }, { expr: 'c("d")' }, { text: "\n" }],
        [{ text: "${literal}" }],
      ]
    );
    assert.deepEqual(
      got.strings.map((item) => item.token.parts),
      [
        [{ text: "x" }, { expr: "b" }, { text: "y" }],
        [{ text: "d" }],
        [{ text: "  " }, { expr: 'c("d")' }, { text: "\n" }],
        [{ text: "${literal}" }],
      ],
      "a string inside a template sequence is read too"
    );
    assert.deepEqual(tokenizeHcl('a = "\\u00e9\\n"\n').tokens[2].parts, [{ text: "é\n" }]);
  });

  it("refuses HCL it can't read", () => {
    const refuses = (text, pattern) => assert.match(tokenizeHcl(text).error ?? "", pattern, text);
    refuses('a = "x\n', /line 1: a string that isn't closed on its line/);
    refuses('a = "x', /a string that isn't closed/);
    refuses("a = <<EOT\nx\n", /a heredoc \(<<EOT\) that isn't closed/);
    refuses("/* x\n", /a comment that isn't closed/);
    refuses("a = [1 }\n", /a } that closes nothing/);
    refuses("a = [1\n", /a bracket that isn't closed/);
    refuses('a = "${b"\n', /a string that isn't closed on its line|a template sequence that isn't closed/);
    refuses('a = "\\q"\n', /a string escape ci-kit doesn't read/);
    refuses('a = "\\uD800"\n', /a string escape that isn't a character/);
  });

  it("follows local module sources, on one line or with an identifier label, and skips remote ones", () => {
    const files = {
      "main.tf": `module "a" { source = "./modules/a" }\nmodule b {\n  source = "./modules/b"\n}\n${module("vpc", "terraform-aws-modules/vpc/aws")}${module("git", "git::https://example.com/x.git")}`,
      "modules/a/main.tf": module("c", "../c"),
      "modules/b/b.tofu": "",
      "modules/c/main.tf": "",
      "modules/unused/main.tf": "",
    };
    const got = scan("terraform", files);
    assert.deepEqual(
      got.components.map((item) => `${item.name}@${item.manifest}`),
      [".@main.tf", "modules/a@modules/a/main.tf", "modules/b@modules/b/b.tofu", "modules/c@modules/c/main.tf"]
    );
    assert.deepEqual(got.edges, [
      { from: "", to: "modules/a" },
      { from: "", to: "modules/b" },
      { from: "modules/a", to: "modules/c" },
    ]);
    assert.deepEqual(got.unknown, []);
    assert.equal(
      got.commands["modules/b"].validate,
      "tofu -chdir=modules/b init -backend=false -input=false && tofu -chdir=modules/b validate"
    );
    assert.equal(got.commands[""].lint, "terraform fmt -check .");
  });

  it("joins a module to the module whose files it reads", () => {
    const files = {
      "main.tf": `${module("app", "./app")}locals {\n  cfg = file("cfg/app.json")\n}\n`,
      "app/main.tf":
        'locals {\n  tpl = templatefile("${path.module}/../templates/a.tpl", {})\n  own = file("${path.module}/own.txt")\n  all = fileset(path.module, "**")\n}\n',
      "templates/main.tf": "",
      "templates/a.tpl": "",
      "cfg/main.tf": "",
      "cfg/app.json": "",
      "app/own.txt": "",
      "app/nested/main.tf": "",
    };
    const got = scan("terraform", files, ["templates", "cfg", "app/nested"]);
    assert.deepEqual(got.edges, [
      { from: "", to: "app" },
      { from: "", to: "cfg" },
      { from: "app", to: "app/nested" },
      { from: "app", to: "templates" },
    ]);
    assert.deepEqual(got.unknown, []);
  });

  it("reads a working-directory path from the module and from every module that calls it", () => {
    const files = {
      "main.tf": module("a", "./a"),
      "a/main.tf": 'locals {\n  x = file("cfg/x.json")\n  y = "${path.cwd}/cfg/y.json"\n}\n',
      "a/cfg/x.json": "",
      "cfg/x.json": "",
    };
    assert.deepEqual(unknownOf("terraform", files), [
      'cfg: line 2: reads "./cfg/x.json" outside every module',
      'cfg: line 3: reads "./cfg/y.json" outside every module',
    ]);
  });

  it("reports what it can't read as unknown, which plans full", () => {
    const one = (body) => ({ "main.tf": body });
    const cases = [
      [one('module "a" {\n  version = "1"\n}\n'), [], [': line 1: module "a" has no source']],
      [one(module("a", "./${var.x}")), [], [': line 2: module "a" has a source that isn\'t a string literal']],
      [one('module "a" {\n  source = "./a"\n  source = "./b"\n}\n'), [], [': line 3: module "a" has two sources']],
      [
        one('module "${var.n}" {\n  source = "./a"\n}\n'),
        [],
        [": line 1: a module block whose name isn't a string literal"],
      ],
      [one(module("a", ".\\\\a")), [], [': module "a": the module source ".\\\\a" uses \\']],
      [one(module("a", "../a")), [], [': module "a": the module source "../a" is outside the repository']],
      [one(module("a", "./a b")), [], [': module "a": the module source "./a b" isn\'t a directory ci-kit reads']],
      [one(module("a", "./a")), [], ["a: no .tf or .tofu file where a module source or the config's include points"]],
      [{ "a/x": "" }, ["a"], ["a: no .tf or .tofu file where a module source or the config's include points"]],
      [{ "main.tf": "", "override.tf.json": "{}" }, [], [": a JSON configuration file, which ci-kit doesn't read"]],
      [{ "main.tf": "", "x.tf": SYMLINK }, [], [": a module file that is a symbolic link"]],
      [one(module("a", "./a")), [], ["a: no .tf or .tofu file where a module source or the config's include points"]],
      [{ ...one(module("a", "./a")), a: SYMLINK }, [], ["a: a is a symbolic link, which ci-kit doesn't follow"]],
      [
        { "b/main.tf": 'locals { x = file("${path.module}/link/x") }\n', "b/link": SYMLINK },
        ["b"],
        [": line 1: reads through a symbolic link (b/link)"],
      ],
      [one('locals { a = "x }\n'), [], [": not HCL ci-kit can read (line 1: a string that isn't closed on its line)"]],
      [one("locals { a = file(var.p) }\n"), [], [": line 1: a file path that isn't a string ci-kit reads"]],
      [
        one('locals { a = templatefile("${var.p}/x", {}) }\n'),
        [],
        [": line 1: a templatefile path that isn't a string ci-kit reads"],
      ],
      [one("locals { a = path.root }\n"), [], [": line 1: path.root outside a string ci-kit reads"]],
      [one('locals { a = "${path.cwd}\\\\x" }\n'), [], [": line 1: a path with \\"]],
      [
        { "a/main.tf": 'locals { a = file("${path.module}/../scripts/x.sh") }\n', "scripts/x.sh": "" },
        ["a"],
        ['scripts: line 1: reads "./../scripts/x.sh" outside every module'],
      ],
    ];
    for (const [files, include, expected] of cases) {
      assert.deepEqual(unknownOf("terraform", files, include), expected, JSON.stringify(files));
    }
    // A root file, an absolute path and a path outside the repository are no unknown.
    assert.deepEqual(
      unknownOf(
        "terraform",
        one('locals {\n  a = "${path.root}/x"\n  b = file("/etc/hosts")\n  c = file("${path.module}/../../x")\n}\n')
      ),
      []
    );
    // The root module's whole directory is the repository's, which no module owns.
    assert.deepEqual(unknownOf("terraform", one('locals {\n  all = fileset(path.module, "**")\n}\n')), [
      ': line 2: reads "." outside every module',
    ]);
  });

  it("detects Terraform and OpenTofu files at the root, with the lock file as evidence", () => {
    assert.deepEqual(
      ADAPTERS.terraform.detect(memoryReader({ "main.tf": "", "edge.tofu": "", ".terraform.lock.hcl": "" })),
      {
        detected: true,
        tools: ["terraform", "tofu"],
        evidence: ["edge.tofu", "main.tf", ".terraform.lock.hcl"],
      }
    );
    assert.equal(ADAPTERS.terraform.detect(memoryReader({ ".terraform.lock.hcl": "" })).detected, false);
  });
});

describe("terraform adapter review fixes", () => {
  const module = (name, source) => `module "${name}" {\n  source = "${source}"\n}\n`;

  it("refuses an absolute local module source", () => {
    for (const source of ["/workspace/modules/shared", "C:\\\\modules\\\\x", "\\\\\\\\server\\\\x"]) {
      assert.deepEqual(
        unknownOf("terraform", { "main.tf": module("a", source) }).map((line) =>
          line.replace(/source ".*" is/, "source S is")
        ),
        [': module "a": the module source S is an absolute path'],
        source
      );
    }
    assert.deepEqual(unknownOf("terraform", { "main.tf": module("vpc", "terraform-aws-modules/vpc/aws") }), []);
  });

  it("refuses a fileset pattern that may leave its base", () => {
    const one = (body) => ({ "app/main.tf": body, "shared/main.tf": "" });
    const cases = [
      ['locals { a = fileset(path.module, "generated/../../shared/*.json") }\n', /leaves its base/],
      ['locals { a = fileset("${path.module}/x", "/etc/*") }\n', /leaves its base/],
      ["locals { a = fileset(path.module, var.pattern) }\n", /isn't a string literal/],
      ['locals { a = fileset(path.module, "${var.dir}/*.json") }\n', /isn't a string literal/],
      [
        'locals { a = fileset(path.module, "x" == "x" ? "generated/../../shared/*.json" : "*.json") }\n',
        /isn't a string literal/,
      ],
    ];
    for (const [body, pattern] of cases) {
      const got = unknownOf("terraform", one(body), ["app", "shared"]);
      assert.equal(got.length, 1, body);
      assert.match(got[0], new RegExp(`^: line 1: a fileset pattern .*${pattern.source}`), body);
    }
    assert.deepEqual(unknownOf("terraform", one('locals { a = fileset(path.module, "conf/*.json") }\n'), ["app"]), []);
  });

  it("refuses a path whose template sequence follows its literal start", () => {
    for (const body of [
      'locals { a = file("${path.module}/${var.relative_path}") }\n',
      'locals { a = templatefile("${path.module}/templates/${var.name}.tpl", {}) }\n',
    ]) {
      assert.deepEqual(
        unknownOf("terraform", { "app/main.tf": body }, ["app"]).map((line) => line.replace(/".*"/, "S")),
        [": line 1: a path whose template sequence may lead outside S"],
        body
      );
    }
  });

  it("reads path.cwd from the directory Terraform started in too, and path.root from the root module", () => {
    const files = {
      "stacks/app/main.tf":
        'locals {\n  a = file("${path.cwd}/shared/config.json")\n  b = file("${path.root}/own/x")\n}\n',
      "shared/main.tf": "",
      "shared/config.json": "",
    };
    const got = scan("terraform", files, ["stacks/app", "shared"]);
    assert.deepEqual(got.edges, [{ from: "stacks/app", to: "shared" }], "-chdir=stacks/app from the root");
    assert.deepEqual(got.unknown, []);
  });

  it("makes a root file a module reads its input, which selects its job", () => {
    const files = {
      "app/main.tf": 'locals { s = file("${path.module}/../settings.json") }\n',
      "settings.json": "{}",
    };
    const got = scan("terraform", files, ["app"]);
    assert.deepEqual(got.inputs, [{ dir: "app", path: "settings.json" }]);
    assert.deepEqual(got.unknown, []);
    const config = normalizeConfig({
      version: 1,
      components: [{ adapter: "terraform", include: ["app"] }],
      jobs: { app: { workspaces: ["app"] }, settings: { paths: ["settings.json"] } },
    });
    const graph = readComponents(memoryReader(files), config.components);
    assert.deepEqual(graph.components, [
      { ecosystem: "terraform", name: "app", dir: "app", deps: [], inputs: ["settings.json"] },
    ]);
    const plan = planJobs(config, {
      event: "pull_request",
      changedFiles: ["settings.json"],
      workspaces: graph.components,
    });
    assert.equal(plan.mode, "impact");
    assert.deepEqual(plan.jobs, { app: true, settings: true });
  });

  it("joins a module to a nested module whose directory it reads exactly", () => {
    const files = {
      "app/main.tf": 'locals { c = fileset("${path.module}/child", "*.json") }\n',
      "app/child/main.tf": "",
    };
    assert.deepEqual(scan("terraform", files, ["app", "app/child"]).edges, [{ from: "app", to: "app/child" }]);
  });

  it("runs a module that starts with - or is named __proto__ as an operand of its own", () => {
    const got = scan("terraform", { "-recursive/main.tf": "", "__proto__/main.tf": "" }, ["-recursive", "__proto__"]);
    assert.ok(Object.hasOwn(got.commands, "__proto__"));
    assert.equal(got.commands["-recursive"].lint, "terraform fmt -check ./-recursive");
    assert.equal(
      got.commands["-recursive"].test,
      "terraform -chdir=./-recursive init -backend=false -input=false && terraform -chdir=./-recursive test"
    );
    assert.equal(got.commands.__proto__.lint, "terraform fmt -check __proto__");
  });

  it("refuses a file function whose string literal is only part of its argument", () => {
    const files = {
      "app/main.tf": 'locals { a = file("prod" == var.env ? "shared/prod.json" : "shared/dev.json") }\n',
      "app/shared/main.tf": "",
    };
    assert.deepEqual(unknownOf("terraform", files, ["app", "app/shared"]), [
      ": line 1: a file path that isn't a string ci-kit reads",
    ]);
    for (const body of ['locals { a = file("shared/prod.json") }\n', 'locals { a = templatefile("t.tpl", {}) }\n']) {
      assert.deepEqual(unknownOf("terraform", { ...files, "app/main.tf": body }, ["app", "app/shared"]), [], body);
    }
  });

  it("makes the root module's own files its inputs, which select its job when a job path places them", () => {
    const files = { "main.tf": 'module "app" {\n  source = "./app"\n}\n', "versions.tf": "", "app/main.tf": "" };
    const got = scan("terraform", files);
    assert.deepEqual(got.inputs, [
      { dir: "", path: "main.tf" },
      { dir: "", path: "versions.tf" },
    ]);
    const config = normalizeConfig({
      version: 1,
      components: ["terraform"],
      jobs: { root: { workspaces: ["."] }, lint: { paths: ["*.tf"] } },
    });
    const graph = readComponents(memoryReader(files), config.components);
    const plan = planJobs(config, { event: "pull_request", changedFiles: ["main.tf"], workspaces: graph.components });
    assert.equal(plan.mode, "impact");
    assert.deepEqual(plan.jobs, { root: true, lint: true });
    const unmapped = normalizeConfig({ version: 1, components: ["terraform"], jobs: { root: { workspaces: ["."] } } });
    assert.equal(
      planJobs(unmapped, { event: "pull_request", changedFiles: ["main.tf"], workspaces: graph.components }).mode,
      "full",
      "an input selects its component without placing the file"
    );
  });
});

describe("component graphs in the plan", () => {
  const config = normalizeConfig({
    version: 1,
    components: ["python"],
    jobs: { api: { workspaces: ["api"] }, lib: { workspaces: ["lib"] }, rest: { workspaces: ["*"] } },
  });
  const files = {
    "pyproject.toml": '[tool.uv.workspace]\nmembers = ["*"]\n',
    "api/pyproject.toml": '[project]\nname = "api"\ndependencies = ["lib"]\n',
    "lib/pyproject.toml": '[project]\nname = "lib"\n',
  };
  const graph = (tree) => readComponents(memoryReader(tree), config.components);

  it("turns adapter edges into the planner's dependency names", () => {
    assert.deepEqual(graph(files).components, [
      { ecosystem: "python", name: "api", dir: "api", deps: ["lib"] },
      { ecosystem: "python", name: "lib", dir: "lib", deps: [] },
    ]);
  });

  it("a component only the pull request declares owns files but doesn't place them", () => {
    const head = graph({ ...files, "new/pyproject.toml": '[project]\nname = "new"\ndependencies = ["lib"]\n' });
    const merged = mergeComponentGraphs(graph(files), head);
    const fresh = merged.components.find((item) => item.name === "new");
    assert.equal(fresh.placesFiles, false);
    assert.deepEqual(ownersOf(merged.components, "new/x.py"), [fresh]);
    const plan = planJobs(config, {
      event: "pull_request",
      changedFiles: ["new/x.py"],
      workspaces: merged.components,
      unknown: merged.unknown,
    });
    assert.equal(plan.mode, "full");
    assert.match(plan.reason, /outside any mapped path: new\/x\.py/);
    const selection = selectJobs(config, ["lib/x.py"], merged.components);
    assert.deepEqual(selection.jobs, { api: true, lib: true, rest: true }, "new depends on lib in the head graph");
  });

  it("a root component owns no file, and ecosystems don't take files from each other", () => {
    const workspaces = [
      { ecosystem: "python", name: "root", dir: "", deps: [] },
      { ecosystem: "python", name: "svc", dir: "svc", deps: [] },
      { ecosystem: "node", name: "web", dir: "svc/web", deps: [] },
    ];
    assert.deepEqual(ownersOf(workspaces, "top.py"), []);
    assert.deepEqual(
      ownersOf(workspaces, "svc/web/a.ts").map((item) => item.name),
      ["svc", "web"]
    );
  });

  it("plans full for a change that reaches an unknown component, and only then", () => {
    const broken = graph({ ...files, "lib/pyproject.toml": "[[[" });
    assert.deepEqual(broken.unknown, [
      { ecosystem: "python", dir: "lib", manifest: "lib/pyproject.toml", reason: "not TOML ci-kit can read" },
    ]);
    const input = (changedFiles) => ({ event: "pull_request", changedFiles, ...broken, workspaces: broken.components });
    const inLib = planJobs(config, input(["lib/x.py"]));
    assert.equal(inLib.mode, "full");
    assert.equal(inLib.reason, "components ci-kit can't read: lib/pyproject.toml (not TOML ci-kit can read)");
    assert.equal(planJobs(config, input(["api/x.py"])).mode, "full", "api's dependencies aren't all known");
    const remerge = planJobs(config, {
      ...input(["lib/x.py"]),
      remerge: { previous: "a".repeat(40), edited: ["lib/x.py"] },
    });
    assert.equal(remerge.mode, "full", "a remerge input, ignored since 1.3.2, can't skip a change it can't place");
    const elsewhere = normalizeConfig({ ...config, components: ["python"], noImpact: ["docs/**"] });
    assert.equal(planJobs(elsewhere, input(["docs/a.txt"])).mode, "impact");
    const odd = selectJobs(
      config,
      ["lib/x"],
      [],
      [{ ecosystem: "go", dir: "lib", manifest: "lib/\ngo.mod", reason: "r" }]
    );
    assert.equal(odd.unknown.length, 1);
    assert.match(
      planJobs(config, { event: "pull_request", changedFiles: ["lib/x"], unknown: odd.unknown }).reason,
      /lib\/\?go\.mod/
    );
  });
});

describe("the components config key", () => {
  const base = { version: 1, jobs: { a: { paths: ["a/**"] } } };
  const components = (value) => normalizeConfig({ ...base, components: value }).components;

  it("defaults to none, so a config without it reads as before", () => {
    assert.deepEqual(normalizeConfig(base).components, []);
  });

  it("takes adapter ids or { adapter, include }", () => {
    assert.deepEqual(components(["go", { adapter: "python", include: ["tools/*", "libs/**", "one"] }]), [
      { adapter: "go", include: [] },
      { adapter: "python", include: ["tools/*", "libs/**", "one"] },
    ]);
  });

  it("refuses anything else", () => {
    const refuses = (value, message) => assert.throws(() => components(value), message);
    refuses(
      "go",
      /components must be a list of adapters \(docker, dotnet, go, jvm, node, python, ruby, rust, terraform\)/
    );
    refuses(
      ["haskell"],
      /components\[0\] isn't an adapter: use docker, dotnet, go, jvm, node, python, ruby, rust, terraform/
    );
    refuses([["go"]], /components\[0\] must be an adapter id/);
    refuses([{ adapter: "go", paths: [] }], /components\[0\] has unknown key "paths"/);
    refuses(["go", { adapter: "go" }], /the go adapter is listed twice/);
    refuses([{ adapter: "go", include: "x" }], /components\[0\]\.include must be a list of non-empty strings/);
    refuses([{ adapter: "go", include: ["a/**/b"] }], /can't read: use <dir>, <dir>\/\* or <dir>\/\*\*/);
    refuses([{ adapter: "go", include: ["../x"] }], /can't read/);
  });
});

describe("readToml", () => {
  it("keeps discovery's reading unless inline tables are asked for", () => {
    const text = '[a]\nb = { c = "d", e = [ "f" ], g = { h = true } }\nn = 1_000\nx = 1.5\n';
    assert.deepEqual([...readToml(text).unsupported].sort(), ["a.b", "a.n", "a.x"]);
    const rich = readToml(text, { inlineTables: true });
    assert.deepEqual(Object.fromEntries(rich.values), {
      "a.b.c": "d",
      "a.b.e": ["f"],
      "a.b.g.h": true,
      "a.n": 1000,
      "a.x": 1.5,
    });
    assert.equal(rich.malformed, false);
    for (const bad of ['a = { b = "c"', "a = { = 1 }", 'a = { b = "c }', "a = 2024-01-01"]) {
      assert.deepEqual([...readToml(bad, { inlineTables: true }).unsupported], ["a"], bad);
    }
    assert.equal(readToml("[x.'y]", { inlineTables: true }).malformed, true);
    assert.deepEqual([...readToml("[t]\na = {}\n[[u]]\n", { inlineTables: true }).tables], ["t", "t.a", "[[u]]"]);
  });

  it("decodes basic-string escapes in one pass", () => {
    const value = (raw) => readToml(`a = "${raw}"`).values.get("a");
    assert.equal(value("\\u006cib"), "lib");
    assert.equal(value("\\U0001F600"), "\u{1F600}");
    assert.equal(value("a\\\\u0041"), "a\\u0041", "an escaped backslash isn't the start of an escape");
    assert.equal(value('\\t\\n\\"'), '\t\n"');
    assert.ok(readToml('a = "\\uD800"').unsupported.has("a"), "a lone surrogate is unread, not replaced");
  });
});

describe("the compatibility matrix", () => {
  it("lists an ecosystem only when its acceptance fixture exists and is tested here", () => {
    const doc = readFileSync(join(import.meta.dirname, "../docs/ECOSYSTEMS.md"), "utf8");
    const rows = [...doc.matchAll(/^\| `([a-z]+)` \|.*\| `test\/fixtures\/ecosystems\/([a-z]+)\/` \|$/gm)];
    assert.deepEqual(
      rows.map((row) => row[1]),
      [...ADAPTER_IDS].sort(),
      "one row per adapter, and only adapters"
    );
    for (const [, id, fixture] of rows) {
      assert.equal(fixture, id);
      assert.ok(golden(id).components.length > 0);
    }
  });
});
