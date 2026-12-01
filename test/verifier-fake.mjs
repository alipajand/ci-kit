/**
 * A fake GitHub API for the protected verifier, serving responses in the shapes the REST API
 * returns (recorded, trimmed to the fields ci-kit reads). The base is the template: its ci.yml and
 * ci-kit.json, with the fixture monorepo's package.json files as the workspace manifests.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runVerify } from "../src/commands.mjs";
import { FIXTURE } from "./helpers.mjs";

export const ROOT = join(import.meta.dirname, "..");
export const TEMPLATE = readFileSync(join(ROOT, "templates/.github/workflows/ci.yml"), "utf8");
/** The commit the template pins ci-kit's actions to: a placeholder, and the fake verifier's own. */
export const SAME_COMMIT = "0".repeat(40);
export const TEMPLATE_CONFIG = readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8");
export const VERIFY_TEMPLATE = readFileSync(join(ROOT, "templates/.github/workflows/ci-kit-verify.yml"), "utf8");

export const REPO = "o/r";
export const R = `/repos/${REPO}`;
export const RUN_ID = 9001;
export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const NEWER = "c".repeat(40);

/** An API error as `src/github.mjs` throws it: `status` and GitHub's `message`. */
export const httpError = (status, message = "") =>
  Object.assign(new Error(`HTTP ${status} for ${R}/…`), { status, githubMessage: message });
/** A file as GET /contents/{path} returns it: `text`, base64-encoded. */
export const file = (path, text) => ({
  type: "file",
  encoding: "base64",
  name: path.split("/").at(-1),
  path,
  sha: "d".repeat(40),
  content: Buffer.from(text).toString("base64"),
});
/** A directory listing as GET /contents/{parent} returns it: one subdirectory per name. */
export const dir = (parent, names) =>
  names.map((name) => ({ name, path: `${parent}/${name}`, sha: "e".repeat(40), type: "dir" }));

/** The run as GET /actions/runs/{id} returns it (recorded shape, trimmed). */
export const RUN = {
  id: RUN_ID,
  name: "CI",
  head_branch: "feature/api",
  head_sha: HEAD,
  path: ".github/workflows/ci.yml",
  display_title: "Touch the API",
  run_number: 41,
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  workflow_id: 161335,
  run_attempt: 1,
  pull_requests: [{ number: 7, head: { ref: "feature/api", sha: HEAD }, base: { ref: "develop", sha: BASE } }],
  head_repository: { id: 1, name: "r", full_name: REPO, owner: { login: "o", type: "User" } },
  repository: { id: 1, name: "r", full_name: REPO },
};

/** The pull request as GET /pulls/{number} returns it (recorded shape, trimmed). */
export const PULL = {
  number: 7,
  state: "open",
  draft: false,
  head: { label: "o:feature/api", ref: "feature/api", sha: HEAD, repo: { full_name: REPO } },
  base: { label: "o:develop", ref: "develop", sha: BASE, repo: { full_name: REPO } },
  mergeable: true,
  mergeable_state: "clean",
  changed_files: 1,
};

/** A changed file as GET /compare/{base}...{head} lists it in `files`. */
export const changed = (filename, extra = {}) => ({
  sha: "f".repeat(40),
  filename,
  status: "modified",
  additions: 1,
  deletions: 0,
  changes: 1,
  ...extra,
});

/** A job as GET /actions/runs/{id}/jobs lists it. */
let jobId = 100;
export const job = (name, conclusion = "success", status = "completed") => ({
  id: jobId++,
  run_id: RUN_ID,
  run_attempt: 1,
  name,
  status,
  conclusion: status === "completed" ? conclusion : null,
  head_sha: HEAD,
});

/** The template's jobs as a run of a ready pull request into develop that changed apps/api. */
export const IMPACT_JOBS = () => [
  job("Change impact"),
  job("Lint, typecheck, build"),
  job("Agent readiness"),
  job("Test (api)"),
  job("Test (web, packages)", "skipped"),
  job("Migrations", "skipped"),
  job("End-to-end", "skipped"),
  job("CI result"),
];

const manifest = (path) => readFileSync(join(FIXTURE, path), "utf8");

/** The github-actions App, which GITHUB_TOKEN posts as; the fake's default poster. */
export const ACTIONS_APP = 15368;
/** A dedicated verifier App's id. */
export const VERIFIER_APP = 424242;

/** A check run as GET /commits/{sha}/check-runs lists it. */
export const checkRun = (id, appId, name = "ci-kit verify") => ({
  id,
  name,
  head_sha: HEAD,
  status: "completed",
  conclusion: "success",
  app: { id: appId, slug: `app-${appId}` },
});

/**
 * A fake GitHub API for one scenario. `routes` maps a path (without the query) to an answer, a
 * function of the full path, or an Error to throw; `headRoutes` does the same for contents read at
 * the head commit, which otherwise match the base's. `files` are the changed files the comparison
 * of the base's tip with the head lists, and `compare` overrides its other fields. Every request
 * is recorded: `asked` (GETs),
 * `posted` and `patched` (`{ path, body }`). The check runs the fake posts come from App `appId`,
 * and a PATCH updates the posted check, so `own` holds each one's latest state; `otherChecks` are
 * check runs other Apps already posted. `routes.post` and `routes.patch` may be an Error to throw,
 * and `routes.post` may be "no-id" for a created check without an id. Every answer reports the
 * primary rate limit `rate` (`{ limit, remaining, resource, reset }`) to the caller's `observe`,
 * as `request` does from GitHub's headers; null reports none.
 */
