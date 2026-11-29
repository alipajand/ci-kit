# Assurance case

This document argues that ci-kit meets its security requirements, and points to the evidence for each claim. Report a gap you find as [SECURITY.md](../SECURITY.md) describes.

## Security requirements

What users can expect from ci-kit:

1. **CI result never passes work that didn't run.** A required job that was skipped, failed, cancelled or never reported fails **CI result**. So does a plan that failed or that doesn't match the event.
2. **The actions don't change anything, except the verifier's own check run.** `plan`, `result`, `merge-conflict` and `lint` send only GET requests to the GitHub API, read git history, and write step outputs and the job summary. `verify` also sends one POST, to create its `ci-kit verify` check run in progress on the head, and one PATCH, to complete that same check run with its verdict. Nothing else: its token is the verifier App's, downscoped to `checks: write`, `actions: read`, `contents: read` and `pull-requests: read`, and `verifierApi` in `src/github.mjs` is the only caller of POST and PATCH, both on the check-runs endpoint (docs/VERIFIER_SETUP.md).
3. **Nothing from the event reaches a command line, an API path or an output unchecked.** Commit SHAs, the repository name, the pull request number and the API paths are validated before use.
4. **No token reaches a log, an output or a summary.**
5. **Releases can be verified.** Every release is built in CI from a commit on `main`, with a signed tag, a SHA256SUMS file and a signed build provenance attestation.

What users can't expect:

- ci-kit doesn't make an unsafe workflow safe. It lints for the rules in [RULES.md](../RULES.md), but a repository can configure jobs, permissions and triggers against them.
- ci-kit doesn't protect against a compromised runner, GitHub itself, or a token with more permissions than the workflow grants.
- Only the latest release gets security fixes.

## Threat model

| Actor | Can control | Wants to |
|---|---|---|
| Pull request author, including from a fork | The changed files, the branch name, the pull request title and body, the head commit | Make CI result pass without the required jobs, run code with the workflow's token, or leak a secret |
| Malicious dependency | A development dependency's code | Run code in this repository's CI or in a release |
| Tampered download | A release asset in transit or at rest | Make a user run modified code |

## Trust boundaries

- **The event payload and the checkout are untrusted.** Values from them are validated (`src/github.mjs`: `runContext`, `changedFilesBetween`, `workflowPassedOn`) before they reach git, the API or an output.
- **The configuration is validated, and trusted only from the base.** With `config-source: workspace` (the 1.x default), `.github/ci-kit.json` comes from the checkout, which on a pull request is the pull request's own merge commit: its author controls the policy that judges it. With `config-source: base`, the plan and the judge read it from `pull_request.base.sha`, which GitHub writes into the event (`src/config-source.mjs`). A base without a config requires every job to succeed. Either way unknown keys and bad values throw (`src/config.mjs`), and a failed plan runs every job.
- **The workflow file is untrusted on a pull request.** GitHub runs the pull request's own copy of the workflow. ci-kit can't stop a pull request from rewriting its result job; code-owner review of `.github/` (RULES.md rule 28), a workflow the organization requires, or the protected verifier (rule 31), which runs from the default branch, does.
- **The GitHub API is trusted over HTTPS** with the run's own token (or, for the verifier, its App's installation token). A non-HTTPS `GITHUB_API_URL` is refused.
- **The runner is trusted.** ci-kit runs inside it and relies on its isolation.

## Secure design principles

- **Fail-safe defaults.** Errors lead to running more jobs, and to failing CI result, never to skipping ([ARCHITECTURE.md](ARCHITECTURE.md), "Design decisions").
- **Least privilege.** The actions need only read permissions. Workflows here set `permissions: {}` or read-only at the top, and give each job only what it uses, with a comment per permission. Checkouts set `persist-credentials: false`.
- **Economy of mechanism.** No runtime dependencies; the decision logic is pure functions; the I/O lives in three small modules.
- **Complete mediation.** CI result re-checks the plan against the event rather than trusting the plan job's outputs.
- **Open design.** The code, the rules and this document are public, and nothing depends on a secret.

## Common weaknesses countered

