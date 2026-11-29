/**
 * A strict reader for the block-style YAML subset Compose files are written in, for the `docker`
 * adapter. It never guesses: what it can't read either fails the whole file (`{ error }`) or reads
 * as an opaque value (`{ [OPAQUE]: why }`) that the adapter refuses wherever it needs the value.
 *
 * Read: block mappings and sequences, plain, single-quoted and double-quoted scalars on one line,
 * one-line flow sequences and mappings of scalars, comments, an anchor before a value (`&name`,
 * which only labels it), and a leading `---`.
 *
 * Opaque: an alias (`*name`) or a tag (`!x`), as a block value or a flow collection's entry, a
 * block scalar (`|`, `>`), and a nested flow collection. A merge key (`<<`) is kept under its
 * name, so the adapter can see that a mapping takes keys from elsewhere.
 *
 * An error: a tab in indentation, a second document (a second `---`, even after an empty one), a
 * directive, a complex key (`?`), a duplicate key, an alias, tag or anchor as a flow mapping key,
 * a quoted scalar or flow collection spanning lines, a multi-line plain scalar, a double-quoted
 * escape it doesn't know, or indentation that doesn't fit.
 */

/** The key under which an opaque value says why it is opaque. */
export const OPAQUE = Symbol("opaque YAML");

const opaque = (why) => ({ [OPAQUE]: why });
export const isOpaque = (value) => value !== null && typeof value === "object" && OPAQUE in value;

const ESCAPES = { 0: "\0", t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\", "/": "/", " ": " ", e: "\x1b", b: "\b" };

class YamlError extends Error {}
const fail = (line, why) => {
  throw new YamlError(`line ${line + 1}: ${why}`);
};

/** A double-quoted scalar's text (without the quotes), decoded. */
function decodeDouble(body, line) {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      out += body[i];
      continue;
    }
    const next = body[++i];
    if (next === "x" || next === "u" || next === "U") {
      const size = { x: 2, u: 4, U: 8 }[next];
      const hex = body.slice(i + 1, i + 1 + size);
      if (!new RegExp(`^[0-9A-Fa-f]{${size}}$`).test(hex)) {
        fail(line, "a double-quoted escape that isn't hexadecimal");
      }
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        fail(line, "a double-quoted escape that isn't a character");
      }
      out += String.fromCodePoint(code);
      i += size;
    } else if (next !== undefined && Object.hasOwn(ESCAPES, next)) {
      out += ESCAPES[next];
    } else {
      fail(line, "a double-quoted escape ci-kit doesn't read");
    }
  }
  return out;
}

/** The end (exclusive) of the quoted scalar starting at `from`, or -1 when it isn't closed. */
function quoteEnd(text, from) {
  const quote = text[from];
  for (let i = from + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === "\\") {
      i++;
    } else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") {
        i++;
      } else {
        return i + 1;
      }
    }
  }
  return -1;
}

