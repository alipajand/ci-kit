// The shared CLI writer's time-of-check/time-of-use hardening (#82, applyWrites in src/cli.mjs).
//
// Each test reproduces one interleaving deterministically: applyWrites calls `at(point, detail)`
// at "mkdir", "staged" and "publish", and the test changes the checkout there, as a concurrent
// process could. What no test here can reproduce, because it happens inside a single system call
// or between two calls with no hook between them, is documented instead of tested: a directory
// replaced between its `lstat` and its `open` (the identity check after the open catches it, and
// `openTree` explains why), and a directory replaced between the two lookups inside one `rename`
// or `link` (the check after the publish reports it; on Linux the names are bound, so neither
// lookup goes by path). A test that raced a second process against the writer would pass or fail
// by timing, so there is none.
//
// The tests that replace a directory use a junction on Windows (no privilege needed) and a
// symbolic link elsewhere. Windows may refuse to rename a directory ci-kit holds open; the write
// then goes ahead in the root, and the test checks that instead.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { applyWrites, bindsDirectories, planWrite, writeTarget } from "../src/cli.mjs";

const WINDOWS = process.platform === "win32";
const temp = () => mkdtempSync(join(tmpdir(), "ci-kit-writer-"));
const TEMPORARY = /^\.ci-kit-[0-9a-f]{16}\.tmp$/;

/** The modes the writer runs in here: by path everywhere, and bound where the platform allows. */
const MODES = [{ bound: false }, ...(bindsDirectories() ? [{ bound: true }] : [])];

/**
 * Replaces the directory `path` with a link to `target` (a junction on Windows), keeping the
 * original at `<path>.old`. False when the OS refuses to move a directory ci-kit holds open.
 */
function swap(path, target) {
  if (!moved(path, `${path}.old`)) return false;
  symlinkSync(target, path, "junction");
  return true;
}

/** Renames `from` to `to`. False when Windows refuses to move a directory ci-kit holds open. */
function moved(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (WINDOWS && ["EPERM", "EBUSY", "EACCES"].includes(error.code)) return false;
    throw error;
  }
  return true;
}

/** Records in the test output which branch ran, so a CI log shows what each platform did. */
const report = (t, swapped) =>
  t.diagnostic(swapped ? "the directory was replaced" : "the OS refused to move a directory held open");

/** The entries of `dir`, sorted, without temporary files. */
const listing = (dir) =>
  readdirSync(dir)
    .filter((name) => !TEMPORARY.test(name))
    .sort();

