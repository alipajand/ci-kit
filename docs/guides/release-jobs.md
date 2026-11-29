# Release jobs and manual runs

Some jobs are too slow or too costly for every pull request: an end-to-end suite, a visual diff, a release gate. ci-kit calls them release jobs. They are required on a ready pull request into a `fullBranches` branch and optional everywhere else. A manual entry point (`workflow_dispatch`) can run some of them on demand.

Every sample here runs in CI (`test/docs.test.mjs`): the config is loaded by `src/config.mjs`, and each verdict is the one `src/result.mjs` gives.

## The config

<!-- doctest: config -->
```json
{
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

A release job doesn't read the plan. It runs on its own condition, after the jobs it builds on:

- `e2e` sets `needs: build` and `if: ${{ !cancelled() && needs.build.result == 'success' && ((github.event_name == 'pull_request' && github.base_ref == 'main') || github.event_name == 'workflow_dispatch') }}`.
- `visual` is the same without the `workflow_dispatch` part.

The result job needs them like any other job. The [template](../../templates/.github/workflows/ci.yml) has a complete `e2e` job.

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
