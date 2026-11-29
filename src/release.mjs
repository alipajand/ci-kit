/**
 * `ci-kit release check`: is this checkout ready to be tagged as a release? A dry run. It reads
 * package.json and CHANGELOG.md, asks local git read-only questions (`status`, `rev-parse`,
 * `show-ref`, `merge-base --is-ancestor`) and packs the package with npm offline into a temporary
 * directory. It never creates a tag, a release or a commit, never pushes and never calls the
 * network. Tagging and publishing stay with the owner (CONTRIBUTING.md, "Releasing").
 *
 * The release workflow runs the `version`, `changelog` and `branch` checks on the pushed tag, so
 * the rules it enforces and the ones checked before tagging are the same code.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { globToRegExp } from "./glob.mjs";
import { isPlainBranch } from "./github.mjs";
import { npmPackFiles, packTwiceInTemp } from "./pack.mjs";

/** Every check, in the order the table lists them. */
export const CHECKS = [
  ["version", "package.json version and the tag agree"],
  ["changelog", "CHANGELOG.md has a section for the version"],
  ["changelog-date", "the section is headed ## X.Y.Z (YYYY-MM-DD)"],
  ["unreleased", "nothing is left under ## Unreleased"],
  ["clean-tree", "the working tree is clean"],
  ["branch", "HEAD is on the release branch"],
  ["tag-absent", "the tag doesn't exist locally yet"],
  ["pack-files", "npm pack contents match package.json files"],
  ["pack-reproducible", "two packs give the same tarball"],
];
const CHECK_IDS = CHECKS.map(([id]) => id);

export const RELEASE_USAGE =
  "usage: ci-kit release check [--root <dir>] [--tag vX.Y.Z] [--branch <name>] [--only <check,...>]";

// SemVer 2.0 without the numeric-identifier details: enough to keep anything odd out of a log.
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const OPTIONS = new Set(["--root", "--tag", "--branch", "--only"]);

/**
 * Parses the arguments after `release`. Strict: an unknown or repeated option is an error, so a
 * typo can't quietly drop a check. `--tag` isn't validated here: a malformed tag fails the
 * `version` check, without being printed.
 */
export function parseReleaseArgs(argv) {
  const [sub, ...rest] = argv;
  if (sub !== "check") return { error: "the only release command is `check`" };
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    const value = rest[i + 1];
    if (!OPTIONS.has(name)) return { error: "unknown argument" };
    if (value === undefined || value.startsWith("--")) return { error: `${name} needs a value` };
    if (name.slice(2) in options) return { error: `${name} given twice` };
    options[name.slice(2)] = value;
  }
  if (options.branch !== undefined && !isPlainBranch(options.branch)) {
    return { error: "--branch isn't a plain branch name" };
  }
  if (options.only !== undefined) {
    const only = options.only.split(",").map((id) => id.trim());
    if (only.some((id) => !CHECK_IDS.includes(id))) {
      return { error: `--only takes a comma-separated list of: ${CHECK_IDS.join(", ")}` };
    }
    options.only = [...new Set(only)];
  }
  return { options };
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The CHANGELOG.md sections: `{ heading, line, body }` for each `## ` line. */
export function changelogSections(text) {
  const sections = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.startsWith("## ")) {
      sections.push({ heading: line, line: index + 1, body: [] });
    } else if (sections.length > 0) {
      sections.at(-1).body.push(line);
    }
  }
  return sections;
}

