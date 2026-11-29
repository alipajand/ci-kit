/**
 * A static evaluator for the GitHub Actions expression subset that concurrency groups use, so lint
 * can tell what a group evaluates to for a given event without running it.
 *
 * Supported: literals (single-quoted strings, numbers, `true`, `false`, `null`), context
 * references (`a.b.c`, `a['b']`), `!`, `==`, `!=`, `&&`, `||` with GitHub's truthiness and
 * value-returning semantics, parentheses, `format()` and `join()`. Anything else (another
 * operator or function, `*` filters, double-quoted strings) is an error, and so is any decision
 * that hangs on a value the caller's context doesn't know: the truthiness of an opaque value, or
 * a comparison with one. Callers treat an error as "can't tell", never as a pass.
 *
 * Values are abstract:
 * - `{ kind: "literal", value }`: a known string, number, boolean or null.
 * - `{ kind: "unique" }`: an unknown, non-empty string that differs for every run (a commit SHA).
 * - `{ kind: "opaque" }`: an unknown value: it may be the same for every run, and may be empty.
 * - `{ kind: "text", unique, nonEmpty }`: a string built from known and unknown parts.
 */

export const literal = (value) => ({ kind: "literal", value });
export const UNIQUE = Object.freeze({ kind: "unique" });
export const OPAQUE = Object.freeze({ kind: "opaque" });

const FUNCTIONS = new Set(["format", "join"]);

class ExpressionError extends Error {}

/** Splits a `${{ }}` template into literal text and expression sources; `}}` inside a string is text. */
function splitTemplate(text) {
  const segments = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("${{", at);
    if (open === -1) {
      segments.push({ text: text.slice(at) });
      break;
    }
    if (open > at) {
      segments.push({ text: text.slice(at, open) });
    }
    let i = open + 3;
    let quoted = false;
    for (; i < text.length; i++) {
      if (text[i] === "'") {
        quoted = !quoted;
      } else if (!quoted && text.startsWith("}}", i)) {
        break;
      }
    }
    if (i >= text.length) {
      throw new ExpressionError("a `${{` with no closing `}}`");
    }
    segments.push({ expression: text.slice(open + 3, i) });
    at = i + 2;
  }
  return segments;
}

// Number literals: JSON's forms and short `0x` hex, whose value the runner's parser gives the same.
// Any other number-like token (`0o10`, `.5`, `1.`, `+1`, `0X1F`, `01`) is an error, not a guess.
// Only ASCII white space separates tokens: other white space (NBSP, a BOM) is an error, since the
// runner's lexer and JavaScript's `\s` don't agree on it.
const TOKEN =
  /[\t\n\v\f\r ]*(?:(?<string>'(?:[^']|'')*')|(?<number>0x[0-9a-fA-F]{1,7}|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.])|(?<ident>[A-Za-z_][\w-]*)|(?<op>==|!=|&&|\|\||[!().,[\]])|(?<other>[^\t\n\v\f\r ]))/gy;

function tokenize(source) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  let match;
  while (TOKEN.lastIndex < source.length && (match = TOKEN.exec(source))) {
    const { string, number, ident, op, other } = match.groups;
    if (other !== undefined) {
      throw new ExpressionError(other === '"' ? "a double-quoted string" : "syntax ci-kit doesn't evaluate");
    }
    if (string !== undefined) {
      tokens.push({ type: "string", value: string.slice(1, -1).replaceAll("''", "'") });
    } else if (number !== undefined) {
      tokens.push({ type: "number", value: Number(number) });
    } else if (ident !== undefined) {
      tokens.push({ type: "ident", value: ident });
    } else if (op !== undefined) {
      tokens.push({ type: "op", value: op });
    }
  }
  return tokens;
}

