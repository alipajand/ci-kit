/**
 * The checkout reader's and discovery's real-path checks (#106, P2). Both resolve paths as the
 * operating system does (`realpathSync.native`), so a Windows junction to a `\\?\Volume{…}` path,
 * which Node.js's `lstat` doesn't report as a link, is refused like one. The real path is
 * canonical (the case stored on disk, an 8.3 short name expanded), so a legitimate path given in
 * another case, or a root given by its short name, must still read. The Windows cases run on the
 * "CLI tests (windows-2025)" leg of CI, which runs `npm test`, and skip elsewhere.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { after, describe, it } from "node:test";
import { checkoutReader, realPath, resolvesToItself, samePath } from "../src/adapters/reader.mjs";
import { createReader, listRepository } from "../src/discover.mjs";

const WINDOWS = process.platform === "win32";
const SECRET = "outside-the-checkout-9d2b";
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A new directory under the temporary directory, by its real (long, canonical) path. */
const temp = (prefix = "ci-kit-paths-") => {
  const dir = realPath(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

/** A checkout with one workspace manifest, apps/a/package.json. */
function checkout(prefix) {
  const root = temp(prefix);
  mkdirSync(join(root, "apps/a"), { recursive: true });
  writeFileSync(join(root, "apps/a/package.json"), '{"name":"a"}');
  return root;
}

/** Whether the file system under the temporary directory ignores case. */
function ignoresCase() {
  const dir = temp();
  writeFileSync(join(dir, "probe"), "");
  return existsSync(join(dir, "PROBE"));
}

describe("samePath, the real-path comparison the readers and the writer share", () => {
  it("ignores case on Windows and macOS only", () => {
    assert.equal(samePath("C:\\Users\\Runner\\a", "c:\\users\\runner\\A", "win32"), true);
    assert.equal(samePath("/Users/me/Repo/apps", "/users/me/repo/APPS", "darwin"), true);
    assert.equal(samePath("/home/me/Repo", "/home/me/repo", "linux"), false);
    assert.equal(samePath("/home/me/repo", "/home/me/repo", "linux"), true);
    for (const platform of ["win32", "darwin", "linux"]) {
      assert.equal(samePath("/a/b", "/a/c", platform), false, platform);
    }
  });
});

describe("resolvesToItself", () => {
  it("accepts a path that is its real path, and refuses one that resolves elsewhere", () => {
    const top = checkout();
    const full = join(top, "apps", "a");
    assert.equal(resolvesToItself(top, full, full), true);
    assert.equal(resolvesToItself(top, full, join(top, "apps", "b"), "darwin"), false);
  });

  it("accepts a case-only difference where case is ignored, when no part is a link", () => {
    const top = checkout();
    const full = join(top, "apps", "a");
    const other = join(top, "APPS", "A");
    assert.equal(resolvesToItself(top, full, other, "darwin"), true);
    assert.equal(resolvesToItself(top, full, other, "win32"), true);
    assert.equal(resolvesToItself(top, full, other, "linux"), false);
  });

  it("refuses a case-only difference that a link makes, or a part it can't check", () => {
    // On a case-sensitive volume, a link `Apps` to `apps` (or to another directory whose name
    // differs only in case) resolves to a path that differs only in case.
    const top = checkout();
    symlinkSync(join(top, "apps"), join(top, "linked"), "junction");
    assert.equal(resolvesToItself(top, join(top, "linked", "a"), join(top, "LINKED", "a"), "darwin"), false);
    assert.equal(resolvesToItself(top, join(top, "missing"), join(top, "MISSING"), "darwin"), false);
  });

  it("refuses a real path outside the root that differs from it only in case (#140 review)", () => {
    // The root is canonical, so a real path whose root part differs in case is another directory
    // on a case-sensitive volume, even where samePath ignores case.
    const top = checkout();
    const full = join(top, "apps", "a");
    assert.equal(resolvesToItself(top, full, full.toUpperCase(), "darwin"), false);
    assert.equal(resolvesToItself(top, full, full.toUpperCase(), "win32"), false);
  });
});

describe("the readers on a file system that ignores case", () => {
  const skip = !(WINDOWS || process.platform === "darwin") && "case matters on this platform's file systems";

  it("the checkout reader reads a path given in another case than the one stored", { skip }, (t) => {
    if (!ignoresCase()) {
      t.skip("this volume is case-sensitive");
      return;
    }
    const root = checkout();
    const reader = checkoutReader(root);
    assert.equal(reader.read("APPS/A/package.json"), '{"name":"a"}');
    assert.deepEqual(reader.listDirs("Apps"), ["a"]);
    assert.deepEqual(reader.listFiles("apps/A"), ["package.json"]);
  });

  it("the checkout reader and discovery read a root given in another case", { skip }, (t) => {
    if (!ignoresCase()) {
      t.skip("this volume is case-sensitive");
      return;
    }
    const root = checkout("ci-kit-case-root-");
    const other = root.replace(/ci-kit-case-root-/, "CI-KIT-CASE-ROOT-");
    assert.notEqual(other, root);
    assert.equal(checkoutReader(other).read("apps/a/package.json"), '{"name":"a"}');
    const listed = listRepository(other);
    assert.deepEqual(listed.files, ["apps/a/package.json"]);
    assert.deepEqual(createReader(other, listed.files).read("apps/a/package.json"), { text: '{"name":"a"}' });
  });
});

/** `dir` (a real path on a local volume) through its volume GUID path, or null. */
function volumePath(dir) {
  const drive = parse(dir).root; // C:\
  const listed = execFileSync("mountvol", [drive, "/L"], { encoding: "utf8" }).trim();
  return /^\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\$/.test(listed) ? listed + dir.slice(drive.length) : null;
}

/** A junction at `link` to `target`, made by Node.js or else by `mklink /J`; false if neither can. */
function junction(target, link) {
  try {
    symlinkSync(target, link, "junction");
    return true;
  } catch {
    try {
      execFileSync("cmd", ["/d", "/s", "/c", `"mklink /J "${link}" "${target}""`], {
        stdio: "ignore",
        windowsVerbatimArguments: true,
      });
      return true;
    } catch {
      return false;
    }
  }
}

/** The 8.3 short name of `path`, as `cmd` gives it. */
function shortName(path) {
  return execFileSync("cmd", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  }).trim();
}

describe("Windows paths (#106, P2)", { skip: !WINDOWS && "Windows only: junctions and 8.3 short names" }, () => {
  it("refuses a junction to a volume GUID path outside the root", (t) => {
    const away = temp("ci-kit-paths-away-");
    writeFileSync(join(away, "package.json"), JSON.stringify({ name: SECRET }));
    const target = volumePath(away);
    if (target === null) {
      t.skip("mountvol gave no volume GUID path for the temporary directory's drive");
      return;
    }
    const root = checkout();
    if (!junction(target, join(root, "apps", "j"))) {
      t.skip(`couldn't make a junction to ${target}`);
      return;
    }
    assert.ok(lstatSync(join(root, "apps", "j")));
    const reader = checkoutReader(root);
    assert.throws(() => reader.read("apps/j/package.json"), /symbolic link|can't read/);
    assert.throws(() => reader.listDirs("apps/j"), /symbolic link|can't read/);
    assert.throws(() => reader.listFiles("apps/j"), /symbolic link|can't read/);
    assert.equal(reader.read("apps/a/package.json"), '{"name":"a"}');
    // Discovery doesn't list below it, and doesn't read a file through it.
    const listed = listRepository(root);
    assert.deepEqual(listed.files, ["apps/a/package.json"]);
    const read = createReader(root, ["apps/j/package.json"]).read("apps/j/package.json");
    assert.ok(read.skipped, JSON.stringify(read));
  });

  it("reads a legitimate path when the root is given by its 8.3 short name", (t) => {
    const root = checkout("ci-kit-long-directory-name-");
    const short = shortName(root);
    if (short === root || !existsSync(short)) {
      t.skip("no 8.3 short name here (short names are off on this volume)");
      return;
    }
    const reader = checkoutReader(short);
    assert.equal(reader.read("apps/a/package.json"), '{"name":"a"}');
    assert.deepEqual(reader.listDirs("apps"), ["a"]);
    assert.deepEqual(listRepository(short).files, ["apps/a/package.json"]);
  });

  it("reads a legitimate path when the root is given in another case", () => {
    const root = checkout();
    const reader = checkoutReader(root.toUpperCase());
    assert.equal(reader.read("apps/a/package.json"), '{"name":"a"}');
    assert.equal(reader.read("APPS/A/PACKAGE.JSON"), '{"name":"a"}');
  });
});
