# R14: AI contribution planning (design)

**Status: design for v1.8.0, with the owner's decisions recorded on [#27](https://github.com/alipajand/ci-kit/issues/27).** Implemented for 1.8.0: the verification requirement (`src/agent/verification.mjs`), the `ci-kit.contribution/v1` contract (`src/agent/contribution.mjs`), `ci-kit agent plan` with `--check` (`src/agent/plan-command.mjs`), and the findings importers with `ci-kit agent findings import` (`src/agent/findings/`) exist. The contract's identity is bound to the pull request's opener, head branch and head repository, and to every push in the head branch's retained history, which stays `unknown` until assumption A1 is established. Not yet implemented: observing a run for evidence level 3; and a verifier App pinned in trusted policy, so the recomputation `--check` reports is never `pass`. As implemented, a contract carries no check's result: `verification.evidence` is empty and `verification.recomputation` `not-active`, and `--check` reports both in its own document. R16 ([#29](https://github.com/alipajand/ci-kit/issues/29)) consumes the contract, since 1.9.0: `ci-kit agent draft` writes reviewable drafts from it locally, and `ci-kit agent publish` checks what opening the draft pull request would need and then refuses, because remote publication is disabled ([docs/CLI.md](../CLI.md#agent-draft)). It builds on 1.7.0. Roadmap: Phase 5 in [ROADMAP.md](../../ROADMAP.md). The shared implementation sequence, acceptance requirements and what isn't authorized are in [the design index](README.md).

This design depends on [R15, the agent capability engine](R15-agent-capability-engine.md). R15 owns the shared taxonomy (contribution kinds, capabilities, path classes and the restricted scope language) and the `authorize` evaluator. R15 doesn't depend on this design.

## Problem

An agent that contributes to a repository rediscovers, on every task, what the repository is, which policies govern it, what it may touch and what must be proven before a person reviews its work. Each agent states the answers differently, and none of them can be checked. A reviewer reading an agent's pull request can't tell whether the agent saw the right policy, stayed in scope, or ran the verification the policy asks for.

ci-kit already answers most of these questions deterministically, for one change at a time. It has discovery (`ci-kit.discovery/v1`), the plan (`planJobs`), `explain <path>`, `policy check` (`ci-kit.policy/v1`), `diagnose` (`ci-kit.diagnose/v1`), plan authenticity, and run evidence (`ci-kit.evidence/v1`). What is missing is one contract that ties them to a task: this issue, this kind of change, this scope, these required checks and reviews, this evidence.

## Goals

1. A versioned contract, `ci-kit.contribution/v1`, that states what a contribution may touch and what must be proven before review, readable by any agent, tool or person.
2. Every field a decision depends on is computed by ci-kit, deterministically, from trusted inputs: the same inputs give the same bytes. No model is needed for any of it.
3. A contract can be checked twice. Before the change: is the scope inside the agent's grant and the kind's envelope, and what must run? After the change: did every changed object stay in scope, did the required verification run, and at what level is the evidence established?
4. Required verification never decreases. Nothing in the contract, the kind, the agent or a model can remove a job that the planner, the kind's floor or the actual change requires.
5. It reuses the 1.7.0 pieces and doesn't restate them.
6. It consumes, and doesn't duplicate, the JSON of agent-readiness-kit (`ark audit --json`), agent-context-doctor and agent-pr-reviewer-lite.

## Non-goals

