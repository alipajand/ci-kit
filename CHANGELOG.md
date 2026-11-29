# Changelog

Versions follow semantic versioning. Consumers pin a release commit SHA, with the tag as a comment.

## Unreleased

- New protected verifier ([#40](https://github.com/alipajand/ci-kit/issues/40), R11a): the `ci-kit/verify` action, the `ci-kit verify` command and `templates/.github/workflows/ci-kit-verify.yml`. It runs after CI on `workflow_run`, from the default branch, checks out and runs no pull request code, and reads everything through the API: the run and its jobs, the pull request (a fork's included, found by head repository and branch) and its changed files, the base commit's config, workflow and workspace manifests, and the head's workspace manifests, as data. It recomputes the plan from the base's policy, with the base's and head's workspace graphs merged as the plan merges them since GHSA-22rh-jppg-7h4h (a pull request's manifests can only add to a change's impact), maps the run's jobs to the base workflow's jobs by name (matrix legs and reusable workflows included), judges them with the same rules as CI result, and posts its verdict on the head. It fails a stale, cancelled or unfinished run, a run it can't tie to one pull request, a base with no config, a pull request that changes a workflow, a local action or the config, a file list the API truncated, a job name it can't map, and any API error. It never plans `remerge`. New `token` input for a GitHub App token. RULES.md adds rule 31; README adds "Protected verifier" and a seventh adoption step; docs/TRUST_MODEL.md describes what the verifier proves and adds, under "Solo maintainers", that required checks and the verifier are not equivalent to independent human review.
- `src/github.mjs` gains POST and PATCH for the verifier's own check run, paginated listing, and percent-encoded query values on the API path guard. The guard refuses a `.` or `..` segment, in the path or as a query value; `..` inside a segment (a compare's `a...b`, a file or check name) is plain text.
- The protected verifier, hardened before it can be required (#40). It is **not independently trusted** until the owner steps in the new docs/VERIFIER_SETUP.md are done: a dedicated GitHub App with `checks: write`, `actions: read`, `contents: read` and `pull-requests: read` only, no webhook or events, installed on the one repository; its key in two environments limited to the default branch; and the required check pinned to the App's `integration_id`. None of this is applied, and the check isn't required anywhere yet.
  - The verdict is a check run, not a commit status. After posting, the verifier reads back the App that posted it and every check of the same name on the head. A check from another App, or a token that isn't the new `app-id` input's App, fails it, and it corrects its own check to a failure. Without `app-id`, or with github-actions, the check's title says UNPINNED. The `context` input is now `check-name`; `--context` and `--no-status` are now `--check-name` and `--no-check`.
  - Exact identity: the run id, event, workflow path and ref, head commit, head repository and branch must be the pull request's, and the event's copy of the run must match the API's, so another attempt is a stale event. The base is the base branch's current tip, which the head must contain (a compare), so the run tested what would merge now. Config and workflow are read at that tip.
  - Complete inventory: every job of the workflow and every matrix leg (counted from literal axes) must be in the run exactly once, and the run must have no job the workflow doesn't define. A matrix with `include`, `exclude` or an expression, and a job that calls a reusable workflow, fail closed.
  - A label in the config's `fullLabels` (#52) requires the full job set. A release that doesn't know the key fails closed on it.
  - Policy changes: the automatic verdict always fails them. The template adds an `approve-policy` job: a `workflow_dispatch` on the default branch in the `ci-kit-policy-approval` environment, whose required reviewers approve it. It fails a pull request that changes no policy, plans every job, takes the inventory from the head's workflow (read as data), and records who dispatched it. New `approve-policy` and `head-sha` inputs (`--approve-policy`, `--head-sha`).
  - The template mints the App's token with `actions/create-github-app-token`, downscoped to the four permissions, and gives the workflow token nothing.
  - Review fixes (#50). The check run is created in progress and completed with the verdict only after its App and the head's other checks are checked, so a write that fails leaves it in progress, never passing. An error is posted on the head of the run being verified, and nothing is posted when that head isn't known (never on the event's head when `--run-id` names another run). The changed files are the head commit's own, from the comparison of the base's tip with the head, or at 300 files or more the difference of the two commits' git trees (a truncated tree fails); the pull request's files API, which lists whatever its head is when asked, is no longer read, so a push and a push back (A, B, A) can't swap in another revision's files. The run is read again after its jobs: a re-run, a changed conclusion or a job of a newer attempt fails. An approval requires every job of the run to succeed, the planner's included; a release job skipped into a branch that isn't full is noted as not covered. Matrix axes count quoted values as one (`["api,web", cli]` is two legs), in block and flow mappings alike (`{ flavor: ['a, [b]', e] }` is two), and an unterminated quote fails closed.
- New `ci-kit settings` command ([#40](https://github.com/alipajand/ci-kit/issues/40), the read-only check). It reads the branch's rules, classic branch protection, the rulesets' bypass lists, CODEOWNERS and GitHub's CODEOWNERS errors, and the number of people who can push. It reports whether a pull request is required, the result job is a required check, code-owner review is on in any applicable rule, CODEOWNERS gives the policy files (every root agent instruction file included, present or not) an owner GitHub can assign, the checkout's workflow and config are the branch's, and force pushes and deletion are blocked. A result job whose `name:` is an expression needs `--check`. A setting the token can't read, or an answer it doesn't recognize, is reported as unknown and keeps the report from passing; a 404 counts as a missing file only once the branch's contents are readable, since GitHub answers 404 for what a token can't see too. It changes nothing. README adds "Settings check".
- Error messages that ci-kit prints as workflow commands (`::error::`, lint annotations, the conflict warning) escape `%`, CR and LF as the runner expects, so a config key or file name with a newline can't start a workflow command line of its own.
- API errors keep GitHub's message for comparison (never printed), so "Branch not protected" can be told apart from a 404 the token can't see past.
- Bootstrap integrity. With `config-source: base` and no config on the base, CI result also checks `needs` against a trusted job inventory: the `needs` of this same job (`GITHUB_JOB`) in the base's copy of the running workflow (`GITHUB_WORKFLOW_REF`). A job it lists that `needs` lacks fails, and so does one the checkout's config names. With no trusted inventory the verdict says so in a `NOTE` line; the new `bootstrap: require-inventory` input (`--bootstrap` in the CLI) fails it instead. The default, `allow`, keeps adoption possible for a new workflow. A job the reader can't take at its word (a whole-job alias, a merge key, an alias in `needs`) gives no trusted inventory rather than an empty one, a checkout config that doesn't load fails CI result, and job names are matched as own properties only (a job named `constructor` isn't taken as present).
- Plan evidence ([#26](https://github.com/alipajand/ci-kit/issues/26), the security subset). `ci-kit/plan` writes `evidence` (canonical JSON: the run, workflow, event, checked-out and compared commits, the pull request's base and head, the config's origin and `sha256` digest, a digest of the changed files, the mode and jobs) and `evidence-digest`. New `plan-evidence` input on `ci-kit/result` (and `--plan-evidence` in the CLI): `off` (the default, unchanged), `verify` (the evidence must name this run, commit and config and agree with the outputs) or `recompute` (the judge also replans from its own checkout and the plan must select at least as much). A plan that fails a check is unusable, so every planned job must have succeeded. This closes the mixed-source case #36 left open and catches stale, replayed and narrowed plans; it is a consistency check, not proof of authenticity (new docs/TRUST_MODEL.md).
- New lint rule `plan-evidence`: a result step that checks evidence (any value but `off`, an expression included) needs the plan job to forward its plan step's `evidence` output. RULES.md adds rule 30.
- The CLI rejects an option given without a value (`--plan-evidence` at the end, say) instead of using its default.
- The template and ci-kit's own CI forward `evidence` and judge with `plan-evidence: recompute`; their result jobs check out the full history.
- `resolveConfig` returns the config file's digest. The plan's core moved into `computePlan`, which the plan and the recomputing judge share.
- New `config-source` input on `ci-kit/plan` and `ci-kit/result` (and `--config-source` in the CLI). With `base`, a pull request is planned and judged by `.github/ci-kit.json` from its base commit, read with git or the contents API, so it can't narrow its own jobs by editing the config. The default stays `workspace`. A base with no config runs every job and requires every job in `needs` to succeed, release jobs included, so ci-kit is best adopted on the default branch first. "No config" needs proof: git must read the base's tree, and a contents-API 404 counts only once the API finds the commit itself. Any other failure to read the base config fails the plan and CI result. A pull request that deletes the config is reported as changing it ([#14](https://github.com/alipajand/ci-kit/issues/14)).
- `ci-kit/result` takes a `token` input (default `github.token`, `contents: read`) to read the base's config.
- New lint rule `config-source`: the plan and result steps must read the config from the same source. It reads ci-kit's own plan and result steps (not a local action whose path ends in `plan`) and trims the value as the runner does. RULES.md adds rules 27 and 28. README adds "Trusted config" and a sixth adoption step (code-owner review of the policy files).
- The template plans and judges with `config-source: base`, and so does ci-kit's own CI.
- Agent instruction files match without regard to case, and the list adds AGENT.md, `.github/agents/`, `.github/chatmodes/`, `.gemini/`, `.junie/`, `.kiro/`, `.clinerules/`, `.roo/`, `.codex/`, `.amazonq/` and `.continue/`. A change to one is never Markdown-only ([#15](https://github.com/alipajand/ci-kit/issues/15)).
- The plan reads changed file names with `git diff -z`. Git used to quote a name with non-ASCII characters (`"\303\244.ts"`), so no glob for the real name matched it. Globs now match a newline in a name too, so `.claude/` still matches `.claude/a<newline>b.md`.
- Every git command ci-kit runs passes `--no-replace-objects`, so a `refs/replace/*` written to the clone can't swap the config or a commit.
- An adversarial suite (`test/adversarial/`) models a hostile pull request, one file per bypass vector, each with its threat, defence and limitation. docs/ASSURANCE_CASE.md maps each vector to its defence and to the control that covers what ci-kit can't.
- New lint rule `plan-isolation`: nothing but `actions/checkout` runs in the plan job before `ci-kit/plan`. RULES.md adds rule 29. The rule reads each step from its own keys and recognizes `<owner>/ci-kit/plan` (or `$/plan` and `./plan` in ci-kit itself), so a local `./tools/plan` or a `uses:` line inside a multiline step name can't end the check early. `checkout-credentials` and `config-source` read their inputs the same way.
- Fixed a flaky property test (#13). "A failed or cancelled job never passes" also counted the plan job, but by design a plan that didn't succeed only makes every planned job required. The property now states the contract: no failed job other than the plan passes, a failed plan passes only when every planned and always-run job ran and succeeded (the plan job's own result isn't required), and with `exactPlan` a failed plan never passes. `FC_SEED=<seed> npm test` replays a failing seed. The judge is unchanged.

## 1.3.2 (2026-11-29)

A security release. Upgrade every `alipajand/ci-kit/*` pin to the 1.3.2 release commit SHA, plan and result together.

- Security ([GHSA-6w26-j475-gv7x](https://github.com/alipajand/ci-kit/security/advisories/GHSA-6w26-j475-gv7x)): `remerge` is disabled. It skipped every job when a pull request's head re-merged an earlier head that had passed, but the earlier run doesn't establish what it verified: it may have run under a different workflow, ci-kit configuration, dependency set or base branch, and the combined merge candidate never ran. So CI result could pass a change whose jobs never ran under its own verification definition. The plan no longer produces `remerge`, and CI result rejects a `remerge` plan and requires every job.
- Compatibility impact of the fix:
  - The `remerge` key is still accepted and validated. The plan ignores it and logs a warning; remove it.
  - Pull requests that `remerge` skipped now run the jobs their changes select.
  - The plan job no longer needs `actions: read`.
  - A plan action older than 1.3.2 that reports `remerge` fails CI result 1.3.2, which requires every job. Upgrade both pins together.
- Fresh verification of the merge candidate (#52):
  - New `fullLabels` config key. A ready pull request carrying one of these labels plans `full`. CI result treats a skipping plan (`impact`, `markdown`) on such a pull request as unusable and requires every job. Drafts stay blocked. Add `labeled` and `unlabeled` to the workflow's `pull_request` types so adding the label re-runs CI on the current merge candidate.
  - The starter template ships with `remerge` off, and its plan job no longer requests `actions: read`.
  - ci-kit's own CI turns `remerge` off, drops `actions: read` and uses the `ci:full` label.

## 1.3.1 (2026-11-28)

A security release. Upgrade every `alipajand/ci-kit/*` pin to the 1.3.1 release commit SHA. Nothing else changes: no input, output or configuration key is added or removed.

- Security ([GHSA-22rh-jppg-7h4h](https://github.com/alipajand/ci-kit/security/advisories/GHSA-22rh-jppg-7h4h)): on a pull request the plan reads the workspace graph at the comparison base too, with git, instead of only from the pull request's own `package.json` files. In each graph a changed file belongs to its longest-matching workspace, and the plan uses the owners and dependents from both, so a pull request's manifests can only add to a change's impact. Before, renaming a workspace's package, or adding a manifest inside another workspace when the `workspaces` patterns nest, could move a change away from the jobs that select its workspace by name. A base commit the clone doesn't hold, or a manifest that doesn't parse, fails the plan, so every job runs.

## 1.3.0 (2026-11-27)

- An opt-in `exactPlan` setting requires the result judge to see a successful, usable plan and exactly the planned job outcomes. The default keeps the all-jobs fallback.
- Lint accepts GitHub's self-repository syntax (`uses: $/path`) as this repository's own code, like `./path`. RULES.md rule 1 recommends it for in-repo actions.
- ci-kit's own CI references its actions as `$/plan`, `$/result`, `$/merge-conflict` and `$/lint`, which clears zizmor's `self-repository` notes. A scoped `.github/actionlint.yaml` ignore covers actionlint 1.7.12, which doesn't know the syntax yet.
- The plan passes only full commit SHAs from the event payload to `git diff`, so a malformed `before`/`after` value can't reach git's command line as an option.
- CI checks formatting with Prettier (`npm run format:check`, a new dev dependency) and fails below 80% line, branch or function test coverage (`npm run test:coverage`). The code is reformatted to match.
- New GOVERNANCE.md, ROADMAP.md, CODE_OF_CONDUCT.md (Contributor Covenant 2.0), docs/ARCHITECTURE.md and a security assurance case (docs/ASSURANCE_CASE.md). SECURITY.md describes the vulnerability response process. CONTRIBUTING.md adds the test policy, the coding style and the Developer Certificate of Origin sign-off.

## 1.2.1 (2026-11-20)

- Releases are published by a release workflow from a signed `v*` tag. Each one is immutable and carries the npm-packed tarball, `SHA256SUMS` and a signed SLSA build provenance attestation (`gh attestation verify`).
- Property-based tests with fast-check (the one dev dependency) for the glob matcher, Markdown-only detection, the plan, the fail-closed result judge and the API path guard.
- package.json lists the published `files`. Dependabot also watches npm.
- No change to the actions or the CLI.

## 1.2.0 (2026-11-20)

- New CodeQL workflow (the `actions` and `javascript-typescript` languages, `security-extended` queries) and an OpenSSF Scorecard workflow.
- Actions upgraded: checkout v7.0.1 and setup-node v7.1.0, in the workflows and the template.
- New SECURITY.md, CONTRIBUTING.md, CODEOWNERS, issue forms and a pull request template.
- The GitHub API client only accepts plain `/repos/<owner>/<name>/…` paths over https. A malformed repository name or pull request number in the run context is dropped before any request is made (CodeQL `js/file-access-to-http`).
- Lint escapes every regular-expression metacharacter in job ids and rule names (CodeQL `js/incomplete-sanitization`).
- README: version pinning guidance replaces the private-repository note, and the CLI examples pass `--allow-git=all` for npm 12.

## 1.1.0 (2026-11-20)

- Agent instruction files (AGENTS.md, CLAUDE.md, GEMINI.md, Copilot instructions and prompts, `.claude/`, `.cursor/`, `.windsurf/`) never count as Markdown-only, so a change to one always runs the always-run jobs.
- The template gains an `agents` job: agent-readiness-action with the agent-context-doctor audit and a no-drop baseline, plus advisory agent-pr-reviewer-lite annotations. ci-kit runs the same job on itself.
- RULES.md gains the agent instruction rules (22–26).
- AGENTS.md and CLAUDE.md for agents working on ci-kit.

## 1.0.0 (2026-11-20)

- `plan`, `result`, `merge-conflict` and `lint` actions, and the `ci-kit` CLI.
- Plan modes: draft, conflict, full, remerge, markdown and impact. Planning is workspace-aware and follows dependents transitively.
- A fail-closed CI result judge, with release jobs and a manual entry point on a pinned SHA.
- Workflow lint rules: permissions, timeout, concurrency, pinned-uses, checkout-credentials, draft-ready, plus the plan and result wiring.
- Starter templates in `templates/.github/`.
