# Roadmap

What ci-kit intends to do, and not do. Plans can change; when they do, this file changes in the same pull request. The phased plan for the 1.x line ([#34](https://github.com/alipajand/ci-kit/issues/34)) is complete: what each release shipped is in [CHANGELOG.md](CHANGELOG.md), and the v1.3.0 baseline it started from is recorded in [docs/evidence/assessment-v1.3.0/](docs/evidence/assessment-v1.3.0/README.md).

## Principles

These hold for every item:

- **The planner stays deterministic and the judge stays fail-closed.** A broken config, a failed plan or an unknown answer runs more, never less. No option lets a job the plan or the fallback requires be missing or fail and still pass CI result. A failed or missing plan job doesn't fail CI result by itself: it makes every planned job required, and only `exactPlan` makes it fail CI result.
- **Contracts stay compatible within a major version.** Action paths, inputs, outputs, the configuration format and the CLI keep working; a new behavior that changes an outcome is opt-in until the next major release, with upgrade notes in [CHANGELOG.md](CHANGELOG.md) ([docs/VERSIONING.md](docs/VERSIONING.md)). 2.0.0 is the first release that changed a default ([#44](https://github.com/alipajand/ci-kit/issues/44), [docs/MIGRATING-2.0.md](docs/MIGRATING-2.0.md)).
- **No runtime dependencies in the core,** and no LLM in normal CI operation. AI features are optional extensions on top of deterministic contracts.
- **The policy comes from outside the change.** A pull request can't edit the config, workflow or rules that judge it without a code owner's review.
- **Agents propose, people decide.** An AI agent never merges, approves its own change, publishes a release, deploys, changes repository protection, grants permissions, suppresses a required check or creates a security exception.
- **Small draft pull requests,** each linked to its issue, with signed and signed-off commits and the exact verification commands.

## Done

| Phase | Releases | Issues |
| --- | --- | --- |
| 1. Security and correctness: trusted config, adversarial tests, plan evidence, the protected verifier and settings check, release readiness | 1.4.0 | [#13](https://github.com/alipajand/ci-kit/issues/13), [#14](https://github.com/alipajand/ci-kit/issues/14), [#15](https://github.com/alipajand/ci-kit/issues/15), [#39](https://github.com/alipajand/ci-kit/issues/39), [#40](https://github.com/alipajand/ci-kit/issues/40), [#32](https://github.com/alipajand/ci-kit/issues/32) |
| 2. Contracts, discovery and onboarding: versioned schemas, `discover`, the first adapters, `init` to `upgrade`, merge queues | 1.4.0, 1.5.0 | [#16](https://github.com/alipajand/ci-kit/issues/16), [#17](https://github.com/alipajand/ci-kit/issues/17), [#18](https://github.com/alipajand/ci-kit/issues/18), [#21](https://github.com/alipajand/ci-kit/issues/21), [#22](https://github.com/alipajand/ci-kit/issues/22) |
| 3. Planning across ecosystems: every adapter, one graph across ecosystems, `generate`, `diff`, draft profiles | 1.4.0 to 1.6.0 | [#18](https://github.com/alipajand/ci-kit/issues/18), [#19](https://github.com/alipajand/ci-kit/issues/19), [#20](https://github.com/alipajand/ci-kit/issues/20), [#21](https://github.com/alipajand/ci-kit/issues/21), [#23](https://github.com/alipajand/ci-kit/issues/23) |
| 4. Governance, diagnostics and evidence: `policy check`, `diagnose`, plan authenticity, run evidence, reader hardening | 1.6.0 to 1.8.0 | [#24](https://github.com/alipajand/ci-kit/issues/24), [#25](https://github.com/alipajand/ci-kit/issues/25), [#26](https://github.com/alipajand/ci-kit/issues/26), [#103](https://github.com/alipajand/ci-kit/issues/103) |
| 5. AI contribution and MCP, as optional read-only extensions: R14, R15, R16's local drafts, R17's MCP server | 1.8.0, 1.9.0 | [#27](https://github.com/alipajand/ci-kit/issues/27), [#28](https://github.com/alipajand/ci-kit/issues/28), [#29](https://github.com/alipajand/ci-kit/issues/29), [#30](https://github.com/alipajand/ci-kit/issues/30) |
| Trusted config by default, `version` required | 2.0.0 | [#44](https://github.com/alipajand/ci-kit/issues/44) |
| ci-kit's own exact release tags accepted as pins, `lint.requireSha` for SHA-only policies | 2.1.0 | [#33](https://github.com/alipajand/ci-kit/issues/33) |
| npm publication from the release workflow, with trusted publishing (OIDC) and npm provenance | 2.2.0 | [#33](https://github.com/alipajand/ci-kit/issues/33) |
| `generate` writes the workflow for configs with `manual` (a `workflow_dispatch` entry point whose manual jobs run from a full branch) or `remerge` (a note: the key is ignored since 1.3.2) | 2.2.0 | [#169](https://github.com/alipajand/ci-kit/issues/169) |

The R14 and R15 designs ([docs/design/](docs/design/README.md)) record the owner's decisions for phase 5.

## Maintenance mode

From 2.2.0, ci-kit is in maintenance: no new features are planned. Work is limited to confirmed bugs, security updates and genuine user feedback, each with its own issue ([SECURITY.md](SECURITY.md) for vulnerabilities). The experimental and operational capabilities stay off: the protected verifier's component-graph reconstruction, remote agent writes and draft publication, MCP mutation tools, and `remerge`. The two deferred items below aren't planned, and nothing will activate them as maintenance.

## Deferred

Both are implemented and off. The owner closed their tracking issues as not planned on 2026-12-24, so neither is scheduled. The documents linked here keep what each would need. Taking one up again needs a new issue and the owner's explicit decision.

- **Activating the protected verifier and its component-graph reconstruction** ([#26](https://github.com/alipajand/ci-kit/issues/26), [#99](https://github.com/alipajand/ci-kit/issues/99)). ci-kit's own repository doesn't run the verifier. The reconstruction is implemented and off: with `components` or `crossEcosystemEdges` set, the verifier requires every job. What activation would need (the verifier App and its pinned check, the installation-token trial, holding reconstructions to one at a time, the limits) is operational and listed in [docs/VERIFIER.md](docs/VERIFIER.md#what-activation-would-need), as are R14's evidence levels 3 to 5.
- **Remote agent writes and draft publication** ([#147](https://github.com/alipajand/ci-kit/issues/147)). `ci-kit agent publish` checks and always refuses. A remote write needs retention assumptions A1 and A2 about GitHub's activity listing, which stay unestablished ([docs/evidence/activity-trial/](docs/evidence/activity-trial/README.md)); accepting them is the owner's decision. [The AI agents guide](docs/guides/agents.md#what-a-remote-write-would-need) lists the rest.

## Open

- **Continuous:** repository maintenance and documentation. Their tracking issues, [#31](https://github.com/alipajand/ci-kit/issues/31) and [#33](https://github.com/alipajand/ci-kit/issues/33), are closed, and new work gets its own issue.

## Decisions

Recorded here so later work doesn't reopen them:

- **Configuration stays compatible.** Every 1.x config kept loading and planning the same way through the 1.x line, and new keys are optional. 2.0 reads the same contract, version 1, and requires the config to say so (below).
- **Config versioning.** The config gets an explicit `version` (#16). Every 1.x release reads a config without one as legacy v1. 2.0 refuses it: `ci-kit migrate` adds `"version": 1`, to be merged while CI still runs 1.4.0 or later (#44). This replaces the earlier decision to read a versionless config as legacy v1 indefinitely.
- **Published JSON Schemas,** one per config version, at a stable versioned path, tested against the validator (#16).
- **2.0 makes trusted config the default.** `config-source: base` becomes the default, with an upgrade note. Generated and template workflows set it already in 1.x. Released in 2.0.0 (#44): `workspace` stays as an explicit opt-out that lint reports, and `ci-kit upgrade` checks a 1.x repository before it moves the pins.
- **Distribution.** An npm package for the CLI and a Marketplace listing for the actions (#33), prepared in 1.4.0 and published from 2.1.0. The package is `@alipajand/ci-kit` and installs the `ci-kit` command; the action paths don't change. After the first, hand-published version, the release workflow publishes it with npm trusted publishing (OIDC), with no long-lived npm token. The Marketplace listing is a separate, thin listing repository, [alipajand/ci-kit-action](https://github.com/alipajand/ci-kit-action) (branding `check-circle`, `green`). Publishing stays with the owner ([docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)).
- **Dependencies.** The core stays dependency-free. An optional package (an MCP server, an ecosystem adapter that needs a parser) may take audited, pinned dependencies, isolated from the actions.
- **AI contributions are draft-first.** Agent changes arrive as draft pull requests.
- **AI agents never get autonomous merge, approval, release, deployment or administration capabilities.** This is enforced where the action executes (tokens, permissions, rulesets), not by instructions (#28).
- **Labels:** `priority: P0` to `P3`, `phase: 1` to `5`, and one milestone per minor version.

## Owner decisions

These need the owner. None blocks the work above:

- Creating the priority and phase labels and the milestones.
- Turning on **Require review from Code Owners** for `main`, or adopting the protected verifier (#40) as the required check. Either affects how a solo maintainer merges their own pull requests.
- Whether a pull request's ready-for-review state, merge and release happen in a given order. Agents don't mark pull requests ready, merge, tag or publish.
- Publishing each npm version and Marketplace listing release, and adding npm's trusted publisher ([docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) has the checklists).
- The disposition of security reports under [SECURITY.md](SECURITY.md), and what each release note says about them.

## Not planned

- Running or scheduling jobs. ci-kit decides which jobs a change needs and checks the results. GitHub Actions runs the jobs.
- Other CI systems. ci-kit is for GitHub Actions only.
- Runtime dependencies in the core. The actions keep running on Node built-ins, with nothing to install.
- An LLM in the plan or the judge.
- Weakening the fail-closed design.
