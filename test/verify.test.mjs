import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GITHUB_ACTIONS_APP_ID, runUrl, runVerify } from "../src/commands.mjs";
import { api, encodeQueryValue, listPages, requestBudget, verifierApi } from "../src/github.mjs";
import { readFileSync } from "node:fs";
import { parseConfig } from "../src/config.mjs";
import { planJobs } from "../src/plan.mjs";
import { verifyResults } from "../src/result.mjs";
import { readWorkspaces } from "../src/workspaces.mjs";
import { FIXTURE } from "./helpers.mjs";
import {
  POLICY_INPUTS,
  fullLabelRequested,
  jobNames,
  mapRunJobs,
  matrixLegs,
  policyChanges,
  policyPatterns,
  printable,
  recomputationOf,
  unreconstructedInput,
  verifiedBaseId,
  verifyRun,
} from "../src/verify.mjs";
import { readWorkflow } from "../src/workflow.mjs";
import { implementationSkew } from "../src/implementation.mjs";
import {
  ACTIONS_APP,
  BASE,
  HEAD,
  IMPACT_JOBS,
  NEWER,
  PULL,
  R,
  REPO,
  RUN,
  RUN_ID,
  SAME_COMMIT,
  TEMPLATE,
  TEMPLATE_CONFIG,
  VERIFIER_APP,
  VERIFY_TEMPLATE,
  changed,
  checkRun,
  dir,
  fakeGitHub,
  file,
  httpError,
  job,
  verify,
} from "./verifier-fake.mjs";

describe("protected verifier: version skew on every reduced plan (#26)", () => {
  const OTHER = "1".repeat(40);
  const ALL = () => IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: "success" }));

  it("plans by impact from the workspace graph only when the run's planner is its own ci-kit", async () => {
    const same = await verify({});
    assert.equal(same.code, 0, same.text);
    assert.match(same.text, /Plan \(recomputed\): impact/);
  });

  for (const [name, implementation, why] of [
    [
      "another commit",
      { repository: "alipajand/ci-kit", commit: OTHER },
      /planner runs ci-kit at 0{40}, the verifier at 1{40}/,
    ],
    [
      "another repository",
      { repository: "someone/ci-kit", commit: SAME_COMMIT },
      /from "alipajand\/ci-kit", the verifier from "someone\/ci-kit"/,
    ],
    [
      "no commit it can name (run from a tag, or outside an action)",
      null,
      /verifier's own implementation isn't pinned/,
    ],
  ]) {
    it(`requires every job without the component graph when the verifier runs ${name}`, async () => {
      const skewed = await verify({}, { implementation });
      assert.equal(skewed.code, 1, skewed.text);
      assert.match(skewed.text, /can't establish that the run's planner is its own ci-kit/);
      assert.match(skewed.text, why);
      assert.match(skewed.text, /Plan \(recomputed\): full/);
      // A run that ran every job still passes: skew requires more, it doesn't fail the run.
      const all = await verify({ jobs: ALL() }, { implementation });
      assert.equal(all.code, 0, all.text);
    });
  }

  it("requires every job when the run's planner is pinned to a tag, a branch or a local action", async () => {
    for (const uses of ["alipajand/ci-kit/plan@v1.7.0", "alipajand/ci-kit/plan@main", "./plan"]) {
      const workflow = TEMPLATE.replace(/alipajand\/ci-kit\/plan@[0-9a-f]{40}/, uses);
      assert.notEqual(workflow, TEMPLATE);
      const { code, text } = await verify({
        routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", workflow) },
      });
      assert.equal(code, 1, `${uses}: ${text}`);
      assert.match(text, /can't establish that the run's planner is its own ci-kit/);
    }
  });

  it("requires every job when the workflow at the head can't be read, or isn't the base's", async () => {
    const missing = await verify({
      headRoutes: { [`${R}/contents/.github/workflows/ci.yml`]: httpError(500, "boom") },
    });
    assert.equal(missing.code, 1, missing.text);
    assert.match(missing.text, /couldn't be read at the head \(HTTP 500/);
    const other = await verify({
      headRoutes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", `${TEMPLATE}\n`) },
    });
    assert.equal(other.code, 1, other.text);
    assert.match(other.text, /at the head isn't the base's/);
  });

  it("checks nothing more once something else requires every job: a full label", async () => {
    const config = JSON.stringify({ ...JSON.parse(TEMPLATE_CONFIG), fullLabels: ["ci:full"] });
    const { text } = await verify(
      {
        pull: { ...PULL, labels: [{ name: "ci:full" }] },
        routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", config) },
      },
      { implementation: null }
    );
    assert.match(text, /Plan \(recomputed\): full \(label ci:full requests full verification\)/);
    assert.doesNotMatch(text, /can't establish that the run's planner/);
  });

  it("doesn't read the head's workflow for a plan that requires every job before selection: a full branch", async () => {
    const config = JSON.stringify({ ...JSON.parse(TEMPLATE_CONFIG), fullBranches: ["develop"] });
    const { text, asked } = await verify(
      { routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", config) } },
      { implementation: null }
    );
    assert.match(text, /Plan \(recomputed\): full \(pull request into develop\)/);
    assert.doesNotMatch(text, /can't establish that the run's planner/);
    assert.ok(!asked.some((path) => path.includes(`ref=${HEAD}`) && path.includes("/contents/.github/workflows/")));
  });
});

describe("protected verifier: API budget (#26)", () => {
  it("keeps the mandatory checks' reserve: graph reads it stops require every job, and the verdict is still made", async () => {
    // A budget whose optional share ends inside the workspace graph's reads.
    const gh = fakeGitHub({ jobs: IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: "success" })) });
    const budget = requestBudget({ requests: 60, reserve: 50 });
    const api = verifierApi({ repository: REPO, token: "t", get: gh.get, post: gh.post, patch: gh.patch, budget });
    const result = await verifyRun({
      api,
      repository: REPO,
      runId: RUN_ID,
      conflictAttempts: 1,
      conflictIntervalMs: 0,
    });
    const text = result.lines.join("\n");
    assert.match(text, /keeps its last 50 of 60 API requests for the mandatory checks/);
    assert.match(text, /Plan \(recomputed\): full/);
    assert.equal(result.ok, true, text);
    assert.ok(budget.spent <= 60);
  });

  it("keeps the reserve from the planner check too: a budget that refuses its read requires every job", async () => {
    const jobs = IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: "success" }));
    // Where the head's workflow is read, with a budget large enough for everything.
    const probe = fakeGitHub({ jobs });
    await verifyRun({
      api: verifierApi({ repository: REPO, token: "t", get: probe.get, post: probe.post, patch: probe.patch }),
      repository: REPO,
      runId: RUN_ID,
      conflictAttempts: 1,
      conflictIntervalMs: 0,
    });
    const at = probe.asked.findIndex(
      (path) => path.includes(`ref=${HEAD}`) && path.includes("/contents/.github/workflows/")
    );
    assert.ok(at > 0, probe.asked.join("\n"));
    // The optional share ends just before that read.
    const gh = fakeGitHub({ jobs });
    const budget = requestBudget({ requests: 500, reserve: 500 - at });
    const result = await verifyRun({
      api: verifierApi({ repository: REPO, token: "t", get: gh.get, post: gh.post, patch: gh.patch, budget }),
      repository: REPO,
      runId: RUN_ID,
      conflictAttempts: 1,
      conflictIntervalMs: 0,
    });
    const text = result.lines.join("\n");
    assert.match(text, /can't establish that the run's planner is its own ci-kit \(.*keeps its last/);
    assert.match(text, /Plan \(recomputed\): full/);
    assert.equal(result.ok, true, text);
  });

  it("fails the verdict when the mandatory checks can't complete within the budget", async () => {
    const gh = fakeGitHub({});
    const budget = requestBudget({ requests: 12, reserve: 0 });
    const api = verifierApi({ repository: REPO, token: "t", get: gh.get, post: gh.post, patch: gh.patch, budget });
    await assert.rejects(
      verifyRun({ api, repository: REPO, runId: RUN_ID, conflictAttempts: 1, conflictIntervalMs: 0 }),
      /more than 12 API requests/
    );
  });
});

