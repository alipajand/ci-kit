/**
 * The `ruby` adapter: Bundler and RubyGems, read statically. Neither Ruby nor Bundler runs.
 *
 * Components are the gems (a directory with one `*.gemspec`) that the root `Gemfile` (or
 * `gems.rb`) reaches: a `gem "x", path: "dir"`, a `gemspec path: "dir"`, the gemspecs a
 * `path "dir" do ... end` block offers (in `dir`, the directories in it and those one level further, as Bundler looks), a root
 * gemspec, and the same in every `eval_gemfile` file and in each component's own Gemfile,
 * transitively. An `include` directory is a gem too, or an application when it has a Gemfile and
 * no gemspec. A gem's name is its gemspec's `name`; an application's is its directory's name.
 *
 * A component depends on another when its gemspec's `add_dependency`,
 * `add_runtime_dependency` or `add_development_dependency`, or its Gemfile's `gem`, names it
 * (case ignored; counted even when Bundler would fetch the gem from a server, which only adds
 * impact), when its Gemfile points a `path:` or `gemspec path:` at it, when it requires or
 * evaluates a file in it, and when one directory holds the other.
 *
 * The files are read with a tokenizer, never evaluated. What could add a dependency the tokens
 * don't show is unknown: a gem name, path, version or dependency that isn't a string literal, a
 * file that evaluates or loads code ci-kit doesn't follow (`eval`, `instance_eval`, `load`,
 * `send`, `method`, `define_method`, `Gem::Specification.load`, `Gem::Dependency` and the like), a
 * required file that does any of that or requires further, a load path other than the gem's own
 * `lib`, a `path:` that leaves the repository or holds no gemspec, a `path:` gem whose gemspec has
 * another name, an `eval_gemfile` cycle, a file a Gemfile outside every component (the root's)
 * reads inside a component, two gemspecs in one directory, both a `Gemfile` and a `gems.rb`, a
 * listed file that isn't there, a `BUNDLE_GEMFILE` in (or an unreadable) root `.bundle/config`,
 * and Ruby the tokenizer can't read.
 */

import {
  ADAPTER_VERSION,
  dedupeEdges,
  expandSources,
  isPlainDir,
  joinPath,
  resolveRel,
  shellQuote,
} from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const GEMFILES = ["Gemfile", "gems.rb"];
const GEMSPEC = /\.gemspec$/;
const GEM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const DEPENDENCY_CALLS = new Set(["add_dependency", "add_runtime_dependency", "add_development_dependency"]);
/** Calls that run, load or reach code ci-kit doesn't read: a file that makes one is unknown. */
const OPAQUE = new Set([
  "eval",
  "instance_eval",
  "class_eval",
  "module_eval",
  "instance_exec",
  "class_exec",
  "module_exec",
  "load",
  "send",
  "__send__",
  "public_send",
  "method",
  "define_method",
  "alias",
  "alias_method",
  "autoload",
  "const_get",
  "instance_variable_get",
  "instance_variable_set",
]);
/** What a gemspec may not touch: dependencies added any other way than the calls above. */
const GEMSPEC_OPAQUE = new Set(["Dependency", "dependencies"]);
/** What a required file may not mention: it would change the gem's dependencies or load more. */
const REQUIRED_OPAQUE = new Set([
  ...OPAQUE,
  ...GEMSPEC_OPAQUE,
  ...DEPENDENCY_CALLS,
  "require",
  "require_relative",
  "gem",
  "gemspec",
  "eval_gemfile",
  "Specification",
]);
const ASSIGNS = new Set(["=", "||=", "&&=", "+="]);
const LOAD_PATHS = new Set(["$LOAD_PATH", "$:", "$-I"]);
/** The punctuation a line that sets the load path may hold. */
const LINE_MARKS = new Set([".", "(", ")", ",", "<<"]);
/** The punctuation inside a `File.expand_path` or `File.join` call's arguments. */
const CALL_MARKS = new Set([".", "(", ")", ","]);

/**
 * Whether `rest`, what follows `File.expand_path` or `File.join` in an assignment, is only the
 * call's arguments: names from `LOAD_PATH_NAMES`, strings and `CALL_MARKS`, and in parentheses
 * that close at its end when it opens with one.
 */
function callOnly(rest) {
  const plain = rest.every(
    (token) =>
      (token.id !== undefined && LOAD_PATH_NAMES.has(token.id)) ||
      (token.s !== undefined && Object.keys(token).every((key) => key === "s" || key === "literal")) ||
      CALL_MARKS.has(token.p)
  );
  if (!plain || rest.length === 0) {
    return false;
  }
  if (rest[0].p !== "(") {
    return !rest.some((token) => token.p === "(" || token.p === ")") || rest.at(-1).p === ")";
  }
  let depth = 0;
  for (let at = 0; at < rest.length; at++) {
    depth += rest[at].p === "(" ? 1 : rest[at].p === ")" ? -1 : 0;
    if (depth === 0) {
      return at === rest.length - 1;
    }
  }
  return false;
}

/** The names a line that sets the load path may use, besides variables `pathVariable` accepts. */
const LOAD_PATH_NAMES = new Set([
  "unshift",
  "push",
  "prepend",
  "include?",
  "unless",
  "if",
  "File",
  "expand_path",
  "join",
  "dirname",
  "__dir__",
  "__FILE__",
]);
const MAX_EVAL_DEPTH = 10;

const dirOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const nameKey = (name) => name.toLowerCase();

// ---------------------------------------------------------------------------------------------
// The tokenizer.

/** Keywords after which an expression starts, so `/`, `%`, `<<`, `?` and `:` open a literal. */
const STARTERS = new Set([
  "if",
  "unless",
  "while",
  "until",
  "and",
  "or",
  "not",
  "return",
  "when",
  "case",
  "in",
  "do",
  "then",
  "else",
  "elsif",
  "yield",
  "begin",
]);
/** A line ending in one of these continues on the next. */
const CONTINUES = new Set([
  ",",
  ".",
  "&.",
  "(",
  "[",
  "{",
  "||",
  "&&",
  "=",
  "=>",
  "+",
  "-",
  "*",
  "/",
  "<<",
  "?",
  ":",
  "::",
  "==",
  "!=",
  "+=",
  "-=",
  "||=",
  "&&=",
  "=~",
]);
const OPERATORS = [
  "**=",
  "<=>",
  "===",
  "...",
  "<<=",
  ">>=",
  "&&=",
  "||=",
  "==",
  "!=",
  "=~",
  "!~",
  "<=",
  ">=",
  "&&",
  "||",
  "<<",
  ">>",
  "**",
  "::",
  "=>",
  "->",
  "&.",
  "..",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "|=",
  "&=",
  "^=",
];
const CLOSERS = { "(": ")", "[": "]", "{": "}", "<": ">" };
const IDENT_START = /[A-Za-z_\u0080-￿]/;
const IDENT = /[\w\u0080-￿]/;

