/**
 * The `terraform` adapter: Terraform and OpenTofu modules and their local module sources.
 *
 * A component is a module: a directory with `.tf` or `.tofu` files. Components are the root
 * module (when the repository root holds one), the directories the config's `include` patterns
 * name, and every module a local `module "x" { source = "./..." }` reaches, transitively. A
 * module's name is its directory (`.` at the root), since a module has no name of its own.
 *
 * A module depends on:
 * - each module a local `source` (`./x`, `../x`) points at;
 * - the module whose directory holds a path it reads outside its own: a string that starts with
 *   `${path.module}`, read from its directory, or with `${path.root}`, `./` or `../`, read from
 *   its directory and from every module that calls it (any of them may be the root module), as is
 *   a file function's (`file`, `templatefile`, `fileset` and the like) plain relative argument; a
 *   `${path.cwd}` path is also read from the repository root, where Terraform may start before a
 *   `-chdir`. A path that reaches modules nested below it, or a nested module's directory itself,
 *   depends on each of them.
 * A file directly at the repository root that a module reads is its input: no module owns it. The
 * root module's own files are its inputs too.
 * A registry, git, HTTP or other remote `source` is outside the repository: no edge, and no claim.
 *
 * The files are read with an HCL tokenizer and never evaluated. Unknown, which plans `full`:
 * HCL it can't read (an unclosed string, heredoc, comment or bracket), a `module` block whose
 * `source` isn't one string literal or that has none, a local source that leaves the repository,
 * uses `\`, is an absolute path or points at a directory with no `.tf` or `.tofu` file, a JSON
 * configuration file (`.tf.json`, `.tofu.json`), a module file that is a symbolic link or can't be
 * read, a directory the reader can't list, a path read through a symbolic link, a file function
 * whose path isn't a string ci-kit can read (`file(var.x)`, or a literal that is only part of its
 * argument), a path with a template sequence after its literal start (`${path.module}/${var.file}`
 * may climb anywhere), a `fileset` pattern that isn't a string literal or is absolute or has a
 * `..` segment, `path.root` or `path.cwd` outside a string, and a path read outside every module
 * (whose files no module owns): the plan then runs everything when that directory changes.
 */

