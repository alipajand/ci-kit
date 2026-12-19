# Monorepos: jobs by workspace

In a repository with JavaScript workspaces (npm, pnpm, Yarn or Bun), ci-kit maps jobs to workspaces instead of paths. A change to a workspace affects that workspace and every workspace that depends on it, transitively, so a change to a shared package runs the tests of the apps that use it.

Every sample here runs in CI (`test/docs.test.mjs`): the repository below is written to disk, its workspaces are read the way the plan action reads them, and each plan is computed by `src/plan.mjs`.

## The repository

Two apps and two shared packages. `web` uses both packages, and `api` uses `money`:

<!-- doctest: repo -->
```json
{
  "package.json": { "name": "shop", "private": true, "workspaces": ["apps/*", "packages/*"] },
  "apps/web/package.json": { "name": "web", "dependencies": { "ui": "*", "money": "*" } },
  "apps/api/package.json": { "name": "api", "dependencies": { "money": "workspace:*" } },
  "packages/ui/package.json": { "name": "ui" },
  "packages/money/package.json": { "name": "money" }
}
```

A workspace is a directory matched by a `workspaces` glob that holds a `package.json` with a `name`. A dependency on another workspace counts whatever its version says (`*`, `workspace:*`, a range), in `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies`.

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "workflow": ".github/workflows/ci.yml",
  "fullBranches": ["main"],
  "workspaces": ["apps/*", "packages/*"],
  "jobs": {
    "test-api": { "workspaces": ["api"] },
    "test-web": { "workspaces": ["web"] },
    "test-packages": { "workspaces": ["*"] },
    "migrations": { "paths": ["db/migrations/**"] }
  },
  "workspaceInputs": { "api": ["db/**"] },
  "noImpact": ["docs/**", "*.md"],
  "alwaysRun": ["build"]
}
```

- `test-api` and `test-web` run when their workspace is affected.
- `test-packages` claims `"*"`: it runs when an affected workspace isn't named by any other job, here `ui` or `money`. Only one job may claim `"*"`.
- `workspaceInputs` adds files outside a workspace's directory that affect it: the `db/` schema affects `api`.
- `migrations` is selected by path, as in a single-package repository.

## What a change selects

A change to `money` affects `money`, then `api` and `web`, which depend on it:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["packages/money/src/round.js"] }
```

<!-- doctest: plan-result -->
```json
{
  "mode": "impact",
  "jobs": { "test-api": true, "test-web": true, "test-packages": true, "migrations": false },
  "reason": "affects api, money, web"
}
```

A change to `ui` affects only `web`, its one dependent:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["packages/ui/src/button.js"] }
```

<!-- doctest: plan-result -->
```json
{
  "mode": "impact",
  "jobs": { "test-api": false, "test-web": true, "test-packages": true, "migrations": false },
  "reason": "affects ui, web"
}
```

A change to an app affects that app alone. Nothing depends on an app:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["apps/api/src/orders.js"] }
```

<!-- doctest: plan-result -->
```json
{
  "mode": "impact",
  "jobs": { "test-api": true, "test-web": false, "test-packages": false, "migrations": false },
  "reason": "affects api"
}
```

A new migration selects `migrations` by path and `api` through its workspace input:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["db/migrations/0042_orders.sql"] }
```

<!-- doctest: plan-result -->
```json
{
  "mode": "impact",
  "jobs": { "test-api": true, "test-web": false, "test-packages": false, "migrations": true },
  "reason": "affects api"
}
```

A file outside every workspace, path and `noImpact` glob runs everything:

<!-- doctest: plan -->
```json
{ "event": "pull_request", "baseRef": "feature", "changedFiles": ["tools/seed.sh", "apps/web/src/app.js"] }
```

<!-- doctest: plan-result -->
```json
{
  "mode": "full",
  "jobs": { "test-api": true, "test-web": true, "test-packages": true, "migrations": true },
  "reason": "outside any mapped path: tools/seed.sh"
}
```

## A pull request can only add impact

On a pull request the plan action reads the workspace graph from the pull request's checkout and from its base commit, and uses the owners and dependents from both. A pull request's own manifests can add impact but never remove it. The samples above read one graph, the checkout's.

## Why a path selects what it does

`ci-kit explain <path>` answers the same question for one path, from your clone: which workspaces own it, the chain of dependencies from them to each dependent, with the file and line each edge comes from, and the jobs a pull request that changes only that path selects, and why. It simulates that change at one commit, `HEAD` (`--ref` picks another), with the plan's own planner. A real pull request's plan can select more: it also reads the base's graph, so one that removes `api`'s dependency on `money` while changing `money` still runs `test-api`, and it plans every file the pull request changes. A directory stands for every file git tracks below it. The sample first commits the example repository, since `explain` reads the graph from git; `tail` drops the first line, which names the commit:

<!-- doctest: run -->
```bash
git init -q && git add -A && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m init
ci-kit explain packages/money | tail -n +2
```

<!-- doctest: output -->
```text
owner money: workspace at packages/money (packages/money/package.json), 1 of its file(s)
mode impact: affects api, money, web
affected api: depends on money (build, manifest edge, apps/api/package.json:4); chain money → api
affected money: owns packages/money/package.json
affected web: depends on money (build, manifest edge, apps/web/package.json:5); chain money → web
job test-api: runs (affected workspace(s) api)
job test-web: runs (affected workspace(s) web)
job test-packages: runs (affected workspace(s) money (through "*"))
job migrations: skipped (nothing it selects changed)
always-run build: not selected by the plan (docs/CONFIGURATION.md, Modes, says when it runs)
```

`--json` prints the same explanation as a `ci-kit.explain-path/v1` document ([CLI reference](../CLI.md#onboarding-commands)).

## Wiring

Each workspace job is wired like any planned job: an output on the plan job, and an `if:` that runs it unless the plan succeeded and said `false`. See [adopting](adopting.md) for a complete workflow, and the [template](../../templates/.github/workflows/ci.yml), which uses this same layout.
