/**
 * `ci-kit generate` (#20, R7): the planned workflow (`ci.yml`) from the config and the repository's
 * manifests, wired the way templates/.github/workflows/ci.yml is, so the wiring `ci-kit lint`
 * checks is right by construction:
 *
 * - the plan job exposes `mode`, `evidence` and one output per planned job, and runs nothing but
 *   actions/checkout before `ci-kit/plan` with `config-source: base`;
 * - an always-run job runs whenever the plan didn't succeed, and skips a Markdown-only plan;
 * - a planned job fails open: it runs unless the plan succeeded and said `false`;
 * - a release job runs on a ready pull request into a full branch;
 * - with `manual`, a workflow_dispatch trigger (a required `sha` input under pinnedSha, passed to
 *   the result step), each release job manual.jobs names also runs on a manual run, and each
 *   manual run is its own concurrency group (#169); `remerge`, ignored since 1.3.2, gets a note;
 * - the result job runs `always()`, needs every job and judges with `config-source: base` and
 *   `plan-evidence: recompute`.
 *
 * Every third-party action comes from the reviewed pin table (src/action-pins.json), and ci-kit's
 * own actions are pinned to this ci-kit's release tag (`OWN_TAG`); nothing is resolved over the
 * network. A planned job runs the `test` command the ecosystem adapters (`adapter/v1`) find
 * for each component it selects. A component without one, a job that selects only paths, and a
 * job ci-kit can't know the commands of (an always-run or release job other than
 * `workflow-rules`) get a step that fails with a message saying what to put there, never a step
 * that passes without testing anything.
 *
 * Without a config, generate derives one from discovery (`ci-kit discover`): the adapters of the
 * ecosystems it finds, a planned job per component name and the `workflow-rules` always-run job.
 * That config is written alongside the workflow, and the workflow is generated from its text, so
 * a second run, which reads the config it wrote, generates the same bytes.
 *
 * Output is deterministic: jobs sorted within each group, components by directory, no timestamp.
 * A dry run is the default: it prints a new file, or the diff against an existing one. `--write`
 * creates the files that are absent and never overwrites one: when a file exists with other
 * content, it writes nothing and exits 1.
 *
 * It follows the convention commands' rules (src/cli.mjs): strict arguments, `--json` with the
 * contract id `ci-kit.generate/v1`, exit 0 ok, 1 findings, 2 usage, 3 configuration, 4 environment
 * or I/O, and the shared writer's guarantees (applyWrites: a trusted checkout, #82). Unlike
 * `init`, it previews by default and has no flag that replaces a file.
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { ADAPTER_IDS, checkoutReader, scanAdapter } from "./adapters/index.mjs";
import { MAX_MANIFEST_BYTES } from "./adapters/reader.mjs";
import { commandTool } from "./adapters/node.mjs";
import { isPlainDir } from "./adapters/patterns.mjs";
import {
  EXIT,
  STDIO,
  applyWrites,
  contractOf,
  jsonText,
  parseArgs,
  planWrite,
  printable,
  usageText,
  writeTarget,
} from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, MAX_CONFIG_BYTES, parseConfig, repositoryPath } from "./config.mjs";
import { discoverRepository } from "./discover.mjs";
import { loadSchema } from "./json-schema.mjs";
import { lintWorkflow } from "./lint.mjs";
import { CI_KIT_REPOSITORY, OWN_TAG } from "./pins.mjs";
import { readWorkspaces } from "./workspaces.mjs";

export const CONTRACT = contractOf("generate");
export const GENERATE_USAGE = usageText(
  "ci-kit generate [--root <dir>] [--config <path>] [--write] [--dry-run] [--json]"
);

/** The always-run job generate knows the steps of: the merge-conflict check and `ci-kit lint`. */
export const WORKFLOW_RULES_JOB = "workflow-rules";

/** The only manual event generate writes: the one with inputs, where the `sha` input comes from. */
const MANUAL_EVENT = "workflow_dispatch";

export const PIN_TABLE = join(import.meta.dirname, "action-pins.json");
// The `$schema` a derived config names: the config schema's own `$id`, so the URL has one source.
const configSchemaId = () => loadSchema("ci-kit.config.v1.json").$id;

/** Job ids the plan job's outputs already use: a planned job by one of these names would collide. */
const RESERVED_OUTPUTS = ["evidence", "mode"];

/** An error with the exit code it means. */
class GenerateError extends Error {
  constructor(message, exit) {
    super(message);
    this.exit = exit;
  }
}
const configError = (message) => new GenerateError(message, EXIT.config);

const ACTION = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const COMMENT = /^[\x21-\x7e][\x20-\x7e]*$/;

/**
 * The pin table: action → { sha, comment }. Every entry must be a plain action path, a full
 * lowercase commit SHA and a one-line printable comment; anything else throws.
 */
export function loadPins(text = readFileSync(PIN_TABLE, "utf8")) {
  const table = JSON.parse(text);
  const actions = table?.actions;
  if (!actions || typeof actions !== "object" || Array.isArray(actions)) {
    throw new Error("the pin table has no actions object");
  }
  const pins = {};
  for (const [action, pin] of Object.entries(actions)) {
    const plain = ACTION.test(action) && action.split("/").every((segment) => segment !== "." && segment !== "..");
    if (!plain || !FULL_SHA.test(pin?.sha ?? "") || !COMMENT.test(pin?.comment ?? "")) {
      throw new Error(`the pin table's entry for ${JSON.stringify(action)} isn't an action, a full SHA and a comment`);
    }
    pins[action] = Object.freeze({ sha: pin.sha, comment: pin.comment });
  }
  return Object.freeze(pins);
}

/**
 * `<action>@<sha> # <comment>`, from the pin table; an action it lacks throws. ci-kit's own
 * actions are `alipajand/ci-kit/<name>@<this release's tag>`, an immutable tag lint takes as pinned.
 */
function usesOf(pins, action) {
  if (action.startsWith(`${CI_KIT_REPOSITORY}/`)) {
    return `${action}@${OWN_TAG}`;
  }
  const pin = pins[action];
  if (!pin) {
    throw new Error(`the pin table has no entry for ${action}`);
  }
  return `${action}@${pin.sha} # ${pin.comment}`;
}