/** Whether `token` ends a value, so what follows is an operator rather than a literal. */
const endsValue = (token) =>
  token !== undefined &&
  ((token.id !== undefined && !STARTERS.has(token.id)) ||
    token.s !== undefined ||
    token.num !== undefined ||
    token.sym !== undefined ||
    token.re !== undefined ||
    token.gvar !== undefined ||
    token.p === ")" ||
    token.p === "]" ||
    token.p === "}");

/**
 * Ruby source as tokens: `{ id }`, `{ key }` (a `name:` label), `{ sym }`, `{ s, literal }` (a
 * string; `literal` when it has no interpolation or escape ci-kit doesn't decode), `{ re }`,
 * `{ num }`, `{ gvar }`, `{ p }` and `{ nl }` (the end of a statement), or `{ error }`. Comments,
 * `=begin` blocks and what follows `__END__` are dropped. A heredoc is a string. Strings
 * interpolated inside strings more than `MAX_INTERPOLATION_DEPTH` deep are an error, not a stack
 * overflow.
 */
export function tokenizeRuby(text) {
  try {
    return tokenize(text);
  } catch (error) {
    if (error === TOO_DEEP) {
      return { error: `strings interpolated more than ${MAX_INTERPOLATION_DEPTH} deep` };
    }
    throw error;
  }
}

/** How deep `"#{"#{...}"}"` may nest: each level is a call on the stack. */
export const MAX_INTERPOLATION_DEPTH = 64;
const TOO_DEEP = Symbol("interpolation too deep");