import {
  ADAPTER_VERSION,
  dedupeEdges,
  dedupeInputs,
  expandSources,
  guarded,
  isPlainDir,
  joinPath,
  linkOnPath,
  operand,
  resolveRel,
  shellQuote,
} from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const IDENT = /[A-Za-z_][A-Za-z0-9_-]*/y;
const NUMBER = /[0-9][0-9]*(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const MODULE_FILE = /\.(?:tf|tofu)$/;
const JSON_FILE = /\.(?:tf|tofu)\.json$/;
const FILE_FUNCTIONS = new Set([
  "file",
  "fileexists",
  "fileset",
  "filebase64",
  "filebase64sha256",
  "filebase64sha512",
  "filemd5",
  "filesha1",
  "filesha256",
  "filesha512",
  "templatefile",
]);
const CLOSE = { "{": "}", "[": "]", "(": ")" };
/** A template sequence that is only `path.module`, `path.root` or `path.cwd`. */
const ANCHOR = /^~?\s*path\s*\.\s*(?:module|root|cwd)\s*~?$/;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const dirOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const within = (dir, path) => dir === "" || path === dir || path.startsWith(`${dir}/`);
const nameOf = (dir) => (dir === "" ? "." : dir);

class HclError extends Error {}

/**
 * HCL native syntax as tokens: `{ tokens, strings }`, or `{ error }`. A token is `{ type, value,
 * line }` (`ident`, `number`, `punct`, `nl`, `string` or `heredoc`). A string is `{ type:
 * "string", parts, literal }`: its parts are text (`{ text }`) and template sequences (`{ expr }`,
 * the sequence's source); `literal` says it has no sequence. `strings` is every string and
 * heredoc, those inside template sequences too, each with `{ token, before }` (the two tokens
 * before it in its own stream, to tell a function's argument). `streams` is every token list, the
 * file's and each template sequence's, with `anchor` for a sequence that is only `path.module`,
 * `path.root` or `path.cwd`.
 */
export function tokenizeHcl(text) {
  const strings = [];
  const streams = [];
  let line = 1;
  const fail = (why) => {
    throw new HclError(`line ${line}: ${why}`);
  };

  // A template sequence's expression, from just after `${` or `%{` to its closing `}`.
  const sequence = (from) => {
    const inner = scan(from, true);
    const expr = text.slice(from, inner.end - 1);
    streams.push({ tokens: inner.tokens, anchor: ANCHOR.test(expr) });
    return { expr, end: inner.end };
  };

  // A quoted string (from just after its `"`) or a heredoc body: its parts and where it ends.
  const template = (from, heredoc) => {
    const parts = [];
    let buffer = "";
    let i = from;
    while (i < text.length) {
      const char = text[i];
      if (!heredoc && char === '"') {
        return { parts: buffer ? [...parts, { text: buffer }] : parts, end: i + 1 };
      }
      if (!heredoc && char === "\n") {
        fail("a string that isn't closed on its line");
      }
      if (heredoc && char === "\n") {
        line++;
      }
      if (!heredoc && char === "\\") {
        const next = text[i + 1];
        const simple = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };
        if (next in simple) {
          buffer += simple[next];
          i += 2;
          continue;
        }
        const size = next === "u" ? 4 : next === "U" ? 8 : 0;
        const hex = text.slice(i + 2, i + 2 + size);
        if (size === 0 || !new RegExp(`^[0-9A-Fa-f]{${size}}$`).test(hex)) {
          fail("a string escape ci-kit doesn't read");
        }
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          fail("a string escape that isn't a character");
        }
        buffer += String.fromCodePoint(code);
        i += 2 + size;
        continue;
      }
      if ((char === "$" || char === "%") && text[i + 1] === char && text[i + 2] === "{") {
        buffer += `${char}{`;
        i += 3;
        continue;
      }
      if ((char === "$" || char === "%") && text[i + 1] === "{") {
        if (buffer) {
          parts.push({ text: buffer });
          buffer = "";
        }
        const seq = sequence(i + 2);
        parts.push({ expr: seq.expr });
        i = seq.end;
        continue;
      }
      buffer += char;
      i++;
    }
    if (heredoc) {
      return { parts: buffer ? [...parts, { text: buffer }] : parts, end: i };
    }
    fail("a string that isn't closed");
  };

  // Tokens from `from`; with `inSequence`, up to the `}` that closes a template sequence.
  const scan = (from, inSequence) => {
    const tokens = [];
    const stack = [];
    let i = from;
    const push = (token) => {
      tokens.push({ ...token, line });
      return tokens[tokens.length - 1];
    };
    while (i < text.length) {
      const char = text[i];
      if (char === "\n") {
        push({ type: "nl" });
        line++;
        i++;
      } else if (char === " " || char === "\t" || char === "\r") {
        i++;
      } else if (char === "#" || (char === "/" && text[i + 1] === "/")) {
        while (i < text.length && text[i] !== "\n") {
          i++;
        }
      } else if (char === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end === -1) {
          fail("a comment that isn't closed");
        }
        line += text.slice(i, end).split("\n").length - 1;
        i = end + 2;
      } else if (char === '"') {
        const got = template(i + 1, false);
        const token = push({ type: "string", parts: got.parts, literal: got.parts.every((part) => "text" in part) });
        strings.push({ token, before: tokens.slice(-3, -1) });
        i = got.end;
      } else if (
        char === "<" &&
        text[i + 1] === "<" &&
        /^<<-?[A-Za-z_][A-Za-z0-9_-]*\r?\n/.test(text.slice(i, i + 300))
      ) {
        const marker = text.slice(i).match(/^<<-?([A-Za-z_][A-Za-z0-9_-]*)\r?\n/);
        const bodyStart = i + marker[0].length;
        const rest = text.slice(bodyStart);
        const found = new RegExp(`^[ \\t]*${marker[1]}[ \\t]*\\r?$`, "m").exec(rest);
        if (!found) {
          fail(`a heredoc (<<${marker[1]}) that isn't closed`);
        }
        line++;
        const body = rest.slice(0, found.index);
        const parts = heredocParts(body);
        const token = push({ type: "heredoc", parts, literal: parts.every((part) => "text" in part) });
        strings.push({ token, before: tokens.slice(-3, -1) });
        i = bodyStart + found.index + found[0].length;
      } else if (/[A-Za-z_]/.test(char)) {
        IDENT.lastIndex = i;
        const value = IDENT.exec(text)[0];
        push({ type: "ident", value });
        i += value.length;
      } else if (/[0-9]/.test(char)) {
        NUMBER.lastIndex = i;
        const value = NUMBER.exec(text)[0];
        push({ type: "number", value });
        i += value.length;
      } else if (char in CLOSE) {
        stack.push(CLOSE[char]);
        push({ type: "punct", value: char });
        i++;
      } else if (char === "}" || char === "]" || char === ")") {
        if (stack.length === 0 && inSequence && char === "}") {
          return { tokens, end: i + 1 };
        }
        if (stack.pop() !== char) {
          fail(`a ${char} that closes nothing`);
        }
        push({ type: "punct", value: char });
        i++;
      } else {
        push({ type: "punct", value: char });
        i++;
      }
    }
    if (inSequence) {
      fail("a template sequence that isn't closed");
    }
    if (stack.length > 0) {
      fail(`a bracket that isn't closed (${stack[stack.length - 1]} expected)`);
    }
    return { tokens, end: i };
  };

  // A heredoc body's parts. Its template sequences are tokenized in place (for their strings),
  // with backslashes left as they are, as HCL reads a heredoc.
  const heredocParts = (body) => {
    const parts = [];
    let buffer = "";
    for (let i = 0; i < body.length;) {
      const char = body[i];
      if ((char === "$" || char === "%") && body[i + 1] === char && body[i + 2] === "{") {
        buffer += `${char}{`;
        i += 3;
      } else if ((char === "$" || char === "%") && body[i + 1] === "{") {
        if (buffer) {
          parts.push({ text: buffer });
          buffer = "";
        }
        const saved = text;
        text = body;
        try {
          const seq = sequence(i + 2);
          parts.push({ expr: seq.expr });
          i = seq.end;
        } finally {
          text = saved;
        }
      } else {
        if (char === "\n") {
          line++;
        }
        buffer += char;
        i++;
      }
    }
    return buffer ? [...parts, { text: buffer }] : parts;
  };

  try {
    const { tokens } = scan(0, false);
    streams.push({ tokens, anchor: false });
    return { tokens, strings, streams };
  } catch (error) {
    if (error instanceof HclError) {
      return { error: error.message };
    }
    throw error;
  }
}

