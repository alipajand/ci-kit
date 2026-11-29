// Property-based tests: invariants checked against generated inputs, not hand-picked cases.
// fast-check prints a seed and the smallest failing input when a property breaks; replay every
// property with that seed by running `FC_SEED=<seed> npm test`, or one with
// `fc.assert(property, { seed, path })`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { normalizeConfig } from "../src/config.mjs";
import { api } from "../src/github.mjs";
import { globToRegExp, matchesAny } from "../src/glob.mjs";
import { AGENT_INSTRUCTIONS, MODES, isMarkdownOnly, planJobs, planProblems } from "../src/plan.mjs";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../src/config-source.mjs";
import { verifyAllSucceeded, verifyResults } from "../src/result.mjs";
import { memoryReader, scanAdapter, SYMLINK } from "../src/adapters/index.mjs";
import { readDockerfile } from "../src/adapters/docker.mjs";
import { isPlainDir } from "../src/adapters/patterns.mjs";
import { tokenizeHcl } from "../src/adapters/terraform.mjs";
import { readYaml } from "../src/adapters/yaml.mjs";

// CI pins FC_SEED (ci.yml); the weekly properties.yml run picks a random one and prints it. A seed
// that isn't an integer fails here rather than running with NaN, which fast-check would accept.
function seedFromEnv(value) {
  if (value === undefined || value === "") return {};
  if (!/^-?[0-9]{1,10}$/.test(value)) throw new Error("FC_SEED must be an integer");
  return { seed: Number(value) };
}
const RUNS = { numRuns: 300, ...seedFromEnv(process.env.FC_SEED) };

