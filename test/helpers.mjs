import {
  closeSync,
  cpSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { versionedText } from "../src/migrate.mjs";
import { readWorkspaces } from "../src/workspaces.mjs";

const migratedTrees = new Map();

/**
 * The fixture tree test/fixtures/<name> as ci-kit 2.0 reads it. The fixture repositories hold 1.x
 * configs without `version`, which 2.0 refuses (#44); the fixtures stay as they were written, and
 * this is a copy in a temporary directory where every `.github/ci-kit.json` without the key has it
 * added exactly as `ci-kit migrate` adds it. One copy per tree and process, removed at exit.
 */
export function migratedFixture(name) {
  if (migratedTrees.has(name)) return migratedTrees.get(name);
  const dir = mkdtempSync(join(tmpdir(), "ci-kit-fixture-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(import.meta.dirname, "fixtures", name), dir, { recursive: true });
  const visit = (at) => {
    // One descriptor for the read and the write, so nothing can swap the file between them.
    let fd;
    try {
      fd = openSync(join(at, ".github/ci-kit.json"), "r+");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (fd !== undefined) {
      try {
        const text = readFileSync(fd, "utf8");
        const raw = JSON.parse(text);
        if (!Object.hasOwn(raw, "version")) {
          ftruncateSync(fd, 0);
          writeSync(fd, versionedText(text, raw), 0);
        }
      } finally {
        closeSync(fd);
      }
    }
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== ".github" && entry.name !== "node_modules") visit(join(at, entry.name));
    }
  };
  visit(dir);
  migratedTrees.set(name, dir);
  return dir;
}

/** test/fixtures/monorepo, a small workspace repository, as `migratedFixture` gives it. */
export const MONOREPO = join(import.meta.dirname, "fixtures/monorepo");
export const FIXTURE = migratedFixture("monorepo");

export const CONFIG = loadConfig(FIXTURE);
/** The fixture's config as 2.0 reads it (with `version`), for tests that add a key to it. */
export const RAW_FIXTURE = JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8"));
export const WORKSPACES = readWorkspaces(FIXTURE, CONFIG.workspaces);
export const PLANNED = Object.keys(CONFIG.jobs).sort();
