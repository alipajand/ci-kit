/**
 * A deliberately small reader for GitHub Actions workflow files: enough structure for the lint
 * rules (top-level keys, triggers, jobs and their keys, `uses:` lines and steps), with line numbers.
 * It is not a YAML parser. It expects block-style YAML with consistent indentation, as Prettier
 * and every GitHub example write it; anchors, aliases and flow-style mappings for jobs are not
 * read. A file it can't read yields no jobs, and the plan-wiring rules then report the missing
 * jobs rather than passing silently.
 */

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === "" || line.trimStart().startsWith("#");
const unquote = (key) => key.replace(/^["']|["']$/g, "");
const stripComment = (value) => value.replace(/\s+#.*$/, "").trim();
const KEY = /^("[^"]+"|'[^']+'|[A-Za-z_][\w.-]*):(?:\s+(.*))?$/;

/**
 * A file's lines, split at YAML 1.2's line breaks (LF, CRLF and a lone CR) after a leading byte
 * order mark, so a CRLF file reads as its LF copy does and a lone CR can't hide a key.
 */
export const splitLines = (text) => text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);

// Characters YAML parsers disagree on: C0 and C1 controls (YAML 1.2 forbids them) and NEL, LS and
// PS (line breaks in YAML 1.1, text in 1.2), and a byte order mark after the start.
const STRAY = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]/;

/** The first line (0-based) holding a character YAML parsers read differently, or -1. */
export const strayLine = (lines) => lines.findIndex((line) => STRAY.test(line));

/** Keys at `indent` within lines[start, end): name → { line (0-based), value }. */
function keysAt(lines, start, end, indent) {
  const keys = new Map();
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (isBlank(line) || indentOf(line) !== indent) {
      continue;
    }
    const match = line.trimStart().match(KEY);
    if (!match) {
      continue;
    }
    const rest = [];
    let j = i + 1;
    // A list may sit at its key's own indentation (`steps:` then `- run: x` below it).
    const compact = (line) => !match[2] && indentOf(line) === indent && /^-(?:\s|$)/.test(line.trimStart());
    while (j < end && (isBlank(lines[j]) || indentOf(lines[j]) > indent || compact(lines[j]))) {
      rest.push(lines[j]);
      j++;
    }
    while (rest.length > 0 && isBlank(rest[rest.length - 1])) {
      rest.pop();
    }
    keys.set(unquote(match[1]), {
      line: i,
      end: j,
      inline: stripComment(match[2] ?? ""),
      block: rest.join("\n"),
    });
  }
  return keys;
}

/** The first indent used below lines[start], within [start, end). */
function childIndent(lines, start, end) {
  for (let i = start; i < end; i++) {
    if (!isBlank(lines[i])) {
      return indentOf(lines[i]);
    }
  }
  return -1;
}

/** A key's whole value as one string: the inline part and any continuation lines. */
export const valueOf = (entry) => (entry ? [entry.inline, entry.block].filter(Boolean).join("\n").trim() : "");

/** The job ids in a `needs:` value: a scalar, a flow list (one or many lines) or a block list. */
export function needsList(entry) {
  if (!entry) {
    return [];
  }
  const text = valueOf(entry)
    .split("\n")
    .map((line) => stripComment(line))
    .join("\n");
  if (text.startsWith("[")) {
    return text
      .replace(/^\[|\]$/g, "")
      .split(/[,\n]/)
      .map((item) => unquote(item.trim()))
      .filter(Boolean);
  }
  if (entry.inline) {
    return [unquote(entry.inline)];
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => unquote(line.slice(2).trim()));
}

/**
 * @param {string} text
 * @returns {{ lines: string[], top: Map<string, object>, triggers: Set<string>,
 *   triggerTypes: Map<string, string[]>, jobs: { id: string, line: number, keys: Map<string, object>,
 *   start: number, end: number }[] }}
 */
