# Installation-token trial: specification

This is the specification for the protected verifier's trial on a GitHub App installation token ([#26](https://github.com/alipajand/ci-kit/issues/26); [docs/VERIFIER.md](../../VERIFIER.md), "The acceptance trial"). It's a plan, not a record. Nothing here has run, and no App, repository, environment or secret exists for it.

Running it needs the owner's authorization. Creating the trial App, its repositories and its secret is an owner action, as in [docs/VERIFIER_SETUP.md](../../VERIFIER_SETUP.md). ci-kit and its agents don't create Apps, set secrets or change repository settings.

## Why

The trial on a user's OAuth token established graph parity and cost on 16 real repositories ([graph-trial](../graph-trial/README.md)). It didn't cover the protected verifier end to end, an installation token's rate limits, or the cases the fake API is the only evidence for. Activation of the component-graph reconstruction requires this trial to pass first, along with its own decision. Publishing v1.7.0 doesn't.

## Isolation

- **A trial App, not the verifier App.** A new GitHub App, created for the trial and named for it. The production verifier App (if one exists) is never used, and its key is never read.
- **Installed on the trial repositories only.** "Only select repositories", with two new public repositories created for the trial, `ci-kit-trial-a` and `ci-kit-trial-b`, under the owner's account. They're public because an environment's required reviewers, which hold the key ("Credential handling"), are available for public repositories on every GitHub plan, and for private ones only on some paid plans; they hold nothing but fixtures copied from ci-kit's own tests. Private repositories may be used instead only on a plan that offers required reviewers for private repositories, confirmed before the trial starts. Never ci-kit itself, never a repository with other people's code or secrets. Two repositories are needed for one case: observing an installation's demand split across repositories (case 12).
- **Public repositories are read as public data.** The parity cases (case 13) read public repositories (spf13/cobra, vitejs/vite and the rest of [cases.json](../graph-trial/cases.json)) through the installation token, which can read public repositories without being installed on them. Nothing is written to them. If GitHub refuses those reads, the case is recorded as not run; the trial App isn't installed anywhere else to get around that.
- **No coordination repository, no second App, no lease.** The ref lease stays an architecture candidate ([docs/VERIFIER.md](../../VERIFIER.md), "Concurrency: the evaluation"), and its credentials aren't provisioned. The concurrency cases measure demand without a lock.
- **Nothing is switched on.** The published `verify` action gains no input, and `POLICY_INPUTS` doesn't change. The trial drives ci-kit from a trial workflow in the trial repositories that pins ci-kit to one full commit SHA, through the two entry points the tests use ("Harness", below). That workflow and its script live in the trial repositories, not in the package.

## Minimum permissions

The trial App has the production verifier App's repository permissions, and nothing else:

| Permission    | Access         | Used for                                                                              |
| ------------- | -------------- | ------------------------------------------------------------------------------------- |
| Checks        | Read and write | The verifier's check run on the trial pull requests                                   |
| Actions       | Read-only      | The CI run, its jobs and its attempt                                                  |
| Contents      | Read-only      | The base's tip, config and workflow; the git trees and blobs the reconstruction reads |
| Pull requests | Read-only      | The pull request a run belongs to                                                     |
| Metadata      | Read-only      | Set by GitHub                                                                         |

- Organization and account permissions: none. Webhook: inactive. Installable: only on the owner's account.
- Each job mints its installation token with exactly those four `permission-*` inputs and `repositories:` set to the trial repository it runs in, so a token can't carry more even if the App gains a permission. Tokens expire after an hour.
- No personal access token, no `GITHUB_TOKEN` with `checks: write`, and no `contents: write` anywhere in the trial.

## Credential handling

- The App's private key is generated once, stored only as the environment secret `CI_KIT_TRIAL_PRIVATE_KEY` of an environment `ci-kit-trial` in each trial repository, and the downloaded file is deleted. It's never written to a runner's disk outside the token step, a local file, a log, an artifact or the evidence.
- The `ci-kit-trial` environment admits only the default branch and requires the owner's review, so a pull request's workflow can't read the key.
- The trial runs only in GitHub Actions. No token is minted on a workstation.
- `meteredApi` records status, bytes, time and rate-limit headers, never a token or a query. Before any result is copied into this directory, every log and result file is searched for `ghs_`, `ghu_`, `gho_`, `ghp_`, `github_pat_` and `-----BEGIN`, and any hit stops the copy until it is removed and the key rotated.
- If the key or a token is ever exposed, the key is revoked in the App's settings at once and a new one generated; the exposure is recorded in the evidence.

## Harness

Each case names the entry point it drives:

- **Publisher (P):** `runVerify` (`src/commands.mjs`), the function the `verify` action calls. It runs the verification and creates and completes the check with the trial App's token. Its result is read back from GitHub: the check run's App id, conclusion and title, through the checks API. `componentGraph: "reconstruct"` and `graphLimits` are the parameters the tests set; the published action has neither.
- **Verdict (V):** `verifyRun` (`src/verify.mjs`), with a `verifierApi` whose request budget and graph limits the case sets. It returns a verdict and publishes nothing, so a V case says nothing about a check.
- **Exhausting the publisher's budget.** `runVerify` builds its own default budget and takes no other. Case 9 therefore exhausts it from outside, through the `get`, `post` and `patch` it accepts: a wrapper counts every request, reads and check writes together, and fails each one after the case's limit. That models a budget running out as requests that fail. The verifier's own refusal at its budget is covered by the tests ("API budget (#26)"), not by this trial.

