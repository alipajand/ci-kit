# Merge queues

With a merge queue, GitHub tests each pull request merged onto the queue's tip before it lands, in a `merge_group` run. ci-kit plans every job on `merge_group`: the queue's commit isn't the one the pull request tested, so no planned or always-run job may be skipped there. Release jobs are the exception. CI result requires them only on a ready pull request into a `fullBranches` branch, so on the queue a skipped release job still passes. To require a job on the queued commit, list it in `jobs` or `alwaysRun`, not in `release.jobs`.

Every sample here runs in CI (`test/docs.test.mjs`) against `src/lint.mjs`, `src/plan.mjs` and `src/result.mjs`.

## The config

Nothing in the config is specific to merge queues:

<!-- doctest: config -->
```json
{
  "workflow": ".github/workflows/ci.yml",
  "fullBranches": ["main"],
  "jobs": { "test": { "paths": ["src/**", "test/**", "package.json", "package-lock.json"] } },
  "alwaysRun": ["build"],
  "noImpact": ["docs/**"],
  "markdownOnly": true
}
```

## The workflow

Add the `merge_group` trigger. The draft guard (`github.event.pull_request.draft != true`) holds on `merge_group`, which has no pull request, and the concurrency group falls back to the commit, so queued runs don't cancel each other:

<!-- doctest: workflow -->
```yaml
name: CI

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, converted_to_draft]
  merge_group:
    types: [checks_requested]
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
        uses: alipajand/ci-kit/plan@0000000000000000000000000000000000000000 # v1.4.1 or later: replace with the release commit SHA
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
      - uses: alipajand/ci-kit/result@0000000000000000000000000000000000000000 # v1.4.1 or later: replace with the release commit SHA
        with:
          config-source: base
          needs: ${{ toJSON(needs) }}
```

Pin `plan` and `result` to a release from 1.4.0, as in [adopting](adopting.md): `config-source` is new in 1.4.0.

Require **CI result** in the ruleset that turns on the merge queue, as for pull requests. GitHub then waits for it on the queue's commit too.

## What the plan does

Every job, whatever the queue's commit changes:

<!-- doctest: plan -->
```json
{ "event": "merge_group", "changedFiles": ["README.md"] }
```

<!-- doctest: plan-result -->
```json
{ "mode": "full", "jobs": { "test": true }, "reason": "merge_group event" }
```

## A plan that tries to skip

CI result checks the plan's outputs against the event. A plan that claims `impact` on a `merge_group` run is unusable, so every job had to run:

<!-- doctest: result ok=false -->
```json
{
  "context": { "event": "merge_group" },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "impact", "reason": "no workspace affected", "test": "false" } },
    "build": { "result": "success" },
    "test": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan: unusable (mode impact for an event that must run every job); every job had to run.
ok   build: success (required)
FAIL test: skipped (required)
```

With every job run, the same verdict passes:

<!-- doctest: result -->
```json
{
  "context": { "event": "merge_group" },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "full", "reason": "merge_group event", "test": "true" } },
    "build": { "result": "success" },
    "test": { "result": "success" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan: full (merge_group event).
ok   build: success (required)
ok   test: success (required)
```

## Lint

With the CLI installed, as in [adopting](adopting.md#3-lint-it) (`npx --no ci-kit lint` runs it from the project):

<!-- doctest: run -->
```bash
ci-kit lint
```

<!-- doctest: output -->
```text
ci-kit lint: no findings.
```
