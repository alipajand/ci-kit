#!/usr/bin/env node
/**
 * Generates docs/COMPATIBILITY.md from the sources it describes: package.json, the packed
 * action.yml files, the workflows CI and releases run on, the CLI's usage line and convention
 * commands (src/cli.mjs), the adapter ids and the planner itself. test/compatibility-matrix.test.mjs fails when the file is stale.
 *
 *   node test/compatibility.mjs           print the document
 *   node test/compatibility.mjs --write   rewrite docs/COMPATIBILITY.md
 *
 * Dev-only: not packed, and nothing in it touches the network.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTER_IDS, ADAPTER_VERSION } from "../src/adapters/patterns.mjs";
import { CLI_USAGE, CONVENTION_COMMANDS, EXIT_MEANINGS, contractOf, schemaOf } from "../src/cli.mjs";
import { normalizeConfig } from "../src/config.mjs";
import { planJobs } from "../src/plan.mjs";
import { readActionMetadata } from "./action-metadata.mjs";

const ROOT = join(import.meta.dirname, "..");
export const DOCUMENT = "docs/COMPATIBILITY.md";
// Every packed directory with an action.yml, in package.json order, so a new action can't be missed.
export const ACTIONS = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  .files.map((entry) => entry.replace(/\/$/, ""))
  .filter((dir) => existsSync(join(ROOT, dir, "action.yml")));
const WORKFLOWS = [".github/workflows/ci.yml", ".github/workflows/release.yml"];

const read = (path) => readFileSync(join(ROOT, path), "utf8");
const code = (text) => `\`${text}\``;
/** A table cell's text: a pipe would end the cell and a backslash would escape what follows, so both are escaped. */
export const cell = (text) => text.replace(/[\\|]/g, "\\$&");
const row = (cells) => `| ${cells.join(" | ")} |`;
const table = (head, rows) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

/**
 * The runners a workflow's text uses, in order of appearance, and its Node versions, sorted. A
 * `node-version: ${{ matrix.<key> }}` reads the values of that matrix key's list.
 */
