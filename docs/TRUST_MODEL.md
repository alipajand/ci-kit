# Trust model

What each ci-kit check proves, who controls its inputs, and what has to sit outside the workflow for CI result to mean "every job the trusted policy required ran and passed".

## Who controls what on a pull request run

| Input                                                                                                                  | Controlled by                        | Notes                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| The event payload (`pull_request.base.sha`, `head.sha`, `draft`), `GITHUB_RUN_ID`, `GITHUB_SHA`, `GITHUB_WORKFLOW_REF` | GitHub                               | Every job of one run sees the same values.                                                         |
| The base commit and its `.github/ci-kit.json`                                                                          | Whoever can merge to the base branch | Trusted once branch protection holds.                                                              |
| The checkout (the merge commit): source, manifests, `.github/ci-kit.json`                                              | The pull request author              | Untrusted.                                                                                         |
| The workflow file, and so every step and `with:` input, the result job included                                        | The pull request author              | GitHub runs the pull request's own copy. Untrusted unless review or a required workflow covers it. |
| ci-kit's code                                                                                                          | Whatever the workflow pins           | ci-kit's own CI runs `$/plan`, the code under test.                                                |
| Repository rulesets, required checks, CODEOWNERS enforcement                                                           | Repository and organization admins   | Read-only to ci-kit: `ci-kit settings` reports them, and changes nothing.                          |

## What each check proves

| Check                              | Proves                                                                                                                                                                                                                                                           | Doesn't prove                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `config-source: base`              | The policy comes from the base commit, not the pull request                                                                                                                                                                                                      | That the plan step used it, if the workflow is edited                                                               |
| Plan output shape (`planProblems`) | The outputs are well formed and fit the event                                                                                                                                                                                                                    | That they fit the change                                                                                            |
| `plan-evidence: verify`            | The plan's evidence names this run, workflow, event, commit, pull request, ci-kit version and config, byte for byte, and agrees with its outputs. A stale plan, a plan of another commit, or a plan made from another config (the mixed-source case) is unusable | That a trusted planner wrote it: the evidence is self-reported, and a hostile step can write a self-consistent copy |
| `plan-evidence: recompute`         | The judge's own run of the planner, with its config and checkout, selects nothing the plan skipped, over the same changed files                                                                                                                                  | That the judge itself ran unmodified: on a pull request it is a step of the same editable workflow                  |
| `ci-kit lint`                      | The workflow is wired the way the rules require                                                                                                                                                                                                                  | Anything, once the pull request edits the workflow to drop the lint step                                            |

**Consistency is not authenticity.** `verify` catches a plan whose evidence is wrong for this run: a mixed-source plan, a replayed plan, a plan of another commit. A planner that saw other inputs, or a plan step replaced or fed by an earlier step, can write evidence that is consistent with this run: `verify` accepts it, and only `recompute` catches it, when its plan selects less than the judge's own. Neither can catch an edit that rewrites the result step too. Inside a workflow the pull request controls, no step can.

## What enforces policy, then

One of these has to hold for the verdict to be trusted:

1. **Code-owner review of the policy files.** CODEOWNERS covers `.github/` (the workflows, `.github/ci-kit.json`) and the agent instruction files, and the protected branch's ruleset requires code-owner review. A pull request that edits the workflow then needs a code owner's approval. RULES.md rule 28.
2. **A required workflow.** An organization ruleset that requires a workflow from a protected repository or ref. The pull request can't edit it, so a CI result job there is independent of the pull request's workflow file.
3. **A protected verifier** (planned, #24 and #26). A workflow that runs from the base branch, never executes pull request code, recomputes the plan with ci-kit from a trusted revision, reads the job results of the pull request's run through the API, and reports its own commit status. Until it ships, use 1 or 2.

ci-kit can't change repository settings. `ci-kit settings` (README, "Settings check") reads the ones this section relies on: a required pull request, the result job as a required check, code-owner review, CODEOWNERS coverage of the policy files, and no force pushes or deletion. A setting its token can't read is reported as unknown, never as compliant. It doesn't read organization-required workflows, so option 2 is never shown compliant by it.

### Solo maintainers

A repository with one maintainer can't require an approving review from someone else without blocking its own maintenance. Options, from strongest:

- An organization-required workflow (option 2), which needs no second reviewer.
- Code-owner review with the maintainer's own bypass on the ruleset, used only for their own pull requests, so every outside pull request still needs their approval.
- Without either, CI result is advisory for workflow edits. Say so in SECURITY.md or the README.

## Bootstrap

With `config-source: base` and no config on the base yet (the pull request that adopts ci-kit), there is no trusted policy. The plan runs every job and CI result requires every job in `needs` to succeed. That proves the listed jobs passed, not that the list is complete: the same pull request writes the workflow that makes the list.

CI result narrows that gap with two inventories:

| Inventory                                                                                          | Source                                      | Trusted?          | Check                                                           |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------- | ----------------- | --------------------------------------------------------------- |
| The `needs` of this job (`GITHUB_JOB`) in the base's copy of this workflow (`GITHUB_WORKFLOW_REF`) | The base commit; the names come from GitHub | Yes               | Each job must be in `needs`, and so succeed                     |
| The jobs the checkout's `.github/ci-kit.json` names                                                | The pull request                            | No, self-declared | Each must be in `needs`: the config and the workflow must agree |

When the base has no copy of the workflow, no job of that id, or a job ci-kit can't read as plain block YAML (a whole-job alias such as `result: *gate`, a merge key, an alias in `needs`), there is no trusted inventory. A config in the checkout that is there but doesn't load fails CI result rather than dropping the jobs it names. The verdict says so (`NOTE no trusted job inventory`), and `bootstrap: require-inventory` fails it. Bootstrap verification is weaker than a trusted config in every case: review the adoption pull request as a policy change, with code-owner review or a maintainer's approval.

## Recompute requirements

`plan-evidence: recompute` replans in the result job, so that job needs:

- a checkout of the same commit as the plan (the default merge commit), with the full tree (no `sparse-checkout`);
- enough history for the comparison: `fetch-depth: 2` for a pull request's merge commit.

Missing any of these makes the plan unusable, so every planned job must have succeeded. That fails closed, but it also fails honest runs that skipped work, so wire it as the template does.
