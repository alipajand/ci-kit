# The protected verifier (optional)

> **Not independently trusted until set up.** Until every owner step below is done and the end-to-end check in step 5 has passed, the `ci-kit verify` check proves nothing about who posted it. ci-kit's own repository doesn't run it yet. It is not a substitute for independent human review.

Under `pull_request`, GitHub runs the pull request's own copy of the workflow, so CI result is a step the pull request can edit. The protected verifier ([templates/.github/workflows/ci-kit-verify.yml](../templates/.github/workflows/ci-kit-verify.yml)) runs after each CI run on `workflow_run`, from the default branch's copy of the file. It checks out nothing, reads the run, the pull request and the base's policy through the API, recomputes the plan, and posts its verdict as the `ci-kit verify` check run. [TRUST_MODEL.md](TRUST_MODEL.md#protected-verifier) lists each check it makes and what a passing check guarantees.

## Before you start: reduced plans need SHA pins

The verifier accepts a run that skipped jobs only when it can tell the run's planner is its own ci-kit: **the CI workflow's `ci-kit/plan` step and the verifier's `ci-kit/verify` step must pin `alipajand/ci-kit` to the same full commit SHA**, upgraded together. Otherwise it still verifies the run, but requires every job, so a run whose plan skipped a job fails the check.

