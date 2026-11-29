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
export const TEMPLATE_CONFIG = readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8");
export const VERIFY_TEMPLATE = readFileSync(join(ROOT, "templates/.github/workflows/ci-kit-verify.yml"), "utf8");

export const REPO = "o/r";
export const R = `/repos/${REPO}`;
export const RUN_ID = 9001;
export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const NEWER = "c".repeat(40);

export const httpError = (status, message = "") =>
  Object.assign(new Error(`HTTP ${status} for ${R}/…`), { status, githubMessage: message });
export const file = (path, text) => ({
  type: "file",
  encoding: "base64",
  name: path.split("/").at(-1),
  path,
  sha: "d".repeat(40),
  content: Buffer.from(text).toString("base64"),
});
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

/** A changed file as GET /pulls/{number}/files lists it. */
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

/**
 * A fake GitHub API for one scenario. `routes` maps a path (without the query) to an answer, a
 * function of the full path, or an Error to throw; `headRoutes` does the same for contents read at
 * the head commit, which otherwise match the base's. Every request is recorded.
 */
export function fakeGitHub({
  run = RUN,
  pull = PULL,
  pulls,
  files = [changed("apps/api/src/server.ts")],
  jobs,
  routes = {},
  headRoutes = {},
} = {}) {
  const asked = [];
  const posted = [];
  const runJobs = jobs ?? IMPACT_JOBS();
  const table = {
    [`${R}/actions/runs/${RUN_ID}`]: run,
    [`${R}/pulls`]: pulls ?? [pull],
    [`${R}/pulls/7`]: pull,
    [`${R}/pulls/7/files`]: (path) => page(path, files),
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
  const get = async (path) => {
    asked.push(path);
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
    return { id: 1, state: body.state, context: body.context };
  };
  return { get, post, asked, posted };
}

/** The `page`th 100 of `items`, as `per_page=100&page=N` asks. */
function page(path, items) {
  const n = Number(new URL(path, "https://x").searchParams.get("page") ?? "1");
  return items.slice((n - 1) * 100, n * 100);
}

export async function verify(scenario = {}, extra = {}) {
  const gh = fakeGitHub(scenario);
  const lines = [];
  const code = await runVerify({
    token: "t",
    payload: { workflow_run: { id: RUN_ID, head_sha: HEAD } },
    env: { GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: "555", GITHUB_SERVER_URL: "https://github.com" },
    get: gh.get,
    post: gh.post,
    conflictAttempts: 1,
    conflictIntervalMs: 0,
    out: (line) => lines.push(line),
    ...extra,
  });
  return { code, lines, text: lines.join("\n"), ...gh };
}