// A name or directory generate writes into a step name or an error message: a plain word, so it
// can't end a YAML scalar, start a comment, or reach a shell or an expression.
const SAFE_WORD = /^[A-Za-z0-9@/._:+-]+$/;
// A command line generate writes into a `run:` block: printable ASCII, no leading space, and no
// `${{`, which the runner would evaluate as an expression.
const SAFE_COMMAND = /^[\x21-\x7e][\x20-\x7e]*$/;
const safeCommand = (command) => typeof command === "string" && SAFE_COMMAND.test(command) && !command.includes("${{");
// A branch name generate writes into a trigger filter and an expression: no glob character, no
// quote.
const SAFE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/;
// A directory generate passes to an adapter as a literal include: one the adapters read as a
// literal directory (src/adapters/patterns.mjs isPlainDir), so their own segment rule decides,
// not a narrower copy of it. No glob character, no `!`, no `.` or `..` segment.
const literalDir = (dir) => dir !== "" && isPlainDir(dir);
// A config path generate writes as an action input: a plain relative path.
const SAFE_PATH = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;

const dirLabel = (dir) => (dir === "" ? "." : dir);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** A component's directory for a step name: itself when it's a plain word, else a placeholder. */
const stepDir = (component) => (SAFE_WORD.test(dirLabel(component.dir)) ? dirLabel(component.dir) : "a component");

/**
 * How a component is named in a message: `the <ecosystem> component at <dir>`, with its name when
 * that differs from the directory. A directory or name that isn't a plain word is left out.
 */
function describe(component) {
  const dir = dirLabel(component.dir);
  const at = component.dir === "" ? " at the root" : SAFE_WORD.test(dir) ? ` at ${dir}` : "";
  const name = SAFE_WORD.test(component.name) && component.name !== dir ? ` (${component.name})` : "";
  return `the ${component.ecosystem} component${at}${name}`;
}

/**
 * The components the plan selects jobs by, as generate reads them in the checkout: the config's
 * `workspaces` (package.json workspaces, with the node adapter's commands for their directories)
 * and each adapter in `components`. Each is { ecosystem, name, dir, test } with `test` the
 * adapter's test command or null. Also returns the adapters' unknowns, by ecosystem.
 */
export function readInventory(root, config) {
  const reader = checkoutReader(root);
  const components = [];
  const unknown = [];
  if (config.workspaces.length > 0) {
    let workspaces;
    try {
      workspaces = readWorkspaces(root, config.workspaces);
    } catch (error) {
      throw configError(`can't read the config's workspaces (${error.message})`);
    }
    // A workspace only the config names (the root manifest doesn't declare it) is one the node
    // adapter finds only when it's included, so the scan includes every workspace directory.
    const include = workspaces.map(({ dir }) => dir).filter(literalDir);
    const { commands } = scanAdapter("node", reader, { include });
    for (const { name, dir } of workspaces) {
      components.push({ ecosystem: "node", name, dir, test: commands[dir]?.test ?? null });
    }
  }
  for (const { adapter, include } of config.components) {
    const scan = scanAdapter(adapter, reader, { include });
    for (const { name, dir } of scan.components) {
      components.push({ ecosystem: adapter, name, dir, test: scan.commands[dir]?.test ?? null });
    }
    if (scan.unknown.length > 0) {
      unknown.push({ ecosystem: adapter, count: scan.unknown.length });
    }
  }
  // A component found twice (a config workspace and an adapter include) keeps a known command.
  const byKey = new Map();
  for (const component of components) {
    const key = `${component.ecosystem}\0${component.dir}\0${component.name}`;
    const first = byKey.get(key);
    if (!first || (first.test === null && component.test !== null)) {
      byKey.set(key, component);
    }
  }
  const unique = [...byKey.values()];
  unique.sort((a, b) => compare(a.dir, b.dir) || compare(a.ecosystem, b.ecosystem) || compare(a.name, b.name));
  return { components: unique, unknown, nodeManager: commandTool(reader) };
}

/**
 * `test-<dir>` as a job id, unique among `taken`: the directory lowercased, runs of other
 * characters as `-`, `root` for the root, and `-2`, `-3`... after an id already taken.
 */
