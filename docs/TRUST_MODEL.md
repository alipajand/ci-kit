# Trust model

What each ci-kit check proves, who controls its inputs, and what has to sit outside the workflow for CI result to mean "every job the trusted policy required ran and passed".

## Who controls what on a pull request run

| Input | Controlled by | Notes |
| --- | --- | --- |
| The event payload (`pull_request.base.sha`, `head.sha`, `draft`), `GITHUB_RUN_ID`, `GITHUB_SHA`, `GITHUB_WORKFLOW_REF` | GitHub | Every job of one run sees the same values. |
| The base commit and its `.github/ci-kit.json` | Whoever can merge to the base branch | Trusted once branch protection holds. |
| The checkout (the merge commit): source, manifests, `.github/ci-kit.json` | The pull request author | Untrusted. |
| The workflow file, and so every step and `with:` input, the result job included | The pull request author | GitHub runs the pull request's own copy. Untrusted unless review or a required workflow covers it. |
| ci-kit's code | Whatever the workflow pins | ci-kit's own CI runs `$/plan`, the code under test. |
| Repository rulesets, required checks, CODEOWNERS enforcement | Repository and organization admins | Read-only to ci-kit: `ci-kit settings` reports them, and changes nothing. |
| The protected verifier's workflow (`ci-kit-verify.yml`), and the ci-kit release it pins | Whoever can merge to the default branch | `workflow_run` always runs the default branch's copy, so a pull request can't edit it. |
| A run's jobs, their names and conclusions, as the API reports them | GitHub, running the pull request's workflow | The names come from the workflow the run executed. The verifier trusts them only when the pull request changes no workflow, local action or config. |
| A check run or commit status on the head commit | Anyone whose token has `checks: write` or `statuses: write` on the repository | Including any workflow a same-repository pull request adds, which posts as the github-actions App. A required check is only as trusted as the App the ruleset pins it to ("Protected verifier", below). |
| The verifier App's private key | Whoever can change the repository's environments | An environment secret, released only to jobs on the default branch (docs/VERIFIER_SETUP.md). |

## What each check proves

| Check | Proves | Doesn't prove |
| --- | --- | --- |
| `config-source: base` | The policy comes from the base commit, not the pull request | That the plan step used it, if the workflow is edited |
| Plan output shape (`planProblems`) | The outputs are well formed and fit the event | That they fit the change |
| `plan-evidence: verify` | The plan's evidence names this run, workflow, event, commit, pull request, ci-kit version and config, byte for byte, and agrees with its outputs. A stale plan, a plan of another commit, or a plan made from another config (the mixed-source case) is unusable | That a trusted planner wrote it: the evidence is self-reported, and a hostile step can write a self-consistent copy |
| `plan-evidence: recompute` | The judge's own run of the planner, with its config and checkout, selects nothing the plan skipped, over the same changed files | That the judge itself ran unmodified: on a pull request it is a step of the same editable workflow |
| `ci-kit lint` | The workflow is wired the way the rules require | Anything, once the pull request edits the workflow to drop the lint step |
| `ci-kit verify` (the protected verifier) | The completed run of the pull request's current head, which contains the base branch's tip, ran every job and matrix leg of the base's workflow exactly once and passed every job the base's policy selects for its changed files. The pull request changes no workflow, local action or config, so the run executed the base's policy, unless a reviewer approved the policy change through the protected environment | That the code or its tests are correct: the jobs run the pull request's code. That the check was posted by the verifier, unless the required check is pinned to the verifier App's `integration_id`: until then the check says UNPINNED |

**Consistency is not authenticity.** `verify` and `recompute` catch a plan that is wrong for this run: a mixed-source plan, a replayed plan, a planner that saw other inputs, a plan step replaced or fed by an earlier step. They can't catch an edit that rewrites the result step too. Inside a workflow the pull request controls, no step can.

## What enforces policy, then

One of these has to hold for the verdict to be trusted:

1. **Code-owner review of the policy files.** CODEOWNERS covers `.github/` (the workflows, `.github/ci-kit.json`) and the agent instruction files, and the protected branch's ruleset requires code-owner review. A pull request that edits the workflow then needs a code owner's approval. RULES.md rule 28.
2. **A required workflow.** An organization ruleset that requires a workflow from a protected repository or ref. The pull request can't edit it, so a CI result job there is independent of the pull request's workflow file.
3. **A protected verifier** (`verify/`, `templates/.github/workflows/ci-kit-verify.yml`). A workflow that runs from the default branch, never executes pull request code, recomputes the plan with a pinned ci-kit release from the base commit's policy, reads the job results of the pull request's run through the API, and posts its own check run, `ci-kit verify`, as a GitHub App only the verifier holds the key to. Make that check required, pinned to the App's `integration_id`, next to or in place of CI result ("Protected verifier", below; docs/VERIFIER_SETUP.md). **Until that pin and the policy-change procedure are in place, the verifier is not independently trusted.**

