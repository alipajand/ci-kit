# Release jobs and manual runs

Some jobs are too slow or too costly for every pull request: an end-to-end suite, a visual diff, a release gate. ci-kit calls them release jobs. They are required on a ready pull request into a `fullBranches` branch and optional everywhere else. A manual entry point (`workflow_dispatch`) can run some of them on demand.

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "workflow": ".github/workflows/ci.yml",
  "fullBranches": ["main"],
  "jobs": { "test": { "paths": ["src/**", "test/**"] } },
  "alwaysRun": ["build"],
  "release": { "jobs": ["e2e", "visual"] },
  "manual": { "event": "workflow_dispatch", "jobs": ["e2e"], "pinnedSha": true }
}
```

A job can be in only one of `jobs`, `alwaysRun` and `release.jobs`. `manual.jobs` must name release jobs.

## Wiring

A release job doesn't read the plan. It runs on its own condition, after the jobs it builds on. The manual entry point needs three pieces: a `workflow_dispatch` trigger with a `sha` input, a release job whose condition includes `workflow_dispatch`, and the result step passing that input as `sha`. `ci-kit generate` writes all three from the config ([workflow generation](../CLI.md#workflow-generation)). The complete workflow:

<!-- doctest: workflow -->
```yaml
name: CI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      sha:
        description: The commit to test, the tip of the branch the run starts on
        required: true
        type: string

permissions:
  contents: read

concurrency:
  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.event_name == 'workflow_dispatch' && format('manual-{0}', github.run_id) || github.sha }}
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
        uses: alipajand/ci-kit/plan@v2.1.0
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

  e2e:
    needs: build
    if: ${{ !cancelled() && needs.build.result == 'success' && ((github.event_name == 'pull_request' && github.base_ref == 'main') || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')) }}
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: npm ci && npm run e2e

  visual:
    needs: build
    if: ${{ !cancelled() && needs.build.result == 'success' && github.event_name == 'pull_request' && github.base_ref == 'main' }}
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: npm ci && npm run visual

  result:
    name: CI result
    if: always()
    needs: [changes, build, test, e2e, visual]
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: alipajand/ci-kit/result@v2.1.0
        with:
          config-source: base
          needs: ${{ toJSON(needs) }}
          sha: ${{ inputs.sha }} # empty on every other event
```

- `e2e` runs on a pull request into `main` and on a manual run from `main`; `visual` only on a pull request into `main`.
- A manual run from another branch skips `e2e`, so its CI result fails. That is on purpose. Its check lands on the commit it tested, under the name a pull request's required check matches, and GitHub can't tell the two apart. A passing manual verdict (with `visual` skipped) on an open pull request's head would stand in for that pull request's, which requires `visual`. A feature branch's tip is exactly such a head. With more than one full branch, a full branch's tip can head a pull request too (a promotion from `release` into `main`, say): don't start a manual run from a branch while a pull request from it into another full branch is open.
- Each manual run is its own concurrency group (`manual-<run id>`), so it never cancels, or replaces while pending, a push run for the same commit.
- The result job needs both, like any other job.
- `sha` is empty on every other event, and CI result reads it only on a manual run.

To start a manual run, pick the full branch whose tip is the commit you want tested, and pass that commit's full SHA: in the Actions tab ("Run workflow"), or with `gh workflow run ci.yml --ref main -f sha=<full commit SHA>`.

The run checks out the tip of `--ref` (`GITHUB_SHA`). If the branch moved between choosing the SHA and the run starting, the two differ and CI result fails: the run didn't test the commit it was asked to.

## On a pull request into a feature branch

The release jobs are optional: skipped is fine.

<!-- doctest: result -->
```json
{
  "context": { "event": "pull_request", "baseRef": "feature" },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "impact", "reason": "no workspace affected", "test": "true" } },
    "build": { "result": "success" },
    "test": { "result": "success" },
    "e2e": { "result": "skipped" },
    "visual": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan: impact (no workspace affected).
ok   build: success (required)
ok   test: success (required)
ok   e2e: skipped (not needed)
ok   visual: skipped (not needed)
```

## On a pull request into main

The plan is `full`, and every release job is required. A skipped `e2e` fails CI result:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "main", "changedFiles": ["src/checkout.js"] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "full", "jobs": { "test": true }, "reason": "pull request into main" }
```

<!-- doctest: result ok=false -->
```json
{
  "context": { "event": "pull_request", "baseRef": "main" },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "full", "reason": "pull request into main", "test": "true" } },
    "build": { "result": "success" },
    "test": { "result": "success" },
    "e2e": { "result": "skipped" },
    "visual": { "result": "success" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan: full (pull request into main).
ok   build: success (required)
ok   test: success (required)
FAIL e2e: skipped (required)
ok   visual: success (required)
```

A push to `main` after the merge plans every job too. The release jobs stay optional there: they ran on the pull request.

## A manual run

`workflow_dispatch` plans everything. It runs the release jobs `manual.jobs` names, and the others must be skipped:

<!-- doctest: plan -->
```json
{ "event": "workflow_dispatch", "changedFiles": [] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "full", "jobs": { "test": true }, "reason": "workflow_dispatch event" }
```

With `pinnedSha`, the run takes a `sha` input, passed to CI result's `sha`. CI result fails unless it's a full commit SHA and the commit the run checked out (`runSha`, `GITHUB_SHA`), so a manual run can't report a pass for a commit it didn't test:

<!-- doctest: result -->
```json
{
  "context": {
    "event": "workflow_dispatch",
    "sha": "1f9d5db08b054abc947f4b5dbdce65edef013b40",
    "runSha": "1f9d5db08b054abc947f4b5dbdce65edef013b40"
  },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "full", "reason": "workflow_dispatch event", "test": "true" } },
    "build": { "result": "success" },
    "test": { "result": "success" },
    "e2e": { "result": "success" },
    "visual": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
Manual run on 1f9d5db08b054abc947f4b5dbdce65edef013b40.
Plan: full (workflow_dispatch event).
ok   build: success (required)
ok   test: success (required)
ok   e2e: success (required, manual run)
skip visual: skipped (a manual run skips it)
```

An input that isn't a SHA fails, and CI result doesn't print it, since it would land in the log:

<!-- doctest: result ok=false -->
```json
{
  "context": { "event": "workflow_dispatch", "sha": "main", "runSha": "1f9d5db08b054abc947f4b5dbdce65edef013b40" },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "full", "reason": "workflow_dispatch event", "test": "true" } },
    "build": { "result": "success" },
    "test": { "result": "success" },
    "e2e": { "result": "success" },
    "visual": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
FAIL manual run: the sha input isn't a full 40-character lowercase commit SHA.
Plan: full (workflow_dispatch event).
ok   build: success (required)
ok   test: success (required)
ok   e2e: success (required, manual run)
skip visual: skipped (a manual run skips it)
```
