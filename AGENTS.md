# AGENTS.md: ci-kit

Instructions for AI coding agents (Claude Code, Codex, Cursor, Copilot) working in this repository.

ci-kit plans which CI jobs a change needs and judges, at the end of a run, whether every job ran as planned. Read [README.md](README.md) for what it does and [RULES.md](RULES.md) for the workflow rules it enforces.

## Commands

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

- `src/`: the logic. `plan.mjs` (modes and job selection), `result.mjs` (the fail-closed judge), `config.mjs` (`.github/ci-kit.json` validation), `lint.mjs` and `workflow.mjs` (workflow rules), `merge-conflict.mjs`, `workspaces.mjs`, `glob.mjs`, `github.mjs` (Actions I/O), `verify.mjs` (the protected verifier, API only), `release.mjs` (`ci-kit release check`, local readiness), `release-verify.mjs` (`release verify` and `verify-upgrade`, read-only remote checks), `sbom.mjs` (SBOM accuracy), `signature.mjs` (who signed a tag), `pack.mjs` (`npm pack`, `npm sbom` and tarball reading, shared with `scripts/pack-check.mjs`), `discover.mjs` (`ci-kit discover`, static discovery), `src/adapters/` (the ecosystem adapters behind `components`, `adapter/v1`), `commands.mjs` (wires I/O to logic).
- `plan/`, `result/`, `merge-conflict/`, `lint/`, `verify/`: one JavaScript action each (`action.yml` plus a two-line `index.mjs`).
- `bin/ci-kit.mjs`: the CLI.
- `schema/`: the published contracts (config JSON Schema, action inputs and outputs, the plan's `jobs` output). `test/schema.test.mjs` holds them to the code; change both together.
- `scripts/pack-check.mjs`: the reproducible-tarball check (`npm run pack:check`), which the release workflow also runs. Not in the package; its packing lives in `src/pack.mjs`.
- `templates/.github/`: the starter config and workflow consumers copy.
- `test/`: `node:test` suites; `test/fixtures/monorepo/` is a small workspace repository; `test/fixtures/compat/` holds one config per released 1.x shape with the plans that release made (`test/compat.test.mjs`); `test/adversarial/` has one file per CI bypass vector (docs/ASSURANCE_CASE.md, "Bypass vectors").

## Rules

- No runtime dependencies. Node built-ins only, Node 22+. Consumers run the actions without installing anything. fast-check (property tests) and Prettier (formatting) are the only dev dependencies.
- Fail closed. A broken config, a failed plan or an unknown answer must lead to running more, never less. CI result must never pass a skipped job that should have run.
- Keep `${{ }}` out of `action.yml` everywhere except `default:` values: the runner evaluates it even in descriptions (`test/actions.test.mjs`).
- Pin every action by full commit SHA with the tag as a comment, and every `docker://` image by digest.
- Never print a token, and never echo an input into a log or summary before validating its shape.
- A behavior change updates the README (modes, config table, what CI result requires), RULES.md when a rule changes, the templates when wiring changes, and CHANGELOG.md.
- Add or update tests next to the change; a bug fix gets a regression test. `npm run test:coverage`, `npm run format:check` and `node bin/ci-kit.mjs lint` must pass before a commit.
- Commits are signed (`-S`) and signed off (`-s`, the [DCO](CONTRIBUTING.md#developer-certificate-of-origin)). Don't rewrite pushed history or move a release tag unless the owner asks.

## Safety boundaries

- Never commit secrets, tokens or credentials, and never print one in a log, test or summary.
- Don't edit `test/fixtures/` to make a test pass. Fix the code.
- Don't weaken a lint rule to clear a finding. Use `# ci-kit-ignore: <rule> <reason>` on the line, or fix the workflow.
- Don't push to `main`, force-push, move or create tags, or change repository settings without the owner's explicit request. Releases (tags, version bumps) are the owner's decision.
- Don't add a network call outside `src/github.mjs`, and only to the GitHub API the run's token can reach.

## Reporting back

When you finish, report what changed, the commands you ran with their results (`npm run test:coverage`, `npm run format:check`, `node bin/ci-kit.mjs lint`, actionlint, zizmor), and anything you skipped or couldn't verify. Don't claim a check passed unless it ran.
