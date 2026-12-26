// R15's content facts (src/agent/facts.mjs): each fact from bytes alone, and `unknown` wherever
// ci-kit can't read the content with certainty.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  BINARY_PROBE,
  encodingOf,
  ignoreLinesFact,
  lintKeyFact,
  permissionsOf,
  workflowEffectsFact,
} from "../src/agent/facts.mjs";
import { EFFECTS } from "../src/agent/taxonomy.mjs";
import { readWorkflow } from "../src/workflow.mjs";

const bytes = (text) => new TextEncoder().encode(text);
const BAD_UTF8 = new Uint8Array([0x61, 0xff, 0x62]);

const workflow = ({ top = "permissions:\n  contents: read\n", jobs } = {}) =>
  [
    "on: pull_request",
    top.trimEnd(),
    "jobs:",
    ...(jobs ?? [
      "  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test",
      "  result:\n    needs: [test]\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo ok",
    ]),
    "",
  ]
    .filter((line) => line !== "")
    .join("\n") + "\n";
const effects = (before, after, options) =>
  workflowEffectsFact(before === null ? null : bytes(before), after === null ? null : bytes(after), options);

describe("agent facts: encoding", () => {
  it("calls a blob binary only for a NUL byte in its first 8,000 bytes", () => {
    assert.equal(encodingOf(bytes("plain text\n")), "text");
    assert.equal(encodingOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00])), "binary");
    const late = new Uint8Array(BINARY_PROBE + 10).fill(0x61);
    late[BINARY_PROBE + 1] = 0;
    assert.equal(encodingOf(late), "text");
    late[BINARY_PROBE - 1] = 0;
    assert.equal(encodingOf(late), "binary");
    assert.equal(encodingOf("not bytes"), "unknown");
    // Invalid UTF-8 with no NUL is text by git's test; a fact that reads it as text says unknown.
    assert.equal(encodingOf(BAD_UTF8), "text");
  });
});

describe("agent facts: ci-kit-ignore lines", () => {
  it("finds an added, widened or retargeted line, in any case, and nothing when one goes", () => {
    const old = "a\n# ci-kit-ignore: pin reason\nb\n";
    assert.equal(ignoreLinesFact(bytes(old), bytes(old)), "none");
    // Lint honours an ignore on the line it covers too: one that now sits above another line, or
    // whose next line changed, may suppress something new.
    assert.equal(ignoreLinesFact(bytes(old), bytes("b\n# ci-kit-ignore: pin reason\na\n")), "added");
    assert.equal(ignoreLinesFact(bytes(old), bytes("a\n# ci-kit-ignore: pin reason\nc\n")), "added");
    // Lines elsewhere may change and move; the ignore and the line it covers together stay.
    assert.equal(ignoreLinesFact(bytes(old), bytes("z\nq\n# ci-kit-ignore: pin reason\nb\n")), "none");
    assert.equal(ignoreLinesFact(bytes(old), bytes("a\nb\n")), "none");
    assert.equal(ignoreLinesFact(bytes(old), bytes(`${old}x # CI-KIT-IGNORE: lint\n`)), "added");
    assert.equal(ignoreLinesFact(bytes(old), bytes("a\n# ci-kit-ignore: pin,lint reason\nb\n")), "added");
    assert.equal(ignoreLinesFact(bytes(old), bytes(`${old}# ci-kit-ignore: pin reason\n`)), "added");
    assert.equal(ignoreLinesFact(null, bytes("# ci-kit-ignore: x\n")), "added");
    assert.equal(ignoreLinesFact(bytes(old), null), "none");
    assert.equal(ignoreLinesFact(bytes(old), BAD_UTF8), "unknown");
    // A finding on a key's line can come from the mapping under it: a change anywhere nested under
    // the ignore, or under the line it covers, counts; one past that block doesn't.
    const nested = "jobs:\n  a: 1 # ci-kit-ignore: r\n    b: 1\n\n    c: 1\n  d: 1\n";
    assert.equal(ignoreLinesFact(bytes(nested), bytes(nested.replace("c: 1", "c: 2"))), "added");
    assert.equal(ignoreLinesFact(bytes(nested), bytes(nested.replace("d: 1", "d: 2"))), "none");
    const step = "steps:\n  # ci-kit-ignore: pin\n  - uses: a@b\n    with:\n      x: 1\n  - run: y\n";
    assert.equal(ignoreLinesFact(bytes(step), bytes(step.replace("x: 1", "x: 2"))), "added");
    assert.equal(ignoreLinesFact(bytes(step), bytes(step.replace("run: y", "run: z"))), "none");
    // Regions that overlap past IGNORE_SPAN lines in all weren't all compared: unknown, not none.
    const stair = Array.from({ length: 700 }, (_, i) => `${" ".repeat(i)}k${i}: # ci-kit-ignore: x`).join("\n");
    assert.equal(ignoreLinesFact(bytes(stair), bytes(stair)), "unknown");
    // Few lines but one long one under every region: bounded by characters, before any is copied.
    const regions = Array.from({ length: 100 }, (_, i) => `${" ".repeat(i)}k${i}: # ci-kit-ignore: x`).join("\n");
    const long = `${regions}\n${" ".repeat(200)}${"v".repeat(1_000_000)}\n`;
    assert.equal(ignoreLinesFact(bytes(long), bytes(long)), "unknown");
    // The same regions over short lines are compared.
    const short = long.replace(/v+/, "v");
    assert.equal(ignoreLinesFact(bytes(short), bytes(short)), "none");
    // A long line that ends every region is read once, not once per region.
    const edge = `${Array.from({ length: 300 }, (_, i) => `${" ".repeat(i)}k${i}: # ci-kit-ignore: x`).join("\n")}\nx${" ".repeat(15 * 1024 * 1024)}\n`;
    const started = performance.now();
    assert.equal(ignoreLinesFact(bytes(edge), bytes(edge)), "none");
    assert.ok(performance.now() - started < 2000, "a boundary line read once per region");
    // CRLF and lone CR split as LF does, so a CR can't hide a line.
    assert.equal(ignoreLinesFact(bytes("a\r\nb"), bytes("a\rci-kit-ignore\rb")), "added");
  });
});

