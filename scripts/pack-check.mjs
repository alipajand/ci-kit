#!/usr/bin/env node
/**
 * Reproducible-tarball check. Packs the package twice with `npm pack --ignore-scripts`, each time
 * into a fresh directory, and fails unless the two tarballs are byte for byte the same. With
 * `--expect` or `--sums` it also compares the digest with a published one, which is how a release
 * is rebuilt and checked locally. It needs Node and npm only: not the dev dependencies. The packing
 * itself is src/pack.mjs, which `ci-kit release check` shares.
 *
 *   node scripts/pack-check.mjs [--dir <path>] [--out <dir>] [--expect <sha256> | --sums <SHA256SUMS>]
 *
 * Prints `<sha256>  <tarball>` (the SHA256SUMS format) on success. Exits 1 when the two packs differ
 * or the digest doesn't match the expected one, and 2 on a usage error.
 */

import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { npmPack, packTwice, sha256 } from "../src/pack.mjs";

export { npmPack, sha256 };

export const USAGE =
  "usage: node scripts/pack-check.mjs [--dir <path>] [--out <dir>] [--expect <sha256> | --sums <SHA256SUMS>]";

const SHA256 = /^[0-9a-f]{64}$/;
const OPTIONS = new Set(["--dir", "--out", "--expect", "--sums"]);

/**
 * The digest SHA256SUMS lists for `filename`, or undefined. Accepts both `sha256sum` line forms
 * (`<hex>  <name>` and `<hex> *<name>`); a line that isn't one of them is ignored.
 */
export function parseSums(text, filename) {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (match && match[2] === filename) return match[1];
  }
  return undefined;
}

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!OPTIONS.has(name)) return { error: "unknown argument" };
    if (value === undefined || value.startsWith("--")) return { error: `${name} needs a value` };
    if (name.slice(2) in options) return { error: `${name} given twice` };
    options[name.slice(2)] = value;
  }
  if (options.expect !== undefined && options.sums !== undefined)
    return { error: "--expect and --sums exclude each other" };
  if (options.expect !== undefined && !SHA256.test(options.expect)) {
    return { error: "--expect must be a SHA-256 digest: 64 lowercase hex characters" };
  }
  return { options };
}

/** Runs the check and returns the exit code. `pack` is injectable for tests. */
export function main(argv, { pack = npmPack, stdout = process.stdout, stderr = process.stderr } = {}) {
  const { options, error } = parseArgs(argv);
  if (error) {
    stderr.write(`pack-check: ${error}\n${USAGE}\n`);
    return 2;
  }
  const dir = resolve(options.dir ?? ".");
  const scratch = mkdtempSync(join(tmpdir(), "ci-kit-pack-"));
  try {
    const { first, second, same } = packTwice(dir, scratch, { pack });
    if (!same) {
      stderr.write(
        `pack-check: two packs of the same tree differ (${first.filename} ${first.sha256}, ` +
          `${second.filename} ${second.sha256}). The tarball isn't reproducible.\n`
      );
      return 1;
    }

    let expected = options.expect;
    if (options.sums !== undefined) {
      expected = parseSums(readFileSync(resolve(options.sums), "utf8"), first.filename);
      if (expected === undefined) {
        stderr.write(`pack-check: the sums file lists no SHA-256 for ${first.filename}.\n`);
        return 1;
      }
    }
    if (expected !== undefined && expected !== first.sha256) {
      stderr.write(
        `pack-check: ${first.filename} packs to ${first.sha256}, not the expected ${expected}. ` +
          "For a release, check out its tag in a clean tree and use the Node and npm versions its notes name.\n"
      );
      return 1;
    }

    if (options.out !== undefined) copyFileSync(first.path, join(resolve(options.out), first.filename));
    stdout.write(`${first.sha256}  ${first.filename}\n`);
    return 0;
  } catch (err) {
    stderr.write(`pack-check: ${err.message}\n`);
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
