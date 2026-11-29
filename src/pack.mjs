/**
 * npm pack, for the reproducible-tarball check (scripts/pack-check.mjs) and `ci-kit release
 * check`. Node built-ins and the npm on PATH only. Packing never runs lifecycle scripts
 * (`--ignore-scripts`), and with `offline` npm is told not to reach a registry or check for its own
 * updates.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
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
  execFileSync("npm", args, { cwd: dir, env, stdio: ["ignore", "ignore", "inherit"] });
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

/** `packTwice` in its own scratch directory, which is removed afterwards. */
export function packTwiceInTemp(dir, options = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "ci-kit-pack-"));
  try {
    return packTwice(dir, scratch, options);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The paths `npm pack` would put in the tarball of `dir`, from `npm pack --dry-run --json`. Nothing
 * is written. npm 7 to 11 print an array of packages, npm 12 an object keyed by name.
 */
export function npmPackFiles(dir, options = {}) {
  const { args, env } = npm(["pack", "--dry-run", "--json", "--ignore-scripts"], options);
  const text = execFileSync("npm", args, {
    cwd: dir,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return packFilesFromJson(text);
}

export function packFilesFromJson(text) {
  const parsed = JSON.parse(text);
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
  if (entries.length !== 1 || !Array.isArray(entries[0]?.files)) {
    throw new Error("npm pack --dry-run --json didn't describe exactly one package");
  }
  return entries[0].files.map((file) => {
    if (typeof file?.path !== "string") throw new Error("npm pack --dry-run --json listed a file without a path");
    return file.path;
  });
}
