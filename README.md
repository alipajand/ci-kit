# ci-kit

[![CI](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/alipajand/ci-kit/badge)](https://scorecard.dev/viewer/?uri=github.com/alipajand/ci-kit)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16962/badge)](https://www.bestpractices.dev/projects/16962)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Change-aware CI for GitHub Actions: ci-kit decides which jobs a pull request needs, and checks at the end that every job ran as planned.

## The problem

Skipping the jobs a change doesn't need makes CI fast, but GitHub counts a skipped job as passing a required check. A wrong path filter or a broken `if:` then merges untested code, and nobody notices. ci-kit keeps the speed and closes that gap: one required check, **CI result**, fails unless every job the plan needed succeeded. Whatever ci-kit can't decide (a broken config, a failed plan, an unreadable manifest) runs every job, never fewer.

## Adopting ci-kit

The quick start, from nothing to one required check. The [adoption guide](docs/guides/adopting.md) walks through it with samples ci-kit's CI executes.

1. **Write the starter files.** `ci-kit init` ([run it](#cli) from npm or GitHub) writes `.github/ci-kit.json` and `.github/workflows/ci.yml`, with ci-kit's actions pinned to its release tag. Copying [templates/.github/](templates/.github/) by hand works too: replace its placeholder pins with `@v2.0.0`. Rename the jobs and steps to match your repository, and map each job to the paths or workspaces it tests ([configuration](docs/CONFIGURATION.md)).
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
         uses: alipajand/ci-kit/plan@v2.0.0
   test:
     needs: changes
     if: ${{ !cancelled() && (needs.changes.result != 'success' || needs.changes.outputs.test != 'false') }}
   result:
     name: CI result
     if: always()
     needs: [changes, test]
     steps:
       - uses: alipajand/ci-kit/result@v2.0.0
         with:
           needs: ${{ toJSON(needs) }}
   ```

3. **Lint it.** `ci-kit lint` checks the wiring and the workflow rules in [RULES.md](RULES.md); run it until it's clean.
4. **Require CI result.** In a ruleset or branch protection, make **CI result** the only required check of each protected branch, and drop the per-job checks. List `.github/` in CODEOWNERS and require code-owner review, since the workflow file comes from the pull request.

[docs/ACTIONS.md](docs/ACTIONS.md) has every wiring rule, and [docs/INSTALL.md](docs/INSTALL.md) how to pin and verify a release.

## Usage

### GitHub Actions

Six actions, all pinned to one release: `alipajand/ci-kit/<action>@v2.0.0`, an immutable release tag, or a full commit SHA with the tag as a comment ([pinning](docs/INSTALL.md#pinning-release-tags-or-shas)). `plan` and `result` are the core; `merge-conflict`, `lint`, `policy` and the optional protected verifier `verify` add checks ([docs/ACTIONS.md](docs/ACTIONS.md)).

### CLI

The same logic runs locally (Node 22 or later, no runtime dependencies):

<!-- doctest: skip network: fetches ci-kit from npm or GitHub -->
```bash
npx --yes @alipajand/ci-kit@2.0.0 lint
npx --yes --allow-git=all github:alipajand/ci-kit#v2.0.0 lint
```

The npm package is prepared but not yet published ([docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) has its status); the second form works today. [docs/CLI.md](docs/CLI.md) covers every command.

## Capabilities

- **Change-aware planning** by workspace and component, followed through dependents, across ecosystems, with modes for drafts, conflicts, Markdown-only changes and full runs ([configuration](docs/CONFIGURATION.md#modes)).
- **A fail-closed judge**: CI result passes a skipped job only when a usable plan didn't need it.
- **Trusted configuration**: a pull request is planned and judged by its base branch's config ([guide](docs/guides/trusted-config.md)).
- **Plan and run evidence**: the judge can check, or recompute, the plan it was given, and record its verdict as canonical JSON ([docs/ACTIONS.md](docs/ACTIONS.md#plan-evidence)).
- **Merge queues and draft profiles** ([merge queues](docs/guides/merge-queues.md), [draft profiles](docs/CONFIGURATION.md#draft-profiles)).
- **Workflow rules and governance**: `lint`, and `policy check` for the branch rules, CODEOWNERS and workflows CI result relies on.
- **Onboarding**: `init`, `generate`, `validate`, `doctor`, `explain`, `diff`, `diagnose`, `migrate` and `upgrade`, with versioned `--json` contracts.
- **Optional AI-agent tooling**: read-only authorization, audits, contribution contracts, local drafts and an MCP server ([AI agents](docs/guides/agents.md)).
- **Verifiable releases**: signed tags, immutable releases, a reproducible tarball, an SBOM and build provenance ([docs/INSTALL.md](docs/INSTALL.md)).

Ecosystems: Node.js, Python, Go, Rust, JVM (Maven and Gradle), .NET, Ruby, Docker and Terraform/OpenTofu ([docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md)).

## Security in brief

CI result is the one check to require, and it is only as trusted as the workflow that runs it: on a pull request, that workflow is the pull request's own copy, so protect `.github/` with code-owner review. With `config-source: base`, the default, the config comes from the base commit, so a pull request can't relax the policy that judges it. The protected verifier judges each run from the default branch, outside the pull request's control, but it is optional and not independently trusted until set up as [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md) describes. [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md) says what each check proves.

## Documentation

- **Getting started:** [guides](docs/guides/README.md), [adopting ci-kit](docs/guides/adopting.md), [installing and verifying](docs/INSTALL.md)
- **Configuration:** [docs/CONFIGURATION.md](docs/CONFIGURATION.md) (keys, modes, draft profiles), [trusted config](docs/guides/trusted-config.md)
- **GitHub Actions integration:** [docs/ACTIONS.md](docs/ACTIONS.md), [RULES.md](RULES.md), [merge queues](docs/guides/merge-queues.md), [release jobs](docs/guides/release-jobs.md)
- **CLI reference:** [docs/CLI.md](docs/CLI.md), [docs/CLI-USAGE.md](docs/CLI-USAGE.md)
- **Ecosystem guides:** [docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md), [monorepos](docs/guides/monorepo.md), [polyglot repositories](docs/guides/ecosystems.md), and one guide per ecosystem in [docs/guides/](docs/guides/README.md)
- **Security and trust:** [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md), [docs/ASSURANCE_CASE.md](docs/ASSURANCE_CASE.md), [docs/VERIFIER.md](docs/VERIFIER.md), [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md), [SECURITY.md](SECURITY.md)
- **Migration and versioning:** [docs/MIGRATING-2.0.md](docs/MIGRATING-2.0.md), [upgrading](docs/guides/migrating.md), [docs/VERSIONING.md](docs/VERSIONING.md), [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md), [CHANGELOG.md](CHANGELOG.md)
- **Maintainers and contributors:** [CONTRIBUTING.md](CONTRIBUTING.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [ROADMAP.md](ROADMAP.md), [GOVERNANCE.md](GOVERNANCE.md), [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md), [docs/design/](docs/design/README.md)

## Contributing, security and license

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes, not in an issue. ci-kit is released under the [MIT license](LICENSE).