/** Parses tokens into a tree; throws on anything outside the subset. */
function parse(source) {
  const tokens = tokenize(source);
  let at = 0;
  const peek = (value) => tokens[at]?.type === "op" && tokens[at].value === value;
  const expect = (value) => {
    if (!peek(value)) {
      throw new ExpressionError("syntax ci-kit doesn't evaluate");
    }
    at++;
  };
  const binary = (next, ops) => () => {
    let left = next();
    while (ops.some(peek)) {
      const op = tokens[at++].value;
      left = { type: "binary", op, left, right: next() };
    }
    return left;
  };
  const primary = () => {
    const token = tokens[at++];
    if (!token) {
      throw new ExpressionError("an incomplete expression");
    }
    if (token.type === "string" || token.type === "number") {
      return { type: "literal", value: token.value };
    }
    if (token.type === "op" && token.value === "(") {
      const inner = or();
      expect(")");
      return inner;
    }
    if (token.type === "op" && token.value === "!") {
      return { type: "not", operand: primary() };
    }
    if (token.type !== "ident") {
      throw new ExpressionError("syntax ci-kit doesn't evaluate");
    }
    if (["true", "false", "null"].includes(token.value)) {
      return { type: "literal", value: JSON.parse(token.value) };
    }
    if (peek("(")) {
      const name = token.value.toLowerCase();
      if (!FUNCTIONS.has(name)) {
        throw new ExpressionError(`the function \`${token.value}()\`, which ci-kit doesn't evaluate`);
      }
      at++;
      const args = [];
      if (!peek(")")) {
        args.push(or());
        while (peek(",")) {
          at++;
          args.push(or());
        }
      }
      expect(")");
      return { type: "call", name, args };
    }
    const path = [token.value.toLowerCase()];
    for (;;) {
      if (peek(".")) {
        at++;
        const property = tokens[at++];
        if (property?.type !== "ident") {
          throw new ExpressionError("a property ci-kit doesn't evaluate (a `*` filter, say)");
        }
        path.push(property.value.toLowerCase());
      } else if (peek("[")) {
        at++;
        const index = tokens[at++];
        if (index?.type !== "string") {
          throw new ExpressionError("an index ci-kit doesn't evaluate");
        }
        path.push(index.value.toLowerCase());
        expect("]");
      } else {
        return { type: "context", path };
      }
    }
  };
  const equality = binary(primary, ["==", "!="]);
  const and = binary(equality, ["&&"]);
  const or = binary(and, ["||"]);
  const tree = or();
  if (at !== tokens.length) {
    throw new ExpressionError("syntax ci-kit doesn't evaluate");
  }
  return tree;
}

/** GitHub's truthiness, or undefined when the value isn't known. */
export function truthy(value) {
  switch (value.kind) {
    case "literal":
      return !(
        value.value === false ||
        value.value === null ||
        value.value === "" ||
        value.value === 0 ||
        Number.isNaN(value.value)
      );
    case "unique":
      return true;
    case "text":
      return value.nonEmpty ? true : undefined;
    default:
      return undefined;
  }
}

/**
 * A string as the runner's `ParseNumber` reads it (actions/runner, ExpressionUtility.cs): trimmed;
 * empty is 0; then .NET `Double.TryParse` with a sign, a decimal point and an exponent; then
 * `0x` hex and `0o` octal as an Int32; then `Infinity` and `-Infinity`; anything else is NaN.
 * Only forms whose result is certain are modelled: ASCII text, hex up to 7 digits and octal up
 * to 10 (no two's-complement wrap), and NaN only for text with a character no accepted form has
 * (`_`, `/`, `:`, a space inside). Anything else throws, so a comparison that hangs on it is a
 * finding, never a guess.
 */
function parseNumber(string) {
  if (/[^\x00-\x7f]/.test(string)) {
    throw new ExpressionError("a comparison that converts non-ASCII text to a number");
  }
  const text = string.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, "");
  if (text === "") {
    return 0;
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    return Number(text);
  }
  if (/^0x[0-9a-fA-F]{1,7}$/.test(text)) {
    return parseInt(text.slice(2), 16);
  }
  if (/^0o[0-7]{1,10}$/.test(text)) {
    return parseInt(text.slice(2), 8);
  }
  if (text === "Infinity" || text === "-Infinity") {
    return text === "Infinity" ? Infinity : -Infinity;
  }
  if (/[^0-9A-Za-z.+-]/.test(text)) {
    return NaN;
  }
  throw new ExpressionError("a comparison that converts text to a number in a form ci-kit doesn't model");
}

/** The runner's number coercion for a comparison of mixed types. */
function toNumber(value) {
  if (value === null || value === false) {
    return 0;
  }
  if (value === true) {
    return 1;
  }
  return typeof value === "number" ? value : parseNumber(value);
}

/**
 * The runner's `==` on two known values: strings compare ignoring case, other mixed types as
 * numbers. Case folding is certain only for ASCII, so unequal text with anything else throws.
 */
function looselyEqual(a, b) {
  if (typeof a === "string" && typeof b === "string") {
    if (a === b) {
      return true;
    }
    if (/[^\x00-\x7f]/.test(a + b)) {
      throw new ExpressionError("a comparison of non-ASCII text");
    }
    return a.toLowerCase() === b.toLowerCase();
  }
  if (a === null && b === null) {
    return true;
  }
  if (typeof a === typeof b && typeof a === "boolean") {
    return a === b;
  }
  return toNumber(a) === toNumber(b);
}

