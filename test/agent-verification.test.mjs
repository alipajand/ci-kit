// R14's verification requirement (src/agent/verification.mjs): conservative planning only where
// its coverage is provable, and a union after the change that nothing can shrink. The properties
// hold the over-approximation to src/glob.mjs and to the planner itself.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { normalizeConfig } from "../src/config.mjs";
import { globToRegExp } from "../src/glob.mjs";
import { planJobs } from "../src/plan.mjs";
import {
  couldMatch,
  covers,
  postChange,
  preChange,
  shapeOf,
  touchedFloors,
  unionOf,
} from "../src/agent/verification.mjs";
import { CONFIG, WORKSPACES } from "./helpers.mjs";

const GRAPH = { baseRef: "develop", workspaces: WORKSPACES, unknown: [] };
const selected = (jobs) =>
  Object.entries(jobs)
    .filter(([, run]) => run)
    .map(([job]) => job)
    .sort();
const plan = (changedFiles, config = CONFIG) =>
  planJobs(config, { event: "pull_request", baseRef: "develop", changedFiles, workspaces: WORKSPACES, unknown: [] });

// Small alphabets, so random globs, entries and paths collide often.
const SEGMENT = fc.constantFrom("a", "b", "src", "docs", "db", "apps", "api", "x.md", "y.ts", "z.json");
const DIRS = ["", "a", "a/b", "src", "docs", "db", "apps", "apps/api", "apps/web", "packages", "packages/shared"];
const SUFFIXES = ["", ".md", ".ts", ".json", ".py"];
const shape = fc.record({
  prefix: fc.constantFrom(...DIRS).map((dir) => (dir === "" ? "" : `${dir}/`)),
  suffix: fc.constantFrom(...SUFFIXES),
});
const globPart = fc.constantFrom("a", "b", "src", "docs", "db", "apps", "api", "*", "**", "*.md", "*.ts", "?", "x*");
const glob = fc
  .array(globPart, { minLength: 1, maxLength: 4 })
  .chain((parts) => fc.constantFrom(parts.join("/"), `${parts.join("/")}/`));
/** A path in the entry of `s`: its prefix, some segments, and a file name ending in its suffix. */
const pathIn = (s) =>
  fc
    .tuple(fc.array(SEGMENT, { maxLength: 3 }), fc.constantFrom("f", "x", "index", "README", ""))
    .map(([dirs, name]) => `${s.prefix}${[...dirs, `${name}${s.suffix}`].join("/")}`)
    .filter((path) => !path.endsWith("/") && !path.includes("//") && path.length > s.prefix.length);

describe("agent verification: the glob bounds (soundness against src/glob.mjs)", () => {
  it("couldMatch never says no for a glob that matches a path in the entry", async () => {
    await fc.assert(
      fc.property(
        glob,
        shape.chain((s) => fc.tuple(fc.constant(s), pathIn(s))),
        (g, [s, path]) => {
          if (globToRegExp(g).test(path))
            assert.equal(couldMatch(g, s), true, `${g} vs ${JSON.stringify(s)} at ${path}`);
        }
      ),
      { numRuns: 3000 }
    );
  });

  it("covers never says yes for an entry holding a path the glob misses", async () => {
    await fc.assert(
      fc.property(
        glob,
        shape.chain((s) => fc.tuple(fc.constant(s), pathIn(s))),
        (g, [s, path]) => {
          if (covers(g, s))
            assert.equal(globToRegExp(g).test(path), true, `${g} covers ${JSON.stringify(s)}, not ${path}`);
        }
      ),
      { numRuns: 3000 }
    );
  });

  it("decides the forms it models", () => {
    assert.equal(covers("**", { prefix: "a/", suffix: "" }), true);
    assert.equal(covers("docs/**", { prefix: "docs/guides/", suffix: ".md" }), true);
    assert.equal(covers("docs/", { prefix: "docs/", suffix: "" }), true);
    assert.equal(covers("docs/**/*.md", { prefix: "docs/", suffix: ".md" }), true);
    assert.equal(covers("docs/**/*.md", { prefix: "docs/", suffix: "" }), false);
    assert.equal(covers("*.md", { prefix: "", suffix: ".md" }), false);
    assert.equal(couldMatch("db/migrations/**", { prefix: "db/", suffix: "" }), true);
    assert.equal(couldMatch("db/migrations/**", { prefix: "src/", suffix: "" }), false);
    assert.equal(couldMatch("src/**/*.ts", { prefix: "src/", suffix: ".md" }), false);
    assert.equal(couldMatch("README.md", { prefix: "", suffix: ".md" }), true);
    assert.deepEqual(shapeOf({ form: "subtree", dir: "docs" }), { prefix: "docs/", suffix: "" });
    assert.equal(shapeOf({ form: "exact", path: "a" }), null);
  });
});

