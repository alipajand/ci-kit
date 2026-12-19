# Guides

Task-focused guides to ci-kit. Each one's samples are executed by ci-kit's own CI (`test/docs.test.mjs`): configs are loaded, workflows are linted, plans are computed and verdicts are judged by the code in `src/`, so a guide can't drift from what ci-kit does.

| Guide | For |
| --- | --- |
| [Adopting ci-kit](adopting.md) | A first config and workflow, in a single-package repository |
| [Monorepos](monorepo.md) | Jobs by workspace, dependents and workspace inputs |
| [Polyglot repositories](ecosystems.md) | Jobs by component across Go, Python, Docker and the other adapters, and `ci-kit explain` |
| [Rust](rust.md), [JVM](jvm.md), [.NET](dotnet.md), [Ruby](ruby.md), [Terraform](terraform.md) | Jobs by component in one ecosystem: what its adapter reads, how a change reaches its dependents, and what plans `full` |
| [Release jobs and manual runs](release-jobs.md) | Jobs required only into `main`, and `workflow_dispatch` with a pinned SHA |
| [Trusted config](trusted-config.md) | Config validation, `config-source: base` and the adoption pull request |
| [Merge queues](merge-queues.md) | `merge_group` runs |
| [AI agents](agents.md) | The agent grants file, `ci-kit agent` and the agent governance checks, and what isn't active yet |
| [Upgrading, and moving to 2.0](migrating.md) | The opt-ins by release, moving to `"version": 1`, and where [MIGRATING-2.0.md](../MIGRATING-2.0.md) says what 2.0 changes |

Reference material: [CONFIGURATION.md](../CONFIGURATION.md) (config keys and modes), [ACTIONS.md](../ACTIONS.md) (the wiring and what CI result requires), [RULES.md](../../RULES.md) (the workflow rules), [COMPATIBILITY.md](../COMPATIBILITY.md) (runtimes, events and interfaces, generated from the source) and [DISTRIBUTION.md](../DISTRIBUTION.md) (install channels).

## Writing a sample

Every fenced block in a tracked Markdown file needs a `<!-- doctest: … -->` line right above it; `test/doctest.mjs` lists the kinds. In a guide, every sample must run: `skip` is for network and placeholder commands elsewhere in the docs, not for guides.