/**
 * The `module` blocks of a file's tokens: `{ modules: [{ name, source }], sourceTokens }` (the
 * source strings, which are module calls rather than paths read), or `{ unknown }` when a block's
 * `source` isn't one string literal or is missing.
 */
function moduleBlocks(tokens) {
  const modules = [];
  const sourceTokens = new Set();
  let depth = 0;
  let current = null;
  let lineStart = true;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "nl") {
      lineStart = true;
      continue;
    }
    if (depth === 0 && lineStart && token.type === "ident" && token.value === "module") {
      const label = tokens[i + 1];
      const open = tokens[i + 2];
      const labelled = label?.type === "string" || label?.type === "ident";
      if (labelled && open?.type === "punct" && open.value === "{") {
        if (label.type === "string" && !label.literal) {
          return { unknown: `line ${token.line}: a module block whose name isn't a string literal` };
        }
        const name = label.type === "ident" ? label.value : label.parts.map((part) => part.text).join("");
        current = { name, source: undefined, line: token.line };
        depth = 1;
        i += 2;
        // An attribute may follow the brace on its line: `module "x" { source = "./x" }`.
        lineStart = true;
        continue;
      }
      if (labelled) {
        return { unknown: `line ${token.line}: a module block ci-kit can't read` };
      }
    }
    if (current && depth === 1 && lineStart && token.type === "ident" && token.value === "source") {
      const eq = tokens[i + 1];
      if (eq?.type === "punct" && eq.value === "=") {
        const value = tokens[i + 2];
        const after = tokens[i + 3];
        const ends = after === undefined || after.type === "nl" || (after.type === "punct" && after.value === "}");
        if (value?.type !== "string" || !value.literal || !ends) {
          return { unknown: `line ${token.line}: module "${current.name}" has a source that isn't a string literal` };
        }
        if (current.source !== undefined) {
          return { unknown: `line ${token.line}: module "${current.name}" has two sources` };
        }
        current.source = value.parts.map((part) => part.text).join("");
        sourceTokens.add(value);
        i += 2;
        lineStart = false;
        continue;
      }
    }
    lineStart = false;
    if (token.type === "punct" && (token.value === "{" || token.value === "[" || token.value === "(")) {
      if (depth > 0 || token.value === "{") {
        depth++;
      }
    } else if (token.type === "punct" && (token.value === "}" || token.value === "]" || token.value === ")")) {
      if (depth > 0) {
        depth--;
      }
      if (depth === 0 && current) {
        if (current.source === undefined) {
          return { unknown: `line ${current.line}: module "${current.name}" has no source` };
        }
        modules.push(current);
        current = null;
      }
    }
  }
  return { modules, sourceTokens };
}

