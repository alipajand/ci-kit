/**
 * `ci-kit agent draft` (R16, #29): reviewable drafts of a contribution, written from a
 * `ci-kit.contribution/v1` contract (the document `ci-kit agent plan` prints) into a directory the
 * caller names. It reads the contract file, the clone's objects, and through the injected readers
 * (GET requests, src/github.mjs) the token's identity and the grants; it writes files for a
 * person to review and nothing else. It pushes nothing, opens nothing, makes no network write and
 * never applies a draft to the working tree.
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
 * A contract authorizes nothing. Its digest is an unkeyed SHA-256 over its derived and declared
 * fields: it shows that nobody edited those fields in a contract `agent plan` printed. It doesn't
 * cover `plan`, whose steps can change without changing the digest (only the plan's bounds are
 * checked). And anyone can write a contract with any identity, scope and decisions and compute a
 * digest that covers it. So `contractProblems` is only
 * a precondition (its schema, its digest, a known kind, an unambiguous scope, a plan within
 * bounds), and the draft is authorized through R15, as `ci-kit agent authorize` decides:
 *
 * - the token's identity (`GET /user`) must be known and be the contract's `agent.identity`;
 * - the grants come from their trusted source only, the default branch's tip (never the clone,
 *   the contract or an option), for the repository `--repository` names, which must be the
 *   contract's;
 * - `artifact.write` must allow writing every draft into `--out`, an existing directory outside
 *   the clone's working tree (`outsideWorktree`);
 * - with `--head`, `branch.push-draft` must allow the change's actual objects on the contract's
 *   branch, and the contract's base must be in the default branch's history.
 *
 * A change at `--head` must also stay inside `task.scope`, with text files only and no symbolic
 * link, submodule or type change. Any problem or any decision other than allow refuses the whole
 * draft: nothing is written.
 *
 * The same contract (and head) always gives the same bytes: no clock, no absolute path, no
 * environment. Writes go through src/cli.mjs's writer: idempotent, staged in full, never through a
 * symbolic link (none on the way from the working directory down to `--out` either), and a file
 * that differs is only replaced with `--force`.
 */

import { lstatSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { EXIT, applyWrites, contractOf, jsonText, planWrite, printable, unifiedDiff, writeTarget } from "../cli.mjs";
import { codeBlock, plainText, postedText } from "../encode.mjs";
import { parseConfig } from "../config.mjs";
import { changeGraph } from "../explain.mjs";
import { isPlainBranch, pathAtCommit } from "../github.mjs";
import { verifierImplementation } from "../implementation.mjs";
import { loadSchema, validate } from "../json-schema.mjs";
import { authorize, policyFromLoad } from "./authorize.mjs";
import {
  actorOf,
  baseOf,
  blobAt,
  changesBetween,
  commitOf,
  isAncestorOf,
  objectsBetween,
  outsideWorktree,
  protectionOf,
  resultJobOf,
} from "./context.mjs";
import { CONTRIBUTION_CONTRACT, digestOf, planProblems } from "./contribution.mjs";
import { encodingOf } from "./facts.mjs";
import { raisedBy } from "./findings/index.mjs";
import { gitBlobId, sha256 } from "./grants.mjs";
import { resolveEnvelopeSources } from "./envelope.mjs";
import { capabilityDigest } from "./plan-command.mjs";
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
 * Why `claim` can't be drafted or published from: `[]` when it is a well-formed contract whose
 * digest covers its fields. The schema, the digest over the derived and declared fields, a known
 * kind, an unambiguous scope, a plain branch, a plan within bounds, a known identity and an allow
 * for every capability it records.
 *
 * A precondition, never an authorization: the digest is unkeyed, so it detects an edit to a
 * contract `agent plan` printed and nothing more. Anyone can write a contract with any identity,
 * scope and decisions and a digest that covers them, and pass this check. What may be written is
 * decided by R15, against the token's identity and the trusted grants (`runDraft`, and
 * src/agent/publish.mjs's `grant` check).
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

/**
 * Text when `bytes` is strict UTF-8 with no NUL in git's probe, else null (binary). A byte order
 * mark is kept (`ignoreBOM`): the patch must give back the blob's bytes, the mark included.
 */
function textOf(bytes) {
  if (bytes === null) return "";
  if (encodingOf(bytes) !== "text") return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The change from the contract's base to `head` in the clone at `root`: `{ change }` with
 * `{ head, entries: [{ status, path, oldMode, newMode }], patch }`, or `{ problems }`. Every
 * commit, tree and blob is read through `changesBetween` and `blobAt`, checked against its id, so
 * the patch is the same whatever git's diff settings or attributes say. The head must descend
 * from the base, change something, and change only regular text files inside `task.scope`: a
 * patch can't carry a binary file, so one (either side) refuses the change, by path.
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

  // Every blob first, checked against its id: a binary one refuses the change before any patch.
  const read = [];
  const binary = [];
  for (const { path, oldMode, newMode, oldId, newId } of between.changes) {
    const before = oldId === null ? null : blobAt(root, oldId);
    const after = newId === null ? null : blobAt(root, newId);
    if (before === undefined || after === undefined) {
      return { problems: [printable(`${path}: a blob couldn't be read and checked against its id`)] };
    }
    const textBefore = textOf(before);
    const textAfter = textOf(after);
    if (textBefore === null || textAfter === null) binary.push(path);
    read.push({ path, oldMode, newMode, oldId, newId, textBefore, textAfter });
  }
  if (binary.length > 0) {
    return {
      problems: [
        printable(
          `a binary file can't be carried by the patch, so the change isn't drafted: ${binary.slice(0, 20).join(", ")}`
        ),
      ],
    };
  }

  const out = [];
  const listed = [];
  const zero = "0".repeat(base.length);
  for (const { path, oldMode, newMode, oldId, newId, textBefore, textAfter } of read) {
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
    if (oldId !== newId) {
      // The hunks only: the file header is git's, with /dev/null for an added or removed file.
      const hunks = unifiedDiff(path, textBefore, textAfter).split("\n").slice(2, -1);
      if (hunks.length > 0) {
        out.push(`--- ${a}`, `+++ ${b}`);
        // One line at a time: a spread of a large file's lines would pass the engine's argument limit.
        for (const line of hunks) out.push(line);
      }
    }
    listed.push({
      status: oldId === null ? "added" : newId === null ? "deleted" : "modified",
      path,
      oldMode,
      newMode,
    });
  }
  return { change: { head, entries: listed, patch: `${out.join("\n")}\n` } };
}

// Contract text is asserted, and a pull request body or a comment is posted: each value is
// inline Markdown that can't add markup, a link or a mention (postedText). Code blocks never mention.
const md = postedText;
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
          return `${STATUS[entry.status]} ${entry.path}${mode}`;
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

const unsafe = (message) => Object.assign(new Error(message), { code: "EUNSAFE" });

/**
 * Throws `EUNSAFE` when a symbolic link is on the way down to `dir`: each existing component of
 * `dir` below the deepest directory it shares with `from` is looked up with `lstat`, `dir` itself
 * included. `from` is where the caller stands (the working directory `--out` is resolved from),
 * trusted as it is, with the directories above it; below them, a link anywhere on the way to
 * `dir` refuses. With no `from`, every component from the file system's root is looked up. The
 * writer resolves its root with realpath, so a link on the way would otherwise be followed.
 */
export function linkOnTheWay(dir, from = parse(dir).root) {
  const target = resolve(dir);
  const mine = resolve(from).split(sep);
  const theirs = target.split(sep);
  let shared = 0;
  while (shared < mine.length && shared < theirs.length && mine[shared] === theirs[shared]) shared++;
  let at = theirs.slice(0, shared).join(sep) || parse(target).root;
  for (const part of theirs.slice(shared).filter(Boolean)) {
    at = join(at, part);
    let stat;
    try {
      stat = lstatSync(at);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw unsafe(
        `${printable(at === target ? target : `${at}, on the way to ${target},`)} is a symbolic link; nothing is written through one`
      );
    }
  }
}

/**
 * Writes `files` into the directory `dir` through src/cli.mjs's writer: `planWrite` and
 * `applyWrites`, so each path must be plain and relative (no `..`, nothing absolute), no part of
 * it a symbolic link, and a file that differs is replaced only with `force`. Neither `dir` nor any
 * directory on the way down to it from `from` may be a symbolic link (`linkOnTheWay`). Throws
 * `EUNSAFE` otherwise. Returns the plans with `written` set.
 */
export function writeDrafts(dir, files, { force = false, dryRun = false, from } = {}) {
  linkOnTheWay(dir, from);
  let stat = null;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat !== null && !stat.isDirectory()) {
    throw Object.assign(new Error(`${printable(dir)} isn't a directory`), { code: "ENOTDIR" });
  }
  const plans = files.map((file) => planWrite(dir, file.path, file.content, { replace: force }));
  return applyWrites(dir, plans, { dryRun });
}

