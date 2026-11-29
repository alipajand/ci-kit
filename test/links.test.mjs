// Link checking without the network: every relative link in a tracked Markdown file must name a
// tracked file or directory, every #anchor a heading of its target, and every external link must
// be https. Nothing here fetches a URL (AGENTS.md: no network call outside src/github.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const TRACKED = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
const FILES = new Set(TRACKED);
const DIRS = new Set([
  ".",
  ...TRACKED.flatMap((file) =>
    file
      .split("/")
      .slice(0, -1)
      .map((_, i, parts) => parts.slice(0, i + 1).join("/"))
  ),
]);
const DOCS = TRACKED.filter((file) => file.endsWith(".md"));

/**
 * The fence `line` opens, { marker, indent }, or null. A backtick fence's info string holds no
 * backtick (CommonMark).
 */
function opensFence(line) {
  const marker = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!marker || (marker[2][0] === "`" && marker[3].includes("`"))) return null;
  return { marker: marker[2], indent: marker[1].length };
}

/**
 * Whether `line` closes `fence`: the same character, at least as long, nothing after it, and
 * indented at most three spaces past the opener (a fence in a list item is indented with it).
 */
function closesFence(line, fence) {
  const marker = /^(\s*)(`{3,}|~{3,})\s*$/.exec(line);
  return (
    Boolean(marker) &&
    marker[1].length <= fence.indent + 3 &&
    marker[2][0] === fence.marker[0] &&
    marker[2].length >= fence.marker.length
  );
}

/** The text of a Markdown file with fenced blocks and inline code blanked, line numbers kept. */
export function proseOf(text) {
  let fence = null;
  return text
    .split("\n")
    .map((line) => {
      if (fence) {
        if (closesFence(line, fence)) fence = null;
        return "";
      }
      fence = opensFence(line);
      if (fence) return "";
      return line.replace(/(`+)(?:(?!\1).)+?\1/g, (code) => " ".repeat(code.length));
    })
    .join("\n");
}

/** GitHub's heading anchors: lowercased, punctuation dropped, spaces to hyphens, repeats numbered. */
export function anchorsOf(text) {
  const anchors = new Set();
  const seen = new Map();
  let fence = null;
  for (const line of text.split("\n")) {
    if (fence) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    fence = opensFence(line);
    const heading = fence ? null : /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    // Strip HTML tags until none is left, then any bracket a nested or unclosed tag leaves:
    // GitHub's anchors hold neither.
    let title = heading[1].replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
    for (let previous; previous !== title;) {
      previous = title;
      title = title.replace(/<[^>]+>/g, "");
    }
    const slug = title
      .replace(/[<>]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\- _]/gu, "")
      .replace(/ /g, "-");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count ? `${slug}-${count}` : slug);
  }
  // Only in prose: an <a name> inside a code sample renders as text and makes no anchor.
  for (const [, id] of proseOf(text).matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) anchors.add(id);
  return anchors;
}

// An inline link's destination and a reference definition's may start on the next line.
// A title is "double-quoted", 'single-quoted' or (parenthesized).
const INLINE = /\]\([ \t]*\n?[ \t]*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/dg;
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*\n?[ \t]*<?([^\s>]+)>?[^\n]*/dgm;

/** The links of a Markdown file: [{ line, target }]: inline, reference definitions, HTML and autolinks. */
export function linksOf(text) {
  const links = [];
  const lineOf = (offset) => prose.slice(0, offset).split("\n").length;
  let prose = proseOf(text);
  // Inline links and definitions first, across lines, then blanked (newlines kept), so the line
  // scan below doesn't read a destination again as a bare URL.
  for (const pattern of [INLINE, DEFINITION]) {
    for (const match of prose.matchAll(pattern)) {
      links.push({ line: lineOf(match.indices[1][0]), target: match[1] });
    }
    // An inline link keeps the `]` that closes its label, which the bracket pass below drops.
    const keep = pattern === INLINE ? 1 : 0;
    prose = prose.replace(pattern, (match) => match.slice(0, keep) + match.slice(keep).replace(/[^\n]/g, " "));
  }
  prose.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(/<a\s[^>]*href="([^"]+)"/g)) links.push({ line: index + 1, target: match[1] });
    // Autolinks, which GitHub renders too: <scheme:…>, and bare http(s):// or www. URLs.
    for (const match of line.matchAll(/<([a-z][a-z0-9+.-]*:[^\s<>]+)>/gi)) {
      links.push({ line: index + 1, target: match[1] });
    }
    // GitHub doesn't autolink a URL inside square brackets, a link's label or not (checked against
    // its Markdown API): drop bracketed text before the scan.
    const bare = line.replace(/!?\[[^\]]*\]/g, " ").replace(/<[^>]*>/g, " ");
    for (const match of bare.matchAll(/(?<![\w/.-])(https?:\/\/|www\.)[^\s<>()[\]]+/gi)) {
      const url = match[0].replace(/[.,:;!?'"\]*_~]+$/, "");
      links.push({ line: index + 1, target: /^www\./i.test(url) ? `http://${url}` : url });
    }
  });
  // In order of line; on one line, inline links and definitions before HTML and autolinks.
  return links.sort((a, b) => a.line - b.line);
}

