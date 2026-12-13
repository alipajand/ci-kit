// `ci-kit agent check` at the CLI boundary, when the audit fails in a way it didn't expect
// (CodeRabbit, #126). Kept apart from test/agent-check.test.mjs: these tests run the CLI in a
// child process with a loader hook that replaces src/agent/check.mjs or src/agent/grants.mjs.
// Node passes NODE_V8_COVERAGE on to a child whose environment doesn't set it, and the child's
// coverage of those modules (their top level only) then replaced the real coverage in the
// report, so the child writes its coverage to its own directory, which the test removes.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { EXIT } from "../src/cli.mjs";
import { loadSchema, validate } from "../src/json-schema.mjs";
import { CLI, ROOT, assertContract } from "./cli-helpers.mjs";

const REPO = "acme/app";

// CodeRabbit, #126: an error the audit didn't expect still prints its own contract at the CLI
// boundary, never `agent authorize`'s envelope.
describe("ci-kit agent check: an error it didn't expect", () => {
  /**
   * Runs bin/ci-kit.mjs with `name`, exported by the module at `suffix`, replaced by a function
   * that throws: a loader hook re-exports the real module and overrides that one export.
   */
  function throwing(t, suffix, name, args) {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-agent-check-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const hooks = join(dir, "hooks.mjs");
    writeFileSync(
      hooks,
      "const source = (url) =>\n" +
        '  `export * from ${JSON.stringify(url + "?real")};\\n` +\n' +
        `  "export async function ${name}() { throw new Error('an injected failure'); }\\n";\n` +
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
    return spawnSync(process.execPath, ["--import", pathToFileURL(register).href, CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      // No token and an API nobody serves: nothing reaches the network.
      env: { PATH: process.env.PATH, GITHUB_API_URL: "http://127.0.0.1:9", NODE_V8_COVERAGE: join(dir, "coverage") },
    });
  }

  it("prints a ci-kit.agent-check/v1 document, verdict unknown, and exits 4", (t) => {
    const result = throwing(t, "/src/agent/check.mjs", "agentCheck", [
      "agent",
      "check",
      "--pull-request",
      "7",
      "--repository",
      REPO,
      "--json",
    ]);
    assert.equal(result.status, EXIT.environment, result.stderr);
    const document = JSON.parse(result.stdout);
    assert.deepEqual(validate(document, loadSchema("ci-kit.agent-check.v1.json")), []);
    assertContract("agent-check", document);
    assert.deepEqual(
      [document.ok, document.verdict, document.command, document.repository, document.pullRequest, document.decisions],
      [false, "unknown", "check", { name: REPO, id: null }, { number: 7 }, []]
    );
    assert.match(document.error, /an injected failure/);
    assert.match(result.stderr, /^ci-kit agent: an injected failure/);
  });

  it("keeps the authorize envelope for agent authorize", (t) => {
    const result = throwing(t, "/src/agent/grants.mjs", "loadGrants", [
      "agent",
      "authorize",
      "--action",
      "read",
      "--repository",
      REPO,
      "--json",
    ]);
    assert.equal(result.status, EXIT.environment, result.stderr);
    const document = JSON.parse(result.stdout);
    assertContract("agent", document);
    assert.deepEqual([document.ok, document.command, document.authorization], [false, "authorize", null]);
    assert.match(document.error, /an injected failure/);
  });
});