describe("agent verification: before the change", () => {
  it("plans a scope of exact paths as the planner plans those paths (basis proven)", () => {
    const result = preChange(CONFIG, { scope: ["apps/api/a.ts"], kind: "code", ...GRAPH });
    assert.equal(result.basis, "proven");
    assert.deepEqual(selected(result.jobs), selected(plan(["apps/api/a.ts"]).jobs));
    assert.deepEqual(result.alwaysRun, ["build"]);
  });

  it("over-approximates a directory entry: the workspaces it nests with and their dependents", () => {
    const shared = preChange(CONFIG, { scope: ["packages/shared/**"], kind: "code", ...GRAPH });
    assert.equal(shared.basis, "proven");
    assert.deepEqual(selected(shared.jobs), ["test-api", "test-web"]);
    // Above several workspaces, and outside every one's root: a file there may be unplaced.
    assert.equal(preChange(CONFIG, { scope: ["packages/**"], kind: "code", ...GRAPH }).mode, "full");
    // docs/** is covered by noImpact: no job but the always-run ones.
    const docs = preChange(CONFIG, { scope: ["docs/**"], kind: "documentation", ...GRAPH });
    assert.deepEqual([docs.mode, selected(docs.jobs)], ["impact", []]);
    // db/** could match the api workspace's input glob, which the rule doesn't model: full.
    assert.equal(preChange(CONFIG, { scope: ["db/**"], kind: "code", ...GRAPH }).mode, "full");
  });

  it("never lets markdownOnly narrow a scope with a directory or suffix entry", () => {
    const exact = preChange(CONFIG, { scope: ["apps/api/README.md"], kind: "code", ...GRAPH });
    assert.equal(exact.mode, "markdown");
    const mixed = preChange(CONFIG, { scope: ["apps/api/README.md", "apps/web/**"], kind: "code", ...GRAPH });
    assert.notEqual(mixed.mode, "markdown");
    assert.ok(selected(mixed.jobs).includes("test-api"), JSON.stringify(mixed));
  });

  it("applies the kind's floor: full kinds, and refactor never accepts a markdown plan", () => {
    assert.equal(preChange(CONFIG, { scope: ["apps/api/a.ts"], kind: "security-remediation", ...GRAPH }).mode, "full");
    const refactor = preChange(CONFIG, { scope: ["apps/api/README.md"], kind: "refactor", ...GRAPH });
    assert.notEqual(refactor.mode, "markdown");
    assert.ok(selected(refactor.jobs).includes("test-api"));
  });

  it("is full for a pull request into a full branch, as the planner is (a property found this)", () => {
    const result = preChange(CONFIG, { scope: ["apps/api/**/*.md"], kind: "code", ...GRAPH, baseRef: "main" });
    assert.equal(result.mode, "full");
    const into = planJobs(CONFIG, {
      event: "pull_request",
      baseRef: "main",
      changedFiles: ["apps/api/x.md"],
      workspaces: WORKSPACES,
      unknown: [],
    });
    assert.equal(into.mode, "full");
  });

  it("rejects an ambiguous entry, an unknown kind, an empty scope, and paths for issue or review", () => {
    assert.match(preChange(CONFIG, { scope: ["src/*.ts"], kind: "code" }).error, /ambiguous/);
    assert.match(preChange(CONFIG, { scope: ["a"], kind: "everything" }).error, /doesn't know/);
    assert.match(preChange(CONFIG, { scope: [], kind: "code" }).error, /empty/);
    assert.match(preChange(CONFIG, { scope: ["a"], kind: "issue" }).error, /changes no path/);
    assert.equal(preChange(CONFIG, { scope: [], kind: "review" }).mode, "none");
  });

  it("property: a directory or suffix scope requires every job the planner selects for files in it", async () => {
    const dirs = [
      "apps",
      "packages",
      "apps/api",
      "apps/web",
      "apps/worker",
      "packages/shared",
      "packages/ui",
      "docs",
      "scripts",
      "scripts/db",
      "db",
    ];
    const entry = fc.oneof(
      fc.constantFrom(...dirs).map((dir) => ({ text: `${dir}/**`, shape: { prefix: `${dir}/`, suffix: "" } })),
      fc
        .tuple(fc.constantFrom(...dirs), fc.constantFrom(".md", ".ts", ".sql"))
        .map(([dir, suffix]) => ({ text: `${dir}/**/*${suffix}`, shape: { prefix: `${dir}/`, suffix } })),
      fc.constantFrom(".md", ".ts").map((suffix) => ({ text: `**/*${suffix}`, shape: { prefix: "", suffix } }))
    );
    const exact = fc.constantFrom("apps/api/README.md", "apps/web/a.tsx", "docs/a.md", "README.md");
    await fc.assert(
      fc.property(
        fc.array(entry, { minLength: 1, maxLength: 3 }),
        fc.array(exact, { maxLength: 2 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 4 }),
        (entries, exacts, picks) => {
          const required = preChange(CONFIG, {
            scope: [...entries.map((e) => e.text), ...exacts],
            kind: "code",
            ...GRAPH,
          });
          assert.equal(required.error, undefined);
          // Files in the scope: some in the entries, and every exact path.
          const files = [
            ...picks.map((n, i) => {
              const { prefix, suffix } = entries[i % entries.length].shape;
              return `${prefix}${["x", "deep/y", "z/w/v"][n % 3]}${suffix || ".txt"}`;
            }),
            ...exacts,
          ];
          const actual = plan(files);
          if (actual.mode === "full") {
            assert.equal(required.mode, "full", `${JSON.stringify(files)}: ${actual.reason}`);
            return;
          }
          if (required.mode === "full") return;
          for (const job of selected(actual.jobs)) {
            assert.equal(
              required.jobs[job],
              true,
              `${job} for ${JSON.stringify(files)} under ${JSON.stringify(entries)}`
            );
          }
          assert.ok(!(actual.mode !== "markdown" && required.mode === "markdown"));
        }
      ),
      { numRuns: 400 }
    );
  });
});

describe("agent verification: after the change", () => {
  const required = (scope, kind) => preChange(CONFIG, { scope, kind, ...GRAPH });

  it("is the union of the pre-change requirement, the floors and the actual plan", () => {
    const pre = required(["docs/**"], "documentation");
    const after = postChange(CONFIG, { required: pre, kind: "documentation", changedFiles: ["docs/a.md"], ...GRAPH });
    assert.deepEqual(selected(after.jobs), []);
    // A lockfile in the change raises the floor to security-remediation's: full.
    const lock = postChange(CONFIG, {
      required: pre,
      kind: "documentation",
      changedFiles: ["docs/a.md", "apps/web/package-lock.json"],
      ...GRAPH,
    });
    assert.equal(lock.mode, "full");
    assert.deepEqual(lock.floors, ["full", "plan"]);
  });

  it("requires the non-Markdown plan for a refactor whose only change is Markdown", () => {
    const pre = { mode: "markdown", jobs: {} };
    const after = postChange(CONFIG, {
      required: pre,
      kind: "refactor",
      changedFiles: ["apps/api/README.md"],
      ...GRAPH,
    });
    assert.notEqual(after.mode, "markdown");
    assert.ok(selected(after.jobs).includes("test-api"));
  });

  it("property: never fewer jobs than the actual plan or the pre-change requirement, whatever kind is declared", async () => {
    const files = fc.array(
      fc.constantFrom("apps/api/a.ts", "apps/web/b.tsx", "packages/ui/c.tsx", "docs/d.md", "README.md", "db/m.sql"),
      { minLength: 1, maxLength: 4 }
    );
    const kinds = fc.constantFrom("code", "documentation", "refactor", "tests", "bug-fix", "adr");
    await fc.assert(
      fc.property(files, kinds, fc.constantFrom("docs/**", "apps/api/**", "packages/ui/**"), (changed, kind, scope) => {
        const pre = required([scope], "code");
        const after = postChange(CONFIG, { required: pre, kind, changedFiles: changed, ...GRAPH });
        const actual = plan(changed);
        if (actual.mode === "full" || pre.mode === "full") assert.equal(after.mode, "full");
        for (const job of [...selected(actual.jobs), ...selected(pre.jobs)]) assert.equal(after.jobs[job], true);
      }),
      { numRuns: 300 }
    );
  });

  it("names the floors the change's own paths imply", () => {
    assert.deepEqual(touchedFloors(["a/Cargo.lock", "README.md"]), ["security-remediation"]);
    assert.deepEqual(touchedFloors(["infra/main.tf"], [{ dir: "infra", ecosystem: "terraform" }]), ["infrastructure"]);
    assert.deepEqual(touchedFloors(["docs/a.md"]), []);
  });

  it("unions full over impact over markdown", () => {
    assert.equal(unionOf(CONFIG, { mode: "markdown", jobs: {} }, { mode: "markdown", jobs: {} }).mode, "markdown");
    assert.equal(
      unionOf(CONFIG, { mode: "markdown", jobs: {} }, { mode: "impact", jobs: { worker: true } }).mode,
      "impact"
    );
    assert.equal(unionOf(CONFIG, { mode: "impact", jobs: {} }, { mode: "full", jobs: {}, reason: "x" }).mode, "full");
  });
});

// CodeRabbit's review of #128.
describe("agent verification: CodeRabbit's review (#128)", () => {
  it("never counts a root component as placing a directory entry's files", () => {
    // A root Go module, noImpact matching only dot files, and no job mapping docs/**: a real
    // docs/a.txt is placed by nothing (ownersOf gives a root component no file), so the plan is full.
    const config = normalizeConfig({
      version: 1,
      workflow: ".github/workflows/ci.yml",
      noImpact: [".*"],
      jobs: { test: { paths: ["src/**"] } },
    });
    const workspaces = [{ name: "example.com/root", dir: "", deps: [], ecosystem: "go" }];
    const graph = { baseRef: "develop", workspaces, unknown: [] };
    const actual = planJobs(config, { event: "pull_request", changedFiles: ["docs/a.txt"], ...graph });
    assert.equal(actual.mode, "full");
    assert.equal(preChange(config, { scope: ["docs/**"], kind: "code", ...graph }).mode, "full");
    // A covering glob, or a non-root workspace the entry is inside, still places it.
    const mapped = normalizeConfig({ ...config, jobs: { ...config.jobs, docs: { paths: ["docs/**"] } } });
    assert.equal(preChange(mapped, { scope: ["docs/**"], kind: "code", ...graph }).mode, "impact");
    const nested = [...workspaces, { name: "example.com/docs", dir: "docs", deps: [], ecosystem: "go" }];
    assert.equal(preChange(config, { scope: ["docs/**"], kind: "code", ...graph, workspaces: nested }).mode, "impact");
  });

  describe("a chain one seed alone takes past the closure's depth limit", () => {
    // packages/p0 <- p1 <- ... <- p1001: from p0 alone the last dependent is 1,001 edges away, past
    // the closure's limit of 1,000; seeded with every package, each is at depth 0.
    const N = 1002;
    const workspaces = Array.from({ length: N }, (_, i) => ({
      name: `p${i}`,
      dir: `packages/p${i}`,
      deps: i === 0 ? [] : [`p${i - 1}`],
    }));
    const config = normalizeConfig({
      version: 1,
      workflow: ".github/workflows/ci.yml",
      jobs: { test: { paths: ["packages/**"] } },
    });
    const graph = { baseRef: "develop", workspaces, unknown: [] };

    it("plans a directory entry over the chain full, as a change to its first package alone is", () => {
      const alone = planJobs(config, { event: "pull_request", changedFiles: ["packages/p0/index.js"], ...graph });
      assert.equal(alone.mode, "full");
      const result = preChange(config, { scope: ["packages/**"], kind: "code", ...graph });
      assert.deepEqual([result.mode, result.basis], ["full", "full"]);
    });

    it("plans exact paths full when one of them alone takes the long chain", () => {
      const scope = ["packages/p0/index.js", "packages/p500/index.js"];
      const together = planJobs(config, { event: "pull_request", changedFiles: scope, ...graph });
      assert.notEqual(together.mode, "full", "seeded together, the chain looks short");
      assert.equal(preChange(config, { scope, kind: "code", ...graph }).mode, "full");
    });

    it("keeps a short chain eligible for impact", () => {
      const short = workspaces.slice(0, 5);
      const result = preChange(config, { scope: ["packages/**"], kind: "code", ...graph, workspaces: short });
      assert.deepEqual([result.mode, result.basis], ["impact", "proven"]);
      const exact = preChange(config, {
        scope: ["packages/p0/a.js", "packages/p3/a.js"],
        kind: "code",
        ...graph,
        workspaces: short,
      });
      assert.equal(exact.mode, "impact");
    });
  });

  it("raises a central .NET package manifest to the security-remediation floor, mapped or not", () => {
    // A job maps the file, so no unplaced-file fallback can make the plan full on its own.
    const config = normalizeConfig({
      version: 1,
      workflow: ".github/workflows/ci.yml",
      jobs: { dotnet: { paths: ["Directory.Packages.props", "src/**"] } },
    });
    const graph = { baseRef: "develop", workspaces: [], unknown: [] };
    const actual = planJobs(config, { event: "pull_request", changedFiles: ["Directory.Packages.props"], ...graph });
    assert.notEqual(actual.mode, "full");
    assert.deepEqual(touchedFloors(["Directory.Packages.props"]), ["security-remediation"]);
    const pre = preChange(config, { scope: ["Directory.Packages.props"], kind: "code", ...graph });
    assert.deepEqual([pre.mode, pre.basis], ["full", "full"]);
    const post = postChange(config, {
      required: { mode: "impact", jobs: { dotnet: true } },
      kind: "code",
      changedFiles: ["Directory.Packages.props"],
      ...graph,
    });
    assert.equal(post.mode, "full");
  });
});
