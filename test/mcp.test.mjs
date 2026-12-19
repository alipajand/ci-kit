// `ci-kit mcp` (R17, #30): the stdio MCP server. Transcript tests spawn the server on a temporary
// git repository, write JSON-RPC requests to its stdin and assert each response exactly: every
// tool answers what `ci-kit <command> --json` prints, with its exit code. The dispatcher, the
// line reader, the path resolver and the mutation gate are also tested in-process.
// `UPDATE_GOLDEN=1 node --test test/mcp.test.mjs` rewrites test/fixtures/cli/mcp.json (tools/list).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { after, describe, it } from "node:test";
import { runAgent } from "../src/agent/command.mjs";
import { gitBlobId } from "../src/agent/grants.mjs";
import { EXIT } from "../src/cli.mjs";
import { CI_KIT_VERSION } from "../src/evidence.mjs";
import { authorizeWithAgent, checkMutation, GateError, repositoryState } from "../src/mcp/gate.mjs";
import { PathError, plainSegments, realRoot, resolveInRoot } from "../src/mcp/paths.mjs";
import { ERROR, MAX_BATCH, lineSplitter, readMessage, wireText } from "../src/mcp/protocol.mjs";
import { createServer, drained, MCP_USAGE, PROTOCOL_VERSIONS, runMcp, serve } from "../src/mcp/server.mjs";
import { captured, OUTPUT_SCHEMA, RESERVED_MUTATIONS, TOOLS } from "../src/mcp/tools.mjs";
import { buildRunEvidence, sealEvidence } from "../src/run-evidence.mjs";
import { MAX_EVIDENCE_FILE, runVerifyEvidence } from "../src/verify-evidence.mjs";
import {
  BRANCH,
  GRANTS,
  REPO,
  USER_ID,
  WORKFLOW,
  commit as commitFiles,
  entry,
  git as agentGit,
  grantsReader,
  listing,
  GIT_ENV,
} from "./agent-history-fixtures.mjs";
import { CLI, assertGolden, capture, cli, gitRepository } from "./cli-helpers.mjs";
import { validate } from "../src/json-schema.mjs";
import { unknownKeywords } from "./json-schema.mjs";
import { SYSTEM_ENV } from "./platform.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-mcp-"));
  roots.push(dir);
  return dir;
};

const CONFIG = JSON.stringify({
  version: 1,
  workflow: ".github/workflows/ci.yml",
  workspaces: ["packages/*"],
  jobs: { test: { workspaces: ["*"] }, docs: { paths: ["docs/**"] } },
});
const NEEDS = JSON.stringify({
  changes: { result: "success", outputs: { mode: "full", reason: "push", test: "true", docs: "true" } },
  test: { result: "success" },
  docs: { result: "skipped" },
});

/** A git repository with two commits, the config, a workflow, saved needs and evidence files. */
function repository() {
  const root = gitRepository({
    ".github/ci-kit.json": CONFIG,
    ".github/workflows/ci.yml": "name: ci\non: pull_request\njobs: {}\n",
    "packages/a/package.json": '{"name":"a"}\n',
    "packages/b/package.json": '{"name":"b","dependencies":{"a":"*"}}\n',
    "package.json": '{"name":"root","private":true,"workspaces":["packages/*"]}\n',
    "docs/index.md": "# Docs\n",
    "saved/needs.json": NEEDS,
    "saved/broken.json": "{}\n",
    "saved/contract.json": "{}\n",
  });
  roots.push(root);
  const env = { ...GIT_ENV, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com" };
  Object.assign(env, { GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });
  writeFileSync(join(root, "packages/a/index.js"), "export {};\n");
  execFileSync("git", ["add", "."], { cwd: root, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "change a"], { cwd: root, env });
  return realpathSync(root);
}

/** Valid run evidence of commit `sha`, as run-evidence.test.mjs builds it. */
function evidenceText(sha) {
  const body = buildRunEvidence({
    identity: { repository: { name: "acme/repo", id: 42 }, run: { id: 1001, attempt: 2, job: "result" }, commit: sha },
    context: { event: "push", baseRef: "main", before: "2".repeat(40) },
    payload: {},
    env: {},
    workflow: {
      path: ".github/workflows/ci.yml",
      ref: "acme/repo/.github/workflows/ci.yml@refs/heads/main",
      commit: sha,
      blob: "3".repeat(40),
    },
    source: { origin: "workspace", path: ".github/ci-kit.json", sha: "", digest: `sha256:${"4".repeat(64)}` },
    config: { planJob: "changes", jobs: { test: {} } },
    needs: {
      changes: { result: "success", outputs: { mode: "full", reason: "push", test: "true" } },
      test: { result: "success" },
    },
    verdict: { ok: true, plan: { usable: true, problems: [] } },
  });
  const { text } = sealEvidence({
    ...body,
    ciKit: "1.7.0",
    plan: { ...body.plan, configDigest: `sha256:${"4".repeat(64)}`, evidenceDigest: `sha256:${"5".repeat(64)}` },
  });
  return `${text}\n`;
}

// An API nobody answers: every read fails at once, the same way each time.
const OFFLINE = { GITHUB_API_URL: "https://127.0.0.1:1" };
const TOKEN = "ghp_sentinelTokenThatMustNeverBePrinted0001";

const INIT = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const INIT_RESULT = (version = "2025-06-18") => ({
  jsonrpc: "2.0",
  id: 0,
  result: {
    protocolVersion: version,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "ci-kit", title: "ci-kit", version: CI_KIT_VERSION },
    instructions:
      "ci-kit's read-only commands as tools, over the repository this server was started in. Each tool " +
      "returns the command's --json document and exit code. Paths are repository-relative. No tool writes, " +
      "runs repository code or publishes anything.",
  },
});

/**
 * Runs the server on `root` with `lines` on stdin (objects are written as JSON, strings and
 * buffers as they are, each then a line feed): `{ status, responses, stdout, stderr }`. Every line
 * the server prints must be one JSON-RPC message.
 */
function transcript(root, lines, { args = [], env = {}, raw = null } = {}) {
  const input =
    raw ??
    Buffer.concat(
      lines.map((line) =>
        Buffer.concat([
          Buffer.isBuffer(line) ? line : Buffer.from(typeof line === "string" ? line : JSON.stringify(line)),
          Buffer.from("\n"),
        ])
      )
    );
  const result = spawnSync(process.execPath, [CLI, "mcp", "--root", root, ...args], {
    cwd: tmpdir(),
    input,
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...SYSTEM_ENV, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  const printed = result.stdout.split("\n");
  assert.equal(printed.pop(), "", "stdout ends with a line feed");
  const responses = printed.map((line) => JSON.parse(line));
  // A batch's answer (2025-03-26) is an array of responses.
  for (const response of responses.flat()) assert.equal(response.jsonrpc, "2.0");
  return { status: result.status, responses, stdout: result.stdout, stderr: result.stderr };
}

/** A tools/call request. */
const call = (id, name, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

/** The response a tool's call must get for a command that printed `document` and exited `code`. */
const toolResponse = (id, code, document) => ({
  jsonrpc: "2.0",
  id,
  result: {
    // The text is the structured content as JSON, so a text-only client keeps the exit code.
    content: [{ type: "text", text: JSON.stringify({ exitCode: code, document }) }],
    structuredContent: { exitCode: code, document },
    isError: code >= EXIT.usage,
  },
});

/** The CLI's own --json answer, run in `root`: the response a tool must match. */
function expected(id, root, args, env = {}) {
  const result = cli(args, { cwd: root, env: { ...SYSTEM_ENV, ...env } });
  return toolResponse(id, result.status, JSON.parse(result.stdout));
}

const invalidParams = (id, message, data) => ({
  jsonrpc: "2.0",
  id,
  error: { code: ERROR.invalidParams, message, ...(data === undefined ? {} : { data }) },
});
const rpcError = (id, code, message, data) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, ...(data === undefined ? {} : { data }) },
});