export function workflowFacts(text) {
  const unique = (values) => [...new Set(values)];
  const nodes = [...text.matchAll(/^\s*node-version:\s*(.+?)\s*(?:#.*)?$/gm)].flatMap(([, value]) => {
    const key = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(value)?.[1];
    if (!key) return [value.replace(/^["']|["']$/g, "")];
    const list = new RegExp(`^\\s*${key}:\\s*\\[([^\\]]*)\\]`, "m").exec(text);
    if (!list) throw new Error(`node-version reads matrix.${key}, and no ${key}: [...] list was found`);
    return list[1].split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""));
  });
  return {
    runners: unique([...text.matchAll(/^\s*runs-on:\s*([\w.-]+)/gm)].map((m) => m[1])),
    nodes: unique(nodes).sort((a, b) => a.localeCompare(b, "en", { numeric: true })),
  };
}

// The planner's answers, worked out here from planJobs: one row per situation it distinguishes.
const SAMPLE = normalizeConfig({
  version: 1,
  workflow: ".github/workflows/ci.yml",
  fullBranches: ["main"],
  fullLabels: ["ci:full"],
  markdownOnly: true,
  jobs: { test: { paths: ["src/**"] }, site: { paths: ["site/**"] } },
});
const SITUATIONS = [
  ["pull_request, draft", { event: "pull_request", baseRef: "feature", draft: true, changedFiles: ["src/a.js"] }],
  ["pull_request, merge conflict", { event: "pull_request", baseRef: "feature", conflict: true, changedFiles: [] }],
  ["pull_request into a `fullBranches` branch", { event: "pull_request", baseRef: "main", changedFiles: ["src/a.js"] }],
  [
    "pull_request, config not from a trusted source",
    { event: "pull_request", baseRef: "feature", changedFiles: ["src/a.js"], untrusted: "the base has no config" },
  ],
  [
    "pull_request with a `fullLabels` label",
    { event: "pull_request", baseRef: "feature", changedFiles: ["src/a.js"], labels: ["ci:full"] },
  ],
  ["pull_request, no comparison base", { event: "pull_request", baseRef: "feature", changedFiles: null }],
  [
    "pull_request, re-merge of a head that passed (`remerge` is ignored since 1.3.2)",
    {
      event: "pull_request",
      baseRef: "feature",
      changedFiles: ["src/a.js"],
      remerge: { previous: "0123456789abcdef", edited: [] },
    },
  ],
  ["pull_request, Markdown only", { event: "pull_request", baseRef: "feature", changedFiles: ["docs/a.md"] }],
  ["pull_request, a file no job maps", { event: "pull_request", baseRef: "feature", changedFiles: ["tools/x.sh"] }],
  ["pull_request, mapped files only", { event: "pull_request", baseRef: "feature", changedFiles: ["src/a.js"] }],
  ["push to a `fullBranches` branch", { event: "push", baseRef: "main", changedFiles: ["src/a.js"] }],
  ["push to another branch", { event: "push", baseRef: "feature", changedFiles: ["src/a.js"] }],
  ["merge_group", { event: "merge_group", changedFiles: ["src/a.js"] }],
  ["workflow_dispatch", { event: "workflow_dispatch", changedFiles: [] }],
  ["schedule", { event: "schedule", changedFiles: [] }],
];

export function generate() {
  const pkg = JSON.parse(read("package.json"));
  const actions = ACTIONS.map((name) => ({ ...readActionMetadata(read(`${name}/action.yml`)), name }));
  const usage = /usage: ci-kit ([a-z|-]+)/.exec(CLI_USAGE)[1].split("|");
  const workflows = WORKFLOWS.map((path) => ({ path, ...workflowFacts(read(path)) }));

  const runtime = table(
    ["What", "Version", "Source"],
    [
      ["The CLI (`ci-kit`)", `Node.js ${code(pkg.engines.node)}`, "`engines` in package.json"],
      ...actions.map(({ name, using }) => [
        `The ${code(name)} action`,
        `the runner's ${code(using)}`,
        `\`runs.using\` in ${name}/action.yml`,
      ]),
      ...workflows.map(({ path, nodes, runners }) => [
        `Tested in ${code(path)}`,
        `Node.js ${nodes.map(code).join(", ") || "none"} on ${runners.map(code).join(", ")}`,
        "`node-version` and `runs-on`",
      ]),
      [
        "Runtime dependencies",
        Object.keys(pkg.dependencies ?? {}).length ? Object.keys(pkg.dependencies).join(", ") : "none",
        "`dependencies` in package.json",
      ],
    ]
  );

  const events = table(
    ["Event", "Mode", "Planned jobs", "Reason"],
    SITUATIONS.map(([label, input]) => {
      const plan = planJobs(SAMPLE, input);
      const run = Object.values(plan.jobs).every(Boolean)
        ? "all"
        : Object.values(plan.jobs).some(Boolean)
          ? "some"
          : "none";
      return [label, code(plan.mode), run, cell(plan.reason)];
    })
  );

  const interfaces = table(
    ["Action", "Inputs (required in bold)", "Outputs"],
    actions.map(({ name, inputs, outputs }) => [
      code(`alipajand/ci-kit/${name}@<sha>`),
      Object.entries(inputs)
        .map(([input, props]) => (props.required === "true" ? `**${code(input)}**` : code(input)))
        .join(", ") || "none",
      Object.keys(outputs).map(code).join(", ") || "none",
    ])
  );

  const evidencePairs = table(
    ["Plan", "Result", "`plan-evidence`", "`plan-authenticity`", "CI result"],
    [
      ["any", "any", "`off`", "`off`", "doesn't read the evidence: the plan is usable when its outputs fit the event"],
      [
        "1.7.0",
        "1.7.0",
        "`verify` or `recompute`",
        "`off`",
        "usable when consistent; a `producer` must be whole, name the `planJob` and be of this attempt or an earlier one",
      ],
      [
        "1.7.0",
        "1.7.0",
        "`verify` or `recompute`",
        "`api`",
        "usable when also authentic: the run's workflow and jobs API confirm the `producer`",
      ],
      [
        "1.6.0",
        "1.7.0",
        "`verify` or `recompute`",
        "`off`",
        "unusable: the evidence's ci-kit version isn't the judge's. Its missing `producer` adds no problem",
      ],
      [
        "1.6.0",
        "1.7.0",
        "`verify` or `recompute`",
        "`api`",
        "unusable: the evidence's ci-kit version isn't the judge's, and it names no `producer`, which `api` requires: it never falls back to `off`. Nothing is read from the API",
      ],
      [
        "1.7.0",
        "1.6.0",
        "`verify` or `recompute`",
        "not an input of 1.6.0",
        "unusable: the evidence's ci-kit version isn't the judge's. 1.6.0 ignores `producer`, and the runner only warns about an unexpected `plan-authenticity` input",
      ],
    ].map((row) => row.map(cell))
  );

  const contracts = table(
    ["Command", "`--json` contract", "Schema", "`--dry-run`"],
    CONVENTION_COMMANDS.flatMap(({ name, writes, contracts = [name], labels = [`ci-kit ${name}`] }) =>
      contracts.map((contract, at) => [
        code(labels[at]),
        code(contractOf(contract)),
        `[${code(`schema/${schemaOf(contract)}`)}](../schema/${schemaOf(contract)})`,
        (Array.isArray(writes) ? writes.includes(contract) : writes) ? "yes" : "no (writes nothing)",
      ])
    )
  );
  const adapters = table(
    ["Adapter", "Contract", "Acceptance fixture"],
    ADAPTER_IDS.map((id) => {
      const golden = `test/fixtures/ecosystems/${id}.expected.json`;
      return [
        code(id),
        code(ADAPTER_VERSION),
        existsSync(join(ROOT, golden)) ? `[\`${golden}\`](../${golden})` : "none",
      ];
    })
  );
  const exits = table(
    ["Exit code", "Meaning"],
    EXIT_MEANINGS.map(([exit, meaning]) => [code(String(exit)), meaning])
  );

  return `# Compatibility

<!-- Generated by \`node test/compatibility.mjs --write\` from package.json, the action.yml files, the workflows, src/cli.mjs, src/adapters/patterns.mjs and src/plan.mjs. Don't edit by hand: test/compatibility-matrix.test.mjs fails when this file is stale. -->

What ci-kit runs on, what it does on each event, and the interfaces it keeps stable. Every value below is read from the file that defines it, or, for the events table, worked out by the planner itself.

## Runtime

${runtime}

The actions need a runner that supports their \`runs.using\` runtime: GitHub-hosted runners do, and a self-hosted runner must be recent enough to. The CLI's \`engines\` range is wider than what CI tests: Node.js versions below the tested ones aren't exercised.

## Events and modes

How \`plan\` answers each situation, with a config whose \`fullBranches\` is \`["main"]\` and \`fullLabels\` is \`["ci:full"]\`, with \`markdownOnly\` on and two jobs, one mapped to \`src/**\` and one to \`site/**\`. "Planned jobs" says whether every planned job, some or none runs. Only \`pull_request\` and \`push\` are told apart; every other event plans everything, so a merge queue, a manual run or a schedule never skips a job. A merge queue plans from its own changes only when the base's config sets \`mergeQueue\`, which this one doesn't ([Merge queues](../README.md#merge-queues)). The README's [Modes](../README.md#modes) describes each mode.

${events}

## Interfaces

The action paths and their inputs and outputs, as each action.yml declares them. The CLI's commands: ${usage.map(code).join(", ")}. The npm package exposes only the \`ci-kit\` command ([Supported entry points](DISTRIBUTION.md#supported-entry-points)).

${interfaces}

## Plan evidence across releases

How CI result reads the plan's \`evidence\` when the plan and result actions are pinned to different releases. With \`plan-evidence\` on, such a pair isn't supported: upgrade or roll back both actions together, preferably pinned to the same immutable commit SHA. The rows below show that a mismatch fails closed. \`producer\` (1.7.0) is additive and optional in the v1 evidence contract ([\`schema/ci-kit.actions.v2.json\`](../schema/ci-kit.actions.v2.json), and \`ci-kit.actions.v1.json\` in 1.x): a judge checks it when it is there and requires it only with \`plan-authenticity: api\`. Since 1.6.0, when evidence began, the judge also requires the evidence's ci-kit version to be its own, so with \`plan-evidence\` on, a pair of different releases makes the plan unusable: every planned job is then required, never fewer. \`test/evidence-compat.test.mjs\` holds each row, against 1.6.0's own code.

${evidencePairs}

## Ecosystem adapters

The ids the config's \`components\` key accepts (\`ADAPTER_IDS\` in src/adapters/patterns.mjs), the adapter contract each implements, and its acceptance fixture: a repository under \`test/fixtures/ecosystems/\` with golden components, edges and commands, read in the checkout and at a commit by \`test/adapters.test.mjs\`. What each adapter reads, and what makes its graph unknown, is in [ECOSYSTEMS.md](ECOSYSTEMS.md#compatibility-matrix).

${adapters}

## CLI contracts

The convention commands parse their arguments strictly, print one document with \`--json\` whose \`version\` is the contract id, and share the exit codes below. A contract stays at \`v1\` through additive changes (a new property, a new check id); a removal or a change of meaning needs \`v2\`. The commands before them (\`lint\`, \`plan\`, \`result\`, \`merge-conflict\`, \`settings\`, \`verify\`, \`discover\`, \`release\`) keep their own arguments and exit codes: \`release\` exits 3 for "not verified", and \`discover --json\` prints \`ci-kit.discovery/v1\`.

${contracts}

${exits}
`;
}

if (process.argv[1] === import.meta.filename) {
  const text = generate();
  if (process.argv.includes("--write")) {
    writeFileSync(join(ROOT, DOCUMENT), text);
    console.log(`Wrote ${DOCUMENT}.`);
  } else {
    process.stdout.write(text);
  }
}
