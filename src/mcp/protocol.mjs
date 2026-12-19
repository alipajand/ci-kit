/**
 * JSON-RPC 2.0 for the MCP server (R17, #30): one message per line on stdin and stdout, as MCP's
 * stdio transport frames them. A line is read as bytes up to a bound, so a client can't make the
 * server hold an unbounded line; a longer one is answered once and skipped to its end. A batch
 * (a JSON array) is read here, at most MAX_BATCH messages, and taken only in a 2025-03-26 session
 * (server.mjs): MCP since 2025-06-18 has none.
 */

import { printable } from "../cli.mjs";
import { jsonText } from "../encode.mjs";

export const JSONRPC = "2.0";

/**
 * The most messages one batch may hold. The server answers a batch's messages in order and sends
 * the answers as one line, so a batch must be bounded as the queue is (#136 review): 64, the
 * number of messages that may wait before the server stops reading (server.mjs MAX_PENDING).
 */
export const MAX_BATCH = 64;

/** The JSON-RPC error codes the server answers with. */
export const ERROR = Object.freeze({
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
});

/** The longest line (in bytes, without its line feed) the server reads: 1 MiB. */
export const MAX_LINE_BYTES = 1024 * 1024;

const decoder = new TextDecoder("utf-8", { fatal: true });

/** A response with `result`. */
export const resultOf = (id, result) => ({ jsonrpc: JSONRPC, id, result });

/** A response with `error`; `message` is made one plain line, `data` kept when given. */
export const errorOf = (id, code, message, data) => ({
  jsonrpc: JSONRPC,
  id,
  error: { code, message: printable(message), ...(data === undefined ? {} : { data }) },
});

/** A message as one line of JSON, nothing in it a terminal acts on (src/encode.mjs). */
export const wireText = (message) => `${jsonText(message, 0)}\n`;

/** Whether `id` is one a request may carry: a string or an integer (MCP: never null). */
export const isRequestId = (id) => typeof id === "string" || Number.isSafeInteger(id);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * One line, read as a JSON-RPC message: `{ kind: "request", id, method, params }`,
 * `{ kind: "notification", method, params }`, `{ kind: "response" }` (the server sends no request,
 * so one is dropped), `{ kind: "batch", items }` (an array, each item read as a message) or
 * `{ kind: "error", response }`, the error to answer with.
 */
export function readMessage(bytes) {
  let text;
  try {
    text = decoder.decode(bytes);
  } catch {
    return { kind: "error", response: errorOf(null, ERROR.parse, "the message isn't UTF-8") };
  }
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return { kind: "error", response: errorOf(null, ERROR.parse, "the message isn't JSON") };
  }
  if (Array.isArray(message)) {
    // Protocol version 2025-03-26 has batches, and later versions removed them: the server decides
    // whether the session takes one. An empty batch is invalid in JSON-RPC 2.0.
    if (message.length === 0) {
      return { kind: "error", response: errorOf(null, ERROR.invalidRequest, "a batch must not be empty") };
    }
    if (message.length > MAX_BATCH) {
      const why = `a batch holds at most ${MAX_BATCH} messages`;
      return { kind: "error", response: errorOf(null, ERROR.invalidRequest, why) };
    }
    return { kind: "batch", items: message.map(readParsed) };
  }
  return readParsed(message);
}

/** One parsed JSON value, read as a single JSON-RPC message (see readMessage). */
function readParsed(message) {
  if (!isObject(message)) {
    return { kind: "error", response: errorOf(null, ERROR.invalidRequest, "a message must be a JSON object") };
  }
  const hasId = Object.hasOwn(message, "id");
  const id = hasId && isRequestId(message.id) ? message.id : null;
  if (message.jsonrpc !== JSONRPC) {
    return { kind: "error", response: errorOf(id, ERROR.invalidRequest, 'jsonrpc must be "2.0"') };
  }
  if (!Object.hasOwn(message, "method")) {
    if (hasId && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) return { kind: "response" };
    return { kind: "error", response: errorOf(id, ERROR.invalidRequest, "a request needs a method") };
  }
  if (typeof message.method !== "string" || message.method === "") {
    return { kind: "error", response: errorOf(id, ERROR.invalidRequest, "method must be a non-empty string") };
  }
  if (hasId && !isRequestId(message.id)) {
    return { kind: "error", response: errorOf(null, ERROR.invalidRequest, "id must be a string or an integer") };
  }
  if (Object.hasOwn(message, "params") && !isObject(message.params)) {
    return { kind: "error", response: errorOf(id, ERROR.invalidRequest, "params must be an object") };
  }
  const params = message.params ?? {};
  return hasId
    ? { kind: "request", id: message.id, method: message.method, params }
    : { kind: "notification", method: message.method, params };
}

/**
 * A line splitter over byte chunks. `onLine(bytes)` gets each line without its line feed (and a
 * carriage return before it); `onOverflow()` runs once for a line longer than `max` bytes, whose
 * bytes are then dropped up to its line feed. At most `max` bytes are held.
 */
export function lineSplitter({ onLine, onOverflow, max = MAX_LINE_BYTES }) {
  let held = [];
  let size = 0;
  let skipping = false;
  const emit = (bytes) => {
    const line = bytes.length > 0 && bytes[bytes.length - 1] === 0x0d ? bytes.subarray(0, -1) : bytes;
    // An empty line is no message; skip it, as a reader of newline-delimited JSON does.
    if (line.length > 0) onLine(line);
  };
  return {
    push(chunk) {
      let start = 0;
      for (;;) {
        const end = chunk.indexOf(0x0a, start);
        const part = chunk.subarray(start, end === -1 ? chunk.length : end);
        if (!skipping) {
          if (size + part.length > max) {
            held = [];
            size = 0;
            skipping = true;
            onOverflow();
          } else if (part.length > 0) {
            held.push(Buffer.from(part));
            size += part.length;
          }
        }
        if (end === -1) return;
        if (!skipping) emit(Buffer.concat(held, size));
        held = [];
        size = 0;
        skipping = false;
        start = end + 1;
      }
    },
    /** The end of input: a last line without a line feed is still read. */
    end() {
      if (!skipping && size > 0) emit(Buffer.concat(held, size));
      held = [];
      size = 0;
      skipping = false;
    },
  };
}