describe("ci-kit mcp: the lifecycle", () => {
  it("answers ping before initialize, refuses other requests until then, and negotiates a version", () => {
    const root = temp();
    const { status, responses, stderr } = transcript(root, [
      { jsonrpc: "2.0", id: "p", method: "ping" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      INIT,
      INITIALIZED,
      { jsonrpc: "2.0", id: 2, method: "ping", params: { _meta: {} } },
      { ...INIT, id: 3 },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } },
      { jsonrpc: "2.0", id: 4, result: {} },
    ]);
    assert.equal(status, 0);
    assert.equal(stderr, "");
    assert.deepEqual(responses, [
      { jsonrpc: "2.0", id: "p", result: {} },
      rpcError(1, ERROR.invalidRequest, "the server isn't initialized: send initialize first"),
      INIT_RESULT(),
      { jsonrpc: "2.0", id: 2, result: {} },
      rpcError(3, ERROR.invalidRequest, "the server is already initialized"),
    ]);
  });

  it("answers an unknown protocol version with its newest, and needs a protocol version", () => {
    const root = temp();
    const newer = { ...INIT, params: { ...INIT.params, protocolVersion: "2099-01-01" } };
    assert.deepEqual(transcript(root, [newer]).responses, [INIT_RESULT(PROTOCOL_VERSIONS[0])]);
    for (const version of PROTOCOL_VERSIONS) {
      const asked = { ...INIT, params: { ...INIT.params, protocolVersion: version } };
      assert.deepEqual(transcript(root, [asked]).responses, [INIT_RESULT(version)]);
    }
    const missing = { jsonrpc: "2.0", id: 0, method: "initialize", params: {} };
    assert.deepEqual(transcript(root, [missing, INIT]).responses, [
      invalidParams(0, "initialize needs protocolVersion"),
      INIT_RESULT(),
    ]);
  });

  it("exits 0 when stdin closes, 2 on a usage error and 4 for a root it can't serve", () => {
    const root = temp();
    assert.equal(transcript(root, []).status, 0);
    const usage = spawnSync(process.execPath, [CLI, "mcp", "--bogus"], { encoding: "utf8", input: "" });
    assert.equal(usage.status, EXIT.usage);
    assert.equal(usage.stdout, "");
    assert.ok(usage.stderr.includes(MCP_USAGE));
    const twice = spawnSync(process.execPath, [CLI, "mcp", "--root", root, "--root", root], { encoding: "utf8" });
    assert.equal(twice.status, EXIT.usage);
    const missing = spawnSync(process.execPath, [CLI, "mcp", "--root", join(root, "nowhere")], {
      encoding: "utf8",
      input: "",
    });
    assert.equal(missing.status, EXIT.environment);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /the root can't be served \(ENOENT\)/);
  });
});

describe("ci-kit mcp: JSON-RPC errors", () => {
  it("answers each malformed message with its JSON-RPC error and keeps serving", () => {
    const root = temp();
    const { responses } = transcript(root, [
      "not json",
      Buffer.from([0xff, 0xfe, 0x7b, 0x7d]),
      "[]",
      '[{"jsonrpc":"2.0","id":1,"method":"ping"}]',
      "1",
      '{"jsonrpc":"1.0","id":5,"method":"ping"}',
      '{"id":6,"method":"ping"}',
      '{"jsonrpc":"2.0","id":7}',
      '{"jsonrpc":"2.0","id":8,"method":5}',
      '{"jsonrpc":"2.0","id":9,"method":""}',
      '{"jsonrpc":"2.0","id":null,"method":"ping"}',
      '{"jsonrpc":"2.0","id":1.5,"method":"ping"}',
      '{"jsonrpc":"2.0","id":true,"method":"ping"}',
      '{"jsonrpc":"2.0","id":10,"method":"ping","params":[1]}',
      '{"jsonrpc":"2.0","id":11,"method":"ping","params":null}',
      { jsonrpc: "2.0", id: 12, method: "ping" },
    ]);
    assert.deepEqual(responses, [
      rpcError(null, ERROR.parse, "the message isn't JSON"),
      rpcError(null, ERROR.parse, "the message isn't UTF-8"),
      rpcError(null, ERROR.invalidRequest, "a batch must not be empty"),
      rpcError(null, ERROR.invalidRequest, "batches aren't supported in this session's protocol version"),
      rpcError(null, ERROR.invalidRequest, "a message must be a JSON object"),
      rpcError(5, ERROR.invalidRequest, 'jsonrpc must be "2.0"'),
      rpcError(6, ERROR.invalidRequest, 'jsonrpc must be "2.0"'),
      rpcError(7, ERROR.invalidRequest, "a request needs a method"),
      rpcError(8, ERROR.invalidRequest, "method must be a non-empty string"),
      rpcError(9, ERROR.invalidRequest, "method must be a non-empty string"),
      rpcError(null, ERROR.invalidRequest, "id must be a string or an integer"),
      rpcError(null, ERROR.invalidRequest, "id must be a string or an integer"),
      rpcError(null, ERROR.invalidRequest, "id must be a string or an integer"),
      rpcError(10, ERROR.invalidRequest, "params must be an object"),
      rpcError(11, ERROR.invalidRequest, "params must be an object"),
      { jsonrpc: "2.0", id: 12, result: {} },
    ]);
  });

  it("answers an unknown method, and tools/list and tools/call with invalid params", () => {
    const root = temp();
    const { responses } = transcript(root, [
      INIT,
      { jsonrpc: "2.0", id: 1, method: "resources/list" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { cursor: "x" } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: {} },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "discover", arguments: [] } },
      call(5, "shell", { command: "id" }),
      call(6, "discover", { root: "/" }),
      call(7, "explain_change", { base: "--upload-pack=x", labels: "one" }),
      call(8, "verify_evidence", { file: "e.json", repo: "acme/repo", sha: "1".repeat(40), runId: 0 }),
      { jsonrpc: "2.0", method: "tools/call", params: { name: "discover" } },
    ]);
    const schema = (id, tool, problems) =>
      invalidParams(id, `the arguments don't match ${tool}'s input schema`, { problems });
    assert.deepEqual(responses, [
      INIT_RESULT(),
      rpcError(1, ERROR.methodNotFound, "unknown method"),
      invalidParams(2, "tools/list has one page: there is no cursor"),
      invalidParams(3, "tools/call needs the tool's name"),
      invalidParams(4, "arguments must be an object"),
      invalidParams(5, "unknown tool: tools/list names the tools this server has"),
      schema(6, "discover", [{ pointer: "/root", message: "isn't an argument of this tool" }]),
      schema(7, "explain_change", [
        { pointer: "/base", message: "must match ^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,199}$" },
        { pointer: "/labels", message: "must be array" },
      ]),
      schema(8, "verify_evidence", [{ pointer: "/runId", message: "must be at least 1" }]),
    ]);
  });

  it("refuses a line longer than the limit once, skips it and reads the next", () => {
    const root = temp();
    const long = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"${"a".repeat(1024 * 1024)}"}}`;
    const { responses } = transcript(root, [long, { jsonrpc: "2.0", id: 2, method: "ping" }]);
    assert.deepEqual(responses, [
      rpcError(null, ERROR.invalidRequest, "the message is longer than 1048576 bytes", { limit: 1048576 }),
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });

  it("reads CRLF line ends, skips empty lines and reads a last line without a line feed", () => {
    const root = temp();
    const raw = Buffer.from(
      '\n\r\n{"jsonrpc":"2.0","id":1,"method":"ping"}\r\n\n{"jsonrpc":"2.0","id":2,"method":"ping"}'
    );
    assert.deepEqual(transcript(root, [], { raw }).responses, [
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });
});

describe("ci-kit mcp: tools/list", () => {
  it("lists only the read-only tools, each with a strict input schema (golden)", () => {
    const root = temp();
    const { responses } = transcript(root, [INIT, { jsonrpc: "2.0", id: 1, method: "tools/list" }]);
    const listed = responses[1].result.tools;
    assertGolden("mcp", listed);
    assert.deepEqual(
      listed.map((tool) => tool.name),
      [
        "discover",
        "explain_change",
        "explain_path",
        "policy_check",
        "diagnose",
        "verify_evidence",
        "agent_plan",
        "agent_plan_check",
      ]
    );
    for (const tool of listed) {
      assert.equal(tool.annotations.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations.destructiveHint, false, tool.name);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} takes no unknown argument`);
      assert.deepEqual(unknownKeywords(tool.inputSchema), [], tool.name);
      assert.deepEqual(tool.outputSchema, OUTPUT_SCHEMA);
      assert.ok(!RESERVED_MUTATIONS.includes(tool.name));
      // No tool takes a token or a root: those come from the server's environment and start.
      for (const name of Object.keys(tool.inputSchema.properties)) assert.doesNotMatch(name, /token|root|secret/i);
    }
  });

  it("has no --allow-mutation flag: passing it is a usage error, and nothing is served (#136 review)", async () => {
    const errors = [];
    assert.equal(await runMcp({ argv: ["--allow-mutation"], err: (line) => errors.push(line) }), EXIT.usage);
    assert.match(errors[0], /unknown argument "--allow-mutation"/);
    assert.doesNotMatch(MCP_USAGE, /allow-mutation/);
  });
});