/** A module source: `{ local: dir }` (resolved from `dir`), `{ remote: true }` or `{ unknown }`. */
function sourceOf(dir, source) {
  if (!(source === "." || source === ".." || source.startsWith("./") || source.startsWith("../"))) {
    if (source.startsWith(".\\") || source.startsWith("..\\")) {
      return { unknown: `the module source ${JSON.stringify(source)} uses \\` };
    }
    // A local path Terraform reads as it is, which may be this checkout or anywhere.
    return /^(?:[/\\]|[A-Za-z]:)/.test(source)
      ? { unknown: `the module source ${JSON.stringify(source)} is an absolute path` }
      : { remote: true };
  }
  if (source.includes("\\")) {
    return { unknown: `the module source ${JSON.stringify(source)} uses \\` };
  }
  const target = resolveRel(dir, source);
  if (target === null) {
    return { unknown: `the module source ${JSON.stringify(source)} is outside the repository` };
  }
  return isPlainDir(target)
    ? { local: target }
    : { unknown: `the module source ${JSON.stringify(source)} isn't a directory ci-kit reads` };
}

/**
 * The module in `dir`: `{ absent }`, `{ unknown, manifest }`, or `{ manifest, files, tools,
 * sources: [{ dir, manifest }], strings: [{ manifest, token, before }], bare, calls }`: `bare` are
 * `path.root` and `path.cwd` outside strings and file functions, `calls` the file functions
 * whose path isn't a string (`from` is `module`, `root` or `cwd` for `fn(path.x, ...)`, else null),
 * and `unbounded` the `fileset` patterns that may leave their base (`{ manifest, line, reason }`).
 */
