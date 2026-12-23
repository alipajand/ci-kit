/**
 * `ci-kit agent publish` (R16, #29): the separate step that would open a draft's pull request, as
 * checks only. Remote publication is disabled in this release (no GitHub App, no new credential,
 * no network write), so this command always refuses the write itself, after it has evaluated and
 * reported every condition the write would need:
 *
 * - `contract`: a well-formed contract whose digest covers its fields (src/agent/draft.mjs
 *   `contractProblems`), for this repository, with a branch, and of a kind that opens a pull
 *   request. The digest only detects an edit; it authorizes nothing, so `grant` decides again;
 * - `draft`: the draft directory's `pull-request.md`, a regular file, naming the contract's digest
 *   and kind;
 * - `tree`: the clone is on the contract's branch, with nothing staged, changed or untracked, and
 *   its head descends from the contract's base and changes something;
 * - `base`: the contract's base is still the remote tip of its branch, read through the API (a
 *   local ref never counts), and the grants haven't changed since the contract. The repository is
 *   read again after the tip: a default branch that changed meanwhile is unknown, never stale;
 * - `grant`: the grants from their trusted source (R15: the default branch's tip, no option names
 *   another), the token's identity, which must be the contract's, and R15's decisions for
 *   `branch.push-draft` and `pr.open-draft` over the head's actual objects. An absent, invalid or
 *   unreadable grants file, an unknown identity or any deny is a refusal;
 * - `scope`: every changed path, old and new, inside `task.scope`, and no symbolic link,
 *   submodule or type change (as `agent draft` refuses one);
 * - `remote`: always `fail`. Nothing here pushes, opens, comments, marks anything ready, merges,
 *   approves, tags or releases.
 *
 * Every API read goes through src/github.mjs's readers (`apiGrantsReader`, `apiContextReader`),
 * and each is a GET. Exit codes: never 0. 1 refused, 3 an invalid grants file, 4 a grants file
 * that couldn't be read.
 */

import { resolve } from "node:path";
import { EXIT, contractOf, jsonText, printable, readTarget } from "../cli.mjs";
import { verifierImplementation } from "../implementation.mjs";
import { authorize, policyFromLoad } from "./authorize.mjs";
import { MAX_MANIFEST_BYTES } from "../adapters/reader.mjs";
import {
  actorOf,
  baseOf,
  changesBetween,
  envelopeAtBase,
  isAncestorOf,
  objectsBetween,
  protectionOf,
  resultJobOf,
  worktreeOf,
} from "./context.mjs";
import { DRAFT_FILES, contractProblems, linkOnTheWay } from "./draft.mjs";
import { capabilityDigest } from "./plan-command.mjs";
import { allows, parseScope } from "./scope.mjs";
import { templateOf } from "./templates.mjs";

/** Why a publication is refused even when every other check passes. */
export const REMOTE_DISABLED =
  "remote publication is disabled in this release: ci-kit makes no network write, so it pushes no branch and opens no pull request";

/** The checks, in the order they are reported. */
export const PUBLISH_CHECKS = Object.freeze(["contract", "draft", "tree", "base", "grant", "scope", "remote"]);

/** The largest pull request body read from a draft, in bytes: the checkout reader's limit. */
const BODY_LIMIT = MAX_MANIFEST_BYTES;
// A commit id of either hash, as the clone's reader gives it (src/agent/context.mjs).
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REGULAR = new Set(["100644", "100755"]);

const check = (name, reasons, unknown = false) => ({
  check: name,
  status: reasons.length === 0 ? "pass" : unknown ? "unknown" : "fail",
  reasons,
});

/**
 * The draft check: `pull-request.md` in `dir`, bound to contract `c` by its digest and kind lines.
 * No symbolic link on the way down to `dir` from `from` (where the caller stands), as the draft
 * writer requires, nor below it (#137 review).
 */
