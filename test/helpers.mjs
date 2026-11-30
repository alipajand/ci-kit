import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.mjs";
import { readWorkspaces } from "../src/workspaces.mjs";

export const FIXTURE = join(import.meta.dirname, "fixtures/monorepo");
export const CONFIG = loadConfig(FIXTURE);
/** The fixture's config as written, for tests that add a key to it. */
export const RAW_FIXTURE = JSON.parse(readFileSync(join(FIXTURE, ".github/ci-kit.json"), "utf8"));
export const WORKSPACES = readWorkspaces(FIXTURE, CONFIG.workspaces);
export const PLANNED = Object.keys(CONFIG.jobs).sort();