/** Whether `YYYY-MM-DD` is a real calendar date. */
export function isCalendarDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/** The CHANGELOG checks for `version`: `changelog`, `changelog-date` and `unreleased`. */
export function checkChangelog(text, version) {
  if (text === undefined) {
    const missing = { ok: false, detail: "CHANGELOG.md can't be read" };
    return { changelog: missing, "changelog-date": missing, unreleased: missing };
  }
  const sections = changelogSections(text);
  // The release workflow's original rule: a line that starts with "## <version> ".
  const section = version === undefined ? undefined : sections.find((s) => s.heading.startsWith(`## ${version} `));
  const results = {};
  results.changelog = section
    ? { ok: true, detail: `line ${section.line}` }
    : { ok: false, detail: version === undefined ? "no valid version to look for" : `no "## ${version} " heading` };
  const dated = section && new RegExp(`^## ${escapeRe(version)} \\((\\d{4}-\\d{2}-\\d{2})\\)$`).exec(section.heading);
  results["changelog-date"] =
    dated && isCalendarDate(dated[1])
      ? { ok: true, detail: dated[1] }
      : { ok: false, detail: section ? `line ${section.line} isn't "## ${version} (YYYY-MM-DD)"` : "no section" };
  const unreleased = sections.filter((s) => /^## unreleased\b/i.test(s.heading));
  const leftover = unreleased.filter((s) => s.body.some((line) => line.trim() !== ""));
  results.unreleased =
    leftover.length === 0
      ? { ok: true, detail: unreleased.length === 0 ? "no Unreleased section" : "the Unreleased section is empty" }
      : {
          ok: false,
          detail: `line ${leftover[0].line} has entries; move them under the ${version ?? "version"} section`,
        };
  return results;
}

const hasGlob = (pattern) => /[*?[]/.test(pattern);
const normalizeEntry = (entry) => entry.replace(/^\.\//, "").replace(/^\/+/, "");

/** Whether a packed `path` is covered by one package.json `files` entry (npm's rules, simplified). */
export function entryCovers(entry, path) {
  const pattern = normalizeEntry(entry);
  if (pattern === "" || pattern === ".") return true;
  if (!hasGlob(pattern)) {
    const dir = pattern.replace(/\/+$/, "");
    return path === dir || path.startsWith(`${dir}/`);
  }
  // A glob that matches a directory takes everything under it, as in npm.
  const re = globToRegExp(pattern);
  const parts = path.split("/");
  return parts.some((_, i) => re.test(parts.slice(0, i + 1).join("/")));
}

// npm packs these whatever `files` says.
const ALWAYS_PACKED = /^(package\.json|(readme|license|licence)(\.[^/]*)?)$/i;

/**
 * Compares the paths npm packs with package.json `files`. Each packed path must be covered by an
 * entry (or be one npm always packs: package.json, README, LICENSE, `main` and `bin`), no packed
 * path may match a `!` entry, and each entry must cover at least one packed path, so a stale entry
 * or a directory that went missing shows.
 */
export function checkPackFiles(pkg, packed) {
  const files = pkg?.files;
  if (!Array.isArray(files) || files.length === 0 || files.some((entry) => typeof entry !== "string" || !entry)) {
    return { ok: false, detail: "package.json has no files list of non-empty strings, so npm would pack everything" };
  }
  const include = files.filter((entry) => !entry.startsWith("!"));
  const exclude = files.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1));
  const always = new Set(
    [pkg.main, ...(typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {}))]
      .filter((path) => typeof path === "string")
      .map(normalizeEntry)
  );
  const problems = [];
  const stray = packed.filter(
    (path) => !ALWAYS_PACKED.test(path) && !always.has(path) && !include.some((entry) => entryCovers(entry, path))
  );
  if (stray.length > 0) problems.push(`${stray.length} packed path(s) no files entry covers (${listOf(stray)})`);
  const excluded = packed.filter((path) => exclude.some((entry) => entryCovers(entry, path)));
  if (excluded.length > 0) problems.push(`${excluded.length} packed path(s) match a "!" entry (${listOf(excluded)})`);
  const unused = include.filter((entry) => !packed.some((path) => entryCovers(entry, path)));
  if (unused.length > 0) problems.push(`${unused.length} files entr(y/ies) pack nothing (${listOf(unused)})`);
  return problems.length === 0
    ? { ok: true, detail: `${packed.length} files, all covered by ${include.length} files entries` }
    : { ok: false, detail: problems.join("; ") };
}

// Paths and entries come from the repository's own files; still, keep a log line printable.
const printable = (text) => (/^[\w./@+-]+$/.test(text) ? text : JSON.stringify(text).slice(0, 80));
// One log line: an error message can't start a workflow command on a line of its own.
const oneLine = (text) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
const listOf = (items) =>
  items.slice(0, 3).map(printable).join(", ") + (items.length > 3 ? `, and ${items.length - 3} more` : "");

/**
 * A read-only git runner for `root`. Only the subcommands the check needs are allowed, so nothing
 * in this file can tag, commit or push even by mistake. Optional locks are off, so `git status`
 * doesn't even refresh the index.
 */
export function readOnlyGit(root) {
  const allowed = new Set(["status", "rev-parse", "show-ref", "merge-base"]);
  return (args) => {
    if (!allowed.has(args[0])) throw new Error(`release check doesn't run git ${args[0]}`);
    const result = spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: result.status ?? -1, stdout: result.stdout ?? "" };
  };
}

/**
 * The local ref for a branch name: refs/heads/<name>, else refs/remotes/<name> (so `origin/main`
 * works), else the name itself when it is a full `refs/` name. Never a tag that shares the name.
 */
function branchRef(git, branch) {
  const candidates = branch.startsWith("refs/") ? [branch] : [`refs/heads/${branch}`, `refs/remotes/${branch}`];
  return candidates.find((ref) => git(["show-ref", "--verify", "--quiet", ref]).status === 0);
}

function checkBranch(git, branch) {
  const head = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.status !== 0) return { ok: false, detail: "HEAD isn't a commit" };
  const sha = head.stdout.trim().slice(0, 12);
  const ref = branchRef(git, branch);
  if (!ref) return { ok: false, detail: `there is no local branch ${branch}` };
  const contained = git(["merge-base", "--is-ancestor", "HEAD", ref]);
  if (contained.status === 0) return { ok: true, detail: `HEAD ${sha} is contained in ${branch}` };
  if (contained.status === 1) return { ok: false, detail: `HEAD ${sha} isn't contained in ${branch}` };
  return { ok: false, detail: `git couldn't tell whether HEAD is contained in ${branch}` };
}