export function readWorkflow(text) {
  const lines = splitLines(text);
  const top = keysAt(lines, 0, lines.length, 0);
  // YAML 1.1 reads a bare `on` key as `true`; GitHub accepts both spellings. Another case of
  // either is read too, so a trigger is never missed.
  const on = top.get("on") ?? top.get("true") ?? [...top].find(([name]) => /^(?:on|true)$/i.test(name))?.[1];
  const triggers = new Set();
  const triggerTypes = new Map();
  if (on) {
    if (on.inline.startsWith("[")) {
      for (const name of on.inline.replace(/^\[|\]$/g, "").split(",")) {
        triggers.add(unquote(name.trim()));
      }
    } else if (on.inline) {
      triggers.add(unquote(on.inline));
    } else {
      const indent = childIndent(lines, on.line + 1, on.end);
      if (indent >= 0 && !/^-(?:\s|$)/.test(on.block.trimStart())) {
        for (const [name, entry] of keysAt(lines, on.line + 1, on.end, indent)) {
          triggers.add(name);
          const inner = childIndent(lines, entry.line + 1, entry.end);
          const types = inner >= 0 ? keysAt(lines, entry.line + 1, entry.end, inner).get("types") : null;
          if (types) {
            triggerTypes.set(name, needsList(types));
          }
        }
      } else {
        for (const line of on.block.split("\n")) {
          const item = line.trim();
          if (item.startsWith("- ")) {
            triggers.add(unquote(stripComment(item.slice(2))));
          }
        }
      }
    }
  }

  const jobs = [];
  const jobsEntry = top.get("jobs");
  if (jobsEntry) {
    const jobIndent = childIndent(lines, jobsEntry.line + 1, jobsEntry.end);
    if (jobIndent > 0) {
      const headers = [...keysAt(lines, jobsEntry.line + 1, jobsEntry.end, jobIndent)];
      for (const [id, entry] of headers) {
        const keyIndent = childIndent(lines, entry.line + 1, entry.end);
        jobs.push({
          id,
          line: entry.line,
          start: entry.line,
          end: entry.end,
          inline: entry.inline,
          keys: keyIndent > jobIndent ? keysAt(lines, entry.line + 1, entry.end, keyIndent) : new Map(),
        });
      }
    }
  }
  return { lines, top, on, triggers, triggerTypes, jobs };
}

/**
 * The first line (0-based) in lines[start, end) that the reader can't take at its word as a key
 * of the mapping at `indent`, or -1: a line less indented than the mapping, a line at its
 * indentation that isn't a plain `key:` (`key : x`, `? key`, `<<: *x`, a flow mapping), a
 * double-quoted key with an escape, or a key that repeats another, ignoring case. keysAt skips
 * such a line or keeps only one of the repeats, so a key there could be one GitHub reads.
 * `document` allows a leading `---`, as at the top of a file.
 */
export function unreadableKeyLine(lines, start, end, indent, document = false) {
  const seen = new Set();
  let first = true;
  let listed = false; // the last key has no inline value, so a compact list may follow it
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (isBlank(line)) {
      continue;
    }
    if (document && first && /^---[ \t]*(?:#.*)?$/.test(line)) {
      first = false;
      continue;
    }
    first = false;
    if (indentOf(line) > indent || (listed && indentOf(line) === indent && /^-(?:\s|$)/.test(line.trimStart()))) {
      continue;
    }
    const match = indentOf(line) === indent && /^ *$/.test(line.slice(0, indent)) ? line.trimStart().match(KEY) : null;
    if (!match || (match[1].startsWith('"') && match[1].includes("\\"))) {
      return i;
    }
    const name = unquote(match[1]).toLowerCase();
    if (seen.has(name)) {
      return i;
    }
    seen.add(name);
    listed = !match[2];
  }
  return -1;
}

/**
 * The first line (0-based) of the workflow's top level, its `jobs:` mapping or a job's keys that
 * the reader can't take at its word (unreadableKeyLine), or -1. A `jobs:` value that isn't a block
 * mapping is unreadable at its own line.
 */
