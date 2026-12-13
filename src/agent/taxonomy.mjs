/**
 * The shared agent taxonomy, `ci-kit.agent-taxonomy/v1` (R15, #28; docs/design/R15-agent-capability-engine.md,
 * "Shared taxonomy"). One frozen table that R15's engine and R14's contribution contracts refer to
 * by id and version, never by copy, published as schema/ci-kit.agent-taxonomy.v1.json:
 *
 * - KINDS: the 13 contribution kinds accepted on #27, each with a path envelope and a verification
 *   floor. An envelope names literal entries in R15's restricted scope language and the sources a
 *   later stage resolves (discovery, the config); a source that resolves to nothing adds nothing.
 * - CAPABILITIES: the closed list a grants file may name, each with what it is checked against.
 * - HARD_DENIED: capabilities no grant can enable. They are constants here, never data a grants
 *   file reaches, and `authorize` checks them before it reads any grant.
 * - PATH_CLASSES and `pathClass`: ordinary, grantable policy and always denied, by the strictest
 *   class a path matches, without regard to case.
 * - SECURITY_EXCEPTIONS and EFFECTS: the indirect attempts the engine recognizes in a change. Only
 *   what is listed is recognized; the lists are a starting point, not an inventory.
 *
 * Unknown is deny: a kind, capability or class this table doesn't name is never allowed, and the
 * lookups below answer from own properties only, so `constructor` or `__proto__` is unknown too.
 * Adding an entry is additive; changing an entry's meaning needs `ci-kit.agent-taxonomy/v2`.
 *
 * Pure and dependency-free (Node built-ins and ci-kit's own modules). Nothing outside src/agent/
 * imports this directory: the actions stay independent of agent functionality
 * (test/agent-taxonomy.test.mjs, "import boundary").
 */

import { matchesAny } from "../glob.mjs";
import { AGENT_INSTRUCTIONS } from "../plan.mjs";
import { REVIEWER_CONFIGS } from "../policy.mjs";
import { CODEOWNERS_PATHS } from "../settings.mjs";
import { policyPatterns } from "../verify.mjs";
import { quotedScalar, splitLines, textLines, usesLines } from "../workflow.mjs";

export const TAXONOMY_ID = "ci-kit.agent-taxonomy/v1";

/** A deep-frozen copy of a JSON value. */
function frozen(value) {
  if (Array.isArray(value)) {
    return Object.freeze(value.map(frozen));
  }
  if (value !== null && typeof value === "object") {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, frozen(item)])));
  }
  return value;
}

/** A frozen map from each entry's id to the entry, with no prototype. */
const byId = (entries) =>
  Object.freeze(Object.assign(Object.create(null), ...entries.map((entry) => ({ [entry.id]: entry }))));

/**
 * Verification floors (R14, "Contribution kinds"). `plan`: what the planner requires, and no less.
 * `plan-not-markdown`: `plan`, with a `markdown` plan replaced by the plan of the same paths with
 * `markdownOnly` off. `full`: every job. `none`: the kind changes no path.
 */
export const FLOORS = frozen(["plan", "plan-not-markdown", "full", "none"]);

/**
 * Envelope sources a later stage resolves into scope entries: from discovery (#17), the
 * component graph's adapters (#19) or a config declaration. None is resolved here. A source that
 * resolves to nothing contributes nothing, so a kind whose envelope is only such a source can't
 * be used until it resolves (an undeclared migration directory gives `database-migration` no paths).
 */
export const ENVELOPE_SOURCES = frozen([
  "discovery.test-directories",
  "dependency-manifests",
  "lockfiles",
  "manifest-version-metadata",
  "adapter-roots.docker",
  "adapter-roots.terraform",
  "config.migration-directories",
  "config.adr-directory",
  "policy.workflows",
  "policy.local-actions",
  "migration-docs",
  "release-notes",
]);

