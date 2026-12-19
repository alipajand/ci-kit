# Merge queues

With a merge queue, GitHub tests each pull request merged onto the queue's tip before it lands, in a `merge_group` run. By default ci-kit plans every job on `merge_group`: the queue's commit isn't the one the pull request tested, so no planned or always-run job may be skipped there. From 1.5.0, `mergeQueue: { "plan": "impact" }` in the base's config plans a merge group from its own changes instead ([below](#planning-from-the-queues-changes)). Release jobs are the exception. CI result requires them only on a ready pull request into a `fullBranches` branch, so on the queue a skipped release job still passes. To require a job on the queued commit, list it in `jobs` or `alwaysRun`, not in `release.jobs`.

Every sample here runs in CI (`test/docs.test.mjs`) against `src/lint.mjs`, `src/plan.mjs` and `src/result.mjs`.

## The config

Without `mergeQueue`, nothing in the config is specific to merge queues:

<!-- doctest: config -->
```json
{
  "version": 1,
  "workflow": ".github/workflows/ci.yml",
  "fullBranches": ["main"],
  "jobs": { "test": { "paths": ["src/**", "test/**", "package.json", "package-lock.json"] } },
  "alwaysRun": ["build"],
  "noImpact": ["docs/**"],
  "markdownOnly": true
}
```

## The workflow

Add the `merge_group` trigger. The draft guard (`github.event.pull_request.draft != true`) holds on `merge_group`, which has no pull request, and the concurrency group falls back to the commit, so queued runs don't cancel each other. GitHub keeps one pending run per concurrency group, even without `cancel-in-progress`, so a group every merge group shares (`${{ github.workflow }}`, or `github.head_ref`, which is empty there) would let one queued run replace another; `ci-kit lint` fails it (`merge-queue`):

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

## Planning from the queue's changes

With `mergeQueue: { "plan": "impact" }`, a merge group is planned like a ready pull request: from its base commit (`merge_group.base_sha`, the target branch's tip) to its head (`merge_group.head_sha`). The diff holds every pull request queued ahead of this one as well as its own. The plan and the judge read the config from that base commit, so both need `config-source: base`, as in the workflow above, and the plan's checkout needs the base commit (`fetch-depth: 0`). A merge group into one of `fullBranches` still runs every job, so this config has none:

<!-- doctest: config -->
```json
{
  "version": 1,
  "workflow": ".github/workflows/ci.yml",
  "fullBranches": [],
  "jobs": { "test": { "paths": ["src/**", "test/**", "package.json", "package-lock.json"] } },
  "alwaysRun": ["build"],
  "noImpact": ["docs/**"],
  "markdownOnly": true,
  "mergeQueue": { "plan": "impact" }
}
```

The planner decides whether the merge group may be scoped (`queue`) from the base's config, the event and its own checkout. Here it may, and a change under `docs/` selects no planned job:

<!-- doctest: plan -->
```json
{ "event": "merge_group", "changedFiles": ["docs/setup.txt"], "queue": { "impact": true, "why": "" } }
```

<!-- doctest: plan-result -->
```json
{ "mode": "impact", "jobs": { "test": false }, "reason": "no workspace affected" }
```

When it may not, every job runs and the reason says why. These plan every job: a `mergeQueue` key only in the queued pull request's copy of the config, `config-source: workspace`, a base or head SHA that isn't a full commit SHA, a target that isn't a plain branch, a run or checkout on another commit than the head, a base commit or config that can't be read, or a base the clone can't diff. A merge group carries no labels, so `fullLabels` doesn't apply.

<!-- doctest: plan -->
```json
{ "event": "merge_group", "changedFiles": ["docs/setup.txt"], "queue": { "impact": false, "why": "the run's commit isn't the merge group's head" } }
```

<!-- doctest: plan-result -->
```json
{ "mode": "full", "jobs": { "test": true }, "reason": "merge_group event (the run's commit isn't the merge group's head)" }
```

CI result decides the same from its own config, the event and the run's commit. With all of them in order, an `impact` plan is judged as on a pull request:

<!-- doctest: result -->
```json
{
  "context": {
    "event": "merge_group",
    "mergeGroup": { "baseSha": "1111111111111111111111111111111111111111", "headSha": "2222222222222222222222222222222222222222", "baseRef": "main" },
    "runSha": "2222222222222222222222222222222222222222",
    "configOrigin": "base"
  },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "impact", "reason": "no workspace affected", "test": "false" } },
    "build": { "result": "success" },
    "test": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan: impact (no workspace affected).
ok   build: success (required)
ok   test: skipped (not needed)
```

Judged with a config read from the checkout, the same plan is unusable:

<!-- doctest: result ok=false -->
```json
{
  "context": {
    "event": "merge_group",
    "mergeGroup": { "baseSha": "1111111111111111111111111111111111111111", "headSha": "2222222222222222222222222222222222222222", "baseRef": "main" },
    "runSha": "2222222222222222222222222222222222222222",
    "configOrigin": "workspace"
  },
  "needs": {
    "changes": { "result": "success", "outputs": { "mode": "impact", "reason": "no workspace affected", "test": "false" } },
    "build": { "result": "success" },
    "test": { "result": "skipped" }
  }
}
```

<!-- doctest: verdict -->
```text
Plan: unusable (mode impact for an event that must run every job (mergeQueue applies only to the base commit's config, read with config-source: base)); every job had to run.
ok   build: success (required)
FAIL test: skipped (required)
```

Nothing from an earlier run counts: a merge group that GitHub rebuilds, or that holds a tree that passed before, is planned and judged from its own diff again. With `plan-evidence: recompute`, CI result also replans the merge group from its own checkout, which then needs `fetch-depth: 0` too.

The rest follows the pull request rules, and fails closed:

- The plan reads the workspace and component graphs at the base too, as on a pull request.
- A merge group can't opt itself in: a `mergeQueue` key only in the queued pull request's copy of the config plans every job.
- Every job runs when anything doesn't check out: a base or head SHA that isn't a full commit SHA, a target that isn't a plain branch, a run or checkout on another commit than the head, a base commit or config that can't be read, or a base the clone can't diff.
- `fullLabels` doesn't apply: a merge group carries no labels.

## Lint

`ci-kit lint` checks the wiring (`merge-queue`): a workflow triggered by `merge_group` must give each merge group its own concurrency group (lint evaluates the group's expressions as they would run on `merge_group`, and fails one that is the same for every merge group or that it can't evaluate or read for certain), and a config with `mergeQueue` impact needs the trigger and `config-source: base`. The [protected verifier](../VERIFIER.md) runs only after `pull_request` runs and posts no check on a merge group, so require CI result in the ruleset that turns the merge queue on.

With the CLI installed, as in [adopting](adopting.md#3-lint-it) (`npx --no ci-kit lint` runs it from the project):

<!-- doctest: run -->
```bash
ci-kit lint
```

<!-- doctest: output -->
```text
ci-kit lint: no findings.
```
