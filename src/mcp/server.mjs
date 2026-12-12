/**
 * `ci-kit mcp` (R17, #30): an optional Model Context Protocol server over stdio, so any MCP client
 * can call ci-kit's read-only commands as tools. It speaks JSON-RPC 2.0, one message per line on
 * stdin and stdout (src/mcp/protocol.mjs); nothing else goes to stdout, and what a command would
 * print there is captured. No action imports it.
 *
 * Lifecycle: `initialize` (the protocol version, the `tools` capability and serverInfo), then
 * `notifications/initialized`, `tools/list`, `tools/call` and `ping`. A request before
 * `initialize` other than `ping` is refused, and so is a second `initialize`.
 *
 * The root is fixed when the server starts (`--root`, default the working directory) and every
 * tool path is resolved inside it (src/mcp/paths.mjs). Every tool reads; there is no shell or
 * command tool and no remote publication. This version ships no mutation tool and has no flag that
 * enables one: `createServer`'s `allowMutation` exists so the gate in src/mcp/gate.mjs is tested
 * before a later version's first mutation tool, and nothing outside the tests sets it.
 */

import { resolve as resolvePath } from "node:path";
import { CI_KIT_VERSION } from "../evidence.mjs";
import { EXIT, STDIO, parseArgs, printable, usageText } from "../cli.mjs";
import { validate } from "../json-schema.mjs";
import { GateError, checkMutation, mutationDisabled } from "./gate.mjs";
import { PathError, plainSegments, realRoot, resolveInRoot } from "./paths.mjs";
import { ERROR, MAX_LINE_BYTES, errorOf, lineSplitter, readMessage, resultOf, wireText } from "./protocol.mjs";
import { OUTPUT_SCHEMA, RESERVED_MUTATIONS, TOOLS } from "./tools.mjs";

/** The protocol versions the server speaks, newest first. */
export const PROTOCOL_VERSIONS = Object.freeze(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);

export const MCP_USAGE = usageText("ci-kit mcp [--root <dir>]");

/** The variables a tool sees: the token and the repository, from the server's own environment. */
const TOOL_ENV = ["GITHUB_TOKEN", "GITHUB_REPOSITORY", "GITHUB_API_URL"];

const INSTRUCTIONS =
  "ci-kit's read-only commands as tools, over the repository this server was started in. Each tool " +
  "returns the command's --json document and exit code. Paths are repository-relative. No tool writes, " +
  "runs repository code or publishes anything.";

/** A JSON-RPC error raised while handling a request. */
class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const invalidParams = (message, data) => new RpcError(ERROR.invalidParams, message, data);
/** Invalid params that are a tool's input: a tool error instead, from protocol version 2025-11-25. */
const inputError = (message, data) => Object.assign(invalidParams(message, data), { input: true });

/** Schema problems as the client sees them: each pointer and message one plain line, at most 20. */
const problemsOf = (errors) =>
  errors.slice(0, 20).map(({ pointer, message }) => ({
    pointer: printable(pointer).slice(0, 100),
    // "unknown key" names the key in its pointer already.
    message: printable(message.startsWith("unknown key") ? "isn't an argument of this tool" : message).slice(0, 200),
  }));

/** A tool as `tools/list` describes it. */
const describe = (tool) => ({
  name: tool.name,
  title: tool.title,
  description: tool.description,
  inputSchema: tool.inputSchema,
  outputSchema: OUTPUT_SCHEMA,
  annotations: {
    title: tool.title,
    readOnlyHint: tool.effect === "read",
    destructiveHint: false,
    idempotentHint: tool.effect === "read",
    openWorldHint: tool.openWorld === true,
  },
});

/** A tool's answer as a `tools/call` result: the document as text and as structured content. */
function toolResult({ exitCode, document, error }) {
  const structured = { exitCode, document, ...(document === null ? { error } : {}) };
  return {
    content: [{ type: "text", text: JSON.stringify(document ?? { exitCode, error }) }],
    structuredContent: structured,
    isError: document === null || exitCode >= EXIT.usage,
  };
}

/**
 * The server's state and its handler: `handle(message)`, a message read by `readMessage`, answers
 * with a response or null (a notification, or a response from the client). `root` is resolved once
 * with realpath. `tools` and `deps` (readers and limits the tools pass on) are for tests, and so
 * are `authorize` and `state`, which the mutation gate uses.
 */
