/**
 * A deliberately small reader for GitHub Actions workflow files: enough structure for the lint
 * rules (top-level keys, triggers, jobs and their keys, `uses:` lines and steps), with line numbers.
 * It is not a YAML parser. It expects block-style YAML with consistent indentation, as Prettier
 * and every GitHub example write it. Scalars are decoded by YAML 1.2's rules where ci-kit models
 * them exactly (plain, `''` in single quotes, the spec's double-quoted escapes, one-line flow
 * lists); anything else it reads is uncertain, never guessed: an anchor, alias, tag, merge key,
 * complex key, directive, another escape or flow form (unmodelledLines, onUncertain, usesLines'
 * `certain`). A rule that reads an uncertain part reports it rather than passing silently.
 */

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === "" || line.trimStart().startsWith("#");
const unquote = (key) => key.replace(/^["']|["']$/g, "");
// A comment starts at a `#` that opens the value or follows white space.
const stripComment = (value) => value.replace(/^#.*$|\s+#.*$/, "").trim();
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
    // A comment alone (`on: # events`) is no value: the block below it is.
    const empty = !stripComment(match[2] ?? "");
    const compact = (line) => empty && indentOf(line) === indent && /^-(?:\s|$)/.test(line.trimStart());
    while (j < end && (isBlank(lines[j]) || indentOf(lines[j]) > indent || compact(lines[j]))) {
      rest.push(lines[j]);
      j++;
    }
    while (rest.length > 0 && isBlank(rest[rest.length - 1])) {
      rest.pop();
    }
    // A quoted key is read as YAML decodes it; one ci-kit can't decode keeps its quotes, so it
    // matches no name (unreadableKeyLine reports it).
    keys.set(keyName(match[1]) ?? match[1], {
      line: i,
      end: j,
      inline: stripComment(match[2] ?? ""),
      raw: match[2] ?? "",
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
      .map(decoded)
      .filter(Boolean);
  }
  if (entry.inline) {
    return [decoded(entry.inline)];
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => decoded(line.slice(2)));
}

// An item as YAML decodes it, or, where ci-kit can't decode it, as written without its quotes: a
// job id that matches no job, so a rule that needs one reports it.
const decoded = (raw) => inlineScalar(raw) || unquote(raw.trim());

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
  // Every line where ci-kit can't be certain which triggers `on:` names (onDoubts; the first is
  // onUncertain), and the first of a trigger's `types:` (typesUncertain), or -1.
  const onDoubts = new Set();
  let typesUncertain = -1;
  const doubt = (line) => onDoubts.add(line);
  if (on) {
    const head = trimWhite(on.raw);
    const indent = childIndent(lines, on.line + 1, on.end);
    // A comment before the first item is no node: the first line that isn't one says which it is.
    const first = on.block.split("\n").find((line) => !isBlank(line)) ?? "";
    const list = indent >= 0 && /^-(?:\s|$)/.test(first.trimStart());
    if ((head !== "" && !head.startsWith("#")) || list) {
      // A scalar or flow sequence on the `on:` line itself, or a block list below it.
      const names = listOf(on);
      if (names === null) {
        doubt(on.line);
      }
      for (const name of names ?? []) {
        triggers.add(name);
      }
    } else if (indent >= 0) {
      unreadableKeyLines(lines, on.line + 1, on.end, indent).forEach(doubt);
      for (const [name, entry] of keysAt(lines, on.line + 1, on.end, indent)) {
        triggers.add(name);
        const inner = childIndent(lines, entry.line + 1, entry.end);
        const types = inner >= 0 ? keysAt(lines, entry.line + 1, entry.end, inner).get("types") : null;
        if (types) {
          triggerTypes.set(name, needsList(types));
          if (listOf(types) === null && typesUncertain < 0) {
            typesUncertain = types.line;
          }
        } else if (!/^(?:\{\}|null|~)?$/.test(entry.inline) && typesUncertain < 0) {
          // A flow mapping (`pull_request: { types: [opened] }`) isn't read for its types.
          typesUncertain = entry.line;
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
  const unmodelled = unmodelledLines(lines);
  // Anything YAML this reader doesn't model inside `on:`, or a directive or second document
  // anywhere, leaves the triggers uncertain too.
  for (const [line, why] of unmodelled) {
    if ((on && line >= on.line && line < on.end) || why === "a directive" || why === "a second document") {
      doubt(line);
    }
  }
  if (!on) {
    // With no `on:` read, a top-level line ci-kit can't read as a key could be it.
    unreadableKeyLines(lines, 0, lines.length, 0, true).forEach(doubt);
  }
  const doubts = [...onDoubts].sort((a, b) => a - b);
  const onUncertain = doubts[0] ?? -1;
  return { lines, top, on, triggers, triggerTypes, jobs, unmodelled, onDoubts: doubts, onUncertain, typesUncertain };
}

/**
 * Every line (0-based) in lines[start, end) that the reader can't take at its word as a key of
 * the mapping at `indent`: a line less indented than the mapping, a line at its indentation that
 * isn't a plain `key:` (`key : x`, `? key`, `<<: *x`, a flow mapping), a double-quoted key with an
 * escape, or a key that repeats another, ignoring case. keysAt skips such a line or keeps only one
 * of the repeats, so a key there could be one GitHub reads. Every line, so a `# ci-kit-ignore` on
 * one that was checked doesn't hide the next. `document` allows a leading `---`, as at the top of
 * a file.
 */
export function unreadableKeyLines(lines, start, end, indent, document = false) {
  const found = [];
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
    const decoded = match ? keyName(match[1]) : null;
    const name = decoded?.toLowerCase();
    if (decoded === null || seen.has(name)) {
      // Unknown: a list item after it is reported too.
      found.push(i);
      listed = false;
      continue;
    }
    seen.add(name);
    listed = !stripComment(match[2] ?? "");
  }
  return found;
}

/** The first line of unreadableKeyLines, or -1. */
export const unreadableKeyLine = (...args) => unreadableKeyLines(...args)[0] ?? -1;

/**
 * Every line (0-based), in order, of the workflow's top level, its `jobs:` mapping or a job's keys
 * that the reader can't take at its word (unreadableKeyLines). A `jobs:` value that isn't a block
 * mapping is unreadable at its own line.
 */
export function unreadableStructure(wf) {
  const { lines } = wf;
  const found = unreadableKeyLines(lines, 0, lines.length, 0, true);
  const jobs = wf.top.get("jobs");
  if (jobs?.inline) {
    found.push(jobs.line);
  } else if (jobs) {
    const jobIndent = childIndent(lines, jobs.line + 1, jobs.end);
    if (jobIndent > 0) {
      found.push(...unreadableKeyLines(lines, jobs.line + 1, jobs.end, jobIndent));
    }
    for (const job of wf.jobs) {
      const keyIndent = childIndent(lines, job.line + 1, job.end);
      if (keyIndent > jobIndent) {
        found.push(...unreadableKeyLines(lines, job.line + 1, job.end, keyIndent));
      }
    }
  }
  return [...new Set(found)].sort((a, b) => a - b);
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
  // Its own keys, its `needs:` and its `concurrency:`, which an anchor, alias, tag or complex key
  // there could change.
  const unmodelled = wf.unmodelled ?? new Map();
  const keyIndent = childIndent(wf.lines, job.line + 1, job.end);
  const within = (entry, i) => entry && i >= entry.line && i < entry.end;
  for (let i = job.line; i < job.end; i++) {
    const own = i === job.line || indentOf(wf.lines[i]) === keyIndent;
    if (unmodelled.has(i) && (own || within(job.keys.get("needs"), i) || within(job.keys.get("concurrency"), i))) {
      return `line ${i + 1} of job \`${job.id}\` has ${unmodelled.get(i)}`;
    }
  }
  return "";
}

/** The first line (0-based) in lines[start, end) holding YAML this reader doesn't model, or -1. */
export function unmodelledIn(wf, start, end) {
  for (let i = start; i < end; i++) {
    if (wf.unmodelled.has(i)) {
      return i;
    }
  }
  return -1;
}

/**
 * Every `uses:` line: { line (0-based), ref, certain }. `ref` is the value as YAML decodes it;
 * `certain` is false when ci-kit can't be: the key isn't written `uses:` (`"uses":`, `uses :`,
 * `&a uses:`, `? uses`, `{uses: …}`), or its value isn't a one-line scalar ci-kit decodes (an escape it doesn't model, an alias, a
 * tag, a value on the next line). `ref` is then the value's text as written, without quotes. A
 * line that is only scalar text (textLines: a `run: |` script, say) holds no key, so `echo
 * '{uses: demo}'` there is not one.
 */
export function usesLines(lines) {
  const found = [];
  const text = textLines(lines);
  lines.forEach((line, i) => {
    if (text.has(i)) {
      return;
    }
    // Node properties (`&a`, `!t`) or `? ` before the key, and a key in a flow mapping, are forms
    // ci-kit doesn't read a step's keys in.
    const match = line.match(/^\s*(?:-\s+)?((?:(?:[&!]\S*|\?)[ \t]+)*)(uses|"[^"]*"|'[^']*')([ \t]*):(?:[ \t]+(.*))?$/);
    if (!match || (match[2] !== "uses" && keyName(match[2]) !== "uses")) {
      if (/[{,][ \t]*["']?uses["']?[ \t]*:/.test(line) || /^\s*(?:-\s+)?\?[ \t]+["']?uses["']?(?:[ \t]|$)/.test(line)) {
        found.push({ line: i, ref: "", certain: false });
      }
      return;
    }
    const value = inlineScalar(match[4] ?? "");
    const certain = Boolean(value) && match[1] === "" && match[2] === "uses" && match[3] === "";
    const ref = value || (match[4] ?? "").match(/^["']?([^\s"'#]*)/)[1];
    found.push({ line: i, ref, certain });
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
 * Whether a value among `keys` (a step's or a mapping's keys, as stepFields and fieldKeys give
 * them) opens a quote it doesn't close on its own line. Its continuation can put text at the keys'
 * own indentation, where a line reader takes it for a key, so the caller must treat the mapping
 * as unreadable (stepFields does, for a step's own keys).
 */
export function quoteRunsOn(lines, keys) {
  for (const entry of keys.values()) {
    const value = lines[entry.line].slice(lines[entry.line].indexOf(":") + 1).trim();
    if (/^["']/.test(value) && !closesQuote(value)) {
      return true;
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

/**
 * Whether every key of the step at `index` is one ci-kit reads (unreadableKeyLines): stepFields
 * skips a key like `with :`, so a reader that looks for one there can't say it's absent.
 */
export function stepKeysReadable(lines, index) {
  let start = index;
  while (start > 0 && !lines[start].trimStart().startsWith("- ")) {
    start--;
  }
  const lead = lines[start].match(/^\s*-\s+/)?.[0].length;
  if (lead === undefined) {
    return false;
  }
  const own = lines.slice();
  own[start] = " ".repeat(lead) + lines[start].slice(lead);
  return unreadableKeyLines(own, start, start + stepAround(lines, start).length, lead).length === 0;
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

/**
 * Whether ci-kit reads every key of mapping `entry` (a top-level or job key such as `env:` or
 * `permissions:`): absent, empty, `{}`, or a block mapping whose keys are all plain
 * (unreadableKeyLines). A flow mapping, an alias, an expression or a key like `contents : write`
 * isn't, so a reader that looks for one key there can't say it's absent.
 */
export function readableMapping(lines, entry) {
  if (!entry) {
    return true;
  }
  if (entry.inline !== "") {
    return entry.inline === "{}" && !entry.block.split("\n").some((line) => !isBlank(line));
  }
  const indent = childIndent(lines, entry.line + 1, entry.end);
  if (indent < 0) {
    return true;
  }
  return (
    indent > lines[entry.line].match(/^\s*(?:-\s+)?/)[0].length &&
    unreadableKeyLines(lines, entry.line + 1, entry.end, indent).length === 0
  );
}

/**
 * A field's one-line value as YAML decodes it (inlineScalar), trimmed as the runner trims an
 * input. Empty for a block scalar, a missing field, a value that runs past its line, or one ci-kit
 * can't decode, so a rule that needs a value reports it.
 */
export const scalarOf = (entry) =>
  entry && !entry.block.split("\n").some((line) => !isBlank(line))
    ? (inlineScalar(entry.raw ?? entry.inline) ?? "").trim()
    : "";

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

/**
 * A key's name as YAML decodes it: a plain key as written, a quoted one by quotedScalar. Null for
 * a quoted key ci-kit can't decode.
 */
function keyName(token) {
  return /^["']/.test(token) ? quotedScalar(token) : token;
}

/**
 * A one-line scalar's string, as YAML decodes it, from the text after its key's colon or its
 * `- `: a plain scalar (plainScalar, its comment dropped), or a single- or double-quoted one
 * (quotedScalar). "" when there is no value on the line. Null when ci-kit can't be certain of
 * it: an escape YAML 1.2 doesn't define, an anchor, alias or tag, a flow collection or a block
 * scalar, or anything after a closing quote but a comment.
 */
export function inlineScalar(raw) {
  const text = trimWhite(raw);
  if (text === "" || text.startsWith("#")) {
    return "";
  }
  if (/^["']/.test(text)) {
    return quotedScalar(text);
  }
  return plainScalar(text.replace(/[ \t]+#.*$/, ""), "");
}

/** The index of the quote closing the quoted scalar that opens at text[start], or -1. */
function quoteEnd(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === "\\") {
      i++;
    } else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") {
        i++;
      } else {
        return i;
      }
    }
  }
  return -1;
}

/**
 * The strings of a flow sequence written on one line (`[push, "merge_group"]`), each item a plain
 * or quoted scalar, or null for any other form: one that runs past its line, nests a collection,
 * has an empty item or a trailing comma, or an item inlineScalar can't decode.
 */
export function flowList(raw) {
  const text = trimWhite(raw);
  if (!text.startsWith("[")) {
    return null;
  }
  const items = [];
  let i = 1;
  for (;;) {
    while (isSpace(text[i])) i++;
    if (text[i] === "]" && items.length === 0) {
      i++;
      break;
    }
    let item;
    if (text[i] === '"' || text[i] === "'") {
      const end = quoteEnd(text, i);
      if (end < 0) {
        return null;
      }
      item = quotedScalar(text.slice(i, end + 1));
      i = end + 1;
    } else {
      const start = i;
      while (i < text.length && !/[,[\]{}]/.test(text[i])) i++;
      const plain = text.slice(start, i);
      item = /(?:^|[ \t])#/.test(plain) ? null : plainScalar(plain, "");
    }
    if (item === null || item === "") {
      return null;
    }
    items.push(item);
    while (isSpace(text[i])) i++;
    if (text[i] === ",") {
      i++;
      continue;
    }
    if (text[i] === "]") {
      i++;
      break;
    }
    return null;
  }
  return /^(?:[ \t]+#.*)?$/.test(text.slice(i)) ? items : null;
}

/**
 * The strings of a list value (an `on:` list, a `types:`): a one-line scalar, a one-line flow
 * sequence (flowList) or a block sequence of one-line scalars at one indentation. Null when ci-kit
 * can't be certain of every item.
 */
export function listOf(entry) {
  const raw = entry.raw ?? entry.inline;
  const head = trimWhite(raw);
  const rest = entry.block.split("\n").filter((line) => !isBlank(line));
  if (head.startsWith("[")) {
    return rest.length === 0 ? flowList(raw) : null;
  }
  if (head !== "" && !head.startsWith("#")) {
    const value = rest.length === 0 ? inlineScalar(raw) : null;
    return value === null || value === "" ? null : [value];
  }
  const items = [];
  for (const line of rest) {
    const item = line.match(/^([ ]*)-[ \t]+(.*)$/);
    const value = item && item[1].length === indentOf(rest[0]) ? inlineScalar(item[2]) : null;
    if (value === null || value === "") {
      return null;
    }
    items.push(value);
  }
  return items.length > 0 ? items : null;
}

/**
 * Lines holding YAML this reader doesn't model, line (0-based) → why: an anchor, an alias, a tag,
 * a merge key, a complex key, a directive, a second document, or a double-quoted string with an
 * escape YAML 1.2 doesn't define. Comments, quoted strings, block scalars and the continuation
 * lines of a plain scalar are text, so a `*` in a `run: |` script or in `"a & b"` is not one.
 */
export const unmodelledLines = (lines) => scanLines(lines).found;

/**
 * The lines (0-based) that are only text in a scalar, never a key: a block scalar's lines, the
 * continuation lines of a plain scalar, and the lines inside a quoted scalar that runs past them.
 */
export const textLines = (lines) => scanLines(lines).text;

/**
 * Every double-quoted scalar in the lines, as written: [{ line (0-based, where it opens), raw }],
 * `raw` from its opening quote to its closing one, continuation lines included, for quotedScalar.
 * A block scalar's quotes are its text, not YAML's, so they aren't listed.
 */
export const doubleQuotedScalars = (lines) => scanLines(lines).quoted;

/** unmodelledLines, textLines and doubleQuotedScalars, from one pass over the lines. */
function scanLines(lines) {
  const found = new Map();
  const text = new Set();
  const quoted = [];
  const note = (i, why) => found.has(i) || found.set(i, why);
  let block = -2; // inside a block scalar: its lines are indented past this column
  let blockIndent = -1; // and the indentation of its first line, which YAML takes as its own
  let plain = -2; // after a plain scalar: lines indented past this column continue it
  let quote = null; // inside a quoted scalar that runs past its line: { char, line, text }
  let flow = 0; // the depth of the open flow collections
  let state = "node";
  let content = false; // a node has been read, so `---` starts a second document
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const blank = line.trim() === "" || (!quote && line.trimStart().startsWith("#"));
    if (block > -2) {
      if (blank || indentOf(line) > block) {
        if (!blank && blockIndent < 0) {
          blockIndent = indentOf(line);
        }
        // A line less indented than the scalar's first is where parsers can disagree: not text.
        if (blank || indentOf(line) >= blockIndent) {
          text.add(i);
        }
        continue;
      }
      block = -2;
    }
    if (plain > -2 && !quote && flow === 0) {
      if (!blank && indentOf(line) > plain) {
        text.add(i);
        continue;
      }
      if (!blank) {
        plain = -2;
      }
    }
    if (blank) {
      continue;
    }
    let at = 0;
    if (quote) {
      const end = quoteEnd(quote.char + line, 0);
      if (end < 0) {
        quote.text += `\n${line}`;
        text.add(i);
        continue;
      }
      quote.text += `\n${line.slice(0, end)}`;
      if (quote.char === '"') {
        quoted.push({ line: quote.line, raw: quote.text });
      }
      if (quote.char === '"' && quotedScalar(quote.text) === null) {
        note(quote.line, "a double-quoted string with an escape YAML 1.2 doesn't define");
      }
      quote = null;
      at = end;
      state = "after";
    } else {
      if (/^%/.test(line)) {
        note(i, "a directive");
        continue;
      }
      if (/^(?:---|\.\.\.)(?:[ \t]|$)/.test(line)) {
        if (content || line.startsWith("...")) {
          note(i, "a second document");
          continue;
        }
        at = 3;
      }
      if (flow === 0) {
        state = "node";
      }
      at = Math.max(at, indentOf(line));
    }
    content = true;
    let parent = indentOf(line) - 1; // the column a block scalar here must be indented past
    let key = at; // the column of the node being read
    let last = "";
    while (at < line.length) {
      const char = line[at];
      if (isSpace(char)) {
        at++;
        continue;
      }
      if (char === "#" && (at === 0 || isSpace(line[at - 1]))) {
        break;
      }
      const next = line[at + 1];
      const ends = next === undefined || isSpace(next);
      if (state === "node") {
        last = "";
        key = at;
        if (flow === 0 && char === "-" && ends) {
          parent = at;
          at++;
          continue;
        }
        if (char === "?" && ends) {
          note(i, "a complex key");
          break;
        }
        if (char === "&" || char === "!" || char === "*") {
          note(i, { "&": "an anchor", "!": "a tag", "*": "an alias" }[char]);
          while (at < line.length && !isSpace(line[at]) && !(flow > 0 && /[,[\]{}]/.test(line[at]))) at++;
          state = char === "*" ? "after" : "node";
          continue;
        }
        if (flow === 0 && (char === "|" || char === ">")) {
          block = parent;
          blockIndent = -1;
          break;
        }
        if (char === '"' || char === "'") {
          const end = quoteEnd(line, at);
          if (end < 0) {
            quote = { char, line: i, text: line.slice(at) };
            break;
          }
          if (char === '"') {
            quoted.push({ line: i, raw: line.slice(at, end + 1) });
          }
          if (char === '"' && quotedScalar(line.slice(at, end + 1)) === null) {
            note(i, "a double-quoted string with an escape YAML 1.2 doesn't define");
          }
          at = end + 1;
          state = "after";
          continue;
        }
        if (char === "[" || char === "{") {
          flow++;
          at++;
          continue;
        }
        if (flow > 0 && (char === "]" || char === "}")) {
          flow--;
          at++;
          state = "after";
          continue;
        }
        if (flow > 0 && char === ",") {
          at++;
          continue;
        }
        if (/^<<[ \t]*:/.test(line.slice(at))) {
          note(i, "a merge key");
        }
        // A plain scalar: up to `: `, a comment or, in a flow collection, a flow indicator.
        while (at < line.length) {
          const c = line[at];
          const after = line[at + 1];
          if (c === ":" && (after === undefined || isSpace(after) || (flow > 0 && /[,[\]{}]/.test(after)))) {
            break;
          }
          if (isSpace(c) && line[at + 1] === "#") {
            break;
          }
          if (flow > 0 && /[,[\]{}]/.test(c)) {
            break;
          }
          at++;
        }
        last = "plain";
        state = "after";
        continue;
      }
      // After a node: a `:` opens its value, a `,` or a closing bracket goes on with the flow.
      if (char === ":" && (ends || flow > 0)) {
        parent = key;
        at++;
        state = "node";
        last = "";
        continue;
      }
      if (flow > 0 && char === ",") {
        at++;
        state = "node";
        continue;
      }
      if (flow > 0 && (char === "]" || char === "}")) {
        flow--;
        at++;
        continue;
      }
      break;
    }
    // A plain value ends the line: lines indented past its parent continue it.
    plain = last === "plain" && flow === 0 && !quote ? parent : -2;
  }
  return { found, text, quoted };
}
