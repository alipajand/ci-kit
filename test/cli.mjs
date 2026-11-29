/** Runs the ci-kit CLI against git repositories built from the fixture monorepo. */

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FIXTURE } from "./helpers.mjs";
import { SYSTEM_ENV } from "./platform.mjs";
import { outputsOf } from "./runner.mjs";

const CLI = join(import.meta.dirname, "../bin/ci-kit.mjs");

/**
 * The fixture monorepo (or `fixture`) as a git repository, checked out as GitHub's merge of a pull
 * request. `changes` maps a path to its new text on the pull request, or to null to delete it;
 * `onBase` maps a path to its text on the base commit; `notOnBase` lists fixture files the base
 * commit doesn't have yet.
 */
export function pullRequestCheckout(changes, { onBase = {}, notOnBase = [], fixture = FIXTURE } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-cmd-"));
  cpSync(fixture, root, { recursive: true });
  for (const path of notOnBase) {
    rmSync(join(root, path));
  }
  for (const [path, text] of Object.entries(onBase)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  git("init", "-q", "-b", "develop");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "feature");
  for (const [path, text] of Object.entries(changes)) {
    if (text === null) {
      rmSync(join(root, path), { recursive: true });
      continue;
    }
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", ".");
  git("commit", "-qm", "change");
  const head = git("rev-parse", "HEAD");
  git("checkout", "-q", "--detach", base);
  git("merge", "-q", "--no-ff", "--no-edit", head);
  return { root, base, head };
}

export function run(command, root, { payload, env = {}, args = [] }) {
  const out = mkdtempSync(join(tmpdir(), "ci-kit-out-"));
  const eventPath = join(out, "event.json");
  writeFileSync(eventPath, JSON.stringify(payload));
  writeFileSync(join(out, "output"), "");
  const result = spawnSync(process.execPath, [CLI, command, "--root", root, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ...SYSTEM_ENV,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: join(out, "output"),
      GITHUB_STEP_SUMMARY: join(out, "summary"),
      ...env,
    },
  });
  // Read as this platform's runner reads it (test/runner.mjs), heredocs included.
  const outputs = outputsOf(readFileSync(join(out, "output"), "utf8"), { windows: process.platform === "win32" });
  const summary = existsSync(join(out, "summary")) ? readFileSync(join(out, "summary"), "utf8") : "";
  return { status: result.status, stdout: result.stdout, outputs, summary };
}

/** A ready pull request event into develop. */
export const pr = (base, head, extra = {}) => ({
  pull_request: { number: 7, draft: false, base: { ref: "develop", sha: base }, head: { sha: head }, ...extra },
});
