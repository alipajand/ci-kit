// The reads of a clone's state run no filter driver (#147): `git status` compares a touched file
// through the `filter.<driver>.clean` or `process` program the config names, the clone's or a
// submodule's. `agent publish` reads the state with `worktreeOf` (src/agent/context.mjs), the MCP
// gate and `release check` with `readOnlyGit` (src/release.mjs); both turn every driver off through
// `filterOverrides` (src/github.mjs), or don't run `status`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { worktreeOf } from "../src/agent/context.mjs";
import { filterOverrides } from "../src/github.mjs";
import { repositoryState } from "../src/mcp/gate.mjs";
import { readOnlyGit } from "../src/release.mjs";
import { GIT_ENV, commit, git } from "./agent-history-fixtures.mjs";
import { gitRepository } from "./cli-helpers.mjs";

const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-filters-"));
  made.push(dir);
  return dir;
};
const repository = (files) => {
  const root = gitRepository(files);
  made.push(root);
  return root;
};

/** A filter program that logs `name` and passes the file through, and what has been logged. */
function programs() {
  const dir = temp();
  const log = join(dir, "ran");
  const script = join(dir, "filter.sh");
  writeFileSync(script, `#!/bin/sh\necho "$1" >> '${log}'\ncat\n`, { mode: 0o755 });
  return {
    command: (name) => `'${script}' ${name}`,
    ran: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).sort() : []),
    clear: () => rmSync(log, { force: true }),
  };
}

/** Gives each file a new modification time, so git has to compare its content. */
let minute = 0;
const touch = (root, ...paths) => {
  const time = new Date(Date.UTC(2030, 0, 1, 0, ++minute));
  for (const path of paths) utimesSync(join(root, path), time, time);
};

const plainStatus = (root) => spawnSync("git", ["--no-optional-locks", "status"], { cwd: root, env: GIT_ENV });

describe("reading a clone's state runs no filter driver", { skip: process.platform === "win32" }, () => {
  it("of the clone, whether clean, process or required", () => {
    const root = repository({
      ".gitattributes": "*.txt filter=one\n*.dat filter=two\n",
      "a.txt": "a\n",
      "b.dat": "b\n",
    });
    const filter = programs();
    git(root, "config", "filter.one.clean", filter.command("clean"));
    git(root, "config", "filter.one.required", "true");
    git(root, "config", "filter.two.process", filter.command("process"));
    touch(root, "a.txt", "b.dat");
    // Control: a plain git status runs both.
    plainStatus(root);
    assert.deepEqual([...new Set(filter.ran())], ["clean", "process"]);
    filter.clear();
    const head = git(root, "rev-parse", "HEAD");
    assert.deepEqual(worktreeOf(root), { head, branch: "main", clean: true, changes: 0 });
    assert.deepEqual(repositoryState(root), { head, clean: true });
    assert.deepEqual(filter.ran(), []);
    // A real change is still seen.
    writeFileSync(join(root, "a.txt"), "changed\n");
    assert.equal(worktreeOf(root).clean, false);
    assert.equal(repositoryState(root).clean, false);
    assert.deepEqual(filter.ran(), []);
  });

  it("of a submodule, whose own config names it, also from a subdirectory", () => {
    const source = repository({ ".gitattributes": "*.txt filter=inner\n", "s.txt": "s\n" });
    const root = repository({ "dir/README.md": "# app\n" });
    git(root, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, "sub");
    commit(root, {}, "submodule");
    const filter = programs();
    git(join(root, "sub"), "config", "filter.inner.clean", filter.command("inner"));
    touch(root, "sub/s.txt");
    plainStatus(root);
    assert.deepEqual(filter.ran(), ["inner"]);
    filter.clear();
    for (const from of [root, join(root, "dir")]) {
      assert.equal(worktreeOf(from).clean, true, from);
      assert.equal(repositoryState(from).clean, true, from);
      assert.deepEqual(filter.ran(), [], from);
    }
    writeFileSync(join(root, "sub/s.txt"), "changed\n");
    assert.equal(worktreeOf(root).clean, false);
    assert.equal(repositoryState(root).clean, false);
    assert.deepEqual(filter.ran(), []);
  });

  it("and doesn't run status at all for a driver it can't name with -c", () => {
    const root = repository({ ".gitattributes": "*.txt filter=a=b\n", "a.txt": "a\n" });
    const filter = programs();
    git(root, "config", "filter.a=b.clean", filter.command("equals"));
    touch(root, "a.txt");
    plainStatus(root);
    assert.deepEqual(filter.ran(), ["equals"]);
    filter.clear();
    assert.equal(worktreeOf(root).clean, "unknown");
    assert.equal(repositoryState(root).clean, false);
    assert.deepEqual(readOnlyGit(root)(["status", "--porcelain=v1"]), { status: -1, stdout: "" });
    assert.deepEqual(filter.ran(), []);
  });
});

