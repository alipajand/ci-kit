# GitHub Actions integration

How ci-kit's actions fit into a workflow: what each one does, how the jobs are wired, what the plan's evidence lets the judge check, and what CI result requires. [CONFIGURATION.md](CONFIGURATION.md) has the config keys and modes, [RULES.md](../RULES.md) the workflow rules `ci-kit lint` checks, and the [starter workflow](../templates/.github/workflows/ci.yml) all of it wired.

## The actions

Pin every action to the same release, `alipajand/ci-kit/<action>@v2.0.0` or its commit SHA ([pinning](INSTALL.md#pinning-release-tags-or-shas)): plan and result read each other's outputs.

| Action                  | What it does                                                                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci-kit/plan`           | Reads the change, prints a plan: a `mode`, a `reason`, and `jobs` (planned job id → true/false).                                                                                                                                                              |
| `ci-kit/result`         | Judges `toJSON(needs)` against the plan and fails unless every job ran as required. This is the one required check.                                                                                                                                           |
| `ci-kit/merge-conflict` | Asks GitHub whether the pull request conflicts with its base, polling while `mergeable` is still being computed.                                                                                                                                              |
| `ci-kit/lint`           | Checks the repository's workflows against the rules in RULES.md, and checks the config against the planned workflow.                                                                                                                                          |
| `ci-kit/policy`         | Reports whether the branch rules, CODEOWNERS, the workflows and the config hold what CI result relies on ([Policy check](CLI.md#policy-check)). Read-only; a check it can't read is unknown and fails the step.                                               |
| `ci-kit/verify`         | The protected verifier. Runs after CI from the default branch, judges the run against the base's policy through the API, and posts the `ci-kit verify` check run. Not independently trusted until set up as [VERIFIER_SETUP.md](VERIFIER_SETUP.md) describes. |

<!-- doctest: skip diagram: how the actions fit together in a workflow -->
```mermaid
flowchart LR
  change["Pull request, push or merge group"] --> plan["ci-kit/plan: mode and jobs"]
  plan --> jobs["Planned jobs run or skip"]
  plan --> result["ci-kit/result: CI result, the one required check"]
  jobs --> result
  result -. "after the run, optional" .-> verify["ci-kit/verify: the protected verifier"]
```

## Why actions, not a reusable workflow

A reusable workflow renames every check to `caller / job`, which breaks required-check names, and it hides the job graph from the repository using it. With actions, each repository keeps its own `ci.yml`, its own job names and its own steps. ci-kit owns only the decisions: what to run, and whether the run is good enough to merge.

## Wiring the workflow

`ci-kit init` writes a workflow wired this way, and `ci-kit lint` checks each rule:

- the plan job exposes `mode` and one output per planned job: `<job>: ${{ fromJSON(steps.plan.outputs.jobs)['<job>'] }}`;
- a planned job `needs` the plan job and runs `if: ${{ !cancelled() && (needs.changes.result != 'success' || needs.changes.outputs.<job> != 'false') }}`. This is fail-open: a failed or skipped plan runs the job;
- an always-run job skips only on a Markdown-only plan: `needs.changes.result != 'success' || needs.changes.outputs.mode != 'markdown'`;
- the result job runs `if: always()`, `needs` every other job, and passes `needs: ${{ toJSON(needs) }}` to `ci-kit/result`;
- nothing but `actions/checkout` runs in the plan job before `ci-kit/plan`, so no pull request code can change what the plan reads ([RULES.md](../RULES.md) rule 29);
- the plan and result steps read the config from the same source: `config-source: base`, the default from 2.0.0, plans and judges a pull request with its base branch's config ([trusted config](guides/trusted-config.md)). `ci-kit lint` reports a step that sets `workspace`.

Then make **CI result** the only required check of each protected branch, and remove the job-level required checks, because a skipped job counts as passing. List `.github/` (the workflows and `ci-kit.json`) and the agent instruction files in CODEOWNERS, and turn on **Require review from Code Owners**: `config-source: base` keeps a pull request from editing its config, but the workflow file itself still comes from the pull request. A draft profile needs one more guard on its jobs ([draft profiles](CONFIGURATION.md#draft-profiles)).

## Plan evidence

The plan step also writes `evidence`: canonical JSON of what it saw and decided (the run, the workflow, the event, the commit it checked out and compared, the pull request's base and head, the config's origin and `sha256` digest, the step that wrote it (`producer`: the job, the run attempt, the step id and the action; since 1.7.0, and optional in the v1 contract, so a 1.6.0 plan's evidence has none), a digest of the changed files, the mode and the jobs), and `evidence-digest`. The same inputs always give the same bytes. Forward it as a plan job output (`evidence: ${{ steps.plan.outputs.evidence }}`) and set `plan-evidence` on `ci-kit/result`:

| `plan-evidence`     | The judge checks                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `off` (the default) | The outputs fit the event, as in 1.3                                                                                                                                                                                                                                                                                                 |
| `verify`            | Also that the evidence is present, canonical, and names this run, workflow, commit, pull request, ci-kit version and config, and agrees with the outputs. When it names its `producer`, that it is whole, names the config's `planJob`, and is of this run attempt or an earlier one; evidence without one is read as 1.6.0 wrote it |
| `recompute`         | Also that its own plan, from its own checkout and config, selects nothing the plan skipped, over the same changed files. The result job then needs the full tree and enough history for the comparison (`fetch-depth: 2` or more)                                                                                                    |

A plan that fails a check is unusable: every planned job must have succeeded, and with `exactPlan` CI result fails. `ci-kit lint` fails (`plan-evidence`) when the result step checks evidence the plan job doesn't forward. The template uses `recompute`; the default is `off`.

`plan-authenticity: api` (1.7.0; with `verify` or `recompute`, and `actions: read` on the result job, plus `contents: read` when its checkout doesn't hold the run's commit) also checks where the evidence came from. The judge reads the workflow file this run executed (`GITHUB_WORKFLOW_REF` at `GITHUB_WORKFLOW_SHA`) and the run's jobs from the API, and requires:

- a plan job that does nothing but check out and plan ([RULES.md](../RULES.md) rule 29; no `# ci-kit-ignore` counts here), whose `evidence` output is the plan step's own, and a result step that takes `needs: ${{ toJSON(needs) }}` and runs the same ci-kit as the plan step: the same `<owner>/ci-kit/<name>@<ref>`, or `$/<name>` in both, never `./<name>`, which runs whatever the job's checkout holds. The result step must be the ci-kit result action itself: the Marketplace wrapper fails on `api`, and `ci-kit result` in a `run:` step isn't found;
- evidence whose `producer` names that job, that step and that action. Evidence without one (from a plan before 1.7.0) is unusable here: `api` never falls back to `off`;
- one record of the plan job in this run, completed and successful on the run's commit, of the attempt the evidence names, whose steps as GitHub ran them are the workflow's (`Set up job`, checkout, the plan, their `Post` steps, `Complete job`).

Anything it can't read or match, an API error or a job listing shorter than the API's count included, makes the plan unusable. The default is `off`, and the template leaves it off; ci-kit's own CI turns it on. An `actions/attest` attestation of the evidence is optional and ci-kit doesn't read one.

With `plan-evidence` on, upgrading or rolling back the plan or result action alone isn't supported. Upgrade or roll back both together, preferably pinned to the same immutable commit SHA. The judge requires the evidence's ci-kit version to exactly match its own (since 1.6.0, when evidence began), so a plan and a result of different releases make the plan unusable and every job is required: never fewer. `producer` adds nothing to that: with `plan-authenticity` off, evidence without it is read as before, and only `api` requires it. [COMPATIBILITY.md](COMPATIBILITY.md#plan-evidence-across-releases) lists each pair.

`verify` and `recompute` are consistency checks, and `api` checks provenance inside the run. `verify` checks identity and agreement: it catches a plan made from another config, or from another run or commit. A plan step that was replaced or fed other inputs can still write evidence that is consistent with this run, and `verify` accepts it; `recompute` checks coverage and catches such a plan when it selects less than the judge's own. None of them proves a trusted planner ran: on a pull request the result step, and the choice to check authenticity at all, are part of the same workflow the pull request can edit. [TRUST_MODEL.md](TRUST_MODEL.md) covers what has to enforce policy from outside it.

## Run evidence

With `run-evidence: write` (1.7.0; default `off`), CI result also records its verdict as run evidence, `ci-kit.evidence/v1` ([schema](../schema/ci-kit.evidence.v1.json)): canonical JSON naming the repository (name and numeric id), the run and attempt, the event, the commit and its base, the workflow file (path, ref, commit and git blob id), the config it used (source and SHA-256 digest), the plan as it received it, every job's result and the verdict, with a digest over the whole. It writes the file (`run-evidence-path`, default `ci-kit-evidence.json` in `RUNNER_TEMP`) and the `run-evidence`, `run-evidence-digest` and `run-evidence-path` outputs; identical inputs give identical bytes. A run whose evidence can't be written (a run value missing, the workflow file unreadable) fails.

`run-evidence: write` also binds the verdict to the plan's config: the plan job must forward its `evidence` output (`ci-kit lint` checks, rule `plan-evidence`), and a plan whose config digest isn't the judge's, or that reports none, is unusable, so every planned job must have succeeded. The plan's evidence has carried its config digest since 1.6.0; a plan from an earlier release reports none.

`ci-kit verify-evidence <evidence.json> --repo <owner/name> --sha <sha>` checks a saved file offline ([CLI.md](CLI.md#run-evidence)). That is a consistency check: anyone can write a consistent file. For who wrote it, attest the file with `actions/attest`; ci-kit signs nothing ([TRUST_MODEL.md](TRUST_MODEL.md#run-evidence)).

## Merge queues

By default a `merge_group` run plans every job; `mergeQueue: { "plan": "impact" }` in the base's config plans it from its own changes. `ci-kit lint` checks the wiring (`merge-queue`). The [merge queue guide](guides/merge-queues.md) has the rules and a full workflow. The protected verifier runs only after `pull_request` runs and posts no check on a merge group, so require CI result in the ruleset that turns the merge queue on.

## What CI result requires

- **Plan job**: if it didn't succeed, or its outputs don't fit the event, or, with `plan-evidence` on, its evidence doesn't match the run or doesn't cover the judge's own plan, or, with `plan-authenticity: api`, didn't come from the plan step of this run's plan job, or, with `run-evidence: write`, reports a config digest other than the judge's or none, there is no usable plan and every planned job is required. A plan doesn't fit when it uses a skipping mode on a full branch, a skipping mode on a pull request with a `fullLabels` label, a skipping mode on any other event except a merge group that the judge's own base config and event let it scope ([merge queues](#merge-queues)), or `remerge`, which is disabled since 1.3.2.
- **Always-run jobs**: success, except on a `markdown` plan or a draft.
- **Planned jobs**: success when the plan says true. A job the plan didn't need may be skipped or succeed. With no usable plan, all of them are required. If `exactPlan` is enabled, an unusable plan fails the result even if every job succeeded, and a deselected planned job must report `skipped`. This option covers the plan and the `jobs` group.
- **Release jobs**: success on a ready pull request into a full branch; elsewhere skipped or success. On a manual run, `manual.jobs` must succeed and the other release jobs must be skipped.
- **Any other job in `needs`**: success.
- A `draft` or `conflict` plan always fails. On a draft with a [draft profile](CONFIGURATION.md#draft-profiles), the profile jobs are required when the plan is usable, and a line reports how they went.
- **No trusted config** (`config-source: base` and the base has none): every job in `needs` must succeed, every job the base's copy of this workflow made this job need must be in `needs`, every job the checkout's config names must be in `needs`, and a draft or a `draft`/`conflict` plan fails. With `bootstrap: require-inventory`, a run with no trusted inventory fails too.
- With `config-source: base`, a base config that can't be read or parsed fails the result.
- With `run-evidence: write`, a verdict whose [run evidence](#run-evidence) can't be written fails.

It prints one line per job (`ok`, `FAIL`) and a summary table.

Since 1.7.0 the summary also has a **Diagnostics** section when something needs attention: each item names a class, the job, what happened and one "What to do" line. The classes are `unusable-plan` (each problem that discarded the plan is listed), `wiring` (a job missing from the result job's `needs`, a planned job whose guard skipped it when the plan job didn't succeed, a job that ran although `exactPlan` deselected it, a release job a manual run ran outside `manual.jobs`, the manual run's `sha` input), `failure`, `cancellation`, `timeout`, `required-skipped` (a usable plan required the job and something skipped it, or the plan job succeeded but CI result rejected its plan), `conflict` and `draft`. The diagnostics are worked out after the verdict, from the same `needs`, plan and config, and never change it: an error in them leaves the verdict, the log and the exit code as they were and adds a note. In the action a timeout reads as a `failure`, because `needs` reports it so; `ci-kit diagnose --run-id` tells them apart through the jobs API. No log is read.

## Protected verifier

On a pull request, CI result is a step of the pull request's own workflow. The optional protected verifier, `ci-kit/verify`, runs after each CI run from the default branch, judges it against the base's policy through the API and posts the **ci-kit verify** check. It is not independently trusted until set up with its own GitHub App as [VERIFIER_SETUP.md](VERIFIER_SETUP.md) describes. [VERIFIER.md](VERIFIER.md) lists what it checks, and [TRUST_MODEL.md](TRUST_MODEL.md#protected-verifier) what a passing check guarantees.
