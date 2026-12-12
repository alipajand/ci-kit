/**
 * The plan, result and lint actions read the pull request's checkout: its workspace manifests,
 * its config and its workflows. A pull request can commit a symbolic link in place of any of
 * them, pointing outside the checkout (a runner file, `/dev/zero`), or a file far larger than any
 * manifest. These reads go through the component reader's checks (src/adapters/reader.mjs): a
 * link anywhere on the path, a file that isn't regular or one over the size limit throws, so
 * nothing outside the checkout is read into the plan, its errors or lint's findings, and no read
 * runs without end. Every link here is made at test time, so nothing is committed that breaks on
 * Windows.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkoutReader, MAX_MANIFEST_BYTES, readCheckoutFile } from "../src/adapters/reader.mjs";
import { loadConfig, MAX_CONFIG_BYTES, readConfigText } from "../src/config.mjs";
import { resolveConfig } from "../src/config-source.mjs";
import { checkGeneratedSize, readConfigFile } from "../src/generate.mjs";
import { lintRepository } from "../src/lint.mjs";
import { readWorkspaces } from "../src/workspaces.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";

const SECRET = "outside-the-checkout-7f3a";

/** A directory outside every checkout, holding files a link could point at. */
function outside() {
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-outside-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: SECRET }));
  writeFileSync(join(dir, "ci-kit.json"), `${SECRET} is not JSON`);
  writeFileSync(join(dir, "ci.yml"), `on: push\njobs:\n  a:\n    steps:\n      - uses: ${SECRET}/x@v1\n`);
  return dir;
}

const checkout = () => mkdtempSync(join(tmpdir(), "ci-kit-reads-"));