export function unreadableStructure(wf) {
  const { lines } = wf;
  const top = unreadableKeyLine(lines, 0, lines.length, 0, true);
  if (top >= 0) {
    return top;
  }
  const jobs = wf.top.get("jobs");
  if (!jobs) {
    return -1;
  }
  if (jobs.inline) {
    return jobs.line;
  }
  const jobIndent = childIndent(lines, jobs.line + 1, jobs.end);
  const within = jobIndent > 0 ? unreadableKeyLine(lines, jobs.line + 1, jobs.end, jobIndent) : -1;
  if (within >= 0) {
    return within;
  }
  for (const job of wf.jobs) {
    const keyIndent = childIndent(lines, job.line + 1, job.end);
    const line = keyIndent > jobIndent ? unreadableKeyLine(lines, job.line + 1, job.end, keyIndent) : -1;
    if (line >= 0) {
      return line;
    }
  }
  return -1;
}

/**
 * Why `job` isn't plain block YAML this reader can take at its word, or "" when it is: a job that
 * is an alias or a flow mapping (`result: *gate`), a merge key (`<<: *defaults`), or an alias in
 * its `needs`. Such a job reads as fewer keys or needs than it has.
 */
export function unreadableJob(wf, job) {
  if (job.inline) {
    return `job \`${job.id}\` is \`${job.inline}\`, not a block mapping`;
  }
  if (wf.lines.slice(job.line + 1, job.end).some((line) => /^\s*(?:-\s+)?<<\s*:/.test(line))) {
    return `job \`${job.id}\` uses a merge key`;
  }
  if (/(^|[\s,[-])\*\S/.test(valueOf(job.keys.get("needs")))) {
    return `the needs of job \`${job.id}\` use an alias`;
  }
  return "";
}

/** Every `uses:` line: { line (0-based), ref }. */
export function usesLines(lines) {
  const found = [];
  lines.forEach((line, i) => {
    const match = line.match(/^\s*(?:-\s+)?uses:\s*["']?([^\s"'#]+)/);
    if (match) {
      found.push({ line: i, ref: match[1] });
    }
  });
  return found;
}

/** The lines of the step holding lines[index]: from its `- ` line to the next step or less indent. */
export function stepAround(lines, index) {
  let start = index;
  while (start > 0 && !lines[start].trimStart().startsWith("- ")) {
    start--;
  }
  const dash = indentOf(lines[start]);
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (!isBlank(line) && (indentOf(line) < dash || (indentOf(line) === dash && line.trimStart().startsWith("- ")))) {
      break;
    }
    if (!isBlank(line) && indentOf(line) === dash) {
      break;
    }
    end++;
  }
  return lines.slice(start, end);
}

/** Whether a value that opens a quote (`"…` or `'…`) closes it on the same line. */
function closesQuote(value) {
  const quote = value[0];
  for (let i = 1; i < value.length; i++) {
    if (quote === '"' && value[i] === "\\") {
      i++;
    } else if (value[i] === quote) {
      if (quote === "'" && value[i + 1] === "'") {
        i++;
      } else {
        return true;
      }
    }
  }
  return false;
}

/**
 * The keys of the step holding lines[index], read only at the step's own key indentation, so
 * text inside a block or multi-line scalar (a `name: |`, say) is never taken for a key. Null when
 * a quoted value runs past its line: its continuation could put text at that indentation, and a
 * caller must then treat the step as unreadable, never as a harmless one.
 */
export function stepFields(lines, index) {
  let start = index;
  while (start > 0 && !lines[start].trimStart().startsWith("- ")) {
    start--;
  }
  const lead = lines[start].match(/^\s*-\s+/)?.[0].length;
  if (lead === undefined) {
    return null;
  }
  const own = lines.slice();
  own[start] = " ".repeat(lead) + lines[start].slice(lead);
  const keys = keysAt(own, start, start + stepAround(lines, start).length, lead);
  for (const entry of keys.values()) {
    const value = own[entry.line].slice(own[entry.line].indexOf(":") + 1).trim();
    if (/^["']/.test(value) && !closesQuote(value)) {
      return null;
    }
  }
  return keys;
}

/** The keys under a step field (its `with:` inputs, say), read the same way; empty when none. */
export function fieldKeys(lines, entry) {
  if (!entry) {
    return new Map();
  }
  const indent = childIndent(lines, entry.line + 1, entry.end);
  return indent > lines[entry.line].match(/^\s*(?:-\s+)?/)[0].length
    ? keysAt(lines, entry.line + 1, entry.end, indent)
    : new Map();
}

/** A field's one-line value without quotes; empty for a block scalar or a missing field. */
// Trimmed as the runner trims an input.
export const scalarOf = (entry) => (entry && !/^[|>]/.test(entry.inline) ? unquote(entry.inline).trim() : "");

// YAML 1.2 double-quoted escapes (spec 5.7). Any other escape is an error.
const ESCAPES = {
  0: "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\x85",
  _: "\xa0",
  L: " ",
  P: " ",
};
const HEX_ESCAPES = { x: 2, u: 4, U: 8 };
const isSpace = (char) => char === " " || char === "\t";

/**
 * A quoted YAML scalar's string, by YAML 1.2's rules for flow scalars: `''` in single quotes; in
 * double quotes, the spec's escapes, and a backslash before a line break joins the lines; other
 * line breaks fold to a space (an empty line to a newline), with the white space around them
 * dropped. `raw` runs from after the key's colon, continuation lines included. Null when the
 * scalar is unclosed, has an escape YAML doesn't define, or has anything but a comment after it.
 */
export function quotedScalar(raw) {
  const text = raw.trimStart();
  const quote = text[0];
  if (quote !== '"' && quote !== "'") {
    return null;
  }
  let out = "";
  let kept = 0; // out[0, kept) is content; white space after it may be folded away
  let i = 1;
  for (;;) {
    if (i >= text.length) {
      return null;
    }
    const char = text[i];
    if (char === quote) {
      if (quote === "'" && text[i + 1] === "'") {
        out += "'";
        i += 2;
        kept = out.length;
        continue;
      }
      break;
    }
    if (char === "\\" && quote === '"') {
      const next = text[i + 1];
      if (next === "\n") {
        i += 2;
        while (isSpace(text[i])) i++;
        kept = out.length;
        continue;
      }
      if (Object.hasOwn(ESCAPES, next)) {
        out += ESCAPES[next];
        i += 2;
      } else if (Object.hasOwn(HEX_ESCAPES, next)) {
        const digits = text.slice(i + 2, i + 2 + HEX_ESCAPES[next]);
        if (digits.length !== HEX_ESCAPES[next] || !/^[0-9a-fA-F]+$/.test(digits) || parseInt(digits, 16) > 0x10ffff) {
          return null;
        }
        out += String.fromCodePoint(parseInt(digits, 16));
        i += 2 + digits.length;
      } else {
        return null;
      }
      kept = out.length;
      continue;
    }
    if (char === "\n") {
      let end = out.length;
      while (end > kept && isSpace(out[end - 1])) end--;
      out = out.slice(0, end);
      let breaks = 0;
      while (text[i] === "\n") {
        breaks++;
        i++;
        while (isSpace(text[i])) i++;
      }
      out += breaks === 1 ? " " : "\n".repeat(breaks - 1);
      kept = out.length;
      continue;
    }
    out += char;
    i++;
  }
  return /^(?:[ \t]*|[ \t]+#[^\n]*)$/.test(text.slice(i + 1)) ? out : null;
}

/**
 * A plain YAML scalar's string, by YAML 1.2's rules: each line trimmed of spaces and tabs, a space
 * between two lines and a newline for each empty line between them. Null when it starts with an
 * indicator (a flow collection, an anchor, a tag, an alias, `- `, `? `, `: `), holds `: ` (which
 * YAML reads as a mapping), or a continuation line could hold a comment, which would end it.
 */
export function plainScalar(first, block) {
  const lines = [first, ...(block ? block.split("\n") : [])].map(trimWhite);
  if (
    /^(?:[{[\]},|>"'&*!%@`#]|[-?:](?:[ \t]|$))/.test(lines[0]) ||
    lines.some((line) => /:(?:[ \t]|$)/.test(line)) ||
    lines.slice(1).some((line) => /(?:^|[ \t])#/.test(line))
  ) {
    return null;
  }
  let out = lines[0];
  let empty = 0;
  for (const line of lines.slice(1)) {
    if (line === "") {
      empty++;
      continue;
    }
    out += empty > 0 ? "\n".repeat(empty) : " ";
    out += line;
    empty = 0;
  }
  return out;
}

// YAML's white space is a space or a tab; String#trim would also take NBSP and other characters.
const trimWhite = (line) => line.replace(/^[ \t]+|[ \t]+$/g, "");

/**
 * A block scalar's string, for the forms whose value is certain: a `|`, `|-`, `>` or `>-` header
 * (no indentation indicator, no `+`), then one paragraph of lines indented by the same spaces. `|`
 * keeps each line break, `>` folds each to a space, and without `-` one final line break is kept.
 * Null for anything else: an empty line inside or before the text, a more-indented line (which `>`
 * keeps on its own line), a tab in the indentation, a less-indented comment between lines, or
 * trailing space lines deeper than the text, or text no deeper than its key, at column `key`.
 * `header` is the text after the key's colon.
 */
export function blockScalar(lines, entry, header, key) {
  const style = header.match(/^[ \t]+([|>])(-?)(?:[ \t]+#.*)?$/);
  if (!style) {
    return null;
  }
  const body = lines.slice(entry.line + 1, entry.end);
  if (body.length === 0) {
    return "";
  }
  const indent = body[0].match(/^( +)[^ \t]/)?.[1].length;
  if (indent === undefined || indent <= key) {
    return null;
  }
  let last = body.length;
  while (
    last > 0 &&
    (new RegExp(`^ {0,${indent}}$`).test(body[last - 1]) || new RegExp(`^ {0,${indent - 1}}#`).test(body[last - 1]))
  ) {
    last--;
  }
  const text = body.slice(0, last);
  if (!text.every((line) => new RegExp(`^ {${indent}}[^ \\t]`).test(line))) {
    return null;
  }
  const value = text.map((line) => line.slice(indent)).join(style[1] === "|" ? "\n" : " ");
  return style[2] === "-" ? value : `${value}\n`;
}

/**
 * A scalar value's string, as GitHub reads it, or null when ci-kit can't be certain of it: a
 * block scalar (blockScalar), a quoted string (read from the raw line, so a `#` inside quotes
 * isn't a comment) or a plain one. A continuation line of a quoted or plain scalar must be
 * indented with spaces past its key; a tab there, or a line at or before the key's column, is
 * where parsers can disagree, so it is null too.
 */
export function scalarValue(lines, entry) {
  const raw = lines[entry.line].slice(lines[entry.line].indexOf(":") + 1);
  const key = indentOf(lines[entry.line].replace(/^(\s*)-\s/, "$1  "));
  if (/^[ \t]*[|>]/.test(raw)) {
    return blockScalar(lines, entry, raw, key);
  }
  const rest = entry.block ? entry.block.split("\n") : [];
  if (rest.some((line) => /^[ \t]*\t/.test(line) || (!/^ *$/.test(line) && !new RegExp(`^ {${key + 1}}`).test(line)))) {
    return null;
  }
  if (/^[ \t]*["']/.test(raw)) {
    return quotedScalar(entry.block ? `${raw}\n${entry.block}` : raw);
  }
  return plainScalar(raw.replace(/[ \t]+#.*$/, ""), entry.block);
}