## Cases

Each case records the trial repository, the base and head commits, the ci-kit commit, the run and attempt, the expected and actual verdict, the requests made (mandatory and optional apart), and the rate-limit headers of the first and last answers.

| #   | Case                                       | Set-up                                                                                                  | Expected                                                                                                                                                 |
| --- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 (P) | End to end, every job ran | A pull request whose run ran every job | Pass; the check, read back through the checks API, comes from the trial App's id with conclusion `success` |
| 2 (P) | End to end, scoped plan | A change to one component; the plan skips the others | Pass, published as in case 1; the skipped jobs are the ones the reconstructed graphs don't select |
| 3 (P) | A skipped required job                     | The selected job fails or is cancelled at run time                                                      | Fail, naming the job                                                                                                                                     |
| 4 (V) | Declared and derived cross-ecosystem edges | `components` with a declared edge and `crossEcosystemEdges` across two ecosystems; a change on one side | Pass with the other side selected; graph digests equal the planner's                                                                                     |
| 5 (V) | Version skew, workspace-only path          | The plan step pinned to another ci-kit commit than the verifier's                                       | Every job required                                                                                                                                       |
| 6 (V) | Version skew, reconstruction path          | As case 5, with `components`                                                                            | Every job required; no graph read                                                                                                                        |
| 7 (V) | Graph budget exhausted | A graph budget below what the case needs | Every job required; the verdict is made |
| 8 (V) | The mandatory reserve | The verification's budget set so the optional reads reach the reserve | Optional reads stop; the mandatory checks complete within the reserve |
| 9 (P) | A mandatory check that can't complete | The publisher's requests, check writes included, fail after a limit below what the mandatory checks need ("Harness") | The job exits with an error; read back through the checks API, the head has no `ci-kit verify` check from the trial App with conclusion `success` (none was created, or it stays in progress) |
| 10 (V) | Cancellation at the deadline               | A deadline shorter than the reads                                                                       | The request in flight is cancelled; nothing settles afterwards; every job required                                                                       |
| 11 (V) | Retry accounting                           | One transient failure injected into one read, then two in a row                                         | One retry counted within the budget; two in a row require every job                                                                                      |
| 12 (V) | Concurrent demand on one installation | 1, 2 and 4 reconstructions at once, first in one repository, then split across both | Record the primary limit's `x-ratelimit-*` headers of every answer and each 403 or 429 with its `retry-after`, by repository and minute. These are observations, not a conclusion: throttling in both repositories in the same minute doesn't show a shared secondary limit, and throttling in one alone doesn't rule it out. The trial doesn't provoke the secondary limit on purpose to tell them apart, so the result is **recorded, not concluded**, and the concurrency decision assumes the limit is shared across an installation's repositories unless GitHub documents otherwise |
| 13 (V) | Parity on an installation token            | The 16 cases of [cases.json](../graph-trial/cases.json)                                                 | Graph digests and selected jobs equal the planner's, as on the user token                                                                                |
| 14 (V) | Mandatory inventory after a graph fallback | A graph read that fails, then the run's jobs listed                                                     | The inventory completes and judges every job                                                                                                             |
| 15 (P) | A forged check | A trial branch's workflow adds a job named `ci-kit verify` that succeeds. GitHub posts a check run of that name for the job, from the github-actions App (integration id 15368), with no token and no `checks: write` | The verifier fails the head as ambiguous, naming the check from App 15368; the trial App's check never shows success |

**The reserve.** Every case records the requests its mandatory checks made, retries included. That's the measurement a change of the 100-request reserve would need ([docs/VERIFIER.md](../../VERIFIER.md), criterion 16): the largest observed, the job count and page count it came from, and the margin left. A lower reserve needs that analysis and its own acceptance.

**Not provoked.** The primary-quota floor isn't spent down on purpose: the tests cover it, and the trial records the quota each reconstruction started with.

## Passing

- Every case's verdict is the expected one. Case 12 has no expected verdict: it passes when its observations are recorded, as its row defines.
- No case passes a run that skipped a job the plan required.
- Every parity case's graph digests and selected jobs equal the planner's.
- No token or key appears in any log, artifact or result.
- Cleanup is complete and recorded.

## Evidence

The results go next to this file when the trial runs: a `results.json` in the shape of the graph trial's, the run URLs, and a README with what was and wasn't covered, as [graph-trial](../graph-trial/README.md) does. A failed case is recorded as failed, with its logs, not rerun until it passes.

## Cleanup

Cleanup is due within a day of the last case, and in any case no later than 14 days after the trial App is created. That deadline holds if the trial is abandoned or setup stops part way, before any case has run: the owner then cleans up and verifies the removal even though there are no results.

1. Uninstall the trial App from both trial repositories.
2. Generate a replacement private key and delete its downloaded file without storing it, delete the original key (GitHub keeps an App from deleting its only key), then delete the App. GitHub documents that a deleted App's credentials stop working, which covers the replacement key; it doesn't document that the key itself is removed, and the trial doesn't rely on that. Confirm that the App's page no longer exists.
3. Delete the `ci-kit-trial` environments and their secret.
4. Archive or delete the trial repositories (the owner's choice).
5. Confirm none is left: the owner's App settings list no trial App, and neither trial repository has an installation or an environment secret.
6. Record each step, with its date, in the evidence README.

Installation tokens expire within the hour, so none outlives step 2.
