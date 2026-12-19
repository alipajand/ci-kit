# ci-kit

[![CI](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alipajand/ci-kit/actions/workflows/ci.yml)
[![CodeQL](https://github.com/alipajand/ci-kit/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/alipajand/ci-kit/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/alipajand/ci-kit/badge)](https://scorecard.dev/viewer/?uri=github.com/alipajand/ci-kit)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16962/badge)](https://www.bestpractices.dev/projects/16962)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Change-aware CI for GitHub Actions. ci-kit decides which jobs a pull request needs, and checks at the end that every job ran as planned. This makes one required check, **CI result**, safe to lean on: a job skipped by mistake can't pass as "not needed".

It ships as six JavaScript actions and a CLI (Node 22+, no runtime dependencies), configured by one file, `.github/ci-kit.json`. A playbook, [RULES.md](RULES.md), covers the workflow rules the linter checks and the ones it can't.

| Action | What it does |
| --- | --- |
| `ci-kit/plan` | Reads the change, prints a plan: a `mode`, a `reason`, and `jobs` (planned job id → true/false). |
| `ci-kit/result` | Judges `toJSON(needs)` against the plan and fails unless every job ran as required. This is the one required check. |
| `ci-kit/merge-conflict` | Asks GitHub whether the pull request conflicts with its base, polling while `mergeable` is still being computed. |
| `ci-kit/lint` | Checks the repository's workflows against the rules in RULES.md, and checks the config against the planned workflow. |
| `ci-kit/policy` | Reports whether the branch rules, CODEOWNERS, the workflows and the config hold what CI result relies on ([Policy check](docs/CLI.md#policy-check)). Read-only; a check it can't read is unknown and fails the step. From 1.7.0. |
| `ci-kit/verify` | The protected verifier. Runs after CI from the default branch, judges the run against the base's policy through the API, and posts the `ci-kit verify` check run. Not independently trusted until set up as [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md) describes. |

## How it works

<!-- doctest: skip diagram: how the actions fit together in a workflow -->
```mermaid
flowchart LR
  change["Pull request, push or merge group"] --> plan["ci-kit/plan: mode and jobs"]
  plan --> jobs["Planned jobs run or skip"]
  plan --> result["ci-kit/result: CI result, the one required check"]
  jobs --> result
  result -. "after the run, optional" .-> verify["ci-kit/verify: the protected verifier"]
```

The plan job reads the change and the config, and decides which jobs the change needs. Each planned job runs or skips on the plan's outputs. The result job then judges every job's result against the plan, and fails unless each required job succeeded. Whatever ci-kit can't decide, it runs: a broken config, a failed plan or an unreadable manifest plans every job, never fewer.

## Features

- **Change-aware planning.** Jobs are selected by the workspaces and components a change affects, followed through their dependents. The ecosystem adapters read Node.js, Python, Go, Rust, JVM (Maven and Gradle), .NET, Ruby, Docker and Terraform/OpenTofu manifests ([docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md)). From 1.6.0 the plan follows one dependency graph across ecosystems, with edges you declare and, opt-in, edges it derives, such as a Docker image that builds a Go module.
- **A fail-closed judge.** CI result passes a skipped job only when the plan didn't need it, and requires every job when there is no usable plan.
- **Trusted policy.** With `config-source: base`, the default from 2.0.0, a pull request is planned and judged by its base branch's config, and [plan evidence](#plan-evidence) lets the judge check, or recompute, the plan it was given.
- **Merge queues and draft profiles.** A `merge_group` run can be planned from its own changes ([merge queues](#merge-queues)), and, from 1.6.0, a draft can run a cheap profile of jobs ([draft profiles](#draft-profiles)).
- **Workflow rules.** `ci-kit lint` checks the workflows against the rules in [RULES.md](RULES.md), and checks the config against the planned workflow.
- **Governance and diagnostics.** From 1.7.0, `ci-kit policy check` and the `policy` action report whether the branch rules, CODEOWNERS, the workflows and the config hold what CI result relies on, and CI result's summary says why a run is in the state it found and what to do, as `ci-kit diagnose` does locally. From 1.8.0, the action's `details: verdict` and `policy check --verdict-only` write only the verdict, for a repository the run's audience can't read; and `policy check`, not the action, adds four `recommended` agent governance checks, which never change its exit code ([docs/CLI.md](docs/CLI.md#policy-check)).
- **Run evidence.** From 1.7.0, CI result can record its verdict as canonical JSON (`ci-kit.evidence/v1`), and `ci-kit verify-evidence` checks a saved file offline for consistency. It is not a signature: [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md#run-evidence) says what it proves and what it doesn't.
- **A protected verifier.** An optional check that judges each run from the default branch, through the API, outside the pull request's control ([Protected verifier](#protected-verifier)).
- **Onboarding commands.** `init`, `validate`, `doctor`, `explain` (a change, or from 1.7.0 one path: what owns it, the chain of edges to each dependent and the jobs it selects), `migrate`, `upgrade`, `generate` (the planned workflow) and `diff` (how a config change plans differently), with versioned `--json` contracts ([docs/CLI.md](docs/CLI.md)).
- **Agent authorization (1.8.0).** `ci-kit agent authorize` decides, against the grants on the default branch, whether an AI agent may take one action, and writes nothing ([docs/CLI.md](docs/CLI.md#agent-authorization)). `ci-kit agent check` audits, read-only and optionally, whether an agent-authored pull request stayed inside its grant ([docs/CLI.md](docs/CLI.md#agent-check)). `ci-kit agent plan` prints a contribution contract (what a task may touch and must prove before review) and `--check` recomputes one ([docs/CLI.md](docs/CLI.md#agent-plan)). `ci-kit agent findings import` reads ci-kit's and the agent tools' JSON as findings that can only add review or verification ([docs/CLI.md](docs/CLI.md#agent-findings)). Since 1.9.0 (R16): `ci-kit agent draft` writes reviewable drafts from a contract (a pull request body, a change summary, with `--head` a patch, an ADR where the kind calls for one, release notes) into a directory you name outside the clone, once R15 allows it for the token's identity against the grants on the default branch: a contract's digest authorizes nothing ([docs/CLI.md](docs/CLI.md#agent-draft)). `ci-kit agent publish` checks what opening the draft pull request would need (the contract, the draft, a clean tree, a base that is still the remote tip, R15's grant) and always refuses: remote publication is disabled in this release ([docs/CLI.md](docs/CLI.md#agent-publish)).
- **MCP server (1.9.0).** `ci-kit mcp` serves `discover`, `explain`, `policy check`, `diagnose`, `verify-evidence` and `agent plan` as read-only tools over stdio, for any MCP client. Paths stay inside the root it was started in, tokens come only from its environment, and no tool writes: this version has no mutation tool and no flag that enables one ([docs/CLI.md](docs/CLI.md#mcp-server)).
- **Verifiable releases.** Signed tags, a reproducible tarball, a CycloneDX SBOM, signed build provenance, and `ci-kit release verify` to check them ([docs/INSTALL.md](docs/INSTALL.md)).
- **No runtime dependencies.** Node.js 22 or later; the actions install nothing.

## Why actions, not a reusable workflow

A reusable workflow renames every check to `caller / job`, which breaks required-check names, and it hides the job graph from the repository using it. With actions, each repository keeps its own `ci.yml`, its own job names and its own steps. ci-kit owns only the decisions: what to run, and whether the run is good enough to merge.


## Adopting ci-kit

This is the quick start: six steps from nothing to one required check, and a seventh that makes the verdict independent of the pull request's own workflow. The [guides](docs/guides/README.md) work through adoption, monorepos, release jobs, trusted config and merge queues with examples that ci-kit's CI executes, and [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) lists the runtimes, the mode for each event and the action interfaces, generated from the source.

1. Copy [templates/.github/ci-kit.json](templates/.github/ci-kit.json) and [templates/.github/workflows/ci.yml](templates/.github/workflows/ci.yml) into the repository, then rename the jobs and steps to match it.
2. Pin every `alipajand/ci-kit/*@…` reference to the same release commit SHA, keeping the tag as a comment (`@<sha> # v2.0.0`). The template needs 1.4.0 or later, the first release with `config-source`. Dependabot's `github-actions` ecosystem then proposes upgrades; check each bump with `release verify-upgrade` ([Versions](#versions)).
3. Wire each planned job the way the template does, and let `ci-kit lint` confirm the wiring:
   - the plan job exposes `mode` and one output per planned job: `<job>: ${{ fromJSON(steps.plan.outputs.jobs)['<job>'] }}`;
   - a planned job `needs` the plan job and runs `if: ${{ !cancelled() && (needs.changes.result != 'success' || needs.changes.outputs.<job> != 'false') }}`. This is fail-open: a failed or skipped plan runs the job;
   - an always-run job skips only on a Markdown-only plan: `needs.changes.result != 'success' || needs.changes.outputs.mode != 'markdown'`;
   - the result job runs `if: always()`, `needs` every other job, and passes `needs: ${{ toJSON(needs) }}` to `ci-kit/result`;
   - nothing but `actions/checkout` runs in the plan job before `ci-kit/plan`, so no pull request code can change what the plan reads;
   - the plan and result steps both set `config-source: base`, so a pull request is planned and judged by the config on its base branch ([Trusted config](#trusted-config)). From 2.0.0 that is the default, and `ci-kit lint` reports a step that sets `workspace`.
4. Run `npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint` (or the `lint` action) until it's clean.
5. In branch protection or a ruleset, make **CI result** the only required check of each protected branch. Remove the job-level required checks, because a skipped job counts as passing.
6. Protect the policy files: list `.github/` (the workflows and `ci-kit.json`) and the agent instruction files in CODEOWNERS, and turn on **Require review from Code Owners**. `config-source: base` keeps a pull request from editing its config, but the workflow file itself still comes from the pull request.
7. Add the [protected verifier](#protected-verifier): follow [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md) to create its own GitHub App and environments, copy [templates/.github/workflows/ci-kit-verify.yml](templates/.github/workflows/ci-kit-verify.yml) and pin it. Only after an end-to-end test, make **ci-kit verify** a required check pinned to that App, next to or in place of CI result. A solo maintainer who can't require a second reviewer can lean on it instead of step 6, but it isn't a review ([docs/TRUST_MODEL.md](docs/TRUST_MODEL.md#solo-maintainers)).


### Versions

Pin a release commit SHA, never a tag or a branch: `alipajand/ci-kit/plan@<sha> # v2.0.0`, with `<sha>` the commit that the signed `v2.0.0` tag points to. Pin every ci-kit action to the same release: plan and result in particular read each other's outputs. Release tags are immutable, every release commit and tag is signed, and [CHANGELOG.md](CHANGELOG.md) lists what changed. Dependabot's `github-actions` ecosystem proposes upgrades, and `ci-kit release verify-upgrade` checks one before you merge it.

**Upgrading to 2.0** ([#44](https://github.com/alipajand/ci-kit/issues/44)): 2.0.0 plans and judges a pull request with its base's config when `config-source` is omitted, and refuses a config without `version`. Add `version` with `ci-kit migrate` and merge it while CI still runs 1.x, then move the pins: `ci-kit upgrade --to v2.0.0` stops while the config has no `version` and notes each plan or result step whose meaning changes. [docs/MIGRATING-2.0.md](docs/MIGRATING-2.0.md) has the details and the order.

[docs/INSTALL.md](docs/INSTALL.md) shows how to resolve a tag to its commit, verify a release (its signature, checksums, SBOM and provenance attestations) and rebuild it byte for byte, and covers each way to get ci-kit: the actions, the CLI from GitHub, the release tarball, and npm, which is prepared but not yet published.

## Modes

`plan` picks the first mode that applies, in this order:

| Mode | When | Planned jobs |
| --- | --- | --- |
| `draft` | A draft pull request. | none, or the [draft profile](#draft-profiles)'s jobs. CI result fails, so a draft can't merge. |
| `conflict` | The pull request conflicts with its base. | none. CI result fails until the conflict is resolved. |
| `full` | A ready pull request with a label in `fullLabels`, a pull request into or a push to a branch in `fullBranches`, any other event (a merge group too, unless the base's config sets [`mergeQueue`](#merge-queues)), or a pull request or merge group with no usable comparison base. | all |
| `remerge` | Never, since 1.3.2: see [remerge is disabled](#remerge-is-disabled). A `remerge` plan from an older plan action is unusable, so every job is required. | — |
| `markdown` | (`markdownOnly` on) Every changed file is Markdown, none is excluded, and none is an agent instruction file, in any case: AGENTS.md, AGENT.md, CLAUDE.md, GEMINI.md, Copilot instructions, prompts, agents and chat modes, and `.claude/`, `.cursor/`, `.windsurf/`, `.gemini/`, `.junie/`, `.kiro/`, `.clinerules/`, `.roo/`, `.codex/`, `.amazonq/`, `.continue/`. | none, and the always-run jobs are skipped too. |
| `full` | A changed file sits outside every workspace, component, job path, `noImpact` glob and `alwaysRunPaths` glob, or the change reaches a component whose manifest an adapter can't read ([docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md)), or a chain of dependents longer than 1,000 edges. | all |
| `impact` | Otherwise. | the jobs whose workspaces or paths the change affects |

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


## Configuration

`.github/ci-kit.json`. Unknown keys are errors. Any configuration error fails the plan, and CI result then requires every job.

| Key | Default | Meaning |
| --- | --- | --- |
| `$schema` | none | Accepted and ignored by every release; the schema it points to ships from 1.4.0. For editors: `https://raw.githubusercontent.com/alipajand/ci-kit/main/schema/ci-kit.config.v1.json`, or a path to `schema/ci-kit.config.v1.json` in a pinned checkout of ci-kit. ci-kit doesn't fetch it. |
| `version` | required from 2.0.0 | Available in 1.4.0. The configuration contract, `1`, held to [the schema](schema/ci-kit.config.v1.json). 1.x reads a config without it as legacy version 1, leniently in a few places; 2.0.0 refuses one, so the plan fails and every job runs, and `ci-kit migrate` adds the key ([docs/MIGRATING-2.0.md](docs/MIGRATING-2.0.md)). Any other value fails the plan, so every job runs. |
| `workflow` | `.github/workflows/ci.yml` | The planned workflow, checked by `lint`. |
| `planJob` | `changes` | The job that runs `ci-kit/plan`. |
| `exactPlan` | `false` | Available in 1.3.0. Require a usable plan and a skipped result for each planned job it deselects. |
| `resultJob` | `result` | The job that runs `ci-kit/result`. |
| `fullBranches` | `["main"]` | Base branches whose pull requests and pushes run every job. |
| `fullLabels` | `[]` | Available in 1.3.2. Pull request labels (at most 50 characters each) that force a `full` plan on a ready pull request. CI result rejects a skipping plan while one is on. Add `labeled` and `unlabeled` to the workflow's `pull_request` types. |
| `workspaces` | `[]` | Workspace directories: `apps/api` or `apps/*`. Each directory needs a `package.json`, a regular file of at most 1 MiB with no symbolic link on its path: the plan fails on one that isn't, and every job runs. A dependency on another workspace makes the dependent affected too, transitively. On a pull request the plan also reads the graph at the base commit and uses the owners and dependents from both, so the pull request's own manifests can only add impact. |
| `components` | `[]` | Available in 1.4.0; `"docker"` and `"terraform"` in 1.5.0. Ecosystem adapters that read components and their dependencies from the repository's manifests: `"node"`, `"python"`, `"go"`, `"rust"`, `"jvm"` (Maven and Gradle), `"dotnet"` (MSBuild projects and solutions), `"ruby"` (Bundler and gemspecs), `"docker"` (Compose services and Dockerfiles), `"terraform"` (Terraform and OpenTofu modules), or `{ "adapter": "<id>", "include": [dirs] }`. Jobs select components by name in `workspaces`. The plan reads the graph at the base commit and in the checkout, a component only the pull request declares places no file, and a manifest an adapter can't read plans `full` for the changes it reaches. A root file a component reads, such as one a root-context `COPY` copies, runs its jobs without placing the file. See [docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md) for the compatibility matrix. The protected verifier doesn't read the component graphs yet: with `components` set it requires every job (1.4.1). |
| `jobs` | required | Planned job id → `{ "workspaces": [names], "paths": [globs] }`. A job runs when an affected workspace or component is in its list, or when a changed file matches its paths. One job may claim `"*"`: every affected workspace or component no other job names. |
| `workspaceInputs` | `{}` | Workspace name → globs outside its directory that also affect it, such as `db/**`. |
| `workspaceDependencies` | `{}` | Available in 1.6.0. Workspace or component name → the names it depends on where no manifest says so, such as a Terraform module that deploys an image: `{ "infra/lambda": [{ "on": "api", "kind": "runtime" }] }`. An entry is a name or `{ "on": name, "kind": kind }`, where the kind is `build`, `runtime`, `generated` or `declared` (`declared` by default). A change that affects a name affects what depends on it, transitively and across ecosystems. A name the base's graph doesn't have (one only the pull request's manifests declare doesn't count) makes its dependent uncertain: it is affected by every change, and the reason says so. A chain of dependents longer than 1,000 edges plans `full`. See [docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md#one-graph-across-ecosystems). A ci-kit older than 1.6.0 rejects the key, so its plan fails and every job runs. |
| `crossEcosystemEdges` | `false` | Available in 1.6.0. `true` also follows the edges the graph derives between ecosystems: a Docker image depends on each other ecosystem's component in a directory its build reads, so a change that affects a Go module the image builds affects the image. Off by default, so existing plans don't change. The protected verifier reads workspace manifests, not the component graph, so with this on it requires every job. A ci-kit older than 1.6.0 rejects the key. |
| `noImpact` | `[]` | Globs that select no job: docs, `.gitignore`, example env files. |
| `alwaysRun` | `[]` | Jobs that run on every non-draft plan except `markdown`. Required by CI result. |
| `alwaysRunPaths` | `[]` | Globs that only the always-run jobs check, such as CI scripts or the config itself. |
| `markdownOnly` | `false` | `true`, or `{ "exclude": [globs] }` for Markdown that something tests, such as help content that a build renders. Agent instruction files are always excluded: an agent acts on them, so they run the always-run jobs, where the agent checks belong. |
| `remerge` | `false` | Accepted for compatibility (`false` or `{ "workflow": "ci.yml" }`) and ignored since 1.3.2, with a warning. See [remerge is disabled](#remerge-is-disabled). |
| `mergeQueue` | `false` | Available in 1.5.0. `{ "plan": "impact" }` plans a `merge_group` run from its changes, as a pull request is planned; `{ "plan": "full" }` or `false` runs every job on it, as before. It takes effect only in the config read from the merge group's base commit (`config-source: base`). A ci-kit older than 1.5.0 rejects the key, so its plan fails and every job runs. See [merge queues](#merge-queues). |
| `draft` | `false` | Available in 1.6.0. `{ "jobs": [planned job ids] }`: a draft profile, the only jobs that run on a draft pull request, for early feedback. CI result still fails every draft, and reports how the profile jobs went. Each must be a key of `jobs`, listed once. A ci-kit older than 1.6.0 rejects the key, so its plan fails. Every job then runs, except on a draft with the updated template: its planned and always-run jobs skip, and CI result fails the draft. See [draft profiles](#draft-profiles). |
| `release` | `{ "jobs": [] }` | Jobs that run only on a ready pull request into a full branch, such as e2e or a release gate. They are required there and optional elsewhere. |
| `manual` | `false` | `{ "event": "workflow_dispatch", "jobs": [release jobs], "pinnedSha": true }`: a manual entry point that runs some release jobs. With `pinnedSha`, the run fails unless its checkout matches the `sha` input given to `ci-kit/result`. |
| `lint.ignore` | `{}` | Rule → workflow globs where that rule is off. |
| `migrationDirectories` | `[]` | Since 1.9.0, for the `ci-kit agent` commands (`plan`, `authorize`, `check`, `draft`, `publish` and pre-write revalidation all resolve the envelope from it, [#27](https://github.com/alipajand/ci-kit/issues/27)). Directories that hold database migrations, such as `db/migrations`: plain paths inside the repository, never globs. They are the `database-migration` kind's path envelope, so with none an agent can't plan that kind or be allowed to change one. The plan and CI result validate it but don't use it, and the verifier classifies it as inert. A ci-kit older than this release rejects the key, so its plan fails and every job runs. |
| `adrDirectory` | `null` | Since 1.9.0, for the `ci-kit agent` commands, as `migrationDirectories` is. The directory that holds architecture decision records, such as `docs/adr`: the `adr` kind's path envelope, so without it an agent can't plan that kind or be allowed to change one. Like `migrationDirectories`, nothing else uses it, and an older ci-kit rejects it. |

Every job a config names (the `jobs` keys, `alwaysRun`, `release.jobs`, `manual.jobs`, `planJob` and `resultJob`) must be a workflow job id: a letter or `_`, then letters, digits, `_` and `-`. CI result prints these names in its log and job summary, and with `config-source: workspace` a pull request supplies its own config, so a name that could hold a line break or a backtick is a configuration error.

### Schemas and contracts

ci-kit publishes machine-readable contracts in [`schema/`](schema/), part of every release and of the package `npx github:alipajand/ci-kit#<sha>` installs:

| File | What it describes |
| --- | --- |
| `ci-kit.config.v1.json` | `.github/ci-kit.json`, version 1 (JSON Schema 2020-12). |
| `ci-kit.actions.v2.json` | Every input and output of the actions, `verify` included (`ci-kit.actions/v2`, from 2.0.0): required or not, its default, and a JSON Schema for its string value. `ci-kit.actions.v1.json` (`ci-kit.actions/v1`, 1.x) stays published; version 2 differs only in `config-source`'s default, `base` instead of `workspace`. |
| `ci-kit.plan-jobs.v1.json` | The plan's `jobs` output, parsed: planned job id → `true` or `false` (JSON Schema 2020-12). |
| `ci-kit.<command>.v1.json` | The `--json` document of `init`, `generate`, `validate`, `doctor`, `explain`, `diff`, `migrate` and `upgrade` (`ci-kit.<command>/v1`), see [Onboarding commands](docs/CLI.md#onboarding-commands), and of `lint`, `settings`, `release` and `result`, which take `--json` too. |
| `ci-kit.agent.v1.json`, `ci-kit.agent-check.v1.json`, `ci-kit.authorization.v1.json`, `ci-kit.agent-grants.v1.json`, `ci-kit.agent-taxonomy.v1.json` | 1.8.0, R15: the `--json` documents of `ci-kit agent authorize` and `ci-kit agent check`, the decision record inside them, the grants file `.github/ci-kit-agents.json`, and the shared agent taxonomy ([docs/CLI.md](docs/CLI.md#agent-authorization)). |
| `ci-kit.agent-plan.v1.json`, `ci-kit.contribution.v1.json`, `ci-kit.agent-findings.v1.json` | 1.8.0, R14: the `--json` documents of `ci-kit agent plan` and `ci-kit agent findings import`, and the contribution contract inside them ([docs/CLI.md](docs/CLI.md#agent-plan)). |
| `ci-kit.agent-draft.v1.json`, `ci-kit.agent-publish.v1.json` | 1.9.0, R16: the `--json` documents of `ci-kit agent draft` and `ci-kit agent publish` ([docs/CLI.md](docs/CLI.md#agent-draft)). |
| `ci-kit.explain-path.v1.json` | The `--json` document of `ci-kit explain <path>` (`ci-kit.explain-path/v1`, 1.7.0): owners, edges with their provenance, chains and the jobs one path selects. |

The config validator also checks rules the schema doesn't: a job id appears only once across `jobs`, `alwaysRun`, `release.jobs`, `planJob` and `resultJob`; at most one job claims the `"*"` workspace; every `manual.jobs` entry is in `release.jobs`; no adapter is listed twice in `components`; and every `components` `include` pattern is one ci-kit can read. A config the schema rejects is always rejected. 1.x also reads a config without `version`, leniently where it always was: it ignores unknown keys inside `markdownOnly`, `remerge`, `release`, `manual` and `lint`, and reads null as absent in a few places. 2.0.0 has no lenient reading: the schema requires `version`, and so does the validator. The tests (`test/schema.test.mjs`) hold the schemas, the validator, every `action.yml` and the plan's outputs to each other, so drift fails CI.

Compatibility: an additive change (a new optional key, a new input with a default, a new output) stays in version 1. Removing something or changing what it means needs version 2, with its own schema file and a migration. A ci-kit older than 1.4.0 rejects `version` as an unknown key, so its plan fails and every job runs: add `version` after upgrading to 1.4.0, and before upgrading to 2.0.0, which requires it. [docs/VERSIONING.md](docs/VERSIONING.md) has the full compatibility and migration policy.

### Trusted config

On a `pull_request` run, the checkout is the pull request's own merge commit. With `config-source: workspace`, the plan and the judge read `.github/ci-kit.json` from it, so a pull request can narrow a job's paths or add its own files to `noImpact`, and CI result then passes without that job. `config-source: base` on both `ci-kit/plan` and `ci-kit/result` reads the config from the pull request's base commit (`pull_request.base.sha`) instead. In 1.x `workspace` is the default, so set `base`; from 2.0.0 `base` is the default, also for `--config-source` in the CLI, and `workspace` is an explicit opt-out:

- A pull request that changes the config is planned and judged by the base's copy. The plan logs a notice, and the change applies once it's merged.
- The base commit is read with git when the clone has it, and otherwise through the contents API, which needs `contents: read` (the default `token` input has it).
- If the base has no config yet (the pull request that adopts ci-kit), the plan runs every job and CI result requires every job in `needs` to succeed, release jobs included, since nothing trusted says which branches are full. Adopt ci-kit with a pull request into the default branch, where the release jobs run anyway, and let other branches pick the config up from there. That `needs` check covers the jobs the workflow lists, not that the list is complete, so CI result also compares it with two inventories: the `needs` of this same job in the base's copy of the running workflow (trusted, from the base commit), and the jobs the checkout's config names (self-declared). A job either one has and `needs` lacks fails. With no trusted inventory (the workflow or the job is new), CI result says so, and `bootstrap: require-inventory` fails it.
- Anything else that goes wrong (no base SHA in the event, an unreadable or invalid base config, an API error) fails the plan, so every job runs, and fails CI result.
- A `merge_group` run reads the config from the merge group's base commit (`merge_group.base_sha`) when that config sets `mergeQueue: { "plan": "impact" }`. Otherwise, and whenever that config can't be read or parsed, it reads the checkout as before and runs every job ([merge queues](#merge-queues)).
- Every other event (`push`, `workflow_dispatch`) reads the checkout, which is already the branch it runs for.

`ci-kit lint` fails (`config-source`) when the plan and result steps read from different sources. `workspace` stays the default in 1.x so upgrading changes nothing; the template uses `base`. From 2.0.0 lint also reports a plan or result step that sets `config-source: workspace` (`workspace-config`), on the input's line: keep a deliberate one with `# ci-kit-ignore: workspace-config <reason>` there ([docs/MIGRATING-2.0.md](docs/MIGRATING-2.0.md#keeping-the-pull-requests-own-config)). A step that omits the input reads its pinned release's default, so lint reads the pin's commit, never its comment alone: a 1.x release's commit, or a pin that claims one, is reported as the opt-out it is; any other commit, a `# v2.0.0` comment included, gets a `config-source` finding until the input is written; and a pin before 1.4.0, which has no such input, is reported whatever the step says. A step or an input lint can't read with certainty (an expression, a flow `with:`, a `uses:` it can't tie to a step) is a finding too, not read as `base`. Lint reads the workflow's own steps, so a ci-kit step inside a composite action or a called reusable workflow isn't seen ([RULES.md](RULES.md), rule 27).

### Plan evidence

The plan step also writes `evidence`: canonical JSON of what it saw and decided (the run, the workflow, the event, the commit it checked out and compared, the pull request's base and head, the config's origin and `sha256` digest, the step that wrote it (`producer`: the job, the run attempt, the step id and the action; since 1.7.0, and optional in the v1 contract, so a 1.6.0 plan's evidence has none), a digest of the changed files, the mode and the jobs), and `evidence-digest`. The same inputs always give the same bytes. Forward it as a plan job output (`evidence: ${{ steps.plan.outputs.evidence }}`) and set `plan-evidence` on `ci-kit/result`:

| `plan-evidence` | The judge checks |
| --- | --- |
| `off` (the default) | The outputs fit the event, as in 1.3 |
| `verify` | Also that the evidence is present, canonical, and names this run, workflow, commit, pull request, ci-kit version and config, and agrees with the outputs. When it names its `producer`, that it is whole, names the config's `planJob`, and is of this run attempt or an earlier one; evidence without one is read as 1.6.0 wrote it |
| `recompute` | Also that its own plan, from its own checkout and config, selects nothing the plan skipped, over the same changed files. The result job then needs the full tree and enough history for the comparison (`fetch-depth: 2` or more) |

A plan that fails a check is unusable: every planned job must have succeeded, and with `exactPlan` CI result fails. `ci-kit lint` fails (`plan-evidence`) when the result step checks evidence the plan job doesn't forward. The template uses `recompute`; the default stays `off` in 1.x.

`plan-authenticity: api` (1.7.0; with `verify` or `recompute`, and `actions: read` on the result job, plus `contents: read` when its checkout doesn't hold the run's commit) also checks where the evidence came from. The judge reads the workflow file this run executed (`GITHUB_WORKFLOW_REF` at `GITHUB_WORKFLOW_SHA`) and the run's jobs from the API, and requires:

- a plan job that does nothing but check out and plan ([RULES.md](RULES.md) rule 29; no `# ci-kit-ignore` counts here), whose `evidence` output is the plan step's own, and a result step that takes `needs: ${{ toJSON(needs) }}` and runs the same ci-kit as the plan step: the same `<owner>/ci-kit/<name>@<ref>`, or `$/<name>` in both, never `./<name>`, which runs whatever the job's checkout holds. The result step must be the ci-kit result action itself: the Marketplace wrapper fails on `api`, and `ci-kit result` in a `run:` step isn't found;
- evidence whose `producer` names that job, that step and that action. Evidence without one (from a plan before 1.7.0) is unusable here: `api` never falls back to `off`;
- one record of the plan job in this run, completed and successful on the run's commit, of the attempt the evidence names, whose steps as GitHub ran them are the workflow's (`Set up job`, checkout, the plan, their `Post` steps, `Complete job`).

Anything it can't read or match, an API error or a job listing shorter than the API's count included, makes the plan unusable. The default is `off`, and the template leaves it off; ci-kit's own CI turns it on. An `actions/attest` attestation of the evidence is optional and ci-kit doesn't read one.

With `plan-evidence` on, upgrading or rolling back the plan or result action alone isn't supported. Upgrade or roll back both together, preferably pinned to the same immutable commit SHA. The judge requires the evidence's ci-kit version to exactly match its own (since 1.6.0, when evidence began), so a plan and a result of different releases make the plan unusable and every job is required: never fewer. `producer` adds nothing to that: with `plan-authenticity` off, evidence without it is read as before, and only `api` requires it. [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md#plan-evidence-across-releases) lists each pair.

`verify` and `recompute` are consistency checks, and `api` checks provenance inside the run. `verify` checks identity and agreement: it catches a plan made from another config, or from another run or commit. A plan step that was replaced or fed other inputs can still write evidence that is consistent with this run, and `verify` accepts it; `recompute` checks coverage and catches such a plan when it selects less than the judge's own. None of them proves a trusted planner ran: on a pull request the result step, and the choice to check authenticity at all, are part of the same workflow the pull request can edit. [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md) covers what has to enforce policy from outside it.

### Run evidence

With `run-evidence: write` (1.7.0; default `off`), CI result also records its verdict as run evidence, `ci-kit.evidence/v1` ([schema](schema/ci-kit.evidence.v1.json)): canonical JSON naming the repository (name and numeric id), the run and attempt, the event, the commit and its base, the workflow file (path, ref, commit and git blob id), the config it used (source and SHA-256 digest), the plan as it received it, every job's result and the verdict, with a digest over the whole. It writes the file (`run-evidence-path`, default `ci-kit-evidence.json` in `RUNNER_TEMP`) and the `run-evidence`, `run-evidence-digest` and `run-evidence-path` outputs; identical inputs give identical bytes. A run whose evidence can't be written (a run value missing, the workflow file unreadable) fails.

`run-evidence: write` also binds the verdict to the plan's config: the plan job must forward its `evidence` output (`ci-kit lint` checks, rule `plan-evidence`), and a plan whose config digest isn't the judge's, or that reports none, is unusable, so every planned job must have succeeded. The plan's evidence has carried its config digest since 1.6.0; a plan from an earlier release reports none.

`ci-kit verify-evidence <evidence.json> --repo <owner/name> --sha <sha>` checks a saved file offline ([docs/CLI.md](docs/CLI.md#run-evidence)). That is a consistency check: anyone can write a consistent file. For who wrote it, attest the file with `actions/attest`; ci-kit signs nothing ([docs/TRUST_MODEL.md](docs/TRUST_MODEL.md#run-evidence)).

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

- **Plan job**: if it didn't succeed, or its outputs don't fit the event, or, with `plan-evidence` on, its evidence doesn't match the run or doesn't cover the judge's own plan, or, with `plan-authenticity: api`, didn't come from the plan step of this run's plan job, or, with `run-evidence: write`, reports a config digest other than the judge's or none, there is no usable plan and every planned job is required. A plan doesn't fit when it uses a skipping mode on a full branch, a skipping mode on a pull request with a `fullLabels` label, a skipping mode on any other event except a merge group that the judge's own base config and event let it scope ([merge queues](#merge-queues)), or `remerge`, which is disabled since 1.3.2.
- **Always-run jobs**: success, except on a `markdown` plan or a draft.
- **Planned jobs**: success when the plan says true. A job the plan didn't need may be skipped or succeed. With no usable plan, all of them are required. If `exactPlan` is enabled, an unusable plan fails the result even if every job succeeded, and a deselected planned job must report `skipped`. This option covers the plan and the `jobs` group.
- **Release jobs**: success on a ready pull request into a full branch; elsewhere skipped or success. On a manual run, `manual.jobs` must succeed and the other release jobs must be skipped.
- **Any other job in `needs`**: success.
- A `draft` or `conflict` plan always fails. On a draft with a [draft profile](#draft-profiles), the profile jobs are required when the plan is usable, and a line reports how they went.
- **No trusted config** (`config-source: base` and the base has none): every job in `needs` must succeed, every job the base's copy of this workflow made this job need must be in `needs`, every job the checkout's config names must be in `needs`, and a draft or a `draft`/`conflict` plan fails. With `bootstrap: require-inventory`, a run with no trusted inventory fails too.
- With `config-source: base`, a base config that can't be read or parsed fails the result.
- With `run-evidence: write`, a verdict whose [run evidence](#run-evidence) can't be written fails.

It prints one line per job (`ok`, `FAIL`) and a summary table.

Since 1.7.0 the summary also has a **Diagnostics** section when something needs attention: each item names a class, the job, what happened and one "What to do" line. The classes are `unusable-plan` (each problem that discarded the plan is listed), `wiring` (a job missing from the result job's `needs`, a planned job whose guard skipped it when the plan job didn't succeed, a job that ran although `exactPlan` deselected it, a release job a manual run ran outside `manual.jobs`, the manual run's `sha` input), `failure`, `cancellation`, `timeout`, `required-skipped` (a usable plan required the job and something skipped it, or the plan job succeeded but CI result rejected its plan), `conflict` and `draft`. The diagnostics are worked out after the verdict, from the same `needs`, plan and config, and never change it: an error in them leaves the verdict, the log and the exit code as they were and adds a note. In the action a timeout reads as a `failure`, because `needs` reports it so; `ci-kit diagnose --run-id` tells them apart through the jobs API. No log is read.

## Protected verifier

> **Not independently trusted yet.** Until the required check is pinned to the verifier's own GitHub App and the policy-change procedure is in place ([docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md)), anyone whose workflow can post a check of the same name can forge its verdict. ci-kit's own repository doesn't require it yet.


Under `pull_request`, GitHub runs the pull request's own copy of the workflow, so CI result is a step the pull request can edit. The protected verifier, [templates/.github/workflows/ci-kit-verify.yml](templates/.github/workflows/ci-kit-verify.yml), runs after each CI run on `workflow_run` (`types: [completed]`), from the default branch's copy of the file, and checks out nothing. The `verify` action reads everything through the API with a token from the verifier's App: the run and its jobs, the pull request and its changed files, the base branch's tip with its config, workflow and workspace manifests, and the head's workspace manifests (as data). It then checks that the run is the pull request's own and current, that every job and matrix leg of the base's workflow ran exactly once, recomputes the plan from the base's policy and judges the job results the way CI result does, and posts the **ci-kit verify** check run. Anything it can't read or decide fails the check. [docs/VERIFIER.md](docs/VERIFIER.md) lists every check, when it fails, and its inputs.

It doesn't read the ecosystem adapters' component graphs yet. When the base's config sets `components`, or turns `crossEcosystemEdges` on, it requires every job, so a run whose plan skipped a job fails the check even when every job that ran succeeded: there, have CI run every job, through `fullBranches` or a `fullLabels` label ([GHSA-65r6-pc6f-g83v](https://github.com/alipajand/ci-kit/security/advisories/GHSA-65r6-pc6f-g83v)). Set it up as [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md) describes; [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md), "Protected verifier", has what a passing check does and doesn't guarantee. It is not a substitute for independent human review.

## CLI

The actions' logic also runs as a CLI, from GitHub at a pinned commit:

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint [--root .] [--config .github/ci-kit.json] [--json]
```

| Command | Since | What it does |
| --- | --- | --- |
| `lint` | 1.0.0 | The workflow rules ([RULES.md](RULES.md)) and the config against the planned workflow, like the `lint` action |
| `plan`, `result`, `merge-conflict` | 1.0.0 | The actions' logic, reading the Actions environment |
| `settings` | 1.4.0 | A read-only check of the branch rules, rulesets and CODEOWNERS ([Settings check](docs/CLI.md#settings-check)) |
| `discover` | 1.4.0 | Static repository discovery ([Repository discovery](docs/CLI.md#repository-discovery)) |
| `verify` | 1.4.0 | The [protected verifier](#protected-verifier), as the `verify` action runs it |
| `release check`, `release verify`, `release verify-upgrade` | 1.4.0 | Release readiness and published-release verification ([Release commands](docs/CLI.md#release-commands)) |
| `generate` | 1.6.0 | The planned workflow from the config and the manifests ([Workflow generation](docs/CLI.md#workflow-generation)) |
| `init`, `validate`, `doctor`, `explain` | 1.5.0 | Local onboarding: the starter files, the config check, a health check and a plan explained ([Onboarding commands](docs/CLI.md#onboarding-commands)) |
| `diff` | 1.6.0 | How the head's config plans a change differently from the base's ([Onboarding commands](docs/CLI.md#onboarding-commands)) |
| `diagnose` | 1.7.0 | Why a run is in the state CI result found, and what to do ([Onboarding commands](docs/CLI.md#onboarding-commands)) |
| `policy check` | 1.7.0 | A read-only report of the branch rules, CODEOWNERS, workflows and config CI result relies on ([Policy check](docs/CLI.md#policy-check)) |
| `migrate`, `upgrade` | 1.5.0 | Config version migrations, and moving the ci-kit pins to a verified release ([Onboarding commands](docs/CLI.md#onboarding-commands)) |
| `verify-evidence` | 1.7.0 | Check saved run evidence offline against a repository and commit ([Run evidence](docs/CLI.md#run-evidence)) |
| `mcp` | 1.9.0 | An optional MCP server on stdin and stdout: the read-only commands as tools for any MCP client ([MCP server](docs/CLI.md#mcp-server)) |

npm 12 refuses git-hosted packages unless `--allow-git=all` is passed, which is why the flag is there. [docs/CLI.md](docs/CLI.md) has every command's options, its `--json` contract and its exit codes.

## Agent checks

The template's `agents` job, an always-run job, uses three tools that work the same way (deterministic, no LLM):

- [agent-readiness-action](https://github.com/alipajand/agent-readiness-action) scores how ready the repository is for AI coding agents. With `context-audit`, it also audits the agent instruction files with its bundled [agent-context-doctor](https://github.com/alipajand/agent-context-doctor). Set `min-score` to the current score, and keep `max-score-drop: 0` on pull requests so no change lowers it. `context-fail-on: medium` fails on unsafe or contradictory instructions.
- [agent-pr-reviewer-lite](https://github.com/alipajand/agent-pr-reviewer-lite) annotates the files in a pull request that a human should review before merge. It's advisory in the template, and its config (`agent-pr-reviewer-lite.config.json`) is read from the base, so a pull request can't change its own review. To make it a gate, drop the `exit 0`.
- [agent-readiness-kit](https://github.com/alipajand/agent-readiness-kit) is the CLI behind the score. Run it locally (`ark audit`, `ark fix`) to see what's missing.

The reviewer installs from GitHub at a pinned commit. npm 12 refuses git dependencies unless `--allow-git=all` is passed, so the template passes it.


## Documentation

| Document | What it covers |
| --- | --- |
| [docs/guides/](docs/guides/README.md) | Adoption, monorepos, release jobs, trusted config and merge queues, with examples ci-kit's CI executes |
| [RULES.md](RULES.md) | The workflow rules `ci-kit lint` checks, and the ones it can't |
| [docs/CLI.md](docs/CLI.md) | Every command, its options, `--json` contracts and exit codes |
| [docs/INSTALL.md](docs/INSTALL.md) | Pinning a release, verifying it, and rebuilding it |
| [docs/ECOSYSTEMS.md](docs/ECOSYSTEMS.md) | The ecosystem adapters, their compatibility matrix, and the graph across ecosystems |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | Runtimes, the mode for each event and the action interfaces, generated from the source |
| [docs/VERSIONING.md](docs/VERSIONING.md) | The compatibility and migration policy |
| [docs/MIGRATING-2.0.md](docs/MIGRATING-2.0.md) | What 2.0.0 changes for a 1.x repository, and the order to move in |
| [docs/VERIFIER.md](docs/VERIFIER.md), [docs/VERIFIER_SETUP.md](docs/VERIFIER_SETUP.md) | What the protected verifier checks, and how to set it up |
| [docs/TRUST_MODEL.md](docs/TRUST_MODEL.md), [docs/ASSURANCE_CASE.md](docs/ASSURANCE_CASE.md) | What ci-kit guarantees, what it relies on, and each known bypass vector |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How the code fits together |
| [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) | The npm package and the Marketplace listing |
| [ROADMAP.md](ROADMAP.md), [CHANGELOG.md](CHANGELOG.md) | What's planned, and what each release changed |

## Project status

The latest release is 2.0.0: a pull request is planned and judged with its base's configuration by default, a config must declare `version`, and lint, doctor and policy check read a pinned action's release from its commit, never its comment ([docs/MIGRATING-2.0.md](docs/MIGRATING-2.0.md)). 1.9.0 added R16's local draft generation (`ci-kit agent draft`, and `ci-kit agent publish`, which checks and always refuses the remote write), R17's read-only MCP server (`ci-kit mcp`), contracts for all thirteen of R14's contribution kinds with one envelope for a kind on every decision path, and reference documentation checked against the code. No ci-kit command writes remotely for an agent (`agent draft` writes only local files): the history assumptions remote writes need aren't established, and that decision is the owner's. 1.8.0 added R15's agent capability engine and R14's contribution planning, as optional read-only CLI commands, and release tags bound to `main`'s first-parent history. 1.7.0 added repository governance, CI failure diagnostics, plan evidence authenticity, run evidence, `ci-kit explain <path>`, and checkout readers that refuse symbolic links and unbounded reads. [CHANGELOG.md](CHANGELOG.md) lists each release's known limitations, and, between releases, the work toward the next one under "Unreleased". The protected verifier doesn't yet reconstruct the component graphs in production ([#26](https://github.com/alipajand/ci-kit/issues/26)): with `components` or `crossEcosystemEdges` set it requires every job, and what activating it still needs is tracked in [#99](https://github.com/alipajand/ci-kit/issues/99). The npm package and the Marketplace listing are prepared but not published, and the protected verifier works only once set up with its own GitHub App; ci-kit's own repository doesn't require it yet.

## Developing

<!-- doctest: dev -->
```bash
npm ci --ignore-scripts
npm run test:coverage
npm run format:check
```

`npm run pack:check` checks that the tarball is reproducible (two packs, the same bytes); CI runs it with the tests. `npm run release:check` runs it too, with the other local-readiness checks ([CLI](docs/CLI.md)).

The tests include property-based tests ([fast-check](https://fast-check.dev)) for the glob matcher, the plan, the result judge and the API client. A failing property prints its seed; `FC_SEED=<seed> npm test` replays it. CI fails below 80% line, branch or function coverage, and when [Prettier](https://prettier.io) would reformat a file. fast-check and Prettier are the only dev dependencies.

<!-- doctest: dev -->
```bash
node bin/ci-kit.mjs lint
```

ci-kit's own CI runs its own actions at the commit under test (`uses: $/plan`), then actionlint, zizmor and the agent checks. The tests run on Linux with Node 22 and 24, and the CLI and the tests on macOS and Windows with Node 24 ([CONTRIBUTING.md](CONTRIBUTING.md#setup)). CodeQL and OpenSSF Scorecard run separately. See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute, [SECURITY.md](SECURITY.md) to report a vulnerability, and [CHANGELOG.md](CHANGELOG.md) for releases.

Every code block in the Markdown files carries a `<!-- doctest: … -->` annotation, and `test/docs.test.mjs` runs or checks it (`test/doctest.mjs` lists the kinds). `test/links.test.mjs` checks every relative link and anchor without the network. After changing `engines`, an `action.yml`, a workflow's Node version or the planner, run `node test/compatibility.mjs --write`: `test/compatibility-matrix.test.mjs` fails while docs/COMPATIBILITY.md is stale.

More about the project: [GOVERNANCE.md](GOVERNANCE.md) (who decides, and continuity), [ROADMAP.md](ROADMAP.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the security [assurance case](docs/ASSURANCE_CASE.md).
