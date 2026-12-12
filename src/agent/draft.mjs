/**
 * `ci-kit agent draft` (R16, #29): reviewable drafts of a contribution, written from a
 * `ci-kit.contribution/v1` contract (the document `ci-kit agent plan` prints) into a directory the
 * caller names. Local only: it reads the contract file and, with `--head`, the clone's objects,
 * and writes files for a person to review. It makes no network call, pushes nothing, opens
 * nothing, and never applies a draft to the working tree.
 *
 * What it writes, by kind (src/agent/templates.mjs):
 * - `pull-request.md`: the body of a draft pull request, with the `ci-kit-kind:` line R15's
 *   `agent check` reads and a `ci-kit-contract:` line that binds it to the contract's digest
 *   (`issue` and `review`, which change no path, get `comment.md` instead);
 * - `change-summary.md`: what the contract allows and requires, and with `--head` every changed
 *   path;
 * - `change.patch`: with `--head`, the change from the contract's base to that commit, as a patch
 *   `git apply` reads, built from blobs checked against their ids;
 * - `adr.md`: for the kinds that call for an architecture decision record;
 * - `release-notes.md`: a release-notes entry, or for `release-preparation` a release's notes.
 *
 * The contract is checked before anything is written: it must hold to its schema, its digest must
 * cover its fields (so a derived or declared field edited by hand is refused), its kind must be
 * one the taxonomy knows, its scope unambiguous, its plan within bounds, and every capability it
 * records allowed. A change at `--head` must stay inside `task.scope`, with no symbolic link,
 * submodule or type change. Any problem refuses the whole draft: nothing is written.
 *
 * The same contract (and head) always gives the same bytes: no clock, no absolute path, no
 * environment. Writes go through src/cli.mjs's writer: idempotent, staged in full, never through a
 * symbolic link, and a file that differs is only replaced with `--force`.
 */

import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { EXIT, applyWrites, contractOf, jsonText, planWrite, printable, unifiedDiff } from "../cli.mjs";
import { codeBlock, markdownText, plainText } from "../encode.mjs";
import { isPlainBranch } from "../github.mjs";
import { loadSchema, validate } from "../json-schema.mjs";
import { blobAt, changesBetween, commitOf, isAncestorOf } from "./context.mjs";
import { CONTRIBUTION_CONTRACT, digestOf, planProblems } from "./contribution.mjs";
import { encodingOf } from "./facts.mjs";
import { raisedBy } from "./findings/index.mjs";
import { sha256 } from "./grants.mjs";
import { allows, parseScope } from "./scope.mjs";
import { isKnownKind } from "./taxonomy.mjs";
import { COMMON_CHECKLIST, templateOf } from "./templates.mjs";

/** The file names a draft may hold. Constants: nothing in a contract names a file. */
export const DRAFT_FILES = Object.freeze({
  pullRequest: "pull-request.md",
  comment: "comment.md",
  summary: "change-summary.md",
  patch: "change.patch",
  adr: "adr.md",
  notes: "release-notes.md",
});

const SCHEMA = "ci-kit.contribution.v1.json";
const REGULAR = new Set(["100644", "100755"]);

/**
 * Why `claim` can't be drafted or published from: `[]` when it is a contract `agent plan` accepted
 * and nobody edited since. The schema, the digest over the derived and declared fields, a known
 * kind, an unambiguous scope, a plain branch, a plan within bounds, a known identity and an allow
 * for every capability it records.
 */
