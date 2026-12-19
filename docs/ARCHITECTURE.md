# Architecture

ci-kit is a set of JavaScript (Node 22+) modules with no runtime dependencies. Six thin GitHub Actions and one CLI run the same commands.

## Components

<!-- doctest: skip diagram: the source layout -->
```
plan/ result/ merge-conflict/ lint/ verify/ policy/
                                       action.yml + index.mjs: runAction("<command>")
bin/ci-kit.mjs                         the CLI: the same commands from argv and the environment
        │
src/action.mjs                         reads action inputs, runs a command, sets the exit code
src/commands.mjs                       runPlan, runResult, runMergeConflict, runLint, runSettings,
                                       runRelease, runVerify, runPolicyStep, runDiscover and
                                       the other commands:
                                       I/O to logic;
                                       computePlan, shared by the plan and the recomputing judge
src/cli.mjs                            the onboarding commands' conventions: strict arguments,
                                       contract ids, exit codes, diffs, and the shared writer:
                                       idempotent, staged, refuses links, directories held open
                                       and re-checked (a trusted checkout, #82)
src/init.mjs, validate.mjs,            ci-kit init, validate, doctor and explain (local; git and
    doctor.mjs, explain.mjs            the checkout only, no network)
src/migrate.mjs                        ci-kit migrate: adds `version` to a legacy config, and
                                       runs config version steps (none yet), local
src/upgrade.mjs                        ci-kit upgrade: pins moved only after release-verify passes
src/pins.mjs                           ci-kit action pins in workflow files: the release table,
                                       the release tags ci-kit trusts, and their rewrite
src/diff.mjs, diagnose.mjs             ci-kit diff and diagnose (diagnose --run-id reads the
                                       jobs API)
src/generate.mjs                       ci-kit generate: the planned workflow from discovery and
                                       the config, with the reviewed pin table action-pins.json
src/policy.mjs                         ci-kit policy check and the policy action (GET only)
src/verify-evidence.mjs                ci-kit verify-evidence: saved run evidence, offline
src/agent/                             the agent commands (R14, R15, R16; ci-kit agent …), which
                                       no action imports: taxonomy, grants and scope, history and
                                       replay, authorize, check, revalidation, plan, findings,
                                       draft and publish
src/mcp/                               ci-kit mcp: a read-only stdio MCP server (R17) over the
                                       commands' --json paths, with no mutation tool
src/json-schema.mjs                    a small JSON Schema 2020-12 checker for ci-kit's own schemas
        │
        ├── src/github.mjs             Actions I/O: event payload, run context, outputs, summary,
        │                              the REST API client (path allowlist; POST and PATCH
        │                              only for the verifier's own check run), git
        ├── src/encode.mjs             one encoder per output boundary: a plain log or terminal
        │                              line, a workflow command, $GITHUB_OUTPUT, Markdown, JSON
        ├── src/config.mjs             loads and validates .github/ci-kit.json, fills defaults
        ├── src/config-source.mjs      which copy of the config to trust: the checkout or the base
        ├── src/plan.mjs               plan modes and job selection (pure)
        ├── src/result.mjs             the fail-closed result judge (pure)
        ├── src/evidence.mjs           canonical plan evidence and its checks (pure)
        ├── src/run-evidence.mjs       canonical run evidence, ci-kit.evidence/v1 (pure)
        ├── src/plan-job.mjs           what the plan job may do (RULES.md rule 29), shared by
        │                              lint, the authenticity check and the verifier (pure)
        ├── src/authenticity.mjs       plan-authenticity: api, by the run's workflow file and
        │                              its jobs API
        ├── src/lint.mjs, workflow.mjs workflow rules and a minimal workflow YAML reader (pure)
        ├── src/expression.mjs         a static evaluator for concurrency-group expressions (pure)
        ├── src/merge-conflict.mjs     polls the API for mergeability
        ├── src/verify.mjs             the protected verifier: a completed run judged against
        │                              the base's policy, through the API only
        ├── src/verify-graph.mjs       the verifier's component-graph reconstruction through the
        │                              git database API (off by default)
        ├── src/implementation.mjs     version skew: whether the run's planner is the verifier's
        │                              own ci-kit, by repository and full commit SHA
        ├── src/settings.mjs           the repository settings CI result relies on, assessed (pure)
        ├── src/discover.mjs           static repository discovery: a bounded scan and pure readers
        ├── src/workspaces.mjs         package workspaces and their dependents; the base-plus-head
        │                              graph merge and longest-match ownership
        ├── src/graph.mjs              one dependency graph across ecosystems: edge kinds and
        │                              provenance, declared and derived edges, the bounded closure
        ├── src/adapters/              ecosystem adapters (adapter/v1) for the `components` key:
        │   ├── index.mjs              the registry, scans, and the base-plus-head component graph
        │   ├── node.mjs, python.mjs,  one adapter per ecosystem: detect, components,
        │   │   go.mjs, rust.mjs,      dependencies, commands (pure, over a reader)
        │   │   jvm.mjs, dotnet.mjs,
        │   │   ruby.mjs, docker.mjs,
        │   │   terraform.mjs
        │   ├── xml.mjs                a strict XML reader (no DOCTYPE) for Maven and MSBuild
        │   ├── yaml.mjs               a strict block-YAML reader for Compose files
        │   ├── reader.mjs             readers: the checkout (no symbolic links), a commit (git),
        │   │                          memory (tests)
        │   └── patterns.mjs           member patterns and repository-relative paths
        ├── src/release.mjs            release check (local readiness): package.json, CHANGELOG, read-only git
        ├── src/release-verify.mjs     release verify and verify-upgrade: read-only API reads and gh
        ├── src/sbom.mjs               SBOM accuracy against the tarball and the lockfile (pure)
        ├── src/signature.mjs          who signed a tag, and git's signing key (pure)
        ├── src/pack.mjs               npm pack and npm sbom (offline for the release check), tarball reading
        └── src/glob.mjs               path globs
```