A workflow pinned to a release tag (`alipajand/ci-kit/plan@v2.1.0`, the form `ci-kit init` writes) passes lint, doctor and policy check, but not this stricter requirement. To use the verifier with reduced plans, pin by SHA (`ci-kit upgrade` writes SHAs once the config sets `"lint": { "requireSha": true }`). The verifier also requires every job when the base's config sets `components` or `crossEcosystemEdges`, whose graphs it doesn't reconstruct yet ([#26](https://github.com/alipajand/ci-kit/issues/26)), or a `fullLabels` label is on the pull request. To pass there, have CI run every job: put the target branch in `fullBranches`, or add a `fullLabels` label.

| `verify` input               | Default               | Meaning                                                                                                          |
| ---------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `token`                      | `github.token`        | The verifier App's installation token: `checks: write`, `actions: read`, `contents: read`, `pull-requests: read` |
| `app-id`                     | empty                 | The verifier App's id. Empty leaves the check `UNPINNED`                                                         |
| `check-name`                 | `ci-kit verify`       | The check run's name                                                                                             |
| `approve-policy`, `head-sha` | empty                 | A policy-change approval of that pull request at that head ("Changing the policy", below)                        |
| `config`                     | `.github/ci-kit.json` | Read from the base branch's tip                                                                                  |

## Setting it up

Its verdict is worth only as much as the guarantee that nobody else can post a check of that name. Two things provide that guarantee:

- **Status authenticity.** The check is posted by a GitHub App that only the verifier's workflow holds the key to, and the ruleset requires the check from that App's integration id. With `github.token`, every workflow posts as the github-actions App (integration id 15368), a same-repository pull request's own workflow included, so a forged check can't be told apart from a real one.
- **Policy-update boundaries.** A pull request that changes a workflow, an action or the config can't pass the automatic verdict. Its only way through is the audited approval in "Changing the policy", below. Nothing approves its own policy change, and there is no general bypass.

Every step here is an owner action. ci-kit and its agents don't create the App, change environments, set secrets or edit rulesets.

## 1. Create the verifier App

Create a GitHub App owned by the repository's owner (Settings → Developer settings → GitHub Apps → New GitHub App):

| Setting                              | Value                                                                                                                                                                                                |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name                                 | Your choice, e.g. `<repo>-ci-kit-verify`                                                                                                                                                             |
| Homepage URL                         | The repository's URL                                                                                                                                                                                 |
| Webhook                              | **Inactive** (untick "Active"). The verifier is started by `workflow_run` and `workflow_dispatch`, not by App events                                                                                 |
| Subscribe to events                  | **None**                                                                                                                                                                                             |
| Repository permissions               | **Checks: Read and write**, **Actions: Read-only**, **Contents: Read-only**, **Pull requests: Read-only**. Metadata: Read-only is mandatory and set by GitHub. **Every other permission: No access** |
| Organization and account permissions | **None**                                                                                                                                                                                             |
| Where can this App be installed?     | **Only on this account**                                                                                                                                                                             |

Then:

1. Install it on **Only select repositories** and choose this one repository. Don't install it anywhere else.
2. Note the **App ID**. This is the integration id the ruleset pins, and it goes in `CI_KIT_VERIFY_APP_ID`. Note the **Client ID** too, for `CI_KIT_VERIFY_CLIENT_ID`.
3. Generate a private key. Store it only as the environment secret in step 2, then delete the downloaded file.

What each permission is for:

| Permission            | Used for                                                                                                                                                                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks: write`       | Creating the `ci-kit verify` check run on the head in progress, and completing it with the verdict. Reading back every check run of that name on the head                                                                                                                                                  |
| `actions: read`       | The CI run, its jobs and, for an approval, the runs on a head commit                                                                                                                                                                                                                                       |
| `contents: read`      | The base branch's tip and its config and workflow; the head's workspace manifests and, for an approval, the head's workflow file. All read as data, never run. The comparison of the head with the base's tip, and its changed files; for a comparison of 300 files or more, the git trees of both commits |
| `pull-requests: read` | The pull request, its labels and mergeability; the open pull requests from a head branch, a fork's included                                                                                                                                                                                                |

The workflow mints the installation token with these four permissions only ([actions/create-github-app-token](https://github.com/actions/create-github-app-token) `permission-*` inputs), so a token can never carry more even if the App gains a permission later.

## 2. Create the two environments and store the key

Repository secrets are readable by any workflow a same-repository pull request runs, so the key must be an **environment** secret, behind a deployment branch policy that admits only the default branch. The verifier's workflow runs from the default branch: `workflow_run` always does, and an approval is dispatched there.

| Environment              | Deployment branches                        | Required reviewers                                                                                                                                       | Secret                      |
| ------------------------ | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `ci-kit-verify`          | Selected branches: the default branch only | None (it runs after every CI run)                                                                                                                        | `CI_KIT_VERIFY_PRIVATE_KEY` |
| `ci-kit-policy-approval` | Selected branches: the default branch only | The maintainers who may approve a policy change. Tick **Prevent self-review** when there is more than one, and untick **Allow administrators to bypass** | `CI_KIT_VERIFY_PRIVATE_KEY` |

Set `CI_KIT_VERIFY_APP_ID` and `CI_KIT_VERIFY_CLIENT_ID` as repository variables. They aren't secret.

With `gh`, as the owner (replace `OWNER/REPO`, `main` and the reviewer's user id; don't run this from an agent):

<!-- doctest: skip owner: creates the verifier's environments on a live repository -->
```bash
gh api -X PUT repos/OWNER/REPO/environments/ci-kit-verify \
  -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api -X POST repos/OWNER/REPO/environments/ci-kit-verify/deployment-branch-policies -f name=main -f type=branch
gh api -X PUT repos/OWNER/REPO/environments/ci-kit-policy-approval --input - <<'EOF'
{
  "reviewers": [{ "type": "User", "id": 123456 }],
  "prevent_self_review": false,
  "can_admins_bypass": false,
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
EOF
gh api -X POST repos/OWNER/REPO/environments/ci-kit-policy-approval/deployment-branch-policies -f name=main -f type=branch
gh secret set CI_KIT_VERIFY_PRIVATE_KEY --env ci-kit-verify < verifier.private-key.pem
gh secret set CI_KIT_VERIFY_PRIVATE_KEY --env ci-kit-policy-approval < verifier.private-key.pem
gh variable set CI_KIT_VERIFY_APP_ID --body 1234567
gh variable set CI_KIT_VERIFY_CLIENT_ID --body Iv23liexample
```

Set `prevent_self_review` to `true` once a second maintainer can approve.

## 3. Add the workflow

Copy [templates/.github/workflows/ci-kit-verify.yml](../templates/.github/workflows/ci-kit-verify.yml) to `.github/workflows/`. Pin `alipajand/ci-kit/verify` to a release's full commit SHA, the same one your CI workflow's `ci-kit/plan` step pins ("Before you start", above), and set `workflows: [CI]` to your CI workflow's `name:`.

Adding this file is itself a workflow change, so the verifier, once it runs, fails the pull request that adds it. That is expected: the check isn't required yet. Merge it through your normal review.

The privileged jobs never execute candidate code. They have no checkout and no `run:` steps; they run only two actions pinned by SHA, and `permissions: {}` leaves the workflow's own token with nothing. Everything from the pull request is read through the API as data.

## 4. Pin the required check (don't apply until step 5 passes)

In the default branch's ruleset, the `required_status_checks` rule becomes:

<!-- doctest: skip fragment: one rule of a ruleset, not a whole ruleset -->
```json
{
  "type": "required_status_checks",
  "parameters": {
    "strict_required_status_checks_policy": true,
    "do_not_enforce_on_create": false,
    "required_status_checks": [
      { "context": "CI result", "integration_id": 15368 },
      { "context": "ci-kit verify", "integration_id": 1234567 }
    ]
  }
}
```

- `1234567` is the verifier App's App ID from step 1. With it, GitHub accepts only a `ci-kit verify` check run from that App. A check or a commit status of the same name from anyone else, the pull request's own workflow included, doesn't satisfy the rule.
- `15368` is the github-actions App, which posts CI result. Pinning CI result keeps a third-party App from posting it. It doesn't stop the pull request's own workflow, which posts as github-actions too; that's the verifier's job.
- `strict_required_status_checks_policy: true` requires the branch to be up to date with the base. It matches what the verifier checks: the head must contain the base branch's current tip.
- Keep `bypass_actors` empty.

To apply it, the owner reads the ruleset, replaces that one rule, and writes back the whole ruleset (a `PUT` replaces every rule):

<!-- doctest: skip owner: edits a live repository's ruleset -->
```bash
gh api repos/OWNER/REPO/rulesets --jq '.[] | {id, name, target}'
gh api repos/OWNER/REPO/rulesets/RULESET_ID > ruleset.json
# edit ruleset.json: replace the required_status_checks rule with the one above, keep every other rule
gh api -X PUT repos/OWNER/REPO/rulesets/RULESET_ID --input ruleset.json
```

`ci-kit settings` reports the required checks. It doesn't yet check the `integration_id` pin.

## 5. Verify end to end before requiring it

On the real repository, with the App, the environments and the workflow in place but the check **not** yet required:

1. **Same-repository pull request, code only.** `ci-kit verify` succeeds. The check's App is the verifier App, and its title doesn't start with `UNPINNED`:

   <!-- doctest: skip network: reads a pull request's check runs from GitHub -->
   ```bash
   gh api "repos/OWNER/REPO/commits/HEAD_SHA/check-runs?check_name=ci-kit%20verify&filter=all" \
     --jq '.check_runs[] | {app: .app.id, conclusion, title: .output.title}'
   ```

2. **Fork pull request, code only.** The same result. The run lists no pull requests, so the verifier finds the pull request by the fork's owner and branch.
3. **A skipped required job, without a policy change.** On a throwaway branch, change a file that selects a job (for example `apps/api/`), and make that job fail or stop at run time without editing a workflow, an action or the config: a test that exits with a nonzero status on that branch, or a job cancelled from the Actions page. (A test that exits early with status 0 passes its job, so there is nothing for the verifier to catch.) The verifier fails, and its failure names that job. (An `if:` in the workflow is a policy change, so it fails for that reason instead.)
4. **A policy change.** A pull request that edits a workflow fails automatically. The approval in "Changing the policy" then passes it after an environment reviewer approves.
5. **A forged check.** On a throwaway same-repository branch, add a workflow step that posts `ci-kit verify` = success with `GITHUB_TOKEN` and `checks: write`. The verifier fails it as ambiguous ("come from App 15368"). Once step 4 is applied, the forged check doesn't satisfy the ruleset either.
6. **A stale head and a moved base.** Push a new commit: the old verdict belongs to the old head and doesn't count. Merge something into the base: the verifier doesn't run again by itself, but with `strict_required_status_checks_policy` (step 4) the branch can't merge until it's updated, and the update runs CI and the verifier on the new head. Re-run the old head's CI without updating the branch instead: the verifier fails it with "update the branch".

Only then apply step 4, and make the check required.

## Changing the policy

A pull request that changes any of the following gets `ci-kit verify` = failure from the automatic run, every time:

- any file under `.github/workflows/` or `.github/actions/`;
- any `action.yml` or `action.yaml`;
- a local action the base's workflow uses;
- `.github/ci-kit.json`.

The run executed the pull request's own copy of those files, so its job results say nothing. This applies to `ci-kit-verify.yml` too: a change to the verifier is a workflow change.

To merge such a pull request:

1. A maintainer reviews the pull request's full diff at one head commit.
2. They dispatch the approval from the default branch: Actions → ci-kit verify → Run workflow, with `pull-request` and the reviewed `head-sha`, or:

   <!-- doctest: skip owner: starts a workflow run on a live repository -->
   ```bash
   gh workflow run ci-kit-verify.yml --ref main -f pull-request=123 -f head-sha=HEAD_SHA
   ```

3. The `approve-policy` job waits for a required reviewer of `ci-kit-policy-approval`. Their approval, with its time and comment, is recorded in the run's deployment review log, and the dispatching actor in the check's summary.
4. The verifier, run from the default branch's copy of the workflow and never the pull request's, then requires all of these:
   - the pull request is open, and its head is still `head-sha`;
   - the head contains the base branch's current tip;
   - the pull request **does** change policy. A dispatch for one that doesn't fails, so the approval can't stand in for the automatic verdict;
   - the newest completed `pull_request` run of the planned workflow on that head, from the pull request's head repository, succeeded;
   - with **every** job required, each job of the head's workflow (read as data, the file the run executed) and each matrix leg is in the run exactly once, and has passed.
5. It posts `ci-kit verify` on that head through the same App, with the approval in its summary. Every job of the run must have succeeded, the planner's own included. The one exception is a release job (`release.jobs`) skipped in a pull request into a branch that isn't in `fullBranches`: the job runs only into those, so the check notes it as not covered by the approval.

Guarantees and limits:

- **New commits need a new approval.** A new push is a new head. The automatic run fails it again, and the old approval names another commit.
- **No self-approval of the verifier's policy.** The approval runs the default branch's verifier. A pull request that changes the verifier is judged by the version it replaces, and can't change how its own approval works.
- **No general bypass.** No ruleset bypass actors; no environment admin bypass; an approval of a pull request without a policy change fails.
- **A solo maintainer approves their own pull requests.** The procedure is then auditable (who dispatched, who approved, which commit) but it isn't independent review. With a second maintainer, tick "Prevent self-review" on `ci-kit-policy-approval`.
- **Admins can still change the setup.** They can edit environments, rulesets, the App or the default branch. GitHub's audit log records those changes; ci-kit doesn't watch them.

## What the verifier still doesn't do

- **Commit statuses of the same name.** The App has no `statuses` permission, so the verifier doesn't read them. The ruleset's `integration_id` pin is what makes a commit status of the same name not count.
- **A forged check posted after the verifier read the head's checks.** The verifier can't see it. The pin is what makes it not count.
- **Code review.** The jobs run the pull request's code; a weakened test passes. See docs/TRUST_MODEL.md, "Solo maintainers".
