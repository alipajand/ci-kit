/**
 * Encoders for text that leaves ci-kit. Planning, matching, graphs and evidence keep every value
 * as it is (a path with a line break or an escape sequence is still that path). Each encoder below
 * is for one boundary and applies only where text crosses it:
 *
 * - `plainText`: a line of a log or a terminal. Controls and the Unicode line, paragraph and
 *   bidirectional characters become `?`, and the runner's command markers are broken up: `##[`
 *   anywhere in a line (the runner's legacy syntax matches it there) and `::` at its start.
 * - `escapeData`, `escapeProperty`, `commandData`, `workflowCommand`: a workflow command
 *   (`::error file=…::message`), escaped as the runner unescapes it.
 * - `outputFileText`: `$GITHUB_OUTPUT`. A value with a line break is written as a heredoc with
 *   a random delimiter, so the runner reads back the same value and no line of it starts a key.
 * - `markdownText`: inline Markdown for a job summary. `codeBlock` fences lines instead.
 *   `postedText`: the same for a body GitHub posts, which can't mention anyone.
 * - `jsonText`: JSON, with every character a terminal or the runner could act on written as an
 *   escape. A parser reads the same value.
 *
 * This module imports nothing from ci-kit, so every other module can use it.
 */

import { randomUUID } from "node:crypto";

// The bidirectional controls that reorder what a log viewer or terminal shows (Trojan Source),
// with the Unicode line and paragraph separators.
const UNICODE_CONTROLS = "\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069";

/** Every character a plain line shows as `?`: C0 and C1 controls, DEL, and the Unicode ones. */
const LINE_UNSAFE = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${UNICODE_CONTROLS}]`, "g");

/** The same, less tab and the line breaks: a workflow command escapes those itself. */
const MESSAGE_UNSAFE = new RegExp(
  `[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f${UNICODE_CONTROLS}]`,
  "g"
);

/** What JSON.stringify leaves raw that a terminal or log viewer would act on. */
const JSON_UNSAFE = new RegExp(`[\\u007f-\\u009f${UNICODE_CONTROLS}]`, "g");

/**
 * `value` as one line of plain text for a log or a terminal. Not reversible: it is for reading,
 * and `--json` or an output carries the exact value.
 */
export function plainText(value) {
  return String(value)
    .replace(LINE_UNSAFE, "?")
    .replace(/##\[/g, "#?[")
    .replace(/^(\s*):(?=:)/, "$1?");
}

/**
 * A workflow command's message, escaped as the runner unescapes it: a CR or LF in an error or a
 * path can't start a line of its own, and so can't be read as another workflow command.
 */
export const escapeData = (text) => String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/** A workflow command's property value (`file=`, `title=`), escaped as the runner expects. */
export const escapeProperty = (text) => escapeData(text).replace(/:/g, "%3A").replace(/,/g, "%2C");

/**
 * An error message fit for the log: control characters other than tab and line breaks (an ESC
 * from a config key, say) become `?`, and it is cut at `max` characters. Escape it (`escapeData`)
 * before it goes into a workflow command.
 */
export function errorText(text, max = 500) {
  const clean = String(text).replace(MESSAGE_UNSAFE, "?");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** A workflow command's message from any text: controls become `?`, line breaks stay escaped. */
export const commandData = (text) => escapeData(String(text).replace(MESSAGE_UNSAFE, "?"));

const COMMAND = /^[a-z][a-z-]*$/;
const PROPERTY = /^[a-z][a-z]*$/;

/**
 * `::name key=value,…::message`, every part escaped. `properties` with an undefined or empty value
 * are left out. Throws on a name or key that isn't plain: those come from ci-kit, never from input.
 * (The runner trims the property list, so white space that ends the last value is lost: properties
 * are shown, never read back.)
 */
export function workflowCommand(name, message, properties = {}) {
  if (!COMMAND.test(name)) throw new Error(`not a workflow command name: ${JSON.stringify(name)}`);
  const pairs = Object.entries(properties)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => {
      if (!PROPERTY.test(key)) throw new Error(`not a workflow command property: ${JSON.stringify(key)}`);
      return `${key}=${escapeProperty(String(value).replace(MESSAGE_UNSAFE, "?"))}`;
    });
  return `::${name}${pairs.length > 0 ? ` ${pairs.join(",")}` : ""}::${commandData(message)}`;
}

const OUTPUT_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/**
 * `outputs` as `$GITHUB_OUTPUT` text: `name=value` per line, or for a value with a CR or LF a
 * heredoc (`name<<delimiter`) whose delimiter is random and not in the value. The runner reads the
 * value between the delimiter lines byte for byte. A Windows runner also ends a line at CR LF, so
 * there each line ends with CR LF: a CR that ends the value stays the value's, not the line break's.
 */
export function outputFileText(
  outputs,
  { delimiter = () => `ghadelimiter_${randomUUID()}`, windows = process.platform === "win32" } = {}
) {
  const eol = windows ? "\r\n" : "\n";
  const entries = Object.entries(outputs).map(([name, value]) => {
    if (!OUTPUT_NAME.test(name)) throw new Error(`not an output name: ${JSON.stringify(name)}`);
    const text = String(value);
    if (!/[\r\n]/.test(text)) return `${name}=${text}`;
    let marker = delimiter();
    while (text.includes(marker)) marker = delimiter();
    return `${name}<<${marker}${eol}${text}${eol}${marker}`;
  });
  return entries.length === 0 ? "" : `${entries.join(eol)}${eol}`;
}

const MARKDOWN_SPECIAL = /[\\`*_{}[\]()#+\-.!|~<>&]/g;
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/**
 * `value` as inline Markdown that renders as the same text: plain (`plainText`), with every
 * character Markdown or HTML gives a meaning escaped. A link, an image, a heading or a table cell
 * break can't come from it.
 */
export const markdownText = (value) =>
  plainText(value).replace(MARKDOWN_SPECIAL, (char) => ENTITIES[char] ?? `\\${char}`);

/**
 * `value` as inline Markdown for a body GitHub posts (a pull request, an issue or a comment):
 * `markdownText`, with a zero-width space after each `@`, so the text reads the same and can't
 * mention anyone or a team. Posting it notifies nobody; a code block never mentions either.
 */
export const postedText = (value) => markdownText(value).replace(/@/g, "@​");

/**
 * Lines as a Markdown code block. The fence is one backtick longer than the longest run of
 * backticks in the lines, so no line can close it and have the rest read as Markdown.
 */
export function codeBlock(lines) {
  const runs = lines.flatMap((line) => String(line).match(/`+/g) ?? []);
  const fence = "`".repeat(Math.max(2, ...runs.map((run) => run.length)) + 1);
  return [fence, ...lines, fence];
}

/**
 * `value` as JSON (indented by `indent`), with each `##[` written `##[` and each C1 control,
 * DEL and Unicode line or bidirectional character as its `\u` escape: the same value to a parser,
 * and nothing a terminal or the runner acts on. (JSON.stringify already escapes C0 controls.)
 */
export const jsonText = (value, indent = 2) =>
  JSON.stringify(value, null, indent)
    .replace(JSON_UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replace(/##\[/g, "\\u0023#[");
