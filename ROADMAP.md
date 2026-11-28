# Roadmap

What ci-kit intends to do, and not do, through the 1.x line. Plans can change; when they do, this file changes in the same pull request. The baseline and the gaps behind it are in [docs/ASSESSMENT.md](docs/ASSESSMENT.md), and [#34](https://github.com/alipajand/ci-kit/issues/34) tracks the issues below.

## Principles

These hold for every item, in every phase:

- **The planner stays deterministic and the judge stays fail-closed.** A broken config, a failed plan or an unknown answer runs more, never less. No option lets a missing or failed job pass CI result.
- **1.x stays compatible.** Action paths, inputs, outputs, the configuration format and the CLI keep working. A new behavior that changes an outcome is opt-in until 2.0, with upgrade notes in [CHANGELOG.md](CHANGELOG.md).
- **No runtime dependencies in the core,** and no LLM in normal CI operation. AI features are optional extensions on top of deterministic contracts.
- **The policy comes from outside the change.** A pull request can't edit the config, workflow or rules that judge it without a code owner's review.
- **Agents propose, people decide.** An AI agent never merges, approves its own change, publishes a release, deploys, changes repository protection, grants permissions, suppresses a required check or creates a security exception.
- **Small draft pull requests,** each linked to its issue, with signed and signed-off commits and the exact verification commands.

## Phase 1: security and correctness (v1.4.0)

| Issue | Item | Priority | Depends on | Status |
| --- | --- | --- | --- | --- |
| [#13](https://github.com/alipajand/ci-kit/issues/13) | Fix the flaky fail-closed property test | P0 | — | Draft [#35](https://github.com/alipajand/ci-kit/pull/35) |
| [#14](https://github.com/alipajand/ci-kit/issues/14) | R1: Trusted policy and configuration resolution (`config-source: base`) | P0 | — | Draft [#36](https://github.com/alipajand/ci-kit/pull/36) |
| [#15](https://github.com/alipajand/ci-kit/issues/15) | R2: Adversarial CI bypass test suite, and the bypasses it finds | P0 | #14 | Next |
| [#32](https://github.com/alipajand/ci-kit/issues/32) | R19: Release automation and provenance | P2 | — | Planned |

## Phase 2: contracts, discovery and onboarding (v1.5.0)

| Issue | Item | Priority | Depends on |
| --- | --- | --- | --- |
| [#16](https://github.com/alipajand/ci-kit/issues/16) | R3: Versioned configuration schemas and machine-readable contracts | P1 | — |
| [#17](https://github.com/alipajand/ci-kit/issues/17) | R4: Repository discovery | P1 | #16 |
| [#18](https://github.com/alipajand/ci-kit/issues/18) | R5: Ecosystem adapters: JavaScript/TypeScript, Python and Go first | P1 | #17 |
| [#21](https://github.com/alipajand/ci-kit/issues/21) | R8: CLI `detect`, `init`, `validate`, `doctor`, `plan`, `explain` | P1 | #16, #17 |
| [#22](https://github.com/alipajand/ci-kit/issues/22) | R9: Merge queue support (`merge_group` planned from the queued changes) | P1 | #14 |

## Phase 3: planning across ecosystems (v1.6.0)

| Issue | Item | Priority | Depends on |
| --- | --- | --- | --- |
| [#18](https://github.com/alipajand/ci-kit/issues/18) | R5: Rust, Java/Kotlin, .NET, Docker and Terraform/OpenTofu adapters | P2 | #17 |
| [#19](https://github.com/alipajand/ci-kit/issues/19) | R6: Cross-language dependency graphs | P2 | #18 |
| [#20](https://github.com/alipajand/ci-kit/issues/20) | R7: Workflow generation | P2 | #16, #17, #18 |
| [#21](https://github.com/alipajand/ci-kit/issues/21) | R8: CLI `generate`, `diff`, `migrate`, `upgrade` | P2 | #20 |
| [#23](https://github.com/alipajand/ci-kit/issues/23) | R10: Draft verification profiles | P2 | #16 |

## Phase 4: governance, diagnostics and evidence (v1.7.0)

| Issue | Item | Priority | Depends on |
| --- | --- | --- | --- |
| [#24](https://github.com/alipajand/ci-kit/issues/24) | R11: Repository governance engine (protection, CODEOWNERS, required workflows) | P2 | #14, #16 |
| [#25](https://github.com/alipajand/ci-kit/issues/25) | R12: CI failure diagnostics | P2 | — |
| [#26](https://github.com/alipajand/ci-kit/issues/26) | R13: Verification evidence contracts, including binding the plan to its config digest | P1 | #14, #16 |

## Phase 5: AI contribution and MCP, as optional extensions (v1.8.0 to v1.9.0)

None of these run in normal CI, and none needs a model to plan or judge.

| Issue | Item | Priority | Depends on |
| --- | --- | --- | --- |
| [#27](https://github.com/alipajand/ci-kit/issues/27) | R14: AI contribution planning | P3 | #17, #19, #24, #26 |
| [#28](https://github.com/alipajand/ci-kit/issues/28) | R15: Agent capability and authorization engine | P3 | #24 |
| [#29](https://github.com/alipajand/ci-kit/issues/29) | R16: Draft contribution generation | P3 | #27, #28 |
| [#30](https://github.com/alipajand/ci-kit/issues/30) | R17: Provider-independent MCP server | P3 | #17, #24, #26, #27, #28 |

## Continuous

| Issue | Item | Priority |
| --- | --- | --- |
| [#31](https://github.com/alipajand/ci-kit/issues/31) | R18: Open-source repository maintenance | P2 |
| [#33](https://github.com/alipajand/ci-kit/issues/33) | R20: Distribution and documentation | P2 |

## Owner decisions

These don't block the work above:

- Whether 2.0 makes `config-source: base` the default.
- Turning on **Require review from Code Owners** for `main`, which `config-source: base` relies on to protect the workflow file.
- Labels and milestones for phases and priorities.
- A Marketplace listing, and whether to publish to npm.

## Not planned

- Running or scheduling jobs. ci-kit decides which jobs a change needs and checks the results. GitHub Actions runs the jobs.
- Other CI systems. ci-kit is for GitHub Actions only.
- Runtime dependencies in the core. The actions keep running on Node built-ins, with nothing to install.
- An LLM in the plan or the judge.
- Weakening the fail-closed design.