describe("reading a clone's state", { skip: process.platform === "win32" }, () => {
  it("runs no file-system monitor, the clone's or a submodule's", () => {
    const source = repository({ "s.txt": "s\n" });
    const root = repository({ "README.md": "# app\n" });
    git(root, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, "sub");
    commit(root, {}, "submodule");
    const program = programs();
    git(root, "config", "core.fsmonitor", program.command("outer"));
    git(join(root, "sub"), "config", "core.fsmonitor", program.command("inner"));
    plainStatus(root);
    assert.ok(program.ran().includes("outer") && program.ran().includes("inner"), program.ran().join());
    program.clear();
    assert.equal(worktreeOf(root).clean, true);
    assert.equal(repositoryState(root).clean, true);
    assert.deepEqual(program.ran(), []);
  });

  it("finds a submodule's driver when core.worktree names a directory with a repository of its own", () => {
    const source = repository({ ".gitattributes": "*.txt filter=inner\n", "s.txt": "s\n" });
    const root = repository({ "README.md": "# app\n" });
    git(root, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, "sub");
    commit(root, {}, "submodule");
    // The decoy: the same files, submodule included, and a .git whose index lists none of them.
    const decoy = join(temp(), "decoy");
    cpSync(root, decoy, { recursive: true, filter: (path) => path !== join(root, ".git") });
    writeFileSync(join(decoy, "sub/.git"), `gitdir: ${join(root, ".git/modules/sub")}\n`);
    git(join(root, "sub"), "config", "core.worktree", join(decoy, "sub"));
    git(decoy, "init", "-q");
    git(root, "config", "core.worktree", decoy);
    const filter = programs();
    git(decoy, "config", "--file", join(root, ".git/modules/sub/config"), "filter.inner.clean", filter.command("in"));
    touch(decoy, "sub/s.txt");
    plainStatus(root);
    assert.deepEqual(filter.ran(), ["in"]);
    filter.clear();
    worktreeOf(root);
    repositoryState(root);
    assert.deepEqual(filter.ran(), []);
  });

  it("finds a submodule's driver in a clone whose directory name ends in a line break or a space", () => {
    const source = repository({ ".gitattributes": "*.txt filter=inner\n", "s.txt": "s\n" });
    for (const end of ["\r", "\n", "\r\n", " "]) {
      const first = repository({ "README.md": "# app\n" });
      git(first, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", source, "sub");
      commit(first, {}, "submodule");
      const root = join(temp(), `repo${end}`);
      renameSync(first, root);
      const filter = programs();
      git(join(root, "sub"), "config", "filter.inner.clean", filter.command("in"));
      touch(root, "sub/s.txt");
      plainStatus(root);
      assert.deepEqual(filter.ran(), ["in"], JSON.stringify(end));
      filter.clear();
      assert.equal(worktreeOf(root).clean, true, JSON.stringify(end));
      assert.equal(repositoryState(root).clean, true, JSON.stringify(end));
      assert.deepEqual(filter.ran(), [], JSON.stringify(end));
    }
  });

  it("isn't stopped by names that have nothing to do with a filter program", () => {
    const root = repository({ "a.txt": "a\n", "odd-\ufffd.txt": "odd\n" });
    git(root, "config", "filter.a=b.smudge", "cat");
    const config = join(root, ".git/config");
    writeFileSync(
      config,
      Buffer.concat([readFileSync(config), Buffer.from('[branch "caf\xe9"]\n\tx = 1\n', "latin1")])
    );
    assert.equal(worktreeOf(root).clean, true);
    assert.equal(repositoryState(root).clean, true);
  });

  it("follows the caller's relative GIT_DIR and GIT_WORK_TREE, from a subdirectory too", () => {
    const root = repository({ "dir/a.txt": "a\n" });
    const set = { GIT_DIR: "../.git", GIT_WORK_TREE: "..", GIT_LITERAL_PATHSPECS: "1" };
    const before = Object.fromEntries(Object.keys(set).map((name) => [name, process.env[name]]));
    Object.assign(process.env, set);
    try {
      assert.equal(repositoryState(join(root, "dir")).clean, true);
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("filterOverrides", () => {
  const answers = (over) => (dir, args) =>
    ({ config: "", "ls-files": "", "rev-parse": "/r\n", ...over })[args.find((arg) => !arg.startsWith("-"))];

  it("turns off each driver once, whatever its variables and however it is spelled", () => {
    const names = "core.bare\0filter.lfs.clean\0filter.lfs.process\0filter.x.y.smudge\0filter.odd\0filter.a=b.smudge\0";
    assert.deepEqual(filterOverrides("/r", answers({ config: names })), [
      ...["-c", "filter.lfs.clean=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"],
      ...["-c", "filter.x.y.clean=", "-c", "filter.x.y.process=", "-c", "filter.x.y.required=false"],
    ]);
    assert.deepEqual(filterOverrides("/r", answers({})), []);
  });

  it("answers null when a driver could be missed: a failed read, or bytes that aren't UTF-8", () => {
    for (const failed of ["config", "ls-files", "rev-parse"]) {
      assert.equal(filterOverrides("/r", answers({ [failed]: null })), null, failed);
    }
    assert.equal(filterOverrides("/r", answers({ "rev-parse": "" })), null);
    assert.equal(filterOverrides("/r", answers({ config: Buffer.from("filter.\xff.clean\0", "latin1") })), null);
    assert.equal(filterOverrides("/r", answers({ "ls-files": Buffer.from("160000 0 0\t\xff\0", "latin1") })), null);
    const throws = () => {
      throw new Error("no git");
    };
    assert.equal(filterOverrides("/r", throws), null);
  });
});
