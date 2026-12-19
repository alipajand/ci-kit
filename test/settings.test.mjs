import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resultCheckName, runSettings } from "../src/commands.mjs";
import { normalizeConfig } from "../src/config.mjs";
import { errorText, escapeData, escapeProperty, readSettings } from "../src/github.mjs";
import { assessSettings, assignableOwners, ownersFor } from "../src/settings.mjs";
import { assertContract, assertGolden } from "./cli-helpers.mjs";
import { FIXTURE } from "./helpers.mjs";

const REPO = "/repos/o/r";
const EXPECT = { branch: "main", check: "CI result", policyPaths: [".github/workflows/ci.yml", ".github/ci-kit.json"] };

const httpError = (status, message = "") =>
  Object.assign(new Error(`HTTP ${status}`), { status, githubMessage: message });
const file = (text) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });

/** The rules a well-protected branch reports (recorded shape of GET /rules/branches/{branch}). */
const GOOD_RULES = [
  { type: "deletion", ruleset_id: 1 },
  { type: "non_fast_forward", ruleset_id: 1 },
  { type: "required_signatures", ruleset_id: 1 },
  {
    type: "pull_request",
    ruleset_id: 1,
    parameters: { require_code_owner_review: true, required_approving_review_count: 1 },
  },
  {
    type: "required_status_checks",
    ruleset_id: 1,
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: "CI result" }, { context: "Analyze (actions)" }],
    },
  },
];

