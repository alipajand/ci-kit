import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runUrl, runVerify } from "../src/commands.mjs";
import { api, encodeQueryValue, listPages, verifierApi } from "../src/github.mjs";
import { jobNames, mapRunJobs, policyChanges, policyPatterns, printable } from "../src/verify.mjs";
import { readWorkflow } from "../src/workflow.mjs";
import {
  BASE,
  HEAD,
  IMPACT_JOBS,
  NEWER,
  PULL,
  R,
  REPO,
  RUN,
  RUN_ID,
  TEMPLATE,
  TEMPLATE_CONFIG,
  VERIFY_TEMPLATE,
  changed,
  dir,
  fakeGitHub,
  file,
  httpError,
  job,
  verify,
} from "./verifier-fake.mjs";

describe("protected verifier", () => {
  it("passes a run whose jobs followed the base's plan, and posts success on the head", async () => {
    const { code, text, posted, asked } = await verify();
    assert.equal(code, 0, text);
    assert.match(text, /Plan \(recomputed\): impact \(affects api\)/);
    assert.match(text, /ok {3}test-api: success \(required\)/);
    assert.match(text, /ok {3}test-web: skipped \(not needed\)/);
    assert.match(text, /ok {3}result: success \(the workflow's own verdict\)/);
    assert.deepEqual(posted, [
      {
        path: `${R}/statuses/${HEAD}`,
        body: {
          state: "success",
          context: "ci-kit verify",
          description: "Every job ran as the base's policy requires (impact)",
          target_url: "https://github.com/o/r/actions/runs/555",
        },
      },
    ]);
    // The policy is read at the base commit only; the head is read for its workspace manifests.
    const contents = asked.filter((path) => path.includes("/contents"));
    const atHead = contents.filter((path) => path.endsWith(`?ref=${HEAD}`));
    assert.ok(contents.length > atHead.length && atHead.length > 0);
    assert.ok(
      contents.every((path) => path.endsWith(`?ref=${BASE}`) || path.endsWith(`?ref=${HEAD}`)),
      contents.join("\n")
    );
    assert.ok(
      atHead.every((path) => /\/contents\/(apps|packages)(\/[a-z]+\/package\.json)?\?/.test(path)),
      atHead.join("\n")
    );
    assert.ok(asked.includes(`${R}/pulls?state=open&head=o%3Afeature%2Fapi&per_page=100&page=1`));
  });

  it("fails a run that skipped a job the base's plan requires", async () => {
    const jobs = IMPACT_JOBS().map((entry) =>
      entry.name === "Test (api)" ? { ...entry, conclusion: "skipped" } : entry
    );
    const { code, text, posted } = await verify({ jobs });
    assert.equal(code, 1);
    assert.match(text, /FAIL test-api: skipped \(required\)/);
    assert.equal(posted[0].body.state, "failure");
    assert.equal(posted[0].body.description, "test-api: skipped (required)");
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
      const { code, text, posted, asked } = await verify({
        files: [changed("apps/api/src/server.ts"), changed(path)],
        pull: { ...PULL, changed_files: 2 },
      });
      assert.equal(code, 1);
      assert.match(text, /can't be trusted without a human review/);
      assert.equal(posted[0].body.state, "failure");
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
    assert.match(fetched.text, new RegExp(`stale run: the head of #7 is now ${NEWER}`));
    assert.equal(fetched.posted[0].path, `${R}/statuses/${HEAD}`);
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
      const { code, text } = await verify({ run });
      assert.equal(code, 1, text);
      assert.match(text, why);
    }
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
    assert.match(odd.text, /base isn't a plain branch and commit/);
  });

  it("fails a merge conflict", async () => {
    const { code, text } = await verify({ pull: { ...PULL, mergeable: false, mergeable_state: "dirty" } });
    assert.equal(code, 1);
    assert.match(text, /Plan \(recomputed\): conflict/);
    assert.match(text, /FAIL merge conflict/);
  });

  it("reads every page of the changed files and the jobs", async () => {
    const files = Array.from({ length: 150 }, (_, i) => changed(`apps/api/src/f${i}.ts`));
    const jobs = [...IMPACT_JOBS(), ...Array.from({ length: 120 }, (_, i) => job(`Lint, typecheck, build (${i})`))];
    // The build job is a matrix in this base.
    const matrix = TEMPLATE.replace(
      "    name: Lint, typecheck, build\n",
      "    name: Lint, typecheck, build\n    strategy:\n      matrix: { n: [1] }\n"
    );
    const { code, text, asked } = await verify({
      files,
      jobs,
      pull: { ...PULL, changed_files: 150 },
      routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", matrix) },
    });
    assert.equal(code, 0, text);
    assert.ok(asked.includes(`${R}/pulls/7/files?per_page=100&page=2`));
    assert.ok(asked.includes(`${R}/actions/runs/${RUN_ID}/jobs?filter=latest&per_page=100&page=2`));
  });

  it("fails when the API can't list every changed file", async () => {
    const short = await verify({ pull: { ...PULL, changed_files: 2 } });
    assert.equal(short.code, 1);
    assert.match(short.text, /the API listed 1 of #7's 2 changed files/);
    const capped = Array.from({ length: 3000 }, (_, i) => changed(`apps/api/f${i}.ts`));
    const cap = await verify({ files: capped, pull: { ...PULL, changed_files: 3500 } });
    assert.equal(cap.code, 1);
    assert.match(cap.text, /without the full list a workflow change can't be ruled out/);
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
    assert.match(extra.text, /the run has a job named "Sneaky" that the base's workflow doesn't define/);
    const missing = await verify({ jobs: IMPACT_JOBS().filter((entry) => entry.name !== "Test (api)") });
    assert.equal(missing.code, 1);
    assert.match(missing.text, /FAIL test-api: missing \(required\)/);
  });

  it("fails closed on a base job whose name is an expression", async () => {
    const workflow = TEMPLATE.replace("    name: Test (api)\n", "    name: Test (${{ matrix.app }})\n");
    const { code, text } = await verify({
      routes: { [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", workflow) },
    });
    assert.equal(code, 1);
    assert.match(text, /job "test-api"'s name has an expression, so its result can't be told from the run/);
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
      const { code, text, posted } = await verify({ routes: { [path]: httpError(500) } });
      assert.equal(code, 1, path);
      assert.match(text, /FAIL couldn't verify the run \(HTTP 500/, path);
      assert.equal(posted[0]?.body.state, "failure", path);
      assert.equal(posted[0].path, `${R}/statuses/${HEAD}`);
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

  it("fails the step when the status can't be posted", async () => {
    const gh = fakeGitHub();
    await assert.rejects(
      runVerify({
        token: "t",
        payload: { workflow_run: { id: RUN_ID } },
        env: { GITHUB_REPOSITORY: REPO },
        get: gh.get,
        post: async () => {
          throw httpError(403);
        },
        conflictAttempts: 1,
        out: () => {},
      }),
      /HTTP 403/
    );
  });

  it("only prints with status off, and refuses bad input", async () => {
    const dry = await verify({}, { status: false });
    assert.equal(dry.code, 0);
    assert.deepEqual(dry.posted, []);
    assert.equal((await verify({}, { env: {} })).code, 2);
    assert.equal((await verify({}, { payload: {} })).code, 2);
    assert.equal((await verify({}, { runId: "12abc" })).code, 2);
    assert.equal((await verify({}, { statusContext: "bad\ncontext" })).code, 2);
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

describe("verifier job mapping", () => {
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
    "  called:",
    "    uses: ./.github/workflows/reusable.yml",
    "",
  ].join("\n");

  it("reads the names GitHub gives the base's jobs", () => {
    assert.deepEqual(jobNames(workflow), [
      { id: "plain", name: "plain", matrix: false, reusable: false },
      { id: "named", name: "Named job", matrix: false, reusable: false },
      { id: "matrix", name: "Matrix", matrix: true, reusable: false },
      { id: "called", name: "called", matrix: false, reusable: true },
    ]);
  });

  it("combines matrix legs and reusable workflow jobs into one result", () => {
    const { needs, problems } = mapRunJobs(workflow, [
      job("plain"),
      job("Named job", "skipped"),
      job("Matrix (a)"),
      job("Matrix (b)", "failure"),
      job("called / build"),
      job("called / test", "skipped"),
    ]);
    assert.deepEqual(problems, []);
    assert.deepEqual(needs, {
      plain: { result: "success" },
      named: { result: "skipped" },
      matrix: { result: "failure" },
      called: { result: "mixed" },
    });
  });

  it("reads an unfinished or timed-out job as not passing", () => {
    const { needs } = mapRunJobs(workflow, [job("plain", null, "in_progress"), job("Named job", "timed_out")]);
    assert.deepEqual(needs, { plain: { result: "in_progress" }, named: { result: "failure" } });
  });

  it("doesn't read a matrix-like name as a leg of a job without a matrix, nor a shared name", () => {
    const shared = "jobs:\n  a:\n    name: Same\n  b:\n    name: Same\n";
    assert.match(mapRunJobs(shared, [job("Same")]).problems.join("\n"), /two jobs are named "Same"/);
    assert.match(mapRunJobs(workflow, [job("plain (x)")]).problems.join("\n"), /"plain \(x\)"/);
  });
});

describe("verifier API calls", () => {
  it("percent-encodes a branch into a query the API path guard accepts", async () => {
    assert.equal(encodeQueryValue("o:feat/ä b"), "o%3Afeat%2F%C3%A4%20b");
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url) => {
      seen.push(String(url));
      return new Response("[]", { status: 200 });
    };
    try {
      await api(`${R}/pulls?state=open&head=${encodeQueryValue("o:feat/x")}`, "t");
      await assert.rejects(api(`${R}/pulls?head=%2`, "t"), /unexpected API path/);
      await assert.rejects(api(`${R}/pulls?head=%zz`, "t"), /unexpected API path/);
      await assert.rejects(api(`${R}/pulls?head=a:b`, "t"), /unexpected API path/);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(seen, ["https://api.github.com/repos/o/r/pulls?state=open&head=o%3Afeat%2Fx"]);
  });

  it("posts a status with POST and a JSON body", async () => {
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
      return new Response("{}", { status: 201 });
    };
    try {
      await verifierApi({ repository: REPO, token: "t" }).status(HEAD, {
        state: "failure",
        context: "ci-kit verify",
        description: "x".repeat(200),
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].url, `https://api.github.com${R}/statuses/${HEAD}`);
    assert.equal(seen[0].body.description.length, 140);
  });

  it("refuses identifiers that aren't plain before any request", async () => {
    const gh = verifierApi({
      repository: REPO,
      get: async () => assert.fail("no request"),
      post: async () => assert.fail(),
    });
    assert.throws(() => gh.run(0), /positive integer/);
    assert.throws(() => gh.pull(-1), /positive integer/);
    assert.throws(() => gh.pullsForHead("a/b", "x"), /head owner or branch/);
    assert.throws(() => gh.status("HEAD", { state: "success", context: "c" }), /full SHA/);
    assert.throws(() => gh.status(HEAD, { state: "nope", context: "c" }), /unexpected commit status/);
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

  it("runs only on completed runs of the CI workflow, from the default branch", () => {
    assert.deepEqual([...wf.triggers], ["workflow_run"]);
    assert.deepEqual(wf.triggerTypes.get("workflow_run"), ["completed"]);
    const ciName = readWorkflow(TEMPLATE).top.get("name").inline;
    assert.match(VERIFY_TEMPLATE, new RegExp(`^ {4}workflows: \\[${ciName}\\]`, "m"));
  });

  it("grants nothing at the top and only what the verifier reads and posts to its job", () => {
    assert.equal(wf.top.get("permissions").inline, "{}");
    assert.equal(wf.jobs.length, 1);
    const permissions = wf.jobs[0].keys
      .get("permissions")
      .block.split("\n")
      .map((line) => line.replace(/#.*$/, "").trim())
      .filter(Boolean)
      .sort();
    assert.deepEqual(permissions, ["actions: read", "contents: read", "pull-requests: read", "statuses: write"]);
  });

  it("checks out nothing and runs no shell, only the pinned verify action", () => {
    assert.doesNotMatch(VERIFY_TEMPLATE, /actions\/checkout/);
    assert.doesNotMatch(VERIFY_TEMPLATE, /^\s*(-\s+)?run:/m);
    assert.doesNotMatch(VERIFY_TEMPLATE, /head_sha\s*}}[^\n]*\n?\s*ref:|ref:\s*\$\{\{/);
    const uses = VERIFY_TEMPLATE.split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
    assert.equal(uses.length, 1);
    assert.match(uses[0], /uses: alipajand\/ci-kit\/verify@[0-9a-f]{40} #/);
    assert.match(VERIFY_TEMPLATE, /if: github\.event\.workflow_run\.event == 'pull_request'/);
  });
});