const anchorCache = new Map();
const anchorsIn = (file) => {
  if (!anchorCache.has(file)) anchorCache.set(file, anchorsOf(readFileSync(join(ROOT, file), "utf8")));
  return anchorCache.get(file);
};

/** What is wrong with one link of `file`, or null. */
export function checkLink(file, target) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return /^(https:\/\/|mailto:)/.test(target) ? null : `${target}: external links use https`;
  }
  const [path, anchor] = target.split("#", 2);
  // A link and the tracked file list are repository paths, `/`-separated on every platform.
  const resolved = path
    ? posix.normalize(posix.join(posix.dirname(file), decodeURIComponent(path))).replace(/\/$/, "")
    : file;
  if (resolved === ".." || resolved.startsWith("../")) {
    return `${target}: points outside the repository`;
  }
  if (!FILES.has(resolved) && !DIRS.has(resolved)) {
    return `${target}: ${resolved} isn't a tracked file or directory`;
  }
  if (anchor !== undefined) {
    if (!resolved.endsWith(".md")) {
      return null; // a line anchor (#L12) in a source file: GitHub's, not checked
    }
    if (!anchorsIn(resolved).has(anchor)) {
      return `${target}: ${resolved} has no heading #${anchor}`;
    }
  }
  return null;
}

describe("links", () => {
  for (const file of DOCS) {
    it(file, () => {
      const problems = linksOf(readFileSync(join(ROOT, file), "utf8"))
        .map(({ line, target }) => [line, checkLink(file, target)])
        .filter(([, problem]) => problem)
        .map(([line, problem]) => `${file}:${line}: ${problem}`);
      assert.deepEqual(problems, []);
    });
  }
});

