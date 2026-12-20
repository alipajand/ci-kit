import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { after, before, describe, it } from "node:test";
import { runRelease } from "../src/commands.mjs";
import { readTarball } from "../src/pack.mjs";
import {
  CHECKS,
  changelogSections,
  checkChangelog,
  checkDocRefs,
  checkPackFiles,
  entryCovers,
  isCalendarDate,
  isReleaseTag,
  loadSigners,
  parseReleaseArgs,
  readOnlyGit,
  releaseCheck,
  renderReleaseCheck,
  renderReport,
  repositoryOf,
  signingKeyPath,
  verdictOf,
} from "../src/release.mjs";
import { sshFingerprint } from "../src/signature.mjs";
import { BASH, SYSTEM_ENV } from "./platform.mjs";

const CLI = join(import.meta.dirname, "..", "bin", "ci-kit.mjs");
const SHA = "a".repeat(64);
// A made-up OpenPGP fingerprint; the test repositories "sign" with its last 16 hex digits.
const FPR = "0123456789ABCDEF0123456789ABCDEF01234567";
const KEY_ID = FPR.slice(-16);
const LOCK = {
  name: "fixture",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: { "": { name: "fixture", version: "1.0.0" } },
};
const CHANGELOG = "# Changelog\n\n## Unreleased\n\n## 1.0.0 (2026-11-28)\n\n- First release.\n";
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
// The fixtures' own git runs: nothing inherited selects another repository or index (a hook's
// GIT_INDEX_FILE or GIT_DIR, say), so setup and snapshots read the repository the CLI reads.
const FIXTURE_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  ...GIT_ENV,
};
// Any registry or proxy request would fail: the check must not need one.
const NO_NETWORK = {
  npm_config_registry: "http://127.0.0.1:9/",
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "",
};

/** A gzipped tar of `[name, body, type]` entries; a name over 100 bytes gets a pax ("x") or GNU ("L") header. */
function tarball(entries, { size, pax } = {}) {
  const header = (name, length, type) => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0);
    block.write(size ?? `${length.toString(8).padStart(11, "0")}\0`, 124);
    block.write(type, 156);
    block.write("ustar\0", 257);
    return block;
  };
  const pad = (body) => Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  const blocks = [];
  for (const [name, text, kind = "0"] of entries) {
    if (kind === "x" || kind === "L") {
      const record = `path=${name}\n`;
      let length = record.length + 3;
      length = `${length} ${record}`.length;
      const meta = Buffer.from(kind === "x" ? (pax ?? `${length} ${record}`) : `${name}\0`);
      blocks.push(header("././@LongLink", meta.length, kind), pad(meta));
    }
    const body = Buffer.from(text);
    blocks.push(header(name, body.length, kind === "x" || kind === "L" ? "0" : kind), pad(body));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function capture() {
  const lines = [];
  return { lines, out: (line) => lines.push(line), text: () => lines.join("\n") };
}

/** A git repository holding a releasable package on main, with an empty bare repository as origin. */
function releasableRepo({ pkg = {}, changelog = CHANGELOG } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-release-"));
  const root = join(dir, "work");
  const origin = join(dir, "origin.git");
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", version: "1.0.0", files: ["lib/"], ...pkg }, null, 2)}\n`
  );
  writeFileSync(join(root, "lib", "index.js"), "export default 1;\n");
  writeFileSync(join(root, "README.md"), "# fixture\n");
  writeFileSync(join(root, "CHANGELOG.md"), changelog);
  writeFileSync(join(root, "package-lock.json"), `${JSON.stringify(LOCK, null, 2)}\n`);
  mkdirSync(join(root, ".github"));
  writeFileSync(join(root, ".github", "release-signers"), `# test\n${FPR}\n`);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: FIXTURE_ENV });
  execFileSync("git", ["init", "-q", "--bare", origin], { env: FIXTURE_ENV });
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  git("config", "gpg.format", "openpgp");
  git("config", "user.signingkey", KEY_ID);
  git("remote", "add", "origin", origin);
  git("add", ".");
  git("commit", "-qm", "1.0.0");
  return { dir, root, origin, git };
}

/** Everything a tag, commit, push or ref change would alter, in the work tree and in origin. */
function snapshot({ root, origin, git }) {
  const bare = (...args) => execFileSync("git", ["--git-dir", origin, ...args], { encoding: "utf8", env: FIXTURE_ENV });
  return {
    refs: git("for-each-ref", "--format=%(refname) %(objectname)"),
    tags: git("tag", "--list"),
    head: git("rev-parse", "HEAD"),
    symbolic: spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: root, encoding: "utf8", env: FIXTURE_ENV })
      .stdout,
    reflog: git("reflog", "--format=%H %gs"),
    commits: git("rev-list", "--all", "--count"),
    status: git("status", "--porcelain=v1", "--untracked-files=all"),
    stash: git("stash", "list"),
    packedRefs: readFileSafe(join(root, ".git", "packed-refs")),
    originRefs: bare("for-each-ref", "--format=%(refname) %(objectname)"),
  };
}

function readFileSafe(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function cli(root, args = [], env = {}, command = "check") {
  return spawnSync(process.execPath, [CLI, "release", command, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...SYSTEM_ENV, ...GIT_ENV, ...NO_NETWORK, ...env },
  });
}

describe("release check arguments", () => {
  it("accepts the known options", () => {
    assert.deepEqual(parseReleaseArgs(["check"]), { command: "check", options: {} });
    assert.deepEqual(
      parseReleaseArgs(["check", "--tag", "v1.0.0", "--branch", "origin/main", "--only", "version, branch,version"]),
      { command: "check", options: { tag: "v1.0.0", branch: "origin/main", only: ["version", "branch"] } }
    );
    assert.deepEqual(parseReleaseArgs(["check", "--no-runtime-deps", "--sbom", "s.json", "--tarball", "t.tgz"]), {
      command: "check",
      options: { "no-runtime-deps": true, sbom: "s.json", tarball: "t.tgz" },
    });
    assert.deepEqual(parseReleaseArgs(["verify", "--tag", "v1.2.3", "--repository", "o/r"]), {
      command: "verify",
      options: { tag: "v1.2.3", repository: "o/r" },
    });
    const [from, to] = ["a".repeat(40), "b".repeat(40)];
    assert.deepEqual(parseReleaseArgs(["verify-upgrade", "--from", from, "--to", to]), {
      command: "verify-upgrade",
      options: { from, to },
    });
  });

  it("refuses other subcommands and unknown, repeated, valueless or bad options", () => {
    assert.match(parseReleaseArgs([]).error, /the release commands are/);
    assert.match(parseReleaseArgs(["tag"]).error, /the release commands are/);
    assert.match(parseReleaseArgs(["publish"]).error, /the release commands are/);
    // Inherited names aren't subcommands: `constructor` would otherwise reach Object.prototype.
    for (const inherited of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      assert.match(parseReleaseArgs([inherited, "x"]).error, /the release commands are/, inherited);
    }
    // Build metadata isn't a release tag: GitHub's API paths can't carry the `+`.
    assert.match(parseReleaseArgs(["verify", "--tag", "v1.4.0+build.7"]).error, /vX\.Y\.Z/);
    assert.equal(isReleaseTag("v1.4.0+build.7"), false);
    assert.equal(isReleaseTag("v1.4.0-rc.1"), true);
    // SemVer's identifiers: none empty, and no leading zero in a numeric prerelease one.
    for (const tag of ["v1.0.0-alpha.1", "v1.0.0-0", "v1.0.0-0a.x-y"]) assert.equal(isReleaseTag(tag), true, tag);
    for (const tag of ["v1.0.0-alpha..1", "v1.0.0-01", "v1.0.0-alpha.01", "v1.0.0-", "v1.0.0-.a"]) {
      assert.equal(isReleaseTag(tag), false, tag);
    }
    assert.match(parseReleaseArgs(["check", "--no-runtime-deps", "--no-runtime-deps"]).error, /given twice/);
    assert.match(parseReleaseArgs(["check", "--repository", "o/r"]).error, /unknown argument/);
    assert.match(parseReleaseArgs(["verify", "--only", "assets"]).error, /unknown argument/);
    assert.match(parseReleaseArgs(["verify", "--repository", "o/r/x"]).error, /owner\/name/);
    assert.match(parseReleaseArgs(["verify", "--tag", "main"]).error, /vX\.Y\.Z/);
    assert.match(parseReleaseArgs(["verify-upgrade", "--from", "a".repeat(40)]).error, /40-character/);
    assert.match(parseReleaseArgs(["verify-upgrade", "--from", "HEAD", "--to", "a".repeat(40)]).error, /40-character/);
    assert.match(parseReleaseArgs(["check", "--push"]).error, /unknown argument/);
    assert.match(parseReleaseArgs(["check", "--tag"]).error, /needs a value/);
    assert.match(parseReleaseArgs(["check", "--tag", "--only"]).error, /needs a value/);
    assert.match(parseReleaseArgs(["check", "--tag", "v1", "--tag", "v2"]).error, /given twice/);
    assert.match(parseReleaseArgs(["check", "--branch", "../main"]).error, /plain branch/);
    assert.match(parseReleaseArgs(["check", "--only", "version,publish"]).error, /comma-separated list/);
  });

  it("exits 2 on a usage error without echoing the input, on stderr only (2.0)", async () => {
    const out = capture();
    const err = capture();
    assert.equal(
      await runRelease({ argv: ["check", "--branch", "$(evil)"], root: ".", out: out.out, err: err.out }),
      2
    );
    assert.ok(!err.text().includes("evil"), err.text());
    assert.match(err.text(), /usage: ci-kit release check/);
    assert.equal(out.text(), "");
  });
});