/** `text` without a trailing comment (a `#` after whitespace, outside quotes), trimmed at the end. */
function stripComment(text, line) {
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if ((char === '"' || char === "'") && (i === 0 || /[\s[{,:]/.test(text[i - 1]))) {
      const end = quoteEnd(text, i);
      if (end === -1) {
        fail(line, "a quoted scalar that isn't closed on its line");
      }
      i = end - 1;
    } else if (char === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

/** A scalar written on one line: plain, single- or double-quoted. */
function scalar(text, line) {
  if (text.startsWith('"') || text.startsWith("'")) {
    const end = quoteEnd(text, 0);
    if (end !== text.length) {
      fail(line, "text after a quoted scalar");
    }
    const body = text.slice(1, -1);
    return text[0] === '"' ? decodeDouble(body, line) : body.replace(/''/g, "'");
  }
  if (/^[%@`]/.test(text)) {
    fail(line, `a plain scalar can't start with ${text[0]}`);
  }
  if (/:(\s|$)/.test(text)) {
    fail(line, "a mapping inside a plain scalar");
  }
  return text;
}

/** Splits a flow collection's body at commas outside quotes; null when it nests a collection. */
function flowItems(body, line) {
  const items = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char === '"' || char === "'") {
      const end = quoteEnd(body, i);
      if (end === -1) {
        fail(line, "a quoted scalar that isn't closed on its line");
      }
      i = end - 1;
    } else if ("[]{}".includes(char)) {
      return null;
    } else if (char === ",") {
      items.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = body.slice(start).trim();
  if (last !== "") {
    items.push(last);
  }
  if (items.some((item) => item === "")) {
    fail(line, "an empty entry in a flow collection");
  }
  return items;
}

/**
 * A flow collection's entry, read as a block value would be: an anchor only labels it, an alias
 * or a tag is opaque, and nothing, `~` or `null` is null. A quoted `"*x"` or `"null"` stays a string.
 */
function flowScalar(text, line) {
  let value = text;
  if (value.startsWith("&")) {
    const anchor = value.match(/^&[^\s[\]{},]+(?:\s+|$)/);
    if (!anchor) {
      fail(line, "an anchor ci-kit can't read");
    }
    value = value.slice(anchor[0].length);
  }
  if (value === "") {
    return null;
  }
  if (value.startsWith("*")) {
    return opaque("an alias");
  }
  if (value.startsWith("!")) {
    return opaque("a tag");
  }
  if (value === "~" || value === "null" || value === "Null" || value === "NULL") {
    return null;
  }
  return scalar(value, line);
}

/** A value written after `key:` or `- ` on one line ("" when nothing follows). */
function inlineValue(text, line) {
  let value = text;
  if (value.startsWith("&")) {
    const anchor = value.match(/^&[^\s[\]{},]+(?:\s+|$)/);
    if (!anchor) {
      fail(line, "an anchor ci-kit can't read");
    }
    value = value.slice(anchor[0].length);
  }
  if (value === "") {
    return { nested: true };
  }
  if (value.startsWith("*")) {
    return { value: opaque("an alias") };
  }
  if (value.startsWith("!")) {
    return { value: opaque("a tag") };
  }
  if (value.startsWith("|") || value.startsWith(">")) {
    return { block: true };
  }
  if (value.startsWith("[") || value.startsWith("{")) {
    const close = value.startsWith("[") ? "]" : "}";
    if (!value.endsWith(close)) {
      fail(line, "a flow collection that isn't closed on its line");
    }
    const items = flowItems(value.slice(1, -1), line);
    if (items === null) {
      return { value: opaque("a nested flow collection") };
    }
    if (close === "]") {
      return { value: items.map((item) => flowScalar(item, line)) };
    }
    const map = Object.create(null);
    for (const item of items) {
      const colon = item.search(/:(\s|$)/);
      if (colon === -1) {
        fail(line, "a flow mapping entry without a value");
      }
      const keyText = item.slice(0, colon).trim();
      if (/^[*!&]/.test(keyText)) {
        fail(line, "an alias, tag or anchor as a flow mapping key");
      }
      const key = scalar(keyText, line);
      if (Object.hasOwn(map, key)) {
        fail(line, `the key ${JSON.stringify(key)} is given twice`);
      }
      map[key] = flowScalar(item.slice(colon + 1).trim(), line);
    }
    return { value: map };
  }
  if (value === "~" || value === "null" || value === "Null" || value === "NULL") {
    return { value: null };
  }
  return { value: scalar(value, line) };
}

/** Where a block mapping key's colon is, outside quotes; -1 when the line isn't `key: ...`. */
function keyColon(text, line) {
  let i = 0;
  if (text.startsWith('"') || text.startsWith("'")) {
    i = quoteEnd(text, 0);
    if (i === -1) {
      fail(line, "a quoted key that isn't closed on its line");
    }
    return text[i] === ":" && (i + 1 === text.length || /\s/.test(text[i + 1])) ? i : -1;
  }
  const match = text.match(/:(\s|$)/);
  return match ? match.index : -1;
}

/**
 * The YAML document in `text` as plain values (objects without a prototype, arrays, strings and
 * null, with opaque values where it can't read one): `{ value }`, or `{ error }` saying why the
 * file can't be read.
 */
export function readYaml(text) {
  const lines = [];
  let marked = false;
  const raw = text.replace(/^﻿/, "").split(/\r?\n/);
  for (let index = 0; index < raw.length; index++) {
    const source = raw[index];
    const indentText = source.match(/^[ \t]*/)[0];
    const rest = source.slice(indentText.length);
    if (rest === "" || rest.startsWith("#")) {
      continue;
    }
    if (indentText.includes("\t")) {
      return { error: `line ${index + 1}: a tab in indentation` };
    }
    if (indentText === "" && (rest === "---" || rest.startsWith("--- "))) {
      if (lines.length > 0 || marked) {
        return { error: `line ${index + 1}: a second document` };
      }
      marked = true;
      if (stripCommentSafe(rest.slice(3)) !== "") {
        return { error: `line ${index + 1}: content after ---` };
      }
      continue;
    }
    if (indentText === "" && (rest === "..." || rest.startsWith("%"))) {
      return { error: `line ${index + 1}: a directive or document end` };
    }
    lines.push({ index, indent: indentText.length, source, text: rest });
  }
  let at = 0;

  // A block scalar's lines: every following line indented more than `parent`.
  const skipBlock = (parent) => {
    while (at < lines.length && lines[at].indent > parent) {
      at++;
    }
    // Blank and comment lines inside the block were dropped above; that doesn't matter here, since
    // the block's text is never read.
  };

  const parseValue = (inline, parentIndent, line) => {
    if (inline.block) {
      skipBlock(parentIndent);
      return opaque("a block scalar");
    }
    if (!inline.nested) {
      if (at < lines.length && lines[at].indent > parentIndent) {
        fail(lines[at].index, "a value that continues on the next line");
      }
      return inline.value;
    }
    if (at >= lines.length || lines[at].indent < parentIndent) {
      return null;
    }
    // A block sequence may sit at its key's own indent.
    if (lines[at].indent === parentIndent) {
      return /^-(\s|$)/.test(lines[at].text) ? parseNode(parentIndent, true) : null;
    }
    return parseNode(lines[at].indent, false);
  };

  const parseNode = (indent, sequenceOnly) => {
    const first = lines[at];
    if (/^-(\s|$)/.test(first.text)) {
      const items = [];
      while (at < lines.length && lines[at].indent === indent && /^-(\s|$)/.test(lines[at].text)) {
        const entry = lines[at];
        const body = stripComment(entry.text.slice(1), entry.index).trimStart();
        const offset = entry.text.length - entry.text.slice(1).trimStart().length;
        if (/^-(\s|$)/.test(body)) {
          fail(entry.index, "a sequence inside a sequence entry");
        }
        if (body !== "" && keyColon(body, entry.index) !== -1 && !/^[[{&*!|>]/.test(body)) {
          // `- key: value`, a mapping whose keys sit at the entry's text column.
          lines[at] = { ...entry, indent: entry.indent + offset, text: entry.text.slice(offset) };
          items.push(parseNode(entry.indent + offset, false));
          continue;
        }
        at++;
        items.push(parseValue(inlineValue(body, entry.index), indent, entry.index));
      }
      return items;
    }
    if (sequenceOnly) {
      return null;
    }
    const map = Object.create(null);
    while (at < lines.length && lines[at].indent === indent) {
      const entry = lines[at];
      if (/^-(\s|$)/.test(entry.text)) {
        fail(entry.index, "a sequence entry where a mapping key belongs");
      }
      if (entry.text.startsWith("?")) {
        fail(entry.index, "a complex key");
      }
      const text = stripComment(entry.text, entry.index);
      const colon = keyColon(text, entry.index);
      if (colon === -1) {
        fail(entry.index, "a line that isn't `key: value`");
      }
      const key = scalar(text.slice(0, colon).trim(), entry.index);
      if (Object.hasOwn(map, key)) {
        fail(entry.index, `the key ${JSON.stringify(key)} is given twice`);
      }
      at++;
      map[key] = parseValue(inlineValue(text.slice(colon + 1).trim(), entry.index), indent, entry.index);
    }
    if (at < lines.length && lines[at].indent > indent) {
      fail(lines[at].index, "indentation that doesn't fit");
    }
    return map;
  };

  try {
    if (lines.length === 0) {
      return { value: null };
    }
    if (lines[0].indent !== 0) {
      fail(lines[0].index, "the document doesn't start at the first column");
    }
    const value = parseNode(0, false);
    if (at < lines.length) {
      fail(lines[at].index, "indentation that doesn't fit");
    }
    return { value };
  } catch (error) {
    if (error instanceof YamlError) {
      return { error: error.message };
    }
    throw error;
  }
}

function stripCommentSafe(text) {
  try {
    return stripComment(text, 0).trim();
  } catch {
    return text.trim();
  }
}
