import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runReleaseCheck } from "../src/commands.mjs";
import { packFilesFromJson } from "../src/pack.mjs";
import {
  CHECKS,
  changelogSections,
  checkChangelog,
  checkPackFiles,
  entryCovers,
  isCalendarDate,
  parseReleaseArgs,
  readOnlyGit,
  releaseCheck,
  renderReleaseCheck,
} from "../src/release.mjs";

const CLI = join(import.meta.dirname, "..", "bin", "ci-kit.mjs");
const SHA = "a".repeat(64);
const CHANGELOG = "# Changelog\n\n## Unreleased\n\n## 1.0.0 (2026-11-28)\n\n- First release.\n";
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
// Any registry or proxy request would fail: the check must not need one.
const NO_NETWORK = {
  npm_config_registry: "http://127.0.0.1:9/",
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
  NO_PROXY: "",
};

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
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  execFileSync("git", ["init", "-q", "--bare", origin], { env: { ...process.env, ...GIT_ENV } });
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  git("remote", "add", "origin", origin);
  git("add", ".");
  git("commit", "-qm", "1.0.0");
  return { dir, root, origin, git };
}

/** Everything a tag, commit, push or ref change would alter, in the work tree and in origin. */
function snapshot({ root, origin, git }) {
  const bare = (...args) => execFileSync("git", ["--git-dir", origin, ...args], { encoding: "utf8" });
  return {
    refs: git("for-each-ref", "--format=%(refname) %(objectname)"),
    tags: git("tag", "--list"),
    head: git("rev-parse", "HEAD"),
    symbolic: spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: root, encoding: "utf8" }).stdout,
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

function cli(root, args = [], env = {}) {
  return spawnSync(process.execPath, [CLI, "release", "check", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...GIT_ENV, ...NO_NETWORK, ...env },
  });
}

