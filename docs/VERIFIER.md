# The protected verifier

What the `ci-kit/verify` action checks, when it fails, and its inputs. [VERIFIER_SETUP.md](VERIFIER_SETUP.md) sets it up, and [TRUST_MODEL.md](TRUST_MODEL.md) says what a passing check does and doesn't guarantee.

Under `pull_request`, GitHub runs the pull request's own copy of the workflow, so CI result is a step the pull request can edit. The protected verifier, [templates/.github/workflows/ci-kit-verify.yml](../templates/.github/workflows/ci-kit-verify.yml), runs after each CI run on `workflow_run` (`types: [completed]`), from the default branch's copy of the file, and checks out nothing. The `verify` action reads everything through the API with a token from the verifier's App: the run and its jobs, the pull request and its changed files, the base branch's tip with its config, workflow and workspace manifests, and the head's workspace manifests (as data). It then:

- **checks the run's identity.** The run id, `pull_request` event, workflow path and ref, head commit, head repository and branch must all be the pull request's, and the event's copy of the run must match the API's (another attempt is a stale event). The head must contain the base branch's current tip, so the run tested what would merge now. A fork's pull request is found by its owner and branch;
- **takes the job inventory.** Every job of the base's workflow, and every leg of each matrix job that ran, must be in the run exactly once (a skipped matrix job is listed once, by name), and the run must have no job the workflow doesn't define;
- **recomputes the plan** from the base's policy, with both workspace graphs merged as the plan merges them, and judges the run's job results the way CI result does. It doesn't read the ecosystem adapters' component graphs yet, so when the base's config sets `components`, or turns `crossEcosystemEdges` on, it requires every job. While it does, a run whose plan skips a job (an `impact` or `markdown` plan) fails the check, even when every job that ran succeeded, and rerunning the same plan doesn't change that; a plan that runs every job still passes. To pass, have CI run every job: put the pull request's target branch in `fullBranches`, or add a `fullLabels` label to the pull request. Removing `components` and `crossEcosystemEdges` instead drops the component dependency edges, so then name in each job's `paths` what it depends on. Any other config key the verifier doesn't reconstruct, or doesn't know, also requires every job (docs/TRUST_MODEL.md, "What the verifier reconstructs");
- **notes an unsafe plan job.** When the plan job of the workflow the run executed does more than check out and plan ([RULES.md](../RULES.md) rule 29, the reading `ci-kit lint` and `plan-authenticity: api` share), the verdict says so in a `NOTE`. The note changes nothing the verifier decides, because it judges by its own plan and never reads the plan job's outputs; it tells the owner that the workflow's own CI result can't trust them;
- **posts the ci-kit verify check run** on the head: it creates it in progress, reads back which App posted it and every check of that name on the head, and only then completes it with the verdict. A check whose completion fails stays in progress, which doesn't pass.

It fails, and so blocks the merge, when:

- the run isn't a completed `pull_request` run of the planned workflow, its identity doesn't match the pull request's, the pull request's head has moved on (a stale run), the event names another attempt (a stale event), the run was re-run while it was verified, or the run can't be tied to exactly one open pull request;
- the head doesn't contain the base branch's tip: update the branch and run CI again;
- the base has no `.github/ci-kit.json` (a bootstrap: there is no trusted policy);
- the pull request changes a workflow, a local action, an `action.yml` or the config: that run executed the pull request's own policy. Only the audited approval passes it ([docs/VERIFIER_SETUP.md](VERIFIER_SETUP.md#changing-the-policy)). The changed files are those of the head commit itself, from the comparison of the base's tip with the head (or, at 300 files or more, the difference of the two commits' git trees), so a push and a push back can't swap in another revision's list. It also fails when they can't all be listed (a truncated tree), since such a change couldn't be ruled out;
- the inventory doesn't match: a missing job or matrix leg, an extra or duplicated one, a matrix whose legs can't be counted from the workflow (`include`, `exclude`, an expression), a job that calls a reusable workflow, or a `name:` with an expression;
- a job the recomputed plan requires didn't succeed, or the result job or the run didn't;
- another App posted a check of the same name on the head, or the token isn't the App the `app-id` input names. The verifier then completes its own check as a failure;
- anything can't be read or decided, an API error included. The failure is posted as the check.

Without `app-id`, or with `github.token`, the check's title starts with `UNPINNED` and says it isn't independently trusted. A title without it doesn't show that the ruleset pins the check to the App: the verifier doesn't read the ruleset, so check the pin yourself ([docs/VERIFIER_SETUP.md](VERIFIER_SETUP.md), step 4). It never plans `remerge` (it has no clone), so with remerge on, a re-merge's skipped jobs fail it: turn remerge off where it's required.

A label in a `fullLabels` setting ([#52](https://github.com/alipajand/ci-kit/issues/52)) requires the full job set. A verifier release that doesn't know the setting fails closed on it.

| Input | Default | Meaning |
| --- | --- | --- |
| `token` | `github.token` | The verifier App's installation token: `checks: write`, `actions: read`, `contents: read`, `pull-requests: read` |
| `app-id` | empty | The verifier App's id. Empty leaves the check UNPINNED |
| `check-name` | `ci-kit verify` | The check run's name |
| `approve-policy`, `head-sha` | empty | A policy-change approval of that pull request at that head, from a `workflow_dispatch` on the default branch in the `ci-kit-policy-approval` environment |
| `config` | `.github/ci-kit.json` | Read from the base branch's tip |

docs/TRUST_MODEL.md, "Protected verifier", has what a passing check does and doesn't guarantee. It is not a substitute for independent human review.