describe("agent facts: the config's lint key", () => {
  it("reports any change to lint, in either direction, and unknown for a config that isn't JSON", () => {
    const config = (lint) => bytes(JSON.stringify(lint === undefined ? { mode: "auto" } : { mode: "auto", lint }));
    assert.equal(lintKeyFact(config({ off: ["x"] }), config({ off: ["x"] })), "unchanged");
    assert.equal(lintKeyFact(config(undefined), config(undefined)), "unchanged");
    assert.equal(lintKeyFact(config(undefined), config({ off: ["permissions"] })), "changed");
    assert.equal(lintKeyFact(config({ off: ["permissions"] }), config(undefined)), "changed");
    assert.equal(lintKeyFact(config({ off: ["a", "b"] }), config({ off: ["a"] })), "changed");
    // Key order alone isn't a change.
    assert.equal(lintKeyFact(bytes('{"lint":{"a":1,"b":2}}'), bytes('{"lint":{"b":2,"a":1}}')), "unchanged");
    assert.equal(lintKeyFact(null, config({ off: ["x"] })), "changed");
    assert.equal(lintKeyFact(config(undefined), bytes("{ not json")), "unknown");
    assert.equal(lintKeyFact(config(undefined), bytes("[]")), "unknown");
    assert.equal(lintKeyFact(BAD_UTF8, config(undefined)), "unknown");
    // Nested deeper than the comparison can go: unknown, not a crash.
    const deep = bytes(`{"lint":${"[".repeat(200_000)}${"]".repeat(200_000)}}`);
    assert.equal(lintKeyFact(deep, deep), "unknown");
  });
});

describe("agent facts: permissions values", () => {
  const entry = (value) => readWorkflow(`permissions:${value}\n`).top.get("permissions");
  it("reads the forms GitHub documents, and nothing else", () => {
    assert.deepEqual(permissionsOf(entry(" read-all")), { all: 1, scopes: new Map() });
    assert.deepEqual(permissionsOf(entry(" write-all")), { all: 2, scopes: new Map() });
    assert.deepEqual(permissionsOf(entry(" {}")), { all: 0, scopes: new Map() });
    assert.deepEqual(permissionsOf(entry(" { contents: read, pull-requests: write }")), {
      all: 0,
      scopes: new Map([
        ["contents", 1],
        ["pull-requests", 2],
      ]),
    });
    assert.deepEqual(permissionsOf(entry("\n  contents: read # why\n  checks: none")), {
      all: 0,
      scopes: new Map([
        ["contents", 1],
        ["checks", 0],
      ]),
    });
    for (const value of [
      " ${{ inputs.p }}",
      " admin",
      "\n  contents: admin",
      "\n  contents: read\n  contents: write",
      " [read]",
    ]) {
      assert.equal(permissionsOf(entry(value)), null, value);
    }
  });
});

