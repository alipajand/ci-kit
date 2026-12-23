/**
 * `ci-kit release check`: local readiness. Is this checkout ready to be tagged as a release? A dry
 * run. It reads package.json, package-lock.json, CHANGELOG.md and the docs, asks local git
 * read-only questions (`readOnlyGit`) and packs the package with npm offline into a temporary
 * directory. It never creates a tag, a release or a commit, never pushes and never calls the
 * network. Tagging and publishing stay with the owner (CONTRIBUTING.md, "Releasing").
 *
 * Remote availability, once the owner has tagged and the release workflow has published, is
 * `ci-kit release verify` (src/release-verify.mjs).
 *
 * The release workflow runs the `version`, `changelog` and `branch` checks on the pushed tag and
 * the `sbom` check on the SBOM it attaches, so those rules are the same code before and after
 * tagging.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { filterOverrides, GIT, INDEX_READ_BYTES, isPlainBranch, submoduleGitEnv } from "./github.mjs";
import { npmSbom, packTwiceInTemp, readTarball } from "./pack.mjs";
import { checkSbom } from "./sbom.mjs";
import { parseSigners, signingKeyIsExpected } from "./signature.mjs";
import { plainText } from "./encode.mjs";
import { readCheckoutFile } from "./adapters/reader.mjs";

/** Every local-readiness check, in the order the table lists them. */
export const CHECKS = [
  ["version", "package.json version and the tag agree"],
  ["changelog", "CHANGELOG.md has a section for the version"],
  ["changelog-date", "the section is headed ## X.Y.Z (YYYY-MM-DD)"],
  ["unreleased", "nothing is left under ## Unreleased"],
  ["doc-refs", "the docs' action refs name the version"],
  ["clean-tree", "the working tree is clean"],
  ["branch", "HEAD is on the release branch's first-parent history"],
  ["tag-absent", "the tag doesn't exist locally yet"],
  ["signing-key", "git signs with an expected release key"],
  ["pack-reproducible", "two packs give the same tarball"],
  ["pack-files", "the tarball holds exactly package.json files"],
  ["sbom", "the SBOM matches the tarball and the lockfile"],
];
const CHECK_IDS = CHECKS.map(([id]) => id);

/** Where the expected release signers live, unless `--signers` names another file. */
export const SIGNERS_PATH = ".github/release-signers";

export const RELEASE_USAGE = [
  "usage: ci-kit release check [--root <dir>] [--tag vX.Y.Z] [--branch <name>] [--commit <sha>] [--only <check,...>]",
  "                            [--signers <file>] [--sbom <file>] [--tarball <file>] [--no-runtime-deps] [--json]",
  "       ci-kit release verify [--root <dir>] [--tag vX.Y.Z] [--repository <owner/name>] [--branch <name>]",
  "                             [--signers <file>] [--json]",
  "       ci-kit release verify-upgrade --from <sha> --to <sha> [--root <dir>] [--repository <owner/name>]",
  "                             [--branch <name>] [--signers <file>] [--json]",
].join("\n");