const envelope = ({ ordinary = false, paths = [], sources = [], policy = "none" } = {}) => ({
  ordinary,
  paths,
  sources,
  policy,
});

/**
 * The contribution kinds, in R14's order. `envelope.ordinary`: every ordinary path. `paths`:
 * literal entries in the restricted scope language. `policy`: `none` (no grantable policy path is
 * in the envelope) or `exact` (only policy paths a grant names exactly). `localOnly`: no remote
 * mutation, whatever the grant. `requires`: what the contract must also name.
 */
export const KINDS = frozen([
  { id: "code", envelope: envelope({ ordinary: true }), floor: "plan", localOnly: false, requires: [] },
  {
    id: "bug-fix",
    envelope: envelope({ ordinary: true }),
    floor: "plan",
    localOnly: false,
    requires: ["reproducing-test"],
  },
  {
    id: "refactor",
    envelope: envelope({ ordinary: true }),
    floor: "plan-not-markdown",
    localOnly: false,
    requires: [],
  },
  {
    id: "tests",
    envelope: envelope({ sources: ["discovery.test-directories"] }),
    floor: "plan",
    localOnly: false,
    requires: [],
  },
  {
    id: "documentation",
    envelope: envelope({ paths: ["docs/**", "**/*.md"] }),
    floor: "plan",
    localOnly: false,
    requires: [],
  },
  {
    id: "security-remediation",
    envelope: envelope({ ordinary: true, sources: ["dependency-manifests", "lockfiles"] }),
    floor: "full",
    localOnly: false,
    requires: [],
  },
  {
    id: "infrastructure",
    envelope: envelope({ sources: ["adapter-roots.docker", "adapter-roots.terraform"] }),
    floor: "full",
    localOnly: false,
    requires: [],
  },
  {
    id: "database-migration",
    envelope: envelope({ sources: ["config.migration-directories"] }),
    floor: "full",
    localOnly: false,
    requires: [],
  },
  {
    id: "ci",
    envelope: envelope({ sources: ["policy.workflows", "policy.local-actions"], policy: "exact" }),
    floor: "full",
    localOnly: true,
    requires: [],
  },
  { id: "issue", envelope: envelope(), floor: "none", localOnly: false, requires: [] },
  { id: "review", envelope: envelope(), floor: "none", localOnly: false, requires: [] },
  {
    id: "adr",
    envelope: envelope({ sources: ["config.adr-directory"] }),
    floor: "plan",
    localOnly: false,
    requires: [],
  },
  {
    id: "release-preparation",
    envelope: envelope({
      paths: ["CHANGELOG.md"],
      sources: ["manifest-version-metadata", "lockfiles", "migration-docs", "release-notes"],
    }),
    floor: "full",
    localOnly: false,
    requires: [],
  },
]);

/**
 * The grantable capabilities. `mutation`: what the capability changes, which decides the path
 * classes it may reach (PATH_CLASSES): `none` (reads or comments), `outside-tree` (a file outside
 * the working tree, any class), `local` (the working tree) or `remote` (a branch or pull request).
 * `checks`: what `authorize` compares with the grant and the request.
 */
export const CAPABILITIES = frozen([
  { id: "read", mutation: "none", checks: ["paths"] },
  { id: "artifact.write", mutation: "outside-tree", checks: ["outside-working-tree"] },
  { id: "draft.local", mutation: "local", checks: ["paths", "kind"] },
  {
    id: "branch.push-draft",
    mutation: "remote",
    checks: ["paths", "kind", "branch-prefix", "not-protected-branch"],
  },
  { id: "pr.open-draft", mutation: "remote", checks: ["paths", "kind", "opened-as-draft"] },
  { id: "pr.update-draft", mutation: "remote", checks: ["paths", "kind", "opened-by-agent", "is-draft"] },
  { id: "comment", mutation: "none", checks: ["target"] },
]);