function draftCheck(dir, c, from) {
  let body;
  try {
    linkOnTheWay(dir, from);
    body = readTarget(dir, DRAFT_FILES.pullRequest);
  } catch (error) {
    // A path that isn't allowed and a body that is too large fail; a read that failed
    // (EACCES, an I/O error) is unknown, never a pass (#137 review).
    // The checkout reader reports a failed read as EUNSAFE too: "can't read <path> (<code>)".
    const message = error.message ?? "";
    const failedRead = / \(([A-Z0-9]+)\)$/.exec(message);
    const unread = error.code !== "EUNSAFE" || (/^can't read /.test(message) && failedRead !== null);
    const reason = /is larger than \d+ bytes/.test(message)
      ? `is larger than ${BODY_LIMIT} bytes`
      : unread
        ? `can't be read (${error.code !== "EUNSAFE" ? (error.code ?? "error") : failedRead[1]})`
        : /symbolic link/.test(message)
          ? "is reached through a symbolic link"
          : "isn't a plain path";
    return check("draft", [`${DRAFT_FILES.pullRequest} ${reason}`], unread);
  }
  if (body === null)
    return check("draft", [`the draft has no ${DRAFT_FILES.pullRequest}: run ci-kit agent draft first`]);
  // With no valid contract there is no digest or kind to bind the body to: unknown, not a pass.
  if (c === null) return check("draft", ["no valid contract to bind the draft to"], true);
  const reasons = [];
  const lines = body.split(/\r?\n/);
  const digests = lines.filter((line) => /^ci-kit-contract:/.test(line));
  if (digests.length !== 1 || digests[0].trim() !== `ci-kit-contract: ${c.digest}`) {
    reasons.push("the pull request body doesn't name this contract's digest once (ci-kit-contract:)");
  }
  const kinds = lines.filter((line) => /^ci-kit-kind:/.test(line));
  if (kinds.length !== 1 || kinds[0].trim() !== `ci-kit-kind: ${c.task.kind}`) {
    reasons.push("the pull request body doesn't declare the contract's kind once (ci-kit-kind:)");
  }
  return check("draft", reasons);
}

/**
 * Every check a publication needs, then the refusal. `claim` is the parsed contract, `dir` the
 * draft directory, `root` the clone, `readers` `{ grants, context }`. Returns `{ exit, document }`;
 * never throws for a failed read, and never writes.
 */
export async function publishChecks({ repository, claim, dir, root, from, env = {}, readers, loadGrants }) {
  const notes = [];
  const contractReasons = contractProblems(claim);
  const c = contractReasons.length === 0 ? claim : null;
  if (c !== null) {
    if (c.repository.name !== repository)
      contractReasons.push(`the contract is for ${c.repository.name}, not ${repository}`);
    if (c.task.branch === undefined)
      contractReasons.push("the contract plans no branch, so it has no pull request to open");
    if (templateOf(c.task.kind).target !== "pull-request") {
      contractReasons.push(`kind ${c.task.kind} changes no path, so it opens no pull request`);
    }
  }
  const checks = [check("contract", contractReasons)];
  checks.push(draftCheck(dir, c, from));

  // The clone: on the contract's branch, clean, and holding a change over the contract's base.
  const tree = worktreeOf(root);
  const treeReasons = [];
  let treeUnknown = false;
  if (!COMMIT.test(tree.head ?? "")) {
    treeReasons.push("the clone's HEAD can't be read");
    treeUnknown = true;
  }
  if (tree.clean === "unknown") {
    treeReasons.push("whether the working tree is clean can't be read");
    treeUnknown = true;
  } else if (tree.clean === false) {
    treeReasons.push(`the working tree isn't clean: ${tree.changes} staged, changed or untracked path(s)`);
  }
  if (c !== null && c.task.branch !== undefined && tree.branch !== c.task.branch) {
    treeReasons.push(tree.branch === null ? "the clone isn't on a branch" : "the clone isn't on the contract's branch");
  }
  if (c !== null && COMMIT.test(tree.head ?? "")) {
    const ancestry = isAncestorOf(root, c.base.sha, tree.head);
    if (ancestry === "unknown") {
      treeReasons.push("whether HEAD descends from the contract's base can't be read");
      treeUnknown = true;
    } else if (ancestry === false) treeReasons.push("HEAD doesn't descend from the contract's base");
    else if (tree.head === c.base.sha) treeReasons.push("HEAD is the contract's base: there is no change to publish");
    else {
      // A descendant with the base's tree (an empty commit) changes nothing either (#137 review).
      const changed = changesBetween(root, c.base.sha, tree.head);
      if (changed.unknown) {
        treeReasons.push(`whether HEAD changes anything can't be read: ${changed.unknown}`);
        treeUnknown = true;
      } else if (changed.changes.length === 0) {
        treeReasons.push("HEAD has the contract's base's tree: there is no change to publish");
      }
    }
  }
  checks.push(check("tree", treeReasons, treeUnknown && treeReasons.length > 0));

  // The grants, from their trusted source; never from the clone or an option.
  const loaded = await loadGrants({ repository, trust: { kind: "default-branch" }, reader: readers.grants });
  const governed = loaded.source?.redirectedFrom ?? loaded.source;

  // The base: still the remote tip of its branch, and the grants unchanged since the contract.
  const baseReasons = [];
  let baseUnknown = false;
  if (c !== null) {
    let tip;
    try {
      tip = await readers.grants.branchTip(repository, c.base.ref);
    } catch (error) {
      tip = null;
      baseReasons.push(`the base branch's tip can't be read (${error?.status ?? "error"})`);
      baseUnknown = true;
    }
    if (tip !== null && !COMMIT.test(tip ?? "")) {
      baseReasons.push("the base branch's tip isn't a commit");
      baseUnknown = true;
    }
    // The default branch can change while the grants are read, or after, while the old branch keeps
    // its tip: read the repository again, after the tip, as agent plan --check does (#147). What was
    // read from a branch that is no longer the default one says nothing about the contract: neither
    // its name, its tip nor its grants can make it stale, or current.
    let confirmed = false;
    if (typeof governed?.ref !== "string") {
      baseReasons.push("which branch the grants govern can't be read");
      baseUnknown = true;
    } else {
      try {
        const again = await readers.grants.repository(repository);
        confirmed = again?.id === governed.repository?.id && again?.defaultBranch === governed.ref;
        if (!confirmed) baseReasons.push("the repository's default branch changed while it was read");
      } catch (error) {
        baseReasons.push(`the repository couldn't be read again (${error?.status ?? "error"})`);
      }
      if (!confirmed) baseUnknown = true;
    }
    // The base is the default branch the grants are read from, as agent plan --check requires: a
    // contract based on another branch would carry that branch's commits into the pull request
    // while the change is read only from its tip (v1.9.0 audit).
    if (confirmed && governed.ref !== c.base.ref) {
      baseReasons.push("stale: the contract's base isn't the default branch now");
    }
    if (confirmed && COMMIT.test(tip ?? "") && tip !== c.base.sha) {
      baseReasons.push("stale: the base branch has moved past the contract's base");
    }
    const recorded = c.policies.find((policy) => policy.kind === "agent-grants")?.digest ?? null;
    if (loaded.status !== "loaded" && loaded.status !== "absent") {
      baseReasons.push("whether the grants changed since the contract can't be read");
      baseUnknown = true;
    } else if (confirmed && (loaded.digest ?? null) !== recorded) {
      baseReasons.push("stale: the grants changed since the contract");
    }
  } else {
    baseReasons.push("no valid contract names a base");
  }
  checks.push(check("base", baseReasons, baseUnknown && !baseReasons.some((reason) => reason.startsWith("stale"))));

  // The grant: R15's decisions for the push and the opening, over the head's actual objects.
  const grantReasons = [];
  let grantUnknown = false;
  const authorizations = [];
  let objects = "unknown";
  if (loaded.status !== "loaded") {
    grantReasons.push(
      loaded.status === "absent"
        ? "there is no grants file, so nothing is granted"
        : `the grants are ${loaded.status}${loaded.reason ? `: ${loaded.reason}` : ""}`
    );
    grantUnknown = loaded.status === "unreadable";
    for (const problem of (loaded.problems ?? []).slice(0, 20))
      notes.push(`grants ${problem.pointer || "/"}: ${problem.message}`);
  }
  const identity = await actorOf(readers.context);
  if (identity.unknown) {
    grantReasons.push(`the identity is unknown: ${identity.unknown}`);
    grantUnknown = true;
  } else if (c !== null) {
    const contracted = c.agent.identity;
    if (contracted.type !== identity.actor.type || contracted.id !== identity.actor.id) {
      grantReasons.push("the token's identity isn't the contract's");
    }
  }
  if (c === null && grantReasons.length === 0) {
    // Nothing to authorize: neither decision ran, so the check can't pass (#137 review).
    grantReasons.push("no valid contract to authorize, so neither authorization ran");
    grantUnknown = true;
  }
  if (c !== null && loaded.status === "loaded" && governed?.repository?.id !== c.repository.id) {
    // The name matched; the numeric id must be the governed one too, as agent draft requires.
    grantReasons.push("the contract's repository id isn't the one the grants govern");
  }
  if (c !== null && loaded.status === "loaded") {
    const base = await baseOf(readers.context, repository, governed?.commit, undefined);
    if (base.unknown) notes.push(`the base's policy paths are unknown: ${base.unknown}`);
    // The kind's envelope sources at the same base, as agent plan and agent draft resolve them.
    const envelope = envelopeAtBase({ clone: root, commit: governed?.commit, base, kind: c.task.kind });
    notes.push(...envelope.notes);
    const configPath = base.unknown ? undefined : (base.configPath ?? undefined);
    if (COMMIT.test(tree.head ?? "") && configPath !== undefined && tree.head !== c.base.sha) {
      const found = objectsBetween(root, c.base.sha, tree.head, {
        configPath,
        resultJob: resultJobOf(base.config),
      });
      if (found.unknown) notes.push(`the change can't be read: ${found.unknown}`);
      else objects = found.objects;
    }
    const policy = policyFromLoad(loaded, base.unknown ? "unknown" : { workflows: base.workflows });
    const implementation = verifierImplementation(env);
    const targets = {
      "branch.push-draft": {
        type: "branch",
        branch: c.task.branch,
        protected:
          c.task.branch === undefined ? "unknown" : await protectionOf(readers.context, repository, c.task.branch),
      },
      // ci-kit would only ever open a draft: the requested state.
      "pr.open-draft": { type: "pull-request", draft: true },
    };
    for (const action of ["branch.push-draft", "pr.open-draft"]) {
      const record = authorize(
        policy,
        {
          repository: { id: governed?.repository?.id },
          actor: identity.actor ?? undefined,
          target: targets[action],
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
      if (record.decision !== "allow")
        grantReasons.push(`${action} is denied: ${record.reason} (step ${record.step}): ${record.detail}`);
    }
  }
  checks.push(check("grant", grantReasons, grantUnknown && grantReasons.length > 0));

  // The scope: every old and new path of the change inside task.scope.
  const scopeReasons = [];
  let scopeUnknown = false;
  if (c === null) scopeReasons.push("no valid contract names a scope");
  else if (objects === "unknown") {
    scopeReasons.push("the change wasn't read, so its paths can't be held to task.scope");
    scopeUnknown = true;
  } else {
    const entries = parseScope(c.task.scope).entries;
    const outside = [
      ...new Set(
        objects
          .flatMap((object) => [object.old, object.new])
          .filter((path) => typeof path === "string" && !allows(entries, path))
      ),
    ].sort();
    if (outside.length > 0) scopeReasons.push(`paths outside task.scope: ${outside.slice(0, 20).join(", ")}`);
    // As `agent draft` refuses one (changeOf): a link, a submodule or a type change is never
    // published, whatever R15 decides about it.
    const odd = [
      ...new Set(
        objects
          .filter((object) => [object.mode?.old, object.mode?.new].some((mode) => mode != null && !REGULAR.has(mode)))
          .map((object) => object.new ?? object.old)
      ),
    ].sort();
    if (odd.length > 0) {
      scopeReasons.push(`a symbolic link, submodule or type change is never published: ${odd.slice(0, 20).join(", ")}`);
    }
  }
  checks.push(check("scope", scopeReasons, scopeUnknown));

  // The write itself: refused, whatever the checks above found.
  checks.push(check("remote", [REMOTE_DISABLED]));

  const problems = checks.flatMap((item) => item.reasons.map((reason) => `${item.check}: ${reason}`));
  const exit =
    loaded.status === "invalid" ? EXIT.config : loaded.status === "unreadable" ? EXIT.environment : EXIT.findings;
  return {
    exit,
    document: {
      version: contractOf("agent-publish"),
      ok: false,
      command: "publish",
      published: false,
      remote: "disabled",
      contract:
        c === null
          ? null
          : {
              digest: c.digest,
              kind: c.task.kind,
              repository: c.repository.name,
              base: c.base,
              branch: c.task.branch ?? null,
            },
      head: COMMIT.test(tree.head ?? "") ? tree.head : null,
      checks,
      authorizations,
      problems,
      notes,
    },
  };
}

/** Prints a publish document, as `--json` or text, and returns `exit`. */
export function printPublish({ exit, document }, { json, out }) {
  if (json) {
    out(jsonText(document));
    return exit;
  }
  out("publish: refused, nothing was pushed or opened");
  for (const item of document.checks) {
    out(printable(`  ${item.check}: ${item.status}${item.reasons.length > 0 ? `: ${item.reasons.join("; ")}` : ""}`));
  }
  for (const text of document.notes) out(`  note: ${printable(text)}`);
  return exit;
}

/** The draft directory and the clone, resolved as `--draft` and `--root` name them. */
export const publishPaths = (options, cwd) => ({
  dir: resolve(cwd, options.draft),
  root: resolve(cwd, options.root ?? "."),
});