// SemVer 2.0: no empty identifier, and a numeric prerelease identifier has no leading zero (build
// identifiers may have one).
const PRERELEASE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
export const VERSION = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`
);
// A release tag is `vX.Y.Z` or `vX.Y.Z-<prerelease>`, without build metadata: SemVer ignores `+…`
// when ordering, so `v1.4.0+a` and `v1.4.0+b` would be two tags for one version (and GitHub's API
// paths can't carry a `+`).
export const isReleaseTag = (tag) =>
  typeof tag === "string" && tag.startsWith("v") && !tag.includes("+") && VERSION.test(tag.slice(1));

const SUBCOMMANDS = {
  check: {
    values: ["root", "tag", "branch", "commit", "only", "signers", "sbom", "tarball"],
    flags: ["no-runtime-deps", "json"],
  },
  verify: { values: ["root", "tag", "repository", "branch", "signers"], flags: ["json"] },
  "verify-upgrade": { values: ["root", "from", "to", "repository", "branch", "signers"], flags: ["json"] },
};
const SHA = /^[0-9a-f]{40}$/;

/**
 * Parses the arguments after `release`: `{ command, options }` or `{ error }`. Strict: an unknown
 * or repeated option is an error, so a typo can't quietly drop a check. `--tag` isn't validated
 * here: a malformed tag fails the `version` check, without being printed.
 */
export function parseReleaseArgs(argv) {
  const [command, ...rest] = argv;
  const spec = Object.hasOwn(SUBCOMMANDS, command) ? SUBCOMMANDS[command] : undefined;
  if (!spec) return { error: "the release commands are check, verify and verify-upgrade" };
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i]?.startsWith("--") ? rest[i].slice(2) : undefined;
    if (spec.flags.includes(name)) {
      if (name in options) return { error: `--${name} given twice` };
      options[name] = true;
      continue;
    }
    if (!spec.values.includes(name)) return { error: "unknown argument" };
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) return { error: `--${name} needs a value` };
    if (name in options) return { error: `--${name} given twice` };
    options[name] = value;
    i++;
  }
  if (options.branch !== undefined && !isPlainBranch(options.branch)) {
    return { error: "--branch isn't a plain branch name" };
  }
  if (options.repository !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository)) {
    return { error: "--repository isn't owner/name" };
  }
  if (options.commit !== undefined && !SHA.test(options.commit)) {
    return { error: "--commit must be a full 40-character commit SHA" };
  }
  if (command === "verify-upgrade" && !(SHA.test(options.from ?? "") && SHA.test(options.to ?? ""))) {
    return { error: "--from and --to must both be full 40-character commit SHAs" };
  }
  if (command === "verify" && options.tag !== undefined && !isReleaseTag(options.tag)) {
    return { error: "--tag isn't of the form vX.Y.Z" };
  }
  if (options.only !== undefined) {
    const only = options.only.split(",").map((id) => id.trim());
    if (only.some((id) => !CHECK_IDS.includes(id))) {
      return { error: `--only takes a comma-separated list of: ${CHECK_IDS.join(", ")}` };
    }
    options.only = [...new Set(only)];
  }
  return { command, options };
}

/** The GitHub `owner/name` package.json `repository` names, or undefined. */
export function repositoryOf(pkg) {
  const url = typeof pkg?.repository === "string" ? pkg.repository : pkg?.repository?.url;
  // github.com itself, as the whole host: `notgithub.com` or `github.com.example` names another.
  const match =
    /^(?:(?:git\+)?(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      url ?? ""
    );
  if (match) return `${match[1]}/${match[2]}`;
  const short = /^(?:github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(url ?? "");
  return short ? `${short[1]}/${short[2]}` : undefined;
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

/**
 * A package.json `files` glob as a RegExp, as npm (minimatch) reads it: `**` any depth, `*` and `?`
 * within one path segment, and `[...]` a character class (`[!...]` or `[^...]` negated), which
 * never matches `/`. A `[` with no closing `]` is literal.
 */
export function filesGlob(pattern) {
  const source = pattern.endsWith("/") ? `${pattern}**` : pattern;
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "*") {
      // `**` is a globstar only as a whole path segment, as in npm's minimatch; anywhere else a
      // run of stars is one `*`, which stays inside its segment (`lib/**.js` isn't `lib/**/*.js`).
      let end = i;
      while (source[end + 1] === "*") end++;
      const whole =
        end > i && (i === 0 || source[i - 1] === "/") && (end + 1 === source.length || source[end + 1] === "/");
      if (whole && source[end + 1] === "/") {
        out += "(?:[^/]+/)*";
        i = end + 1;
      } else {
        out += whole ? ".*" : "[^/]*";
        i = end;
      }
    } else if (char === "?") {
      out += "[^/]";
    } else if (char === "[" && source.indexOf("]", i + 2) !== -1) {
      const end = source.indexOf("]", i + 2);
      let body = source.slice(i + 1, end);
      const negated = body[0] === "!" || body[0] === "^";
      if (negated) body = body.slice(1);
      body = body.replace(/[\\\]^]/g, "\\$&").replace(/\//g, "");
      out += negated ? `[^/${body}]` : body === "" ? "(?!)" : `[${body}]`;
      i = end;
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`, "s");
}

/** Whether a packed `path` is covered by one package.json `files` entry (npm's rules, simplified). */
export function entryCovers(entry, path) {
  const pattern = normalizeEntry(entry);
  if (pattern === "" || pattern === ".") return true;
  if (!hasGlob(pattern)) {
    const dir = pattern.replace(/\/+$/, "");
    return path === dir || path.startsWith(`${dir}/`);
  }
  // A glob that matches a directory takes everything under it, as in npm.
  const re = filesGlob(pattern);
  const parts = path.split("/");
  return parts.some((_, i) => re.test(parts.slice(0, i + 1).join("/")));
}

