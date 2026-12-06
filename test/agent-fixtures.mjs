// Fixtures for R15's evaluator tests (test/agent-authorize.test.mjs) and its adversarial cases
// (test/adversarial/agent-authorization.test.mjs): a grants file, a loaded policy as `loadGrants`
// gives it, an actor, a context and changed objects, each as small builders.

import assert from "node:assert/strict";
import { policyFromLoad } from "../src/agent/authorize.mjs";
import {
  canonicalJson,
  canonicalPolicy,
  gitBlobId,
  parseGrants,
  sha256,
  taxonomyBinding,
} from "../src/agent/grants.mjs";

export const REPO_ID = 4242;
export const bytes = (value) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
export const SHA = (char) => char.repeat(40);

export const DOCS_BOT = {
  id: "docs-bot",
  identity: { type: "app", appId: 987654, appSlug: "docs-bot", botUserId: 123456789 },
  capabilities: [
    "read",
    "artifact.write",
    "draft.local",
    "branch.push-draft",
    "pr.open-draft",
    "pr.update-draft",
    "comment",
  ],
  kinds: ["documentation", "tests", "code", "ci"],
  local: { allow: ["docs/**", "src/**", "scripts/**"], deny: ["docs/evidence/**"] },
  remote: { allow: ["docs/**", "src/**", "scripts/**"], deny: ["docs/evidence/**"] },
  policyPaths: [".github/workflows/ci.yml", "AGENTS.md"],
  branches: { prefix: "agent/docs-bot/" },
};
export const TRIAGE = {
  id: "triage",
  identity: { type: "user", userId: 1234567 },
  capabilities: ["read", "comment"],
  kinds: ["issue", "review"],
};
export const GRANTS = { version: 1, agents: [DOCS_BOT, TRIAGE], alwaysDenied: ["infra/prod/**"] };

export const WORKFLOW = [
  "on: pull_request",
  "permissions: {}",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-24.04",
  "    steps:",
  "      - uses: ./scripts/setup",
  "",
].join("\n");

/** A grants file's policy, as `loadGrants` gives it for repository `repositoryId`. */
export function loaded(doc = GRANTS, { status = "loaded", repositoryId = REPO_ID } = {}) {
  const file = bytes(doc);
  const source = {
    repository: { name: "acme/app", id: repositoryId },
    ref: "main",
    commit: SHA("a"),
    path: ".github/ci-kit-agents.json",
    via: "default-branch",
    blob: gitBlobId(file),
  };
  if (status !== "loaded") {
    return { status, source, digest: null, canonicalDigest: null, taxonomy: taxonomyBinding(), policy: null };
  }
  const parsed = parseGrants(file);
  assert.equal(parsed.kind, "grants", JSON.stringify(parsed.problems));
  return {
    status,
    source,
    digest: sha256(file),
    canonicalDigest: sha256(canonicalJson(canonicalPolicy(parsed.policy))),
    taxonomy: taxonomyBinding(),
    policy: parsed.policy,
  };
}

export const workflowFile = (text = WORKFLOW, path = ".github/workflows/ci.yml") => {
  const content = bytes(text);
  return { path, blob: gitBlobId(content), bytes: content };
};
export const policyOf = (doc = GRANTS, options = {}, workflows = [workflowFile()]) =>
  policyFromLoad(loaded(doc, options), { workflows });

export const APP = {
  type: "app",
  appId: 987654,
  appSlug: "docs-bot",
  botUserId: 123456789,
  mapping: "verified",
  authenticatedBy: "installation-token",
};
export const USER = { type: "user", id: 1234567, authenticatedBy: "user-token" };
export const APP_AUTHOR = { type: "app", appId: 987654, botUserId: 123456789 };
export const local = (extra = {}) => ({
  repository: { id: REPO_ID },
  actor: APP,
  target: { type: "local" },
  configPath: ".github/ci-kit.json",
  ...extra,
});
export const TEXT = { encoding: "text", ignoreLines: "none", lintKey: "unchanged", workflowEffects: [] };
export const change = (path, { old = path, mode = "100644", content = {} } = {}) => ({
  old,
  new: path,
  mode: { old: old === null ? null : mode, new: path === null ? null : mode },
  content: { ...TEXT, ...content },
});
export const added = (path, options = {}) => change(path, { ...options, old: null });
export const deleted = (path, options = {}) => ({
  old: path,
  new: null,
  mode: { old: options.mode ?? "100644", new: null },
  content: { ...TEXT, ...options.content },
});
export const draft = (objects, kind = "documentation") => ({ action: "draft.local", kind, objects });
export const branchTarget = (extra = {}) => ({
  type: "branch",
  branch: "agent/docs-bot/fix",
  protected: false,
  ...extra,
});
export const prTarget = (extra = {}) => ({
  type: "pull-request",
  number: 9,
  draft: true,
  author: APP_AUTHOR,
  ...extra,
});
export const remote = (action, objects, kind = "documentation", target) => [
  local({ target: target ?? (action === "branch.push-draft" ? branchTarget() : prTarget()) }),
  { action, kind, objects },
];