ci-kit can't change repository settings. `ci-kit settings` (README, "Settings check") reads the ones this section relies on: a required pull request, the result job as a required check, code-owner review, CODEOWNERS coverage of the policy files, and no force pushes or deletion. A setting its token can't read is reported as unknown, never as compliant. It doesn't read organization-required workflows, so option 2 is never shown compliant by it.

### Solo maintainers

A repository with one maintainer can't require an approving review from someone else without blocking its own maintenance. Options, from strongest:

- An organization-required workflow (option 2), which needs no second reviewer.
- The protected verifier (option 3) as a required check, posted by a GitHub App only the verifier's environments hold the key to and pinned to that App. It needs no second reviewer for an ordinary change; a policy change still needs an approval, which a solo maintainer gives themself.
- Code-owner review with the maintainer's own bypass on the ruleset, used only for their own pull requests, so every outside pull request still needs their approval.
- Without any of these, CI result is advisory for workflow edits. Say so in SECURITY.md or the README.

**Required checks and the protected verifier are not equivalent to independent human review.** They check that the work the policy asks for ran and passed. They don't check that the change is correct, safe or wanted, and nobody but the author has read it. A repository configured without required review, ci-kit's own included (one maintainer, so code-owner review isn't mandatory; signed commits, strict required checks, CodeQL, resolved review threads and no bypass actors are), has no second person between a change and its merge.

What a passing `ci-kit verify` check does guarantee, **only** when the required check is pinned to the verifier's own App (docs/VERIFIER_SETUP.md):

- the pull request's current head was tested, by a completed `pull_request` run of the workflow the base's config names, whose identity (run, event, workflow path and ref, head commit, head repository and branch) is the pull request's;
- the head contains the base branch's current tip, so the run tested what would merge now;
- every job of the workflow, and every matrix leg, ran exactly once, and every job the base's policy selects for the pull request's changed files succeeded, as did the result job and the run;
- the pull request changes no workflow, no local action and no `.github/ci-kit.json`, so the run executed the base's jobs, steps and policy; or a required reviewer of the protected environment approved that policy change at that commit, and every job ran and passed;
- the verifier read all of this through the API and ran none of the pull request's code.

Without the pin, a passing check guarantees none of this: the check says UNPINNED, and any workflow with `checks: write` can post one of the same name.

What it doesn't guarantee:

- that the code is correct or safe: every job runs the pull request's code and tests, and a pull request can weaken a test or add code its tests don't exercise;
- that anyone other than the author reviewed it, or that it matches what the maintainer meant to ship;
- anything about settings: an admin can still change the rulesets, the required checks or the verifier itself on the default branch, and the pinned ci-kit release is trusted as it is;
- that jobs no policy selects were run at all: a docs-only change runs only the always-run jobs.

## Protected verifier

> **Not independently trusted** until status authenticity and the policy-update boundaries are enforced: the verifier's own GitHub App, its key in environments limited to the default branch, the required check pinned to the App's `integration_id`, and the approval procedure for policy changes (docs/VERIFIER_SETUP.md). None of that is in place on ci-kit's own repository, and the check isn't required there.

`ci-kit-verify.yml` runs on `workflow_run` (`types: [completed]`) of CI. GitHub runs that trigger from the default branch's copy of the file, whatever the pull request changes. The template checks out nothing and runs no shell: it mints the verifier App's installation token, downscoped to `checks: write`, `actions: read`, `contents: read` and `pull-requests: read`, and the `verify` action reads everything through the API with it. For each completed run it:

1. Fails unless the run is a completed `pull_request` run, and the event's copy of the run (id, attempt, commit, workflow, event) is the run the API returns now. Another attempt is a stale event.
2. Finds the pull request by the run's head commit and head repository, a fork's included (a fork's run lists no pull requests, so the verifier asks for open pull requests from `<owner>:<branch>` and keeps the one whose head is this commit from this repository). None, more than one, or a head that has moved on (a stale run) fails.
3. Reads the base branch's current tip, and fails unless the head contains it (`compare`: ahead or identical, with the tip as the merge base). The run's merge commit then has the head's tree, which is what would merge now. Otherwise: update the branch and run CI again.
4. Reads `.github/ci-kit.json` and the workflow at that tip. No config there (a bootstrap) fails: there is no trusted policy to verify against. The run's workflow path must be the config's workflow, its ref (when the API gives one) the pull request's merge, head or branch ref, and its head branch and repository the pull request's.
5. Lists every changed file. If the list is incomplete (the API stops at 3000 files) it fails, rather than planning everything: a workflow change in the missing part couldn't be ruled out. If any changed file, or a renamed file's old name, is a workflow, a file under `.github/actions/`, an `action.yml`, a local action the base's workflow uses, or the config, it fails: the run executed the pull request's own policy. Only the approval below passes such a pull request.
6. Recomputes the plan with `planJobs`, the base's config and changed files, and the workspace graphs of the base and the head, merged as the plan merges them (GHSA-22rh-jppg-7h4h), so the pull request's manifests can only add to a change's impact. The manifests are read through the API as data; if either graph can't be read, every job is planned. A `fullLabels` label (#52) plans every job. The verifier never plans `remerge`, because it has no clone; with remerge on, a re-merge's skipped jobs fail it, so turn remerge off where the verifier is required.
7. Takes the run's inventory (`filter=latest`, every page). Every job of the workflow must be in the run exactly once, by the name GitHub gives it: the `name:` or the id. A matrix job's legs, `name (…)`, must number exactly the product of its literal axes, each leg once; a skipped matrix job is listed once by its name. A job the workflow doesn't define, a missing or duplicated job or leg, a matrix it can't count (`include`, `exclude`, an expression), a job that calls a reusable workflow, two jobs with one name, a `name:` with an expression, or a job list shorter than the run's total fails.
8. Judges the results with the same `verifyResults` as CI result, against the recomputed plan, and also requires the result job and the run itself to have succeeded.
9. Creates the `ci-kit verify` check run on the head **in progress**. It then reads back which App posted it and every check run of that name on the head. A check from another App, or (with `app-id`) a token that isn't that App's, makes it ambiguous, and the verdict a failure. Only then does it complete the check with the verdict (`success` or `failure`). If that write fails, the check stays in progress, which never satisfies a required check. Anything it can't read or decide, an API error included, is a failure, and that failure is posted too, on the head of the run it verified (never on another run's head named by the event).

**Who can post the check.** Any token with `checks: write` can post a check run named `ci-kit verify`. A same-repository pull request's workflow does so with `GITHUB_TOKEN`, as the github-actions App (integration id 15368), the same identity a `github.token` verifier posts as. So:

- post the check with the verifier App's installation token, from an App only the verifier's environments hold the key to, and set `app-id`;
- pin the required check to that App's `integration_id` in the ruleset. Then a check or commit status of the same name from anyone else doesn't satisfy it, including one posted after the verifier looked;
- without both, the check's title starts with `UNPINNED`. It still catches a run that skipped required work, and a pull request that changes the policy, but a pull request's own workflow can post a passing check of the same name.

**Changing the policy.** The automatic verdict never passes a pull request that changes a workflow, an action or the config, the verifier's own workflow included. Its only way through is a `workflow_dispatch` of the verifier from the default branch, naming the pull request and the head commit a maintainer reviewed, in the `ci-kit-policy-approval` environment, whose required reviewers approve it. GitHub records who approved; the check records who dispatched. The verifier then requires an open pull request at that head, containing the base's tip, that **does** change policy (so an approval is never a general bypass), the newest completed run on that head, every job required, and the inventory of the head's workflow, the file the run executed, read as data. A new push needs a new approval. A pull request that changes the verifier is judged by the default branch's verifier, the one it would replace. With one maintainer the approver is the author: auditable, but not independent review (docs/VERIFIER_SETUP.md, "Changing the policy").

**What else it relies on.** Branch protection on the default branch (the verifier's own file), the environments' deployment branch policies, the ci-kit release and the token action it pins by SHA, and GitHub's run, job, check and pull request records.

## Bootstrap

With `config-source: base` and no config on the base yet (the pull request that adopts ci-kit), there is no trusted policy. The plan runs every job and CI result requires every job in `needs` to succeed. That proves the listed jobs passed, not that the list is complete: the same pull request writes the workflow that makes the list.

CI result narrows that gap with two inventories:

| Inventory | Source | Trusted? | Check |
| --- | --- | --- | --- |
| The `needs` of this job (`GITHUB_JOB`) in the base's copy of this workflow (`GITHUB_WORKFLOW_REF`) | The base commit; the names come from GitHub | Yes | Each job must be in `needs`, and so succeed |
| The jobs the checkout's `.github/ci-kit.json` names | The pull request | No, self-declared | Each must be in `needs`: the config and the workflow must agree |

When the base has no copy of the workflow, or no job of that id, there is no trusted inventory. The verdict says so (`NOTE no trusted job inventory`), and `bootstrap: require-inventory` fails it. Bootstrap verification is weaker than a trusted config in every case: review the adoption pull request as a policy change, with code-owner review or a maintainer's approval.

## Recompute requirements

`plan-evidence: recompute` replans in the result job, so that job needs:

- a checkout of the same commit as the plan (the default merge commit), with the full tree (no `sparse-checkout`);
- enough history for the comparison: `fetch-depth: 2` for a pull request's merge commit, `fetch-depth: 0` when `remerge` is on (the re-merge check walks the head's parents);
- with `remerge` on, `actions: read`, for the same lookup the plan makes.

Missing any of these makes the plan unusable, so every planned job must have succeeded. That fails closed, but it also fails honest runs that skipped work, so wire it as the template does.