/** A value as text: what `format()` and a template make of it. */
function concat(parts) {
  if (parts.every((part) => part.kind === "literal")) {
    return literal(parts.map((part) => textOf(part.value)).join(""));
  }
  return {
    kind: "text",
    unique: parts.some((part) => part.kind === "unique" || (part.kind === "text" && part.unique)),
    nonEmpty: parts.some(
      (part) =>
        part.kind === "unique" ||
        (part.kind === "text" && part.nonEmpty) ||
        (part.kind === "literal" && textOf(part.value) !== "")
    ),
  };
}

/**
 * A known value as text. A number's text depends on the runner's number format, which is certain
 * only for an integer below 1e15 (and not -0), so any other number throws.
 */
function textOf(value) {
  if (typeof value === "number" && !(Number.isInteger(value) && Math.abs(value) < 1e15 && !Object.is(value, -0))) {
    throw new ExpressionError("a number ci-kit can't turn into text");
  }
  return value === null ? "" : String(value);
}

function decide(value, what) {
  const known = truthy(value);
  if (known === undefined) {
    throw new ExpressionError(`${what} on a value ci-kit can't know`);
  }
  return known;
}

function evaluateNode(node, resolve) {
  switch (node.type) {
    case "literal":
      return literal(node.value);
    case "context":
      return resolve(node.path);
    case "not":
      return literal(!decide(evaluateNode(node.operand, resolve), "`!`"));
    case "binary": {
      const left = evaluateNode(node.left, resolve);
      if (node.op === "&&") {
        return decide(left, "`&&`") ? evaluateNode(node.right, resolve) : left;
      }
      if (node.op === "||") {
        return decide(left, "`||`") ? left : evaluateNode(node.right, resolve);
      }
      const right = evaluateNode(node.right, resolve);
      if (left.kind !== "literal" || right.kind !== "literal") {
        throw new ExpressionError(`\`${node.op}\` on a value ci-kit can't know`);
      }
      const equal = looselyEqual(left.value, right.value);
      return literal(node.op === "==" ? equal : !equal);
    }
    case "call":
      return node.name === "format" ? format(node.args, resolve) : join(node.args, resolve);
  }
  throw new ExpressionError("syntax ci-kit doesn't evaluate");
}

/** `format('{0}-{1}', a, b)`, with `{{` and `}}` as braces. The format string must be known. */
function format(args, resolve) {
  const [first, ...rest] = args.map((arg) => evaluateNode(arg, resolve));
  if (first?.kind !== "literal" || typeof first.value !== "string") {
    throw new ExpressionError("`format()` with a format string ci-kit can't know");
  }
  const parts = [];
  // `{0}` and `{12}` only: a placeholder with a leading zero, a space or a format is an error.
  const pattern = /\{\{|\}\}|\{(0|[1-9]\d*)\}|[{}]/g;
  let at = 0;
  for (const match of first.value.matchAll(pattern)) {
    parts.push(literal(first.value.slice(at, match.index)));
    at = match.index + match[0].length;
    if (match[0] === "{{" || match[0] === "}}") {
      parts.push(literal(match[0][0]));
    } else if (match[1] === undefined) {
      throw new ExpressionError("`format()` with a brace that isn't `{N}`, `{{` or `}}`");
    } else if (Number(match[1]) >= rest.length) {
      throw new ExpressionError("`format()` with a placeholder that has no argument");
    } else {
      parts.push(rest[Number(match[1])]);
    }
  }
  parts.push(literal(first.value.slice(at)));
  return concat(parts);
}

/**
 * `join(value, separator)`: on a string, the string itself, with what is known about it; on an
 * opaque value (possibly an array), unknown.
 */
function join(args, resolve) {
  if (args.length < 1 || args.length > 2) {
    throw new ExpressionError("`join()` with the wrong number of arguments");
  }
  const [value] = args.map((arg) => evaluateNode(arg, resolve));
  if (value.kind === "literal") {
    return literal(textOf(value.value));
  }
  return value.kind === "opaque" ? OPAQUE : concat([value]);
}

/**
 * Evaluates a value with `${{ }}` expressions (a concurrency group, say). `resolve(path)` gives a
 * context reference's value, with each name lowercased. Returns `{ value }`, or `{ error }`
 * naming what couldn't be evaluated. A template without `${{` is a literal string.
 */
export function evaluateTemplate(text, resolve) {
  try {
    const segments = splitTemplate(text);
    const values = segments.map((segment) =>
      "text" in segment ? literal(segment.text) : evaluateNode(parse(segment.expression), resolve)
    );
    return { value: values.length === 1 ? values[0] : concat(values) };
  } catch (error) {
    if (error instanceof ExpressionError) {
      return { error: error.message };
    }
    throw error;
  }
}

/** Whether a value is certain to differ for every run. */
export const isUnique = (value) => value.kind === "unique" || (value.kind === "text" && value.unique);
