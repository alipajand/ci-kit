/**
 * `ci-kit policy check` (#24): a read-only report of the repository governance CI result's
 * verdict relies on. It reads, through GET requests only, the branch rules (rulesets and classic
 * branch protection), CODEOWNERS, the workflows and the config at one commit of the branch, and an
 * optional policy file from a trusted ref. It never changes a setting, and it reads nothing from
 * the checkout: a pull request's own copy of a workflow or of the policy can't change the report.
 *
 * The checks, in POLICY_CHECKS order:
 *
 * - config: the branch has a ci-kit config that loads.
 * - pull-request, code-owner-review, codeowners: #40's settings check (settings.mjs), with more
 *   paths CODEOWNERS must cover: every workflow and a new one, the config, the policy file, the
 *   agent instruction files and the reviewer config.
 * - required-check: the result job's check (or the policy's `requiredCheck`) is required.
 * - no-planned-required: no other job of the planned workflow is required on its own. CI result
 *   judges those, and a job the plan skips reports a skipped check, which satisfies a rule that
 *   requires it.
 * - config-source: the plan and result steps read the config from the base (`config-source: base`).
 * - pinned-actions: every action in every workflow is pinned to a full commit SHA, or a ci-kit
 *   action to an exact release tag ci-kit knows unless the policy file's `requireSha` or the
 *   config's `lint.requireSha` asks for SHAs (lint's
 *   `pinned-uses`, with an inline `# ci-kit-ignore` honoured and the config's `lint.ignore` not),
 *   and no ci-kit action to the all-zero placeholder.
 * - fork-secrets: a workflow a fork's pull request can start with the base's secrets
 *   (`pull_request_target`, `workflow_run`, `issue_comment`) reads no secret the policy doesn't
 *   allow it by name.
 *
 * Fail closed: a check whose input the token couldn't read is unknown, never pass, and an unknown
 * required check fails the report as a failing one does. The policy file can add requirements and
 * allowances, and report a check as recommended; it can't turn a check off or make an unknown pass.
 */

import { EXIT, STDIO, contractOf, jsonText, parseArgs, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH, normalizeConfig, repositoryPath } from "./config.mjs";
import { api, isPlainBranch, readPolicyInputs, readSettings } from "./github.mjs";
import { loadSchema, validate } from "./json-schema.mjs";
import { lintWorkflow, stepConfigSource } from "./lint.mjs";
import { ZERO_SHA, findPins, isCiKitRepository } from "./pins.mjs";
import { AGENT_INSTRUCTIONS, isAgentInstruction } from "./plan.mjs";
import { assessSettings } from "./settings.mjs";
import { doubleQuotedScalars, quotedScalar, readWorkflow, scalarValue, splitLines, textLines } from "./workflow.mjs";

/**
 * The `config-source` pass for steps that set `base` on a pin whose release ci-kit can't confirm:
 * a comment or a tag only claims one, and only a known release's commit is evidence (#138).
 */
const unconfirmed = (names) =>
  "the plan and result steps set config-source: base, which every release since 1.4.0 reads; the " +
  (names.length === 1 ? `${names[0]} step's pin is` : `${names.join(" and ")} steps' pins are`) +
  " no release ci-kit knows by its commit, so the release that runs isn't confirmed";

export const POLICY_CHECKS = [
  "config",
  "pull-request",
  "required-check",
  "no-planned-required",
  "code-owner-review",
  "codeowners",
  "config-source",
  "pinned-actions",
  "fork-secrets",
];

export const DEFAULT_POLICY_PATH = ".github/ci-kit-policy.json";
export const POLICY_FILE_SCHEMA = "ci-kit.policy-file.v1.json";

/** The reviewer's config the template's `agents` job reads from the base (docs/guides/adopting.md, "Agent checks"). */
export const REVIEWER_CONFIGS = ["agent-pr-reviewer-lite.config.json"];

/** The triggers that let a fork's pull request start a workflow that holds the base's secrets. */
export const FORK_TRIGGERS = ["pull_request_target", "workflow_run", "issue_comment"];

/** Workflows a pull request could add, in either extension GitHub runs: CODEOWNERS must give them an owner too. */
export const NEW_WORKFLOWS = [".github/workflows/<new>.yml", ".github/workflows/<new>.yaml"];

/**
 * A check name: printable text, no control or bidirectional characters, up to 255 code points
 * (GitHub's limit; the `u` flag counts as the policy file's schema does).
 */