describe("link checker", () => {
  it("skips code, reads inline links, definitions and anchors", () => {
    const text = [
      "# Install and verify",
      "See [the rules](RULES.md#supply-chain) and `[not](a-link.md)`.",
      "```",
      "[also not](missing.md)",
      "```",
      "[ref]: <docs/TRUST_MODEL.md>",
      '<a href="https://example.com">x</a>',
    ].join("\n");
    assert.deepEqual(linksOf(text), [
      { line: 2, target: "RULES.md#supply-chain" },
      { line: 6, target: "docs/TRUST_MODEL.md" },
      { line: 7, target: "https://example.com" },
    ]);
  });

  it("closes a fence only on a bare marker", () => {
    const text = ["```text", "```not-a-close", "[sample](NOPE.md)", "# Not a heading", "```", "[after](RULES.md)"].join(
      "\n"
    );
    assert.deepEqual(linksOf(text), [{ line: 6, target: "RULES.md" }]);
    assert.deepEqual([...anchorsOf(`${text}\n# Real`)], ["real"]);
    // A backtick fence's info string holds no backtick: this line is inline code, not a fence.
    assert.deepEqual(linksOf("```js `x` [y](RULES.md)"), [{ line: 1, target: "RULES.md" }]);
  });

  it("doesn't close a fence on a marker indented four or more spaces past the opener", () => {
    const text = ["```text", "    ```", "[sample](NOPE.md)", "# Not a heading", "```", "[after](RULES.md)"].join("\n");
    assert.deepEqual(linksOf(text), [{ line: 6, target: "RULES.md" }]);
    assert.deepEqual([...anchorsOf(`${text}\n# Real`)], ["real"]);
    // A fence in a list item is indented with it, and so is its closer.
    const nested = ["1. Item", "", "   ```text", "   [inside](NOPE.md)", "   ```", "", "[after](RULES.md)"].join("\n");
    assert.deepEqual(linksOf(nested), [{ line: 7, target: "RULES.md" }]);
  });

  it("reads an inline link with any title delimiter", () => {
    const text = [
      '[a](NOPE-double.md "title")',
      "[b](NOPE-single.md 'title')",
      "[c](NOPE-paren.md (title))",
      "[d](<RULES.md> 'title')",
    ].join("\n");
    assert.deepEqual(
      linksOf(text).map(({ target }) => target),
      ["NOPE-double.md", "NOPE-single.md", "NOPE-paren.md", "RULES.md"]
    );
    assert.deepEqual(
      linksOf(text).map(({ target }) => checkLink("README.md", target) !== null),
      [true, true, true, false]
    );
  });

  it("reads a destination that starts on the next line", () => {
    const text = [
      "A [broken](",
      "NOPE.md",
      ") link and [another](",
      '  <RULES.md#supply-chain> "title"',
      ").",
      "",
      "[ref]:",
      "  https://example.org/ref",
      "[same]: README.md",
    ].join("\n");
    assert.deepEqual(linksOf(text), [
      { line: 2, target: "NOPE.md" },
      { line: 4, target: "RULES.md#supply-chain" },
      { line: 8, target: "https://example.org/ref" },
      { line: 9, target: "README.md" },
    ]);
    assert.match(checkLink("README.md", linksOf(text)[0].target), /isn't a tracked file/);
  });

  it("makes GitHub's anchors", () => {
    const anchors = anchorsOf("# What CI result requires\n## `config-source`: base\n## Notes\n## Notes\n");
    assert.deepEqual([...anchors], ["what-ci-result-requires", "config-source-base", "notes", "notes-1"]);
  });

  it("flags missing files, missing anchors, http and links out of the repository", () => {
    assert.equal(checkLink("README.md", "RULES.md"), null);
    assert.equal(checkLink("docs/ARCHITECTURE.md", "../RULES.md"), null);
    assert.equal(checkLink("README.md", "src"), null);
    assert.match(checkLink("README.md", "NOPE.md"), /isn't a tracked file/);
    assert.match(checkLink("README.md", "#no-such-heading"), /has no heading/);
    assert.match(checkLink("README.md", "http://example.com"), /use https/);
    assert.match(checkLink("README.md", "../outside.md"), /outside the repository/);
    assert.match(checkLink("docs/ARCHITECTURE.md", "../../outside.md"), /outside the repository/);
  });

  it("accepts links to the repository root", () => {
    assert.equal(checkLink("README.md", "."), null);
    assert.equal(checkLink("README.md", "./"), null);
    assert.equal(checkLink("docs/ARCHITECTURE.md", "../"), null);
  });

  it("leaves no angle bracket from an HTML tag in an anchor", () => {
    const anchors = anchorsOf("# The <code>plan</code> action\n# Nested <<b>b>tags\n# Unclosed <b tag\n");
    assert.deepEqual([...anchors], ["the-plan-action", "nested-btags", "unclosed-b-tag"]);
  });

  it("takes explicit anchors from prose only", () => {
    const code = ["```html", '<a name="example"></a>', "```"].join("\n");
    assert.equal(anchorsOf(code).has("example"), false);
    assert.equal(anchorsOf(`Some prose. <a name="example"></a>\n\n${code}`).has("example"), true);
    assert.equal(anchorsOf('Inline `<a name="example"></a>` code.').has("example"), false);
  });

  it("checks autolinks", () => {
    const text = [
      "Bare http://example.com, and <http://example.org>.",
      "Fine: https://example.com/a. And <https://example.org/b>, www.example.net.",
      "Not twice: [https://example.com/c](https://example.com/c). <!-- doctest: dev -->",
      "Code: `http://in-code.example`.",
    ].join("\n");
    const links = linksOf(text);
    assert.deepEqual(links, [
      { line: 1, target: "http://example.org" },
      { line: 1, target: "http://example.com" },
      { line: 2, target: "https://example.org/b" },
      { line: 2, target: "https://example.com/a" },
      { line: 2, target: "http://www.example.net" },
      { line: 3, target: "https://example.com/c" },
    ]);
    assert.deepEqual(
      links.map(({ target }) => checkLink("README.md", target) !== null),
      [true, true, false, false, true, false]
    );
  });

  it("doesn't read a link's label as a bare URL", () => {
    const text =
      "See [http://example.com](https://example.com), ![http://img.example](https://example.com/i.png) and [http://ref.example][ref].\n\n[ref]: https://example.org/ref";
    assert.deepEqual(linksOf(text), [
      { line: 1, target: "https://example.com" },
      { line: 1, target: "https://example.com/i.png" },
      { line: 3, target: "https://example.org/ref" },
    ]);
    assert.ok(linksOf(text).every(({ target }) => checkLink("README.md", target) === null));
  });

  it("doesn't autolink inside square brackets, as GitHub doesn't", () => {
    const text = [
      "[http://example.com] and [HTTP://Example.com][].",
      "Plain text on GitHub: [http://plain.example], [see http://inner.example] and [http://other.example][missing].",
      "Linked on GitHub: (http://paren.example) and ]http://after.example.",
      "",
      "[http://example.com]: https://example.org",
    ].join("\n");
    assert.deepEqual(linksOf(text), [
      { line: 3, target: "http://paren.example" },
      { line: 3, target: "http://after.example" },
      { line: 5, target: "https://example.org" },
    ]);
  });
});
