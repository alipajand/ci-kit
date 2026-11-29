/**
 * Who signed a tag? Reads the signer out of an OpenPGP or SSH signature, without verifying it:
 * whether the signature is valid is GitHub's verdict (the tag object's `verification`), and
 * whether the signer is the expected one is ours, against `.github/release-signers`. Pure.
 */

import { createHash } from "node:crypto";

const OPENPGP_FPR = /^(?:[0-9A-F]{40}|[0-9A-F]{64})$/;
const SSH_FPR = /^SHA256:[A-Za-z0-9+/]{43}$/;

/**
 * Parses `.github/release-signers`: one fingerprint per line, an OpenPGP fingerprint (40 or 64
 * hex characters, spaces allowed in groups of four) or an SSH `SHA256:` fingerprint, with `#`
 * comments. A line that is neither is an error, so a typo can't widen or empty the list silently.
 */
export function parseSigners(text) {
  const signers = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const compact = line.replace(/\s+/g, "");
    if (OPENPGP_FPR.test(compact.toUpperCase())) {
      signers.push(compact.toUpperCase());
    } else if (SSH_FPR.test(line)) {
      signers.push(line);
    } else {
      throw new Error(`line ${index + 1} of the signers file isn't an OpenPGP or SSH SHA256 fingerprint`);
    }
  }
  if (signers.length === 0) throw new Error("the signers file lists no fingerprint");
  return signers;
}

function dearmor(text, label) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf(`-----BEGIN ${label}-----`);
  const end = lines.indexOf(`-----END ${label}-----`);
  if (start === -1 || end <= start) return undefined;
  let body = lines.slice(start + 1, end);
  // OpenPGP armor may carry "Key: value" headers before a blank line.
  const blank = body.indexOf("");
  if (blank !== -1 && body.slice(0, blank).every((line) => /^[\w-]+: /.test(line))) body = body.slice(blank + 1);
  body = body.filter((line) => line !== "" && !line.startsWith("="));
  return Buffer.from(body.join(""), "base64");
}

function subpackets(data, into, hashed) {
  for (let offset = 0; offset < data.length;) {
    let length = data[offset];
    if (length < 192) {
      offset += 1;
    } else if (length < 255) {
      length = ((length - 192) << 8) + data[offset + 1] + 192;
      offset += 2;
    } else {
      length = data.readUInt32BE(offset + 1);
      offset += 5;
    }
    const type = data[offset] & 0x7f;
    const body = data.subarray(offset + 1, offset + length);
    if (type === 33 && hashed && (body.length === 21 || body.length === 33)) {
      into.fingerprints.push(body.subarray(1).toString("hex").toUpperCase());
    } else if (type === 16 && body.length === 8) {
      into.keyIds.push(body.toString("hex").toUpperCase());
    }
    offset += length;
  }
}

/**
 * The issuer of an armored OpenPGP signature: `{ fingerprints, keyIds }`. Fingerprints come only
 * from the hashed subpackets (the signed part); key IDs from either area. undefined when it isn't
 * a version 4 or 6 signature packet.
 */
export function openpgpIssuer(armored) {
  const data = dearmor(armored, "PGP SIGNATURE");
  if (!data || data.length < 2) return undefined;
  const tagByte = data[0];
  let offset;
  let length;
  if ((tagByte & 0xc0) === 0xc0) {
    if ((tagByte & 0x3f) !== 2) return undefined;
    const first = data[1];
    if (first < 192) [length, offset] = [first, 2];
    else if (first < 224) [length, offset] = [((first - 192) << 8) + data[2] + 192, 3];
    else if (first === 255) [length, offset] = [data.readUInt32BE(2), 6];
    else return undefined;
  } else if ((tagByte & 0x80) === 0x80) {
    if (((tagByte >> 2) & 0x0f) !== 2) return undefined;
    const type = tagByte & 0x03;
    if (type === 0) [length, offset] = [data[1], 2];
    else if (type === 1) [length, offset] = [data.readUInt16BE(1), 3];
    else if (type === 2) [length, offset] = [data.readUInt32BE(1), 5];
    else return undefined;
  } else {
    return undefined;
  }
  const packet = data.subarray(offset, offset + length);
  const version = packet[0];
  const wide = version === 6;
  if (version !== 4 && !wide) return undefined;
  const into = { fingerprints: [], keyIds: [] };
  let at = 4;
  const hashedLength = wide ? packet.readUInt32BE(at) : packet.readUInt16BE(at);
  at += wide ? 4 : 2;
  subpackets(packet.subarray(at, at + hashedLength), into, true);
  at += hashedLength;
  const unhashedLength = wide ? packet.readUInt32BE(at) : packet.readUInt16BE(at);
  at += wide ? 4 : 2;
  subpackets(packet.subarray(at, at + unhashedLength), into, false);
  return into;
}