export const CHECK_NAME = /^[^\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]{1,255}$/u;
const FULL_SHA = /^[0-9a-f]{40,64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The agent instruction paths CODEOWNERS must cover, from plan.mjs's AGENT_INSTRUCTIONS: each
 * named file at the root and, for one matched at any depth, in a directory; a file a pull request
 * could add under each instruction directory.
 */
export function agentPaths() {
  return AGENT_INSTRUCTIONS.flatMap((glob) => {
    if (glob.startsWith("**/")) return [glob.slice(3), `<dir>/${glob.slice(3)}`];
    if (glob.endsWith("/")) return [`${glob}<new>`];
    return [glob];
  });
}

/**
 * The policy file's text, parsed and held to schema/ci-kit.policy-file.v1.json. Throws an error
 * naming the first problem's JSON pointer.
 */
export function parsePolicyFile(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`isn't JSON (${error.message})`);
  }
  const problems = validate(raw, loadSchema(POLICY_FILE_SCHEMA));
  if (problems.length > 0) {
    const [first] = problems;
    throw new Error(`${first.pointer || "/"} ${first.message}`);
  }
  return {
    requiredCheck: raw.requiredCheck,
    codeownersPaths: raw.codeownersPaths ?? [],
    forkSecrets: raw.forkSecrets ?? {},
    recommended: raw.recommended ?? [],
    requireSha: raw.requireSha === true,
  };
}

/**
 * The checks a policy file may report as recommended. The others are what CI result's verdict
 * relies on: a branch that fails them can merge a change CI result never judged, so they stay
 * required whatever the policy says.
 */
export const RECOMMENDABLE = ["no-planned-required", "pinned-actions", "fork-secrets"];

export const EMPTY_POLICY = Object.freeze({ codeownersPaths: [], forkSecrets: {}, recommended: [], requireSha: false });

/**
 * Every secret a workflow's text reads: [{ line (1-based), name }]. `name` is the secret's name in
 * upper case, `inherit` for `secrets: inherit` (quoted or not), `*` for the whole context
 * (`secrets[...]`, `toJSON(secrets)`), which no allowance covers, or `?` for a job's `secrets:`
 * value ci-kit can't decode (an alias, a tag, a scalar it can't read with certainty).
 * `secrets.GITHUB_TOKEN` is the run's own token, not a stored secret. A comment line outside every
 * scalar reads nothing; every other line is read as it stands, so a reference in a `run:` script
 * counts, a `#` line of a block scalar too (GitHub substitutes it like any other), and an
 * expression read across the lines it spans (`${{` on one line, `secrets` on the next).
 */
