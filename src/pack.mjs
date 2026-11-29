/**
 * npm pack, for the reproducible-tarball check (scripts/pack-check.mjs) and `ci-kit release
 * check`. Node built-ins and the npm on PATH only. Packing never runs lifecycle scripts
 * (`--ignore-scripts`), and with `offline` npm is told not to reach a registry or check for its own
 * updates.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { gunzipSync } from "node:zlib";

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The program that runs npm with `args`: `npm` on PATH. On Windows that is npm.cmd, a batch file
 * that execFile can't start without a shell (Node refuses since CVE-2024-27980), and a shell would
 * reparse the arguments; so there it is the npm-cli.js installed beside the first npm.cmd on PATH,
 * run by this Node.
 */
export function npmCommand(args, { platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== "win32") {
    return { file: "npm", args };
  }
  for (const dir of (env.PATH ?? env.Path ?? "").split(";").filter(Boolean)) {
    const cli = win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    if (exists(win32.join(dir, "npm.cmd")) && exists(cli)) {
      return { file: process.execPath, args: [cli, ...args] };
    }
  }
  throw new Error("can't find npm: no npm.cmd on PATH with node_modules\\npm beside it");
}

/** Runs npm with `args`, as execFileSync does. */
export function execNpm(args, options) {
  const command = npmCommand(args);
  return execFileSync(command.file, command.args, options);
}

/** The arguments and environment for one npm run; `offline` keeps npm off the network. */
function npm(args, { offline = false } = {}) {
  if (!offline) {
    return { args, env: process.env };
  }
  return {
    args: [...args, "--offline"],
    env: { ...process.env, npm_config_offline: "true", npm_config_update_notifier: "false", npm_config_fund: "false" },
  };
}

/** Packs `dir` into the empty directory `dest` and returns the tarball's name and digest. */
export function npmPack(dir, dest, options = {}) {
  const { args, env } = npm(["pack", "--ignore-scripts", "--silent", "--pack-destination", dest], options);
  execNpm(args, { cwd: dir, env, stdio: ["ignore", "ignore", "inherit"] });
  const tarballs = readdirSync(dest).filter((name) => name.endsWith(".tgz"));
  if (tarballs.length !== 1) throw new Error(`npm pack wrote ${tarballs.length} tarballs, expected 1`);
  return { filename: tarballs[0], path: join(dest, tarballs[0]), sha256: sha256(join(dest, tarballs[0])) };
}

/**
 * Packs `dir` twice, each time into a fresh directory under `scratch`, and returns both results
 * and whether they're the same tarball. `pack` is injectable for tests.
 */
export function packTwice(dir, scratch, { pack = npmPack, offline = false } = {}) {
  const first = pack(dir, mkdtempSync(join(scratch, "a-")), { offline });
  const second = pack(dir, mkdtempSync(join(scratch, "b-")), { offline });
  return { first, second, same: first.filename === second.filename && first.sha256 === second.sha256 };
}

/**
 * `packTwice` in its own scratch directory, which is removed afterwards. The result also carries
 * the first tarball's contents (`readTarball`), read before the directory goes.
 */
export function packTwiceInTemp(dir, options = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "ci-kit-pack-"));
  try {
    const packed = packTwice(dir, scratch, options);
    return { ...packed, tarball: readTarball(readFileSync(packed.first.path)) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The CycloneDX SBOM npm writes for `dir` from its lockfile, without the dev dependencies: the
 * command the release workflow runs to make the SBOM it attaches.
 */
export const NPM_SBOM_ARGS = [
  "sbom",
  "--sbom-format",
  "cyclonedx",
  "--sbom-type",
  "application",
  "--omit",
  "dev",
  "--package-lock-only",
];

export function npmSbom(dir, options = {}) {
  const { args, env } = npm(NPM_SBOM_ARGS, options);
  const text = execNpm(args, { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(text);
}

const MAX_TARBALL = 64 * 1024 * 1024;
const MAX_MANIFEST = 1024 * 1024;

function tarString(block, start, length) {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? length : end).toString("utf8");
}

function tarSize(block) {
  if (block[124] & 0x80) throw new Error("the tarball uses a base-256 size, which a package tarball never needs");
  const text = tarString(block, 124, 12).trim();
  if (!/^[0-7]*$/.test(text)) throw new Error("the tarball has a malformed size field");
  return text === "" ? 0 : parseInt(text, 8);
}

/** The records of a pax extended header, as a Map of keyword to value. */
function paxRecords(data) {
  const records = new Map();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number(data.subarray(offset, space).toString("utf8"));
    if (space === -1 || !Number.isInteger(length) || length <= 0 || offset + length > data.length)
      throw new Error("the tarball has a malformed pax header");
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals <= 0) throw new Error("the tarball has a malformed pax header");
    records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

/**
 * The entries of a gzipped npm tarball: `{ paths, manifest }`. `paths` are the regular files,
 * relative to the `package/` directory npm packs into, and `manifest` is `package/package.json`,
 * parsed. Understands ustar, pax (`path` and `size`) and GNU long names, which is all npm writes.
 * Anything it can't read the way npm and tar would is an error, never a shorter list: a member that
 * runs past the end, a regular file outside `package/`, a global pax header (npm writes none, and
 * it could rename or resize later members).
 */
export function readTarball(gzipped) {
  const data = gunzipSync(gzipped, { maxOutputLength: MAX_TARBALL });
  const paths = [];
  let manifest;
  let longName;
  let paxSize;
  for (let offset = 0; offset + 512 <= data.length;) {
    const block = data.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const type = String.fromCharCode(block[156] || 0x30);
    // A pax `size` belongs to the member it precedes, as npm's tar reader applies it: an extension
    // header (`x`, `L`) keeps its own physical size and leaves the pending size for that member.
    const extension = type === "x" || type === "L" || type === "g";
    const size = extension ? tarSize(block) : (paxSize ?? tarSize(block));
    if (!extension) paxSize = undefined;
    const end = offset + 512 + Math.ceil(size / 512) * 512;
    if (end > data.length) throw new Error("the tarball ends inside a member");
    const body = data.subarray(offset + 512, offset + 512 + size);
    offset = end;
    if (type === "g") throw new Error("the tarball has a global pax header, which npm never writes");
    if (type === "x") {
      const records = paxRecords(body);
      if (records.has("path")) longName = records.get("path");
      if (records.has("size")) {
        if (!/^\d+$/.test(records.get("size"))) throw new Error("the tarball has a malformed pax size");
        paxSize = Number(records.get("size"));
      }
      continue;
    }
    if (type === "L") {
      longName = tarString(body, 0, body.length);
      continue;
    }
    const prefix = tarString(block, 257, 6) === "ustar" ? tarString(block, 345, 155) : "";
    const name = longName ?? (prefix ? `${prefix}/${tarString(block, 0, 100)}` : tarString(block, 0, 100));
    longName = undefined;
    // npm pack writes files (and, from other tools, directories). Any other member, a link or a
    // device or a vendor type that some readers unpack as a file, isn't one the checks can account
    // for, so it is refused rather than skipped.
    if (type === "5") continue;
    if (type !== "0") throw new Error("the tarball has a member that isn't a file or a directory");
    if (!name.startsWith("package/")) throw new Error("the tarball has a file outside package/");
    const path = name.slice("package/".length);
    paths.push(path);
    if (path === "package.json") {
      if (size > MAX_MANIFEST) throw new Error("the packed package.json is too large");
      manifest = JSON.parse(body.toString("utf8"));
    }
  }
  return { paths, manifest };
}