// A path segment: no `/`, no glob wildcards, but every character a regular expression treats
// specially, so escaping bugs show up.
const segment = fc
  .array(fc.constantFrom(..."abcXYZ019._-+()[]{}^$|\\ é"), { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(""))
  .filter((text) => text !== "." && text !== "..");
const path = fc.array(segment, { minLength: 1, maxLength: 5 }).map((parts) => parts.join("/"));
const markdownName = segment.map((name) => `${name}.md`);

const RAW = {
  fullBranches: ["main"],
  jobs: {
    api: { paths: ["api/**"] },
    web: { paths: ["web/**"] },
  },
  noImpact: ["docs/**", "*.md"],
  alwaysRun: ["lint"],
  markdownOnly: true,
};
const CONFIG = normalizeConfig(RAW);
const JOBS = Object.keys(CONFIG.jobs);

describe("properties", () => {
  describe("glob", () => {
    it("a pattern without wildcards matches exactly its own path", () => {
      fc.assert(
        fc.property(path, segment, (p, extra) => {
          const re = globToRegExp(p);
          assert.equal(re.test(p), true);
          assert.equal(re.test(`${p}/${extra}`), false);
          assert.equal(re.test(`${extra}/${p}`), false);
          assert.equal(re.test(`${p}${extra}`), false);
        }),
        RUNS
      );
    });

    it("`dir/` matches everything under dir and nothing under a sibling", () => {
      fc.assert(
        fc.property(segment, path, segment, (dir, rest, suffix) => {
          assert.equal(matchesAny([`${dir}/`], `${dir}/${rest}`), true);
          assert.equal(matchesAny([`${dir}/`], `${dir}${suffix}/${rest}`), false);
        }),
        RUNS
      );
    });

    it("`*` never crosses a `/`, `**/` reaches any depth", () => {
      fc.assert(
        fc.property(path, markdownName, (dir, name) => {
          assert.equal(matchesAny(["*.md"], `${dir}/${name}`), false);
          assert.equal(matchesAny(["*.md"], name), true);
          assert.equal(matchesAny(["**/*.md"], `${dir}/${name}`), true);
        }),
        RUNS
      );
    });
  });

  describe("Markdown-only plans", () => {
    const docs = fc.array(
      fc.tuple(fc.constantFrom("docs", "guides/a", "notes"), markdownName).map(([d, n]) => `${d}/${n}`),
      { minLength: 1, maxLength: 6 }
    );
    const agentFile = fc
      .tuple(
        fc.array(segment, { maxLength: 3 }),
        fc.constantFrom("AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", "GEMINI.md")
      )
      .map(([dirs, name]) => [...dirs, name].join("/"));

    it("plain Markdown files are Markdown-only, in any order", () => {
      fc.assert(
        fc.property(docs, (files) => {
          assert.equal(isMarkdownOnly(CONFIG, files), true);
          assert.equal(isMarkdownOnly(CONFIG, [...files].reverse()), true);
        }),
        RUNS
      );
    });

    it("an agent instruction file anywhere in the change is never Markdown-only", () => {
      fc.assert(
        fc.property(docs, agentFile, fc.nat(), (files, agent, at) => {
          assert.equal(matchesAny(AGENT_INSTRUCTIONS, agent), true);
          const change = [...files];
          change.splice(at % (change.length + 1), 0, agent);
          assert.equal(isMarkdownOnly(CONFIG, change), false);
        }),
        RUNS
      );
    });

    it("one file that isn't Markdown makes the change not Markdown-only", () => {
      fc.assert(
        fc.property(docs, path, fc.nat(), (files, other, at) => {
          fc.pre(!/\.(md|markdown)$/i.test(other));
          const change = [...files];
          change.splice(at % (change.length + 1), 0, other);
          assert.equal(isMarkdownOnly(CONFIG, change), false);
        }),
        RUNS
      );
    });
  });

  describe("plan", () => {
    const changedFiles = fc.option(
      fc.array(
        fc.oneof(
          path,
          path.map((p) => `api/${p}`),
          path.map((p) => `web/${p}`)
        ),
        {
          maxLength: 6,
        }
      ),
      { nil: null }
    );
    const input = fc.record({
      event: fc.constantFrom("pull_request", "push", "schedule", "workflow_dispatch", "merge_group", ""),
      baseRef: fc.constantFrom("main", "develop", "feature", ""),
      draft: fc.boolean(),
      conflict: fc.boolean(),
      changedFiles,
    });

    it("always returns a known mode and a decision for every job", () => {
      fc.assert(
        fc.property(input, (i) => {
          const plan = planJobs(CONFIG, i);
          assert.ok(MODES.includes(plan.mode), plan.mode);
          assert.deepEqual(Object.keys(plan.jobs).sort(), [...JOBS].sort());
        }),
        RUNS
      );
    });

    it("skips a job only on a pull request outside fullBranches", () => {
      fc.assert(
        fc.property(input, (i) => {
          const plan = planJobs(CONFIG, i);
          if (Object.values(plan.jobs).some((run) => !run)) {
            assert.equal(i.event, "pull_request");
            assert.ok(!CONFIG.fullBranches.includes(i.baseRef) || i.draft || i.conflict, plan.reason);
          }
        }),
        RUNS
      );
    });

    it("never skips a job a changed file selects", () => {
      fc.assert(
        fc.property(input, (i) => {
          const plan = planJobs(CONFIG, i);
          if (plan.mode !== "impact") {
            return;
          }
          for (const file of i.changedFiles) {
            for (const job of JOBS) {
              if (matchesAny(CONFIG.jobs[job].paths, file)) {
                assert.equal(plan.jobs[job], true, `${file} selects ${job}`);
              }
            }
          }
        }),
        RUNS
      );
    });
  });

  describe("result", () => {
    const outcome = fc.constantFrom("success", "skipped", "failure", "cancelled", "missing");
    const needs = fc
      .record({
        plan: fc.record({
          result: outcome,
          mode: fc.constantFrom(...MODES),
          runs: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
        }),
        jobs: fc.dictionary(fc.constantFrom(...JOBS, "lint", "extra"), outcome),
      })
      .map(({ plan, jobs }) => {
        const n = {
          changes: {
            result: plan.result,
            outputs: { mode: plan.mode, reason: "generated", api: String(plan.runs[0]), web: String(plan.runs[1]) },
          },
        };
        for (const [job, result] of Object.entries(jobs)) {
          if (result !== "missing") {
            n[job] = { result };
          }
        }
        return n;
      });
    const context = fc.record({
      event: fc.constantFrom("pull_request", "push"),
      baseRef: fc.constantFrom("main", "develop"),
      draft: fc.boolean(),
    });

    const failed = (job) => job?.result === "failure" || job?.result === "cancelled";

    it("fails closed: a failed or cancelled job other than the plan never passes", () => {
      fc.assert(
        fc.property(needs, context, (n, ctx) => {
          if (Object.entries(n).some(([id, job]) => id !== "changes" && failed(job))) {
            assert.equal(verifyResults(CONFIG, n, ctx).ok, false);
          }
        }),
        RUNS
      );
    });

    it("fails closed: a plan that didn't succeed passes only if every job ran and succeeded", () => {
      // README, "What CI result requires": without a usable plan every planned job is required.
      fc.assert(
        fc.property(needs, context, (n, ctx) => {
          if (n.changes.result !== "success" && verifyResults(CONFIG, n, ctx).ok) {
            for (const job of [...JOBS, ...CONFIG.alwaysRun]) {
              assert.equal(n[job]?.result, "success", job);
            }
          }
        }),
        RUNS
      );
    });

    it("fails closed with exactPlan: a plan that didn't succeed never passes", () => {
      const exact = normalizeConfig({ ...RAW, exactPlan: true });
      fc.assert(
        fc.property(needs, context, (n, ctx) => {
          if (n.changes.result !== "success") {
            assert.equal(verifyResults(exact, n, ctx).ok, false);
          }
        }),
        RUNS
      );
    });

    it("passes a cancelled plan when every job ran and succeeded (seed 219081085, #13)", () => {
      const n = {
        changes: { result: "cancelled", outputs: { mode: "draft", reason: "generated", api: "false", web: "false" } },
        api: { result: "success" },
        web: { result: "success" },
        lint: { result: "success" },
      };
      const ctx = { event: "pull_request", baseRef: "main", draft: false };
      assert.equal(verifyResults(CONFIG, n, ctx).ok, true);
      assert.equal(verifyResults(normalizeConfig({ ...RAW, exactPlan: true }), n, ctx).ok, false);
      assert.equal(verifyResults(CONFIG, { ...n, web: { result: "skipped" } }, ctx).ok, false);
    });

    it("fails closed: a draft never passes", () => {
      fc.assert(
        fc.property(needs, (n) => {
          const ctx = { event: "pull_request", baseRef: "develop", draft: true };
          assert.equal(verifyResults(CONFIG, n, ctx).ok, false);
        }),
        RUNS
      );
    });

    // #23: a draft profile runs some jobs on a draft for early feedback, and never lets one pass.
    // No profile, or one of any non-empty set of planned jobs; any plan (the planner's own
    // included), any results, with or without exactPlan, on any base branch.
    const profiled = fc
      .record({
        profile: fc.option(fc.subarray(JOBS, { minLength: 1 }), { nil: null }),
        exactPlan: fc.boolean(),
      })
      .map(({ profile, exactPlan }) =>
        normalizeConfig({ ...RAW, exactPlan, ...(profile ? { draft: { jobs: profile } } : {}) })
      );
    const draftContext = fc.record({
      event: fc.constant("pull_request"),
      baseRef: fc.constantFrom("main", "develop"),
      draft: fc.constant(true),
      labels: fc.subarray(["ci:full"]),
    });

    it("fails closed: a draft never passes, with or without a draft profile", () => {
      fc.assert(
        fc.property(profiled, needs, draftContext, (config, n, ctx) => {
          assert.equal(verifyResults(config, n, ctx).ok, false);
        }),
        RUNS
      );
    });

    it("fails closed: a draft never passes, even when the planner's own plan ran and every job succeeded", () => {
      fc.assert(
        fc.property(
          profiled,
          draftContext,
          fc.option(fc.array(path, { maxLength: 4 }), { nil: null }),
          (config, ctx, files) => {
            const plan = planJobs(config, { ...ctx, changedFiles: files });
            assert.equal(plan.mode, "draft");
            const outputs = { mode: plan.mode, reason: plan.reason };
            for (const [job, runs] of Object.entries(plan.jobs)) {
              outputs[job] = String(runs);
            }
            assert.deepEqual(planProblems(config, outputs, ctx), []);
            // The plan selects exactly the profile: nothing without one.
            const profile = config.draft ? config.draft.jobs : [];
            assert.deepEqual(
              JOBS.filter((job) => plan.jobs[job]),
              JOBS.filter((job) => profile.includes(job))
            );
            const all = Object.fromEntries([...JOBS, ...CONFIG.alwaysRun].map((job) => [job, { result: "success" }]));
            const verdict = verifyResults(config, { changes: { result: "success", outputs }, ...all }, ctx);
            assert.equal(verdict.ok, false);
            assert.equal(verdict.lines.at(-1).startsWith("FAIL draft: "), true);
            assert.equal(
              verdict.lines.some((line) => line.startsWith("Draft profile: ")),
              profile.length > 0
            );
            // Without a trusted config, a draft fails too.
            assert.equal(verifyAllSucceeded({ changes: { result: "success", outputs }, ...all }, ctx, "why").ok, false);
          }
        ),
        RUNS
      );
    });
  });

  describe("API client", () => {
    it("refuses any path outside /repos/<owner>/<name>/… before sending a request", async () => {
      const realFetch = globalThis.fetch;
      let sent = 0;
      globalThis.fetch = async () => {
        sent += 1;
        return new Response("{}", { status: 200 });
      };
      try {
        await fc.assert(
          fc.asyncProperty(fc.string({ maxLength: 40 }), async (tail) => {
            const candidates = [
              `/repos/o/r/../${tail}`,
              `/repos/o/r/x#${tail}`,
              `/repos/o/r/x y${tail}`,
              `https://evil.example/repos/o/r/${tail}`,
              `//evil.example/repos/o/r/x${tail}`,
              `/user/${tail}`,
            ];
            if (!tail.startsWith("/repos/")) {
              candidates.push(tail);
            }
            for (const candidate of candidates) {
              await assert.rejects(api(candidate, "token"), /refusing an unexpected API path/, candidate);
            }
          }),
          RUNS
        );
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.equal(sent, 0);
    });
  });

  describe("trusted config", () => {
    const BASE_TEXT = JSON.stringify({
      fullBranches: ["main"],
      jobs: { api: { paths: ["api/**"] } },
      alwaysRun: ["lint"],
    });
    const root = mkdtempSync(join(tmpdir(), "ci-kit-prop-source-"));
    mkdirSync(join(root, ".github"));
    // Whatever the pull request writes into its own config, valid or not.
    const headText = fc.oneof(
      fc.json(),
      fc.string(),
      fc
        .record({
          jobs: fc.dictionary(
            fc.constantFrom("api", "web"),
            fc.record({ paths: fc.array(fc.constantFrom("**", "never/**")) })
          ),
          noImpact: fc.array(fc.constantFrom("**", ".github/**", "*.md")),
          fullBranches: fc.array(fc.constantFrom("main", "develop")),
        })
        .map((raw) => JSON.stringify(raw))
    );

    it("with config-source base, the head's config never changes the config that is used", async () => {
      const expected = (
        await resolveConfig({
          root,
          configPath: ".github/ci-kit.json",
          source: "base",
          event: "pull_request",
          payload: { pull_request: { base: { sha: "d".repeat(40) } } },
          readAt: async () => ({ text: BASE_TEXT, via: "git" }),
        })
      ).config;
      await fc.assert(
        fc.asyncProperty(headText, async (text) => {
          writeFileSync(join(root, ".github/ci-kit.json"), text);
          const source = await resolveConfig({
            root,
            configPath: ".github/ci-kit.json",
            source: "base",
            event: "pull_request",
            payload: { pull_request: { base: { sha: "d".repeat(40) } } },
            readAt: async () => ({ text: BASE_TEXT, via: "git" }),
          });
          assert.deepEqual(source.config, expected);
        }),
        RUNS
      );
    });

    it("without a trusted config, the judge passes only when every job in needs succeeded", () => {
      const outcome = fc.constantFrom("success", "skipped", "failure", "cancelled", undefined);
      const job = fc.record({ result: outcome, outputs: fc.option(fc.record({ mode: fc.constantFrom(...MODES) })) });
      fc.assert(
        fc.property(fc.dictionary(fc.string({ minLength: 1, maxLength: 6 }), job), fc.boolean(), (needs, draft) => {
          const verdict = verifyAllSucceeded(needs, { event: "pull_request", draft }, "why");
          if (verdict.ok) {
            assert.ok(Object.keys(needs).length > 0);
            assert.equal(draft, false);
            for (const entry of Object.values(needs)) {
              assert.equal(entry.result, "success");
              assert.ok(!["draft", "conflict"].includes(entry.outputs?.mode));
            }
          }
        }),
        RUNS
      );
    });
  });

  // The docker and terraform adapters read Compose files, Dockerfiles and HCL with their own
  // parsers. Fuzzed from pieces of each syntax: a parser returns a result or a reason and never
  // throws, and a scan never names a directory outside the repository.
  describe("docker and terraform parsers", () => {
    const text = (pieces) => fc.array(fc.constantFrom(...pieces), { maxLength: 40 }).map((parts) => parts.join(""));
    const yaml = text([
      "services:",
      "\n",
      "  ",
      "    ",
      "- ",
      "a",
      "b: ",
      "build",
      ": ",
      "'x'",
      '"y\\n"',
      "[a, b]",
      "{c: d}",
      "&x ",
      "*x",
      "!t ",
      "|",
      "#",
      "\t",
      "---",
      "?",
      "<<: ",
      "..",
      "${V}",
    ]);
    const dockerfile = text([
      "FROM ",
      "a",
      " AS s",
      "\n",
      "COPY ",
      "ADD ",
      "RUN ",
      "ONBUILD ",
      "--from=s ",
      "--mount=type=bind,source=../x ",
      "--chown=1 ",
      ". ",
      "src/ ",
      "$X ",
      '["a", "b"] ',
      "<<EOF",
      "EOF",
      "\\",
      "`",
      "# syntax=docker/dockerfile:1",
      "# escape=`",
      "*",
      "[a]",
    ]);
    const hcl = text([
      'module "a" {',
      "module b {",
      "}",
      "\n",
      '  source = "',
      "./a",
      "../",
      '"',
      "${",
      "path.module",
      "path.root",
      "path.cwd",
      "file(",
      "var.x",
      ")",
      "<<EOT",
      "<<-EOT",
      "EOT",
      "#",
      "/*",
      "*/",
      "\\",
      "[",
      "]",
      "(",
      ",",
      " = ",
      "$${",
      "%{",
    ]);

    it("readYaml returns a value or an error", () => {
      fc.assert(
        fc.property(yaml, (input) => {
          const got = readYaml(input);
          assert.ok("value" in got !== "error" in got, JSON.stringify(input));
        }),
        RUNS
      );
    });

    it("readDockerfile returns images and sources, or an unknown", () => {
      fc.assert(
        fc.property(dockerfile, (input) => {
          const got = readDockerfile(input);
          if (got.unknown === undefined) {
            assert.ok(got.images.every((ref) => typeof ref === "string"));
            assert.ok(got.sources.every((source) => typeof source === "string"));
          } else {
            assert.equal(typeof got.unknown, "string");
          }
        }),
        RUNS
      );
    });

    it("tokenizeHcl returns tokens or an error", () => {
      fc.assert(
        fc.property(hcl, (input) => {
          const got = tokenizeHcl(input);
          assert.ok(Array.isArray(got.tokens) !== (typeof got.error === "string"), JSON.stringify(input));
        }),
        RUNS
      );
    });

    const dirName = fc.constantFrom("", "a", "b", "a/b", "c/d", ".git", "a b");
    const tree = (files) =>
      fc.dictionary(
        fc.tuple(dirName, fc.constantFrom(...files)).map(([dir, file]) => (dir ? `${dir}/${file}` : file)),
        fc.oneof(fc.constant(SYMLINK), yaml, dockerfile, hcl),
        { maxKeys: 6 }
      );

    it("a scan never throws and names only directories inside the repository", () => {
      const cases = [
        ["docker", tree(["compose.yaml", "Dockerfile", "x"])],
        ["terraform", tree(["main.tf", "b.tofu", "x.tf.json", "x"])],
      ];
      for (const [id, files] of cases) {
        fc.assert(
          fc.property(files, fc.constantFrom([], ["*"], ["a", "c/*"]), (input, include) => {
            const got = scanAdapter(id, memoryReader(input), { include });
            const dirs = new Set(got.components.map((item) => item.dir));
            for (const dir of dirs) {
              assert.ok(dir === "" || (isPlainDir(dir) && !dir.split("/").includes("..")), `${id}: ${dir}`);
            }
            for (const item of got.unknown) {
              // Repository-relative: never absolute, never up. A name need not be plain (`a b`).
              assert.ok(!item.dir.startsWith("/") && !/^[A-Za-z]:/.test(item.dir), `${id}: ${item.dir}`);
              assert.ok(!item.dir.split("/").includes(".."), `${id}: ${item.dir}`);
            }
            for (const edge of got.edges) {
              assert.ok(dirs.has(edge.from) && dirs.has(edge.to), `${id}: ${JSON.stringify(edge)}`);
            }
            for (const input of got.inputs ?? []) {
              // An input is a file at the root that a component reads.
              assert.ok(dirs.has(input.dir) && input.path !== "" && !input.path.includes("/"), `${id}: ${input.path}`);
            }
          }),
          RUNS
        );
      }
    });
  });
});