/**
 * Where the drafts would go, checked before anything is read or decided: no symbolic link on the
 * way down to `dir` from `from`, `dir` an existing directory (`artifact.write` is decided on the
 * files' real place, so their directory must exist), and no draft's name in it a symbolic link or
 * a path that isn't plain. Throws `EUNSAFE`, `ENOTDIR` or `ENOENT`.
 */
function placeDrafts(dir, files, from) {
  linkOnTheWay(dir, from);
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw Object.assign(new Error(`${printable(dir)} isn't a directory`), { code: "ENOTDIR" });
  for (const file of files) writeTarget(dir, file.path);
}

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const utf8 = new TextDecoder();

/**
 * The kind envelope sources at the base the grants were read at (`commit`), as `agent plan`
 * resolves them (src/agent/envelope.mjs): the base's config, read through the API and checked
 * against its blob id (`base` from `baseOf`), and the clone's graph and file listing at that
 * commit. `{ sources, notes }`. Fail closed: what can't be read adds no path, so a sourced kind's
 * paths stay outside its envelope (#137 review).
 */
export function envelopeAtBase({ clone, commit, base, kind }) {
  const notes = [];
  let config = null;
  const file = base.unknown ? null : (base.config ?? null);
  if (file && COMMIT.test(file.blob ?? "") && gitBlobId(file.bytes, file.blob.length) === file.blob) {
    try {
      config = parseConfig(utf8.decode(file.bytes), base.configPath ?? undefined);
    } catch (error) {
      notes.push(`the base's config can't be read: ${error.message}`);
    }
  }
  let graph = null;
  if (config !== null) {
    try {
      graph = changeGraph(clone, config, commit, commit).graph;
    } catch (error) {
      notes.push(`the clone can't read the base's graph at ${commit} (${error.message})`);
    }
  }
  const envelope = resolveEnvelopeSources({
    kind,
    config,
    graph,
    listFiles: () => {
      if (!COMMIT.test(commit ?? "")) throw new Error("the base commit isn't known");
      return pathAtCommit(clone, commit, "").files;
    },
  });
  return { sources: envelope.sources, notes: [...notes, ...envelope.notes] };
}

/**
 * R15's decisions for a draft of contract `c`, which already passed `contractProblems`: the
 * grants from the default branch's tip (never the clone, the contract or an option), the token's
 * identity, which must be the contract's, then `artifact.write` for every draft in `dir` and, with
 * `change`, `branch.push-draft` over the change's actual objects, from a base in the default
 * branch's history. `{ exit, problems, notes, authorizations }`: exit 0 when every decision is an
 * allow, 1 refused, 3 invalid grants, 4 grants or an identity that couldn't be read.
 */
