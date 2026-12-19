// docs/CLI-USAGE.md is generated from the command definitions (test/cli-reference.mjs), and each
// command prints the usage the file shows (R20, #33). docs/CLI.md's command table names every
// command the top-level usage line does.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CLI_USAGE } from "../src/cli.mjs";
import { COMMANDS, DOCUMENT, generate, usageCommands } from "./cli-reference.mjs";

const ROOT = join(import.meta.dirname, "..");
const BIN = join(ROOT, "bin", "ci-kit.mjs");
const run = (argv) => spawnSync(process.execPath, [BIN, ...argv], { cwd: ROOT, encoding: "utf8" });

describe("CLI usage reference", () => {
  it(`${DOCUMENT} is up to date (node test/cli-reference.mjs --write)`, () => {
    assert.equal(readFileSync(join(ROOT, DOCUMENT), "utf8"), generate());
  });

  it("covers every command the top-level usage line names", () => {
    const own = new Set(COMMANDS.map((command) => command.name));
    const shared = ["lint", "plan", "result", "merge-conflict", "settings", "verify", "discover"];
    assert.deepEqual(
      usageCommands().filter((name) => !own.has(name) && !shared.includes(name)),
      []
    );
    for (const name of own) assert.ok(usageCommands().includes(name), name);
  });

  it("is what each command prints on a usage error", () => {
    for (const { name, usage } of COMMANDS) {
      const argv = name === "release" ? ["release", "nope"] : [name, "--zz-not-an-option"];
      const result = run(argv);
      assert.equal(result.status, 2, `${name}: ${result.stderr}`);
      // Every command prints its usage error on stderr (`release` too, from 2.0), never on stdout.
      assert.ok(result.stderr.includes(usage), `${name} prints its usage:\n${result.stderr}`);
      assert.ok(!result.stdout.includes(usage), `${name} prints no usage on stdout`);
    }
    const none = run([]);
    assert.equal(none.status, 2);
    assert.ok(none.stderr.includes(CLI_USAGE));
  });

  it("links each command to a section docs/CLI.md has, and the table there names every command", () => {
    const cli = readFileSync(join(ROOT, "docs/CLI.md"), "utf8");
    const slug = (heading) =>
      heading
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, "")
        .replace(/ /g, "-");
    const sections = new Set([...cli.matchAll(/^#{2,3} (.+)$/gm)].map(([, heading]) => slug(heading)));
    for (const { name, section } of COMMANDS) assert.ok(sections.has(section), `${name}: #${section}`);
    const table = cli.slice(0, cli.indexOf("\n\n", cli.indexOf("| Command |")));
    for (const name of usageCommands()) assert.match(table, new RegExp(`\`${name}[\` ]`), name);
  });
});
