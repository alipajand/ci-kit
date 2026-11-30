# ci-kit

[![CI](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml)
[![CodeQL](https://github.com/alipajand/ci-kit/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/alipajand/ci-kit/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/alipajand/ci-kit/badge)](https://scorecard.dev/viewer/?uri=github.com/alipajand/ci-kit)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16962/badge)](https://www.bestpractices.dev/projects/16962)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Change-aware CI for GitHub Actions. ci-kit decides which jobs a pull request needs, and checks at the end that every job ran as planned. This makes one required check, **CI result**, safe to lean on: a job skipped by mistake can't pass as "not needed".

It ships as five JavaScript actions and a CLI (Node 22+, no runtime dependencies), configured by one file, `.github/ci-kit.json`. A playbook, [RULES.md](RULES.md), covers the workflow rules the linter checks and the ones it can't.

| Action                  | What it does                                                                                                                                                                                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci-kit/plan`           | Reads the change, prints a plan: a `mode`, a `reason`, and `jobs` (planned job id → true/false).                                                                                                                                                                        |
| `ci-kit/result`         | Judges `toJSON(needs)` against the plan and fails unless every job ran as required. This is the one required check.                                                                                                                                                     |
| `ci-kit/merge-conflict` | Asks GitHub whether the pull request conflicts with its base, polling while `mergeable` is still being computed.                                                                                                                                                        |
| `ci-kit/lint`           | Checks the repository's workflows against the rules in RULES.md, and checks the config against the planned workflow.                                                                                                                                                    |
| `ci-kit/verify`         | The protected verifier. Runs after CI from the default branch, judges the run against the base's policy through the API, and posts the `ci-kit verify` check run. Not independently trusted until set up as [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md) describes. |

## Why actions, not a reusable workflow

A reusable workflow renames every check to `caller / job`, which breaks required-check names, and it hides the job graph from the repository using it. With actions, each repository keeps its own `ci.yml`, its own job names and its own steps. ci-kit owns only the decisions: what to run, and whether the run is good enough to merge.

## Modes

`plan` picks the first mode that applies, in this order:

| Mode       | When                                                                                                                                                                                                                                                                                                                                                                 | Planned jobs                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `draft`    | A draft pull request.                                                                                                                                                                                                                                                                                                                                                | none, or the [draft profile](#draft-profiles)'s jobs. CI result fails, so a draft can't merge. |
| `conflict` | The pull request conflicts with its base.                                                                                                                                                                                                                                                                                                                            | none. CI result fails until the conflict is resolved. |
| `full`     | A ready pull request with a label in `fullLabels`, a pull request into or a push to a branch in `fullBranches`, any other event (a merge group too, unless the base's config sets [`mergeQueue`](#merge-queues)), or a pull request or merge group with no usable comparison base.                                                                                   | all                                                   |
| `remerge`  | Never, since 1.3.2: see [remerge is disabled](#remerge-is-disabled). A `remerge` plan from an older plan action is unusable, so every job is required.                                                                                                                                                                                                               | —                                                     |
| `markdown` | (`markdownOnly` on) Every changed file is Markdown, none is excluded, and none is an agent instruction file, in any case: AGENTS.md, AGENT.md, CLAUDE.md, GEMINI.md, Copilot instructions, prompts, agents and chat modes, and `.claude/`, `.cursor/`, `.windsurf/`, `.gemini/`, `.junie/`, `.kiro/`, `.clinerules/`, `.roo/`, `.codex/`, `.amazonq/`, `.continue/`. | none, and the always-run jobs are skipped too.        |
| `full`     | A changed file sits outside every workspace, component, job path, `noImpact` glob and `alwaysRunPaths` glob, or the change reaches a component whose manifest an adapter can't read ([docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md)), or a chain of dependents longer than 1,000 edges.                                                                                    | all                                                   |
| `impact`   | Otherwise.                                                                                                                                                                                                                                                                                                                                                           | the jobs whose workspaces or paths the change affects |

The `reason` output is one line of plain text that quotes changed paths, and a pull request chooses those names. Control, line and bidirectional characters show as `?`, and no workflow command can start in it, so a workflow that echoes it into a log or its own `$GITHUB_OUTPUT` gets one line. Quotes, `$` and backticks stay as they are, so pass it to a script through `env:` (`REASON: ${{ needs.changes.outputs.reason }}`, then `"$REASON"`), never inside `run:` itself, where the runner would paste it into the script. The job summary escapes it as Markdown. It is for reading: the `jobs` output and the evidence carry the exact names, and planning, matching and the evidence digest use the paths as they are.

Anything ci-kit can't decide plans everything, and a plan that failed counts as "run everything". Only `impact` and `markdown` can skip work, and only on a ready pull request into a branch outside `fullBranches` that carries no `fullLabels` label, or on a merge group into such a branch when the base's config sets `mergeQueue: { "plan": "impact" }` ([merge queues](#merge-queues)).

### Remerge is disabled

Until 1.3.2, `remerge` skipped every planned job when a pull request's head merged the base into an earlier head that had passed the workflow. ci-kit 1.3.2 turns it off for every configuration ([GHSA-6w26-j475-gv7x](https://github.com/alipajand/ci-kit/security/advisories/GHSA-6w26-j475-gv7x)): the earlier passing run doesn't establish what it verified.

- It may have run under a different workflow, ci-kit configuration, dependency set or base branch than the merge candidate has now.
- The combined merge candidate never ran. An earlier head and a base that each passed can still fail together.

No check ci-kit can make from the earlier run's record closes both gaps, so the optimization is removed rather than kept for compatibility. What that means for an existing configuration:

- A `remerge` key is still accepted and validated, so no configuration breaks. The plan ignores it and logs a warning. Remove the key.
- A pull request that `remerge` would have skipped now runs the jobs its own changes select, so CI can take longer.
- The plan job no longer needs `actions: read`. You can drop it.
- CI result rejects a `remerge` plan and requires every job. A workflow that pins plan below 1.3.2 and result at 1.3.2 or later fails closed this way; upgrade both pins together.
- To verify one pull request completely, add a label from `fullLabels` (see below).

### Forcing full verification

Set `"fullLabels": ["ci:full"]` and add `labeled` and `unlabeled` to the workflow's `pull_request` types. When someone with triage access adds the label, GitHub runs the workflow on the pull request's merge candidate. The plan is `full`, and CI result fails unless every planned job succeeded. A plan that skips work while the label is on (`impact` or `markdown`) is unusable, so every job is required. A draft stays blocked whatever its labels. A `workflow_dispatch` run checks out a branch or commit, not the pull request's merge candidate, so it doesn't replace this.

## Adopting ci-kit

This is the quick start: six steps from nothing to one required check, and a seventh that makes the verdict independent of the pull request's own workflow. The [guides](docs/guides/README.md) work through adoption, monorepos, release jobs, trusted config and merge queues with examples that ci-kit's CI executes, and [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) lists the runtimes, the mode for each event and the action interfaces, generated from the source.

1. Copy [templates/.github/ci-kit.json](templates/.github/ci-kit.json) and [templates/.github/workflows/ci.yml](templates/.github/workflows/ci.yml) into the repository, then rename the jobs and steps to match it.
2. Pin every `alipajand/ci-kit/*@…` reference to the same release commit SHA, keeping the tag as a comment (`@<sha> # v1.5.0`). The template needs 1.4.0 or later, the first release with `config-source`. Dependabot's `github-actions` ecosystem then proposes upgrades; check each bump with `release verify-upgrade` ([Versions](#versions)).
3. Wire each planned job the way the template does, and let `ci-kit lint` confirm the wiring:
   - the plan job exposes `mode` and one output per planned job: `<job>: ${{ fromJSON(steps.plan.outputs.jobs)['<job>'] }}`;
   - a planned job `needs` the plan job and runs `if: ${{ !cancelled() && (needs.changes.result != 'success' || needs.changes.outputs.<job> != 'false') }}`. This is fail-open: a failed or skipped plan runs the job;
   - an always-run job skips only on a Markdown-only plan: `needs.changes.result != 'success' || needs.changes.outputs.mode != 'markdown'`;
   - the result job runs `if: always()`, `needs` every other job, and passes `needs: ${{ toJSON(needs) }}` to `ci-kit/result`;
   - nothing but `actions/checkout` runs in the plan job before `ci-kit/plan`, so no pull request code can change what the plan reads;
   - the plan and result steps both set `config-source: base`, so a pull request is planned and judged by the config on its base branch ([Trusted config](#trusted-config)).
4. Run `npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint` (or the `lint` action) until it's clean.
5. In branch protection or a ruleset, make **CI result** the only required check of each protected branch. Remove the job-level required checks, because a skipped job counts as passing.
6. Protect the policy files: list `.github/` (the workflows and `ci-kit.json`) and the agent instruction files in CODEOWNERS, and turn on **Require review from Code Owners**. `config-source: base` keeps a pull request from editing its config, but the workflow file itself still comes from the pull request.
7. Add the [protected verifier](#protected-verifier): follow [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md) to create its own GitHub App and environments, copy [templates/.github/workflows/ci-kit-verify.yml](templates/.github/workflows/ci-kit-verify.yml) and pin it. Only after an end-to-end test, make **ci-kit verify** a required check pinned to that App, next to or in place of CI result. A solo maintainer who can't require a second reviewer can lean on it instead of step 6, but it isn't a review ([docs/TRUST_MODEL.md](docs/TRUST_MODEL.md#solo-maintainers)).

### Versions

Pin a release commit SHA, never a tag or a branch: `alipajand/ci-kit/plan@<sha> # v1.5.0`, with `<sha>` the commit that the signed `v1.5.0` tag points to ([Install and verify](#install-and-verify) shows how to resolve and check it). Pin every ci-kit action to the same release: plan and result in particular read each other's outputs. Release tags are immutable. Every release commit and tag is signed, and [CHANGELOG.md](CHANGELOG.md) lists what changed. Dependabot's `github-actions` ecosystem proposes upgrades.

From 1.2.1, the [release workflow](.github/workflows/release.yml) publishes each release from its tag. Every release is immutable and carries the packed tarball, its `SHA256SUMS`, and a signed SLSA build provenance attestation. To verify a download:

<!-- doctest: skip network: verifies a published release on GitHub -->
```bash
gh attestation verify alipajand-ci-kit-1.5.0.tgz --repo alipajand/ci-kit
gh release verify v1.5.0 --repo alipajand/ci-kit
```

Releases up to 1.3.2 name the tarball `ci-kit-<version>.tgz`.

From 1.4.0 (1.3.2 and earlier have none), each release also carries a CycloneDX SBOM (`alipajand-ci-kit-<version>.cdx.json`, from `npm sbom`, without the dev dependencies: it lists no components, because ci-kit has no runtime dependencies) and a signed SBOM attestation for the tarball. The release workflow publishes nothing unless the tarball is reproducible: it packs it twice, and a separate job packs the tag again on a fresh runner, and all three SHA-256 digests must match. To check the SBOM attestation:

<!-- doctest: skip network: verifies a release's SBOM attestation on GitHub -->
```bash
gh attestation verify alipajand-ci-kit-<version>.tgz --repo alipajand/ci-kit --predicate-type https://cyclonedx.org/bom
```

To check a release in one go (the tag's signature and signer, the immutable release, the release workflow run, every asset against `SHA256SUMS`, the SBOM and both attestations), or a pin bump before you merge it:

<!-- doctest: skip network: reads a published release and its attestations from GitHub -->
```bash
node bin/ci-kit.mjs release verify --tag v<version> --repository alipajand/ci-kit
node bin/ci-kit.mjs release verify-upgrade --from <old sha> --to <new sha> --repository alipajand/ci-kit
```

Both are read-only ([CLI](#cli)).

You can rebuild a release yourself and compare it with the published tarball. `npm pack` writes fixed timestamps and file modes, so the same tree packed by the same npm version gives the same bytes; the release notes name the Node and npm versions the release was packed with. In a clean checkout of the tag:

<!-- doctest: skip network: downloads a release's SHA256SUMS from GitHub -->
```bash
gh release download v<version> --repo alipajand/ci-kit --pattern SHA256SUMS
node scripts/pack-check.mjs --sums SHA256SUMS
```

[scripts/pack-check.mjs](scripts/pack-check.mjs) needs Node and npm only: it packs twice with `npm pack --ignore-scripts`, fails if the packs differ, then compares the digest with `SHA256SUMS` (or `--expect <sha256>`). For a release older than the script, the same check by hand:

<!-- doctest: skip network: needs a clean checkout of the v1.3.0 tag -->
```bash
npm pack --ignore-scripts --silent && shasum -a 256 ci-kit-1.3.0.tgz
```

`v1.3.0` packed with npm 12.2.1 on Node 24.22.1 reproduces the released `ci-kit-1.3.0.tgz`: `d2d1b68573771e1cdb5fd8bde2e0b45301466778cad7ef8137e1165c20c71847`.

### Install and verify

| Channel                                                                     | Status                                                                                        |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| The actions, pinned to a release commit SHA                                 | the supported way to run ci-kit in CI (`verify` only once set up: [Protected verifier](#protected-verifier)) |
| The CLI, run from GitHub at a pinned commit                                 | available                                                                                     |
| The release tarball on each GitHub release                                  | available from 1.2.1: `ci-kit-<version>.tgz`, and `alipajand-ci-kit-<version>.tgz` from 1.4.0 |
| npm: [`@alipajand/ci-kit`](https://www.npmjs.com/package/@alipajand/ci-kit) | prepared, not yet published                                                                   |
| GitHub Marketplace, through a separate listing repository                   | prepared, not yet listed                                                                      |

The action paths (`alipajand/ci-kit/plan@<sha>` and the others) stay as they are. [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) covers the npm package, the Marketplace listing and the steps left to the owner.

**Actions.** Resolve the tag to its commit, check that the release is signed and immutable, and pin that SHA:

<!-- doctest: skip network: reads the release from GitHub -->
```bash
gh api repos/alipajand/ci-kit/commits/v1.5.0 --jq .sha
gh release verify v1.5.0 --repo alipajand/ci-kit
```

**CLI from GitHub.** Pin the same SHA. npm then fetches exactly that commit:

<!-- doctest: skip synopsis: <sha> is the release commit -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint
```

**Release tarball.** Download it, verify the checksum and the build provenance, then run the CLI from the file. The commands are chained with `&&`, so a failed check stops the run before the tarball is executed. From 1.4.0 the file is `alipajand-ci-kit-<version>.tgz` (up to 1.3.2, `ci-kit-<version>.tgz`), and `SHA256SUMS` also lists the SBOM, so download it too:

<!-- doctest: skip network: downloads and verifies a published release -->
```bash
gh release download v1.5.0 --repo alipajand/ci-kit --pattern '*.tgz' --pattern '*.cdx.json' --pattern SHA256SUMS &&
  sha256sum --check SHA256SUMS &&   # on macOS: shasum -a 256 --check SHA256SUMS
  gh attestation verify alipajand-ci-kit-1.5.0.tgz --repo alipajand/ci-kit --signer-workflow alipajand/ci-kit/.github/workflows/release.yml &&
  npm exec --yes --package="$PWD/alipajand-ci-kit-1.5.0.tgz" -- ci-kit lint   # an absolute path: npm reads ./ from its project root
```

**npm, once published.** The package isn't on npm yet: publishing is the owner's step ([docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)), and until then the commands below fail. Once it is enabled, the release workflow publishes the attested release tarball itself, so npm's integrity hash matches the GitHub release, and npm adds its own provenance statement. The first version may be published by hand without npm provenance (docs/DISTRIBUTION.md). The package's only interface is the `ci-kit` command. It has no JavaScript API, and `import` of the package or of its `src/` files is unsupported and refused:

Check the package before running it. The commands are chained with `&&`, so a failed check stops before `ci-kit` runs. Run them at the root of the project that will use ci-kit. The install adds the package as an exact dev dependency, changing package.json and the lockfile: `npm audit signatures` checks the project's declared dependencies, and would skip a package installed with `--no-save`. `npx --no` refuses to fetch anything that isn't installed:

<!-- doctest: skip network: reads the package from npm -->
```bash
VERSION=1.5.0   # the release you adopt
npm view "@alipajand/ci-kit@$VERSION" dist.integrity dist.attestations.url &&
  npm install --ignore-scripts --save-dev --save-exact "@alipajand/ci-kit@$VERSION" &&
  npm audit signatures &&
  npx --no ci-kit lint
```

`--ignore-scripts` skips the install scripts of every package the command installs, not only ci-kit's (it has none). If it also installed a dependency of your project that needs its install script, a native module say, run `npm rebuild` at the project root before you build.

## Configuration

`.github/ci-kit.json`. Unknown keys are errors. Any configuration error fails the plan, and CI result then requires every job.

| Key                     | Default                    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$schema`               | none                       | Accepted and ignored by every release; the schema it points to ships from 1.4.0. For editors: `https://raw.githubusercontent.com/alipajand/ci-kit/main/schema/ci-kit.config.v1.json`, or a path to `schema/ci-kit.config.v1.json` in a pinned checkout of ci-kit. ci-kit doesn't fetch it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `version`               | none (legacy 1)            | Available in 1.4.0. The configuration contract, `1`. Without it the config is read as legacy version 1, exactly as before. With it, the config is also held to [the schema](schema/ci-kit.config.v1.json) where the legacy reading is lenient. Any other value fails the plan, so every job runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `workflow`              | `.github/workflows/ci.yml` | The planned workflow, checked by `lint`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `planJob`               | `changes`                  | The job that runs `ci-kit/plan`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `exactPlan`             | `false`                    | Available in 1.3.0. Require a usable plan and a skipped result for each planned job it deselects.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `resultJob`             | `result`                   | The job that runs `ci-kit/result`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `fullBranches`          | `["main"]`                 | Base branches whose pull requests and pushes run every job.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `fullLabels`            | `[]`                       | Available in 1.3.2. Pull request labels (at most 50 characters each) that force a `full` plan on a ready pull request. CI result rejects a skipping plan while one is on. Add `labeled` and `unlabeled` to the workflow's `pull_request` types.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `workspaces`            | `[]`                       | Workspace directories: `apps/api` or `apps/*`. Each directory needs a `package.json`. A dependency on another workspace makes the dependent affected too, transitively. On a pull request the plan also reads the graph at the base commit and uses the owners and dependents from both, so the pull request's own manifests can only add impact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `components`            | `[]`                       | Available in 1.4.0; `"docker"` and `"terraform"` in 1.5.0. Ecosystem adapters that read components and their dependencies from the repository's manifests: `"node"`, `"python"`, `"go"`, `"rust"`, `"jvm"` (Maven and Gradle), `"dotnet"` (MSBuild projects and solutions), `"ruby"` (Bundler and gemspecs), `"docker"` (Compose services and Dockerfiles), `"terraform"` (Terraform and OpenTofu modules), or `{ "adapter": "<id>", "include": [dirs] }`. Jobs select components by name in `workspaces`. The plan reads the graph at the base commit and in the checkout, a component only the pull request declares places no file, and a manifest an adapter can't read plans `full` for the changes it reaches. A root file a component reads, such as one a root-context `COPY` copies, runs its jobs without placing the file. See [docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md) for the compatibility matrix. The protected verifier doesn't read the component graphs yet: with `components` set it requires every job (1.4.1). |
| `jobs`                  | required                   | Planned job id → `{ "workspaces": [names], "paths": [globs] }`. A job runs when an affected workspace or component is in its list, or when a changed file matches its paths. One job may claim `"*"`: every affected workspace or component no other job names.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `workspaceInputs`       | `{}`                       | Workspace name → globs outside its directory that also affect it, such as `db/**`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `workspaceDependencies` | `{}`                       | Available in 1.6.0. Workspace or component name → the names it depends on where no manifest says so, such as a Terraform module that deploys an image: `{ "infra/lambda": [{ "on": "api", "kind": "runtime" }] }`. An entry is a name or `{ "on": name, "kind": "build" \                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `crossEcosystemEdges`   | `false`                    | Available in 1.6.0. `true` also follows the edges the graph derives between ecosystems: a Docker image depends on each other ecosystem's component in a directory its build reads, so a change that affects a Go module the image builds affects the image. Off by default, so existing plans don't change. The protected verifier reads workspace manifests, not the component graph, so with this on it requires every job. A ci-kit older than 1.6.0 rejects the key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `noImpact`              | `[]`                       | Globs that select no job: docs, `.gitignore`, example env files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `alwaysRun`             | `[]`                       | Jobs that run on every non-draft plan except `markdown`. Required by CI result.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `alwaysRunPaths`        | `[]`                       | Globs that only the always-run jobs check, such as CI scripts or the config itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `markdownOnly`          | `false`                    | `true`, or `{ "exclude": [globs] }` for Markdown that something tests, such as help content that a build renders. Agent instruction files are always excluded: an agent acts on them, so they run the always-run jobs, where the agent checks belong.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `remerge`               | `false`                    | Accepted for compatibility (`false` or `{ "workflow": "ci.yml" }`) and ignored since 1.3.2, with a warning. See [remerge is disabled](#remerge-is-disabled).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mergeQueue`            | `false`                    | Available in 1.5.0. `{ "plan": "impact" }` plans a `merge_group` run from its changes, as a pull request is planned; `{ "plan": "full" }` or `false` runs every job on it, as before. It takes effect only in the config read from the merge group's base commit (`config-source: base`). A ci-kit older than 1.5.0 rejects the key, so its plan fails and every job runs. See [merge queues](#merge-queues).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `draft`                 | `false`                    | Available in 1.6.0. `{ "jobs": [planned job ids] }`: a draft profile, the only jobs that run on a draft pull request, for early feedback. CI result still fails every draft, and reports how the profile jobs went. Each must be a key of `jobs`, listed once. A ci-kit older than 1.6.0 rejects the key, so its plan fails. Every job then runs, except on a draft with the updated template: its planned and always-run jobs skip, and CI result fails the draft. See [draft profiles](#draft-profiles).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `release`               | `{ "jobs": [] }`           | Jobs that run only on a ready pull request into a full branch, such as e2e or a release gate. They are required there and optional elsewhere.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `manual`                | `false`                    | `{ "event": "workflow_dispatch", "jobs": [release jobs], "pinnedSha": true }`: a manual entry point that runs some release jobs. With `pinnedSha`, the run fails unless its checkout matches the `sha` input given to `ci-kit/result`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `lint.ignore`           | `{}`                       | Rule → workflow globs where that rule is off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Every job a config names (the `jobs` keys, `alwaysRun`, `release.jobs`, `manual.jobs`, `planJob` and `resultJob`) must be a workflow job id: a letter or `_`, then letters, digits, `_` and `-`. CI result prints these names in its log and job summary, and with `config-source: workspace` a pull request supplies its own config, so a name that could hold a line break or a backtick is a configuration error.

### Schemas and contracts

ci-kit publishes machine-readable contracts in [`schema/`](schema/), part of every release and of the package `npx github:alipajand/ci-kit#<sha>` installs:

| File                       | What it describes                                                                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci-kit.config.v1.json`    | `.github/ci-kit.json`, version 1 (JSON Schema 2020-12).                                                                                                    |
| `ci-kit.actions.v1.json`   | Every input and output of the five actions, `verify` included (`ci-kit.actions/v1`): required or not, its default, and a JSON Schema for its string value. |
| `ci-kit.plan-jobs.v1.json` | The plan's `jobs` output, parsed: planned job id → `true` or `false` (JSON Schema 2020-12).                                                                |
| `ci-kit.<command>.v1.json` | The `--json` document of `init`, `generate`, `validate`, `doctor`, `explain`, `migrate` and `upgrade` (`ci-kit.<command>/v1`), see [Onboarding commands](#onboarding-commands). |

The config validator also checks rules the schema doesn't: a job id appears only once across `jobs`, `alwaysRun`, `release.jobs`, `planJob` and `resultJob`; at most one job claims the `"*"` workspace; every `manual.jobs` entry is in `release.jobs`; no adapter is listed twice in `components`; and every `components` `include` pattern is one ci-kit can read. A config the schema rejects is always rejected by a ci-kit that reads it as `"version": 1`. Without `version`, 1.x stays lenient where it always was: it ignores unknown keys inside `markdownOnly`, `remerge`, `release`, `manual` and `lint`, and reads null as absent in a few places. The tests (`test/schema.test.mjs`) hold the schemas, the validator, every `action.yml` and the plan's outputs to each other, so drift fails CI.

Compatibility: an additive change (a new optional key, a new input with a default, a new output) stays in version 1. Removing something or changing what it means needs version 2, with its own schema file and a migration. A ci-kit older than 1.4.0 rejects `version` as an unknown key, so its plan fails and every job runs: add `version` after upgrading. [docs/VERSIONING.md](docs/VERSIONING.md) has the full compatibility and migration policy.

### Trusted config

On a `pull_request` run, the checkout is the pull request's own merge commit. With the default `config-source: workspace`, the plan and the judge read `.github/ci-kit.json` from it, so a pull request can narrow a job's paths or add its own files to `noImpact`, and CI result then passes without that job. Set `config-source: base` on both `ci-kit/plan` and `ci-kit/result` to read the config from the pull request's base commit (`pull_request.base.sha`) instead:

- A pull request that changes the config is planned and judged by the base's copy. The plan logs a notice, and the change applies once it's merged.
- The base commit is read with git when the clone has it, and otherwise through the contents API, which needs `contents: read` (the default `token` input has it).
- If the base has no config yet (the pull request that adopts ci-kit), the plan runs every job and CI result requires every job in `needs` to succeed, release jobs included, since nothing trusted says which branches are full. Adopt ci-kit with a pull request into the default branch, where the release jobs run anyway, and let other branches pick the config up from there. That `needs` check covers the jobs the workflow lists, not that the list is complete, so CI result also compares it with two inventories: the `needs` of this same job in the base's copy of the running workflow (trusted, from the base commit), and the jobs the checkout's config names (self-declared). A job either one has and `needs` lacks fails. With no trusted inventory (the workflow or the job is new), CI result says so, and `bootstrap: require-inventory` fails it.
- Anything else that goes wrong (no base SHA in the event, an unreadable or invalid base config, an API error) fails the plan, so every job runs, and fails CI result.
- A `merge_group` run reads the config from the merge group's base commit (`merge_group.base_sha`) when that config sets `mergeQueue: { "plan": "impact" }`. Otherwise, and whenever that config can't be read or parsed, it reads the checkout as before and runs every job ([merge queues](#merge-queues)).
- Every other event (`push`, `workflow_dispatch`) reads the checkout, which is already the branch it runs for.

`ci-kit lint` fails (`config-source`) when the plan and result steps read from different sources. `workspace` stays the default in 1.x so upgrading changes nothing; the template uses `base`.

### Plan evidence

The plan step also writes `evidence`: canonical JSON of what it saw and decided (the run, the workflow, the event, the commit it checked out and compared, the pull request's base and head, the config's origin and `sha256` digest, a digest of the changed files, the mode and the jobs), and `evidence-digest`. Forward it as a plan job output (`evidence: ${{ steps.plan.outputs.evidence }}`) and set `plan-evidence` on `ci-kit/result`:

| `plan-evidence`     | The judge checks                                                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off` (the default) | The outputs fit the event, as in 1.3                                                                                                                                                                                              |
| `verify`            | Also that the evidence is present, canonical, and names this run, workflow, commit, pull request, ci-kit version and config, and agrees with the outputs                                                                          |
| `recompute`         | Also that its own plan, from its own checkout and config, selects nothing the plan skipped, over the same changed files. The result job then needs the full tree and enough history for the comparison (`fetch-depth: 2` or more) |

A plan that fails a check is unusable: every planned job must have succeeded, and with `exactPlan` CI result fails. `ci-kit lint` fails (`plan-evidence`) when the result step checks evidence the plan job doesn't forward. The template uses `recompute`; the default stays `off` in 1.x.

These are consistency checks. `verify` checks identity and agreement: it catches a plan made from another config, or from another run or commit. A plan step that was replaced or fed other inputs can still write evidence that is consistent with this run, and `verify` accepts it; `recompute` checks coverage and catches such a plan when it selects less than the judge's own. Neither proves a trusted planner ran: on a pull request the result step is part of the same workflow the pull request can edit. [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md) covers what has to enforce policy from outside it.

### Merge queues

With a merge queue, GitHub tests each queued pull request merged onto the target branch's tip, together with the pull requests queued ahead of it, in a `merge_group` run. By default ci-kit plans every job there. `mergeQueue: { "plan": "impact" }` plans it from its own changes instead, with the same rules as a ready pull request:

- The changes are everything between the merge group's base commit (`merge_group.base_sha`, the target branch's tip) and its head (`merge_group.head_sha`), so they include every pull request queued ahead. The plan reads the workspace and component graphs at the base too, as on a pull request.
- The config comes from that base commit, with `config-source: base` on the plan and result steps. A merge group can't opt itself in: a `mergeQueue` key only in the queued pull request's copy plans every job.
- A merge group into one of `fullBranches` runs every job, as a pull request into it does. With the default `"fullBranches": ["main"]`, a queue on `main` keeps planning everything.
- Every job runs when anything doesn't check out: a base or head SHA that isn't a full commit SHA, a target that isn't a plain branch, a run or checkout on another commit than the head, a base commit or config that can't be read, or a base the clone can't diff (`fetch-depth: 0` on the plan's checkout).
- `fullLabels` doesn't apply: a merge group carries no labels.
- Nothing from an earlier run counts. Every merge group is planned from its own diff, and CI result judges it as it judges a scoped pull request.

`ci-kit lint` checks the wiring (`merge-queue`): a workflow triggered by `merge_group` must give each merge group its own concurrency group (lint evaluates the group's expressions as they would run on `merge_group`, and fails one that is the same for every merge group or that it can't evaluate or read for certain), and a config with `mergeQueue` impact needs the trigger and `config-source: base`. The [merge queue guide](docs/guides/merge-queues.md) has a full workflow. The [protected verifier](#protected-verifier) runs only after `pull_request` runs and posts no check on a merge group, so require CI result in the ruleset that turns the merge queue on.

### Draft profiles

A draft runs nothing and fails CI result, so it can't merge by accident. `"draft": { "jobs": ["lint", "unit"] }` runs those planned jobs on a draft as well, so an author (or an AI agent that opens drafts) gets cheap feedback before review.

- The plan is `draft` and selects exactly the profile, whatever changed. CI result rejects a `draft` plan that selects any other job or skips a profile job, and then requires nothing more, since the draft fails anyway.
- CI result still fails every draft. Before its `FAIL draft` line it prints `Draft profile: 1 of 2 passed (lint: success, unit: failure).`
- Marking the pull request ready plans it as usual.
- Without the key, a draft plans, and CI result judges it, exactly as before: the same outputs, reason and lines.

The plan job must run on drafts, and each profile job may skip a draft only when the plan didn't succeed: guard it with `(github.event.pull_request.draft != true || needs.changes.result == 'success')` instead of `github.event.pull_request.draft != true`, with your `planJob` in place of `changes` (a missing `needs` entry reads as empty, so the wrong id skips the job on every draft). The guard must be a condition of its own in the `if:`, joined to the rest with `&&`. The [template](templates/.github/workflows/ci.yml) is wired so for every planned job, and `ci-kit lint` checks it (`draft-profile`).

Globs are anchored at the repository root: `*` stays within one path segment, `**` crosses segments, `?` matches one character, and a trailing `/` means everything below.

## What CI result requires

- **Plan job**: if it didn't succeed, or its outputs don't fit the event, or, with `plan-evidence` on, its evidence doesn't match the run or doesn't cover the judge's own plan, there is no usable plan and every planned job is required. A plan doesn't fit when it uses a skipping mode on a full branch, a skipping mode on a pull request with a `fullLabels` label, a skipping mode on any other event except a merge group that the judge's own base config and event let it scope ([merge queues](#merge-queues)), or `remerge`, which is disabled since 1.3.2.
- **Always-run jobs**: success, except on a `markdown` plan or a draft.
- **Planned jobs**: success when the plan says true. A job the plan didn't need may be skipped or succeed. With no usable plan, all of them are required. If `exactPlan` is enabled, an unusable plan fails the result even if every job succeeded, and a deselected planned job must report `skipped`. This option covers the plan and the `jobs` group.
- **Release jobs**: success on a ready pull request into a full branch; elsewhere skipped or success. On a manual run, `manual.jobs` must succeed and the other release jobs must be skipped.
- **Any other job in `needs`**: success.
- A `draft` or `conflict` plan always fails. On a draft with a [draft profile](#draft-profiles), the profile jobs are required when the plan is usable, and a line reports how they went.
- **No trusted config** (`config-source: base` and the base has none): every job in `needs` must succeed, every job the base's copy of this workflow made this job need must be in `needs`, every job the checkout's config names must be in `needs`, and a draft or a `draft`/`conflict` plan fails. With `bootstrap: require-inventory`, a run with no trusted inventory fails too.
- With `config-source: base`, a base config that can't be read or parsed fails the result.

It prints one line per job (`ok`, `FAIL`) and a summary table.

## Protected verifier

> **Not independently trusted yet.** Until the required check is pinned to the verifier's own GitHub App and the policy-change procedure is in place ([docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md)), anyone whose workflow can post a check of the same name can forge its verdict. ci-kit's own repository doesn't require it yet.

Under `pull_request`, GitHub runs the pull request's own copy of the workflow, so CI result is a step the pull request can edit. The protected verifier, [templates/.github/workflows/ci-kit-verify.yml](templates/.github/workflows/ci-kit-verify.yml), runs after each CI run on `workflow_run` (`types: [completed]`), from the default branch's copy of the file, and checks out nothing. The `verify` action reads everything through the API with a token from the verifier's App: the run and its jobs, the pull request and its changed files, the base branch's tip with its config, workflow and workspace manifests, and the head's workspace manifests (as data). It then:

- **checks the run's identity.** The run id, `pull_request` event, workflow path and ref, head commit, head repository and branch must all be the pull request's, and the event's copy of the run must match the API's (another attempt is a stale event). The head must contain the base branch's current tip, so the run tested what would merge now. A fork's pull request is found by its owner and branch;
- **takes the job inventory.** Every job of the base's workflow, and every leg of each matrix job that ran, must be in the run exactly once (a skipped matrix job is listed once, by name), and the run must have no job the workflow doesn't define;
- **recomputes the plan** from the base's policy, with both workspace graphs merged as the plan merges them, and judges the run's job results the way CI result does. It doesn't read the ecosystem adapters' component graphs yet, so when the base's config sets `components`, or turns `crossEcosystemEdges` on, it requires every job. While it does, a run whose plan skips a job (an `impact` or `markdown` plan) fails the check, even when every job that ran succeeded, and rerunning the same plan doesn't change that; a plan that runs every job still passes. To pass, have CI run every job: put the pull request's target branch in `fullBranches`, or add a `fullLabels` label to the pull request. Removing `components` and `crossEcosystemEdges` instead drops the component dependency edges, so then name in each job's `paths` what it depends on. Any other config key the verifier doesn't reconstruct, or doesn't know, also requires every job (docs/TRUST_MODEL.md, "What the verifier reconstructs");
- **posts the ci-kit verify check run** on the head: it creates it in progress, reads back which App posted it and every check of that name on the head, and only then completes it with the verdict. A check whose completion fails stays in progress, which doesn't pass.

It fails, and so blocks the merge, when:

- the run isn't a completed `pull_request` run of the planned workflow, its identity doesn't match the pull request's, the pull request's head has moved on (a stale run), the event names another attempt (a stale event), the run was re-run while it was verified, or the run can't be tied to exactly one open pull request;
- the head doesn't contain the base branch's tip: update the branch and run CI again;
- the base has no `.github/ci-kit.json` (a bootstrap: there is no trusted policy);
- the pull request changes a workflow, a local action, an `action.yml` or the config: that run executed the pull request's own policy. Only the audited approval passes it ([docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md#changing-the-policy)). The changed files are those of the head commit itself, from the comparison of the base's tip with the head (or, at 300 files or more, the difference of the two commits' git trees), so a push and a push back can't swap in another revision's list. It also fails when they can't all be listed (a truncated tree), since such a change couldn't be ruled out;
- the inventory doesn't match: a missing job or matrix leg, an extra or duplicated one, a matrix whose legs can't be counted from the workflow (`include`, `exclude`, an expression), a job that calls a reusable workflow, or a `name:` with an expression;
- a job the recomputed plan requires didn't succeed, or the result job or the run didn't;
- another App posted a check of the same name on the head, or the token isn't the App the `app-id` input names. The verifier then completes its own check as a failure;
- anything can't be read or decided, an API error included. The failure is posted as the check.

Without `app-id`, or with `github.token`, the check's title starts with `UNPINNED` and says it isn't independently trusted. A title without it doesn't show that the ruleset pins the check to the App: the verifier doesn't read the ruleset, so check the pin yourself ([docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md), step 4). It never plans `remerge` (it has no clone), so with remerge on, a re-merge's skipped jobs fail it: turn remerge off where it's required.

A label in a `fullLabels` setting ([#52](https://github.com/alipajand/ci-kit/issues/52)) requires the full job set. A verifier release that doesn't know the setting fails closed on it.

| Input                        | Default               | Meaning                                                                                                                                                  |
| ---------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `token`                      | `github.token`        | The verifier App's installation token: `checks: write`, `actions: read`, `contents: read`, `pull-requests: read`                                         |
| `app-id`                     | empty                 | The verifier App's id. Empty leaves the check UNPINNED                                                                                                   |
| `check-name`                 | `ci-kit verify`       | The check run's name                                                                                                                                     |
| `approve-policy`, `head-sha` | empty                 | A policy-change approval of that pull request at that head, from a `workflow_dispatch` on the default branch in the `ci-kit-policy-approval` environment |
| `config`                     | `.github/ci-kit.json` | Read from the base branch's tip                                                                                                                          |

docs/TRUST_MODEL.md, "Protected verifier", has what a passing check does and doesn't guarantee. It is not a substitute for independent human review.

## Settings check

CI result can only be as strong as the repository settings around it: if nothing requires a pull request, or "CI result" isn't a required check, or a pull request can edit the workflow that judges it without anyone's review, a passing verdict doesn't stop a merge. `ci-kit settings` reads those settings and reports them. It only reads (GET requests, nothing is changed), and a setting the token can't read is reported as unknown, never as compliant.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> settings --repository owner/name [--branch main] [--check "CI result"]
```

| Setting                        | Level       | Holds when                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pull-request`                 | required    | A ruleset or branch protection requires a pull request                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `required-check`               | required    | The result job's check (its `name:` in the workflow, or `--check`) is a required status check. A `name:` with an expression needs `--check`.                                                                                                                                                                                                                                                                                                                                     |
| `code-owner-review`            | required    | Pull requests need a code owner's approval (any rule that applies to the branch)                                                                                                                                                                                                                                                                                                                                                                                                 |
| `codeowners`                   | required    | CODEOWNERS gives an owner GitHub can assign (it exists and can write, per GitHub's CODEOWNERS errors) to the workflow, the config, every root agent instruction file (whether or not it exists yet: a pull request can add one; one the checkout names in another case, as it is named), itself, and each CODEOWNERS location GitHub reads before it (a pull request that adds one there would replace it). A 404 counts as no file only once the branch's contents are readable |
| `checkout`                     | required    | The checkout's workflow and config are the branch's: the report reads the workflow, the config and the check name from the checkout (`--root`), so run it on a checkout of `--branch`                                                                                                                                                                                                                                                                                            |
| `no-force-push`, `no-deletion` | required    | Force pushes and deleting the branch are blocked                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `up-to-date`, `signed-commits` | recommended | The branch must be up to date before merging; commits must be signed                                                                                                                                                                                                                                                                                                                                                                                                             |
| `bypass`, `maintainers`        | note        | Who can bypass the rulesets, and whether one person maintains the repository alone                                                                                                                                                                                                                                                                                                                                                                                               |

Rulesets and classic branch protection both count. A setting fails only when both were read and neither holds it; when either couldn't be read, it's unknown. The command exits 0 only when every required setting was read and holds, 1 otherwise, and 2 on bad input (an expression in the result job's `name:` without `--check`, too). Error messages are escaped as workflow commands expect, so text from the config stays on one line. Classic branch protection can only be read with admin access (`administration: read` for a fine-grained token, which a workflow's `GITHUB_TOKEN` can't get), and the collaborator list needs push access. With less, those answers are unknown and the report says so; settings held by rulesets, which any token that can read the repository sees, still pass. Organization-required workflows aren't read.

The report doesn't change what CI result checks, and a compliant report isn't a guarantee: it says the settings that docs/TRUST_MODEL.md relies on are in place today. A solo maintainer who requires code-owner review blocks their own pull requests; docs/TRUST_MODEL.md, "Solo maintainers", has the options.

## Policy check

`ci-kit policy check` (Unreleased, planned for 1.7.0) builds on the [settings check](#settings-check) to report the governance CI result relies on, as one `ci-kit.policy/v1` document. It reads the branch rules (rulesets and classic branch protection), CODEOWNERS, every workflow and the config through GET requests, all at the branch's current commit. It reads nothing from the checkout, so a pull request's own copy of a workflow or of the policy can't change the report. It never changes a setting: fixing a finding stays with the maintainers.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> policy check --repository owner/name [--branch main] [--config .github/ci-kit.json] [--check "CI result"] [--policy .github/ci-kit-policy.json] [--policy-repository org/policies --policy-ref <sha>] [--json]
```

| Check | Passes when |
| --- | --- |
| `config` | The branch has a ci-kit config that loads |
| `pull-request` | A ruleset or branch protection requires a pull request |
| `required-check` | The result job's check (its `name:`, the policy's `requiredCheck`, or `--check`) is a required status check |
| `no-planned-required` | No other job of the planned workflow (the plan and result jobs aside) is required on its own. CI result judges those jobs, and a job the plan skips reports a skipped check, which satisfies a rule that requires it. A job's checks are matched with a matrix suffix (`name (…)`) and, for a job that calls a reusable workflow, as `name / …`. A required check matched only through an expression in a job's `name:` is unknown |
| `code-owner-review` | Pull requests need a code owner's approval |
| `codeowners` | CODEOWNERS gives an owner GitHub can assign to every workflow and to a new one (`.github/workflows/<new>.yml`), the config, the policy file, the agent instruction files (each one already in the commit, each root file, the same names in a subdirectory, and a new file in each instruction directory, as `src/plan.mjs` lists them), the reviewer config (`agent-pr-reviewer-lite.config.json`), each path the policy adds, and CODEOWNERS itself |
| `config-source` | The plan step and the CI result step both read the config from the base (`config-source: base`) |
| `pinned-actions` | Every action in every workflow is pinned to a full commit SHA (an image to a digest), as lint's `pinned-uses` checks, and no ci-kit action is on the all-zero placeholder. An inline `# ci-kit-ignore: pinned-uses <reason>` counts; the config's `lint.ignore` doesn't |
| `fork-secrets` | No workflow a fork's pull request can start with the base's secrets (`pull_request_target`, `workflow_run`, `issue_comment`) reads a secret, other than one the policy allows it by name. `secrets: inherit` and the whole `secrets` context are never allowed; `secrets.GITHUB_TOKEN` is the run's own token and isn't counted |

A check whose input the token can't read is `unknown`, never `pass`, and an unknown required check fails the report as a failing one does. The default read-only `GITHUB_TOKEN` (`contents: read`) is enough for a repository whose rules are rulesets: it reads the rules, the files, and the summary of classic branch protection that the branch itself returns, which says whether classic protection is on and which checks it requires. Classic protection's review settings are shown only to a token that can read the repository's administration (a fine-grained token with `administration: read`), so on a branch protected only classically `pull-request` and `code-owner-review` are unknown with the default token. A public repository can be checked with no token at all. With less access the checks that need it are unknown.

The optional policy file (`.github/ci-kit-policy.json`, [`schema/ci-kit.policy-file.v1.json`](schema/ci-kit.policy-file.v1.json)) is read from a trusted ref: the branch's commit, or with `--policy-repository` and `--policy-ref` a pinned commit (a full SHA) of another repository, such as an organization's policy repository. A policy file on the branch is only as trusted as the branch: on a branch contributors can push to without review, read the policy from a pinned commit of a repository they can't change. It can name the required check, add paths CODEOWNERS must cover, allow named secrets in a workflow a fork can start, and report `no-planned-required`, `pinned-actions` or `fork-secrets` as `recommended`, whose failures don't fail the report. The other checks are what CI result's verdict relies on, so they stay required: a policy file can't turn one off. The protected verifier's template reads its App key on `workflow_run`, so a repository that runs it allows that secret by name:

<!-- doctest: skip fragment: a policy file, checked by test/policy.test.mjs against its schema -->
```json
{
  "version": 1,
  "forkSecrets": { ".github/workflows/ci-kit-verify.yml": ["CI_KIT_VERIFY_PRIVATE_KEY"] }
}
```

Exit codes follow the [onboarding commands](#onboarding-commands): `0` every required check was read and passes, `1` one failed or couldn't be read, `2` a usage error, `3` a policy file that isn't valid (or one named that isn't there), `4` a policy file that couldn't be read. Not in this version: an action that runs it, organization-wide reports, and remediation.

## Repository discovery

`ci-kit discover` reports what a repository is made of, from its files alone: its ecosystems, components, workspaces, lockfiles, the test and build commands its manifests declare, its workflows and its `.github/ci-kit.json`. The text output is a summary (ecosystems, components, workspaces, workflows, the config, the suggestion and what's unknown); lockfiles and the declared test and build commands are only in the `--json` output. It's read-only and static. It runs no package manager or repository code, makes no network request and writes nothing, and it doesn't change what the plan or CI result do.

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> discover [--root .] [--json]
```

| Ecosystem                       | Files                                                                                          | Workspaces from                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `node` (npm, pnpm, Yarn, Bun)   | `package.json`, `pnpm-workspace.yaml`, the lockfiles by name                                   | `workspaces` (a list or `{ "packages": [...] }`), `pnpm-workspace.yaml` `packages` |
| `go`                            | `go.mod`, `go.work`, `go.sum`                                                                  | `go.work` `use`                                                                    |
| `rust`                          | `Cargo.toml`, `Cargo.lock`                                                                     | `[workspace] members` and `exclude`                                                |
| `python`                        | `pyproject.toml` (`[project]`, `[tool.poetry]`), `setup.py`/`setup.cfg`, the lockfiles by name | `[tool.uv.workspace] members` and `exclude`                                        |
| `jvm` (Java, Kotlin)            | `settings.gradle(.kts)`, `build.gradle(.kts)`, `pom.xml`                                       | Gradle `include` with string literals, Maven `<modules>`                           |
| `dotnet` (C#, F#, Visual Basic) | `*.sln`, `*.slnx`, project files (any `*.<x>proj`) by name, `packages.lock.json`               | the projects a solution lists                                                      |
| `ruby` (Bundler, RubyGems)      | `*.gemspec` (its `name`), `Gemfile`, `gems.rb`, `Gemfile.lock`, `gems.locked` by name          | none: each gemspec is a gem, a bundle without one an application                   |
| `docker`                        | `Dockerfile`, `Dockerfile.<x>`, `<x>.Dockerfile`, the Compose files by name                    | none: each Dockerfile's directory is a component                                   |
| `terraform` (and OpenTofu)      | `.tf`, `.tofu` (and `.json`), `.terraform.lock.hcl`                                            | none: each module directory is a component                                         |

`--json` prints a `ci-kit.discovery/v1` document. Its lists are sorted, except the ones that repeat a declaration: a workspace's `patterns` and the config's `workspaces` keep the order they're written in, since that order can matter (a later negation undoes an earlier pattern). The same tree gives the same output. Lockfiles, `setup.py`, `setup.cfg`, .NET project files, `Gemfile` and `gems.rb` are noted by name and never parsed; a gemspec is tokenized for its `name` only, never run. Each finding says how it's known: `declared` (a manifest says so) or `inferred` (a file's presence suggests it, such as a lockfile); a workspace's `toolConfidence` is `unknown` when neither `packageManager` nor a lockfile names the tool. What discovery can't be sure of goes in `unknown` with the file and the reason, and is never guessed: an invalid or oversized manifest, a workspace pattern it can't read the way the tool does, two lockfiles for different managers, a Gradle `include` that isn't a string literal, a Gradle project a `projectDir` override may move (its default directory isn't reported as a member), a TOML string escape TOML 1.0 doesn't have, a `go.work` `use` line it can't read, Maven modules inside a profile, a solution line it can't read or a project a solution lists that isn't there, two project files or two gemspecs in one directory, a gem name that isn't a string literal or sits in a gemspec that calls `eval` or the like, both a `Gemfile` and a `gems.rb`.

`suggestion.workspaces` is a value for the config's `workspaces` key, from the root's JavaScript workspaces: their `<dir>` and `<dir>/*` patterns as they are, or the member directories they match today when a pattern is one ci-kit doesn't read (`**`, a negation). It's `null` when discovery can't tell: workspace roots below the repository root, two declarations that disagree or either of which has a pattern it can't read, an unreadable manifest, `package.json` files below the root with no workspaces declared, or a scan that left something out (a limit, a directory it couldn't list, a symbolic link it didn't follow) where a declaration could be. With a valid config, `config.workspacesMatchSuggestion` says whether the two agree.

Discovery is a report. What the plan selects by comes from the config: `workspaces` for package workspaces, and `components` for the ecosystem adapters ([docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md)).

The scan is bounded: directories more than 12 levels down aren't entered, it stops after 50,000 entries, a file over 512 KiB isn't parsed and it reads at most 16 MiB in all. A directory is read an entry at a time, only as far as the entries left allow; one with more isn't listed at all and the scan stops there, so the result doesn't depend on the order the file system returns entries in. A root it can't list is an error (exit 2), not an empty report. It never follows a symbolic link, so it can't read outside the root: just before it lists a directory it checks again that no part of the path has become a link, and it opens a file first (never following a link, never blocking on a FIFO) and then checks that the opened file is a regular file, that no directory above it has become a link and that the path still names the file it opened. A process writing to the tree at the same moment still has the short window between the directory check and the read (Node can't walk directories by descriptor), so run it on a checkout nobody else is changing. Neither output prints a `##[` marker from a manifest: text shows it as `#?[`, JSON writes `\u0023#[`, which parses to the same value. It skips `node_modules`, `.git`, `vendor`, `target`, virtual environments and build caches (`scan.skip` lists them). A limit that cuts the scan short is reported in `unknown`.

## Workflow generation

`ci-kit generate` writes the planned workflow, at the config's `workflow` path (`.github/workflows/ci.yml` by default), from the config and the repository's manifests, wired the way the template is, so it passes `ci-kit lint` as written: the plan job's outputs, the fail-open guard on each planned job, the always-run guard, the release-job conditions and the result job that needs every job. It checks its own output with `ci-kit lint` before printing it. Each planned job runs the test command the ecosystem adapters ([docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md)) find for each component it selects. Without a `.github/ci-kit.json`, it derives one from [discovery](#repository-discovery) (the adapters of the ecosystems it finds, each with an `include` for a component discovery finds that the adapter's own scan doesn't, such as a Go module no `go.work` names, a `test-<dir>` job per component and a `workflow-rules` always-run job) and writes it too; review its jobs before you commit it. With `--config <path>`, the workflow passes that path to the plan, result and lint actions.

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> generate [--root .] [--config .github/ci-kit.json] [--write] [--dry-run] [--json]
```

- It previews by default: it prints each file it would create, or the diff against one that's there. `--write` creates the files that are absent and never overwrites one: when a file exists with other content, it writes nothing and exits 1. An I/O error part way can leave the derived config written without the workflow; the output says which files were written (exit 4), and a second run writes the rest. `--write --dry-run` says what `--write` would do and runs its checks: a file that exists with other content exits 1 in both. It can't foresee a failure while writing (a directory that isn't writable, say), where `--write` exits 4 and the config it wrote first stays written. Before writing, `--write` reads the config again: one edited since generate read it exits 4 with nothing written (an edit in the moment between that check and the writes isn't seen). It follows the [onboarding commands'](#onboarding-commands) conventions otherwise: `--json` prints a `ci-kit.generate/v1` document ([schema](schema/ci-kit.generate.v1.json)), and the exit codes are theirs.
- Every action comes from a reviewed pin table checked into ci-kit (`src/action-pins.json`), each pin the template also uses equal to the template's; nothing is resolved over the network. The ci-kit actions carry the template's all-zero placeholder: pin them to a release commit SHA.
- generate never writes a step that passes without doing its work. A component without a test command, a job that selects only paths, an always-run or release job other than `workflow-rules`, and a package manager without a reviewed install step (Yarn, Bun) each get a step named `… (not generated)` that fails with a message saying what to put there. A command, name or directory that isn't one line of plain text is never written into the workflow; its step fails instead.
- A tool the runner image lacks gets a setup step before the tests: uv (`astral-sh/setup-uv`, no cache), Poetry (`pipx install` at a fixed version), Terraform (`hashicorp/setup-terraform`) and OpenTofu (`opentofu/setup-opentofu`). A Poetry project is installed (`poetry -C <dir> install`) and a bundle (`bundle install`, with the command's `BUNDLE_GEMFILE`, outside the system gems) before its tests. A Node.js package run in its own directory, outside the root's workspaces, is installed there (`npm ci --prefix <dir>`). The interpreters and other toolchains are the runner image's; add a setup step pinned by SHA to choose their version.
- The output is deterministic (jobs sorted, components by directory, no timestamp), so a second run is a no-op.
- A draft profile (`draft: { "jobs": [...] }`) is wired as the template wires it: the plan job runs on a draft, and each profile job runs there only when the plan succeeded and selected it; every other job skips a draft. Without a profile, every job, the plan job included, skips a draft, and CI result fails it.
- Not generated yet, and refused with exit 3: a config with `manual` or `remerge`. Also refused: a planned job named `evidence` or `mode` in any case, which are the plan job's own outputs, and two jobs whose ids differ only in case anywhere in the workflow: the plan and result jobs, always-run, planned and release jobs (the runner reads job ids, outputs and `needs` ignoring case). generate reads only the repository's own config: one that is a symbolic link, sits below one, or isn't a regular file exits 4. It opens the file it checked without following a link, checks the path again and reads only when the open file is the one it checked, so a path swapped in between exits 4 too; an ancestor replaced and put back in that moment isn't detected. With no `fullBranches`, the workflow has no `push` trigger, and release jobs are refused (exit 3): their guard would always skip them, while on the pull request that adopts ci-kit CI result requires every job to succeed, so it could never pass. Name the branches they run for, or adopt without `release.jobs`. With them named, open the adopting pull request into one of those branches: into any other, the release jobs skip and CI result, which requires every job there, fails. A release job's condition compares `github.base_ref` with `==`, which GitHub evaluates ignoring case, and Actions has no case-sensitive comparison; CI result matches `fullBranches` exactly. So a pull request into a branch that differs from a full branch only in case (`Main`) runs the release job though CI result doesn't require it: CI result passes it if it succeeds and fails if it fails. It never skips a release job that CI result requires.

## Agent checks

The template's `agents` job, an always-run job, uses three tools that work the same way (deterministic, no LLM):

- [agent-readiness-action](https://github.com/alipajand/agent-readiness-action) scores how ready the repository is for AI coding agents. With `context-audit`, it also audits the agent instruction files with its bundled [agent-context-doctor](https://github.com/alipajand/agent-context-doctor). Set `min-score` to the current score, and keep `max-score-drop: 0` on pull requests so no change lowers it. `context-fail-on: medium` fails on unsafe or contradictory instructions.
- [agent-pr-reviewer-lite](https://github.com/alipajand/agent-pr-reviewer-lite) annotates the files in a pull request that a human should review before merge. It's advisory in the template, and its config (`agent-pr-reviewer-lite.config.json`) is read from the base, so a pull request can't change its own review. To make it a gate, drop the `exit 0`.
- [agent-readiness-kit](https://github.com/alipajand/agent-readiness-kit) is the CLI behind the score. Run it locally (`ark audit`, `ark fix`) to see what's missing.

The reviewer installs from GitHub at a pinned commit. npm 12 refuses git dependencies unless `--allow-git=all` is passed, so the template passes it.

## CLI

| Command | Since | What it does |
| --- | --- | --- |
| `lint` | 1.0.0 | The workflow rules ([RULES.md](RULES.md)) and the config against the planned workflow, like the `lint` action |
| `plan`, `result`, `merge-conflict` | 1.0.0 | The actions' logic, reading the Actions environment |
| `settings` | 1.4.0 | A read-only check of the branch rules, rulesets and CODEOWNERS ([Settings check](#settings-check)) |
| `discover` | 1.4.0 | Static repository discovery ([Repository discovery](#repository-discovery)) |
| `verify` | 1.4.0 | The [protected verifier](#protected-verifier), as the `verify` action runs it |
| `release check`, `release verify`, `release verify-upgrade` | 1.4.0 | Release readiness and published-release verification, below |
| `generate` | Unreleased | The planned workflow from the config and the manifests ([Workflow generation](#workflow-generation)) |
| `init`, `validate`, `doctor`, `explain` | Unreleased | Local onboarding: the starter files, the config check, a health check and a plan explained ([Onboarding commands](#onboarding-commands)) |
| `migrate`, `upgrade` | Unreleased | Config version migrations, and moving the ci-kit pins to a verified release ([Onboarding commands](#onboarding-commands)) |
| `policy check` | Unreleased (1.7.0) | A read-only report of the branch rules, CODEOWNERS, workflows and config CI result relies on ([Policy check](#policy-check)) |

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint [--root .] [--config .github/ci-kit.json]
```

npm 12 refuses git-hosted packages unless `--allow-git=all` is passed, which is why the flag is there.

`lint` reads workflows only where it is certain of what GitHub reads ([RULES.md](RULES.md) 34). A part a rule depends on that is written with an anchor, alias, tag, merge key, complex key, directive, an escape YAML 1.2 doesn't define or a flow form it doesn't model is a finding of that rule, never a pass; rewrite it as plain block YAML, or silence the line with `# ci-kit-ignore: <rule> <reason>`.

### Onboarding commands

`init`, `generate`, `validate`, `doctor`, `explain`, `migrate` and `upgrade` run outside Actions and share one set of conventions ([`src/cli.mjs`](src/cli.mjs)):

- Arguments are strict: an unknown or valueless option is a usage error, printed to stderr, and so is an option given twice, except one the synopsis marks `...` (`explain`'s `--label`), which repeats.
- `--json` prints one document and nothing else. Its `version` is the command's contract id, `ci-kit.<command>/v1`, and `schema/ci-kit.<command>.v1.json` describes it ([docs/COMPATIBILITY.md](docs/COMPATIBILITY.md#cli-contracts) lists them). Additive changes keep `v1`; read it ignoring properties you don't know.
- Exit codes: `0` ok, `1` findings or a failed check, `2` usage error, `3` configuration error, `4` environment or I/O error (a file that can't be read, a commit git can't resolve, a check that couldn't run). The commands that came before keep their own codes: for the `release` commands, `3` still means `not verified`.
- A command that writes takes `--dry-run`, which runs the same checks and writes nothing: it exits as the real run would, unless a write itself fails (a directory that isn't writable), which only the real run can find. Writes are idempotent and replace a file that exists with other content only with an explicit flag, after printing its diff. A write takes only a plain path below the root (no `..`, no absolute path), and is refused when a part of that path below the root is a symbolic link at the time ci-kit checks it.
- The commands that write (`init`, `migrate`, `upgrade` and `generate --write`) need a trusted checkout: one that only you, or processes running as you, can change while the command runs. They check the path, then write by name, so a process that replaces a directory in the checkout between the check and the write can redirect the write outside the root, with your permissions. They don't protect against that, against the root or a directory above it being a link, or against a Windows junction or other reparse point that Node.js doesn't report as a symbolic link (not yet evaluated). Don't run them over a checkout another user can write, or with more privileges than the checkout's owner (as root, for example). The same check-then-read limit applies to the readers behind `discover`, `components` and `generate`. Hardening is tracked in [#82](https://github.com/alipajand/ci-kit/issues/82).

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
ci-kit init [--root <dir>] [--force] [--dry-run] [--json]
ci-kit generate [--root <dir>] [--config <path>] [--write] [--dry-run] [--json]
ci-kit validate [--root <dir>] [--config <path>] [--json]
ci-kit doctor [--root <dir>] [--config <path>] [--json]
ci-kit explain --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]
ci-kit migrate [--root <dir>] [--config <path>] [--to <version>] [--dry-run] [--json]
ci-kit upgrade --to <vX.Y.Z> [--repository <owner/name>] [--branch <name>] [--signers <file>] [--root <dir>] [--dry-run] [--json]
```

- `init` writes the starter `.github/ci-kit.json` and `.github/workflows/ci.yml` from [`templates/`](templates/) where they're absent. The config's `workspaces` is [discovery's](#repository-discovery) suggestion when the root declares JavaScript workspaces, otherwise the template's. A file that's already there is reported as `unchanged` or `kept` (with its diff), and `--force` replaces a `kept` one. Run it twice and the second run writes nothing. Its ci-kit pins are the all-zero placeholder, which `ci-kit doctor` fails until you pin a release.
- `validate` loads the config with the validator the plan uses and checks it against [`ci-kit.config.v1.json`](schema/ci-kit.config.v1.json): exit 0 when it loads, 3 when it doesn't (or there is none), 4 when it can't be read. Each problem has a JSON pointer into the config and says which check found it (`schema` or `validator`). On a legacy config (no `version` key) a place only the schema rejects is a warning: the plan accepts it, and `"version": 1` would make it an error ([docs/VERSIONING.md](docs/VERSIONING.md#the-configs-version)).
- `doctor` checks the setup without the network: the Node.js version, a git repository, the config, its workflow, `ci-kit lint`, and the ci-kit pins (one full commit SHA, not the placeholder) fail it (exit 1); three governance hints only warn (`config-source: base`, a CODEOWNERS owner for the config and the workflow, a [protected verifier](#protected-verifier)). [Settings check](#settings-check) reads what GitHub holds.
- `explain` plans the change from `--base` to `--head` (default `HEAD`) as a ready pull request, with the same planner, both commits' workspace and component graphs and the working tree's config, then traces each affected workspace to a changed file, a dependency (with its kind when the config declares the edge or `crossEcosystemEdges` derives it) or an uncertain edge, and each planned job to what selects it. `--branch` names the base branch (default: one outside `fullBranches`) and `--label` adds a pull request label. It reads git and writes nothing. CI can still differ where the run reads the config from the base, or the pull request is a draft or conflicts.
- `migrate` rewrites the config as a newer config version, one step per version ([docs/VERSIONING.md](docs/VERSIONING.md#migrations)). Version 1 is the only one today, so it checks the config and writes nothing. A config that doesn't load, or is newer than this ci-kit reads, exits 3, and a migrated config that wouldn't load isn't written.
- `upgrade` moves the workflows' ci-kit pins to the commit of release `--to`, and only after verifying that release. From each old pin that is a release commit it runs the [`release verify-upgrade`](#cli) checks, with the signers that release's `.github/release-signers` names: the new commit is the tag's, a newer release descending from the old pin, and every `release verify` check passes, the provenance attestation included. A pin no release vouches for (the templates' all-zero placeholder) needs `--signers <file>`, and the release is checked with `release verify`. A failed check exits 1 and one that couldn't run (no `gh`, no network) exits 4; either way nothing is written, and there is no option to skip the verification. It rewrites only the SHA and its `# vX.Y.Z` comment, leaves pins of another repository alone (pass `--repository` when the workflows pin more than one), and `--dry-run` verifies and shows the diff without writing. A workflow saved after `upgrade` read it (while the release was being verified, say) stops the upgrade before any file is written: every target is read again before the first write, and each once more right before it is replaced. A write that fails part way exits 4 and the report lists the files already written (`partially applied: …`). What's left is the moment between that last check and the rename, where a concurrent write would be lost: a plain file system has no compare-and-swap. It reads GitHub with `GITHUB_TOKEN` when set, as `release verify` does.

`settings` is described in [Settings check](#settings-check), `policy check` in [Policy check](#policy-check), `discover` in [Repository discovery](#repository-discovery), and `generate` in [Workflow generation](#workflow-generation). `verify [--run-id <id>] [--check-name <name>] [--app-id <id>] [--approve-policy <pr> --head-sha <sha>] [--no-check]` is the [protected verifier](#protected-verifier): it reads the run from `--run-id` or the `workflow_run` event, and `--no-check` prints the verdict without posting it. `plan`, `result` (reads `NEEDS`, and `PINNED_SHA` or `--sha`) and `merge-conflict [--fail]` read the same environment GitHub Actions sets: `GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`, `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY`, `GITHUB_REPOSITORY`, `GITHUB_TOKEN`.

`release` is for maintainers and for anyone checking a release. It separates two states, and none of its commands can tag, move a ref, publish a package or upload an asset (a test runs all three with logging wrappers around git, npm and gh and a recording `fetch`, and checks that only reads happened and no ref changed):

- `release check`: **local readiness**, before the owner tags (see [CONTRIBUTING.md](CONTRIBUTING.md#releasing)). Local git and npm only, no network.
- `release verify` and `release verify-upgrade`: **remote availability**, after the release workflow published. Read-only: GET requests to the GitHub API (through `src/github.mjs`) and `gh attestation verify`.

Each prints a table of `pass`, `FAIL`, `not verified` and `note` rows and exits 0 when every check passes, 1 when one fails, 3 when none failed but some couldn't be verified, and 2 on a usage error. A check that can't run (no network, no `gh`, a rate limit, a field GitHub doesn't return) is `not verified`, never `pass`. In Actions each `FAIL` is an `::error` and each `not verified` a `::warning`.

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
node bin/ci-kit.mjs release check [--tag vX.Y.Z] [--branch main] [--only <check,...>] [--signers <file>]
                                  [--sbom <file>] [--tarball <file>] [--no-runtime-deps]
npm run release:check               # the same, with --no-runtime-deps: ci-kit has no runtime dependencies
```

| Check | Passes when |
| --- | --- |
| `version` | the tag (default `v` plus the package.json version) is `vX.Y.Z` or `vX.Y.Z-<prerelease>`, without `+` build metadata, and names the package.json version |
| `changelog` | CHANGELOG.md has a `## X.Y.Z ` heading |
| `changelog-date` | that heading reads `## X.Y.Z (YYYY-MM-DD)` with a real date |
| `unreleased` | nothing is left under `## Unreleased` |
| `doc-refs` | every `<owner>/<name>/<action>@<ref>` in the tracked Markdown and `templates/` has a `# vX.Y.Z` comment naming the version, and pins `<sha>` or the commit that tag points to locally. Placeholders pass: `<sha>` with no comment (a path in prose, not a pin), the Marketplace template's `CI_KIT_SHA`, and the all-zero SHA, with `# vX.Y.Z` under `templates/` and with the version elsewhere (guide samples that `ci-kit lint` runs). A real SHA always needs the version and the tag's commit |
| `clean-tree` | `git status` shows no changed or untracked file |
| `branch` | HEAD is contained in the local branch `--branch` (default `main`; `origin/main`, `refs/heads/…` and `refs/remotes/…` work too, a tag never does), judged with local git only |
| `tag-absent` | the tag doesn't exist locally yet |
| `signing-key` | git's `user.signingkey` (OpenPGP key ID or fingerprint, or SSH key) is one of the expected signers in `.github/release-signers` (or `--signers`) |
| `pack-reproducible` | two `npm pack` runs give the same SHA-256 (the code `scripts/pack-check.mjs` uses) |
| `pack-files` | every file in the packed tarball is covered by package.json `files` (`*`, `**`, `?` and `[...]` as npm reads them), or is one npm always ships (package.json, README, LICENSE, COPYING, `main`, `bin`); no `!` entry is shipped, and every entry ships something. A tarball that can't be read as tar reads it (a truncated member, a global pax header, a file outside `package/`) fails |
| `sbom` | the CycloneDX SBOM (`npm sbom`, without the dev dependencies; or `--sbom`) names the package.json and the tarball's package, and lists exactly the lockfile's runtime packages, covering every declared and bundled dependency; with `--no-runtime-deps`, none at all |

git runs only `status`, `rev-parse`, `show-ref`, `merge-base`, `ls-files`, `cat-file` and `config --get`, behind an allow-list, and npm packs with `--ignore-scripts --offline` into a temporary directory. When everything passes it prints the tagging commands for you to run. The release workflow runs `--only version,changelog,branch` on the pushed tag and `--only sbom --sbom <file> --tarball <file> --no-runtime-deps` on the SBOM it attaches, so both are checked by the same code.

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
node bin/ci-kit.mjs release verify [--tag vX.Y.Z] [--repository owner/name] [--branch main] [--signers <file>]
```

| Check | Passes when |
| --- | --- |
| `tag-signed` | the tag is annotated, GitHub verifies its signature, and the signer (the hashed issuer fingerprint) is in `.github/release-signers` or `--signers`; without a signers list it is `not verified` |
| `tag-commit` | the tagged commit is on `--branch` (GitHub's compare says identical or ahead) |
| `release-immutable` | the release names the tag, isn't a draft, and is immutable |
| `release-workflow` | a successful push run of `.github/workflows/release.yml` for the tag and its commit exists |
| `assets` | `SHA256SUMS` lists exactly one tarball, every listed asset downloads and hashes to its line (and to GitHub's own digest), and nothing else is attached but the tarball's two Sigstore bundles (`<tarball>.sigstore.json` and `<tarball>.sbom.sigstore.json`), which also match GitHub's digest. A confirmed mismatch fails even when another download got no answer |
| `sbom` | the published SBOM matches the downloaded tarball and the tag's package-lock.json; `not verified` for a release without one (before 1.4.0) |
| `attestation` | `gh attestation verify` accepts the tarball's SLSA provenance, signed by `release.yml` at `refs/tags/<tag>` and the tagged commit, on a GitHub-hosted runner. It verifies the attached bundle when the release has one, else GitHub's copy (the row says which); `not verified` without `gh` or GitHub |
| `sbom-attestation` | the same for the CycloneDX SBOM attestation, whose verified predicate must also be the attached SBOM |

The repository defaults to `GITHUB_REPOSITORY`, then package.json `repository`; `GITHUB_TOKEN` is optional for a public repository. `gh` must be installed and signed in (or have `GH_TOKEN`) for the attestation checks.

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
node bin/ci-kit.mjs release verify-upgrade --from <old sha> --to <new sha> [--repository owner/name] [--signers <file>]
```

Upgrade provenance, for a pin bump such as a Dependabot pull request: the new SHA must be the commit of a release tag (`to-release`), descend from the old one with a newer version (`ancestry`; a downgrade or a side branch fails), and pass every `release verify` check for that tag. The expected signers come from `--signers`, else from `.github/release-signers` at the old pin, so the release you already trust names who may sign the next one; an old pin without that file leaves `tag-signed` not verified.

`ci-kit upgrade` ([Onboarding commands](#onboarding-commands)) runs these checks and moves the pins only when they all pass.

`plan` and `result` take `--config-source workspace|base` (the `config-source` input), and `result` takes `--plan-evidence off|verify|recompute` (the `plan-evidence` input). Plan evidence binds to `GITHUB_RUN_ID`, `GITHUB_SHA`, `GITHUB_WORKFLOW_REF` and `GITHUB_WORKFLOW_SHA`, so set them when you replay a run locally.

## Developing

<!-- doctest: dev -->
```bash
npm ci --ignore-scripts
npm run test:coverage
npm run format:check
```

`npm run pack:check` checks that the tarball is reproducible (two packs, the same bytes); CI runs it with the tests. `npm run release:check` runs it too, with the other local-readiness checks ([CLI](#cli)).

The tests include property-based tests ([fast-check](https://fast-check.dev)) for the glob matcher, the plan, the result judge and the API client. A failing property prints its seed; `FC_SEED=<seed> npm test` replays it. CI fails below 80% line, branch or function coverage, and when [Prettier](https://prettier.io) would reformat a file. fast-check and Prettier are the only dev dependencies.

<!-- doctest: dev -->
```bash
node bin/ci-kit.mjs lint
```

ci-kit's own CI runs its own actions at the commit under test (`uses: $/plan`), then actionlint, zizmor and the agent checks. The tests run on Linux with Node 22 and 24, and the CLI and the tests on macOS and Windows with Node 24 ([CONTRIBUTING.md](CONTRIBUTING.md#setup)). CodeQL and OpenSSF Scorecard run separately. See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute, [SECURITY.md](SECURITY.md) to report a vulnerability, and [CHANGELOG.md](CHANGELOG.md) for releases.

Every code block in the Markdown files carries a `<!-- doctest: … -->` annotation, and `test/docs.test.mjs` runs or checks it (`test/doctest.mjs` lists the kinds). `test/links.test.mjs` checks every relative link and anchor without the network. After changing `engines`, an `action.yml`, a workflow's Node version or the planner, run `node test/compatibility.mjs --write`: `test/compatibility-matrix.test.mjs` fails while docs/COMPATIBILITY.md is stale.

More about the project: [GOVERNANCE.md](GOVERNANCE.md) (who decides, and continuity), [ROADMAP.md](ROADMAP.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the security [assurance case](docs/ASSURANCE_CASE.md).
