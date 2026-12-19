// `ci-kit agent plan` and `ci-kit agent findings import` at the CLI boundary, when they fail in a
// way they didn't expect: each still prints its own contract with ok false (exit 4), never
// `agent authorize`'s envelope. Like test/agent-check-failure.test.mjs, these tests run the CLI in
// a child process with a loader hook that replaces one export of a module, and the child writes
// its coverage to its own directory, which the test removes: Node otherwise passes
// NODE_V8_COVERAGE on, and the child's coverage of the replaced modules (their top level only)
// replaces the real coverage in the report.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { EXIT, contractOf } from "../src/cli.mjs";
import { agentFailureDocument } from "../src/agent/command.mjs";
import { loadSchema, validate } from "../src/json-schema.mjs";
import { CLI, ROOT, assertContract } from "./cli-helpers.mjs";

const REPO = "acme/app";

/**
 * Runs bin/ci-kit.mjs with `name`, exported by the module at `suffix`, replaced by a function that
 * throws (`sync` for one the command calls without awaiting): a loader hook re-exports the real
 * module and overrides that one export. `args` is a function of the temporary directory, which
 * holds `files` (name to content).
 */
function throwing(t, { suffix, name, sync = false, files = {}, args }) {
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-agent-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  const hooks = join(dir, "hooks.mjs");
  writeFileSync(
    hooks,
    "const source = (url) =>\n" +
      '  `export * from ${JSON.stringify(url + "?real")};\\n` +\n' +
      `  "export ${sync ? "" : "async "}function ${name}() { throw new Error('an injected failure'); }\\n";\n` +
      "export async function load(url, context, next) {\n" +
      `  if (url.endsWith(${JSON.stringify(suffix)})) return { format: "module", shortCircuit: true, source: source(url) };\n` +
      "  return next(url, context);\n" +
      "}\n"
  );
  const register = join(dir, "register.mjs");
  writeFileSync(
    register,
    `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`
  );
  return spawnSync(process.execPath, ["--import", pathToFileURL(register).href, CLI, ...args(dir)], {
    cwd: ROOT,
    encoding: "utf8",
    // No token and an API nobody serves: nothing reaches the network.
    env: { PATH: process.env.PATH, GITHUB_API_URL: "http://127.0.0.1:9", NODE_V8_COVERAGE: join(dir, "coverage") },
  });
}

/** The document a failed run printed, checked: exit 4, its own schema, closed, and the error on stderr. */
function failureDocument(result, contract, schema) {
  assert.equal(result.status, EXIT.environment, result.stderr);
  const document = JSON.parse(result.stdout);
  assert.deepEqual(validate(document, loadSchema(schema)), []);
  assertContract(contract, document);
  assert.equal(document.ok, false);
  assert.match(result.stderr, /^ci-kit agent: an injected failure/);
  return document;
}

describe("ci-kit agent plan: an error it didn't expect", () => {
  it("prints a ci-kit.agent-plan/v1 document, command plan, ok false, and exits 4", (t) => {
    const result = throwing(t, {
      suffix: "/src/agent/plan-command.mjs",
      name: "planContribution",
      args: () => ["agent", "plan", "--kind", "docs", "--scope", "docs/**", "--repository", REPO, "--json"],
    });
    const document = failureDocument(result, "agent-plan", "ci-kit.agent-plan.v1.json");
    assert.equal(document.command, "plan");
    assert.equal(document.problems.length, 1);
    assert.match(document.problems[0], /an injected failure/);
    assert.deepEqual(document.notes, []);
    assert.equal(document.contract, undefined);
  });

  it("prints a ci-kit.agent-plan/v1 document, command check, for --check", (t) => {
    const result = throwing(t, {
      suffix: "/src/agent/plan-command.mjs",
      name: "checkContribution",
      files: { "contract.json": "{}\n" },
      args: (dir) => ["agent", "plan", "--check", join(dir, "contract.json"), "--repository", REPO, "--json"],
    });
    const document = failureDocument(result, "agent-plan", "ci-kit.agent-plan.v1.json");
    assert.equal(document.command, "check");
    assert.equal(document.problems.length, 1);
    assert.match(document.problems[0], /an injected failure/);
    assert.equal(document.consistency, undefined);
  });
});