function readModule(reader, dir) {
  const files = reader.listFiles(dir);
  const links = reader.listLinks(dir);
  const config = files.filter((name) => MODULE_FILE.test(name));
  const manifestOf = (name) => joinPath(dir, name);
  const json = files.find((name) => JSON_FILE.test(name));
  const link = links.find((name) => MODULE_FILE.test(name) || JSON_FILE.test(name));
  if (config.length === 0 && json === undefined && link === undefined) {
    return { absent: true };
  }
  if (link !== undefined) {
    return { unknown: "a module file that is a symbolic link", manifest: manifestOf(link) };
  }
  if (json !== undefined) {
    return { unknown: "a JSON configuration file, which ci-kit doesn't read", manifest: manifestOf(json) };
  }
  const preferred =
    config.find((name) => name === "main.tf") ?? config.find((name) => name === "main.tofu") ?? config[0];
  const sources = [];
  const strings = [];
  const bare = [];
  const calls = [];
  const unbounded = [];
  for (const name of config) {
    const manifest = manifestOf(name);
    const got = tryRead(reader, manifest);
    if (got.absent || got.error) {
      return { unknown: got.error ?? "a module file that is gone when it's read", manifest };
    }
    const parsed = tokenizeHcl(got.text);
    if (parsed.error) {
      return { unknown: `not HCL ci-kit can read (${parsed.error})`, manifest };
    }
    const blocks = moduleBlocks(parsed.tokens);
    if (blocks.unknown) {
      return { unknown: blocks.unknown, manifest };
    }
    for (const block of blocks.modules) {
      const source = sourceOf(dir, block.source);
      if (source.unknown) {
        return { unknown: `module "${block.name}": ${source.unknown}`, manifest };
      }
      if (source.local !== undefined) {
        sources.push({ dir: source.local, manifest });
      }
    }
    strings.push(
      ...parsed.strings.filter((item) => !blocks.sourceTokens.has(item.token)).map((item) => ({ manifest, ...item }))
    );
    for (const stream of parsed.streams) {
      const tokens = stream.tokens;
      const used = new Set();
      const isPath = (at) =>
        tokens[at]?.type === "ident" &&
        tokens[at].value === "path" &&
        tokens[at + 1]?.value === "." &&
        ["module", "root", "cwd"].includes(tokens[at + 2]?.value);
      for (let i = 0; i + 1 < tokens.length; i++) {
        if (tokens[i].type !== "ident" || !FILE_FUNCTIONS.has(tokens[i].value) || tokens[i + 1].value !== "(") {
          continue;
        }
        const arg = tokens[i + 2];
        const ends = (token) => token?.value === ")" || token?.value === ",";
        if (tokens[i].value === "fileset") {
          // fileset(base, pattern) joins the two: a pattern can climb out of its base.
          const comma = arg?.type === "string" ? i + 3 : isPath(i + 2) ? i + 5 : -1;
          const why =
            comma === -1 || tokens[comma]?.value !== "," ? null : patternProblem(tokens[comma + 1], tokens[comma + 2]);
          if (why !== null) {
            unbounded.push({ manifest, line: tokens[i].line, reason: why });
          }
        }
        if (arg?.type === "string" && ends(tokens[i + 3])) {
          continue;
        }
        if (isPath(i + 2) && ends(tokens[i + 5])) {
          used.add(i + 2);
          calls.push({ manifest, line: arg.line, fn: tokens[i].value, from: tokens[i + 4].value });
        } else {
          calls.push({ manifest, line: tokens[i].line, fn: tokens[i].value, from: null });
        }
      }
      if (stream.anchor) {
        continue;
      }
      for (let i = 0; i < tokens.length; i++) {
        if (!used.has(i) && isPath(i) && tokens[i + 2].value !== "module") {
          bare.push({ manifest, line: tokens[i].line, which: tokens[i + 2].value });
        }
      }
    }
  }
  return {
    manifest: manifestOf(preferred),
    tools: config.some((name) => name.endsWith(".tofu")) ? ["tofu"] : ["terraform"],
    config,
    sources,
    strings,
    bare,
    calls,
    unbounded,
  };
}

/**
 * Why a `fileset` pattern may match outside its base, or null: one that isn't a string literal, or
 * that is absolute or has a `..` segment.
 */