The decision logic (`plan`, `result`, `evidence`, `settings`, `lint`, `config`, `glob`, `workspaces`, `sbom`, `signature`, and the adapters over an injected reader) is pure: plain data in, plain data out. The modules that touch the outside world are small and validate what they read. `github.mjs` holds the API client, git reads, the Actions files and `gh attestation verify`; `merge-conflict.mjs` polls the API. The release commands' read-only boundaries sit in three more: `release.mjs` runs local git only through an allow-list (`readOnlyGit`) and reads the checkout's files; `release-verify.mjs` reaches the network only through `github.mjs` (GET requests, release asset downloads, `gh`) and writes only into its own temporary directory for gh; and `pack.mjs` runs `npm pack --ignore-scripts` in a temporary directory and `npm sbom`, both offline for the release check. `upgrade.mjs` reads GitHub only through `release-verify.mjs`'s reads and writes the workflows only after they pass; the other onboarding commands make no request.

## Data flow in a workflow run

1. **Plan job** (`ci-kit/plan`). Reads the event payload and run context, the changed files (`git diff` between validated commit SHAs) and the configuration. It asks the API whether the pull request conflicts. It outputs a `mode`, a `reason` and one `true`/`false` per planned job.
2. **Planned jobs** run on `needs.changes.result != 'success' || needs.changes.outputs.<job> != 'false'`, so a failed or missing plan runs them: an error leads to running more, never less.
3. **Result job** (`ci-kit/result`) runs `if: always()` with `toJSON(needs)`. It re-checks the plan against the event, then requires every job's result to match the plan. A missing, failed, cancelled or unexpected result fails it. This is the one required check.
4. **Lint** (`ci-kit/lint`) checks the workflow files and their wiring to the configuration statically.
5. **Protected verifier** (`ci-kit/verify`, optional). After the run completes, a `workflow_run` workflow on the default branch reads, through the API with its own App's token, the run, its jobs, the pull request, its changed files, and the base branch's tip with its config and workflow. It checks the run's identity and job inventory, recomputes the plan, judges the jobs, posts the `ci-kit verify` check run, and fails it if another App posts a check of that name. It runs no pull request code. A `workflow_dispatch` of the same workflow, in a protected environment, is the audited approval of a policy change (docs/TRUST_MODEL.md, docs/VERIFIER_SETUP.md).

## Design decisions

- **Fail closed.** Any error in the plan makes the judge require every job. A configuration error throws. Unknown results never pass. See [RULES.md](../RULES.md).
- **Actions, not a reusable workflow,** so each repository keeps its own jobs and runners ([ACTIONS.md](ACTIONS.md#why-actions-not-a-reusable-workflow)).
- **No runtime dependencies,** so an action runs without an install step and has a small supply-chain surface. fast-check and Prettier are development-only.
- **The policy comes from outside the change.** With `config-source: base`, a pull request is planned and judged by its base's config, so the change can't relax its own checks. The source is an action input, never a config key: a config can't vouch for itself.
- **Consistency is not authenticity.** Plan evidence binds a plan to its run, commit and config, `recompute` replans in the judge, and `plan-authenticity: api` ties the evidence to the plan step of this run's plan job (`src/authenticity.mjs`, by the run's workflow file and jobs API), but all three run inside the workflow the pull request supplies. What enforces policy from outside it is in [TRUST_MODEL.md](TRUST_MODEL.md).
- **A pull request can only add impact.** The workspace and component graphs are read at the comparison base and in the checkout, and the plan uses both. A component only the pull request declares places no file, and a manifest an adapter can't read plans `full` for what it reaches ([ECOSYSTEMS.md](ECOSYSTEMS.md)).
- **Read-only.** The actions only read: the API client sends GET requests, and git is used to read history. Outputs go to `$GITHUB_OUTPUT`; a value with a line break would be written as a heredoc and read back exactly, and `reason`, which quotes changed paths, is one line of plain text ([CONFIGURATION.md](CONFIGURATION.md#modes)).

The security side of these choices is in [ASSURANCE_CASE.md](ASSURANCE_CASE.md).
