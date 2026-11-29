import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateTemplate, isUnique, literal, OPAQUE, truthy, UNIQUE } from "../src/expression.mjs";

/** A context with a known event, one unique commit, an empty head ref and nothing else known. */
const context = (path) =>
  ({
    "github.event_name": literal("merge_group"),
    "github.sha": UNIQUE,
    "github.head_ref": literal(""),
    "github.event.pull_request.number": literal(null),
    "inputs.n": literal(3),
  })[path.join(".")] ?? OPAQUE;
const value = (text) => {
  const result = evaluateTemplate(text, context);
  assert.equal(result.error, undefined, `${text}: ${result.error}`);
  return result.value;
};
const error = (text) => evaluateTemplate(text, context).error;

describe("expression evaluator", () => {
  it("reads literals, and text outside ${{ }} as a literal string", () => {
    assert.deepEqual(value("ci-github.sha"), literal("ci-github.sha"));
    assert.deepEqual(value("${{ 'it''s' }}"), literal("it's"));
    assert.deepEqual(value("${{ 42 }}"), literal(42));
    assert.deepEqual(value("${{ 0xff }}"), literal(255));
    assert.deepEqual(value("${{ -1.5e1 }}"), literal(-15));
    assert.deepEqual(value("${{ true }}"), literal(true));
    assert.deepEqual(value("${{ null }}"), literal(null));
    assert.deepEqual(value("a-${{ 1 }}-${{ null }}-${{ false }}"), literal("a-1--false"));
    assert.deepEqual(value("${{ '}}' }}"), literal("}}"), "}} in a string doesn't close the expression");
  });

  it("resolves context references case-insensitively, by dot or by index", () => {
    assert.equal(value("${{ GitHub.SHA }}"), UNIQUE);
    assert.equal(value("${{ github['sha'] }}"), UNIQUE);
    assert.equal(value("${{ github.workflow }}"), OPAQUE);
  });

  it("returns a value from && and ||, with GitHub's truthiness", () => {
    assert.equal(value("${{ github.event.pull_request.number || github.sha }}"), UNIQUE);
    assert.equal(value("${{ github.head_ref || github.sha }}"), UNIQUE);
    assert.deepEqual(value("${{ github.head_ref || 'ci' }}"), literal("ci"));
    assert.deepEqual(value("${{ github.sha && 'ci' }}"), literal("ci"));
    assert.deepEqual(value("${{ github.head_ref && github.sha }}"), literal(""));
    assert.deepEqual(value("${{ 0 || null || 'x' }}"), literal("x"));
    assert.deepEqual(value("${{ github.event_name == 'merge_group' && 'ci' || github.sha }}"), literal("ci"));
    assert.equal(value("${{ github.event_name == 'pull_request' && 'ci' || github.sha }}"), UNIQUE);
    assert.deepEqual(value("${{ !github.head_ref }}"), literal(true));
    assert.deepEqual(value("${{ !(github.sha) }}"), literal(false));
    for (const falsy of ["false", "0", "''", "null"]) {
      assert.equal(truthy(value(`\${{ ${falsy} }}`)), false, falsy);
    }
  });

  it("compares as GitHub does: strings ignore case, mixed types as numbers", () => {
    const is = (text, expected) => assert.deepEqual(value(`\${{ ${text} }}`), literal(expected), text);
    is("github.event_name == 'MERGE_GROUP'", true);
    is("github.event_name != 'merge_group'", false);
    is("1 == '1'", true);
    is("'' == 0", true);
    is("null == 0", true);
    is("null == null", true);
    is("true == 1", true);
    is("true == false", false);
    is("'0x10' == 16", true);
    is("'merge_group' == 0", false);
    is("'a b' == 0", false);
    is("inputs.n == 3", true);
  });

  it("converts text to a number as the runner's ParseNumber does, and only where that is certain", () => {
    const is = (text, expected) => assert.deepEqual(value(`\${{ ${text} }}`), literal(expected), text);
    // The review's case: GitHub reads '0o10' as 8, so this group is the constant 'ci'.
    assert.deepEqual(value("${{ '0o10' == 8 && 'ci' || github.sha }}"), literal("ci"));
    is("'0o17' == 15", true);
    is("'0x1F' == 31", true);
    is("'0xfffffff' == 268435455", true);
    is("'1e3' == 1000", true);
    is("'-1.5E+1' == -15", true);
    is("'+.5' == 0.5", true);
    is("'1.' == 1", true);
    is("'010' == 10", true);
    is("' 8 ' == 8", true);
    is("'\t8\n' == 8", true);
    is("'   ' == 0", true);
    is("'Infinity' == 1e400", true);
    is("'-Infinity' == -1e400", true);
    is("'0' == false", true);
    // Truthiness of text never converts it: any non-empty string is true.
    is("'0' && 'yes'", "yes");
    is("' ' && 'yes'", "yes");
    is("0 && 'yes'", 0);
    for (const [text, message] of [
      ["'0xffffffff' == -1", /a form ci-kit doesn't model/],
      ["'0x' == 0", /a form ci-kit doesn't model/],
      ["'0X10' == 16", /a form ci-kit doesn't model/],
      ["'0o77777777777' == 1", /a form ci-kit doesn't model/],
      ["'0o8' == 0", /a form ci-kit doesn't model/],
      ["'infinity' == 0", /a form ci-kit doesn't model/],
      ["'NaN' == 0", /a form ci-kit doesn't model/],
      ["'abc' == 0", /a form ci-kit doesn't model/],
      ["'1e' != 1", /a form ci-kit doesn't model/],
      ["'\u00a08' == 8", /non-ASCII text to a number/],
      ["'É' == 'é'", /non-ASCII text/],
    ]) {
      assert.match(error(`\${{ ${text} }}`) ?? "", message, text);
    }
    is("'é' == 'é'", true);
  });

  it("reads only number literals whose value is certain", () => {
    for (const text of ["0o10", ".5", "1.", "+1", "0X1F", "01", "-0x1", "0x12345678", "1e"]) {
      assert.match(error(`\${{ ${text} }}`) ?? "", /syntax/, text);
    }
  });

  it("turns only integers below 1e15 into text", () => {
    assert.deepEqual(value("a-${{ 12 }}-${{ -3 }}"), literal("a-12--3"));
    for (const text of ["a-${{ 1.5 }}", "${{ format('{0}', 1e15) }}", "a${{ -0 }}", "${{ join(0.1) }}"]) {
      assert.match(error(text) ?? "", /a number ci-kit can't turn into text/, text);
    }
  });

  it("formats and joins", () => {
    assert.ok(isUnique(value("${{ format('pr-{0}', github.sha) }}")));
    assert.deepEqual(value("${{ format('{{{0}}}-{1}', 'a', 2) }}"), literal("{a}-2"));
    assert.deepEqual(value("${{ format('pr-{0}', github.event.pull_request.number) }}"), literal("pr-"));
    assert.deepEqual(value("${{ join('a') }}"), literal("a"));
    assert.ok(isUnique(value("${{ join(github.sha, ',') }}")));
    assert.equal(value("${{ join(github.workflow) }}"), OPAQUE);
    // join() returns a string argument as it is, with what is known about it.
    assert.ok(isUnique(value("${{ join(format('ci-{0}', github.sha)) }}")));
    assert.ok(isUnique(value("${{ join(format('ci-{0}', github.sha), '-') }}")));
    assert.deepEqual(value("${{ join(format('ci-{0}', 'x')) }}"), literal("ci-x"));
    const text = value("${{ join(format('{0}', github.workflow)) }}");
    assert.ok(!isUnique(text) && truthy(text) === undefined, "an opaque part stays unproven");
    assert.ok(isUnique(value("${{ github.workflow }}-${{ github.sha }}")));
    assert.ok(!isUnique(value("${{ github.workflow }}-${{ github.head_ref }}")));
    assert.equal(truthy(value("${{ format('{0}', github.workflow) }}")), undefined);
    assert.equal(truthy(value("x${{ github.workflow }}")), true);
  });

  it("reports what it can't evaluate, never a value", () => {
    for (const [text, message] of [
      ["${{ fromJSON('1') }}", /the function `fromJSON\(\)`/],
      ["${{ contains(github.ref, 'x') }}", /the function `contains\(\)`/],
      ["${{ github.workflow || github.sha }}", /`\|\|` on a value ci-kit can't know/],
      ["${{ github.workflow && github.sha }}", /`&&` on a value/],
      ["${{ !github.workflow }}", /`!` on a value/],
      ["${{ github.sha == 'x' }}", /`==` on a value/],
      ["${{ github.run_number < 3 }}", /syntax/],
      ['${{ "x" }}', /double-quoted string/],
      ["${{ github.event.labels.*.name }}", /syntax/],
      ["${{ github[0] }}", /an index/],
      ["${{ github.'sha' }}", /a property/],
      ["${{ github.sha", /no closing/],
      ["${{ }}", /incomplete/],
      ["${{ (github.sha }}", /syntax/],
      ["${{ github.sha github.ref }}", /syntax/],
      ["${{ format(github.workflow, 'x') }}", /format string/],
      ["${{ format('{1}', 'x') }}", /placeholder/],
      ["${{ format('{x}') }}", /a brace that isn't/],
      // The runner's placeholder parsing is certain only for `{N}` without a leading zero.
      ["${{ format('{00}', github.sha) }}", /a brace that isn't/],
      ["${{ format('{ 0}', github.sha) }}", /a brace that isn't/],
      ["${{ format('{0:x}', github.sha) }}", /a brace that isn't/],
      // Only ASCII white space separates tokens; the runner and JavaScript differ on the rest.
      ["${{\u00a0github.sha }}", /syntax/],
      ["${{ github.sha\ufeff }}", /syntax/],
      ["${{ github.sha\u2028}}", /syntax/],
      ["${{ join() }}", /wrong number/],
      ["${{ format('a').b }}", /syntax/],
    ]) {
      assert.match(error(text) ?? "", message, text);
    }
  });
});
