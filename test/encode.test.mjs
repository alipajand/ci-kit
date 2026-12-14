/**
 * src/encode.mjs: one encoder per output boundary, each checked against how that boundary reads
 * it (test/runner.mjs ports the runner's parsers). Generated inputs: test/properties.test.js.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  codeBlock,
  commandData,
  errorText,
  escapeData,
  escapeProperty,
  jsonText,
  markdownText,
  outputFileText,
  plainText,
  postedText,
  workflowCommand,
} from "../src/encode.mjs";
import { parseOutputFile, parseRunnerCommand, runnerCommands, runnerLines } from "./runner.mjs";

const ESC = "\u001b";

describe("plainText", () => {
  it("shows every control and Unicode line or bidirectional character as ?", () => {
    const controls = ["\u0000", "\t", "\n", "\r", ESC, "\u007f", "\u0085", "\u009b", "\u061c"];
    const unicode = ["\u200e", "\u200f", "\u2028", "\u2029", "\u202a", "\u202e", "\u2066", "\u2069"];
    for (const char of [...controls, ...unicode]) {
      assert.equal(plainText(`a${char}b`), "a?b", JSON.stringify(char));
    }
  });

  it("keeps every other character, Unicode included", () => {
    for (const text of ["apps/api/a.ts", "é ünïcødé 日本 🙂", "a b", "x:y::z", "50% #1 [a](b) <c>"]) {
      assert.equal(plainText(text), text);
    }
  });

  it("breaks up the runner's command markers", () => {
    assert.equal(plainText("a##[add-mask]x"), "a#?[add-mask]x");
    assert.equal(plainText("##[error]x ##[warning]y"), "#?[error]x #?[warning]y");
    assert.equal(plainText("::error::x"), "?:error::x");
    assert.equal(plainText("  \u00a0::warning::x"), "  \u00a0?:warning::x");
    assert.equal(plainText("a::error::x"), "a::error::x", "only a line's start is a V2 command");
    for (const text of ["a##[add-mask]x", "::error::x", "\n::set-output name=a::b", "x\r::add-mask::y"]) {
      assert.equal(parseRunnerCommand(plainText(text)), null, text);
      assert.equal(runnerLines(plainText(text)).length, 1, text);
    }
  });

  it("takes any value", () => {
    assert.equal(plainText(undefined), "undefined");
    assert.equal(plainText(42), "42");
  });
});

describe("workflow commands", () => {
  it("escape data and properties as the runner unescapes them", () => {
    assert.equal(escapeData("50%\r\nx"), "50%25%0D%0Ax");
    assert.equal(escapeProperty("a:b,c%\n"), "a%3Ab%2Cc%25%0A");
    const line = `::error file=${escapeProperty("a:b,c\nd")}::${escapeData("x\n::add-mask::y 100%")}`;
    assert.deepEqual(parseRunnerCommand(line), {
      syntax: "v2",
      name: "error",
      properties: { file: "a:b,c\nd" },
      data: "x\n::add-mask::y 100%",
    });
  });

  it("commandData keeps line breaks (escaped) and shows other controls as ?", () => {
    assert.equal(commandData(`a\tb\nc${ESC}[31m\u2028`), "a\tb%0Ac?[31m?");
  });

  it("workflowCommand writes one line the runner reads back", () => {
    const command = workflowCommand("error", "line 1\nline 2 ##[add-mask]x", {
      file: "apps/a,b:c.ts",
      line: 3,
      title: `ci-kit ${ESC}]0;t`,
      col: undefined,
      endLine: "",
    });
    assert.equal(runnerLines(command).length, 1);
    assert.deepEqual(runnerCommands(command), [
      {
        syntax: "v2",
        name: "error",
        properties: { file: "apps/a,b:c.ts", line: "3", title: "ci-kit ?]0;t" },
        data: "line 1\nline 2 ##[add-mask]x",
      },
    ]);
    assert.equal(workflowCommand("notice", "x"), "::notice::x");
  });

  it("workflowCommand refuses a name or property ci-kit didn't choose", () => {
    assert.throws(() => workflowCommand("error::x", "m"), /not a workflow command name/);
    assert.throws(() => workflowCommand("Error", "m"), /not a workflow command name/);
    assert.throws(() => workflowCommand("error", "m", { "file=x,line": "1" }), /not a workflow command property/);
  });

  it("errorText keeps tab and line breaks, shows other controls as ?, and cuts at max", () => {
    assert.equal(errorText(`a\tb\r\nc${ESC}d\u202e`), "a\tb\r\nc?d?");
    assert.equal(errorText("abcdef", 3), "abc…");
    assert.equal(errorText("abc", 3), "abc");
  });
});

describe("outputFileText", () => {
  it("writes name=value for a one-line value", () => {
    const linux = { windows: false };
    assert.equal(outputFileText({ mode: "impact", jobs: '{"a":true}' }, linux), 'mode=impact\njobs={"a":true}\n');
    assert.equal(outputFileText({}, linux), "");
    assert.equal(outputFileText({ mode: "impact" }, { windows: true }), "mode=impact\r\n");
  });

  it("writes a value with a line break as a heredoc the runner reads back exactly", () => {
    const outputs = {
      reason: "a\nmode=skip\n",
      crlf: "x\r\ny",
      cr: "x\ry",
      lone: "\n",
      endsCr: "x\r",
      endsCrlf: "x\r\n",
      jobs: "{}",
    };
    const text = outputFileText(outputs, { windows: false });
    assert.match(text, /^reason<<ghadelimiter_[0-9a-f-]{36}\n/);
    assert.deepEqual(parseOutputFile(text), Object.entries(outputs));
    // A Windows runner ends a line at CR LF too: the text written for it frames each line so.
    const windows = outputFileText(outputs, { windows: true });
    assert.match(windows, /^reason<<ghadelimiter_[0-9a-f-]{36}\r\n/);
    assert.deepEqual(parseOutputFile(windows, { windows: true }), Object.entries(outputs));
  });

  it("frames for the runner's platform by default", () => {
    const outputs = { reason: "x\r" };
    const windows = process.platform === "win32";
    assert.deepEqual(parseOutputFile(outputFileText(outputs), { windows }), Object.entries(outputs));
  });

  it("picks another delimiter when the value holds the first one", () => {
    const tries = ["EOF", "EOF", "OTHER"];
    const text = outputFileText({ reason: "a\nEOF\nb" }, { delimiter: () => tries.shift(), windows: false });
    assert.equal(text, "reason<<OTHER\na\nEOF\nb\nOTHER\n");
    assert.deepEqual(parseOutputFile(text), [["reason", "a\nEOF\nb"]]);
  });

  it("refuses a name the runner would read as something else", () => {
    for (const name of ["", "a=b", "a<<b", "a\nb", "1a", "a b"]) {
      assert.throws(() => outputFileText({ [name]: "x" }), /not an output name/, JSON.stringify(name));
    }
  });
});

describe("markdownText", () => {
  it("escapes what Markdown or HTML would render", () => {
    assert.equal(markdownText("[a](javascript:x)"), "\\[a\\]\\(javascript:x\\)");
    assert.equal(
      markdownText("<img src=x> & `c` *b* _i_ | ~s~"),
      "&lt;img src=x&gt; &amp; \\`c\\` \\*b\\* \\_i\\_ \\| \\~s\\~"
    );
    assert.equal(markdownText("# h\n- x"), "\\# h?\\- x");
    assert.equal(markdownText("apps/api/a.ts"), "apps/api/a\\.ts");
    assert.equal(markdownText("a\\b"), "a\\\\b");
  });

  it("postedText mentions nobody: a zero-width space follows each @, and the rest is markdownText", () => {
    assert.equal(postedText("ask @octocat and @acme/team"), "ask @\u200boctocat and @\u200bacme/team");
    assert.equal(postedText("a@b.c"), "a@\u200bb\\.c");
    assert.equal(postedText("[x](y) @z"), `${markdownText("[x](y)")} @\u200bz`);
    assert.doesNotMatch(postedText("@@a @b"), /@(?!\u200b)/);
    assert.equal(postedText("no mention"), markdownText("no mention"));
  });

  it("codeBlock fences longer than any backtick run in the lines", () => {
    assert.deepEqual(codeBlock(["a"]), ["```", "a", "```"]);
    assert.deepEqual(codeBlock(["a ````` b"]), ["``````", "a ````` b", "``````"]);
  });
});

describe("jsonText", () => {
  it("parses back to the same value", () => {
    const value = { path: `a\n##[add-mask]x${ESC}]0;t\u0007\u009b\u2028\u202e`, n: 1, list: ["é", null] };
    const text = jsonText(value);
    assert.deepEqual(JSON.parse(text), value);
    assert.ok(!text.includes("##["));
    assert.ok(!/[\u007f-\u009f\u2028\u202e]/.test(text));
    assert.match(text, /\\u0023#\[add-mask\]/);
    assert.match(text, /\\u2028\\u202e/);
  });

  it("indents as asked", () => {
    assert.equal(jsonText({ a: 1 }), '{\n  "a": 1\n}');
    assert.equal(jsonText({ a: 1 }, 0), '{"a":1}');
  });
});