export function createServer({
  root,
  allowMutation = false,
  env = {},
  tools = TOOLS,
  reserved = RESERVED_MUTATIONS,
  deps = {},
  authorize,
  state,
} = {}) {
  const top = realRoot(root);
  const toolEnv = Object.fromEntries(TOOL_ENV.filter((name) => typeof env[name] === "string").map((n) => [n, env[n]]));
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const listed = () => tools.filter((tool) => tool.effect === "read" || allowMutation === true);
  let phase = "new";
  // The protocol version initialize agreed on: it decides whether a batch is taken (2025-03-26
  // only) and how a tool's invalid input is answered (a tool error from 2025-11-25).
  let negotiated = null;
  const inputAsToolError = () => negotiated === "2025-11-25";

  async function call(params) {
    if (typeof params.name !== "string") throw invalidParams("tools/call needs the tool's name");
    if (params.arguments !== undefined && !isObject(params.arguments)) {
      throw invalidParams("arguments must be an object");
    }
    const args = params.arguments ?? {};
    const tool = byName.get(params.name);
    if (tool === undefined) {
      if (reserved.includes(params.name)) {
        const refusal = allowMutation
          ? new GateError("no-mutation-tool", `${params.name} isn't in this version: it exposes no mutation tool`)
          : mutationDisabled(params.name);
        throw invalidParams(refusal.message, { reason: refusal.reason });
      }
      throw invalidParams("unknown tool: tools/list names the tools this server has");
    }
    if (tool.effect !== "read" && allowMutation !== true) {
      const refusal = mutationDisabled(tool.name);
      throw invalidParams(refusal.message, { reason: refusal.reason });
    }
    try {
      return await callTool(tool, args);
    } catch (error) {
      // From 2025-11-25 a tool's invalid input is a tool error the model can read and correct, not
      // a protocol error; earlier versions answer it with invalid params (-32602).
      if (error instanceof RpcError && error.input === true && inputAsToolError()) {
        const listed = (error.data?.problems ?? []).map((problem) => `${problem.pointer} ${problem.message}`.trim());
        const text = listed.length === 0 ? error.message : `${error.message}: ${listed.join("; ")}`;
        return toolResult({ exitCode: EXIT.usage, document: null, error: text });
      }
      throw error;
    }
  }

  /** Validates and runs `tool`; invalid input throws an RpcError marked `input`. */
  async function callTool(tool, args) {
    const problems = validate(args, tool.inputSchema);
    if (problems.length > 0) {
      throw inputError(`the arguments don't match ${tool.name}'s input schema`, { problems: problemsOf(problems) });
    }
    let gated = null;
    if (tool.effect !== "read") {
      try {
        gated = await checkMutation(tool, args, {
          allowMutation,
          root: top,
          env: toolEnv,
          authorize,
          state,
          deps: deps.agent,
        });
      } catch (error) {
        if (error instanceof GateError) throw invalidParams(error.message, { reason: error.reason });
        throw error;
      }
    }
    // A mutation tool gets the paths the gate resolved, and only those.
    const ctx = { ...context(args), ...(gated === null ? {} : { gated: gated.paths }) };
    let answer;
    try {
      answer = await tool.call(args, ctx);
    } catch (error) {
      if (error instanceof RpcError) throw error;
      // As the CLI does with an error a command didn't expect: exit 4, and say what it was.
      answer = { exitCode: EXIT.environment, document: null, error: printable(error?.message ?? String(error)) };
    }
    return toolResult(answer);
  }

  /** What a tool's `call` uses to resolve its path arguments inside the root. */
  function context(args) {
    const resolved = (name, index, options) => {
      const value = index === undefined ? args[name] : args[name][index];
      const where = index === undefined ? name : `${name}/${index}`;
      try {
        return resolveInRoot(top, value, options);
      } catch (error) {
        if (error instanceof PathError) throw inputError(`${where}: ${error.message}`, { argument: where });
        throw error;
      }
    };
    return {
      root: top,
      env: toolEnv,
      deps,
      path: (name, options = {}, index) => resolved(name, index, options).path,
      absolute: (name, index, options = {}) => resolved(name, index, options).absolute,
      plain: (name) => {
        try {
          return plainSegments(args[name]).join("/");
        } catch (error) {
          throw inputError(`${name}: ${error.message}`, { argument: name });
        }
      },
    };
  }

  async function request(method, params) {
    if (method === "ping") return {};
    if (method === "initialize") {
      if (phase !== "new") throw new RpcError(ERROR.invalidRequest, "the server is already initialized");
      const requested = params.protocolVersion;
      if (typeof requested !== "string") throw invalidParams("initialize needs protocolVersion");
      phase = "initialized";
      negotiated = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
      return {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "ci-kit", title: "ci-kit", version: CI_KIT_VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    if (phase === "new")
      throw new RpcError(ERROR.invalidRequest, "the server isn't initialized: send initialize first");
    if (method === "tools/list") {
      if (params.cursor !== undefined) throw invalidParams("tools/list has one page: there is no cursor");
      return { tools: listed().map(describe) };
    }
    if (method === "tools/call") return call(params);
    throw new RpcError(ERROR.methodNotFound, "unknown method");
  }

  return {
    get phase() {
      return phase;
    },
    root: top,
    /** The response to one message from `readMessage`, or null when none is due. */
    async handle(message) {
      if (message.kind === "batch") return batch(message.items);
      return one(message);
    },
  };

  /** A batch: answered item by item, in order, only in a 2025-03-26 session (null when nothing is due). */
  async function batch(items) {
    if (negotiated !== "2025-03-26") {
      return errorOf(null, ERROR.invalidRequest, "batches aren't supported in this session's protocol version");
    }
    const responses = [];
    for (const item of items) {
      const response =
        item.kind === "request" && item.method === "initialize"
          ? errorOf(item.id, ERROR.invalidRequest, "initialize can't be part of a batch")
          : await one(item);
      if (response !== null) responses.push(response);
    }
    return responses.length === 0 ? null : responses;
  }

  /** The response to one message, or null when none is due. */
  async function one(message) {
    {
      if (message.kind === "error") return message.response;
      if (message.kind !== "request") {
        // A notification gets no answer, and neither does a response: the server sends no request.
        if (message.kind === "notification" && message.method === "notifications/initialized" && phase !== "new") {
          phase = "ready";
        }
        return null;
      }
      try {
        return resultOf(message.id, await request(message.method, message.params));
      } catch (error) {
        if (error instanceof RpcError) return errorOf(message.id, error.code, error.message, error.data);
        return errorOf(message.id, ERROR.internal, "the server failed to handle the request");
      }
    }
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Serves `server` over `input` (a readable byte stream) and `write` (one wire line at a time),
 * one message at a time and in order, until `input` ends. A line longer than `maxLine` bytes is
 * answered with an invalid request and skipped.
 */
export function serve({ server, input, write, maxLine = MAX_LINE_BYTES }) {
  let queue = Promise.resolve();
  const enqueue = (task) => {
    queue = queue.then(task).catch(() => {});
  };
  const splitter = lineSplitter({
    max: maxLine,
    onLine: (bytes) =>
      enqueue(async () => {
        const response = await server.handle(readMessage(bytes));
        if (response !== null) write(wireText(response));
      }),
    onOverflow: () =>
      enqueue(() =>
        write(
          wireText(
            errorOf(null, ERROR.invalidRequest, `the message is longer than ${maxLine} bytes`, { limit: maxLine })
          )
        )
      ),
  });
  return new Promise((resolve, reject) => {
    input.on("data", (chunk) => splitter.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    input.on("end", () => {
      splitter.end();
      queue.then(resolve);
    });
    input.on("error", reject);
  });
}

/**
 * `ci-kit mcp`: parses the options, then serves stdin and stdout until stdin closes (exit 0). A
 * usage error exits 2, and a root that isn't a directory 4. While it serves, anything written to
 * `process.stdout` other than a protocol message goes to stderr, so no stray line can break the
 * protocol.
 */
export async function runMcp({
  argv = [],
  root: cwd = process.cwd(),
  env = process.env,
  input = process.stdin,
  output = process.stdout,
  err = STDIO.err,
} = {}) {
  const { options, error } = parseArgs(argv, { values: ["root"] });
  if (error) {
    err(`ci-kit mcp: ${printable(error)}`);
    err(MCP_USAGE);
    return EXIT.usage;
  }
  let server;
  try {
    server = createServer({
      root: options.root === undefined ? cwd : resolvePath(cwd, options.root),
      env,
    });
  } catch (problem) {
    err(`ci-kit mcp: the root can't be served (${printable(problem?.code ?? "error")})`);
    return EXIT.environment;
  }
  const write = output.write.bind(output);
  const guarded = output === process.stdout;
  const original = process.stdout.write;
  if (guarded) process.stdout.write = (chunk, ...rest) => process.stderr.write(chunk, ...rest);
  try {
    await serve({ server, input, write: (line) => write(line) });
  } finally {
    if (guarded) process.stdout.write = original;
  }
  return EXIT.ok;
}
