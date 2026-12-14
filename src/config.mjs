/**
 * The repository's ci-kit configuration (`.github/ci-kit.json` by default) and its validation.
 * A configuration error always throws: the plan then fails, and the result judge requires every
 * job, so a broken configuration can never skip one.
 *
 * `version` names the configuration contract. A config without one is legacy version 1 and is
 * read exactly as before. A config that says `"version": 1` is also held to the published schema
 * (schema/ci-kit.config.v1.json) where the legacy reading is lenient: no unknown keys inside
 * `markdownOnly`, `remerge`, `release`, `manual` or `lint`, and no null or wrong-typed nested
 * values. Any other version is an error, so a config written for a newer ci-kit fails closed.
 */

import { ADAPTER_IDS, parsePattern } from "./adapters/patterns.mjs";
import { readCheckoutFile } from "./adapters/reader.mjs";
import { globToRegExp } from "./glob.mjs";

export const DEFAULT_CONFIG_PATH = ".github/ci-kit.json";

/**
 * How a `merge_group` run plans: `full` (every job, as without the key) or `impact` (the jobs the
 * merge group's changes select, from its base commit to its head; see plan.mjs, `mergeQueuePlan`).
 */
export const MERGE_QUEUE_PLANS = ["full", "impact"];

/**
 * The kinds of a dependency edge (src/graph.mjs): `build` (a manifest declares it, or a build
 * reads the component), `runtime` (it runs against it), `generated` (it is generated from it) and
 * `declared` (the config says so, and names no other kind).
 */
export const EDGE_KINDS = Object.freeze(["build", "runtime", "generated", "declared"]);

/** The configuration versions this ci-kit reads. */
export const CONFIG_VERSIONS = [1];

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
  workspaceDependencies: {},
  crossEcosystemEdges: false,
  noImpact: [],
  alwaysRun: [],
  alwaysRunPaths: [],
  markdownOnly: false,
  remerge: false,
  mergeQueue: false,
  draft: false,
  release: { jobs: [] },
  manual: false,
  lint: { ignore: {} },
  migrationDirectories: [],
  adrDirectory: null,
};

const KEYS = new Set([...Object.keys(DEFAULTS), "$schema", "version", "jobs"]);

/** Every top-level key a config may have; the schema's properties must be exactly these. */
export const CONFIG_KEYS = [...KEYS];
// A workflow job id. `__proto__` is refused: assigned into a plain object it sets the prototype
// instead of adding a key, so the job would vanish from the plan without an error.
const JOB_NAME = /^(?!__proto__$)[A-Za-z_][A-Za-z0-9_-]*$/;

const fail = (message) => {
  throw new Error(`ci-kit config: ${message}`);
};

const stringList = (value, where) => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) {
    fail(`${where} must be a list of non-empty strings`);
  }
  return value;
};

// Job ids are echoed into the log and the job summary, and on a pull request the config may be the
// pull request's own: a newline or a backtick in one could start a workflow command or close the
// summary's code block. A workflow job id has neither.
const jobIdList = (value, where) => {
  if (stringList(value, where).some((job) => !JOB_NAME.test(job))) {
    fail(`${where} must list workflow job ids`);
  }
  return value;
};

const globList = (value, where) => {
  for (const pattern of stringList(value, where)) {
    globToRegExp(pattern);
  }
  return value;
};

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * A directory named in the config for agent planning (`migrationDirectories`, `adrDirectory`): a
 * plain repository-relative path of literal segments, never a glob, so it names exactly one
 * directory. The same pattern is the schema's `directory`.
 */
export const DIRECTORY = /^(?!\.\.?(?:\/|$))[A-Za-z0-9_.-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9_.-]+)*$/;

const directory = (value, where) => {
  if (typeof value !== "string" || !DIRECTORY.test(value)) {
    fail(`${where} must be a directory inside the repository, such as db/migrations: plain segments, no glob`);
  }
  return value;
};

/** Fails on a key of `object` that isn't in `allowed`: a versioned config's nested objects. */
const onlyKeys = (object, allowed, where) => {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      fail(`${where} has unknown key "${key}"`);
    }
  }
};

/**
 * Marks a normalized config read without a `version` key (legacy version 1). The property isn't
 * enumerable, so no output, digest or comparison of the config sees it.
 */
const LEGACY = Symbol("ci-kit legacy config");

/** Whether `config` (from normalizeConfig) was read without a `version` key. */
export const isLegacyConfig = (config) => config?.[LEGACY] === true;