describe("CHANGELOG checks", () => {
  it("splits sections at ## headings", () => {
    const sections = changelogSections("# C\n\n## Unreleased\n\n- a\n## 1.0.0 (2026-01-01)\n- b\n");
    assert.deepEqual(
      sections.map((s) => [s.heading, s.line]),
      [
        ["## Unreleased", 3],
        ["## 1.0.0 (2026-01-01)", 6],
      ]
    );
    assert.deepEqual(sections[0].body, ["", "- a"]);
  });

  it("knows a calendar date", () => {
    assert.ok(isCalendarDate("2026-02-28"));
    assert.ok(!isCalendarDate("2026-02-30"));
    assert.ok(!isCalendarDate("2026-2-3"));
  });

  it("passes a dated section and an empty or absent Unreleased section", () => {
    const results = checkChangelog(CHANGELOG, "1.0.0");
    assert.ok(results.changelog.ok && results["changelog-date"].ok && results.unreleased.ok, JSON.stringify(results));
    assert.match(results.unreleased.detail, /empty/);
    assert.match(checkChangelog("## 1.0.0 (2026-11-28)\n- a\n", "1.0.0").unreleased.detail, /no Unreleased/);
  });

  it("fails a missing section, a missing or impossible date and leftover Unreleased entries", () => {
    assert.ok(!checkChangelog(CHANGELOG, "1.0.1").changelog.ok);
    assert.ok(!checkChangelog(CHANGELOG, "1.0.1")["changelog-date"].ok);
    // "## 1.0.0 " passes the workflow's rule, and only that one.
    const undated = checkChangelog("## 1.0.0 - soon\n", "1.0.0");
    assert.ok(undated.changelog.ok);
    assert.ok(!undated["changelog-date"].ok);
    assert.ok(!checkChangelog("## 1.0.0 (2026-13-01)\n", "1.0.0")["changelog-date"].ok);
    // The version is matched literally: "1.0.0" doesn't match "1x0x0".
    assert.ok(!checkChangelog("## 1x0x0 (2026-11-28)\n", "1.0.0").changelog.ok);
    const leftover = checkChangelog("## Unreleased\n\n- not moved\n\n## 1.0.0 (2026-11-28)\n", "1.0.0");
    assert.ok(!leftover.unreleased.ok);
    assert.match(leftover.unreleased.detail, /line 1 has entries/);
  });

  it("fails every CHANGELOG check without a CHANGELOG or a version", () => {
    for (const result of Object.values(checkChangelog(undefined, "1.0.0"))) assert.ok(!result.ok);
    const none = checkChangelog(CHANGELOG, undefined);
    assert.ok(!none.changelog.ok && !none["changelog-date"].ok);
  });
});