function patternProblem(token, next) {
  // The literal must be the whole argument: `"x" == var.y ? "../a" : "b"` starts with one.
  if (token?.type !== "string" || !token.literal || (next?.value !== ")" && next?.value !== ",")) {
    return "a fileset pattern that isn't a string literal";
  }
  const text = token.parts.map((part) => part.text).join("");
  return /^[/\\]|^[A-Za-z]:/.test(text) || text.split(/[/\\]/).includes("..")
    ? `a fileset pattern that leaves its base (${JSON.stringify(text)})`
    : null;
}

function detect(reader) {
  const files = reader.listFiles("").filter((name) => MODULE_FILE.test(name));
  const lock = !tryRead(reader, ".terraform.lock.hcl").absent;
  if (files.length === 0) {
    return { detected: false, tools: [], evidence: [] };
  }
  const tools = [
    ...(files.some((name) => name.endsWith(".tf")) ? ["terraform"] : []),
    ...(files.some((name) => name.endsWith(".tofu")) ? ["tofu"] : []),
  ];
  return { detected: true, tools, evidence: [...files, ...(lock ? [".terraform.lock.hcl"] : [])] };
}

function components(reader, { include = [] } = {}) {
  const unknown = [];
  const found = [];
  const queue = [];
  const queued = new Map();
  const enqueue = (dir, required) => {
    const entry = queued.get(dir);
    if (entry) {
      entry.required ||= required;
    } else {
      queued.set(dir, { dir, required, absent: false });
      queue.push(queued.get(dir));
    }
  };
  enqueue("", false);
  const members = expandSources(reader, [["the config's include", include]]);
  unknown.push(...members.unknown);
  members.literal.forEach((dir) => enqueue(dir, true));
  members.globbed.forEach((dir) => enqueue(dir, false));
  for (let at = 0; at < queue.length; at++) {
    const entry = queue[at];
    const { dir } = entry;
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest: joinPath(dir, "main.tf"), reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    let got;
    try {
      const link = linkOnPath(reader, dir);
      got =
        link === null
          ? readModule(reader, dir)
          : { unknown: `${link} is a symbolic link, which ci-kit doesn't follow`, manifest: joinPath(dir, "main.tf") };
    } catch (error) {
      got = { unknown: `unreadable: ${error.message}`, manifest: joinPath(dir, "main.tf") };
    }
    if (got.absent) {
      entry.absent = true;
      continue;
    }
    if (got.unknown) {
      unknown.push({ dir, manifest: got.manifest, reason: got.unknown });
      continue;
    }
    found.push({ name: nameOf(dir), dir, manifest: got.manifest });
    got.sources.forEach((source) => enqueue(source.dir, true));
  }
  for (const { dir, required, absent } of queue) {
    if (required && absent) {
      unknown.push({
        dir,
        manifest: joinPath(dir, "main.tf"),
        reason: "no .tf or .tofu file where a module source or the config's include points",
      });
    }
  }
  return { components: found.sort((a, b) => compare(a.dir, b.dir)), unknown };
}

/**
 * Where a string reads a path from, when it is one: `{ bases: "module" | "root" | "cwd", rel,
 * open }`, with `rel` its literal start (from `./` or `../`) and `open` whether a template
 * sequence follows it; `{ dynamic }` for a file function's argument ci-kit can't read; or null. A
 * relative path is read from the directory Terraform runs in (`root`, after any `-chdir`).
 */