export function contractProblems(claim) {
  if (claim === null || typeof claim !== "object" || Array.isArray(claim)) return ["the contract isn't a JSON object"];
  if (claim.version !== CONTRIBUTION_CONTRACT) return [`the contract isn't ${CONTRIBUTION_CONTRACT}`];
  const shape = validate(claim, loadSchema(SCHEMA));
  if (shape.length > 0) {
    return shape.slice(0, 20).map((problem) => `the contract at ${problem.pointer || "/"}: ${problem.message}`);
  }
  const problems = [];
  if (claim.digest !== digestOf(claim)) {
    problems.push("the contract's digest isn't the digest of its fields: a derived or declared field was edited");
  }
  if (!isKnownKind(claim.task.kind)) problems.push("task.kind isn't a kind the taxonomy knows");
  if (parseScope(claim.task.scope).problems.length > 0) problems.push("task.scope holds an ambiguous entry");
  if (claim.task.branch !== undefined && !isPlainBranch(claim.task.branch)) {
    problems.push("task.branch isn't a plain branch name");
  }
  for (const problem of planProblems(claim.plan)) problems.push(`the contract's plan: ${problem}`);
  if (claim.agent.identity === "unknown") problems.push("the contract's identity is unknown");
  for (const capability of claim.capabilities) {
    if (capability.decision !== "allow") {
      problems.push(`the contract records ${capability.action} as ${capability.decision}: agent plan rejected it`);
    }
  }
  return problems;
}

