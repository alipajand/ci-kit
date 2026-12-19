import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeConfig } from "../src/config.mjs";
import { isMarkdownOnly, planJobs, planProblems } from "../src/plan.mjs";
import { CONFIG, PLANNED, RAW_FIXTURE, WORKSPACES } from "./helpers.mjs";

function selected(changedFiles, extra = {}, config = CONFIG) {
  const plan = planJobs(config, {
    event: "pull_request",
    baseRef: "develop",
    changedFiles,
    workspaces: WORKSPACES,
    ...extra,
  });
  return {
    mode: plan.mode,
    jobs: Object.entries(plan.jobs)
      .filter(([, run]) => run)
      .map(([job]) => job)
      .sort(),
  };
}

describe("plan", () => {
  it("runs no planned job for files no job reads", () => {
    assert.deepEqual(selected(["docs/a.md", ".env.example", "scripts/ci/x.mjs"]), {
      mode: "impact",
      jobs: [],
    });
  });

  it("follows the workspace graph transitively", () => {
    assert.deepEqual(selected(["packages/shared/index.ts"]).jobs, ["test-api", "test-web"]);
    assert.deepEqual(selected(["packages/ui/button.tsx"]).jobs, ["test-web"]);
    assert.deepEqual(selected(["apps/worker/main.py"]).jobs, ["worker"]);
  });

  it('gives the "*" job only workspaces no other job names', () => {
    assert.deepEqual(selected(["apps/api/a.ts"]).jobs, ["test-api"]);
    assert.deepEqual(selected(["apps/web/a.tsx"]).jobs, ["test-web"]);
  });

  it("selects path jobs and the workspaces that read a path", () => {
    assert.deepEqual(selected(["db/migrations/0001.sql"]).jobs, ["migrations", "test-api"]);
    assert.deepEqual(selected(["db/seed.sql"]).jobs, ["test-api"]);
    assert.deepEqual(selected(["scripts/db/run.ts"]).jobs, ["migrations"]);
  });

  it("runs everything for a file nothing places, and says which", () => {
    const plan = planJobs(CONFIG, {
      event: "pull_request",
      baseRef: "develop",
      changedFiles: ["docs/a.md", "pnpm-lock.yaml"],
      workspaces: WORKSPACES,
    });
    assert.equal(plan.mode, "full");
    assert.equal(plan.reason, "outside any mapped path: pnpm-lock.yaml");
    assert.deepEqual(selected(["tools/new.ts"]), { mode: "full", jobs: PLANNED });
  });

  it("runs everything without a trusted config, after the draft and conflict checks", () => {
    const untrusted = "no trusted config: .github/ci-kit.json isn't on the base yet";
    assert.deepEqual(selected(["docs/a.md"], { untrusted }), { mode: "full", jobs: PLANNED });
    assert.equal(planJobs(CONFIG, { event: "pull_request", changedFiles: [], untrusted }).reason, untrusted);
    assert.equal(selected(["docs/a.md"], { untrusted, draft: true }).mode, "draft");
    assert.equal(selected(["docs/a.md"], { untrusted, conflict: true }).mode, "conflict");
  });

  it("runs everything on a release, a push, any other event or without a base", () => {
    assert.deepEqual(selected(["docs/a.md"], { baseRef: "main" }), { mode: "full", jobs: PLANNED });
    assert.equal(selected(["docs/a.md"], { event: "push", baseRef: "develop" }).mode, "full");
    assert.equal(selected(["docs/a.md"], { event: "push", baseRef: "main" }).mode, "full");
    for (const event of ["workflow_dispatch", "schedule", "merge_group", "pull_request_target", ""]) {
      assert.equal(selected(["docs/a.md"], { event }).mode, "full", event);
    }
    assert.deepEqual(selected(null), { mode: "full", jobs: PLANNED });
  });

  it("plans a draft exactly as before without a draft profile", () => {
    const plan = planJobs(CONFIG, { event: "pull_request", baseRef: "develop", draft: true, changedFiles: ["x"] });
    assert.deepEqual(plan, {
      mode: "draft",
      reason: "draft pull request",
      jobs: Object.fromEntries(Object.keys(CONFIG.jobs).map((job) => [job, false])),
    });
  });

  it("runs exactly the draft profile on a draft, whatever changed", () => {
    const profiled = normalizeConfig({ ...RAW_FIXTURE, draft: { jobs: ["worker", "migrations"] } });
    for (const changedFiles of [["pnpm-lock.yaml"], ["docs/a.md"], [], null]) {
      for (const extra of [{}, { baseRef: "main" }, { conflict: true }, { labels: ["ci:full"] }, { untrusted: "x" }]) {
        const plan = planJobs(profiled, {
          event: "pull_request",
          baseRef: "develop",
          draft: true,
          changedFiles,
          workspaces: WORKSPACES,
          ...extra,
        });
        assert.equal(plan.mode, "draft");
        assert.equal(plan.reason, "draft pull request, draft profile: worker, migrations");
        assert.deepEqual(
          Object.keys(plan.jobs).filter((job) => plan.jobs[job]),
          ["worker", "migrations"]
        );
      }
    }
    // The profile changes nothing but a draft.
    const ready = {
      event: "pull_request",
      baseRef: "develop",
      changedFiles: ["apps/api/x.js"],
      workspaces: WORKSPACES,
    };
    assert.deepEqual(planJobs(profiled, ready), planJobs(CONFIG, ready));
  });

  it("runs nothing on a draft or a conflict, whatever changed", () => {
    assert.deepEqual(selected(["pnpm-lock.yaml"], { draft: true }), { mode: "draft", jobs: [] });
    assert.equal(selected(["docs/a.md"], { draft: true, baseRef: "main" }).mode, "draft");
    assert.deepEqual(selected(["apps/api/a.ts"], { conflict: true }), { mode: "conflict", jobs: [] });
    assert.equal(selected([], { conflict: true, baseRef: "main" }).mode, "conflict");
    assert.equal(selected([], { conflict: true, draft: true }).mode, "draft");
    assert.equal(selected(["docs/a.md"], { event: "push", baseRef: "main", conflict: true }).mode, "full");
  });

  describe("Markdown only", () => {
    const markdown = ["docs/a.md", "README.md", "apps/api/README.md", "packages/ui/CHANGELOG.markdown"];

    it("skips everything, even the always-run jobs", () => {
      assert.deepEqual(selected(markdown), { mode: "markdown", jobs: [] });
      assert.equal(
        planJobs(CONFIG, { event: "pull_request", baseRef: "develop", changedFiles: ["docs/a.md"] }).reason,
        "Markdown only: docs/a.md"
      );
    });

    it("doesn't count excluded Markdown, other files or an empty change", () => {
      assert.equal(selected(["apps/web/content/guide.md"]).mode, "impact");
      assert.equal(selected([...markdown, ".env.example"]).mode, "impact");
      assert.equal(selected(["docs/a.mdx"]).mode, "impact");
      assert.equal(selected([]).mode, "impact");
    });

    it("never applies to a release, a push, a draft, a conflict or another event", () => {
      assert.equal(selected(markdown, { baseRef: "main" }).mode, "full");
      assert.equal(selected(markdown, { event: "push", baseRef: "develop" }).mode, "full");
      assert.equal(selected(markdown, { draft: true }).mode, "draft");
      assert.equal(selected(markdown, { conflict: true }).mode, "conflict");
      assert.equal(selected(markdown, { event: "workflow_dispatch" }).mode, "full");
    });

    it("never counts agent instruction files as Markdown-only", () => {
      for (const path of [
        "AGENTS.md",
        "apps/api/CLAUDE.md",
        "GEMINI.md",
        ".github/copilot-instructions.md",
        ".github/instructions/api.instructions.md",
        ".claude/agents/reviewer.md",
        ".cursor/rules/style.md",
      ]) {
        assert.equal(isMarkdownOnly(CONFIG, ["docs/guide.md", path]), false, path);
        assert.notEqual(selected(["docs/guide.md", path]).mode, "markdown", path);
      }
      assert.equal(isMarkdownOnly(CONFIG, ["docs/AGENTS-guide.md"]), true);
    });

    it("counts the newer agent tools' files, in any case, as agent instructions (#15)", () => {
      for (const path of [
        "AGENT.md",
        "Agents.md",
        "apps/api/claude.md",
        "docs/Gemini.md",
        ".github/agents/reviewer.md",
        ".github/chatmodes/plan.chatmode.md",
        ".github/Copilot-Instructions.md",
        ".gemini/styleguide.md",
        ".junie/guidelines.md",
        ".kiro/steering/product.md",
        ".clinerules/rules.md",
        ".roo/rules/style.md",
        ".codex/instructions.md",
        ".amazonq/rules/style.md",
        ".continue/rules/style.md",
        ".Claude/commands/review.md",
      ]) {
        assert.equal(isMarkdownOnly(CONFIG, ["docs/guide.md", path]), false, path);
        assert.notEqual(selected(["docs/guide.md", path]).mode, "markdown", path);
      }
    });

    it("is off unless configured", () => {
      const off = normalizeConfig({ version: 1, jobs: { test: { paths: ["src/**"] } }, noImpact: ["*.md"] });
      assert.equal(isMarkdownOnly(off, ["README.md"]), false);
      assert.equal(selected(["README.md"], {}, off).mode, "impact");
    });
  });

  describe("a re-merge of a tested head (GHSA-6w26-j475-gv7x)", () => {
    const code = ["apps/api/a.ts", "apps/web/b.tsx"];

    it("is planned from its own changes: an earlier run no longer counts", () => {
      // 1.3.1 and earlier skipped every job here when the hand edits selected none.
      const plan = planJobs(CONFIG, {
        event: "pull_request",
        baseRef: "develop",
        changedFiles: code,
        workspaces: WORKSPACES,
        remerge: { previous: "a".repeat(40), edited: ["docs/API.md"] },
      });
      assert.equal(plan.mode, "impact");
      const run = Object.entries(plan.jobs)
        .filter(([, on]) => on)
        .map(([job]) => job)
        .sort();
      assert.deepEqual(run, ["test-api", "test-web"]);
      assert.equal(CONFIG.remerge.workflow, "ci.yml", "the key is still accepted");
    });
  });
});