function jobIdOf(dir, taken) {
  const slug = dir
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = `test-${slug || "root"}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) {
    id = `${base}-${n}`;
  }
  taken.add(id);
  return id;
}

/**
 * A config for a repository that has none, from discovery: the adapters of the ecosystems it
 * found, a planned job per component name (`test-<dir>`, from the first directory with that
 * name), and the `workflow-rules` always-run job. Returns its text, one line per key and per job
 * in the template's style; throws a configuration error when there is nothing to plan.
 */
export function deriveConfig(root, discovery) {
  const adapters = [...new Set(discovery.ecosystems.map((item) => item.id))]
    .filter((id) => ADAPTER_IDS.includes(id))
    .sort(compare);
  if (adapters.length === 0) {
    throw configError(
      `no ${DEFAULT_CONFIG_PATH}, and discovery found no ecosystem with an adapter: write the config's jobs first`
    );
  }
  // A component discovery found that an adapter's own scan doesn't (a Go module no go.work
  // names, a package no workspace declares) is kept as that adapter's include, so the config
  // generate writes, and every later run that reads it, plans the same components. Only an
  // include the adapter reads as a component, and that adds nothing it can't read, is kept.
  const reader = checkoutReader(root);
  const components = adapters.map((adapter) => {
    const scan = scanAdapter(adapter, reader, { withCommands: false });
    const found = new Set(scan.components.map(({ dir }) => dir));
    const candidates = [
      ...new Set(
        (discovery.components ?? [])
          .filter(({ ecosystem, dir }) => ecosystem === adapter && literalDir(dir) && !found.has(dir))
          .map(({ dir }) => dir)
      ),
    ].sort(compare);
    const include = candidates.filter((dir) => {
      const trial = scanAdapter(adapter, reader, { include: [dir], withCommands: false });
      return trial.unknown.length <= scan.unknown.length && trial.components.some((component) => component.dir === dir);
    });
    return { adapter, include };
  });
  const inventory = readInventory(root, { workspaces: [], components });
  // The inventory is sorted by directory, so a name's first component is its lowest directory.
  const taken = new Set([WORKFLOW_RULES_JOB]);
  const jobs = new Map();
  for (const { name, dir } of inventory.components) {
    if (name !== "*" && ![...jobs.values()].includes(name)) {
      jobs.set(jobIdOf(dir, taken), name);
    }
  }
  if (jobs.size === 0) {
    throw configError(`no ${DEFAULT_CONFIG_PATH}, and the adapters (${adapters.join(", ")}) found no component`);
  }
  const list = (items) => `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;
  const entry = ({ adapter, include }) =>
    include.length === 0
      ? JSON.stringify(adapter)
      : `{ "adapter": ${JSON.stringify(adapter)}, "include": ${list(include)} }`;
  const ids = [...jobs.keys()].sort(compare);
  return [
    "{",
    `  "$schema": ${JSON.stringify(configSchemaId())},`,
    '  "version": 1,',
    '  "workflow": ".github/workflows/ci.yml",',
    '  "fullBranches": ["main"],',
    `  "components": [${components.map(entry).join(", ")}],`,
    '  "jobs": {',
    ...ids.map(
      (id, index) =>
        `    ${JSON.stringify(id)}: { "workspaces": ${list([jobs.get(id)])} }${index < ids.length - 1 ? "," : ""}`
    ),
    "  },",
    `  "alwaysRun": ${list([WORKFLOW_RULES_JOB])}`,
    "}",
    "",
  ].join("\n");
}

/** The components a job's `workspaces` selector names, as the plan matches them. */
function selected(config, inventory, selector) {
  const named = new Set(Object.values(config.jobs).flatMap((other) => other.workspaces.filter((name) => name !== "*")));
  const picks = [];
  const missing = [];
  for (const name of selector.workspaces) {
    const found =
      name === "*"
        ? inventory.components.filter((component) => !named.has(component.name))
        : inventory.components.filter((component) => component.name === name);
    if (found.length === 0) {
      missing.push(name);
    }
    picks.push(...found);
  }
  const unique = [...new Set(picks)].sort(
    (a, b) => compare(a.dir, b.dir) || compare(a.ecosystem, b.ecosystem) || compare(a.name, b.name)
  );
  return { components: unique, missing };
}

// --- YAML -----------------------------------------------------------------------------------

/** A step that fails with `message`: the generated workflow never passes what it couldn't write. */
function failingStep(name, message) {
  return [`      - name: ${name}`, "        run: |", `          echo "::error::${message}"`, "          exit 1"];
}

const checkoutStep = (pins, fetchDepth = null) => [
  "      - name: Checkout repository",
  `        uses: ${usesOf(pins, "actions/checkout")}`,
  "        with:",
  "          persist-credentials: false",
  ...(fetchDepth ? [`          fetch-depth: 0 # ${fetchDepth}`] : []),
];

// A package the node adapter runs in its own directory, outside the root's workspaces: it has its
// own lockfile, so it's installed there.
const OWN_DIR = { npm: /^npm --prefix (.+) run [\w:-]+$/, pnpm: /^pnpm --dir (.+) run [\w:-]+$/ };
const LOCKFILES = { npm: ["package-lock.json", "npm-shrinkwrap.json"], pnpm: ["pnpm-lock.yaml"] };
const INSTALL = { npm: "npm ci", pnpm: "pnpm install --frozen-lockfile" };
const IN_DIR = { npm: "--prefix", pnpm: "--dir" };

/**
 * The steps that set up a JavaScript toolchain for `manager` and install the dependencies of
 * `components`, with any notes: one install at the root for the root's workspaces, and one in
 * each directory the adapter runs a package in on its own.
 */
function nodeSetup(pins, manager, root, components) {
  const steps = [
    [
      "      - name: Set up Node.js",
      `        uses: ${usesOf(pins, "actions/setup-node")}`,
      "        with:",
      "          node-version: 24",
      "          package-manager-cache: false # no dependency cache: nothing restored can poison a build",
    ],
  ];
  const notes = [];
  if (!INSTALL[manager]) {
    steps.push(
      failingStep(
        "Install dependencies (not generated)",
        `ci-kit generate has no reviewed install step for ${manager}. Replace this step with one that installs the dependencies.`
      )
    );
    notes.push(`${manager}: no reviewed install step; the generated one fails until you replace it`);
    return { steps, notes };
  }
  const own = new Map();
  let atRoot = false;
  for (const component of components) {
    const match = component.test !== null && safeCommand(component.test) && OWN_DIR[manager].exec(component.test);
    if (match && component.dir !== "") {
      own.set(component.dir, match[1]);
    } else {
      atRoot = true;
    }
  }
  const lockless = (dir) => !LOCKFILES[manager].some((file) => existsSync(join(root, dir, file)));
  const lines = [];
  if (atRoot) {
    lines.push(INSTALL[manager]);
    if (lockless("")) {
      notes.push(`there is no ${LOCKFILES[manager][0]} at the root: ${INSTALL[manager]} fails until one is committed`);
    }
  }
  for (const [dir, quoted] of [...own].sort(([a], [b]) => compare(a, b))) {
    lines.push(`${INSTALL[manager]} ${IN_DIR[manager]} ${quoted}`);
    if (lockless(dir)) {
      notes.push(
        `there is no ${LOCKFILES[manager][0]} in ${SAFE_WORD.test(dir) ? dir : "a package's directory"}: its install fails until one is committed`
      );
    }
  }
  const run = [...(manager === "pnpm" ? ["corepack enable"] : []), ...lines];
  steps.push([
    "      - name: Install dependencies",
    // A block scalar even for one command: a quoted directory such as 'tools/cli: beta' is not a
    // plain YAML scalar.
    "        run: |",
    ...run.map((line) => `          ${line}`),
  ]);
  return { steps, notes };
}