function pathOf({ token, before }) {
  const parts = token.parts;
  const first = parts[0];
  const argument =
    before.length === 2 &&
    before[0].type === "ident" &&
    FILE_FUNCTIONS.has(before[0].value) &&
    before[1].type === "punct" &&
    before[1].value === "(";
  const literalStart = (from, prefix) => {
    let rel = prefix;
    let at = from;
    while (at < parts.length && "text" in parts[at]) {
      rel += parts[at].text;
      at++;
    }
    return { rel, open: at < parts.length };
  };
  if (first && "expr" in first) {
    const expr = first.expr.replace(/^~/, "").replace(/~$/, "").trim();
    const anchor = /^path\s*\.\s*(module|root|cwd)$/.exec(expr);
    if (anchor && parts[1] && "text" in parts[1] && /^[/\\]/.test(parts[1].text)) {
      return { bases: anchor[1], ...literalStart(1, ".") };
    }
    if (anchor && parts.length === 1) {
      return { bases: anchor[1], rel: ".", open: false };
    }
    return argument && token.type === "string" ? { dynamic: true } : null;
  }
  if (token.type !== "string") {
    return null;
  }
  const text = first?.text ?? "";
  if (text === "." || text === ".." || text.startsWith("./") || text.startsWith("../")) {
    return { bases: "root", ...literalStart(0, "") };
  }
  if (argument && !text.startsWith("/") && !/^[A-Za-z]:/.test(text)) {
    return { bases: "root", ...literalStart(0, "./") };
  }
  return null;
}

function dependencies(reader, found) {
  const byDir = new Map(found.map((component) => [component.dir, component]));
  const edges = [];
  const inputs = [];
  const unknown = [];
  const modules = new Map();
  for (const component of found) {
    let got;
    try {
      got = readModule(reader, component.dir);
    } catch {
      continue;
    }
    if (!got.absent && !got.unknown) {
      modules.set(component.dir, got);
    }
  }
  // Module calls, and who calls each module, transitively: the directories it may run from.
  const callers = new Map(found.map((component) => [component.dir, new Set()]));
  for (const [dir, module] of modules) {
    for (const source of module.sources) {
      if (byDir.has(source.dir) && source.dir !== dir) {
        edges.push({ from: dir, to: source.dir });
        callers.get(source.dir).add(dir);
      }
    }
  }
  const cwdOf = (dir) => {
    const out = new Set([dir]);
    const queue = [dir];
    for (let at = 0; at < queue.length; at++) {
      for (const caller of callers.get(queue[at]) ?? []) {
        if (!out.has(caller)) {
          out.add(caller);
          queue.push(caller);
        }
      }
    }
    return [...out].sort(compare);
  };
  const dirs = found.map((component) => component.dir).filter((dir) => dir !== "");
  // The directories a path is read from: `path.module` its module's; `path.root` and a relative
  // path the root module's, which may be the module or any module that calls it; and `path.cwd`
  // those or the directory Terraform started in before a `-chdir` (the repository root, say).
  const basesOf = (dir, bases) =>
    bases === "module" ? [dir] : bases === "root" ? cwdOf(dir) : [...new Set([...cwdOf(dir), ""])].sort(compare);
  // The components a path read from module `dir` reaches, as edges, and the root files it reads,
  // as inputs; unknown when it reaches files no module owns, or when a template sequence after its
  // literal start may lead anywhere (`${path.module}/${var.file}` can be `../elsewhere`).
  const reach = (dir, path, manifest, line) => {
    if (path.rel.includes("\\")) {
      unknown.push({ dir: "", manifest, reason: `line ${line}: a path with \\` });
      return;
    }
    if (path.open) {
      unknown.push({
        dir: "",
        manifest,
        reason: `line ${line}: a path whose template sequence may lead outside ${JSON.stringify(path.rel)}`,
      });
      return;
    }
    const prefix = /(?:^|\/)\.{1,2}$/.test(path.rel) || path.rel.endsWith("/");
    for (const base of basesOf(dir, path.bases)) {
      const target = resolveRel(base, path.rel.replace(/\/+$/, "") || ".");
      if (target === null) {
        // Outside the repository: no file the pull request can change.
        continue;
      }
      const link = linkOnPath(reader, target);
      if (link !== null) {
        // The tool follows it, to files no module here owns.
        unknown.push({ dir: "", manifest, reason: `line ${line}: reads through a symbolic link (${link})` });
        continue;
      }
      const isDir = target === "" || reader.listDirs(dirOf(target)).includes(baseOf(target));
      // The directory whose files the path may read: a prefix's own, else a file's directory.
      const reads = prefix || isDir ? target : dirOf(target);
      if (reads === "" && !prefix && !isDir) {
        // A file at the repository root, which no component owns: an input of the module.
        inputs.push({ dir, path: target });
        continue;
      }
      // The modules nested in what it reads, the directory itself among them.
      const nested = dirs.filter((other) => other !== dir && within(reads, other));
      if (dir !== "" && base === dir && within(dir, reads)) {
        // Inside its own directory, which it owns, though a nested module may own part of it.
        nested.forEach((to) => edges.push({ from: dir, to }));
        continue;
      }
      const owner = dirs.filter((other) => within(other, reads)).sort((a, b) => b.length - a.length)[0];
      [owner, ...nested].filter((to) => to !== undefined && to !== dir).forEach((to) => edges.push({ from: dir, to }));
      if (owner === undefined) {
        unknown.push({
          dir: reads,
          manifest,
          reason: `line ${line}: reads ${JSON.stringify(path.rel)} outside every module`,
        });
      }
    }
  };
  // The root module's own files are at the root, which no component owns: they are its inputs, so
  // a change to one runs its jobs even when a job path places the file.
  for (const name of modules.get("")?.config ?? []) {
    inputs.push({ dir: "", path: name });
  }
  for (const [dir, module] of modules) {
    for (const { manifest, line, reason } of module.unbounded) {
      unknown.push({ dir: "", manifest, reason: `line ${line}: ${reason}` });
    }
    for (const { manifest, line, which } of module.bare) {
      unknown.push({ dir: "", manifest, reason: `line ${line}: path.${which} outside a string ci-kit reads` });
    }
    for (const { manifest, line, fn, from } of module.calls) {
      if (from === null) {
        unknown.push({ dir: "", manifest, reason: `line ${line}: a ${fn} path that isn't a string ci-kit reads` });
      } else {
        reach(dir, { bases: from, rel: ".", open: false }, manifest, line);
      }
    }
    for (const item of module.strings) {
      const path = pathOf(item);
      if (path?.dynamic) {
        const fn = item.before[0].value;
        unknown.push({
          dir: "",
          manifest: item.manifest,
          reason: `line ${item.token.line}: a ${fn} path that isn't a string ci-kit reads`,
        });
      } else if (path !== null) {
        reach(dir, path, item.manifest, item.token.line);
      }
    }
  }
  return { edges: dedupeEdges(edges), inputs: dedupeInputs(inputs), unknown };
}