export function secretReferences(text) {
  const lines = splitLines(text);
  const scalarText = textLines(lines);
  const kept = lines.map((line, index) => (!scalarText.has(index) && /^\s*#/.test(line) ? "" : line));
  const joined = kept.join("\n");
  const starts = [0];
  for (const line of kept) starts.push(starts.at(-1) + line.length + 1);
  const lineAt = (offset) => {
    let index = 0;
    while (starts[index + 1] <= offset) index++;
    return index + 1;
  };
  const found = new Map();
  const add = (line, name) => found.set(`${line}\u0000${name}`, { line, name });
  // Names and indexing: on a line, or across lines inside an expression (`gap` says which).
  const scan = (body, offset, gap) => {
    for (const match of body.matchAll(new RegExp(`\\bsecrets${gap}\\.${gap}([A-Za-z_][A-Za-z0-9_-]*)`, "gi"))) {
      if (match[1].toUpperCase() !== "GITHUB_TOKEN") add(lineAt(offset + match.index), match[1].toUpperCase());
    }
    for (const match of body.matchAll(new RegExp(`\\bsecrets${gap}\\[`, "gi"))) add(lineAt(offset + match.index), "*");
  };
  scan(joined, 0, "[ \\t]*");
  // The whole context, bare inside an expression: `${{ toJSON(secrets) }}`, over as many lines as
  // the expression spans (to the end of the text when it never closes).
  const bare = (body, offset) => {
    for (const match of body.matchAll(/\bsecrets\b(?!\s*[.[])/gi)) add(lineAt(offset + match.index), "*");
  };
  for (const match of joined.matchAll(/\$\{\{([^]*?)(?:\}\}|$)/g)) {
    const offset = match.index + 3;
    scan(match[1], offset, "\\s*");
    bare(match[1], offset);
  }
  // A double-quoted scalar with an escape reads as GitHub decodes it (`\x73ecrets` is `secrets`,
  // a `\` at a line's end joins the next); one with an escape YAML doesn't define can't be read.
  for (const { line, raw } of doubleQuotedScalars(lines)) {
    if (!raw.includes("\\")) continue;
    const decoded = quotedScalar(raw);
    if (decoded === null) {
      add(line + 1, "?");
      continue;
    }
    for (const match of decoded.matchAll(/\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_-]*)/gi)) {
      if (match[1].toUpperCase() !== "GITHUB_TOKEN") add(line + 1, match[1].toUpperCase());
    }
    if (/\bsecrets\s*\[/i.test(decoded)) add(line + 1, "*");
    for (const expression of decoded.matchAll(/\$\{\{([^]*?)(?:\}\}|$)/g)) {
      if (/\bsecrets\b(?!\s*[.[])/i.test(expression[1])) add(line + 1, "*");
    }
  }
  // An `if:` is an expression without `${{ }}`: its value, and every line indented past its key
  // (a block scalar's or a plain scalar's), comment-looking ones included.
  lines.forEach((line, index) => {
    // Read even where the YAML reader takes the line for a scalar's text: fail closed.
    const key = /^(\s*)(-\s+)?if\s*:(.*)$/.exec(line);
    if (!key) return;
    const column = key[1].length + (key[2]?.length ?? 0);
    const read = (body, line) => /\bsecrets\b(?!\s*[.[])/i.test(body) && add(line, "*");
    read(key[3], index + 1);
    for (let next = index + 1; next < lines.length; next++) {
      const indent = lines[next].search(/\S/);
      if (indent >= 0 && indent <= column) break;
      read(lines[next], next + 1);
    }
  });
  // `secrets: inherit`, quoted or not, in block or flow style, wherever the text says it ...
  kept.forEach((line, index) => {
    if (/(?:^\s*(?:-\s+)?|[{,]\s*)(["']?)secrets\1\s*:\s*(["']?)inherit\2\s*(?=[,}#]|$)/i.test(line)) {
      add(index + 1, "inherit");
    }
  });
  // ... and as each job's `secrets:` decodes, so a value on the next line or one ci-kit can't
  // read isn't taken for none. A mapping of named secrets is no scalar: the references in its
  // values are read above, each against the policy's allowances. Any line of the entry the reader
  // doesn't model (an alias, an anchor, a tag, a merge key, an escape YAML doesn't define) could
  // stand for a value ci-kit can't see, so the entry can't be read, mapping or not.
  const wf = readWorkflow(text);
  for (const job of wf.jobs) {
    const entry = job.keys.get("secrets");
    if (!entry) continue;
    if ([...wf.unmodelled.keys()].some((line) => line >= entry.line && line < entry.end)) {
      add(entry.line + 1, "?");
      continue;
    }
    const inline = entry.inline.trim();
    const first = (entry.block ?? "").split("\n").find((row) => row.trim() !== "" && !/^\s*#/.test(row)) ?? "";
    const mapping =
      /^\{[^]*\}$/.test(inline) ||
      (inline === "" && /^\s*(?:"[^"\\]*"|'[^']*'|[A-Za-z0-9_-]+)[ \t]*:(?:[ \t]|$)/.test(first));
    if (mapping) continue;
    const value = scalarValue(lines, entry);
    if (value === null) {
      add(entry.line + 1, "?");
    } else if (value.trim().toLowerCase() === "inherit") {
      add(entry.line + 1, "inherit");
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}

/**
 * The check names GitHub gives `job` of a parsed workflow, as a matcher: its `name:` or its id,
 * for a job with a `strategy:` also `<name> (<values>)`, and for a job that calls a reusable
 * workflow `<name> / <called job>`. An expression in `name:` matches anything in its place. `exact` is
 * false when it has one, so a match is possible rather than certain.
 */
function checkMatcher(wf, job) {
  const entry = job.keys.get("name");
  const name = (entry && scalarValue(wf.lines, entry)) || job.id;
  const parts = name.split(/\$\{\{[^]*?\}\}/);
  const pattern = parts.map((part) => part.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join(".*");
  const matrix = job.keys.has("strategy") ? "(?: \\(.*\\))?" : "";
  const called = job.keys.has("uses") ? "(?: / .+)?" : "";
  const regex = new RegExp(`^${pattern}${matrix}${called}$`, "s");
  return { id: job.id, exact: parts.length === 1, test: (context) => regex.test(context) };
}

/**
 * The check name of the result job: its `name:`, or its id; null for a name with an expression,
 * and undefined when the workflow has no such job.
 */
export function resultCheck(text, resultJob) {
  const wf = readWorkflow(text);
  const job = wf.jobs.find((entry) => entry.id === resultJob);
  if (!job) return undefined;
  const entry = job.keys.get("name");
  const name = entry ? scalarValue(wf.lines, entry) : null;
  if (entry && (name === null || name.includes("${{"))) return null;
  return name || resultJob;
}

const classicContexts = (classic) => [
  ...(classic?.required_status_checks?.contexts ?? []),
  ...(classic?.required_status_checks?.checks ?? []).map((check) => check.context),
];

/**
 * The required status check contexts of the branch, from each place GitHub keeps them:
 * `{ known, unknown }`, `known` the contexts read and `unknown` why a place couldn't be read ("" when
 * every place was). Classic protection is read in full with admin access; without it, the branch's
 * own summary (GET /branches/{branch}, any token that reads the repository) gives its contexts.
 */
export function requiredContexts(settings, summary) {
  const known = [];
  const unread = [];
  if (settings.rules.unknown) {
    unread.push(`rules: ${settings.rules.unknown}`);
  } else {
    known.push(
      ...settings.rules.value
        .filter((rule) => rule.type === "required_status_checks")
        .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
        .map((check) => check.context)
    );
  }
  if (settings.classic.value !== undefined && !settings.classic.unknown) {
    known.push(...classicContexts(settings.classic.value));
  } else if (summary.value?.protection && typeof summary.value.protection.enabled === "boolean") {
    if (summary.value.protection.enabled) known.push(...classicContexts(summary.value.protection));
  } else {
    unread.push(`branch protection: ${settings.classic.unknown ?? "no answer"}`);
  }
  return { known: known.filter((context) => typeof context === "string"), unknown: unread.join("; ") };
}

const pass = (detail) => ({ status: "pass", detail });
const fail = (detail) => ({ status: "fail", detail });
const unknown = (detail) => ({ status: "unknown", detail });
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const some = (items, max = 3) => `${items.slice(0, max).join(", ")}${items.length > max ? ", …" : ""}`;

/**
 * The checks, in POLICY_CHECKS order: [{ id, level, status, detail }], with `failed` and `unknown`
 * counting the required ones and `ok` true only when both are 0. `settings` is readSettings'
 * answer, `inputs` readPolicyInputs', `policy` the parsed policy file (or EMPTY_POLICY), and
 * `expect` names the branch, the config and policy paths, and a check name given on the command
 * line (`check`, which wins over the policy's).
 */
export function assessPolicy({ settings, inputs, policy = EMPTY_POLICY, expect }) {
  const results = {};
  const { configPath, policyPath } = expect;

  // The config, and the planned workflow's text.
  let config = null;
  if (inputs.config.unknown) {
    results.config = unknown(`couldn't read ${configPath} (${inputs.config.unknown})`);
  } else if (!inputs.config.value) {
    results.config = fail(`no ${configPath} on ${expect.branch}`);
  } else {
    try {
      config = normalizeConfig(JSON.parse(inputs.config.value.text));
      results.config = pass(`${configPath} loads`);
    } catch (error) {
      results.config = fail(`${configPath} doesn't load: ${error.message}`);
    }
  }
  const workflows = inputs.workflows.value ?? null;
  const planned = config && workflows ? (workflows.find((file) => file.path === config.workflow) ?? null) : null;
  // Why a check that needs the planned workflow can't say: "" when it can.
  const noWorkflow = !config
    ? "no config that loads to name the workflow"
    : !workflows
      ? `couldn't read the workflows (${inputs.workflows.unknown})`
      : !planned
        ? `the config's workflow ${config.workflow} isn't on ${expect.branch}`
        : "";

  // Classic protection the token couldn't read, but the branch's summary says is off, is none.
  const patched = { ...settings };
  if (settings.classic.unknown && inputs.summary.value?.protection?.enabled === false) {
    patched.classic = { value: null };
  }
  const contexts = requiredContexts(patched, inputs.summary);

  const named = planned ? resultCheck(planned.text, config.resultJob) : null;
  const expected = expect.check || policy.requiredCheck || named || null;
  if (!expect.check && !policy.requiredCheck && named === undefined) {
    results["required-check"] = fail(
      `${config.workflow} has no job ${config.resultJob}, the config's resultJob: there is no CI result to require`
    );
  } else if (expected && !CHECK_NAME.test(expected)) {
    results["required-check"] = fail(
      `the result job's check name has characters a check name can't: set requiredCheck`
    );
  } else if (!expected) {
    results["required-check"] = unknown(
      noWorkflow
        ? `no check name to look for (${noWorkflow})`
        : "the result job's name is an expression: set requiredCheck in the policy, or pass --check"
    );
  } else if (contexts.known.includes(expected)) {
    results["required-check"] = pass(`"${expected}" is a required check`);
  } else if (contexts.unknown) {
    results["required-check"] = unknown(
      `"${expected}" isn't required where ci-kit could read; couldn't read ${contexts.unknown}`
    );
  } else {
    results["required-check"] = fail(
      `"${expected}" isn't a required check, so a failing CI result doesn't block a merge`
    );
  }

  if (noWorkflow) {
    results["no-planned-required"] = unknown(noWorkflow);
  } else {
    const wf = readWorkflow(planned.text);
    const jobs = wf.jobs
      // The plan job too: rule 15 requires CI result alone, and a skipped plan passes its check.
      .filter((job) => job.id !== config.resultJob)
      .map((job) => checkMatcher(wf, job));
    const hits = (exact) =>
      jobs.filter(
        (job) => job.exact === exact && contexts.known.some((context) => context !== expected && job.test(context))
      );
    const certain = hits(true).map((job) => job.id);
    const possible = hits(false).map((job) => job.id);
    if (certain.length > 0) {
      results["no-planned-required"] = fail(
        `${some(certain)} ${certain.length === 1 ? "is" : "are"} required on ${certain.length === 1 ? "its" : "their"} own: ` +
          "a job the plan skips reports a skipped check, which satisfies the rule; require CI result alone"
      );
    } else if (possible.length > 0) {
      results["no-planned-required"] = unknown(
        `a required check may be ${some(possible)}, whose name is an expression`
      );
    } else if (contexts.unknown) {
      results["no-planned-required"] = unknown(`couldn't read ${contexts.unknown}`);
    } else {
      results["no-planned-required"] = pass(`no job of ${config.workflow} but CI result is required on its own`);
    }
  }

  // #40's settings checks, with this policy's CODEOWNERS paths.
  const policyPaths = [
    ...(workflows ?? []).map((file) => file.path),
    ...NEW_WORKFLOWS,
    configPath,
    ...(expect.policyRepository ? [] : [policyPath]),
    ...agentPaths(),
    ...(inputs.tree.value ?? []).filter(isAgentInstruction),
    ...REVIEWER_CONFIGS,
    ...policy.codeownersPaths,
  ];
  const settingsFindings = Object.fromEntries(
    assessSettings(patched, {
      branch: expect.branch,
      check: expected ?? "",
      policyPaths: [...new Set(policyPaths)],
      files: {},
    }).findings.map((finding) => [finding.id, finding])
  );
  for (const id of ["pull-request", "code-owner-review", "codeowners"]) {
    const { status, detail } = settingsFindings[id];
    results[id] = { status, detail };
  }
  if (results.codeowners.status === "pass" && !workflows) {
    results.codeowners = unknown(`couldn't read the workflows to check their owners (${inputs.workflows.unknown})`);
  } else if (results.codeowners.status === "pass" && inputs.tree.unknown) {
    results.codeowners = unknown(
      `couldn't list the commit's files to check the agent instruction files' owners (${inputs.tree.unknown})`
    );
  }

  if (noWorkflow) {
    results["config-source"] = unknown(noWorkflow);
  } else {
    // Both steps: the plan picks the jobs, and the judge reads the config to check them.
    const steps = [
      ["plan", config.planJob],
      ["result", config.resultJob],
    ].map(([name, job]) => ({ name, job, found: stepConfigSource(planned.text, job, name) }));
    const missing = steps.filter((step) => !step.found);
    const uncertain = steps.filter((step) => step.found?.uncertain);
    const workspace = steps.filter((step) => step.found && !step.found.uncertain && step.found.source !== "base");
    results["config-source"] =
      missing.length > 0
        ? fail(
            missing
              .map(
                (step) =>
                  `job ${step.job} of ${config.workflow} has no ci-kit ${step.name} step to read config-source from`
              )
              .join("; ")
          )
        : workspace.length > 0
          ? fail(
              `the ${workspace.map((step) => step.name).join(" and ")} step${workspace.length === 1 ? " reads" : "s read"} ` +
                "the pull request's own config: " +
                (workspace.some((step) => step.found.why === "old")
                  ? "a release before 1.4.0 has no config-source input, so move both pins to 1.4.0 or later and set " +
                    "config-source: base (docs/guides/trusted-config.md)"
                  : "set config-source: base on both (docs/guides/trusted-config.md)")
            )
          : uncertain.length > 0
            ? unknown(
                `ci-kit can't read the config-source of the ${uncertain.map((step) => step.name).join(" and ")} step`
              )
            : pass(
                steps.every((step) => step.found.verified)
                  ? "the plan and result steps read the config from the base"
                  : unconfirmed(steps.filter((step) => !step.found.verified).map((step) => step.name))
              );
  }

  if (!workflows) {
    const why = `couldn't read the workflows (${inputs.workflows.unknown})`;
    results["pinned-actions"] = unknown(why);
    results["fork-secrets"] = unknown(why);
  } else {
    // A release tag of ci-kit counts as pinned as lint takes it, unless the policy file or the
    // branch's config asks for SHAs: either can only make the check stricter.
    const requireSha = policy.requireSha === true || config?.lint.requireSha === true;
    const unpinned = workflows.flatMap(({ path, text }) =>
      lintWorkflow(path, text, null, { requireSha })
        .filter((finding) => finding.rule === "pinned-uses")
        .map((finding) => `${path}:${finding.line}`)
    );
    const placeholders = workflows.flatMap(({ path, text }) =>
      findPins(text, isCiKitRepository)
        .filter((pin) => pin.sha === ZERO_SHA)
        .map((pin) => `${path}:${pin.line}`)
    );
    results["pinned-actions"] =
      unpinned.length > 0
        ? fail(
            `${plural(unpinned.length, "action")} not pinned to a full commit SHA` +
              `${requireSha ? " or image digest (SHAs required)" : ", an image digest or a ci-kit release tag this ci-kit knows"}` +
              ` (${some(unpinned)})`
          )
        : placeholders.length > 0
          ? fail(
              `${plural(placeholders.length, "ci-kit action")} pinned to the all-zero placeholder (${some(placeholders)})`
            )
          : pass(`every action in ${plural(workflows.length, "workflow")} is pinned`);

    const exposed = [];
    const uncertain = [];
    const undecoded = [];
    for (const { path, text } of workflows) {
      const allowed = new Set((policy.forkSecrets[path] ?? []).map((name) => name.toUpperCase()));
      const refs = secretReferences(text).filter((ref) => !allowed.has(ref.name));
      if (refs.length === 0) continue;
      const wf = readWorkflow(text);
      const read = refs.filter((ref) => ref.name !== "?");
      const names = [...new Set(read.map((ref) => (ref.name === "*" ? "the whole secrets context" : ref.name)))];
      const triggers = FORK_TRIGGERS.filter((trigger) => wf.triggers.has(trigger));
      if (triggers.length > 0 && read.length > 0) {
        exposed.push(`${path} (${triggers.join(", ")}: ${some(names)})`);
      } else if (triggers.length > 0) {
        undecoded.push(`${path}:${refs[0].line}`);
      } else if (wf.onUncertain >= 0) {
        uncertain.push(`${path}:${wf.onUncertain + 1}`);
      }
    }
    results["fork-secrets"] =
      exposed.length > 0
        ? fail(
            `a fork's pull request can start ${some(exposed, 2)} with the base's secrets; ` +
              "move the secret out, or allow it by name in the policy's forkSecrets if the workflow never runs the pull request's code"
          )
        : uncertain.length > 0 || undecoded.length > 0
          ? unknown(
              [
                ...(uncertain.length > 0
                  ? [`ci-kit can't read the triggers of ${some(uncertain)}, which reads a secret`]
                  : []),
                ...(undecoded.length > 0
                  ? [`ci-kit can't read the secrets: a fork can start ${some(undecoded)} with`]
                  : []),
              ].join("; ")
            )
          : pass(`no workflow a fork can start reads a secret the policy doesn't allow`);
  }

  const recommended = new Set(policy.recommended);
  const checks = POLICY_CHECKS.map((id) => ({
    id,
    level: recommended.has(id) ? "recommended" : "required",
    ...results[id],
  }));
  const required = checks.filter((check) => check.level === "required");
  const failed = required.filter((check) => check.status === "fail").length;
  const unread = required.filter((check) => check.status === "unknown").length;
  return { checks, failed, unknown: unread, ok: failed === 0 && unread === 0 };
}

export const POLICY_USAGE = usageText(
  "ci-kit policy check [--repository <owner/name>] [--branch <name>] [--config <path>] [--check <name>] " +
    "[--policy <path>] [--policy-repository <owner/name> --policy-ref <sha>] [--json | --verdict-only]"
);

const MARK = { pass: "ok  ", fail: "FAIL", unknown: "????" };

/** The arguments, checked: `{ options }` or `{ error }`, an error being a usage error. */
function parsePolicyArgs(argv, env) {
  const [command, ...rest] = argv;
  if (command !== "check") {
    return {
      error:
        command === undefined
          ? "needs a subcommand: check"
          : `unknown argument ${JSON.stringify(printable(command).slice(0, 40))}`,
    };
  }
  const { options, error } = parseArgs(rest, {
    values: ["repository", "branch", "config", "check", "policy", "policy-repository", "policy-ref"],
    flags: ["json", "verdict-only"],
  });
  if (error) return { error };
  if (options.json && options["verdict-only"]) {
    return { error: "--json prints the whole report, so it doesn't go with --verdict-only" };
  }
  const repository = options.repository ?? env.GITHUB_REPOSITORY ?? "";
  if (!REPOSITORY.test(repository)) return { error: "needs --repository owner/name (or GITHUB_REPOSITORY)" };
  const branch = options.branch ?? "main";
  if (!isPlainBranch(branch)) return { error: "--branch isn't a plain branch name" };
  const path = (value, fallback, name) => {
    try {
      return repositoryPath(value ?? fallback);
    } catch {
      throw new Error(`--${name} must be a plain path inside the repository`);
    }
  };
  let configPath;
  let policyPath;
  try {
    configPath = path(options.config, DEFAULT_CONFIG_PATH, "config");
    policyPath = path(options.policy, DEFAULT_POLICY_PATH, "policy");
  } catch (problem) {
    return { error: problem.message };
  }
  if (options.check !== undefined && !CHECK_NAME.test(options.check)) {
    return { error: "--check has characters a check name can't" };
  }
  const policyRepository = options["policy-repository"] ?? "";
  const policyRef = options["policy-ref"] ?? "";
  if (Boolean(policyRepository) !== Boolean(policyRef)) {
    return { error: "--policy-repository and --policy-ref go together" };
  }
  if (policyRepository && !REPOSITORY.test(policyRepository)) {
    return { error: "--policy-repository must look like owner/name" };
  }
  if (policyRef && !FULL_SHA.test(policyRef)) {
    return {
      error: "--policy-ref must be a full commit SHA: a policy from another repository is read at a pinned commit",
    };
  }
  return {
    options: {
      repository,
      branch,
      configPath,
      policyPath,
      explicitPolicy: options.policy !== undefined || Boolean(policyRepository),
      check: options.check ?? "",
      policyRepository,
      policyRef,
      json: Boolean(options.json),
      verdictOnly: Boolean(options["verdict-only"]),
    },
  };
}

/**
 * `ci-kit policy check`. Exit 0 when every required check was read and passes, 1 when one fails or
 * couldn't be read, 2 on a usage error, 3 for a policy file that isn't valid (or one named that
 * isn't there), 4 when the policy file couldn't be read. Nothing is written and no setting is
 * changed. `get` is the API call, for tests. `governance`, when given, adds checks after the
 * report's own: the CLI passes R15's agent governance checks (src/agent/governance.mjs, all
 * `recommended`); the `policy` action passes none, since no action reaches src/agent/.
 */
export async function runPolicy({
  argv = [],
  env = process.env,
  out = STDIO.out,
  err = STDIO.err,
  get = api,
  governance,
} = {}) {
  const { options, error } = parsePolicyArgs(argv, env);
  if (error) {
    err(`ci-kit policy: ${printable(error)}`);
    err(POLICY_USAGE);
    return EXIT.usage;
  }
  const { repository, branch, configPath, policyPath, policyRepository, policyRef } = options;
  const token = env.GITHUB_TOKEN ?? "";
  const where = policyRepository
    ? { source: "repository", path: policyPath, repository: policyRepository, ref: policyRef }
    : { source: "branch", path: policyPath };
  const head = { version: contractOf("policy"), repository, branch, commit: null };
  const stop = (code, message) => {
    if (options.verdictOnly) {
      // The reason can name a path the report read: --verdict-only says only that it stopped.
      err("ci-kit policy: not shown compliant. The check couldn't complete; --verdict-only withholds why.");
    } else if (options.json) {
      out(
        jsonText({ ...head, ok: false, policy: where, checks: [], failed: 0, unknown: 0, error: printable(message) })
      );
    } else {
      err(`ci-kit policy: ${printable(message)}`);
    }
    return code;
  };
  let settings;
  let inputs;
  try {
    inputs = await readPolicyInputs({
      repository,
      branch,
      token,
      get,
      configPath,
      policyPath,
      policyRepository,
      policyRef,
    });
    // CODEOWNERS and the rest at the commit the workflows and the config were read at.
    settings = await readSettings({ repository, branch, token, get, ref: inputs.summary.value?.sha ?? "" });
  } catch (problem) {
    // Every answer the API gives is unknown, not an error; this is a fault of ci-kit's own.
    return stop(EXIT.environment, problem instanceof Error ? problem.message : String(problem));
  }
  head.commit = inputs.summary.value?.sha ?? null;
  let policy = EMPTY_POLICY;
  let source = where;
  // A branch the token can't read leaves its optional policy file unread too. The report goes on
  // without it: every check that reads the branch is then unknown, so it can't pass, and a policy
  // can only name a check or relax one. A policy file that can't be read from a branch that can,
  // or one named with --policy or --policy-repository, is an error.
  const branchUnread = Boolean(inputs.summary.unknown) && !policyRepository;
  if (inputs.policy.unknown && (!branchUnread || options.explicitPolicy)) {
    return stop(EXIT.environment, `couldn't read the policy file ${policyPath} (${inputs.policy.unknown})`);
  }
  if (inputs.policy.value) {
    try {
      policy = parsePolicyFile(inputs.policy.value.text);
    } catch (problem) {
      return stop(EXIT.config, `the policy file ${policyPath} isn't valid: ${problem.message}`);
    }
  } else if (options.explicitPolicy) {
    return stop(EXIT.config, `no policy file ${policyPath} at ${policyRepository ? policyRef.slice(0, 12) : branch}`);
  } else {
    source = { source: "default", path: policyPath };
  }

  const report = assessPolicy({
    settings,
    inputs,
    policy,
    expect: { branch, configPath, policyPath, policyRepository, check: options.check },
  });
  if (typeof governance === "function") {
    // Recommended checks only: they can't change ok, failed or unknown, which count required ones.
    // A governance function that throws or answers oddly adds nothing: it can't change the exit code.
    const added = await Promise.resolve()
      .then(() => governance({ repository, branch, commit: head.commit, files: inputs.tree, settings, token, get }))
      .catch(() => []);
    if (Array.isArray(added)) report.checks.push(...added.filter((check) => check?.level === "recommended"));
  }
  if (options.json) {
    out(
      jsonText({
        ...head,
        ok: report.ok,
        policy: source,
        checks: report.checks.map((check) => ({ ...check, detail: printable(check.detail) })),
        failed: report.failed,
        unknown: report.unknown,
      })
    );
  } else if (options.verdictOnly) {
    out(policyLines({ ...head, ...report }).at(-1));
  } else {
    for (const line of policyLines({ ...head, ...report })) out(line);
  }
  return report.ok ? EXIT.ok : EXIT.findings;
}

/**
 * A report as text: one line per check, then the verdict. Each line is plain text (`printable`),
 * so a detail can't start a line the runner reads as a workflow command. `report` is a
 * `ci-kit.policy/v1` document, or `assessPolicy`'s answer with the document's head.
 */
export function policyLines({ repository, branch, commit, ok, checks, failed, unknown }) {
  const at = commit ? `${repository}@${branch} (${commit.slice(0, 12)})` : `${repository}@${branch}`;
  return [
    ...checks.map((check) =>
      printable(
        `${MARK[check.status]} ${check.id}${check.level === "recommended" ? " (recommended)" : ""}: ${check.detail}`
      )
    ),
    printable(
      ok
        ? `policy: compliant. Every required check of ${at} was read and passes.`
        : `policy: not shown compliant. ${failed} required check(s) failed, ${unknown} couldn't be read.`
    ),
  ];
}