/** The `SHA256:` fingerprint of an SSH public key blob, as ssh-keygen prints it. */
export const sshFingerprint = (blob) =>
  `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;

function sshStrings(buffer, offset, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const length = buffer.readUInt32BE(offset);
    out.push(buffer.subarray(offset + 4, offset + 4 + length));
    offset += 4 + length;
  }
  return out;
}

/** The signer of an armored SSH signature (`ssh-keygen -Y sign`, namespace git): `{ fingerprint }`. */
export function sshIssuer(armored) {
  const data = dearmor(armored, "SSH SIGNATURE");
  if (!data || data.subarray(0, 6).toString("latin1") !== "SSHSIG") return undefined;
  const [publicKey, namespace] = sshStrings(data, 10, 2);
  if (namespace.toString("utf8") !== "git") return undefined;
  return { fingerprint: sshFingerprint(publicKey) };
}

/** The signature block at the end of a raw tag object (as `git cat-file tag` prints it). */
export function tagSignature(raw) {
  const match = /-----BEGIN (PGP|SSH) SIGNATURE-----[\s\S]*?-----END \1 SIGNATURE-----/.exec(raw);
  return match?.[0];
}

/**
 * Whether an armored signature was made by one of `signers`: `{ ok, detail }`. An OpenPGP signer
 * matches by its hashed issuer fingerprint, or, without one, by a 16-hex issuer key ID that ends
 * an expected fingerprint.
 */
export function signedByExpected(armored, signers) {
  if (typeof armored !== "string") return { ok: false, detail: "the tag has no signature" };
  if (armored.includes("BEGIN SSH SIGNATURE")) {
    const issuer = sshIssuer(armored);
    if (!issuer) return { ok: false, detail: "the SSH signature can't be read" };
    return signers.includes(issuer.fingerprint)
      ? { ok: true, detail: `signed by ${issuer.fingerprint}` }
      : { ok: false, detail: `signed by ${issuer.fingerprint}, which isn't an expected signer` };
  }
  const issuer = openpgpIssuer(armored);
  if (!issuer) return { ok: false, detail: "the signature isn't a readable OpenPGP or SSH signature" };
  const openpgp = signers.filter((signer) => OPENPGP_FPR.test(signer));
  if (issuer.fingerprints.length > 0) {
    const found = issuer.fingerprints.find((fpr) => openpgp.includes(fpr));
    return found
      ? { ok: true, detail: `signed by ${found}` }
      : { ok: false, detail: `signed by ${issuer.fingerprints[0]}, which isn't an expected signer` };
  }
  const byId = issuer.keyIds.find((keyId) => openpgp.some((fpr) => keyIdOf(fpr) === keyId));
  return byId
    ? { ok: true, detail: `signed by key ID ${byId}` }
    : { ok: false, detail: "the signature names no expected signer" };
}

/**
 * The 16-hex key ID of an OpenPGP fingerprint: the last 64 bits of a v4 (40-hex) fingerprint, the
 * first 64 bits of a v6 (64-hex) one (RFC 9580, 5.5.4).
 */
const keyIdOf = (fpr) => (fpr.length === 64 ? fpr.slice(0, 16) : fpr.slice(-16));

const SSH_PUBLIC_KEY = /^(?:\S+\s+)?(ssh-[\w-]+|ecdsa-[\w-]+|sk-[\w@.-]+)\s+([A-Za-z0-9+/]+=*)/;

/**
 * Whether git's configured signing key is an expected signer: `gpgFormat` and `signingKey` are
 * `gpg.format` and `user.signingkey`; `readFile` reads an SSH public key file.
 */
export function signingKeyIsExpected({ gpgFormat, signingKey, signers, readFile }) {
  const format = (gpgFormat || "openpgp").toLowerCase();
  if (!signingKey) return { ok: false, detail: "user.signingkey isn't set, so git would pick a key itself" };
  if (format === "openpgp") {
    const keyId = signingKey.replace(/^0x/i, "").replace(/!$/, "").replace(/\s+/g, "").toUpperCase();
    if (!/^(?:[0-9A-F]{16}|[0-9A-F]{40}|[0-9A-F]{64})$/.test(keyId)) {
      return { ok: false, detail: "user.signingkey isn't a 16-hex key ID or a fingerprint" };
    }
    // A fingerprint matches exactly; a key ID matches the fingerprint's own key ID, by version.
    const matches = (fpr) => (keyId.length === 16 ? keyIdOf(fpr) === keyId : fpr === keyId);
    return signers.some((fpr) => OPENPGP_FPR.test(fpr) && matches(fpr))
      ? { ok: true, detail: `OpenPGP key ${keyId} is an expected signer` }
      : { ok: false, detail: `OpenPGP key ${keyId} isn't an expected signer` };
  }
  if (format === "ssh") {
    let match;
    if (signingKey.startsWith("key::")) {
      match = SSH_PUBLIC_KEY.exec(signingKey.slice(5).trim());
    } else {
      // git takes a public key file under any name, or a private key next to its `.pub`: the named
      // file first, then the `.pub` beside it. Nothing read here is printed.
      let read = false;
      for (const path of signingKey.endsWith(".pub") ? [signingKey] : [signingKey, `${signingKey}.pub`]) {
        try {
          match = SSH_PUBLIC_KEY.exec(String(readFile(path)).trim());
          read = true;
        } catch {
          continue;
        }
        if (match) break;
      }
      if (!read) return { ok: false, detail: "the SSH public key of user.signingkey can't be read" };
    }
    if (!match) return { ok: false, detail: "user.signingkey isn't an SSH public key" };
    const fingerprint = sshFingerprint(Buffer.from(match[2], "base64"));
    return signers.includes(fingerprint)
      ? { ok: true, detail: `SSH key ${fingerprint} is an expected signer` }
      : { ok: false, detail: `SSH key ${fingerprint} isn't an expected signer` };
  }
  return { ok: false, detail: "only OpenPGP and SSH signing keys are supported" };
}