describe("protected verifier", () => {
  it("passes a run whose jobs followed the base's plan, and posts success on the head", async () => {
    const { code, text, posted, patched, check, asked } = await verify();
    assert.equal(code, 0, text);
    assert.match(text, /Plan \(recomputed\): impact \(affects api\)/);
    assert.match(text, /ok {3}test-api: success \(required\)/);
    assert.match(text, /ok {3}test-web: skipped \(not needed\)/);
    assert.match(text, /ok {3}result: success \(the workflow's own verdict\)/);
    // The check is created in progress, then completed with the verdict once its App is checked.
    assert.equal(posted.length, 1);
    assert.equal(posted[0].path, `${R}/check-runs`);
    const { output: pending, ...created } = posted[0].body;
    assert.deepEqual(created, {
      name: "ci-kit verify",
      head_sha: HEAD,
      status: "in_progress",
      details_url: "https://github.com/o/r/actions/runs/555",
    });
    assert.equal(pending.title, "Verifying");
    assert.equal(patched.length, 1);
    assert.equal(patched[0].path, `${R}/check-runs/5001`);
    const { output, ...body } = patched[0].body;
    assert.deepEqual(body, {
      status: "completed",
      conclusion: "success",
      details_url: "https://github.com/o/r/actions/runs/555",
      // The base whose policy was judged (#112).
      external_id: `ci-kit-verify:base=${BASE}`,
    });
    assert.equal(check.status, "completed");
    // Without a pinned App the check says it isn't independently trusted.
    assert.equal(output.title, "UNPINNED: pass: Every job ran as the base's policy requires (impact)");
    assert.match(output.summary, /Not independently trusted/);
    assert.match(output.text, /ok {3}test-api: success \(required\)/);
    assert.match(text, /UNPINNED: not independently trusted/);
    // The base branch's tip, and the head's relation to it, come from the API.
    assert.ok(asked.includes(`${R}/branches/develop`));
    assert.ok(asked.includes(`${R}/compare/${BASE}...${HEAD}?per_page=1`));
    // The policy is read at the base's tip only; the head is read for its workspace manifests and
    // for the workflow it executed, whose plan step names the planner's ci-kit (version skew).
    const contents = asked.filter((path) => path.includes("/contents"));
    const atHead = contents.filter((path) => path.endsWith(`?ref=${HEAD}`));
    assert.ok(contents.length > atHead.length && atHead.length > 0);
    assert.ok(
      contents.every((path) => path.endsWith(`?ref=${BASE}`) || path.endsWith(`?ref=${HEAD}`)),
      contents.join("\n")
    );
    assert.ok(
      atHead.every((path) =>
        /\/contents\/((apps|packages)(\/[a-z]+\/package\.json)?|\.github\/workflows\/ci\.yml)\?/.test(path)
      ),
      atHead.join("\n")
    );
    assert.ok(asked.includes(`${R}/pulls?state=open&head=o%3Afeature%2Fapi&per_page=100&page=1`));
  });

  it("fails a run that skipped a job the base's plan requires", async () => {
    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "Test (api)" ? { ...entry, conclusion: "skipped" } : entry
    );
    const { code, text, check } = await verify({ jobs });
    assert.equal(code, 1);
    assert.match(text, /FAIL test-api: skipped \(required\)/);
    assert.equal(check.conclusion, "failure");
    assert.equal(check.output.title, "UNPINNED: fail: test-api: skipped (required)");
  });

  it("requires every job the base's plan selects, whatever the run's own plan said", async () => {
    // packages/shared is a dependency of api, ui and web: the base's graph selects test-web too.
    const { code, text } = await verify({ files: [changed("packages/shared/index.ts")] });
    assert.equal(code, 1);
    assert.match(text, /affects @acme\/shared, @acme\/ui, api, web/);
    assert.match(text, /FAIL test-web: skipped \(required\)/);
  });

  for (const [what, path] of [
    ["the planned workflow", ".github/workflows/ci.yml"],
    ["another workflow", ".github/workflows/evil.yml"],
    ["the config", ".github/ci-kit.json"],
    ["a local action", "tools/setup/action.yml"],
    ["an action under .github/actions", ".github/actions/setup/run.sh"],
    ["a workflow, in another case", ".GitHub/Workflows/ci.yml"],
  ]) {
    it(`fails a pull request that changes ${what}, without judging its results`, async () => {
      const { code, text, check, asked } = await verify({
        files: [changed("apps/api/src/server.ts"), changed(path)],
        pull: { ...PULL, changed_files: 2 },
      });
      assert.equal(code, 1);
      assert.match(text, /can't be trusted without a human review/);
      assert.equal(check.conclusion, "failure");
      assert.ok(!asked.some((p) => p.includes("/jobs")), "the run's jobs are never read");
    });
  }

  it("treats the directory of a local action the workflow uses as policy", () => {
    const workflow = "jobs:\n  a:\n    steps:\n      - uses: ./tools/setup\n      - uses: $/plan\n";
    const patterns = policyPatterns(".github/ci-kit.json", workflow);
    assert.deepEqual(policyChanges(patterns, ["tools/setup/index.js", "plan/index.mjs", "src/plan.mjs"]), [
      "tools/setup/index.js",
      "plan/index.mjs",
    ]);
    assert.deepEqual(policyChanges(policyPatterns("c.json", "      - uses: ./\n"), ["a/b.ts"]), ["a/b.ts"]);
    // A lone CR is a line break in YAML: the local action after it still counts.
    for (const eol of ["\r\n", "\r"]) {
      const text = workflow.replaceAll("\n", eol);
      assert.deepEqual(policyPatterns(".github/ci-kit.json", text), patterns, JSON.stringify(eol));
    }
    // A script's text names no action. A line less indented than its block scalar's first line
    // is where YAML parsers can disagree, so it counts.
    const script =
      "jobs:\n  a:\n    steps:\n      - run: |\n          echo uses: ./tools/a\n          uses: ./tools/b\n" +
      "      - run: |\n            echo\n          uses: ./tools/c\n      - uses: ./tools/d\n";
    assert.deepEqual(
      policyPatterns(".github/ci-kit.json", script).filter((pattern) => pattern.startsWith("tools/")),
      ["tools/c/", "tools/d/"]
    );
  });

  it("finds a fork's pull request by its head, where the run lists no pull requests", async () => {
    const fork = { full_name: "fork-owner/r" };
    const run = {
      ...RUN,
      head_branch: "patch-1",
      pull_requests: [],
      head_repository: { ...fork, owner: { login: "fork-owner" } },
    };
    const pull = { ...PULL, head: { ref: "patch-1", sha: HEAD, repo: fork } };
    const { code, text, asked } = await verify({ run, pull });
    assert.equal(code, 0, text);
    assert.match(text, /Pull request #7 from fork-owner\/r into develop/);
    assert.ok(asked.includes(`${R}/pulls?state=open&head=fork-owner%3Apatch-1&per_page=100&page=1`));
    // A fork of a managed user's account: the owner's login carries an underscore.
    const managed = { full_name: "mona-cat_octo/r" };
    const emu = await verify({
      run: { ...run, head_repository: { ...managed, owner: { login: "mona-cat_octo" } } },
      pull: { ...pull, head: { ...pull.head, repo: managed } },
    });
    assert.equal(emu.code, 0, emu.text);
    assert.ok(emu.asked.includes(`${R}/pulls?state=open&head=mona-cat_octo%3Apatch-1&per_page=100&page=1`));
  });

  it("doesn't tie a run to a same-named branch of another repository", async () => {
    const other = { ...PULL, head: { ...PULL.head, repo: { full_name: "someone/r" } } };
    const { code, text } = await verify({ pulls: [other] });
    assert.equal(code, 1);
    assert.match(text, /no open pull request has this run's head/);
  });

  it("fails a stale run, whose head is no longer the pull request's", async () => {
    const moved = { ...PULL, head: { ...PULL.head, sha: NEWER } };
    const listed = await verify({ pulls: [moved] });
    assert.equal(listed.code, 1);
    assert.match(listed.text, new RegExp(`stale run: the pull request's head is now ${NEWER}`));
    // The list was read just before the head moved: the pull request itself is the last word.
    const fetched = await verify({ pulls: [PULL], pull: moved });
    assert.equal(fetched.code, 1);
    assert.match(fetched.text, new RegExp(`stale: the head of #7 is now ${NEWER}, not ${HEAD}`));
    assert.equal(fetched.posted[0].body.head_sha, HEAD);
  });

  it("fails when two open pull requests share the head", async () => {
    const { code, text } = await verify({ pulls: [PULL, { ...PULL, number: 8, base: { ...PULL.base, ref: "main" } }] });
    assert.equal(code, 1);
    assert.match(text, /more than one open pull request has this head/);
  });

  it("fails a cancelled run", async () => {
    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "Test (api)" || entry.name === "CI result" ? { ...entry, conclusion: "cancelled" } : entry
    );
    const { code, text } = await verify({ run: { ...RUN, conclusion: "cancelled" }, jobs });
    assert.equal(code, 1);
    assert.match(text, /FAIL test-api: cancelled \(required\)/);
    assert.match(text, /FAIL the run concluded cancelled/);
  });

  it("fails a run that isn't completed, or isn't a pull_request run, or isn't of the planned workflow", async () => {
    const payload = { workflow_run: structuredClone(RUN) };
    for (const [run, why] of [
      [{ ...RUN, status: "in_progress", conclusion: null }, /the run isn't completed \(in_progress\)/],
      [{ ...RUN, event: "push" }, /the run is a push run; only pull_request runs are verified/],
      [{ ...RUN, event: "pull_request_target" }, /a pull_request_target run/],
      [
        { ...RUN, path: ".github/workflows/other.yml" },
        /the run is of \.github\/workflows\/other\.yml, not the planned/,
      ],
      [{ ...RUN, head_sha: "HEAD" }, /the run's head commit isn't a full SHA/],
      [{ ...RUN, id: 1 }, /the API returned another run/],
      [{ ...RUN, head_repository: null }, /doesn't name its head repository and branch/],
    ]) {
      const { code, text } = await verify({ run }, { payload });
      assert.equal(code, 1, text);
      assert.match(text, why);
    }
  });

  it("recomputes a draft profile from the base's config, and still fails the draft", async () => {
    const config = JSON.stringify({ ...JSON.parse(TEMPLATE_CONFIG), draft: { jobs: ["test-api", "migrations"] } });
    const { code, text } = await verify({
      pull: { ...PULL, draft: true },
      routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", config) },
      jobs: [
        job("Change impact"),
        job("Lint, typecheck, build", "skipped"),
        job("Agent readiness", "skipped"),
        job("Test (api)"),
        job("Test (web, packages)", "skipped"),
        job("Migrations"),
        job("End-to-end", "skipped"),
        job("CI result", "failure"),
      ],
      run: { ...RUN, conclusion: "failure" },
    });
    assert.equal(code, 1, text);
    assert.match(text, /Plan \(recomputed\): draft \(draft pull request, draft profile: test-api, migrations\)/);
    assert.match(text, /ok {3}test-api: success \(required\)/);
    assert.match(text, /Draft profile: 2 of 2 passed \(test-api: success, migrations: success\)\./);
    assert.match(text, /FAIL draft: normal CI planning resumes once/);
  });

  it("fails a draft, a closed pull request and a base with no config", async () => {
    const draft = await verify({ pull: { ...PULL, draft: true } });
    assert.equal(draft.code, 1);
    assert.match(draft.text, /FAIL draft/);
    const closed = await verify({ pull: { ...PULL, state: "closed" } });
    assert.match(closed.text, /FAIL pull request #7 isn't open/);
    const bootstrap = await verify({ routes: { [`${R}/contents/.github/ci-kit.json`]: httpError(404) } });
    assert.equal(bootstrap.code, 1);
    assert.match(bootstrap.text, /no \.github\/ci-kit\.json on the base commit bbbbbbbbb: there is no trusted policy/);
    const odd = await verify({ pull: { ...PULL, base: { ...PULL.base, ref: "a b" } } });
    assert.match(odd.text, /#7's base isn't a plain branch of o\/r/);
    const elsewhere = await verify({ pull: { ...PULL, base: { ...PULL.base, repo: { full_name: "x/r" } } } });
    assert.match(elsewhere.text, /no open pull request has this run's head/);
  });

  it("fails a merge conflict", async () => {
    const { code, text } = await verify({ pull: { ...PULL, mergeable: false, mergeable_state: "dirty" } });
    assert.equal(code, 1);
    assert.match(text, /Plan \(recomputed\): conflict/);
    assert.match(text, /FAIL merge conflict/);
  });

  it("reads every page of the changed files and the jobs", async () => {
    const files = Array.from({ length: 150 }, (_, i) => changed(`apps/api/src/f${i}.ts`));
    const legs = Array.from({ length: 120 }, (_, i) => i);
    const jobs = [
      ...IMPACT_JOBS().filter((entry) => entry.name !== "Lint, typecheck, build"),
      ...legs.map((i) => job(`Lint, typecheck, build (${i})`)),
    ];
    // The build job is a matrix of 120 legs in this base.
    const matrix = TEMPLATE.replace(
      "    name: Lint, typecheck, build\n",
      `    name: Lint, typecheck, build\n    strategy:\n      matrix: { n: [${legs.join(", ")}] }\n`
    );
    const { code, text, asked } = await verify({
      files,
      jobs,
      pull: { ...PULL, changed_files: 150 },
      routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", matrix) },
    });
    assert.equal(code, 0, text);
    assert.match(
      text,
      new RegExp(`Changed files: 150, from the comparison ${BASE.slice(0, 9)}\\.\\.\\.${HEAD.slice(0, 9)}`)
    );
    // The files come from the comparison of two commits, never the pull request's files API.
    assert.ok(!asked.some((path) => path.includes("/pulls/7/files")));
    assert.ok(asked.includes(`${R}/actions/runs/${RUN_ID}/jobs?filter=latest&per_page=100&page=2`));
  });

  it("diffs the two commits' git trees when the comparison lists 300 files or more", async () => {
    // The comparison stops at 300 files; the workflow change is past them, so only the trees show it.
    const capped = Array.from({ length: 300 }, (_, i) => changed(`apps/api/f${i}.ts`));
    const blob = (path, sha, mode = "100644") => ({ path, mode, type: "blob", sha });
    const baseTree = {
      sha: BASE,
      truncated: false,
      tree: [
        { path: "apps", mode: "040000", type: "tree", sha: "1".repeat(40) },
        blob("apps/api/src/server.ts", "2".repeat(40)),
        blob(".github/workflows/ci.yml", "3".repeat(40)),
        blob("tools/run.sh", "4".repeat(40)),
        blob("old.txt", "5".repeat(40)),
      ],
    };
    const headTree = {
      sha: HEAD,
      truncated: false,
      tree: [
        { path: "apps", mode: "040000", type: "tree", sha: "6".repeat(40) },
        blob("apps/api/src/server.ts", "7".repeat(40)),
        blob(".github/workflows/ci.yml", "8".repeat(40)),
        blob("tools/run.sh", "4".repeat(40), "100755"),
        blob("new.txt", "5".repeat(40)),
      ],
    };
    const trees = { [`${R}/git/trees/${BASE}`]: baseTree, [`${R}/git/trees/${HEAD}`]: headTree };
    const deep = await verify({ files: capped, routes: trees });
    assert.equal(deep.code, 1);
    assert.match(deep.text, /Changed files: 5, from the git trees \(the comparison lists 300 or more\)/);
    assert.match(deep.text, /#7 changes \.github\/workflows\/ci\.yml/);
    assert.ok(deep.asked.includes(`${R}/git/trees/${HEAD}?recursive=1`));
    // Without the workflow change, the tree diff plans like the comparison: tools/, old.txt and
    // new.txt are outside every mapped path, so a run of every job passes.
    const plain = await verify({
      files: capped,
      jobs: IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: "success" })),
      routes: {
        ...trees,
        [`${R}/git/trees/${HEAD}`]: {
          ...headTree,
          tree: headTree.tree.map((entry) => (entry.path === ".github/workflows/ci.yml" ? baseTree.tree[2] : entry)),
        },
      },
    });
    assert.match(plain.text, /Changed files: 4, from the git trees/);
    assert.match(
      plain.text,
      /Plan \(recomputed\): full \(outside any mapped path: new\.txt, old\.txt, tools\/run\.sh\)/
    );
    assert.doesNotMatch(plain.text, /changes \.github/);
    assert.equal(plain.code, 0, plain.text);
    assert.equal(plain.check.conclusion, "success");
  });

  it("fails when the changed files can't all be listed", async () => {
    const capped = Array.from({ length: 300 }, (_, i) => changed(`apps/api/f${i}.ts`));
    const whole = { sha: BASE, truncated: false, tree: [] };
    for (const [what, trees] of [
      [
        "a truncated tree",
        { [`${R}/git/trees/${BASE}`]: whole, [`${R}/git/trees/${HEAD}`]: { ...whole, truncated: true } },
      ],
      ["a tree without the flag", { [`${R}/git/trees/${BASE}`]: { tree: [] }, [`${R}/git/trees/${HEAD}`]: whole }],
    ]) {
      const { code, text } = await verify({ files: capped, routes: trees });
      assert.equal(code, 1, what);
      assert.match(text, /couldn't all be listed; without the full list a workflow change can't be ruled out/, what);
    }
    const none = await verify({ compare: { files: undefined } });
    assert.equal(none.code, 1);
    assert.match(none.text, /couldn't all be listed/);
  });

  it("counts a renamed file's old name as changed", async () => {
    const { code, text } = await verify({
      files: [changed("apps/api/src/new.ts", { status: "renamed", previous_filename: ".github/workflows/ci.yml" })],
    });
    assert.equal(code, 1);
    assert.match(text, /#7 changes \.github\/workflows\/ci\.yml/);
  });

  it("fails on a job name the base's workflow doesn't define, and on a missing job", async () => {
    const extra = await verify({ jobs: [...IMPACT_JOBS(), job("Sneaky")] });
    assert.equal(extra.code, 1);
    assert.match(extra.text, /the run has a job named "Sneaky" that the workflow doesn't define/);
    const missing = await verify({ jobs: IMPACT_JOBS().filter((entry) => entry.name !== "Test (api)") });
    assert.equal(missing.code, 1);
    assert.match(missing.text, /FAIL test-api: missing \(required\)/);
    assert.match(missing.text, /FAIL job "test-api" \(Test \(api\)\) is missing from the run/);
    // A job no plan needs must still be in the run: the inventory is the workflow's, not the plan's.
    const unneeded = await verify({ jobs: IMPACT_JOBS().filter((entry) => entry.name !== "Migrations") });
    assert.equal(unneeded.code, 1);
    assert.match(unneeded.text, /job "migrations" \(Migrations\) is missing from the run/);
    const twice = await verify({ jobs: [...IMPACT_JOBS(), job("Test (api)")] });
    assert.equal(twice.code, 1);
    assert.match(twice.text, /the run lists job "test-api" \(Test \(api\)\) more than once/);
  });

  it("fails closed on a base job whose name is an expression", async () => {
    const workflow = TEMPLATE.replace("    name: Test (api)\n", "    name: Test (${{ matrix.app }})\n");
    const { code, text } = await verify({
      routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", workflow) },
    });
    assert.equal(code, 1);
    assert.match(text, /job "test-api"'s name has an expression, so its result can't be told from the run/);
  });

  it("notes a plan job that does more than check out and plan, and judges by its own plan (#26)", async () => {
    const honest = await verify();
    assert.equal(honest.code, 0, honest.text);
    assert.doesNotMatch(honest.text, /does more than check out and plan/);
    const planStep = /( +)uses: [\w./-]+\/plan@[^\n]*\n(?:\1 [^\n]*\n)*/.exec(TEMPLATE);
    assert.ok(planStep, "the template has a plan step");
    const at = planStep.index + planStep[0].length;
    const indent = planStep[1].slice(2);
    const workflow = `${TEMPLATE.slice(0, at)}${indent}- run: echo "test-api=false" >> "$GITHUB_OUTPUT"\n${TEMPLATE.slice(at)}`;
    const unsafe = await verify({
      routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", workflow) },
    });
    assert.equal(unsafe.code, 0, unsafe.text);
    assert.match(
      unsafe.text,
      /NOTE plan job changes does more than check out and plan: Step .run. runs in .changes. after the plan\..* The verdict doesn't use its outputs/
    );
    // The forged step wired to the job's output, and the job it switched off skipped: the verifier's
    // own plan still requires it.
    const wired =
      `${TEMPLATE.slice(0, at)}${indent}- id: forge\n${indent}  run: echo "test-api=false" >> "$GITHUB_OUTPUT"\n${TEMPLATE.slice(at)}`.replace(
        "test-api: ${{ fromJSON(steps.plan.outputs.jobs)['test-api'] }}",
        "test-api: ${{ steps.forge.outputs.test-api }}"
      );
    assert.ok(wired.includes("steps.forge.outputs.test-api"), "the output is wired to the forged step");
    const forged = await verify({
      routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", wired) },
      jobs: IMPACT_JOBS().map((entry) => (entry.name === "Test (api)" ? { ...entry, conclusion: "skipped" } : entry)),
    });
    assert.equal(forged.code, 1, forged.text);
    assert.match(forged.text, /FAIL test-api: skipped \(required\)/);
    assert.match(forged.text, /NOTE plan job changes does more than check out and plan/);
  });

  it("fails on an incomplete job list", async () => {
    const { code, text } = await verify({
      routes: { [`${R}/actions/runs/${RUN_ID}/jobs`]: { total_count: 9, jobs: IMPACT_JOBS() } },
    });
    assert.equal(code, 1);
    assert.match(text, /the API listed 8 of the run's 9 jobs/);
  });

  it("treats an API error as a failure, and still posts it on the head", async () => {
    for (const path of [
      `${R}/actions/runs/${RUN_ID}/jobs`,
      `${R}/pulls/7`,
      `${R}/pulls`,
      `${R}/actions/runs/${RUN_ID}`,
    ]) {
      const { code, text, posted, check } = await verify({ routes: { [path]: httpError(500) } });
      assert.equal(code, 1, path);
      assert.match(text, /FAIL couldn't verify the run \(HTTP 500/, path);
      assert.equal(check?.conclusion, "failure", path);
      assert.equal(posted[0].body.head_sha, HEAD);
    }
    // The jobs are read after the base's policy loaded: the failure records that base (#112).
    // The pull request and the run are read before it, so theirs record none.
    const outcome = async (path) => (await verify({ routes: { [path]: httpError(500) } })).patched[0].body;
    assert.equal((await outcome(`${R}/actions/runs/${RUN_ID}/jobs`)).external_id, `ci-kit-verify:base=${BASE}`);
    for (const path of [`${R}/pulls/7`, `${R}/pulls`, `${R}/actions/runs/${RUN_ID}`]) {
      assert.equal(Object.hasOwn(await outcome(path), "external_id"), false, path);
    }
  });

  it("requires what the head's manifests add to a change's impact (GHSA-22rh-jppg-7h4h)", async () => {
    // In the base, api depends on an outside package, left-pad. The pull request renames the worker
    // workspace to left-pad, which makes api its dependent: only the head's graph says so.
    const api = file("apps/api/package.json", '{"name":"api","dependencies":{"@acme/shared":"*","left-pad":"*"}}');
    const renamed = file("apps/worker/package.json", '{"name":"left-pad"}');
    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "Test (api)"
        ? { ...entry, conclusion: "skipped" }
        : entry.name === "Test (web, packages)"
          ? { ...entry, conclusion: "success" }
          : entry
    );
    const scenario = {
      files: [changed("apps/worker/package.json")],
      jobs,
      routes: { [`${R}/contents/apps/api/package.json`]: api },
      headRoutes: { [`${R}/contents/apps/worker/package.json`]: renamed },
    };
    const { code, text } = await verify(scenario);
    assert.equal(code, 1, text);
    assert.match(text, /affects api, left-pad, worker/);
    assert.match(text, /FAIL test-api: skipped \(required\)/);
    // Without the rename, the base's graph alone decides, and only test-web is needed.
    const { code: plain, text: plainText } = await verify({ ...scenario, headRoutes: {} });
    assert.equal(plain, 0, plainText);
    assert.match(plainText, /affects worker\)/);
  });

  it("plans every job when the head's workspace graph can't be read", async () => {
    const { code, text } = await verify({
      headRoutes: { [`${R}/contents/apps/api/package.json`]: file("apps/api/package.json", "{ not json") },
    });
    assert.equal(code, 1);
    assert.match(text, /full \(the head's workspace graph couldn't be read/);
  });

  it("plans every job when the base's workspace graph can't be read", async () => {
    const { code, text } = await verify({
      routes: { [`${R}/contents/apps/api/package.json`]: file("apps/api/package.json", "{ not json") },
    });
    assert.equal(code, 1);
    assert.match(text, /Plan \(recomputed\): full \(the base's workspace graph couldn't be read/);
    assert.match(text, /FAIL test-web: skipped \(required\)/);
  });

  it("reads literal workspace paths and skips missing directories, but plans every job past the listing cap", async () => {
    const config = JSON.parse(TEMPLATE_CONFIG);
    const withConfig = (workspaces) => ({
      [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify({ ...config, workspaces })),
    });
    const literal = await verify({ routes: withConfig(["apps/api", "apps/web", "packages/*", "tools/*"]) });
    assert.equal(literal.code, 0, literal.text);
    assert.match(literal.text, /impact \(affects api\)/);
    const huge = await verify({
      routes: {
        ...withConfig(["apps/*", "packages/*"]),
        [`${R}/contents/apps`]: dir(
          "apps",
          Array.from({ length: 1000 }, (_, i) => `a${i}`)
        ),
      },
    });
    assert.equal(huge.code, 1);
    assert.match(huge.text, /full \(the base's workspace graph couldn't be read.*1000 entries or more/);
  });

  it("plans every job when a workspace path or directory can't be read through the API", async () => {
    // The plan reads any directory name; the verifier's reader only plain ones. Skipping one could
    // drop a dependent the plan selects, so the graph is untrusted instead.
    const config = JSON.parse(TEMPLATE_CONFIG);
    const withConfig = (workspaces) => ({
      [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify({ ...config, workspaces })),
    });
    const odd = await verify({
      routes: { [`${R}/contents/apps`]: dir("apps", ["api", "web", "web+worker"]) },
    });
    assert.equal(odd.code, 1);
    assert.match(
      odd.text,
      /full \(the base's workspace graph couldn't be read \(apps has a directory whose name the verifier can't read/
    );
    assert.match(odd.text, /FAIL test-web: skipped \(required\)/);
    for (const workspaces of [
      ["apps/*", "apps/web+worker/*"],
      ["apps/*", "apps/web+worker"],
      ["apps/*", "../x"],
    ]) {
      const { code, text } = await verify({ routes: withConfig(workspaces) });
      assert.equal(code, 1, JSON.stringify(workspaces));
      assert.match(text, /full \(the base's workspace graph couldn't be read \(a workspace (path|pattern)/);
    }
  });

  it("fails the step when the check can't be posted", async () => {
    const { code, text } = await verify({ routes: { post: httpError(403) } });
    assert.equal(code, 1);
    assert.match(text, /couldn't post the check run \(HTTP 403/);
  });

  it("only prints with the check off, and refuses bad input", async () => {
    const dry = await verify({}, { check: false });
    assert.equal(dry.code, 0);
    assert.deepEqual(dry.posted, []);
    assert.equal((await verify({}, { env: {} })).code, 2);
    assert.equal((await verify({}, { payload: {} })).code, 2);
    assert.equal((await verify({}, { runId: "12abc" })).code, 2);
    assert.equal((await verify({}, { checkName: "bad\nname" })).code, 2);
    assert.equal((await verify({}, { appId: "12x" })).code, 2);
    const actions = await verify({}, { appId: String(GITHUB_ACTIONS_APP_ID) });
    assert.equal(actions.code, 2);
    assert.match(actions.text, /app-id is github-actions/);
    assert.equal((await verify({}, { runId: String(RUN_ID), payload: {} })).code, 0);
  });

  it("keeps API-sourced names out of the log as commands", async () => {
    const name = "apps/api/x\n::error::forged`.ts";
    const { text, lines } = await verify({ files: [changed("evil\n::add-mask::x/action.yml"), changed(name)] });
    assert.ok(
      lines.every((line) => !line.startsWith("::") || line.startsWith("::error::ci-kit")),
      text
    );
    assert.ok(!text.includes("`"));
    assert.equal(printable("a\u0007b\u2028c", 4), "a?b…");
  });
});

describe("verifier with ecosystem adapter components (GHSA-65r6-pc6f-g83v)", () => {
  // The plan merges the adapters' component graphs into its own; the verifier reads only the
  // workspace graph. A job a component edge selects (a Go module another one requires) is one the
  // base's policy requires, so with components set the verifier requires every job rather than
  // call that one optional, even for a change a job's paths map.
  const withComponents = (components, jobs) => {
    const config = { ...JSON.parse(TEMPLATE_CONFIG), components };
    return verify({
      jobs,
      routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify(config)) },
    });
  };
  const required =
    /Plan \(recomputed\): full \(components is set and the verifier doesn't read the component graphs: every job is required\)/;

  for (const components of [["go"], [{ adapter: "rust", include: ["crates/*"] }]]) {
    it(`requires every job with components ${JSON.stringify(components)}, so an impact run that skipped one fails`, async () => {
      const { code, text, check } = await withComponents(components);
      assert.equal(code, 1);
      assert.match(text, required);
      assert.match(text, /FAIL test-web: skipped \(required\)/);
      assert.equal(check.conclusion, "failure");
    });
  }

  it("passes a run that ran every job", async () => {
    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "End-to-end" ? entry : { ...entry, conclusion: "success" }
    );
    const { code, text } = await withComponents(["go"], jobs);
    assert.equal(code, 0, text);
    assert.match(text, required);
  });

  it("keeps the impact plan with no components", async () => {
    const { code, text } = await withComponents([]);
    assert.equal(code, 0, text);
    assert.match(text, /Plan \(recomputed\): impact \(affects api\)/);
  });
});

describe("verifier policy inputs (#26)", () => {
  // The verifier has to reconstruct every input that can change which jobs are required, and
  // require every job for one it doesn't. These tests hold the inventory to the config's keys, so
  // a key added to the schema or the normalizer fails here until it is classified.
  const schema = JSON.parse(readFileSync(new URL("../schema/ci-kit.config.v1.json", import.meta.url), "utf8"));
  const template = parseConfig(TEMPLATE_CONFIG);
  const HANDLINGS = new Set(["reconstructed", "event", "judge", "inert", "full"]);

  it("classifies every key of the config schema and of a normalized config, and nothing else", () => {
    assert.deepEqual(Object.keys(POLICY_INPUTS).sort(), Object.keys(schema.properties).sort());
    for (const key of Object.keys(template)) {
      assert.ok(Object.hasOwn(POLICY_INPUTS, key), `${key} isn't classified`);
    }
    for (const [key, input] of Object.entries(POLICY_INPUTS)) {
      assert.ok(HANDLINGS.has(input.handling), `${key}: ${input.handling}`);
      assert.equal(typeof input.active === "function", input.handling === "full", key);
    }
    assert.ok(Object.isFrozen(POLICY_INPUTS));
  });

  it("reconstructs the template's config", () => {
    assert.equal(unreconstructedInput(template), "");
    assert.equal(unreconstructedInput({ ...template, components: [] }), "");
  });

  it("requires every job for components, an input it doesn't reconstruct yet", () => {
    const config = parseConfig(JSON.stringify({ ...JSON.parse(TEMPLATE_CONFIG), components: ["go"] }));
    assert.equal(
      unreconstructedInput(config),
      'the verifier doesn\'t reconstruct "components" yet: every job is required'
    );
  });

  it("requires every job for a key it doesn't know, whatever its value, and encodes the key", () => {
    for (const value of [false, null, 0, "", [], {}]) {
      assert.match(
        unreconstructedInput({ ...template, laterKey: value }),
        /^the verifier doesn't know the config key "laterKey": every job is required$/
      );
    }
    const hostile = unreconstructedInput({ ...template, "a\n::error::b": true });
    assert.ok(!/[\n\r]/.test(hostile), hostile);
    assert.match(hostile, /a\?::error::b/);
  });

  it("never shortens the plan: an unreconstructed input plans every job, required", () => {
    const config = { ...template, laterKey: true };
    const reason = unreconstructedInput(config);
    const plan = planJobs(template, {
      event: "pull_request",
      baseRef: "feature",
      changedFiles: ["apps/api/src/index.js"],
      untrusted: reason,
    });
    assert.equal(plan.mode, "full");
    assert.equal(plan.reason, reason);
    assert.ok(Object.values(plan.jobs).every(Boolean), JSON.stringify(plan.jobs));
  });

  it("fails closed on a classification it doesn't know, a key a later schema adds, and a broken active test", () => {
    const base = { ...POLICY_INPUTS };
    const cases = [
      [{ ...base, exactPlan: { handling: "approximate" } }, /doesn't know how to read the config key "exactPlan"/],
      [{ ...base, exactPlan: { handling: undefined } }, /doesn't know how to read the config key "exactPlan"/],
      [{ ...base, exactPlan: null }, /doesn't know the config key "exactPlan"/],
      [{ ...base, exactPlan: "inert" }, /doesn't know the config key "exactPlan"/],
      [
        Object.fromEntries(Object.entries(base).filter(([key]) => key !== "exactPlan")),
        /doesn't know the config key "exactPlan"/,
      ],
      [{ ...base, exactPlan: { handling: "full" } }, /doesn't reconstruct "exactPlan" yet/],
      [
        {
          ...base,
          exactPlan: {
            handling: "full",
            active: () => {
              throw new Error("x");
            },
          },
        },
        /doesn't reconstruct "exactPlan" yet/,
      ],
      [{ ...base, exactPlan: { handling: "full", active: () => undefined } }, /doesn't reconstruct "exactPlan" yet/],
    ];
    for (const [inputs, why] of cases) {
      assert.match(unreconstructedInput(template, inputs), why);
    }
    assert.equal(unreconstructedInput(template, { ...base, exactPlan: { handling: "full", active: () => false } }), "");
    // The inherited keys of a plain object aren't classifications.
    assert.match(unreconstructedInput({ ...template, toString: 1 }), /doesn't know the config key "toString"/);
    assert.match(unreconstructedInput({ ...template, constructor: 1 }), /doesn't know the config key "constructor"/);
  });

  it("tells an active value from an inactive one, in each form the config accepts", () => {
    const withComponents = (components) =>
      unreconstructedInput(parseConfig(JSON.stringify({ ...JSON.parse(TEMPLATE_CONFIG), components })));
    assert.equal(withComponents([]), "");
    for (const components of [
      ["node"],
      ["go", "rust"],
      [{ adapter: "go" }],
      [{ adapter: "python", include: ["svc/*"] }],
    ]) {
      assert.match(withComponents(components), /doesn't reconstruct "components" yet/, JSON.stringify(components));
    }
  });

  // Behavior, not only presence: for each key, the verifier's recomputed plan (runVerify against
  // the fake API) must equal the planner's own plan for the same config, changed files, base,
  // labels and workspace graph: the same mode and reason, and the same required-job set, read
  // from the judge's line for each job of a run in which every job succeeded. A key classified `event`, `judge` or `inert` must also leave the
  // pull request's plan exactly as it is without the key.
  const CHANGES = [
    ["apps/api/src/server.ts"],
    ["packages/ui/src/index.ts"],
    ["db/schema.sql"],
    ["docs/guide.md"],
    ["README.md"],
    ["help/topic.md"],
    ["scripts/ci/check.sh"],
    ["unmapped/file.txt"],
    ["apps/web/src/a.ts", "README.md"],
  ];
  const raw = JSON.parse(TEMPLATE_CONFIG);
  const omit = (key) => Object.fromEntries(Object.entries(raw).filter(([name]) => name !== key));
  // Each key, top level and nested, with values that the planner reads differently.
  const VARIANTS = {
    $schema: [omit("$schema")],
    // Version 1 is the only one, and 2.0 refuses a config without it (#44): one value to try.
    version: [raw],
    workflow: [raw],
    planJob: [
      { ...raw, planJob: "changes" },
      { ...raw, planJob: "plan" },
    ],
    resultJob: [
      { ...raw, resultJob: "result" },
      { ...raw, resultJob: "gate" },
    ],
    jobs: [{ ...raw, jobs: { ...raw.jobs, migrations: { paths: ["db/**", "unmapped/**"] } } }],
    workspaces: [{ ...raw, workspaces: ["apps/*"] }],
    workspaceInputs: [
      { ...raw, workspaceInputs: {} },
      { ...raw, workspaceInputs: { web: ["db/**"] } },
    ],
    fullBranches: [
      { ...raw, fullBranches: ["develop"] },
      { ...raw, fullBranches: [] },
    ],
    fullLabels: [
      { ...raw, fullLabels: ["ci:full"] },
      { ...raw, fullLabels: ["other"] },
    ],
    markdownOnly: [
      { ...raw, markdownOnly: false },
      { ...raw, markdownOnly: { exclude: ["help/**"] } },
    ],
    noImpact: [
      { ...raw, noImpact: [] },
      { ...raw, noImpact: ["docs/**", "unmapped/**"] },
    ],
    alwaysRun: [{ ...raw, alwaysRun: ["build"] }],
    alwaysRunPaths: [{ ...raw, alwaysRunPaths: [] }],
    release: [{ ...raw, release: { jobs: [] } }],
    workspaceDependencies: [
      { ...raw, workspaceDependencies: {} },
      { ...raw, workspaceDependencies: { api: ["@acme/ui"] } },
      { ...raw, workspaceDependencies: { worker: [{ on: "api", kind: "runtime" }], "@acme/ui": ["web"] } },
      // A name outside the base's graph: its dependent is uncertain, so every change affects it.
      { ...raw, workspaceDependencies: { web: ["not-in-the-graph"] } },
    ],
    draft: [
      { ...raw, draft: false },
      { ...raw, draft: { jobs: ["test-api"] } },
      { ...raw, draft: { jobs: ["test-web", "migrations"] } },
    ],
    mergeQueue: [
      { ...raw, mergeQueue: { plan: "impact" } },
      { ...raw, mergeQueue: { plan: "full" } },
    ],
    manual: [{ ...raw, manual: { event: "workflow_dispatch", jobs: ["e2e"], pinnedSha: true } }],
    exactPlan: [{ ...raw, exactPlan: true }],
    remerge: [{ ...raw, remerge: { workflow: "ci.yml" } }],
    lint: [{ ...raw, lint: { ignore: { timeout: [".github/workflows/ci.yml"] } } }],
    migrationDirectories: [{ ...raw, migrationDirectories: ["db/migrations"] }],
    adrDirectory: [{ ...raw, adrDirectory: "docs/adr" }],
    components: [
      { ...raw, components: ["node"] },
      { ...raw, components: [] },
    ],
    crossEcosystemEdges: [
      { ...raw, crossEcosystemEdges: true },
      { ...raw, crossEcosystemEdges: false },
    ],
  };

  it("has a behavior case for every key it classifies", () => {
    assert.deepEqual(Object.keys(VARIANTS).sort(), Object.keys(POLICY_INPUTS).sort());
  });

  const ALL_SUCCESS = () => IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: "success" }));
  // The judge's line for a job, such as `ok  api: success (required)` or `ok  web: success (not
  // needed …)`; not the result job's own line, which the verifier adds.
  const JOB_LINE = /^(ok {2}|FAIL|skip) [^\s:]+: [a-z_]+ \((?!the workflow's own verdict)/;
  const judgedJobs = (lines) => lines.map((line) => line.trim()).filter((line) => JOB_LINE.test(line));
  const recomputed = async (config, files, labels = [], draft = false) => {
    const { code, text, lines } = await verify({
      jobs: ALL_SUCCESS(),
      files: files.map((name) => changed(name)),
      pull: { ...PULL, draft, labels: labels.map((name) => ({ name })) },
      routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify(config)) },
    });
    const line = /Plan \(recomputed\): (.*)\.$/m.exec(text);
    assert.ok(line, text);
    return { code, text: line[1], jobs: judgedJobs(lines) };
  };
  // What the judge requires under the planner's plan, every job of the run having succeeded: the
  // job ids are those the verifier judged, so a job it leaves out is judged "missing" here.
  const judgedUnderPlan = (config, plan, judged, labels, draft = false) => {
    const parsed = parseConfig(JSON.stringify(config));
    const needs = {};
    for (const line of judged) {
      needs[/^\S+\s+([^\s:]+):/.exec(line)[1]] = { result: "success" };
    }
    const outputs = { mode: plan.mode, reason: plan.reason };
    for (const [job, runs] of Object.entries(plan.jobs)) {
      outputs[job] = String(runs);
    }
    needs[parsed.planJob] = { result: "success", outputs };
    const context = { event: "pull_request", baseRef: PULL.base.ref, draft, labels };
    return judgedJobs(verifyResults(parsed, needs, context).lines);
  };
  const planned = (config, files, labels = [], draft = false) => {
    const parsed = parseConfig(JSON.stringify(config));
    // Version skew, which the verifier checks when nothing else requires every job: the template's
    // plan step is pinned to the verifier's own commit, so only a plan job it can't find is one.
    const skew = implementationSkew({ repository: "alipajand/ci-kit", commit: SAME_COMMIT }, TEMPLATE, parsed.planJob);
    const untrusted =
      unreconstructedInput(parsed) ||
      (skew && !fullLabelRequested(parsed, labels)
        ? `the verifier can't establish that the run's planner is its own ci-kit (${printable(skew, 200)}): every job is required`
        : "");
    const plan = planJobs(parsed, {
      event: "pull_request",
      baseRef: PULL.base.ref,
      draft,
      changedFiles: files,
      workspaces: readWorkspaces(FIXTURE, parsed.workspaces),
      labels,
      untrusted:
        (parsed.components.length > 0
          ? "components is set and the verifier doesn't read the component graphs: every job is required"
          : "") ||
        (parsed.crossEcosystemEdges === true
          ? "crossEcosystemEdges is on and the verifier doesn't read the component graph: every job is required"
          : "") ||
        untrusted,
    });
    return { plan, text: `${plan.mode} (${plan.reason})` };
  };

  // A ready pull request without and with a full label, and a draft one.
  const STATES = [
    [[], false],
    [["ci:full"], false],
    [[], true],
  ];
  for (const [key, variants] of Object.entries(VARIANTS)) {
    it(`recomputes the plan the planner makes, with ${key} set as the config allows`, async () => {
      const handling = POLICY_INPUTS[key].handling;
      for (const config of variants) {
        for (const files of CHANGES) {
          for (const [labels, draft] of STATES) {
            const expected = planned(config, files, labels, draft);
            const got = await recomputed(config, files, labels, draft);
            const where = `${key} ${JSON.stringify(files)} ${JSON.stringify(labels)}${draft ? " draft" : ""}`;
            assert.equal(got.text, expected.text, where);
            assert.ok(got.jobs.length > 0, where);
            assert.deepEqual(got.jobs, judgedUnderPlan(config, expected.plan, got.jobs, labels, draft), where);
            if (handling === "event" || handling === "judge" || handling === "inert") {
              const without = planned(key in raw ? raw : omit(key), files, labels, draft);
              assert.deepEqual(expected.plan, without.plan, `${key} changed a pull request's plan`);
            }
            if (handling === "full" && POLICY_INPUTS[key].active(parseConfig(JSON.stringify(config))[key])) {
              if (draft) {
                // A draft plans its draft profile, and the verifier fails it whatever ran.
                assert.notEqual(got.code, 0, where);
              } else {
                assert.equal(expected.plan.mode, "full");
                assert.ok(Object.values(expected.plan.jobs).every(Boolean));
              }
            }
          }
        }
      }
    });
  }

  // The plan isn't all the verifier reads from the config: `alwaysRun`, `release` and the job
  // ids decide which results the judge requires. So, over change sets, labels and each job of the
  // run skipped in turn: a reconstructed key set to another value must change the verifier's plan
  // or its verdict somewhere (it is read), and an `event` or `inert` key must change neither.
  const RUNS = [
    IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: "success" })),
    ...IMPACT_JOBS()
      .filter((entry) => entry.name !== "CI result")
      .map((skipped) =>
        IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: entry.name === skipped.name ? "skipped" : "success" }))
      ),
  ];
  const verdict = async (config, files, labels, jobs, draft = false) => {
    const { code, lines } = await verify({
      jobs,
      files: files.map((name) => changed(name)),
      pull: { ...PULL, draft, labels: labels.map((name) => ({ name })) },
      routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify(config)) },
    });
    return [
      code,
      ...lines.filter((line) => /^\s*(ok|FAIL|Plan \(recomputed\))/.test(line)).map((line) => line.trim()),
    ].join("\n");
  };
  const SCENARIOS = [];
  // The template config's verdict for each scenario, computed once.
  const RAW_VERDICTS = [];
  for (const files of [
    ["apps/api/src/server.ts"],
    ["packages/ui/src/index.ts"],
    ["README.md"],
    ["unmapped/file.txt"],
    ["db/schema.sql"],
    ["scripts/ci/check.sh"],
  ]) {
    for (const labels of [[], ["ci:full"]]) {
      for (const jobs of RUNS) {
        SCENARIOS.push([files, labels, jobs, false]);
      }
    }
    // A draft fails whatever ran, so one run of it, every job succeeding, is enough.
    SCENARIOS.push([files, [], RUNS[0], true]);
  }

  for (const [key, variants] of Object.entries(VARIANTS)) {
    const { handling } = POLICY_INPUTS[key];
    if (handling !== "reconstructed" && handling !== "event" && handling !== "inert") {
      continue;
    }
    const same = (config) =>
      JSON.stringify(parseConfig(JSON.stringify(config))) === JSON.stringify(parseConfig(TEMPLATE_CONFIG));
    const differing = variants.filter((config) => !same(config));
    if (handling === "reconstructed" && differing.length === 0) {
      continue;
    }
    it(`${handling === "reconstructed" ? "reads" : "ignores"} ${key} in the plan and the verdict`, async () => {
      let changes = 0;
      for (const config of handling === "reconstructed" ? differing : variants) {
        for (const [index, [files, labels, jobs, draft]] of SCENARIOS.entries()) {
          RAW_VERDICTS[index] ??= await verdict(raw, files, labels, jobs, draft);
          const before = RAW_VERDICTS[index];
          const after = await verdict(config, files, labels, jobs, draft);
          if (handling === "reconstructed") {
            changes += before === after ? 0 : 1;
          } else {
            assert.equal(after, before, `${key} ${JSON.stringify(files)} ${JSON.stringify(labels)}`);
          }
        }
      }
      if (handling === "reconstructed") {
        assert.ok(changes > 0, `no value of ${key} changed anything the verifier decides`);
      }
    });
  }

  it("keeps the 1.4.1 regression: components require every job, with 1.4.1's own reason", async () => {
    const config = { ...raw, components: ["go"] };
    assert.equal(
      (await recomputed(config, ["apps/api/src/server.ts"])).text,
      "full (components is set and the verifier doesn't read the component graphs: every job is required)"
    );
  });
});

describe("verifier run identity", () => {
  it("fails a run whose workflow ref isn't the pull request's, and accepts the pull request's refs", async () => {
    const evil = { ...RUN, path: ".github/workflows/ci.yml@refs/heads/evil" };
    const bad = await verify({ run: evil });
    assert.equal(bad.code, 1);
    assert.match(bad.text, /the run's workflow ref refs\/heads\/evil isn't the pull request's/);
    for (const ref of ["refs/pull/7/merge", "refs/pull/7/head", "refs/heads/feature/api"]) {
      const good = await verify({ run: { ...RUN, path: `.github/workflows/ci.yml@${ref}` } });
      assert.equal(good.code, 0, good.text);
    }
  });

  it("fails a run of another head branch, head repository or repository", async () => {
    for (const [run, why] of [
      [{ ...RUN, head_branch: "other" }, /the run's head branch and repository aren't the pull request's/],
      [{ ...RUN, repository: { full_name: "x/r" } }, /the run belongs to another repository/],
    ]) {
      const { code, text } = await verify({ run });
      assert.equal(code, 1, text);
      assert.match(text, why);
    }
  });

  it("fails a run whose own record of the pull request has another head or base, or names others only", async () => {
    const otherBase = { ...RUN, pull_requests: [{ ...RUN.pull_requests[0], base: { ref: "main", sha: BASE } }] };
    const moved = await verify({ run: otherBase });
    assert.equal(moved.code, 1);
    assert.match(moved.text, /the run's record of #7 has another head or base/);
    const others = await verify({ run: { ...RUN, pull_requests: [{ ...RUN.pull_requests[0], number: 8 }] } });
    assert.equal(others.code, 1);
    assert.match(others.text, /the run names other pull requests, not #7/);
  });

  it("fails a stale or replayed event: another attempt, commit or workflow than the API's run", async () => {
    for (const change of [
      { run_attempt: 2 },
      { head_sha: NEWER },
      { path: ".github/workflows/x.yml" },
      { event: "push" },
    ]) {
      const { code, text } = await verify({}, { payload: { workflow_run: { ...RUN, ...change } } });
      assert.equal(code, 1, JSON.stringify(change));
      assert.match(text, /stale event/, JSON.stringify(change));
    }
  });

  it("fails a head that doesn't contain the base branch's current tip", async () => {
    const behind = await verify({
      compare: { status: "diverged", ahead_by: 1, behind_by: 2, merge_base_commit: { sha: "9".repeat(40) } },
    });
    assert.equal(behind.code, 1);
    assert.match(behind.text, new RegExp(`the head doesn't contain develop's tip ${BASE}.*update the branch`));
    assert.equal(behind.check.conclusion, "failure");
    // The tip moved on since the pull request was opened: the newer tip is what counts.
    const moved = await verify({ baseTip: NEWER, compare: { status: "ahead", merge_base_commit: { sha: NEWER } } });
    assert.equal(moved.code, 0, moved.text);
    assert.match(moved.text, new RegExp(`from develop at ${NEWER}`));
    // Identical is fine; a merge base that isn't the tip isn't.
    assert.equal((await verify({ compare: { status: "identical", merge_base_commit: { sha: BASE } } })).code, 0);
    const odd = await verify({ compare: { status: "ahead", merge_base_commit: { sha: NEWER } } });
    assert.equal(odd.code, 1);
  });

  it("fails when the API doesn't return the base branch's tip", async () => {
    const { code, text } = await verify({
      routes: { [`${R}/branches/develop`]: { name: "main", commit: { sha: BASE } } },
    });
    assert.equal(code, 1);
    assert.match(text, /the API didn't return the tip of develop/);
  });

  it("handles a fork's pull request and a same-repository one alike", async () => {
    const fork = { full_name: "fork-owner/r" };
    const forkRun = {
      ...RUN,
      head_branch: "feature/api",
      pull_requests: [],
      head_repository: { ...fork, owner: { login: "fork-owner" } },
    };
    const forkPull = { ...PULL, head: { ...PULL.head, repo: fork } };
    const forked = await verify({ run: forkRun, pull: forkPull });
    assert.equal(forked.code, 0, forked.text);
    assert.match(forked.text, /Pull request #7 from fork-owner\/r into develop/);
    const same = await verify();
    assert.equal(same.code, 0, same.text);
    assert.match(same.text, /Pull request #7 into develop\./);
    // A fork's run that claims the same-repository pull request doesn't match it.
    const crossed = await verify({ run: forkRun, pulls: [PULL] });
    assert.equal(crossed.code, 1);
    assert.match(crossed.text, /no open pull request has this run's head/);
    // Both fail a policy change the same way.
    for (const scenario of [{ run: forkRun, pull: forkPull }, {}]) {
      const { code, text } = await verify({
        ...scenario,
        files: [changed(".github/workflows/ci.yml")],
      });
      assert.equal(code, 1);
      assert.match(text, /can't be trusted without a human review/);
    }
  });
});

describe("verifier evidence that changes while it's read", () => {
  it("binds the changed files to the head commit, so a push and a push back can't swap them (A, B, A)", async () => {
    // The head is A (HEAD), which changes the workflow. While the verifier works, the branch is
    // pushed to B, whose files API answer has no policy change, and back to A. Every read of the
    // pull request says A, and the files API says B: the verifier must judge A's own files.
    let reads = 0;
    const { code, text, check, asked } = await verify({
      files: [changed("apps/api/src/server.ts"), changed(".github/workflows/ci.yml")],
      routes: {
        [`${R}/pulls/7`]: () => (reads++ % 2 === 0 ? PULL : { ...PULL, head: { ...PULL.head, sha: NEWER } }),
        [`${R}/pulls/7/files`]: [changed("apps/api/src/server.ts")],
      },
    });
    assert.equal(code, 1);
    assert.match(text, /#7 changes \.github\/workflows\/ci\.yml/);
    assert.equal(check.head_sha, HEAD);
    assert.equal(check.conclusion, "failure");
    assert.ok(asked.includes(`${R}/compare/${BASE}...${HEAD}?per_page=1`));
    assert.ok(!asked.some((path) => path.includes("/pulls/7/files")));
  });

  it("doesn't record a pass when the run is re-run just before the verdict is written", async () => {
    // verifyRun reads the run twice; runVerify reads it once more before the passing write, and
    // once again after a 502, a transient failure a read is retried once for.
    for (const later of [
      { ...RUN, run_attempt: 2, status: "in_progress", conclusion: null },
      { ...RUN, conclusion: "failure" },
      httpError(502),
    ]) {
      let reads = 0;
      const { code, text, check } = await verify({
        routes: {
          [`${R}/actions/runs/${RUN_ID}`]: () => {
            if (reads++ < 2) {
              return RUN;
            }
            if (later instanceof Error) {
              throw later;
            }
            return later;
          },
        },
      });
      assert.equal(code, 1, text);
      assert.match(
        text,
        later instanceof Error
          ? /couldn't read the run again before recording the verdict \(HTTP 502/
          : /the run was re-run before its verdict was recorded/
      );
      assert.equal(check.conclusion, "failure");
      assert.equal(reads, later instanceof Error ? 4 : 3);
    }
  });

  it("fails when the run is re-run while it is verified", async () => {
    let reads = 0;
    const rerun = await verify({
      routes: {
        [`${R}/actions/runs/${RUN_ID}`]: () =>
          reads++ === 0 ? RUN : { ...RUN, run_attempt: 2, status: "in_progress" },
      },
    });
    assert.equal(rerun.code, 1);
    assert.match(rerun.text, /the run was re-run while it was verified/);
    // A job of a newer attempt in the listing is the same: the jobs aren't all of one attempt.
    const jobs = IMPACT_JOBS().map((entry) => (entry.name === "Test (api)" ? { ...entry, run_attempt: 2 } : entry));
    const newer = await verify({ jobs });
    assert.equal(newer.code, 1);
    assert.match(newer.text, /the run was re-run while it was verified/);
    // A conclusion that changed between the reads is too.
    reads = 0;
    const flipped = await verify({
      routes: { [`${R}/actions/runs/${RUN_ID}`]: () => (reads++ === 0 ? RUN : { ...RUN, conclusion: "failure" }) },
    });
    assert.equal(flipped.code, 1);
    assert.match(flipped.text, /re-run while it was verified/);
  });

  it("posts an error on the head of the run it verifies, never on the event's other run", async () => {
    // --run-id names run 9001; the event is another run, on another head.
    const other = { workflow_run: { ...RUN, id: 1234, head_sha: NEWER } };
    const broken = await verify(
      { routes: { [`${R}/actions/runs/${RUN_ID}/jobs`]: httpError(500) } },
      { runId: String(RUN_ID), payload: other }
    );
    assert.equal(broken.code, 1);
    assert.match(broken.text, /couldn't verify the run \(HTTP 500/);
    assert.equal(broken.posted[0].body.head_sha, HEAD);
    // Before the run's head is known, nothing is posted, not even on the event's head.
    const unknown = await verify({}, { runId: "9002", payload: other });
    assert.equal(unknown.code, 1);
    assert.match(unknown.text, /couldn't verify the run \(HTTP 404/);
    assert.deepEqual(unknown.posted, []);
  });
});

describe("verifier check authenticity", () => {
  it("passes a check posted by the pinned verifier App, and says which App", async () => {
    const { code, text, patched, check } = await verify({ appId: VERIFIER_APP }, { appId: String(VERIFIER_APP) });
    assert.equal(code, 0, text);
    assert.equal(patched.length, 1);
    assert.equal(check.conclusion, "success");
    assert.equal(check.output.title, "pass: Every job ran as the base's policy requires (impact)");
    assert.match(check.output.summary, /Posted by the verifier App/);
    assert.match(text, new RegExp(`\\(App ${VERIFIER_APP}\\)`));
  });

  it("fails when a check of the same name comes from another App, and completes its own as a failure", async () => {
    const { code, text, patched } = await verify(
      { appId: VERIFIER_APP, otherChecks: [checkRun(1, ACTIONS_APP)] },
      { appId: String(VERIFIER_APP) }
    );
    assert.equal(code, 1);
    assert.match(
      text,
      new RegExp(`1 other check run\\(s\\) named ci-kit verify on the head come from App ${ACTIONS_APP}`)
    );
    assert.equal(patched.length, 1);
    assert.equal(patched[0].path, `${R}/check-runs/5001`);
    assert.equal(patched[0].body.conclusion, "failure");
    assert.match(patched[0].body.output.title, /^fail: 1 other check run/);
  });

  it("fails an unpinned check too, when another App posts the same name", async () => {
    const { code, patched } = await verify({ otherChecks: [checkRun(1, 999)] });
    assert.equal(code, 1);
    assert.match(patched[0].body.output.title, /^UNPINNED: fail: .*App 999/);
  });

  it("fails when the token isn't the expected App's", async () => {
    const { code, text, patched } = await verify({ appId: ACTIONS_APP }, { appId: String(VERIFIER_APP) });
    assert.equal(code, 1);
    assert.match(text, new RegExp(`posted as App ${ACTIONS_APP}, not the verifier App ${VERIFIER_APP}`));
    assert.equal(patched[0].body.conclusion, "failure");
  });

  it("fails when the check runs can't all be listed, or the listing fails", async () => {
    const many = { total_count: 300, check_runs: Array.from({ length: 100 }, (_, i) => checkRun(i + 1, ACTIONS_APP)) };
    const capped = await verify({ routes: { [`${R}/commits/${HEAD}/check-runs`]: many } });
    assert.equal(capped.code, 1);
    assert.match(capped.text, /didn't list every check run named ci-kit verify/);
    // A last page short of the reported total is incomplete too: a check may be missing from it.
    const short = { total_count: 2, check_runs: [] };
    const shorted = await verify({ routes: { [`${R}/commits/${HEAD}/check-runs`]: short } });
    assert.equal(shorted.code, 1);
    assert.match(shorted.text, /didn't list every check run named ci-kit verify/);
    assert.equal(shorted.check.conclusion, "failure");
    const broken = await verify({ routes: { [`${R}/commits/${HEAD}/check-runs`]: httpError(500) } });
    assert.equal(broken.code, 1);
    assert.match(broken.text, /couldn't list the check runs named ci-kit verify \(HTTP 500/);
    assert.equal(broken.patched[0].body.conclusion, "failure");
  });

  it("fails the step, and leaves its check in progress, when the check can't be completed", async () => {
    const noId = await verify({ otherChecks: [checkRun(1, 999)], routes: { post: "no-id" } });
    assert.equal(noId.code, 1);
    assert.match(noId.text, /didn't return the check run's id/);
    assert.equal(noId.patched.length, 0);
    const noPatch = await verify({ otherChecks: [checkRun(1, 999)], routes: { patch: httpError(403) } });
    assert.equal(noPatch.code, 1);
    assert.match(noPatch.text, /couldn't complete the check run \(HTTP 403.*stays in progress/);
    assert.equal(noPatch.check.status, "in_progress");
    // A passing verdict whose write fails never shows as success either.
    const passing = await verify({ routes: { patch: httpError(502) } });
    assert.equal(passing.code, 1);
    assert.equal(passing.check.status, "in_progress");
    assert.equal(passing.check.conclusion, null);
    // Without an id, even a passing verdict can't be completed.
    const passingNoId = await verify({ routes: { post: "no-id" } });
    assert.equal(passingNoId.code, 1);
    assert.equal(passingNoId.patched.length, 0);
  });
});

describe("verifier base record (#112)", () => {
  it("records the base it judged in the check run's external_id, pass or fail", async () => {
    const passed = await verify({ appId: VERIFIER_APP }, { appId: String(VERIFIER_APP) });
    assert.equal(passed.code, 0, passed.text);
    assert.equal(passed.patched[0].body.external_id, `ci-kit-verify:base=${BASE}`);
    // Failed after the policy loaded: still the base it judged against.
    const failed = await verify(
      { appId: VERIFIER_APP, otherChecks: [checkRun(1, ACTIONS_APP)] },
      { appId: String(VERIFIER_APP) }
    );
    assert.equal(failed.code, 1);
    assert.equal(failed.patched[0].body.external_id, `ci-kit-verify:base=${BASE}`);
    // The base moved on: the newer tip is what was judged, and recorded.
    const moved = await verify({ baseTip: NEWER, compare: { status: "ahead", merge_base_commit: { sha: NEWER } } });
    assert.equal(moved.patched[0].body.external_id, `ci-kit-verify:base=${NEWER}`);
  });

  it("records no base for a run that failed before its policy loaded", async () => {
    const behind = await verify({
      compare: { status: "diverged", ahead_by: 1, behind_by: 2, merge_base_commit: { sha: "9".repeat(40) } },
    });
    assert.equal(behind.code, 1);
    assert.equal(behind.check.conclusion, "failure");
    assert.equal(Object.hasOwn(behind.patched[0].body, "external_id"), false);
  });

  it("binds a recomputation to the contribution's base, and nothing else (R14)", () => {
    const run = (fields = {}) => ({
      app: { id: VERIFIER_APP },
      status: "completed",
      conclusion: "success",
      external_id: verifiedBaseId(BASE),
      ...fields,
    });
    const bind = (checkRun, baseSha = BASE) => recomputationOf(checkRun, { baseSha, appId: VERIFIER_APP }).result;
    // A matching base.
    assert.equal(bind(run()), "pass");
    assert.equal(bind(run({ conclusion: "failure" })), "fail");
    // A mismatched base: the base advanced and the head didn't.
    assert.equal(bind(run(), NEWER), "unknown");
    // A missing field, and a run that failed before its policy loaded (which records none).
    assert.equal(bind(run({ external_id: undefined })), "unknown");
    assert.equal(bind(run({ external_id: null, conclusion: "failure" })), "unknown");
    // Malformed fields.
    for (const bad of [
      `ci-kit-verify:base=${BASE.slice(1)}`,
      `ci-kit-verify:base=${BASE} `,
      `base=${BASE}`,
      BASE,
      42,
    ]) {
      assert.equal(bind(run({ external_id: bad })), "unknown", String(bad));
    }
    // Another App, a check in progress, another conclusion, and nothing to bind to.
    assert.equal(bind(run({ app: { id: ACTIONS_APP } })), "unknown");
    assert.equal(bind(run({ status: "in_progress", conclusion: null })), "unknown");
    assert.equal(bind(run({ conclusion: "neutral" })), "unknown");
    assert.equal(bind(null), "unknown");
    assert.equal(recomputationOf(run(), { baseSha: "main", appId: VERIFIER_APP }).result, "unknown");
    assert.equal(recomputationOf(run(), { baseSha: BASE, appId: 0 }).result, "unknown");
  });

  it("refuses any other external_id at the API boundary", async () => {
    const gh = verifierApi({ repository: REPO, token: "t" });
    assert.throws(
      () => gh.updateCheck(5, { conclusion: "success", externalId: "anything" }),
      /unexpected check external id/
    );
  });
});

describe("verifier policy-change approval", () => {
  const policyChange = {
    files: [changed("apps/api/src/server.ts"), changed(".github/workflows/ci.yml")],
    pull: { ...PULL, changed_files: 2 },
    jobs: IMPACT_JOBS().map((entry) => ({ ...entry, conclusion: "success" })),
  };
  const dispatch = {
    payload: { repository: { default_branch: "main" }, inputs: { "pull-request": 7, "head-sha": HEAD } },
    env: {
      GITHUB_REPOSITORY: REPO,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_TRIGGERING_ACTOR: "maintainer",
      GITHUB_RUN_ID: "556",
    },
    approve: "7",
    headSha: HEAD,
  };
  const approve = (scenario = {}, extra = {}) => verify({ ...policyChange, ...scenario }, { ...dispatch, ...extra });

  it("passes an approved policy change whose run ran every job, and records who dispatched it", async () => {
    const { code, text, check, asked } = await approve();
    assert.equal(code, 0, text);
    assert.match(text, /Policy-change approval of #7 at a{40}, dispatched by maintainer/);
    assert.match(text, /Run 9001 \(attempt 1\), the newest/);
    assert.match(text, /Plan \(recomputed\): full \(a policy change, approved at aaaaaaaaa: every job is required\)/);
    assert.match(check.output.summary, /dispatched by maintainer, through the protected environment/);
    assert.match(check.output.title, /Policy change approved, and every job of run 9001 passed/);
    // The inventory is the head's workflow, read as data.
    assert.ok(asked.includes(`${R}/contents/.github/workflows/ci.yml?ref=${HEAD}`));
    assert.ok(
      asked.some((path) => path.startsWith(`${R}/actions/runs?event=pull_request&status=completed&head_sha=${HEAD}`))
    );
  });

  it("fails an approval when any job of the run didn't succeed, the planner's included", async () => {
    const skipped = (name) =>
      policyChange.jobs.map((entry) => (entry.name === name ? { ...entry, conclusion: "skipped" } : entry));
    const planner = await approve({ jobs: skipped("Change impact") });
    assert.equal(planner.code, 1);
    assert.match(planner.text, /FAIL changes: skipped \(an approval requires every job of the run to succeed\)/);
    assert.equal(planner.check.conclusion, "failure");
    const other = await approve({ jobs: skipped("Migrations") });
    assert.equal(other.code, 1);
    assert.match(other.text, /FAIL migrations: skipped \(an approval requires every job of the run to succeed\)/);
  });

  it("lets a release job skip in an approval into a branch that isn't full, and says the approval doesn't cover it", async () => {
    const jobs = policyChange.jobs.map((entry) =>
      entry.name === "End-to-end" ? { ...entry, conclusion: "skipped" } : entry
    );
    const { code, text, check } = await approve({ jobs });
    assert.equal(code, 0, text);
    assert.match(text, /NOTE e2e: skipped, a release job, which runs only into main; the approval doesn't cover it/);
    assert.equal(check.conclusion, "success");
    // Into a full branch the release job is required like any other.
    const intoMain = await approve({
      jobs,
      pull: { ...policyChange.pull, base: { ...PULL.base, ref: "main", label: "o:main" } },
      run: { ...RUN, pull_requests: [{ ...RUN.pull_requests[0], base: { ref: "main", sha: BASE } }] },
      routes: { [`${R}/branches/main`]: { name: "main", commit: { sha: BASE } } },
    });
    assert.equal(intoMain.code, 1);
    assert.match(intoMain.text, /FAIL e2e: skipped/);
  });

  it("requires every job: an approval doesn't excuse a skipped one", async () => {
    const { code, text } = await approve({ jobs: IMPACT_JOBS() });
    assert.equal(code, 1);
    assert.match(text, /FAIL test-web: skipped \(required\)/);
  });

  it("refuses to approve a pull request that changes no policy: no general bypass", async () => {
    const { code, text } = await approve({ files: [changed("apps/api/src/server.ts")], pull: PULL });
    assert.equal(code, 1);
    assert.match(text, /changes no workflow, action or config: an approval only covers a policy change/);
  });

  it("fails an approval of a head that has moved on, or with no completed run", async () => {
    const stale = await approve({}, { headSha: NEWER });
    assert.equal(stale.code, 1);
    assert.match(stale.text, new RegExp(`stale: the head of #7 is now ${HEAD}, not ${NEWER}`));
    const none = await approve({ routes: { [`${R}/actions/runs`]: { total_count: 0, workflow_runs: [] } } });
    assert.equal(none.code, 1);
    assert.match(none.text, /no completed \.github\/workflows\/ci\.yml run on a{40}/);
    const other = await approve({
      routes: {
        [`${R}/actions/runs`]: { total_count: 1, workflow_runs: [{ ...RUN, path: ".github/workflows/x.yml" }] },
      },
    });
    assert.equal(other.code, 1);
    assert.match(other.text, /no completed \.github\/workflows\/ci\.yml run/);
    const capped = await approve({
      routes: { [`${R}/actions/runs`]: { total_count: 300, workflow_runs: Array.from({ length: 100 }, () => RUN) } },
    });
    assert.equal(capped.code, 1);
    assert.match(capped.text, /didn't list every run on this head/);
  });

  it("takes the newest completed run, and judges it", async () => {
    const older = { ...RUN, id: RUN_ID - 1, conclusion: "failure" };
    const { code, text } = await approve({
      routes: { [`${R}/actions/runs`]: { total_count: 2, workflow_runs: [older, RUN] } },
    });
    assert.equal(code, 0, text);
    assert.match(text, /Run 9001/);
  });

  it("takes the inventory from the head's workflow, which the run executed", async () => {
    const added = TEMPLATE.replace("  result:\n", "  extra:\n    name: Extra\n    runs-on: x\n  result:\n");
    const scenario = {
      jobs: [...policyChange.jobs, job("Extra")],
      headRoutes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", added) },
    };
    const { code, text } = await approve(scenario);
    assert.equal(code, 0, text);
    // Without the head's job in the run, the inventory fails.
    const missing = await approve({ ...scenario, jobs: policyChange.jobs });
    assert.equal(missing.code, 1);
    assert.match(missing.text, /job "extra" \(Extra\) is missing from the run/);
    // The automatic verdict on the same head still fails: the approval is the only way through.
    const automatic = await verify({ ...policyChange, ...scenario });
    assert.equal(automatic.code, 1);
    assert.match(automatic.text, /can't be trusted without a human review/);
  });

  it("runs only from a workflow_dispatch on the default branch, with a plain actor and a full head SHA", async () => {
    for (const extra of [
      { env: { ...dispatch.env, GITHUB_EVENT_NAME: "workflow_run" } },
      { env: { ...dispatch.env, GITHUB_REF: "refs/heads/feature" } },
      { payload: {} },
      { env: { ...dispatch.env, GITHUB_TRIGGERING_ACTOR: "bad actor\n" } },
      { headSha: "abc" },
      { approve: "7x" },
    ]) {
      const { code, posted } = await approve({}, extra);
      assert.equal(code, 2, JSON.stringify(extra));
      assert.deepEqual(posted, []);
    }
    // A managed user's login carries an underscore and its enterprise's shortcode.
    const managed = await approve({}, { env: { ...dispatch.env, GITHUB_TRIGGERING_ACTOR: "mona-cat_octo" } });
    assert.equal(managed.code, 0, managed.text);
    assert.match(managed.text, /dispatched by mona-cat_octo/);
    // A local dry run may skip the dispatch check: it posts nothing.
    const dry = await approve({}, { env: { GITHUB_REPOSITORY: REPO, GITHUB_ACTOR: "me" }, check: false });
    assert.equal(dry.code, 0, dry.text);
  });
});

describe("verifier job inventory", () => {
  const workflow = [
    "jobs:",
    "  plain:",
    "    runs-on: x",
    "  named:",
    '    name: "Named job"',
    "  matrix:",
    "    name: Matrix",
    "    strategy:",
    "      matrix: { os: [a, b] }",
    "",
  ].join("\n");

  it("reads the names GitHub gives the workflow's jobs, and how many legs each matrix makes", () => {
    assert.deepEqual(jobNames(`${workflow}  called:\n    uses: ./.github/workflows/reusable.yml\n`), [
      { id: "plain", name: "plain", matrix: false, legs: 1, reusable: false },
      { id: "named", name: "Named job", matrix: false, legs: 1, reusable: false },
      { id: "matrix", name: "Matrix", matrix: true, legs: 2, reusable: false },
      { id: "called", name: "called", matrix: false, legs: 1, reusable: true },
    ]);
  });

  it("counts matrix legs from literal axes only", () => {
    const legs = (strategy) => jobNames(`jobs:\n  j:\n    strategy:\n${strategy}`)[0].legs;
    assert.equal(legs("      matrix: { os: [a, b], node: [20, 22, 24] }\n"), 6);
    assert.equal(
      legs(
        "      fail-fast: false\n      matrix:\n        os:\n          - a\n          - b # c\n        node: [1, 2]\n"
      ),
      4
    );
    assert.equal(legs("      matrix:\n        os: [a]\n        include:\n          - os: b\n"), null);
    assert.equal(legs("      matrix: { os: [a], exclude: [] }\n"), null);
    assert.equal(legs("      matrix: ${{ fromJSON(needs.plan.outputs.m) }}\n"), null);
    assert.equal(legs("      matrix:\n        cfg:\n          - { a: 1 }\n"), null);
    assert.equal(legs("      matrix:\n        cfg:\n          - a: 1\n"), null);
    assert.equal(legs("      matrix:\n        os: []\n"), null);
    assert.equal(legs("      matrix:\n        os: [[a]]\n"), null);
    assert.equal(legs("      matrix: [a]\n"), null);
    assert.equal(legs("      fail-fast: true\n"), null);
    assert.equal(legs("      matrix:\n        os:\n"), null);
    // A comma, bracket or brace inside a quoted value is part of the value.
    assert.equal(legs('      matrix: { flavor: ["api,web", cli] }\n'), 2);
    assert.equal(legs("      matrix:\n        flavor: ['a, [b]', \"c {d}\", e]\n"), 3);
    // In a flow mapping too, a quoted bracket is part of its value.
    assert.equal(legs("      matrix: { flavor: ['a, [b]', e], os: [x] }\n"), 2);
    assert.equal(legs('      matrix: { flavor: ["a\\"]", e] }\n'), 2);
    assert.equal(legs("      matrix: { flavor: [a, [b]] }\n"), null);
    assert.equal(legs("      matrix: { flavor: [a] os: [b] }\n"), null);
    assert.equal(legs("      matrix: { flavor: ['a] }\n"), null);
    assert.equal(legs('      matrix: { flavor: ["a\\", b", c] }\n'), 2);
    assert.equal(legs("      matrix:\n        flavor: ['it''s, here', b]\n"), 2);
    assert.equal(legs('      matrix: { flavor: ["api, web] }\n'), null);
    assert.equal(legs("      matrix: { flavor: ['api, web] }\n"), null);
    // A `#` inside a quoted value is part of it; one after whitespace outside quotes is a comment.
    assert.equal(legs('      matrix: { flavor: ["api # preview", cli] } # two legs\n'), 2);
    assert.equal(legs("      matrix:\n        flavor: ['a # b', c] # legs\n"), 2);
    assert.equal(legs("      matrix:\n        os:\n          - 'a # b' # c\n          - d\n"), 2);
    assert.equal(legs("      matrix:\n        os: [a#b, c]\n"), 2);
    assert.equal(matrixLegs(null), null);
    assert.equal(matrixLegs({ inline: "x", block: "" }), null);
  });

  it("maps the run's jobs, every matrix leg included, onto the workflow's", () => {
    const { needs, problems } = mapRunJobs(workflow, [
      job("plain"),
      job("Named job", "skipped"),
      job("Matrix (a)"),
      job("Matrix (b)", "failure"),
    ]);
    assert.deepEqual(problems, []);
    assert.deepEqual(needs, {
      plain: { result: "success" },
      named: { result: "skipped" },
      matrix: { result: "failure" },
    });
    // A skipped matrix job is listed once, by its name.
    const skipped = mapRunJobs(workflow, [job("plain"), job("Named job"), job("Matrix", "skipped")]);
    assert.deepEqual(skipped.problems, []);
    assert.equal(skipped.needs.matrix.result, "skipped");
    const mixed = mapRunJobs(workflow, [
      job("plain"),
      job("Named job"),
      job("Matrix (a)"),
      job("Matrix (b)", "skipped"),
    ]);
    assert.equal(mixed.needs.matrix.result, "mixed");
  });

  it("fails a matrix job with too few legs, a leg twice, or legs it can't count", () => {
    const short = mapRunJobs(workflow, [job("plain"), job("Named job"), job("Matrix (a)")]);
    assert.match(short.problems.join("\n"), /the run has 1 of job "matrix" \(Matrix\)'s 2 matrix legs/);
    const twice = mapRunJobs(workflow, [job("plain"), job("Named job"), job("Matrix (a)"), job("Matrix (a)")]);
    assert.match(twice.problems.join("\n"), /lists a matrix leg of job "matrix" \(Matrix\) more than once/);
    const both = mapRunJobs(workflow, [job("plain"), job("Named job"), job("Matrix"), job("Matrix (a)")]);
    assert.match(both.problems.join("\n"), /the run lists job "matrix" \(Matrix\) more than once/);
    const dynamic = workflow.replace("{ os: [a, b] }", "${{ fromJSON('[1]') }}");
    const uncounted = mapRunJobs(dynamic, [job("plain"), job("Named job"), job("Matrix (1)")]);
    assert.match(uncounted.problems.join("\n"), /the legs of job "matrix" \(Matrix\)'s matrix can't be counted/);
  });

  it("fails a job that calls a reusable workflow, and a job the run lacks", () => {
    const called = `${workflow}  called:\n    uses: ./.github/workflows/reusable.yml\n`;
    const { problems } = mapRunJobs(called, [
      job("plain"),
      job("Named job"),
      job("Matrix (a)"),
      job("Matrix (b)"),
      job("called / build"),
    ]);
    assert.match(problems.join("\n"), /job "called" calls a reusable workflow/);
    assert.match(problems.join("\n"), /"called \/ build" that the workflow doesn't define/);
    const missing = mapRunJobs(workflow, [job("plain"), job("Matrix (a)"), job("Matrix (b)")]);
    assert.match(missing.problems.join("\n"), /job "named" \(Named job\) is missing from the run/);
  });

  it("reads an unfinished or timed-out job as not passing", () => {
    const { needs } = mapRunJobs(workflow, [job("plain", null, "in_progress"), job("Named job", "timed_out")]);
    assert.equal(needs.plain.result, "in_progress");
    assert.equal(needs.named.result, "failure");
  });

  it("doesn't read a matrix-like name as a leg of a job without a matrix, nor a shared name", () => {
    const shared = "jobs:\n  a:\n    name: Same\n  b:\n    name: Same\n";
    assert.match(mapRunJobs(shared, [job("Same")]).problems.join("\n"), /two jobs are named "Same"/);
    assert.match(mapRunJobs(workflow, [job("plain (x)")]).problems.join("\n"), /"plain \(x\)"/);
  });

  it("fails a run whose base workflow has a matrix the run didn't fully run", async () => {
    const matrix = TEMPLATE.replace(
      "    name: Test (api)\n",
      "    name: Test (api)\n    strategy:\n      matrix: { node: [22, 24] }\n"
    );
    const jobs = [...IMPACT_JOBS().filter((entry) => entry.name !== "Test (api)"), job("Test (api) (22)")];
    const { code, text } = await verify({
      jobs,
      routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", matrix) },
    });
    assert.equal(code, 1);
    assert.match(text, /the run has 1 of job "test-api" \(Test \(api\)\)'s 2 matrix legs/);
  });
});

describe("verifier full labels (#52)", () => {
  it("names the first full label the pull request carries", () => {
    assert.equal(fullLabelRequested({ fullLabels: ["ci:full", "release"] }, ["x", "release"]), "release");
    assert.equal(fullLabelRequested({ fullLabels: ["ci:full"] }, ["x"]), "");
    assert.equal(fullLabelRequested({}, ["ci:full"]), "");
    assert.equal(fullLabelRequested(null, []), "");
  });

  const labeled = (jobs) => {
    const config = { ...JSON.parse(TEMPLATE_CONFIG), fullLabels: ["ci:full"] };
    return verify({
      jobs,
      pull: { ...PULL, labels: [{ name: "ci:full" }] },
      routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify(config)) },
    });
  };

  it("requires every job when the base's fullLabels names a label the pull request carries", async () => {
    // The run planned impact and skipped the jobs apps/api doesn't select; the label asks for all.
    const { code, text, check } = await labeled();
    assert.equal(code, 1);
    assert.match(text, /Plan \(recomputed\): full \(label ci:full requests full verification\)/);
    assert.match(text, /FAIL test-web: skipped \(required\)/);
    assert.match(text, /FAIL migrations: skipped \(required\)/);
    assert.equal(check.conclusion, "failure");
  });

  it("passes a labeled run that ran every job", async () => {
    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "End-to-end" ? entry : { ...entry, conclusion: "success" }
    );
    const { code, text, check } = await labeled(jobs);
    assert.equal(code, 0, text);
    assert.match(text, /Plan \(recomputed\): full/);
    assert.equal(check.conclusion, "success");
  });
});

describe("verifier with crossEcosystemEdges (#76 review)", () => {
  // The verifier doesn't read the adapters' component graph, so it can't follow a derived edge
  // between ecosystems: with the edges on it requires every job rather than call one optional.
  const crossed = (jobs, extra = {}) => {
    const config = { ...JSON.parse(TEMPLATE_CONFIG), crossEcosystemEdges: true, ...extra };
    return verify({
      jobs,
      routes: { [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", JSON.stringify(config)) },
    });
  };

  it("requires every job, so an impact run that skipped one fails", async () => {
    const { code, text, check } = await crossed();
    assert.equal(code, 1);
    assert.match(
      text,
      /Plan \(recomputed\): full \(crossEcosystemEdges is on and the verifier doesn't read the component graph: every job is required\)/
    );
    assert.match(text, /FAIL test-web: skipped \(required\)/);
    assert.equal(check.conclusion, "failure");
  });

  it("passes a run that ran every job", async () => {
    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "End-to-end" ? entry : { ...entry, conclusion: "success" }
    );
    const { code, text } = await crossed(jobs);
    assert.equal(code, 0, text);
    assert.match(text, /Plan \(recomputed\): full/);
  });

  it("keeps the impact plan when the edges are off", async () => {
    const { code, text } = await crossed(undefined, { crossEcosystemEdges: false });
    assert.equal(code, 0, text);
    assert.match(text, /Plan \(recomputed\): impact/);
  });
});

describe("verifier API calls", () => {
  const withFetch = async (respond, body) => {
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      return respond(url, init);
    };
    try {
      await body();
    } finally {
      globalThis.fetch = realFetch;
    }
    return seen;
  };

  it("percent-encodes a branch into a query the API path guard accepts", async () => {
    assert.equal(encodeQueryValue("o:feat/ä b"), "o%3Afeat%2F%C3%A4%20b");
    const seen = await withFetch(
      () => new Response("[]", { status: 200 }),
      async () => {
        await api(`${R}/pulls?state=open&head=${encodeQueryValue("o:feat/x")}`, "t");
        await assert.rejects(api(`${R}/pulls?head=%2`, "t"), /unexpected API path/);
        await assert.rejects(api(`${R}/pulls?head=%zz`, "t"), /unexpected API path/);
        await assert.rejects(api(`${R}/pulls?head=a:b`, "t"), /unexpected API path/);
      }
    );
    assert.deepEqual(
      seen.map((entry) => entry.url),
      ["https://api.github.com/repos/o/r/pulls?state=open&head=o%3Afeat%2Fx"]
    );
  });

  it("allows the three dots of a compare, and no '.' or '..' segment", async () => {
    const seen = await withFetch(
      () => new Response("{}", { status: 200 }),
      async () => {
        await api(`${R}/compare/${BASE}...${HEAD}?per_page=1`, "t");
        await assert.rejects(api(`${R}/contents/a/../b`, "t"), /unexpected API path/);
        await assert.rejects(api(`${R}/compare/${BASE}...${HEAD}/../x`, "t"), /unexpected API path/);
        // The guard reads the path only: a '..' in the query (a check name) is a value, not a path.
        await api(`${R}/commits/${HEAD}/check-runs?check_name=ci..verify&filter=all`, "t");
        await assert.rejects(api(`${R}/commits/../check-runs?check_name=ci-kit`, "t"), /unexpected API path/);
        await assert.rejects(api(`${R}/commits/${HEAD}/check-runs?check_name=..`, "t"), /unexpected API path/);
        await assert.rejects(api(`${R}/contents/./x`, "t"), /unexpected API path/);
      }
    );
    assert.equal(seen.length, 2);
  });

  it("creates the check run in progress, completes it with PATCH, and lists checks of every App", async () => {
    const seen = await withFetch(
      (url) =>
        new Response(
          String(url).includes("check-runs?") ? '{"total_count":0,"check_runs":[]}' : '{"id":1,"workflow_runs":[]}',
          {
            status: 201,
          }
        ),
      async () => {
        const gh = verifierApi({ repository: REPO, token: "t" });
        await gh.createCheck(HEAD, {
          name: "ci-kit verify",
          conclusion: "success",
          title: "t".repeat(300),
          summary: "s",
        });
        await gh.updateCheck(5, { conclusion: "failure", title: "x", summary: "y", detailsUrl: "https://x" });
        await gh.checks(HEAD, "ci-kit verify");
        await gh.branch("feature/api");
        await gh.runsForHead(HEAD);
        await gh.tree(HEAD);
      }
    );
    assert.deepEqual(
      seen.map((entry) => `${entry.method} ${entry.url.replace("https://api.github.com", "")}`),
      [
        `POST ${R}/check-runs`,
        `PATCH ${R}/check-runs/5`,
        `GET ${R}/commits/${HEAD}/check-runs?check_name=ci-kit%20verify&filter=all&per_page=100&page=1`,
        `GET ${R}/branches/feature/api`,
        `GET ${R}/actions/runs?event=pull_request&status=completed&head_sha=${HEAD}&per_page=100&page=1`,
        `GET ${R}/git/trees/${HEAD}?recursive=1`,
      ]
    );
    assert.equal(seen[0].body.head_sha, HEAD);
    // Created in progress, whatever else it's given: only the PATCH sets a conclusion.
    assert.equal(seen[0].body.status, "in_progress");
    assert.equal(seen[0].body.conclusion, undefined);
    assert.equal(seen[0].body.output.title.length, 200);
    assert.equal(seen[1].body.status, "completed");
    assert.equal(seen[1].body.conclusion, "failure");
    assert.equal(seen[1].body.details_url, "https://x");
  });

  it("refuses identifiers that aren't plain before any request", async () => {
    const gh = verifierApi({
      repository: REPO,
      get: async () => assert.fail("no request"),
      post: async () => assert.fail(),
      patch: async () => assert.fail(),
    });
    assert.throws(() => gh.run(0), /positive integer/);
    assert.throws(() => gh.pull(-1), /positive integer/);
    assert.throws(() => gh.pullsForHead("a/b", "x"), /head owner or branch/);
    assert.throws(() => gh.createCheck("HEAD", { name: "c" }), /full SHA/);
    assert.throws(() => gh.createCheck(HEAD, { name: "c\n" }), /unexpected check name/);
    assert.throws(() => gh.updateCheck(0, { conclusion: "failure" }), /positive integer/);
    assert.throws(() => gh.updateCheck(5, { conclusion: "neutral" }), /unexpected check conclusion/);
    assert.throws(() => gh.checks(HEAD, "bad\nname"), /unexpected check name/);
    assert.throws(() => gh.branch("a/../b"), /unexpected branch name/);
    assert.throws(() => gh.branch("a b"), /unexpected branch name/);
    assert.throws(() => gh.compare("main", HEAD), /full SHA/);
    assert.throws(() => gh.runsForHead("x"), /full SHA/);
    assert.throws(() => gh.tree("main"), /full SHA/);
    await assert.rejects(gh.directory(HEAD, "../x"), /unexpected repository path/);
    await assert.rejects(gh.file(HEAD, "a/../b"), /unexpected repository path/);
    assert.throws(() => verifierApi({ repository: "nope" }), /owner\/name/);
  });

  it("lists pages until one is short, and says when the page budget ran out", async () => {
    const full = Array.from({ length: 100 }, (_, i) => i);
    const all = await listPages(`${R}/x`, { get: async (path) => (path.endsWith("page=1") ? full : [1]) });
    assert.deepEqual([all.items.length, all.complete], [101, true]);
    const capped = await listPages(`${R}/x`, { get: async () => full, maxPages: 2 });
    assert.deepEqual([capped.items.length, capped.complete], [200, false]);
    await assert.rejects(listPages(`${R}/x`, { get: async () => ({}) }), /unexpected answer/);
  });

  it("reads a directory, and a missing one as null", async () => {
    const gh = verifierApi({
      repository: REPO,
      get: async (path) => {
        if (path.startsWith(`${R}/contents/missing`)) {
          throw httpError(404);
        }
        if (path.startsWith(`${R}/contents/file`)) {
          return file("file", "x");
        }
        return [];
      },
    });
    assert.deepEqual(await gh.directory(HEAD, ""), []);
    assert.equal(await gh.directory(HEAD, "missing"), null);
    await assert.rejects(gh.directory(HEAD, "file"), /as a directory/);
  });

  it("builds the run's URL only from a plain run id and an https server", () => {
    assert.equal(runUrl({ GITHUB_RUN_ID: "42" }, REPO), "https://github.com/o/r/actions/runs/42");
    assert.equal(runUrl({ GITHUB_RUN_ID: "42", GITHUB_SERVER_URL: "http://x" }, REPO), "");
    assert.equal(runUrl({ GITHUB_RUN_ID: "4 2" }, REPO), "");
    assert.equal(runUrl({ GITHUB_RUN_ID: "42", GITHUB_SERVER_URL: "::" }, REPO), "");
  });
});

describe("the verifier template", () => {
  const wf = readWorkflow(VERIFY_TEMPLATE);
  const jobOf = (id) => wf.jobs.find((entry) => entry.id === id);
  const stepsOf = (id) => jobOf(id).keys.get("steps").block;

  it("runs on completed runs of the CI workflow, and on a manual dispatch for an approval", () => {
    assert.deepEqual([...wf.triggers].sort(), ["workflow_dispatch", "workflow_run"]);
    assert.deepEqual(wf.triggerTypes.get("workflow_run"), ["completed"]);
    const ciName = readWorkflow(TEMPLATE).top.get("name").inline;
    assert.match(VERIFY_TEMPLATE, new RegExp(`^ {4}workflows: \\[${ciName}\\]`, "m"));
    assert.equal(
      jobOf("verify").keys.get("if").inline,
      "github.event_name == 'workflow_run' && github.event.workflow_run.event == 'pull_request'"
    );
    assert.equal(jobOf("approve-policy").keys.get("if").inline, "github.event_name == 'workflow_dispatch'");
  });

  it("grants the workflow token nothing, and keeps the App's key in protected environments", () => {
    assert.equal(wf.top.get("permissions").inline, "{}");
    assert.deepEqual(
      wf.jobs.map((entry) => entry.id),
      ["verify", "approve-policy"]
    );
    for (const entry of wf.jobs) {
      assert.match(entry.keys.get("permissions").inline, /^\{\}/);
    }
    assert.equal(jobOf("verify").keys.get("environment").inline, "ci-kit-verify");
    assert.equal(jobOf("approve-policy").keys.get("environment").inline, "ci-kit-policy-approval");
  });

  it("downscopes the App token to the four permissions the verifier needs", () => {
    for (const id of ["verify", "approve-policy"]) {
      const permissions = stepsOf(id)
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("permission-"))
        .sort();
      assert.deepEqual(permissions, [
        "permission-actions: read",
        "permission-checks: write",
        "permission-contents: read",
        "permission-pull-requests: read",
      ]);
      assert.match(stepsOf(id), /app-id: \$\{\{ vars\.CI_KIT_VERIFY_APP_ID \}\}/);
    }
    assert.match(stepsOf("approve-policy"), /approve-policy: \$\{\{ inputs\.pull-request \}\}/);
    assert.match(stepsOf("approve-policy"), /head-sha: \$\{\{ inputs\.head-sha \}\}/);
  });

  it("checks out nothing and runs no shell, only pinned actions", () => {
    assert.doesNotMatch(VERIFY_TEMPLATE, /actions\/checkout/);
    assert.doesNotMatch(VERIFY_TEMPLATE, /^\s*(-\s+)?run:/m);
    assert.doesNotMatch(VERIFY_TEMPLATE, /ref:\s*\$\{\{/);
    const uses = VERIFY_TEMPLATE.split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
    assert.equal(uses.length, 4);
    for (const line of uses) {
      assert.match(line, /uses: (alipajand\/ci-kit\/verify|actions\/create-github-app-token)@[0-9a-f]{40} #/);
    }
    assert.match(VERIFY_TEMPLATE, /NOT INDEPENDENTLY TRUSTED/);
  });
});