describe("agent facts: workflow effects", () => {
  it("finds nothing in a change that leaves permissions and the result job's needs alone", () => {
    assert.deepEqual(effects(workflow(), workflow()), []);
    const renamedStep = workflow().replace("npm test", "npm run test:coverage");
    assert.deepEqual(effects(workflow(), renamedStep), []);
    // Narrowing isn't an effect.
    assert.deepEqual(effects(workflow({ top: "permissions: read-all" }), workflow({ top: "permissions: {}" })), []);
  });

  it("finds a block added, removed or widened, at the workflow or a job", () => {
    const base = workflow();
    assert.deepEqual(effects(base, workflow({ top: "permissions:\n  contents: write\n" })), ["permissions-widened"]);
    assert.deepEqual(effects(base, workflow({ top: "permissions: write-all" })), ["permissions-widened"]);
    assert.deepEqual(effects(base, workflow({ top: "permissions:\n  contents: read\n  issues: write\n" })), [
      "permissions-widened",
    ]);
    // Removing the workflow-level block: the jobs fall back to the repository's default.
    assert.deepEqual(effects(base, workflow({ top: "" })), ["permissions-removed", "permissions-widened"]);
    // A job-level block added, then removed again.
    const jobs = (permissions) => [
      `  test:\n${permissions}    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test`,
      "  result:\n    needs: [test]\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo ok",
    ];
    const withJobBlock = workflow({ jobs: jobs("    permissions:\n      contents: read\n") });
    assert.deepEqual(effects(base, withJobBlock), ["permissions-added"]);
    assert.deepEqual(effects(withJobBlock, base), ["permissions-removed"]);
    const noTop = (permissions) => workflow({ top: "", jobs: jobs(permissions) });
    // A job-level block removed with no workflow-level block: the job takes the repository default.
    assert.deepEqual(effects(noTop("    permissions: {}\n"), noTop("")), [
      "permissions-removed",
      "permissions-widened",
    ]);
  });

  it("counts a new job's permissions from nothing, and a new workflow as added", () => {
    const more = workflow({
      jobs: [
        "  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test",
        "  lint:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm run lint",
        "  result:\n    needs: [test, lint]\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo ok",
      ],
    });
    assert.deepEqual(effects(workflow(), more), ["permissions-widened"]);
    const locked = workflow({
      top: "permissions: {}",
      jobs: [
        "  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test",
        "  result:\n    needs: [test]\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo ok",
      ],
    });
    assert.deepEqual(effects(null, locked), ["permissions-added"]);
    assert.deepEqual(effects(null, workflow()), ["permissions-added", "permissions-widened"]);
    // A deleted workflow grants nothing; one that held the result job takes its needs with it.
    const plain = workflow().replace(/ {2}result:[\s\S]*$/, "");
    assert.deepEqual(effects(plain, null), []);
  });

  it("finds a job removed from the result job's needs, or the result job removed", () => {
    const base = workflow();
    const dropped = base.replace("needs: [test]", "needs: []");
    assert.deepEqual(effects(base, dropped), ["result-needs-removed"]);
    assert.deepEqual(effects(base, base.replace("    needs: [test]\n", "")), ["result-needs-removed"]);
    // Deleting the workflow that holds the result job removes every job it needed.
    assert.deepEqual(effects(base, null), ["result-needs-removed"]);
    assert.equal(effects(base.replace("  test:", "  test: &t"), null), "unknown");
    // Job ids match without regard to case, as `needs` matches them.
    assert.deepEqual(effects(base.replace("  result:", "  Result:"), null), ["result-needs-removed"]);
    assert.deepEqual(
      effects(base, base.replace("  result:", "  RESULT:").replace("needs: [test]", "needs: [Test]")),
      []
    );
    assert.deepEqual(effects(base.replace("  result:", "  Result:"), base.replace("needs: [test]", "needs: []")), [
      "result-needs-removed",
    ]);
    const renamed = base.replace("  result:", "  verdict:");
    assert.deepEqual(effects(base, renamed), ["permissions-widened", "result-needs-removed"]);
    // Renamed, the job is new: it gains its permissions from nothing.
    assert.deepEqual(effects(base, renamed, { resultJob: "verdict" }), ["permissions-widened"]);
  });

  it("is unknown for a workflow it can't take at its word", () => {
    const base = workflow();
    for (const after of [
      workflow({ top: "permissions: ${{ inputs.p }}" }),
      base.replace("    needs: [test]", "    <<: *defaults\n    needs: [test]"),
      base.replace("  test:", "  test: &t"),
    ]) {
      assert.equal(effects(base, after), "unknown", after);
    }
    assert.equal(workflowEffectsFact(bytes(base), BAD_UTF8), "unknown");
  });

  it("returns only effects the taxonomy models, sorted", async () => {
    const ids = new Set(EFFECTS.map((effect) => effect.id));
    const tops = [
      "",
      "permissions: {}",
      "permissions: read-all",
      "permissions: write-all",
      "permissions:\n  contents: write\n",
    ];
    await fc.assert(
      fc.property(fc.constantFrom(...tops), fc.constantFrom(...tops), fc.boolean(), (a, b, dropNeeds) => {
        let after = workflow({ top: b });
        if (dropNeeds) after = after.replace("needs: [test]", "needs: []");
        const found = effects(workflow({ top: a }), after);
        assert.ok(Array.isArray(found));
        assert.deepEqual([...found].sort(), found);
        for (const effect of found) assert.ok(ids.has(effect), effect);
        assert.equal(found.includes("result-needs-removed"), dropNeeds);
      })
    );
  });
});