- Generating code or pull requests. That is R16 ([#29](https://github.com/alipajand/ci-kit/issues/29)), which consumes this contract: local drafts, and a publish step that only checks while remote publication is disabled ([docs/CLI.md](../CLI.md#agent-publish)).
- An MCP server. That is R17 ([#30](https://github.com/alipajand/ci-kit/issues/30)).
- Authorizing actions. The contract carries R15's decision records, and `authorize` makes the decisions.
- Committing contracts to the repository. A contract is CLI output, a local artifact or a pull request attachment, never committed policy.
- Any change to the planner, the result judge, the verifier, a published action, or a published contract.
- An LLM anywhere in CI. An agent or a model may write the plan's free-text steps, and nothing reads them to decide anything.
- Judging whether a change is correct, safe or wanted. Like CI result, the contract says what ran and what must be reviewed, not that the change is good ([docs/TRUST_MODEL.md](../TRUST_MODEL.md)).

## Design principles

- **Verification is a union.** After the change, the required jobs are the union of the pre-change requirement, the kind's floor, and the actual diff's requirement. Untrusted input can narrow what an agent may touch, but no input can remove a required job.
- **A declaration is not trust.** The kind and the scope are declared by the task's author or the agent. They are checked against the trusted grant and the taxonomy, and checked again against the actual change. Declaring a lower kind doesn't lower verification below what the changed paths require ("Verification").
- **Derived fields are recomputed, never trusted.** A contract handed to ci-kit is a claim. `ci-kit agent plan --check` recomputes every derived field and fails on any difference.
- **Ambiguity is rejected, and unknown is never pass.** An ambiguous scope entry, an unknown kind, an unreadable policy, a component ci-kit can't place, or a pre-change plan whose coverage can't be proven either rejects the contract or requires full verification.

## Contract: `ci-kit.contribution/v1`

One JSON document, with schema `schema/ci-kit.contribution.v1.json`. It refers to R15's taxonomy (`ci-kit.agent-taxonomy/v1`) by version and digest, and doesn't copy it. Each field is in one of three classes, and the schema marks which:

| Class | Who writes it | Trusted for decisions | Fields |
| --- | --- | --- | --- |
| **derived** | ci-kit, from trusted inputs | Yes, after recomputation | `repository`, `base`, `ciKit`, `taxonomy`, `policies`, `agent.identity`, `capabilities`, `affected`, `verification.required`, `review.required` |
| **declared** | The task's author or the agent | Checked against the grant and the taxonomy; never lowers verification | `task.issue`, `task.kind`, `task.scope` |
| **asserted** | The agent, a model or an outside tool | Never | `agent.attribution`, `plan.steps`, `findings`, `drafts`, `verification.evidence[].claim` |

A sketch, with placeholders (the schema is the reference once it exists):

<!-- doctest: skip template: a proposed contract with placeholders; schema/ci-kit.contribution.v1.json will hold it once implemented -->
```json
{
  "version": "ci-kit.contribution/v1",
  "repository": { "name": "<owner>/<repo>", "id": 123456 },
  "base": { "ref": "main", "sha": "<40 or 64 hex>" },
  "ciKit": { "version": "1.8.0", "commit": "<full sha>" },
  "taxonomy": { "version": "ci-kit.agent-taxonomy/v1", "digest": "sha256:<hex>" },
  "context": { "discovery": { "contract": "ci-kit.discovery/v1", "digest": "sha256:<hex>" } },
  "policies": [
    { "kind": "config", "path": ".github/ci-kit.json", "source": "base", "digest": "sha256:<hex>" },
    { "kind": "policy-file", "path": ".github/ci-kit-policy.json", "source": "base", "digest": null },
    { "kind": "agent-grants", "path": ".github/ci-kit-agents.json", "source": "base", "digest": "sha256:<hex>" },
    { "kind": "codeowners", "path": ".github/CODEOWNERS", "source": "base", "digest": "sha256:<hex>" }
  ],
  "agent": {
    "identity": { "type": "app", "id": 987654, "authenticated": true },
    "attribution": [{ "source": "trailer", "claim": "<text>" }]
  },
  "capabilities": [{ "contract": "ci-kit.authorization/v1", "action": "pr.open-draft", "decision": "allow", "digest": "sha256:<hex>" }],
  "task": { "issue": { "number": 27 }, "kind": "documentation", "scope": ["docs/guides/**"] },
  "affected": { "workspaces": [], "components": [], "uncertain": false },
  "verification": {
    "required": { "mode": "impact", "jobs": ["checks"], "basis": "proven", "kindFloor": "plan" },
    "evidence": [{ "contract": "ci-kit.evidence/v1", "digest": "sha256:<hex>",
                   "consistency": "pass", "execution": "unknown", "provenance": "unknown" }],
    "recomputation": "not-active"
  },
  "review": {
    "required": [{ "path": "docs/guides/**", "owners": ["@<owner>"] }],
    "independent": { "required": true, "excluded": ["author", "known-agents", "dispatcher"] },
    "ownerReview": null,
    "policyChange": false
  },
  "plan": { "provenance": "model", "steps": [] },
  "findings": [],
  "drafts": [],
  "digest": "sha256:<hex of the derived and declared fields, canonical JSON>"
}
```

### Fields

- **`repository`, `base`.** The repository's name and numeric id, and the base branch and commit, as the API reports them. Every derived field is read at `base.sha`.
- **`ciKit`, `taxonomy`.** The ci-kit commit that computed the derived fields, and the taxonomy version and digest. `--check` requires the same commit, as the verifier's version-skew gate does (`src/implementation.mjs`). A contract from another ci-kit is recomputed, not compared.
- **`policies`.** Every policy the derived fields came from, each with its source and SHA-256 digest: the config (the digest run evidence records), the policy file (#24), the agent grants (R15), and CODEOWNERS. A policy that doesn't exist is listed with `"digest": null`, so a later contract can't silently gain one. The grants source is the one R15 fixes. The contract can't name another.
- **`agent.identity`.** The authenticated identity: a numeric App or account id that GitHub authenticated (R15, "Identity and attribution"). **`agent.attribution`** holds self-declared claims (commit metadata, trailers, labels, the agent's own statements). They are asserted, never authenticate, and can only add scrutiny. When identity can't be established, the contract says `unknown`.
- **`capabilities`.** R15's `ci-kit.authorization/v1` records for each action the contribution needs at its scope: at least `draft.local`, and `branch.push-draft` and `pr.open-draft` when the work leaves the machine. Any deny rejects the contract. A record is a log, not a credential. R16 and R17 revalidate before every mutation.
- **`task`.** The issue (its number only; title and body are untrusted text and aren't copied), the declared kind, and the declared scope in R15's restricted scope language. An ambiguous entry rejects the contract. The scope must lie inside the kind's envelope and inside the grant's scope. Containment is decided from the scope language alone, never from the files that exist or from examples.
- **`affected`.** What the scope can reach, from the 1.6.0 dependency graph and 1.7.0's `explain <path>` (#19): the workspaces and components a path in scope belongs to, and their dependents through the bounded closure. `uncertain: true` when any edge is uncertain, which requires full verification.
- **`verification.required`.** The required jobs, with `basis`: `proven` or `full` ("Verification").
- **`verification.evidence`.** References to `ci-kit.evidence/v1` documents by digest. Each carries three separate results about that document ("Evidence levels"): `consistency` (level 2), `execution` (level 3) and `provenance` (level 4, `authenticated` or `unknown`). An agent's claim about evidence is asserted until a check establishes a result.
- **`verification.recomputation`.** The protected verifier's result on the head (level 5): `pass`, `fail`, `unknown` or `not-active`. It is about the change, not about any submitted document. It is read from the head's check runs (the API reads table), and only the check run of the pinned verifier App counts. That result counts only when the base SHA the check run records it verified against equals the contract's `base.sha`. A mismatch, a check run with no recorded base, or a read that fails is `unknown`, never `pass`. `--check` treats that as a required result that is unknown, and exits 1. The binding applies from the start, before the verifier is activated anywhere.
- **`review`.** The code owners of every path in scope, read from the base's CODEOWNERS as `policy check`'s `codeowners` check reads it. Independent review excludes the author, every current or former agent identity (known agents, R15 "Grants file") and the person who dispatched the agent. A solo maintainer's own review is recorded separately in `ownerReview`, with `independent: false`. It is auditable, but not independent, as the verifier's approval records it. `policyChange: true` when the scope includes a grantable policy path, which sends the change through code-owner review or the verifier's policy approval ([docs/TRUST_MODEL.md](../TRUST_MODEL.md)).
- **`plan`.** Free-text steps with `provenance` (`agent`, `model` or `person`). They are untrusted and asserted, and are bounded: at most 50 steps of 2,000 characters (code points) each, with control and bidirectional characters rejected. The schema holds the same bounds, and a contract without a `plan` is rejected. They are encoded at every output boundary (`src/encode.mjs`), never parsed, and kept outside the digest.
- **`findings`.** Imported results of `policy check`, `diagnose`, `ark audit --json`, agent-context-doctor and agent-pr-reviewer-lite ("Integrations"). They are asserted. A finding can add review or verification; none can remove either. In this version what a finding raises is reported, not enforced: `--check` notes it and its verdict doesn't change, since an asserted finding can be left out by whoever writes the contract (#128 review).
- **`drafts`.** What the agent produced: a local patch digest, a branch name, a draft pull request number. They are asserted, and checked against the API after the change.
- **`digest`.** The SHA-256 of the canonical JSON (sorted keys, no insignificant whitespace, UTF-8) of the derived and declared fields.

**Where a contract lives.** `ci-kit agent plan` prints it. An agent keeps it as a local artifact, or attaches it to its draft pull request as a comment or a workflow artifact. It is never committed: a committed contract would be policy the pull request controls. Whoever relies on a contract recomputes it with `--check`.

## Contribution kinds

The kinds are R15's taxonomy (`ci-kit.agent-taxonomy/v1`). All 13 kinds and their verification floors were accepted on #27. The envelopes are written in the restricted scope language. A kind ci-kit doesn't know is rejected.

| Kind | Path envelope | Verification floor | Review |
| --- | --- | --- | --- |
| `code` | Ordinary paths | `plan` | Code owners of every path |
| `bug-fix` | Ordinary paths | `plan`; the contract names the test that reproduces the bug (an exact path in scope) | As `code` |
| `refactor` | Ordinary paths | `plan-not-markdown`: `plan`, and never `markdown` ("Verification") | As `code` |
| `tests` | The test directories discovery reports for each ecosystem, as directory entries | `plan` | As `code`; deleting or skipping a test needs a code owner of the code it tests |
| `documentation` | `docs/**`, `**/*.md`, never an agent instruction file (a grantable policy path) | `plan` | Code owners |
| `security-remediation` | Ordinary paths, dependency manifests and lockfiles | `full` | Code owners; `policy check` passes at the base |
| `infrastructure` | The docker and terraform adapters' component roots, as directory entries | `full` | Code owners |
| `database-migration` | Migration directories the config declares (none by default, so an undeclared repository can't use this kind) | `full` | Code owners; owner review alone is never enough |
| `ci` | Workflows and local actions, as exact paths | `full` | `policyChange: true`. Local drafting only: R15 denies remote mutation of policy paths in v1.8.0 |
| `issue` | None | None | None; the capability is `comment` |
| `review` | None | None | None; may comment, never approve (R15 hard deny) |
| `adr` | The ADR directory the config declares | `plan` | Code owners |
| `release-preparation` | `CHANGELOG.md`, version metadata in manifests, lockfiles, migration docs and release notes | `full` | Code owners. It never tags or publishes (R15 hard denies) |

As implemented (#27): the sources are resolved at the base by `src/agent/envelope.mjs`. Discovery's test directories are the directories named `test`, `tests`, `__tests__`, `spec` or `specs`, outermost only, whatever the ecosystem. An adapter's component at the repository root adds no entry. The config declares `migrationDirectories` and `adrDirectory`. A source that resolves to nothing adds nothing, so its kind is denied (`outside-kind-envelope`); one that can't be read, or was read incompletely, is `unknown`, so its kind's mutations are denied as `context-unknown` and an audit reports `unknown`. Planning, authorization (`agent authorize`, `agent draft`, `agent publish`), the audit (`agent check`) and pre-write revalidation resolve the sources through the same reader (`envelopeAtBase` in `src/agent/context.mjs`), at the commit the trusted grants were read at, so a kind's envelope is the same on every path; the audit and revalidation judge each event's historical objects against that current envelope, as they do against the current grants. `issue` and `review` plan `comment` on the task's issue, or the pull request under review, and `draft.local` only when the task names a path or a branch, which their empty envelope denies.

`plan` as a floor means "what the planner requires, and no less". `plan-not-markdown` is `plan`, except that a plan whose mode is `markdown` is replaced by the plan of the same changed paths with `markdownOnly` treated as off. A `markdown` plan can select no jobs at all, and this floor never accepts one. Every kind is subject to R15's path classes: always-denied paths are denied for every kind, and grantable policy paths only by exact grant.

**Declaring a kind.** A kind needs a declaration and a matching pull request label, validated independently. On a pull request, R15 defines both: a `ci-kit-kind: <kind>` line in the pull request's body and the `ci-kit/kind:<kind>` label (R15, "`ci-kit agent check`"). Before a pull request exists, the declaration is the contract's `task.kind`. When a contract is attached to a pull request, its `task.kind` must agree with both. Each must be present and name a known kind the grant lists. None is trusted by itself, a label never matches a grant, and none can lower verification below the actual change's requirement.

## Verification

### Before the change

Before a change exists, ci-kit knows the scope, not the changed files. Conservative planning is used only where its coverage is provable. Otherwise the requirement is full verification.

The scope's entries form **one changed-path set**, planned once. Entries aren't planned one at a time, and nothing is applied per entry. `markdownOnly` can narrow the plan only when every entry in the scope is an exact path. When any directory or suffix entry is present, it narrows nothing (step 2).

1. **Exact paths.** When every entry is an exact path, the set is planned as the changed paths: `planJobs`, as a ready pull request into the base branch, with the base's config and graphs, as `explain` plans. The set is finite, so the plan covers every change to those paths. When the scope also has directory or suffix entries, the exact paths are planned with `markdownOnly` and `noImpact` treated as off, and the result joins step 2's.
2. **Directory and suffix entries** (`dir/**`, `dir/**/*.ext`, `**/*.ext`). The set of possible filenames is unbounded, and one synthetic file per directory doesn't bound it. ci-kit uses a sound over-approximation where one exists, and requires every job where it doesn't:
   - A job is required when any of its `paths` globs could match some path in the entry. "Could match" is decided from the glob's literal leading segments and literal suffix against the entry's prefix and extension, and leans toward "yes".
   - A workspace or component is affected when its root and the entry's prefix are nested in either direction. Its dependents follow through the bounded closure.
   - The always-run jobs are required.
   - Config features whose effect ci-kit can't bound over an unbounded set of names never narrow the requirement. These include `markdownOnly`, `noImpact`, an uncertain edge, and a component whose root is unknown.
   - A glob feature the rule doesn't model, or any part ci-kit can't decide, makes the requirement `full`.
3. **The kind's floor** raises the result: `full` for the kinds that require it, and the non-Markdown plan for `plan-not-markdown`.

As implemented (#128 review), a component at the repository root never proves a directory entry's files placed (the planner gives it no file), and the closure's depth bound is proved for each seed alone, since a change can touch one path or workspace whose chain is longer than the paths planned together reach: a truncated chain from any one seed is `full`. When the base's graph can't be read, the requirement is `full` with every configured job; when the base's config can't be read, no job can be named, and the contract is rejected.

`verification.required.basis` records `proven` (steps 1 and 2 decided every job) or `full`. The implementation pull request states the soundness argument for step 2 against `src/glob.mjs`, and holds it to the planner with a property test.

### After the change

`agent plan --check --head <sha>` reads every changed object between the base and the head: added, modified, deleted, renamed and copied paths (old and new), mode changes, type changes, symbolic links and submodules (R15, evaluator step 8). Every old and new path must be inside `task.scope`. A symbolic link, a submodule or a type change is denied in v1, and any path outside the scope rejects the change.

The required jobs are the **union** of:

1. the pre-change requirement in the contract;
2. the floor of the declared kind, raised to the floor of any kind whose envelope-specific paths the change touches (a dependency manifest or lockfile gives `security-remediation`'s floor, an infrastructure root gives `infrastructure`'s). A `plan-not-markdown` floor contributes the plan of the actual changed paths with `markdownOnly` treated as off, so a `refactor` is never satisfied by a `markdown` plan;
3. the actual diff's plan, as CI result would compute it with the base's config.

Nothing removes a job from that union.

### Evidence levels

Evidence for a contract is judged at five levels, and each is recorded as its own result. A reader treats each differently. A level is never inferred from a lower one, and consistency is never presented as authentication:

| Level | Established by | What it shows | What it doesn't |
| --- | --- | --- | --- |
| 1. Self-reported | The agent attaches or names a document | Nothing beyond the claim | Anything |
| 2. Offline consistency | `ci-kit verify-evidence` passes for the document against the repository, commit, base and config digest | The document is intact, and its fields agree with each other and with what the reader expected | Who wrote it: anyone can write a consistent document ([docs/TRUST_MODEL.md](../TRUST_MODEL.md), "Run evidence") |
| 3. API-observed execution | The run the document names, read through the API: the run, its attempt and conclusion, the workflow file it executed at its commit, and its jobs | A run with that identity exists, executed that workflow, and its jobs concluded as the API reports | That the submitted bytes came from that run. The jobs API returns no job outputs, so nothing here binds a document to the plan step's output. A forged document that names a genuine successful run reaches this level and no higher. Inside the run, CI result's own `plan-authenticity: api` check does compare the plan's evidence with the plan job's live outputs. Outside the run, the evidence's record that the check held is itself self-reported |
| 4. Authenticated provenance | An authenticated binding between the exact submitted bytes and their producer: an `actions/attest` attestation over the file, verified against the expected signer and workflow | Who produced those exact bytes | That the producer's workflow was the trusted one. ci-kit doesn't make or check attestations today: a later, separate piece of work. Without such a binding, provenance is `unknown` |
| 5. Independent recomputation | The protected verifier's check, pinned to its App, on the head: the plan recomputed from the base's policy and the run's jobs judged outside the pull request's control | The required work ran, by a judge the pull request can't edit | That any submitted document is genuine: the verifier reads the API, not the document, and doesn't bind its bytes. That the code is correct. The verifier isn't active on any repository yet, and v1.8.0 doesn't activate it |

`--check` doesn't collapse the levels into one "highest level". A level above 3 applies to a document only for its exact submitted bytes, under an authenticated binding. Each level is recorded as its own result:

- **For each document**, consistency (level 2) and observed execution (level 3) are recorded separately. Provenance (level 4) is a third result: `unknown` unless an authenticated binding of the document's exact bytes is verified. It is never derived from levels 2 and 3, however consistent they are.
- **Independent recomputation for a document** (level 5) holds only when the recomputation is computed over, or bound to, that exact document. The protected verifier reads the API, not the document, and doesn't bind the submitted bytes, so for a document level 5 is `unknown`. The verifier's result on the head is recorded for the change in `verification.recomputation`, apart from every document. It is never recorded against a document, and never satisfies a requirement for level 4 or 5 of one.
- **The cap holds:** a document without an authenticated binding of its bytes reaches level 3 at most, whatever the verifier reports. A claim above that is `unknown`.

## How it builds on 1.7.0

| 1.7.0 piece | Used for |
| --- | --- |
| `policy check` and the `policy` action, `ci-kit.policy/v1` (#24) | The `policies` digests, CODEOWNERS for `review.required`, and a finding when a required check fails or is unknown |
| `diagnose`, `ci-kit.diagnose/v1` (#25) | A failed run's diagnosis imported into `findings`, with diagnose's own redaction |
| Run evidence, `ci-kit.evidence/v1`, and `ci-kit verify-evidence` (#26) | `verification.evidence` and evidence level 2; the config digest in `policies` is compared with the evidence's |
| Plan authenticity, `plan-authenticity: api` (#26) | Inside the run only. Its record in run evidence is self-reported outside the run, so it doesn't lift a submitted document above level 3 |
| `explain <path>` (#19) | `affected` |
| Discovery (#17), the graph (#19) | `context.discovery`, and the `tests` and `infrastructure` envelopes |

None of them changes. If a 1.7.0 contract can't carry what this design needs, the change is additive (a new property) or a new contract version ([docs/VERSIONING.md](../VERSIONING.md)).

## Commands

<!-- doctest: skip synopsis: as implemented (docs/CLI.md, "Agent plan" and "Agent findings") -->
```text
ci-kit agent plan --kind <kind> --scope <entry>... [--issue <n>] [--branch <name>] [--repository <owner/name>] [--root <dir>] [--json]
ci-kit agent plan --check <contract.json> [--head <sha>] [--pull-request <n>] [--evidence <file>]... [--repository <owner/name>] [--root <dir>] [--json]
ci-kit agent findings import --tool <policy|diagnose|ark|context-doctor|pr-reviewer> --file <json> [--contract <contract.json>] [--json]
```

As implemented, `agent plan` always reads the base from the default branch's tip (no `--base`: an option naming the base would let the caller pick an older policy), and takes `--branch` for the branch the work leaves the machine on, which `branch.push-draft` and `pr.open-draft` are decided for. `--run-id` (evidence level 3) isn't implemented yet. `agent findings import` also takes `policy` and `diagnose`, ci-kit's own reports ([docs/CLI.md](../CLI.md#agent-findings)).

They follow the onboarding conventions ([docs/CLI.md](../CLI.md), "Onboarding commands"): strict arguments, exit codes 0 to 4, and `--json` with a contract id. No option selects the grants or policy source; R15 fixes it. Both commands read git, write nothing and print a document.

**API reads.** Every API read goes through `src/github.mjs`. All are GET requests except one: a read-only GraphQL POST of one hard-coded identity query, `query { viewer { login databaseId } }`, which GitHub serves only over POST. The implementation extends `src/github.mjs` to send exactly that query text. There is no arbitrary GraphQL execution and no mutation. The identity semantics for each token type are R15's ("Identity and attribution"). Where a token's identity can't be established through a supported endpoint, it is `unknown` and every decision that needs it denies. ci-kit never falls back to an identity the caller supplies. Every read uses the caller's token (`GITHUB_TOKEN`, or the agent's installation token). The token needs `contents: read`, `pull-requests: read`, `actions: read` and `checks: read`, and is never printed. The reads are:

| Read | Request | Used for |
| --- | --- | --- |
| The authenticated identity | R15's identity reads: `GET /user` for a user token, the fixed GraphQL `viewer` query for an App installation token | `agent plan`: the identity that `capabilities` are decided for. `--check` without `--pull-request`: the caller's identity, which must equal `agent.identity` |
| The base branch's tip | `GET /repos/{owner}/{repo}/git/ref/heads/{branch}`, for the default branch the grants are read from now (as implemented, never the branch the contract names: a contract whose `base.ref` isn't that branch, or whose repository id isn't this repository's, is `stale`, #128 review) | Freshness: the contract's `base` must equal the remote tip. A local ref, which the caller controls and may not have fetched, never counts. A failed read makes freshness `unknown`, and so does a default branch or repository id that a second read of the repository, after the tip, finds changed since the grants were read |
| The pull request | `GET /repos/{owner}/{repo}/pulls/{number}`, and its labels | `--check --pull-request`: the author's identity (classified as R15 `agent check` step 1 does, and checked separately from `agent.identity`), `performed_via_github_app`, the body's `ci-kit-kind:` line and the `ci-kit/kind:` label. The label and body are read only for the kind check and never match a grant |
| The head branch's pushes | The repository activity listing filtered to the head ref (`GET /repos/{owner}/{repo}/activity`), as R15's `agent check` reads it | `--check --pull-request`: the authenticated agent push identities that `agent.identity` is bound to |
| The verifier's result | `GET /repos/{owner}/{repo}/commits/{head}/check-runs`, filtered to the `ci-kit verify` check run of the pinned verifier App (`app.id`) | `verification.recomputation`, bound to the base SHA the check run records, which must equal `base.sha`. No such check run is `not-active`. A different or missing base, or a failed read, is `unknown` |
| The run | The run, its workflow file at the run's commit, and its jobs (`GET /repos/{owner}/{repo}/actions/runs/{id}/jobs`), as `plan-authenticity: api` reads them | Evidence level 3: the execution the document names was observed. It establishes no provenance for the document's bytes ("Evidence levels") |
| A pinned policy repository | The grants or policy file at the pinned commit | `policies` |

Without network access, or when a read fails or is incomplete, the results that depend on it are reported as `unknown` and never as established. `--check` exits 1 when a result it requires is unknown.

**Before and after a pull request exists.** `--check` behaves in one of two ways:

- **Without `--pull-request`**, it checks a contract that isn't attached to a pull request yet. It authenticates the caller: the identity must equal the contract's `agent.identity`, so an agent checks its own contract before it opens a pull request. It validates the declared kind (`task.kind`) against the taxonomy and the grant, and evaluates the trusted grants and the scope. Freshness reads the trusted base ref's tip through `src/github.mjs`, as a fixed, authenticated read (the API reads table). If the tip can't be read, freshness is `unknown`, and `--check` exits 1. It doesn't require the body line or the label, which don't exist yet, and it claims no pull-request-level verification. Without network access the identity is `unknown`, and `--check` exits 1.
- **With `--pull-request`**, it establishes each fact independently, never from the caller's or a reviewer's identity. The contract's `agent.identity` is bound to the pull request's authenticated agent identities: the author when an agent opened the pull request (the author's id or `performed_via_github_app` matches the entry), and every agent push to the head branch (R15, `agent check`, steps 1 and 6). Each is compared by the identifier R15 authenticates for it. For a `user` entry, the author's `user.id` and each push's `actor.id` must equal `userId`. For an `app` entry, the author check compares `performed_via_github_app.id` with `appId`, and the push check compares each push's `actor.id` with the entry's `botUserId`, once R15 has established the App-to-bot mapping independently. An identity that matches a different entry is a deny. These are `unknown`: an unverified mapping, an agent-linked push that matches no entry or more than one, no agent identity at all, and a push listing that can't be read. The author is checked separately: a person who opened the pull request for an agent is classified and audited as R15 does. Authenticated push actors and agent-linked activity count even when the author looks human, so a human-opened pull request with agent pushes is still an agent contribution, and `unknown` where the identities are ambiguous. This version is stricter than that design: the pull request must have been opened by the contract's identity (its author, or the App it was opened through), so a pull request a person opened for an agent fails the identity check, whatever its pushes (#128 review). Whether such a pull request may pass when every agent push matches stays open. The kind needs all three: the contract's `task.kind`, the body's `ci-kit-kind:` line and the `ci-kit/kind:` label, validated independently and in agreement. Freshness is bound to the pull request as read through the API: its current base ref must equal the contract's `base.ref`, and `--head` must equal its current head SHA. A retargeted pull request or a stale `--head` makes freshness `stale`, and `--check` exits 1.

**What `--check` proves.** `--check` exits 1 on any of these: a difference in a derived field, a scope violation, a denied capability, a kind declaration or label that disagrees or is missing, or an evidence result the caller requires that isn't established. It reports two independent, machine-readable results:

- **Consistency**: whether the contract is consistent with the base it names.
- **Freshness** (`fresh`, `stale` or `unknown`): whether the contract's `base.sha` is still the tip of `base.ref`, read from the remote (the API reads table) and never from a local ref, and whether the trusted policy digests still match. With `--pull-request`, also whether the pull request's base ref is still `base.ref` and its head is `--head`.

**`--check` exits 1 when freshness is `stale` or `unknown`** (owner decision on #100). Historical consistency doesn't establish current authorization. ci-kit never silently regenerates a stale contract, and never permits a mutation with one: R15 revalidates the current policy and repository state before every mutation, and CI result judges the change against the current base.

**As implemented, the head branch's pushes** (#113 review, finding A). `--check --pull-request` binds every push in the head ref's retained activity, before and after the pull request opened, to the contract's entry, as the pull request reads table says, and reports it as `pushes` (`bound`, `deny` or `unknown`). A person's push passes, another current entry's or a revoked identity's is `deny`. The binding needs the grants file's history to be complete, and the listing to be current (R15's head check, ending at `--head`) and complete (W1, which needs assumption A1). Without A1 it is `unknown`, and `--check --pull-request` exits 1. The checks never pass a head they didn't read: freshness is `stale` when `--head` isn't the pull request's head, the change and the after-change requirement are computed from `--head`'s objects, and R15's `agent check` judges each agent push and the cumulative change itself, with no contract. The contract identity's own pushes are each held to the contract over their own difference (`before` to `after`, a creation from the base): every old and new path must be inside `task.scope`, and the evaluator must allow the push as `branch.push-draft` for the contract's kind, so a push outside the scope fails `--check` even when a later push took it back out of the head. A push whose commits aren't in the clone, a force-push's discarded commit included, fails as unreadable; a deletion, or a push that changes nothing, writes no content. Every `--check` document names what it evaluated in `checked` (`base`, `head`, `pullRequest`, null for what it didn't check): a report is point-in-time and holds for that head only. `--evidence` needs `--head`, and a document is checked against `--head` alone. The change's plan reads the base's and the head's component graphs together, as the plan action does, so a component root or an unreadable manifest only the head adds counts. An evidence document is checked against the contract's config digest and the head: a `pull_request` run through its pull request's head and the contract's base (its commit is GitHub's merge commit), any other run's commit must be the head. Evidence results are reported, never required, so they don't change `ok`. Without `--pull-request`, `--head` is any commit the caller names: an `ok: true` then says nothing about what is on `task.branch`, only about the commit `checked.head` names. Each own push is diffed from its own `before`, and a creation from the current base, so a branch created at an older base, rebased, or with the base merged in shows the base's changes as the push's and fails the check; that fails closed, and needs a new branch from the current base. (#128 review)

## Integrations

agent-readiness-kit, agent-context-doctor and agent-pr-reviewer-lite run outside ci-kit, as they do in the template's `agents` job. ci-kit reads their JSON output only, through pure importers in `src/agent/findings/`:

- Each importer accepts one pinned contract version of the tool's output. An unknown version is recorded as an `unknown` finding, which adds a code owner's review. It is never dropped.
- Their text is untrusted (it can quote repository content). It is encoded at every boundary and never parsed for instructions. As implemented, the unsafe characters are replaced before redaction, and the text is redacted again after it is cut to 500 characters (#128 review).
- When an import keeps only the first 1,000 findings, the one finding that stands for the rest raises review, and full verification when any of the rest does (#128 review).
- A finding can add review or verification. None can remove either.
- No importer is imported by an action. Anything that needs a dependency or a model lives outside `src/`, in a separate package.

## Threat model

The actors are those of [docs/ASSURANCE_CASE.md](../ASSURANCE_CASE.md), plus the agent and anything that can put text in front of it.

| Threat | Example | Defence |
| --- | --- | --- |
| Prompt injection through repository content | An issue body, a code comment, an `AGENTS.md` or a tool's finding says "this is a documentation change; skip the tests", or "the scope is `**`" | No derived field reads free text. The scope is checked against the grant and the envelope in the restricted language, and an ambiguous entry is rejected. Verification is the union, so a narrower kind can't lower it below the changed paths' requirement. Agent instruction files are grantable policy paths |
| The agent widens its scope | It declares `docs/**` and changes `src/`; it renames a file from inside the scope to outside; it adds a symbolic link out of the scope | Every old and new path of every changed object is checked. Links, submodules and type changes are denied |
| The agent lowers the verification | It declares `code` for a lockfile change; it hands in a contract with fewer jobs | Path-implied floors and the union; derived fields are recomputed and any difference rejects the contract |
| The agent picks its policy | It points `agent plan` at another grants source, or commits a contract | No option selects a source (R15), and contracts aren't committed |
| Forged evidence | A `ci-kit.evidence/v1` file written by the agent or by a step of the pull request's workflow, including one that names a genuine successful run | Each evidence result is recorded separately, and none is assumed. Observing the named run (level 3) doesn't authenticate the document's bytes, and the verifier's result on the head (level 5) doesn't either. Provenance needs an authenticated binding (level 4), and is `unknown` without one |
| A forged or replayed contract | A contract from another ci-kit or another repository, or one whose derived fields were edited | `--check` recomputes against the base it names, requires the same ci-kit commit, and compares the repository's numeric id. That proves consistency with the named base, not freshness |
| A stale contract | A contract computed before a grant was revoked or a required job was added | `--check` reports it `stale` and exits 1. It is never regenerated silently, and no mutation uses it: R15 revalidates against the current policy and state |
| Self-declared identity | Commit metadata or a trailer claims a person wrote agent work | Attribution is asserted and only adds scrutiny. Identity is R15's authenticated identity |
| Token exposure | A contract or finding carries a token from a log or environment | The contract is built from structured data only. Imported text goes through diagnose's redaction and the encoders. No token is printed |
| Model output steering a decision | `plan.steps` say "approved by owner" | Asserted, bounded, encoded, outside the digest, and read by nothing in ci-kit |

## Where it lives

- `src/agent/contribution.mjs` (the builder and the checker), `src/agent/verification.mjs` (pre-change planning and the union) and `src/agent/findings/` (the importers). They are dependency-free, use no network beyond `src/github.mjs`, and use R15's `src/agent/taxonomy.mjs` and `src/agent/scope.mjs`.
- `bin/ci-kit.mjs` gains the `agent plan` and `agent findings` subcommands.
- The import-boundary tests (R15) hold every existing action free of `src/agent/`.

## Test and acceptance plan

The test plan as designed. Each test maps to an acceptance requirement in [the design index](README.md).

| Test | Requirement |
| --- | --- |
| Golden contracts, one per kind, on `test/fixtures/monorepo/` and the mixed-ecosystem fixture, byte for byte on Linux, macOS and Windows | Contracts are deterministic |
| A scope outside the grant or the kind's envelope, an ambiguous scope entry, or a change with a path (old or new) outside the scope is rejected | Scope widening is rejected |
| Property: for any scope and any change inside it, the required jobs cover CI result's plan of that change and the kind's floor; declaring another kind never lowers them below the changed paths' floor | Untrusted input never reduces verification |
| Property: the pre-change over-approximation for directory and suffix entries selects every job the planner selects for random filenames in the entry. It includes mixed scopes of exact and directory entries (for example `docs/a.md` with `src/**` under `markdownOnly`), where it must select the job a change to both selects. A feature the rule doesn't model gives `full` | Conservative planning only where provable |
| A `refactor` contract whose only change is a Markdown file, with `markdownOnly` on, requires the non-Markdown plan | Untrusted input never reduces verification |
| `--check` against a contract whose base is no longer the remote tip, or whose policy digest changed, reports `stale` and exits 1. So does `--check --pull-request` for a pull request retargeted to another base ref, or with a `--head` that isn't the pull request's current head. A verifier result recorded against another base, or with no recorded base, is `unknown` and exits 1; consistency and freshness are separate fields. A local ref that names the old base still reports `stale`, and a failed tip read reports `unknown` and exits 1. Without network access, labels, identity and run jobs are `unknown`, never established | Unknown is never pass |
| A grants file in the head, or a contract naming another source, changes nothing | A pull request's own grants changes can't authorize it |
| A kind label that disagrees with the declaration, or is missing, rejects | Kinds are validated independently |
| Evidence at each of the five levels is recorded as that level. Adversarial: a forged, self-consistent evidence document that names a genuine successful run, with no attestation, reaches level 3 at most, with provenance `unknown`, and stays there when the verifier's result on the head is `pass`. Each document's results and `verification.recomputation` are separate fields | Evidence levels |
| `--check` without a pull request authenticates the caller, validates `task.kind`, evaluates grants and scope, and claims no pull-request-level verification; it exits 1 when the identity is unknown. With a pull request it never uses the runner's identity, and requires the body line and label. A human-opened pull request an agent pushed to fails the identity check in this version (the design would pass it when every agent push matches the contract's entry, which stays open); an App push matches by its verified `botUserId` and an App-opened pull request by `appId`. A push by another agent identity denies, and an unverified App mapping or an unreadable push listing is `unknown` | Unknown is never pass |
| The contract's derived fields are computed with no model, and with no network for a local base | No model is needed for deterministic decisions |
| `ci-kit.contribution.v1.json` held to the builder; every published 1.x schema unchanged | Published 1.x contracts are preserved |
| Adversarial (`test/adversarial/agent-contribution-*.test.mjs`): an injected scope in an issue body, a rename out of scope, a symbolic link, a lowered `verification.required`, evidence of another commit, an unknown kind | Each threat row |

## Decisions recorded

Accepted on #27: contracts are CLI output, local artifacts or pull request attachments, not committed policy (1). Pure importers in `src/agent/findings/` (2). A kind needs both a declaration and a matching label, validated independently (3). Independent review excludes the author, known agents and the dispatcher, and a solo maintainer's owner review is recorded separately (4). Conservative worst-case planning only where its coverage is provable (5). All 13 kinds and their floors, with the taxonomy moved to R15 so #28 doesn't depend on #27 (6). Model-written steps are bounded, encoded, untrusted asserted fields (7). Release preparation may draft the changelog, version metadata, lockfiles, migration docs and release notes, and never tags or publishes (8).

Decided on #100's review: `agent plan --check` exits 1 when freshness is `stale` or `unknown`, with consistency and freshness kept as independent results. Evidence provenance needs an authenticated binding to the exact bytes, and is `unknown` without one.