| Weakness | Countermeasure | Evidence |
|---|---|---|
| OS command and argument injection (CWE-78, CWE-88) | git runs through `execFileSync`/`spawnSync` with an argument array, no shell. Only full commit SHAs reach `git diff`, so a value like `--output=/tmp/x` can't become an option. | `src/github.mjs`, `src/remerge.mjs`; `test/github.test.mjs` ("passes only full commit SHAs to git diff") |
| Server-side request forgery and path traversal (CWE-918, CWE-22) | API paths must match `/repos/<owner>/<name>/…` with plain characters and no `..`, and the base URL must be HTTPS. | `api()` in `src/github.mjs`; `test/properties.test.js` ("refuses any path outside /repos/<owner>/<name>/…") |
| Output injection (CWE-74) | Outputs are written as single lines, so a value can't start a new key. | `setOutputs()` in `src/github.mjs`; `test/github.test.mjs` |
| Expression injection in workflows | `${{ }}` stays out of `action.yml` except `default:` values, and the workflows pass untrusted values through `env:`. | `test/actions.test.mjs`; zizmor in CI |
| Reliance on untrusted inputs in a security decision (CWE-807) | On a pull request the workspace graph that places changed files comes from the base commit as well as the checkout. In each graph a file belongs to its longest-matching workspace, and the plan uses both, so the pull request's own manifests can only add to its impact. | `src/commands.mjs`, `src/workspaces.mjs`; `test/workspace-graph.test.mjs`, `test/workspaces.test.mjs` |
| Policy controlled by the party it judges (CWE-807) | `config-source: base` reads the config from the pull request's base commit; a missing base config requires every job; lint fails when the plan and the judge read different sources. | `src/config-source.mjs`, `verifyAllSucceeded()` in `src/result.mjs`; `test/commands.test.mjs` ("plans and judges from the base's config with --config-source base"), `test/properties.test.js` ("trusted config") |
| Pull request code tampering with what the plan reads (CWE-494, CWE-345) | Lint (`plan-isolation`) allows only `actions/checkout` before the plan step, and every git command runs with `--no-replace-objects`, so a planted `refs/replace/*` can't swap the config blob or a commit. | `stepsBeforePlan()` in `src/lint.mjs`, `GIT` in `src/github.mjs`; `test/lint.test.mjs`, `test/github.test.mjs` ("ignores replace refs") |
| Path names that no glob matches (CWE-176) | The changed files are read with `git diff -z`, so a name with non-ASCII characters, a tab or a newline reaches the planner as it is, not quoted. Agent instruction files match without regard to case. | `changedFilesBetween()` in `src/github.mjs`, `src/remerge.mjs`, `isAgentInstruction()` in `src/plan.mjs`; `test/github.test.mjs` ("returns changed file names verbatim"), `test/plan.test.mjs` |
| Improper input validation (CWE-20) | Unknown configuration keys and bad values throw. | `src/config.mjs`; `test/config.test.mjs` |
| Logic errors that skip required work | Property-based tests check the invariants against generated inputs: a failed or cancelled job never passes, a draft never passes, a job a changed file selects is never skipped. | `test/properties.test.js` |
| Supply-chain compromise (CWE-829) | Actions are pinned by full commit SHA, Dependabot proposes updates after a cooldown, `npm ci --ignore-scripts` runs no install scripts, no dependency cache is restored, and releases carry signed provenance. | `.github/workflows/`, `.github/dependabot.yml`, `ci-kit lint`, zizmor |
| Credential exposure (CWE-532) | The token is only sent in the `authorization` header. No code path logs it. | `src/github.mjs`, `src/action.mjs` |

## Bypass vectors

Ways a hostile pull request could try to make CI result pass without the work it needed, and what stops each one. Each row has a test in `test/adversarial/`. A test marked as a limitation asserts today's behavior, so the fix that closes it has to change the test.

