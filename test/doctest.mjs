/**
 * Doc tests: every fenced code block (backtick or tilde) in a tracked Markdown file carries an annotation on the line
 * just above it, and test/docs.test.mjs runs or checks it by kind.
 *
 *   <!-- doctest: repo -->            json: files of a new example repository, path → content
 *   <!-- doctest: config -->          json: its .github/ci-kit.json; must load (`fails` to expect an error)
 *   <!-- doctest: workflow -->        yaml: a workflow (`path=`, default .github/workflows/ci.yml),
 *                                     run through ci-kit lint (`findings=rule,…`, default none)
 *   <!-- doctest: plan -->            json: { event, baseRef, draft, changedFiles }, planned with the
 *                                     repository's config and workspaces; the next block is
 *   <!-- doctest: plan-result -->     json: the expected { mode, jobs } (and reason, when given)
 *   <!-- doctest: result -->          json: { context, needs }, judged by the result judge; the next block is
 *   <!-- doctest: verdict -->         text: the judge's lines, `ok` or `FAIL` first
 *   <!-- doctest: run -->             bash: run in the example repository with `ci-kit` on PATH
 *                                     (`exit=N`, default 0); an `output` block after it is its stdout
 *   <!-- doctest: output -->          text: the previous run block's stdout
 *   <!-- doctest: dev -->             bash: this repository's own commands; each names an npm script
 *                                     that exists or a ci-kit command, and CI runs those scripts
 *   <!-- doctest: skip <reason>: … --> any: not runnable offline; <reason> is one of SKIP_REASONS
 *
 * Every bash block, skipped or not, must also pass `bash -n`.
 */

export const KINDS = [
  "repo",
  "config",
  "workflow",
  "plan",
  "plan-result",
  "result",
  "verdict",
  "run",
  "output",
  "dev",
  "skip",
];

export const SKIP_REASONS = {
  network: "needs GitHub, npm or another network service",
  owner: "an owner-only step against a live account or registry",
  template: "a template with placeholders, rendered elsewhere",
  synopsis: "a command synopsis with placeholders and optional parts",
  diagram: "a diagram, not code",
  fragment: "a fragment of a larger file",
};

// CommonMark: an opening fence may put whitespace before its info string, whose first word is the
// language, and a backtick fence's info string holds no backtick. A closing fence is the marker alone,
// indented at most three spaces past its opener.
const OPEN = /^(\s*)(`{3,}|~{3,})(.*)$/;
const CLOSE = /^(\s*)(`{3,}|~{3,})\s*$/;
const ANNOTATION = /^\s*<!-- doctest: ([a-z-]+)(.*?) -->\s*$/;

/**
 * The fenced blocks of a Markdown file: [{ line, lang, body, annotation }], where annotation is
 * { kind, args, raw } or null. Fences inside fences don't nest; an indented fence keeps its
 * indentation off the body.
 */
export function extractBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i]);
    if (!open || (open[2][0] === "`" && open[3].includes("`"))) continue;
    const [, indent, ticks, info] = open;
    const lang = info.trim().split(/\s/)[0];
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const close = CLOSE.exec(lines[j]);
      // A closer indented four or more spaces past the opener is the block's text, not its end.
      if (
        close &&
        close[1].length <= indent.length + 3 &&
        close[2][0] === ticks[0] &&
        close[2].length >= ticks.length
      ) {
        break;
      }
      body.push(lines[j].startsWith(indent) ? lines[j].slice(indent.length) : lines[j]);
    }
    const above = ANNOTATION.exec(lines[i - 1] ?? "");
    blocks.push({
      line: i + 1,
      lang,
      body: body.join("\n"),
      annotation: above ? parseAnnotation(above[1], above[2].trim()) : null,
    });
    i = j;
  }
  return blocks;
}

function parseAnnotation(kind, rest) {
  if (kind === "skip") {
    const match = /^([a-z]+):\s*(.+)$/.exec(rest);
    return { kind, args: match ? { reason: match[1], why: match[2] } : {}, raw: rest };
  }
  const args = {};
  for (const part of rest.split(/\s+/).filter(Boolean)) {
    const [key, ...value] = part.split("=");
    args[key] = value.length ? value.join("=") : true;
  }
  return { kind, args, raw: rest };
}

/** The shell commands of a bash block: one per line, comments and continuations folded. */
export function commandsOf(body) {
  return body
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "").trim())
    .filter(Boolean);
}