describe("the writer's temporary files (#82)", () => {
  it("names each one at random with a fixed length, and gives it the permissions a new file gets", () => {
    const root = temp();
    const plans = [planWrite(root, "a.txt", "one\n"), planWrite(root, "b/c.txt", "two\n")];
    const seen = [];
    applyWrites(root, plans, {
      at: (point, detail) => {
        if (point !== "staged") return;
        for (const { path, temporary } of detail) {
          const name = temporary.slice(temporary.lastIndexOf(WINDOWS ? "\\" : "/") + 1);
          assert.match(name, TEMPORARY);
          assert.equal(readFileSync(temporary, "utf8"), path === "a.txt" ? "one\n" : "two\n");
          // No mode of ci-kit's own: the file system's creation policy (here the umask) applies.
          if (!WINDOWS) assert.equal(lstatSync(temporary).mode & 0o777, 0o666 & ~process.umask());
          seen.push(name);
        }
      },
    });
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0].slice(-20), seen[1].slice(-20));
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "one\n");
    assert.equal(readFileSync(join(root, "b/c.txt"), "utf8"), "two\n");
    if (!WINDOWS) {
      const mode = 0o666 & ~process.umask();
      assert.equal(lstatSync(join(root, "a.txt")).mode & 0o777, mode, "the mode a new file gets");
    }
    assert.deepEqual(readdirSync(root).sort(), ["a.txt", "b"]);
    assert.deepEqual(readdirSync(join(root, "b")), ["c.txt"]);
  });

  it("stages a target whose name is as long as the file system allows", () => {
    // The temporary name doesn't grow with the target's, so a 250-byte name still stages.
    const root = temp();
    const name = `${"w".repeat(246)}.yml`;
    applyWrites(root, [planWrite(root, name, "on: push\n")]);
    assert.deepEqual(readdirSync(root), [name]);
  });

  it("removes a created file's temporary name when the first removal fails", () => {
    const root = temp();
    let calls = 0;
    const remove = (path, options) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      rmSync(path, options);
    };
    assert.throws(
      () => applyWrites(root, [planWrite(root, "a.txt", "mine\n")], { remove }),
      (error) => {
        assert.equal(error.code, "EBUSY");
        assert.equal(error.published, true);
        assert.deepEqual(
          error.files.map(({ path, written }) => [path, written]),
          [["a.txt", true]]
        );
        return true;
      }
    );
    assert.equal(calls, 2, "tried again while the name still held the file ci-kit created");
    assert.deepEqual(readdirSync(root), ["a.txt"], "no second link to the published file is left");
  });

  for (const { bound } of MODES) {
    const mode = bound ? "bound" : "by path";

    it(`refuses a temporary file replaced before it is published, and leaves the replacement (${mode})`, () => {
      const root = temp();
      writeFileSync(join(root, "a.txt"), "old\n");
      const plans = [planWrite(root, "a.txt", "mine\n", { replace: true })];
      let planted;
      const at = (point, detail) => {
        if (point !== "staged") return;
        planted = detail[0].temporary;
        writeFileSync(`${planted}.theirs`, "theirs\n");
        renameSync(`${planted}.theirs`, planted);
      };
      assert.throws(
        () => applyWrites(root, plans, { at, bound }),
        (error) => {
          assert.equal(error.code, "EUNSAFE");
          assert.match(error.message, /temporary file for a\.txt was changed or replaced/);
          assert.deepEqual(error.files, []);
          return true;
        }
      );
      assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "old\n");
      assert.equal(readFileSync(planted, "utf8"), "theirs\n", "a file ci-kit didn't create isn't removed");
    });

    it(`refuses a temporary file whose content changed, and removes it (${mode})`, () => {
      const root = temp();
      const plans = [planWrite(root, "a.txt", "mine\n"), planWrite(root, "b.txt", "mine\n")];
      const at = (point, detail) => {
        if (point === "staged") writeFileSync(detail[1].temporary, "theirs\n");
      };
      assert.throws(
        () => applyWrites(root, plans, { at, bound }),
        (error) => {
          assert.equal(error.code, "EUNSAFE");
          assert.match(error.message, /temporary file for b\.txt/);
          assert.deepEqual(
            error.files.map((file) => file.path),
            ["a.txt"]
          );
          return true;
        }
      );
      assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "mine\n");
      assert.deepEqual(readdirSync(root), ["a.txt"], "the changed temporary file is removed");
    });

    it(`refuses a temporary file with a second link to it (${mode})`, () => {
      const root = temp();
      const elsewhere = join(temp(), "copy");
      const plans = [planWrite(root, "a.txt", "mine\n")];
      const at = (point, detail) => {
        if (point === "staged") linkSync(detail[0].temporary, elsewhere);
      };
      assert.throws(() => applyWrites(root, plans, { at, bound }), { code: "EUNSAFE" });
      assert.ok(!existsSync(join(root, "a.txt")));
      assert.deepEqual(readdirSync(root), [], "ours is removed; the other link is theirs");
    });
  }
});