describe("plan problems", () => {
  const READY = { event: "pull_request", baseRef: "develop", draft: false };
  const outputs = (mode, run = []) => ({
    mode,
    reason: "test",
    ...Object.fromEntries(PLANNED.map((job) => [job, String(run.includes(job))])),
  });

  it("accepts what the planner produces", () => {
    for (const [mode, context] of [
      ["impact", READY],
      ["markdown", READY],
      ["conflict", READY],
      ["draft", { ...READY, draft: true }],
    ]) {
      assert.deepEqual(planProblems(CONFIG, outputs(mode), context), [], mode);
    }
    assert.deepEqual(planProblems(CONFIG, outputs("full", PLANNED), { ...READY, baseRef: "main" }), []);
  });

  it("refuses malformed outputs", () => {
    assert.deepEqual(planProblems(CONFIG, undefined, READY), ["no outputs"]);
    assert.match(planProblems(CONFIG, { ...outputs("impact"), mode: "fast" }, READY)[0], /mode is "fast"/);
    assert.match(planProblems(CONFIG, { ...outputs("impact"), worker: "yes" }, READY)[0], /worker is "yes"/);
  });

  it("refuses a plan that contradicts its event", () => {
    const expect = (mode, run, context, message) =>
      assert.match(planProblems(CONFIG, outputs(mode, run), context).join("; "), message);
    expect("draft", [], READY, /isn't a draft/);
    expect("impact", [], { ...READY, baseRef: "main" }, /must run every job/);
    expect("markdown", [], { ...READY, baseRef: "main" }, /must run every job/);
    expect("markdown", ["worker"], READY, /a markdown plan selects worker/);
    expect("full", ["worker"], READY, /a full plan skips/);
    expect("full", PLANNED, { ...READY, draft: true }, /full for a draft/);
    expect("conflict", [], { event: "push", baseRef: "main", draft: false }, /isn't a ready pull request/);
    expect("impact", [], { event: "workflow_dispatch", baseRef: "develop", draft: false }, /must run every job/);
  });

  describe("with a draft profile", () => {
    const PROFILED = normalizeConfig({ ...RAW_FIXTURE, draft: { jobs: ["worker", "migrations"] } });
    const DRAFT = { ...READY, draft: true };
    const plan = (run) => ({
      mode: "draft",
      reason: "test",
      ...Object.fromEntries(PLANNED.map((job) => [job, String(run.includes(job))])),
    });

    it("accepts exactly the profile on a draft", () => {
      assert.deepEqual(planProblems(PROFILED, plan(["migrations", "worker"]), DRAFT), []);
    });

    it("refuses a draft plan that selects a job outside the profile, or skips one in it", () => {
      assert.match(
        planProblems(PROFILED, plan(["migrations", "worker", "test-api"]), DRAFT).join("; "),
        /a draft plan selects test-api, outside the draft profile/
      );
      assert.match(
        planProblems(PROFILED, plan(["worker"]), DRAFT).join("; "),
        /a draft plan skips migrations, in the draft profile/
      );
      assert.match(planProblems(PROFILED, plan([]), DRAFT).join("; "), /skips worker, migrations/);
    });

    it("still refuses a draft plan for a change that isn't a draft", () => {
      assert.match(planProblems(PROFILED, plan(["migrations", "worker"]), READY).join("; "), /isn't a draft/);
    });

    it("without a profile, refuses a draft plan that selects anything", () => {
      assert.match(planProblems(CONFIG, plan(["worker"]), DRAFT).join("; "), /^a draft plan selects worker$/);
    });
  });

  it("refuses a mode the config turned off", () => {
    const off = normalizeConfig({ version: 1, jobs: { test: { paths: ["src/**"] } } });
    const out = { mode: "markdown", reason: "x", test: "false" };
    assert.match(planProblems(off, out, READY).join(), /markdownOnly is off/);
  });

  it("refuses every remerge plan, so the judge requires every job", () => {
    for (const context of [READY, { ...READY, baseRef: "main" }, { event: "push", baseRef: "develop", draft: false }]) {
      assert.match(planProblems(CONFIG, outputs("remerge"), context).join(), /remerge is disabled since 1\.3\.2/);
    }
  });
});