| Vector | Defence | Limitation and the control that covers it | Test |
| --- | --- | --- | --- |
| Edit `.github/ci-kit.json` to narrow the change's own jobs | `config-source: base` on the plan and result steps; the config can't choose its source (an unknown key throws) | With the default `workspace`, the pull request controls its policy | `config-edit.test.mjs` |
| Change only an agent instruction file, with `markdownOnly` on | Agent instruction files are never Markdown-only, in any case, across the current agent tools | — | `agent-files.test.mjs` |
| A file name with non-ASCII characters, a tab or a newline | `git diff -z`: names reach the planner verbatim | — | `quoted-paths.test.mjs` |
| Run code before the plan step, to write its outputs or rewrite the config, clone or event | Lint `plan-isolation`; `--no-replace-objects` on every git command; malformed or event-contradicting outputs make every job required | An edited workflow can drop the lint step (next row) | `plan-outputs.test.mjs` |
| Edit the workflow: drop a job from the result's `needs`, remove `always()`, weaken an `if:`, rename the result job, trim a matrix | Lint `result-job` and `plan-guard`; the judge fails a required job missing from `needs`; on a bootstrap, a job the base's copy of the workflow needed (`test/bootstrap.test.mjs`) | The pull request's own workflow runs, lint included, and the judge sees one result per job. Covered by CODEOWNERS on `.github/` with required code-owner review (RULES.md rule 28), an organization-required workflow (#24), or the protected verifier (RULES.md rule 31), which fails a pull request that changes a workflow and judges the run's jobs itself | `workflow-edits.test.mjs`, `protected-verifier.test.mjs` |
| Rewrite the workflow so its own CI result passes, or add a workflow that posts the verdict | The protected verifier runs from the default branch, fails a pull request that changes a workflow, a local action or the config, checks the run's identity (run, event, workflow path and ref, head, base tip) and job inventory (every job and matrix leg exactly once), and judges the run's jobs against the base's recomputed plan. It fails when another App posts a check of its name on the head | A check posted after the verifier read the head's checks, or with the same App: only the ruleset's `integration_id` pin to the verifier's own App makes the verdict the verifier's (docs/VERIFIER_SETUP.md); until then the check says UNPINNED. The jobs run the pull request's code, so a weakened test passes; only review catches it (docs/TRUST_MODEL.md) | `protected-verifier.test.mjs`, `verify.test.mjs` |
| Replay a stale run or event: an earlier attempt, a head that has moved on, a base that has moved on | The event's copy of the run must match the API's; the pull request's head must be the run's; the head must contain the base branch's current tip | None known beyond GitHub's own records | `protected-verifier.test.mjs`, `verify.test.mjs` ("verifier run identity") |
| Get a policy change through without review | The automatic verdict fails every policy change. The only way through is a `workflow_dispatch` approval from the default branch, in an environment with required reviewers, that fails a pull request without a policy change and requires every job | A solo maintainer approves their own change: auditable, not independent (docs/VERIFIER_SETUP.md, "Changing the policy") | `verify.test.mjs` ("verifier policy-change approval") |
| Well-formed plan outputs that fit the event but not the change: a plan from another config (mixed source), another run or commit, or a narrowed plan with self-made evidence | `plan-evidence: verify` binds the plan to this run, commit, pull request and config digest; `recompute` replans in the judge and requires the plan to cover it (`test/plan-evidence.test.mjs`) | With `plan-evidence: off` (the 1.x default) the judge checks outputs against the event only. Both checks are consistency, not authenticity: an edit to the result step defeats them, which the workflow-edits controls cover (docs/TRUST_MODEL.md) | `forged-evidence.test.mjs` |

## Evidence

- **Tests.** `npm run test:coverage` runs the unit, property and adversarial (`test/adversarial/`) tests in CI, and fails below 80% line, branch or function coverage.
- **Static analysis.** CodeQL on every pull request and on `main`; actionlint, zizmor and `ci-kit lint` on the workflows.
- **Branch protection.** The `main` ruleset requires a pull request, the CI result and CodeQL checks, signed commits and no open high-severity code-scanning alert, with no bypass.
- **External review.** [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/alipajand/ci-kit) and the [OpenSSF Best Practices badge](https://www.bestpractices.dev/projects/16962).
- **Release verification.** `gh attestation verify ci-kit-<version>.tgz --repo alipajand/ci-kit` and `gh release verify v<version> --repo alipajand/ci-kit`.