/** A fake API: path → value, or an error to throw. Every path the reader asks for is recorded. */
function fakeApi(responses) {
  const asked = [];
  const get = async (path) => {
    asked.push(path);
    const key = Object.keys(responses).find((prefix) => path.startsWith(prefix));
    if (key === undefined) {
      throw httpError(404, "Not Found");
    }
    const answer = responses[key];
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  return { get, asked };
}

const GOOD = {
  [`${REPO}/rules/branches/main`]: GOOD_RULES,
  [`${REPO}/branches/main/protection`]: httpError(404, "Branch not protected"),
  [`${REPO}/rulesets/1`]: { id: 1, bypass_actors: [] },
  [`${REPO}/contents?ref=main`]: [{ name: ".github", type: "dir" }],
  [`${REPO}/contents/.github/CODEOWNERS`]: file("* @owner\n"),
  [`${REPO}/codeowners/errors`]: { errors: [] },
  [`${REPO}/collaborators`]: [{ login: "a" }, { login: "b" }],
};

const JOBS = { version: 1, jobs: { test: { paths: ["src/**"] } } };
const statusOf = (report, id) => report.findings.find((finding) => finding.id === id).status;

describe("settings", () => {
  it("reads CODEOWNERS as GitHub does: last match wins, anchoring, directories, any depth", () => {
    const text = [
      "# comment",
      "* @all",
      "/.github/ @ci",
      "docs/*.md @docs",
      "*.js @js",
      "/build @build",
      "AGENTS.md",
    ].join("\n");
    assert.deepEqual(ownersFor(text, "src/a.ts"), ["@all"]);
    assert.deepEqual(ownersFor(text, ".github/workflows/ci.yml"), ["@ci"]);
    assert.deepEqual(ownersFor(text, "docs/a.md"), ["@docs"]);
    assert.deepEqual(ownersFor(text, "docs/x/a.md"), ["@all"], "docs/*.md is anchored: one level");
    assert.deepEqual(ownersFor(text, "lib/deep/a.js"), ["@js"], "a pattern without / matches at any depth");
    assert.deepEqual(ownersFor(text, "build/out.txt"), ["@build"], "a directory name covers its contents");
    assert.deepEqual(ownersFor(text, "AGENTS.md"), [], "a pattern with no owner unsets ownership");
    assert.deepEqual(ownersFor("/.github/ @ci\n", "x/.github/a"), []);
  });

  it("passes a branch whose rulesets cover every required setting", async () => {
    const { get, asked } = fakeApi(GOOD);
    const report = assessSettings(await readSettings({ repository: "o/r", branch: "main", get }), EXPECT);
    assert.equal(report.compliant, true, JSON.stringify(report.findings));
    assert.equal(statusOf(report, "up-to-date"), "pass");
    assert.match(report.findings.find((f) => f.id === "bypass").detail, /no ruleset has bypass actors/);
    assert.match(report.findings.find((f) => f.id === "maintainers").detail, /2 people can push/);
    assert.ok(
      asked.every((path) => path.startsWith(`${REPO}/`)),
      "every read stays in the repository"
    );
  });

  it("fails code-owner review and CODEOWNERS coverage, and notes a solo maintainer", async () => {
    const rules = GOOD_RULES.map((rule) =>
      rule.type === "pull_request"
        ? { ...rule, parameters: { require_code_owner_review: false, required_approving_review_count: 0 } }
        : rule
    );
    const { get } = fakeApi({
      ...GOOD,
      [`${REPO}/rules/branches/main`]: rules,
      [`${REPO}/contents/.github/CODEOWNERS`]: file("src/ @dev\n"),
      [`${REPO}/collaborators`]: [{ login: "solo" }],
    });
    const report = assessSettings(await readSettings({ repository: "o/r", branch: "main", get }), EXPECT);
    assert.equal(report.compliant, false);
    assert.equal(statusOf(report, "code-owner-review"), "fail");
    assert.equal(statusOf(report, "codeowners"), "fail");
    assert.match(report.findings.find((f) => f.id === "codeowners").detail, /\.github\/workflows\/ci\.yml/);
    assert.match(report.findings.find((f) => f.id === "maintainers").detail, /one person can push/);
    assert.equal(report.failed, 2);
  });

  it("reports a setting the token can't read as unknown, never as compliant", async () => {
    const { get } = fakeApi({
      [`${REPO}/rules/branches/main`]: httpError(403),
      [`${REPO}/branches/main/protection`]: httpError(403),
      [`${REPO}/contents/.github/CODEOWNERS`]: httpError(403),
      [`${REPO}/contents/.github/ci-kit.json`]: httpError(403),
      [`${REPO}/collaborators`]: httpError(403),
    });
    const files = [".github/ci-kit.json"];
    const report = assessSettings(await readSettings({ repository: "o/r", branch: "main", get, files }), {
      ...EXPECT,
      files: { ".github/ci-kit.json": "{}" },
    });
    assert.equal(report.compliant, false);
    assert.equal(report.failed, 0);
    for (const finding of report.findings) {
      assert.equal(finding.status, "unknown", finding.id);
    }
    assert.match(report.findings[0].detail, /rules: HTTP 403; branch protection: HTTP 403/);
    const odd = fakeApi({ ...GOOD, [`${REPO}/rules/branches/main`]: { message: "?" } });
    const shape = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: odd.get }), EXPECT);
    assert.equal(statusOf(shape, "pull-request"), "unknown");
    const many = fakeApi({ ...GOOD, [`${REPO}/rules/branches/main`]: Array(100).fill({ type: "deletion" }) });
    const paged = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: many.get }), EXPECT);
    assert.equal(statusOf(paged, "no-deletion"), "unknown");
  });

  it("treats an ambiguous 404 for branch protection as unknown, and GitHub's 'not protected' as none", async () => {
    const none = fakeApi({ ...GOOD, [`${REPO}/rules/branches/main`]: [] });
    const unprotected = assessSettings(
      await readSettings({ repository: "o/r", branch: "main", get: none.get }),
      EXPECT
    );
    assert.equal(statusOf(unprotected, "pull-request"), "fail");
    const hidden = fakeApi({
      ...GOOD,
      [`${REPO}/rules/branches/main`]: [],
      [`${REPO}/branches/main/protection`]: httpError(404, "Not Found"),
    });
    const unknown = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: hidden.get }), EXPECT);
    assert.equal(statusOf(unknown, "pull-request"), "unknown");
  });

  it("passes settings that only classic branch protection holds", async () => {
    const { get } = fakeApi({
      ...GOOD,
      [`${REPO}/rules/branches/main`]: [],
      [`${REPO}/branches/main/protection`]: {
        required_pull_request_reviews: { require_code_owner_reviews: true },
        required_status_checks: { strict: true, contexts: ["CI result"] },
        required_signatures: { enabled: true },
        allow_force_pushes: { enabled: false },
        allow_deletions: { enabled: false },
      },
    });
    const report = assessSettings(await readSettings({ repository: "o/r", branch: "main", get }), EXPECT);
    assert.equal(report.compliant, true, JSON.stringify(report.findings));
    assert.match(report.findings[0].detail, /branch protection/);
  });

  it("says when a ruleset hides its bypass list, and lists bypass actors it can see", async () => {
    const hidden = fakeApi({ ...GOOD, [`${REPO}/rulesets/1`]: { id: 1 } });
    const report = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: hidden.get }), EXPECT);
    assert.equal(statusOf(report, "bypass"), "unknown");
    assert.equal(report.compliant, true, "bypass is a note: it doesn't decide compliance");
    const shown = fakeApi({
      ...GOOD,
      [`${REPO}/rulesets/1`]: { id: 1, bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 5 }] },
    });
    const listed = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: shown.get }), EXPECT);
    assert.match(listed.findings.find((f) => f.id === "bypass").detail, /RepositoryRole 5/);
  });

  it("finds CODEOWNERS where GitHub looks, and fails when there is none", async () => {
    const root = fakeApi({
      ...GOOD,
      [`${REPO}/contents/.github/CODEOWNERS`]: httpError(404, "Not Found"),
      [`${REPO}/contents/CODEOWNERS`]: file("* @root\n"),
    });
    const report = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: root.get }), EXPECT);
    assert.match(report.findings.find((f) => f.id === "codeowners").detail, /^CODEOWNERS gives every/);
    const missing = fakeApi({ ...GOOD, [`${REPO}/contents/.github/CODEOWNERS`]: httpError(404, "Not Found") });
    const none = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: missing.get }), EXPECT);
    assert.equal(statusOf(none, "codeowners"), "fail");
    const odd = fakeApi({ ...GOOD, [`${REPO}/contents/.github/CODEOWNERS`]: { type: "dir" } });
    const dir = assessSettings(await readSettings({ repository: "o/r", branch: "main", get: odd.get }), EXPECT);
    assert.equal(statusOf(dir, "codeowners"), "unknown");
  });

  it("refuses a repository or branch it won't put in an API path, before any request", async () => {
    const { get, asked } = fakeApi(GOOD);
    await assert.rejects(readSettings({ repository: "o/r/x", branch: "main", get }), /owner\/name/);
    await assert.rejects(readSettings({ repository: "o/r", branch: "../x", get }), /branch name/);
    await assert.rejects(readSettings({ repository: "o/r", branch: "a?b", get }), /branch name/);
    assert.deepEqual(asked, []);
    const slash = fakeApi({ ...GOOD, [`${REPO}/rules/branches/release/1`]: GOOD_RULES });
    const report = assessSettings(await readSettings({ repository: "o/r", branch: "release/1", get: slash.get }), {
      ...EXPECT,
      branch: "release/1",
    });
    assert.equal(statusOf(report, "codeowners"), "unknown");
  });

  it("names the result job's check from the workflow, and runs as a command", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, ".github/ci-kit.json"), '{"version":1,"jobs":{"test":{"paths":["src/**"]}}}\n');
    writeFileSync(join(root, "AGENTS.md"), "x\n");
    writeFileSync(
      join(root, ".github/workflows/ci.yml"),
      "on: pull_request\njobs:\n  result:\n    name: CI result\n    runs-on: ubuntu-latest\n"
    );
    assert.equal(resultCheckName(root, normalizeConfig(JOBS)), "CI result");
    assert.equal(resultCheckName(FIXTURE, normalizeConfig(JOBS)), "result", "no workflow: the job id");

    const output = [];
    const out = (line) => output.push(line);
    const branchCopies = {
      [`${REPO}/contents/.github/ci-kit.json?ref=main`]: file(readFileSync(join(root, ".github/ci-kit.json"), "utf8")),
      [`${REPO}/contents/.github/workflows/ci.yml?ref=main`]: file(
        readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")
      ),
    };
    const good = fakeApi({ ...GOOD, ...branchCopies, [`${REPO}/contents/.github/CODEOWNERS`]: file("* @owner\n") });
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get: good.get, out }), 0);
    const bad = fakeApi({ ...GOOD, ...branchCopies, [`${REPO}/contents/.github/CODEOWNERS`]: file(".github/ @ci\n") });
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get: bad.get, out }), 1);
    assert.equal(await runSettings({ root, repository: "nope", branch: "main", get: good.get, out }), 2);
    assert.equal(await runSettings({ root, repository: "o/r", branch: "a b", get: good.get, out }), 2);
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", check: "$(x)", get: good.get, out }), 2);
    const text = output.join("\n");
    assert.match(text, /ok {3}required-check: "CI result" is a required check/);
    assert.match(text, /FAIL codeowners: \.github\/CODEOWNERS gives no owner to AGENTS\.md/);
    assert.match(text, /Not shown compliant: 1 required setting\(s\) failed, 0 couldn't be read\./);
    assert.doesNotMatch(text, /\$\(x\)/, "an invalid check name isn't echoed");
    assert.equal(
      await runSettings({ root: FIXTURE, configPath: "nope.json", repository: "o/r", branch: "main", out }),
      2
    );
  });
  it("--json: one document on stdout, golden, with the same exit codes (0, 1, 2)", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const config = '{"version":1,"jobs":{"test":{"paths":["src/**"]}}}\n';
    const workflow = "on: pull_request\njobs:\n  result:\n    name: CI result\n    runs-on: ubuntu-latest\n";
    writeFileSync(join(root, ".github/ci-kit.json"), config);
    writeFileSync(join(root, ".github/workflows/ci.yml"), workflow);
    const branchCopies = {
      [`${REPO}/contents/.github/ci-kit.json?ref=main`]: file(config),
      [`${REPO}/contents/.github/workflows/ci.yml?ref=main`]: file(workflow),
    };
    const settings = async (options, responses) => {
      const output = [];
      const { get } = fakeApi({ ...GOOD, ...branchCopies, ...responses });
      const code = await runSettings({
        root,
        repository: "o/r",
        branch: "main",
        get,
        json: true,
        out: (line) => output.push(line),
        ...options,
      });
      assert.equal(output.length, 1, "one document, nothing else");
      const document = JSON.parse(output[0]);
      assertContract("settings", document);
      return { code, document };
    };
    const good = await settings({}, { [`${REPO}/contents/.github/CODEOWNERS`]: file("* @owner\n") });
    assert.equal(good.code, 0);
    assert.equal(good.document.ok, true);
    assertGolden("settings", good.document);
    const bad = await settings({}, { [`${REPO}/contents/.github/CODEOWNERS`]: file(".github/ @ci\n") });
    assert.deepEqual([bad.code, bad.document.ok, bad.document.failed], [1, false, 1]);
    const usage = await settings({ repository: "nope" });
    assert.deepEqual([usage.code, usage.document.ok], [2, false]);
    assert.match(usage.document.error, /needs --repository owner\/name/);
    const broken = await settings({ configPath: "nope.json" });
    assert.equal(broken.code, 2);
    assert.match(broken.document.error, /cannot read nope\.json/);
  });

  it("requires code-owner review when any applicable pull_request rule does, in either order", async () => {
    const off = { type: "pull_request", ruleset_id: 2, parameters: { require_code_owner_review: false } };
    const on = GOOD_RULES.find((rule) => rule.type === "pull_request");
    const others = GOOD_RULES.filter((rule) => rule.type !== "pull_request");
    for (const rules of [
      [...others, off, on],
      [...others, on, off],
    ]) {
      const { get } = fakeApi({
        ...GOOD,
        [`${REPO}/rules/branches/main`]: rules,
        [`${REPO}/rulesets/2`]: { id: 2, bypass_actors: [] },
      });
      const report = assessSettings(await readSettings({ repository: "o/r", branch: "main", get }), EXPECT);
      assert.equal(statusOf(report, "code-owner-review"), "pass");
    }
  });

  it("counts only owners GitHub can assign, from GitHub's CODEOWNERS errors", async () => {
    const unknownOwner = (line, column, source) => ({ line, column, source, kind: "Unknown owner" });
    const text = "# owners\n* @ghost @owner\n.github/ @nobody\n";
    assert.deepEqual(assignableOwners(text, "README.md", [unknownOwner(2, 3, "* @ghost @owner")]), {
      line: 2,
      owners: ["@owner"],
      unsure: false,
    });
    const run = async (codeowners, errors) => {
      const { get } = fakeApi({
        ...GOOD,
        [`${REPO}/contents/.github/CODEOWNERS`]: file(codeowners),
        [`${REPO}/codeowners/errors`]: errors,
      });
      return assessSettings(await readSettings({ repository: "o/r", branch: "main", get }), EXPECT);
    };
    // Every owner of the line that covers the workflow is unknown to GitHub: no review is requested.
    const ghost = await run("* @ghost\n", { errors: [unknownOwner(1, 3, "* @ghost")] });
    assert.equal(statusOf(ghost, "codeowners"), "fail");
    assert.match(
      ghost.findings.find((f) => f.id === "codeowners").detail,
      /can assign no owner of \.github\/workflows/
    );
    // One owner GitHub can assign is enough.
    const mixed = await run("* @ghost @owner\n", { errors: [unknownOwner(1, 3, "* @ghost @owner")] });
    assert.equal(statusOf(mixed, "codeowners"), "pass");
    // An error that names no owner may make GitHub skip the line: not shown to pass.
    const pattern = await run("* @owner\n", {
      errors: [{ line: 1, column: 1, kind: "Invalid pattern", source: "* @owner" }],
    });
    assert.equal(statusOf(pattern, "codeowners"), "unknown");
    // An error on a line no policy file uses doesn't matter.
    const elsewhere = await run("src/ @ghost\n* @owner\n", { errors: [unknownOwner(1, 6, "src/ @ghost")] });
    assert.equal(statusOf(elsewhere, "codeowners"), "pass");
    // Without GitHub's answer, assignability is unknown.
    assert.equal(statusOf(await run("* @owner\n", httpError(403)), "codeowners"), "unknown");
    assert.equal(statusOf(await run("* @owner\n", { odd: true }), "codeowners"), "unknown");
  });

  it("requires every root agent file to have an owner, and the checkout to match the branch", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const config = '{"version":1,"jobs":{"test":{"paths":["src/**"]}}}\n';
    const workflow = "on: pull_request\njobs:\n  result:\n    name: CI result\n    runs-on: ubuntu-latest\n";
    writeFileSync(join(root, ".github/ci-kit.json"), config);
    writeFileSync(join(root, ".github/workflows/ci.yml"), workflow);
    const output = [];
    const out = (line) => output.push(line);
    const copies = (workflowText) => ({
      [`${REPO}/contents/.github/ci-kit.json?ref=main`]: file(config),
      [`${REPO}/contents/.github/workflows/ci.yml?ref=main`]: file(workflowText),
    });
    // No AGENTS.md in the checkout, and CODEOWNERS covers only .github/: a pull request could add one.
    const partial = fakeApi({
      ...GOOD,
      ...copies(workflow),
      [`${REPO}/contents/.github/CODEOWNERS`]: file(".github/ @ci\n"),
    });
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get: partial.get, out }), 1);
    assert.match(
      output.join("\n"),
      /FAIL codeowners: .*gives no owner to AGENTS\.md, AGENT\.md, CLAUDE\.md, GEMINI\.md$/m
    );
    // The branch's workflow differs from the checkout's.
    output.length = 0;
    const other = fakeApi({ ...GOOD, ...copies(workflow.replace("CI result", "Other")) });
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get: other.get, out }), 1);
    assert.match(output.join("\n"), /FAIL checkout: the checkout's \.github\/workflows\/ci\.yml differ from main's/);
    // The branch has no config: it isn't the branch the checkout holds.
    output.length = 0;
    const missing = fakeApi({ ...GOOD, [`${REPO}/contents/.github/workflows/ci.yml?ref=main`]: file(workflow) });
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get: missing.get, out }), 1);
    assert.match(output.join("\n"), /FAIL checkout: the checkout's \.github\/ci-kit\.json differ/);
    // A copy the token can't read, and a branch name with a /, are unknown.
    output.length = 0;
    const denied = fakeApi({
      ...GOOD,
      ...copies(workflow),
      [`${REPO}/contents/.github/ci-kit.json?ref=main`]: httpError(403),
    });
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get: denied.get, out }), 1);
    assert.match(output.join("\n"), /\?{4} checkout: couldn't read main's copies to compare \(HTTP 403\)/);
    const slash = await readSettings({
      repository: "o/r",
      branch: "release/1",
      get: fakeApi(GOOD).get,
      files: [".github/ci-kit.json"],
    });
    assert.match(slash.branchFiles.unknown, /branch name with a \//);
    const dir = await readSettings({
      repository: "o/r",
      branch: "main",
      get: fakeApi({ ...GOOD, [`${REPO}/contents/x.json?ref=main`]: { type: "dir" } }).get,
      files: ["x.json"],
    });
    assert.match(dir.branchFiles.unknown, /x\.json isn't a base64 file/);
  });

  it("requires an owner for an agent file the checkout names in another case", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const config = '{"version":1,"jobs":{"test":{"paths":["src/**"]}}}\n';
    const workflow = "on: pull_request\njobs:\n  result:\n    name: CI result\n    runs-on: ubuntu-latest\n";
    writeFileSync(join(root, ".github/ci-kit.json"), config);
    writeFileSync(join(root, ".github/workflows/ci.yml"), workflow);
    writeFileSync(join(root, "agents.md"), "x\n");
    const owners = ["AGENTS.md", "AGENT.md", "CLAUDE.md", "GEMINI.md"].map((name) => `/${name} @a`);
    const output = [];
    const { get } = fakeApi({
      ...GOOD,
      [`${REPO}/contents/.github/ci-kit.json?ref=main`]: file(config),
      [`${REPO}/contents/.github/workflows/ci.yml?ref=main`]: file(workflow),
      [`${REPO}/contents/.github/CODEOWNERS`]: file([".github/ @ci", ...owners, ""].join("\n")),
    });
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get, out: (l) => output.push(l) }), 1);
    assert.match(output.join("\n"), /FAIL codeowners: .*gives no owner to agents\.md$/m);
  });

  it("requires an owner for each CODEOWNERS location GitHub reads before the one in use", async () => {
    const policy = "/.github/workflows/ @ci\n/.github/ci-kit.json @ci\n";
    const at = (path, text, errors = []) =>
      assessSettings(
        {
          ...{ rules: { value: [] }, classic: { value: null }, rulesets: { value: [] }, writers: { value: 1 } },
          codeowners: { value: { path, text } },
          codeownersErrors: { value: { errors } },
        },
        EXPECT
      );
    const detail = (report) => report.findings.find((f) => f.id === "codeowners").detail;
    assert.match(detail(at("CODEOWNERS", `${policy}/CODEOWNERS @a\n`)), /gives no owner to \.github\/CODEOWNERS$/);
    assert.match(
      detail(at("docs/CODEOWNERS", `${policy}/docs/CODEOWNERS @a\n`)),
      /gives no owner to \.github\/CODEOWNERS, CODEOWNERS$/
    );
    assert.equal(statusOf(at(".github/CODEOWNERS", `${policy}/.github/CODEOWNERS @a\n`), "codeowners"), "pass");
    assert.equal(statusOf(at("CODEOWNERS", "* @a\n"), "codeowners"), "pass");
    // An error GitHub places on no line may be about a policy file's line.
    assert.equal(statusOf(at(".github/CODEOWNERS", "* @a\n", [{ kind: "Unknown owner" }]), "codeowners"), "unknown");
    assert.equal(statusOf(at(".github/CODEOWNERS", "* @a\n", [{ line: "1" }]), "codeowners"), "unknown");
  });

  // #134 review: a refused checkout read is reported through the settings document, with or
  // without --check, never as an uncaught error.
  it("reports a linked workflow as a refusal in its JSON document", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    const outside = mkdtempSync(join(tmpdir(), "ci-kit-settings-out-"));
    t.after(() => [root, outside].forEach((dir) => rmSync(dir, { recursive: true, force: true })));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, ".github/ci-kit.json"), JSON.stringify(JOBS));
    writeFileSync(join(outside, "ci.yml"), "on: pull_request\njobs:\n  result:\n    name: CI result\n");
    symlinkSync(join(outside, "ci.yml"), join(root, ".github/workflows/ci.yml"));
    for (const check of [undefined, "CI result"]) {
      const output = [];
      const code = await runSettings({
        root,
        repository: "o/r",
        branch: "main",
        get: fakeApi(GOOD).get,
        out: (line) => output.push(line),
        json: true,
        check,
      });
      assert.equal(code, 2, String(check));
      const document = JSON.parse(output.join("\n"));
      assert.equal(document.version, "ci-kit.settings/v1");
      assert.equal(document.ok, false);
      assert.match(document.error, /symbolic link/);
    }
  });

  it("normalizes the config and workflow paths, and refuses a workflow that isn't a plain path", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    const workflow = "on: pull_request\njobs:\n  result:\n    name: CI result\n    runs-on: ubuntu-latest\n";
    const write = (config) => writeFileSync(join(root, ".github/ci-kit.json"), JSON.stringify(config));
    writeFileSync(join(root, ".github/workflows/ci.yml"), workflow);
    write({ workflow: "./.github/workflows/ci.yml", ...JOBS });
    const output = [];
    const out = (line) => output.push(line);
    const { get, asked } = fakeApi({
      ...GOOD,
      [`${REPO}/contents/.github/ci-kit.json?ref=main`]: file(readFileSync(join(root, ".github/ci-kit.json"), "utf8")),
      [`${REPO}/contents/.github/workflows/ci.yml?ref=main`]: file(workflow),
    });
    const code = await runSettings({
      root,
      configPath: "./.github/ci-kit.json",
      repository: "o/r",
      branch: "main",
      get,
      out,
    });
    assert.equal(code, 0, output.join("\n"));
    assert.ok(!asked.some((path) => path.includes("/./")), "no dot segment reaches the API");
    for (const bad of ["missing\n::stop-commands::marker\nx", "../ci.yml", ".github/../x.yml"]) {
      write({ workflow: bad, ...JOBS });
      output.length = 0;
      const refused = fakeApi(GOOD);
      assert.equal(
        await runSettings({ root, repository: "o/r", branch: "main", get: refused.get, out, check: "CI result" }),
        2
      );
      assert.match(output.join("\n"), /the config's workflow isn't a plain path/);
      assert.ok(!output.join("\n").includes("stop-commands"), "the bad path isn't echoed");
      assert.deepEqual(refused.asked, []);
    }
  });

  it("keeps each report line on one line, whatever the API answers", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github"), { recursive: true });
    writeFileSync(join(root, ".github/ci-kit.json"), JSON.stringify(JOBS));
    const output = [];
    const { get } = fakeApi({
      ...GOOD,
      [`${REPO}/contents/.github/ci-kit.json?ref=main`]: file(JSON.stringify(JOBS)),
      [`${REPO}/rulesets/1`]: { id: 1, bypass_actors: [{ actor_type: "a\n::add-mask::b", actor_id: 5 }] },
    });
    await runSettings({ root, repository: "o/r", branch: "main", check: "CI result", get, out: (l) => output.push(l) });
    assert.ok(
      output.every((line) => !/[\r\n]/.test(line)),
      output.join("|")
    );
    assert.ok(
      output.some((line) => line.includes("a?::add-mask::b")),
      "the text stays readable on its line"
    );
  });

  it("reads a 404 as a missing file only once the branch's contents are readable", async () => {
    const files = [".github/ci-kit.json"];
    for (const top of [httpError(404, "Not Found"), httpError(403), { type: "file" }]) {
      const settings = await readSettings({
        repository: "o/r",
        branch: "main",
        files,
        get: fakeApi({
          ...GOOD,
          [`${REPO}/contents?ref=main`]: top,
          [`${REPO}/contents/.github/CODEOWNERS`]: httpError(404),
        }).get,
      });
      assert.ok(settings.codeowners.unknown, "a 404 the token may not be allowed to see past isn't absence");
      assert.ok(settings.branchFiles.unknown);
      assert.equal(statusOf(assessSettings(settings, EXPECT), "codeowners"), "unknown");
    }
    const seen = await readSettings({
      repository: "o/r",
      branch: "main",
      files,
      get: fakeApi({ ...GOOD, [`${REPO}/contents/.github/CODEOWNERS`]: httpError(404) }).get,
    });
    assert.equal(statusOf(assessSettings(seen, EXPECT), "codeowners"), "fail", "a readable branch without one");
    assert.deepEqual(seen.branchFiles.value, { ".github/ci-kit.json": null });
  });

  it("reads a malformed rules or contents answer as unknown, not a crash", async () => {
    for (const rules of [0, "x", [null], [{}], [{ type: 1 }], { rules: [] }]) {
      const settings = await readSettings({
        repository: "o/r",
        branch: "main",
        get: fakeApi({ ...GOOD, [`${REPO}/rules/branches/main`]: rules }).get,
      });
      assert.equal(settings.rules.unknown, "an unexpected answer", JSON.stringify(rules));
      assert.equal(settings.rulesets.unknown, "an unexpected answer");
      assert.equal(statusOf(assessSettings(settings, EXPECT), "required-check"), "unknown");
    }
    const empty = await readSettings({
      repository: "o/r",
      branch: "main",
      get: fakeApi({ ...GOOD, [`${REPO}/rules/branches/main`]: [] }).get,
    });
    assert.deepEqual(empty.rules, { value: [] }, "no rules is an answer");
    const many = await readSettings({
      repository: "o/r",
      branch: "main",
      get: fakeApi({ ...GOOD, [`${REPO}/rules/branches/main`]: Array(100).fill({ type: "deletion" }) }).get,
    });
    assert.equal(many.rules.unknown, "more than one page of rules");
    for (const noContent of [
      { type: "file", encoding: "base64" },
      { type: "file", encoding: "base64", content: "%%%" },
      { type: "file", encoding: "base64", content: "KiBAb3duZXIK=" },
      { type: "file", encoding: "base64", content: "KiBAb3duZXIK====" },
    ]) {
      const settings = await readSettings({
        repository: "o/r",
        branch: "main",
        files: ["x.json"],
        get: fakeApi({
          ...GOOD,
          [`${REPO}/contents/.github/CODEOWNERS`]: noContent,
          [`${REPO}/contents/x.json?ref=main`]: noContent,
        }).get,
      });
      assert.match(settings.codeowners.unknown, /CODEOWNERS isn't a base64 file/);
      assert.match(settings.branchFiles.unknown, /x\.json isn't a base64 file/);
    }
    const wrapped = Buffer.from("* @owner\n".repeat(20)).toString("base64").replace(/.{60}/g, "$&\n");
    const lines = await readSettings({
      repository: "o/r",
      branch: "main",
      get: fakeApi({
        ...GOOD,
        [`${REPO}/contents/.github/CODEOWNERS`]: { type: "file", encoding: "base64", content: `${wrapped}\n` },
      }).get,
    });
    assert.match(lines.codeowners.value.text, /^\* @owner\n/, "GitHub's line-wrapped base64 still reads");
    const blank = await readSettings({
      repository: "o/r",
      branch: "main",
      files: ["x.json"],
      get: fakeApi({ ...GOOD, [`${REPO}/contents/x.json?ref=main`]: { type: "file", encoding: "base64", content: "" } })
        .get,
    });
    assert.deepEqual(blank.branchFiles.value, { "x.json": "" }, "an empty file reads as empty");
  });

  it("asks for --check when the result job's name is an expression", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, ".github/ci-kit.json"), '{"version":1,"jobs":{"test":{"paths":["src/**"]}}}\n');
    writeFileSync(
      join(root, ".github/workflows/ci.yml"),
      "on: pull_request\njobs:\n  result:\n    name: ${{ github.workflow }} result\n    runs-on: ubuntu-latest\n"
    );
    assert.equal(resultCheckName(root, normalizeConfig(JOBS)), null);
    const output = [];
    const out = (line) => output.push(line);
    const { get, asked } = fakeApi(GOOD);
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", get, out }), 2);
    assert.match(output.join("\n"), /the result job's name is an expression; pass --check/);
    assert.deepEqual(asked, [], "nothing is read without a check name");
  });

  it("keeps a config error on one line, so it can't add a workflow command", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-settings-"));
    mkdirSync(join(root, ".github"), { recursive: true });
    writeFileSync(join(root, ".github/ci-kit.json"), JSON.stringify({ version: 1, "x\n::add-mask::y": 1, jobs: {} }));
    const output = [];
    assert.equal(await runSettings({ root, repository: "o/r", branch: "main", out: (line) => output.push(line) }), 2);
    assert.equal(output.length, 1);
    assert.doesNotMatch(output[0], /\n/);
    assert.match(output[0], /^::error::.*x%0A::add-mask::y/);
    assert.equal(escapeData("50%\r\n"), "50%25%0D%0A");
    writeFileSync(join(root, ".github/ci-kit.json"), JSON.stringify({ version: 1, "a\u001b[2Jb": 1, jobs: {} }));
    output.length = 0;
    await runSettings({ root, repository: "o/r", branch: "main", out: (line) => output.push(line) });
    assert.ok(!output[0].includes("\u001b"), "no terminal escape reaches the log");
    assert.match(output[0], /a\?\[2Jb/);
    assert.equal(errorText("a\tb\nc\u0000d\u009b"), "a\tb\nc?d?");
    assert.equal(errorText("x".repeat(600)).length, 501, "cut at 500 characters");
    assert.equal(escapeProperty("a:b,c\nd"), "a%3Ab%2Cc%0Ad");
  });
});