describe("ci-kit mcp: every mutation tool is unavailable without flags", () => {
  it("refuses each reserved mutation tool as disabled", () => {
    const root = temp();
    for (const name of RESERVED_MUTATIONS) {
      const off = transcript(root, [INIT, call(1, name, { path: "x" })]).responses[1];
      assert.deepEqual(
        off,
        invalidParams(
          1,
          `mutation is disabled: ${name} changes the repository, and this version of the server serves no mutation tool`,
          { reason: "mutation-disabled" }
        )
      );
    }
  });
});

describe("ci-kit mcp: each tool answers what the CLI prints", () => {
  it("discover, explain_change and explain_path", () => {
    const root = repository();
    const { responses, stderr } = transcript(root, [
      INIT,
      call(1, "discover", {}),
      call(2, "explain_change", { base: "HEAD~1", head: "HEAD", labels: ["ci"], branch: "main" }),
      call(3, "explain_path", { path: "packages/a/index.js", ref: "HEAD" }),
      call(4, "explain_path", { path: "." }),
      call(5, "explain_change", { base: "no-such-ref" }),
      call(6, "explain_path", { path: "docs", config: "missing.json" }),
    ]);
    assert.equal(stderr, "");
    assert.deepEqual(responses.slice(1), [
      expected(1, root, ["discover", "--json"]),
      expected(2, root, [
        "explain",
        "--base",
        "HEAD~1",
        "--head",
        "HEAD",
        "--label",
        "ci",
        "--branch",
        "main",
        "--json",
      ]),
      expected(3, root, ["explain", "packages/a/index.js", "--ref", "HEAD", "--json"]),
      expected(4, root, ["explain", ".", "--json"]),
      expected(5, root, ["explain", "--base", "no-such-ref", "--json"]),
      expected(6, root, ["explain", "docs", "--config", "missing.json", "--json"]),
    ]);
    assert.equal(responses[1].result.structuredContent.document.version, "ci-kit.discovery/v1");
    assert.equal(responses[3].result.structuredContent.document.version, "ci-kit.explain-path/v1");
    // A command that couldn't run is an error result, with its document: git can't resolve the base.
    assert.equal(responses[5].result.isError, true);
    assert.equal(responses[5].result.structuredContent.exitCode, EXIT.environment);
    assert.equal(responses[6].result.structuredContent.exitCode, EXIT.config);
  });

  it("diagnose and verify_evidence, from files in the repository", () => {
    const root = repository();
    const sha = "a".repeat(40);
    writeFileSync(join(root, "saved/evidence.json"), evidenceText(sha));
    const { responses } = transcript(root, [
      INIT,
      call(1, "diagnose", { needs: "saved/needs.json", branch: "main", draft: false, noLabels: true }),
      call(2, "diagnose", { needs: "saved/needs.json", draft: true, labels: ["x"], log: "docs/index.md" }),
      call(3, "verify_evidence", { file: "saved/evidence.json", repo: "acme/repo", sha }),
      call(4, "verify_evidence", {
        file: "saved/evidence.json",
        repo: "acme/other",
        sha,
        runId: 1002,
        // The fixture's attempt is 2: a mismatch shows --attempt is passed on (#136 review).
        attempt: 3,
        repoId: 42,
        base: "2".repeat(40),
        event: "push",
        workflow: ".github/workflows/ci.yml",
        workflowBlob: "3".repeat(40),
        configDigest: `sha256:${"4".repeat(64)}`,
        headSha: sha,
      }),
      call(5, "verify_evidence", { file: "saved/broken.json", repo: "acme/repo", sha }),
    ]);
    assert.deepEqual(responses.slice(1), [
      expected(1, root, [
        "diagnose",
        "--needs",
        "saved/needs.json",
        "--branch",
        "main",
        "--ready",
        "--no-labels",
        "--json",
      ]),
      expected(2, root, [
        "diagnose",
        "--needs",
        "saved/needs.json",
        "--draft",
        "--label",
        "x",
        "--log",
        "docs/index.md",
        "--json",
      ]),
      expected(3, root, ["verify-evidence", "saved/evidence.json", "--repo", "acme/repo", "--sha", sha, "--json"]),
      expected(4, root, [
        "verify-evidence",
        "saved/evidence.json",
        "--repo",
        "acme/other",
        "--sha",
        sha,
        "--repo-id",
        "42",
        "--base",
        "2".repeat(40),
        "--event",
        "push",
        "--workflow",
        ".github/workflows/ci.yml",
        "--workflow-blob",
        "3".repeat(40),
        "--config-digest",
        `sha256:${"4".repeat(64)}`,
        "--run-id",
        "1002",
        "--attempt",
        "3",
        "--head-sha",
        sha,
        "--json",
      ]),
      expected(5, root, ["verify-evidence", "saved/broken.json", "--repo", "acme/repo", "--sha", sha, "--json"]),
    ]);
    assert.equal(responses[3].result.structuredContent.exitCode, EXIT.ok);
    assert.equal(responses[4].result.structuredContent.exitCode, EXIT.findings);
    assert.equal(responses[4].result.isError, false);
    const runProblems = responses[4].result.structuredContent.document.problems.filter((p) => p.check === "run");
    assert.ok(
      runProblems.some((p) => /attempt/.test(p.message)),
      JSON.stringify(responses[4].result.structuredContent.document.problems)
    );
  });

  it("policy_check, agent_plan and agent_plan_check, through the API, never printing the token", () => {
    const root = repository();
    const env = { ...OFFLINE, GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: "acme/repo" };
    const contract = join(root, "saved/contract.json");
    const result = transcript(
      root,
      [
        INIT,
        call(1, "policy_check", {}),
        call(2, "policy_check", {
          repository: "acme/other",
          branch: "release",
          config: ".github/ci-kit.json",
          check: "CI result",
          policy: "policies/ci.json",
          policyRepository: "acme/policies",
          policyRef: "b".repeat(40),
        }),
        call(3, "agent_plan", { kind: "documentation", scope: ["docs/**"], issue: 12, branch: "agent/docs" }),
        call(4, "agent_plan_check", {
          contract: "saved/contract.json",
          head: "c".repeat(40),
          pullRequest: 9,
          evidence: ["saved/broken.json"],
          repository: "acme/repo",
        }),
        call(5, "diagnose", { runId: 77, attempt: 1, repository: "acme/repo", event: "pull_request" }),
      ],
      { env }
    );
    assert.deepEqual(result.responses.slice(1), [
      expected(1, root, ["policy", "check", "--json"], env),
      expected(
        2,
        root,
        [
          "policy",
          "check",
          "--repository",
          "acme/other",
          "--branch",
          "release",
          "--config",
          ".github/ci-kit.json",
          "--check",
          "CI result",
          "--policy",
          "policies/ci.json",
          "--policy-repository",
          "acme/policies",
          "--policy-ref",
          "b".repeat(40),
          "--json",
        ],
        env
      ),
      expected(
        3,
        root,
        [
          "agent",
          "plan",
          "--kind",
          "documentation",
          "--scope",
          "docs/**",
          "--issue",
          "12",
          "--branch",
          "agent/docs",
          "--json",
        ],
        env
      ),
      expected(
        4,
        root,
        [
          "agent",
          "plan",
          "--check",
          contract,
          "--head",
          "c".repeat(40),
          "--pull-request",
          "9",
          "--evidence",
          join(root, "saved/broken.json"),
          "--repository",
          "acme/repo",
          "--json",
        ],
        env
      ),
      expected(
        5,
        root,
        [
          "diagnose",
          "--run-id",
          "77",
          "--attempt",
          "1",
          "--repository",
          "acme/repo",
          "--event",
          "pull_request",
          "--json",
        ],
        env
      ),
    ]);
    assert.equal(result.responses[1].result.structuredContent.document.version, "ci-kit.policy/v1");
    assert.equal(result.responses[3].result.structuredContent.document.version, "ci-kit.agent-plan/v1");
    assert.ok(!result.stdout.includes(TOKEN), "the token isn't on stdout");
    assert.ok(!result.stderr.includes(TOKEN), "the token isn't on stderr");
  });
});