// npm packs these at the package root whatever `files` says (npm-packlist: package.json, and
// README, LICENSE, LICENCE and COPYING with any extension).
const ALWAYS_PACKED = /^(package\.json|(readme|license|licence|copying)(\.[^/]*)?)$/i;

/**
 * Compares the paths npm packs with package.json `files`. Each packed path must be covered by an
 * entry (or be one npm always packs: package.json, README, LICENSE, COPYING, `main` and `bin`), no packed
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
export const oneLine = (text) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
const listOf = (items) =>
  items.slice(0, 3).map(printable).join(", ") + (items.length > 3 ? `, and ${items.length - 3} more` : "");

const ZERO_SHA = "0".repeat(40);

/**
 * Version consistency in the docs: every `<owner>/<name>/<action>@<ref> # vX.Y.Z` in a tracked
 * Markdown file (not CHANGELOG.md, which is history) or under templates/ must carry a version
 * comment naming `version`. The ref must be the `<sha>` placeholder, or a real SHA that is the
 * commit the named tag points to locally. Placeholders that name no version pass: `<sha>` with no
 * comment (prose, not a pin anyone can copy), and the Marketplace template's `CI_KIT_SHA`, which
 * the listing's build replaces. The all-zero SHA is a placeholder too: under templates/ with
 * `# vX.Y.Z`, elsewhere (executed guide samples need a full-length SHA) with the version itself.
 * Any other pin, a real SHA above all, still needs the version and the tag's commit.
 * `files` maps a path to its text; `tagCommit(tag)` is the local commit of a tag, or undefined.
 */
export function checkDocRefs({ repository, version, files, tagCommit }) {
  if (!repository)
    return { ok: true, detail: "package.json names no GitHub repository, so there are no refs to compare" };
  if (version === undefined) return { ok: false, detail: "no valid version to compare with" };
  const [owner, name] = repository.split("/");
  const ref = new RegExp(
    `${escapeRe(owner)}/${escapeRe(name)}/[A-Za-z0-9_./-]+@([^\\s\`'"]+)(?:\\s+#\\s*(v[^\\s:,;)\`]*))?`,
    "g"
  );
  const problems = [];
  let count = 0;
  for (const [path, text] of Object.entries(files)) {
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      for (const match of line.matchAll(ref)) {
        count++;
        const [, pin, comment] = match;
        const where = `${printable(path)}:${index + 1}`;
        if (/^v\d+\.\d+\.\d+$/.test(pin)) {
          // A release tag (`@v2.1.0`), the public form: it must be this release's, and a comment
          // may only repeat it.
          if (pin !== `v${version}`) problems.push(`${where} pins ${printable(pin)}, not v${version}`);
          else if (comment !== undefined && comment !== pin)
            problems.push(`${where} names ${printable(comment)} on ${pin}`);
          continue;
        }
        if (comment === undefined) {
          const placeholder =
            pin === "<sha>" ||
            ((pin === "CI_KIT_SHA" || pin === "CI_KIT_VERSION") && path.startsWith("docs/marketplace/"));
          if (!placeholder) problems.push(`${where} has no "# vX.Y.Z" comment`);
        } else if (comment === "vX.Y.Z") {
          if (!path.startsWith("templates/")) problems.push(`${where} has the "vX.Y.Z" placeholder outside templates/`);
          else if (pin !== ZERO_SHA) problems.push(`${where} pins a SHA with the "vX.Y.Z" placeholder`);
        } else if (comment !== `v${version}`) {
          problems.push(`${where} names ${printable(comment)}, not v${version}`);
        } else if (pin === ZERO_SHA && !path.startsWith("templates/")) {
          // A placeholder that names the version: the reader replaces it with the release commit.
        } else if (pin !== "<sha>" && !(SHA.test(pin) && tagCommit(comment) === pin)) {
          problems.push(`${where} pins a ref that isn't the commit of ${comment} here`);
        }
      }
    }
  }
  return problems.length === 0
    ? { ok: true, detail: `${count} ref(s) name v${version} or a placeholder` }
    : {
        ok: false,
        detail: `${problems.length} ref(s) disagree: ${problems.slice(0, 3).join("; ")}${problems.length > 3 ? "; …" : ""}`,
      };
}

/** Status and verdict of a set of results. */
export function verdictOf(results) {
  const failed = results.filter((result) => result.status === "fail").length;
  const unknown = results.filter((result) => result.status === "unknown").length;
  return { failed, unknown, code: failed > 0 ? 1 : unknown > 0 ? 3 : 0 };
}

