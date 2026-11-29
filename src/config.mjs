/**
 * The repository's ci-kit configuration (`.github/ci-kit.json` by default) and its validation.
 * A configuration error always throws: the plan then fails, and the result judge requires every
 * job, so a broken configuration can never skip one.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTER_IDS, parsePattern } from "./adapters/patterns.mjs";
import { globToRegExp } from "./glob.mjs";

export const DEFAULT_CONFIG_PATH = ".github/ci-kit.json";

const DEFAULTS = {
  workflow: ".github/workflows/ci.yml",
  planJob: "changes",
  resultJob: "result",
  exactPlan: false,
  fullBranches: ["main"],
  fullLabels: [],
  workspaces: [],
  components: [],
  workspaceInputs: {},
  noImpact: [],
  alwaysRun: [],
  alwaysRunPaths: [],
  markdownOnly: false,
  remerge: false,
  release: { jobs: [] },
  manual: false,
  lint: { ignore: {} },
};

const KEYS = new Set([...Object.keys(DEFAULTS), "$schema", "jobs"]);
const JOB_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const fail = (message) => {
  throw new Error(`ci-kit config: ${message}`);
};

const stringList = (value, where) => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) {
    fail(`${where} must be a list of non-empty strings`);
  }
  return value;
};

const globList = (value, where) => {
  for (const pattern of stringList(value, where)) {
    globToRegExp(pattern);
  }
  return value;
};

/**
 * The `components` key: the ecosystem adapters to read components with, each an adapter id
 * (`"python"`) or `{ "adapter": "python", "include": [directory patterns] }`. Normalized to
 * `[{ adapter, include }]`, in the config's order.
 */
function componentList(value) {
  if (!Array.isArray(value)) {
    fail(`components must be a list of adapters (${ADAPTER_IDS.join(", ")})`);
  }
  const seen = new Set();
  return value.map((entry, index) => {
    const where = `components[${index}]`;
    const item = typeof entry === "string" ? { adapter: entry } : entry;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      fail(`${where} must be an adapter id or { "adapter": id, "include": [patterns] }`);
    }
    for (const key of Object.keys(item)) {
      if (key !== "adapter" && key !== "include") {
        fail(`${where} has unknown key ${JSON.stringify(key)}`);
      }
    }
    if (!ADAPTER_IDS.includes(item.adapter)) {
      fail(`${where} isn't an adapter: use ${ADAPTER_IDS.join(", ")}`);
    }
    if (seen.has(item.adapter)) {
      fail(`${where}: the ${item.adapter} adapter is listed twice`);
    }
    seen.add(item.adapter);
    const include = stringList(item.include ?? [], `${where}.include`);
    for (const pattern of include) {
      const parsed = parsePattern(pattern);
      if (parsed.unsupported || parsed.literal === null) {
        fail(`${where}.include has a pattern ci-kit can't read: use <dir>, <dir>/* or <dir>/**`);
      }
    }
    return { adapter: item.adapter, include };
  });
}

