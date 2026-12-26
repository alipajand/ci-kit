// Property-based tests: invariants checked against generated inputs, not hand-picked cases.
// fast-check prints a seed and the smallest failing input when a property breaks; replay every
// property with that seed by running `FC_SEED=<seed> npm test`, or one with
// `fc.assert(property, { seed, path })`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { EDGE_KINDS, normalizeConfig } from "../src/config.mjs";
import { closure, plannedEdges } from "../src/graph.mjs";
import { explainPath } from "../src/explain.mjs";
import { withDependents } from "../src/workspaces.mjs";
import { api } from "../src/github.mjs";
import { globToRegExp, matchesAny } from "../src/glob.mjs";
import { AGENT_INSTRUCTIONS, MODES, isMarkdownOnly, planJobs, planProblems, selectJobs } from "../src/plan.mjs";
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
  version: 1,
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
    it("a pattern without wildcards matches exactly its own path", async () => {
      await fc.assert(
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

    it("`dir/` matches everything under dir and nothing under a sibling", async () => {
      await fc.assert(
        fc.property(segment, path, segment, (dir, rest, suffix) => {
          assert.equal(matchesAny([`${dir}/`], `${dir}/${rest}`), true);
          assert.equal(matchesAny([`${dir}/`], `${dir}${suffix}/${rest}`), false);
        }),
        RUNS
      );
    });

    it("`*` never crosses a `/`, `**/` reaches any depth", async () => {
      await fc.assert(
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

    it("plain Markdown files are Markdown-only, in any order", async () => {
      await fc.assert(
        fc.property(docs, (files) => {
          assert.equal(isMarkdownOnly(CONFIG, files), true);
          assert.equal(isMarkdownOnly(CONFIG, [...files].reverse()), true);
        }),
        RUNS
      );
    });

    it("an agent instruction file anywhere in the change is never Markdown-only", async () => {
      await fc.assert(
        fc.property(docs, agentFile, fc.nat(), (files, agent, at) => {
          assert.equal(matchesAny(AGENT_INSTRUCTIONS, agent), true);
          const change = [...files];
          change.splice(at % (change.length + 1), 0, agent);
          assert.equal(isMarkdownOnly(CONFIG, change), false);
        }),
        RUNS
      );
    });

    it("one file that isn't Markdown makes the change not Markdown-only", async () => {
      await fc.assert(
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

    it("always returns a known mode and a decision for every job", async () => {
      await fc.assert(
        fc.property(input, (i) => {
          const plan = planJobs(CONFIG, i);
          assert.ok(MODES.includes(plan.mode), plan.mode);
          assert.deepEqual(Object.keys(plan.jobs).sort(), [...JOBS].sort());
        }),
        RUNS
      );
    });

    it("skips a job only on a pull request outside fullBranches", async () => {
      await fc.assert(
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

    it("never skips a job a changed file selects", async () => {
      await fc.assert(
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

  // The cross-language graph (src/graph.mjs, #19): components of several ecosystems, from the base
  // (`graphs` 0), the head (1) or both, with dependencies, declared edges and derived ones.
  describe("dependency graph", () => {
    const NAMES = ["a", "b", "c", "d", "e", "f"];
    const name = fc.constantFrom(...NAMES);
    const DIRS = ["a", "b", "b/x", "c", "d", "d/y/z", "e", ""];
    const component = fc.record({
      name,
      dir: fc.constantFrom(...DIRS),
      deps: fc.uniqueArray(name, { maxLength: 3 }),
      ecosystem: fc.constantFrom(undefined, "docker", "go", "node"),
      graphs: fc.constantFrom(undefined, [0], [1], [0, 1]),
    });
    const components = fc.array(component, { maxLength: 7 }).map((list) =>
      list.map(({ ecosystem, graphs, ...rest }) => ({
        ...rest,
        ...(ecosystem ? { ecosystem } : {}),
        ...(graphs ? { graphs } : {}),
      }))
    );
    // Declared edges may also name `g` and `h`, which no component has: only a config names them.
    const declaredName = fc.constantFrom(...NAMES, "g", "h");
    const entry = fc.oneof(declaredName, fc.record({ on: declaredName, kind: fc.constantFrom(...EDGE_KINDS) }));
    const declared = fc.dictionary(declaredName, fc.array(entry, { maxLength: 2 }), { maxKeys: 3 });
    const changed = fc.array(
      fc.constantFrom(...DIRS.filter(Boolean)).map((dir) => `${dir}/file.txt`),
      {
        minLength: 1,
        maxLength: 3,
      }
    );
    const configOf = (dependencies, cross) =>
      normalizeConfig({
        version: 1,
        jobs: {
          one: { workspaces: ["a", "b"] },
          two: { workspaces: ["c"] },
          three: { workspaces: ["d", "e"], paths: ["e/**"] },
          four: { workspaces: ["g"] },
          rest: { workspaces: ["*"] },
        },
        workspaceInputs: { f: ["d/y/**"] },
        // Every changed file is placed, so most plans are `impact` and the edges decide the jobs.
        noImpact: ["**/*.txt"],
        workspaceDependencies: dependencies,
        crossEcosystemEdges: cross,
      });
    const planOf = (config, workspaces, changedFiles) =>
      planJobs(config, { event: "pull_request", baseRef: "develop", changedFiles, workspaces });
    const ran = (plan) => Object.keys(plan.jobs).filter((job) => plan.jobs[job]);

    // One more edge: a dependency in a component's manifest, a declared edge, or the derived edges.
    const addition = fc.oneof(
      fc.record({ type: fc.constant("dep"), index: fc.nat(), to: name }),
      fc.record({ type: fc.constant("declared"), from: declaredName, entry }),
      fc.record({ type: fc.constant("cross") })
    );
    const add = ({ workspaces, dependencies, cross }, change) => {
      if (change.type === "dep" && workspaces.length > 0) {
        const at = change.index % workspaces.length;
        return {
          workspaces: workspaces.map((ws, index) => (index === at ? { ...ws, deps: [...ws.deps, change.to] } : ws)),
          dependencies,
          cross,
        };
      }
      if (change.type === "declared") {
        const current = Object.hasOwn(dependencies, change.from) ? dependencies[change.from] : [];
        return { workspaces, dependencies: { ...dependencies, [change.from]: [...current, change.entry] }, cross };
      }
      return { workspaces, dependencies, cross: change.type === "cross" ? true : cross };
    };

    it("adding an edge never removes a selected job (monotonic)", async () => {
      await fc.assert(
        fc.property(
          components,
          declared,
          fc.boolean(),
          changed,
          addition,
          (workspaces, dependencies, cross, files, change) => {
            const before = { workspaces, dependencies, cross };
            const after = add(before, change);
            const planBefore = planOf(configOf(before.dependencies, before.cross), before.workspaces, files);
            const planAfter = planOf(configOf(after.dependencies, after.cross), after.workspaces, files);
            for (const job of ran(planBefore)) {
              assert.equal(planAfter.jobs[job], true, `${job}: ${planBefore.reason} → ${planAfter.reason}`);
            }
            if (planBefore.mode === "full") {
              assert.equal(planAfter.mode, "full");
            }
          }
        ),
        RUNS
      );
    });

    it("a name only the pull request declares never clears an uncertain edge", async () => {
      await fc.assert(
        fc.property(components, declared, changed, name, (workspaces, dependencies, files, fresh) => {
          const config = configOf(dependencies, false);
          const headOnly = [...workspaces, { name: fresh, dir: "new", deps: [], graphs: [1], placesFiles: false }];
          const planBefore = planOf(config, workspaces, files);
          const planAfter = planOf(config, headOnly, files);
          for (const job of ran(planBefore)) {
            assert.equal(planAfter.jobs[job], true, `${job}: ${planBefore.reason} → ${planAfter.reason}`);
          }
        }),
        RUNS
      );
    });

    it("ci-kit explain <path> selects exactly the plan's jobs, for reasons that select them, along planned edges", async () => {
      await fc.assert(
        fc.property(
          components,
          declared,
          fc.boolean(),
          changed,
          fc.constantFrom("", "develop", "main"),
          (workspaces, dependencies, cross, files, branch) => {
            const config = configOf(dependencies, cross);
            const explained = explainPath(config, { changedFiles: files, graph: workspaces, branch });
            const plan = planJobs(config, { event: "pull_request", baseRef: branch, changedFiles: files, workspaces });
            assert.deepEqual(explained.plan, plan);
            // The plan's own call stops at each job's first match; the explanation's collects every one.
            const quick = selectJobs(config, files, workspaces);
            const full = selectJobs(config, files, workspaces, [], { explain: true });
            assert.deepEqual(full.jobs, quick.jobs);
            assert.equal(quick.selected, undefined);
            assert.deepEqual(Object.fromEntries(explained.jobs.map((job) => [job.id, job.runs])), plan.jobs);
            if (plan.mode === "impact") {
              for (const job of explained.jobs) {
                assert.equal(job.runs, job.workspaces.length > 0 || job.files.length > 0, job.id);
              }
            }
            // Each chain is a path of edges the planner follows, from a name the change affects directly.
            const { edges } = plannedEdges(config, workspaces);
            const follows = new Set(edges.map((edge) => `${edge.from}\0${edge.to}`));
            const direct = new Set(
              explained.affected.filter((item) => item.via !== "dependency").map((item) => item.name)
            );
            for (const item of explained.affected) {
              assert.ok(direct.has(item.chain[0]), item.name);
              assert.equal(new Set(item.chain).size, item.chain.length, "a chain never repeats a name");
              for (let at = 1; at < item.chain.length; at++) {
                assert.ok(follows.has(`${item.chain[at]}\0${item.chain[at - 1]}`), item.chain.join(" → "));
              }
            }
            assert.equal(
              JSON.stringify(explainPath(config, { changedFiles: files, graph: workspaces, branch })),
              JSON.stringify(explained),
              "the same input, the same explanation"
            );
          }
        ),
        RUNS
      );
    });

    it("without declared or derived edges, the closure is withDependents: existing plans don't change", async () => {
      await fc.assert(
        fc.property(components, fc.uniqueArray(name, { maxLength: 3 }), (workspaces, seeds) => {
          const { edges } = plannedEdges(configOf({}, false), workspaces);
          const { affected, truncated } = closure(edges, seeds);
          assert.equal(truncated, false);
          assert.deepEqual([...affected].sort(), [...withDependents(workspaces, seeds)].sort());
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

    it("fails closed: a failed or cancelled job other than the plan never passes", async () => {
      await fc.assert(
        fc.property(needs, context, (n, ctx) => {
          if (Object.entries(n).some(([id, job]) => id !== "changes" && failed(job))) {
            assert.equal(verifyResults(CONFIG, n, ctx).ok, false);
          }
        }),
        RUNS
      );
    });

    it("fails closed: a plan that didn't succeed passes only if every job ran and succeeded", async () => {
      // README, "What CI result requires": without a usable plan every planned job is required.
      await fc.assert(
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

    it("fails closed with exactPlan: a plan that didn't succeed never passes", async () => {
      const exact = normalizeConfig({ ...RAW, exactPlan: true });
      await fc.assert(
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

    it("fails closed: a draft never passes", async () => {
      await fc.assert(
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

    it("fails closed: a draft never passes, with or without a draft profile", async () => {
      await fc.assert(
        fc.property(profiled, needs, draftContext, (config, n, ctx) => {
          assert.equal(verifyResults(config, n, ctx).ok, false);
        }),
        RUNS
      );
    });

    it("fails closed: a draft never passes, even when the planner's own plan ran and every job succeeded", async () => {
      await fc.assert(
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
          fc.property(fc.string({ maxLength: 40 }), async (tail) => {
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
      version: 1,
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

    it("with config-source base, the default since 2.0.0, the head's config never changes the config that is used", async () => {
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
        fc.property(headText, async (text) => {
          writeFileSync(join(root, ".github/ci-kit.json"), text);
          // Given, and omitted (#44).
          for (const given of [{ source: "base" }, {}]) {
            const source = await resolveConfig({
              root,
              configPath: ".github/ci-kit.json",
              ...given,
              event: "pull_request",
              payload: { pull_request: { base: { sha: "d".repeat(40) } } },
              readAt: async () => ({ text: BASE_TEXT, via: "git" }),
            });
            assert.deepEqual(source.config, expected);
          }
        }),
        RUNS
      );
    });

    it("without a trusted config, the judge passes only when every job in needs succeeded", async () => {
      const outcome = fc.constantFrom("success", "skipped", "failure", "cancelled", undefined);
      const job = fc.record({ result: outcome, outputs: fc.option(fc.record({ mode: fc.constantFrom(...MODES) })) });
      await fc.assert(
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

    it("readYaml returns a value or an error", async () => {
      await fc.assert(
        fc.property(yaml, (input) => {
          const got = readYaml(input);
          assert.ok("value" in got !== "error" in got, JSON.stringify(input));
        }),
        RUNS
      );
    });

    it("readDockerfile returns images and sources, or an unknown", async () => {
      await fc.assert(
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

    it("tokenizeHcl returns tokens or an error", async () => {
      await fc.assert(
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

    it("a scan never throws and names only directories inside the repository", async () => {
      const cases = [
        ["docker", tree(["compose.yaml", "Dockerfile", "x"])],
        ["terraform", tree(["main.tf", "b.tofu", "x.tf.json", "x"])],
      ];
      for (const [id, files] of cases) {
        await fc.assert(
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

// Output encoders (src/encode.mjs) against how each boundary reads them (test/runner.mjs). The
// characters are weighted towards the ones that matter: line breaks, `:`, `#`, `[`, `%`, ESC and
// the Unicode controls, mixed with any code point.
describe("properties: output encoders", () => {
  const special = fc.constantFrom(
    ..."\n\r\t:#[]%;,=<>`*_|\\ ".split(""),
    "\u0000",
    "\u001b",
    "\u0007",
    "\u007f",
    "\u0085",
    "\u009b",
    "\u00a0",
    "\u061c",
    "\u200e",
    "\u2028",
    "\u2029",
    "\u202e",
    "\u2066",
    "\ufeff",
    "::",
    "##[",
    "<<",
    "%0A",
    "add-mask",
    "set-output name=x::"
  );
  const text = fc
    .array(
      fc.oneof(
        { weight: 3, arbitrary: special },
        { weight: 2, arbitrary: fc.string({ unit: "grapheme", maxLength: 3 }) }
      ),
      {
        maxLength: 24,
      }
    )
    .map((parts) => parts.join(""));
  const ACTIVE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

  it("plainText: one line, no active character, never a workflow command", async () => {
    const { plainText } = await import("../src/encode.mjs");
    const { parseRunnerCommand, runnerLines } = await import("./runner.mjs");
    await fc.assert(
      fc.property(text, (value) => {
        const line = plainText(value);
        assert.equal(runnerLines(line).length, 1);
        assert.doesNotMatch(line, ACTIVE);
        assert.equal(parseRunnerCommand(line), null);
        assert.equal(line.length, value.length, "one character for one: columns stay where they were");
      }),
      RUNS
    );
  });

  it("workflowCommand: one line, read back as exactly the command written", async () => {
    const { workflowCommand } = await import("../src/encode.mjs");
    const { runnerCommands, runnerLines } = await import("./runner.mjs");
    const clean = (value) =>
      value.replace(
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
        "?"
      );
    // The runner trims the property list, so white space ending the last value is lost; ci-kit's
    // properties (paths, line numbers, titles) are read for display only.
    const property = text.filter((value) => !/\s$/.test(clean(value)));
    await fc.assert(
      fc.property(text, property, property, (message, file, title) => {
        const command = workflowCommand("error", message, { file, title });
        assert.equal(runnerLines(command).length, 1);
        const [read, ...rest] = runnerCommands(command);
        assert.deepEqual(rest, []);
        assert.equal(read.name, "error");
        assert.equal(read.data, clean(message));
        const expected = Object.fromEntries(
          Object.entries({ file, title })
            .filter(([, v]) => v !== "")
            .map(([k, v]) => [k, clean(v)])
        );
        assert.deepEqual(read.properties, expected);
      }),
      RUNS
    );
  });

  it("outputFileText: the runner reads back every name and value, and no other", async () => {
    const { outputFileText } = await import("../src/encode.mjs");
    const { parseOutputFile } = await import("./runner.mjs");
    const name = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_-]{0,8}$/);
    await fc.assert(
      fc.property(fc.dictionary(name, text, { maxKeys: 5 }), (outputs) => {
        const entries = Object.entries(outputs);
        assert.deepEqual(parseOutputFile(outputFileText(outputs, { windows: false })), entries);
        // A Windows runner also ends a line at CR LF; the text written for it reads back exactly too.
        assert.deepEqual(parseOutputFile(outputFileText(outputs, { windows: true }), { windows: true }), entries);
      }),
      RUNS
    );
  });

  it("markdownText: one line, no active character, every Markdown or HTML character escaped", async () => {
    const { markdownText } = await import("../src/encode.mjs");
    await fc.assert(
      fc.property(text, (value) => {
        const out = markdownText(value);
        assert.doesNotMatch(out, ACTIVE);
        assert.doesNotMatch(out, /[<>]/);
        // Removing each escape leaves no special character: every one had its backslash.
        assert.doesNotMatch(out.replace(/\\[\\`*_{}[\]()#+\-.!|~]|&(?:amp|lt|gt);/g, ""), /[\\`*_{}[\]()#+\-.!|~<>]/);
      }),
      RUNS
    );
  });

  it("jsonText: the same value to a parser, and nothing active in the text", async () => {
    const { jsonText } = await import("../src/encode.mjs");
    const { runnerCommands } = await import("./runner.mjs");
    await fc.assert(
      fc.property(
        fc.dictionary(text, fc.oneof(text, fc.array(text, { maxLength: 3 })), { noNullPrototype: true }),
        (value) => {
          const out = jsonText(value);
          assert.deepEqual(JSON.parse(out), value);
          assert.doesNotMatch(
            out,
            /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/
          );
          assert.ok(!out.includes("##["));
          assert.deepEqual(runnerCommands(out), []);
        }
      ),
      RUNS
    );
  });
});
