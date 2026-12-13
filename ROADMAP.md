# Roadmap

What ci-kit intends to do, and not do, through the 1.x line. Plans can change; when they do, this file changes in the same pull request. The baseline and the gaps behind it are in [docs/ASSESSMENT.md](docs/ASSESSMENT.md), and [#34](https://github.com/alipajand/ci-kit/issues/34) tracks the issues below.

## Principles

These hold for every item, in every phase:

- **The planner stays deterministic and the judge stays fail-closed.** A broken config, a failed plan or an unknown answer runs more, never less. No option lets a job the plan or the fallback requires be missing or fail and still pass CI result. A failed or missing plan job doesn't fail CI result by itself: it makes every planned job required, and only `exactPlan` makes it fail CI result.
- **1.x stays compatible.** Action paths, inputs, outputs, the configuration format and the CLI keep working. A new behavior that changes an outcome is opt-in until 2.0, with upgrade notes in [CHANGELOG.md](CHANGELOG.md).
- **No runtime dependencies in the core,** and no LLM in normal CI operation. AI features are optional extensions on top of deterministic contracts.
- **The policy comes from outside the change.** A pull request can't edit the config, workflow or rules that judge it without a code owner's review.
- **Agents propose, people decide.** An AI agent never merges, approves its own change, publishes a release, deploys, changes repository protection, grants permissions, suppresses a required check or creates a security exception.
- **Small draft pull requests,** each linked to its issue, with signed and signed-off commits and the exact verification commands.

## Phase 1: security and correctness (v1.4.0)

| Issue                                                | Item                                                                                                                        | Priority | Depends on | Status                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#13](https://github.com/alipajand/ci-kit/issues/13) | Fix the flaky fail-closed property test                                                                                     | P0       | —          | In 1.4.0: [#35](https://github.com/alipajand/ci-kit/pull/35)                                                                                                                                                                                                                                                                     |
| [#14](https://github.com/alipajand/ci-kit/issues/14) | R1: Trusted policy and configuration resolution (`config-source: base`)                                                     | P0       | —          | In 1.4.0: [#36](https://github.com/alipajand/ci-kit/pull/36)                                                                                                                                                                                                                                                                     |
| [#15](https://github.com/alipajand/ci-kit/issues/15) | R2: Adversarial CI bypass test suite, and the bypasses it finds                                                             | P0       | #14        | In 1.4.0: [#38](https://github.com/alipajand/ci-kit/pull/38)                                                                                                                                                                                                                                                                     |
| [#39](https://github.com/alipajand/ci-kit/issues/39) | R13a: Plan evidence: bind the plan to its run, commit and config; the bootstrap inventory                                   | P0       | #14, #15   | In 1.4.0: [#41](https://github.com/alipajand/ci-kit/pull/41), [#42](https://github.com/alipajand/ci-kit/pull/42)                                                                                                                                                                                                                 |
| [#40](https://github.com/alipajand/ci-kit/issues/40) | R11a: Workflow trust: a protected verifier and a read-only settings check                                                   | P0       | #39        | In 1.4.0: [#43](https://github.com/alipajand/ci-kit/pull/43) (settings check), [#50](https://github.com/alipajand/ci-kit/pull/50) (verifier shipped, not enabled or required anywhere yet)                                                                                                                                       |
| [#32](https://github.com/alipajand/ci-kit/issues/32) | R19: Release readiness: reproducible package, SBOM, version and changelog checks, provenance, a read-only readiness command | P1       | —          | In 1.4.0: reproducible tarball and SBOM [#45](https://github.com/alipajand/ci-kit/pull/45), `release check`, `release verify` and `verify-upgrade` [#51](https://github.com/alipajand/ci-kit/pull/51), [#62](https://github.com/alipajand/ci-kit/pull/62). In 1.5.0: `ci-kit upgrade` moves pins only after verifying the release [#69](https://github.com/alipajand/ci-kit/pull/69) |

v1.4.0 makes the verdict hard to steer from inside a pull request. It doesn't make it impossible: while the pull request's own workflow runs the judge, the guarantee still depends on repository settings or a required workflow ([docs/TRUST_MODEL.md](docs/TRUST_MODEL.md)). The 1.4.0 release notes say so.

## Phase 2: contracts, discovery and onboarding (v1.4.0 and v1.5.0)

| Issue                                                | Item                                                                                                            | Priority | Depends on | Status                                                                                                                                                                                                                  |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#16](https://github.com/alipajand/ci-kit/issues/16) | R3: Versioned configuration schemas and machine-readable contracts                                              | P1       | —          | In 1.4.0: config `version`, schemas and contracts [#47](https://github.com/alipajand/ci-kit/pull/47); every fixture held to the schema [#61](https://github.com/alipajand/ci-kit/pull/61). In 1.5.0: `validate --json` (R8) [#67](https://github.com/alipajand/ci-kit/pull/67), [#68](https://github.com/alipajand/ci-kit/pull/68) |
| [#17](https://github.com/alipajand/ci-kit/issues/17) | R4: Repository discovery                                                                                        | P1       | #16        | In 1.4.0: `ci-kit discover` [#49](https://github.com/alipajand/ci-kit/pull/49). In 1.5.0: .NET and Ruby discovery [#64](https://github.com/alipajand/ci-kit/pull/64), golden discovery output for every R5 adapter [#64](https://github.com/alipajand/ci-kit/pull/64), [#70](https://github.com/alipajand/ci-kit/pull/70) |
| [#18](https://github.com/alipajand/ci-kit/issues/18) | R5: Ecosystem adapters: JavaScript/TypeScript, Python and Go first                                              | P1       | #17        | In 1.4.0: [#54](https://github.com/alipajand/ci-kit/pull/54)                                                                                                                                                            |
| [#21](https://github.com/alipajand/ci-kit/issues/21) | R8: CLI `init`, `validate`, `doctor`, `explain`, `migrate`, `upgrade` (`detect` shipped as `discover` in 1.4.0) | P1       | #16, #17   | In 1.5.0: [#67](https://github.com/alipajand/ci-kit/pull/67), [#68](https://github.com/alipajand/ci-kit/pull/68), [#69](https://github.com/alipajand/ci-kit/pull/69). In 1.6.0: `--json` on every command and a golden for each [#85](https://github.com/alipajand/ci-kit/pull/85) |
| [#22](https://github.com/alipajand/ci-kit/issues/22) | R9: Merge queue support (`merge_group` planned from the queued changes)                                         | P1       | #14        | In 1.5.0 (opt-in, `mergeQueue`): [#66](https://github.com/alipajand/ci-kit/pull/66) |

## Phase 3: planning across ecosystems (v1.6.0; adapters from v1.4.0)

| Issue                                                | Item                                                                      | Priority | Depends on    | Status                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------- | -------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#18](https://github.com/alipajand/ci-kit/issues/18) | R5: Rust, Java/Kotlin, .NET, Ruby, Docker and Terraform/OpenTofu adapters | P2       | #17           | In 1.4.0: Rust, JVM, .NET and Ruby [#55](https://github.com/alipajand/ci-kit/pull/55), [#58](https://github.com/alipajand/ci-kit/pull/58), [#59](https://github.com/alipajand/ci-kit/pull/59), [#60](https://github.com/alipajand/ci-kit/pull/60). In 1.5.0: Docker and Terraform/OpenTofu [#70](https://github.com/alipajand/ci-kit/pull/70) |
| [#19](https://github.com/alipajand/ci-kit/issues/19) | R6: Cross-language dependency graphs                                      | P2       | #18           | In 1.6.0: [#73](https://github.com/alipajand/ci-kit/pull/73), [#76](https://github.com/alipajand/ci-kit/pull/76). In 1.7.0: `ci-kit explain <path>` [#102](https://github.com/alipajand/ci-kit/pull/102) |
| [#20](https://github.com/alipajand/ci-kit/issues/20) | R7: Workflow generation                                                   | P2       | #16, #17, #18 | In 1.6.0, a first part: [#75](https://github.com/alipajand/ci-kit/pull/75). Open: configs with `manual` or `remerge` |
| [#21](https://github.com/alipajand/ci-kit/issues/21) | R8: CLI `generate`, `diff`                                                | P2       | #20           | In 1.6.0: `generate` [#75](https://github.com/alipajand/ci-kit/pull/75), `diff` [#85](https://github.com/alipajand/ci-kit/pull/85) |
| [#23](https://github.com/alipajand/ci-kit/issues/23) | R10: Draft verification profiles                                          | P2       | #16           | In 1.6.0 (opt-in, `draft`): [#74](https://github.com/alipajand/ci-kit/pull/74) |

## Phase 4: governance, diagnostics and evidence (v1.7.0)

| Issue | Item | Priority | Depends on | Status |
| ----- | ---- | -------- | ---------- | ------ |
| [#24](https://github.com/alipajand/ci-kit/issues/24) | R11: Repository governance engine, beyond the #40 foundation | P2 | #16, #40 | In 1.7.0: `ci-kit policy check` [#87](https://github.com/alipajand/ci-kit/pull/87), the `policy` action [#98](https://github.com/alipajand/ci-kit/pull/98). Follow-up: a verdict-only mode [#107](https://github.com/alipajand/ci-kit/issues/107) |
| [#25](https://github.com/alipajand/ci-kit/issues/25) | R12: CI failure diagnostics | P2 | — | In 1.7.0: the CI result diagnostics and `ci-kit diagnose` [#86](https://github.com/alipajand/ci-kit/pull/86) |
| [#26](https://github.com/alipajand/ci-kit/issues/26) | R13: Verification evidence contracts, beyond the #39 foundation (attestations, other jobs, export) | P1 | #16, #39 | In 1.6.0: [#81](https://github.com/alipajand/ci-kit/pull/81), [#84](https://github.com/alipajand/ci-kit/pull/84). In 1.7.0: plan evidence authenticity and plan-job isolation [#90](https://github.com/alipajand/ci-kit/pull/90), reconstruction acceptance [#91](https://github.com/alipajand/ci-kit/pull/91), [#93](https://github.com/alipajand/ci-kit/pull/93), the version-skew gate and bounded reads [#94](https://github.com/alipajand/ci-kit/pull/94), capacity and concurrency [#97](https://github.com/alipajand/ci-kit/pull/97), run evidence and `ci-kit verify-evidence` [#104](https://github.com/alipajand/ci-kit/pull/104), the 100-request reserve and the installation-token trial spec [#101](https://github.com/alipajand/ci-kit/pull/101). Activation: [#99](https://github.com/alipajand/ci-kit/issues/99) |
| [#103](https://github.com/alipajand/ci-kit/issues/103) | Filesystem reader hardening (security) | P1 | — | In 1.7.0: [#105](https://github.com/alipajand/ci-kit/pull/105), dispositions in SECURITY.md [#108](https://github.com/alipajand/ci-kit/pull/108). In 1.8.0: the built-in follow-ups, P1 to P7 of [#106](https://github.com/alipajand/ci-kit/issues/106) ([#133](https://github.com/alipajand/ci-kit/pull/133), [#134](https://github.com/alipajand/ci-kit/pull/134), [#135](https://github.com/alipajand/ci-kit/pull/135), [#140](https://github.com/alipajand/ci-kit/pull/140)). Native code stays declined (SECURITY.md, "Dispositions") |

#24, #25, #26 and #19 are closed. The protected verifier and its component-graph reconstruction are implemented and off: with `components` or `crossEcosystemEdges` set, the verifier still requires every job. What activating it needs (the installation-token trial, a decision on holding reconstructions to one at a time, the limits) is operational, not part of any release, and tracked in #99. Run evidence is consistency, not authentication (docs/TRUST_MODEL.md, "Run evidence").

## Phase 5: AI contribution and MCP, as optional extensions (v1.8.0 to v1.9.0)

None of these run in normal CI, and none needs a model to plan or judge.

| Issue                                                | Item                                           | Priority | Depends on              | Status                                                                     |
| ---------------------------------------------------- | ---------------------------------------------- | -------- | ----------------------- | -------------------------------------------------------------------------- |
| [#27](https://github.com/alipajand/ci-kit/issues/27) | R14: AI contribution planning                  | P3       | #17, #19, #24, #26, #28 | 1.8.0, unpublished: [#128](https://github.com/alipajand/ci-kit/pull/128) (contract, `agent plan --check`, the verification union, findings importers). Design: [R14-ai-contribution-planning.md](docs/design/R14-ai-contribution-planning.md) |
| [#28](https://github.com/alipajand/ci-kit/issues/28) | R15: Agent capability and authorization engine | P3       | #24                     | 1.8.0, unpublished: stages 2 to 4 on `main`; [#122](https://github.com/alipajand/ci-kit/pull/122), [#124](https://github.com/alipajand/ci-kit/pull/124), [#125](https://github.com/alipajand/ci-kit/pull/125) (history, readers, replay), [#126](https://github.com/alipajand/ci-kit/pull/126) (`agent check`), [#127](https://github.com/alipajand/ci-kit/pull/127) (revalidation, no writes), [#129](https://github.com/alipajand/ci-kit/pull/129) (governance checks). Design: [R15-agent-capability-engine.md](docs/design/R15-agent-capability-engine.md) |
| [#29](https://github.com/alipajand/ci-kit/issues/29) | R16: Draft contribution generation             | P3       | #27, #28                | In review for 1.9.0: [#137](https://github.com/alipajand/ci-kit/pull/137) (offline drafts; a contract digest isn't authorization; publication off) |
| [#30](https://github.com/alipajand/ci-kit/issues/30) | R17: Provider-independent MCP server           | P3       | #17, #24, #26, #27, #28 | In review for 1.9.0: [#136](https://github.com/alipajand/ci-kit/pull/136) (narrow read-only tools, no mutation) |

The R14 and R15 designs ([docs/design/](docs/design/README.md)) record the owner's decisions and the implementation sequence. R15 owns the shared taxonomy (contribution kinds, capabilities, path classes) and doesn't depend on R14; R14 depends on R15's taxonomy and `authorize`. 1.8.0 (prepared, not yet tagged) implements both as optional, read-only CLI commands that no action imports ([CHANGELOG.md](CHANGELOG.md)). It performs no remote agent write, requires no new check and leaves the protected verifier off. 1.7.0 has none of it. R16 and R17 aren't started.

## Continuous

| Issue                                                | Item                                    | Priority | Status                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | --------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#31](https://github.com/alipajand/ci-kit/issues/31) | R18: Open-source repository maintenance | P2       | In 1.4.0: Node 22 and 24 matrix and seed policy [#46](https://github.com/alipajand/ci-kit/pull/46). In 1.5.0: CLI tests on macOS and Windows [#65](https://github.com/alipajand/ci-kit/pull/65) |
| [#33](https://github.com/alipajand/ci-kit/issues/33) | R20: Distribution and documentation     | P2       | In 1.4.0: distribution prepared [#48](https://github.com/alipajand/ci-kit/pull/48) (npm and Marketplace not published), guides, doc tests and link checks [#56](https://github.com/alipajand/ci-kit/pull/56). Open: publishing (owner) and the rest of the docs scope |

## Decisions

Recorded here so later work doesn't reopen them:

- **1.x configuration stays compatible.** Every 1.x config keeps loading and planning the same way. New keys are optional.
- **Config versioning.** The config gets an explicit `version` (#16). A config without one is read as legacy v1, indefinitely.
- **Published JSON Schemas,** one per config version, at a stable versioned path, tested against the validator (#16).
- **2.0 makes trusted config the default.** `config-source: base` becomes the default, with an upgrade note. Generated and template workflows set it already in 1.x.
- **Distribution.** Prepare an npm package for the CLI and a Marketplace listing for the actions (#33), prepared in 1.4.0 and not yet published. The package is `@alipajand/ci-kit` and installs the `ci-kit` command; the action paths don't change. The release workflow publishes it with npm trusted publishing (OIDC), with no long-lived npm token. The Marketplace listing is a separate, thin listing repository (branding `check-circle`, `green`). Publishing stays with the owner ([docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)).
- **Dependencies.** The core stays dependency-free. An optional package (an MCP server, an ecosystem adapter that needs a parser) may take audited, pinned dependencies, isolated from the actions.
- **AI contributions are draft-first.** Agent changes arrive as draft pull requests.
- **AI agents never get autonomous merge, approval, release, deployment or administration capabilities.** This is enforced where the action executes (tokens, permissions, rulesets), not by instructions (#28).
- **Labels:** `priority: P0` to `P3`, `phase: 1` to `5`, and one milestone per minor version.

## Owner decisions

These need the owner. None blocks the work above:

- Creating the priority and phase labels and the milestones.
- Turning on **Require review from Code Owners** for `main`, or adopting the protected verifier (#40) as the required check. Either affects how a solo maintainer merges their own pull requests.
- Whether a pull request's ready-for-review state, merge and release happen in a given order. Agents don't mark pull requests ready, merge, tag or publish.
- Publishing the npm package and the Marketplace listing, including creating the listing repository ([docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) has the checklists).
- The disposition of security reports under [SECURITY.md](SECURITY.md), and what each release note says about them.

## Not planned

- Running or scheduling jobs. ci-kit decides which jobs a change needs and checks the results. GitHub Actions runs the jobs.
- Other CI systems. ci-kit is for GitHub Actions only.
- Runtime dependencies in the core. The actions keep running on Node built-ins, with nothing to install.
- An LLM in the plan or the judge.
- Weakening the fail-closed design.
