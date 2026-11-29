import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  openpgpIssuer,
  parseSigners,
  signedByExpected,
  signingKeyIsExpected,
  sshFingerprint,
  sshIssuer,
  tagSignature,
} from "../src/signature.mjs";

// The signature of ci-kit's v1.3.1 tag, public in the repository (git cat-file tag v1.3.1).
const V131 = readFileSync(join(import.meta.dirname, "fixtures", "release", "v1.3.1.sig"), "utf8");
const OWNER = "63DFB662BD99D9B0D42497BFC64162BF1DC9041E";
const OTHER = "0123456789ABCDEF0123456789ABCDEF01234567";

/** An armored signature built from a v4 signature packet with the given subpackets. */
function armored(hashed, unhashed = [], { version = 4, header = 0xc2 } = {}) {
  const sub = (type, body) => Buffer.concat([Buffer.from([body.length + 1, type]), body]);
  const area = (list) => Buffer.concat(list.map(([type, body]) => sub(type, body)));
  const h = area(hashed);
  const u = area(unhashed);
  const len = (n) => Buffer.from([n >> 8, n & 0xff]);
  const packet = Buffer.concat([Buffer.from([version, 0, 1, 8]), len(h.length), h, len(u.length), u, Buffer.alloc(4)]);
  const framed =
    header === 0xc2
      ? Buffer.concat([Buffer.from([0xc2, packet.length]), packet])
      : Buffer.concat([Buffer.from([0x88, packet.length]), packet]);
  return `-----BEGIN PGP SIGNATURE-----\nComment: test\n\n${framed.toString("base64")}\n=abcd\n-----END PGP SIGNATURE-----\n`;
}
const fpr = (hex) => [33, Buffer.concat([Buffer.from([4]), Buffer.from(hex, "hex")])];
const keyId = (hex) => [16, Buffer.from(hex, "hex")];

describe("the signers file", () => {
  it("reads OpenPGP fingerprints in groups and SSH fingerprints, with comments", () => {
    const ssh = `SHA256:${"A".repeat(43)}`;
    assert.deepEqual(
      parseSigners(`# who signs\n63df b662 bd99 d9b0 d424  97bf c641 62bf 1dc9 041e # owner\n\n${ssh}\n`),
      [OWNER, ssh]
    );
  });

  it("refuses a typo, a short key ID and an empty list", () => {
    assert.throws(() => parseSigners(`${OWNER.slice(1)}\n`), /line 1/);
    assert.throws(() => parseSigners("C64162BF1DC9041E\n"), /line 1/);
    assert.throws(() => parseSigners("# nothing\n\n"), /no fingerprint/);
  });
});

