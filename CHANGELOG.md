# Changelog

Versions follow semantic versioning. Consumers pin a release commit SHA, with the tag as a comment.

## Unreleased

- New `ci-kit release check [--tag vX.Y.Z] [--branch <name>] [--only <check,...>]` ([#32](https://github.com/alipajand/ci-kit/issues/32), local readiness). A dry run for maintainers before they tag: package.json `version`, the tag and a dated `## X.Y.Z (YYYY-MM-DD)` CHANGELOG section agree, nothing is left under `## Unreleased`, the working tree is clean, HEAD is on the release branch (local git only), the tag doesn't exist locally, `npm pack` ships exactly the package.json `files`, and two packs give the same digest. It prints a pass/fail table and exits 1 on any failure. It never creates a tag, release or commit, never pushes and never calls the network; a test runs it in a temporary repository and checks that no ref, tag, commit or remote changed. README "CLI" and CONTRIBUTING "Releasing" describe it.
- `ci-kit release` now separates local readiness from remote availability ([#32](https://github.com/alipajand/ci-kit/issues/32)). `release check` adds `doc-refs` (the action refs in the docs name the version and pin `<sha>` or the tag's commit), `signing-key` (git signs with a key in the new `.github/release-signers`), `sbom` (the CycloneDX SBOM names the package and lists exactly the lockfile's runtime packages, covering every declared and bundled dependency) and `--sbom`, `--tarball`, `--signers` and `--no-runtime-deps`; `pack-files` now reads the packed tarball itself. New `npm run release:check`.
- New `ci-kit release verify [--tag vX.Y.Z]`, read-only: the tag is annotated, GitHub-verified and signed by an expected key; its commit is on main; the release is published and immutable; a successful `release.yml` run made it; every asset downloads and matches `SHA256SUMS` and GitHub's digest; the published SBOM matches the tarball and the tag's lockfile; and `gh attestation verify` accepts the provenance and SBOM attestations for `release.yml` at the tag ref and commit. A check that can't run is "not verified" (exit 3), never a pass.
- New `ci-kit release verify-upgrade --from <sha> --to <sha>`: upgrade provenance for a pin bump. The new SHA must be a release tag's commit, newer than and descended from the old pin, and pass `release verify`, with the signers taken from the old pin's `.github/release-signers`.
- The release workflow's SBOM step uses the shared SBOM check (`release check --only sbom --no-runtime-deps`) instead of inline JavaScript. It is stricter: the SBOM must also match the packed package.json and the lockfile.
- Asset downloads follow one redirect, only to GitHub's asset storage over https, without the token. The release checks use the API client's dot-segment rule from 1.3.2, which already allows a three-dot compare (`compare/<sha>...<ref>`); a test pins it.
- The release workflow's tag check calls `ci-kit release check --only version,changelog,branch` instead of inline shell, with the same rules (a test runs the old step and the new one on the same tags and compares). The packing moved from `scripts/pack-check.mjs` to `src/pack.mjs`, which the script and the release check share; the script's behaviour is unchanged.
- Reproducible releases and an SBOM ([#32](https://github.com/alipajand/ci-kit/issues/32), the first part). New `scripts/pack-check.mjs` (`npm run pack:check`) packs the package twice with `npm pack --ignore-scripts` and fails when the two tarballs differ; with `--sums SHA256SUMS` or `--expect <sha256>` it also compares the digest with a published one, so anyone can rebuild a release and compare it. It needs Node and npm only. CI runs it with the tests.
- The release workflow packs twice and compares the digest with an independent rebuild job (plain `npm pack` and `sha256sum` on its own runner) before it signs anything. It attaches a CycloneDX SBOM (`npm sbom`, without the dev dependencies, so it lists no components; the release fails if it ever lists one), signs an SBOM attestation for the tarball with `actions/attest`, lists the SBOM in `SHA256SUMS`, and names the Node and npm versions in the release notes. README "Versions" adds the SBOM and rebuild steps.
- ROADMAP.md is the phased roadmap for the 1.x line, linked to issues #13 to #34. New docs/ASSESSMENT.md records the v1.3.0 baseline, the findings and the gaps.
- New `ci-kit settings` command ([#40](https://github.com/alipajand/ci-kit/issues/40), the read-only check). It reads the branch's rules, classic branch protection, the rulesets' bypass lists, CODEOWNERS and GitHub's CODEOWNERS errors, and the number of people who can push. It reports whether a pull request is required, the result job is a required check, code-owner review is on in any applicable rule, CODEOWNERS gives the policy files (every root agent instruction file included, present or not) an owner GitHub can assign, the checkout's workflow and config are the branch's, and force pushes and deletion are blocked. A result job whose `name:` is an expression needs `--check`, and a config whose `workflow` isn't a plain repository path is refused. Each report line stays on one line, a file whose content isn't base64 is unknown, and an error message loses its control characters and is cut at 500 characters before it is logged. A setting the token can't read, or an answer it doesn't recognize, is reported as unknown and keeps the report from passing; a 404 counts as a missing file only once the branch's contents are readable, since GitHub answers 404 for what a token can't see too. It changes nothing. README adds "Settings check".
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
- CI tests on every supported Node line, 22 (the `engines` floor) and 24, as a matrix; the test job reports as "Test (Node 22)" and "Test (Node 24)", and CI result still judges it as one job ([#31](https://github.com/alipajand/ci-kit/issues/31)). The property tests run with a pinned `FC_SEED` in CI, and a new weekly workflow (`properties.yml`) runs them with a random seed on both lines, printing the seed so a failure replays with `FC_SEED=<seed> npm test`. A manual run takes a seed to replay. An `FC_SEED` that isn't an integer now fails the property tests instead of running with `NaN`.
- A compatibility suite (`test/compat.test.mjs`, fixtures in `test/fixtures/compat/`) checks that the config shapes v1.0.0 through v1.3.2 accepted (a fixture for each release that added a key: `exactPlan` in 1.3.0, `fullLabels` in 1.3.2) still validate to the same values and plan the same, apart from breaks the test lists with their release (the 1.3.2 `remerge` removal). The expectations were recorded by running each release's own code, v1.0.0 through v1.3.2. CONTRIBUTING.md adds "Supported Node lines and compatibility" and "Roadmap issues and draft pull requests". No change to the actions or the CLI.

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
