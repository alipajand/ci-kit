import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CONFIG_SOURCES, describeSource, resolveConfig } from "../src/config-source.mjs";
import { FIXTURE } from "./helpers.mjs";

const SHA = "a".repeat(40);
const FIXTURE_TEXT = readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8");
const pr = (sha = SHA) => ({ pull_request: { number: 7, base: { ref: "develop", sha } } });

/** A checkout whose config is `text`, standing in for the pull request's head. */
function checkout(text) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-source-"));
  mkdirSync(join(root, ".github"));
  writeFileSync(join(root, ".github/ci-kit.json"), text);
  return root;
}

/** A head config that narrows test-api away and marks the config itself as having no impact. */
const NARROWED = (() => {
  const raw = JSON.parse(FIXTURE_TEXT);
  raw.jobs["test-api"] = { paths: ["never/**"] };
  raw.noImpact.push(".github/**");
  return JSON.stringify(raw);
})();

describe("config source", () => {
  it("reads the checkout by default, and for any event other than a pull request", async () => {
    const root = checkout(NARROWED);
    const reads = [];
    const readAt = async (args) => (reads.push(args), { text: FIXTURE_TEXT, via: "git" });
    const byDefault = await resolveConfig({
      root,
      configPath: ".github/ci-kit.json",
      event: "pull_request",
      payload: pr(),
      readAt,
    });
    assert.equal(byDefault.origin, "workspace");
    assert.deepEqual(byDefault.config.jobs["test-api"].paths, ["never/**"]);
    const push = await resolveConfig({
      root,
      configPath: ".github/ci-kit.json",
      source: "base",
      event: "push",
      payload: {},
      readAt,
    });
    assert.equal(push.origin, "workspace");
    assert.deepEqual(reads, []);
  });

  it("reads the base commit's config with config-source base, whatever the checkout holds", async () => {
    const root = checkout(NARROWED);
    const reads = [];
    const readAt = async (args) => (reads.push(args), { text: FIXTURE_TEXT, via: "api" });
    const source = await resolveConfig({
      root,
      configPath: "./.github/ci-kit.json",
      source: "base",
      event: "pull_request",
      payload: pr(),
      repository: "owner/repo",
      token: "t",
      readAt,
    });
    assert.equal(source.origin, "base");
    assert.deepEqual(source.config.jobs["test-api"].workspaces, ["api"]);
    assert.equal(source.changed, true);
    assert.deepEqual(reads, [{ root, sha: SHA, path: ".github/ci-kit.json", repository: "owner/repo", token: "t" }]);
    assert.equal(describeSource(source), `Config: .github/ci-kit.json from the base commit ${SHA.slice(0, 9)} (api).`);
  });

  it("notices no change when the checkout's config matches, or when there is no checkout", async () => {
    const readAt = async () => ({ text: FIXTURE_TEXT, via: "git" });
    const args = { configPath: ".github/ci-kit.json", source: "base", event: "pull_request", payload: pr(), readAt };
    assert.equal((await resolveConfig({ ...args, root: checkout(FIXTURE_TEXT) })).changed, false);
    assert.equal(
      (await resolveConfig({ ...args, root: join(mkdtempSync(join(tmpdir(), "ci-kit-")), "missing-checkout") }))
        .changed,
      false
    );
  });

  it("notices no change when only the line endings differ (a core.autocrlf checkout)", async () => {
    // Regression: Windows checks the config out with CRLF while the base commit holds LF, so
    // every pull request got the notice that it changes the config.
    const base = FIXTURE_TEXT.replace(/\r\n/g, "\n");
    const readAt = async () => ({ text: base, via: "git" });
    const args = { configPath: ".github/ci-kit.json", source: "base", event: "pull_request", payload: pr(), readAt };
    const crlf = await resolveConfig({ ...args, root: checkout(base.replace(/\n/g, "\r\n")) });
    assert.equal(crlf.changed, false);
    assert.equal(crlf.digest, (await resolveConfig({ ...args, root: checkout(base) })).digest);
    const edited = base.replace(/\n/g, "\r\n").replace('"fullBranches": ["main"]', '"fullBranches": []');
    assert.notEqual(edited, base.replace(/\n/g, "\r\n"));
    assert.equal((await resolveConfig({ ...args, root: checkout(edited) })).changed, true);
  });

  it("reports a change when the pull request deletes the config from its checkout", async () => {
    const readAt = async () => ({ text: FIXTURE_TEXT, via: "git" });
    const root = mkdtempSync(join(tmpdir(), "ci-kit-deleted-"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@e.x",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "head",
      ],
      { cwd: root }
    );
    const args = {
      root,
      configPath: ".github/ci-kit.json",
      source: "base",
      event: "pull_request",
      payload: pr(),
      readAt,
    };
    assert.equal((await resolveConfig(args)).changed, true);
  });

  it("bootstraps when the base has no config", async () => {
    const source = await resolveConfig({
      root: checkout(NARROWED),
      configPath: ".github/ci-kit.json",
      source: "base",
      event: "pull_request",
      payload: pr(),
      readAt: async () => null,
    });
    assert.equal(source.origin, "bootstrap");
    assert.equal(source.config, null);
    assert.match(
      describeSource(source),
      /^Config: no \.github\/ci-kit\.json on the base commit a{9}, so there is no trusted config yet\.$/
    );
  });

  it("fails closed: an unknown source, a missing or malformed base SHA, an unsafe path, a read error, a broken base config", async () => {
    const root = checkout(FIXTURE_TEXT);
    const ok = async () => ({ text: FIXTURE_TEXT, via: "git" });
    const args = {
      root,
      configPath: ".github/ci-kit.json",
      source: "base",
      event: "pull_request",
      payload: pr(),
      readAt: ok,
    };
    await assert.rejects(resolveConfig({ ...args, source: "head" }), /config-source must be workspace or base/);
    for (const sha of [null, "", "abc", "A".repeat(40), `${SHA} x`, "--output=/tmp/x"]) {
      await assert.rejects(
        resolveConfig({ ...args, payload: pr(sha) }),
        /needs the pull request's base commit/,
        String(sha)
      );
    }
    await assert.rejects(resolveConfig({ ...args, payload: {} }), /needs the pull request's base commit/);
    for (const path of ["/etc/passwd", "../ci-kit.json", ".github/../x.json", "a:b.json", "-x.json", "", "a//b.json"]) {
      await assert.rejects(resolveConfig({ ...args, configPath: path }), /plain path inside the repository/, path);
    }
    const failing = async () => {
      throw new Error("HTTP 500 for /repos/owner/repo/contents/.github/ci-kit.json");
    };
    await assert.rejects(resolveConfig({ ...args, readAt: failing }), /HTTP 500/);
    await assert.rejects(
      resolveConfig({ ...args, readAt: async () => ({ text: "{", via: "git" }) }),
      /\.github\/ci-kit\.json at the base commit a{9} is not valid JSON/
    );
    await assert.rejects(
      resolveConfig({ ...args, readAt: async () => ({ text: "{}", via: "git" }) }),
      /jobs must be an object/
    );
  });

  it("lists the sources it accepts", () => {
    assert.deepEqual(CONFIG_SOURCES, ["workspace", "base"]);
  });
});