describe("ci-kit mcp: paths stay inside the root", () => {
  it("refuses .., absolute paths, and names that aren't plain", () => {
    const root = repository();
    const sha = "1".repeat(40);
    const args = (file) => ({ file, repo: "acme/repo", sha });
    const { responses } = transcript(root, [
      INIT,
      call(1, "verify_evidence", args("../outside.json")),
      call(2, "verify_evidence", args("saved/../../outside.json")),
      call(3, "verify_evidence", args("/etc/passwd")),
      call(4, "verify_evidence", args("C:/Windows/win.ini")),
      call(5, "verify_evidence", args("saved\\needs.json")),
      call(6, "verify_evidence", args("./saved/needs.json")),
      call(7, "verify_evidence", args("saved//needs.json")),
      call(8, "verify_evidence", args("saved/missing.json")),
      call(9, "verify_evidence", args("saved")),
      call(10, "verify_evidence", args(".")),
      call(11, "explain_path", { path: "../x" }),
      call(12, "diagnose", { needs: "/etc/hosts" }),
      call(13, "agent_plan_check", { contract: "saved/contract.json", evidence: ["ok/../../x"] }),
      call(14, "policy_check", { config: "../ci-kit.json" }),
      call(15, "explain_change", { base: "HEAD", config: "a\u0000b" }),
    ]);
    const refused = (id, argument, message) => invalidParams(id, `${argument}: ${message}`, { argument });
    const segments = "the path must not have an empty, `.` or `..` segment";
    const plain = "the path must be a plain repository-relative path (no control character, backslash or colon)";
    assert.deepEqual(responses.slice(1), [
      refused(1, "file", segments),
      refused(2, "file", segments),
      refused(3, "file", "the path must be repository-relative, not absolute"),
      refused(4, "file", plain),
      refused(5, "file", plain),
      refused(6, "file", segments),
      refused(7, "file", segments),
      invalidParams(8, "file: saved/missing.json doesn't exist below the root", { argument: "file" }),
      invalidParams(9, "file: saved isn't a regular file", { argument: "file" }),
      refused(10, "file", "the path must name a file below the root, not the root itself"),
      refused(11, "path", segments),
      refused(12, "needs", "the path must be repository-relative, not absolute"),
      refused(13, "evidence/0", segments),
      refused(14, "config", segments),
      refused(15, "config", plain),
    ]);
  });

  it("refuses a symbolic link to a directory or a file outside the root, and a dangling one", () => {
    const root = repository();
    const outside = temp();
    writeFileSync(join(outside, "needs.json"), NEEDS);
    // A directory link is a junction on Windows, which needs no privilege; a file symbolic link
    // does, so without it only the file-link cases are left out (#136 review).
    symlinkSync(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    let fileLinks = true;
    try {
      symlinkSync(join(outside, "needs.json"), join(root, "saved/linked.json"), "file");
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      fileLinks = false;
    }
    if (fileLinks) {
      symlinkSync(join(outside, "missing"), join(root, "saved/dangling.json"), "file");
      // A link that stays inside the root is refused too: the server reads through none.
      symlinkSync(join(root, "saved/needs.json"), join(root, "saved/inside.json"), "file");
    }
    const cases = [
      ["diagnose", { needs: "linked/needs.json" }, "needs", "linked/needs.json"],
      ...(fileLinks
        ? [
            ["diagnose", { needs: "saved/linked.json" }, "needs", "saved/linked.json"],
            ["diagnose", { needs: "saved/dangling.json" }, "needs", "saved/dangling.json"],
            ["diagnose", { needs: "saved/inside.json" }, "needs", "saved/inside.json"],
          ]
        : []),
      ["explain_path", { path: "linked/needs.json" }, "path", "linked/needs.json"],
      ["explain_path", { path: "linked" }, "path", "linked"],
      ["diagnose", { log: "linked/new.log", needs: "saved/needs.json" }, "log", "linked/new.log"],
      ["explain_change", { base: "HEAD", config: "linked/ci-kit.json" }, "config", "linked/ci-kit.json"],
    ];
    const { responses } = transcript(root, [INIT, ...cases.map(([tool, args], i) => call(i + 1, tool, args))]);
    const link = (id, argument, path) =>
      invalidParams(id, `${argument}: ${path} is or goes through a symbolic link; the server reads through none`, {
        argument,
      });
    assert.deepEqual(
      responses.slice(1),
      cases.map(([, , argument, path], i) => link(i + 1, argument, path))
    );
  });
});

describe("the path resolver", () => {
  it("takes plain repository-relative paths only", () => {
    assert.deepEqual(plainSegments("a/b.json"), ["a", "b.json"]);
    assert.deepEqual(plainSegments(".", { allowRoot: true }), []);
    assert.deepEqual(plainSegments("dir with space/ü.md"), ["dir with space", "ü.md"]);
    for (const bad of ["", ".", "/a", "a/", "a//b", "./a", "a/./b", "..", "a/..", "a\\b", "c:x", "a\nb", 5, null]) {
      assert.throws(() => plainSegments(bad), PathError, JSON.stringify(bad));
    }
    assert.throws(() => plainSegments("x".repeat(4097)), PathError);
  });

  it("resolves files, absent paths and the root, and refuses what isn't there or isn't a file", () => {
    const root = realRoot(temp());
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir/file.txt"), "x");
    assert.deepEqual(resolveInRoot(root, "dir/file.txt"), {
      path: "dir/file.txt",
      absolute: join(root, "dir/file.txt"),
      exists: true,
    });
    assert.deepEqual(resolveInRoot(root, "dir/new/file.txt", { kind: "any" }), {
      path: "dir/new/file.txt",
      absolute: join(root, "dir/new/file.txt"),
      exists: false,
    });
    assert.deepEqual(resolveInRoot(root, ".", { kind: "any", allowRoot: true }), {
      path: "",
      absolute: root,
      exists: true,
    });
    // A path through a file is absent, never an error that says more.
    assert.equal(resolveInRoot(root, "dir/file.txt/x", { kind: "any" }).exists, false);
    assert.throws(() => resolveInRoot(root, "dir/missing"), { code: "ENOENT" });
    assert.throws(() => resolveInRoot(root, "dir"), { code: "EISDIR" });
    assert.throws(() => resolveInRoot(root, ".", { allowRoot: true }), { code: "EISDIR" });
    // A real path that isn't the one the segments make (a reparse or mount point) is refused.
    // (Only where the file system ignores case: there the root in another case is the same directory.)
    const upper = root.toUpperCase() === root ? root.toLowerCase() : root.toUpperCase();
    if (existsSync(upper)) {
      assert.throws(
        () => resolveInRoot(upper, "dir/file.txt", { platform: "linux" }),
        /doesn't resolve to itself below the root/
      );
    }
    assert.throws(() => realRoot(join(root, "dir/file.txt")), { code: "ENOTDIR" });
  });
});

describe("the line reader", () => {
  it("splits lines across chunks, drops a CR before the LF and skips empty lines", () => {
    const lines = [];
    const splitter = lineSplitter({ onLine: (bytes) => lines.push(bytes.toString()), onOverflow: assert.fail });
    splitter.push(Buffer.from('{"a"'));
    splitter.push(Buffer.from(':1}\r\n\n{"b":2}\n{"c"'));
    splitter.push(Buffer.from(":3}"));
    splitter.end();
    splitter.end();
    assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it("holds at most max bytes: a longer line overflows once and is skipped to its end", () => {
    const lines = [];
    let overflows = 0;
    const splitter = lineSplitter({
      max: 4,
      onLine: (bytes) => lines.push(bytes.toString()),
      onOverflow: () => overflows++,
    });
    splitter.push(Buffer.from("abcd\nabc"));
    splitter.push(Buffer.from("de"));
    splitter.push(Buffer.from("fgh\nok\n"));
    splitter.push(Buffer.from("toolong"));
    splitter.end();
    splitter.push(Buffer.from("x\n"));
    assert.deepEqual(lines, ["abcd", "ok", "x"]);
    assert.equal(overflows, 2);
  });

  it("writes one line of JSON per message, nothing a terminal acts on", () => {
    assert.equal(wireText({ a: "\u2028##[x]\u009b" }), '{"a":"\\u2028\\u0023#[x]\\u009b"}\n');
  });
});

describe("the dispatcher", () => {
  const message = (value) => readMessage(Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
  const ready = async (options) => {
    const server = createServer({ root: temp(), ...options });
    await server.handle(message(INIT));
    await server.handle(message(INITIALIZED));
    return server;
  };

  it("moves through its phases and drops notifications and responses", async () => {
    const server = createServer({ root: temp() });
    assert.equal(server.phase, "new");
    assert.equal(await server.handle(message(INITIALIZED)), null);
    assert.equal(server.phase, "new");
    assert.deepEqual(await server.handle(message(INIT)), INIT_RESULT());
    assert.equal(server.phase, "initialized");
    assert.equal(await server.handle(message(INITIALIZED)), null);
    assert.equal(server.phase, "ready");
    assert.equal(await server.handle(message({ jsonrpc: "2.0", id: 3, error: { code: 1, message: "x" } })), null);
  });

  it("turns a tool that throws into an error result (exit 4), and a broken schema into an internal error", async () => {
    const throws = {
      name: "throws",
      effect: "read",
      inputSchema: { type: "object" },
      call: () => Promise.reject(new Error("boom\u001b[31m")),
    };
    const broken = {
      name: "broken",
      effect: "read",
      inputSchema: { type: "object", maxProperties: 1 },
      call: assert.fail,
    };
    const silent = {
      name: "silent",
      effect: "read",
      inputSchema: { type: "object" },
      call: (args, ctx) => captured(async () => 2, {}),
    };
    const server = await ready({ tools: [throws, broken, silent] });
    assert.deepEqual(await server.handle(message(call(1, "throws", {}))), {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ exitCode: 4, document: null, error: "boom?[31m" }) }],
        structuredContent: { exitCode: 4, document: null, error: "boom?[31m" },
        isError: true,
      },
    });
    assert.deepEqual(
      await server.handle(message(call(2, "broken", {}))),
      rpcError(2, ERROR.internal, "the server failed to handle the request")
    );
    const quiet = await server.handle(message(call(3, "silent", {})));
    assert.deepEqual(quiet.result.structuredContent, {
      exitCode: 2,
      document: null,
      error: "the command printed nothing",
    });
  });

  it("passes the server's token and repository to a tool, and nothing else from its environment", async () => {
    let seen;
    const spy = {
      name: "spy",
      effect: "read",
      inputSchema: { type: "object" },
      call: async (args, ctx) => ((seen = ctx.env), { exitCode: 0, document: {} }),
    };
    const server = await ready({
      tools: [spy],
      env: {
        GITHUB_TOKEN: "t",
        GITHUB_REPOSITORY: "a/b",
        GITHUB_API_URL: "https://x",
        HOME: "/h",
        GITHUB_EVENT_PATH: "/e",
      },
    });
    await server.handle(message(call(1, "spy", {})));
    assert.deepEqual(seen, { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "a/b", GITHUB_API_URL: "https://x" });
  });

  it("answers agent_plan with exactly what ci-kit agent plan prints, with the same readers", async () => {
    const r = agentRepository();
    const agent = agentReaders(r);
    const server = await ready({ root: r.root, deps: { agent } });
    const response = await server.handle(
      message(
        call(1, "agent_plan", {
          kind: "documentation",
          scope: ["docs/**"],
          issue: 12,
          branch: BRANCH,
          repository: REPO,
        })
      )
    );
    const direct = await capture(runAgent, {
      argv: [
        "plan",
        "--kind",
        "documentation",
        "--scope",
        "docs/**",
        "--issue",
        "12",
        "--branch",
        BRANCH,
        "--repository",
        REPO,
        "--json",
      ],
      root: realpathSync(r.root),
      env: {},
      ...agent,
    });
    assert.deepEqual(response, toolResponse(1, direct.code, direct.json));
    assert.equal(direct.code, EXIT.ok);
    assert.equal(direct.json.ok, true);
    // The contract it accepted checks clean against the same readers.
    writeFileSync(join(r.root, "contract.json"), JSON.stringify(direct.json.contract));
    const checked = await server.handle(
      message(call(2, "agent_plan_check", { contract: "contract.json", repository: REPO }))
    );
    assert.equal(checked.result.structuredContent.exitCode, EXIT.ok, JSON.stringify(checked.result.structuredContent));
    assert.equal(checked.result.structuredContent.document.consistency, "consistent");
  });

  it("serves a stream in order and stops at its end", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const written = [];
    output.on("data", (chunk) => written.push(chunk.toString()));
    const root = temp();
    const done = runMcp({ argv: ["--root", root], input, output, env: {} });
    input.write(`${JSON.stringify(INIT)}\n${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    input.end();
    assert.equal(await done, EXIT.ok);
    assert.deepEqual(
      written
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
      [INIT_RESULT(), { jsonrpc: "2.0", id: 1, result: {} }]
    );
    const errors = [];
    assert.equal(await runMcp({ argv: ["x"], err: (line) => errors.push(line) }), EXIT.usage);
    assert.match(errors[0], /unknown argument "x"/);
  });
});

/** A fake tool that would change the working tree, to test the gate the first real one must pass. */
const WRITE = {
  name: "fake_write",
  title: "Write a file",
  description: "A test tool.",
  effect: "mutation",
  capability: "draft.local",
  pathArguments: ["path", "more"],
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      more: { type: "array", items: { type: "string" } },
      expectedHead: { type: "string" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  call: async (args, ctx) => ({ exitCode: 0, document: { version: "test/v1", paths: ctx.gated } }),
};

describe("the mutation gate", () => {
  const HEAD = "d".repeat(40);
  const clean = () => ({ head: HEAD, clean: true });
  const allow = async () => ({ decision: "allow" });
  const message = (value) => readMessage(Buffer.from(JSON.stringify(value)));
  const serverWith = async (options) => {
    const server = createServer({
      root: temp(),
      tools: [...TOOLS, WRITE],
      env: { GITHUB_REPOSITORY: "acme/repo" },
      ...options,
    });
    await server.handle(message(INIT));
    return server;
  };
  const refusal = async (server, args, reason) => {
    const response = await server.handle(message(call(1, "fake_write", args)));
    assert.equal(response.error?.code, ERROR.invalidParams, JSON.stringify(response));
    assert.equal(response.error.data.reason, reason, response.error.message);
    return response.error.message;
  };

  it("with mutation not enabled lists no mutation tool and refuses a call to one before anything else", async () => {
    const server = await serverWith({ state: assert.fail, authorize: assert.fail });
    const listed = await server.handle(message({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    assert.ok(!listed.result.tools.some((tool) => tool.name === "fake_write"));
    // Even arguments its schema refuses get the mutation refusal: nothing about the call is read.
    assert.match(await refusal(server, { bogus: true }, "mutation-disabled"), /^mutation is disabled: fake_write/);
  });

  it("with mutation enabled (tests only) lists it, and runs it only when every check passes", async () => {
    const server = await serverWith({ allowMutation: true, state: clean, authorize: allow });
    const listed = await server.handle(message({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    const tool = listed.result.tools.find((item) => item.name === "fake_write");
    assert.deepEqual(tool.annotations, {
      title: "Write a file",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    const response = await server.handle(
      message(call(2, "fake_write", { path: "docs/new.md", more: ["a/b"], expectedHead: HEAD }))
    );
    assert.deepEqual(response.result.structuredContent, {
      exitCode: 0,
      document: { version: "test/v1", paths: { path: "docs/new.md", more: ["a/b"] } },
    });
  });

  it("refuses a capability that isn't local, a path outside the root, an unexpected state and a deny", async () => {
    const remote = { ...WRITE, capability: "branch.push-draft" };
    const hard = { ...WRITE, capability: "pr.merge" };
    for (const tool of [remote, hard, { ...WRITE, capability: undefined }]) {
      const server = await serverWith({ allowMutation: true, tools: [tool], state: clean, authorize: allow });
      await refusal(server, { path: "a", expectedHead: HEAD }, "capability");
    }
    const server = await serverWith({ allowMutation: true, state: clean, authorize: allow });
    assert.match(await refusal(server, { path: "../a", expectedHead: HEAD }, "path"), /^path: /);
    assert.match(await refusal(server, { path: "a", more: ["/etc/x"], expectedHead: HEAD }, "path"), /^more: /);
    await refusal(server, { path: "a" }, "repository-state");
    await refusal(server, { path: "a", expectedHead: "HEAD" }, "repository-state");
    await refusal(server, { path: "a", expectedHead: "e".repeat(40) }, "repository-state");
    const dirty = await serverWith({
      allowMutation: true,
      state: () => ({ head: HEAD, clean: false }),
      authorize: allow,
    });
    await refusal(dirty, { path: "a", expectedHead: HEAD }, "repository-state");
    const unreadable = await serverWith({ allowMutation: true, state: () => assert.fail("git"), authorize: allow });
    await refusal(unreadable, { path: "a", expectedHead: HEAD }, "repository-state");
    for (const authorize of [
      async () => ({ decision: "deny" }),
      async () => null,
      () => Promise.reject(new Error("x")),
    ]) {
      const denied = await serverWith({ allowMutation: true, state: clean, authorize });
      await refusal(denied, { path: "a", expectedHead: HEAD }, "authorization");
    }
    const nameless = await serverWith({ allowMutation: true, state: clean, authorize: allow, env: {} });
    assert.match(await refusal(nameless, { path: "a", expectedHead: HEAD }, "authorization"), /GITHUB_REPOSITORY/);
  });

  it("asks R15 for the capability on the resolved paths", async () => {
    const asked = [];
    const authorize = async (request) => (asked.push(request), { decision: "allow" });
    const root = temp();
    await checkMutation(
      WRITE,
      { path: "docs/a.md", more: ["b"], expectedHead: HEAD },
      {
        allowMutation: true,
        root,
        env: { GITHUB_REPOSITORY: "acme/repo" },
        state: clean,
        authorize,
      }
    );
    assert.deepEqual(
      asked.map(({ capability, paths, repository }) => ({ capability, paths, repository })),
      [{ capability: "draft.local", paths: ["docs/a.md", "b"], repository: "acme/repo" }]
    );
    await assert.rejects(checkMutation(WRITE, { path: "a" }, { root }), GateError);
  });

  it("reads the repository's state with git, and R15's decision with ci-kit agent authorize", async () => {
    const root = repository();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    assert.deepEqual(repositoryState(root), { head, clean: true });
    writeFileSync(join(root, "untracked.txt"), "x");
    assert.deepEqual(repositoryState(root), { head, clean: false });
    assert.deepEqual(repositoryState(temp()), { head: "", clean: false });
    // Grants that can't be read: R15 denies, and the gate refuses on anything but allow.
    const unreadable = {
      ...grantsReader({ base: head }),
      repository: () => Promise.reject(new Error("down")),
    };
    const decision = await authorizeWithAgent({
      capability: "draft.local",
      paths: ["docs/a.md"],
      repository: "acme/repo",
      root,
      env: {},
      deps: { grantsReader: unreadable, reader: agentContext({ root }, {}) },
    });
    assert.notEqual(decision.decision, "allow");
  });
});

/** A clone for agent_plan, as test/agent-plan.test.mjs builds one. */
function agentRepository() {
  const root = gitRepository({
    "README.md": "# app\n",
    "docs/guide.md": "# Guide\n",
    "src/app.js": "export {};\n",
    ".github/workflows/ci.yml": WORKFLOW,
    ".github/ci-kit.json": JSON.stringify({
      version: 1,
      workflow: ".github/workflows/ci.yml",
      fullBranches: ["release"],
      jobs: { docs: { paths: ["docs/**"] }, test: { paths: ["src/**"] } },
    }),
    ".github/CODEOWNERS": "docs/ @acme/docs\nsrc/ @acme/src\n",
  });
  roots.push(root);
  const M0 = agentGit(root, "rev-parse", "HEAD");
  agentGit(root, "switch", "-qc", BRANCH);
  const inside = commitFiles(root, { "docs/guide.md": "# Guide\n\nOne.\n" }, "inside");
  agentGit(root, "switch", "-q", "main");
  return { root, M0, inside };
}

/** The context reads, served from the clone. */
function agentContext(r, { identity = { id: USER_ID, type: "User" } } = {}) {
  const show = (sha, path) => {
    try {
      return execFileSync("git", ["show", `${sha}:${path}`], { cwd: r.root, env: GIT_ENV });
    } catch {
      return null;
    }
  };
  return {
    identity: async () => identity,
    branch: async (repo, name) => ({ exists: true, protected: name === "main" }),
    branchRules: async () => ({ items: [], complete: true }),
    app: () => Promise.reject(Object.assign(new Error("not found"), { status: 404 })),
    botUser: () => Promise.reject(Object.assign(new Error("not found"), { status: 404 })),
    directory: async () => [{ type: "file", path: ".github/workflows/ci.yml" }],
    ancestor: async () => true,
    async file(repo, sha, path) {
      const found = show(sha, path);
      if (found === null) return null;
      const data = new Uint8Array(found);
      return { bytes: data, blob: gitBlobId(data) };
    },
    checkRuns: async () => [],
  };
}

/** The readers runAgent takes, with grants that allow draft.local in docs/** (for `kinds`). */
function agentReaders(r, { kinds = GRANTS.agents[0].kinds } = {}) {
  const grants = {
    ...GRANTS,
    agents: [
      {
        ...GRANTS.agents[0],
        kinds,
        capabilities: [...GRANTS.agents[0].capabilities, "draft.local"],
        local: { allow: ["docs/**"] },
      },
    ],
  };
  return {
    grantsReader: grantsReader({ base: r.M0, grants }),
    reader: agentContext(r),
    activityReader: {
      pullRequest: async () => ({ status: "unknown", reason: "not found" }),
      activity: async () => listing(entry(1, 5, "branch_creation", null, r.inside)),
      head: async () => ({ sha: r.inside }),
      pullsForHead: async () => ({ status: "complete", reason: null, pulls: [] }),
    },
  };
}

describe("ci-kit mcp: protocol versions and named pipes (#136 review)", () => {
  const init = (version) => ({ ...INIT, params: { ...INIT.params, protocolVersion: version } });

  it("takes a batch in a 2025-03-26 session, answering its requests in order and not its notifications", () => {
    const root = temp();
    const { responses } = transcript(root, [
      init("2025-03-26"),
      [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        INITIALIZED,
        { jsonrpc: "2.0", id: 2, method: "ping" },
        { jsonrpc: "2.0", id: 3, method: "initialize", params: INIT.params },
      ],
      [INITIALIZED],
    ]);
    assert.deepEqual(responses, [
      INIT_RESULT("2025-03-26"),
      [
        { jsonrpc: "2.0", id: 1, result: {} },
        { jsonrpc: "2.0", id: 2, result: {} },
        rpcError(3, ERROR.invalidRequest, "initialize can't be part of a batch"),
      ],
    ]);
    // Before initialize no version is agreed, so no batch is taken.
    const early = transcript(root, [[{ jsonrpc: "2.0", id: 1, method: "ping" }]]).responses;
    assert.deepEqual(early, [
      rpcError(null, ERROR.invalidRequest, "batches aren't supported in this session's protocol version"),
    ]);
  });

  it("answers a tool's invalid input with a tool error from 2025-11-25, and with invalid params before", () => {
    const root = temp();
    const bad = call(1, "explain_path", { path: "../outside" });
    const newer = transcript(root, [init("2025-11-25"), bad]).responses[1];
    assert.equal(newer.id, 1);
    assert.equal(newer.result.isError, true);
    assert.equal(newer.result.structuredContent.exitCode, EXIT.usage);
    assert.match(
      newer.result.structuredContent.error,
      /^path: the path must not have an empty, `\.` or `\.\.` segment/
    );
    const schema = transcript(root, [init("2025-11-25"), call(2, "explain_path", { bogus: 1 })]).responses[1];
    assert.equal(schema.result.isError, true);
    assert.match(schema.result.structuredContent.error, /^the arguments don't match explain_path's input schema: /);
    // An unknown tool is still a protocol error.
    assert.equal(
      transcript(root, [init("2025-11-25"), call(3, "nope", {})]).responses[1].error.code,
      ERROR.invalidParams
    );
    const older = transcript(root, [INIT, bad]).responses[1];
    assert.equal(older.error.code, ERROR.invalidParams);
  });

  it("refuses a named pipe as a config, and keeps serving", { skip: process.platform === "win32" }, () => {
    const root = gitRepository({ "README.md": "x\n" });
    execFileSync("mkfifo", [join(root, "pipe.json")]);
    const { responses } = transcript(root, [
      INIT,
      call(1, "explain_change", { base: "HEAD", config: "pipe.json" }),
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]);
    assert.deepEqual(responses.slice(1), [
      invalidParams(1, "config: pipe.json isn't a regular file", { argument: "config" }),
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });

  it(
    "verify-evidence, as the server runs it, refuses a named pipe instead of waiting on it",
    { skip: process.platform === "win32" },
    async () => {
      const dir = temp();
      execFileSync("mkfifo", [join(dir, "evidence.json")]);
      const argv = ["evidence.json", "--repo", "o/r", "--sha", "a".repeat(40), "--json"];
      // Bounded, as tools.mjs runs it: nothing writes to the pipe, and the read still returns.
      const result = await capture(runVerifyEvidence, { argv, root: dir, maxBytes: MAX_EVIDENCE_FILE });
      assert.equal(result.code, EXIT.environment, result.err);
      assert.deepEqual(result.json.problems, [
        { check: "read", message: "the evidence file can't be read (not a regular file)" },
      ]);
    }
  );

  it(
    "the verify-evidence command still reads a pipe, as 1.8.0 did (v1.9.0 audit)",
    { skip: process.platform === "win32" },
    () => {
      // Through a shell's pipe, a real one: Node gives a child's stdin as a socket on Linux.
      const command = `printf '{}\\n' | "$NODE" "$CLI" verify-evidence /dev/stdin --repo o/r --sha ${"a".repeat(40)} --json`;
      const result = spawnSync("sh", ["-c", command], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, NODE: process.execPath, CLI },
        timeout: 20000,
      });
      // Read and judged: `{}` isn't evidence, a finding (exit 1), not a read failure (exit 4).
      assert.equal(result.status, EXIT.findings, result.stderr);
      const document = JSON.parse(result.stdout);
      assert.equal(document.ok, false);
      assert.ok(document.problems.length > 0 && document.problems.every((problem) => problem.check !== "read"));
    }
  );
});

describe("ci-kit mcp: the second review (#136)", () => {
  const message = (value) => readMessage(Buffer.from(JSON.stringify(value)));
  const ready = async (options) => {
    const server = createServer({ root: temp(), ...options });
    await server.handle(message(INIT));
    await server.handle(message(INITIALIZED));
    return server;
  };
  const validateArgs = (tool, args) => validate(args, tool.inputSchema);

  it("passes a path that starts with - as a path, not an option", () => {
    const root = repository();
    const sha = "a".repeat(40);
    writeFileSync(join(root, "--notes"), "notes\n");
    writeFileSync(join(root, "--needs.json"), NEEDS);
    writeFileSync(join(root, "--evidence.json"), evidenceText(sha));
    const { responses } = transcript(root, [
      INIT,
      call(1, "explain_path", { path: "--notes" }),
      call(2, "diagnose", { needs: "--needs.json", noLabels: true }),
      call(3, "verify_evidence", { file: "--evidence.json", repo: "acme/repo", sha }),
    ]);
    assert.deepEqual(responses.slice(1), [
      expected(1, root, ["explain", "./--notes", "--json"]),
      expected(2, root, ["diagnose", "--needs", "./--needs.json", "--no-labels", "--json"]),
      expected(3, root, ["verify-evidence", "./--evidence.json", "--repo", "acme/repo", "--sha", sha, "--json"]),
    ]);
    // None is a usage error: each command read its file.
    for (const response of responses.slice(1)) assert.notEqual(response.result.structuredContent.exitCode, EXIT.usage);
    assert.equal(responses[3].result.structuredContent.exitCode, EXIT.ok);
  });

  it("takes any check name the CLI takes, and sends an empty labels list as --no-labels", () => {
    const root = repository();
    const env = { ...OFFLINE, GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: "acme/repo" };
    const { responses } = transcript(
      root,
      [
        INIT,
        call(1, "policy_check", { check: "CI résultat" }),
        call(2, "diagnose", { runId: 77, repository: "acme/repo", labels: [] }),
      ],
      { env }
    );
    assert.deepEqual(responses.slice(1), [
      expected(1, root, ["policy", "check", "--check", "CI résultat", "--json"], env),
      expected(2, root, ["diagnose", "--run-id", "77", "--repository", "acme/repo", "--no-labels", "--json"], env),
    ]);
    const tool = TOOLS.find((t) => t.name === "policy_check");
    const problems = (value) => validateArgs(tool, { check: value });
    assert.deepEqual(problems("CI résultat"), []);
    assert.deepEqual(problems("x".repeat(255)), []);
    assert.notDeepEqual(problems("x".repeat(256)), []);
    assert.notDeepEqual(problems("CI‮result"), []);
  });

  it("plans issue and review tasks, whose scope is empty", async () => {
    const r = agentRepository();
    const agent = agentReaders(r, { kinds: ["documentation", "issue", "review"] });
    const server = await ready({ root: r.root, deps: { agent } });
    for (const [id, kind] of [
      [1, "issue"],
      [2, "review"],
    ]) {
      const response = await server.handle(
        message(call(id, "agent_plan", { kind, scope: [], issue: 12, repository: REPO }))
      );
      const direct = await capture(runAgent, {
        argv: ["plan", "--kind", kind, "--issue", "12", "--repository", REPO, "--json"],
        root: realpathSync(r.root),
        env: {},
        ...agent,
      });
      assert.deepEqual(response, toolResponse(id, direct.code, direct.json));
      assert.equal(direct.code, EXIT.ok, JSON.stringify(direct.json));
      assert.equal(direct.json.ok, true);
    }
  });

  it("bounds verify_evidence at 16 MiB in the server only: the CLI reads a larger file", () => {
    const root = repository();
    const sha = "a".repeat(40);
    // Not evidence, and over the server's limit: the CLI reads it and finds it isn't evidence.
    writeFileSync(join(root, "saved/large.json"), Buffer.alloc(16 * 1024 * 1024 + 1, 0x20));
    const { responses } = transcript(root, [
      INIT,
      call(1, "verify_evidence", { file: "saved/large.json", repo: "acme/repo", sha }),
    ]);
    const served = responses[1].result.structuredContent;
    assert.equal(served.exitCode, EXIT.environment);
    assert.deepEqual(served.document.problems, [{ check: "read", message: "the evidence file can't be read (EFBIG)" }]);
    const result = cli(["verify-evidence", "saved/large.json", "--repo", "acme/repo", "--sha", sha, "--json"], {
      cwd: root,
      env: SYSTEM_ENV,
    });
    const document = JSON.parse(result.stdout);
    assert.notEqual(result.status, EXIT.environment);
    assert.ok(!document.problems.some((p) => p.check === "read"), JSON.stringify(document.problems));
  });

  it("waits for each answer to be written out before handling the next message", async () => {
    const input = new PassThrough();
    const handled = [];
    const server = {
      handle: async (msg) => {
        handled.push(msg.id);
        return { jsonrpc: "2.0", id: msg.id, result: {} };
      },
    };
    const releases = [];
    const written = [];
    const done = serve({
      server,
      input,
      write: (line) => {
        written.push(JSON.parse(line).id);
        return new Promise((resolve) => releases.push(resolve));
      },
    });
    input.end(`${[1, 2].map((id) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })).join("\n")}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    // The first answer isn't drained yet, so the second message waits.
    assert.deepEqual(handled, [1]);
    releases.shift()();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(handled, [1, 2]);
    releases.shift()();
    await done;
    assert.deepEqual(written, [1, 2]);
  });

  it("pauses stdin while too much waits, and resumes in order", async () => {
    const input = new PassThrough();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const server = {
      handle: async (msg) => {
        if (msg.id === 0) await gate;
        return { jsonrpc: "2.0", id: msg.id, result: {} };
      },
    };
    const written = [];
    const done = serve({
      server,
      input,
      write: (line) => written.push(JSON.parse(line).id),
      pending: { messages: 4, bytes: 1024 * 1024 },
    });
    const lines = Array.from({ length: 12 }, (_, id) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`);
    input.write(lines.join(""));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(input.isPaused(), true, "intake stops while the first request runs");
    release();
    input.end();
    await done;
    assert.equal(input.isPaused(), false);
    assert.deepEqual(written, [...Array(12).keys()]);
    // The byte bound pauses too: three 40-byte lines over a 64-byte bound.
    const bytes = new PassThrough();
    let open;
    const held = new Promise((resolve) => (open = resolve));
    const finished = serve({
      server: { handle: async (msg) => (await held, { jsonrpc: "2.0", id: msg.id, result: {} }) },
      input: bytes,
      write: () => {},
      pending: { messages: 100, bytes: 64 },
    });
    bytes.write(lines.slice(0, 3).join(""));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bytes.isPaused(), true);
    open();
    bytes.end();
    await finished;
  });

  it("keeps serving queued requests after stdout closes, and drops their answers", async () => {
    const input = new PassThrough();
    // A one-byte buffer: every write returns false, so each answer waits for drain.
    const output = new PassThrough({ highWaterMark: 1 });
    const done = runMcp({ argv: ["--root", temp()], input, output, env: {} });
    const pings = Array.from({ length: 5 }, (_, id) => JSON.stringify({ jsonrpc: "2.0", id: id + 1, method: "ping" }));
    input.write(`${[JSON.stringify(INIT), ...pings].join("\n")}\n`);
    // The client goes away while the first answer waits, with the others still queued.
    await new Promise((resolve) => setImmediate(resolve));
    output.destroy();
    input.end();
    assert.equal(await done, EXIT.ok);
  });

  it("handles an error on stdout after a write that returned true, and drops the answers after it", async () => {
    const input = new PassThrough();
    // Each write returns true (it is below the buffer's mark), then fails: an EPIPE once the
    // client has gone. The test attaches no error listener of its own.
    let writes = 0;
    const output = new Writable({
      write(chunk, encoding, callback) {
        writes++;
        // Later, as a pipe reports it: the write itself returned true.
        setImmediate(() => callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })));
      },
    });
    const done = runMcp({ argv: ["--root", temp()], input, output, env: {} });
    const pings = Array.from({ length: 5 }, (_, id) => JSON.stringify({ jsonrpc: "2.0", id: id + 1, method: "ping" }));
    input.write(`${[JSON.stringify(INIT), ...pings].join("\n")}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    input.end();
    assert.equal(await done, EXIT.ok);
    // The answer still in flight fails after the server stopped: still handled.
    if (!output.destroyed) await new Promise((resolve) => output.once("close", resolve));
    assert.equal(writes, 1);
  });

  it("drained settles at once on a stream that is already closed or ended", async () => {
    const closed = new PassThrough();
    closed.destroy();
    await new Promise((resolve) => closed.once("close", resolve));
    await drained(closed);
    const ended = new PassThrough();
    ended.end();
    await drained(ended);
  });

  it("drained settles on drain, close or error", async () => {
    for (const event of ["drain", "close", "error"]) {
      const output = new PassThrough();
      const wait = drained(output);
      output.emit(event, event === "error" ? new Error("gone") : undefined);
      await wait;
      assert.equal(output.listenerCount("drain"), 0, event);
    }
  });
});

