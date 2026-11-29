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

/** Keys at `indent` within lines[start, end): name → { line (0-based), value }. */
function keysAt(lines, start, end, indent) {
  const keys = new Map();
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (isBlank(line) || indentOf(line) !== indent) {
      continue;
    }
    const match = line.trimStart().match(/^("[^"]+"|'[^']+'|[A-Za-z_][\w.-]*):(?:\s+(.*))?$/);
    if (!match) {
      continue;
    }
    const rest = [];
    let j = i + 1;
    while (j < end && (isBlank(lines[j]) || indentOf(lines[j]) > indent)) {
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
  const lines = text.split("\n");
  const top = keysAt(lines, 0, lines.length, 0);
  // YAML 1.1 reads a bare `on` key as `true`; GitHub accepts both spellings.
  const on = top.get("on") ?? top.get("true");
  const triggers = new Set();
  const triggerTypes = new Map();
  if (on) {
    if (on.inline.startsWith("[")) {
      for (const name of on.inline.replace(/^\[|\]$/g, "").split(",")) {
        triggers.add(name.trim());
      }
    } else if (on.inline) {
      triggers.add(on.inline);
    } else {
      const indent = childIndent(lines, on.line + 1, on.end);
      if (indent >= 0) {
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
            triggers.add(item.slice(2).trim());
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
  return { lines, top, triggers, triggerTypes, jobs };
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
 * A plain YAML scalar's string: its lines trimmed and folded, a space between two lines and a
 * newline for an empty one. Null when it starts with an indicator (a flow collection, an anchor,
 * a tag, an alias), or a continuation line could hold a comment, which would end the scalar.
 */
export function plainScalar(first, block) {
  const lines = [first, ...(block ? block.split("\n") : [])].map((line) => line.trim());
  if (/^[{[|>"'&*!%@`#]/.test(lines[0]) || lines.slice(1).some((line) => /(?:^|\s)#/.test(line))) {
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