describe("ci-kit agent findings import: an error it didn't expect", () => {
  it("prints a ci-kit.agent-findings/v1 document, ok false, with the error and nothing imported", (t) => {
    const result = throwing(t, {
      suffix: "/src/agent/findings/index.mjs",
      name: "importFindings",
      sync: true,
      files: { "policy.json": "{}\n" },
      args: (dir) => ["agent", "findings", "import", "--tool", "policy", "--file", join(dir, "policy.json"), "--json"],
    });
    const document = failureDocument(result, "agent-findings", "ci-kit.agent-findings.v1.json");
    assert.equal(document.command, "findings import");
    assert.match(document.error, /an injected failure/);
    assert.deepEqual(document.notes, []);
    for (const key of ["tool", "format", "digest", "findings", "raised", "contract"]) {
      assert.equal(Object.hasOwn(document, key), false, key);
    }
  });
});

// In process, as bin/ci-kit.mjs builds it: `agent`'s version and ok first, then the document,
// whose own version wins. The child processes above keep their coverage apart, so this is what
// the coverage report sees of agentFailureDocument.
describe("agentFailureDocument", () => {
  const built = (argv) => ({ version: contractOf("agent"), ok: false, ...agentFailureDocument(argv, "boom", {}) });

  it("names each subcommand's own contract and command", () => {
    const cases = [
      [["plan", "--kind", "docs", "--repository", REPO, "--json"], "agent-plan", "plan"],
      [["plan", "--check", "c.json", "--repository", REPO, "--json"], "agent-plan", "check"],
      [["findings", "import", "--tool", "policy", "--file", "p.json", "--json"], "agent-findings", "findings import"],
      [["check", "--pull-request", "7", "--repository", REPO, "--json"], "agent-check", "check"],
      [["draft", "--contract", "c.json", "--out", "d", "--json"], "agent-draft", "draft"],
      [["draft", "--contract", "c.json", "--out", "d", "--dry-run", "--json"], "agent-draft", "draft"],
      [["publish", "--contract", "c.json", "--draft", "d", "--json"], "agent-publish", "publish"],
      [["authorize", "--action", "read", "--json"], "agent", "authorize"],
    ];
    for (const [argv, contract, command] of cases) {
      const document = built(argv);
      assertContract(contract, document);
      assert.deepEqual([document.ok, document.command], [false, command], argv.join(" "));
    }
    assert.deepEqual(built(["plan", "--json"]).problems, ["boom"]);
    assert.equal(built(["findings", "import", "--json"]).error, "boom");
    // draft and publish (#137 review): their own contracts, nothing drafted and nothing published.
    const drafted = built(["draft", "--dry-run", "--json"]);
    assert.deepEqual([drafted.dryRun, drafted.files, drafted.error], [true, [], "boom"]);
    const published = built(["publish", "--json"]);
    assert.equal(published.published, false);
    assert.deepEqual(
      published.checks.map((item) => item.status),
      ["unknown", "unknown", "unknown", "unknown", "unknown", "unknown", "fail"]
    );
    assert.equal(published.problems[0], "boom");
  });
});

// The widened schema still tells the two shapes apart: an ok document needs what was imported,
// a failed one its error.
describe("ci-kit.agent-findings/v1: ok and not ok", () => {
  const schema = loadSchema("ci-kit.agent-findings.v1.json");
  const imported = {
    version: "ci-kit.agent-findings/v1",
    ok: true,
    command: "findings import",
    tool: "policy",
    format: "unknown",
    digest: `sha256:${"0".repeat(64)}`,
    findings: [],
    raised: { count: 0, review: false, verification: "none", malformed: 0 },
    notes: [],
  };
  const failed = { version: "ci-kit.agent-findings/v1", ok: false, command: "findings import", notes: [], error: "x" };

  it("accepts each shape", () => {
    assert.deepEqual(validate(imported, schema), []);
    assert.deepEqual(validate(failed, schema), []);
  });

  it("rejects an ok document without what it imported, and a failed one without its error", () => {
    for (const key of ["tool", "format", "digest", "findings", "raised"]) {
      const { [key]: _, ...rest } = imported;
      assert.notDeepEqual(validate(rest, schema), [], key);
    }
    const { error: _, ...silent } = failed;
    assert.notDeepEqual(validate(silent, schema), []);
    assert.notDeepEqual(validate({ ...failed, ok: true }, schema), []);
    assert.notDeepEqual(validate({ ...imported, ok: false }, schema), []);
  });
});
