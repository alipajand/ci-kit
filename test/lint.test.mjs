import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { normalizeConfig } from "../src/config.mjs";
import { RULES, lintRepository, lintWorkflow, stepConfigSource } from "../src/lint.mjs";
import { OWN_TAG } from "../src/pins.mjs";
import {
  blockScalar,
  flowList,
  inlineScalar,
  listOf,
  needsList,
  plainScalar,
  quotedScalar,
  readWorkflow,
  splitLines,
  strayLine,
  unmodelledLines,
  unreadableKeyLine,
  usesLines,
} from "../src/workflow.mjs";

const ROOT = join(import.meta.dirname, "..");
const SHA = "a".repeat(40);
const TEMPLATE = readFileSync(join(ROOT, "templates/.github/workflows/ci.yml"), "utf8");
const TEMPLATE_CONFIG = normalizeConfig(JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8")));

const rules = (text, config = null) => lintWorkflow(".github/workflows/x.yml", text, config).map((f) => f.rule);

// The template's pins name no release (`# vX.Y.Z: replace with a release commit SHA`). `pinned`
// gives each ci-kit pin a release comment, as `ci-kit upgrade` writes it: an omitted
// `config-source` takes that release's default (`workspace` in 1.x, `base` from 2.0.0).
const PLACEHOLDER = "# vX.Y.Z: replace with a release tag or commit SHA";
const pinned = (text, tag) => {
  assert.ok(text.includes(PLACEHOLDER));
  return text.replaceAll(PLACEHOLDER, `# ${tag}`);
};
// That comment is a claim, not evidence (#138): only a known release's commit says which release
// runs. `own` writes the template's ci-kit pins as `$/<name>`, this repository's own action, which
// is ci-kit only in ci-kit's own repository: elsewhere a wrapper of that name may run any release,
// so it is no evidence either (#138 final review). V190 and V130 are the commits v1.9.0's and v1.3.0's signed tags
// name: v1.9.0's default is `workspace`, and v1.3.0 has no `config-source` input.
const own = (text) => {
  assert.ok(text.includes(PLACEHOLDER));
  return text.replace(
    /alipajand\/ci-kit\/([a-z-]+)@0{40} # vX\.Y\.Z: replace with a release tag or commit SHA/g,
    "$/$1"
  );
};
const V190 = "997561f9956683ba732f400d56f2048efc3fd2e3";
const V130 = "6522385e29306252a8c6cf22b91a38eadf976a70";
const atCommit = (text, sha, comment) => text.replaceAll(`@${"0".repeat(40)} ${PLACEHOLDER}`, `@${sha} # ${comment}`);
const UNKNOWN_PIN = /its pin is no release ci-kit knows by its commit/;

const GOOD = `name: x
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions:
  contents: read
concurrency:
  group: x
jobs:
  build:
    if: github.event.pull_request.draft != true
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@${SHA} # v6
        with:
          persist-credentials: false
      - uses: ./local
      - uses: $/local
      - uses: docker://alpine@sha256:${"b".repeat(64)}
`;

describe("YAML flow scalars", () => {
  it("decodes every YAML 1.2 double-quoted escape, and nothing else", () => {
    const escapes = {
      "\\0": "\0",
      "\\a": "\x07",
      "\\b": "\b",
      "\\t": "\t",
      "\\\t": "\t",
      "\\n": "\n",
      "\\v": "\v",
      "\\f": "\f",
      "\\r": "\r",
      "\\e": "\x1b",
      "\\ ": " ",
      '\\"': '"',
      "\\/": "/",
      "\\\\": "\\",
      "\\N": "\x85",
      "\\_": "\xa0",
      "\\L": "\u2028",
      "\\P": "\u2029",
      "\\x41": "A",
      "\\u00e9": "\u00e9",
      "\\U0001F600": "\u{1F600}",
    };
    for (const [escape, decoded] of Object.entries(escapes)) {
      assert.equal(quotedScalar(` "a${escape}b"`), `a${decoded}b`, escape);
    }
    for (const bad of ["\\q", "\\x4", "\\u12", "\\U00110000", "\\'", "\\"]) {
      assert.equal(quotedScalar(` "a${bad}"`), null, bad);
    }
  });

  it("folds line breaks: a space, a newline per empty line, none after a backslash", () => {
    assert.equal(quotedScalar(' "a\\\n   b"'), "ab");
    assert.equal(quotedScalar(' "a \\\n   b"'), "a b", "white space before the backslash is kept");
    assert.equal(quotedScalar(' "a  \n   b"'), "a b", "white space around a break is dropped");
    assert.equal(quotedScalar(' "a\\t\n b"'), "a\t b", "an escaped tab is content, not white space");
    assert.equal(quotedScalar(' "a\n\n  b"'), "a\nb");
    assert.equal(quotedScalar(' "a\n\n\n  b"'), "a\n\nb");
    assert.equal(quotedScalar(" 'it''s\n  here'"), "it's here");
    assert.equal(quotedScalar(" '\\n'"), "\\n", "no escapes in single quotes");
    assert.equal(quotedScalar(' "a" # c'), "a");
    assert.equal(quotedScalar(' "a"# c'), null);
    assert.equal(quotedScalar(' "a" b'), null);
    assert.equal(quotedScalar(" 'a"), null);
    assert.equal(quotedScalar(" a"), null);
    assert.equal(plainScalar("a", "  b\n\n  c"), "a b\nc");
    assert.equal(plainScalar("a", ""), "a");
    assert.equal(plainScalar("a", "  # c"), null);
    assert.equal(plainScalar("a", "  b #c"), null);
    assert.equal(plainScalar("&x a", ""), null);
  });

  it("matches the YAML 1.2 spec's folding examples, and trims only spaces and tabs", () => {
    // Spec example 7.5 (double-quoted line breaks) and 7.12 (plain lines).
    assert.equal(
      quotedScalar(' "folded \nto a space,\t\n \nto a line feed, or \t\\\n \\ \tnon-content"'),
      "folded to a space,\nto a line feed, or \t \tnon-content"
    );
    assert.equal(
      plainScalar("1st non-empty", "\n 2nd non-empty \n\t3rd non-empty"),
      "1st non-empty\n2nd non-empty 3rd non-empty"
    );
    assert.equal(plainScalar("a ", ""), "a ", "NBSP is content in YAML, not white space");
    assert.equal(plainScalar("-a", ""), "-a");
    for (const first of ["- a", "? a", ": a", "a: b", "a:", "[a]", "{a}", "]a", ",a", "*a", "!a", "%a", "@a", "`a"]) {
      assert.equal(plainScalar(first, ""), null, first);
    }
    assert.equal(plainScalar("a", "  b: c"), null);
  });

  it("decodes a block scalar only where its value is certain", () => {
    const block = (text) => {
      const lines = splitLines(text);
      const end = lines.findIndex((line, i) => i > 0 && /^\S/.test(line) && !line.startsWith("#"));
      const entry = { line: 0, end: end < 0 ? lines.length : end };
      return blockScalar(lines, entry, lines[0].slice(lines[0].indexOf(":") + 1), 0);
    };
    assert.equal(block("k: >-\n  a\n  b\n"), "a b");
    assert.equal(block("k: >\n  a\n  b\n"), "a b\n");
    assert.equal(block("k: |-\n  a\n  b\n"), "a\nb");
    assert.equal(block("k: |\n  a\n  b\n"), "a\nb\n");
    assert.equal(
      block("k: |- # a comment\n  a  \n  # text, not a comment\n# a comment\nnext: x\n"),
      "a  \n# text, not a comment"
    );
    assert.equal(block("k: >-\n  a\n\n  \nnext: x\n"), "a", "trailing empty lines are chomped");
    assert.equal(block("k: >-\nnext: x\n"), "");
    for (const text of [
      "k: >-\n  a\n\n  b\n", // an empty line: a newline in YAML, not a space
      "k: |\n  a\n\n  b\n",
      "k: >-\n\n  a\n", // a leading empty line
      "k: >-\n  a\n    b\n", // more indented: kept on its own line by `>`
      "k: |-\n  a\n   b\n",
      "k: >-\n  a\n\tb\n", // a tab in the indentation
      "k: >-\n  a\n  \tb\n",
      "k: >-\n  a\n# between\n  b\n", // a less-indented comment ends the scalar
      "k: >-\n  a\n     \n", // a trailing line of spaces deeper than the text is text
      "k: >2\n  a\n", // an indentation indicator
      "k: |+\n  a\n", // keep chomping
      "k: >-2\n  a\n",
      "k: >x\n  a\n",
    ]) {
      assert.equal(block(text), null, JSON.stringify(text));
    }
  });
});

describe("workflow reader", () => {
  it("reads triggers, types, jobs and needs in every form", () => {
    const wf = readWorkflow(`on: [push, pull_request]
jobs:
  a:
    runs-on: x
  b:
    needs: a
  c:
    needs: [a, "b"]
  d:
    needs:
      [
        a,
        c,
      ]
  e:
    needs:
      - a
      - d
`);
    assert.deepEqual([...wf.triggers], ["push", "pull_request"]);
    const needs = Object.fromEntries(wf.jobs.map((job) => [job.id, needsList(job.keys.get("needs"))]));
    assert.deepEqual(needs, { a: [], b: ["a"], c: ["a", "b"], d: ["a", "c"], e: ["a", "d"] });
    const block = readWorkflow(`"on":\n  pull_request:\n    types:\n      - opened\n  workflow_dispatch:\n`);
    assert.deepEqual([...block.triggers], ["pull_request", "workflow_dispatch"]);
    assert.deepEqual(block.triggerTypes.get("pull_request"), ["opened"]);
  });

  it("reads a value that is only a comment as no value, so the block below it is the value", () => {
    const triggers = (text) => [...readWorkflow(text).triggers];
    assert.deepEqual(triggers("on: # events\n- merge_group\njobs: {}\n"), ["merge_group"]);
    assert.deepEqual(triggers("on: # events\n  - merge_group\n"), ["merge_group"]);
    assert.deepEqual(triggers("on: # events\n  push:\n    branches: [main]\n  merge_group:\n"), [
      "push",
      "merge_group",
    ]);
    assert.deepEqual(triggers("on:# not a comment\n  push:\n"), []);
    assert.deepEqual(triggers("on: push # c\n"), ["push"]);
    assert.deepEqual(triggers("on: push #c\n"), ["push"]);
    const wf = readWorkflow("jobs:\n  a:\n    steps: # the steps\n    - run: x\n    - run: y\n    runs-on: z\n");
    const steps = wf.jobs[0].keys.get("steps");
    assert.equal(steps.inline, "");
    assert.equal(steps.block, "    - run: x\n    - run: y");
    assert.equal(wf.jobs[0].keys.get("runs-on").inline, "z");
    assert.equal(unreadableKeyLine(wf.lines, 2, wf.lines.length, 4), -1, "a list at its key's indentation is read");
    assert.equal(
      unreadableKeyLine(
        wf.lines.map((line) => line.replace(" # the steps", " x")),
        2,
        6,
        4
      ),
      3
    );
  });

  it("decodes one-line scalars and flow lists only in the forms it models", () => {
    for (const [raw, value] of [
      [" merge_group", "merge_group"],
      [" merge_group # c", "merge_group"],
      [" 'it''s'", "it's"],
      [' "merge\\x5fgroup"', "merge_group"],
      [' "merge\\u005Fgroup" # c', "merge_group"],
      [' "\\U0000006d"', "m"],
      ["", ""],
      [" # c", ""],
    ]) {
      assert.equal(inlineScalar(raw), value, raw);
    }
    for (const raw of [' "a\\qb"', " &a x", " *a", " !!str x", " [x]", " {a: b}", " |", " a: b", ' "a" b', " 'a"]) {
      assert.equal(inlineScalar(raw), null, raw);
    }
    assert.deepEqual(flowList(" [push, \"merge\\x5fgroup\", 'a,b'] # c"), ["push", "merge_group", "a,b"]);
    assert.deepEqual(flowList(" [ ]"), []);
    for (const raw of [
      " [a,",
      " [a, [b]]",
      " [a, {b: c}]",
      " [a,, b]",
      " [a, b,]",
      ' [a, "b\\q"]',
      " [a] b",
      " [a #c]",
      " [*a]",
      " x",
    ]) {
      assert.equal(flowList(raw), null, raw);
    }
    const entry = (raw, block = "") => ({ raw, inline: raw.trim(), block });
    assert.deepEqual(listOf(entry(" opened")), ["opened"]);
    assert.deepEqual(listOf(entry("", "  - opened\n  # c\n  - 'closed'")), ["opened", "closed"]);
    for (const [raw, block] of [
      ["", "  - opened\n    - closed"],
      ["", "  - opened\n  closed: x"],
      ["", "  - *a"],
      ["", ""],
      [" [a,", "  b]"],
      [" a", "  b"],
    ]) {
      assert.equal(listOf(entry(raw, block)), null, `${raw}|${block}`);
    }
  });

  it("finds the YAML it doesn't model outside strings, comments and block scalars", () => {
    const found = (text) => Object.fromEntries(unmodelledLines(splitLines(text)));
    assert.deepEqual(
      found(
        [
          "%YAML 1.2",
          "---",
          "a: &x 1",
          "b: *x",
          "c: !!str 2",
          "<<: *x",
          "? d",
          ": 3",
          "e: [1, *x]",
          "f: {g: !t 4}",
          'h: "a\\qb"',
          "- &y i",
          "...",
          'j: "a',
          '  \\q b"',
        ].join("\n")
      ),
      {
        0: "a directive",
        2: "an anchor",
        3: "an alias",
        4: "a tag",
        5: "a merge key",
        6: "a complex key",
        8: "an alias",
        9: "a tag",
        10: "a double-quoted string with an escape YAML 1.2 doesn't define",
        11: "an anchor",
        12: "a second document",
        13: "a double-quoted string with an escape YAML 1.2 doesn't define",
      }
    );
    // Text, not YAML structure: comments, strings, block scalars and plain scalars that run on.
    const text = [
      "--- # the document",
      "a: x # &b *c !d",
      'b: "&a *b !c" # x',
      "c: 'it''s *x'",
      "d: |",
      "  *x &y !z",
      "  ? a",
      "e: a && b *c !d",
      "f: >-",
      "    - &x",
      "  g: x",
      "h: one",
      "  *two &three",
      "i: ${{ !cancelled() }}",
      "j: [\"*a\", 'b']",
      'k: "multi',
      '  *line &string"',
      "l:",
      "  - run: |",
      "      echo *",
      "    with:",
      "      m: 'x'",
    ].join("\n");
    assert.deepEqual(found(text), {});
    assert.deepEqual(
      found("a:\n  - |\n    *x\n  - *y\n"),
      { 3: "an alias" },
      "a block scalar ends at its parent's indent"
    );
    assert.deepEqual(found("- a: |\n    *x\n  b: *y\n"), { 2: "an alias" }, "a key after a block scalar is read");
  });

  it("reads a `uses:` value as YAML decodes it, and says when it can't be certain", () => {
    const read = (text) => usesLines(splitLines(text)).map(({ ref, certain }) => [ref, certain]);
    assert.deepEqual(
      read(
        [
          `- uses: actions/checkout@${SHA} # v6`,
          `- uses: "actions/check\\x6fut@v6"`,
          "- uses: './local'",
          '- "uses": x@v1',
          "- uses : x@v1",
          '- uses: "x\\q@v1"',
          "- uses: *ref",
          "- uses:",
          "- usesx: y",
          "- name: uses: x",
          "- &s uses: x@v1",
          "- !t uses: x@v1",
          "- ? uses",
          "steps: [{uses: x@v1}]",
        ].join("\n")
      ),
      [
        [`actions/checkout@${SHA}`, true],
        ["actions/checkout@v6", true],
        ["./local", true],
        ["x@v1", false],
        ["x@v1", false],
        ["x\\q@v1", false],
        ["*ref", false],
        ["", false],
        ["x@v1", false],
        ["x@v1", false],
        ["", false],
        ["", false],
      ]
    );
  });
});

describe("YAML ci-kit can't read with certainty", () => {
  // Each construct, through the two rules that read `on:` and a concurrency group: the concurrency
  // rule (pull_request or push) and the merge-queue rule (merge_group, and its groups). `on` is
  // the decoded triggers, or null when ci-kit can't be certain of them.
  const workflow = ({ head = "", on, concurrency = "" }) =>
    `${head}name: x\n${on}permissions:\n  contents: read\n${concurrency}jobs:\n  build:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps:\n      - run: echo\n`;
  const ON = [
    ["a plain name", "on: merge_group\n", ["merge_group"]],
    ["a single-quoted name", "on: 'merge_group'\n", ["merge_group"]],
    ["a single-quoted name with ''", "on: 'it''s'\n", ["it's"]],
    ["a modelled \\x escape", 'on: "merge\\x5fgroup"\n', ["merge_group"]],
    ["a modelled \\u escape", 'on: "pull\\u005frequest"\n', ["pull_request"]],
    [
      "an escaped mapping key",
      'on:\n  "merge\\x5fgroup":\n  workflow_dispatch:\n',
      ["merge_group", "workflow_dispatch"],
    ],
    ["an escaped flow-list item", 'on: [workflow_dispatch, "merge\\x5fgroup"]\n', ["workflow_dispatch", "merge_group"]],
    ["an escaped block-list item", 'on:\n  - "push"\n  - "merge\\x5fgroup"\n', ["push", "merge_group"]],
    ["a comment-only value and an indentless list", "on: # events\n- merge_group\n", ["merge_group"]],
    ["a comment-only value and a mapping", "on: # events\n  push:\n", ["push"]],
    ["an escape YAML 1.2 doesn't define", 'on: "merge\\qgroup"\n', null],
    ["an escape in a mapping key", 'on:\n  "merge\\qgroup":\n', null],
    ["an anchor", "on: &t merge_group\n", null],
    ["an anchor on a trigger", "on:\n  &t merge_group:\n", null],
    ["an alias", "on: *triggers\n", null],
    ["an alias in a list", "on:\n  - workflow_dispatch\n  - *queue\n", null],
    ["a tag", "on: !!str merge_group\n", null],
    ["a tag on a key", "on:\n  !!str merge_group:\n", null],
    ["a merge key", "on:\n  <<: *triggers\n  workflow_dispatch:\n", null],
    ["a complex key", "on:\n  ? merge_group\n  : {}\n", null],
    ["a directive", "on: workflow_dispatch\n", null, "%YAML 1.2\n---\n"],
    ["a flow list over two lines", "on: [workflow_dispatch,\n  merge_group]\n", null],
    ["a nested flow list", "on: [workflow_dispatch, [merge_group]]\n", null],
    ["a flow mapping", "on: {merge_group: {}}\n", null],
    ["a block scalar", "on: >-\n  merge_group\n", null],
    ["a list item with more lines", "on:\n  - workflow_dispatch\n    merge_group\n", null],
    ["a quoted on key", '"o\\x6e": merge_group\n', ["merge_group"]],
    ["an on key ci-kit can't read", "? on\n: merge_group\n", null],
  ];
  const GROUP = [
    ["a plain group", "concurrency: ci-${{ github.sha }}\n", true],
    ["a single-quoted group", "concurrency: 'ci-${{ github.sha }}'\n", true],
    ["a modelled escape", 'concurrency: "ci-\\x24{{ github.sha }}"\n', true],
    ["an escape YAML 1.2 doesn't define", 'concurrency: "ci-${{ github.sha }}\\q"\n', false],
    ["an anchor", "concurrency: &c ci-${{ github.sha }}\n", false],
    ["an alias", "concurrency: *c\n", false],
    ["a tag", "concurrency: !!str ci-${{ github.sha }}\n", false],
    ["a tag on the group", "concurrency:\n  group: !!str ci-${{ github.sha }}\n", false],
    ["a merge key", "concurrency:\n  group: ci-${{ github.sha }}\n  <<: *c\n", false],
    ["a complex key", "concurrency:\n  ? group\n  : ci-${{ github.sha }}\n", false],
    ["a flow mapping", "concurrency: {group: ci-${{ github.sha }}}\n", false],
    ["a directive", "concurrency: ci-${{ github.sha }}\n", false, "%YAML 1.2\n---\n"],
  ];
  const rule = (text, name) => lintWorkflow(".github/workflows/x.yml", text, null).filter((f) => f.rule === name);
  const certainty = (name) => new RegExp(`with certainty[^]*\`# ci-kit-ignore: ${name} <reason>\``);

  for (const [label, on, expected, head] of ON) {
    it(`\`on:\` with ${label}`, () => {
      const wf = readWorkflow(workflow({ head, on }));
      if (expected) {
        assert.deepEqual([...wf.triggers], expected);
        assert.equal(wf.onUncertain, -1);
      } else {
        assert.ok(wf.onUncertain >= 0, "uncertain");
      }
      const concurrency = rule(workflow({ head, on }), "concurrency");
      const queue = rule(workflow({ head, on, concurrency: "concurrency: x\n" }), "merge-queue");
      if (!expected) {
        // One finding on every line ci-kit can't be certain of, so an ignore on one leaves the rest.
        assert.deepEqual(
          concurrency.map((f) => f.line),
          wf.onDoubts.map((line) => line + 1)
        );
        assert.equal(wf.onDoubts[0], wf.onUncertain);
        for (const f of concurrency) {
          assert.match(f.message, certainty("concurrency"));
        }
        assert.match(queue[0]?.message ?? "", certainty("merge-queue"));
        // Cleared by the inline ignore its message names, on every line it reports.
        const lines = workflow({ head, on }).split("\n");
        for (const line of [...wf.onDoubts].reverse()) {
          lines.splice(line, 0, "# ci-kit-ignore: concurrency checked");
        }
        assert.deepEqual(rule(lines.join("\n"), "concurrency"), [], "ignored");
        if (wf.onDoubts.length > 1) {
          // An ignore on the first line alone leaves the others reported.
          const first = workflow({ head, on }).split("\n");
          first.splice(wf.onUncertain, 0, "# ci-kit-ignore: concurrency checked");
          assert.equal(rule(first.join("\n"), "concurrency").length, wf.onDoubts.length - 1, "the rest");
        }
        return;
      }
      const triggered = expected.includes("pull_request") || expected.includes("push");
      assert.deepEqual(
        concurrency.map((f) => f.message),
        triggered ? ["No `concurrency:`; superseded pull request runs keep running."] : []
      );
      assert.deepEqual(
        queue.map((f) => f.message.replace(/\..*/, "")),
        expected.includes("merge_group")
          ? [
              "The workflow's concurrency group is the same for every merge group, so one queued run cancels or replaces another",
            ]
          : []
      );
    });
  }

  for (const [label, concurrency, unique, head = ""] of GROUP) {
    it(`a concurrency group with ${label}`, () => {
      const text = workflow({ head, on: "on:\n  pull_request:\n  merge_group:\n", concurrency });
      assert.deepEqual(rule(text, "concurrency"), [], "the concurrency rule needs only the key");
      const queue = rule(text, "merge-queue");
      if (unique) {
        assert.deepEqual(queue, []);
      } else {
        assert.equal(queue.length >= 1, true);
        assert.match(queue[0].message, certainty("merge-queue"));
      }
    });
  }
});

describe("line breaks and stray characters", () => {
  const MERGE_GROUP = TEMPLATE.replace(/group: .*\n/, "group: ci-${{ github.workflow }}\n");
  const LF = [
    [GOOD, null],
    [GOOD.replace(/on:\n(?: {2,}.*\n)+/, "on: push\n"), null],
    [GOOD.replace("concurrency:\n  group: x\n", 'concurrency: "ci-${{ github.sha }}"\n'), null],
    [GOOD.replace("concurrency:\n  group: x\n", "concurrency: >-\n  ci-${{ github.sha }}\n"), null],
    [GOOD.replace("concurrency:\n  group: x\n", ""), null],
    [GOOD.replace("    timeout-minutes: 5\n", ""), null],
    [TEMPLATE, TEMPLATE_CONFIG],
    [MERGE_GROUP, TEMPLATE_CONFIG],
    [TEMPLATE.replace("config-source: base", "config-source: workspace"), TEMPLATE_CONFIG],
    ...readdirSync(join(ROOT, ".github/workflows")).map((name) => [
      readFileSync(join(ROOT, ".github/workflows", name), "utf8"),
      null,
    ]),
  ];

  it("reads a CRLF or lone-CR file exactly as its LF copy", () => {
    for (const [text, config] of LF) {
      const lf = lintWorkflow(".github/workflows/x.yml", text, config);
      for (const [name, copy] of [
        ["CRLF", text.replaceAll("\n", "\r\n")],
        ["CR", text.replaceAll("\n", "\r")],
        ["BOM", `﻿${text.replaceAll("\n", "\r\n")}`],
      ]) {
        assert.deepEqual(lintWorkflow(".github/workflows/x.yml", copy, config), lf, `${name}: ${text.slice(0, 60)}`);
      }
    }
    // The inline keys a CRLF file used to lose: a trigger and a concurrency group.
    const crlf = (text) => readWorkflow(text.replaceAll("\n", "\r\n"));
    assert.deepEqual([...crlf("on: push\njobs: {}\n").triggers], ["push"]);
    assert.equal(crlf('concurrency: "ci-${{ github.sha }}"\n').top.get("concurrency").inline, '"ci-${{ github.sha }}"');
    assert.equal(
      crlf("concurrency: >-\n  ci-${{ github.sha }}\n").top.get("concurrency").block,
      "  ci-${{ github.sha }}"
    );
    assert.deepEqual(
      rules(GOOD.replace("concurrency:\n  group: x\n", "concurrency: ci\n").replaceAll("\n", "\r\n")),
      []
    );
    assert.deepEqual(splitLines("a\r\nb\rc\nd"), ["a", "b", "c", "d"]);
  });

  it("reports a character YAML parsers read differently, which could hide a key", () => {
    for (const char of [" ", " ", "\x85", "\x00", "\x1b", "\x7f", "\x9b", "﻿"]) {
      const text = GOOD.replace("permissions:\n  contents: read\n", `permissions:\n  contents: read${char}\n`);
      assert.deepEqual(rules(text), ["workflow-text"], JSON.stringify(char));
      assert.equal(lintWorkflow(".github/workflows/x.yml", text)[0].line, 6);
    }
    assert.equal(strayLine(splitLines(`﻿${GOOD}`)), -1, "a leading byte order mark is allowed");
    assert.equal(strayLine(["a\tb"]), -1, "a tab is text");
  });
});

describe("lint rules", () => {
  it("documents every rule it reports", () => {
    for (const rule of Object.keys(RULES)) {
      assert.ok(RULES[rule].length > 10, rule);
    }
  });

  it("passes a workflow that follows the rules", () => {
    assert.deepEqual(rules(GOOD), []);
  });

  it("reports a `uses:` it can't read with certainty, for pinning and checkout", () => {
    const step = `      - uses: actions/checkout@${SHA} # v6\n`;
    for (const uses of [
      '      - uses: "actions/check\\qout@v6"\n',
      "      - uses: *checkout\n",
      "      - uses : actions/checkout@v6\n",
    ]) {
      const found = lintWorkflow("x.yml", GOOD.replace(step, uses)).filter((f) => f.line === 15);
      assert.deepEqual(
        found.map((f) => f.rule),
        ["pinned-uses", "checkout-credentials"],
        uses
      );
      for (const f of found) {
        assert.match(f.message, new RegExp(`with certainty[^]*ci-kit-ignore: ${f.rule}`));
      }
    }
    // A step written as a flow mapping is a `uses:` ci-kit doesn't read.
    const flow = lintWorkflow("x.yml", GOOD.replace(step, "      - {uses: actions/checkout@v6}\n"));
    assert.deepEqual(
      flow.filter((f) => f.line === 15).map((f) => f.rule),
      ["pinned-uses", "checkout-credentials"]
    );
    // Shell text in a block scalar holds no key: neither `{uses: demo}` nor a heredoc's `uses:`.
    const script =
      "      - run: |\n          echo '{uses: demo}'\n          cat <<'YAML'\n          uses: actions/checkout@v6\n" +
      '          YAML\n      - run: >-\n          echo "{uses: demo}"\n';
    assert.deepEqual(rules(GOOD.replace("      - uses: ./local\n", script)), []);
    // A line less indented than the block scalar's first line is where parsers can disagree: read.
    const shallow = "      - run: |\n            echo\n          uses: actions/checkout@v6\n";
    assert.deepEqual(rules(GOOD.replace("      - uses: ./local\n", shallow)), ["pinned-uses"]);
    // An escape YAML 1.2 defines is read as the action it names.
    const escaped = GOOD.replace(step, `      - uses: "actions/check\\x6fut@${SHA}" # v6\n`);
    assert.deepEqual(rules(escaped), []);
    assert.deepEqual(rules(escaped.replace("persist-credentials: false", 'persist-credentials: "f\\x61lse"')), []);
    assert.deepEqual(rules(escaped.replace("persist-credentials: false", "persist-credentials: !!str false")), [
      "checkout-credentials",
    ]);
  });

  it("reports concurrency and timeouts it can't read with certainty for every job", () => {
    const noGroup = GOOD.replace("concurrency:\n  group: x\n", "");
    const perJob = noGroup.replace("    timeout-minutes: 5\n", "    timeout-minutes: 5\n    concurrency: x\n");
    assert.deepEqual(rules(perJob), []);
    const hidden = lintWorkflow("x.yml", perJob.replace("jobs:\n", "jobs:\n  ? other\n  : {runs-on: x}\n"));
    assert.match(
      hidden.find((f) => f.rule === "concurrency")?.message ?? "",
      /can't read this line as a job with certainty/
    );
    assert.equal(hidden.find((f) => f.rule === "concurrency").line, 8);
    // So does an `on:` ci-kit can't read with certainty, which could name pull_request.
    const uncertain = lintWorkflow(
      "x.yml",
      perJob.replace(/on:\n(?: {2,}.*\n)+/, "on: *triggers\n").replace("jobs:\n", "jobs:\n  other : {runs-on: x}\n")
    );
    assert.deepEqual(
      uncertain
        .filter((f) => f.rule === "concurrency")
        .map((f) => [f.line, /can't read this line as a job/.test(f.message)]),
      [[6, true]]
    );
    // And a job ci-kit can't read could run on a runner with no timeout.
    assert.deepEqual(
      hidden.filter((f) => f.rule === "timeout").map((f) => f.line),
      [8, 9]
    );
    // No job read at all is no job with a group.
    // A flow-form `jobs:` reads as no job: no job with a group, and none ci-kit can see a timeout on.
    const flow = lintWorkflow(
      "x.yml",
      noGroup.replace(/jobs:\n[^]*$/, "jobs: {build: {runs-on: x, concurrency: x}}\n")
    );
    assert.deepEqual(
      flow.map((f) => f.rule),
      ["concurrency", "timeout"]
    );
    const jobsLine = noGroup.split("\n").indexOf("jobs:") + 1;
    assert.equal(flow[1].line, jobsLine);
    assert.match(
      flow[1].message,
      /can't read this line as a job with certainty[^]*`# ci-kit-ignore: timeout <reason>`/
    );
    const merged = lintWorkflow(
      "x.yml",
      GOOD.replace("    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n", "    <<: *runner\n")
    );
    assert.match(
      merged.find((f) => f.rule === "timeout")?.message ?? "",
      /can't read job `build` with certainty \(job `build` uses a merge key\)/
    );
  });

  it("reports draft skipping when the pull_request types can't be read with certainty", () => {
    const types = "    types: [opened, synchronize, reopened, ready_for_review]\n";
    for (const [from, to] of [
      [types, "    types: *types\n"],
      ["  pull_request:\n" + types, "  pull_request: {types: [opened, ready_for_review]}\n"],
      ["  pull_request:\n" + types, "  ? pull_request\n  : {}\n"],
    ]) {
      const found = lintWorkflow("x.yml", GOOD.replace(from, to)).filter((f) => f.rule === "draft-ready");
      assert.match(found[0]?.message ?? "", /can't read the `pull_request` trigger's `types:` with certainty/, to);
    }
  });

  it("requires permissions, concurrency and timeouts", () => {
    assert.deepEqual(rules(GOOD.replace("permissions:\n  contents: read\n", "")), ["permissions"]);
    assert.deepEqual(rules(GOOD.replace("concurrency:\n  group: x\n", "")), ["concurrency"]);
    assert.deepEqual(rules(GOOD.replace("    timeout-minutes: 5\n", "")), ["timeout"]);
    // A called workflow needs no concurrency of its own: the caller's would be cancelled.
    const called = GOOD.replace(/on:\n(?: {2,}.*\n)+/, "on:\n  workflow_call:\n").replace(
      "concurrency:\n  group: x\n",
      ""
    );
    assert.deepEqual(rules(called), []);
  });

  it("requires pinned actions and images", () => {
    assert.deepEqual(rules(GOOD.replace(`checkout@${SHA}`, "checkout@v6")), ["pinned-uses"]);
    assert.deepEqual(rules(GOOD.replace(/alpine@sha256:\w+/, "alpine:3")), ["pinned-uses"]);
  });

  it("takes an exact ci-kit release tag it knows as pinned, and nothing like one", () => {
    const step = `      - uses: actions/checkout@${SHA} # v6\n`;
    const pinnedAt = (uses) => {
      const found = lintWorkflow("x.yml", GOOD.replace(step, `${step}      - uses: ${uses}\n`)).filter(
        (f) => f.rule === "pinned-uses"
      );
      return found.map((f) => f.message);
    };
    // Positive controls: ci-kit's own repository, an exact tag it knows (the release table's or
    // its own), any action path, the repository's name in any case GitHub accepts.
    for (const uses of [
      "alipajand/ci-kit/plan@v1.9.0",
      "alipajand/ci-kit/result@v1.0.0",
      `alipajand/ci-kit/lint@${OWN_TAG}`,
      `Alipajand/CI-Kit/plan@${OWN_TAG}`,
      `alipajand/ci-kit/plan@${OWN_TAG} # ${OWN_TAG}`,
    ]) {
      assert.deepEqual(pinnedAt(uses), [], uses);
    }
    // Negative controls: aliases, a later or malformed tag, a branch, a fork's or a look-alike
    // repository's tag, a tag a comment vouches for, and another publisher's tag.
    for (const uses of [
      "alipajand/ci-kit/plan@v2",
      "alipajand/ci-kit/plan@v2.0",
      "alipajand/ci-kit/plan@v99.0.0",
      "alipajand/ci-kit/plan@v2.0.0-rc.1",
      "alipajand/ci-kit/plan@V1.9.0",
      "alipajand/ci-kit/plan@v01.9.0",
      "alipajand/ci-kit/plan@main",
      "alipajand/ci-kit/plan@refs/tags/v1.9.0",
      "fork/ci-kit/plan@v1.9.0",
      "alipajand/ci-kit-action@v1.9.0",
      "alipajand/ci-kit.evil/plan@v1.9.0",
      // A letter that lower-cases to ASCII (the Kelvin sign), and a path that leaves the repository.
      "alipajand/ci-\u212Ait/plan@v1.9.0",
      "alipajand/ci-kit/../../x/y@v1.9.0",
      "alipajand/ci-kit/./plan@v1.9.0",
      "alipajand/ci-kit/plan@v99.0.0 # 997561f9956683ba732f400d56f2048efc3fd2e3",
      "actions/checkout@v6.0.0",
    ]) {
      assert.equal(pinnedAt(uses).length, 1, uses);
    }
    assert.match(pinnedAt("alipajand/ci-kit/plan@v99.0.0")[0], /names no ci-kit release this ci-kit knows/);
    assert.match(pinnedAt("fork/ci-kit/plan@v1.9.0")[0], /isn't pinned to a full commit SHA/);
  });

  it("takes no release tag when the config requires SHAs (lint.requireSha)", () => {
    const step = `      - uses: actions/checkout@${SHA} # v6\n`;
    const text = GOOD.replace(step, `${step}      - uses: alipajand/ci-kit/plan@v1.9.0\n`);
    assert.deepEqual(
      lintWorkflow("x.yml", text).filter((f) => f.rule === "pinned-uses"),
      []
    );
    const strict = lintWorkflow("x.yml", text, null, { requireSha: true }).filter((f) => f.rule === "pinned-uses");
    assert.equal(strict.length, 1);
    assert.match(strict[0].message, /requires full commit SHAs \(lint\.requireSha\)/);
    // A SHA pin still passes, and so does every rule but this one.
    assert.deepEqual(lintWorkflow("x.yml", GOOD, null, { requireSha: true }), []);
    const root = mkdtempSync(join(tmpdir(), "ci-kit-require-sha-"));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(join(root, ".github/workflows/x.yml"), text);
    writeFileSync(
      join(root, ".github/ci-kit.json"),
      JSON.stringify({
        version: 1,
        workflow: ".github/workflows/none.yml",
        jobs: { test: { paths: ["**"] } },
        lint: { requireSha: true },
      })
    );
    const found = lintRepository(root).filter((f) => f.rule === "pinned-uses");
    assert.equal(found.length, 1, JSON.stringify(found));
  });

  it("requires persist-credentials: false on every checkout", () => {
    assert.deepEqual(rules(GOOD.replace("persist-credentials: false", "fetch-depth: 0")), ["checkout-credentials"]);
    assert.deepEqual(rules(GOOD.replace("persist-credentials: false", "persist-credentials: true")), [
      "checkout-credentials",
    ]);
    // The same text inside another input's value isn't the input.
    const hidden = "ref: |\n            persist-credentials: false";
    assert.deepEqual(rules(GOOD.replace("persist-credentials: false", hidden)), ["checkout-credentials"]);
    assert.deepEqual(rules(GOOD.replace("persist-credentials: false", 'persist-credentials: "false" # q')), []);
  });

  it("requires ready_for_review when drafts are skipped", () => {
    assert.deepEqual(rules(GOOD.replace(", ready_for_review", "")), ["draft-ready"]);
    const bracket = GOOD.replaceAll("pull_request.draft", 'pull_request["draft"]');
    assert.notEqual(bracket, GOOD);
    assert.deepEqual(rules(bracket.replace(", ready_for_review", "")), ["draft-ready"]);
  });

  it("honours an inline ignore with its reason", () => {
    const ignored = GOOD.replace(
      `      - uses: actions/checkout@${SHA} # v6`,
      `      # ci-kit-ignore: pinned-uses (trusted first-party tag, reviewed)\n      - uses: actions/checkout@v6`
    );
    assert.deepEqual(rules(ignored), []);
  });
});

describe("plan wiring", () => {
  it("passes the template", () => {
    assert.deepEqual(lintWorkflow("t.yml", TEMPLATE, TEMPLATE_CONFIG), []);
  });

  const broken = (from, to) => {
    assert.ok(TEMPLATE.includes(from), from);
    return lintWorkflow("t.yml", TEMPLATE.replace(from, to), TEMPLATE_CONFIG).map((f) => `${f.rule}: ${f.message}`);
  };

  it("requires the plan job to expose mode and every planned job", () => {
    assert.match(broken("      mode: ${{ steps.plan.outputs.mode }}\n", "").join(), /expose output `mode`/);
    assert.match(
      broken("      migrations: ${{ fromJSON(steps.plan.outputs.jobs)['migrations'] }}\n", "").join(),
      /plan-job: .*migrations/
    );
  });

  it("requires every planned job's guard to fail open", () => {
    const guard = "needs.changes.result != 'success' || needs.changes.outputs.test-api != 'false'";
    assert.match(
      broken(guard, "needs.changes.outputs.test-api != 'false'").join(),
      /plan-guard: .*must run when the plan fails/
    );
    assert.match(
      broken(guard, "needs.changes.result != 'success'").join(),
      /plan-guard: .*outputs\.test-api != 'false'/
    );
    assert.match(
      broken(
        "${{ !cancelled() && (github.event.pull_request.draft != true || needs.changes.result == 'success') && (needs.changes.result != 'success' || needs.changes.outputs.migrations",
        "${{ (github.event.pull_request.draft != true || needs.changes.result == 'success') && (needs.changes.result != 'success' || needs.changes.outputs.migrations"
      ).join(),
      /plan-guard: Job `migrations` its `if:` lacks `!cancelled\(\)`/
    );
  });

  it("reports a job the wiring reads that holds YAML ci-kit can't read with certainty", () => {
    for (const [from, to, rule] of [
      [
        "          persist-credentials: false\n          fetch-depth: 0",
        "          persist-credentials: &p false\n          fetch-depth: 0",
        "plan-job",
      ],
      ["  test-api:\n", "  test-api:\n    <<: *defaults\n", "plan-guard"],
      ["  build:\n", "  build:\n    env: !!map {}\n", "always-run"],
      ["  result:\n", "  result:\n    ? needs\n    : [changes]\n", "result-job"],
    ]) {
      const found = broken(from, to).filter((f) => f.startsWith(`${rule}: `));
      assert.match(found.join(), new RegExp(`can't read job \`[\\w-]+\` with certainty[^]*ci-kit-ignore: ${rule}`), to);
    }
    // A closed double-quoted `uses:` whose only fault is an escape YAML 1.2 doesn't define (`\q`):
    // the finding is on that line and names the escape.
    const plan =
      "        uses: alipajand/ci-kit/plan@0000000000000000000000000000000000000000 # vX.Y.Z: replace with a release tag or commit SHA";
    const escaped = '        uses: "alipajand/ci-kit/pl\\qan@0000000000000000000000000000000000000000" # vX.Y.Z';
    assert.ok(TEMPLATE.includes(plan));
    const lines = TEMPLATE.replace(plan, escaped).split("\n");
    const at = lines.indexOf(escaped) + 1;
    const job = lintWorkflow("t.yml", lines.join("\n"), TEMPLATE_CONFIG).filter((f) => f.rule === "plan-job");
    assert.deepEqual(
      job.map((f) => [
        f.line,
        /can't read job `changes` with certainty \(this line has a double-quoted string with an escape YAML 1\.2 doesn't define\)/.test(
          f.message
        ),
      ]),
      [[at, true]]
    );
    // A line of `jobs:` that isn't a job ci-kit reads could be one the result job must need.
    assert.match(
      broken("  result:\n", "  ? hidden\n  : {runs-on: x}\n  result:\n").join("\n"),
      /result-job: ci-kit can't read this line as a job with certainty/
    );
    // An `if:` is read as YAML decodes it.
    const guard =
      "${{ !cancelled() && (github.event.pull_request.draft != true || needs.changes.result == 'success') && (needs.changes.result != 'success' || needs.changes.outputs.test-api != 'false') }}";
    assert.deepEqual(broken(guard, `"${guard.replace("!cancelled", "\\x21cancelled")}"`), []);
    // A modelled escape is read as what it decodes to: the template's plan step, unchanged.
    assert.deepEqual(
      broken(
        "        uses: alipajand/ci-kit/plan@0000000000000000000000000000000000000000",
        '        uses: "alipajand/ci-kit/pl\\x61n@0000000000000000000000000000000000000000"'
      ),
      []
    );
  });

  it("requires the always-run job to run when the plan failed", () => {
    assert.match(
      broken(
        "(needs.changes.result != 'success' || needs.changes.outputs.mode != 'markdown')",
        "needs.changes.outputs.mode != 'markdown'"
      ).join(),
      /always-run: /
    );
  });

  it("requires the result job to run always() and need every job", () => {
    assert.match(
      broken("    if: always()\n    needs: [changes, build,", "    needs: [changes, build,").join(),
      /result-job: .*always\(\)/
    );
    assert.match(
      broken(
        "needs: [changes, build, agents, test-api, test-web, migrations, e2e]",
        "needs: [changes, build, agents, test-api, test-web, migrations]"
      ).join(),
      /result-job: .*`e2e`/
    );
  });

  it("requires the plan and result steps to read the config from the same source", () => {
    // An omitted input takes the default of the release the step is pinned to (#44): `base` from
    // 2.0.0, the same source as `base` written out; `workspace` on a 1.x pin; and unknown on a
    // pin that names no release, which is a finding, never a pass.
    const RESULT_SOURCE = "          config-source: base\n          needs:";
    const PLAN_SOURCE =
      "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n";
    const at = (tag, from, to) =>
      lintWorkflow("t.yml", pinned(TEMPLATE, tag).replace(from, to), TEMPLATE_CONFIG).map(
        (f) => `${f.rule}: ${f.message}`
      );
    // A `# v2.0.0` comment on a commit that is no release ci-kit knows doesn't say the step reads the
    // base, and neither does a local `$/<name>`, which may wrap any release: unknown, a finding.
    const ownAt = (from, to) =>
      lintWorkflow("t.yml", own(TEMPLATE).replace(from, to), TEMPLATE_CONFIG).map((f) => `${f.rule}: ${f.message}`);
    for (const local of [ownAt(RESULT_SOURCE, "          needs:"), ownAt(PLAN_SOURCE, "")]) {
      assert.equal(local.length, 1, local.join("\n"));
      assert.match(
        local[0],
        /^config-source: This (plan|result) step gives no `config-source`, and its pin is no release/
      );
    }
    for (const [tag, from, to] of [
      ["v2.0.0", RESULT_SOURCE, "          needs:"],
      ["v2.1.3", PLAN_SOURCE, ""],
    ]) {
      const claimed = at(tag, from, to);
      assert.equal(claimed.length, 1, claimed.join("\n"));
      assert.match(
        claimed[0],
        /^config-source: This (plan|result) step gives no `config-source`, and its pin is no release/
      );
    }
    const onOne = at("v1.9.0", RESULT_SOURCE, "          needs:");
    assert.equal(onOne.length, 2, onOne.join("\n"));
    assert.match(
      onOne.join(),
      /workspace-config: This result step gives no `config-source` and is pinned to a 1\.x release/
    );
    assert.match(
      onOne.join(),
      /config-source: The plan step reads the config from `base` and the result step from `workspace`/
    );
    const unnamed = broken(RESULT_SOURCE, "          needs:");
    assert.equal(unnamed.length, 1, unnamed.join("\n"));
    assert.match(
      unnamed[0],
      /^config-source: This result step gives no `config-source`, and its pin is no release ci-kit knows/
    );
    assert.match(
      broken(
        "          config-source: base\n          needs:",
        "          config-source: workspace\n          needs:"
      ).join(),
      /config-source: .*from `base` and the result step from `workspace`/
    );
    assert.match(
      broken(PLAN_SOURCE, "").join(),
      /^config-source: This plan step gives no `config-source`, and its pin is no release ci-kit knows/
    );
    assert.match(
      broken(
        "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n",
        "          config-source: workspace\n"
      ).join(),
      /config-source: The plan step reads the config from `workspace` and the result step from `base`/
    );
    const quoted = broken(
      "          config-source: base\n          needs:",
      '          config-source: "base" # quoted\n          needs:'
    );
    assert.deepEqual(quoted, []);
    // A `config-source:` line inside another input's value isn't the input: the step omits it,
    // so it reads its release's default, which a local action doesn't say.
    const hidden = ownAt(
      "          config-source: base\n          needs:",
      "          note: |\n            config-source: workspace\n          needs:"
    );
    assert.equal(hidden.length, 1, hidden.join("\n"));
    assert.match(hidden[0], /^config-source: This result step gives no `config-source`, and its pin is no release/);
    // The runner trims an input, so a padded value reads as the same source.
    const padded = broken(
      "          config-source: base\n          needs:",
      '          config-source: " base "\n          needs:'
    );
    assert.deepEqual(padded, []);
  });

  it("reads config-source from every ci-kit result step in the job, not the first alone", () => {
    const second = (
      input,
      tag = "vX.Y.Z",
      uses = `alipajand/ci-kit/result@0000000000000000000000000000000000000000 # ${tag}`
    ) =>
      broken(
        "          plan-evidence: recompute\n",
        "          plan-evidence: recompute\n\n      - name: Judge again\n" +
          `        uses: ${uses}\n` +
          `        with:\n${input}          needs: \${{ toJSON(needs) }}\n`
      ).filter((f) => f.startsWith("config-source:"));
    assert.deepEqual(second("          config-source: base\n"), []);
    assert.match(second("", null, "$/result").join(), UNKNOWN_PIN, "a local action may wrap any release");
    assert.deepEqual(second("          config-source: base\n", null, "$/result"), [], "its input written out is read");
    assert.match(second("", "v2.0.0").join(), UNKNOWN_PIN, "a # v2.0.0 comment is no evidence of 2.0");
    assert.match(second("").join(), UNKNOWN_PIN);
    assert.match(
      second("", null, `alipajand/ci-kit/result@${V190} # v2.0.0`).join(),
      /This result step reads the config from `workspace`, and the job's first result step/,
      "v1.9.0's commit runs v1.9.0, whose default is the workspace, whatever its comment says"
    );
    assert.match(
      second("", "v1.9.0").join(),
      /This result step reads the config from `workspace`, and the job's first result step/,
      "an omitted input on a 1.x pin reads the workspace, 1.x's default"
    );
    const workspace = second("          config-source: workspace\n");
    assert.equal(workspace.length, 2, workspace.join("\n"));
    assert.match(workspace.join(), /The plan step reads the config from `base` and the result step from `workspace`/);
    assert.match(
      workspace.join(),
      /This result step reads the config from `workspace`, and the job's first result step/
    );
    assert.match(second("          config-source: *anchor\n").join(), /can't read the result step's `config-source`/);
  });

  it("reports config-source: workspace on a plan or result step, on the input's line (workspace-config, #44)", () => {
    const opted = (text) => lintWorkflow("t.yml", text, TEMPLATE_CONFIG).filter((f) => f.rule === "workspace-config");
    assert.deepEqual(opted(TEMPLATE), []);
    const both = TEMPLATE.replaceAll("          config-source: base\n", "          config-source: workspace\n");
    const found = opted(both);
    assert.equal(found.length, 2, JSON.stringify(found));
    const lines = both.split("\n");
    for (const f of found) {
      assert.match(lines[f.line - 1], /^\s+config-source: workspace$/);
      assert.match(f.message, /This (plan|result) step sets `config-source: workspace`/);
      assert.match(f.message, /# ci-kit-ignore: workspace-config <reason>/);
    }
    assert.deepEqual(
      found.map((f) => f.message.split(" ")[1]),
      ["plan", "result"]
    );
    // Both read the same source, so the comparison has nothing to say.
    assert.deepEqual(
      lintWorkflow("t.yml", both, TEMPLATE_CONFIG).filter((f) => f.rule === "config-source"),
      []
    );
    // An ignore comment on the input's line keeps a deliberate opt-out, and only that rule.
    const kept = both.replaceAll(
      "          config-source: workspace\n",
      "          config-source: workspace # ci-kit-ignore: workspace-config every author can edit the workflow\n"
    );
    assert.deepEqual(lintWorkflow("t.yml", kept, TEMPLATE_CONFIG), []);
    const mixed = TEMPLATE.replace(
      "          config-source: base\n          needs:",
      "          config-source: workspace # ci-kit-ignore: workspace-config reviewed\n          needs:"
    );
    assert.deepEqual(
      lintWorkflow("t.yml", mixed, TEMPLATE_CONFIG).map((f) => f.rule),
      ["config-source"],
      "the ignore keeps the opt-out, not the mismatch"
    );
    // A quoted or block-scalar workspace is the same input; one ci-kit can't read isn't reported here.
    assert.equal(opted(TEMPLATE.replace("config-source: base", 'config-source: "workspace"')).length, 1);
    assert.equal(opted(TEMPLATE.replace("config-source: base", "config-source: >-\n            workspace")).length, 1);
    assert.deepEqual(opted(TEMPLATE.replace("config-source: base", "config-source: *source")), []);
    assert.ok(RULES["workspace-config"].includes("config-source: workspace"));
  });

  it("never reads a config-source it can't see as the default: unread is a finding (#138 review)", () => {
    // Each is YAML the runner reads as `config-source: workspace` (or decides at run time), in a
    // form this reader doesn't decode. Read as absent, it would take the default, `base`, and pass.
    const all = (text) => lintWorkflow("t.yml", text, TEMPLATE_CONFIG).map((f) => `${f.rule}: ${f.message}`);
    const INPUT = "          config-source: base\n";
    const unread = /^config-source: ci-kit can't read the (plan|result) step's `config-source` with certainty/;
    for (const [what, to] of [
      ["a space before the colon", "          config-source : workspace\n"],
      ["an expression", "          config-source: ${{ vars.CONFIG_SOURCE }}\n"],
      [
        "an expression that picks workspace",
        "          config-source: ${{ github.event_name == 'pull_request' && 'workspace' || 'base' }}\n",
      ],
    ]) {
      const found = all(TEMPLATE.replaceAll(INPUT, to));
      assert.equal(found.length, 2, `${what}: ${found.join("\n")}`);
      for (const f of found) assert.match(f, unread, what);
    }
    // A flow mapping for the whole `with:`, on the plan step alone: the result step still says
    // `base`, and the plan step is unread, not taken for `base` too.
    const PLAN_WITH =
      "        with:\n          # Read .github/ci-kit.json from the pull request's base commit, so a pull request can't\n" +
      "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n";
    assert.ok(TEMPLATE.includes(PLAN_WITH));
    const flow = all(TEMPLATE.replace(PLAN_WITH, "        with: { config-source: workspace }\n"));
    assert.equal(flow.length, 1, flow.join("\n"));
    assert.match(flow[0], /^config-source: ci-kit can't read the plan step's `config-source` with certainty/);
    // `with :` hides every input of the step the same way.
    const spaced = all(TEMPLATE.replace(PLAN_WITH, "        with :\n          config-source: workspace\n"));
    assert.ok(
      spaced.some((f) => /^config-source: ci-kit can't read the plan step's `config-source`/.test(f)),
      spaced.join("\n")
    );
    // A quoted key with an escape is one the reader decodes: the input, reported as the opt-out.
    const escaped = all(TEMPLATE.replaceAll(INPUT, '          "config-\\x73ource": workspace\n'));
    assert.equal(escaped.length, 2, escaped.join("\n"));
    for (const f of escaped) assert.match(f, /^workspace-config: This (plan|result) step sets/);
    // Controls: the same reader passes the template, and reads an empty `with: {}` as no inputs.
    assert.deepEqual(all(TEMPLATE), []);
    const empty = all(TEMPLATE.replace(PLAN_WITH, "        with: {}\n").replace(INPUT, ""));
    assert.equal(empty.length, 2, empty.join("\n"));
    for (const f of empty)
      assert.match(f, /^config-source: This (plan|result) step gives no `config-source`, and its pin is no release/);
  });

  it("takes an omitted config-source from the pin's release, not from this ci-kit's default (#138 review)", () => {
    const opted = (text) => lintWorkflow("t.yml", text, TEMPLATE_CONFIG).filter((f) => f.rule === "workspace-config");
    const omitted = TEMPLATE.replaceAll("          config-source: base\n", "");
    // A 1.x action's default is `workspace`: the 2.0 lint must not report that workflow as reading the base.
    const one = opted(pinned(omitted, "v1.9.0"));
    assert.equal(one.length, 2, JSON.stringify(one));
    for (const f of one) {
      assert.match(f.message, /gives no `config-source` and is pinned to a 1\.x release, whose default is `workspace`/);
      assert.match(f.message, /Set `config-source: base` on it, or move the pin to 2\.0 or later/);
    }
    // A local `$/<name>` is this repository's own action, which may wrap any release: unknown.
    const local = lintWorkflow("t.yml", own(omitted), TEMPLATE_CONFIG);
    assert.deepEqual(
      local.map((f) => f.rule),
      ["config-source", "config-source"],
      JSON.stringify(local)
    );
    // A comment that names 2.0 is a claim, not evidence: unknown, a finding, never a pass.
    const claimed = lintWorkflow("t.yml", pinned(omitted, "v2.0.0"), TEMPLATE_CONFIG);
    assert.deepEqual(
      claimed.map((f) => f.rule),
      ["config-source", "config-source"],
      JSON.stringify(claimed)
    );
    for (const f of claimed) assert.match(f.message, UNKNOWN_PIN);
    // v1.9.0's own commit with a v2.0.0 comment runs v1.9.0: the pull request's own config.
    const misled = opted(atCommit(omitted, V190, "v2.0.0"));
    assert.equal(misled.length, 2, JSON.stringify(misled));
    for (const f of misled) assert.match(f.message, /pinned to a 1\.x release, whose default is `workspace`/);
    // An exact release tag of alipajand/ci-kit that ci-kit knows is evidence: its tags are
    // immutable. v1.9.0's reads the pull request's own config, and this ci-kit's own tag runs its
    // own default, the base. An alias (`v2`), a later release, a fork's tag or an upper-case `V` is
    // a claim: one that names 1.x is reported, and one that names 2 is unknown, not `base`.
    const SHA = "@0000000000000000000000000000000000000000 # vX.Y.Z: replace with a release tag or commit SHA";
    const configSource = (text) =>
      lintWorkflow("t.yml", text, TEMPLATE_CONFIG).filter((f) => f.rule === "config-source");
    assert.equal(opted(omitted.replaceAll(SHA, "@v1")).length, 2);
    assert.equal(opted(omitted.replaceAll(SHA, "@v1.9.0")).length, 2);
    assert.deepEqual(opted(omitted.replaceAll(SHA, "@v2")), []);
    assert.deepEqual(configSource(omitted.replaceAll(SHA, `@${OWN_TAG}`)), []);
    for (const claim of ["@v2", "@v99.0.0", "@V2.0.0", "@v2.0.0-rc.1"]) {
      const unknown = configSource(omitted.replaceAll(SHA, claim));
      assert.equal(unknown.length, 2, `${claim}: ${JSON.stringify(unknown)}`);
      for (const f of unknown) assert.match(f.message, UNKNOWN_PIN);
    }
    const forked = configSource(omitted.replaceAll(SHA, `@${OWN_TAG}`).replaceAll("alipajand/ci-kit/", "fork/ci-kit/"));
    assert.equal(forked.length, 2, JSON.stringify(forked));
    for (const f of forked) assert.match(f.message, UNKNOWN_PIN);
    const unnamed = lintWorkflow("t.yml", omitted, TEMPLATE_CONFIG).map((f) => f.rule);
    assert.deepEqual(unnamed, ["config-source", "config-source"], "no release named: unknown, a finding, never a pass");
    // The input written out decides on a release that has it: `base` on a 1.x pin reads the base,
    // on v1.9.0's commit as on a commit ci-kit doesn't know.
    assert.deepEqual(lintWorkflow("t.yml", pinned(TEMPLATE, "v1.9.0"), TEMPLATE_CONFIG), []);
    assert.deepEqual(lintWorkflow("t.yml", atCommit(TEMPLATE, V190, "v1.9.0"), TEMPLATE_CONFIG), []);
    assert.deepEqual(lintWorkflow("t.yml", pinned(TEMPLATE, "v2.0.0"), TEMPLATE_CONFIG), []);
    // v1.3.0 has no such input, so `base` on its commit reads the pull request's own config, even
    // under a comment that names a later release. No comment clears a known release.
    for (const comment of ["v1.9.0", "v2.0.0", "v1.3.0"]) {
      const old = opted(atCommit(TEMPLATE, V130, comment));
      assert.equal(old.length, 2, `${comment}: ${JSON.stringify(old)}`);
      for (const f of old) assert.match(f.message, /pinned to a release before 1\.4\.0/, comment);
    }
    // A known release decides over a comment that claims an older one: v1.9.0's commit has the input.
    assert.deepEqual(lintWorkflow("t.yml", atCommit(TEMPLATE, V190, "v1.3.0"), TEMPLATE_CONFIG), []);
    // Upper-case hex is no commit's own SHA, so it's no evidence: the claim of 1.3.0 stands.
    assert.equal(opted(atCommit(TEMPLATE, V190.toUpperCase(), "v1.3.0")).length, 2);
  });

  it("reads a step as the runner does: name case, YAML null, an old pin, a step it can't read (#138 second review)", () => {
    const SHA = "0000000000000000000000000000000000000000";
    const found = (step) =>
      lintWorkflow(
        "other.yml",
        `${GOOD}\n  replan:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps:\n${step}`,
        null
      )
        .filter((f) => f.rule === "workspace-config")
        .map((f) => f.message);
    const step = (uses, inputs) => `      - uses: ${uses}\n        with:\n${inputs}          token: x\n`;
    const sets = /^This result step sets `config-source: workspace`/;
    const unsure = /^ci-kit can't tell which config this result step reads/;
    const RESULT = `alipajand/ci-kit/result@${SHA}`;

    // GitHub reads an input's name whatever its case: `Config-Source` is the input.
    for (const name of ["Config-Source", "CONFIG-SOURCE", "config-Source"]) {
      const cased = found(step(`${RESULT} # v2.0.0`, `          ${name}: workspace\n`));
      assert.equal(cased.length, 1, name);
      assert.match(cased[0], sets, name);
    }
    // Two keys that name it: which one the action gets isn't this reader's to say.
    const twice = found(
      step(`${RESULT} # v2.0.0`, "          config-source: base\n          Config-Source: workspace\n")
    );
    assert.match(twice[0], unsure);
    // And a repository's name whatever its case: `alipajand/CI-Kit/result` is ci-kit's action.
    const repository = found(step(`alipajand/CI-Kit/result@${SHA} # v2.0.0`, "          config-source: workspace\n"));
    assert.match(repository[0], sets);
    assert.match(found(step(`AliPajand/Ci-Kit/result@${SHA} # v1.9.0`, ""))[0], /pinned to a 1\.x release/);

    // A YAML null gives the action no value, so the release's default applies.
    for (const written of ["~", "null", "Null", "NULL", "~ # nothing", ""]) {
      const one = found(step(`${RESULT} # v1.9.0`, `          config-source: ${written}\n`));
      assert.equal(one.length, 1, written);
      assert.match(one[0], /gives no `config-source` and is pinned to a 1\.x release/, written);
      assert.match(found(step("$/result", `          config-source: ${written}\n`))[0], unsure, written);
      assert.match(found(step(`${RESULT} # v2.0.0`, `          config-source: ${written}\n`))[0], unsure, written);
    }
    // A value the action doesn't know isn't `base`: the action refuses it, and lint says it can't tell.
    for (const written of ["Workspace", "BASE", "head", "'null'"]) {
      assert.match(found(step(`${RESULT} # v2.0.0`, `          config-source: ${written}\n`))[0], unsure, written);
    }

    // `config-source` came with 1.4.0. An older release ignores it and reads the pull request's config.
    for (const tag of ["v1.3.2", "v1.0.0"]) {
      for (const inputs of ["          config-source: base\n", ""]) {
        const old = found(step(`${RESULT} # ${tag}`, inputs));
        assert.equal(old.length, 1, tag);
        assert.match(old[0], /pinned to a release before 1\.4\.0, which has no `config-source` input/, tag);
      }
    }
    assert.match(found(step("alipajand/ci-kit/result@v1.3", "          config-source: base\n"))[0], /before 1\.4\.0/);
    assert.deepEqual(found(step(`${RESULT} # v1.4.0`, "          config-source: base\n")), []);
    assert.deepEqual(found(step("alipajand/ci-kit/result@v1", "          config-source: base\n")), []);

    // A comment that names two releases doesn't say which one runs.
    for (const comment of ["# pinned before v2.0.0: v1.9.0", "# ci-kit-ignore: pinned-uses off v2.0.0, runs v1.9.0"]) {
      assert.match(found(step(`${RESULT} ${comment}`, ""))[0], unsure, comment);
    }
    assert.match(found(step(`${RESULT} # v1.9.0 (was v1.9.0)`, ""))[0], /pinned to a 1\.x release/);

    // A quoted value that runs past its line puts text where a key would stand.
    const runOn = found(
      step(
        `${RESULT} # v2.0.0`,
        '          config-source: workspace\n          needs: "a\n          config-source: base\n          "\n'
      )
    );
    assert.match(runOn[0], unsure);

    // A step this reader can't attribute its `uses:` to still runs: never silence.
    const bareDash = found(
      `      -\n        uses: ${RESULT} # v1.9.0\n        with:\n          config-source: workspace\n`
    );
    assert.equal(bareDash.length, 1, JSON.stringify(bareDash));
    assert.match(bareDash[0], unsure);
    const longName = found(
      `      - name: "CI\n          result"\n        uses: ${RESULT} # v1.9.0\n        with:\n          config-source: workspace\n`
    );
    assert.equal(longName.length, 1, JSON.stringify(longName));
    assert.match(longName[0], unsure);
    const flowStep = found(`      - { uses: "${RESULT}", with: { config-source: workspace } }\n`);
    assert.equal(flowStep.length, 1, JSON.stringify(flowStep));
    assert.match(flowStep[0], unsure);
    // Controls: the plain forms of the same steps.
    assert.match(found(step(`${RESULT} # v1.9.0`, "          config-source: workspace\n"))[0], sets);
    assert.match(found(step("$/result", ""))[0], unsure);
    assert.deepEqual(found(step("$/result", "          config-source: base\n")), []);
    assert.match(found(step(`${RESULT} # v2.0.0`, ""))[0], unsure);
    assert.deepEqual(found(`      - { uses: "actions/checkout@${SHA}" }\n`), []);
  });

  it("never reads config-source through a composite action or a called reusable workflow (#138)", () => {
    const all = (text) => lintWorkflow("t.yml", text, TEMPLATE_CONFIG);
    // The judge in a local composite action: lint can't see its step, its pin or its input.
    const composite = TEMPLATE.replace(/uses: alipajand\/ci-kit\/result@[^\n]*/, "uses: ./.github/actions/judge");
    assert.notEqual(composite, TEMPLATE);
    const hidden = all(composite);
    assert.deepEqual(
      hidden.map((f) => f.rule),
      ["result-job"],
      JSON.stringify(hidden)
    );
    assert.match(hidden[0].message, /has no ci-kit result step of its own/);
    assert.equal(stepConfigSource(composite, "result", "result"), null);
    // The judge in a called reusable workflow, as the whole result job.
    const called = TEMPLATE.replace(
      /\n  result:\n[\s\S]*$/,
      "\n  result:\n    if: always()\n    needs: [changes, build, agents, test-api, test-web, migrations]\n" +
        `    uses: alipajand/ci-kit/.github/workflows/judge.yml@${V190} # v2.0.0\n`
    );
    assert.ok(all(called).some((f) => f.rule === "result-job" && /no ci-kit result step of its own/.test(f.message)));
    // The plan job as a called reusable workflow: its plan step isn't seen, and nothing reads as `base`.
    const plan = /\n  changes:\n[\s\S]*?\n(?=  build:\n)/.exec(TEMPLATE)[0];
    const reusable = TEMPLATE.replace(plan, `\n  changes:\n    uses: ./.github/workflows/plan.yml\n`);
    assert.ok(all(reusable).some((f) => f.rule === "plan-isolation"));
    assert.ok(all(reusable).some((f) => f.rule === "plan-job"));
    assert.equal(stepConfigSource(reusable, "changes", "plan"), null);
    // Control: the template's own result step.
    assert.deepEqual(all(TEMPLATE), []);
  });

  it("reports a plan or result step it can't read in the configured jobs too (#138 second review)", () => {
    const all = (text) => lintWorkflow("t.yml", text, TEMPLATE_CONFIG).map((f) => `${f.rule}: ${f.message}`);
    const USES = "        uses: alipajand/ci-kit/result@";
    assert.ok(TEMPLATE.includes(`      - name: Check every job against the plan\n${USES}`));
    const bare = all(TEMPLATE.replace(`      - name: Check every job against the plan\n${USES}`, `      -\n${USES}`));
    assert.ok(
      bare.some((f) => /^config-source: ci-kit can't read this result step \(its `uses:` isn't a plain key/.test(f)),
      bare.join("\n")
    );
    const cased = all(TEMPLATE.replaceAll("          config-source: base\n", "          Config-Source: workspace\n"));
    assert.equal(
      cased.filter((f) => /^workspace-config: This (plan|result) step sets/.test(f)).length,
      2,
      cased.join("\n")
    );
    const old = all(pinned(TEMPLATE, "v1.3.2"));
    assert.equal(old.filter((f) => /^workspace-config: .*before 1\.4\.0/.test(f)).length, 2, old.join("\n"));
  });

  it("reports the opt-out on any ci-kit plan or result step, in any job of any workflow (#138 review)", () => {
    const opted = (text, config) =>
      lintWorkflow("other.yml", text, config).filter((f) => f.rule === "workspace-config");
    const other = (uses, input) =>
      `${GOOD}\n  replan:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps:\n` +
      `      - uses: ${uses}\n        with:\n${input}          token: x\n`;
    const SHA = "0000000000000000000000000000000000000000";
    for (const name of ["plan", "result"]) {
      // A workflow the config doesn't name, with no config at all.
      const set = opted(
        other(`alipajand/ci-kit/${name}@${SHA} # v2.0.0`, "          config-source: workspace\n"),
        null
      );
      assert.equal(set.length, 1, JSON.stringify(set));
      assert.match(set[0].message, new RegExp(`This ${name} step sets \`config-source: workspace\``));
      const one = opted(other(`alipajand/ci-kit/${name}@${SHA} # v1.9.0`, ""), null);
      assert.match(one[0].message, /pinned to a 1\.x release/);
      const unread = opted(
        other(`alipajand/ci-kit/${name}@${SHA} # v2.0.0`, "          config-source: ${{ vars.X }}\n"),
        null
      );
      assert.match(unread[0].message, /ci-kit can't tell which config this (plan|result) step reads/);
      const unnamed = opted(other(`alipajand/ci-kit/${name}@${SHA}`, ""), null);
      assert.match(unnamed[0].message, /ci-kit can't tell which config this (plan|result) step reads/);
      assert.match(
        opted(other(`alipajand/ci-kit/${name}@${SHA} # v2.0.0`, ""), null)[0].message,
        /ci-kit can't tell which config this (plan|result) step reads.*its pin is no release ci-kit knows/
      );
      assert.match(
        opted(other(`alipajand/ci-kit/${name}@${V190} # v2.0.0`, ""), null)[0].message,
        /pinned to a 1\.x release/
      );
      assert.deepEqual(opted(other(`alipajand/ci-kit/${name}@${SHA}`, "          config-source: base\n"), null), []);
      // ci-kit's own action by path, `./<name>` or `$/<name>`, is this repository's own action: a
      // wrapper of that name may run any release, so an omitted input is unknown (#138 final review).
      for (const local of [`./${name}`, `$/${name}`]) {
        assert.match(
          opted(other(local, ""), null)[0].message,
          /ci-kit can't tell which config this (plan|result) step reads/
        );
        assert.deepEqual(opted(other(local, "          config-source: base\n"), null), []);
      }
      // A local action that only ends in the name isn't ci-kit's.
      assert.deepEqual(opted(other(`./tools/${name}`, "          config-source: workspace\n"), null), []);
    }
    // Another job of the planned workflow: reported there too, once.
    const extra = TEMPLATE.replace(
      "\njobs:\n",
      `\njobs:\n  replan:\n    name: Replan\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps:\n` +
        `      - uses: alipajand/ci-kit/plan@${SHA} # v2.0.0\n        with:\n          config-source: workspace\n`
    );
    assert.notEqual(extra, TEMPLATE);
    assert.equal(opted(extra, TEMPLATE_CONFIG).length, 1);
  });

  it("reads config-source from ci-kit's plan step, not a local action whose path ends in plan", () => {
    const local = broken(
      "      - name: Plan the jobs\n",
      "      - name: Our own planning\n        uses: ./tools/plan\n\n      - name: Plan the jobs\n"
    );
    assert.deepEqual(
      local.filter((f) => f.startsWith("config-source:")),
      []
    );
  });

  it("requires the plan's evidence as a plan job output when the result step checks it (#26)", () => {
    const output =
      "      evidence: ${{ steps.plan.outputs.evidence }} # what the plan saw, for CI result's plan-evidence check\n";
    assert.match(
      broken(output, "").join(),
      /plan-evidence: The result step checks the plan's evidence \(`plan-evidence: recompute`\), but plan job `changes` doesn't expose/
    );
    assert.deepEqual(broken("          plan-evidence: recompute", "          plan-evidence: off"), []);
    const verify = lintWorkflow(
      "t.yml",
      TEMPLATE.replace(output, "").replace("plan-evidence: recompute", 'plan-evidence: "verify"'),
      TEMPLATE_CONFIG
    );
    assert.deepEqual(
      verify.map((f) => f.rule),
      ["plan-evidence"]
    );
    // The output must be the plan step's, not another step's (empty) output.
    assert.match(
      broken(output, output.replace("steps.plan.", "steps.other.")).join(),
      /plan-evidence: .*doesn't expose `evidence: \$\{\{ steps\.plan\.outputs\.evidence \}\}` from its plan step/
    );
    // An expression is a value the lint can't read: it isn't `off`, so the output is required.
    const expression = lintWorkflow(
      "t.yml",
      TEMPLATE.replace(output, "").replace("plan-evidence: recompute", "plan-evidence: ${{ 'recompute' }}"),
      TEMPLATE_CONFIG
    );
    assert.deepEqual(
      expression.map((f) => f.rule),
      ["plan-evidence"]
    );
    assert.deepEqual(broken("          plan-evidence: recompute", "          plan-evidence: ${{ 'recompute' }}"), []);
  });

  it("requires the plan's evidence as a plan job output for run-evidence write, which reads its config digest (#26)", () => {
    const output =
      "      evidence: ${{ steps.plan.outputs.evidence }} # what the plan saw, for CI result's plan-evidence check\n";
    const runEvidence = (text) =>
      lintWorkflow(
        "t.yml",
        // The step's input (indented), not the comment above it that names it.
        text.replace(
          /\n {10}plan-evidence: recompute\n/,
          "\n          plan-evidence: off\n          run-evidence: write\n"
        ),
        TEMPLATE_CONFIG
      );
    assert.deepEqual(runEvidence(TEMPLATE), []);
    const missing = runEvidence(TEMPLATE.replace(output, ""));
    assert.deepEqual(
      missing.map((f) => f.rule),
      ["plan-evidence"]
    );
    assert.match(
      missing[0].message,
      /The result step checks the plan's evidence \(`run-evidence: write`\), but plan job `changes` doesn't expose/
    );
    // run-evidence off asks for nothing.
    const off = lintWorkflow(
      "t.yml",
      TEMPLATE.replace(output, "").replace(
        /\n {10}plan-evidence: recompute\n/,
        "\n          plan-evidence: off\n          run-evidence: off\n"
      ),
      TEMPLATE_CONFIG
    );
    assert.deepEqual(off, []);
  });

  it("lets nothing but actions/checkout run in the plan job before the plan (#15)", () => {
    const plan = "      - name: Plan the jobs\n        id: plan\n";
    assert.match(
      broken(plan, "      - name: Install\n        run: npm ci\n\n" + plan).join(),
      /plan-isolation: Step `Install` runs in `changes` before the plan/
    );
    assert.match(
      broken(plan, "      - uses: actions/setup-node@0000000000000000000000000000000000000000 # v1\n\n" + plan).join(),
      /plan-isolation: Step `actions\/setup-node@0{40}` runs in `changes` before the plan/
    );
    assert.match(broken(plan, "      - run: ./tamper.sh\n" + plan).join(), /plan-isolation: Step `run` runs/);
    // A local action named plan isn't ci-kit's plan, and a `uses:` line inside a multiline name
    // isn't the step's action.
    const local = "      - uses: ./tools/plan\n      - name: Install\n        run: npm ci\n\n";
    assert.match(
      broken(plan, local + plan).join(),
      /plan-isolation: Step `\.\/tools\/plan`.*plan-isolation: Step `Install`/s
    );
    const named =
      "      - name: |\n          uses: actions/checkout@0000000000000000000000000000000000000000\n" +
      "          persist-credentials: false\n        run: npm ci\n\n";
    assert.match(broken(plan, named + plan).join(), /plan-isolation: Step `run` runs/);
    const unclosed =
      '      - name: "Checkout\n        uses: actions/checkout@0000000000000000000000000000000000000000"\n';
    assert.match(broken(plan, unclosed + "        run: npm ci\n\n" + plan).join(), /plan-isolation: Step `run` runs/);
    const ignored = broken(
      plan,
      "      # ci-kit-ignore: plan-isolation reads nothing the plan uses\n      - name: Install\n        run: npm ci\n" +
        plan
    );
    assert.deepEqual(ignored, []);
    // Since 1.7.0 (#26) nothing may run after the plan either: a job output could name that step.
    const after = broken(
      "          config-source: base\n\n  # Always-run",
      "          config-source: base\n\n      - name: After\n        run: echo done\n\n  # Always-run"
    );
    assert.deepEqual(after, [
      "plan-isolation: Step `After` runs in `changes` after the plan. Nothing may: a job output could name it " +
        "instead of the plan, and it runs with the plan job's token. Move it to another job.",
    ]);
  });

  it("lets the plan job do nothing but check out and plan (#26)", () => {
    const end = "          config-source: base\n\n  # Always-run";
    const rules = (from, to) => broken(from, to).filter((line) => line.startsWith("plan-isolation: "));
    // Another action after the plan, and a second plan step.
    assert.match(
      rules(
        end,
        end.replace("\n\n  #", "\n      - uses: actions/upload-artifact@" + "0".repeat(40) + "\n\n  #")
      ).join(),
      /Step `actions\/upload-artifact@0{40}` runs in `changes` after the plan/
    );
    const second =
      "          config-source: base\n      - id: again\n        uses: alipajand/ci-kit/plan@" +
      "0".repeat(40) +
      "\n\n  #";
    assert.match(rules(end, second.replace("  #", "  # Always-run")).join(), /A second plan step runs in `changes`/);
    // Write permissions, `write-all`, and permissions ci-kit can't read.
    const perms = "      contents: read\n      pull-requests: read # the merge-conflict check\n    outputs:";
    assert.match(
      rules(perms, perms.replace("contents: read", "contents: write")).join(),
      /gets a token that can write \(contents: write\)/
    );
    const block = "    permissions:\n" + perms;
    assert.match(
      rules(block, "    permissions: write-all\n    outputs:").join(),
      /gets a token that can write \(write-all\)/
    );
    assert.deepEqual(rules(block, "    permissions: read-all\n    outputs:"), []);
    assert.deepEqual(rules(block, "    permissions: {}\n    outputs:"), []);
    assert.match(
      rules(block, "    permissions: ${{ 'read-all' }}\n    outputs:").join(),
      /can't read the plan job's `permissions:` with certainty/
    );
    assert.match(
      rules(perms, perms.replace("contents: read", "contents: ${{ 'read' }}")).join(),
      /can't read the plan job's `permissions:` with certainty/
    );
    // A key the reader skips (`contents : write`, a flow mapping) isn't read-only either.
    for (const scope of ["contents : write", "? contents\n      : write", "{ contents: write }"]) {
      const text = scope.startsWith("{") ? `    permissions: ${scope}\n    outputs:` : null;
      assert.match(
        (text ? rules(block, text) : rules(perms, perms.replace("contents: read", scope))).join(),
        /can't read the plan job's `permissions:` with certainty/,
        scope
      );
    }
    // `env:` on the job, on the plan step, or a loader variable for every job; a container; a matrix.
    assert.match(
      rules(
        block,
        block.replace("    outputs:", "    env:\n      NODE_OPTIONS: --require ./x.js\n    outputs:")
      ).join(),
      /Plan job `changes` sets `env:`/
    );
    const step = "        id: plan\n";
    assert.match(
      rules(step, step + "        env:\n          NODE_OPTIONS: --require ./x.js\n").join(),
      /Step `Plan the jobs` in `changes` sets `env:`/
    );
    assert.match(
      rules(
        "permissions:\n  contents: read\n\n",
        "permissions:\n  contents: read\n\nenv:\n  NODE_OPTIONS: --require ./x.js\n  FORCE_COLOR: 1\n\n"
      ).join(),
      /The workflow sets `NODE_OPTIONS` for every job/
    );
    // The search path for the programs the plan runs (a `git` from the checkout), and git's own variables.
    for (const name of [
      "PATH",
      "Path",
      "node_options",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_KEY_0",
      "GIT_EXEC_PATH",
      "BASH_ENV",
    ]) {
      assert.match(
        rules(
          "permissions:\n  contents: read\n\n",
          `permissions:\n  contents: read\n\nenv:\n  ${name}: ./tools\n  FORCE_COLOR: 1\n\n`
        ).join(),
        new RegExp(`The workflow sets \`${name}\` for every job, .* what git shows it`),
        name
      );
    }
    assert.deepEqual(
      rules("permissions:\n  contents: read\n\n", "permissions:\n  contents: read\n\nenv:\n  FORCE_COLOR: 1\n\n"),
      []
    );
    // A workflow `env:` the reader can't take key by key could hide one.
    for (const env of ["env: { NODE_OPTIONS: --require ./x.js }", "env:\n  NODE_OPTIONS : --require ./x.js"]) {
      assert.match(
        rules("permissions:\n  contents: read\n\n", `permissions:\n  contents: read\n\n${env}\n\n`).join(),
        /can't read the workflow's `env:` with certainty/,
        env
      );
    }
    assert.deepEqual(rules("permissions:\n  contents: read\n\n", "permissions:\n  contents: read\n\nenv: {}\n\n"), []);
    assert.match(
      rules(block, block.replace("    outputs:", "    container: node:24\n    outputs:")).join(),
      /sets `container:`/
    );
    assert.match(
      rules(
        block,
        block.replace("    outputs:", "    strategy:\n      matrix:\n        n: [1, 2]\n    outputs:")
      ).join(),
      /sets `strategy:`: a matrix runs several plans/
    );
    assert.match(
      rules(
        block,
        block.replace("    outputs:", "    services:\n      db:\n        image: postgres:17\n    outputs:")
      ).join(),
      /sets `services:`: service containers run other code beside the plan/
    );
    // A self-hosted runner, in any spelling of runs-on; an ignore comment for an ephemeral one.
    const runner =
      "    # Runs on a draft too: its plan selects the draft profile's jobs, or none without one.\n    runs-on: ubuntu-24.04";
    for (const value of ["self-hosted", "[self-hosted, linux]", "\n      - self-hosted\n      - linux"]) {
      assert.match(rules(runner, runner.replace("ubuntu-24.04", value)).join(), /runs on a self-hosted runner/, value);
    }
    assert.deepEqual(
      rules(runner, runner.replace("ubuntu-24.04", "self-hosted # ci-kit-ignore: plan-isolation ephemeral runners")),
      []
    );
    // A runner ci-kit can't tell is GitHub-hosted: a group, a custom label, two labels, an expression.
    for (const value of [
      "\n      group: internal-builders",
      "[linux, x64]",
      "build-box",
      "[ubuntu-24.04, gpu]",
      "${{ inputs.runner }}",
    ]) {
      assert.match(
        rules(runner, runner.replace("ubuntu-24.04", value)).join(),
        /can't tell that plan job `changes`'s `runs-on:` is a GitHub-hosted runner/,
        value
      );
    }
    for (const value of ["ubuntu-latest", "ubuntu-22.04-arm", "windows-11-arm", "macos-15-xlarge", "[ubuntu-24.04]"]) {
      assert.deepEqual(rules(runner, runner.replace("ubuntu-24.04", value)), [], value);
    }
    assert.deepEqual(
      rules(
        runner,
        runner.replace("ubuntu-24.04", "build-box # ci-kit-ignore: plan-isolation reviewed ephemeral pool")
      ),
      []
    );
    // No permissions at all: neither the job nor the workflow.
    const neither = TEMPLATE.replace("permissions:\n  contents: read\n\n", "").replace(block, "    outputs:");
    assert.match(
      lintWorkflow("t.yml", neither, TEMPLATE_CONFIG)
        .filter((f) => f.rule === "plan-isolation")
        .map((f) => f.message)
        .join(),
      /sets no `permissions:` and the workflow none either/
    );
  });

  it("requires every configured job to exist", () => {
    const config = normalizeConfig({
      ...JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8")),
      alwaysRun: ["build", "typecheck"],
    });
    assert.match(
      lintWorkflow("t.yml", TEMPLATE, config)
        .map((f) => f.message)
        .join(),
      /alwaysRun names `typecheck`/
    );
  });
});

describe("draft-profile rule", () => {
  const PROFILED = normalizeConfig({
    ...JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8")),
    draft: { jobs: ["test-api", "migrations"] },
  });
  const found = (text, config = PROFILED) =>
    lintWorkflow("t.yml", text, config)
      .filter((f) => f.rule === "draft-profile")
      .map((f) => f.message);
  const edit = (from, to) => {
    assert.ok(TEMPLATE.includes(from), from);
    return TEMPLATE.replace(from, to);
  };
  const OLD_GUARD = (job) =>
    `\${{ !cancelled() && github.event.pull_request.draft != true && (needs.changes.result != 'success' || needs.changes.outputs.${job} != 'false') }}`;
  const NEW_GUARD = (job) =>
    `\${{ !cancelled() && (github.event.pull_request.draft != true || needs.changes.result == 'success') && (needs.changes.result != 'success' || needs.changes.outputs.${job} != 'false') }}`;

  it("passes the template with a profile, and a workflow without one", () => {
    assert.deepEqual(lintWorkflow("t.yml", TEMPLATE, PROFILED), []);
    // Without a profile the rule reads nothing: drafts may skip every job, as before 1.6.0.
    const skipping = edit("    # Runs on a draft too", "    if: github.event.pull_request.draft != true\n    # Runs");
    assert.deepEqual(found(skipping, TEMPLATE_CONFIG), []);
    assert.deepEqual(found(edit(NEW_GUARD("test-api"), OLD_GUARD("test-api")), TEMPLATE_CONFIG), []);
  });

  it("reports a plan job that skips drafts", () => {
    const text = edit("    # Runs on a draft too", "    if: github.event.pull_request.draft != true\n    # Runs");
    assert.deepEqual(found(text), [
      "Plan job `changes` skips drafts, so the draft profile (test-api, migrations) never runs: drop the draft condition from its `if:`.",
    ]);
  });

  it("reports a profile job that skips drafts, and only profile jobs", () => {
    const text = edit(NEW_GUARD("migrations"), OLD_GUARD("migrations"));
    assert.deepEqual(found(text), [
      "Job `migrations` is in the draft profile, but its `if:` skips drafts: guard them with " +
        "`(github.event.pull_request.draft != true || needs.changes.result == 'success')`, so it follows the plan on a draft.",
    ]);
    // test-web isn't in the profile: it may skip drafts.
    assert.deepEqual(found(edit(NEW_GUARD("test-web"), OLD_GUARD("test-web"))), []);
    // A profile job with no draft condition at all runs on a draft: nothing to report.
    const plain = NEW_GUARD("test-api").replace(
      "(github.event.pull_request.draft != true || needs.changes.result == 'success') && ",
      ""
    );
    assert.deepEqual(found(edit(NEW_GUARD("test-api"), plain)), []);
  });

  it("reads a draft reference in bracket form, or in another case, as the dot form", () => {
    const bracket = (text) => text.replaceAll("pull_request.draft", "pull_request['draft']");
    const plan = edit("    # Runs on a draft too", "    if: github.event['pull_request']['draft'] != true\n    # Runs");
    assert.match(found(plan).join(), /^Plan job `changes` skips drafts/);
    assert.match(
      found(edit("    # Runs on a draft too", "    if: github.event.Pull_Request.Draft != true\n    # Runs")).join(),
      /^Plan job `changes` skips drafts/
    );
    // The guard in bracket form is the guard: a guarded profile job is fine, an old one isn't.
    assert.deepEqual(found(edit(NEW_GUARD("migrations"), bracket(NEW_GUARD("migrations")))), []);
    assert.match(
      found(edit(NEW_GUARD("migrations"), bracket(OLD_GUARD("migrations")))).join(),
      /^Job `migrations` is in the draft profile, but its `if:` skips drafts/
    );
  });

  it("exempts the guard only as a condition of its own", () => {
    const guard = "(github.event.pull_request.draft != true || needs.changes.result == 'success')";
    const SKIPS = /^Job `migrations` is in the draft profile, but its `if:` skips drafts/;
    // Negated, or inside an `||`, the guard skips drafts: reported. The other guards are unchanged.
    for (const changed of [`!${guard}`, `(${guard} || github.event.pull_request.draft != true)`]) {
      const text = edit(NEW_GUARD("migrations"), NEW_GUARD("migrations").replace(guard, changed));
      assert.match(found(text).join(), SKIPS, changed);
    }
    // An `&&` inside a string literal or parentheses doesn't split a term.
    const quoted = NEW_GUARD("migrations").replace("!cancelled()", "!cancelled() && 'a && b' != ''");
    assert.deepEqual(found(edit(NEW_GUARD("migrations"), quoted)), []);
  });

  it("is silenced by a ci-kit-ignore comment, and reports a profile job ci-kit can't read", () => {
    const text = edit(
      `  migrations:\n    name: Migrations\n    needs: changes\n    if: ${NEW_GUARD("migrations")}`,
      `  # ci-kit-ignore: draft-profile checked by hand\n  migrations:\n    name: Migrations\n    needs: changes\n    if: ${OLD_GUARD("migrations")}`
    );
    assert.deepEqual(
      lintWorkflow("t.yml", text, PROFILED).filter((f) => f.rule === "draft-profile"),
      []
    );
    const unread = found(edit("  migrations:\n", "  migrations:\n    <<: *defaults\n"));
    assert.match(unread.join(), /can't read job `migrations` with certainty[^]*ci-kit-ignore: draft-profile/);
  });
});

describe("repositories", () => {
  it("passes ci-kit itself and the template", () => {
    assert.deepEqual(lintRepository(ROOT), []);
    assert.deepEqual(lintRepository(join(ROOT, "templates")), []);
  });

  it("lints a CRLF checkout (Windows, core.autocrlf) the same as an LF one", () => {
    // Regression: a CR at the end of every line hid each `key: value` from the workflow reader,
    // so ci-kit lint reported plan-guard and plan-job findings on a correct workflow.
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-lint-crlf-"));
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    for (const file of [".github/ci-kit.json", ".github/workflows/ci.yml"]) {
      const text = readFileSync(join(ROOT, file), "utf8");
      assert.ok(!text.includes("\r"), `${file} is checked out with LF`);
      writeFileSync(join(dir, file), text.replace(/\n/g, "\r\n"));
    }
    assert.deepEqual(lintRepository(dir), []);
    const crlf = readWorkflow(readFileSync(join(dir, ".github/workflows/ci.yml"), "utf8"));
    const lf = readWorkflow(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
    assert.deepEqual(crlf, lf);
    assert.deepEqual(
      readWorkflow("on: push\rjobs:\r  a:\r    runs-on: x\r").jobs.map((job) => job.id),
      ["a"]
    );
  });

  it("reports a broken config, a missing workflow and honours config ignores", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-lint-"));
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    writeFileSync(join(dir, ".github/workflows/a.yml"), GOOD.replace("    timeout-minutes: 5\n", ""));
    writeFileSync(join(dir, ".github/ci-kit.json"), "{");
    assert.deepEqual(
      lintRepository(dir)
        .map((f) => f.rule)
        .sort(),
      ["config", "timeout"]
    );
    writeFileSync(
      join(dir, ".github/ci-kit.json"),
      JSON.stringify({ jobs: { t: { paths: ["x"] } }, lint: { ignore: { timeout: [".github/workflows/a.yml"] } } })
    );
    // 2.0 refuses a config without a version (#44): lint reports it as a config that doesn't load.
    const legacy = lintRepository(dir);
    assert.deepEqual(legacy.map((f) => f.rule).sort(), ["config", "timeout"]);
    assert.match(legacy.find((f) => f.rule === "config").message, /version is required: .*ci-kit migrate/);
    writeFileSync(
      join(dir, ".github/ci-kit.json"),
      JSON.stringify({
        version: 1,
        jobs: { t: { paths: ["x"] } },
        lint: { ignore: { timeout: [".github/workflows/a.yml"] } },
      })
    );
    const found = lintRepository(dir);
    assert.deepEqual(
      found.map((f) => f.rule),
      ["config-job"]
    );
    assert.match(found[0].message, /ci\.yml doesn't exist/);
  });
});

describe("merge-queue rule", () => {
  const QUEUED = GOOD.replace(
    "    types: [opened, synchronize, reopened, ready_for_review]\n",
    "    types: [opened, synchronize, reopened, ready_for_review]\n  merge_group:\n    types: [checks_requested]\n"
  );
  const withGroup = (group, text = QUEUED) => text.replace("concurrency:\n  group: x\n", group);
  const findings = (text, config = null) =>
    lintWorkflow(".github/workflows/x.yml", text, config).filter((f) => f.rule === "merge-queue");

  it("passes a concurrency group that differs for each merge group", () => {
    for (const group of [
      "concurrency:\n  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
      "concurrency:\n  group: ci-${{ github.ref }}\n  cancel-in-progress: true\n",
      "concurrency: ci-${{ github.ref_name }}\n",
      "concurrency:\n  group: ${{ github.head_ref || github.run_id }}\n",
      "concurrency:\n  group: q-${{ github.event.merge_group.head_sha }}\n",
      'concurrency: "ci-${{ github.sha }}"\n',
      "concurrency: >-\n  ci-${{ github.sha }}\n",
      "concurrency: |\n  ci-${{ github.ref }}\n",
      "concurrency:\n  group: >-\n    ci-${{ github.sha }}\n  cancel-in-progress: false\n",
      "concurrency: ${{ join(format('ci-{0}', github.sha)) }}\n",
      "",
    ]) {
      assert.deepEqual(findings(withGroup(group)), [], group);
    }
    assert.deepEqual(findings(TEMPLATE, TEMPLATE_CONFIG), []);
  });

  it("flags a group every queued run shares, at the workflow or a job", () => {
    for (const group of [
      "concurrency:\n  group: x\n",
      "concurrency:\n  group: ${{ github.workflow }}\n  cancel-in-progress: false\n",
      "concurrency: ${{ github.workflow }}-${{ github.head_ref }}\n",
      "concurrency:\n  group: ${{ github.workflow }}-${{ github.event.pull_request.number }}\n",
      "concurrency:\n  group: ${{ github.refs }}-${{ github.sha_x }}\n",
      "concurrency: ci-github.sha\n",
      "concurrency:\n  group: ci-github.sha-github.run_id\n",
      "concurrency: >-\n  ci-${{ github.workflow }}\n",
      "concurrency: >-\n  ci-github.sha\n",
    ]) {
      const found = findings(withGroup(group));
      assert.equal(found.length, 1, group);
      assert.equal(found[0].line, 9, group);
      assert.match(found[0].message, /The workflow's concurrency group is the same for every merge group/);
    }
    const job = withGroup("").replace("    timeout-minutes: 5\n", "    timeout-minutes: 5\n    concurrency: build\n");
    assert.match(findings(job)[0].message, /Job `build`'s concurrency group/);
    assert.deepEqual(findings(GOOD), [], "no merge_group trigger, no finding");
  });

  it("requires the trigger and config-source: base when the config sets mergeQueue impact", () => {
    const queue = normalizeConfig({
      ...JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8")),
      mergeQueue: { plan: "impact" },
    });
    assert.deepEqual(findings(TEMPLATE, queue), []);
    const untriggered = TEMPLATE.replace("  merge_group:\n    types: [checks_requested]\n", "");
    assert.match(
      findings(untriggered, queue)
        .map((f) => f.message)
        .join(),
      /doesn't trigger on `merge_group`/
    );
    assert.deepEqual(findings(untriggered, TEMPLATE_CONFIG), [], "without the key, no trigger is needed");
    // On a pin that is no release ci-kit knows by its commit, a local action included, an omitted
    // input's default isn't known, whatever its comment claims, and on a 1.x pin it is the checkout.
    const omitted = TEMPLATE.replace(
      "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n",
      ""
    );
    assert.match(
      findings(own(omitted), queue)
        .map((f) => f.message)
        .join(),
      /its pin is no release ci-kit knows by its commit/
    );
    assert.deepEqual(findings(TEMPLATE, queue), [], "the input written out: nothing to report");
    assert.match(
      findings(pinned(omitted, "v2.0.0"), queue)
        .map((f) => f.message)
        .join(),
      /its pin is no release ci-kit knows by its commit .* set `config-source: base` on the plan and result steps/
    );
    assert.match(
      findings(omitted, queue)
        .map((f) => f.message)
        .join(),
      /its pin is no release ci-kit knows by its commit/
    );
    assert.match(
      findings(pinned(omitted, "v1.9.0"), queue)
        .map((f) => f.message)
        .join(),
      /set `config-source: base` on the plan and result steps/
    );
    const fromCheckout = TEMPLATE.replace(
      "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n",
      "          config-source: workspace\n"
    );
    const found = findings(fromCheckout, queue);
    assert.equal(found.length, 1);
    assert.match(found[0].message, /set `config-source: base` on the plan and result steps/);
    assert.deepEqual(findings(fromCheckout, normalizeConfig({ ...queue, mergeQueue: { plan: "full" } })), []);
    // The input as the action reads it: a block scalar's `base` is `base`.
    const sourceRules = (text) =>
      lintWorkflow(".github/workflows/x.yml", text, queue).filter((f) =>
        /^(?:merge-queue|config-source)$/.test(f.rule)
      );
    for (const block of ["|-", "|", ">-", ">"]) {
      const text = TEMPLATE.replaceAll(
        "          config-source: base\n",
        `          config-source: ${block}\n            base\n`
      );
      assert.deepEqual(sourceRules(text), [], block);
    }
    // One ci-kit can't decode with certainty is reported as that, on both steps, never compared.
    const unsure = sourceRules(
      TEMPLATE.replaceAll("          config-source: base\n", "          config-source: |+\n            base\n")
    );
    assert.deepEqual(
      unsure.map((f) => f.rule),
      ["merge-queue", "config-source", "config-source"]
    );
    for (const f of unsure) {
      assert.match(f.message, /can't read the (?:plan|result) step's `config-source` with certainty[^]*ci-kit-ignore/);
    }
  });

  it("evaluates each group for a merge group: the template's and the docs' groups pass", () => {
    const sources = [
      "README.md",
      "RULES.md",
      ...readdirSync(join(ROOT, "docs/guides")).map((name) => `docs/guides/${name}`),
      ...readdirSync(join(ROOT, "templates/.github/workflows")).map((name) => `templates/.github/workflows/${name}`),
      ...readdirSync(join(ROOT, ".github/workflows")).map((name) => `.github/workflows/${name}`),
    ];
    const groups = new Set();
    for (const source of sources) {
      // The verifier runs on workflow_run, never on merge_group: its group names the run it checks.
      if (source.endsWith("ci-kit-verify.yml")) continue;
      for (const match of readFileSync(join(ROOT, source), "utf8").matchAll(
        /^\s*(?:group|concurrency): (.*\$\{\{.*)$/gm
      )) {
        groups.add(match[1].trim());
      }
    }
    assert.ok(groups.has(TEMPLATE.match(/^  group: (.*)$/m)[1]), "the template's group is among them");
    assert.ok(groups.size >= 3, [...groups].join("\n"));
    for (const group of groups) {
      assert.deepEqual(findings(withGroup(`concurrency:\n  group: ${group}\n`)), [], group);
      assert.deepEqual(findings(withGroup(`concurrency: ${group}\n`)), [], group);
    }
  });

  it("flags a group that mentions the commit but is constant, or can't be evaluated, in every form", () => {
    const constant = [
      "${{ github.event_name == 'merge_group' && 'ci' || github.sha }}",
      "${{ github.head_ref || 'ci' }}",
      "ci-github.sha",
      "github.sha",
      "ci",
      "${{ format('pr-{0}', github.event.pull_request.number) }}",
      "${{ '0o10' == 8 && 'ci' || github.sha }}",
    ];
    const unreadable = [
      "${{ fromJSON('\"x\"') || github.sha }}",
      "${{ inputs.id || github.sha }}",
      "${{ github.sha == 'x' && 'a' || 'b' }}",
      "ci-${{ github.sha",
      "${{ '0xffffffff' == 8 && 'ci' || github.sha }}",
      "${{ join(fromJSON('[\"x\"]')) || github.sha }}",
    ];
    const forms = (group) => [
      [`concurrency: ${group}\n`, "one line"],
      [`concurrency: '${group.replaceAll("'", "''")}'\n`, "single-quoted"],
      [`concurrency: >-\n  ${group}\n`, "folded block"],
      [`concurrency: |\n  ${group}\n`, "literal block"],
      [`concurrency:\n  group: ${group}\n  cancel-in-progress: false\n`, "group: mapping"],
      [`concurrency:\n  group: >-\n    ${group}\n`, "group: folded block"],
    ];
    for (const [cases, message] of [
      [constant, /The workflow's concurrency group is the same for every merge group/],
      [unreadable, /The workflow's concurrency group can't be checked for a merge group \(it has /],
    ]) {
      for (const group of cases) {
        for (const [text, form] of forms(group)) {
          const found = findings(withGroup(text));
          assert.equal(found.length, 1, `${form}: ${group}`);
          assert.match(found[0].message, message, `${form}: ${group}`);
          assert.equal(found[0].line, 9, `${form}: ${group}`);
        }
        const job = withGroup("").replace(
          "    timeout-minutes: 5\n",
          `    timeout-minutes: 5\n    concurrency:\n      group: ${group}\n`
        );
        assert.match(findings(job)[0]?.message ?? "", /Job `build`'s concurrency group/, `job: ${group}`);
      }
    }
    for (const [text, form] of forms("ci-${{ github.sha }}")) {
      assert.deepEqual(findings(withGroup(text)), [], form);
    }
    assert.deepEqual(findings(withGroup('concurrency: "ci-${{ github.sha }}"\n')), [], "double-quoted");
    for (const text of [
      'concurrency: "ci-\\q"\n',
      'concurrency: "ci-\\x4"\n',
      'concurrency: "ci-${{ github.sha }}" x\n',
      'concurrency: "ci-${{ github.sha }}\n',
      "concurrency: { group: ci }\n",
      "concurrency: &a ci\n",
      "concurrency: ci-\n  # a comment\n  ${{ github.sha }}\n",
    ]) {
      assert.match(findings(withGroup(text))[0]?.message ?? "", /can't be read as a string/, text);
    }
  });

  it("reads quoted and multi-line scalars by YAML's rules", () => {
    for (const text of [
      // A backslash before the line break joins the lines with no space.
      'concurrency: "ci-\\\n  ${{ github.sha }}"\n',
      'concurrency:\n  group: "ci-\\\n    ${{ github.sha }}"\n',
      // Other line breaks fold to a space; YAML's escapes, not JSON's.
      'concurrency: "ci-\n  ${{ github.sha }}"\n',
      'concurrency: "ci\\x2D\\u002d\\U0000002D\\_\\ \\/${{ github.sha }}"\n',
      'concurrency: "ci #1 ${{ github.sha }}" # a comment\n',
      "concurrency: 'ci-''q''-${{ github.sha }}'\n",
      "concurrency: 'ci-\n  ${{ github.sha }}'\n",
      "concurrency: ci-\n  ${{ github.sha }}\n",
    ]) {
      assert.deepEqual(findings(withGroup(text)), [], text);
    }
    // A quote that YAML decodes changes the expression: '' is one quote inside a quoted scalar.
    const constant = "concurrency: '${{ github.head_ref || ''ci'' }}'\n";
    assert.match(findings(withGroup(constant))[0]?.message ?? "", /the same for every merge group/);
    const escaped = "concurrency: \"\\x24{{ github.head_ref || 'ci' }}\"\n";
    assert.match(findings(withGroup(escaped))[0]?.message ?? "", /the same for every merge group/, escaped);
  });

  it("reads a block scalar only where its value is certain (empty lines, indentation, headers)", () => {
    // CodeRabbit's example: YAML keeps the empty line as a newline, so 'a\nb' != 'a  b' and the
    // group is the constant 'ci'. Folding it to a space would select github.sha and pass.
    const review = "concurrency: >-\n  ${{ 'a\n\n  b' == 'a  b' && github.sha || 'ci' }}\n";
    assert.match(findings(withGroup(review))[0]?.message ?? "", /can't be read as a string/);
    for (const text of [
      "concurrency: >-\n  ci-${{ github.sha }}\n",
      "concurrency: >\n  ci-\n  ${{ github.sha }}\n",
      "concurrency: |-\n  ci-\n  ${{ github.sha }}\n",
      "concurrency: >- # a comment\n  ci-${{ github.sha }}\n# a comment between keys\n",
      "concurrency:\n  group: |\n    ci-${{ github.ref }}\n  cancel-in-progress: false\n",
    ]) {
      assert.deepEqual(findings(withGroup(text)), [], text);
    }
    assert.match(findings(withGroup("concurrency: >-\n  ci\n"))[0]?.message ?? "", /the same for every merge group/);
    for (const text of [
      "concurrency: >-\n  ci-\n\n  ${{ github.sha }}\n",
      "concurrency: |\n  ci-\n\n  ${{ github.sha }}\n",
      "concurrency: >-\n  ci-\n    ${{ github.sha }}\n",
      "concurrency: >2-\n  ci-${{ github.sha }}\n",
      "concurrency: |+\n  ci-${{ github.sha }}\n",
      "concurrency: >-\n\tci-${{ github.sha }}\n",
      // The same for multi-line plain and quoted scalars: tabs and shallow lines are where
      // parsers disagree.
      "concurrency: ci-\n\t${{ github.sha }}\n",
      'concurrency: "ci-\n\t${{ github.sha }}"\n',
      'concurrency:\n  group: "ci-\n  ${{ github.sha }}"\n',
    ]) {
      assert.match(
        findings(withGroup(text))[0]?.message ?? "",
        /can't be read as a (?:string|mapping)/,
        JSON.stringify(text)
      );
    }
    // Text at its key's own indentation isn't the block's: lint can't read the mapping.
    const shallow = "concurrency:\n  group: >-\n  ci-${{ github.sha }}\n";
    assert.match(findings(withGroup(shallow))[0]?.message ?? "", /can't be read as a mapping/);
    // An empty line in a quoted or plain scalar is a newline, as YAML reads it: here the
    // comparison is true, so the group is the commit.
    const folded = "concurrency: \"${{ 'a\n\n  b' == 'a\\nb' && github.sha || 'ci' }}\"\n";
    assert.deepEqual(findings(withGroup(folded)), []);
    const plain = "concurrency: ${{ 'a\n\n  b' == 'a  b' && github.sha || 'ci' }}\n";
    assert.match(findings(withGroup(plain))[0]?.message ?? "", /the same for every merge group/);
  });

  it("flags a key or job it can't take at its word, where a group could hide", () => {
    const flagged = (text) =>
      findings(text).filter((f) => !/concurrency group (?:is|can't be checked)/.test(f.message));
    for (const [text, line] of [
      [QUEUED.replace("concurrency:\n  group: x\n", "concurrency : x\n"), 9],
      [QUEUED.replace("concurrency:\n  group: x\n", "? concurrency\n: x\n"), 9],
      [QUEUED.replace("concurrency:\n  group: x\n", "concurrency: ci-${{ github.sha }}\nConcurrency: x\n"), 10],
      [QUEUED.replace("concurrency:\n  group: x\n", "concurrency: ci-${{ github.sha }}\n<<: *base\n"), 10],
      [QUEUED.replace("    timeout-minutes: 5\n", "    timeout-minutes: 5\n    concurrency : x\n"), 15],
      [QUEUED.replace("    timeout-minutes: 5\n", "    timeout-minutes: 5\n    <<: *defaults\n"), 15],
      [QUEUED.replace("jobs:\n", "jobs:\n  other: {runs-on: x, concurrency: ci}\n"), 11],
      [QUEUED.replace("jobs:\n", "jobs:\n  other: *build\n"), 11],
      [QUEUED.replace("jobs:\n", "jobs:\n  other : {}\n"), 11],
    ]) {
      const found = flagged(withGroup("concurrency: ci-${{ github.sha }}\n", text));
      assert.equal(found.length >= 1, true, text);
      assert.equal(found[0].line, line, `${found[0].line}: ${text}`);
    }
    // Every such line is reported, so an ignore on one that was checked leaves the next.
    const two = withGroup(
      "concurrency: ci-${{ github.sha }}\n",
      QUEUED.replace("    timeout-minutes: 5\n", "    timeout-minutes: 5\n    concurrency : x\n").replace(
        "jobs:\n",
        "jobs:\n  other:\n    runs-on: x\n    timeout-minutes: 5\n    concurrency : y\n    steps:\n      - run: echo\n"
      )
    );
    assert.deepEqual(
      flagged(two).map((f) => f.line),
      [14, 21]
    );
    const first = two.replace(
      "    concurrency : y\n",
      "    # ci-kit-ignore: merge-queue checked\n    concurrency : y\n"
    );
    assert.deepEqual(
      flagged(first).map((f) => f.line),
      [22]
    );
    // A quoted key with an escape YAML 1.2 defines is read as the key it decodes to.
    const escaped = findings(QUEUED.replace("concurrency:\n  group: x\n", '"con\\x63urrency": x\n'));
    assert.match(escaped[0]?.message ?? "", /The workflow's concurrency group is the same for every merge group/);
    assert.equal(escaped[0].line, 9);
    const twice = withGroup("concurrency:\n  group: ci-${{ github.sha }}\n  group: x\n");
    assert.match(findings(twice)[0]?.message ?? "", /can't be read as a mapping/);
    // Valid forms the reader does read: a document marker, and a list at its key's indentation.
    const valid = withGroup(
      "concurrency: ci-${{ github.sha }}\n",
      `---\n${QUEUED.replace("    steps:\n      - uses:", "    steps:\n    - uses:")}`
    );
    assert.deepEqual(findings(valid), []);
  });

  it("flags an on: that could add merge_group without ci-kit reading it", () => {
    const on = (triggers) => GOOD.replace(/on:\n(?: {2,}.*\n)+/, triggers);
    for (const text of [
      on("on: {merge_group: {}, pull_request: {}}\n"),
      on("on:\n  pull_request: *pr\n"),
      on("on:\n  <<: *triggers\n"),
      on("on:\n  - *queue\n"),
      on("on:\n  merge_group :\n"),
      GOOD.replace(/on:\n(?: {2,}.*\n)+/, "on : merge_group\n"),
    ]) {
      assert.match(findings(text)[0]?.message ?? "", /reads no `merge_group` trigger/, text);
    }
    for (const text of [
      on("on:\n  pull_request:\n    branches: ['feat-*', main] # not merge_group\n"),
      on("on: [pull_request, push]\n"),
      // A trigger's own settings name branches and paths, never an event.
      on("on:\n  pull_request:\n    branches: [feature/merge_group]\n    paths:\n      - 'merge_group/**'\n"),
      on("on:\n  push:\n    tags: [merge_group-*]\n  workflow_dispatch:\n"),
    ]) {
      assert.deepEqual(findings(text), [], text);
    }
    // A list, a quoted name and a compact list are read as the trigger they are.
    for (const triggers of [
      "on:\n  - pull_request\n  - merge_group\n",
      'on: [pull_request, "merge_group"]\n',
      "on:\n- merge_group\n",
      // A comment before the first item doesn't make the list a mapping.
      "on:\n  # the queue\n  - pull_request\n  - merge_group\n",
      "on:\n\n  # the queue\n\n  - merge_group\n",
    ]) {
      assert.match(findings(on(triggers))[0]?.message ?? "", /the same for every merge group/, triggers);
    }
  });

  it("is silenced inline like any rule", () => {
    const ignored = withGroup(
      "concurrency: # ci-kit-ignore: merge-queue one queue run at a time on purpose\n  group: x\n"
    );
    assert.deepEqual(findings(ignored), []);
  });
});
