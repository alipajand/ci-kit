import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { CLI_USAGE } from "../src/cli.mjs";
import { parseConfig } from "../src/config.mjs";
import { lintRepository } from "../src/lint.mjs";
import { planJobs } from "../src/plan.mjs";
import { verifyResults } from "../src/result.mjs";
import { readWorkspaces } from "../src/workspaces.mjs";
import { commandsOf, extractBlocks, KINDS, SKIP_REASONS } from "./doctest.mjs";
import { BASH } from "./platform.mjs";

const ROOT = join(import.meta.dirname, "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const CLI_COMMANDS = /usage: ci-kit ([a-z|-]+)/.exec(CLI_USAGE)[1].split("|");
const DOCS = execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: ROOT, encoding: "utf8" })
  .split("\0")
  .filter(Boolean);

const TEMP = mkdtempSync(join(tmpdir(), "ci-kit-doctest-"));
after(() => rmSync(TEMP, { recursive: true, force: true }));

// `ci-kit` on PATH runs this checkout's CLI.
const BIN = join(TEMP, "bin");
mkdirSync(BIN);
writeFileSync(join(BIN, "ci-kit"), `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, "bin/ci-kit.mjs")}" "$@"\n`);
chmodSync(join(BIN, "ci-kit"), 0o755);

// A run block sees no Actions environment, so the CI run and a local run behave the same.
// Windows names the variable Path, and an environment with both Path and PATH is ambiguous.
const RUN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !/^(GITHUB_|RUNNER_|ACTIONS_|INPUT_|CI$|NODE_OPTIONS$|NODE_TEST)/.test(key) && key.toUpperCase() !== "PATH"
  )
);
RUN_ENV.PATH = `${BIN}${delimiter}${process.env.PATH}`;