describe("staging every file before publishing any (#82)", () => {
  it("writes nothing when a later file can't be staged", () => {
    const root = temp();
    const plans = [planWrite(root, "a.txt", "mine\n"), planWrite(root, "b/c.txt", "mine\n")];
    // The directory b is created, then turned into a file before the writer opens it.
    const at = (point, detail) => {
      if (point !== "mkdir" || detail !== "b") return;
      rmSync(join(root, "b"), { recursive: true });
      writeFileSync(join(root, "b"), "a file\n");
    };
    assert.throws(
      () => applyWrites(root, plans, { at }),
      (error) => {
        assert.equal(error.code, "ENOTDIR");
        assert.deepEqual(error.files, [], "nothing published");
        return true;
      }
    );
    assert.deepEqual(readdirSync(root), ["b"], "a.txt isn't written, and no temporary file is left");
  });

  for (const { bound } of MODES) {
    it(`reports a partial write and recovers on the next run (${bound ? "bound" : "by path"})`, () => {
      const root = temp();
      mkdirSync(join(root, "b"));
      writeFileSync(join(root, "b", "c.txt"), "old\n");
      const plans = () => [planWrite(root, "a.txt", "mine\n"), planWrite(root, "b/c.txt", "mine\n", { replace: true })];
      // The OS refuses the second rename after the first file is published: a sharing violation
      // on Windows, say. The hook throws where that rename would run.
      const at = (point, detail) => {
        if (point === "publish" && detail === "b/c.txt") {
          throw Object.assign(new Error("refused"), { code: "EPERM" });
        }
      };
      assert.throws(
        () => applyWrites(root, plans(), { at, bound }),
        (error) => {
          assert.equal(error.code, "EPERM");
          assert.deepEqual(
            error.files.map(({ path, action, written }) => ({ path, action, written })),
            [{ path: "a.txt", action: "create", written: true }],
            "the file published before the failure is reported"
          );
          return true;
        }
      );
      assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "mine\n");
      assert.equal(readFileSync(join(root, "b", "c.txt"), "utf8"), "old\n", "the failing target is untouched");
      assert.deepEqual(readdirSync(root).sort(), ["a.txt", "b"], "no temporary file is left in the root");
      assert.deepEqual(readdirSync(join(root, "b")), ["c.txt"], "no temporary file is left in b");

      // Running again writes the rest and leaves what was written alone.
      const again = plans();
      assert.deepEqual(
        again.map((plan) => plan.action),
        ["unchanged", "overwrite"]
      );
      const result = applyWrites(root, again, { bound });
      assert.deepEqual(
        result.map(({ path, written }) => ({ path, written })),
        [
          { path: "a.txt", written: false },
          { path: "b/c.txt", written: true },
        ]
      );
      assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "mine\n");
      assert.equal(readFileSync(join(root, "b", "c.txt"), "utf8"), "mine\n");
      assert.deepEqual(readdirSync(join(root, "b")), ["c.txt"]);
    });
  }
});

