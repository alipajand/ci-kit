// The first-adoption steps in docs/INSTALL.md decide whether a release tag's signature is
// trusted before any ci-kit code runs. The doctest only syntax-checks that block (it needs the
// network), so this test runs the block's own `grep` gates, offline, against GnuPG status lines
// written by hand: a good signature from the maintainer's key passes, and a revoked, expired or
// foreign one stops the chain.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const INSTALL = readFileSync(join(ROOT, "docs/INSTALL.md"), "utf8");
const STATUS = "ci-kit-tag.status";

/** The lines of the fenced block that runs `git verify-tag --raw`. */
function adoptionBlock() {
  const blocks = INSTALL.split(/^```[^\n]*\n/m).filter((_, i) => i % 2 === 1);
  const found = blocks.filter((block) => block.includes("verify-tag --raw"));
  assert.equal(found.length, 1, "docs/INSTALL.md has one first-adoption block");
  return found[0]
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

const LINES = adoptionBlock();
const FPR = /^FPR=([0-9A-F]{40})\b/.exec(LINES[0])?.[1];
const GATES = LINES.filter((line) => line.startsWith("grep -q ") && line.includes(STATUS)).map((line) =>
  line.replace(/\s*&&$/, "")
);

/** Runs the documented gates against `status`; true when the chain would go on. */
function passes(status, fpr = FPR) {
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-adoption-"));
  try {
    writeFileSync(join(dir, STATUS), status);
    const run = spawnSync("bash", ["-c", GATES.join(" &&\n  ")], {
      cwd: dir,
      env: { PATH: process.env.PATH, FPR: fpr },
      encoding: "utf8",
    });
    assert.equal(run.error, undefined);
    return run.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const OTHER = "0123456789ABCDEF0123456789ABCDEF01234567";
const SUBKEY = "FEDCBA9876543210FEDCBA9876543210FEDCBA98";
const validsig = (signing, primary) => `[GNUPG:] VALIDSIG ${signing} 2026-11-30 1796038298 0 4 0 1 8 00 ${primary}\n`;
const sig = (kind) => `[GNUPG:] ${kind} C64162BF1DC9041E Maintainer\n`;

describe("docs/INSTALL.md first adoption", { skip: process.platform === "win32" }, () => {
  it("names the maintainer's fingerprint and gates on GOODSIG and VALIDSIG", () => {
    assert.equal(FPR, "63DFB662BD99D9B0D42497BFC64162BF1DC9041E");
    assert.equal(GATES.length, 2);
    assert.ok(GATES.some((gate) => gate.includes("GOODSIG")));
    assert.ok(GATES.some((gate) => gate.includes("VALIDSIG") && gate.includes("$FPR")));
  });

  it("keeps verify-tag's exit status: no pipe, and the gates run before anything else", () => {
    const verify = LINES.findIndex((line) => line.includes("verify-tag --raw"));
    assert.match(LINES[verify], new RegExp(`2> ${STATUS.replace(".", "\\.")} &&$`));
    assert.doesNotMatch(LINES[verify], /\|/);
    const lastGate = Math.max(...GATES.map((gate) => LINES.findIndex((line) => line.startsWith(gate))));
    assert.ok(lastGate > verify);
    for (const after of ["ci-kit-signers", "rev-parse"]) {
      assert.ok(LINES.findIndex((line) => line.includes(after)) > lastGate, `${after} runs after the gates`);
    }
    assert.ok(
      LINES.slice(1, -1).every((line) => line.endsWith("&&")),
      "every step is chained with &&"
    );
  });

  it("passes a good signature from the maintainer's key", () => {
    assert.equal(passes(sig("GOODSIG") + validsig(FPR, FPR)), true);
  });

  it("passes a good signature from a subkey of the maintainer's key", () => {
    assert.equal(passes(sig("GOODSIG") + validsig(SUBKEY, FPR)), true);
  });

  it("rejects a revoked or expired key even when GnuPG reports VALIDSIG", () => {
    for (const kind of ["REVKEYSIG", "EXPKEYSIG", "EXPSIG"]) {
      assert.equal(passes(sig(kind) + validsig(FPR, FPR)), false, kind);
    }
  });

  it("rejects a bad signature", () => {
    assert.equal(passes(sig("BADSIG")), false);
    assert.equal(passes(sig("BADSIG") + validsig(FPR, FPR)), false, "even next to a VALIDSIG line");
  });

  it("rejects a good signature from another key", () => {
    assert.equal(passes(sig("GOODSIG") + validsig(OTHER, OTHER)), false);
    assert.equal(passes(sig("GOODSIG") + validsig(FPR, OTHER)), false, "the primary key must match");
  });
});