function tokenize(text) {
  const src = text.replace(/^﻿/, "");
  const n = src.length;
  const tokens = [];
  const heredocs = [];
  let i = 0;
  let depth = 0;
  let interpolations = 0;
  const last = () => tokens[tokens.length - 1];
  const spaceBefore = () => i > 0 && /\s/.test(src[i - 1]);
  const startsExpression = () => !endsValue(last());
  /** After an identifier, `x /y` and `x %w` read as a literal argument in Ruby, `x / y` doesn't. */
  const argumentLike = () => last()?.id !== undefined && spaceBefore() && i + 1 < n && !/\s/.test(src[i + 1]);

  /** A quoted body from `from` (after the opening delimiter): `{ end, value, literal }` or null. */
  const quoted = (from, close, open, interpolates) => {
    let at = from;
    let value = "";
    let literal = true;
    let nest = 0;
    while (at < n) {
      const c = src[at];
      if (c === "\\") {
        const next = src[at + 1];
        if (next === undefined) {
          return null;
        }
        if (next === close || next === "\\" || (open !== undefined && next === open)) {
          value += next;
        } else if (!interpolates) {
          value += `\\${next}`;
        } else if (next === "#") {
          value += next;
        } else {
          literal = false;
          value += next;
        }
        at += 2;
        continue;
      }
      if (interpolates && c === "#" && src[at + 1] === "{") {
        literal = false;
        if (interpolations >= MAX_INTERPOLATION_DEPTH) {
          throw TOO_DEEP;
        }
        interpolations++;
        const end = interpolation(at + 2);
        interpolations--;
        if (end === null) {
          return null;
        }
        at = end;
        continue;
      }
      if (interpolates && c === "#" && (src[at + 1] === "@" || src[at + 1] === "$")) {
        literal = false;
      }
      if (open !== undefined && c === open) {
        nest++;
      } else if (c === close) {
        if (nest === 0) {
          return { end: at + 1, value, literal };
        }
        nest--;
      }
      value += c;
      at++;
    }
    return null;
  };

  /** The index after the `}` that closes an interpolation starting at `from`, or null. */
  const interpolation = (from) => {
    let at = from;
    let nest = 0;
    while (at < n) {
      const c = src[at];
      if (c === '"' || c === "'" || c === "`") {
        const inner = quoted(at + 1, c, undefined, c !== "'");
        if (inner === null) {
          return null;
        }
        at = inner.end;
        continue;
      }
      if (c === "{") {
        nest++;
      } else if (c === "}") {
        if (nest === 0) {
          return at + 1;
        }
        nest--;
      }
      at++;
    }
    return null;
  };

  const newline = () => {
    const prev = last();
    if (depth > 0 || prev === undefined || prev.nl || (prev.p !== undefined && CONTINUES.has(prev.p))) {
      return;
    }
    const rest = src.slice(i + 1).match(/^[ \t\r]*(&?\.)(?!\.)/);
    if (rest) {
      return;
    }
    tokens.push({ nl: true });
  };

  /** Reads the pending heredocs' bodies, from the line after `i`; false when one isn't closed. */
  const readHeredocs = () => {
    let at = i + 1;
    for (const doc of heredocs.splice(0)) {
      const lines = [];
      for (;;) {
        if (at >= n) {
          return false;
        }
        const end = src.indexOf("\n", at);
        const line = src.slice(at, end === -1 ? n : end).replace(/\r$/, "");
        at = end === -1 ? n + 1 : end + 1;
        if ((doc.indented ? line.trim() : line) === doc.id) {
          break;
        }
        lines.push(line);
      }
      // Each line keeps its newline, as in Ruby. A `<<~` body loses its common indentation, which
      // ci-kit doesn't work out, so its value is never taken as a literal.
      const body = lines.map((line) => `${line}\n`).join("");
      doc.token.s = body;
      doc.token.literal = !doc.squiggly && (doc.raw || !/#[{@$]/.test(body));
    }
    i = at - 1;
    return true;
  };

  while (i < n) {
    const c = src[i];
    const lineStart = i === 0 || src[i - 1] === "\n";
    if (lineStart && /^=begin(?:\s|$)/.test(src.slice(i, i + 7))) {
      const end = src.slice(i).search(/\n=end(?:\s|$)/);
      if (end === -1) {
        return { error: "a =begin comment that isn't closed" };
      }
      const after = src.indexOf("\n", i + end + 1);
      i = after === -1 ? n : after;
      continue;
    }
    if (lineStart && /^__END__\r?(?:\n|$)/.test(src.slice(i, i + 9))) {
      break;
    }
    if (c === "\n") {
      newline();
      if (heredocs.length > 0 && !readHeredocs()) {
        return { error: "a heredoc that isn't closed" };
      }
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v") {
      i++;
      continue;
    }
    if (c === "\\" && (src[i + 1] === "\n" || (src[i + 1] === "\r" && src[i + 2] === "\n"))) {
      i += src[i + 1] === "\n" ? 2 : 3;
      continue;
    }
    if (c === "#") {
      const end = src.indexOf("\n", i);
      i = end === -1 ? n : end;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const body = quoted(i + 1, c, undefined, c !== "'");
      if (body === null) {
        return { error: "a string that isn't closed" };
      }
      i = body.end;
      if (c !== "`" && src[i] === ":" && src[i + 1] !== ":" && last()?.p !== "?") {
        tokens.push({ key: body.value, literal: body.literal });
        i++;
      } else {
        tokens.push({ s: body.value, literal: c !== "`" && body.literal });
      }
      continue;
    }
    if (c === "%" && (startsExpression() || argumentLike())) {
      const match = src.slice(i).match(/^%([qQwWiIrsx]?)([^\w\s])/);
      if (match) {
        const [whole, kind, open] = match;
        const close = CLOSERS[open] ?? open;
        const body = quoted(i + whole.length, close, CLOSERS[open] ? open : undefined, !/[qwis]/.test(kind));
        if (body === null) {
          return { error: "a % literal that isn't closed" };
        }
        i = body.end;
        if (kind === "r") {
          i += src.slice(i).match(/^[imxounse]*/)[0].length;
          tokens.push({ re: body.value });
        } else if (kind === "s") {
          tokens.push({ sym: body.value });
        } else {
          tokens.push({ s: body.value, literal: (kind === "" || kind === "q" || kind === "Q") && body.literal });
        }
        continue;
      }
    }
    if (c === "/" && (startsExpression() || argumentLike())) {
      if (!startsExpression()) {
        return { error: "a / after a name, which ci-kit can't read" };
      }
      const body = quoted(i + 1, "/", undefined, true);
      if (body === null) {
        return { error: "a regular expression that isn't closed" };
      }
      i = body.end;
      i += src.slice(i).match(/^[imxounse]*/)[0].length;
      tokens.push({ re: body.value });
      continue;
    }
    if (c === "<" && src[i + 1] === "<" && (startsExpression() || argumentLike())) {
      const match = src.slice(i).match(/^<<([~-]?)(["'`]?)([A-Za-z_]\w*)\2/);
      if (match && (match[1] !== "" || match[2] !== "" || /^[A-Z_]/.test(match[3]))) {
        const token = { s: "", literal: false };
        tokens.push(token);
        heredocs.push({
          id: match[3],
          indented: match[1] !== "",
          squiggly: match[1] === "~",
          raw: match[2] === "'",
          token,
        });
        i += match[0].length;
        continue;
      }
    }
    if (c === "?" && startsExpression() && i + 1 < n && !/\s/.test(src[i + 1])) {
      const width = src[i + 1] === "\\" ? 3 : 2;
      if (i + width >= n || !IDENT.test(src[i + width])) {
        tokens.push({ s: src.slice(i + 1, i + width), literal: width === 2 });
        i += width;
        continue;
      }
    }
    if (c === ":" && src[i + 1] !== ":" && (startsExpression() || spaceBefore())) {
      if (src[i + 1] === '"') {
        const body = quoted(i + 2, '"', undefined, true);
        if (body === null) {
          return { error: "a symbol that isn't closed" };
        }
        tokens.push({ sym: body.value, literal: body.literal });
        i = body.end;
        continue;
      }
      const match = src.slice(i + 1).match(/^[A-Za-z_\u0080-￿][\w\u0080-￿]*[?!=]?/);
      if (match) {
        tokens.push({ sym: match[0] });
        i += 1 + match[0].length;
        continue;
      }
    }
    if (c === "$") {
      const match = src.slice(i).match(/^\$(?:[A-Za-z_]\w*|\d+|-\w|[!@&`'+~=/\\,;.<>_*$?:"])/);
      if (match) {
        tokens.push({ gvar: match[0] });
        i += match[0].length;
        continue;
      }
    }
    if (c === "@" || IDENT_START.test(c)) {
      const match = src.slice(i).match(/^@{0,2}[A-Za-z_\u0080-￿][\w\u0080-￿]*/);
      if (match) {
        let word = match[0];
        let end = i + word.length;
        if ((src[end] === "?" || src[end] === "!") && src[end + 1] !== "=" && !word.startsWith("@")) {
          word += src[end];
          end++;
        }
        if (src[end] === ":" && src[end + 1] !== ":" && !word.startsWith("@") && last()?.p !== "?") {
          tokens.push({ key: word, literal: true });
          i = end + 1;
        } else {
          tokens.push({ id: word });
          i = end;
        }
        continue;
      }
    }
    if (/\d/.test(c)) {
      const match = src.slice(i).match(/^(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)r?i?/);
      tokens.push({ num: match[0] });
      i += match[0].length;
      continue;
    }
    const operator = OPERATORS.find((item) => src.startsWith(item, i)) ?? c;
    if (operator === "(" || operator === "[") {
      depth++;
    } else if ((operator === ")" || operator === "]") && depth > 0) {
      depth--;
    }
    tokens.push({ p: operator });
    i += operator.length;
  }
  if (heredocs.length > 0) {
    return { error: "a heredoc that isn't closed" };
  }
  return { tokens };
}

// ---------------------------------------------------------------------------------------------
// Calls and their arguments.

const ENDS_STATEMENT = new Set(["do", "end", "if", "unless", "while", "until", "rescue"]);

/** The arguments of the call whose name is at `at`: lists of tokens, split at top-level commas. */
function argumentsOf(tokens, at) {
  let k = at + 1;
  const paren = tokens[k]?.p === "(";
  if (paren) {
    k++;
  }
  const args = [[]];
  let depth = 0;
  for (; k < tokens.length; k++) {
    const token = tokens[k];
    if (depth === 0) {
      if (paren ? token.p === ")" : token.nl || token.p === ";" || token.p === "}" || ENDS_STATEMENT.has(token.id)) {
        break;
      }
      if (token.p === ",") {
        args.push([]);
        continue;
      }
    }
    if (token.p === "(" || token.p === "[" || token.p === "{") {
      depth++;
    } else if (token.p === ")" || token.p === "]" || token.p === "}") {
      depth--;
      if (depth < 0) {
        break;
      }
    }
    args[args.length - 1].push(token);
  }
  return args.filter((arg) => arg.length > 0);
}

/** A string literal argument (`"x"`, `'x'`, `%q<x>`, optionally `.freeze`), or null. */
function stringOf(arg) {
  const [first, ...rest] = arg;
  const frozen = rest.length === 0 || (rest.length === 2 && rest[0].p === "." && rest[1].id === "freeze");
  return first?.s !== undefined && first.literal && frozen ? first.s : null;
}

/** An argument as `{ key, value }` (`key: v`, `:key => v`, `"key" => v`), or `{ positional }`. */
function optionOf(arg) {
  if (arg[0]?.key !== undefined) {
    return { key: arg[0].literal ? arg[0].key : null, value: arg.slice(1) };
  }
  if ((arg[0]?.sym !== undefined || arg[0]?.s !== undefined) && arg[1]?.p === "=>") {
    // An interpolated symbol (`:"#{x}"`) is `literal: false`; `:path` and `%s(path)` carry none.
    const key = arg[0].literal === false ? null : (arg[0].sym ?? arg[0].s);
    return { key, value: arg.slice(2) };
  }
  return { positional: arg };
}

/** Whether the token before `at` makes the name at `at` a method on some object. */
const onObject = (tokens, at) => [".", "&.", "::"].includes(tokens[at - 1]?.p);

// ---------------------------------------------------------------------------------------------
// Files.

/** Tokens of a file, `{ tokens }`, `{ absent }` or `{ unknown }`. */
function tokensOf(reader, path) {
  const got = tryRead(reader, path);
  if (got.absent) {
    return { absent: true };
  }
  if (got.error) {
    return { unknown: got.error };
  }
  const read = tokenizeRuby(got.text);
  return read.error ? { unknown: `not Ruby ci-kit can read: ${read.error}` } : { tokens: read.tokens };
}

/** The first name in `tokens` from `names`, as a reason, or null. */
function opaqueIn(tokens, names) {
  const found = tokens.find((token) => token.id !== undefined && names.has(token.id));
  return found ? `it calls ${found.id}, which ci-kit doesn't follow` : null;
}

/** The directory a `File.expand_path` or `File.join` base names (`__dir__`, `File.dirname(__FILE__)`), or null. */
function baseDirOf(arg, file) {
  const shape = arg.map((token) => token.id ?? token.p ?? "?").join(" ");
  return shape === "__dir__" || shape === "File . dirname ( __FILE__ )" ? dirOf(file) : null;
}

/**
 * The repository path a `File.expand_path` or `File.join` call at `at` names, read from `file`,
 * or null when ci-kit can't tell. A relative path with no base is Ruby's working directory, which
 * ci-kit can't know, so it is null too. `__FILE__` as `expand_path`'s base is the file itself, so
 * `"../lib"` from it is the file's `lib`.
 */
function pathCallOf(tokens, at, file) {
  const args = argumentsOf(tokens, at);
  if (tokens[at].id === "expand_path") {
    const rel = args.length === 2 ? stringOf(args[0]) : null;
    if (rel === null) {
      return null;
    }
    const base = args[1].length === 1 && args[1][0].id === "__FILE__" ? file : baseDirOf(args[1], file);
    return base === null ? null : resolveRel(base, rel);
  }
  const based = args.length > 0 ? baseDirOf(args[0], file) : null;
  const parts = args.slice(1).map(stringOf);
  if (based === null || parts.length === 0 || parts.includes(null)) {
    return null;
  }
  return resolveRel(based, parts.join("/"));
}

/**
 * Why the load path `file` sets up isn't the gem's own `lib` (`ownLib`, a repository path), or
 * null when it is or the file sets none. Every `File.expand_path` and `File.join` in the file must
 * name `ownLib` from a base ci-kit can place (`__dir__`, `__FILE__`), and a line that touches the
 * load path may hold no other string: a relative one is Ruby's working directory's.
 */
function loadPathReason(tokens, file, ownLib) {
  if (!tokens.some((token) => LOAD_PATHS.has(token.gvar))) {
    return null;
  }
  const odd = "a load path other than the gem's own lib";
  const inCalls = new Set();
  for (let at = 0; at < tokens.length; at++) {
    if (tokens[at].id === "expand_path" || tokens[at].id === "join") {
      argumentsOf(tokens, at)
        .flat()
        .forEach((token) => inCalls.add(token));
      if (pathCallOf(tokens, at, file) !== ownLib) {
        return odd;
      }
    }
  }
  const lines = [[]];
  for (const token of tokens) {
    if (token.nl) {
      lines.push([]);
    } else {
      lines[lines.length - 1].push(token);
    }
  }
  for (const line of lines) {
    if (!line.some((token) => LOAD_PATHS.has(token.gvar))) {
      continue;
    }
    for (const token of line) {
      if (token.s !== undefined && !inCalls.has(token)) {
        return odd;
      } else if (token.id !== undefined) {
        if (!LOAD_PATH_NAMES.has(token.id) && !pathVariable(lines, token.id)) {
          return odd;
        }
      } else if (!LOAD_PATHS.has(token.gvar) && !(token.s !== undefined || LINE_MARKS.has(token.p))) {
        // `+`, `*`, `[`, a symbol or another variable could make a path ci-kit doesn't read.
        return odd;
      }
    }
  }
  return null;
}

/**
 * Whether `name` is a local variable every assignment of which, a line to itself, is exactly a
 * `File.expand_path` or `File.join` call (which the load path check reads), with nothing after it.
 */
function pathVariable(lines, name) {
  if (!/^[a-z_]\w*$/.test(name)) {
    return false;
  }
  const assigned = lines.filter((line) => line[0]?.id === name && ASSIGNS.has(line[1]?.p));
  return (
    assigned.length > 0 &&
    assigned.every(
      ([, op, first, dot, call, ...rest]) =>
        op.p === "=" &&
        first?.id === "File" &&
        dot?.p === "." &&
        (call?.id === "expand_path" || call?.id === "join") &&
        callOnly(rest)
    )
  );
}

/**
 * The files `tokens` requires, from `file`: `{ reads }` (repository paths ci-kit read and found
 * inert) or `{ unknown }`. `require_relative` resolves from the file's directory; `require` from
 * its `lib` when the file is there, and is a library otherwise.
 */
function requiresOf(reader, tokens, file) {
  const reads = [];
  for (let at = 0; at < tokens.length; at++) {
    const name = tokens[at].id;
    if (name !== "require" && name !== "require_relative") {
      continue;
    }
    const args = argumentsOf(tokens, at);
    const target = args.length === 1 ? stringOf(args[0]) : null;
    if (target === null || onObject(tokens, at)) {
      return { unknown: `a ${name} ci-kit can't read` };
    }
    if (name === "require" && /^(\.{1,2}\/|\/|~)/.test(target)) {
      // Ruby reads `require "./x"` from its working directory, not the load path: a directory
      // ci-kit doesn't know.
      return { unknown: `the require ${JSON.stringify(target)} names a path from Ruby's working directory` };
    }
    const withRb = /\.rb$/.test(target) ? target : `${target}.rb`;
    const from = name === "require" ? joinPath(dirOf(file), "lib") : dirOf(file);
    const path = resolveRel(from, withRb);
    if (path === null) {
      if (name === "require") {
        continue;
      }
      return { unknown: `the require_relative ${JSON.stringify(target)} leaves the repository` };
    }
    const required = tokensOf(reader, path);
    if (required.absent) {
      if (name === "require") {
        continue;
      }
      return { unknown: `no file where require_relative ${JSON.stringify(target)} points` };
    }
    if (required.unknown) {
      return { unknown: `${path}: ${required.unknown}` };
    }
    const odd =
      opaqueIn(required.tokens, REQUIRED_OPAQUE) ?? loadPathReason(required.tokens, path, joinPath(dirOf(file), "lib"));
    if (odd !== null) {
      return { unknown: `${path}: ${odd}` };
    }
    reads.push(path);
  }
  return { reads };
}

const UNREAD_NAME = "the gem's name isn't a string ci-kit can read";

/**
 * The gem name a gemspec gives at token `at`: `spec.name = "x"` or `Gem::Specification.new("x")`.
 * Undefined when the token starts neither, null when it does but the name isn't a string literal.
 */
function gemNameAt(tokens, at) {
  const token = tokens[at];
  if (token.id === "name" && tokens[at - 1]?.p === "." && ASSIGNS.has(tokens[at + 1]?.p)) {
    return tokens[at + 1].p === "=" ? stringOf(argumentsOf(tokens, at + 1)[0] ?? []) : null;
  }
  if (token.id === "new" && tokens[at - 1]?.p === "." && tokens[at - 2]?.id === "Specification") {
    // A block form names nothing here. Rejecting it before reading arguments matters: without a
    // parenthesis, the argument scan runs past the block, so nested blocks would be quadratic.
    if (tokens[at + 1]?.p === "{" || tokens[at + 1]?.id === "do") {
      return undefined;
    }
    const first = argumentsOf(tokens, at)[0];
    if (first !== undefined && first[0]?.id !== "do" && first[0]?.p !== "{") {
      return stringOf(first);
    }
  }
  return undefined;
}

/** `{ name }` when a gemspec gave exactly one name RubyGems takes, or `{ unknown }`. */
function checkGemName(names) {
  if (names.size !== 1) {
    return { unknown: names.size === 0 ? "no gem name ci-kit can read" : "more than one gem name" };
  }
  const [name] = names;
  return GEM_NAME.test(name) ? { name } : { unknown: "the gem's name isn't one RubyGems takes" };
}

/**
 * The name a gemspec's text gives, `{ name }` or `{ unknown }`, for discovery (src/discover.mjs).
 * It reads the name the way the adapter does: a gemspec that evaluates or loads code ci-kit doesn't
 * follow (`eval`, `instance_eval`, `send` and the rest of `OPAQUE`) could set another name, so its
 * name is unknown. It reads no dependency, required file or load path, which only the adapter's
 * graph needs.
 */
export function readGemspecName(text) {
  const read = tokenizeRuby(text);
  if (read.error) {
    return { unknown: `not Ruby ci-kit can read: ${read.error}` };
  }
  const odd = opaqueIn(read.tokens, OPAQUE);
  if (odd !== null) {
    return { unknown: odd };
  }
  const names = new Set();
  for (let at = 0; at < read.tokens.length; at++) {
    const named = gemNameAt(read.tokens, at);
    if (named === null) {
      return { unknown: UNREAD_NAME };
    }
    if (named !== undefined) {
      names.add(named);
    }
  }
  return checkGemName(names);
}

/**
 * A gemspec: `{ absent }`, `{ unknown }` or `{ gemspec: { name, dependencies, reads } }`, where
 * `dependencies` are the names it adds and `reads` the files it requires.
 */
function readGemspec(reader, path) {
  const got = tokensOf(reader, path);
  if (!got.tokens) {
    return got;
  }
  const { tokens } = got;
  const odd =
    opaqueIn(tokens, OPAQUE) ??
    opaqueIn(tokens, GEMSPEC_OPAQUE) ??
    loadPathReason(tokens, path, joinPath(dirOf(path), "lib"));
  if (odd !== null) {
    return { unknown: odd };
  }
  const names = new Set();
  const dependencies = new Set();
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    const named = gemNameAt(tokens, at);
    if (named === null) {
      return { unknown: UNREAD_NAME };
    }
    if (named !== undefined) {
      names.add(named);
    }
    if (DEPENDENCY_CALLS.has(token.id)) {
      const value = stringOf(argumentsOf(tokens, at)[0] ?? []);
      if (value === null) {
        return { unknown: `a ${token.id} whose name isn't a string ci-kit can read` };
      }
      dependencies.add(nameKey(value));
    }
  }
  const checked = checkGemName(names);
  if (checked.unknown) {
    return checked;
  }
  const { name } = checked;
  const required = requiresOf(reader, tokens, path);
  if (required.unknown) {
    return { unknown: required.unknown };
  }
  return { gemspec: { name, dependencies, reads: required.reads } };
}

/**
 * A Gemfile and the files it evaluates: `{ absent }`, `{ unknown }`, or `{ gemfile }` with the gem
 * names it uses, the directories its `path:` and `gemspec` options point at, the directories its
 * `path` blocks offer, and the files it reads (evaluated or required).
 */
function readGemfile(reader, path, depth = 0, seen = new Set(), active = new Set()) {
  const got = tokensOf(reader, path);
  if (!got.tokens) {
    return got;
  }
  const { tokens } = got;
  const odd = opaqueIn(tokens, OPAQUE) ?? loadPathReason(tokens, path, joinPath(dirOf(path), "lib"));
  if (odd !== null) {
    return { unknown: odd };
  }
  const dir = dirOf(path);
  const gemfile = { names: new Set(), points: [], pathGems: [], blocks: [], reads: [] };
  const pointAt = (raw, why) => {
    const target = resolveRel(dir, raw);
    if (target === null || !isPlainDir(target)) {
      return `the ${why} ${JSON.stringify(raw)} isn't a directory in the repository ci-kit can read`;
    }
    gemfile.points.push(target);
    return null;
  };
  seen.add(path);
  active.add(path);
  for (let at = 0; at < tokens.length; at++) {
    const call = tokens[at].id;
    if (call !== "gem" && call !== "gemspec" && call !== "path" && call !== "eval_gemfile") {
      continue;
    }
    if (call === "path" && onObject(tokens, at)) {
      continue;
    }
    const args = argumentsOf(tokens, at).map(optionOf);
    const positional = args.filter((arg) => arg.positional).map((arg) => stringOf(arg.positional));
    const options = new Map(args.filter((arg) => !arg.positional).map((arg) => [arg.key, arg.value]));
    if (options.has(null)) {
      return { unknown: `a ${call} option ci-kit can't read` };
    }
    const optionString = (key) => (options.has(key) ? stringOf(options.get(key)) : undefined);
    if (call === "gem") {
      const [name, ...versions] = positional;
      if (name === undefined || name === null || !GEM_NAME.test(name) || versions.includes(null)) {
        return { unknown: "a gem whose name or version isn't a string ci-kit can read" };
      }
      gemfile.names.add(nameKey(name));
      if (options.has("path")) {
        const target = optionString("path");
        if (options.has("glob")) {
          // `glob:` picks a gemspec below the path, which may not be the one ci-kit reads.
          return { unknown: "a gem path: with a glob: ci-kit doesn't resolve" };
        }
        if (target === null) {
          return { unknown: "a gem path: that isn't a string ci-kit can read" };
        }
        const reason = pointAt(target, "gem path:");
        if (reason !== null) {
          return { unknown: reason };
        }
        gemfile.pathGems.push({ dir: gemfile.points[gemfile.points.length - 1], name });
      }
    } else if (call === "gemspec") {
      const target = options.has("path") ? optionString("path") : ".";
      if (positional.length > 0 || target === null || options.has("glob") || optionString("name") === null) {
        return { unknown: "a gemspec call ci-kit can't read" };
      }
      const reason = pointAt(target, "gemspec path:");
      if (reason !== null) {
        return { unknown: reason };
      }
      // Bundler selects the gemspec with the name given, or the one there: it must be the one
      // ci-kit reads, and no other below it.
      gemfile.pathGems.push({
        dir: gemfile.points[gemfile.points.length - 1],
        name: options.has("name") ? optionString("name") : null,
      });
    } else if (call === "path") {
      if (positional.length !== 1 || positional[0] === null || options.has("glob")) {
        return { unknown: "a path block ci-kit can't read" };
      }
      const target = resolveRel(dir, positional[0]);
      if (target === null || !isPlainDir(target)) {
        return {
          unknown: `the path ${JSON.stringify(positional[0])} isn't a directory in the repository ci-kit can read`,
        };
      }
      gemfile.blocks.push(target);
    } else {
      const target = positional.length === 1 && positional[0] !== null ? resolveRel(dir, positional[0]) : null;
      if (target === null) {
        return { unknown: "an eval_gemfile ci-kit can't read" };
      }
      if (active.has(target)) {
        // Bundler would evaluate it again, without end: a Gemfile ci-kit can't read.
        return {
          unknown: `eval_gemfile ${JSON.stringify(positional[0])} evaluates a file that is still being evaluated`,
        };
      }
      if (seen.has(target)) {
        continue;
      }
      if (depth >= MAX_EVAL_DEPTH) {
        return { unknown: "eval_gemfile nests too deep" };
      }
      const inner = readGemfile(reader, target, depth + 1, seen, active);
      if (!inner.gemfile) {
        return {
          unknown: inner.absent
            ? `no file where eval_gemfile ${JSON.stringify(positional[0])} points`
            : `${target}: ${inner.unknown}`,
        };
      }
      inner.gemfile.names.forEach((name) => gemfile.names.add(name));
      gemfile.points.push(...inner.gemfile.points);
      gemfile.pathGems.push(...inner.gemfile.pathGems);
      gemfile.blocks.push(...inner.gemfile.blocks);
      gemfile.reads.push(target, ...inner.gemfile.reads);
    }
  }
  const required = requiresOf(reader, tokens, path);
  if (required.unknown) {
    return { unknown: required.unknown };
  }
  gemfile.reads.push(...required.reads);
  active.delete(path);
  return { gemfile };
}

/** The gemspecs and Gemfiles directly in `dir`, and the symbolic links named like one. */
function filesIn(reader, dir) {
  const names = reader.listFiles(dir);
  return {
    gemspecs: names.filter((name) => GEMSPEC.test(name)).map((name) => joinPath(dir, name)),
    gemfiles: GEMFILES.filter((name) => names.includes(name)).map((name) => joinPath(dir, name)),
    links: reader
      .listLinks(dir)
      .filter((name) => GEMSPEC.test(name) || GEMFILES.includes(name))
      .map((name) => joinPath(dir, name)),
  };
}

const LISTED_ABSENT = "listed in its directory, but there is no file to read";

/**
 * What a directory holds: `{ gemspec?, gemfile?, unknown: [] }`, where `gemspec` is
 * `{ path, ...readGemspec }` and `gemfile` is `{ path, ...readGemfile }`.
 */
function readDir(reader, dir) {
  const unknown = [];
  let listed;
  try {
    listed = filesIn(reader, dir);
  } catch (error) {
    return { unknown: [{ dir, manifest: dir || ".", reason: `unreadable: ${error.message}` }], listed: false };
  }
  const out = {
    unknown,
    listed: true,
    gemspecFiles: listed.gemspecs.length,
    gemfileFiles: listed.gemfiles.length,
    links: listed.links.length,
  };
  for (const link of listed.links) {
    unknown.push({ dir, manifest: link, reason: "a symbolic link, which ci-kit doesn't follow" });
  }
  if (listed.gemspecs.length > 1) {
    unknown.push({ dir, manifest: listed.gemspecs[1], reason: `${listed.gemspecs[0]} is in the same directory` });
  } else if (listed.gemspecs.length === 1) {
    const read = readGemspec(reader, listed.gemspecs[0]);
    if (!read.gemspec) {
      unknown.push({ dir, manifest: listed.gemspecs[0], reason: read.unknown ?? LISTED_ABSENT });
    } else {
      out.gemspec = { path: listed.gemspecs[0], ...read.gemspec };
    }
  }
  if (listed.gemfiles.length > 1) {
    unknown.push({ dir, manifest: listed.gemfiles[1], reason: `${listed.gemfiles[0]} is in the same directory` });
  } else if (listed.gemfiles.length === 1) {
    const read = readGemfile(reader, listed.gemfiles[0]);
    if (!read.gemfile) {
      unknown.push({ dir, manifest: listed.gemfiles[0], reason: read.unknown ?? LISTED_ABSENT });
    } else {
      out.gemfile = { path: listed.gemfiles[0], ...read.gemfile };
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The adapter.

function detect(reader) {
  let listed;
  try {
    listed = filesIn(reader, "");
  } catch {
    return { detected: false, tools: [], evidence: [] };
  }
  const evidence = [...listed.gemfiles, ...listed.gemspecs, ...listed.links];
  if (evidence.length > 0) {
    for (const file of ["Gemfile.lock", "gems.locked", ".ruby-version"]) {
      if (!tryRead(reader, file).absent) {
        evidence.push(file);
      }
    }
  }
  const detected = evidence.length > 0;
  return { detected, tools: detected ? ["bundler"] : [], evidence };
}

/**
 * A gemspec one directory below `dir` that Bundler could take for the gem `name` in place of the
 * one in `dir` (its default glob reads `*.gemspec` in a path and in each directory directly below
 * it): one of that name, one whose name ci-kit can't read, or a link. A link directly in `dir`
 * may be a directory the glob reads through, so it counts too (a gemspec or Gemfile link there is
 * read, and refused, as `dir`'s own). Null when there is none. Throws when a directory can't be
 * listed.
 */
function nestedGemspec(reader, dir, name) {
  const linked = reader
    .listLinks(dir)
    .find((entry) => !entry.startsWith(".") && !GEMSPEC.test(entry) && !GEMFILES.includes(entry));
  if (linked !== undefined) {
    return `${joinPath(dir, linked)} (a symbolic link, which ci-kit doesn't follow)`;
  }
  for (const child of reader.listDirs(dir).filter((entry) => !entry.startsWith("."))) {
    const listed = filesIn(reader, joinPath(dir, child));
    const link = listed.links.find((path) => GEMSPEC.test(path));
    if (link !== undefined) {
      return link;
    }
    for (const path of listed.gemspecs) {
      const read = readGemspec(reader, path);
      if (read.absent || !read.gemspec || nameKey(read.gemspec.name) === name) {
        return path;
      }
    }
  }
  return null;
}

/** The directories a `path` block offers: `dir`, the directories in it and those one level further, skipping dot directories. */
function blockDirs(reader, dir) {
  const below = (parent) =>
    reader
      .listDirs(parent)
      .filter((name) => !name.startsWith("."))
      .map((name) => joinPath(parent, name));
  const one = below(dir);
  return [dir, ...one, ...one.flatMap(below)];
}

function components(reader, { include = [] } = {}) {
  const unknown = [];
  const members = expandSources(reader, [["the config's include", include]]);
  unknown.push(...members.unknown);
  const config = tryRead(reader, ".bundle/config");
  if (config.error !== undefined) {
    unknown.push({ dir: "", manifest: ".bundle/config", reason: config.error });
  } else if (config.text !== undefined && /^\s*BUNDLE_GEMFILE\s*:/m.test(config.text)) {
    unknown.push({ dir: "", manifest: ".bundle/config", reason: "BUNDLE_GEMFILE names another Gemfile" });
  }

  // dir → how the config names it: "include" (a gem or an application, required), "glob" (a gem
  // or an application, optional) or null (it may hold nothing); and, apart from that, the first
  // reason a Gemfile gives that it must hold a gemspec.
  const queue = [];
  const named = new Map();
  const needs = new Map();
  const enqueue = (dir, why) => {
    if (!named.has(dir)) {
      queue.push(dir);
      named.set(dir, null);
    }
    if (why === "include" || (why === "glob" && named.get(dir) === null)) {
      named.set(dir, why);
    } else if (why !== null && why !== "glob" && !needs.has(dir)) {
      needs.set(dir, why);
    }
  };
  enqueue("", null);
  members.literal.forEach((dir) => enqueue(dir, "include"));
  members.globbed.forEach((dir) => enqueue(dir, "glob"));

  const found = new Map();
  const outside = [];
  const pathGems = [];
  // Directories read with no gemspec in them: a Gemfile's path requirement on one, which may come
  // after the directory was read, is checked once discovery is done.
  const bare = new Set();
  for (let at = 0; at < queue.length; at++) {
    const dir = queue[at];
    const why = named.get(dir);
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest: dir, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    const read = readDir(reader, dir);
    unknown.push(...read.unknown);
    if (!read.listed) {
      continue;
    }
    if (read.gemspec) {
      found.set(dir, { name: read.gemspec.name, dir, manifest: read.gemspec.path });
    } else if (read.gemspecFiles === 0) {
      const included = why === "include" || why === "glob";
      if (included && read.gemfile && dir !== "") {
        found.set(dir, { name: baseOf(dir), dir, manifest: read.gemfile.path });
      } else if (why === "include" && read.gemfileFiles === 0 && read.links === 0) {
        unknown.push({ dir, manifest: dir, reason: "no gemspec or Gemfile where the config's include points" });
      }
      bare.add(dir);
    }
    if (read.gemfile) {
      if (!found.has(dir)) {
        outside.push({ dir, gemfile: read.gemfile });
      }
      read.gemfile.pathGems.forEach((gem) => pathGems.push({ ...gem, manifest: read.gemfile.path }));
      read.gemfile.points.forEach((target) => enqueue(target, "no gemspec where a Gemfile's path points"));
      for (const block of read.gemfile.blocks) {
        let dirs;
        try {
          dirs = blockDirs(reader, block);
        } catch (error) {
          unknown.push({ dir: block, manifest: read.gemfile.path, reason: `unreadable: ${error.message}` });
          continue;
        }
        const offered = dirs.filter((candidate) => {
          try {
            const listed = filesIn(reader, candidate);
            return listed.gemspecs.length > 0 || listed.links.some((path) => GEMSPEC.test(path));
          } catch {
            return true;
          }
        });
        if (offered.length === 0) {
          unknown.push({ dir: block, manifest: read.gemfile.path, reason: "no gemspec where a path block points" });
        }
        offered.forEach((candidate) => enqueue(candidate, null));
      }
    }
  }
  for (const [dir, why] of needs) {
    if (bare.has(dir)) {
      unknown.push({ dir, manifest: dir, reason: why });
    }
  }
  // A Gemfile no component owns (the root's, when the root has no gemspec) reaches every component
  // that runs with its bundle. A file it evaluates or requires inside a component would count for
  // that component alone in the plan, so ci-kit can't place it. (A root component reaches every
  // component already: each is nested in it.)
  const ownerOf = (path) =>
    [...found.keys()].filter((dir) => dir !== "" && path.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0];
  for (const { dir, gemfile } of outside) {
    for (const path of gemfile.reads) {
      const owner = ownerOf(path);
      if (owner !== undefined) {
        unknown.push({
          dir,
          manifest: gemfile.path,
          reason: `it reads ${path}, inside the component ${owner}, and a change there reaches more than that component`,
        });
      }
    }
  }
  // Bundler takes a path: gem only from a gemspec of that name, compared exactly, in the directory
  // or one below it.
  for (const gem of pathGems) {
    const at = found.get(gem.dir);
    const spec = at !== undefined && GEMSPEC.test(at.manifest) ? at.name : null;
    if (gem.name !== null && spec !== null && spec !== gem.name) {
      unknown.push({
        dir: gem.dir,
        manifest: gem.manifest,
        reason: `the gem ${JSON.stringify(gem.name)} points at ${gem.dir}, whose gemspec names ${JSON.stringify(at.name)}`,
      });
      continue;
    }
    // Below the directory, any case counts: that only finds more candidates.
    const wanted = gem.name ?? spec;
    if (wanted === null) {
      continue;
    }
    let nested;
    try {
      nested = nestedGemspec(reader, gem.dir, nameKey(wanted));
    } catch (error) {
      unknown.push({ dir: gem.dir, manifest: gem.manifest, reason: `unreadable: ${error.message}` });
      continue;
    }
    if (nested !== null) {
      unknown.push({
        dir: gem.dir,
        manifest: gem.manifest,
        reason: `Bundler may take the gem ${JSON.stringify(wanted)} from ${nested}, below ${gem.dir || "."}, which ci-kit doesn't read for it`,
      });
    }
  }
  const list = [...found.values()].sort((a, b) => compare(a.dir, b.dir));
  return { components: list, unknown };
}

function dependencies(reader, found) {
  const byName = new Map();
  for (const component of found) {
    const key = nameKey(component.name);
    byName.set(key, [...(byName.get(key) ?? []), component.dir]);
  }
  const dirs = new Set(found.map((component) => component.dir));
  const holds = (dir, path) => dir === "" || path === dir || path.startsWith(`${dir}/`);
  const ownerOf = (path) => {
    let best;
    for (const dir of dirs) {
      if (holds(dir, path) && (best === undefined || dir.length > best.length)) {
        best = dir;
      }
    }
    return best;
  };
  const edges = [];
  const link = (from, to) => {
    if (to !== undefined && to !== from) {
      edges.push({ from, to });
    }
  };
  for (const component of found) {
    const from = component.dir;
    const read = readDir(reader, from);
    const names = new Set([...(read.gemspec?.dependencies ?? []), ...(read.gemfile?.names ?? [])]);
    for (const name of names) {
      (byName.get(name) ?? []).forEach((to) => link(from, to));
    }
    (read.gemfile?.points ?? []).forEach((target) => link(from, dirs.has(target) ? target : undefined));
    [...(read.gemspec?.reads ?? []), ...(read.gemfile?.reads ?? [])].forEach((path) => link(from, ownerOf(path)));
    for (const other of dirs) {
      if (other !== from && (holds(other, from) || holds(from, other))) {
        link(from, other);
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown: [] };
}

function commands(reader, found) {
  const out = [];
  for (const component of found) {
    const { dir, manifest } = component;
    const gemfile = GEMFILES.map((name) => joinPath(dir, name)).find(
      (path) => path === manifest || !tryRead(reader, path).absent
    );
    const bundle =
      gemfile !== undefined && dir !== "" ? `BUNDLE_GEMFILE=${shellQuote(gemfile)} bundle exec` : "bundle exec";
    // Paths start with ./ so that a name beginning with - is never read as an option.
    const at = shellQuote(`./${dir}`);
    const spec = shellQuote(`./${baseOf(manifest)}`);
    const build = dir === "" ? `gem build ${spec}` : `(cd ${at} && gem build ${spec})`;
    out.push([
      dir,
      {
        ...(GEMSPEC.test(manifest) ? { build } : {}),
        lint: `${bundle} rubocop ${dir === "" ? "." : at}`,
        test: dir === "" ? `${bundle} rake test` : `${bundle} rake -C ${at} test`,
      },
    ]);
  }
  // fromEntries defines each key as the map's own, a directory named __proto__ included.
  return Object.fromEntries(out);
}

export const rubyAdapter = Object.freeze({
  id: "ruby",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["Gemfile", "gems.rb", "*.gemspec"],
    tools: ["bundler", "rubygems"],
    members: ["Gemfile path: and gemspec path:", "path blocks", "eval_gemfile", "root gemspec", "config include"],
    dependencies: [
      "add_dependency, add_runtime_dependency, add_development_dependency",
      "Gemfile gem by name or path",
      "required and evaluated files",
      "nested directories",
    ],
    commands: ["build", "lint", "test"],
  }),
  detect,
  components,
  dependencies,
  commands,
});