function checkCleanTree(git) {
  const status = git(["status", "--porcelain=v1", "--untracked-files=normal"]);
  if (status.status !== 0) return { ok: false, detail: "git status failed" };
  const changed = status.stdout.split("\n").filter(Boolean).length;
  return changed === 0
    ? { ok: true, detail: "no changed or untracked files" }
    : { ok: false, detail: `${changed} changed or untracked path(s); see git status` };
}

function checkTagAbsent(git, tag) {
  const found = git(["show-ref", "--verify", "--quiet", `refs/tags/${tag}`]);
  if (found.status === 1) return { ok: true, detail: `${tag} is free` };
  if (found.status === 0) return { ok: false, detail: `${tag} already exists locally` };
  return { ok: false, detail: "git show-ref failed" };
}

function readJson(path) {
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    return { error: true };
  }
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Runs the selected checks and returns `{ tag, results }`, where each result is
 * `{ id, title, ok, detail }` in table order. A check that throws fails; nothing is skipped
 * silently. `git`, `packFiles` and `packTwice` are injectable for tests.
 */
export function releaseCheck({
  root,
  tag: givenTag,
  branch = "main",
  only = CHECK_IDS,
  git = readOnlyGit(root),
  packFiles = (dir) => npmPackFiles(dir, { offline: true }),
  packTwice = (dir) => packTwiceInTemp(dir, { offline: true }),
}) {
  const pkgRead = readJson(join(root, "package.json"));
  const pkg = pkgRead.value;
  const version = typeof pkg?.version === "string" && VERSION.test(pkg.version) ? pkg.version : undefined;
  const tag = givenTag ?? (version === undefined ? undefined : `v${version}`);
  const validTag = tag !== undefined && tag.startsWith("v") && VERSION.test(tag.slice(1)) ? tag : undefined;

  let changelog;
  const changelogResults = () => (changelog ??= checkChangelog(readText(join(root, "CHANGELOG.md")), version));
  const run = {
    version() {
      if (pkgRead.error) return { ok: false, detail: "package.json can't be read" };
      if (version === undefined) return { ok: false, detail: "package.json has no semver version" };
      if (validTag === undefined) return { ok: false, detail: "the tag isn't of the form vX.Y.Z" };
      return validTag === `v${version}`
        ? { ok: true, detail: `${validTag}${givenTag === undefined ? " (from package.json)" : ""}` }
        : { ok: false, detail: `tag ${validTag} doesn't name package.json version ${version}` };
    },
    changelog: () => changelogResults().changelog,
    "changelog-date": () => changelogResults()["changelog-date"],
    unreleased: () => changelogResults().unreleased,
    "clean-tree": () => checkCleanTree(git),
    branch: () => checkBranch(git, branch),
    "tag-absent": () =>
      validTag === undefined ? { ok: false, detail: "no valid tag to look for" } : checkTagAbsent(git, validTag),
    "pack-files": () =>
      pkgRead.error ? { ok: false, detail: "package.json can't be read" } : checkPackFiles(pkg, packFiles(root)),
    "pack-reproducible"() {
      const { first, second, same } = packTwice(root);
      return same
        ? { ok: true, detail: `${first.sha256}  ${printable(first.filename)}` }
        : {
            ok: false,
            detail: `the packs differ: ${first.sha256.slice(0, 12)} and ${second.sha256.slice(0, 12)}`,
          };
    },
  };

  const results = CHECKS.filter(([id]) => only.includes(id)).map(([id, title]) => {
    try {
      return { id, title, ...run[id]() };
    } catch (error) {
      return { id, title, ok: false, detail: `couldn't check: ${oneLine(String(error?.message ?? error))}` };
    }
  });
  return { tag: validTag, results };
}

/** The report lines: a Markdown table and a verdict. */
export function renderReleaseCheck({ tag, results }, { skipped = 0 } = {}) {
  const failed = results.filter((result) => !result.ok).length;
  const cell = (text) => text.replace(/\|/g, "\\|");
  const lines = [
    `ci-kit release check${tag ? ` ${tag}` : ""} (dry run: nothing is tagged, committed, pushed or published)`,
    "",
    "| Check | Result | Detail |",
    "| --- | --- | --- |",
    ...results.map((result) => `| ${result.id} | ${result.ok ? "pass" : "FAIL"} | ${cell(result.detail)} |`),
    "",
  ];
  if (skipped > 0) lines.push(`${skipped} check(s) not selected by --only.`);
  if (failed === 0) {
    lines.push(`Ready: all ${results.length} check(s) passed.`);
  } else {
    lines.push(`Not ready: ${failed} of ${results.length} check(s) failed.`);
  }
  return { lines, failed };
}
