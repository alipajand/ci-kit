import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const ACTIONS = ["plan", "result", "merge-conflict", "lint"];

/** The file list `npm pack --dry-run` would put in the tarball, sorted. */
function packedFiles() {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, npm_config_loglevel: "silent", npm_config_update_notifier: "false" },
  });
  const report = JSON.parse(out);
  // npm 10 and 11 print an array of packages; npm 12 prints an object keyed by package name.
  const entry = Array.isArray(report) ? report[0] : Object.values(report)[0];
  return entry.files.map((file) => file.path).sort();
}

/** The tracked files under package.json's `files`, plus what npm always packs. */
function expectedFiles() {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...PKG.files], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  return [...tracked, "LICENSE", "README.md", "package.json"].sort();
}

describe("npm package", () => {
  it("packs exactly the tracked files under `files`, plus LICENSE, README.md and package.json", () => {
    assert.deepEqual(packedFiles(), expectedFiles());
  });

  it("packs the CLI and every action, and no tests, workflows, docs or local files", () => {
    const files = packedFiles();
    for (const required of ["bin/ci-kit.mjs", ...ACTIONS.flatMap((a) => [`${a}/action.yml`, `${a}/index.mjs`])]) {
      assert.ok(files.includes(required), `${required} is missing from the tarball`);
    }
    const forbidden = /^(test|docs|coverage|node_modules|\.github|\.claude)\/|(^|\/)\.env(\.|$)|\.log$/;
    assert.deepEqual(
      files.filter((file) => forbidden.test(file)),
      []
    );
  });

  it("has the fields a publish needs and stays private until the owner enables publishing", () => {
    assert.equal(PKG.license, "MIT");
    assert.equal(PKG.repository.url, "git+https://github.com/alipajand/ci-kit.git");
    assert.equal(PKG.bugs.url, "https://github.com/alipajand/ci-kit/issues");
    assert.equal(PKG.homepage, "https://github.com/alipajand/ci-kit#readme");
    assert.deepEqual(PKG.bin, { "ci-kit": "bin/ci-kit.mjs" });
    assert.deepEqual(PKG.publishConfig, {
      access: "public",
      provenance: true,
      registry: "https://registry.npmjs.org/",
    });
    // The safety latch: npm refuses to publish a private package. docs/DISTRIBUTION.md says when
    // and how the owner removes it.
    assert.equal(PKG.private, true);
    assert.deepEqual(PKG.dependencies ?? {}, {});
  });

  it("exports no module entry point, so deep src/ imports stay unsupported", () => {
    assert.deepEqual(PKG.exports, { "./package.json": "./package.json" });
    // Resolve the package by its own name, the way a consumer's import would.
    const require = createRequire(join(ROOT, "package.json"));
    assert.equal(require.resolve(`${PKG.name}/package.json`), join(ROOT, "package.json"));
    for (const specifier of [PKG.name, `${PKG.name}/src/plan.mjs`, `${PKG.name}/bin/ci-kit.mjs`]) {
      assert.throws(() => require.resolve(specifier), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }, specifier);
    }
  });
});
