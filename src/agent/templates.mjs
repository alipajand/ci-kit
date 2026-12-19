/**
 * R16's draft templates (#29): what `ci-kit agent draft` writes for each of R14's contribution
 * kinds (src/agent/taxonomy.mjs `KINDS`), as frozen data. Each kind names:
 *
 * - `target`: `pull-request` for a kind that changes paths, or `comment` for `issue` and `review`,
 *   which change none (their capability is `comment`);
 * - `title`: the word a suggested pull request title starts with;
 * - `notes`: the release-notes section the change belongs in (`null` for a comment; `release` for
 *   `release-preparation`, which drafts a whole release's notes);
 * - `adr`: whether the kind calls for an architecture decision record (`adr`, `ci`,
 *   `infrastructure` and `database-migration`), and `adrContext`, the ADR's prompt for it;
 * - `checklist`: the kind's review items, from R14's kinds table and R15's hard denies.
 *
 * Nothing here is read for a decision: the templates are text for a person to review and edit.
 * A test holds this table to the taxonomy, so a kind added there needs a template here.
 */

const frozen = (value) => {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
};

/** The review items every pull request draft carries, after the kind's own. */
export const COMMON_CHECKLIST = frozen([
  "The pull request is opened as a draft, and a person marks it ready for review: an agent never does (pr.mark-ready is hard-denied).",
  "Independent review: not the author, a current or former agent identity, or the person who dispatched the agent.",
  "No agent merges, approves, tags or releases it: each is hard-denied, whatever the grant.",
]);

/** The templates, by kind id, in the taxonomy's order. */
export const TEMPLATES = frozen({
  code: {
    target: "pull-request",
    title: "Change",
    notes: "Changed",
    adr: false,
    checklist: [
      "The code owners of every changed path review it.",
      "Every job verification.required names runs and passes.",
    ],
  },
  "bug-fix": {
    target: "pull-request",
    title: "Fix",
    notes: "Fixed",
    adr: false,
    checklist: [
      "Name the test that reproduces the bug, an exact path in task.scope, and show it fails before the fix and passes after.",
      "The code owners of every changed path review it.",
    ],
  },
  refactor: {
    target: "pull-request",
    title: "Refactor",
    notes: "Changed",
    adr: false,
    checklist: [
      "Behaviour doesn't change: say how that was checked.",
      "Verification is never narrowed to a Markdown-only plan (floor plan-not-markdown).",
    ],
  },
  tests: {
    target: "pull-request",
    title: "Tests",
    notes: "Changed",
    adr: false,
    checklist: [
      "Deleting or skipping a test needs a code owner of the code it tests.",
      "The changed tests run in a job verification.required names.",
    ],
  },
  documentation: {
    target: "pull-request",
    title: "Docs",
    notes: "Changed",
    adr: false,
    checklist: [
      "No agent instruction file changes: they are grantable policy paths, outside this kind.",
      "Every link and sample still works.",
    ],
  },
  "security-remediation": {
    target: "pull-request",
    title: "Security",
    notes: "Security",
    adr: false,
    checklist: [
      "Full verification runs (floor full).",
      "`ci-kit policy check --repository <owner/name> --branch <the contract's base ref>` passes, run while that branch's tip is still the contract's base SHA.",
      "The description discloses no unfixed vulnerability: link the advisory once it is public.",
    ],
  },
  infrastructure: {
    target: "pull-request",
    title: "Infrastructure",
    notes: "Changed",
    adr: true,
    adrContext:
      "The components (docker and terraform roots) and the environments the change affects, how it rolls out, and how it rolls back.",
    checklist: [
      "Full verification runs (floor full).",
      "The rollout and the rollback are described, and a code owner of each changed root reviews them.",
    ],
  },
  "database-migration": {
    target: "pull-request",
    title: "Migration",
    notes: "Changed",
    adr: true,
    adrContext: "The schema change, any data it moves or backfills, the locks it takes, and how it is reversed.",
    checklist: [
      "Full verification runs (floor full).",
      "Owner review alone is never enough: a code owner other than the repository owner reviews it.",
      "How the migration is reversed is described and tested.",
    ],
  },
  ci: {
    target: "pull-request",
    title: "CI",
    notes: "Changed",
    adr: true,
    adrContext:
      "Which workflows or local actions change, which jobs and token permissions they affect, and why the change is needed.",
    checklist: [
      "This is a policy change (review.policyChange): it needs code-owner review, or the protected verifier's policy approval.",
      "Local drafting only: R15 denies remote mutation of policy paths, so a person opens this pull request, never an agent.",
      "No permissions: block is added, widened or removed, and no job leaves the result job's needs.",
    ],
  },
  issue: {
    target: "comment",
    title: "Comment",
    notes: null,
    adr: false,
    checklist: [],
  },
  review: {
    target: "comment",
    title: "Review",
    notes: null,
    adr: false,
    checklist: [],
  },
  adr: {
    target: "pull-request",
    title: "ADR",
    notes: "Changed",
    adr: true,
    adrContext:
      "The decision this record makes, the forces behind it, and where it goes: the ADR directory the config declares, inside task.scope.",
    checklist: [
      "The record goes in the ADR directory the config declares.",
      "A person accepts or rejects the decision: the draft's status stays proposed.",
    ],
  },
  "release-preparation": {
    target: "pull-request",
    title: "Release",
    notes: "release",
    adr: false,
    checklist: [
      "Full verification runs (floor full).",
      "Only CHANGELOG.md, version metadata, lockfiles, migration docs and release notes change.",
      "It never tags or publishes: a person does, after review (release.publish and tag.create are hard-denied).",
    ],
  },
});

/** The template for `kind`, or undefined for a kind ci-kit doesn't know. */
export const templateOf = (kind) =>
  typeof kind === "string" && Object.hasOwn(TEMPLATES, kind) ? TEMPLATES[kind] : undefined;
