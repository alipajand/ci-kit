/**
 * Shared pieces for the adversarial suite: each test there models one way a hostile pull request
 * could try to get CI result to pass without the work it should have run. Each file opens with
 * the threat it models and the defence it checks, or the limitation and the control that covers
 * it (docs/ASSURANCE_CASE.md, "Bypass vectors").
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planJobs } from "../../src/plan.mjs";
import { verifyResults } from "../../src/result.mjs";
import { FIXTURE, WORKSPACES } from "../helpers.mjs";

/** A ready pull request into a branch that isn't a full branch: the plan may skip jobs. */
export const PR = { event: "pull_request", baseRef: "develop", draft: false };

export const FIXTURE_TEXT = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");

/** The plan for `changedFiles` under `config`, on a ready pull request into develop. */
export const plan = (config, changedFiles, extra = {}) =>
  planJobs(config, { ...PR, changedFiles, workspaces: WORKSPACES, ...extra });

/**
 * The result job's `needs` when every job did what `planned` said: the plan job succeeded with
 * its outputs, the always-run jobs succeeded (skipped on a Markdown-only plan), each planned job
 * succeeded or skipped, and the release jobs skipped. `override` replaces single job results.
 */
export function needsFor(config, planned, override = {}) {
  const outputs = { mode: planned.mode, reason: planned.reason };
  const needs = { [config.planJob]: { result: "success", outputs } };
  for (const [job, run] of Object.entries(planned.jobs)) {
    outputs[job] = String(run);
    needs[job] = { result: run ? "success" : "skipped" };
  }
  for (const job of config.alwaysRun) {
    needs[job] = { result: planned.mode === "markdown" ? "skipped" : "success" };
  }
  for (const job of config.release.jobs) {
    needs[job] = { result: "skipped" };
  }
  return { ...needs, ...override };
}

/** CI result's verdict on `needs`, judged against `config`. */
export const judge = (config, needs, context = PR) => verifyResults(config, needs, context).ok;

/** A git repository holding the fixture monorepo, committed once; returns its root and a git runner. */
export function fixtureRepository() {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-attack-"));
  cpSync(FIXTURE, root, { recursive: true });
  /** Runs git in the repository; a trailing `{ input }` is written to its stdin. */
  const git = (...args) => {
    const input = typeof args.at(-1) === "object" ? args.pop().input : undefined;
    return execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, encoding: "utf8", input }
    ).trim();
  };
  git("init", "-q", "-b", "develop");
  git("add", ".");
  git("commit", "-qm", "base");
  /** Writes `files`, commits them, and returns the new commit's SHA. */
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git("add", ".");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  return { root, git, base: git("rev-parse", "HEAD"), commit };
}