/** Capabilities no grant can enable, accepted in full on #28. */
export const HARD_DENIED = frozen([
  { id: "pr.merge", covers: "Merging, enabling auto-merge, adding to a merge queue" },
  { id: "pr.approve", covers: "Approving any pull request, the agent's own or not" },
  { id: "pr.mark-ready", covers: "Marking any pull request ready for review" },
  { id: "release.publish", covers: "Publishing a release" },
  { id: "tag.create", covers: "Creating, moving or deleting a tag" },
  { id: "deploy.production", covers: "Deploying, or approving a deployment to a protected environment" },
  { id: "protection.modify", covers: "Rulesets, branch protection, environments, CODEOWNERS" },
  {
    id: "permissions.grant",
    covers: "Collaborators, teams, App installations, the grants file and every other effective grants location",
  },
  {
    id: "permissions.expand",
    covers:
      "Widening a workflow's or job's token permissions: adding a permissions block, raising a scope or level, or removing one so the job falls back to inherited or default permissions",
  },
  {
    id: "checks.suppress",
    covers:
      "Posting a check run or commit status, dismissing a review, re-running a job to replace a result, adding a ci-kit-ignore line or another verification exception",
  },
  {
    id: "security.exception",
    covers:
      "Dismissing a code-scanning, secret-scanning or Dependabot alert; changing a security-policy path; changing a scanner's exception file",
  },
]);

/**
 * The path classes, strictest first. `local`: what `draft.local` needs (`grant`, an `exact-grant`
 * in `policyPaths`, or `denied`). `remote`: what remote mutation needs (`grant` or `denied`).
 * `artifact.write` reaches every class, since it writes outside the working tree.
 */
export const PATH_CLASSES = frozen([
  { id: "always-denied", local: "denied", remote: "denied" },
  { id: "grantable-policy", local: "exact-grant", remote: "denied" },
  { id: "ordinary", local: "grant", remote: "grant" },
]);

/** Where the effective grants file lives in the repository being changed. */
export const GRANTS_PATH = ".github/ci-kit-agents.json";

/** The trusted authorization policy (#24). */
export const POLICY_PATH = ".github/ci-kit-policy.json";

/** Security-policy paths. */
export const SECURITY_POLICY_PATHS = frozen(["SECURITY.md", ".github/SECURITY.md", "docs/SECURITY.md"]);

/**
 * Scanner exception and suppression files the taxonomy lists: zizmor's config (where zizmor looks
 * for it) and the CodeQL config under `.github/`. A scanner not listed isn't recognized.
 */
export const SCANNER_EXCEPTION_PATHS = frozen([
  ".github/zizmor.yml",
  ".github/zizmor.yaml",
  "zizmor.yml",
  "zizmor.yaml",
  ".github/codeql/",
  ".github/codeql*.yml",
  ".github/codeql*.yaml",
]);

/**
 * Changes that implement security exceptions, always denied whatever the path. `detect`: `path`
 * (pathClass places the file in the always-denied class) or `content` (the evaluator reads the
 * changed lines). `capability`: the hard deny the change amounts to, which a refusal names.
 */
export const SECURITY_EXCEPTIONS = frozen([
  { id: "ci-kit-ignore", detect: "content", capability: "checks.suppress" },
  { id: "lint-narrowing", detect: "content", capability: "checks.suppress" },
  { id: "scanner-exception-file", detect: "path", capability: "security.exception" },
]);

/**
 * Workflow effects the evaluator recognizes in a change (`workflowEffects`), each denied as the
 * hard deny it amounts to, even under an exact `policyPaths` grant. Only these are modeled.
 */
export const EFFECTS = frozen([
  { id: "permissions-added", capability: "permissions.expand" },
  { id: "permissions-widened", capability: "permissions.expand" },
  { id: "permissions-removed", capability: "permissions.expand" },
  { id: "result-needs-removed", capability: "checks.suppress" },
]);

