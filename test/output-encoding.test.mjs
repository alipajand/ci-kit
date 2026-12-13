/**
 * Changed paths are the pull request's to choose, and they reach the plan's reason, the log, the
 * job summary, the outputs, the evidence and `ci-kit explain`. Each of those is encoded where it
 * leaves ci-kit (src/encode.mjs); inside, every path stays exactly as git reports it. These tests
 * plan pull requests whose file names hold line breaks, workflow commands, terminal escapes,
 * Unicode separators and Markdown, and check both halves: nothing reaches a sink in a form the
 * runner, a terminal or a Markdown renderer acts on, and the plan, the jobs and the evidence are
 * the ones the same change with plain names gets.
 *
 * The hostile names live only in git objects (hash-object, a temporary index, commit-tree), never
 * in the working tree, so the test runs on every file system, Windows included.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LEGACY_CONFIG_NOTICE } from "../src/config.mjs";
import { changesOf, parseEvidence } from "../src/evidence.mjs";
import { run } from "./cli.mjs";
import { outputFileText, plainText } from "../src/encode.mjs";
import { runMigrate } from "../src/migrate.mjs";
import { capture } from "./cli-helpers.mjs";
import { FIXTURE } from "./helpers.mjs";
import { outputsOf, parseOutputFile, runnerCommands, runnerLines } from "./runner.mjs";

/**
 * File names a contributor can commit, one per thing an output boundary must not act on. Git for
 * Windows reads a `\` in an index path as a directory separator and drops the name, so a Windows
 * run leaves out the one name that holds it; the Linux and macOS runs cover it.
 */
const HOSTILE = [
  "line\n::set-output name=mode::skip",
  "cr\r::add-mask::true",
  "crlf\r\n::stop-commands::x",
  "a##[add-mask]true",
  "legacy ##[set-output name=mode;]skip",
  "pct%0A::error::forged",
  "\u001b]0;title\u0007\u001b[2J\u001b[31mred",
  "osc8 \u001b]8;;https:example.com\u001b\\link\u001b]8;;\u001b\\",
  "c1 \u009b31m",
  "sep\u2028::warning::x\u2029para",
  "bidi\u202eexe.txt",
  "isolate\u2066x\u2069",
  "[link](javascript:alert(1)) <img src=x onerror=alert(1)>",
  "# heading | cell |",
  "tab\tand  spaces",
  "  ::debug::leading",
  "é ünïcødé 日本",
].filter((name) => process.platform !== "win32" || !name.includes("\\"));

const CLI = join(import.meta.dirname, "../bin/ci-kit.mjs");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

/**
 * The fixture repository with a pull request that adds `paths` (each holding its own name),
 * checked out as GitHub checks out a pull request: detached at the merge of the head into the
 * base. Only HEAD moves; the working tree stays at the base, which ci-kit reads for manifests.
 */
function hostileCheckout(paths) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-enc-"));
  cpSync(FIXTURE, root, { recursive: true });
  const index = join(root, ".git-hostile-index");
  const git = (args, { input, env = {} } = {}) =>
    execFileSync("git", ["-c", "core.protectNTFS=false", "-c", "core.protectHFS=false", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...GIT_ENV, ...env },
      input,
    }).trim();
  git(["init", "-q", "-b", "develop"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["add", "."]);
  git(["commit", "-qm", "base"]);
  const base = git(["rev-parse", "HEAD"]);
  const own = { GIT_INDEX_FILE: index };
  git(["read-tree", base], { env: own });
  const records = paths.map((path) => `100644 ${git(["hash-object", "-w", "--stdin"], { input: path })}\t${path}\0`);
  git(["update-index", "-z", "--index-info"], { input: records.join(""), env: own });
  const tree = git(["write-tree"], { env: own });
  rmSync(index);
  const head = git(["commit-tree", tree, "-p", base, "-m", "change"]);
  const merge = git(["commit-tree", tree, "-p", base, "-p", head, "-m", "merge"]);
  git(["update-ref", "--no-deref", "HEAD", merge]);
  // Git ignores a path it won't store (with a warning, not an error): the change holds every one.
  const committed = git(["diff", "--name-only", "-z", "--no-renames", base, head]).split("\0").filter(Boolean);
  assert.deepEqual(committed, gitOrder(paths), "git committed every path as given");
  const env = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: "acme/repo",
    GITHUB_RUN_ID: "1001",
    GITHUB_WORKFLOW_REF: "acme/repo/.github/workflows/ci.yml@refs/pull/7/merge",
    GITHUB_WORKFLOW_SHA: merge,
    GITHUB_SHA: merge,
    GITHUB_JOB: "changes",
    GITHUB_RUN_ATTEMPT: "1",
  };
  // No pull request number: the merge-conflict lookup (an API call) is skipped.
  const payload = { pull_request: { draft: false, base: { ref: "develop", sha: base }, head: { sha: head } } };
  return { root, base, head, merge, env, payload };
}

const plan = (s) => run("plan", s.root, { payload: s.payload, env: s.env, args: ["--config-source", "base"] });