describe("pack contents against package.json files", () => {
  it("covers directories, files and globs as npm does", () => {
    assert.ok(entryCovers("lib/", "lib/a/b.js"));
    assert.ok(entryCovers("lib", "lib/a.js"));
    assert.ok(entryCovers("./index.js", "index.js"));
    assert.ok(!entryCovers("lib/", "library.js"));
    assert.ok(entryCovers("*.js", "index.js"));
    assert.ok(entryCovers("dist/*", "dist/sub/a.js"));
    assert.ok(!entryCovers("*.js", "lib/index.js"));
    assert.ok(entryCovers(".", "anything"));
  });

  it("reads character classes in files entries as npm does", () => {
    // npm 11 packs lib/a.js and lib/b.js for "lib/[ab].js", and src/y.js but not src/x.js for "src/[!x].js".
    assert.ok(entryCovers("lib/[ab].js", "lib/a.js"));
    assert.ok(entryCovers("lib/[ab].js", "lib/b.js"));
    assert.ok(!entryCovers("lib/[ab].js", "lib/c.js"));
    assert.ok(entryCovers("lib/[a-c].js", "lib/c.js"));
    assert.ok(entryCovers("src/[!x].js", "src/y.js"));
    assert.ok(!entryCovers("src/[!x].js", "src/x.js"));
    assert.ok(entryCovers("src/[^x].js", "src/y.js"));
    assert.ok(!entryCovers("a[/]b", "a/b"), "a class never matches /");
    assert.ok(!entryCovers("a[!b]c", "a/c"), "a negated class never matches / either");
    assert.ok(entryCovers("lib/[ab", "lib/[ab"), "an unclosed [ is literal");
    assert.ok(entryCovers("lib/**/[ab].js", "lib/x/y/a.js"));
    assert.ok(entryCovers("lib/**/[ab].js", "lib/b.js"));
    assert.ok(entryCovers("dist/**", "dist/x/y.js"));
    // `**` is a globstar only as a whole segment; inside one it is a single `*` (npm's minimatch).
    assert.ok(entryCovers("lib/**.js", "lib/a.js"));
    assert.ok(!entryCovers("lib/**.js", "lib/nested/a.js"));
    assert.ok(entryCovers("lib/**/*.js", "lib/a.js"));
    assert.ok(entryCovers("lib/**/*.js", "lib/nested/a.js"));
    assert.ok(entryCovers("a**b/c", "axyb/c"));
    assert.ok(!entryCovers("a**b/c", "ax/yb/c"));
    assert.ok(!checkPackFiles({ files: ["lib/**.js"] }, ["package.json", "lib/nested/a.js"]).ok);
    assert.ok(entryCovers("lib/?.js", "lib/a.js"));
    assert.ok(!entryCovers("lib/[]", "lib/a"), "`[]` closes no class, so it is literal");
    const pkg = { files: ["lib/[ab].js"] };
    assert.ok(checkPackFiles(pkg, ["package.json", "lib/a.js", "lib/b.js"]).ok);
    assert.match(
      checkPackFiles(pkg, ["lib/a.js", "lib/c.js"]).detail,
      /1 packed path\(s\) no files entry covers \(lib\/c\.js\)/
    );
  });

  it("passes when every packed path is covered and every entry packs something", () => {
    const pkg = { files: ["lib/", "index.js"], main: "index.js", bin: { x: "./bin/x.js" } };
    const result = checkPackFiles(pkg, ["package.json", "README.md", "LICENSE", "lib/a.js", "index.js", "bin/x.js"]);
    assert.ok(result.ok, result.detail);
    assert.ok(checkPackFiles({ files: ["lib/"], bin: "cli.js" }, ["lib/a.js", "cli.js"]).ok);
    // npm always packs COPYING at the root, as it does README and LICENSE; not one in a subdirectory.
    assert.ok(checkPackFiles({ files: ["lib/"] }, ["lib/a.js", "COPYING", "COPYING.md", "copying.txt"]).ok);
    assert.ok(!checkPackFiles({ files: ["lib/"] }, ["lib/a.js", "docs/COPYING"]).ok);
  });

  it("fails stray paths, excluded paths, stale entries and a missing files list", () => {
    const stray = checkPackFiles({ files: ["lib/"] }, ["lib/a.js", "test/secret.js", "a b", "c", "d"]);
    assert.ok(!stray.ok);
    assert.match(stray.detail, /4 packed path\(s\) no files entry covers \(test\/secret\.js, "a b", c, and 1 more\)/);
    const excluded = checkPackFiles({ files: ["lib/", "!lib/x.js"] }, ["lib/a.js", "lib/x.js"]);
    assert.match(excluded.detail, /match a "!" entry/);
    const stale = checkPackFiles({ files: ["lib/", "plan/"] }, ["lib/a.js"]);
    assert.match(stale.detail, /pack nothing \(plan\/\)/);
    for (const files of [undefined, [], [""], [1]]) assert.ok(!checkPackFiles({ files }, ["a"]).ok);
  });

  it("reads a gzipped tarball's files and package.json: ustar, pax and GNU long names", () => {
    const long = `package/${"d/".repeat(60)}long.js`;
    const tgz = tarball([
      ["package/package.json", '{"name":"p","version":"1.0.0"}'],
      ["package/lib/a.js", "x"],
      [long, "y", "x"],
      [`package/${"e/".repeat(60)}gnu.js`, "z", "L"],
      ["package/lib/", "", "5"],
    ]);
    const { paths, manifest } = readTarball(tgz);
    assert.deepEqual(paths, ["package.json", "lib/a.js", long.slice(8), `${"e/".repeat(60)}gnu.js`]);
    assert.deepEqual(manifest, { name: "p", version: "1.0.0" });
  });

  it("refuses a malformed tarball", () => {
    assert.throws(() => readTarball(Buffer.from("not gzip")));
    assert.throws(() => readTarball(tarball([["package/a", "x"]], { size: "9z" })), /malformed size/);
    assert.throws(() => readTarball(tarball([["package/a", "x", "x"]], { pax: "garbage" })), /malformed pax/);
  });

  it("refuses a tarball it can't read as npm and tar would, rather than listing less", () => {
    const block = (name, size, type = "0") => {
      const header = Buffer.alloc(512);
      header.write(name, 0);
      header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
      header.write(type, 156);
      header.write("ustar\0", 257);
      return header;
    };
    const padded = (text) => {
      const body = Buffer.from(text);
      return Buffer.concat([body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
    };
    const pax = (record) => `${record.length + 3} ${record}\n`;
    const tar = (...parts) => gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
    const json = '{"name":"p","version":"1.0.0"}';
    // A last member that declares more bytes than the archive holds.
    const truncated = gzipSync(
      Buffer.concat([
        block("package/package.json", json.length),
        padded(json),
        block("package/lib/a.js", 4096),
        Buffer.alloc(512),
      ])
    );
    assert.throws(() => readTarball(truncated), /ends inside a member/);
    // A global pax header, which could rename or resize what follows.
    const global = pax("path=package/lib/a.js");
    assert.throws(
      () => readTarball(tar(block("pax_global_header", global.length, "g"), padded(global))),
      /global pax header/
    );
    // A regular file outside package/, including a package.json at the root.
    assert.throws(() => readTarball(tar(block("package.json", json.length), padded(json))), /outside package\//);
    assert.throws(() => readTarball(tar(block("lib/a.js", 1), padded("x"))), /outside package\//);
    // A local pax size is the member's size, as tar reads it.
    const sized = pax("size=3");
    const ok = tar(
      block("package/package.json", json.length),
      padded(json),
      block("PaxHeader", sized.length, "x"),
      padded(sized),
      block("package/lib/a.js", 0),
      padded("abc"),
      block("package/lib/b.js", 1),
      padded("b")
    );
    assert.deepEqual(readTarball(ok).paths, ["package.json", "lib/a.js", "lib/b.js"]);
    // The pending pax size skips an extension header in between: a GNU long name keeps its own
    // size, so the member after it, and its body, are still read rather than swallowed.
    const big = "13 size=1024\n"; // 13 bytes, its own length included
    const hiddenName = "package/node_modules/hidden/index.js";
    const skipped = tar(
      block("package/package.json", json.length),
      padded(json),
      block("PaxHeader", big.length, "x"),
      padded(big),
      block("././@LongLink", hiddenName.length, "L"),
      padded(hiddenName),
      block("package/short", 0),
      Buffer.alloc(1024),
      block("package/lib/b.js", 1),
      padded("b")
    );
    assert.deepEqual(readTarball(skipped).paths, ["package.json", "node_modules/hidden/index.js", "lib/b.js"]);
    // A link, a device or a vendor type isn't skipped: the checks couldn't account for it.
    for (const type of ["1", "2", "3", "6", "7", "K", "S"]) {
      assert.throws(
        () => readTarball(tar(block("package/package.json", json.length), padded(json), block("package/x", 0, type))),
        /isn't a file or a directory/,
        type
      );
    }
    const badSize = pax("size=x");
    assert.throws(
      () => readTarball(tar(block("PaxHeader", badSize.length, "x"), padded(badSize))),
      /malformed pax size/
    );
    const noEquals = pax("path");
    assert.throws(() => readTarball(tar(block("PaxHeader", noEquals.length, "x"), padded(noEquals))), /malformed pax/);
  });
});

describe("release check with injected git and npm", () => {
  let root;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "ci-kit-release-unit-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", files: ["lib/"] }));
    writeFileSync(join(root, "CHANGELOG.md"), CHANGELOG);
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ ...LOCK, packages: { "": { name: "p" } } }));
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github", "release-signers"), `${FPR}\n`);
    writeFileSync(join(root, "README.md"), "# p\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** A git that answers like a clean repository on main without the tag; `over` overrides answers. */
  const fakeGit =
    (over = {}) =>
    (args) => {
      const key = args.join(" ");
      if (key in over) return over[key];
      if (args[0] === "status") return { status: 0, stdout: "" };
      if (key === "rev-parse --verify --quiet HEAD^{commit}") return { status: 0, stdout: `${"b".repeat(40)}\n` };
      if (key.startsWith("show-ref --verify --quiet refs/heads/")) return { status: 0, stdout: "" };
      if (key.startsWith("show-ref --verify --quiet refs/tags/")) return { status: 1, stdout: "" };
      if (args[0] === "merge-base") return { status: 0, stdout: "" };
      // HEAD (b…) is the branch's tip: no first-parent commit after it, and the tip~0 is HEAD.
      if (key.startsWith(`rev-list --first-parent --count ^${"b".repeat(40)} refs/`)) {
        return { status: 0, stdout: "0\n" };
      }
      if (/^rev-parse --verify --quiet refs\/\S+~0\^\{commit\}$/.test(key)) {
        return { status: 0, stdout: `${"b".repeat(40)}\n` };
      }
      if (key === "ls-files -z") return { status: 0, stdout: "README.md\0CHANGELOG.md\0" };
      if (key === "config --get gpg.format") return { status: 1, stdout: "" };
      if (key === "config --get user.signingkey") return { status: 0, stdout: `${KEY_ID}\n` };
      return { status: 128, stdout: "" };
    };
  const MANIFEST = { name: "p", version: "1.0.0", files: ["lib/"] };
  const SBOM = { bomFormat: "CycloneDX", specVersion: "1.5", metadata: { component: { name: "p", version: "1.0.0" } } };
  const deps = (over) => ({
    git: fakeGit(over),
    pack: () => ({
      first: { filename: "p-1.0.0.tgz", sha256: SHA },
      second: { filename: "p-1.0.0.tgz", sha256: SHA },
      same: true,
      tarball: { paths: ["package.json", "lib/a.js"], manifest: MANIFEST },
    }),
    sbom: () => ({ ...SBOM, components: [] }),
  });
  const passed = (result) => result.status === "pass";
  const byId = (report) => Object.fromEntries(report.results.map((r) => [r.id, r]));

  it("passes every check for a ready checkout and lists them in order", () => {
    const report = releaseCheck({ root, ...deps() });
    assert.equal(report.tag, "v1.0.0");
    assert.deepEqual(
      report.results.map((r) => r.id),
      CHECKS.map(([id]) => id)
    );
    assert.ok(report.results.every(passed), JSON.stringify(report.results));
  });

  it("fails each git check on its own answer, and fails closed on an unexpected one", () => {
    const fail = (over) => byId(releaseCheck({ root, tag: "v1.0.0", ...deps(over) }));
    assert.equal(
      fail({ "status --porcelain=v1 --untracked-files=normal": { status: 0, stdout: " M a\n?? b\n" } })["clean-tree"]
        .status,
      "fail"
    );
    assert.equal(
      fail({ "status --porcelain=v1 --untracked-files=normal": { status: 128, stdout: "" } })["clean-tree"].status,
      "fail"
    );
    assert.equal(
      fail({ [`merge-base --is-ancestor ${"b".repeat(40)} refs/heads/main`]: { status: 1, stdout: "" } }).branch.status,
      "fail"
    );
    assert.match(
      fail({ [`merge-base --is-ancestor ${"b".repeat(40)} refs/heads/main`]: { status: 128, stdout: "" } }).branch
        .detail,
      /couldn't tell/
    );
    assert.match(fail({ "rev-parse --verify --quiet HEAD^{commit}": { status: 1, stdout: "" } }).branch.detail, /HEAD/);
    assert.match(
      fail({ "show-ref --verify --quiet refs/heads/main": { status: 1, stdout: "" } }).branch.detail,
      /no local/
    );
    assert.equal(
      fail({ "show-ref --verify --quiet refs/tags/v1.0.0": { status: 0, stdout: "" } })["tag-absent"].status,
      "fail"
    );
    assert.equal(
      fail({ "show-ref --verify --quiet refs/tags/v1.0.0": { status: 128, stdout: "" } })["tag-absent"].status,
      "fail"
    );
  });

  it("resolves a remote-tracking branch, never a tag that shares a branch's name", () => {
    const seen = [];
    const git = (args) => {
      seen.push(args.join(" "));
      if (args.join(" ") === "show-ref --verify --quiet refs/remotes/origin/main") return { status: 0, stdout: "" };
      if (args[0] === "show-ref") return { status: 1, stdout: "" };
      return fakeGit()(args);
    };
    const report = byId(releaseCheck({ root, branch: "origin/main", only: ["branch"], ...deps(), git }));
    assert.ok(report.branch.status === "pass", report.branch.detail);
    assert.ok(seen.includes(`merge-base --is-ancestor ${"b".repeat(40)} refs/remotes/origin/main`), seen.join("\n"));
    assert.ok(!seen.some((line) => line.includes("refs/tags/")), seen.join("\n"));
  });

  it("refuses a full tag ref as the branch, and tests the HEAD commit it read, not HEAD again", () => {
    const seen = [];
    const git = (args) => (seen.push(args.join(" ")), fakeGit()(args));
    const tag = byId(releaseCheck({ root, branch: "refs/tags/v1.0.0", only: ["branch"], ...deps(), git }));
    assert.equal(tag.branch.status, "fail");
    assert.match(tag.branch.detail, /no local branch refs\/tags\/v1\.0\.0/);
    assert.ok(!seen.some((line) => line.startsWith("merge-base")), seen.join("\n"));
    for (const branch of ["refs/heads/main", "refs/remotes/origin/main"]) {
      const known = { [`show-ref --verify --quiet ${branch}`]: { status: 0, stdout: "" } };
      const calls = [];
      const recorded = (args) => (calls.push(args.join(" ")), fakeGit(known)(args));
      const full = byId(releaseCheck({ root, branch, only: ["branch"], ...deps(known), git: recorded }));
      assert.equal(full.branch.status, "pass", branch);
      // The one ancestry test names the recorded HEAD commit and the full branch ref, nothing else.
      assert.deepEqual(
        calls.filter((line) => line.startsWith("merge-base")),
        [`merge-base --is-ancestor ${"b".repeat(40)} ${branch}`],
        branch
      );
    }
    const odd = byId(
      releaseCheck({
        root,
        only: ["branch"],
        ...deps({ "rev-parse --verify --quiet HEAD^{commit}": { status: 0, stdout: "HEAD\n" } }),
      })
    );
    assert.match(odd.branch.detail, /HEAD isn't a commit/);
  });

  it("fails the version check for a wrong or malformed tag without printing a malformed one", () => {
    assert.match(byId(releaseCheck({ root, tag: "v1.0.1", ...deps() })).version.detail, /doesn't name/);
    const odd = byId(releaseCheck({ root, tag: "v1.0.0\n::error::x", ...deps() }));
    assert.ok(odd.version.status === "fail" && odd["tag-absent"].status === "fail");
    assert.ok(!JSON.stringify(odd).includes("::error::x"));
  });

  it("fails closed when packing fails or the packs differ", () => {
    const broken = byId(
      releaseCheck({
        root,
        ...deps(),
        pack: () => ({
          first: { filename: "p-1.0.0.tgz", sha256: SHA },
          second: { filename: "p-1.0.0.tgz", sha256: "c".repeat(64) },
          same: false,
          tarball: { paths: ["package.json", "lib/a.js"], manifest: MANIFEST },
        }),
        sbom: () => {
          throw new Error("npm not found");
        },
      })
    );
    assert.match(broken.sbom.detail, /couldn't check: npm not found/);
    assert.match(broken["pack-reproducible"].detail, /the packs differ/);
    const noPack = byId(
      releaseCheck({
        root,
        ...deps(),
        pack: () => {
          throw new Error("npm\nnot found");
        },
      })
    );
    for (const id of ["pack-reproducible", "pack-files", "sbom"]) {
      assert.equal(noPack[id].status, "fail");
      assert.match(noPack[id].detail, /couldn't check: npm not found/);
    }
  });

  it("fails what it can't read: package.json and its version", () => {
    const empty = mkdtempSync(join(tmpdir(), "ci-kit-release-empty-"));
    try {
      const none = byId(releaseCheck({ root: empty, ...deps() }));
      assert.match(none.version.detail, /can't be read/);
      assert.match(none["pack-files"].detail, /can't be read/);
      assert.match(none.changelog.detail, /can't be read/);
      // A linked package.json or CHANGELOG.md is unreadable, never followed (#134 review).
      const outside = mkdtempSync(join(tmpdir(), "ci-kit-release-outside-"));
      writeFileSync(join(outside, "package.json"), JSON.stringify({ version: "1.2.3" }));
      writeFileSync(join(outside, "CHANGELOG.md"), "# Changelog\n\n## [1.2.3] - 2026-01-01\n");
      symlinkSync(join(outside, "package.json"), join(empty, "package.json"));
      symlinkSync(join(outside, "CHANGELOG.md"), join(empty, "CHANGELOG.md"));
      const linked = byId(releaseCheck({ root: empty, ...deps() }));
      assert.match(linked.version.detail, /can't be read/);
      assert.match(linked.changelog.detail, /can't be read/);
      rmSync(join(empty, "package.json"));
      rmSync(join(empty, "CHANGELOG.md"));
      rmSync(outside, { recursive: true, force: true });
      writeFileSync(join(empty, "package.json"), JSON.stringify({ version: "latest" }));
      assert.match(byId(releaseCheck({ root: empty, ...deps() })).version.detail, /no semver version/);
      // An empty prerelease identifier isn't SemVer, so `--only version` can't pass it.
      writeFileSync(join(empty, "package.json"), JSON.stringify({ version: "1.0.0-alpha..1" }));
      const empties = byId(releaseCheck({ root: empty, only: ["version"], ...deps() }));
      assert.equal(empties.version.status, "fail");
      assert.match(empties.version.detail, /no semver version/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("reads a relative SSH signing key in the checkout it checks, not the working directory", () => {
    // Paths on this platform: D:\\checkout\\keys\\release.pub on Windows.
    assert.equal(signingKeyPath("/checkout", "keys/release.pub"), resolve("/checkout", "keys", "release.pub"));
    assert.equal(signingKeyPath("/checkout", "/abs/key.pub"), resolve("/abs/key.pub"));
    assert.equal(signingKeyPath("/checkout", "~/.ssh/key.pub", "/home/me"), join("/home/me", ".ssh", "key.pub"));
    const other = mkdtempSync(join(tmpdir(), "ci-kit-release-key-"));
    try {
      const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.alloc(36, 7)]);
      mkdirSync(join(other, "keys"));
      writeFileSync(join(other, "keys", "release.pub"), `ssh-ed25519 ${blob.toString("base64")} release\n`);
      writeFileSync(join(other, "signers"), `${sshFingerprint(blob)}\n`);
      assert.notEqual(process.cwd(), other);
      const ssh = byId(
        releaseCheck({
          root: other,
          only: ["signing-key"],
          signersFile: join(other, "signers"),
          ...deps({
            "config --get gpg.format": { status: 0, stdout: "ssh\n" },
            "config --get user.signingkey": { status: 0, stdout: "keys/release.pub\n" },
          }),
        })
      );
      assert.equal(ssh["signing-key"].status, "pass", ssh["signing-key"].detail);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("fails a signing key that isn't an expected signer, or no signers file", () => {
    const other = byId(
      releaseCheck({
        root,
        only: ["signing-key"],
        ...deps({ "config --get user.signingkey": { status: 0, stdout: "FFFFFFFFFFFFFFFF\n" } }),
      })
    );
    assert.match(other["signing-key"].detail, /isn't an expected signer/);
    const unset = byId(
      releaseCheck({
        root,
        only: ["signing-key"],
        ...deps({ "config --get user.signingkey": { status: 1, stdout: "" } }),
      })
    );
    assert.match(unset["signing-key"].detail, /isn't set/);
    const missing = byId(releaseCheck({ root, only: ["signing-key"], signersFile: "nope", ...deps() }));
    assert.match(missing["signing-key"].detail, /couldn't check: there is no --signers file/);
  });

  it("fails an SBOM that doesn't match the lockfile, the tarball or the no-runtime-dependency rule", () => {
    const sbom =
      (components, name = "p") =>
      () => ({ ...SBOM, metadata: { component: { name, version: "1.0.0" } }, components });
    const extra = byId(
      releaseCheck({ root, only: ["sbom"], ...deps(), sbom: sbom([{ name: "left-pad", version: "1.0.0" }]) })
    );
    assert.match(extra.sbom.detail, /lists 1 package\(s\) the lockfile has no runtime entry for/);
    const strict = byId(
      releaseCheck({
        root,
        only: ["sbom"],
        noRuntimeDependencies: true,
        ...deps(),
        sbom: sbom([{ name: "a", version: "1" }]),
      })
    );
    assert.match(strict.sbom.detail, /no runtime dependencies/);
    assert.match(
      byId(releaseCheck({ root, only: ["sbom"], ...deps(), sbom: sbom([], "q") })).sbom.detail,
      /metadata\.component/
    );
  });

  it("reads --sbom and --tarball files instead of packing", () => {
    writeFileSync(join(root, "sbom.json"), JSON.stringify({ ...SBOM, components: [] }));
    writeFileSync(
      join(root, "p.tgz"),
      tarball([
        ["package/package.json", JSON.stringify(MANIFEST)],
        ["package/lib/a.js", "x"],
      ])
    );
    const report = byId(
      releaseCheck({
        root,
        only: ["pack-files", "sbom"],
        sbomFile: "sbom.json",
        tarballFile: join(root, "p.tgz"),
        ...deps(),
        pack: () => assert.fail("packed"),
        sbom: () => assert.fail("ran npm sbom"),
      })
    );
    assert.ok(passed(report["pack-files"]) && passed(report.sbom), JSON.stringify(report));
  });

  it("passes doc placeholders that name no version or the version, and still fails a real pin", () => {
    const repository = "o/r";
    const tagged = "c".repeat(40);
    const zero = "0".repeat(40);
    const check = (text, path = "README.md") =>
      checkDocRefs({ repository, version: "1.4.0", files: { [path]: text }, tagCommit: () => tagged });
    // Prose and tables name an action path with `<sha>` and no version: not a pin anyone can copy.
    assert.ok(check("The action paths (`o/r/plan@<sha>` and the others) stay as they are.").ok);
    assert.ok(check("| `o/r/result@<sha>` | `needs` | none |", "docs/COMPATIBILITY.md").ok);
    // The Marketplace template's sed token, only where that template lives.
    const marketplace = "`uses: o/r/plan@CI_KIT_SHA # CI_KIT_VERSION`, and the same for `result`";
    assert.ok(check(marketplace, "docs/marketplace/README.template.md").ok);
    assert.match(check(marketplace).detail, /README\.md:1 has no "# vX\.Y\.Z" comment/);
    const byTag = "`o/r/plan@CI_KIT_VERSION`, the release tag";
    assert.ok(check(byTag, "docs/marketplace/README.template.md").ok);
    assert.match(check(byTag).detail, /README\.md:1 has no "# vX\.Y\.Z" comment/);
    // Executed guide samples pin the all-zero SHA with the version being released.
    const sample = `        uses: o/r/plan@${zero} # v1.4.0 or later: replace with the release commit SHA`;
    const verdict = check(sample, "docs/guides/adopting.md");
    assert.ok(verdict.ok, verdict.detail);
    assert.equal(verdict.detail, "1 ref(s) name v1.4.0 or a placeholder");
    // Still fail closed: the zero SHA naming another version, or none; a real SHA that isn't the
    // tag's commit, or has no comment; `<sha>` naming another version; the zero SHA naming the
    // version under templates/, where the placeholder is `# vX.Y.Z`.
    for (const [text, path, problem] of [
      [`uses: o/r/plan@${zero} # v1.3.2 or later`, "docs/guides/adopting.md", /names v1\.3\.2, not v1\.4\.0/],
      [`uses: o/r/plan@${zero}`, "docs/guides/adopting.md", /no "# vX\.Y\.Z" comment/],
      [`uses: o/r/plan@${"d".repeat(40)} # v1.4.0`, "docs/guides/adopting.md", /isn't the commit of v1\.4\.0/],
      [`uses: o/r/plan@${tagged}`, "README.md", /no "# vX\.Y\.Z" comment/],
      ["uses: o/r/plan@<sha> # v1.3.2", "README.md", /names v1\.3\.2, not v1\.4\.0/],
      [`uses: o/r/plan@${zero} # v1.4.0`, "templates/.github/workflows/ci.yml", /isn't the commit of v1\.4\.0/],
      ["uses: o/r/plan@CI_KIT_SHA # v1.4.0", "docs/marketplace/README.template.md", /isn't the commit/],
    ]) {
      const result = check(text, path);
      assert.equal(result.ok, false, text);
      assert.match(result.detail, problem, text);
    }
  });

  it("takes a release tag ref only when it is this release's tag", () => {
    const check = (text, path = "README.md") =>
      checkDocRefs({ repository: "o/r", version: "2.1.0", files: { [path]: text }, tagCommit: () => undefined });
    for (const text of [
      "uses: o/r/plan@v2.1.0",
      "uses: o/r/plan@v2.1.0 # v2.1.0",
      "- uses: o/r/lint@v2.1.0 # the workflow rules",
    ]) {
      assert.ok(check(text).ok, text);
      assert.ok(check(text, "templates/.github/workflows/ci.yml").ok, text);
    }
    for (const [text, problem] of [
      ["uses: o/r/plan@v2.0.0", /pins v2\.0\.0, not v2\.1\.0/],
      ["uses: o/r/plan@v2.1.0 # v2.0.0", /names v2\.0\.0 on v2\.1\.0/],
      ["uses: o/r/plan@v2", /no "# vX\.Y\.Z" comment/],
      ["uses: o/r/plan@v2.1", /no "# vX\.Y\.Z" comment/],
    ]) {
      const result = check(text);
      assert.equal(result.ok, false, text);
      assert.match(result.detail, problem, text);
    }
  });

  it("checks the docs' action refs against the version and the local tag commit", () => {
    const repository = "o/r";
    const tagged = "c".repeat(40);
    const check = (text, path = "README.md") =>
      checkDocRefs({ repository, version: "1.2.0", files: { [path]: text }, tagCommit: () => tagged });
    assert.ok(check("uses: o/r/plan@<sha> # v1.2.0").ok);
    // The all-zero placeholder belongs to templates/ only.
    const zero = `uses: o/r/plan@${"0".repeat(40)} # vX.Y.Z: replace with a release commit SHA`;
    assert.ok(check(zero, "templates/.github/workflows/ci.yml").ok);
    assert.match(check(zero).detail, /README\.md:1 has the "vX\.Y\.Z" placeholder outside templates\//);
    assert.ok(check(`uses: o/r/result@${tagged} # v1.2.0`).ok);
    assert.match(check("uses: o/r/plan@<sha> # v1.1.0").detail, /names v1\.1\.0, not v1\.2\.0/);
    assert.match(check("uses: o/r/plan@main").detail, /no "# vX\.Y\.Z" comment/);
    assert.match(check(`uses: o/r/plan@${"d".repeat(40)} # v1.2.0`).detail, /isn't the commit of v1\.2\.0/);
    assert.match(
      check(`uses: o/r/plan@${"d".repeat(40)} # vX.Y.Z`, "templates/x.yml").detail,
      /pins a SHA with the "vX\.Y\.Z" placeholder/
    );
    assert.match(
      check("a o/r/a@<sha> # v1\nb o/r/b@<sha> # v2\nc o/r/c@<sha> # v3\nd o/r/d@<sha> # v4").detail,
      /4 ref\(s\) disagree: .*; …$/
    );
    assert.ok(checkDocRefs({ files: {} }).ok);
    assert.ok(!checkDocRefs({ repository, files: {} }).ok);
    const failing = byId(
      releaseCheck({ root, only: ["doc-refs"], ...deps({ "ls-files -z": { status: 128, stdout: "" } }) })
    );
    assert.match(failing["doc-refs"].detail, /ls-files failed/);
    // A tracked file that can't be read fails the check; an empty one is read and passes.
    const missing = byId(
      releaseCheck({
        root,
        only: ["doc-refs"],
        ...deps({ "ls-files -z": { status: 0, stdout: "README.md\0GONE.md\0" } }),
      })
    );
    assert.match(missing["doc-refs"].detail, /1 tracked file\(s\) can't be read \(GONE\.md\)/);
    writeFileSync(join(root, "EMPTY.md"), "");
    const empty = byId(
      releaseCheck({ root, only: ["doc-refs"], ...deps({ "ls-files -z": { status: 0, stdout: "EMPTY.md\0" } }) })
    );
    assert.equal(empty["doc-refs"].status, "pass", empty["doc-refs"].detail);
    rmSync(join(root, "EMPTY.md"));
  });

  it("knows the repository package.json names", () => {
    assert.equal(repositoryOf({ repository: { url: "git+https://github.com/o/r.git" } }), "o/r");
    assert.equal(repositoryOf({ repository: "github:o/r" }), "o/r");
    assert.equal(repositoryOf({ repository: "o/r" }), "o/r");
    assert.equal(repositoryOf({ repository: "https://gitlab.com/o/r" }), undefined);
    // GitHub's whole host, in the HTTPS, SSH and git forms; never a host that merely contains it.
    for (const url of [
      "git@github.com:o/r.git",
      "ssh://git@github.com/o/r",
      "git://github.com/o/r.git",
      "https://github.com/o/r/",
    ]) {
      assert.equal(repositoryOf({ repository: url }), "o/r", url);
    }
    for (const url of [
      "https://notgithub.com/o/r.git",
      "https://github.com.example/o/r",
      "https://x.test/github.com/o/r",
    ]) {
      assert.equal(repositoryOf({ repository: url }), undefined, url);
    }
    assert.equal(repositoryOf(undefined), undefined);
  });

  it("loads the signers file and refuses a bad one", () => {
    assert.deepEqual(loadSigners(root), [FPR]);
    assert.throws(() => loadSigners(root, "missing"), /no --signers file/);
  });

  it("separates failed, not verified and passed in the verdict and its exit code", () => {
    const row = (status) => ({ id: status, title: "", status, detail: "a | b" });
    assert.deepEqual(verdictOf([row("pass"), row("note")]), { failed: 0, unknown: 0, code: 0 });
    assert.deepEqual(verdictOf([row("pass"), row("unknown")]), { failed: 0, unknown: 1, code: 3 });
    assert.deepEqual(verdictOf([row("unknown"), row("fail")]), { failed: 1, unknown: 1, code: 1 });
    const { lines } = renderReport({ heading: "h", results: [row("pass"), row("unknown"), row("note")] });
    assert.ok(lines.includes("| unknown | not verified | a \\| b |"), lines.join("\n"));
    assert.ok(lines.includes("| note | note | a \\| b |"));
    // A backslash before a pipe can't escape the escape: it is doubled first, so the pipe stays in the cell.
    const slashed = renderReport({ heading: "h", results: [{ ...row("fail"), detail: "a\\|b \\" }] }).lines;
    assert.ok(slashed.includes("| fail | FAIL | a\\\\\\|b \\\\ |"), slashed.join("\n"));
    assert.match(lines.at(-1), /^Not verified: 1 of 2 check\(s\) couldn't be checked; none failed\.$/);
    assert.match(
      renderReport({ heading: "h", results: [row("fail"), row("unknown")] }).lines.at(-1),
      /failed, 1 not verified/
    );
  });

  it("runs only the selected checks and says how many it left out", () => {
    const report = releaseCheck({ root, only: ["version", "branch"], ...deps() });
    assert.deepEqual(
      report.results.map((r) => r.id),
      ["version", "branch"]
    );
    const { lines } = renderReleaseCheck(report, { skipped: CHECKS.length - 2 });
    assert.ok(lines.includes(`${CHECKS.length - 2} check(s) not selected by --only.`));
  });

  it("prints a table, an Actions error per failure and no tagging hint when a check fails", async () => {
    const log = capture();
    const code = await runRelease({
      argv: ["check", "--tag", "v2.0.0"],
      root,
      env: { GITHUB_ACTIONS: "true" },
      out: log.out,
      writeSummary: () => {},
      checks: deps(),
    });
    assert.equal(code, 1);
    assert.match(log.text(), /::error title=ci-kit release check::version: tag v2\.0\.0 doesn't name/);
    assert.match(log.text(), /\| version \| FAIL \|/);
    assert.match(log.text(), /Not ready: \d+ of 12 check\(s\) failed\./);
    assert.ok(!log.text().includes("Tagging is yours"));
  });

  it("names the owner's tagging commands, without running them, when everything passes", async () => {
    const log = capture();
    assert.equal(
      await runRelease({ argv: ["check"], root, env: {}, out: log.out, writeSummary: () => {}, checks: deps() }),
      0
    );
    assert.match(log.text(), /Ready: all 12 check\(s\) passed\./);
    // The tag names the commit it targets: never whatever HEAD is wherever it runs (#110).
    assert.match(log.text(), new RegExp(`Tagging is yours: git tag -s v1\\.0\\.0 -m v1\\.0\\.0 ${"b".repeat(40)},`));
    assert.match(log.text(), /rerun with --commit <sha>/);
    assert.ok(!log.text().includes("::error"));

    const accepted = capture();
    const argv = ["check", "--commit", "b".repeat(40)];
    assert.equal(
      await runRelease({ argv, root, env: {}, out: accepted.out, writeSummary: () => {}, checks: deps() }),
      0
    );
    assert.ok(!accepted.text().includes("rerun with --commit"));
  });

  it("names in the tag command the commit the branch check tested, and none when it didn't pass", () => {
    // HEAD moves after the branch check (another checkout step, say): the command still names the
    // commit that was checked, never one read later that nothing checked.
    const tested = "b".repeat(40);
    const git = deps().git;
    let reads = 0;
    const moving = (args) => {
      if (args.join(" ") === "rev-parse --verify --quiet HEAD^{commit}" && reads++ > 0) {
        return { status: 0, stdout: `${"d".repeat(40)}\n` };
      }
      return git(args);
    };
    assert.equal(releaseCheck({ root, ...deps(), git: moving }).head, tested);
    // A failed or unselected branch check names nothing.
    const off = { [`merge-base --is-ancestor ${tested} refs/heads/main`]: { status: 1, stdout: "" } };
    assert.equal(releaseCheck({ root, ...deps(off) }).head, undefined);
    assert.equal(releaseCheck({ root, only: ["version"], ...deps() }).head, undefined);
  });

  it("fails a HEAD that is in main only through a merge's second parent, or isn't the accepted commit", () => {
    const head = "b".repeat(40);
    const merge = "c".repeat(40);
    const secondParent = byId(
      releaseCheck({
        root,
        only: ["branch"],
        ...deps({
          [`rev-list --first-parent --count ^${head} refs/heads/main`]: { status: 0, stdout: "1\n" },
          "rev-parse --verify --quiet refs/heads/main~1^{commit}": { status: 0, stdout: `${merge}\n` },
        }),
      })
    );
    assert.equal(secondParent.branch.status, "fail");
    assert.match(secondParent.branch.detail, /only through a merge/);
    const unlisted = byId(
      releaseCheck({
        root,
        only: ["branch"],
        ...deps({ [`rev-list --first-parent --count ^${head} refs/heads/main`]: { status: 128, stdout: "" } }),
      })
    );
    assert.match(unlisted.branch.detail, /couldn't list/);
    // A count git didn't give, and a walk past the root: never a pass.
    for (const over of [
      { [`rev-list --first-parent --count ^${head} refs/heads/main`]: { status: 0, stdout: "x\n" } },
      { "rev-parse --verify --quiet refs/heads/main~0^{commit}": { status: 1, stdout: "" } },
    ]) {
      assert.equal(byId(releaseCheck({ root, only: ["branch"], ...deps(over) })).branch.status, "fail");
    }
    // The history is never listed whole: the bounded query only (#111's review).
    const calls = [];
    const git = deps().git;
    releaseCheck({ root, only: ["branch"], ...deps(), git: (args) => (calls.push(args.join(" ")), git(args)) });
    assert.ok(
      calls.every((call) => !call.startsWith("rev-list") || call.includes("--count")),
      calls.join("\n")
    );
    const other = byId(releaseCheck({ root, only: ["branch"], commit: merge, ...deps() }));
    assert.equal(other.branch.status, "fail");
    assert.match(other.branch.detail, new RegExp(`isn't the accepted commit ${merge.slice(0, 12)}`));
    const same = byId(releaseCheck({ root, only: ["branch"], commit: head, ...deps() }));
    assert.equal(same.branch.status, "pass", same.branch.detail);
    assert.match(same.branch.detail, /the accepted commit/);
    assert.match(parseReleaseArgs(["check", "--commit", "abc"]).error, /full 40-character/);
  });
});

describe("the read-only git runner", () => {
  it("refuses every git subcommand that could write a ref, a commit or a remote", () => {
    const git = readOnlyGit(tmpdir());
    for (const sub of ["tag", "commit", "push", "update-ref", "fetch", "checkout", "reset", "stash", "config"]) {
      assert.throws(() => git([sub]), /doesn't run git/);
    }
  });

  it("runs git with optional locks, prompts and lazy fetches off", () => {
    let env;
    const git = readOnlyGit(tmpdir(), { run: (cmd, args, opts) => ((env = opts.env), { status: 0, stdout: "" }) });
    git(["status", "--porcelain"]);
    assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    // A partial clone's promisor remote is never contacted: status fails rather than fetching.
    assert.equal(env.GIT_NO_LAZY_FETCH, "1");
  });

  it("allows config only as a single --get", () => {
    const calls = [];
    const git = readOnlyGit(tmpdir(), { run: (cmd, args) => (calls.push([cmd, ...args]), { status: 0, stdout: "x" }) });
    assert.deepEqual(git(["config", "--get", "user.signingkey"]), { status: 0, stdout: "x" });
    assert.deepEqual(calls, [
      ["git", "--no-replace-objects", "-c", "core.fsmonitor=false", "config", "--get", "user.signingkey"],
    ]);
    for (const args of [
      ["config", "user.signingkey", "x"],
      ["config", "--get"],
      ["config", "--get", "a", "b"],
      ["config", "--unset", "a"],
    ]) {
      assert.throws(() => git(args), /doesn't run git/);
    }
  });

  it("release.mjs and pack.mjs use no network module and run only read-only git, npm pack and npm sbom", () => {
    const source = (file) => readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");
    const release = source("release.mjs");
    const pack = source("pack.mjs");
    for (const text of [release, pack]) {
      assert.doesNotMatch(text, /node:(https?|http2|net|tls|dgram|dns)\b|\bfetch\(/);
    }
    assert.doesNotMatch(
      release,
      /import \{[^}]*\b(api|downloadAsset|ghAttestationVerify)\b[^}]*\} from "\.\/github\.mjs"/
    );
    // One process call in release.mjs, behind readOnlyGit's allow-list.
    const calls = /(?<![.\w])(spawnSync|execFileSync|execSync|spawn|exec|fork|run)\(\S*/g;
    assert.deepEqual(release.match(calls), ['run("git",']);
    // pack.mjs runs npm only, through one helper: `npm pack` and `npm sbom`. The program is npm,
    // or on Windows npm's own npm-cli.js run by this Node (npmCommand).
    assert.deepEqual(pack.match(calls), ["execFileSync(command.file,"]);
    assert.deepEqual(pack.match(/\bexecNpm\(\S*/g), ["execNpm(args,", "execNpm(args,", "execNpm(args,"]);
    assert.deepEqual(pack.match(/\bfile: [^,]+/g), ['file: "npm"', "file: process.execPath"]);
    assert.deepEqual(pack.match(/\bnpm\((\[\S*|\w+)/g), ["npm(args", 'npm(["pack",', "npm(NPM_SBOM_ARGS"]);
  });
});

describe("ci-kit release check in a git repository", () => {
  const repos = [];
  after(() => {
    for (const repo of repos) rmSync(repo.dir, { recursive: true, force: true });
  });
  const make = (options) => {
    const repo = releasableRepo(options);
    repos.push(repo);
    return repo;
  };

  it("passes a releasable checkout, offline, and creates no tag, ref, commit or push", () => {
    const repo = make();
    const before = snapshot(repo);
    const summaryPath = join(repo.dir, "summary.md");
    const result = cli(repo.root, [], { GITHUB_STEP_SUMMARY: summaryPath });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(readFileSync(summaryPath, "utf8"), /\| pack-reproducible \| pass \|/);
    for (const [id] of CHECKS) assert.match(result.stdout, new RegExp(`\\| ${id} \\| pass \\|`));
    assert.match(result.stdout, /Ready: all 12 check\(s\) passed\./);
    assert.deepEqual(snapshot(repo), before);
    assert.equal(before.tags, "");
    assert.equal(before.originRefs, "");
  });

  it("fails each unready state, exits 1, and still changes no ref", () => {
    const repo = make({ changelog: `${CHANGELOG.replace("## Unreleased\n", "## Unreleased\n\n- not moved\n")}` });
    repo.git("tag", "v1.0.0");
    repo.git("checkout", "-q", "-b", "topic");
    writeFileSync(join(repo.root, "lib", "extra.js"), "export default 2;\n");
    repo.git("add", ".");
    repo.git("commit", "-qm", "not on main");
    writeFileSync(join(repo.root, "untracked.txt"), "x\n");
    const pkg = JSON.parse(readFileSync(join(repo.root, "package.json"), "utf8"));
    writeFileSync(join(repo.root, "package.json"), JSON.stringify({ ...pkg, files: ["lib/", "missing/"] }));

    const before = snapshot(repo);
    const result = cli(repo.root, ["--tag", "v1.0.0"]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    for (const id of ["unreleased", "clean-tree", "branch", "tag-absent", "pack-files"]) {
      assert.match(result.stdout, new RegExp(`\\| ${id} \\| FAIL \\|`), id);
    }
    for (const id of ["version", "changelog", "changelog-date", "pack-reproducible"]) {
      assert.match(result.stdout, new RegExp(`\\| ${id} \\| pass \\|`), id);
    }
    assert.deepEqual(snapshot(repo), before);

    const wrong = cli(repo.root, ["--tag", "v9.9.9", "--only", "version"]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stdout, /\| version \| FAIL \| tag v9\.9\.9 doesn't name package\.json version 1\.0\.0 \|/);
    assert.deepEqual(snapshot(repo), before);
  });

  it("exits 2 on a usage error, with the message and synopsis on stderr and nothing on stdout (2.0)", () => {
    const repo = make();
    const run = cli(repo.root, ["--publish", "now"]);
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^ci-kit release: /);
    assert.match(run.stderr, /usage: ci-kit release check/);
  });

  it("reports an option the other commands share the same way: a valueless --root is its own usage error (#138 review)", () => {
    // The CLI used to read --root, --config and --config-source for every command before it
    // dispatched, so `release check --root` was an ::error on stdout with exit 1.
    const repo = make();
    const valueless = cli(repo.root, ["--root"]);
    assert.equal(valueless.status, 2);
    assert.equal(valueless.stdout, "");
    assert.match(valueless.stderr, /^ci-kit release: --root needs a value\nusage: ci-kit release check/);
    for (const option of ["--config", "--config-source"]) {
      const unknown = cli(repo.root, [option]);
      assert.equal(unknown.status, 2, option);
      assert.equal(unknown.stdout, "", option);
      assert.match(unknown.stderr, /^ci-kit release: unknown argument\n/, option);
    }
  });
});

/** The release workflow's "Check the tag" step before it called ci-kit, verbatim. */
const OLD_TAG_CHECK = `
version="$(node -p 'require("./package.json").version')"
if [ "$TAG" != "v$version" ]; then
  echo "::error::Tag $TAG doesn't match package.json version $version."
  exit 1
fi
if ! git merge-base --is-ancestor "$GITHUB_SHA" origin/main; then
  echo "::error::Tag $TAG isn't on main."
  exit 1
fi
if ! grep -q "^## $version " CHANGELOG.md; then
  echo "::error::CHANGELOG.md has no section for $version."
  exit 1
fi
`;

describe("the release workflow's tag check", () => {
  const repos = [];
  after(() => {
    for (const repo of repos) rmSync(repo.dir, { recursive: true, force: true });
  });

  const workflow = readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "release.yml"), "utf8");

  it("runs ci-kit release check with the checks that hold for a pushed tag", () => {
    assert.match(
      workflow,
      /run: node bin\/ci-kit\.mjs release check --tag "\$TAG" --branch origin\/main --only version,changelog,branch\n/
    );
  });

  it("checks the SBOM it attaches with the shared SBOM check, against the tarball it packed", () => {
    assert.match(
      workflow,
      /run: \|\n\s+sbom="\$\{TARBALL%\.tgz\}\.cdx\.json"\n\s+npm sbom [^\n]+ > "\$sbom"\n\s+node bin\/ci-kit\.mjs release check --only sbom --sbom "\$sbom" --tarball "\$TARBALL" --no-runtime-deps\n/
    );
  });

  // A tag checkout as actions/checkout leaves it: HEAD detached at the tag, origin/main fetched.
  const cases = [
    ["a release", {}, "v1.0.0", true],
    ["a tag that names another version", {}, "v1.0.1", false],
    ["a malformed tag", {}, "vnext", false],
    ["a commit that isn't on main", { offMain: true }, "v1.0.0", false],
    // #110: v1.7.0 tagged the release pull request's head, which main has only as a merge's second parent.
    // The old shell step passed it (contained in main); the first-parent check fails it.
    ["a release pull request's head instead of its merge commit", { prHead: true, oldPasses: true }, "v1.0.0", false],
    ["the release pull request's merge commit", { prMerge: true }, "v1.0.0", true],
    ["the merge commit, accepted before main moved on", { prMerge: true, later: true }, "v1.0.0", true],
    ["no CHANGELOG section", { changelog: "# Changelog\n\n## 0.9.0 (2026-01-01)\n" }, "v1.0.0", false],
    // Only the dated-heading and Unreleased checks, which the workflow doesn't run, catch these.
    ["an undated section", { changelog: "## 1.0.0 soon\n" }, "v1.0.0", true],
    ["leftover Unreleased entries", { changelog: "## Unreleased\n- x\n\n## 1.0.0 (2026-11-28)\n" }, "v1.0.0", true],
  ];
  for (const [name, { offMain, prHead, prMerge, later, oldPasses, changelog }, tag, passes] of cases) {
    it(`decides ${name} as the shell step did`, () => {
      const repo = releasableRepo({ changelog });
      repos.push(repo);
      repo.git("push", "-q", "origin", "main");
      repo.git("fetch", "-q", "origin");
      if (offMain) {
        writeFileSync(join(repo.root, "lib", "extra.js"), "export default 2;\n");
        repo.git("add", ".");
        repo.git("commit", "-qm", "off main");
      }
      if (prHead || prMerge) {
        // A release pull request: a branch off main, merged with a merge commit as the ruleset does.
        repo.git("checkout", "-q", "-b", "release");
        writeFileSync(join(repo.root, "lib", "extra.js"), "export default 2;\n");
        repo.git("add", ".");
        repo.git("commit", "-qm", "release");
        repo.git("checkout", "-q", "main");
        writeFileSync(join(repo.root, "lib", "other.js"), "export default 3;\n");
        repo.git("add", ".");
        repo.git("commit", "-qm", "meanwhile on main");
        repo.git("merge", "-q", "--no-ff", "--no-edit", "release");
        repo.git("push", "-q", "origin", "main");
        repo.git("fetch", "-q", "origin");
        repo.git("checkout", "-q", prHead ? "release" : "main");
        if (later) {
          // main moves on after the merge the owner accepted; the tag still names that merge.
          writeFileSync(join(repo.root, "lib", "later.js"), "export default 4;\n");
          repo.git("add", ".");
          repo.git("commit", "-qm", "after the release");
          repo.git("push", "-q", "origin", "main");
          repo.git("fetch", "-q", "origin");
          repo.git("checkout", "-q", "HEAD~1");
        }
      }
      repo.git("checkout", "-q", "--detach");
      const sha = repo.git("rev-parse", "HEAD").trim();
      const env = { TAG: tag, GITHUB_SHA: sha };
      const old = spawnSync(BASH, ["-e", "-c", OLD_TAG_CHECK], {
        cwd: repo.root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...SYSTEM_ENV, ...env },
      });
      const before = snapshot(repo);
      const now = cli(repo.root, ["--tag", tag, "--branch", "origin/main", "--only", "version,changelog,branch"], {
        ...env,
        GITHUB_ACTIONS: "true",
      });
      assert.equal(old.status === 0, oldPasses ?? passes, old.stdout);
      assert.equal(now.status === 0, passes, now.stdout);
      if (!passes) assert.match(now.stdout, /^::error title=ci-kit release check::/m);
      if (prHead) assert.match(now.stdout, /only through a merge/);
      assert.deepEqual(snapshot(repo), before);
    });
  }
});
