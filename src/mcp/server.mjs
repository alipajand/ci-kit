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

import { realpathSync, statSync } from "node:fs";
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

/**
 * A tool's answer as a `tools/call` result: `{ exitCode, document, error? }` as structured content,
 * and the same object as text, so a client that reads only the text (2024-11-05) keeps the exit
 * code too (#136 review).
 */
function toolResult({ exitCode, document, error }) {
  const structured = { exitCode, document, ...(document === null ? { error } : {}) };
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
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
  // The directory itself, by device and inode (NTFS's file id on Windows): a root renamed away and
  // another directory made at its path resolves to the same path but isn't the same directory.
  const identity = (path) => {
    const stat = statSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  };
  const started = identity(top);
  const sameRoot = () => {
    try {
      return realpathSync.native(top) === top && identity(top) === started;
    } catch {
      return false;
    }
  };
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
    // Each command opens the root by its path again, so a directory above it swapped for a link
    // since start would move every read: the root must still resolve to where it did (v1.9.0 audit).
    if (!sameRoot()) {
      const error = "the root no longer resolves to the directory the server started in: restart the server";
      return toolResult({ exitCode: EXIT.environment, document: null, error });
    }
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
      // A command takes an argument that starts with "-" as an option, so such a name gets "./",
      // which every command reads as the same repository-relative path (#136 review).
      path: (name, options = {}, index) => optionSafe(resolved(name, index, options).path),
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

/** A repository-relative path a command can't take for an option: "./" before a leading "-". */
const optionSafe = (path) => (path.startsWith("-") ? `./${path}` : path);

/** How much may wait to be handled before the server stops reading stdin: requests and bytes. */
export const MAX_PENDING = Object.freeze({ messages: 64, bytes: 4 * MAX_LINE_BYTES });

/**
 * Serves `server` over `input` (a readable byte stream) and `write` (one wire line at a time),
 * one message at a time and in order, until `input` ends. A line longer than `maxLine` bytes is
 * answered with an invalid request and skipped.
 *
 * Both sides are bounded (#136 review). `write` may return a promise, settled once the line is
 * written out (stdout drained): the next message waits for it. And while more than `pending`
 * messages or bytes wait to be handled, `input` is paused, then resumed once they drop below half;
 * the order of the answers doesn't change.
 */
export function serve({ server, input, write, maxLine = MAX_LINE_BYTES, pending: most = MAX_PENDING }) {
  let queue = Promise.resolve();
  let waiting = { messages: 0, bytes: 0 };
  let paused = false;
  const over = () => waiting.messages > most.messages || waiting.bytes > most.bytes;
  const under = () => waiting.messages <= most.messages / 2 && waiting.bytes <= most.bytes / 2;
  const enqueue = (size, task) => {
    waiting = { messages: waiting.messages + 1, bytes: waiting.bytes + size };
    if (!paused && over()) {
      paused = true;
      input.pause();
    }
    queue = queue
      .then(task)
      .catch(() => {})
      .then(() => {
        waiting = { messages: waiting.messages - 1, bytes: waiting.bytes - size };
        if (paused && under()) {
          paused = false;
          input.resume();
        }
      });
  };
  const splitter = lineSplitter({
    max: maxLine,
    onLine: (bytes) =>
      enqueue(bytes.length, async () => {
        const response = await server.handle(readMessage(bytes));
        if (response !== null) await write(wireText(response));
      }),
    onOverflow: () =>
      enqueue(0, () =>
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

/** Whether `output` can take no more writes: destroyed, closed, or ended. */
const gone = (output) => output.destroyed === true || output.closed === true || output.writableEnded === true;

/**
 * Settles once `output` has drained what it buffered, or can't take more: closed or failed, so a
 * client that went away can't hold the queue. A stream that is already closed, destroyed or ended
 * settles it at once: none of those events would come again (#136 review).
 */
export function drained(output) {
  return new Promise((resolve) => {
    if (gone(output)) {
      resolve();
      return;
    }
    const done = () => {
      output.off("drain", done);
      output.off("error", done);
      output.off("close", done);
      resolve();
    };
    output.on("drain", done);
    output.on("error", done);
    output.on("close", done);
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
  // An error on stdout can come after a write that returned true (EPIPE once the client has
  // gone): it is handled, and every later answer is dropped (#136 review). The listener stays
  // once serving ends: the last answer can still be in flight then, and its error would
  // otherwise end the process.
  let failed = false;
  const onError = () => {
    failed = true;
  };
  output.on("error", onError);
  try {
    // Once stdout is gone, answers are dropped: nothing can read them, and the queue must not wait.
    await serve({
      server,
      input,
      write: (line) => (failed || gone(output) || write(line) ? undefined : drained(output)),
    });
  } finally {
    if (guarded) process.stdout.write = original;
  }
  return EXIT.ok;
}
