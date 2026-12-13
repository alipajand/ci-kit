/**
 * The component reader against a checkout changed while it reads (#106, P6 and P7). Each race is
 * simulated by wrapping a `node:fs` function and syncing the built-in module's ESM exports, so the
 * reader's own imports see the wrapper; node --test runs this file in its own process.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  O_NOFOLLOW_ANY,
  checkoutReader,
  noFollowAnyFlag,
  readCheckoutFile,
  resolvesToItself,
} from "../src/adapters/reader.mjs";

const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  // The native real path, as the readers resolve the root (#106 P2): a Windows 8.3 short name in
  // the temp directory would otherwise differ from the paths the races below compare.
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "ci-kit-races-")));
  made.push(dir);
  return dir;
};

/** Runs `body` with `fs[name]` replaced by `wrap(real)`, as the reader's imports see it. */
function withWrapped(name, wrap, body) {
  const real = fs[name];
  fs[name] = wrap(real);
  syncBuiltinESMExports();
  try {
    return body();
  } finally {
    fs[name] = real;
    syncBuiltinESMExports();
  }
}

describe("the component reader's open flag (#106, P7)", () => {
  it("adds O_NOFOLLOW_ANY on macOS 11 and later only", () => {
    assert.equal(noFollowAnyFlag("darwin", "20.0.0"), O_NOFOLLOW_ANY);
    assert.equal(noFollowAnyFlag("darwin", "27.2.0"), O_NOFOLLOW_ANY);
    assert.equal(noFollowAnyFlag("darwin", "19.6.0"), 0);
    assert.equal(noFollowAnyFlag("darwin", "unknown"), 0);
    assert.equal(noFollowAnyFlag("linux", "6.8.0"), 0);
    assert.equal(noFollowAnyFlag("win32", "10.0.26100"), 0);
  });

  it(
    "refuses a read whose parent directory became a link between the check and the open",
    { skip: noFollowAnyFlag() === 0 && "O_NOFOLLOW_ANY is macOS 11+ only" },
    () => {
      const root = temp();
      const outside = temp();
      fs.mkdirSync(join(root, "a"));
      fs.writeFileSync(join(root, "a/f.json"), "inside");
      fs.mkdirSync(join(outside, "a"));
      fs.writeFileSync(join(outside, "a/f.json"), "outside");
      const target = join(root, "a/f.json");
      let swapped = false;
      const read = () =>
        withWrapped(
          "lstatSync",
          (real) =>
            (path, ...rest) => {
              // The reader has checked the real path; swap the parent for a link before its lstat.
              if (path === target && !swapped) {
                swapped = true;
                fs.renameSync(join(root, "a"), join(root, "a.orig"));
                fs.symlinkSync(join(outside, "a"), join(root, "a"));
              }
              return real(path, ...rest);
            },
          () => readCheckoutFile(root, "a/f.json")
        );
      assert.throws(read, /a\/f\.json is or passes through a symbolic link/);
      assert.ok(swapped, "the race ran");
    }
  );
});

describe("the component reader's listings (#106, P6)", () => {
  it("refuses a directory swapped for another while it is listed", () => {
    const root = temp();
    fs.mkdirSync(join(root, "d"));
    fs.writeFileSync(join(root, "d/x.json"), "{}");
    const listed = join(root, "d");
    const list = (swap) =>
      withWrapped(
        "readdirSync",
        (real) =>
          (path, ...rest) => {
            if (path === listed) swap();
            return real(path, ...rest);
          },
        () => checkoutReader(root).listFiles("d")
      );
    assert.throws(
      () =>
        list(() => {
          fs.renameSync(listed, join(root, "d.orig"));
          fs.mkdirSync(listed);
        }),
      /d was replaced while ci-kit listed it/
    );
    const outside = temp();
    assert.throws(
      () =>
        list(() => {
          fs.rmSync(listed, { recursive: true });
          fs.symlinkSync(outside, listed);
        }),
      /d was replaced while ci-kit listed it/
    );
  });

  it("refuses a directory that became a link after its real path was checked (#135 review)", () => {
    const root = temp();
    const outside = temp();
    fs.mkdirSync(join(root, "d"));
    fs.writeFileSync(join(outside, "x.json"), "{}");
    const listed = join(root, "d");
    let swapped = false;
    const list = () =>
      withWrapped(
        "lstatSync",
        (real) =>
          (path, ...rest) => {
            // The reader has checked the real path; swap the directory for a link before its lstat.
            if (path === listed && !swapped) {
              swapped = true;
              fs.rmSync(listed, { recursive: true });
              fs.symlinkSync(outside, listed);
            }
            return real(path, ...rest);
          },
        () => checkoutReader(root).listFiles("d")
      );
    assert.throws(list, /d was replaced while ci-kit listed it/);
    assert.ok(swapped, "the race ran");
  });

  it("lists a directory nothing changes, the root included", () => {
    const root = temp();
    fs.mkdirSync(join(root, "d"));
    fs.writeFileSync(join(root, "d/x.json"), "{}");
    fs.writeFileSync(join(root, "top.json"), "{}");
    const reader = checkoutReader(root);
    assert.deepEqual(reader.listFiles("d"), ["x.json"]);
    assert.deepEqual(reader.listFiles(""), ["top.json"]);
    assert.deepEqual(reader.listDirs(""), ["d"]);
  });
});

describe("a link lstat doesn't report, as for a junction to a volume GUID path (#140 review)", () => {
  /** Runs `body` with `lstatSync` reporting the link at `link` as not a link, as Windows does for such a junction. */
  const hidden = (link, body) =>
    withWrapped(
      "lstatSync",
      (real) =>
        (path, ...rest) => {
          const stat = real(path, ...rest);
          if (path === link) stat.isSymbolicLink = () => false;
          return stat;
        },
      body
    );

  it("a case-only real path through it isn't the path itself", () => {
    const root = temp();
    fs.mkdirSync(join(root, "apps/a"), { recursive: true });
    fs.symlinkSync(join(root, "apps"), join(root, "linked"));
    const link = join(root, "linked");
    const answer = hidden(link, () => resolvesToItself(root, join(link, "a"), join(root, "LINKED", "a"), "darwin"));
    assert.equal(answer, false);
  });

  it("a dangling one is refused, not read as absent", () => {
    const root = temp();
    fs.mkdirSync(join(root, "apps"));
    const link = join(root, "apps/gone");
    fs.symlinkSync(join(root, "nowhere"), link);
    assert.throws(
      () => hidden(link, () => checkoutReader(root).read("apps/gone/package.json")),
      /apps\/gone\/package\.json is or passes through a symbolic link/
    );
  });
});
