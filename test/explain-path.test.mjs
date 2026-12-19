// `ci-kit explain <path>` (#19): what owns one repository path, the chain of edges from it to each
// dependent with each edge's kind and provenance, and the jobs a pull request changing only that
// path selects, and why. The goldens read the mixed-language fixture (test/fixtures/ecosystems/
// mixed/): test/fixtures/explain-path/<case>.json is the --json document and <case>.txt the text,
// with the commit SHA replaced by <ref>. `UPDATE_GOLDEN=1 node --test test/explain-path.test.mjs`
// rewrites them.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { EXIT, contractOf, parseArgs, schemaOf } from "../src/cli.mjs";
import { normalizeConfig } from "../src/config.mjs";
import { PATH_CONTRACT, explainPath, explainedPath, runExplain } from "../src/explain.mjs";
import { pathAtCommit } from "../src/github.mjs";
import { MAX_DEPTH } from "../src/graph.mjs";
import { planJobs } from "../src/plan.mjs";
import { assertContract, capture, cli } from "./cli-helpers.mjs";
import { loadSchema, unknownKeywords } from "./json-schema.mjs";
import { migratedFixture } from "./helpers.mjs";

const MIXED = join(migratedFixture("ecosystems"), "mixed");
const GOLDEN = join(import.meta.dirname, "fixtures/explain-path");
const MIXED_CONFIG = JSON.parse(readFileSync(join(MIXED, ".github/ci-kit.json"), "utf8"));

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A one-commit git repository: the mixed fixture with `changes` written over it (null removes a path). */
function mixedRepository(changes = {}) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-explain-path-"));
  roots.push(root);
  cpSync(MIXED, root, { recursive: true });
  for (const [path, text] of Object.entries(changes)) {
    if (text === null) {
      rmSync(join(root, path), { recursive: true });
      continue;
    }
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const env = { PATH: process.env.PATH, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com" };
  Object.assign(env, { GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });
  Object.assign(env, { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "fixture");
  return { root, sha: git("rev-parse", "HEAD") };
}

const explain = async (root, argv) => {
  const json = await capture(runExplain, { argv: [...argv, "--json"], root });
  const text = await capture(runExplain, { argv, root });
  return { code: json.code, textCode: text.code, json: json.json, out: text.out };
};

/** Compares a case with its goldens, the commit SHA replaced by <ref>. */
function assertGoldens(name, { json, out }, sha) {
  const files = {
    [`${name}.json`]: `${JSON.stringify({ ...json, ref: "<ref>" }, null, 2)}\n`,
    [`${name}.txt`]: `${out.replaceAll(sha.slice(0, 12), "<ref>")}\n`,
  };
  for (const [file, text] of Object.entries(files)) {
    const path = join(GOLDEN, file);
    if (process.env.UPDATE_GOLDEN) {
      mkdirSync(GOLDEN, { recursive: true });
      writeFileSync(path, text);
    }
    assert.equal(text, readFileSync(path, "utf8"), file);
  }
}

/** The plan action's answer for the same pull request: planJobs over the same graph. */
const jobsOf = (json) => Object.fromEntries(json.jobs.map((job) => [job.id, job.runs]));

/** What every explanation holds to: its contract, the plan's jobs, and reasons that match them. */
function assertConsistent(json) {
  assertContract(PATH_CONTRACT, json);
  for (const job of json.jobs) {
    if (json.mode === "impact") {
      assert.equal(job.runs, job.workspaces.length > 0 || job.files.length > 0, job.id);
    } else {
      assert.equal(job.reason, `the plan is ${json.mode}: ${json.reason}`, job.id);
    }
  }
  const names = new Map(json.affected.map((item) => [item.name, item]));
  for (const item of json.affected) {
    assert.equal(item.chain.at(-1), item.name);
    assert.notEqual(names.get(item.chain[0]).via, "dependency", `${item.name}'s chain starts where the change does`);
    if (item.via === "dependency") {
      assert.deepEqual([item.edge.from, item.edge.to], [item.name, item.on]);
      assert.equal(item.chain.at(-2), item.on);
    } else {
      assert.deepEqual(item.chain, [item.name]);
    }
  }
}

describe("ci-kit explain <path>", () => {
  describe("golden, on the mixed-language fixture", () => {
    const { root, sha } = mixedRepository();

    // Each case: a path, and what the plan does with a pull request that changes only it.
    const CASES = {
      // A directory two components own (the Go module, and the image that builds it): manifest,
      // declared and derived edges carry the change to every job.
      "libs-common": ["libs/common"],
      // A file of the service: the generated client and the Lambda follow through declared edges.
      "openapi-file": ["services/api/openapi.yaml"],
      // A leaf: only the web job.
      "web-app-file": ["web/app/index.js"],
      // A root file the image reads (its inputs) but nothing places: full, though the image and the
      // Lambda are explained as affected.
      "compose-input": ["compose.yaml"],
      // A file the commit doesn't have, outside every component: full.
      "new-file": ["tools/new.sh"],
      // noImpact: nothing runs.
      "docs-no-impact": ["docs/index.md"],
      // A pull request into a fullBranches branch: the mode alone decides.
      "full-branch": ["web/app", "--branch", "main"],
    };
    for (const [name, argv] of Object.entries(CASES)) {
      it(`${name}: ${argv.join(" ")}`, async () => {
        const result = await explain(root, argv);
        assert.equal(result.code, EXIT.ok);
        assert.equal(result.textCode, EXIT.ok);
        assertConsistent(result.json);
        assertGoldens(name, result, sha);
      });
    }

    it("explains a directory as every file git tracks below it, and the root as every file", async () => {
      const dir = await explain(root, ["web"]);
      assert.equal(dir.json.kind, "directory");
      assert.deepEqual(dir.json.changedFiles, [
        "web/app/index.js",
        "web/app/package.json",
        "web/client/index.js",
        "web/client/package.json",
      ]);
      assert.deepEqual(
        dir.json.owners.map((owner) => [owner.name, owner.files]),
        [
          ["@mixed/app", 2],
          ["@mixed/client", 2],
        ]
      );
      const top = await explain(root, ["."]);
      assert.equal(top.json.path, "");
      assert.equal(top.json.kind, "directory");
      assert.equal(
        top.json.changedFiles.length,
        Number(execFileSync("git", ["ls-files"], { cwd: root }).toString().split("\n").filter(Boolean).length)
      );
      assertConsistent(top.json);
      // The same path, spelled with ./ or a trailing /, is the same explanation.
      assert.deepEqual((await explain(root, ["./web/"])).json, dir.json);
    });

    it("gives each edge its kind, its source and where it was found", async () => {
      const { json } = await explain(root, ["libs/common"]);
      const edge = (name) => json.affected.find((item) => item.name === name).edge;
      assert.deepEqual(edge("example.com/mixed/api"), {
        from: "example.com/mixed/api",
        to: "example.com/mixed/common",
        kind: "build",
        source: "manifest",
        provenance: { file: "services/api/go.mod", line: 5 },
      });
      assert.deepEqual(edge("@mixed/client"), {
        from: "@mixed/client",
        to: "example.com/mixed/api",
        kind: "generated",
        source: "declared",
        provenance: { file: ".github/ci-kit.json" },
      });
      assert.deepEqual(edge("infra/lambda").kind, "runtime");
      assert.deepEqual(json.affected.find((item) => item.name === "@mixed/app").chain, [
        "example.com/mixed/common",
        "example.com/mixed/api",
        "@mixed/client",
        "@mixed/app",
      ]);
      assert.deepEqual(
        json.owners.map(({ name, ecosystem, manifest }) => [name, ecosystem, manifest]),
        [
          ["api", "docker", "compose.yaml"],
          ["example.com/mixed/common", "go", "libs/common/go.mod"],
        ]
      );
    });

    it("prints the same bytes for the same input", async () => {
      const first = await capture(runExplain, { argv: ["libs/common", "--json"], root });
      const second = await capture(runExplain, { argv: ["libs/common", "--json"], root });
      assert.equal(first.out, second.out);
      const other = mixedRepository();
      assert.equal(other.sha, sha, "the same tree, author and date make the same commit");
      const third = await capture(runExplain, { argv: ["libs/common", "--json"], root: other.root });
      assert.equal(third.out, first.out);
    });

    it("selects the jobs the plan action selects for the same pull request", async () => {
      // The pull request the explanation stands for, planned by the action's own code path.
      const { computePlan } = await import("../src/commands.mjs");
      const { loadConfig } = await import("../src/config.mjs");
      const { runContext } = await import("../src/github.mjs");
      const { pr } = await import("./cli.mjs");
      for (const path of ["libs/common/common.go", "services/api/main.go", "web/client/index.js", "docs/index.md"]) {
        const base = mixedRepository();
        // The pull request: one commit on top of the base that changes only `path`, checked out.
        const git = (...args) =>
          execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
            cwd: base.root,
            encoding: "utf8",
          }).trim();
        writeFileSync(join(base.root, path), "// changed\n");
        git("commit", "-qam", "change");
        const headSha = git("rev-parse", "HEAD");
        const { json } = await explain(base.root, [path, "--ref", base.sha, "--branch", "develop"]);
        const payload = pr(base.sha, headSha);
        const { plan } = await computePlan({
          root: base.root,
          config: loadConfig(base.root),
          context: runContext({ GITHUB_EVENT_NAME: "pull_request" }, payload),
          payload,
          checkConflict: false,
          say: () => {},
        });
        assert.equal(json.mode, plan.mode, path);
        assert.deepEqual(jobsOf(json), plan.jobs, path);
      }
    });
  });

  describe("uncertainty, explained conservatively", () => {
    it("an unresolved declared edge: the planner treats the name as affected by every change", async () => {
      const config = { ...MIXED_CONFIG, workspaceDependencies: { "infra/lambda": ["ghost"] } };
      const { root, sha } = mixedRepository({ ".github/ci-kit.json": `${JSON.stringify(config, null, 2)}\n` });
      const result = await explain(root, ["web/app/index.js"]);
      assertConsistent(result.json);
      assert.deepEqual(result.json.uncertain, [
        { name: "infra/lambda", reason: `workspaceDependencies: "ghost" names nothing in the base's graph` },
      ]);
      assert.equal(result.json.jobs.find((job) => job.id === "plan-infra").runs, true);
      assertGoldens("uncertain-edge", result, sha);
    });

    it("a manifest ci-kit can't read: the plan runs every job, and says why", async () => {
      const { root, sha } = mixedRepository({ "web/client/package.json": "{ not json" });
      const result = await explain(root, ["web/client"]);
      assertConsistent(result.json);
      assert.equal(result.json.mode, "full");
      assert.equal(result.json.unknown.length, 1);
      assert.ok(Object.values(jobsOf(result.json)).every(Boolean));
      assertGoldens("unreadable-manifest", result, sha);
    });
    it("an unplaced file in a Markdown-only change: says the plan is markdown, not that every job runs", async () => {
      const config = { ...MIXED_CONFIG, markdownOnly: true, noImpact: [] };
      const { root } = mixedRepository({ ".github/ci-kit.json": `${JSON.stringify(config, null, 2)}\n` });
      const { json, out } = await explain(root, ["docs/index.md"]);
      assertConsistent(json);
      assert.equal(json.mode, "markdown");
      assert.deepEqual(json.unplaced, ["docs/index.md"]);
      assert.ok(Object.values(jobsOf(json)).every((runs) => !runs));
      assert.match(
        out,
        /^unplaced docs\/index\.md: no workspace, input or job path, which would make the plan run every job, but the plan is markdown before it selects jobs$/m
      );
      assert.doesNotMatch(out, /so the plan runs every job/);
    });
  });

  describe("explainPath, over a graph", () => {
    const configOf = (raw) =>
      normalizeConfig({ version: 1, jobs: { all: { workspaces: ["*"] } }, noImpact: ["**/*.txt"], ...raw });

    it("follows a derived edge, with its provenance, only with crossEcosystemEdges", () => {
      const graph = [
        { name: "image", ecosystem: "docker", dir: "svc", deps: [] },
        { name: "svc/x", ecosystem: "go", dir: "svc/x", deps: ["lib"] },
        { name: "lib", ecosystem: "go", dir: "lib", deps: [] },
      ];
      const provenance = new Map([["image\0svc/x\0build", { file: "svc/Dockerfile" }]]);
      const on = explainPath(configOf({ components: ["go", "docker"], crossEcosystemEdges: true }), {
        changedFiles: ["lib/a.go"],
        graph,
        provenance,
      });
      assert.deepEqual(
        on.affected.find((item) => item.name === "image"),
        {
          name: "image",
          via: "dependency",
          on: "svc/x",
          edge: {
            from: "image",
            to: "svc/x",
            kind: "build",
            source: "derived",
            provenance: { file: "svc/Dockerfile" },
          },
          chain: ["lib", "svc/x", "image"],
        }
      );
      const off = explainPath(configOf({ components: ["go", "docker"] }), { changedFiles: ["lib/a.go"], graph });
      assert.deepEqual(
        off.affected.map((item) => item.name),
        ["lib", "svc/x"]
      );
    });

    it("ends a cycle, and gives each name its shortest chain", () => {
      const graph = [
        { name: "a", dir: "a", deps: ["b"] },
        { name: "b", dir: "b", deps: ["c"] },
        { name: "c", dir: "c", deps: ["a"] },
      ];
      const { affected, plan } = explainPath(configOf({}), { changedFiles: ["a/x.js"], graph });
      assert.equal(plan.mode, "impact");
      assert.deepEqual(
        affected.map((item) => [item.name, item.chain]),
        [
          ["a", ["a"]],
          ["b", ["a", "c", "b"]],
          ["c", ["a", "c"]],
        ]
      );
    });

    it("a chain longer than the closure follows: truncated, and every job runs", () => {
      const graph = Array.from({ length: MAX_DEPTH + 2 }, (_, i) => ({
        name: `n${i}`,
        dir: `n${i}`,
        deps: i === 0 ? [] : [`n${i - 1}`],
      }));
      const config = normalizeConfig({
        version: 1,
        jobs: { first: { workspaces: ["n0"] }, other: { paths: ["elsewhere/**"] } },
      });
      const explained = explainPath(config, { changedFiles: ["n0/x"], graph });
      assert.equal(explained.truncated, true);
      assert.equal(explained.plan.mode, "full");
      assert.deepEqual(
        explained.jobs.map((job) => job.runs),
        [true, true]
      );
    });

    it('names the glob that selects a job, and a selection through "*"', () => {
      const config = normalizeConfig({
        version: 1,
        jobs: { named: { workspaces: ["a"] }, rest: { workspaces: ["*"] }, docs: { paths: ["a/**/*.md", "b/**"] } },
      });
      const graph = [
        { name: "a", dir: "a", deps: [] },
        { name: "z", dir: "z", deps: ["a"] },
      ];
      const { jobs } = explainPath(config, { changedFiles: ["a/README.md"], graph });
      assert.deepEqual(jobs, [
        { id: "named", runs: true, workspaces: ["a"], files: [], patterns: [], reason: "affected workspace(s) a" },
        {
          id: "rest",
          runs: true,
          workspaces: ["z"],
          files: [],
          patterns: [],
          reason: 'affected workspace(s) z (through "*")',
        },
        {
          id: "docs",
          runs: true,
          workspaces: [],
          files: ["a/README.md"],
          patterns: ["a/**/*.md"],
          reason: "1 changed file(s) match its paths a/**/*.md",
        },
      ]);
    });

    it("takes its mode and jobs from planJobs", () => {
      const config = normalizeConfig({
        version: 1,
        fullLabels: ["ci:full"],
        markdownOnly: true,
        jobs: { a: { paths: ["a/**"] } },
      });
      for (const [labels, changedFiles] of [
        [[], ["a/x"]],
        [["ci:full"], ["a/x"]],
        [[], ["notes.md"]],
        [[], ["b/x"]],
      ]) {
        const explained = explainPath(config, { changedFiles, graph: [], labels });
        const plan = planJobs(config, { event: "pull_request", baseRef: "", changedFiles, workspaces: [], labels });
        assert.deepEqual(explained.plan, plan);
        assert.deepEqual(Object.fromEntries(explained.jobs.map((job) => [job.id, job.runs])), plan.jobs);
      }
    });
  });

  describe("arguments and exit codes", () => {
    it("reads a path as a plain repository-relative path", () => {
      assert.equal(explainedPath("web/app"), "web/app");
      assert.equal(explainedPath("./web/app/"), "web/app");
      assert.equal(explainedPath("."), "");
      assert.equal(explainedPath("./"), "");
      assert.equal(explainedPath("st*r [x]"), "st*r [x]");
      for (const bad of ["", "/etc", "../x", "a/../b", "a//b", "a/./b", "a\\b", "a\nb", "x".repeat(4097)]) {
        assert.equal(explainedPath(bad), null, JSON.stringify(bad));
      }
    });

    it("takes one positional argument where a command allows it, and none elsewhere", () => {
      assert.deepEqual(parseArgs(["a", "--json"], { flags: ["json"], positionals: 1 }), {
        options: { json: true },
        positionals: ["a"],
      });
      assert.match(parseArgs(["a", "b"], { positionals: 1 }).error, /unknown argument "b"/);
      assert.match(parseArgs(["a"], {}).error, /unknown argument "a"/);
    });

    it("matches a path literally at a commit, never as a glob", () => {
      // `st[a]r` as a glob would match `star`; a file name can't hold `*` on Windows.
      const { root, sha } = mixedRepository({ "st[a]r/a.txt": "1\n", "star/b.txt": "2\n" });
      assert.deepEqual(pathAtCommit(root, sha, "st[a]r"), { kind: "directory", files: ["st[a]r/a.txt"] });
      assert.deepEqual(pathAtCommit(root, sha, "web/app/index.js"), { kind: "file", files: ["web/app/index.js"] });
      assert.deepEqual(pathAtCommit(root, sha, "web/ap"), { kind: "absent", files: [] });
      assert.throws(() => pathAtCommit(root, "0".repeat(40), "web"), /isn't in the clone/);
    });

    it("exits 0, 2 (usage), 3 (config) or 4 (git)", async () => {
      const { root } = mixedRepository();
      assert.equal(cli(["explain", "web", "--root", root]).status, EXIT.ok);
      assert.equal(cli(["explain", "--root", root, "web", "--json"]).status, EXIT.ok);
      for (const argv of [
        ["../x"],
        ["web", "app"],
        ["web", "--base", "HEAD"],
        ["web", "--head", "HEAD"],
        ["--ref", "HEAD"],
        ["web", "--ref", "-x"],
        ["web", "--branch", "a b"],
      ]) {
        const result = cli(["explain", "--root", root, ...argv]);
        assert.equal(result.status, EXIT.usage, argv.join(" "));
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /ci-kit explain <path> \[--ref <rev>\]/);
      }
      const config = cli(["explain", "web", "--root", root, "--config", "none.json", "--json"]);
      assert.equal(config.status, EXIT.config);
      assertContract(PATH_CONTRACT, JSON.parse(config.stdout));
      const ref = cli(["explain", "web", "--root", root, "--ref", "no-such-ref", "--json"]);
      assert.equal(ref.status, EXIT.environment);
      assert.match(JSON.parse(ref.stdout).error, /can't resolve --ref/);
      assertContract(PATH_CONTRACT, JSON.parse(ref.stdout));
      // Not a git repository: the config loads, git can't resolve the commit.
      const plain = mkdtempSync(join(tmpdir(), "ci-kit-explain-plain-"));
      roots.push(plain);
      cpSync(MIXED, plain, { recursive: true });
      assert.equal(cli(["explain", "web", "--root", plain]).status, EXIT.environment);
      // The change mode is unchanged: --base still explains a change.
      assert.equal(cli(["explain", "--root", root, "--base", "HEAD"]).status, EXIT.ok);
    });

    it("has its own contract and schema", () => {
      const schema = loadSchema(schemaOf(PATH_CONTRACT));
      assert.equal(schema.properties.version.const, contractOf(PATH_CONTRACT));
      assert.equal(contractOf(PATH_CONTRACT), "ci-kit.explain-path/v1");
      assert.deepEqual(unknownKeywords(schema), []);
    });
  });
});