export function fakeGitHub({
  run = RUN,
  pull = PULL,
  pulls,
  files = [changed("apps/api/src/server.ts")],
  jobs,
  routes = {},
  headRoutes = {},
  appId = ACTIONS_APP,
  otherChecks = [],
  baseTip = BASE,
  compare = {},
  rate = { limit: 5000, remaining: 4900, resource: "core", reset: 1796146197 },
} = {}) {
  const asked = [];
  const posted = [];
  const patched = [];
  const runJobs = jobs ?? IMPACT_JOBS();
  const ownChecks = [];
  const table = {
    [`${R}/actions/runs/${RUN_ID}`]: run,
    [`${R}/actions/runs`]: { total_count: 1, workflow_runs: [run] },
    [`${R}/branches/develop`]: { name: "develop", commit: { sha: baseTip } },
    [`${R}/compare/${baseTip}...${HEAD}`]: {
      status: "ahead",
      ahead_by: 1,
      behind_by: 0,
      merge_base_commit: { sha: baseTip },
      files,
      ...compare,
    },
    // The commits the contents API reads at, which it can see: a 404 there means "no such file".
    [`${R}/commits/${baseTip}`]: { sha: baseTip },
    [`${R}/commits/${HEAD}`]: { sha: HEAD },
    [`${R}/commits/${HEAD}/check-runs`]: () => {
      const all = [...otherChecks, ...ownChecks];
      return { total_count: all.length, check_runs: all };
    },
    [`${R}/pulls`]: pulls ?? [pull],
    [`${R}/pulls/7`]: pull,
    [`${R}/actions/runs/${RUN_ID}/jobs`]: (path) => ({ total_count: runJobs.length, jobs: page(path, runJobs) }),
    [`${R}/contents/.github/ci-kit.json`]: file(".github/ci-kit.json", TEMPLATE_CONFIG),
    [`${R}/contents/.github/workflows/ci.yml`]: file(".github/workflows/ci.yml", TEMPLATE),
    [`${R}/contents/apps`]: dir("apps", ["api", "web", "worker"]),
    [`${R}/contents/packages`]: dir("packages", ["shared", "ui"]),
    ...Object.fromEntries(
      ["apps/api", "apps/web", "apps/worker", "packages/shared", "packages/ui"].map((ws) => [
        `${R}/contents/${ws}/package.json`,
        file(`${ws}/package.json`, manifest(`${ws}/package.json`)),
      ])
    ),
    ...routes,
  };
  const get = async (path, _token, options = {}) => {
    asked.push(path);
    if (rate) {
      options.observe?.({ path: path.split("?")[0], status: 200, bytes: 0, ms: 0, ...rate });
    }
    const bare = path.split("?")[0];
    const answer = path.endsWith(`?ref=${HEAD}`) && bare in headRoutes ? headRoutes[bare] : table[bare];
    if (answer === undefined) {
      throw httpError(404, "Not Found");
    }
    if (answer instanceof Error) {
      throw answer;
    }
    return typeof answer === "function" ? answer(path) : structuredClone(answer);
  };
  const post = async (path, body) => {
    posted.push({ path, body });
    if (routes.post instanceof Error) {
      throw routes.post;
    }
    const created = { ...checkRun(5000 + posted.length, appId, body.name), conclusion: null, ...body };
    created.app = { id: appId, slug: `app-${appId}` };
    ownChecks.push(created);
    return routes.post === "no-id" ? { app: created.app } : structuredClone(created);
  };
  const patch = async (path, body) => {
    patched.push({ path, body });
    if (routes.patch instanceof Error) {
      throw routes.patch;
    }
    const id = Number(path.split("/").at(-1));
    const own = ownChecks.find((entry) => entry.id === id);
    if (own) {
      Object.assign(own, body);
    }
    return { id, ...body };
  };
  return { get, post, patch, asked, posted, patched, own: ownChecks };
}

/** The `page`th 100 of `items`, as `per_page=100&page=N` asks. */
function page(path, items) {
  const n = Number(new URL(path, "https://x").searchParams.get("page") ?? "1");
  return items.slice((n - 1) * 100, n * 100);
}

/**
 * Runs `runVerify` against `fakeGitHub(scenario)`, with the scenario's run (or RUN) as the
 * `workflow_run` event; `extra` overrides runVerify's arguments. Returns the exit code, the printed
 * `lines` and their `text`, the fake's records (`asked`, `posted`, `patched`, `own`) and `check`,
 * the latest state of the first check run the verifier posted (undefined when it posted none).
 */
export async function verify(scenario = {}, extra = {}) {
  const gh = fakeGitHub(scenario);
  const lines = [];
  const code = await runVerify({
    token: "t",
    payload: { workflow_run: structuredClone(scenario.run ?? RUN) },
    // The verifier runs the ci-kit the template's plan step is pinned to (src/implementation.mjs).
    env: {
      GITHUB_REPOSITORY: REPO,
      GITHUB_RUN_ID: "555",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_ACTION_REPOSITORY: "alipajand/ci-kit",
      GITHUB_ACTION_REF: SAME_COMMIT,
    },
    get: gh.get,
    post: gh.post,
    patch: gh.patch,
    conflictAttempts: 1,
    conflictIntervalMs: 0,
    out: (line) => lines.push(line),
    ...extra,
  });
  return { code, lines, text: lines.join("\n"), ...gh, check: gh.own[0] };
}
