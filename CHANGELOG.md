# Changelog

Versions follow semantic versioning. Consumers pin a release commit SHA, with the tag as a comment.

## Unreleased

- A `jvm` ecosystem adapter ([#18](https://github.com/alipajand/ci-kit/issues/18)) for Java and Kotlin, Maven and Gradle. Maven: the root `pom.xml`, `<modules>` (also those in `<profiles>`) and local parents, transitively, named by `artifactId`, with edges from `<dependency>`, `<plugin>`, `<extension>` and `<parent>`. Gradle: the root settings file's `include` projects (and their parents) at their default or literal `projectDir`, named by project path, plus `includeBuild` and `buildSrc` builds that every project depends on; edges from project paths in strings, type-safe `projects.*` accessors, `apply from` scripts (and what they reference), the root build file (from every project), `project(":x") { }` blocks and `subprojects`/`allprojects` blocks. Maven commands select a module through its own reactor (`-f <reactor>/pom.xml -pl <rel> -am`, or `-f <dir>/pom.xml` for a pom no reactor lists). It reads XML strictly (no DOCTYPE) and tokenizes Groovy and Kotlin; it never runs Maven, Gradle or build code. Anything it can't resolve statically (a property in an `artifactId` or module, a non-literal `include` or `project(...)`, `includeFlat`, `buildFileName`, a settings script applied from another file, another `projectDir`, an unresolved or missing `apply from` script, a `configure` block, a string escape it doesn't decode, a Maven module without a `pom.xml`, a directory two components claim) is unknown and plans `full`. Fixture: `test/fixtures/ecosystems/jvm/`. To reach a module only profiles list, Maven commands activate, with `-P`, the smallest set of profile ids that brings it into the reactor, the earliest declared on a tie. `-P` applies every id to every pom and profiles can be alternatives, so the ids are chosen across the whole path, not one pom at a time and never two ids one pom declares. A module with no such set, or whose search is too long, gets no Maven command rather than a guess.
- A `rust` ecosystem adapter ([#18](https://github.com/alipajand/ci-kit/issues/18)) for the `components` key. It reads Cargo packages from `Cargo.toml`: the root package, `[workspace] members` and `exclude`, and `path` dependencies, `[workspace.dependencies]` paths, `[patch]` and `[replace]` paths (transitively). Edges come from `[dependencies]`, `[dev-dependencies]` and `[build-dependencies]`, also under `[target.<cfg>]`, by key, `package` rename, path or `{ workspace = true }`. It follows the same base-plus-head rules as the other adapters. A nested `[workspace]`, a package without a name, or a path to no `Cargo.toml` is unknown and plans `full`. Fixture: `test/fixtures/ecosystems/rust/`.
- Fixed in the `go`, `python` and `rust` adapters: a directory that a glob lists first, and that a path dependency or `replace` then points at, is now still required to hold a manifest. Before, its missing manifest wasn't reported as unknown. The plan stayed `impact`, because the base graph still had the component, but it didn't fail closed on its own.

- Ecosystem adapters ([#18](https://github.com/alipajand/ci-kit/issues/18), v1.5.0 scope). A new optional `components` config key selects adapters (`node`, `python`, `go`, or `{ "adapter", "include" }`). Each one reads components, the dependencies between them and their conventional commands from the repository's manifests: npm, pnpm, Yarn and Bun workspaces (`pnpm-workspace.yaml` and the root `workspaces` field); `pyproject.toml` with uv workspaces and Poetry or uv path dependencies; `go.work` and local `go.mod` `replace` targets. Jobs select components by name in their `workspaces` list. The adapters implement a versioned interface (`adapter/v1`: `detect`, `components`, `dependencies`, `commands`, `capabilities`) of pure functions over an injected reader, and run nothing. `workspaces` keeps its meaning, and a config without `components` plans as before. New docs/ECOSYSTEMS.md has the compatibility matrix, which lists an ecosystem only when its acceptance fixture (`test/fixtures/ecosystems/`) passes. Discovery's TOML reader now decodes `\uXXXX` and `\UXXXXXXXX` escapes (it gave `?`), and its pnpm reader reports a `packages` key it can't read (quoted, flow or explicit) instead of reading no packages.
- The component graphs follow the GHSA-22rh-jppg-7h4h rules. On a pull request, every adapter reads the graph at the comparison base with git and in the checkout. A file belongs to its longest-matching component in each graph, and owners and dependents from both count. A component only the pull request declares adds impact but places no file. A missing base commit fails the plan. A manifest an adapter can't read (unparseable, a value or member pattern it doesn't read, a member or path dependency with no manifest, a symbolic link, over 1 MiB) is unknown. A change in its directory, or one that reaches a component of that ecosystem, plans `full`.
- The `workspaces` graph merge keys components by ecosystem as well as name and directory, and longest-match ownership is per graph and ecosystem. With only `workspaces`, both are as before.
- `readToml` (discovery's TOML reader) takes `{ inlineTables: true }` for the adapters: booleans, numbers and one-line inline tables, and a `malformed` flag. Discovery's own reading is unchanged.

- New `ci-kit discover [--root <dir>] [--json]` command ([#17](https://github.com/alipajand/ci-kit/issues/17), static discovery). It reads the repository's files and reports its ecosystems (npm, pnpm, Yarn and Bun workspaces, Go modules and `go.work`, Cargo workspaces, `pyproject.toml` and uv workspaces, Gradle and Maven builds), components, lockfiles, the test and build scripts in `package.json`, its workflows and its `.github/ci-kit.json`, as a sorted `ci-kit.discovery/v1` document. Each finding is `declared` or `inferred`, and anything it can't be sure of is listed as unknown with a reason. It suggests a `workspaces` value for the config when the JavaScript workspaces say it. The scan has depth, entry, file-size and byte limits, follows no symbolic link and skips `node_modules`, `.git` and `vendor`. It runs nothing and changes nothing; planning is unchanged. README adds "Repository discovery".
- New `ci-kit settings` command ([#40](https://github.com/alipajand/ci-kit/issues/40), the read-only check). It reads the branch's rules, classic branch protection, the rulesets' bypass lists, CODEOWNERS and the number of people who can push, and reports whether a pull request is required, the result job is a required check, code-owner review is on, CODEOWNERS covers the policy files, and force pushes and deletion are blocked. A setting the token can't read is reported as unknown and keeps the report from passing. It changes nothing. README adds "Settings check".
- API errors keep GitHub's message for comparison (never printed), so "Branch not protected" can be told apart from a 404 the token can't see past.
- Bootstrap integrity. With `config-source: base` and no config on the base, CI result also checks `needs` against a trusted job inventory: the `needs` of this same job (`GITHUB_JOB`) in the base's copy of the running workflow (`GITHUB_WORKFLOW_REF`). A job it lists that `needs` lacks fails, and so does one the checkout's config names. With no trusted inventory the verdict says so in a `NOTE` line; the new `bootstrap: require-inventory` input (`--bootstrap` in the CLI) fails it instead. The default, `allow`, keeps adoption possible for a new workflow. A job the reader can't take at its word (a whole-job alias, a merge key, an alias in `needs`) gives no trusted inventory rather than an empty one, a checkout config that doesn't load fails CI result, and job names are matched as own properties only (a job named `constructor` isn't taken as present).
- Plan evidence ([#26](https://github.com/alipajand/ci-kit/issues/26), the security subset). `ci-kit/plan` writes `evidence` (canonical JSON: the run, workflow, event, checked-out and compared commits, the pull request's base and head, the config's origin and `sha256` digest, a digest of the changed files, the mode and jobs) and `evidence-digest`. New `plan-evidence` input on `ci-kit/result` (and `--plan-evidence` in the CLI): `off` (the default, unchanged), `verify` (the evidence must name this run, commit and config and agree with the outputs) or `recompute` (the judge also replans from its own checkout and the plan must select at least as much). A plan that fails a check is unusable, so every planned job must have succeeded. This closes the mixed-source case #36 left open and catches stale, replayed and narrowed plans; it is a consistency check, not proof of authenticity (new docs/TRUST_MODEL.md).
- New lint rule `plan-evidence`: a result step that checks evidence (any value but `off`, an expression included) needs the plan job to forward its plan step's `evidence` output. RULES.md adds rule 30.
- The CLI rejects an option given without a value (`--plan-evidence` at the end, say) instead of using its default.
- The template and ci-kit's own CI forward `evidence` and judge with `plan-evidence: recompute`; their result jobs check out the full history.
- `resolveConfig` returns the config file's digest. The plan's core moved into `computePlan`, which the plan and the recomputing judge share.
- New `config-source` input on `ci-kit/plan` and `ci-kit/result` (and `--config-source` in the CLI). With `base`, a pull request is planned and judged by `.github/ci-kit.json` from its base commit, read with git or the contents API, so it can't narrow its own jobs by editing the config. The default stays `workspace`. A base with no config runs every job and requires every job in `needs` to succeed; any other failure to read the base config fails the plan and CI result ([#14](https://github.com/alipajand/ci-kit/issues/14)).
- `ci-kit/result` takes a `token` input (default `github.token`, `contents: read`) to read the base's config.
- New lint rule `config-source`: the plan and result steps must read the config from the same source. RULES.md adds rules 27 and 28. README adds "Trusted config" and a sixth adoption step (code-owner review of the policy files).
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