/** Validates a parsed configuration and fills in the defaults. */
export function normalizeConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!KEYS.has(key)) {
      fail(`unknown key "${key}"`);
    }
  }
  const config = { ...DEFAULTS, ...raw };
  for (const key of ["workflow", "planJob", "resultJob"]) {
    if (typeof config[key] !== "string" || config[key] === "") {
      fail(`${key} must be a non-empty string`);
    }
  }
  if (typeof config.exactPlan !== "boolean") {
    fail("exactPlan must be a boolean");
  }
  stringList(config.fullBranches, "fullBranches");
  // GitHub label names: at most 50 characters. Checked before anything echoes one.
  if (
    stringList(config.fullLabels, "fullLabels").some((name) => name.length > 50 || /[\u0000-\u001f\u007f]/.test(name))
  ) {
    fail("fullLabels must be label names of at most 50 printable characters");
  }
  globList(config.workspaces, "workspaces");
  globList(config.noImpact, "noImpact");
  stringList(config.alwaysRun, "alwaysRun");
  globList(config.alwaysRunPaths, "alwaysRunPaths");

  if (!config.jobs || typeof config.jobs !== "object" || Array.isArray(config.jobs)) {
    fail("jobs must be an object of job id → selector");
  }
  const jobs = {};
  let wildcard = 0;
  for (const [job, selector] of Object.entries(config.jobs)) {
    if (!JOB_NAME.test(job)) {
      fail(`job id "${job}" must be a workflow job id`);
    }
    if (!selector || typeof selector !== "object" || Array.isArray(selector)) {
      fail(`jobs.${job} must be an object`);
    }
    for (const key of Object.keys(selector)) {
      if (key !== "workspaces" && key !== "paths") {
        fail(`jobs.${job} has unknown key "${key}"`);
      }
    }
    const workspaces = selector.workspaces ? stringList(selector.workspaces, `jobs.${job}.workspaces`) : [];
    const paths = selector.paths ? globList(selector.paths, `jobs.${job}.paths`) : [];
    if (workspaces.length === 0 && paths.length === 0) {
      fail(`jobs.${job} selects nothing: give it workspaces, paths or both`);
    }
    if (workspaces.includes("*")) {
      wildcard += 1;
    }
    jobs[job] = { workspaces, paths };
  }
  if (Object.keys(jobs).length === 0) {
    fail("jobs must name at least one planned job");
  }
  if (wildcard > 1) {
    fail('only one job may claim the "*" workspace');
  }
  config.jobs = jobs;

  config.components = componentList(config.components);

  if (typeof config.workspaceInputs !== "object" || Array.isArray(config.workspaceInputs)) {
    fail("workspaceInputs must be an object of workspace name → globs");
  }
  for (const [name, patterns] of Object.entries(config.workspaceInputs)) {
    globList(patterns, `workspaceInputs.${name}`);
  }

  if (config.markdownOnly !== false) {
    if (config.markdownOnly === true) {
      config.markdownOnly = { exclude: [] };
    } else if (typeof config.markdownOnly !== "object" || Array.isArray(config.markdownOnly)) {
      fail("markdownOnly must be false, true or { exclude: [globs] }");
    } else {
      config.markdownOnly = {
        exclude: globList(config.markdownOnly.exclude ?? [], "markdownOnly.exclude"),
      };
    }
  }

  if (config.remerge !== false) {
    if (
      !config.remerge ||
      typeof config.remerge !== "object" ||
      typeof config.remerge.workflow !== "string" ||
      !/^[\w.-]+\.ya?ml$/.test(config.remerge.workflow)
    ) {
      fail('remerge must be false or { "workflow": "<file name>.yml" }');
    }
  }

  if (!config.release || typeof config.release !== "object") {
    fail("release must be { jobs: [job ids] }");
  }
  config.release = { jobs: stringList(config.release.jobs ?? [], "release.jobs") };

  if (config.manual !== false) {
    const manual = config.manual;
    if (!manual || typeof manual !== "object" || Array.isArray(manual)) {
      fail("manual must be false or an object");
    }
    config.manual = {
      event: manual.event ?? "workflow_dispatch",
      jobs: stringList(manual.jobs ?? [], "manual.jobs"),
      pinnedSha: manual.pinnedSha === true,
    };
    if (typeof config.manual.event !== "string") {
      fail("manual.event must be an event name");
    }
    for (const job of config.manual.jobs) {
      if (!config.release.jobs.includes(job)) {
        fail(`manual.jobs names "${job}", which isn't in release.jobs`);
      }
    }
  }

  const ignore = config.lint?.ignore ?? {};
  if (typeof ignore !== "object" || Array.isArray(ignore)) {
    fail("lint.ignore must be an object of rule → workflow globs");
  }
  for (const [rule, patterns] of Object.entries(ignore)) {
    globList(patterns, `lint.ignore.${rule}`);
  }
  config.lint = { ignore };

  const seen = new Map();
  for (const [group, names] of [
    ["jobs", Object.keys(jobs)],
    ["alwaysRun", config.alwaysRun],
    ["release.jobs", config.release.jobs],
    ["planJob", [config.planJob]],
    ["resultJob", [config.resultJob]],
  ]) {
    for (const name of names) {
      if (seen.has(name)) {
        fail(`job "${name}" is in both ${seen.get(name)} and ${group}`);
      }
      seen.set(name, group);
    }
  }
  return config;
}

/** Parses and validates configuration text. `where` names its origin in error messages. */
export function parseConfig(text, where = DEFAULT_CONFIG_PATH) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    fail(`${where} is not valid JSON (${error.message})`);
  }
  return normalizeConfig(raw);
}

/** Reads and validates the configuration at `path`, relative to `root`. */
export function loadConfig(root, path = DEFAULT_CONFIG_PATH) {
  let text;
  try {
    text = readFileSync(join(root, path), "utf8");
  } catch (error) {
    fail(`cannot read ${path} (${error.code ?? error.message})`);
  }
  return parseConfig(text, path);
}

const PATH_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * The config path as a plain repository-relative path (`a/b.json`), or a thrown error. It reaches
 * `git cat-file` and an API URL when the config is read from another commit, so only plain
 * segments are allowed: no absolute path, no `.` or `..`, no `:`, no option-like prefix.
 */
export function repositoryPath(path) {
  const clean = String(path ?? "").replace(/^(\.\/)+/, "");
  const segments = clean.split("/");
  if (
    clean === "" ||
    clean.startsWith("-") ||
    segments.some((segment) => !PATH_SEGMENT.test(segment) || segment === "." || segment === "..")
  ) {
    fail("the config path must be a plain path inside the repository, such as .github/ci-kit.json");
  }
  return clean;
}

/** Every job id the configuration knows, in a stable order. */
export const knownJobs = (config) => [
  config.planJob,
  ...config.alwaysRun,
  ...Object.keys(config.jobs),
  ...config.release.jobs,
  config.resultJob,
];
