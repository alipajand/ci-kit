// How the GitHub Actions runner reads what a step writes, ported from actions/runner (main,
// 2026-11-29) so tests can check ci-kit's output the way the runner will:
// - stdout: src/Runner.Worker/ActionCommandManager.cs and src/Runner.Common/ActionCommand.cs.
//   A line is a command when, trimmed, it starts `::name` (TryParseV2), or when `##[name` appears
//   anywhere in it (the legacy TryParse). Command names are matched without regard to case.
// - $GITHUB_OUTPUT: src/Runner.Worker/FileCommandManager.cs, EnvFileKeyValuePairs.

/** The commands the runner registers (ActionCommandManager's extensions). */
export const RUNNER_COMMANDS = [
  "add-mask",
  "add-matcher",
  "add-path",
  "debug",
  "echo",
  "endgroup",
  "error",
  "group",
  "internal-set-repo-path",
  "notice",
  "remove-matcher",
  "save-state",
  "set-env",
  "set-output",
  "stop-commands",
  "warning",
];

/** stdout as the runner reads it: a line ends at LF, CR LF or a lone CR (.NET ReadLine). */
export const runnerLines = (text) => String(text).split(/\r\n|\r|\n/);

const unescape = (text, mappings) =>
  mappings.reduce((value, [token, replacement]) => value.replaceAll(replacement, token), text);
const DATA = [
  ["\r", "%0D"],
  ["\n", "%0A"],
  ["%", "%25"],
];
const PROPERTY = [...DATA.slice(0, 2), [":", "%3A"], [",", "%2C"], ["%", "%25"]];
const LEGACY = [
  [";", "%3B"],
  ["\r", "%0D"],
  ["\n", "%0A"],
  ["]", "%5D"],
  ["%", "%25"],
];

/**
 * The workflow command `line` is to the runner, or null: `{ syntax, name, properties, data }`.
 * `.NET TrimStart` trims Unicode white space, as `\s` does here.
 */
export function parseRunnerCommand(line, commands = RUNNER_COMMANDS) {
  const known = (name) => commands.some((command) => command.toLowerCase() === name.toLowerCase());
  const trimmed = line.replace(/^\s+/, "");
  if (trimmed.startsWith("::")) {
    const end = trimmed.indexOf("::", 2);
    if (end >= 0) {
      const info = trimmed.slice(2, end);
      const space = info.indexOf(" ");
      const name = space < 0 ? info : info.slice(0, space);
      if (known(name)) {
        const properties = {};
        if (space > 0) {
          for (const pair of info
            .slice(space + 1)
            .trim()
            .split(",")
            .filter(Boolean)) {
            const at = pair.indexOf("=");
            if (at > 0 && at < pair.length - 1) properties[pair.slice(0, at)] = unescape(pair.slice(at + 1), PROPERTY);
          }
        }
        return { syntax: "v2", name, properties, data: unescape(trimmed.slice(end + 2), DATA) };
      }
    }
  }
  const prefix = line.indexOf("##[");
  if (prefix < 0) return null;
  const bracket = line.indexOf("]", prefix);
  if (bracket < 0) return null;
  const info = line.slice(prefix + 3, bracket);
  const space = info.indexOf(" ");
  const name = space < 0 ? info : info.slice(0, space);
  if (!known(name)) return null;
  const properties = {};
  if (space > 0) {
    for (const pair of info
      .slice(space + 1)
      .split(";")
      .filter(Boolean)) {
      const at = pair.indexOf("=");
      if (at > 0 && at < pair.length - 1) properties[pair.slice(0, at)] = unescape(pair.slice(at + 1), LEGACY);
    }
  }
  return { syntax: "legacy", name, properties, data: unescape(line.slice(bracket + 1), LEGACY) };
}

/** Every workflow command in `stdout`, as the runner would run them. */
export const runnerCommands = (stdout) =>
  runnerLines(stdout)
    .map((line) => parseRunnerCommand(line))
    .filter(Boolean);

/**
 * `$GITHUB_OUTPUT` text as the runner reads it: `[name, value]` pairs in order (a later one for
 * the same name wins). Throws where the runner fails the step. `windows`: a Windows runner also
 * ends a line at CR LF.
 */
export function parseOutputFile(text, { windows = false } = {}) {
  let index = 0;
  const readLine = () => {
    if (index >= text.length) return { line: null, newline: null };
    const start = index;
    const lf = text.indexOf("\n", index);
    if (lf < 0) {
      index = text.length;
      return { line: text.slice(start), newline: null };
    }
    const crlf = windows ? text.indexOf("\r\n", index) : -1;
    if (crlf >= 0 && crlf < lf) {
      index = crlf + 2;
      return { line: text.slice(start, crlf), newline: "\r\n" };
    }
    index = lf + 1;
    return { line: text.slice(start, lf), newline: "\n" };
  };
  const pairs = [];
  for (let { line } = readLine(); line !== null; { line } = readLine()) {
    if (line === "") continue;
    const equals = line.indexOf("=");
    const heredoc = line.indexOf("<<");
    if (equals >= 0 && (heredoc < 0 || equals < heredoc)) {
      pairs.push([line.slice(0, equals), line.slice(equals + 1)]);
    } else if (heredoc >= 0) {
      const name = line.slice(0, heredoc);
      const delimiter = line.slice(heredoc + 2);
      if (name === "" || delimiter === "") throw new Error(`invalid format '${line}'`);
      const start = index;
      let end = index;
      let next = readLine();
      while (next.line !== delimiter) {
        if (next.line === null) throw new Error(`matching delimiter not found '${delimiter}'`);
        if (next.newline === null) throw new Error("EOF marker missing new line");
        end = index - next.newline.length;
        next = readLine();
      }
      pairs.push([name, end > start ? text.slice(start, end) : ""]);
    } else {
      throw new Error(`invalid format '${line}'`);
    }
  }
  return pairs;
}

/** `parseOutputFile` as an object: the value the runner keeps for each name. */
export const outputsOf = (text, options) => Object.fromEntries(parseOutputFile(text, options));