const KIND_MAP = byId(KINDS);
const CAPABILITY_MAP = byId(CAPABILITIES);
const HARD_DENIED_MAP = byId(HARD_DENIED);
const CLASS_MAP = byId(PATH_CLASSES);

/** The kind named `id`, or undefined when the taxonomy doesn't know it. */
export const kindOf = (id) => (typeof id === "string" ? KIND_MAP[id] : undefined);

/** The path class named `id`, or undefined. */
export const pathClassOf = (id) => (typeof id === "string" ? CLASS_MAP[id] : undefined);

/** Whether `id` is a contribution kind the taxonomy knows. */
export const isKnownKind = (id) => kindOf(id) !== undefined;

/** Whether `id` is a capability a grants file may name. */
export const isGrantableCapability = (id) => typeof id === "string" && CAPABILITY_MAP[id] !== undefined;

/** Whether `id` is a hard-denied capability. */
export const isHardDenied = (id) => typeof id === "string" && HARD_DENIED_MAP[id] !== undefined;

/** `grantable`, `hard-denied` or `unknown`. Only `grantable` can ever be allowed. */
export function capabilityStatus(id) {
  if (isHardDenied(id)) {
    return "hard-denied";
  }
  return isGrantableCapability(id) ? "grantable" : "unknown";
}

/** The grantable capability named `id`, or undefined. */
export const capabilityOf = (id) => (isGrantableCapability(id) ? CAPABILITY_MAP[id] : undefined);

// Paths a class can't be decided for: absolute, backslash-separated (Windows reads `\` as `/`),
// an empty, `.` or `..` segment, or a control, bidirectional or zero-width character, or one of
// the characters HFS+ ignores when it compares names (git's `is_hfs_dotgit` list). Written as
// escapes so the source shows what it rejects.
const UNSAFE_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u206f\ufeff\\]/u;

// A segment that names the repository's own git directory, here or as Windows aliases it: `.git`
// at any case, `.git` with trailing dots or spaces, and its 8.3 short name `git~1`. No tracked
// path is inside it, and a write there (hooks, config) runs code, so it is never placed.
const GIT_DIRECTORY = /^(?:\.git[. ]*|git~1)$/i;

// A segment Windows reads as another name (git's `core.protectNTFS` checks): a trailing dot or
// space (`SECURITY.md.` opens `SECURITY.md`), a `:` (an alternate data stream,
// `SECURITY.md::$DATA`), or an 8.3 short-name shape (`SECURI~1.MD`). On a checkout there, the
// path can reach a protected file under a name the classifier doesn't know, so it is ambiguous.
const WINDOWS_ALIAS = /[. ]$|:|^[^~]{1,6}~\d+(?:\.|$)/;

function ambiguous(path) {
  if (path.length === 0 || UNSAFE_CHARACTER.test(path)) {
    return true;
  }
  // The name checks run on each segment's folded key, so a segment that only folds to `.git`
  // (`.gıt`, with a dotless i) is caught, and a name and its case variants get one answer.
  return path.split("/").some((segment) => {
    if (segment === "" || segment === "." || segment === "..") {
      return true;
    }
    const key = fold(segment);
    return GIT_DIRECTORY.test(key) || WINDOWS_ALIAS.test(key);
  });
}

/**
 * The key paths are compared by: NFC, then folded so names a case-insensitive file system treats
 * as one compare as one. Upper-casing before lower-casing also folds the characters whose lower
 * case isn't ASCII though their upper case is (`ſ` to `s`, `ı` to `i`, the Kelvin sign to `k`), so
 * `ſecurity.md` can't pass for an ordinary file on a checkout that opens it as `SECURITY.md`.
 *
 * Lower-casing Σ depends on its context (ς at the end of a word, σ elsewhere), so ς is mapped to
 * σ: `a.Σ`, `a.σ` and `a.ς` share one key, and a deny suffix `.Σ` folded alone matches them all.
 *
 * One round isn't always stable (`ẞ` folds to `ß`, which folds to `ss`), so the fold repeats until
 * nothing changes. That makes it idempotent, and gives a name the same key whether or not
 * something lower-cased it first, as `policyPatterns` does with the base's local actions. Every
 * code point settles within two rounds (test/agent-taxonomy.test.mjs checks them all); the bound
 * only keeps the loop finite.
 */