describe("OpenPGP signatures", () => {
  it("reads the issuer of ci-kit's v1.3.1 tag, signed by the owner", () => {
    assert.deepEqual(openpgpIssuer(V131), { fingerprints: [OWNER], keyIds: [OWNER.slice(-16)] });
    assert.deepEqual(signedByExpected(V131, [OWNER]), { ok: true, detail: `signed by ${OWNER}` });
    assert.match(signedByExpected(V131, [OTHER]).detail, /isn't an expected signer/);
    assert.equal(tagSignature(`object x\n\nmsg\n${V131}`), V131.trim());
    assert.equal(tagSignature("object x\n\nunsigned\n"), undefined);
  });

  it("takes fingerprints only from the hashed area, and falls back to the issuer key ID", () => {
    // An unhashed fingerprint can be added by anyone: it must not count.
    const unhashedOnly = armored([], [fpr(OWNER), keyId(OTHER.slice(-16))]);
    assert.deepEqual(openpgpIssuer(unhashedOnly), { fingerprints: [], keyIds: [OTHER.slice(-16)] });
    assert.equal(signedByExpected(unhashedOnly, [OWNER]).ok, false);
    const byKeyId = armored([], [keyId(OWNER.slice(-16))]);
    assert.deepEqual(signedByExpected(byKeyId, [OWNER]), { ok: true, detail: `signed by key ID ${OWNER.slice(-16)}` });
    assert.deepEqual(signedByExpected(armored([]), [OWNER]), {
      ok: false,
      detail: "the signature names no expected signer",
    });
    assert.deepEqual(openpgpIssuer(armored([fpr(OTHER)], [], { header: 0x88 })).fingerprints, [OTHER]);
  });

  it("refuses what isn't a v4 or v6 signature packet", () => {
    assert.equal(openpgpIssuer("no armor"), undefined);
    assert.equal(openpgpIssuer(armored([fpr(OWNER)], [], { version: 3 })), undefined);
    const notSignature = "-----BEGIN PGP SIGNATURE-----\n\nxgA=\n-----END PGP SIGNATURE-----";
    assert.equal(openpgpIssuer(notSignature), undefined);
    assert.equal(signedByExpected(notSignature, [OWNER]).ok, false);
    assert.equal(signedByExpected(undefined, [OWNER]).detail, "the tag has no signature");
  });
});

describe("SSH signatures", () => {
  let dir;
  let available = false;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-kit-ssh-"));
    const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", join(dir, "key")], {
      encoding: "utf8",
    });
    available = made.status === 0;
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const fingerprintOf = (pub) =>
    /SHA256:[A-Za-z0-9+/]{43}/.exec(spawnSync("ssh-keygen", ["-lf", pub], { encoding: "utf8" }).stdout)[0];

  it("reads the signer of an ssh-keygen -Y sign signature, as ssh-keygen prints it", (t) => {
    if (!available) return t.skip("ssh-keygen isn't installed");
    writeFileSync(join(dir, "msg"), "tag v1.0.0\n");
    const signed = spawnSync("ssh-keygen", ["-Y", "sign", "-n", "git", "-f", join(dir, "key"), join(dir, "msg")], {
      encoding: "utf8",
    });
    assert.equal(signed.status, 0, signed.stderr);
    const signature = readFileSync(join(dir, "msg.sig"), "utf8");
    const expected = fingerprintOf(join(dir, "key.pub"));
    assert.deepEqual(sshIssuer(signature), { fingerprint: expected });
    assert.deepEqual(signedByExpected(signature, [expected]), { ok: true, detail: `signed by ${expected}` });
    assert.match(signedByExpected(signature, [OWNER]).detail, /isn't an expected signer/);

    // Another namespace isn't a git signature: sign a separate file, so the check always runs.
    writeFileSync(join(dir, "other"), "tag v1.0.0\n");
    const otherSigned = spawnSync(
      "ssh-keygen",
      ["-Y", "sign", "-n", "file", "-f", join(dir, "key"), join(dir, "other")],
      {
        encoding: "utf8",
      }
    );
    assert.equal(otherSigned.status, 0, otherSigned.stderr);
    const other = readFileSync(join(dir, "other.sig"), "utf8");
    assert.notEqual(other, signature);
    assert.equal(sshIssuer(other), undefined);
    assert.equal(signedByExpected("-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----", []).ok, false);
  });

  it("checks git's SSH signing key, inline or from its .pub file", (t) => {
    if (!available) return t.skip("ssh-keygen isn't installed");
    const pub = readFileSync(join(dir, "key.pub"), "utf8");
    const expected = fingerprintOf(join(dir, "key.pub"));
    const read = (path) => readFileSync(path, "utf8");
    assert.equal(sshFingerprint(Buffer.from(pub.split(" ")[1], "base64")), expected);
    // A public key file under another name than *.pub, with no .pub beside it, is read as named.
    writeFileSync(join(dir, "release-key"), pub);
    for (const signingKey of [`key::${pub.trim()}`, join(dir, "key"), join(dir, "key.pub"), join(dir, "release-key")]) {
      const verdict = signingKeyIsExpected({ gpgFormat: "ssh", signingKey, signers: [expected], readFile: read });
      assert.ok(verdict.ok, verdict.detail);
    }
    assert.equal(
      signingKeyIsExpected({ gpgFormat: "ssh", signingKey: join(dir, "key"), signers: [OWNER], readFile: read }).ok,
      false
    );
    assert.match(
      signingKeyIsExpected({ gpgFormat: "ssh", signingKey: join(dir, "nope"), signers: [expected], readFile: read })
        .detail,
      /can't be read/
    );
    assert.match(
      signingKeyIsExpected({ gpgFormat: "ssh", signingKey: "key::not a key", signers: [expected] }).detail,
      /isn't an SSH public key/
    );
  });
});

describe("git's OpenPGP signing key", () => {
  const check = (signingKey, gpgFormat = "") => signingKeyIsExpected({ gpgFormat, signingKey, signers: [OWNER] });

  it("matches a key ID or fingerprint that ends an expected fingerprint", () => {
    for (const key of ["C64162BF1DC9041E", "0xc64162bf1dc9041e", "C64162BF1DC9041E!", OWNER]) {
      assert.ok(check(key, "openpgp").ok, key);
    }
    assert.ok(check("C64162BF1DC9041E").ok, "openpgp is git's default format");
    // A v4 fingerprint's key ID is its end; not a 40-hex value that merely ends the same way.
    assert.equal(check(`${"F".repeat(24)}C64162BF1DC9041E`).ok, false);
  });

  it("takes an OpenPGP v6 key ID from the start of its 64-hex fingerprint", () => {
    const v6 = `ABCDEF0123456789${"0".repeat(48)}`;
    const v6check = (signingKey) => signingKeyIsExpected({ gpgFormat: "openpgp", signingKey, signers: [v6] });
    assert.ok(v6check("ABCDEF0123456789").ok);
    assert.ok(v6check(v6).ok);
    assert.equal(v6check("0".repeat(16)).ok, false, "the end of a v6 fingerprint isn't its key ID");
  });

  it("fails another key, no key, a name instead of a key ID and an unknown format", () => {
    assert.match(check("FFFFFFFFFFFFFFFF").detail, /isn't an expected signer/);
    assert.match(check("").detail, /isn't set/);
    assert.match(check("Ali <a@example.com>").detail, /16-hex key ID/);
    assert.match(check(OWNER, "x509").detail, /only OpenPGP and SSH/);
  });
});
