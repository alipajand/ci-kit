# Trusted config

ci-kit's config decides which jobs a pull request may skip, so a pull request must not be able to edit the config that plans it. This guide shows how ci-kit validates the config, where it reads it from, and what happens on the pull request that adopts ci-kit, when the base has no config yet.

Every sample here runs in CI (`test/docs.test.mjs`) against `src/config.mjs`, `src/lint.mjs` and `src/plan.mjs`.

## A config is valid or nothing is skipped

Unknown keys are errors, so a typo can't silently turn a rule off:

<!-- doctest: config fails -->
```json
{
  "version": 1,
  "jobs": { "test": { "paths": ["src/**"] } },
  "noImpcat": ["docs/**"]
}
```

A job that selects nothing is an error, and so is a job listed twice:

<!-- doctest: config fails -->
```json
{
  "version": 1,
  "jobs": { "test": { "paths": [] } }
}
```

<!-- doctest: config fails -->
```json
{
  "version": 1,
  "jobs": { "test": { "paths": ["src/**"] } },
  "alwaysRun": ["test"]
}
```

A config error fails the plan step, so every planned job runs. CI result loads the same config, so it fails too, even when every job succeeded: an invalid config never passes. With `config-source: base`, a base config that can't be read (an API error, say) fails CI result the same way. That differs from a plan job that fails while CI result can still load a valid config (the plan's runner was lost, say): with `exactPlan` off (the default), CI result can then pass once every job has run and succeeded, unless something else fails it, such as a draft pull request or a merge conflict. With `exactPlan` on, a failed plan fails CI result even then. Either way, nothing ci-kit can't decide is ever skipped.

## Read the config from the base

On a `pull_request` run the checkout is the pull request's merge commit, config included. With `config-source: base`, the default from 2.0.0 (set it on both steps with a 1.x release), the plan and CI result read `.github/ci-kit.json` from the pull request's base commit instead, so a change to the config applies once it's merged, not to the pull request that makes it. A `merge_group` run reads the merge group's base commit when that config sets `mergeQueue` ([merge queues](merge-queues.md#planning-from-the-queues-changes)). Every other event reads the checkout, which is already the branch it runs for. The plan then never sees the pull request's own config, so validate it with the `lint` action, which reads the checkout. Run it in a job the result job `needs`, as the [adopting](adopting.md) workflow's `build` does: a broken config then fails lint, that job and CI result. Lint in a job CI result doesn't need blocks nothing unless its own check is required, and a broken config merged that way fails every later pull request's CI result.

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

Both steps must read the same source, or the plan and the judge could disagree about which jobs exist. `ci-kit lint` fails a workflow whose plan step reads the base's config and whose result step sets `config-source: workspace`, the pull request's own config (`config-source`). It reports the `workspace` opt-out on its own too (`workspace-config`), on the input's line:

<!-- doctest: workflow findings=config-source,workspace-config -->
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
          config-source: workspace
          needs: ${{ toJSON(needs) }}
```

The fix is to drop `config-source: workspace` from the result step, or to set `config-source: base` on it as [adopting](adopting.md) does. With a 1.x release, set `base` on both steps, since 1.x reads the checkout by default (lint reports a 1.x pin that omits the input, and asks for the input when the pin's commit is no release it knows, whatever the comment says), and pin both actions to a release from 1.4.0, the first with `config-source`: an older release ignores the setting and reads the pull request's config. A repository that wants the pull request's own config anyway sets `workspace` on both steps and keeps the `workspace-config` finding with `# ci-kit-ignore: workspace-config <reason>` on each input's line ([MIGRATING-2.0.md](../MIGRATING-2.0.md#keeping-the-pull-requests-own-config)).

## The pull request that adopts ci-kit

When the base has no config yet, there is nothing trusted to plan with. The plan runs everything, whatever the change:

<!-- doctest: plan -->
```json
{
  "event": "pull_request",
  "baseRef": "feature",
  "changedFiles": ["docs/setup.txt"],
  "untrusted": "no trusted config: .github/ci-kit.json isn't on the base yet"
}
```

<!-- doctest: plan-result -->
```json
{ "mode": "full", "jobs": { "test": true }, "reason": "no trusted config: .github/ci-kit.json isn't on the base yet" }
```

CI result then requires every job in `needs` to succeed, release jobs included, since nothing trusted says which branches are full. Adopt ci-kit with a pull request into the default branch, where the release jobs run anyway, and let other branches pick the config up from there. That `needs` check covers the jobs the workflow lists, not that the list is complete, so CI result also compares it with two inventories: the `needs` of this same job in the base's copy of the running workflow (trusted, from the base commit), and the jobs the checkout's config names (self-declared). A job either one has and `needs` lacks fails. With no trusted inventory (the workflow or the job is new), CI result says so, and `bootstrap: require-inventory` on the result step fails it.

## How the base is read

- The base commit (`pull_request.base.sha`) is read with git when the clone has it, and otherwise through the contents API, which needs `contents: read` (the default `token` input has it).
- A pull request that changes the config is planned and judged by the base's copy. The plan logs a notice, and the change applies once it's merged.
- Anything else that goes wrong (no base SHA in the event, an unreadable or invalid base config, an API error) fails the plan, so every job runs, and fails CI result.
- `--config-source` in the CLI has the same default, `base`, from 2.0.0.

`ci-kit lint` fails (`config-source`) when the plan and result steps read from different sources, and reports a step that sets `config-source: workspace` (`workspace-config`) on the input's line. A step that omits the input reads its pinned release's default, so lint reads the release from the pin's commit or an exact ci-kit release tag it knows, never from a comment: a 1.x release, or a pin whose comment claims one, is reported as the opt-out it is; a pin it can't tie to a release, a `# v2.0.0` comment on an unknown commit included, gets a `config-source` finding until the input is written; and a release before 1.4.0, which has no such input, is reported whatever the step says. A step or an input lint can't read with certainty (an expression, a flow `with:`, a `uses:` it can't tie to a step) is a finding too, not read as `base`. Lint reads the workflow's own steps, so a ci-kit step inside a composite action or a called reusable workflow isn't seen ([RULES.md](../../RULES.md), rule 27).

## What it doesn't cover

The workflow file itself comes from the pull request. A pull request can edit the result job. Protect `.github/` with CODEOWNERS and required code-owner review, and see [docs/TRUST_MODEL.md](../TRUST_MODEL.md) for what has to enforce policy from outside the workflow.