// The tool a test command starts with, when the runner image doesn't have it: the setup step
// generate writes before the tests. Each action is in the reviewed pin table; Poetry, which has
// no first-party action, is installed with the image's pipx at a fixed version.
const POETRY_VERSION = "2.5.2";
const TOOL_SETUP = [
  {
    tool: /^uv /,
    step: (pins) => [
      "      - name: Set up uv",
      `        uses: ${usesOf(pins, "astral-sh/setup-uv")}`,
      "        with:",
      "          enable-cache: false # no dependency cache: nothing restored can poison a build",
    ],
  },
  {
    tool: /^poetry /,
    step: () => ["      - name: Set up Poetry", "        run: |", `          pipx install poetry==${POETRY_VERSION}`],
  },
  {
    tool: /^(?:BUNDLE_GEMFILE=\S+ )?bundle /,
    step: () => [
      "      - name: Set up Bundler",
      "        # Install the bundles outside the system gems, which only root can write.",
      "        run: |",
      '          bundle config set --global path "$RUNNER_TEMP/bundle"',
    ],
  },
  {
    tool: /^terraform /,
    step: (pins) => [
      "      - name: Set up Terraform",
      `        uses: ${usesOf(pins, "hashicorp/setup-terraform")}`,
      "        with:",
      "          terraform_wrapper: false",
    ],
  },
  {
    tool: /^tofu /,
    step: (pins) => [
      "      - name: Set up OpenTofu",
      `        uses: ${usesOf(pins, "opentofu/setup-opentofu")}`,
      "        with:",
      "          tofu_wrapper: false",
    ],
  },
];

// What a test command needs installed first, in its own directory: a Poetry project's
// environment, a bundle (with the command's BUNDLE_GEMFILE).
const PREPARE = [
  [/^poetry -C (.+?) run /, (match) => `poetry -C ${match[1]} install`],
  [/^((?:BUNDLE_GEMFILE=\S+ )?)bundle exec /, (match) => `${match[1]}bundle install`],
];
const prepareOf = (command) =>
  PREPARE.flatMap(([pattern, line]) => {
    const match = pattern.exec(command);
    return match ? [line(match)] : [];
  });

/** A planned job's steps: checkout, toolchain setup, then one test step per component. */
function plannedSteps(pins, config, inventory, root, id) {
  const selector = config.jobs[id];
  const notes = [];
  const steps = [checkoutStep(pins)];
  if (selector.workspaces.length === 0) {
    steps.push(
      failingStep(
        "Job commands (not generated)",
        `Job ${id} selects paths only, so ci-kit generate doesn't know what it runs. Replace this step with its commands.`
      )
    );
    notes.push(`${id}: selects paths only; its step fails until you replace it with the job's commands`);
    return { steps, notes };
  }
  const { components, missing } = selected(config, inventory, selector);
  const ecosystems = [...new Set(components.map((component) => component.ecosystem))].sort(compare);
  if (ecosystems.includes("node")) {
    const node = components.filter((component) => component.ecosystem === "node");
    const setup = nodeSetup(pins, inventory.nodeManager, root, node);
    steps.push(...setup.steps);
    notes.push(...setup.notes.map((note) => `${id}: ${note}`));
  }
  const runnable = components.filter((component) => component.test !== null && safeCommand(component.test));
  for (const { tool, step } of TOOL_SETUP) {
    if (runnable.some((component) => component.ecosystem !== "node" && tool.test(component.test))) {
      steps.push(step(pins));
    }
  }
  // Terraform and OpenTofu come from their setup steps; the others from the runner image.
  const others = ecosystems.filter((ecosystem) => ecosystem !== "node" && ecosystem !== "terraform");
  const commandSteps = [];
  if (others.length > 0) {
    commandSteps.push(
      `      # ${others.join(", ")}: the runner image's toolchain. Add a setup step pinned by SHA to choose its version.`
    );
  }
  const written = new Set();
  const prepared = new Set();
  for (const component of components) {
    if (component.test !== null && safeCommand(component.test)) {
      if (written.has(component.test)) {
        continue;
      }
      written.add(component.test);
      const before = prepareOf(component.test).filter((line) => !prepared.has(line) && safeCommand(line));
      for (const line of before) prepared.add(line);
      steps.push([
        ...commandSteps.splice(0),
        `      - name: Test ${stepDir(component)}`,
        "        run: |",
        ...[...before, component.test].map((line) => `          ${line}`),
      ]);
      continue;
    }
    const why =
      component.test === null
        ? `found no test command for ${describe(component)}`
        : `won't write the test command of ${describe(component)} into a workflow (it isn't one line of plain text)`;
    steps.push([
      ...commandSteps.splice(0),
      ...failingStep(
        `Test ${stepDir(component)} (not generated)`,
        `ci-kit generate ${why}. Replace this step with the component's tests.`
      ),
    ]);
    notes.push(`${id}: ci-kit generate ${why}; its step fails until you replace it`);
  }
  for (const name of missing) {
    const what =
      name === "*"
        ? "No component is left for the catch-all selector (every other job names them all)"
        : `No component is named ${SAFE_WORD.test(name) ? name : "like a workspace this job selects"}`;
    steps.push(
      failingStep(
        "Test command (not generated)",
        `${what}, so ci-kit generate has nothing to test for it. Fix the config or replace this step.`
      )
    );
    notes.push(`${id}: n${what.slice(1)}; its step fails until you fix the config or replace it`);
  }
  return { steps, notes };
}

const stepLines = (steps) => steps.flatMap((step, index) => (index === 0 ? step : ["", ...step]));

const needsLine = (needs) => (needs.length === 1 ? `    needs: ${needs[0]}` : `    needs: [${needs.join(", ")}]`);