describe("release check arguments", () => {
  it("accepts the known options", () => {
    assert.deepEqual(parseReleaseArgs(["check"]), { options: {} });
    assert.deepEqual(
      parseReleaseArgs(["check", "--tag", "v1.0.0", "--branch", "origin/main", "--only", "version, branch,version"]),
      { options: { tag: "v1.0.0", branch: "origin/main", only: ["version", "branch"] } }
    );
  });

  it("refuses other subcommands and unknown, repeated, valueless or bad options", () => {
    assert.match(parseReleaseArgs([]).error, /only release command/);
    assert.match(parseReleaseArgs(["tag"]).error, /only release command/);
    assert.match(parseReleaseArgs(["check", "--push"]).error, /unknown argument/);
    assert.match(parseReleaseArgs(["check", "--tag"]).error, /needs a value/);
    assert.match(parseReleaseArgs(["check", "--tag", "--only"]).error, /needs a value/);
    assert.match(parseReleaseArgs(["check", "--tag", "v1", "--tag", "v2"]).error, /given twice/);
    assert.match(parseReleaseArgs(["check", "--branch", "../main"]).error, /plain branch/);
    assert.match(parseReleaseArgs(["check", "--only", "version,publish"]).error, /comma-separated list/);
  });

  it("exits 2 on a usage error without echoing the input", () => {
    const log = capture();
    assert.equal(runReleaseCheck({ argv: ["check", "--branch", "$(evil)"], root: ".", out: log.out }), 2);
    assert.ok(!log.text().includes("evil"), log.text());
    assert.match(log.text(), /usage: ci-kit release check/);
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

  it("passes when every packed path is covered and every entry packs something", () => {
    const pkg = { files: ["lib/", "index.js"], main: "index.js", bin: { x: "./bin/x.js" } };
    const result = checkPackFiles(pkg, ["package.json", "README.md", "LICENSE", "lib/a.js", "index.js", "bin/x.js"]);
    assert.ok(result.ok, result.detail);
    assert.ok(checkPackFiles({ files: ["lib/"], bin: "cli.js" }, ["lib/a.js", "cli.js"]).ok);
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

  it("reads npm's --dry-run --json in both shapes", () => {
    const files = [{ path: "package.json" }, { path: "lib/a.js" }];
    assert.deepEqual(packFilesFromJson(JSON.stringify([{ files }])), ["package.json", "lib/a.js"]);
    assert.deepEqual(packFilesFromJson(JSON.stringify({ fixture: { files } })), ["package.json", "lib/a.js"]);
    assert.throws(() => packFilesFromJson("[]"), /exactly one package/);
    assert.throws(() => packFilesFromJson(JSON.stringify([{ files: [{}] }])), /without a path/);
  });
});

describe("release check with injected git and npm", () => {
  let root;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "ci-kit-release-unit-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", files: ["lib/"] }));
    writeFileSync(join(root, "CHANGELOG.md"), CHANGELOG);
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
      return { status: 128, stdout: "" };
    };
  const deps = (over) => ({
    git: fakeGit(over),
    packFiles: () => ["package.json", "lib/a.js"],
    packTwice: () => ({
      first: { filename: "p-1.0.0.tgz", sha256: SHA },
      second: { filename: "p-1.0.0.tgz", sha256: SHA },
      same: true,
    }),
  });
  const byId = (report) => Object.fromEntries(report.results.map((r) => [r.id, r]));

  it("passes every check for a ready checkout and lists them in order", () => {
    const report = releaseCheck({ root, ...deps() });
    assert.equal(report.tag, "v1.0.0");
    assert.deepEqual(
      report.results.map((r) => r.id),
      CHECKS.map(([id]) => id)
    );
    assert.ok(
      report.results.every((r) => r.ok),
      JSON.stringify(report.results)
    );
  });

  it("fails each git check on its own answer, and fails closed on an unexpected one", () => {
    const fail = (over) => byId(releaseCheck({ root, tag: "v1.0.0", ...deps(over) }));
    assert.ok(
      !fail({ "status --porcelain=v1 --untracked-files=normal": { status: 0, stdout: " M a\n?? b\n" } })["clean-tree"]
        .ok
    );
    assert.ok(
      !fail({ "status --porcelain=v1 --untracked-files=normal": { status: 128, stdout: "" } })["clean-tree"].ok
    );
    assert.ok(!fail({ "merge-base --is-ancestor HEAD refs/heads/main": { status: 1, stdout: "" } }).branch.ok);
    assert.match(
      fail({ "merge-base --is-ancestor HEAD refs/heads/main": { status: 128, stdout: "" } }).branch.detail,
      /couldn't tell/
    );
    assert.match(fail({ "rev-parse --verify --quiet HEAD^{commit}": { status: 1, stdout: "" } }).branch.detail, /HEAD/);
    assert.match(
      fail({ "show-ref --verify --quiet refs/heads/main": { status: 1, stdout: "" } }).branch.detail,
      /no local/
    );
    assert.ok(!fail({ "show-ref --verify --quiet refs/tags/v1.0.0": { status: 0, stdout: "" } })["tag-absent"].ok);
    assert.ok(!fail({ "show-ref --verify --quiet refs/tags/v1.0.0": { status: 128, stdout: "" } })["tag-absent"].ok);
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
    assert.ok(report.branch.ok, report.branch.detail);
    assert.ok(seen.includes("merge-base --is-ancestor HEAD refs/remotes/origin/main"), seen.join("\n"));
    assert.ok(!seen.some((line) => line.includes("refs/tags/")), seen.join("\n"));
  });

  it("fails the version check for a wrong or malformed tag without printing a malformed one", () => {
    assert.match(byId(releaseCheck({ root, tag: "v1.0.1", ...deps() })).version.detail, /doesn't name/);
    const odd = byId(releaseCheck({ root, tag: "v1.0.0\n::error::x", ...deps() }));
    assert.ok(!odd.version.ok && !odd["tag-absent"].ok);
    assert.ok(!JSON.stringify(odd).includes("::error::x"));
  });

  it("fails closed when packing fails or the packs differ", () => {
    const broken = byId(
      releaseCheck({
        root,
        ...deps(),
        packFiles: () => {
          throw new Error("npm not found");
        },
        packTwice: () => ({
          first: { filename: "p-1.0.0.tgz", sha256: SHA },
          second: { filename: "p-1.0.0.tgz", sha256: "c".repeat(64) },
          same: false,
        }),
      })
    );
    assert.match(broken["pack-files"].detail, /couldn't check: npm not found/);
    assert.match(broken["pack-reproducible"].detail, /the packs differ/);
  });

  it("fails what it can't read: package.json and its version", () => {
    const empty = mkdtempSync(join(tmpdir(), "ci-kit-release-empty-"));
    try {
      const none = byId(releaseCheck({ root: empty, ...deps() }));
      assert.match(none.version.detail, /can't be read/);
      assert.match(none["pack-files"].detail, /can't be read/);
      assert.match(none.changelog.detail, /can't be read/);
      writeFileSync(join(empty, "package.json"), JSON.stringify({ version: "latest" }));
      assert.match(byId(releaseCheck({ root: empty, ...deps() })).version.detail, /no semver version/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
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

  it("prints a table, an Actions error per failure and no tagging hint when a check fails", () => {
    const log = capture();
    const code = runReleaseCheck({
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
    assert.match(log.text(), /Not ready: \d+ of 9 check\(s\) failed\./);
    assert.ok(!log.text().includes("Tagging is yours"));
  });

  it("names the owner's tagging commands, without running them, when everything passes", () => {
    const log = capture();
    assert.equal(
      runReleaseCheck({ argv: ["check"], root, env: {}, out: log.out, writeSummary: () => {}, checks: deps() }),
      0
    );
    assert.match(log.text(), /Ready: all 9 check\(s\) passed\./);
    assert.match(log.text(), /Tagging is yours: git tag -s v1\.0\.0/);
    assert.ok(!log.text().includes("::error"));
  });
});

describe("the read-only git runner", () => {
  it("refuses every git subcommand that could write a ref, a commit or a remote", () => {
    const git = readOnlyGit(tmpdir());
    for (const sub of ["tag", "commit", "push", "update-ref", "fetch", "checkout", "reset", "stash", "config"]) {
      assert.throws(() => git([sub]), /doesn't run git/);
    }
  });

  it("release.mjs and pack.mjs use no network module and run only read-only git and npm pack", () => {
    const source = (file) => readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");
    const release = source("release.mjs");
    const pack = source("pack.mjs");
    for (const text of [release, pack]) {
      assert.doesNotMatch(text, /node:(https?|http2|net|tls|dgram|dns)\b|\bfetch\(/);
    }
    assert.doesNotMatch(release, /import \{[^}]*\bapi\b[^}]*\} from "\.\/github\.mjs"/);
    // One process call in release.mjs, behind readOnlyGit's allow-list.
    assert.deepEqual(release.match(/(?<![.\w])(spawnSync|execFileSync|execSync|spawn|exec|fork)\(\S*/g), [
      'spawnSync("git",',
    ]);
    // pack.mjs runs npm only, and only `npm pack`.
    assert.deepEqual(pack.match(/(?<![.\w])(spawnSync|execFileSync|execSync|spawn|exec|fork)\(\S*/g), [
      'execFileSync("npm",',
      'execFileSync("npm",',
    ]);
    assert.deepEqual(pack.match(/\bnpm\(\[\S*/g), ['npm(["pack",', 'npm(["pack",']);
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
    assert.match(result.stdout, /Ready: all 9 check\(s\) passed\./);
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

  it("exits 2 on a usage error", () => {
    const repo = make();
    assert.equal(cli(repo.root, ["--publish", "now"]).status, 2);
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

  // A tag checkout as actions/checkout leaves it: HEAD detached at the tag, origin/main fetched.
  const cases = [
    ["a release", {}, "v1.0.0", true],
    ["a tag that names another version", {}, "v1.0.1", false],
    ["a malformed tag", {}, "vnext", false],
    ["a commit that isn't on main", { offMain: true }, "v1.0.0", false],
    ["no CHANGELOG section", { changelog: "# Changelog\n\n## 0.9.0 (2026-01-01)\n" }, "v1.0.0", false],
    // Only the dated-heading and Unreleased checks, which the workflow doesn't run, catch these.
    ["an undated section", { changelog: "## 1.0.0 soon\n" }, "v1.0.0", true],
    ["leftover Unreleased entries", { changelog: "## Unreleased\n- x\n\n## 1.0.0 (2026-11-28)\n" }, "v1.0.0", true],
  ];
  for (const [name, { offMain, changelog }, tag, passes] of cases) {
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
      repo.git("checkout", "-q", "--detach");
      const sha = repo.git("rev-parse", "HEAD").trim();
      const env = { TAG: tag, GITHUB_SHA: sha };
      const old = spawnSync("bash", ["-e", "-c", OLD_TAG_CHECK], {
        cwd: repo.root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...env },
      });
      const before = snapshot(repo);
      const now = cli(repo.root, ["--tag", tag, "--branch", "origin/main", "--only", "version,changelog,branch"], {
        ...env,
        GITHUB_ACTIONS: "true",
      });
      assert.equal(old.status === 0, passes, old.stdout);
      assert.equal(now.status === 0, passes, now.stdout);
      if (!passes) assert.match(now.stdout, /^::error title=ci-kit release check::/m);
      assert.deepEqual(snapshot(repo), before);
    });
  }
});