const MARK = { pass: "pass", fail: "FAIL", unknown: "not verified", note: "note" };

/** The report lines: the state it judges, a Markdown table and a verdict. */
export function renderReport({ heading, results, skipped = 0 }) {
  const { failed, unknown } = verdictOf(results);
  // Backslashes first, so a detail's own `\` can't turn the `\|` that follows into an escaped
  // backslash and a bare pipe that splits the cell.
  // Plain first: a line break or a control in a detail (it can quote the API) can't end the row.
  const cell = (text) => plainText(text).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  const lines = [
    heading,
    "",
    "| Check | Result | Detail |",
    "| --- | --- | --- |",
    ...results.map((result) => `| ${result.id} | ${MARK[result.status]} | ${cell(result.detail)} |`),
    "",
  ];
  if (skipped > 0) lines.push(`${skipped} check(s) not selected by --only.`);
  const counted = results.filter((result) => result.status !== "note").length;
  if (failed > 0) {
    lines.push(`Not ready: ${failed} of ${counted} check(s) failed${unknown > 0 ? `, ${unknown} not verified` : ""}.`);
  } else if (unknown > 0) {
    lines.push(`Not verified: ${unknown} of ${counted} check(s) couldn't be checked; none failed.`);
  } else {
    lines.push(`Ready: all ${counted} check(s) passed.`);
  }
  return { lines, failed, unknown };
}

/**
 * A read-only git runner for `root`. Only the commands the checks need are allowed (`config` only
 * as `config --get`), so nothing that uses it can tag, commit, push or move a ref even by mistake.
 * Optional locks are off, so `git status` doesn't even refresh the index; replace refs are ignored;
 * a partial clone never fetches a missing object; and `git status` runs no program a config names.
 */
export const READ_ONLY_GIT = [
  "status",
  "rev-parse",
  "show-ref",
  "merge-base",
  "rev-list",
  "ls-files",
  "cat-file",
  "config",
];