/** The 1.x deprecation notice for a config without `version` (#44); 2.0 refuses such a config. */
export const LEGACY_CONFIG_NOTICE =
  'This ci-kit config has no "version" key, so it is read as legacy version 1. ci-kit 2.0 is planned to require it (#44): ' +
  'add "version": 1 once ci-kit validate shows no warnings. Nothing else changes in 1.x.';

/** The config's version: 1 when it has none (legacy), or a thrown error for any unsupported one. */
function configVersion(raw) {
  if (!Object.hasOwn(raw, "version")) {
    return 1;
  }
  if (!CONFIG_VERSIONS.includes(raw.version)) {
    const given = typeof raw.version === "number" ? String(raw.version) : JSON.stringify(raw.version);
    fail(`version ${given} isn't supported: this ci-kit reads version ${CONFIG_VERSIONS.join(", ")}`);
  }
  return raw.version;
}

/**
 * `object[key]` as a list, or `[]` when it's absent. The legacy reading also takes null for
 * absent; a versioned config doesn't.
 */
const optionalList = (object, key, strict) =>
  strict && Object.hasOwn(object, key) ? object[key] : (object[key] ?? []);

/** `object[key]` when it's given, else `{}`: a versioned config's optional nested object. */
const optionalObject = (object, key) => (Object.hasOwn(object, key) ? object[key] : {});

/**
 * The `components` key: the ecosystem adapters to read components with, each an adapter id
 * (`"python"`) or `{ "adapter": "python", "include": [directory patterns] }`. Normalized to
 * `[{ adapter, include }]`, in the config's order.
 */
function componentList(value, strict) {
  if (!Array.isArray(value)) {
    fail(`components must be a list of adapters (${ADAPTER_IDS.join(", ")})`);
  }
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
    return { adapter: item.adapter, include: stringList(optionalList(item, "include", strict), `${where}.include`) };
  });
}

/**
 * The `workspaceDependencies` key: name → the names it depends on, each a name or
 * `{ "on": name, "kind": kind }`. Normalized to `{ name: [{ on, kind }] }`, with `kind`
 * `declared` when the entry gives none. Built with `Object.fromEntries`, so a `__proto__` name
 * stays an own key.
 */
function declaredDependencies(value) {
  const entry = '{ "on": name, "kind": kind }';
  if (!isObject(value)) {
    fail(`workspaceDependencies must be an object of name → [names or ${entry}]`);
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, entries]) => {
      if (name === "") {
        fail("workspaceDependencies names must be non-empty");
      }
      const where = `workspaceDependencies[${JSON.stringify(name)}]`;
      if (!Array.isArray(entries)) {
        fail(`${where} must be a list of names or ${entry}`);
      }
      const edges = entries.map((given, index) => {
        const item = typeof given === "string" ? { on: given } : given;
        if (!isObject(item) || typeof item.on !== "string" || item.on === "") {
          fail(`${where}[${index}] must be a non-empty name or ${entry}`);
        }
        onlyKeys(item, ["on", "kind"], `${where}[${index}]`);
        if (Object.hasOwn(item, "kind") && !EDGE_KINDS.includes(item.kind)) {
          fail(`${where}[${index}].kind must be one of ${EDGE_KINDS.join(", ")}`);
        }
        return { on: item.on, kind: item.kind ?? "declared" };
      });
      return [name, edges];
    })
  );
}

/** Validates a parsed configuration and fills in the defaults. */
export function normalizeConfig(raw) {
  return checkJobRules(normalizeConfigShape(raw));
}

/**
 * The checks a JSON Schema can express (schema/ci-kit.config.v1.json), with the defaults filled
 * in. normalizeConfig adds the rules across fields (checkJobRules); the schema tests compare this
 * with the schema directly.
 */