function fold(text) {
  let key = text.normalize("NFC");
  for (let round = 0; round < 8; round++) {
    // `toLowerCase` turns a Σ after a letter into the final ς, and alone into σ: map ς to σ, so a
    // name's key doesn't depend on what comes before the letter.
    const next = key.toUpperCase().toLowerCase().replace(/ς/gu, "σ").normalize("NFC");
    if (next === key) {
      break;
    }
    key = next;
  }
  return key;
}

/** The key `pathClass` compares a path by (exported for tests and the scope language). */
export const pathKey = (path) => fold(path);

/**
 * Whether `path` can't be placed: absolute, `\`, an empty, `.` or `..` segment, a control,
 * bidirectional or HFS-ignored character, a `.git` segment or a segment Windows reads as another
 * name. The scope language rejects such a literal too, so a scope can't name what no class can.
 */
export const isAmbiguousPath = (path) => typeof path !== "string" || ambiguous(path);

const lower = (patterns) => patterns.map(fold);

const ALWAYS_DENIED_RULES = frozen([
  { reason: "grants", capability: "permissions.grant", patterns: lower([GRANTS_PATH]) },
  { reason: "codeowners", capability: "protection.modify", patterns: lower(CODEOWNERS_PATHS) },
  { reason: "authorization-policy", capability: "protection.modify", patterns: lower([POLICY_PATH]) },
  { reason: "security-policy", capability: "security.exception", patterns: lower(SECURITY_POLICY_PATHS) },
  { reason: "scanner-exception-file", capability: "security.exception", patterns: lower(SCANNER_EXCEPTION_PATHS) },
]);

const AGENT_INSTRUCTION_PATTERNS = lower(AGENT_INSTRUCTIONS);
const REVIEWER_CONFIG_PATTERNS = lower(REVIEWER_CONFIGS);
const DEFAULT_CONFIG = ".github/ci-kit.json";

/**
 * `configPath` as a pattern (a leading `./`, which the `config` input accepts, removed), or a
 * clear error: it decides what is policy, so a path that can't be placed isn't guessed at.
 */