describe("reading the checkout", () => {
  it("the workspace graph doesn't follow a link out of the checkout", () => {
    const away = outside();
    const root = checkout();
    mkdirSync(join(root, "apps/a"), { recursive: true });
    writeFileSync(join(root, "apps/a/package.json"), '{"name":"a"}');
    symlinkSync(away, join(root, "apps/linked"), "junction");
    // A linked directory under `apps/*` isn't listed, as git lists none.
    assert.deepEqual(readWorkspaces(root, ["apps/*"]), [{ name: "a", dir: "apps/a", deps: [] }]);
    // Named directly, it throws: the plan fails, and every job runs.
    assert.throws(() => readWorkspaces(root, ["apps/linked"]), /apps\/linked\/package\.json is or passes through/);
    // A linked manifest throws, whatever it points at.
    rmSync(join(root, "apps/a/package.json"));
    symlinkSync(join(away, "package.json"), join(root, "apps/a/package.json"), "file");
    assert.throws(
      () => readWorkspaces(root, ["apps/*"]),
      (error) => {
        assert.match(error.message, /apps\/a\/package\.json is or passes through a symbolic link/);
        assert.doesNotMatch(error.message, new RegExp(SECRET));
        return true;
      }
    );
    // `./apps/*` and `.` still read the checkout's own directories (named as the pattern names them).
    rmSync(join(root, "apps/a/package.json"));
    writeFileSync(join(root, "apps/a/package.json"), '{"name":"a"}');
    writeFileSync(join(root, "package.json"), '{"name":"root"}');
    assert.deepEqual(
      readWorkspaces(root, ["./apps/*", "."]).map((ws) => ws.dir),
      ["./apps/a", "."]
    );
    // A path that leaves the checkout is refused, not read.
    assert.throws(() => readWorkspaces(root, ["../x"]), /isn't plain repository-relative segments/);
  });

  it("the workspace graph reads a manifest up to the limit and refuses a larger one", () => {
    const root = checkout();
    mkdirSync(join(root, "apps/a"), { recursive: true });
    const name = '{"name":"a"}';
    writeFileSync(join(root, "apps/a/package.json"), name + " ".repeat(MAX_MANIFEST_BYTES - name.length));
    assert.deepEqual(readWorkspaces(root, ["apps/*"]), [{ name: "a", dir: "apps/a", deps: [] }]);
    writeFileSync(join(root, "apps/a/package.json"), name + " ".repeat(MAX_MANIFEST_BYTES + 1 - name.length));
    assert.throws(() => readWorkspaces(root, ["apps/*"]), /larger than 1048576 bytes/);
  });

  it("the config isn't read through a link, past its limit or from outside the repository", () => {
    const away = outside();
    const root = checkout();
    mkdirSync(join(root, ".github"));
    symlinkSync(join(away, "ci-kit.json"), join(root, ".github/ci-kit.json"), "file");
    for (const read of [() => loadConfig(root), () => readConfigText(root)]) {
      assert.throws(read, (error) => {
        assert.match(error.message, /^ci-kit config: cannot read \.github\/ci-kit\.json \(.*symbolic link\)$/);
        assert.doesNotMatch(error.message, new RegExp(SECRET));
        return true;
      });
    }
    // A linked .github directory too.
    const linkedDir = checkout();
    symlinkSync(away, join(linkedDir, ".github"), "junction");
    assert.throws(() => loadConfig(linkedDir, ".github/ci-kit.json"), /symbolic link/);
    // Too large, missing, and a path outside the repository.
    rmSync(join(root, ".github/ci-kit.json"));
    writeFileSync(join(root, ".github/ci-kit.json"), " ".repeat(MAX_CONFIG_BYTES + 1));
    assert.throws(() => loadConfig(root), /cannot read \.github\/ci-kit\.json \(.*larger than 1048576 bytes\)/);
    assert.throws(() => loadConfig(checkout()), /cannot read \.github\/ci-kit\.json \(ENOENT\)/);
    assert.throws(
      () => loadConfig(root, "../ci-kit.json"),
      /cannot read \.\.\/ci-kit\.json \(the config path must be a plain path/
    );
    // `./` still names the same file.
    writeFileSync(
      join(root, ".github/ci-kit.json"),
      '{"version":1,"workflow":".github/workflows/ci.yml","jobs":{"a":{"paths":["**"]}}}'
    );
    assert.equal(loadConfig(root, "./.github/ci-kit.json").workflow, ".github/workflows/ci.yml");
  });

  it("with config-source base, a checkout copy that can't be read is said, not silently a change", async () => {
    // The plan keeps the base's copy, but once the pull request merges, every read of the
    // checkout's copy (config-source workspace, lint) fails: the plan warns about it now.
    const away = outside();
    const base = '{"version":1,"workflow":".github/workflows/ci.yml","jobs":{"a":{"paths":["**"]}}}';
    const resolve = (root) =>
      resolveConfig({
        root,
        configPath: ".github/ci-kit.json",
        source: "base",
        event: "pull_request",
        payload: { pull_request: { number: 7, base: { ref: "main", sha: "a".repeat(40) } } },
        readAt: async () => ({ text: base, via: "git" }),
      });
    const linked = checkout();
    mkdirSync(join(linked, ".github"));
    symlinkSync(join(away, "ci-kit.json"), join(linked, ".github/ci-kit.json"), "file");
    const fromLink = await resolve(linked);
    assert.equal(fromLink.origin, "base");
    assert.match(fromLink.unreadable, /^cannot read \.github\/ci-kit\.json \(.*symbolic link\)$/);
    assert.doesNotMatch(fromLink.unreadable, new RegExp(SECRET));
    const large = checkout();
    mkdirSync(join(large, ".github"));
    writeFileSync(join(large, ".github/ci-kit.json"), base + " ".repeat(MAX_CONFIG_BYTES));
    assert.match((await resolve(large)).unreadable, /larger than 1048576 bytes/);
    // Missing or the same: nothing to say.
    assert.equal((await resolve(checkout())).unreadable, "");
    const same = checkout();
    mkdirSync(join(same, ".github"));
    writeFileSync(join(same, ".github/ci-kit.json"), base);
    assert.deepEqual([(await resolve(same)).changed, (await resolve(same)).unreadable], [false, ""]);
  });

  it("lint doesn't read or quote a linked workflow", () => {
    const away = outside();
    const root = checkout();
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    symlinkSync(join(away, "ci.yml"), join(root, ".github/workflows/ci.yml"), "file");
    assert.throws(
      () => lintRepository(root),
      (error) => {
        assert.match(error.message, /\.github\/workflows\/ci\.yml is or passes through a symbolic link/);
        assert.doesNotMatch(error.message, new RegExp(SECRET));
        return true;
      }
    );
    // A linked workflow directory isn't listed: no name from outside the checkout is printed.
    const away2 = outside();
    writeFileSync(join(away2, `${SECRET}.yml`), "on: push\n");
    const linkedDir = checkout();
    mkdirSync(join(linkedDir, ".github"));
    symlinkSync(away2, join(linkedDir, ".github/workflows"), "junction");
    const linkedParent = checkout();
    symlinkSync(join(linkedDir, ".github"), join(linkedParent, ".github"), "junction");
    for (const at of [linkedDir, linkedParent]) {
      assert.throws(
        () => lintRepository(at),
        (error) => {
          assert.equal(error.message, ".github/workflows is or passes through a symbolic link");
          return true;
        }
      );
    }
    // A dangling link is no less a link: refused, never read as "no workflows".
    const dangling = checkout();
    mkdirSync(join(dangling, ".github"));
    symlinkSync(join(away2, "nothing-here"), join(dangling, ".github/workflows"), "junction");
    assert.throws(() => lintRepository(dangling), /^Error: \.github\/workflows is or passes through a symbolic link$/);
    // A linked config becomes a finding that doesn't quote the file either.
    const configured = checkout();
    mkdirSync(join(configured, ".github"));
    symlinkSync(join(away, "ci-kit.json"), join(configured, ".github/ci-kit.json"), "file");
    const findings = lintRepository(configured);
    assert.equal(findings[0].rule, "config");
    assert.match(findings[0].message, /symbolic link/);
    assert.doesNotMatch(JSON.stringify(findings), new RegExp(SECRET));
    // A dangling config link is a finding too, not "no config".
    const danglingConfig = checkout();
    mkdirSync(join(danglingConfig, ".github"));
    symlinkSync(join(away, "missing.json"), join(danglingConfig, ".github/ci-kit.json"), "file");
    const fromDangling = lintRepository(danglingConfig);
    assert.equal(fromDangling.length, 1);
    assert.equal(fromDangling[0].rule, "config");
    assert.match(fromDangling[0].message, /symbolic link/);
    // No config at all is still no finding.
    assert.deepEqual(lintRepository(checkout()), []);
  });

  it("generate never writes a derived config or a workflow larger than the checkout readers read", () => {
    // A repository with enough components can derive one; it takes tens of thousands, so the
    // check generateFiles runs on both files is tested on its own.
    assert.doesNotThrow(() => checkGeneratedSize("é".repeat(MAX_CONFIG_BYTES / 2), MAX_CONFIG_BYTES, "x", "y"));
    assert.throws(
      () =>
        checkGeneratedSize(
          "é".repeat(MAX_CONFIG_BYTES / 2) + "a",
          MAX_CONFIG_BYTES,
          "the config derived from discovery",
          "write it by hand"
        ),
      (error) => {
        assert.equal(
          error.message,
          "the config derived from discovery would be 1048577 bytes, more than the 1048576 ci-kit reads from a checkout: write it by hand"
        );
        assert.equal(error.exit, 3);
        return true;
      }
    );
  });

  it("generate refuses a config larger than the plan reads", () => {
    const root = checkout();
    mkdirSync(join(root, ".github"));
    const text = '{"version":1,"workflow":".github/workflows/ci.yml","jobs":{"a":{"paths":["**"]}}}';
    writeFileSync(join(root, ".github/ci-kit.json"), text + " ".repeat(MAX_CONFIG_BYTES - text.length));
    assert.equal(readConfigFile(root, ".github/ci-kit.json").length, MAX_CONFIG_BYTES);
    writeFileSync(join(root, ".github/ci-kit.json"), text + " ".repeat(MAX_CONFIG_BYTES + 1 - text.length));
    assert.throws(
      () => readConfigFile(root, ".github/ci-kit.json"),
      (error) => {
        assert.match(error.message, /\.github\/ci-kit\.json is larger than 1048576 bytes/);
        assert.equal(error.exit, 4);
        return true;
      }
    );
  });

  it("refuses a FIFO without waiting on it", { skip: process.platform === "win32" && "no FIFOs on Windows" }, () => {
    const root = checkout();
    execFileSync("mkfifo", [join(root, "package.json")]);
    assert.throws(() => readCheckoutFile(root, "package.json"), /isn't a regular file/);
    assert.throws(() => checkoutReader(root).read("package.json"), /isn't a regular file/);
  });

  // The confirmed availability defect (#103): `package.json → /dev/zero` made the workspace graph
  // read until the runner killed the process. A config linked the same way is refused too. Each
  // read must return at once with an error, having read nothing.
  it(
    "refuses a manifest or config linked to /dev/zero without reading it",
    { skip: process.platform === "win32" && "no /dev/zero on Windows" },
    () => {
      const root = checkout();
      mkdirSync(join(root, "apps/a"), { recursive: true });
      mkdirSync(join(root, ".github"));
      symlinkSync("/dev/zero", join(root, "apps/a/package.json"), "file");
      symlinkSync("/dev/zero", join(root, ".github/ci-kit.json"), "file");
      const started = performance.now();
      assert.throws(
        () => readWorkspaces(root, ["apps/*"]),
        /apps\/a\/package\.json is or passes through a symbolic link/
      );
      assert.throws(() => checkoutReader(root).read("apps/a/package.json"), /symbolic link/);
      assert.throws(() => readConfigText(root), /symbolic link/);
      assert.throws(() => loadConfig(root), /symbolic link/);
      assert.ok(performance.now() - started < 5000, "each refusal returns without reading the device");
    }
  );

  it("a pull request's linked manifest fails the plan without reading the file", () => {
    const away = outside();
    const { root, base, head } = pullRequestCheckout({ "apps/api/src/index.js": "changed\n" });
    rmSync(join(root, "apps/api/package.json"));
    symlinkSync(join(away, "package.json"), join(root, "apps/api/package.json"), "file");
    const result = run("plan", root, { payload: pr(base, head), env: { GITHUB_EVENT_NAME: "pull_request" } });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /apps\/api\/package\.json is or passes through a symbolic link/);
    assert.doesNotMatch(result.stdout + result.summary + JSON.stringify(result.outputs), new RegExp(SECRET));
  });

  it("the plan warns when a pull request's config can't be read from a checkout under config-source base", () => {
    const away = outside();
    const { root, base, head } = pullRequestCheckout({ "apps/api/src/index.js": "changed\n" });
    rmSync(join(root, ".github/ci-kit.json"));
    symlinkSync(join(away, "ci-kit.json"), join(root, ".github/ci-kit.json"), "file");
    const result = run("plan", root, {
      payload: pr(base, head),
      env: { GITHUB_EVENT_NAME: "pull_request" },
      args: ["--config-source", "base"],
    });
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, /::warning::The checkout's \.github\/ci-kit\.json can't be read \(.*symbolic link\)\./);
    assert.doesNotMatch(result.stdout + result.summary + JSON.stringify(result.outputs), new RegExp(SECRET));
  });
});