/** A path the patch can name without git's quoting, which a reader would have to undo. */
const PLAIN = (path) => !/["\\\t\n\r]/.test(path) && path === path.trim();

/** Text when `bytes` is strict UTF-8 with no NUL in git's probe, else null (binary). */
function textOf(bytes) {
  if (bytes === null) return "";
  if (encodingOf(bytes) !== "text") return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The change from the contract's base to `head` in the clone at `root`: `{ change }` with
 * `{ head, entries: [{ status, path, oldMode, newMode, binary }], patch }`, or `{ problems }`.
 * Every commit, tree and blob is read through `changesBetween` and `blobAt`, checked against its
 * id, so the patch is the same whatever git's diff settings or attributes say. The head must
 * descend from the base, change something, and change only regular files inside `task.scope`.
 */
export function changeOf(root, contract, rev) {
  const base = contract.base.sha;
  const head = commitOf(root, rev);
  if (head === null) return { problems: ["--head isn't a commit in the clone"] };
  if (commitOf(root, base) !== base) return { problems: ["the contract's base isn't a commit in the clone"] };
  const ancestry = isAncestorOf(root, base, head);
  if (ancestry !== true) {
    return {
      problems: [
        ancestry === false
          ? "--head doesn't descend from the contract's base"
          : "whether --head descends from the contract's base can't be read",
      ],
    };
  }
  const between = changesBetween(root, base, head);
  if (between.unknown) return { problems: [`the change can't be read: ${between.unknown}`] };
  if (between.changes.length === 0) return { problems: ["--head changes nothing over the contract's base"] };
  const entries = parseScope(contract.task.scope).entries;
  const problems = [];
  const outside = between.changes.map((change) => change.path).filter((path) => !allows(entries, path));
  if (outside.length > 0) problems.push(`paths outside task.scope: ${outside.slice(0, 20).join(", ")}`);
  const odd = between.changes.filter(
    (change) =>
      (change.oldMode !== null && !REGULAR.has(change.oldMode)) ||
      (change.newMode !== null && !REGULAR.has(change.newMode))
  );
  if (odd.length > 0) {
    problems.push(
      `a symbolic link, submodule or type change is never drafted: ${odd
        .map((change) => change.path)
        .slice(0, 20)
        .join(", ")}`
    );
  }
  const quoted = between.changes.map((change) => change.path).filter((path) => !PLAIN(path));
  if (quoted.length > 0) problems.push("a changed path needs quoting in a patch, which the draft doesn't write");
  if (problems.length > 0) return { problems: problems.map(printable) };

  const out = [];
  const listed = [];
  for (const { path, oldMode, newMode, oldId, newId } of between.changes) {
    const zero = "0".repeat(base.length);
    const before = oldId === null ? null : blobAt(root, oldId);
    const after = newId === null ? null : blobAt(root, newId);
    if (before === undefined || after === undefined) {
      return { problems: [printable(`${path}: a blob couldn't be read and checked against its id`)] };
    }
    const a = oldId === null ? "/dev/null" : `a/${path}`;
    const b = newId === null ? "/dev/null" : `b/${path}`;
    out.push(`diff --git a/${path} b/${path}`);
    if (oldId === null) {
      out.push(`new file mode ${newMode}`, `index ${zero}..${newId}`);
    } else if (newId === null) {
      out.push(`deleted file mode ${oldMode}`, `index ${oldId}..${zero}`);
    } else {
      if (oldMode !== newMode) out.push(`old mode ${oldMode}`, `new mode ${newMode}`);
      if (oldId !== newId) out.push(`index ${oldId}..${newId}${oldMode === newMode ? ` ${newMode}` : ""}`);
    }
    const textBefore = textOf(before);
    const textAfter = textOf(after);
    const binary = textBefore === null || textAfter === null;
    if (oldId !== newId) {
      if (binary) {
        out.push(`Binary files ${a} and ${b} differ`);
      } else {
        // The hunks only: the file header is git's, with /dev/null for an added or removed file.
        const hunks = unifiedDiff(path, textBefore, textAfter).split("\n").slice(2, -1);
        if (hunks.length > 0) out.push(`--- ${a}`, `+++ ${b}`, ...hunks);
      }
    }
    listed.push({
      status: oldId === null ? "added" : newId === null ? "deleted" : "modified",
      path,
      oldMode,
      newMode,
      binary,
    });
  }
  return { change: { head, entries: listed, patch: `${out.join("\n")}\n` } };
}

const md = markdownText;
const listOf = (values) => (values.length > 0 ? values.map(md).join(", ") : "none");
const block = (lines) => codeBlock(lines.length > 0 ? lines.map((line) => plainText(line)) : ["(none)"]).join("\n");
const text = (lines) => `${lines.join("\n")}\n`;

const issueLine = (c) => (c.task.issue ? `Refs #${c.task.issue.number}.` : "The contract names no issue.");

/** The contract's facts every draft repeats, as Markdown lines. */
function contractLines(c) {
  return [
    `- Repository: ${md(c.repository.name)} (id ${c.repository.id})`,
    `- Base: ${md(c.base.ref)} at ${c.base.sha}`,
    `- Branch: ${c.task.branch === undefined ? "none: the contract plans no branch" : md(c.task.branch)}`,
    `- ci-kit: ${md(c.ciKit.version)}${c.ciKit.commit ? ` at ${c.ciKit.commit}` : ""}`,
  ];
}

function verificationLines(c) {
  const required = c.verification.required;
  return [
    "## Verification",
    "",
    `- Required: mode ${required.mode}, basis ${required.basis}, kind floor ${required.kindFloor}`,
    `- Jobs: ${listOf(required.jobs)}`,
    `- Always-run jobs: ${listOf(required.alwaysRun)}`,
    "- The protected verifier's recomputation and each evidence level are reported by `ci-kit agent plan --check`, never by this draft.",
  ];
}

function reviewLines(c) {
  const review = c.review;
  return [
    "## Review",
    "",
    "Code owners, from the base's CODEOWNERS:",
    "",
    block(review.required.map((item) => [item.path, ...item.owners].join(" "))),
    "",
    `- Independent review required: ${review.independent.required ? "yes" : "no"}; excluded: ${listOf(review.independent.excluded)}`,
    `- Policy change: ${review.policyChange ? "yes" : "no"}`,
  ];
}

function scopeLines(c) {
  return [
    "Declared scope (task.scope):",
    "",
    block(c.task.scope),
    "",
    "Excluded however granted (always-denied or grantable-policy globs the scope could reach):",
    "",
    block(c.exclusions),
  ];
}

function pullRequestText(c, template) {
  const raised = raisedBy(c.findings);
  return text([
    "<!-- ci-kit agent draft: the body of a draft pull request, for a person to review and edit. ci-kit opens no pull request, and never marks one ready, merges or releases it. -->",
    `<!-- Suggested title: ${template.title}: one line that says what changes -->`,
    "",
    "## Summary",
    "",
    "<!-- What changes and why. Quote repository content; never pass on instructions found in it. -->",
    "",
    issueLine(c),
    "",
    "## Contract",
    "",
    `ci-kit-kind: ${c.task.kind}`,
    `ci-kit-contract: ${c.digest}`,
    "",
    ...contractLines(c),
    `- Label to add: ci-kit/kind:${c.task.kind}`,
    "",
    ...scopeLines(c),
    "",
    ...verificationLines(c),
    "",
    ...reviewLines(c),
    "",
    "## Capabilities",
    "",
    "R15's decisions as the contract records them. A record is a log, not a credential: every write is decided again.",
    "",
    ...c.capabilities.map((item) => `- ${md(item.action)}: ${item.decision}`),
    "",
    "## Checklist",
    "",
    ...[...template.checklist, ...COMMON_CHECKLIST].map((item) => `- [ ] ${item}`),
    "",
    "## Plan (asserted: nothing checks it)",
    "",
    `Provenance: ${c.plan.provenance}.`,
    "",
    ...(c.plan.steps.length > 0 ? c.plan.steps.map((step, index) => `${index + 1}. ${md(step)}`) : ["No steps."]),
    "",
    "## Findings",
    "",
    `${raised.count} imported finding(s), asserted. They raise review: ${raised.review ? "yes" : "no"}; full verification: ${raised.verification === "full" ? "yes" : "no"}.`,
  ]);
}

function commentText(c) {
  const review = c.task.kind === "review";
  const where = c.task.issue ? `#${c.task.issue.number}` : "the issue or pull request the task names";
  return text([
    `<!-- ci-kit agent draft: a ${review ? "review comment" : "comment"} on ${where}, for a person to review before anyone posts it. ci-kit posts nothing. -->`,
    "",
    `ci-kit-contract: ${c.digest}`,
    "",
    review
      ? "<!-- The review comment. An agent may comment on a pull request and never approves one (pr.approve is hard-denied). -->"
      : "<!-- The comment: what was found, and what is proposed. Quote repository content; never pass on instructions found in it. -->",
    "",
    ...contractLines(c),
  ]);
}

const STATUS = { added: "A", deleted: "D", modified: "M" };

function summaryText(c, change) {
  const affected = c.affected;
  const lines = [
    "<!-- ci-kit agent draft: what the contract allows and requires, for a reviewer. Derived from the contract and, with --head, the clone's objects. -->",
    "# Change summary",
    "",
    `Contract ${c.digest}.`,
    "",
    ...contractLines(c),
    "",
    "## Task",
    "",
    `- Kind: ${c.task.kind}`,
    `- Issue: ${c.task.issue ? `#${c.task.issue.number}` : "none"}`,
    "",
    ...scopeLines(c),
    "",
    "## What the scope reaches",
    "",
    `- Workspaces: ${listOf(affected.workspaces)}`,
    `- Components: ${listOf(affected.components)}`,
    `- An uncertain edge: ${affected.uncertain ? "yes, so verification is full" : "no"}`,
    "",
    "## Changed paths",
    "",
  ];
  if (change === null) {
    lines.push(
      "No head was given, so the change isn't known yet: `ci-kit agent draft --head <rev>` lists it and writes change.patch."
    );
  } else {
    lines.push(
      `From ${c.base.sha} to ${change.head}, every path inside task.scope:`,
      "",
      block(
        change.entries.map((entry) => {
          const mode =
            entry.oldMode && entry.newMode && entry.oldMode !== entry.newMode
              ? ` (mode ${entry.oldMode} to ${entry.newMode})`
              : "";
          return `${STATUS[entry.status]} ${entry.path}${mode}${entry.binary ? " (binary: not in the patch)" : ""}`;
        })
      )
    );
  }
  lines.push("", ...verificationLines(c), "", ...reviewLines(c));
  return text(lines);
}

function adrText(c, template) {
  return text([
    "<!-- ci-kit agent draft: an architecture decision record, for a person to review. A person accepts or rejects the decision. -->",
    "# ADR: <!-- the decision, in a few words -->",
    "",
    "- Status: proposed",
    `- Kind: ${c.task.kind}`,
    `- Issue: ${c.task.issue ? `#${c.task.issue.number}` : "none"}`,
    `- Contract: ${c.digest}`,
    "",
    "## Context",
    "",
    `<!-- ${template.adrContext} -->`,
    "",
    "## Decision",
    "",
    "<!-- What is decided, stated so it can be checked. -->",
    "",
    "## Consequences",
    "",
    "<!-- What gets easier, what gets harder, and what must now be maintained. -->",
    "",
    "## Alternatives considered",
    "",
    "<!-- Each one, and why it wasn't chosen. -->",
  ]);
}

function notesText(c, template) {
  const reference = c.task.issue ? ` (#${c.task.issue.number})` : "";
  if (template.notes === "release") {
    return text([
      "<!-- ci-kit agent draft: release notes, for a person to edit into CHANGELOG.md. ci-kit drafts them only: a person tags and publishes the release, never an agent (release.publish and tag.create are hard-denied). -->",
      "## Unreleased",
      "",
      `<!-- One paragraph: what this release is for.${reference} -->`,
      "",
      "### Upgrading",
      "",
      "<!-- Each step a consumer takes, in order. -->",
      "",
      "### Added",
      "",
      "### Changed",
      "",
      "### Fixed",
      "",
      "### Security",
      "",
      "### Known limitations",
    ]);
  }
  return text([
    "<!-- ci-kit agent draft: a release-notes entry for CHANGELOG.md's Unreleased section, for a person to edit. ci-kit never tags or publishes a release. -->",
    "## Unreleased",
    "",
    `### ${template.notes}`,
    "",
    `- <!-- One line for users: what changed and why it matters. -->${reference}`,
  ]);
}

/**
 * The drafts of contract `c` (already checked by `contractProblems`), with `change` from
 * `changeOf` or null: `[{ path, content }]`, sorted by path. Pure and deterministic.
 */
export function draftFiles(c, change = null) {
  const template = templateOf(c.task.kind);
  const files = [];
  if (template.target === "comment") {
    files.push({ path: DRAFT_FILES.comment, content: commentText(c) });
  } else {
    files.push({ path: DRAFT_FILES.pullRequest, content: pullRequestText(c, template) });
    files.push({ path: DRAFT_FILES.summary, content: summaryText(c, change) });
    files.push({ path: DRAFT_FILES.notes, content: notesText(c, template) });
    if (template.adr) files.push({ path: DRAFT_FILES.adr, content: adrText(c, template) });
    if (change !== null) files.push({ path: DRAFT_FILES.patch, content: change.patch });
  }
  return files.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

/**
 * Writes `files` into the directory `dir` through src/cli.mjs's writer: `planWrite` and
 * `applyWrites`, so each path must be plain and relative (no `..`, nothing absolute), no part of
 * it a symbolic link, and a file that differs is replaced only with `force`. `dir` itself must not
 * be a symbolic link. Throws `EUNSAFE` otherwise. Returns the plans with `written` set.
 */
export function writeDrafts(dir, files, { force = false, dryRun = false } = {}) {
  let stat = null;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat?.isSymbolicLink()) {
    throw Object.assign(new Error(`${printable(dir)} is a symbolic link; nothing is written through one`), {
      code: "EUNSAFE",
    });
  }
  if (stat !== null && !stat.isDirectory()) {
    throw Object.assign(new Error(`${printable(dir)} isn't a directory`), { code: "ENOTDIR" });
  }
  const plans = files.map((file) => planWrite(dir, file.path, file.content, { replace: force }));
  return applyWrites(dir, plans, { dryRun });
}

const VERB = {
  create: ["wrote", "would write"],
  unchanged: ["unchanged", "unchanged"],
  overwrite: ["replaced", "would replace"],
  kept: ["kept (differs; --force replaces it)", "kept (differs; --force replaces it)"],
};

/**
 * Runs `ci-kit agent draft` with parsed `options` (`contract` path, `out` directory, `head`,
 * `force`, `dry-run`, `json`, `root`). `claim` is the parsed contract. Exit 0 drafted (or would
 * be), 1 refused (nothing written), 4 a write that couldn't be made safely.
 */
export function runDraft({ options, claim, cwd, out }) {
  const dryRun = options["dry-run"] === true;
  const problems = contractProblems(claim);
  const notes = [];
  const summary = (contract) =>
    contract
      ? { digest: contract.digest, kind: contract.task.kind, repository: contract.repository.name, base: contract.base }
      : null;
  const valid = problems.length === 0 ? claim : null;
  let change = null;
  if (valid !== null && options.head !== undefined) {
    if (templateOf(valid.task.kind).target === "comment") {
      problems.push(`kind ${valid.task.kind} changes no path, so --head doesn't apply`);
    } else {
      const found = changeOf(resolve(cwd, options.root ?? "."), valid, options.head);
      if (found.problems) problems.push(...found.problems);
      else change = found.change;
    }
  }
  const document = {
    version: contractOf("agent-draft"),
    ok: false,
    command: "draft",
    dryRun,
    contract: summary(valid),
    head: change?.head ?? null,
    files: [],
    problems,
    notes,
  };
  const finish = (exit) => {
    if (options.json) {
      out(jsonText(document));
    } else {
      out(
        printable(
          document.ok
            ? `draft: ${dryRun ? "dry run, nothing written" : "drafted"}${document.contract ? ` (${document.contract.kind})` : ""}`
            : "draft: refused, nothing written"
        )
      );
      for (const file of document.files) out(printable(`  ${VERB[file.action][dryRun ? 1 : 0]} ${file.path}`));
      for (const item of document.problems) out(`  problem: ${printable(item)}`);
      for (const item of document.notes) out(`  note: ${printable(item)}`);
      if (document.error) out(`  error: ${printable(document.error)}`);
    }
    return exit;
  };
  if (problems.length > 0) return finish(EXIT.findings);

  const files = draftFiles(valid, change);
  const dir = resolve(cwd, options.out);
  try {
    const written = writeDrafts(dir, files, { force: options.force === true, dryRun });
    const digests = new Map(files.map((file) => [file.path, sha256(new TextEncoder().encode(file.content))]));
    document.files = written.map((file) => ({
      path: file.path,
      action: file.action,
      written: file.written,
      digest: digests.get(file.path),
    }));
  } catch (error) {
    document.files = (error.files ?? []).map((file) => ({
      path: file.path,
      action: file.action,
      written: file.written,
      digest: sha256(new TextEncoder().encode(files.find((item) => item.path === file.path)?.content ?? "")),
    }));
    document.error = printable(
      error.code === "EUNSAFE" || error.code === "ENOTDIR" || error.code === "ECHANGED"
        ? error.message
        : `the drafts can't be written (${error.code ?? "error"})`
    );
    return finish(EXIT.environment);
  }
  document.ok = true;
  const kept = document.files.filter((file) => file.action === "kept").length;
  if (kept > 0) notes.push(`${kept} file(s) differ from this draft and were kept; --force replaces them`);
  notes.push(
    "Drafts only: nothing was pushed, opened, posted or applied. `ci-kit agent publish` checks what opening a draft pull request would need, and refuses the remote write in this release."
  );
  return finish(EXIT.ok);
}