let repos = 0;
function newRepo(files = {}) {
  const dir = join(TEMP, `repo-${++repos}`);
  mkdirSync(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
  return dir;
}

const json = (block, where) => {
  try {
    return JSON.parse(block.body);
  } catch (error) {
    assert.fail(`${where}: not JSON: ${error.message}`);
  }
};

/** Runs or checks every annotated block of one document, in order. */
function runDocument(file) {
  const blocks = extractBlocks(readFileSync(join(ROOT, file), "utf8"));
  const state = { repo: null, config: null };
  const counts = { executed: 0, checked: 0, skipped: 0 };
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const where = `${file}:${block.line}`;
    assert.ok(block.annotation, `${where}: a code block needs a <!-- doctest: … --> line above it (test/doctest.mjs)`);
    const { kind, args } = block.annotation;
    assert.ok(KINDS.includes(kind), `${where}: unknown doctest kind ${kind}`);
    if (["bash", "sh", "shell"].includes(block.lang)) {
      const parsed = spawnSync(BASH, ["-n"], { input: block.body, encoding: "utf8" });
      assert.equal(parsed.status, 0, `${where}: bash -n: ${parsed.stderr}`);
    }
    const next = () => {
      const following = blocks[++i];
      assert.ok(following, `${where}: ${kind} needs a block after it`);
      return following;
    };
    switch (kind) {
      case "repo":
        state.repo = newRepo(json(block, where));
        state.config = null;
        counts.executed++;
        break;
      case "config": {
        state.repo ??= newRepo();
        if (args.fails) {
          assert.throws(() => parseConfig(block.body), undefined, `${where}: expected the config to be refused`);
        } else {
          state.config = parseConfig(block.body);
          mkdirSync(join(state.repo, ".github"), { recursive: true });
          writeFileSync(join(state.repo, ".github/ci-kit.json"), `${block.body}\n`);
        }
        counts.executed++;
        break;
      }
      case "workflow": {
        assert.ok(state.repo, `${where}: a workflow needs a repo or config block before it`);
        const path = args.path ?? ".github/workflows/ci.yml";
        mkdirSync(dirname(join(state.repo, path)), { recursive: true });
        writeFileSync(join(state.repo, path), `${block.body}\n`);
        if (file.startsWith("docs/guides/")) {
          // A guide documents this checkout's actions. Another release could lack the inputs the
          // sample uses (config-source is new in 1.4.0) and silently read the pull request's own
          // config, so guides pin this checkout's own release tag, the public form `ci-kit init`
          // writes, and nothing else: no SHA, alias, branch or other tag.
          for (const [, ref] of block.body.matchAll(/alipajand\/ci-kit\/[\w-]+@(\S+)/g)) {
            assert.equal(
              ref,
              `v${PKG.version}`,
              `${where}: a guide pins ci-kit to its own release tag, v${PKG.version}`
            );
          }
        }
        const findings = lintRepository(state.repo);
        const rules = [...new Set(findings.map((f) => f.rule))].sort();
        const expected = typeof args.findings === "string" ? args.findings.split(",").sort() : [];
        assert.deepEqual(
          rules,
          expected,
          `${where}: ci-kit lint found:\n${findings.map((f) => `${f.rule}: ${f.message}`).join("\n")}`
        );
        counts.executed++;
        break;
      }
      case "plan": {
        assert.ok(state.config, `${where}: a plan needs a config block before it`);
        const input = json(block, where);
        const expectBlock = next();
        assert.equal(expectBlock.annotation?.kind, "plan-result", `${where}: a plan block is followed by plan-result`);
        const want = json(expectBlock, `${file}:${expectBlock.line}`);
        const workspaces = readWorkspaces(state.repo, state.config.workspaces);
        const got = planJobs(state.config, { baseRef: "", draft: false, ...input, workspaces });
        const compared = { mode: got.mode, jobs: got.jobs, ...("reason" in want ? { reason: got.reason } : {}) };
        assert.deepEqual(compared, want, `${where}: the plan differs`);
        counts.executed++;
        break;
      }
      case "result": {
        assert.ok(state.config, `${where}: a result needs a config block before it`);
        const { context, needs } = json(block, where);
        const expectBlock = next();
        assert.equal(expectBlock.annotation?.kind, "verdict", `${where}: a result block is followed by verdict`);
        const got = verifyResults(state.config, needs, { baseRef: "", draft: false, ...context });
        assert.equal(String(got.ok), String(args.ok ?? true), `${where}: ok\n${got.lines.join("\n")}`);
        assert.equal(got.lines.join("\n"), expectBlock.body.trim(), `${where}: the verdict differs`);
        counts.executed++;
        break;
      }
      case "run": {
        state.repo ??= newRepo();
        const run = spawnSync(BASH, ["-e", "-o", "pipefail", "-c", block.body], {
          cwd: state.repo,
          env: RUN_ENV,
          encoding: "utf8",
        });
        const status = Number(args.exit ?? 0);
        assert.equal(run.status, status, `${where}: exit ${run.status}\n${run.stdout}${run.stderr}`);
        if (blocks[i + 1]?.annotation?.kind === "output") {
          const expectBlock = next();
          assert.equal(run.stdout.trim(), expectBlock.body.trim(), `${where}: the output differs`);
        }
        counts.executed++;
        break;
      }
      case "dev":
        for (const command of commandsOf(block.body)) {
          const npmScript = /^npm (?:run (\S+)|(test))\b/.exec(command);
          const cli = /^node bin\/ci-kit\.mjs (\S+)/.exec(command);
          if (npmScript) {
            const script = npmScript[1] ?? npmScript[2];
            assert.ok(PKG.scripts[script], `${where}: npm script ${script} doesn't exist`);
          } else if (cli) {
            assert.ok(CLI_COMMANDS.includes(cli[1]), `${where}: ci-kit has no ${cli[1]} command`);
          } else {
            assert.match(command, /^(npm ci\b|git )/, `${where}: not a known development command: ${command}`);
          }
        }
        counts.checked++;
        break;
      case "skip":
        assert.ok(
          args.reason in SKIP_REASONS,
          `${where}: skip needs "<reason>: why", reason one of ${Object.keys(SKIP_REASONS)}`
        );
        counts.skipped++;
        break;
      default:
        assert.fail(`${where}: a ${kind} block must follow the block it checks`);
    }
  }
  return counts;
}

