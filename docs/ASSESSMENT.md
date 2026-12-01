# Assessment

The state of ci-kit at v1.3.0, the problems found, and the gaps between it and the goals in [ROADMAP.md](../ROADMAP.md). Measured on `main` at `6522385` (Release v1.3.0) on 2026-11-28.

## Baseline

| Check | Command | Result |
| --- | --- | --- |
| Tests and coverage | `npm run test:coverage` | 122 tests pass; 94.18% lines, 89.50% branches, 95.58% functions. One property test fails about one run in eight ([#13](https://github.com/alipajand/ci-kit/issues/13)). |
| Formatting | `npm run format:check` | clean |
| ci-kit's own rules | `node bin/ci-kit.mjs lint` | no findings |
| actionlint 1.7.12 | `actionlint` | clean |
| zizmor 1.31.1 | `uvx zizmor==1.31.1 --offline --min-severity medium .github/workflows templates/.github/workflows` | no findings (2 suppressed) |

Repository settings, read with the API:

- The `main` ruleset requires CI result and the two CodeQL analyses, and signed commits.
- Its pull request rule requires 0 approvals and has `require_code_owner_review: false`.
- CODEOWNERS assigns `*` to the owner.

## What holds

- **The judge fails closed.** A failed, cancelled or missing required job fails CI result. So does a draft, a `draft` or `conflict` plan, and a plan whose outputs don't fit the event. Property tests cover these invariants.
- **Event values are checked before use.** Commit SHAs, the repository name, the pull request number and API paths are validated, and git runs without a shell.
- **The supply chain is pinned.** Actions are pinned by SHA, installs skip scripts, there is no dependency cache, and releases are signed with provenance.
- **The core is small and pure.** There are no runtime dependencies, the decision logic takes plain data, and the I/O is confined to three modules.

## Findings

| # | Finding | Severity | Issue | Status |
| --- | --- | --- | --- | --- |
| 1 | A pull request could edit `.github/ci-kit.json` to narrow its own jobs, for example by pointing a job's `paths` at nothing or adding its own files to `noImpact`. CI result, reading the same edited config, then passed with the affected job skipped. Reproduced with `test/fixtures/monorepo`. | High | [#14](https://github.com/alipajand/ci-kit/issues/14) | Opt-in fix (`config-source: base`) in draft [#36](https://github.com/alipajand/ci-kit/pull/36) |
| 2 | A pull request supplies its own workflow file, so it can rewrite the result job, and no ci-kit setting can prevent that. Only code-owner review of `.github/` or an organization-required workflow does, and code-owner review is off on `main`. | High | [#14](https://github.com/alipajand/ci-kit/issues/14), [#24](https://github.com/alipajand/ci-kit/issues/24) | Documented (RULES.md rule 28 in #36). The setting is the owner's to change. |
| 3 | The judge trusts plan outputs that fit the event, so a plan made from one config passes when judged against another. | Medium | [#26](https://github.com/alipajand/ci-kit/issues/26) | Lint rule `config-source` in #36. Digest binding is planned. |
| 4 | The property "a failed or cancelled job never passes" counted the plan job, whose failure by design only makes every job required. It fails intermittently. | Low (test only) | [#13](https://github.com/alipajand/ci-kit/issues/13) | Draft [#35](https://github.com/alipajand/ci-kit/pull/35) |
| 5 | The agent instruction list misses `AGENT.md`, `.github/agents/`, `.github/chatmodes/`, `.gemini/`, `.junie/`, `.kiro/`, `.clinerules/`, `.roo/`, `.codex/`, `.amazonq/` and `.continue/`, and it matches case-sensitively. With `markdownOnly` on, a change to one of those files can skip the always-run jobs. | Medium | [#15](https://github.com/alipajand/ci-kit/issues/15) | Open |
| 6 | `git diff --name-only` quotes non-ASCII paths (`"\303\244.ts"`), so a glob for the real name doesn't match. | Medium | [#15](https://github.com/alipajand/ci-kit/issues/15) | Open |
| 7 | Nothing checks that the plan job only plans. A step before `ci-kit/plan` can run pull request code that rewrites the config or the checkout the plan reads. | Low | [#15](https://github.com/alipajand/ci-kit/issues/15) (`plan-isolation` lint rule: checkout and `ci-kit/plan` only) | Lint rule `plan-isolation` (1.4.0); since 1.7.0 (unreleased, [#26](https://github.com/alipajand/ci-kit/issues/26)) it covers the whole plan job, and `plan-authenticity: api` checks the run's own plan job |

## Gaps against the roadmap

| Area | Today | Gap | Issue |
| --- | --- | --- | --- |
| Trusted policy | The config comes from the checkout | The base's config, bootstrap, and the boundary documented | #14 |
| Adversarial testing | Property tests for the judge | A bypass suite covering config, paths, events, drafts and agent files | #15 |
| Contracts | README tables | Versioned JSON Schemas for the config, plan outputs and the result summary | #16 |
| Discovery | Hand-written config | Detect languages, package managers, workspaces and existing CI | #17 |
| Ecosystems | npm-style workspaces | Python, Go, Rust, JVM, .NET, Docker and Terraform adapters | #18 |
| Dependency graphs | Within one ecosystem | Edges across languages, such as generated clients or shared schemas | #19 |
| Workflow generation | A template to copy | A generated workflow that passes lint, with a diff against the current one | #20 |
| CLI | `lint`, `plan`, `result`, `merge-conflict` | `detect`, `init`, `validate`, `doctor`, `explain`, `generate`, `diff`, `migrate`, `upgrade` | #21 |
| Merge queues | `merge_group` runs everything unless the base's config sets `mergeQueue` (1.5.0) | Plan from the queued changes | #22 |
| Drafts | A draft runs nothing and fails CI result | An opt-in light profile for drafts | #23 |
| Governance | Workflow lint | Checking protection, CODEOWNERS and required workflows | #24 |
| Diagnostics | ok/FAIL lines | Why a job was required, and what to do next | #25 |
| Evidence | A job summary | A signed, machine-readable verification record bound to the config | #26 |
| AI contribution | Agent-readiness checks | Plans, capability limits, draft generation and MCP, all optional | #27 to #30 |
| Maintenance and release | A release workflow, Dependabot, Scorecard | Routine maintenance automation, release notes and checks on verification | #31, #32 |
| Distribution and docs | README, RULES.md | Worked examples, a Marketplace listing, a docs site | #33 |