/** The workflow text for `config`, with the notes for what it couldn't write. */
export function renderWorkflow({ config, configPath, inventory, pins, root }) {
  const plan = config.planJob;
  const always = [...config.alwaysRun].sort(compare);
  const planned = Object.keys(config.jobs).sort(compare);
  // A draft profile (#23) is wired as the template wires it: the plan job runs on a draft too, and
  // each profile job follows the plan there (the plan selects exactly the profile on a draft). Lint
  // checks both (`draft-profile`). Without one, a draft runs nothing but CI result, which fails it.
  const profile = new Set(config.draft ? config.draft.jobs : []);
  const release = [...config.release.jobs].sort(compare);
  const notes = [];
  const types = ["opened", "synchronize", "reopened", "ready_for_review", "converted_to_draft"];
  if (config.fullLabels.length > 0) {
    types.push("labeled", "unlabeled");
  }
  const branches = config.fullBranches;
  // A manual entry point (the config's `manual`, RULES.md rule 21): a workflow_dispatch trigger,
  // with a `sha` input under pinnedSha that CI result checks against the run's commit, and the
  // release jobs manual.jobs names run on it. checkSupported refuses any other event.
  const manual = config.manual || null;
  const manualJobs = new Set(manual ? manual.jobs : []);
  if (!SAFE_PATH.test(configPath)) {
    throw configError("the config path has a character generate won't write into an action input");
  }
  // The actions read .github/ci-kit.json unless told otherwise: another config is passed to each.
  const configInput = configPath === DEFAULT_CONFIG_PATH ? [] : [`          config: ${configPath}`];
  const lines = [
    "name: CI",
    "",
    `# Generated by \`ci-kit generate\` from ${configPath} and the repository's manifests, wired the`,
    '# way templates/.github/workflows/ci.yml is. Make "CI result" the only required check: it fails',
    '# unless every job ran as the plan required. A step whose name ends in "(not generated)" fails on',
    "# purpose: replace it with the job's commands. The alipajand/ci-kit actions are pinned to the",
    "# release tag of the ci-kit that generated this file (immutable; ci-kit upgrade moves them).",
    "on:",
    "  pull_request:",
    `    types: [${types.join(", ")}]`,
    "  merge_group:",
    "    types: [checks_requested]",
    // No full branch: no push is planned in full, and an empty branch filter isn't valid.
    ...(branches.length > 0 ? ["  push:", `    branches: [${branches.join(", ")}]`] : []),
    ...(manual ? manualTrigger(manual, config.workflow) : []),
    "",
    "permissions:",
    "  contents: read",
    "",
    ...(manual
      ? [
          "# A newer push cancels a pull request's older run; a push and each merge queue entry are grouped",
          "# by their commit, and each manual run is its own group, so a later merge, queue entry or manual",
          "# run never cancels, or replaces while pending, an earlier one's run.",
          "concurrency:",
          "  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'workflow_dispatch' && format('manual-{0}', github.run_id) || github.sha }}",
        ]
      : [
          "# A newer push cancels a pull request's older run; a push and each merge queue entry are grouped",
          "# by their commit, so a later merge or queue entry never cancels an earlier one's run.",
          "concurrency:",
          "  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.sha }}",
        ]),
    "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    "",
    "jobs:",
    `  ${plan}:`,
    "    name: Change impact",
    ...(profile.size > 0
      ? ["    # Runs on a draft too: its plan selects the draft profile's jobs."]
      : ["    if: github.event.pull_request.draft != true"]),
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 5",
    "    permissions:",
    "      contents: read",
    "      pull-requests: read # the merge-conflict check",
    "    outputs:",
    "      mode: ${{ steps.plan.outputs.mode }}",
    "      evidence: ${{ steps.plan.outputs.evidence }} # what the plan saw, for CI result's plan-evidence check",
    ...planned.map((id) => `      ${id}: \${{ fromJSON(steps.plan.outputs.jobs)['${id}'] }}`),
    "    steps:",
    ...stepLines([
      checkoutStep(pins, "the plan diffs against the base and inspects merges"),
      [
        "      - name: Plan the jobs",
        "        id: plan",
        `        uses: ${usesOf(pins, "alipajand/ci-kit/plan")}`,
        "        with:",
        "          # Read the config from the pull request's base commit, so a pull request can't edit the",
        "          # policy that plans it. CI result must use the same source.",
        "          config-source: base",
        ...configInput,
      ],
    ]),
  ];

  const job = (id, header, steps) => lines.push("", `  ${id}:`, ...header, "    steps:", ...stepLines(steps));
  const draft = "github.event.pull_request.draft != true";
  // A profile job: on a draft it runs only when the plan succeeded, and then as the plan says.
  const followsPlan = `(${draft} || needs.${plan}.result == 'success')`;

  for (const id of always) {
    const header = [
      ...(id === WORKFLOW_RULES_JOB ? ["    name: Workflow rules"] : []),
      `    needs: ${plan}`,
      `    if: \${{ !cancelled() && ${draft} && (needs.${plan}.result != 'success' || needs.${plan}.outputs.mode != 'markdown') }}`,
      "    runs-on: ubuntu-24.04",
      `    timeout-minutes: ${id === WORKFLOW_RULES_JOB ? 10 : 20}`,
      "    permissions:",
      "      contents: read",
      ...(id === WORKFLOW_RULES_JOB ? ["      pull-requests: read # the merge-conflict check"] : []),
    ];
    if (id === WORKFLOW_RULES_JOB) {
      job(id, header, [
        checkoutStep(pins),
        [
          "      - name: Merge conflict",
          "        if: github.event_name == 'pull_request'",
          `        uses: ${usesOf(pins, "alipajand/ci-kit/merge-conflict")}`,
        ],
        [
          "      - name: Workflow rules",
          `        uses: ${usesOf(pins, "alipajand/ci-kit/lint")}`,
          ...(configInput.length > 0 ? ["        with:", ...configInput] : []),
        ],
      ]);
    } else {
      job(id, header, [
        checkoutStep(pins),
        failingStep(
          "Job commands (not generated)",
          `ci-kit generate doesn't know what always-run job ${id} runs. Replace this step with its commands.`
        ),
      ]);
      notes.push(`${id}: an always-run job generate doesn't know the commands of; its step fails until you replace it`);
    }
  }

  for (const id of planned) {
    const { steps, notes: more } = plannedSteps(pins, config, inventory, root, id);
    notes.push(...more);
    job(
      id,
      [
        `    needs: ${plan}`,
        `    if: \${{ !cancelled() && ${profile.has(id) ? followsPlan : draft} && (needs.${plan}.result != 'success' || needs.${plan}.outputs.${id} != 'false') }}`,
        "    runs-on: ubuntu-24.04",
        "    timeout-minutes: 20",
      ],
      steps
    );
  }

  // No full branch: a release job never runs (an empty `()` isn't an expression). checkSupported
  // refuses that with release jobs; renderWorkflow still writes a valid expression for it.
  const base =
    branches.length === 0
      ? "false"
      : branches.length === 1
        ? `github.base_ref == '${branches[0]}'`
        : `(${branches.map((branch) => `github.base_ref == '${branch}'`).join(" || ")})`;
  // A manual run counts only from a full branch. Its CI result check lands on the commit it tested,
  // under the same name as a pull request's, and a name-based required check can't tell the two
  // apart: a passing manual verdict (other release jobs skipped) on an open pull request's head
  // would stand in for the pull request's, which requires them. A feature branch is such a head,
  // so from any branch but a full one the manual jobs skip and CI result fails, which blocks. A full
  // branch's tip heads a pull request only between two full branches (a promotion or back-merge):
  // with more than one full branch that overlap remains, and generate says so in a note.
  const fromFull =
    branches.length === 0
      ? "false"
      : branches.length === 1
        ? `github.ref == 'refs/heads/${branches[0]}'`
        : `(${branches.map((branch) => `github.ref == 'refs/heads/${branch}'`).join(" || ")})`;
  for (const id of release) {
    const needs = always.length > 0 ? always : [plan];
    const succeeded = always.map((need) => ` && needs.${need}.result == 'success'`).join("");
    // A release job manual.jobs names runs on a manual run too; CI result requires it there and
    // requires every other release job to be skipped, which their pull_request guard does.
    const onManual = manualJobs.has(id);
    const when = onManual
      ? `((github.event_name == 'pull_request' && ${draft} && ${base}) || (github.event_name == '${MANUAL_EVENT}' && ${fromFull}))`
      : `github.event_name == 'pull_request' && ${draft} && ${base}`;
    job(
      id,
      [
        onManual
          ? "    # A release job: a ready pull request into a full branch or a manual run from one, after the always-run jobs passed."
          : "    # A release job: a ready pull request into a full branch, after the always-run jobs passed.",
        needsLine(needs),
        `    if: \${{ !cancelled() && ${when}${succeeded} }}`,
        "    runs-on: ubuntu-24.04",
        "    timeout-minutes: 30",
      ],
      [
        checkoutStep(pins),
        failingStep(
          "Job commands (not generated)",
          `ci-kit generate doesn't know what release job ${id} runs. Replace this step with its commands.`
        ),
      ]
    );
    notes.push(`${id}: a release job generate doesn't know the commands of; its step fails until you replace it`);
  }

  job(
    config.resultJob,
    [
      "    name: CI result",
      "    if: always()",
      needsLine([plan, ...always, ...planned, ...release]),
      "    runs-on: ubuntu-24.04",
      "    timeout-minutes: 5",
      "    permissions:",
      "      contents: read",
    ],
    [
      [
        "      # The judge reads the config from the base commit and, with plan-evidence: recompute, replans",
        "      # from this checkout, so it needs the full history. Nothing of the checkout runs.",
        ...checkoutStep(pins, "the judge replans from its own checkout"),
      ],
      [
        "      - name: Check every job against the plan",
        `        uses: ${usesOf(pins, "alipajand/ci-kit/result")}`,
        "        with:",
        "          config-source: base",
        ...configInput,
        "          needs: ${{ toJSON(needs) }}",
        "          # The plan's evidence must name this run, commit and config, and select at least what",
        "          # the judge's own plan selects. A consistency check, not proof (docs/TRUST_MODEL.md).",
        "          plan-evidence: recompute",
        ...(manual?.pinnedSha
          ? [
              "          # A manual run's pinned commit: CI result fails unless it is the commit the run checked out.",
              "          sha: ${{ inputs.sha }} # empty on every other event",
            ]
          : []),
      ],
    ]
  );
  if (manual && manual.jobs.length > 0 && branches.length > 1) {
    notes.push(
      `a manual run from one full branch posts its CI result on that branch's tip, which also heads any open pull request from it into another full branch (${branches.join(", ")}): don't start one while such a pull request is open, or that pull request's required check can take the manual verdict`
    );
  }
  if (config.remerge) {
    notes.push(
      "the config sets remerge, which ci-kit ignores since 1.3.2 (GHSA-6w26-j475-gv7x): there is nothing to wire for it; remove the key"
    );
  }
  return { text: `${lines.join("\n")}\n`, notes };
}