function commands(reader, found) {
  const out = new Map();
  for (const component of found) {
    let tofu = false;
    try {
      tofu = reader.listFiles(component.dir).some((name) => name.endsWith(".tofu"));
    } catch {
      // A command is a convention, which the plan doesn't run: `terraform` then.
    }
    const tool = tofu ? "tofu" : "terraform";
    const dir = shellQuote(operand(component.dir === "" ? "." : component.dir));
    out.set(component.dir, {
      lint: `${tool} fmt -check ${dir}`,
      test: `${tool} -chdir=${dir} init -backend=false -input=false && ${tool} -chdir=${dir} test`,
      validate: `${tool} -chdir=${dir} init -backend=false -input=false && ${tool} -chdir=${dir} validate`,
    });
  }
  // From entries, so a directory named `__proto__` stays a key of its own.
  return Object.fromEntries(out);
}

export const terraformAdapter = Object.freeze({
  id: "terraform",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["*.tf", "*.tofu"],
    tools: ["terraform", "tofu"],
    members: ["the root module", "local module sources", "config include"],
    dependencies: ["local module sources", "paths read outside the module"],
    commands: ["lint", "test", "validate"],
  }),
  detect,
  components: guarded(components, "main.tf"),
  dependencies: guarded(dependencies, "main.tf"),
  commands,
});