describe("directories replaced while the writer runs (#82)", () => {
  for (const { bound } of MODES) {
    const mode = bound ? "bound" : "by path";

    it(`refuses a directory below the root replaced after staging, and writes nothing outside (${mode})`, (t) => {
      const root = temp();
      const outside = temp();
      writeFileSync(join(outside, "keep.txt"), "outside\n");
      mkdirSync(join(root, "a"));
      const plans = [planWrite(root, "a/b.txt", "mine\n"), planWrite(root, "c.txt", "mine\n")];
      let swapped = false;
      const at = (point) => {
        if (point === "staged") swapped = swap(join(root, "a"), outside);
      };
      let failure;
      try {
        applyWrites(root, plans, { at, bound });
      } catch (error) {
        failure = error;
      }
      assert.deepEqual(readdirSync(outside), ["keep.txt"], "nothing written outside the root");
      report(t, swapped);
      if (!swapped) {
        assert.equal(failure, undefined);
        assert.equal(readFileSync(join(root, "a/b.txt"), "utf8"), "mine\n");
        return;
      }
      assert.equal(failure?.code, "EUNSAFE");
      assert.match(failure.message, /^a was moved or replaced while ci-kit was writing/);
      assert.deepEqual(failure.files, []);
      assert.ok(!existsSync(join(root, "c.txt")), "nothing published");
      assert.deepEqual(listing(join(root, "a.old")), [], "and nothing in the original directory");
    });

    it(`refuses a directory it created that is replaced before it is opened (${mode})`, () => {
      const root = temp();
      const outside = temp();
      const plans = [planWrite(root, "a/b/c.txt", "mine\n")];
      const at = (point, detail) => {
        if (point !== "mkdir" || detail !== "a/b") return;
        rmSync(join(root, "a/b"), { recursive: true });
        symlinkSync(outside, join(root, "a/b"), "junction");
      };
      assert.throws(() => applyWrites(root, plans, { at, bound }), {
        code: "EUNSAFE",
        message: /^a\/b is a symbolic link; nothing is written through one/,
      });
      assert.deepEqual(readdirSync(outside), []);
    });

    it(`refuses a root moved and replaced after staging (${mode})`, (t) => {
      const parent = temp();
      const root = join(parent, "repo");
      const outside = temp();
      mkdirSync(root);
      const plans = [planWrite(root, "a.txt", "mine\n")];
      let swapped = false;
      const at = (point) => {
        if (point === "staged") swapped = swap(root, outside);
      };
      let failure;
      try {
        applyWrites(root, plans, { at, bound });
      } catch (error) {
        failure = error;
      }
      assert.deepEqual(readdirSync(outside), []);
      report(t, swapped);
      if (!swapped) return assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "mine\n");
      assert.equal(failure?.code, "EUNSAFE");
      assert.match(failure.message, /^the root was moved or replaced/);
      assert.deepEqual(listing(`${root}.old`), []);
    });

    it(`refuses a directory above the root replaced after staging (${mode})`, (t) => {
      const grand = temp();
      const root = join(grand, "p", "repo");
      mkdirSync(root, { recursive: true });
      const plans = [planWrite(root, "a.txt", "mine\n")];
      let swapped = false;
      const at = (point) => {
        if (point !== "staged") return;
        try {
          renameSync(join(grand, "p"), join(grand, "p.old"));
        } catch (error) {
          if (WINDOWS && ["EPERM", "EBUSY", "EACCES"].includes(error.code)) return;
          throw error;
        }
        mkdirSync(root, { recursive: true });
        swapped = true;
      };
      let failure;
      try {
        applyWrites(root, plans, { at, bound });
      } catch (error) {
        failure = error;
      }
      report(t, swapped);
      if (!swapped) return assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "mine\n");
      assert.equal(failure?.code, "EUNSAFE");
      assert.match(failure.message, /^the root or a directory above it was moved or replaced/);
      assert.deepEqual(readdirSync(root), [], "nothing written in the new directory");
      assert.deepEqual(listing(join(grand, "p.old", "repo")), [], "nor in the old one");
    });

    it(`refuses a target replaced by a link after staging, and leaves what it points to (${mode})`, () => {
      const root = temp();
      const outside = join(temp(), "victim.txt");
      writeFileSync(outside, "outside\n");
      writeFileSync(join(root, "a.txt"), "old\n");
      const plans = [planWrite(root, "a.txt", "mine\n", { replace: true })];
      const at = (point) => {
        if (point !== "staged") return;
        rmSync(join(root, "a.txt"));
        try {
          symlinkSync(outside, join(root, "a.txt"), "file");
        } catch (error) {
          // A file symbolic link needs a privilege on Windows; a plain file there tests the same check.
          if (!WINDOWS) throw error;
          writeFileSync(join(root, "a.txt"), "theirs\n");
        }
      };
      assert.throws(
        () => applyWrites(root, plans, { at, bound }),
        (error) => ["EUNSAFE", "ECHANGED"].includes(error.code)
      );
      assert.equal(readFileSync(outside, "utf8"), "outside\n");
      assert.deepEqual(listing(root), ["a.txt"]);
    });

    for (const action of ["overwrite", "create"]) {
      it(`a directory moved outside the repository after the last check, ${action}: ${bound ? "the write follows it, and is reported" : "the publish fails"} (${mode})`, (t) => {
        // The residual no platform closes. Bound (Linux), the rename or link resolves names in
        // the directory held open, which is now outside the repository: the file is written
        // there, and the check after the publish reports it (EUNSAFE, published). By path (macOS,
        // Windows, and Linux unbound), it looks the temporary file up at the old path, doesn't
        // find it, and fails with nothing written.
        const root = temp();
        const elsewhere = join(temp(), "a");
        mkdirSync(join(root, "a"));
        if (action === "overwrite") writeFileSync(join(root, "a/b.txt"), "old\n");
        const plans = [planWrite(root, "a/b.txt", "mine\n", { replace: true })];
        assert.equal(plans[0].action, action);
        let swapped = false;
        const at = (point) => {
          if (point === "publish") swapped = moved(join(root, "a"), elsewhere);
        };
        let failure;
        try {
          applyWrites(root, plans, { at, bound });
        } catch (error) {
          failure = error;
        }
        report(t, swapped);
        if (!swapped) return assert.equal(readFileSync(join(root, "a/b.txt"), "utf8"), "mine\n");
        assert.ok(!existsSync(join(root, "a")));
        const left = readdirSync(elsewhere).filter((name) => TEMPORARY.test(name));
        if (bound) {
          assert.equal(failure?.code, "EUNSAFE");
          assert.match(failure.message, /^a was moved or replaced while ci-kit was writing/);
          assert.equal(failure.published, true);
          assert.deepEqual(
            failure.files.map((file) => [file.path, file.written]),
            [["a/b.txt", true]]
          );
          assert.equal(readFileSync(join(elsewhere, "b.txt"), "utf8"), "mine\n", "written outside the repository");
          // A rename moved the temporary file into place; after a link, its name is removed
          // through the directory held open, so no second link to the file is left.
          assert.deepEqual(left, []);
        } else {
          assert.equal(failure?.code, "ENOENT");
          assert.deepEqual(failure.files, []);
          if (action === "overwrite") assert.equal(readFileSync(join(elsewhere, "b.txt"), "utf8"), "old\n");
          else assert.ok(!existsSync(join(elsewhere, "b.txt")));
          // ci-kit looks for the temporary file where the directory was, so it stays in the
          // directory that moved; its name says what it is.
          assert.equal(left.length, 1);
        }
      });
    }

    it(`a directory replaced after the last check: ${bound ? "the file stays in the directory checked" : "the rename fails"} (${mode})`, (t) => {
      // The residual window: after the last check, right before the rename. Bound (Linux), the
      // rename resolves names in the directory held open, so the file lands there, wherever it
      // is now, and the check after the publish reports the move. By path, the rename looks the
      // temporary file up through the replaced directory too, doesn't find it, and fails.
      const root = temp();
      const outside = temp();
      mkdirSync(join(root, "a"));
      writeFileSync(join(root, "a/b.txt"), "old\n");
      const plans = [planWrite(root, "a/b.txt", "mine\n", { replace: true })];
      let swapped = false;
      const at = (point) => {
        if (point === "publish") swapped = swap(join(root, "a"), outside);
      };
      let failure;
      try {
        applyWrites(root, plans, { at, bound });
      } catch (error) {
        failure = error;
      }
      assert.deepEqual(readdirSync(outside), [], "nothing written outside the root");
      report(t, swapped);
      if (!swapped) return assert.equal(readFileSync(join(root, "a/b.txt"), "utf8"), "mine\n");
      if (bound) {
        assert.equal(failure?.code, "EUNSAFE");
        assert.equal(failure.published, true);
        assert.deepEqual(
          failure.files.map((file) => [file.path, file.written]),
          [["a/b.txt", true]]
        );
        assert.equal(readFileSync(join(root, "a.old/b.txt"), "utf8"), "mine\n");
      } else {
        assert.equal(failure?.code, "ENOENT");
        assert.deepEqual(failure.files, []);
        assert.equal(readFileSync(join(root, "a.old/b.txt"), "utf8"), "old\n");
      }
    });
  }

  it("refuses a junction or symbolic link below the root, on every platform", () => {
    const root = temp();
    const outside = temp();
    symlinkSync(outside, join(root, ".github"), "junction");
    assert.throws(() => writeTarget(root, ".github/ci-kit.json"), { code: "EUNSAFE" });
    assert.throws(() => applyWrites(root, [{ path: ".github/ci-kit.json", action: "create", content: "x\n" }]), {
      code: "EUNSAFE",
      message: /^\.github is a symbolic link/,
    });
    assert.deepEqual(readdirSync(outside), []);
  });

  it(
    "refuses a junction Node.js doesn't report as a link (Windows, a volume path)",
    {
      skip: WINDOWS ? false : "Windows only: elsewhere there are no junctions, and lstat reports every link it follows",
    },
    (t) => {
      // libuv's lstat reports a junction as a link only when it targets a drive path; one that
      // targets \\?\Volume{…}\ is followed like a directory, so only its real path gives it away.
      const outside = temp();
      let volume;
      try {
        volume = execFileSync("mountvol", [outside.slice(0, 3), "/L"], { encoding: "utf8" }).trim();
      } catch {
        return t.skip("mountvol can't name the volume");
      }
      const root = temp();
      symlinkSync(`${volume}${outside.slice(3)}`, join(root, "a"), "junction");
      t.diagnostic(`lstat reports a link: ${lstatSync(join(root, "a")).isSymbolicLink()}`);
      assert.throws(() => applyWrites(root, [{ path: "a/b.txt", action: "create", content: "x\n" }]), {
        code: "EUNSAFE",
        message: /^a (is a symbolic link|leads somewhere else)/,
      });
      assert.deepEqual(readdirSync(outside), []);
    }
  );

  it(
    "names a directory it can write in but not read, and writes nothing",
    { skip: WINDOWS ? "POSIX modes only" : process.getuid?.() === 0 ? "root reads any directory" : false },
    () => {
      // Mode 0300: the owner can search and create, but can't open the directory to hold it.
      const root = temp();
      mkdirSync(join(root, ".github/workflows"), { recursive: true });
      const plans = [planWrite(root, "a.txt", "mine\n"), planWrite(root, ".github/workflows/ci.yml", "on: push\n")];
      chmodSync(join(root, ".github/workflows"), 0o300);
      try {
        assert.throws(() => applyWrites(root, plans), {
          code: "EUNSAFE",
          message:
            /^\.github\/workflows can't be opened for reading \(EACCES\): ci-kit writes only in a directory it holds open/,
        });
      } finally {
        chmodSync(join(root, ".github/workflows"), 0o700);
      }
      assert.deepEqual(readdirSync(root), [".github"], "nothing staged is left, and nothing is published");
      assert.deepEqual(readdirSync(join(root, ".github/workflows")), []);
    }
  );

  it("resolves a root given through a link once, and creates a root that isn't there", () => {
    const real = temp();
    const alias = join(temp(), "alias");
    symlinkSync(real, alias, "junction");
    applyWrites(alias, [planWrite(alias, "a.txt", "mine\n")]);
    assert.equal(readFileSync(join(real, "a.txt"), "utf8"), "mine\n");

    const fresh = join(temp(), "new", "root");
    applyWrites(fresh, [planWrite(fresh, "a.txt", "mine\n")]);
    assert.equal(readFileSync(join(fresh, "a.txt"), "utf8"), "mine\n");
  });

  it("binds names to the directories it holds open on Linux with /proc", () => {
    assert.equal(bindsDirectories(), process.platform === "linux" && existsSync("/proc/self/fd"));
  });
});