describe("ci-kit mcp: the v1.9.0 audit", () => {
  const message = (value) => readMessage(Buffer.from(JSON.stringify(value)));
  const init = { ...INIT, params: { ...INIT.params, protocolVersion: "2025-03-26" } };
  const ping = (id) => ({ jsonrpc: "2.0", id, method: "ping" });

  it("takes a batch of at most 64 messages, and answers a longer one with one invalid request", () => {
    const root = temp();
    const full = Array.from({ length: MAX_BATCH }, (_, i) => ping(i + 1));
    const over = Array.from({ length: MAX_BATCH + 1 }, (_, i) => ping(i + 1));
    const { responses } = transcript(root, [init, full, over, ping(99)]);
    assert.equal(MAX_BATCH, 64);
    assert.equal(responses[1].length, MAX_BATCH);
    // None of the longer batch runs; the server reads on.
    assert.deepEqual(responses.slice(2), [
      rpcError(null, ERROR.invalidRequest, "a batch holds at most 64 messages"),
      { jsonrpc: "2.0", id: 99, result: {} },
    ]);
    // Read before any version is agreed, too: the bound is the reader's, not the session's.
    assert.deepEqual(readMessage(Buffer.from(JSON.stringify(over))), {
      kind: "error",
      response: rpcError(null, ERROR.invalidRequest, "a batch holds at most 64 messages"),
    });
  });

  it(
    "refuses a tool call once the root no longer resolves to the directory it started in",
    { skip: process.platform === "win32" },
    async () => {
      const dir = temp();
      mkdirSync(join(dir, "anc/repo"), { recursive: true });
      mkdirSync(join(dir, "other/repo"), { recursive: true });
      const server = createServer({ root: join(dir, "anc/repo") });
      await server.handle(message(INIT));
      await server.handle(message(INITIALIZED));
      const discover = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "discover", arguments: {} } };
      // Control: before the swap, the call runs.
      const before = await server.handle(message(discover));
      assert.notEqual(before.result.structuredContent.exitCode, EXIT.environment);
      // A directory above the root swapped for a link to another tree.
      renameSync(join(dir, "anc"), join(dir, "moved"));
      symlinkSync(join(dir, "other"), join(dir, "anc"));
      const after = await server.handle(message(discover));
      assert.deepEqual(after.result.structuredContent, {
        exitCode: EXIT.environment,
        document: null,
        error: "the root no longer resolves to the directory the server started in: restart the server",
      });
      assert.equal(after.result.isError, true);
      // The link swapped back, the root is itself again and calls run.
      rmSync(join(dir, "anc"));
      renameSync(join(dir, "moved"), join(dir, "anc"));
      const back = await server.handle(message(discover));
      assert.notEqual(back.result.structuredContent.exitCode, EXIT.environment);
      // Another directory made at the root's path resolves to the same path, and is still refused.
      renameSync(join(dir, "anc/repo"), join(dir, "anc/repo.old"));
      mkdirSync(join(dir, "anc/repo"));
      const replaced = await server.handle(message(discover));
      assert.equal(replaced.result.structuredContent.exitCode, EXIT.environment);
    }
  );

  it(
    "reads the repository's state without running its file-system monitor",
    { skip: process.platform === "win32" },
    () => {
      const root = gitRepository({ "README.md": "# app\n" });
      const marker = join(temp(), "ran");
      const hook = join(temp(), "fsmonitor.sh");
      writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
      execFileSync("git", ["config", "core.fsmonitor", hook], { cwd: root });
      // Control: a plain git status runs the monitor the repository names.
      spawnSync("git", ["status", "--porcelain"], { cwd: root });
      assert.equal(existsSync(marker), true, "git ran the monitor");
      rmSync(marker);
      const state = repositoryState(root);
      assert.match(state.head, /^[0-9a-f]{40}$/);
      assert.equal(existsSync(marker), false, "the gate's status ran no monitor");
    }
  );
});
