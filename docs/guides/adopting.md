# Adopting ci-kit in a single-package repository

This guide takes a repository with one `package.json` from no ci-kit to one required check. It covers the config, a complete workflow that `ci-kit lint` accepts, what the plan decides for a few typical pull requests, and how CI result catches a skipped job.

Every sample on this page runs in ci-kit's own CI (`test/docs.test.mjs`): the config is loaded, the workflow is linted, the plans are computed and the verdicts are judged by the code in `src/`. If a sample here stops matching what ci-kit does, CI fails.

## 1. The config

Put this in `.github/ci-kit.json`. `test` is a planned job: it runs when a change touches its paths. `build` always runs, except on a Markdown-only change. Files under `docs/` select nothing.

<!-- doctest: config -->
```json
{
  "version": 1,
  "workflow": ".github/workflows/ci.yml",
  "fullBranches": ["main"],
  "jobs": {
    "test": { "paths": ["src/**", "test/**", "package.json", "package-lock.json"] }
  },
  "alwaysRun": ["build"],
  "noImpact": ["docs/**"],
  "markdownOnly": true
}
```

Unknown keys are errors, and so is a job that selects nothing. A broken config fails the plan, and CI result then requires every job. That covers the config the plan reads: with `config-source: base`, as in the workflow below, that's the base branch's, so a pull request that breaks `.github/ci-kit.json` doesn't fail its own plan. The workflow's `lint` step reads the pull request's config and fails on it, so a broken config can't merge.

## 2. The workflow

The smallest workflow that follows every rule in [RULES.md](../../RULES.md). The [template](../../templates/.github/workflows/ci.yml) adds the merge-conflict check, agent checks and plan evidence; start from it for a real repository.

<!-- doctest: workflow -->
```yaml
name: CI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]
  push:
    branches: [main]

permissions:
  contents: read

concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  changes:
    if: github.event.pull_request.draft != true
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
    outputs:
      mode: ${{ steps.plan.outputs.mode }}
      test: ${{ fromJSON(steps.plan.outputs.jobs)['test'] }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - id: plan
        uses: alipajand/ci-kit/plan@v2.0.0
        with:
          config-source: base

  build:
    needs: changes
    if: ${{ !cancelled() && github.event.pull_request.draft != true && (needs.changes.result != 'success' || needs.changes.outputs.mode != 'markdown') }}
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: alipajand/ci-kit/lint@v2.0.0
      - run: npm ci && npm run build

  test:
    needs: changes
    if: ${{ !cancelled() && github.event.pull_request.draft != true && (needs.changes.result != 'success' || needs.changes.outputs.test != 'false') }}
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: npm ci && npm test

  result:
    name: CI result
    if: always()
    needs: [changes, build, test]
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: alipajand/ci-kit/result@v2.0.0
        with:
          config-source: base
          needs: ${{ toJSON(needs) }}
```

