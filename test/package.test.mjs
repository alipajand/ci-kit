import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { execNpm } from "../src/pack.mjs";

const ROOT = join(import.meta.dirname, "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const ACTIONS = ["plan", "result", "merge-conflict", "lint", "verify", "policy"];

/** The file list `npm pack --dry-run` would put in the tarball, sorted. */
function packedFiles() {
  const out = execNpm(["pack", "--dry-run", "--json", "--ignore-scripts"], {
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

describe("the repository's ignore rules", () => {
  // A worktree that links node_modules to another checkout's has a symbolic link there, not a
  // directory. "node_modules/" matches only a directory, so such a link was once committed. Each
  // case is its own temporary repository with this .gitignore, so the checkout's own node_modules
  // (a directory or a link) never changes what git is asked.
  // Git runs without the caller's GIT_* variables, which could point it at another repository.
  const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const ignoredBy = (kind) => {
    const root = mkdtempSync(join(tmpdir(), `ci-kit-ignore-${kind}-`));
    const target = mkdtempSync(join(tmpdir(), "ci-kit-ignore-target-"));
    try {
      execFileSync("git", ["init", "-q", root], { env: GIT_ENV });
      copyFileSync(join(ROOT, ".gitignore"), join(root, ".gitignore"));
      const nested = join(root, "test", "fixtures", "x");
      mkdirSync(nested, { recursive: true });
      if (kind === "directory") {
        mkdirSync(join(root, "node_modules"));
        mkdirSync(join(nested, "node_modules"));
      } else {
        symlinkSync(target, join(root, "node_modules"));
        symlinkSync(target, join(nested, "node_modules"));
      }
      const paths = [
        "node_modules",
        "test/fixtures/x/node_modules",
        ...(kind === "directory" ? ["node_modules/"] : []),
      ];
      return paths.map((path) => [
        path,
        execFileSync("git", ["-c", "core.excludesFile=", "check-ignore", "--verbose", "--", path], {
          cwd: root,
          env: GIT_ENV,
          encoding: "utf8",
        }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  };

  it("ignore node_modules as a directory, at the root and below", () => {
    for (const [path, out] of ignoredBy("directory")) assert.match(out, /^\.gitignore:\d+:node_modules\t/, path);
  });

  it("ignore node_modules as a symbolic link, at the root and below", () => {
    for (const [path, out] of ignoredBy("link")) assert.match(out, /^\.gitignore:\d+:node_modules\t/, path);
  });
});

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

  it("is @alipajand/ci-kit, public, with provenance, and installs the ci-kit command", () => {
    assert.equal(PKG.name, "@alipajand/ci-kit");
    assert.equal(PKG.license, "MIT");
    // npm trusted publishing and provenance need repository.url to match the repository exactly.
    assert.equal(PKG.repository.url, "git+https://github.com/alipajand/ci-kit.git");
    assert.equal(PKG.bugs.url, "https://github.com/alipajand/ci-kit/issues");
    assert.equal(PKG.homepage, "https://github.com/alipajand/ci-kit#readme");
    assert.deepEqual(PKG.bin, { "ci-kit": "bin/ci-kit.mjs" });
    // A scoped package is private by default; access public makes the first publish public.
    assert.deepEqual(PKG.publishConfig, {
      access: "public",
      provenance: true,
      registry: "https://registry.npmjs.org/",
    });
    assert.equal(PKG.private, undefined);
    assert.deepEqual(PKG.dependencies ?? {}, {});
  });

  it("publishes from the release workflow with OIDC, only once the owner turns it on, with no npm token", () => {
    const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const npmJob = release.slice(release.indexOf("\n  npm:\n"));
    assert.ok(npmJob.length > 1, "release.yml has no npm job");
    assert.match(npmJob, /^ {4}needs: release$/m);
    assert.match(npmJob, /^ {4}if: vars\.NPM_PUBLISH == 'true'/m);
    assert.match(npmJob, /^ {4}environment: npm\b/m);
    assert.match(npmJob, /^ {6}id-token: write\b/m);
    assert.match(npmJob, /gh attestation verify "\$tarball"/);
    assert.match(npmJob, /npm publish "\$TARBALL" --ignore-scripts --access public --provenance/);
    for (const workflow of ["release.yml", "ci.yml"]) {
      const text = readFileSync(join(ROOT, ".github/workflows", workflow), "utf8");
      assert.doesNotMatch(text, /NPM_TOKEN|NODE_AUTH_TOKEN|_authToken|registry-url/, `${workflow} names an npm token`);
    }
  });

  it("downloads every file SHA256SUMS lists before the npm job checks it with --strict", () => {
    const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const npmJob = release.slice(release.indexOf("\n  npm:\n"));
    const sums = release.match(/^ +sha256sum (.+) > SHA256SUMS$/m);
    assert.ok(sums, "the release job writes SHA256SUMS");
    // Each file the release job sums, by the pattern the npm job must download it with.
    const patterns = { '"$TARBALL"': "'*.tgz'", '"$SBOM"': "'*.cdx.json'" };
    for (const file of sums[1].split(/\s+/)) {
      assert.ok(patterns[file], `SHA256SUMS lists ${file}, which this test doesn't know`);
      assert.ok(npmJob.includes(`--pattern ${patterns[file]}`), `the npm job doesn't download ${file}`);
    }
    assert.match(npmJob, /sha256sum --check --strict SHA256SUMS/);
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
