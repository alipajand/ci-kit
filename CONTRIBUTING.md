# Contributing

Thanks for helping. Issues and pull requests are welcome. For a larger change, open an issue first so we can agree on the approach.

## Setup

Node 22 or newer (22.12 or newer to run the tests, which fast-check 5 needs). There are no runtime dependencies; fast-check (property-based tests) and Prettier (formatting) are dev dependencies.

<!-- doctest: dev -->
```bash
npm ci --ignore-scripts
npm test                 # unit and property tests
npm run test:coverage    # the same, failing below 80% line, branch or function coverage
npm run format           # format the code; CI runs npm run format:check
```

<!-- doctest: dev -->
```bash
node bin/ci-kit.mjs lint
```

If you change a workflow or a template, also run [actionlint](https://github.com/rhysd/actionlint) and `uvx zizmor==1.31.1 --offline --min-severity medium .github/workflows templates/.github/workflows` (CI also audits `test/fixtures/generate/*.yml` with `--config test/zizmor-consumer.yml`).

`npm run pack:check` checks that the tarball is reproducible (two packs, the same bytes); CI runs it with the tests, and `npm run release:check` runs it with the other local-readiness checks ([Releasing](#releasing)). After changing `engines`, an `action.yml`, a workflow's Node version or the planner, run `node test/compatibility.mjs --write`: `test/compatibility-matrix.test.mjs` fails while docs/COMPATIBILITY.md is stale.

ci-kit's own CI runs its own actions at the commit under test (`uses: $/plan`), then actionlint, zizmor and the agent checks; CodeQL and OpenSSF Scorecard run separately. The tests include property-based tests ([fast-check](https://fast-check.dev)) for the glob matcher, the plan, the result judge and the API client.

## Supported Node lines and compatibility

CI runs the tests on every supported Node line: 22 (the `engines` floor) and 24. A change that needs a newer Node raises `engines` in a major version. The **CLI tests** job also runs `ci-kit lint`, the test suite and `npm run pack:check` on macOS and Windows (Node 24), so path separators, line endings and the way npm, git and bash start are tested where they differ; coverage and formatting are checked on Linux. On Windows `test/release-no-write.test.mjs` is skipped, since it records programs through `#!/bin/sh` wrappers on PATH, which Windows never starts; so is the discovery reader's FIFO case (Windows has no FIFOs), and the tests of file names with a tab or a newline write only the names NTFS allows (`test/platform.mjs`). The repository checks out with LF on every platform ([.gitattributes](.gitattributes)), and ci-kit reads CRLF files too.

The property tests in `test/properties.test.js` run with the seed in `FC_SEED`. CI pins one (`FC_SEED` in [ci.yml](.github/workflows/ci.yml)), so a pull request never fails on a seed nobody chose. The weekly [property-test workflow](.github/workflows/properties.yml) runs a random seed on each Node line and prints it in the log and the job summary. A failing property also prints its `seed`. Replay it locally with `FC_SEED=<seed> npm test`, or start the workflow by hand with that seed.

`test/compat.test.mjs` checks that every config shape a 1.x release accepted still validates and plans the same. Each file in `test/fixtures/compat/` is one release's config with the values it normalizes to and the plans that release made, recorded by running every release's own `src/`. When a release adds a config key, add a fixture for it (`since` is that release). A failure there is a breaking change to a published config, so fix the code, not the fixture. A deliberate break, such as a security fix, keeps the fixture as the record of what the release did and goes in the test's `BREAKS` table with the release that made it, and in CHANGELOG.md.

## Roadmap issues and draft pull requests

[ROADMAP.md](ROADMAP.md) items each have an issue with a scope, acceptance criteria and the evidence a pull request needs. Work on one starts as a draft pull request linked to its issue. The pull request body lists the commits, every check from [Setup](#setup) with its result, and the acceptance criteria that are still open. A draft runs nothing but CI result, which fails it, so mark it ready when you want CI to run. The owner decides when a pull request is ready to merge.

## Rules

- No runtime dependencies: Node built-ins only.
- Fail closed: a broken config, a failed plan or an unknown answer must lead to running more, never less.
- **Tests are required.** Every new feature and every behavior change comes with tests in `test/`, and every bug fix with a regression test that fails without the fix. A pull request without them isn't merged. CI fails below 80% line, branch or function coverage.
- **Coding style.** Plain ES modules (`.mjs`), Node built-ins only, small pure functions for the decision logic, with a doc comment on each exported function. Formatting is [Prettier](https://prettier.io) with [.prettierrc.json](.prettierrc.json) and [.editorconfig](.editorconfig); CI fails when `npm run format:check` does.
- **Docs are tested.** Every code block in a Markdown file needs a `<!-- doctest: … -->` annotation, which `npm test` runs or checks (`test/doctest.mjs` lists the kinds). Relative links and anchors must resolve. docs/COMPATIBILITY.md and docs/CLI-USAGE.md are generated: run `node test/compatibility.mjs --write` or `node test/cli-reference.mjs --write` when a test says one is stale.
- A behavior change updates the docs that describe it (the README, docs/CONFIGURATION.md for modes and config keys, docs/ACTIONS.md for the wiring and what CI result requires), RULES.md when a rule changes, the templates when the wiring changes, and CHANGELOG.md under an "Unreleased" heading.
- Pin every action by full commit SHA, with the version as a comment.
- Sign your commits. `main` accepts only signed commits, through a pull request with a passing **CI result**.

## Developer Certificate of Origin

By contributing you certify the [Developer Certificate of Origin 1.1](https://developercertificate.org): that you wrote the change, or otherwise have the right to submit it under the project's MIT license. Add a `Signed-off-by` line to every commit to say so:

<!-- doctest: dev -->
```bash
git commit -s -S -m "Describe the change"
```

`-s` adds the sign-off with your Git name and email; `-S` signs the commit.

## Conduct and decisions

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). [GOVERNANCE.md](GOVERNANCE.md) says who decides what, [ROADMAP.md](ROADMAP.md) what's planned, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) how the code fits together, [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md) how releases reach npm and the Marketplace, and [docs/design/](docs/design/README.md) the design records.

[AGENTS.md](AGENTS.md) has the same rules in more detail, for people and coding agents alike.

## Releasing

Releases are the owner's call.

1. In a pull request, bump `version` in package.json, move the `## Unreleased` entries under a new `## <version> (YYYY-MM-DD)` heading in CHANGELOG.md (leaving `## Unreleased` empty), and change the action refs in the docs to the new version: the release tags (`@v<old>` to `@v<version>`) and the `# v<old>` comments. Add the previous release to `RELEASE_COMMITS` in `src/pins.mjs`, by the full SHA its signed tag names, if it isn't there: a release can't list its own commit, and `lint`, `doctor`, `policy check` and `upgrade` confirm a pin's release only from that table (`test/pins.test.mjs` checks each entry against the tags in a full clone).
2. After it merges, update your local `main` and check out the commit you accept for the release: the pull request's merge commit, the one `main` points to, never the pull request's head. Use a clean tree, and not the release branch's own worktree.
3. Run `npm run release:check -- --commit <accepted sha>` (local readiness). It is a dry run: it checks that package.json, the changelog, the tag and the action refs in the docs agree, that the tree is clean, that HEAD is the accepted commit and on `main`'s first-parent history (a pull request's head, which `main` holds only as a merge's second parent, fails: [#110](https://github.com/alipajand/ci-kit/issues/110)), that the tag doesn't exist yet, that git signs with a key listed in [.github/release-signers](.github/release-signers), that `npm pack` ships exactly the package.json `files` and packs reproducibly, and that the SBOM matches the tarball and the lockfile. It creates no tag, release or commit, pushes nothing and calls no network. Fix whatever it reports as `FAIL`.
4. Push a signed `v<version>` tag naming the accepted commit by its full SHA: `git tag -s v<version> -m v<version> <accepted sha>`, then `git push origin v<version>` (the check prints both). Never tag HEAD implicitly: v1.7.0 was tagged from the release branch's worktree, on the pull request's head instead of its merge commit.
5. When the release workflow has finished, run `node bin/ci-kit.mjs release verify --tag v<version>` (remote availability, read-only): the tag is signed by an expected key, its commit is on `main`'s first-parent history, the release is published and immutable, its assets match `SHA256SUMS`, and the attestations verify against `release.yml` at the tag. It needs `gh` for the attestations.

Changing `.github/release-signers` changes who can release, so it gets the same review as the workflows.

The [release workflow](.github/workflows/release.yml) checks the tag against package.json, main's first-parent history and the changelog (the same code, `release check --only version,changelog,branch`), so a tag on a pull request's head fails before anything is built or published, runs the tests, checks that the tarball is reproducible (two packs and an independent rebuild job must agree), and publishes the release with the tarball, a CycloneDX SBOM, `SHA256SUMS`, a build provenance attestation and an SBOM attestation.

## Reporting a vulnerability

Don't open an issue. See [SECURITY.md](SECURITY.md).
