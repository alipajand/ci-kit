# AGENTS.md: ci-kit

Instructions for AI coding agents (Claude Code, Codex, Cursor, Copilot) working in this repository.

ci-kit plans which CI jobs a change needs and judges, at the end of a run, whether every job ran as planned. Read [README.md](README.md) for what it does and [RULES.md](RULES.md) for the workflow rules it enforces.

## Commands

<!-- doctest: dev -->
```bash
npm ci --ignore-scripts       # dev dependencies only: fast-check and Prettier
npm test                      # node --test: test/**/*.test.mjs and the property tests (*.test.js)
npm run test:coverage         # what CI runs: fails below 80% line, branch or function coverage
npm run format                # Prettier; CI runs npm run format:check
node bin/ci-kit.mjs lint      # ci-kit's own workflow rules, on this repository
npm run pack:check            # the release tarball is reproducible: two packs, the same bytes
```

CI also runs actionlint and `uvx zizmor==1.31.1 --offline --min-severity medium .github/workflows templates/.github/workflows`. Run them when you change a workflow or a template.

## Layout

- `src/`: the logic. `plan.mjs` (modes and job selection), `result.mjs` (the fail-closed judge), `config.mjs` (`.github/ci-kit.json` validation), `lint.mjs`, `workflow.mjs` and `expression.mjs` (workflow rules; the last evaluates concurrency-group expressions statically), `merge-conflict.mjs`, `plan-job.mjs` (what the plan job may do: lint's `plan-isolation`, the authenticity check and the verifier share it), `authenticity.mjs` (`plan-authenticity: api`: the evidence came from this run's plan step, by the run's workflow file and jobs API), `implementation.mjs` (version skew: whether the run's planner is the verifier's own ci-kit, by repository and full commit SHA, #26), `workspaces.mjs`, `graph.mjs` (one dependency graph across ecosystems: edge kinds and provenance, declared and derived edges, the bounded closure the planner follows), `glob.mjs`, `github.mjs` (Actions I/O), `encode.mjs` (one encoder per output boundary: log or terminal line, workflow command, `$GITHUB_OUTPUT`, Markdown, JSON; values stay raw inside), `verify.mjs` (the protected verifier, API only), `verify-graph.mjs` (its reconstruction of the component graphs through the git database API, #26, off by default), `release.mjs` (`ci-kit release check`, local readiness), `release-verify.mjs` (`release verify` and `verify-upgrade`, read-only remote checks), `sbom.mjs` (SBOM accuracy), `signature.mjs` (who signed a tag), `pack.mjs` (`npm pack`, `npm sbom` and tarball reading, shared with `scripts/pack-check.mjs`), `discover.mjs` (`ci-kit discover`, static discovery), `generate.mjs` (`ci-kit generate`, the planned workflow from discovery and the config, with its reviewed pin table `action-pins.json`), `src/adapters/` (the ecosystem adapters behind `components`, `adapter/v1`), `src/agent/` (R15's agent capability engine, which no action imports: `taxonomy.mjs`, the shared taxonomy; `scope.mjs`, the restricted scope language; `grants.mjs`, the grants file and its trusted loader; `history.mjs`, every version of the grants file in the trusted source's history; `classify.mjs`, the historical identity classification; `activity.mjs`, the GitHub reads the historical audit and revalidation make; `replay.mjs`, the pure replay both share (open intervals, draft history, the head check, the completeness witnesses and creation baselines under named retention assumptions, and the agent events); `authorize.mjs`, the pure evaluator and its `ci-kit.authorization/v1` record; `check.mjs`, `ci-kit agent check`, the optional read-only audit; `judge.mjs`, the judgement of one agent event both share; `revalidate.mjs`, pre-write revalidation and acknowledgement recovery, which decides whether a write may happen and performs none; `verification.mjs`, R14's verification requirement, before a change from its scope and after it as a union; `contribution.mjs`, the `ci-kit.contribution/v1` contract and the pure parts of `--check`; `plan-command.mjs`, `ci-kit agent plan` and `--check`; `envelope.mjs`, the kind envelope sources resolved at the trusted base (test directories, adapter roots, the config's agent directories), pure; `src/agent/findings/`, the pure findings importers behind `ci-kit agent findings import`, one per tool output version; `governance.mjs`, R15's agent governance checks, which the CLI's `policy check` injects and the `policy` action never reaches; `facts.mjs`, the content facts read from a blob's bytes; `context.mjs`, the trusted reads `agent authorize` makes, and `envelopeAtBase`, the one reader of a kind's envelope sources that plan, authorize, draft, publish, check and revalidation share; `command.mjs`, `ci-kit agent authorize`; `templates.mjs`, one draft template per contribution kind; `draft.mjs`, `ci-kit agent draft`, local drafts only, each authorized through R15 (a contract authorizes nothing); `publish.mjs`, `ci-kit agent publish`, which checks and never writes remotely), `src/mcp/` (R17's optional stdio MCP server, `ci-kit mcp`, which no action imports: `server.mjs` the loop, `protocol.mjs` JSON-RPC, `tools.mjs` the read-only tools over the commands' `--json` paths, `paths.mjs` in-root path checks, `gate.mjs` the mutation gate, which ships no mutation tool), `commands.mjs` (wires I/O to logic), `cli.mjs` (the onboarding commands' conventions: strict arguments, `ci-kit.<cmd>/v1` contract ids, exit codes 0–4, idempotent writes that refuse symbolic links, for a trusted checkout), `init.mjs`, `validate.mjs`, `doctor.mjs`, `explain.mjs`, `migrate.mjs`, `upgrade.mjs` (those commands; `upgrade` writes only after `release-verify.mjs` passes), `pins.mjs` (ci-kit action pins in workflows, and the release table: a pin's release is read from its commit, never its comment), `json-schema.mjs` (the schema checker `validate` and the tests share).
- `plan/`, `result/`, `merge-conflict/`, `lint/`, `verify/`, `policy/`: one JavaScript action each (`action.yml` plus a two-line `index.mjs`).
- `bin/ci-kit.mjs`: the CLI.
- `schema/`: the published contracts (config JSON Schema, action inputs and outputs, the plan's `jobs` output). `test/schema.test.mjs` holds them to the code; change both together.
- `scripts/pack-check.mjs`: the reproducible-tarball check (`npm run pack:check`), which the release workflow also runs. Not in the package; its packing lives in `src/pack.mjs`. `scripts/agent-reads-trial.mjs`: the real-API record of the reads `ci-kit agent authorize` makes (R15, #28), not in the package and not run by CI; its record is `docs/evidence/agent-reads/`. `scripts/activity-trial.mjs`: the activity listing's retention trial (#113), not in the package and not run by CI (`test/activity-trial.test.mjs` tests its merge and close comparison, its API origin, and that importing it reads nothing); its record is `docs/evidence/activity-trial/`. `scripts/graph-trial.mjs`: the component-graph reconstruction's real-API trial (#26), not in the package and not run by CI (`test/graph-trial.test.mjs` tests its checkout); its cases, results and fault run are in `docs/evidence/graph-trial/`.
- `templates/.github/`: the starter config and workflow consumers copy.
- `docs/guides/`: task guides whose samples CI executes; `docs/CLI.md`, `docs/INSTALL.md` and `docs/VERIFIER.md` hold the reference the README links to (every command, installing and verifying a release, the protected verifier); `docs/COMPATIBILITY.md` is generated by `node test/compatibility.mjs --write`. `docs/VERSIONING.md` is the compatibility and migration policy.
- `test/`: `node:test` suites; `test/fixtures/monorepo/` is a small workspace repository; `test/fixtures/compat/` holds one config per released 1.x shape with the plans that release made (`test/compat.test.mjs`); `test/fixtures/generate/` holds the workflow `ci-kit generate` writes for each fixture repository (`UPDATE_GOLDEN=1 node --test test/generate.test.mjs` rewrites them); `test/git-api.mjs` serves a git repository as the git database API for `test/verify-graph.test.mjs`; `test/adversarial/` has one file per CI bypass vector (docs/ASSURANCE_CASE.md, "Bypass vectors").

## Rules

- No runtime dependencies. Node built-ins only, Node 22+. Consumers run the actions without installing anything. fast-check (property tests) and Prettier (formatting) are the only dev dependencies.
- Fail closed. A broken config, a failed plan or an unknown answer must lead to running more, never less. CI result must never pass a skipped job that should have run.
- Keep `${{ }}` out of `action.yml` everywhere except `default:` values: the runner evaluates it even in descriptions (`test/actions.test.mjs`).
- Pin every action by full commit SHA with the tag as a comment, and every `docker://` image by digest.
- Never print a token, and never echo an input into a log or summary before validating its shape.
- A behavior change updates the README (modes, config table, what CI result requires), RULES.md when a rule changes, the templates when wiring changes, and CHANGELOG.md.
- Every fenced code block in a Markdown file needs a `<!-- doctest: … -->` line above it (`test/doctest.mjs`); guide samples must run, not skip. Regenerate docs/COMPATIBILITY.md (`node test/compatibility.mjs --write`) and docs/CLI-USAGE.md (`node test/cli-reference.mjs --write`) after changing what they read, and keep links relative and offline-checkable (`test/links.test.mjs`).
- Add or update tests next to the change; a bug fix gets a regression test. `npm run test:coverage`, `npm run format:check` and `node bin/ci-kit.mjs lint` must pass before a commit.
- Commits are signed (`-S`) and signed off (`-s`, the [DCO](CONTRIBUTING.md#developer-certificate-of-origin)). Don't rewrite pushed history or move a release tag unless the owner asks.
- Stage explicit paths and read `git diff --cached --stat` before committing; never stage `node_modules` or a link to it. A separate worktree gets its own `npm ci --ignore-scripts`: never link its `node_modules` to another checkout's, since `npm ci` through the link empties the other checkout.

## Safety boundaries

- Never commit secrets, tokens or credentials, and never print one in a log, test or summary.
- Don't edit `test/fixtures/` to make a test pass. Fix the code.
- Don't weaken a lint rule to clear a finding. Use `# ci-kit-ignore: <rule> <reason>` on the line, or fix the workflow.
- Don't push to `main`, force-push, move or create tags, or change repository settings without the owner's explicit request. Releases (tags, version bumps) are the owner's decision.
- Don't add a network call outside `src/github.mjs`, and only to the GitHub API the run's token can reach.

## Reporting back

When you finish, report what changed, the commands you ran with their results (`npm run test:coverage`, `npm run format:check`, `node bin/ci-kit.mjs lint`, actionlint, zizmor), and anything you skipped or couldn't verify. Don't claim a check passed unless it ran.