export function readOnlyGit(root, { run = spawnSync } = {}) {
  // No file-system monitor: a repository's core.fsmonitor names a program git would run.
  const git = (cwd, args, env, options = {}) =>
    run("git", [...GIT, "-c", "core.fsmonitor=false", ...args], {
      cwd,
      encoding: "utf8",
      // No lazy fetch: in a partial clone, `status` would otherwise fetch a missing object over the
      // network. Without it, a check that needs an absent object fails rather than going online.
      env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
  // What `filterOverrides` reads: config names, the index and the top directory.
  const read = (dir, args, { nested }) => {
    // GIT_CONFIG would make `git config` list another file than the ones `status` reads.
    const env = { ...(nested ? submoduleGitEnv() : process.env), GIT_CONFIG: undefined };
    const result = git(dir, args, env, { maxBuffer: INDEX_READ_BYTES });
    return result.error || result.status !== 0 ? null : result.stdout;
  };
  return (args) => {
    if (!READ_ONLY_GIT.includes(args[0]) || (args[0] === "config" && (args[1] !== "--get" || args.length !== 3))) {
      throw new Error(`release check doesn't run git ${printable(String(args[0]))}`);
    }
    // Nor a filter driver, the repository's or a submodule's, which only `status` would run (#147).
    const filters = args[0] === "status" ? filterOverrides(root, read) : [];
    if (filters === null) return { status: -1, stdout: "" };
    const result = git(root, [...filters, ...args], process.env);
    return { status: result.status ?? -1, stdout: result.stdout ?? "" };
  };
}

/**
 * The local ref for a branch name: refs/heads/<name>, else refs/remotes/<name> (so `origin/main`
 * works), else the name itself when it is a full refs/heads/ or refs/remotes/ name. Never a tag,
 * whether it shares the name or is named in full.
 */
function branchRef(git, branch) {
  const candidates = /^refs\/(heads|remotes)\//.test(branch)
    ? [branch]
    : branch.startsWith("refs/")
      ? []
      : [`refs/heads/${branch}`, `refs/remotes/${branch}`];
  return candidates.find((ref) => git(["show-ref", "--verify", "--quiet", ref]).status === 0);
}

/**
 * HEAD must be a commit the branch itself pointed to: on its first-parent history, not only
 * contained in it. A pull request's head is contained in `main` once it merges (the merge's second
 * parent), but the commit `main` accepted is the merge; v1.7.0 was tagged on the head (#110). With
 * `commit`, HEAD must also be that commit, the one the owner accepted.
 */
function checkBranch(git, branch, commit) {
  const head = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.status !== 0) return { ok: false, detail: "HEAD isn't a commit" };
  const sha = head.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return { ok: false, detail: "HEAD isn't a commit" };
  const short = sha.slice(0, 12);
  if (commit !== undefined && sha !== commit) {
    return { ok: false, detail: `HEAD ${short} isn't the accepted commit ${commit.slice(0, 12)}` };
  }
  const ref = branchRef(git, branch);
  if (!ref) return { ok: false, detail: `there is no local branch ${branch}` };
  // The commit just read, not HEAD again: the row names the commit it tested.
  const contained = git(["merge-base", "--is-ancestor", sha, ref]);
  if (contained.status === 1) return { ok: false, detail: `HEAD ${short} isn't contained in ${branch}` };
  if (contained.status !== 0) {
    return { ok: false, detail: `git couldn't tell whether HEAD is contained in ${branch}` };
  }
  // Bounded, whatever the branch's length: count the first-parent commits from the tip that HEAD
  // doesn't reach, then step back that many first parents. HEAD is on the first-parent history
  // exactly when that lands on it; a merge's second parent lands on an older first parent.
  const after = git(["rev-list", "--first-parent", "--count", `^${sha}`, ref]);
  const count = after.stdout.trim();
  if (after.status !== 0 || !/^\d{1,9}$/.test(count)) {
    return { ok: false, detail: `git couldn't list ${branch}'s first-parent history` };
  }
  const landed = git(["rev-parse", "--verify", "--quiet", `${ref}~${count}^{commit}`]);
  if (landed.status !== 0 || landed.stdout.trim() !== sha) {
    return {
      ok: false,
      detail: `HEAD ${short} is in ${branch} only through a merge (a pull request's head, say), not on its first-parent history: check out the merge commit ${branch} accepted`,
    };
  }
  return {
    ok: true,
    sha,
    detail: `HEAD ${short} is on ${branch}'s first-parent history${commit === undefined ? "" : ", the accepted commit"}`,
  };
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

// A checkout file release check reads: through the bounded reader, so a link, a directory, a FIFO
// or a file past the cap is unreadable rather than followed (#106, P3).
export const RELEASE_FILE_BYTES = 16 * 1024 * 1024;

function readCheckout(root, path) {
  const text = readCheckoutFile(root, path, { maxBytes: RELEASE_FILE_BYTES });
  if (text === null) throw new Error(`there is no ${path}`);
  return text;
}

function readJson(root, path) {
  try {
    return { value: JSON.parse(readCheckout(root, path)) };
  } catch {
    return { error: true };
  }
}

function readText(root, path) {
  try {
    return readCheckout(root, path);
  } catch {
    return undefined;
  }
}

/** A file the command line names: the caller chose it, so it's read where it points. */
function readNamed(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The expected release signers: `--signers <file>` or .github/release-signers. Throws if unreadable. */
export function loadSigners(root, file) {
  const text = file === undefined ? readText(root, SIGNERS_PATH) : readNamed(resolve(root, file));
  if (text === undefined) throw new Error(`there is no ${file === undefined ? SIGNERS_PATH : "--signers file"}`);
  return parseSigners(text);
}

const toStatus = ({ ok, detail }) => ({ status: ok ? "pass" : "fail", detail });

/**
 * Runs the selected local-readiness checks and returns `{ tag, results }`, where each result is
 * `{ id, title, status, detail }` in table order and `status` is "pass" or "fail": every local
 * fact can be read, so nothing here is left unverified. A check that throws fails. `git`, `pack`
 * and `sbom` are injectable for tests.
 */
/**
 * Where git reads a `user.signingkey` file: `~/` is the home directory, and a relative path is
 * relative to the checkout git runs in (`root`), not to this process's working directory.
 */
export function signingKeyPath(root, path, home = homedir()) {
  return path.startsWith("~/") ? join(home, path.slice(2)) : resolve(root, path);
}

export function releaseCheck({
  root,
  tag: givenTag,
  branch = "main",
  commit,
  only = CHECK_IDS,
  signersFile,
  sbomFile,
  tarballFile,
  noRuntimeDependencies = false,
  git = readOnlyGit(root),
  pack = (dir) => packTwiceInTemp(dir, { offline: true }),
  sbom = (dir) => npmSbom(dir, { offline: true }),
  readFile = (path) => readFileSync(signingKeyPath(root, path), "utf8"),
}) {
  const pkgRead = readJson(root, "package.json");
  const pkg = pkgRead.value;
  const version = typeof pkg?.version === "string" && VERSION.test(pkg.version) ? pkg.version : undefined;
  const tag = givenTag ?? (version === undefined ? undefined : `v${version}`);
  const validTag = isReleaseTag(tag) ? tag : undefined;
  const needPackage = () => {
    if (pkgRead.error) throw new Error("package.json can't be read");
    return pkg;
  };

  let changelog;
  let tested;
  const changelogResults = () => (changelog ??= checkChangelog(readText(root, "CHANGELOG.md"), version));
  let packed;
  const packedOnce = () => (packed ??= pack(root));
  const tarball = () =>
    tarballFile === undefined ? packedOnce().tarball : readTarball(readFileSync(resolve(root, tarballFile)));
  const git1 = (...args) => git(args);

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
    "doc-refs"() {
      const listed = git1("ls-files", "-z");
      if (listed.status !== 0) return { ok: false, detail: "git ls-files failed" };
      const paths = listed.stdout
        .split("\0")
        .filter((path) => (/\.md$/i.test(path) && path !== "CHANGELOG.md") || path.startsWith("templates/"));
      const files = Object.fromEntries(paths.map((path) => [path, readText(root, path)]));
      const unread = paths.filter((path) => files[path] === undefined);
      if (unread.length > 0) {
        return { ok: false, detail: `${unread.length} tracked file(s) can't be read (${listOf(unread)})` };
      }
      const tagCommit = (name) => {
        const found = git1("rev-parse", "--verify", "--quiet", `refs/tags/${name}^{commit}`);
        return found.status === 0 ? found.stdout.trim() : undefined;
      };
      return checkDocRefs({ repository: repositoryOf(needPackage()), version, files, tagCommit });
    },
    "clean-tree": () => checkCleanTree(git),
    branch() {
      const checked = checkBranch(git, branch, commit);
      // The commit this check tested, not HEAD read again later: the printed tag command names it.
      tested = checked.ok ? checked.sha : undefined;
      return checked;
    },
    "tag-absent": () =>
      validTag === undefined ? { ok: false, detail: "no valid tag to look for" } : checkTagAbsent(git, validTag),
    "signing-key"() {
      const signers = loadSigners(root, signersFile);
      const value = (key) => {
        const found = git1("config", "--get", key);
        return found.status === 0 ? found.stdout.trim() : "";
      };
      return signingKeyIsExpected({
        gpgFormat: value("gpg.format"),
        signingKey: value("user.signingkey"),
        signers,
        readFile,
      });
    },
    "pack-reproducible"() {
      const { first, second, same } = packedOnce();
      return same
        ? { ok: true, detail: `${first.sha256}  ${printable(first.filename)}` }
        : { ok: false, detail: `the packs differ: ${first.sha256.slice(0, 12)} and ${second.sha256.slice(0, 12)}` };
    },
    "pack-files": () => checkPackFiles(needPackage(), tarball().paths),
    sbom() {
      const lock = readJson(root, "package-lock.json");
      if (lock.error) return { ok: false, detail: "package-lock.json can't be read" };
      const document = sbomFile === undefined ? sbom(root) : JSON.parse(readFileSync(resolve(root, sbomFile), "utf8"));
      return checkSbom({
        sbom: document,
        pkg: needPackage(),
        lock: lock.value,
        tarball: tarball(),
        noRuntimeDependencies,
      });
    },
  };

  const results = CHECKS.filter(([id]) => only.includes(id)).map(([id, title]) => {
    try {
      return { id, title, ...toStatus(run[id]()) };
    } catch (error) {
      return { id, title, status: "fail", detail: `couldn't check: ${oneLine(String(error?.message ?? error))}` };
    }
  });
  // `head` is the commit the branch check passed: undefined when it didn't run or failed, so no
  // tag command is printed for a commit nothing checked.
  return { tag: validTag, head: tested, results };
}

/** The local-readiness report lines. */
export function renderReleaseCheck({ tag, results }, { skipped = 0 } = {}) {
  return renderReport({
    heading: `ci-kit release check${tag ? ` ${tag}` : ""}: local readiness (dry run: nothing is tagged, committed, pushed or published)`,
    results,
    skipped,
  });
}