/**
 * The manual entry point's trigger: workflow_dispatch, with the required `sha` input when the
 * config pins the commit (CI result's `sha`).
 */
function manualTrigger(manual, workflow) {
  const file = workflow.slice(workflow.lastIndexOf("/") + 1);
  const comment = [
    "  # A manual run (the config's manual): the plan selects every planned job, and it runs",
    manual.jobs.length > 0
      ? `  # the release jobs ${manual.jobs.join(", ")}; CI result requires every other release job to be skipped.`
      : "  # no release job; CI result requires every release job to be skipped.",
    ...(manual.jobs.length > 0
      ? [
          "  # Only a run from a full branch runs them: from another branch they skip and CI result fails,",
          "  # so a manual verdict can't stand in for a feature branch's pull request on the same commit.",
        ]
      : []),
  ];
  if (!manual.pinnedSha) {
    return [...comment, `  ${MANUAL_EVENT}:`];
  }
  return [
    ...comment,
    "  # Start it on the full branch whose tip is the commit to test, with that commit's full SHA:",
    `  # gh workflow run ${file} --ref <full branch> -f sha=<full commit SHA>`,
    `  ${MANUAL_EVENT}:`,
    "    inputs:",
    "      sha:",
    "        description: The full SHA of the commit to test, the tip of the branch the run starts on",
    "        required: true",
    "        type: string",
  ];
}

