import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { after, before, describe, it } from "node:test";
import { main, npmPack, parseArgs, parseSums } from "../scripts/pack-check.mjs";
import { execNpm, npmCommand } from "../src/pack.mjs";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "pack-check.mjs");
const A = "a".repeat(64);
const B = "b".repeat(64);

function capture() {
  const out = { text: "", write: (chunk) => (out.text += chunk) };
  return out;
}

function run(argv, pack) {
  const stdout = capture();
  const stderr = capture();
  const code = main(argv, { pack, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/** A fake pack that returns the given digests in turn and writes a tarball for `--out`. */
function fakePack(...digests) {
  let call = 0;
  return (_dir, dest) => {
    const path = join(dest, "pkg-1.0.0.tgz");
    writeFileSync(path, `tarball ${call}`);
    return { filename: "pkg-1.0.0.tgz", path, sha256: digests[call++] };
  };
}

describe("npm command", () => {
  it("runs npm from PATH off Windows", () => {
    assert.deepEqual(npmCommand(["pack"], { platform: "linux", exists: () => false }), {
      file: "npm",
      args: ["pack"],
    });
  });

  it("runs the npm-cli.js beside the first npm.cmd on PATH with this Node on Windows", () => {
    // Regression: execFile("npm") can't start npm.cmd, so pack:check and release check failed.
    const files = new Set([
      win32.join("C:\\b", "node_modules", "npm", "bin", "npm-cli.js"),
      win32.join("C:\\c", "npm.cmd"),
      win32.join("C:\\c", "node_modules", "npm", "bin", "npm-cli.js"),
      win32.join("C:\\d", "npm.cmd"),
      win32.join("C:\\d", "node_modules", "npm", "bin", "npm-cli.js"),
    ]);
    const env = { Path: "C:\\a;;C:\\b;C:\\c;C:\\d" };
    assert.deepEqual(npmCommand(["pack", "--json"], { platform: "win32", env, exists: (path) => files.has(path) }), {
      file: process.execPath,
      args: ["C:\\c\\node_modules\\npm\\bin\\npm-cli.js", "pack", "--json"],
    });
    assert.throws(() => npmCommand([], { platform: "win32", env: {}, exists: () => true }), /can't find npm/);
  });

  it("starts the real npm on this platform", () => {
    assert.match(execNpm(["--version"], { encoding: "utf8" }).trim(), /^\d+\.\d+\.\d+/);
  });
});

describe("pack-check arguments", () => {
  it("accepts the known options", () => {
    assert.deepEqual(parseArgs(["--dir", "x", "--out", "y", "--expect", A]), {
      options: { dir: "x", out: "y", expect: A },
    });
    assert.deepEqual(parseArgs([]), { options: {} });
  });

  it("refuses unknown, repeated, valueless and conflicting options", () => {
    assert.match(parseArgs(["--publish", "x"]).error, /unknown argument/);
    assert.match(parseArgs(["--dir"]).error, /needs a value/);
    assert.match(parseArgs(["--dir", "--out"]).error, /needs a value/);
    assert.match(parseArgs(["--dir", "a", "--dir", "b"]).error, /given twice/);
    assert.match(parseArgs(["--expect", A, "--sums", "SHA256SUMS"]).error, /exclude each other/);
  });

  it("refuses an --expect that isn't a SHA-256 digest, without echoing it", () => {
    for (const value of ["abc", A.toUpperCase(), `${A}0`, `sha256:${A}`]) {
      const { code, stderr } = run(["--expect", value], fakePack(A, A));
      assert.equal(code, 2);
      assert.ok(!stderr.includes(value), stderr);
    }
  });
});

describe("parseSums", () => {
  const text = `${A}  other-1.0.0.tgz\n${B} *pkg-1.0.0.tgz\r\nnot a sums line\n`;

  it("finds the digest for the tarball in either sha256sum form", () => {
    assert.equal(parseSums(text, "pkg-1.0.0.tgz"), B);
    assert.equal(parseSums(text, "other-1.0.0.tgz"), A);
  });

  it("returns undefined for a tarball the file doesn't list", () => {
    assert.equal(parseSums(text, "missing-1.0.0.tgz"), undefined);
    assert.equal(parseSums(`${A.slice(1)}  pkg-1.0.0.tgz\n`, "pkg-1.0.0.tgz"), undefined);
  });
});

describe("pack-check", () => {
  let dir;
  before(() => (dir = mkdtempSync(join(tmpdir(), "pack-check-test-"))));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("passes and prints a SHA256SUMS line when two packs match", () => {
    const { code, stdout } = run([], fakePack(A, A));
    assert.equal(code, 0);
    assert.equal(stdout, `${A}  pkg-1.0.0.tgz\n`);
  });

  it("fails when two packs differ", () => {
    const { code, stdout, stderr } = run([], fakePack(A, B));
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /isn't reproducible/);
  });

  it("fails when the digest doesn't match --expect", () => {
    assert.equal(run(["--expect", A], fakePack(A, A)).code, 0);
    const { code, stderr } = run(["--expect", B], fakePack(A, A));
    assert.equal(code, 1);
    assert.match(stderr, /not the expected/);
  });

  it("compares with the line a SHA256SUMS file lists for the tarball", () => {
    const sums = join(dir, "SHA256SUMS");
    writeFileSync(sums, `${A}  pkg-1.0.0.tgz\n`);
    assert.equal(run(["--sums", sums], fakePack(A, A)).code, 0);
    assert.equal(run(["--sums", sums], fakePack(B, B)).code, 1);
    writeFileSync(sums, `${A}  other-1.0.0.tgz\n`);
    const { code, stderr } = run(["--sums", sums], fakePack(A, A));
    assert.equal(code, 1);
    assert.match(stderr, /lists no SHA-256/);
  });

  it("fails closed when packing or reading the sums file throws", () => {
    const broken = () => {
      throw new Error("npm not found");
    };
    assert.equal(run([], broken).code, 1);
    assert.equal(run(["--sums", join(dir, "missing")], fakePack(A, A)).code, 1);
  });

  it("copies the checked tarball to --out", () => {
    const out = join(dir, "out");
    mkdirSync(out);
    assert.equal(run(["--out", out], fakePack(A, A)).code, 0);
    assert.equal(readFileSync(join(out, "pkg-1.0.0.tgz"), "utf8"), "tarball 0");
  });
});

describe("pack-check with npm", () => {
  let pkg;
  before(() => {
    pkg = mkdtempSync(join(tmpdir(), "pack-check-pkg-"));
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "fixture", version: "1.0.0", files: ["index.js"] })
    );
    writeFileSync(join(pkg, "index.js"), "export default 1;\n");
  });
  after(() => rmSync(pkg, { recursive: true, force: true }));

  it("packs a package reproducibly", () => {
    const dest = mkdtempSync(join(tmpdir(), "pack-check-dest-"));
    try {
      const packed = npmPack(pkg, dest);
      assert.equal(packed.filename, "fixture-1.0.0.tgz");
      assert.match(packed.sha256, /^[0-9a-f]{64}$/);
      assert.ok(existsSync(packed.path));
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });

  it("runs as a script and checks the published digest", () => {
    const first = spawnSync(process.execPath, [SCRIPT, "--dir", pkg], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const [digest, filename] = first.stdout.trim().split(/ +/);
    assert.equal(filename, "fixture-1.0.0.tgz");
    const again = spawnSync(process.execPath, [SCRIPT, "--dir", pkg, "--expect", digest], { encoding: "utf8" });
    assert.equal(again.status, 0, again.stderr);
    const wrong = spawnSync(process.execPath, [SCRIPT, "--dir", pkg, "--expect", A], { encoding: "utf8" });
    assert.equal(wrong.status, 1);
  });

  it("refuses a directory that packs more than one tarball", () => {
    const dest = mkdtempSync(join(tmpdir(), "pack-check-dest-"));
    try {
      writeFileSync(join(dest, "stale-0.0.0.tgz"), "");
      assert.throws(() => npmPack(pkg, dest), /2 tarballs/);
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });
});