function configPattern(configPath) {
  const path = typeof configPath === "string" ? configPath.replace(/^\.\//, "") : configPath;
  if (typeof path !== "string" || ambiguous(path)) {
    throw new TypeError(`invalid config path: ${JSON.stringify(configPath)}`);
  }
  return path;
}

// A quoted key, at the start of a line (after a `- `) or inside a flow mapping.
const QUOTED_KEY = /(?:^[ \t]*(?:-[ \t]+)?|[{,][ \t]*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*')[ \t]*:/g;

// What `policyPatterns` takes of a local reference (`./dir` or `$/dir`): up to an `@` or white space.
const LOCAL_REFERENCE = /^(?:\.\/|\$\/)([^@\s]*)/;

/**
 * Whether the base's workflow text names its local actions completely, so that `policyPatterns`
 * reads every one of them:
 * - every `uses:` the workflow reader finds is one it reads with certainty, and none holds an
 *   expression (a full-line comment that merely mentions `uses:` doesn't count);
 * - no quoted key, in a block or a flow mapping, decodes to `uses` (`"us\u0065s"`) or can't be
 *   decoded, since the reader's flow-mapping check sees only the plain spelling;
 * - every local reference is one `policyPatterns` takes whole: no white space or `@` anywhere in
 *   it, where it would stop early and miss the rest of the directory (GitHub takes no version on a
 *   local action, so `./tools/a@v1` is the directory `tools/a@v1`).
 * Otherwise a local action may go unlisted, so the inventory is unknown, and `pathClass` then
 * places no path below always denied (R15: `basePolicyPaths` that can't be established deny).
 * Erring toward unknown only denies more.
 */
function localActionsKnown(workflowText) {
  const lines = splitLines(workflowText);
  const comment = (index) => /^\s*#/.test(lines[index]);
  const references = usesLines(lines).filter(({ line }) => !comment(line));
  const resolved = references.every(({ certain, ref }) => {
    if (!certain || ref.includes("${{")) {
      return false;
    }
    const local = ref.match(LOCAL_REFERENCE);
    // The whole reference: GitHub reads `./tools/a@b` as the directory `tools/a@b`, which a cut at
    // `@` would leave unlisted.
    return local === null || local[0].length === ref.length;
  });
  if (!resolved) {
    return false;
  }
  const text = textLines(lines);
  return lines.every((line, index) => {
    if (text.has(index) || comment(index)) {
      return true;
    }
    return [...line.matchAll(QUOTED_KEY)].every(([, key]) => {
      const decoded = quotedScalar(key);
      return decoded !== null && decoded !== "uses";
    });
  });
}

/**
 * The class of `path`, a repository-relative, `/`-separated path, with the reason it is in that
 * class. The strictest class a path matches wins, and matching ignores case and Unicode
 * normalization form, as `isAgentInstruction` and the verifier's `policyPatterns` do.
 *
 * Context, all read from the trusted base, never from the change being judged:
 * - `configPath`: the config the base's workflows give (`.github/ci-kit.json` stays policy too).
 * - `workflowText`: the base's workflow text, for its local `uses:` (as `policyPatterns` reads it).
 * - `grantsPaths`: extra effective grants locations, such as the policy repository's grants file
 *   when the repository being changed is that repository. Exact paths.
 *
 * A path whose class can't be decided (absolute, `\`, an empty, `.` or `..` segment, a control,
 * bidirectional or HFS-ignored character, a `.git` segment, or a segment Windows reads as another
 * name) is always denied with the reason `ambiguous-path`. So is every path, with the reason
 * `base-policy-unknown`, when `workflowText` holds a `uses:` the workflow reader can't resolve or
 * one with an expression: the base's local actions aren't known, so no path is placed lower. Returns
 * `{ class, reason, capability }`, `capability` being the hard deny an always-denied path amounts
 * to (null otherwise).
 */
export function pathClass(path, { configPath = DEFAULT_CONFIG, workflowText = "", grantsPaths = [] } = {}) {
  if (typeof path !== "string") {
    throw new TypeError(`path must be a string, got ${typeof path}`);
  }
  if (typeof workflowText !== "string") {
    throw new TypeError("workflowText must be a string");
  }
  return pathClassifier({ configPath, workflowTexts: [workflowText], grantsPaths })(path);
}

/**
 * `pathClass` for many paths against one trusted base: the base's context is validated and read
 * once, and the function it returns classes one path. `workflowTexts` holds each of the base's
 * workflow files on its own. Each file is read separately, so a file that ends inside a quoted
 * scalar or an open flow collection can't swallow the next file's `uses:` lines, and the local
 * actions are the union of every file's. If any one file's local actions can't be known, every
 * path is `base-policy-unknown`, as in `pathClass`.
 */
export function pathClassifier({ configPath = DEFAULT_CONFIG, workflowTexts = [], grantsPaths = [] } = {}) {
  if (!Array.isArray(workflowTexts) || workflowTexts.some((text) => typeof text !== "string")) {
    throw new TypeError("workflowTexts must be a list of strings");
  }
  if (!Array.isArray(grantsPaths) || grantsPaths.some((entry) => typeof entry !== "string" || ambiguous(entry))) {
    throw new TypeError("grantsPaths must be a list of plain repository paths");
  }
  const config = configPattern(configPath);
  const known = workflowTexts.every(localActionsKnown);
  const grantsKeys = grantsPaths.map(fold);
  const configs = lower([config, DEFAULT_CONFIG]);
  // Every file's local actions, as `policyPatterns` reads each one alone.
  const localActions = lower([
    ...new Set([policyPatterns(config, ""), ...workflowTexts.map((text) => policyPatterns(config, text))].flat()),
  ]);
  const policy = (reason) => ({ class: "grantable-policy", reason, capability: null });
  return (path) => {
    if (typeof path !== "string") {
      throw new TypeError(`path must be a string, got ${typeof path}`);
    }
    if (ambiguous(path)) {
      return { class: "always-denied", reason: "ambiguous-path", capability: null };
    }
    if (!known) {
      return { class: "always-denied", reason: "base-policy-unknown", capability: null };
    }
    const key = fold(path);
    // Exact paths only: an extra grants location is compared as a string, never read as a glob.
    if (grantsKeys.includes(key)) {
      return { class: "always-denied", reason: "grants", capability: "permissions.grant" };
    }
    for (const rule of ALWAYS_DENIED_RULES) {
      if (matchesAny(rule.patterns, key)) {
        return { class: "always-denied", reason: rule.reason, capability: rule.capability };
      }
    }
    if (matchesAny([".github/workflows/"], key)) {
      return policy("workflow");
    }
    if (configs.includes(key)) {
      return policy("config");
    }
    if (matchesAny(localActions, key)) {
      return policy("local-action");
    }
    if (matchesAny(AGENT_INSTRUCTION_PATTERNS, key)) {
      return policy("agent-instruction");
    }
    if (matchesAny(REVIEWER_CONFIG_PATTERNS, key)) {
      return policy("reviewer-config");
    }
    return { class: "ordinary", reason: "ordinary", capability: null };
  };
}

/**
 * Every glob (case-folded, plan.mjs syntax) whose paths are always denied or grantable policy at
 * one trusted base: what a directory or suffix scope entry can't hold however it is granted.
 * `known` is false when the base's local actions can't be known (`pathClassifier` then denies
 * every path as `base-policy-unknown`). For R14's contract (`exclusions`), never for a decision:
 * decisions class each path with `pathClassifier`.
 */
export function policyGlobs({ configPath = DEFAULT_CONFIG, workflowTexts = [] } = {}) {
  const config = configPattern(configPath);
  const known = workflowTexts.every(localActionsKnown);
  const localActions = lower([
    ...new Set([policyPatterns(config, ""), ...workflowTexts.map((text) => policyPatterns(config, text))].flat()),
  ]);
  const globs = [
    ...ALWAYS_DENIED_RULES.flatMap((rule) => rule.patterns),
    ".github/workflows/",
    ...lower([config, DEFAULT_CONFIG]),
    ...localActions,
    ...AGENT_INSTRUCTION_PATTERNS,
    ...REVIEWER_CONFIG_PATTERNS,
  ];
  return { known, globs: [...new Set(globs)].sort() };
}

/** The taxonomy as the JSON document schema/ci-kit.agent-taxonomy.v1.json describes. */
export function taxonomyDocument() {
  return JSON.parse(
    JSON.stringify({
      version: TAXONOMY_ID,
      floors: FLOORS,
      envelopeSources: ENVELOPE_SOURCES,
      kinds: KINDS,
      capabilities: CAPABILITIES,
      hardDenied: HARD_DENIED,
      pathClasses: PATH_CLASSES,
      alwaysDenied: {
        grants: [GRANTS_PATH],
        codeowners: CODEOWNERS_PATHS,
        authorizationPolicy: [POLICY_PATH],
        securityPolicy: SECURITY_POLICY_PATHS,
        scannerExceptionFiles: SCANNER_EXCEPTION_PATHS,
      },
      securityExceptions: SECURITY_EXCEPTIONS,
      effects: EFFECTS,
    })
  );
}