/** Refuses a config whose wiring generate doesn't write yet, or whose names it won't write. */
function checkSupported(config) {
  // A manual entry point on another event has no `sha` input to pin the commit with, and an
  // event name generate would have to write into a trigger and an expression: refused.
  if (config.manual && config.manual.event !== MANUAL_EVENT) {
    throw configError(
      `manual.event isn't ${MANUAL_EVENT}: generate writes the manual entry point only as a ${MANUAL_EVENT} trigger. Set "event": "${MANUAL_EVENT}", or write that part of the workflow by hand`
    );
  }
  if (!WORKFLOW_PATH.test(config.workflow)) {
    throw configError(`the config's workflow must be .github/workflows/<name>.yml for generate to write it`);
  }
  // Without a full branch a release job's guard is `false`, while on the pull request that adopts
  // ci-kit (no config on the base yet) CI result requires every job in `needs` to succeed: that
  // pull request could never pass. Refused, rather than loosen either side.
  if (config.release.jobs.length > 0 && config.fullBranches.length === 0) {
    throw configError(
      "release.jobs is set but fullBranches is empty: a release job would never run, and CI result requires every job on the pull request that adopts ci-kit, so it would fail. Name the branches release jobs run for in fullBranches, or adopt without release.jobs"
    );
  }
  for (const branch of config.fullBranches) {
    if (!SAFE_BRANCH.test(branch)) {
      throw configError("fullBranches has a name generate won't write into a trigger or an expression");
    }
  }
  // The runner keeps a job's outputs by name ignoring case: `Evidence` is `evidence`. A planned
  // job is a plan job output, so none may take a reserved output's name.
  for (const id of Object.keys(config.jobs)) {
    if (RESERVED_OUTPUTS.includes(id.toLowerCase())) {
      throw configError(
        `job ${id} has the name of a plan job output (${RESERVED_OUTPUTS.join(", ")}, in any case): rename it`
      );
    }
  }
  // Job ids, outputs and `needs` ignore case too: two jobs anywhere in the workflow that differ
  // only in case are one job. The validator checks only exact repeats.
  const ids = new Map();
  for (const [group, names] of [
    ["planJob", [config.planJob]],
    ["alwaysRun", config.alwaysRun],
    ["jobs", Object.keys(config.jobs)],
    ["release.jobs", config.release.jobs],
    ["resultJob", [config.resultJob]],
  ]) {
    for (const id of names) {
      const key = id.toLowerCase();
      const other = ids.get(key);
      if (other) {
        throw configError(
          `jobs ${other.id} (${other.group}) and ${id} (${group}) differ only in case, and a job's id ignores case: rename one`
        );
      }
      ids.set(key, { id, group });
    }
  }
}

/**
 * The config's text, or null when there is none. The config is the repository's own file: one
 * that is a symbolic link, sits below one, or isn't a regular file is refused (exit 4), never
 * read, so the workflow can't come from a policy outside the checkout.
 *
 * The check and the read are bound to one file: the file is opened without following a final
 * link, the path is checked again after the open, and the opened file must be the one both checks
 * saw (same device and inode). A path swapped in between is refused, not read. What's left: an
 * ancestor replaced and put back between the open and the second check isn't seen; Node has no
 * `openat` to walk the path one directory at a time. The open doesn't block, so a named pipe
 * swapped in is refused too. `between` runs after the first check (tests replace it).
 */
export function readConfigFile(root, path, { between = () => {} } = {}) {
  const unsafe = (error) => {
    if (error instanceof GenerateError) return error;
    if (error.code === "EUNSAFE" || error.code === "ELOOP") {
      const message = error.code === "ELOOP" ? `${path} became a symbolic link` : error.message;
      return new GenerateError(`generate reads only the repository's own config: ${message}`, EXIT.environment);
    }
    return new GenerateError(`can't read ${path} (${error.code ?? "error"})`, EXIT.environment);
  };
  // Identity is compared as bigints: a file id past 2^53 loses precision as a number (#106, P4).
  const check = () => {
    const stat = lstatSync(writeTarget(root, path), { bigint: true });
    if (!stat.isFile()) {
      throw new GenerateError(`${path} isn't a regular file`, EXIT.environment);
    }
    return stat;
  };
  let before;
  try {
    before = check();
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw unsafe(error);
  }
  between();
  let handle;
  try {
    // O_NONBLOCK: a path swapped for a named pipe opens at once instead of waiting for a writer,
    // and the descriptor check below refuses it.
    handle = openSync(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw unsafe(error);
  }
  try {
    const opened = fstatSync(handle);
    const id = fstatSync(handle, { bigint: true });
    const after = check();
    const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
    if (!opened.isFile() || !same(id, before) || !same(id, after)) {
      throw new GenerateError(`${path} changed while generate read it; run it again`, EXIT.environment);
    }
    // The plan, result and lint read the checkout's config to at most MAX_CONFIG_BYTES: one
    // larger is refused here too, so a workflow is never generated for a config they refuse.
    const tooLarge = () => new GenerateError(`${path} is larger than ${MAX_CONFIG_BYTES} bytes`, EXIT.environment);
    if (opened.size > MAX_CONFIG_BYTES) throw tooLarge();
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    for (
      let got;
      length < buffer.length && (got = readSync(handle, buffer, length, buffer.length - length, null)) > 0;
    ) {
      length += got;
    }
    if (length > MAX_CONFIG_BYTES) throw tooLarge();
    return buffer.toString("utf8", 0, length);
  } catch (error) {
    throw unsafe(error);
  } finally {
    closeSync(handle);
  }
}

/**
 * Throws a configuration error (exit 3) when generated `text` is larger than `limit` bytes, the
 * most the plan, result and lint read from a checkout: a file they'd refuse is never written.
 */
export function checkGeneratedSize(text, limit, what, remedy) {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > limit) {
    throw configError(
      `${what} would be ${bytes} bytes, more than the ${limit} ci-kit reads from a checkout: ${remedy}`
    );
  }
}

/**
 * Generates the files for the repository at `root`: { config: { path, source }, files: [{ path,
 * content }], notes }. `source` is `file` (the config was read) or `derived` (from discovery,
 * and then written too). Throws a GenerateError with its exit code.
 */