describe("doc tests", () => {
  for (const file of DOCS) {
    it(file, () => runDocument(file));
  }

  it("executes the guides' samples", () => {
    const guides = DOCS.filter((file) => file.startsWith("docs/guides/") && file !== "docs/guides/README.md");
    assert.ok(guides.length >= 5, `expected the five guides, found ${guides}`);
    for (const file of guides) {
      const counts = runDocument(file);
      assert.ok(counts.executed > 0, `${file} has no executed sample`);
      assert.equal(counts.skipped, 0, `${file} skips a sample; guides run all of theirs`);
    }
  });
});

describe("doctest annotations", () => {
  it("reads fences, indented fences and annotations", () => {
    const blocks = extractBlocks(
      [
        "<!-- doctest: run exit=1 -->",
        "```bash",
        "false",
        "```",
        "",
        "1. Item",
        "",
        "   ```json",
        "   {}",
        "   ```",
      ].join("\n")
    );
    assert.deepEqual(
      blocks.map(({ line, lang, body, annotation }) => ({
        line,
        lang,
        body,
        kind: annotation?.kind,
        args: annotation?.args,
      })),
      [
        { line: 2, lang: "bash", body: "false", kind: "run", args: { exit: "1" } },
        { line: 8, lang: "json", body: "{}", kind: undefined, args: undefined },
      ]
    );
  });

  it("reads tilde fences, and closes a fence only with its own character", () => {
    const blocks = extractBlocks(
      ["~~~bash", "echo unannotated", "~~~", "<!-- doctest: dev -->", "~~~~bash", "```", "npm test", "~~~~"].join("\n")
    );
    assert.deepEqual(
      blocks.map(({ line, lang, body, annotation }) => ({ line, lang, body, kind: annotation?.kind })),
      [
        { line: 1, lang: "bash", body: "echo unannotated", kind: undefined },
        { line: 5, lang: "bash", body: "```\nnpm test", kind: "dev" },
      ]
    );
  });

  it("reads an info string after whitespace, and closes a fence only on a bare marker", () => {
    const blocks = extractBlocks(
      [
        "<!-- doctest: dev -->",
        "~~~ bash",
        "npm test",
        "~~~",
        "~~~bash",
        "echo tight",
        "~~~",
        "```  json title=x",
        "```not-a-close",
        "{}",
        "```",
        "```js `not a fence`",
        "~~~text",
        "    ~~~",
        "~~~",
      ].join("\n")
    );
    assert.deepEqual(
      blocks.map(({ line, lang, body, annotation }) => ({ line, lang, body, kind: annotation?.kind })),
      [
        { line: 2, lang: "bash", body: "npm test", kind: "dev" },
        { line: 5, lang: "bash", body: "echo tight", kind: undefined },
        { line: 8, lang: "json", body: "```not-a-close\n{}", kind: undefined },
        { line: 13, lang: "text", body: "    ~~~", kind: undefined },
      ]
    );
  });

  it("reads a skip reason, and folds a bash block into commands", () => {
    const [block] = extractBlocks(
      "<!-- doctest: skip network: needs the API -->\n```bash\ngh api x \\\n  --jq .y # comment\n```"
    );
    assert.deepEqual(block.annotation.args, { reason: "network", why: "needs the API" });
    assert.deepEqual(commandsOf(block.body), ["gh api x    --jq .y"]);
  });
});

describe("the zizmor configuration for release-tag pins", () => {
  it("is the one docs/INSTALL.md gives consumers, which CI audits the generated workflows with", () => {
    const install = readFileSync(new URL("../docs/INSTALL.md", import.meta.url), "utf8");
    const block = install.match(/\*\*zizmor\.\*\*[\s\S]*?```yaml\n([\s\S]*?)```/)?.[1];
    assert.ok(block, "docs/INSTALL.md has the zizmor block");
    const file = readFileSync(new URL("./zizmor-consumer.yml", import.meta.url), "utf8")
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n");
    assert.equal(file, block);
    // Only ci-kit's own actions may be pinned by ref: every other action keeps the hash policy.
    assert.deepEqual(block.match(/^\s+"[^"]+": [a-z-]+$/gm), ['        "alipajand/ci-kit/*": ref-pin']);
  });
});