async function authorizeDraft({ c, repository, clone, dir, files, change, env, readers, loadGrants }) {
  const problems = [];
  const notes = [];
  const authorizations = [];
  const answer = (exit) => ({ exit, problems, notes, authorizations });
  const loaded = await loadGrants({ repository, trust: { kind: "default-branch" }, reader: readers.grants });
  if (loaded.status !== "loaded") {
    problems.push(
      loaded.status === "absent"
        ? "there is no grants file, so nothing is granted"
        : `the grants are ${loaded.status}${loaded.reason ? `: ${loaded.reason}` : ""}`
    );
    for (const problem of (loaded.problems ?? []).slice(0, 20))
      notes.push(`grants ${problem.pointer || "/"}: ${problem.message}`);
    if (loaded.status === "invalid") return answer(EXIT.config);
    if (loaded.status !== "absent") return answer(EXIT.environment);
  }
  const identity = await actorOf(readers.context);
  if (identity.unknown) {
    problems.push(`the identity is unknown: ${identity.unknown}`);
    return answer(EXIT.environment);
  }
  const contracted = c.agent.identity;
  if (contracted.type !== identity.actor.type || contracted.id !== identity.actor.id) {
    problems.push("the token's identity isn't the contract's");
    return answer(EXIT.findings);
  }
  if (loaded.status === "absent") return answer(EXIT.findings);

  // The repository the grants govern, and the commit they were read at, from the loader.
  const governed = loaded.source?.redirectedFrom ?? loaded.source;
  if (governed?.repository?.id !== c.repository.id) {
    problems.push("the contract's repository id isn't the one the grants govern");
  }
  const base = await baseOf(readers.context, repository, governed?.commit, undefined);
  if (base.unknown) notes.push(`the base's policy paths are unknown: ${base.unknown}`);
  if (base.configUnknown) notes.push(`the config path is unknown: ${base.configUnknown}`);
  const configPath = base.unknown ? undefined : (base.configPath ?? undefined);
  const resultJob = base.unknown || base.configPath === null ? null : resultJobOf(base.config);
  const policy = policyFromLoad(loaded, base.unknown ? "unknown" : { workflows: base.workflows });
  // The ci-kit that decided, when it runs as a pinned action: recorded, never read for the decision.
  const implementation = verifierImplementation(env);
  // The kind's envelope sources, resolved at the same base, as agent plan resolves them: without
  // them a sourced kind (tests, adr, infrastructure, database-migration) has an empty envelope.
  const envelope =
    change === null
      ? { sources: {}, notes: [] }
      : envelopeAtBase({ clone, commit: governed?.commit, base, kind: c.task.kind });
  notes.push(...envelope.notes);
  const decide = (action, target, objects) => {
    const record = authorize(
      policy,
      {
        repository: { id: governed?.repository?.id },
        actor: identity.actor,
        target,
        configPath,
        envelopeSources: envelope.sources,
      },
      { action, kind: c.task.kind, objects },
      { implementation }
    );
    authorizations.push({
      contract: "ci-kit.authorization/v1",
      action,
      decision: record.decision,
      reason: record.reason ?? "allowed",
      digest: capabilityDigest(record),
    });
    if (record.decision !== "allow") {
      problems.push(`${action} is denied: ${record.reason} (step ${record.step}): ${record.detail}`);
    }
  };

  // Writing the drafts: every file, at its real place, outside the clone's working tree.
  const places = files.map((file) => outsideWorktree(clone, join(dir, file.path)));
  const outside = places.every((place) => place === true) ? true : places.includes(false) ? false : "unknown";
  decide("artifact.write", { type: "artifact", outsideWorktree: outside }, []);

  // The push the patch prepares: the change's actual objects, from a commit in the history of the
  // default branch the grants were read at, onto the contract's branch.
  if (change !== null) {
    let bound = false;
    try {
      bound = (await readers.context.ancestor(repository, c.base.sha, governed?.commit)) === true;
    } catch {
      bound = false;
    }
    let objects = "unknown";
    if (!bound) {
      problems.push(`the contract's base isn't in the history of ${repository}'s default branch`);
    } else if (configPath === undefined) {
      notes.push("the config path is unknown, so the change's lint key can't be read");
    } else {
      const found = objectsBetween(clone, c.base.sha, change.head, { configPath, resultJob });
      if (found.unknown) notes.push(`the change's objects are unknown: ${found.unknown}`);
      else objects = found.objects;
    }
    const target =
      c.task.branch === undefined
        ? { type: "branch" }
        : {
            type: "branch",
            branch: c.task.branch,
            protected: await protectionOf(readers.context, repository, c.task.branch),
          };
    decide("branch.push-draft", target, objects);
  }
  return answer(problems.length > 0 ? EXIT.findings : EXIT.ok);
}

/**
 * The first line of a draft's text report: drafted, a dry run, refused before any write, or
 * stopped after some files were written (the file lines then say which) (#137 review).
 */
export function draftHeadline(document) {
  if (document.ok) {
    const kind = document.contract ? ` (${document.contract.kind})` : "";
    return `draft: ${document.dryRun ? "dry run, nothing written" : "drafted"}${kind}`;
  }
  return document.files.some((file) => file.written === true)
    ? "draft: stopped after a partial write; the files below say which were written"
    : "draft: refused, nothing written";
}