export function generateFiles(root, { configPath = DEFAULT_CONFIG_PATH, pins, discover = discoverRepository } = {}) {
  let path;
  try {
    path = repositoryPath(configPath);
  } catch (error) {
    throw configError(error.message);
  }
  let table;
  try {
    table = pins ?? loadPins();
  } catch (error) {
    throw new GenerateError(`can't read the pin table (${error.message})`, EXIT.environment);
  }
  let text = readConfigFile(root, path);
  const files = [];
  const notes = [];
  let source = "file";
  if (text === null) {
    if (path !== DEFAULT_CONFIG_PATH) {
      throw configError(`there is no config at ${path}`);
    }
    let discovery;
    try {
      discovery = discover(root);
    } catch (error) {
      throw new GenerateError(`can't read the root directory (${error.code ?? "error"})`, EXIT.environment);
    }
    text = deriveConfig(root, discovery);
    // The plan, result and lint read the checkout's config to at most MAX_CONFIG_BYTES: a larger
    // derived one is never written, since every one of them would refuse it.
    checkGeneratedSize(text, MAX_CONFIG_BYTES, `the config derived from discovery`, `write ${path} by hand`);
    source = "derived";
    files.push({ path, content: text });
    notes.push(`there is no ${path}: generated one from discovery; review its jobs before you commit it`);
  }
  let config;
  try {
    config = parseConfig(text, path);
  } catch (error) {
    throw configError(error.message);
  }
  checkSupported(config);
  const inventory = readInventory(root, config);
  for (const { ecosystem, count } of inventory.unknown) {
    notes.push(
      `the ${ecosystem} adapter couldn't read ${count} part(s) of the repository; the plan runs every job for a change there`
    );
  }
  const workflow = renderWorkflow({ config, configPath: path, inventory, pins: table, root });
  const findings = lintWorkflow(config.workflow, workflow.text, config);
  if (findings.length > 0) {
    throw new GenerateError(
      `the generated workflow fails ci-kit lint, a ci-kit bug: ${findings.map((f) => `${f.rule}: ${f.message}`).join("; ")}`,
      EXIT.findings
    );
  }
  // Lint reads a workflow to at most MAX_MANIFEST_BYTES, as the plan reads a manifest.
  checkGeneratedSize(workflow.text, MAX_MANIFEST_BYTES, `the generated ${config.workflow}`, "trim the config's jobs");
  files.push({ path: config.workflow, content: workflow.text });
  notes.push(...workflow.notes);
  // `read` is the config text the workflow was generated from (null when derived): a caller that
  // writes checks the file still holds it.
  return { config: { path, source }, files, notes, read: source === "file" ? text : null };
}

// --- The command ----------------------------------------------------------------------------

/**
 * `ci-kit generate`. Previews the files by default; with `--write` creates the absent ones, unless
 * one exists with other content, and then writes nothing and exits 1. `--write --dry-run` says
 * what `--write` would do and runs its checks, but can't foresee a failure while writing.
 * `beforeWrite` runs just before the config is read again (tests replace it). Returns the exit
 * code.
 */
export function runGenerate({
  argv = [],
  root: cwd = process.cwd(),
  out = STDIO.out,
  err = STDIO.err,
  discover,
  beforeWrite = () => {},
} = {}) {
  const { options, error } = parseArgs(argv, { values: ["root", "config"], flags: ["write", "dry-run", "json"] });
  if (error) {
    err(`ci-kit generate: ${error}`);
    err(GENERATE_USAGE);
    return EXIT.usage;
  }
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const write = options.write === true;
  const dryRun = !write || options["dry-run"] === true;
  // config is null only when generate stopped before it had one.
  const fail = (message, code, files = [], config = null) => {
    if (options.json) {
      out(jsonText({ version: CONTRACT, ok: false, dryRun, config, files, notes: [], error: printable(message) }));
    } else {
      for (const file of files.filter((done) => done.written)) out(`generate: created ${file.path}`);
      err(`ci-kit generate: ${printable(message)}`);
    }
    return code;
  };

  let generated;
  let plans;
  try {
    generated = generateFiles(root, {
      configPath: options.config ?? DEFAULT_CONFIG_PATH,
      ...(discover ? { discover } : {}),
    });
    plans = generated.files.map(({ path, content }) => planWrite(root, path, content));
  } catch (problem) {
    const config = generated?.config ?? null;
    if (problem instanceof GenerateError) return fail(problem.message, problem.exit, [], config);
    if (problem.code === "EUNSAFE") return fail(problem.message, EXIT.environment, [], config);
    return fail(`can't read the repository (${problem.code ?? "error"})`, EXIT.environment, [], config);
  }

  // A file that exists with other content blocks every write, so a workflow is never written
  // without its config. Both are staged before either is published (applyWrites), so only a
  // failure while publishing can leave the config written (the files say which), and a second
  // run then writes the rest.
  const kept = plans.filter((plan) => plan.action === "kept");
  const refused = write && kept.length > 0;
  // The workflow comes from the config as generate read it: one edited since then is reported,
  // not built on. What's left: an edit after this check and before the writes isn't seen.
  if (!dryRun && !refused && generated.read !== null) {
    beforeWrite();
    let now;
    try {
      now = readConfigFile(root, generated.config.path);
    } catch (problem) {
      return fail(problem.message, problem.exit ?? EXIT.environment, [], generated.config);
    }
    if (now !== generated.read) {
      return fail(
        `${generated.config.path} changed after generate read it; nothing written. Run it again`,
        EXIT.environment,
        [],
        generated.config
      );
    }
  }
  let files;
  try {
    files = applyWrites(root, plans, { dryRun: dryRun || refused });
  } catch (problem) {
    const detail = problem.code === "EUNSAFE" ? problem.message : `can't write the files (${problem.code ?? "error"})`;
    return fail(detail, EXIT.environment, problem.files ?? [], generated.config);
  }
  const code = refused ? EXIT.findings : EXIT.ok;

  if (options.json) {
    const document = {
      version: CONTRACT,
      ok: !refused,
      dryRun,
      config: generated.config,
      files,
      notes: generated.notes,
    };
    const refusal = `${kept.map((plan) => plan.path).join(", ")} exists with other content; nothing written`;
    out(jsonText(refused ? { ...document, error: refusal } : document));
    return code;
  }
  for (const [index, file] of files.entries()) {
    if (file.action === "create") {
      out(`generate: ${file.written ? "created" : refused ? "would not create" : "would create"} ${file.path}`);
      // A preview is for looking: it prints the new file itself.
      if (!file.written) for (const line of plans[index].content.trimEnd().split("\n")) out(printable(line));
    } else if (file.action === "kept") {
      out(`generate: ${file.path} exists with other content; generate never overwrites it. The difference:`);
      for (const line of file.diff.trimEnd().split("\n")) out(printable(line));
    } else {
      out(`generate: ${file.path} is unchanged`);
    }
  }
  if (refused) {
    out("generate: nothing written. Move the file aside, or apply the difference by hand.");
  } else if (dryRun) {
    out(`generate: dry run, nothing written.${write ? "" : " --write creates the files that are absent."}`);
  } else {
    out(`generate: ${files.filter((file) => file.written).length} file(s) written.`);
  }
  for (const note of generated.notes) out(`note: ${printable(note)}`);
  return code;
}