`plan`, `lint` and `result` are pinned to one release, by its exact tag, as `ci-kit init` writes them; the commit that tag names, with the tag as a comment (`@<sha> # v2.0.0`), works too ([pinning](../INSTALL.md#pinning-release-tags-or-shas)). Whichever you pick, it must be **1.4.0 or later**: `config-source` is new in 1.4.0, and an older release has no such input, so its actions would read the pull request's own config and a pull request could edit the policy that plans it. [Install and verify](../INSTALL.md#install-and-verify) shows how to check a release.

Three details carry the design:

- `test` runs unless the plan succeeded **and** said `false`. A failed or skipped plan runs it.
- `build` skips only on a Markdown-only plan.
- `result` runs `if: always()` and needs every other job, so it sees every outcome, including a skip.
- `lint`, in `build`, checks the workflows and the pull request's own config, which the plan doesn't read.

## 3. Lint it

Run the linter from the repository root, with the release you pinned in step 2: `npx --yes --allow-git=all github:alipajand/ci-kit#v2.0.0 lint` from GitHub, `npx --yes @alipajand/ci-kit@2.0.0 lint` once the npm package is published ([DISTRIBUTION.md](../DISTRIBUTION.md) has its status), or the verified release tarball ([Install and verify](../INSTALL.md#install-and-verify)). This guide's samples (`lint`, `validate`, `doctor`) write `ci-kit <command>`; to run them as written, define it once in your shell: `alias ci-kit='npx --yes --allow-git=all github:alipajand/ci-kit#v2.0.0'`. In CI, the `lint` step runs the same check. (ci-kit's own CI runs this sample with its checkout's CLI on `PATH`.)

<!-- doctest: run -->
```bash
ci-kit lint
```

<!-- doctest: output -->
```text
ci-kit lint: no findings.
```

`ci-kit validate` checks the config on its own, with the same validator the plan uses. It exits 3 on an invalid config, and `ci-kit doctor` checks the rest of the setup: Node.js, the wiring, the pins and the governance hints.

<!-- doctest: run -->
```bash
ci-kit validate
```

<!-- doctest: output -->
```text
validate: .github/ci-kit.json is valid (version 1).
```

## 4. What the plan decides

The plan reads the event and the changed files. A pull request into `feature` that changes source code selects `test`:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["src/cart.js", "test/cart.test.js"] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "impact", "jobs": { "test": true } }
```

A change under `docs/` selects nothing. `build` still runs, because the mode is `impact`, not `markdown`:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["docs/setup.txt"] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "impact", "jobs": { "test": false }, "reason": "no workspace affected" }
```

A Markdown-only change skips everything, `build` included:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["README.md", "docs/faq.md"] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "markdown", "jobs": { "test": false } }
```

A file that no job, `noImpact` or `alwaysRunPaths` glob places runs everything. ci-kit doesn't guess what an unmapped file affects:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["scripts/release.sh"] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "full", "jobs": { "test": true }, "reason": "outside any mapped path: scripts/release.sh" }
```

A pull request into `main`, a `fullBranches` branch, runs everything whatever it changes:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "main", "changedFiles": ["README.md"] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "full", "jobs": { "test": true }, "reason": "pull request into main" }
```

## 5. What CI result checks

CI result gets `toJSON(needs)`: each job's result and the plan job's outputs. It passes only when every job ran as the plan required. Here the plan selected `test`, but `test` was skipped, perhaps because someone edited its `if:`:

<!-- doctest: result ok=false -->
```json
{
  "context": { "event": "pull_request", "baseRef": "feature" },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "impact", "reason": "no workspace affected", "test": "true" } },
    "build": { "result": "success" },
    "test": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan: impact (no workspace affected).
ok   build: success (required)
FAIL test: skipped (required)
```

When the plan job itself fails, there is no plan to trust, so every job had to run:

<!-- doctest: result ok=false -->
```json
{
  "context": { "event": "pull_request", "baseRef": "feature" },
  "needs": {
    "changes": { "result": "failure" },
    "build": { "result": "success" },
    "test": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan (changes): failure; every job had to run.
ok   build: success (required)
FAIL test: skipped (required)
```

## 6. Make CI result the only required check

In a ruleset or branch protection, require **CI result** and nothing else. A required job that is skipped counts as passing on GitHub, so job-level required checks would let a skip through; CI result doesn't. Then list `.github/` in CODEOWNERS and require code-owner review, since the workflow file itself comes from the pull request. `ci-kit settings` reports whether those settings hold ([Settings check](../CLI.md#settings-check)).

## Agent checks

The [template](../../templates/.github/workflows/ci.yml) also has an `agents` job, an always-run job that uses three tools that work the same way (deterministic, no LLM):

- [agent-readiness-action](https://github.com/alipajand/agent-readiness-action) scores how ready the repository is for AI coding agents. With `context-audit`, it also audits the agent instruction files with its bundled [agent-context-doctor](https://github.com/alipajand/agent-context-doctor). Set `min-score` to the current score, and keep `max-score-drop: 0` on pull requests so no change lowers it. `context-fail-on: medium` fails on unsafe or contradictory instructions.
- [agent-pr-reviewer-lite](https://github.com/alipajand/agent-pr-reviewer-lite) annotates the files in a pull request that a human should review before merge. It's advisory in the template, and its config (`agent-pr-reviewer-lite.config.json`) is read from the base, so a pull request can't change its own review. To make it a gate, drop the `exit 0`.
- [agent-readiness-kit](https://github.com/alipajand/agent-readiness-kit) is the CLI behind the score. Run it locally (`ark audit`, `ark fix`) to see what's missing.

The reviewer installs from GitHub at a pinned commit. npm 12 refuses git dependencies unless `--allow-git=all` is passed, so the template passes it.

## When the wiring breaks

The linter catches the mistakes that would let a skip pass. Drop `if: always()` from the result job, and the judge would never run after a failure:

<!-- doctest: run exit=1 -->
```bash
sed -i.bak '/^    if: always()$/d' .github/workflows/ci.yml
ci-kit lint
```

<!-- doctest: output -->
```text
::error file=.github/workflows/ci.yml,line=60,title=ci-kit result-job::The result job's `if:` lacks `always()`, so a failed job skips the judge.
```

Next: [monorepos](monorepo.md), [release jobs](release-jobs.md), [trusted config](trusted-config.md) and [merge queues](merge-queues.md).