const VERB = {
  create: ["wrote", "would write"],
  unchanged: ["unchanged", "unchanged"],
  overwrite: ["replaced", "would replace"],
  kept: ["kept (differs; --force replaces it)", "kept (differs; --force replaces it)"],
};

/**
 * Runs `ci-kit agent draft` with parsed `options` (`contract` path, `out` directory, `head`,
 * `force`, `dry-run`, `json`, `root`). `claim` is the parsed contract, `repository` the one
 * `--repository` (or GITHUB_REPOSITORY) names, `readers` `{ grants, context }` the API reads and
 * `loadGrants` the trusted loader. Exit 0 drafted (or would be), 1 refused (nothing written), 3
 * an invalid grants file, 4 grants or an identity that couldn't be read, or a write that couldn't
 * be made safely.
 */
export async function runDraft({ options, claim, cwd, out, repository, env = {}, readers, loadGrants }) {
  const dryRun = options["dry-run"] === true;
  const problems = contractProblems(claim);
  const notes = [];
  const summary = (contract) =>
    contract
      ? { digest: contract.digest, kind: contract.task.kind, repository: contract.repository.name, base: contract.base }
      : null;
  const valid = problems.length === 0 ? claim : null;
  let change = null;
  if (valid !== null) {
    if (valid.repository.name !== repository) {
      problems.push(printable(`the contract is for ${valid.repository.name}, not ${repository}`));
    }
    if (options.head !== undefined) {
      if (templateOf(valid.task.kind).target === "comment") {
        problems.push(`kind ${valid.task.kind} changes no path, so --head doesn't apply`);
      } else {
        const found = changeOf(resolve(cwd, options.root ?? "."), valid, options.head);
        if (found.problems) problems.push(...found.problems);
        else change = found.change;
      }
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
    authorizations: [],
    problems,
    notes,
  };
  const finish = (exit) => {
    if (options.json) {
      out(jsonText(document));
    } else {
      out(printable(draftHeadline(document)));
      for (const file of document.files) out(printable(`  ${VERB[file.action][dryRun ? 1 : 0]} ${file.path}`));
      for (const item of document.authorizations) out(printable(`  ${item.action}: ${item.decision}`));
      for (const item of document.problems) out(`  problem: ${printable(item)}`);
      for (const item of document.notes) out(`  note: ${printable(item)}`);
      if (document.error) out(`  error: ${printable(document.error)}`);
    }
    return exit;
  };
  const failed = (error) => {
    document.error = printable(
      error.code === "EUNSAFE" || error.code === "ENOTDIR" || error.code === "ECHANGED"
        ? error.message
        : `the drafts can't be written (${error.code ?? "error"})`
    );
    return finish(EXIT.environment);
  };
  if (problems.length > 0) return finish(EXIT.findings);

  const files = draftFiles(valid, change);
  const dir = resolve(cwd, options.out);
  try {
    placeDrafts(dir, files, cwd);
  } catch (error) {
    if (error.code !== "ENOENT") return failed(error);
    problems.push("--out isn't an existing directory: create it outside the clone, then draft into it");
    return finish(EXIT.findings);
  }

  const decided = await authorizeDraft({
    c: valid,
    repository,
    clone: resolve(cwd, options.root ?? "."),
    dir,
    files,
    change,
    env,
    readers,
    loadGrants,
  });
  document.authorizations = decided.authorizations;
  problems.push(...decided.problems.map(printable));
  notes.push(...decided.notes.map(printable));
  if (decided.exit !== EXIT.ok) return finish(decided.exit);

  try {
    const written = writeDrafts(dir, files, { force: options.force === true, dryRun, from: cwd });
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
    return failed(error);
  }
  document.ok = true;
  const kept = document.files.filter((file) => file.action === "kept").length;
  if (kept > 0) notes.push(`${kept} file(s) differ from this draft and were kept; --force replaces them`);
  notes.push(
    "Drafts only: nothing was pushed, opened, posted or applied. `ci-kit agent publish` checks what opening a draft pull request would need, and refuses the remote write in this release."
  );
  return finish(EXIT.ok);
}
