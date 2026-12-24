# ci-kit

[![CI](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://github.com/alipajand/ci-kit/actions/workflows/scorecard.yml/badge.svg?branch=main)](https://scorecard.dev/viewer/?uri=github.com/alipajand/ci-kit)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16962/badge)](https://www.bestpractices.dev/projects/16962)
[![GitHub Marketplace](https://img.shields.io/badge/Marketplace-ci--kit%20change--aware%20CI-blue?logo=github)](https://github.com/marketplace/actions/ci-kit-change-aware-ci)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<!-- The Scorecard badge shows the workflow's status, not the score: api.scorecard.dev serves a cached 404 for published repositories (https://github.com/ossf/scorecard-webapp/issues/1087), which the score badge renders as "invalid repo path". When that is fixed, its image is https://api.scorecard.dev/projects/github.com/alipajand/ci-kit/badge again. -->

Change-aware CI for GitHub Actions: ci-kit decides which jobs a pull request needs, and checks at the end that every job ran as planned.

Skipping the jobs a change doesn't need makes CI fast, but GitHub counts a skipped job as passing a required check, so a wrong path filter or a broken `if:` merges untested code. ci-kit keeps the speed and closes that gap: one required check, **CI result**, fails unless every job the plan needed succeeded. Whatever ci-kit can't decide (a broken config, a failed plan, an unreadable manifest) runs every job, never fewer.

## Install

ci-kit is a set of GitHub Actions plus a CLI (Node 22 or later, no runtime dependencies). Run the CLI from GitHub at a release tag:

<!-- doctest: skip network: fetches ci-kit from GitHub -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#v2.2.0 init
```

In CI, pin each action to the same exact release tag, `alipajand/ci-kit/<action>@v2.2.0`, or to its commit SHA. [docs/INSTALL.md](docs/INSTALL.md) has every channel, how to pin, and how to verify a release's signature, provenance and SBOM. The GitHub Marketplace lists the actions as [ci-kit change-aware CI](https://github.com/marketplace/actions/ci-kit-change-aware-ci), a wrapper of four of them whose limits its page lists: `ci-kit lint` can't check a workflow that uses it, so the per-action paths above are the ones to pin.

## Adopting ci-kit

From nothing to one required check. The [adoption guide](docs/guides/adopting.md) walks through it with samples ci-kit's CI executes.

1. **Write the starter files.** `ci-kit init` writes `.github/ci-kit.json` and `.github/workflows/ci.yml`, with ci-kit's actions pinned to its release tag. Rename the jobs and steps to match your repository, and map each job to the paths or workspaces it tests ([configuration](docs/CONFIGURATION.md)). Or let `ci-kit generate` write the workflow from your config and manifests, release jobs and a manual entry point included ([workflow generation](docs/CLI.md#workflow-generation)); with no config, it derives one from the manifests too. Neither replaces a workflow that's already there (without `init --force`): `init` keeps it and writes only the starter config, whose example jobs that workflow lacks, and `generate` writes nothing. With an existing `.github/workflows/ci.yml`, rename it, run `ci-kit generate --write` before any config exists, and move its commands into the generated jobs. If the old workflow had a job with the result job's id, CI result on the adopting pull request also requires the jobs it needed ([trusted config](docs/guides/trusted-config.md)). Ready pull requests into a `fullBranches` branch run every job, and both starter configs list `main`: where pull requests target `main`, nothing skips (drafts aside) until `main` leaves that list ([modes](docs/CONFIGURATION.md#modes)).
2. **Wire the jobs.** The plan job runs `ci-kit/plan`; each planned job runs unless the plan succeeded and said `false`; the result job needs every other job and runs `ci-kit/result`:

   <!-- doctest: skip fragment: three jobs of the starter workflow -->
   ```yaml
   changes:
     outputs:
       test: ${{ fromJSON(steps.plan.outputs.jobs)['test'] }}
     steps:
       - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
         with: { persist-credentials: false, fetch-depth: 0 }
       - id: plan
         uses: alipajand/ci-kit/plan@v2.2.0
   test:
     needs: changes
     if: ${{ !cancelled() && (needs.changes.result != 'success' || needs.changes.outputs.test != 'false') }}
   result:
     name: CI result
     if: always()
     needs: [changes, test]
     steps:
       - uses: alipajand/ci-kit/result@v2.2.0
         with:
           needs: ${{ toJSON(needs) }}
   ```

3. **Lint it.** `ci-kit lint` checks the wiring and the workflow rules in [RULES.md](RULES.md); run it until it's clean.
4. **Require CI result.** Make **CI result** the only required check of each protected branch, and list `.github/` in CODEOWNERS with code-owner review required, since the workflow file comes from the pull request ([why](docs/TRUST_MODEL.md#what-enforces-policy-then)).

[docs/ACTIONS.md](docs/ACTIONS.md) has the six actions and every wiring rule, and [docs/CLI.md](docs/CLI.md) every command.

## Capabilities

- **Change-aware planning** by workspace and component, followed through dependents, with modes for drafts, conflicts, Markdown-only changes and full runs ([configuration](docs/CONFIGURATION.md#modes)). Ecosystems: Node.js, Python, Go, Rust, JVM (Maven and Gradle), .NET, Ruby, Docker and Terraform/OpenTofu ([docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md)).
- **A fail-closed judge**: CI result passes a skipped job only when a usable plan didn't need it.
- **Trusted configuration**: a pull request is planned and judged by its base branch's config ([guide](docs/guides/trusted-config.md)).
- **Plan and run evidence**: the judge can check, or recompute, the plan it was given, and record its verdict as canonical JSON ([docs/ACTIONS.md](docs/ACTIONS.md#plan-evidence)).
- **Merge queues and draft profiles** ([merge queues](docs/guides/merge-queues.md), [draft profiles](docs/CONFIGURATION.md#draft-profiles)).
- **Workflow rules and governance**: `lint`, and `policy check` for the branch rules, CODEOWNERS and workflows CI result relies on.
- **Optional, read-only AI-agent tooling** ([AI agents](docs/guides/agents.md)) and an optional protected verifier ([docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md)).
- **Verifiable releases**: signed tags, immutable releases, a reproducible tarball, an SBOM and build provenance ([docs/INSTALL.md](docs/INSTALL.md)).

CI result is only as trusted as the workflow that runs it, which on a pull request is the pull request's own copy: [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md) says what each check proves and what has to enforce policy from outside.

## Documentation

- **Start:** [docs/INSTALL.md](docs/INSTALL.md), [guides](docs/guides/README.md) (adopting, monorepos, polyglot repositories, release jobs, trusted config, merge queues, AI agents)
- **Reference:** [configuration](docs/CONFIGURATION.md), [actions and CI result](docs/ACTIONS.md), [workflow rules](RULES.md), [CLI](docs/CLI.md), [ecosystems](docs/ECOSYSTEMS.md), [compatibility](docs/COMPATIBILITY.md)
- **Security:** [trust model](docs/TRUST_MODEL.md), [assurance case](docs/ASSURANCE_CASE.md), [protected verifier](docs/VERIFIER_SETUP.md), [security policy](SECURITY.md)
- **Upgrading:** [CHANGELOG.md](CHANGELOG.md), [from 1.x to 2.0](docs/MIGRATING-2.0.md), [versioning policy](docs/VERSIONING.md)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) (architecture, roadmap, governance, distribution and design records)

## Contributing, security and license

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes, not in an issue. ci-kit is released under the [MIT license](LICENSE).