export function normalizeConfigShape(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!KEYS.has(key)) {
      fail(`unknown key "${key}"`);
    }
  }
  // A versioned config is held to the schema where the legacy reading is lenient.
  const strict = Object.hasOwn(raw, "version");
  const version = configVersion(raw);
  if (strict && Object.hasOwn(raw, "$schema") && typeof raw.$schema !== "string") {
    fail("$schema must be a string");
  }
  const config = { ...DEFAULTS, ...raw, version };
  for (const key of ["workflow", "planJob", "resultJob"]) {
    if (typeof config[key] !== "string" || config[key] === "") {
      fail(`${key} must be a non-empty string`);
    }
  }
  for (const key of ["planJob", "resultJob"]) {
    if (!JOB_NAME.test(config[key])) {
      fail(`${key} must be a workflow job id`);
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
  jobIdList(config.alwaysRun, "alwaysRun");
  globList(config.alwaysRunPaths, "alwaysRunPaths");

  if (!config.jobs || typeof config.jobs !== "object" || Array.isArray(config.jobs)) {
    fail("jobs must be an object of job id → selector");
  }
  const jobs = {};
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
    const given = (key) => (strict ? Object.hasOwn(selector, key) : Boolean(selector[key]));
    const workspaces = given("workspaces") ? stringList(selector.workspaces, `jobs.${job}.workspaces`) : [];
    const paths = given("paths") ? globList(selector.paths, `jobs.${job}.paths`) : [];
    if (workspaces.length === 0 && paths.length === 0) {
      fail(`jobs.${job} selects nothing: give it workspaces, paths or both`);
    }
    jobs[job] = { workspaces, paths };
  }
  if (Object.keys(jobs).length === 0) {
    fail("jobs must name at least one planned job");
  }
  config.jobs = jobs;

  config.components = componentList(config.components, strict);

  if (!isObject(config.workspaceInputs)) {
    fail("workspaceInputs must be an object of workspace name → globs");
  }
  for (const [name, patterns] of Object.entries(config.workspaceInputs)) {
    globList(patterns, `workspaceInputs.${name}`);
  }

  // New in 1.6.0, so held to the schema whether or not the config has a version.
  config.workspaceDependencies = declaredDependencies(config.workspaceDependencies);
  if (typeof config.crossEcosystemEdges !== "boolean") {
    fail("crossEcosystemEdges must be a boolean");
  }

  if (config.markdownOnly !== false) {
    if (config.markdownOnly === true) {
      config.markdownOnly = { exclude: [] };
    } else if (!isObject(config.markdownOnly)) {
      fail("markdownOnly must be false, true or { exclude: [globs] }");
    } else {
      if (strict) {
        onlyKeys(config.markdownOnly, ["exclude"], "markdownOnly");
      }
      config.markdownOnly = {
        exclude: globList(optionalList(config.markdownOnly, "exclude", strict), "markdownOnly.exclude"),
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
    if (strict) {
      onlyKeys(config.remerge, ["workflow"], "remerge");
    }
  }

  if (config.mergeQueue !== false) {
    // New in 1.5.0, so held to the schema whether or not the config has a version.
    const queue = config.mergeQueue;
    if (!isObject(queue) || !MERGE_QUEUE_PLANS.includes(queue.plan)) {
      fail(`mergeQueue must be false or { "plan": ${MERGE_QUEUE_PLANS.map((p) => `"${p}"`).join(" or ")} }`);
    }
    onlyKeys(queue, ["plan"], "mergeQueue");
    config.mergeQueue = { plan: queue.plan };
  }

  if (config.draft !== false) {
    // New in 1.6.0, so held to the schema whether or not the config has a version.
    const draft = config.draft;
    if (!isObject(draft) || !Object.hasOwn(draft, "jobs")) {
      fail('draft must be false or { "jobs": [planned job ids] }');
    }
    onlyKeys(draft, ["jobs"], "draft");
    if (jobIdList(draft.jobs, "draft.jobs").length === 0) {
      fail("draft.jobs must name at least one planned job");
    }
    config.draft = { jobs: [...draft.jobs] };
  }

  if (!config.release || typeof config.release !== "object" || (strict && Array.isArray(config.release))) {
    fail("release must be { jobs: [job ids] }");
  }
  if (strict) {
    onlyKeys(config.release, ["jobs"], "release");
  }
  config.release = { jobs: jobIdList(optionalList(config.release, "jobs", strict), "release.jobs") };

  if (config.manual !== false) {
    const manual = config.manual;
    if (!isObject(manual)) {
      fail("manual must be false or an object");
    }
    if (strict) {
      onlyKeys(manual, ["event", "jobs", "pinnedSha"], "manual");
      if (Object.hasOwn(manual, "pinnedSha") && typeof manual.pinnedSha !== "boolean") {
        fail("manual.pinnedSha must be a boolean");
      }
    }
    config.manual = {
      event: strict && Object.hasOwn(manual, "event") ? manual.event : (manual.event ?? "workflow_dispatch"),
      jobs: jobIdList(optionalList(manual, "jobs", strict), "manual.jobs"),
      pinnedSha: manual.pinnedSha === true,
    };
    if (typeof config.manual.event !== "string" || (strict && config.manual.event === "")) {
      fail("manual.event must be an event name");
    }
  }

  if (strict) {
    if (!isObject(config.lint)) {
      fail("lint must be { ignore: { rule: [workflow globs] } }");
    }
    onlyKeys(config.lint, ["ignore"], "lint");
  }
  const ignore = strict ? optionalObject(config.lint, "ignore") : (config.lint?.ignore ?? {});
  if (!isObject(ignore)) {
    fail("lint.ignore must be an object of rule → workflow globs");
  }
  for (const [rule, patterns] of Object.entries(ignore)) {
    globList(patterns, `lint.ignore.${rule}`);
  }
  config.lint = { ignore };

  // New with R14's kinds (#27), so held to the schema whether or not the config has a version: the
  // directories the database-migration and adr kinds may change. Unset, those kinds have no paths.
  if (!Array.isArray(config.migrationDirectories)) {
    fail("migrationDirectories must be a list of directories");
  }
  config.migrationDirectories = config.migrationDirectories.map((dir, index) =>
    directory(dir, `migrationDirectories[${index}]`)
  );
  if (config.adrDirectory !== null) {
    directory(config.adrDirectory, "adrDirectory");
  }
  Object.defineProperty(config, LEGACY, { value: !strict });

  return config;
}

/** The rules across fields that no JSON Schema can express. Returns the config, or throws. */
function checkJobRules(config) {
  const adapters = new Set();
  config.components.forEach(({ adapter, include }, index) => {
    const where = `components[${index}]`;
    if (adapters.has(adapter)) {
      fail(`${where}: the ${adapter} adapter is listed twice`);
    }
    adapters.add(adapter);
    for (const pattern of include) {
      const parsed = parsePattern(pattern);
      if (parsed.unsupported || parsed.literal === null) {
        fail(`${where}.include has a pattern ci-kit can't read: use <dir>, <dir>/* or <dir>/**`);
      }
    }
  });
  if (Object.values(config.jobs).filter(({ workspaces }) => workspaces.includes("*")).length > 1) {
    fail('only one job may claim the "*" workspace');
  }
  // The draft profile: planned jobs only, since the plan decides each of them on a draft.
  const profile = new Set();
  for (const job of config.draft ? config.draft.jobs : []) {
    if (profile.has(job)) {
      fail(`draft.jobs: job "${job}" is listed twice`);
    }
    profile.add(job);
    if (!Object.hasOwn(config.jobs, job)) {
      fail(`draft.jobs names "${job}", which isn't a planned job in jobs`);
    }
  }
  for (const job of config.manual ? config.manual.jobs : []) {
    if (!config.release.jobs.includes(job)) {
      fail(`manual.jobs names "${job}", which isn't in release.jobs`);
    }
  }
  const seen = new Map();
  for (const [group, names] of [
    ["jobs", Object.keys(config.jobs)],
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

/** The largest config file ci-kit reads from a checkout. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * The text of the config at `path` in the checkout at `root`. The path must be a plain path
 * inside the repository (`repositoryPath`), and the file is read as the component reader reads a
 * manifest: a symbolic link anywhere on the path, a file that isn't regular or one larger than
 * `MAX_CONFIG_BYTES` can't be read, so a pull request can't point its config outside the
 * checkout, at a device or at a FIFO. Throws when it can't be read or isn't there.
 */
export function readConfigText(root, path = DEFAULT_CONFIG_PATH) {
  let text;
  try {
    text = readCheckoutFile(root, repositoryPath(path), { maxBytes: MAX_CONFIG_BYTES });
  } catch (error) {
    fail(`cannot read ${path} (${error.code ?? error.message.replace(/^ci-kit config: /, "")})`);
  }
  if (text === null) {
    fail(`cannot read ${path} (ENOENT)`);
  }
  return text;
}

/** Reads and validates the configuration at `path`, relative to `root`. */
export function loadConfig(root, path = DEFAULT_CONFIG_PATH) {
  return parseConfig(readConfigText(root, path), path);
}

const PATH_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * The config's workflow as a path to read from the checkout, or a thrown error. Unlike
 * `repositoryPath`, it never reaches git or a URL, so any name GitHub accepts for a workflow file
 * is kept (a space, say): only a leading `./` is dropped, and an empty, absolute or backslashed
 * path, a `.` or `..` segment or a control character is refused. The reader checks links and
 * size (#134 review).
 */
export function workflowPath(path) {
  const clean = String(path ?? "").replace(/^(\.\/)+/, "");
  const segments = clean.split("/");
  if (
    clean === "" ||
    clean.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(clean) ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    fail("the config's workflow must be a path inside the repository, such as .github/workflows/ci.yml");
  }
  return clean;
}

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