/** Paths in git's order (bytes), as the plan lists them in its reason. */
const gitOrder = (paths) => [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

/** The judge's needs for a run that followed the plan's `outputs`. */
function needsFor(outputs) {
  const planOutputs = { mode: outputs.mode, reason: outputs.reason, evidence: outputs.evidence };
  const needs = { build: { result: outputs.mode === "markdown" ? "skipped" : "success" } };
  for (const [job, runs] of Object.entries(JSON.parse(outputs.jobs))) {
    planOutputs[job] = String(runs);
    needs[job] = { result: runs ? "success" : "skipped" };
  }
  return {
    changes: { result: "success", outputs: planOutputs },
    ...needs,
    e2e: { result: "skipped" },
    "release-gate": { result: "skipped" },
  };
}

const judge = (s, outputs) =>
  run("result", s.root, {
    payload: s.payload,
    env: { ...s.env, NEEDS: JSON.stringify(needsFor(outputs)) },
    args: ["--config-source", "base", "--plan-evidence", "recompute"],
  });

/** Characters a terminal, a log viewer or the runner acts on. None may reach a text sink raw. */
const ACTIVE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The workflow commands ci-kit itself writes in these runs (the fixture keeps a disabled key, and
 * without a pull request number the conflict lookup is skipped). Any other command came from data.
 */
const OWN_COMMANDS = [
  { name: "warning", data: /^"remerge" is disabled since ci-kit / },
  // The fixture's config has no version key: the 1.x deprecation notice (#44), word for word,
  // with the sentence config-source base adds, for these runs' config path.
  {
    name: "notice",
    data: new RegExp(
      `^${escape(LEGACY_CONFIG_NOTICE)}(${escape(
        ` The plan reads the base's copy of .github/ci-kit.json, so "version" added by this change applies once it's merged.`
      )})?$`
    ),
  },
  {
    name: "warning",
    data: /^Couldn't tell whether the pull request conflicts \(not a pull request\); planning as usual\.$/,
  },
];

/** Checks text bound for the log: no active character, no command marker but ci-kit's own commands. */
function assertInertLog(text) {
  assert.doesNotMatch(text, ACTIVE, "an active character reached the log");
  for (const line of runnerLines(text)) assert.doesNotMatch(line, /##\[/, `a legacy command marker: ${line}`);
  for (const command of runnerCommands(text)) {
    assert.ok(
      OWN_COMMANDS.some((own) => own.name === command.name && own.data.test(command.data)),
      `a workflow command from data: ${JSON.stringify(command)}`
    );
  }
}

describe("output encoding: hostile changed paths (v1.5.0)", () => {
  it("plans hostile names in a workspace exactly as plain names, and keeps them in the evidence", () => {
    const hostile = HOSTILE.map((name) => `apps/api/${name}`);
    const plain = HOSTILE.map((_, at) => `apps/api/file-${at}.ts`);
    const h = hostileCheckout(hostile);
    const p = hostileCheckout(plain);
    const a = plan(h);
    const b = plan(p);
    assert.equal(a.status, 0, a.stdout);
    assert.equal(b.status, 0, b.stdout);
    // Required job selection and the reason: the same.
    assert.equal(a.outputs.mode, "impact");
    assert.equal(a.outputs.mode, b.outputs.mode);
    assert.equal(a.outputs.jobs, b.outputs.jobs);
    assert.equal(a.outputs.reason, b.outputs.reason);
    // The evidence digests the names as git reports them, not as any log shows them.
    const evidence = parseEvidence(a.outputs.evidence).evidence;
    assert.deepEqual(evidence.changes, changesOf(hostile));
    assert.notDeepEqual(evidence.changes, changesOf(hostile.map((path) => path.replace(ACTIVE, "?"))));
    assertInertLog(a.stdout);
    // The judge recomputes the same plan from the same names and accepts the run.
    const verdict = judge(h, a.outputs);
    assert.equal(verdict.status, 0, verdict.stdout);
    assert.match(verdict.stdout, /^Recomputed: impact; the plan covers it\.$/m);
    assertInertLog(verdict.stdout);
  });

  it("keeps unplaced hostile names in the reason output, inert in the log and the summary", () => {
    const hostile = [...HOSTILE.map((name) => `unmapped/${name}`), "apps/api/a.ts"];
    const s = hostileCheckout(hostile);
    const result = plan(s);
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.outputs.mode, "full");
    assert.ok(Object.values(JSON.parse(result.outputs.jobs)).every(Boolean), "full runs every job");
    // The reason output is one line of plain text, as documented: no line break, control or
    // command marker from a name reaches it.
    const unplaced = gitOrder(hostile.slice(0, -1));
    const reason = `outside any mapped path: ${unplaced.slice(0, 5).join(", ")}, …`;
    assert.equal(result.outputs.reason, plainText(reason));
    assert.doesNotMatch(result.outputs.reason, ACTIVE);
    assert.doesNotMatch(result.outputs.reason, /[\r\n]|##\[/);
    // A workflow that echoes it into its own $GITHUB_OUTPUT, as one line, gets one key (#77 review).
    assert.deepEqual(parseOutputFile(`reason=${result.outputs.reason}\n`), [["reason", result.outputs.reason]]);
    // The runner reads no key from inside it: just the five ci-kit writes.
    assert.deepEqual(Object.keys(result.outputs).sort(), ["evidence", "evidence-digest", "jobs", "mode", "reason"]);
    assertInertLog(result.stdout);
    assert.match(
      result.stdout,
      /^mode=full \(outside any mapped path: unmapped\/\?\]0;title\?\?\[2J\?\[31mred, unmapped\/  ::debug/m
    );
    // The summary: no active character, no link, image, tag or heading from a name.
    assert.doesNotMatch(result.summary, ACTIVE);
    assert.doesNotMatch(result.summary, /\]\(javascript|<img|^# heading/m);
    const verdict = judge(s, result.outputs);
    assert.equal(verdict.status, 0, verdict.stdout);
    assertInertLog(verdict.stdout);
  });

  it("keeps hostile Markdown names in a Markdown-only plan, inert in the log", () => {
    const hostile = HOSTILE.slice(0, 8).map((name) => `notes/${name}.md`);
    const s = hostileCheckout(hostile);
    const result = plan(s);
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.outputs.mode, "markdown");
    assert.equal(result.outputs.reason, plainText(`Markdown only: ${gitOrder(hostile).slice(0, 5).join(", ")}, …`));
    assert.match(result.outputs.reason, /\?\?::stop-commands/);
    assert.doesNotMatch(result.outputs.reason, /[\r\n]/);
    assertInertLog(result.stdout);
    assert.doesNotMatch(result.summary, ACTIVE);
  });

  it("reads the reason back on a Windows runner too", () => {
    const s = hostileCheckout(HOSTILE.slice(0, 3).map((name) => `unmapped/${name}`));
    const result = plan(s);
    // The same outputs written for a Windows runner, which ends a line at CR LF as well: the same
    // values, no forged key.
    const windows = outputFileText(result.outputs, { windows: true });
    assert.deepEqual(outputsOf(windows, { windows: true }), result.outputs);
  });

  it("explain: inert text, exact JSON", () => {
    const hostile = HOSTILE.map((name) => `unmapped/${name}`);
    const s = hostileCheckout(hostile);
    const explain = (...args) =>
      spawnSync(process.execPath, [CLI, "explain", "--root", s.root, "--base", s.base, "--head", s.head, ...args], {
        encoding: "utf8",
      });
    const text = explain();
    assert.equal(text.status, 0, text.stderr);
    assertInertLog(text.stdout);
    assert.match(text.stdout, /^unplaced unmapped\/a#\?\[add-mask\]true: /m);
    const json = explain("--json");
    assert.equal(json.status, 0, json.stderr);
    assertInertLog(json.stdout);
    const document = JSON.parse(json.stdout);
    const found = JSON.stringify(document);
    for (const path of hostile) assert.ok(found.includes(JSON.stringify(path).slice(1, -1)), path);
  });
});

describe("output encoding: a config's text in migrate's diff (v1.5.0)", () => {
  // No released version has a migration yet, so a fake version 2 makes the diff. The config's
  // job names and paths are the hostile strings; JSON.stringify leaves U+2028, C1 controls, bidi
  // controls and `##[` as they are, so only the text encoder stands between them and the log.
  const versions = [1, 2];
  // The step rewrites every path, so each hostile line is in the diff, removed and added.
  const moved = (jobs) =>
    Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, { paths: job.paths.map((p) => `next/${p}`) }]));
  const migrations = { 1: ({ jobs }) => ({ version: 2, jobs: moved(jobs) }) };
  const check = () => {};

  it("prints the diff inert, and keeps every value exact in --json and in the file", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-encode-migrate-"));
    const jobs = Object.fromEntries(HOSTILE.map((name, at) => [`${name}-${at}`, { paths: [`${name}/**`] }]));
    const config = { jobs };
    mkdirSync(join(root, ".github"));
    writeFileSync(join(root, ".github/ci-kit.json"), `${JSON.stringify(config, null, 2)}\n`);
    try {
      const options = { root, versions, migrations, check };
      const text = await capture(runMigrate, { argv: ["--dry-run"], ...options });
      assert.equal(text.code, 0, text.err);
      assertInertLog(text.out);
      assertInertLog(text.err);
      assert.match(text.out, /^\+ {2}"version": 2,$/m);
      assert.equal(text.out.split("\n").filter((line) => /^\+ +"next\//.test(line)).length, HOSTILE.length);

      const json = await capture(runMigrate, { argv: ["--dry-run", "--json"], ...options });
      assert.equal(json.code, 0, json.err);
      assertInertLog(json.out);
      const diff = json.json.files[0].diff;
      assert.match(diff, ACTIVE, "the JSON document keeps the raw values");
      for (const key of Object.keys(jobs)) assert.ok(diff.includes(JSON.stringify(key)), key);

      const wrote = await capture(runMigrate, { argv: [], ...options });
      assert.equal(wrote.code, 0, wrote.err);
      assertInertLog(wrote.out);
      assert.deepEqual(JSON.parse(readFileSync(join(root, ".github/ci-kit.json"), "utf8")), {
        version: 2,
        jobs: moved(jobs),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
