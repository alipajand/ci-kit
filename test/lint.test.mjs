import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { normalizeConfig } from "../src/config.mjs";
import { RULES, lintRepository, lintWorkflow } from "../src/lint.mjs";
import {
  blockScalar,
  needsList,
  plainScalar,
  quotedScalar,
  readWorkflow,
  splitLines,
  strayLine,
} from "../src/workflow.mjs";

const ROOT = join(import.meta.dirname, "..");
const SHA = "a".repeat(40);
const TEMPLATE = readFileSync(join(ROOT, "templates/.github/workflows/ci.yml"), "utf8");
const TEMPLATE_CONFIG = normalizeConfig(JSON.parse(readFileSync(join(ROOT, "templates/.github/ci-kit.json"), "utf8")));

const rules = (text, config = null) => lintWorkflow(".github/workflows/x.yml", text, config).map((f) => f.rule);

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
        "${{ !cancelled() && github.event.pull_request.draft != true && (needs.changes.result != 'success' || needs.changes.outputs.migrations",
        "${{ github.event.pull_request.draft != true && (needs.changes.result != 'success' || needs.changes.outputs.migrations"
      ).join(),
      /plan-guard: Job `migrations` its `if:` lacks `!cancelled\(\)`/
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
    assert.match(
      broken("          config-source: base\n          needs:", "          needs:").join(),
      /config-source: The plan step reads the config from `base` and the result step from `workspace`/
    );
    assert.match(
      broken(
        "          config-source: base\n          needs:",
        "          config-source: workspace\n          needs:"
      ).join(),
      /config-source: .*from `base` and the result step from `workspace`/
    );
    assert.match(
      broken(
        "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n",
        ""
      ).join(),
      /config-source: The plan step reads the config from `workspace` and the result step from `base`/
    );
    const quoted = broken(
      "          config-source: base\n          needs:",
      '          config-source: "base" # quoted\n          needs:'
    );
    assert.deepEqual(quoted, []);
    // A `config-source:` line inside another input's value isn't the input.
    const hidden = broken(
      "          config-source: base\n          needs:",
      "          note: |\n            config-source: base\n          needs:"
    );
    assert.match(
      hidden.join(),
      /config-source: The plan step reads the config from `base` and the result step from `workspace`/
    );
    // The runner trims an input, so a padded value reads as the same source.
    const padded = broken(
      "          config-source: base\n          needs:",
      '          config-source: " base "\n          needs:'
    );
    assert.deepEqual(padded, []);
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
    const after = broken(
      "          config-source: base\n\n  # Always-run",
      "          config-source: base\n\n      - name: After\n        run: echo done\n\n  # Always-run"
    );
    assert.deepEqual(after, []);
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

describe("repositories", () => {
  it("passes ci-kit itself and the template", () => {
    assert.deepEqual(lintRepository(ROOT), []);
    assert.deepEqual(lintRepository(join(ROOT, "templates")), []);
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
    const fromCheckout = TEMPLATE.replace(
      "          # edit the policy that plans it. CI result must use the same source.\n          config-source: base\n",
      ""
    );
    const found = findings(fromCheckout, queue);
    assert.equal(found.length, 1);
    assert.match(found[0].message, /set `config-source: base` on the plan and result steps/);
    assert.deepEqual(findings(fromCheckout, normalizeConfig({ ...queue, mergeQueue: { plan: "full" } })), []);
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
      [QUEUED.replace("concurrency:\n  group: x\n", '"con\\x63urrency": x\n'), 9],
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
    ]) {
      assert.deepEqual(findings(text), [], text);
    }
    // A list, a quoted name and a compact list are read as the trigger they are.
    for (const triggers of [
      "on:\n  - pull_request\n  - merge_group\n",
      'on: [pull_request, "merge_group"]\n',
      "on:\n- merge_group\n",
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
