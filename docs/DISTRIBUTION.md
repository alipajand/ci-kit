# Distribution

How ci-kit reaches its users. Besides the actions, the CLI from GitHub and the release tarball, ci-kit ships through the npm package `@alipajand/ci-kit` (from 2.1.0, [the first publication](#the-first-publication); from 2.2.0 published by the release workflow with npm provenance, [the first publication through the workflow](#the-first-publication-through-the-workflow)) and a GitHub Marketplace listing from a separate, thin listing repository (from v2.1.0, [the listing](#the-listing)). Publishing either is the owner's step, as is every npm setting; the [checklists](#owner-checklist-npm) below list them. The repository's `npm` environment exists (created 2026-12-19: the owner as required reviewer, deployments only from `v*` tags). A trusted publisher exists ([below](#the-first-publication)), and `NPM_PUBLISH` has been `true` since 2026-12-20, when it was set for v2.2.0: every release tag now publishes to npm once the owner approves the `npm` environment.

## Channels

[INSTALL.md](INSTALL.md#install-and-verify) lists each channel's status and the commands that check it. The action paths (`alipajand/ci-kit/plan` and the others) don't change, whatever happens to npm or the Marketplace.

## Sources

Checked on 2026-11-28; the npm pages again on 2026-12-19 (trusted publishers, edited 2026-10-06; `npm trust`, edited 2026-06-02). Where a page doesn't say something, this file says so instead of guessing.

- npm: [Trusted publishing](https://docs.npmjs.com/trusted-publishers), [Creating and publishing scoped public packages](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages), [Generating provenance statements](https://docs.npmjs.com/generating-provenance-statements), [package.json `publishConfig`](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#publishconfig), [Package name guidelines](https://docs.npmjs.com/package-name-guidelines).
- GitHub: [Publishing actions in GitHub Marketplace](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace), [Metadata syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax) (`branding`, composite `runs`).

## npm

### Name

The package is `@alipajand/ci-kit`, and the command it installs stays `ci-kit` (`bin`).

- `npm view @alipajand/ci-kit` answered 404 on 2026-11-28, so the name is unpublished. The scope must belong to the owner's npm account (user `alipajand`) or to an npm organization of that name. The owner confirms this on npmjs.com.
- The unscoped `ci-kit` was also unpublished, but `cikit` exists (created 2024-03-03). npm's name guidelines ask for names "not spelled in a similar way to another package name", and its typosquatting protection blocks such names. A scoped name avoids that question.
- From v1.4.0, the release tarball is `alipajand-ci-kit-<version>.tgz`. Releases up to v1.3.2 keep `ci-kit-<version>.tgz`.

### package.json

| Field                                       | Value                                                                         | Why                                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                                      | `@alipajand/ci-kit`                                                           | see above                                                                                                                                                                                                                                                                                |
| `bin`                                       | `ci-kit` → `bin/ci-kit.mjs`                                                   | the package's one supported interface                                                                                                                                                                                                                                                    |
| `exports`                                   | `{ "./package.json": "./package.json" }`                                      | no module entry point (see [Supported entry points](#supported-entry-points))                                                                                                                                                                                                            |
| `files`                                     | `bin/`, `src/`, the four action directories, `templates/`                     | the release tarball, unchanged                                                                                                                                                                                                                                                           |
| `repository`, `bugs`, `homepage`, `license` | GitHub URLs, `MIT`                                                            | provenance needs "a public `repository` that matches (case-sensitive)" the publishing repository, and trusted publishing needs `repository.url` to match exactly                                                                                                                         |
| `publishConfig`                             | `access: public`, `provenance: true`, `registry: https://registry.npmjs.org/` | "By default, scoped packages are published with private visibility". `access` and `registry` are documented `publishConfig` keys, and the provenance page documents `"publishConfig": { "provenance": true }`. The registry is pinned so a user-level `.npmrc` can't redirect a publish. |
| `private`                                   | removed                                                                       | npm refuses to publish a private package, and the first publish needs the release tarball to be publishable                                                                                                                                                                              |

`test/package.test.mjs` checks these fields. It also asserts `npm pack --dry-run`'s file list: exactly the tracked files under `files`, plus `LICENSE`, `README.md` and `package.json`.

### Supported entry points

The `ci-kit` command is the only supported interface of the npm package. ci-kit has no JavaScript API. `exports` lists only `package.json`, so `import "@alipajand/ci-kit"` and deep imports such as `@alipajand/ci-kit/src/plan.mjs` fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`. `src/` is internal, and any release, a patch included, may change it. The actions aren't affected, because they import `src/` by relative path, and Node applies `exports` only to imports by package name.

### Publishing from the release workflow

The `npm` job in [release.yml](../.github/workflows/release.yml) runs after the release job, and only when the repository variable `NPM_PUBLISH` is `true`. It has been `true` since 2026-12-20; with it unset, a tag push releases on GitHub only. The job:

1. downloads the release's tarball, its SBOM and `SHA256SUMS` from the release that was just published, and checks every checksum;
2. verifies the SLSA provenance attestation (`gh attestation verify`, signed by `release.yml` at `refs/tags/<tag>`);
3. checks the packed `package.json`: the name is `@alipajand/ci-kit`, the version matches the tag, the package isn't private, `publishConfig` is intact, and there are no runtime dependencies;
4. runs `npm publish <tarball> --access public --provenance` with [trusted publishing](https://docs.npmjs.com/trusted-publishers): the job's OIDC token (`id-token: write`) authenticates the publish.

What the docs say about this setup:

- **No token.** The docs support OIDC for "`npm publish`, `npm stage publish`, and the dist-tag operations". The workflow has no `NPM_TOKEN`, no `NODE_AUTH_TOKEN` and no `registry-url`, and `test/package.test.mjs` fails if one appears.
- **npm version.** Trusted publishing needs "npm CLI version 11.5.1 or later and Node version 22.14.0 or higher", and it runs only on GitHub-hosted runners. The job checks the npm version and runs on `ubuntu-24.04` with Node 24.
- **Provenance.** With trusted publishing, provenance is generated "by default" for a public repository and package. `--provenance` and `publishConfig.provenance` say so explicitly.
- **The `npm` environment.** It holds a required reviewer, and the trusted publisher names it.
- **Direct publishing.** "Configurations created after Sep 03, 2026 are automatically set to allow `npm stage publish`", and direct publishing with `npm publish` is a separate choice. The job runs `npm publish`, so the trusted publisher must allow it.
- **Same bytes everywhere.** The job publishes the attested release tarball instead of rebuilding it, so the bytes on npm are the bytes on the GitHub release.

### The first publication

**2.1.0 was the first version on npm**, published by the owner on 2026-12-20 by hand (Path B below) from the verified v2.1.0 release tarball, with 2FA and no stored token:

- npm records `2.1.0` with `dist.integrity` `sha512-ZDnLBhrImjiJnhl3qxWfQgxh8lA7kwoULofu0Qrwd5LHIXivQLeH80zFpY2rTqju/mb4cflcXg6+eDCHjMlfqA==` and 143 files. The tarball it serves is byte-identical to the release's `alipajand-ci-kit-2.1.0.tgz` (SHA-256 `2e129f54af01603af15a58185eca03c2123e32fd6f0d8442a417e98eace3839c`), and `gh attestation verify` accepts it. It has no npm provenance statement, since it wasn't published from CI.
- The package was created by a staged publication, which left a public placeholder version, `0.0.0-stage`. The owner deprecated it ("placeholder from npm's staged publishing; use 2.1.0 or later"). `latest` is `2.1.0`.
- A clean install of `@alipajand/ci-kit@2.1.0` with INSTALL.md's commands passed `npm audit signatures`, `ci-kit lint` and `ci-kit doctor`, and `import "@alipajand/ci-kit"` was refused (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
- **The trusted publisher was added on 2026-12-20.** `npm trust list @alipajand/ci-kit` shows one GitHub configuration: repository `alipajand/ci-kit`, file `release.yml`, environment `npm`, permissions `publish, stage publish`. npm allows one configuration per package: running `npm trust github` again answers `409 Conflict`. A configuration that hasn't completed its first publish within two days expires; this one published 2.2.0 on 2026-12-20, the day it was added, so that limit no longer applies to it ([below](#the-first-publication-through-the-workflow)).

### The first publication through the workflow

**2.2.0 was the first version published by the release workflow**, on 2026-12-20, with trusted publishing (OIDC) and an npm provenance statement:

- Before the tag, `npm trust list @alipajand/ci-kit` showed the one configuration added that day (repository `alipajand/ci-kit`, file `release.yml`, environment `npm`, permissions `publish, stage publish`), and `NPM_PUBLISH` was set to `true`. The signed tag `v2.2.0` on `f8a7f560ef043a623a3494ef48d1164fa1432c7e` (the merge commit of #173) started [release run 50648288493](https://github.com/alipajand/ci-kit/actions/runs/50648288493): "Independent rebuild" and "Release" succeeded, the owner approved the `npm` environment, and "Publish to npm" succeeded.
- The job's log: "Signed provenance statement with source and build information from GitHub Actions", published to the Sigstore transparency log (log index 4514000585), then `+ @alipajand/ci-kit@2.2.0`. npm took a few minutes to list the version.
- npm records `2.2.0` as `latest`, with `dist.integrity` `sha512-vRnstFimrb30tIi6ESAkmafYImGr4xMlhHpwfUrt6fHcO+geuzgK2wCJlbowN8AgYKxLhLBYrhJvozuJUlu43w==`, 143 files, and `dist.attestations` with an SLSA v1 provenance predicate. The tarball `npm pack @alipajand/ci-kit@2.2.0` downloads is byte-identical to the release's `alipajand-ci-kit-2.2.0.tgz` (SHA-256 `e8d4adcde7999387abd4cc59e5dc2b97c37d8318ec10f8fc41db29c38b34ebc5`, the value `release check` reported for the accepted commit), and `gh attestation verify` accepts both files.
- `ci-kit release verify --tag v2.2.0` passes all 8 checks, and `release verify-upgrade` from v2.1.0's commit to v2.2.0's all 10 (run with `GITHUB_TOKEN` set: unauthenticated, GitHub's limit of 60 requests an hour ran out and the checks came back `not verified`).
- Clean installs on 2026-12-20, each in a new directory:
  - **npm**, with INSTALL.md's commands in a new two-workspace project. `npm audit signatures` reported "1 package has a verified attestation". `init`, `validate`, `lint` and `doctor` passed, `doctor` with its two expected warnings (no CODEOWNERS, no protected verifier). `generate --write` for a config with `manual` wrote the full-branch guard, and `lint` passed on it. `import "@alipajand/ci-kit"` was refused (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
  - **GitHub**: `npx --allow-git=all github:alipajand/ci-kit#v2.2.0 lint` passed.
  - **Release tarball**: after the checksum and the attestation, `npm exec --package=<tarball> -- ci-kit lint` passed.
  - **First adoption**: the tag verified against the maintainer's fingerprint in a new keyring, and `release verify` from that commit, with that signers file, passed.
- Upgrade from 2.1.0, with the 2.2.0 CLI from npm and no `--signers`:
  - a workflow `ci-kit init` 2.1.0 wrote (tag pins) moved to `@v2.2.0`, still tags;
  - a workflow pinned to v2.1.0's commit moved to `@f8a7f560… # v2.2.0`;
  - `lint` passed on both.

What the docs said before the first publication:

The docs don't settle whether the first version of a new package can be published with OIDC, and the one page that says anything says no: the `npm trust` command's page requires that "the package you're configuring must already exist on the npm registry". So plan on Path B below: the owner publishes the first version by hand, then adds the trusted publisher.

- The trusted-publisher page starts from "your package settings on npmjs.com". It never says whether a package that has never been published can have a trusted publisher, and nothing on it says a first publish needs a token.
- "A newly created trusted publisher configuration must complete its first successful publish within 2 days", and "npm does not verify your trusted publisher configuration when you save it."
- The provenance page says a first publish must set access explicitly: `npm publish --provenance --access public`. The job passes `--access public`, and `publishConfig` repeats it.
- Provenance needs "a supported cloud CI/CD provider using a cloud-hosted runner". The page doesn't describe provenance from a local machine.

Until 2.1.0 no version was on npm, v1.9.0 included: `npm view @alipajand/ci-kit` answered 404 on 2026-12-19. v1.9.0 was released on GitHub on 2026-12-19 with `NPM_PUBLISH` unset, so its "Publish to npm" job was skipped (release run 50477374978: "Independent rebuild" and "Release" succeeded), as v1.5.0 through v1.8.0 were released on GitHub only (v1.8.0 on 2026-12-14, release run 49195200906). Publishing any version to npm waits for the owner's separate decision; releasing 1.9.0 didn't make it. When that is made, the checklist has two paths. It uses OIDC from the release workflow if npmjs.com lets the owner add a trusted publisher before the first version exists; a release's tag runs the workflow once, so that path can start only with a release whose tag is pushed after the trusted publisher and `NPM_PUBLISH` are set. Otherwise the owner publishes one version (v1.9.0, or a later one) once by hand, with 2FA and no stored token. That one version has the GitHub release's attestation but no npm provenance. Every later release goes through the workflow.

### Owner checklist: npm

Done once: steps 1 to 5 and 7 to 8 of Path B were done for 2.1.0 on 2026-12-20, and step 6 for 2.2.0 the same day. For each later release, leave `NPM_PUBLISH` at `true`, approve the `npm` environment when the "Publish to npm" job asks, and check the provenance statement: `npm view @alipajand/ci-kit@<version> dist.attestations --json` must show `provenance.predicateType` `https://slsa.dev/provenance/v1` (2.2.0 does), and the npm commands in [INSTALL.md](INSTALL.md#install-and-verify) must pass, `npm audit signatures` among them.

1. On npmjs.com, confirm that the `@alipajand` scope belongs to your account (user `alipajand`) or to an npm organization you own, and that 2FA is on.
2. In the repository settings, create an environment named `npm`:
   - add yourself as a required reviewer;
   - under deployment branches and tags, allow only tags matching `v*`.

   Done on 2026-12-19, as listed; check it under Settings → Environments → `npm`.
3. Open npmjs.com → your packages, and try to add a trusted publisher for `@alipajand/ci-kit` with these values:
   - publisher: GitHub Actions;
   - organization or user: `alipajand`;
   - repository: `ci-kit`;
   - workflow filename: `release.yml`;
   - environment: `npm`;
   - allowed actions: also allow direct publishing with `npm publish`. `npm stage publish` is always allowed, and the job doesn't use it. Leave `npm dist-tag` off.

**Path A: npm lets you add it before the package exists.**

Path A must be chosen before the release's signed tag is pushed. The release workflow runs only on a tag `push`, has no manual trigger, and pushing a tag that already exists doesn't start it again. So once a release is on GitHub without the npm job, Path A can't publish it: publish that version by hand (Path B, step 5), or start Path A with the next release. Every release tagged before the npm decision (v1.7.0 through v1.9.0 among them) can reach npm only through Path B; Path A starts with the first release tagged after it.

4. Add it as in step 3. Within two days, set the repository variable `NPM_PUBLISH` to `true` (Settings → Secrets and variables → Actions → Variables), then push the signed tag of the release to publish (one whose tag isn't pushed yet).
5. Approve the `npm` environment when the release workflow's "Publish to npm" job asks. If the two days pass first, delete the trusted publisher and add it again.

**Path B: it needs the package to exist first.**

4. Leave `NPM_PUBLISH` unset and push the signed tag of the version to publish. The GitHub release is created as before, and the npm job is skipped. For v1.9.0 this step is done: its tag was pushed on 2026-12-19 and the job was skipped (v1.8.0's on 2026-12-14 and v1.7.0's on 2026-12-05, likewise).
5. Download and verify the tarball with the release-tarball commands in [INSTALL.md](INSTALL.md#install-and-verify), with the version you chose in place of the one they name, then publish it from that file with npm 11.5.1 or later, the version the workflow's job requires:

   <!-- doctest: skip owner: the manual first publication, path B -->
   ```bash
   npm --version   # 11.5.1 or later; upgrade npm first if it's older
   npm login --registry=https://registry.npmjs.org/
   VERSION=2.1.0   # the version you chose to publish first, as in the INSTALL.md commands
   npm publish "alipajand-ci-kit-$VERSION.tgz" --access public --provenance=false --ignore-scripts
   npm logout --registry=https://registry.npmjs.org/
   ```

   `npm login` asks for 2FA, and `npm logout` revokes the login's token, so no long-lived token is left behind. Don't create an access token for this. Both name the registry the tarball's `publishConfig` publishes to, so the login is the one the publish uses, whatever your default registry is. `--provenance=false` asks npm not to generate provenance, which needs a cloud CI runner. The tarball's `publishConfig` asks for it, and the flag wins: npm's [`publish` command](https://github.com/npm/cli/blob/v11.5.1/lib/commands/publish.js) drops any `publishConfig` key that is also set on the command line. An environment variable such as `NPM_CONFIG_PROVENANCE=false` doesn't override `publishConfig`, so keep the flag. If npm stops with a provenance error anyway, nothing has been published.

6. When the release after the version you published by hand is ready to tag, run `npm trust list @alipajand/ci-kit`. If the configuration there has expired, or wasn't added, revoke it (`npm trust revoke --id <id> @alipajand/ci-kit`) and add it again as in step 3 or with the commands below. Then set `NPM_PUBLISH` to `true` and push that release's signed tag within two days of adding it. For 2.1.0's successor, the configuration added on 2026-12-20 expires about 2026-12-22 unless a release publishes through it first. From that release on, every release publishes through the workflow, with provenance. Once the package exists, the trusted publisher can also be added from the command line, with npm 11.15.0 or later, 2FA on the account, and a login (not a token that bypasses 2FA):

   <!-- doctest: skip owner: adds the trusted publisher once the package exists -->
   ```bash
   npm trust github @alipajand/ci-kit --repo alipajand/ci-kit --file release.yml --env npm --allow-publish
   npm trust list @alipajand/ci-kit
   ```

After the first publication, on either path:

7. In the package's Settings → Publishing access, choose "Require two-factor authentication and disallow tokens", then "Update Package Settings". The docs say this setting "only affects traditional token authentication", so trusted publishing keeps working.
8. Check the result with the npm verification commands in [INSTALL.md](INSTALL.md#install-and-verify).

## GitHub Marketplace

### The listing

[ci-kit change-aware CI](https://github.com/marketplace/actions/ci-kit-change-aware-ci) is listed from v2.1.0, published by the owner on 2026-12-20 from [alipajand/ci-kit-action](https://github.com/alipajand/ci-kit-action):

- The repository is MIT-licensed and holds only `action.yml`, `README.md` and `LICENSE`. Its releases are immutable, and a ruleset on `refs/tags/v*` (deletion, update, non-fast-forward, no bypass actors) matches this repository's.
- Its `v2.1.0` is a signed tag on commit `1175cd1218f8374a7a738012d7164e0c0ddd4963`, whose `action.yml` was rendered from this repository's template at v2.1.0 (step 4 below) and pins ci-kit's four actions to `52ec1d5d6bc3493382ba0973df873635fabb4308`. The release is immutable, and the listing's snippet is `alipajand/ci-kit-action@v2.1.0`.
- **v2.2.0**, published by the owner on 2026-12-20, is the listing's current release. It is a signed tag (GitHub-verified) on commit `c35789489d942171f1dfbf09d497e722747afa96`, rendered with step 4 at v2.2.0, which pins the four actions to `f8a7f560ef043a623a3494ef48d1164fa1432c7e`; only the version and that SHA changed from v2.1.0. The release is immutable, the `refs/tags/v*` ruleset (deletion, update, non-fast-forward, no bypass actors) is active, and the listing page's snippet is `alipajand/ci-kit-action@v2.2.0`. The hosted run below wasn't repeated, since the wrapper's steps didn't change; `test/marketplace.test.mjs` keeps the template in step with the actions.
- Before the listing went up, a hosted run of that `action.yml` on a temporary branch (since deleted) ran the four commands and an unknown one: `plan` set its outputs, `merge-conflict` passed on a push, `result` passed, and the unknown command failed at the first step. `lint`, run through the wrapper on that workflow, failed as the limits below say.

### Requirements

From [Publishing actions in GitHub Marketplace](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace) and [Metadata syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax):

- "Each repository must contain a single action metadata file (`action.yml` or `action.yaml`) at the root." Metadata files in subdirectories "will not be automatically listed".
- Ensure "that the repository only includes the metadata file, code, and files necessary for the action." The page doesn't say whether workflow files are allowed.
- The action must be in a public repository.
- "The `name` in the action's metadata file must be unique." It can't match an action already on the Marketplace, a GitHub user or organization (unless that owner is the one publishing), a Marketplace category, or a GitHub feature name. A GitHub user named `ci-kit` exists, so the listing can't be called just `ci-kit`.
- "Publishing requires you to use two-factor authentication."
- "The 'Publish' checkbox is disabled if the account that owns the repository has not yet accepted the GitHub Marketplace Developer Agreement."
- Listings are published per release from the release form, with a primary category and an optional second one. GitHub doesn't review them.
- `branding.color` "Can be one of: `white`, `black`, `yellow`, `blue`, `green`, `orange`, `red`, `purple`, or `gray-dark`".
- `branding.icon` names a Feather v4.28.0 icon, and `check-circle` is on the supported list.

### The decision: a thin listing repository (option B)

This repository holds tests, docs, templates and its own workflows, so it can't meet "only includes the metadata file, code, and files necessary". It keeps its four actions where they are. A separate public repository holds just a root `action.yml`, a README and the license. That action is a composite: one step per command, each pinned to `alipajand/ci-kit/<command>@<sha>` of the same release. Inside a composite, a step can `uses:` an action pinned by SHA, and its `outputs` map through `value:`.

The template is [docs/marketplace/action.template.yml](marketplace/action.template.yml). Its name isn't `action.yml`, so nothing can `uses:` it from this repository. [test/marketplace.test.mjs](../test/marketplace.test.mjs) keeps it in step with the four actions and fails when an action gains an input or output the template lacks. The template:

- has branding `color: green` and `icon: check-circle`, and is named "ci-kit change-aware CI";
- has a `command` input (`plan`, `result`, `merge-conflict` or `lint`) and every input of the four actions, with the same defaults. `needs` is optional in the template, because only `result` needs it;
- has every output: `mode`, `reason`, `jobs`, `evidence` and `evidence-digest` from `plan`, and `conflict` from `merge-conflict`;
- fails closed. A first step fails on any other command, without printing it, so an unknown command can't match no step and pass.

Limits a listing user should know:

- `ci-kit lint` recognizes the plan and result steps by their `uses:` path (`…/plan`, `…/result`). It doesn't see the wrapper, so it fails a workflow that uses it (`plan-isolation` on the wrapper's plan step, `result-job` on the result job) and can't check its wiring (`config-source`, `plan-evidence`). A hosted run of the v2.1.0 listing confirmed this, and that the four commands and the unknown-command failure work. The README of the listing repository says so, and points users who want those checks to the per-action paths. Teaching lint the wrapper is a follow-up.
- The Marketplace's copy-paste snippet uses a tag. The listing repository's releases are immutable and its `v*` tags ruleset-protected, so its README leads with the tag; ci-kit's lint still takes only `alipajand/ci-kit`'s own release tags as pinned (RULES.md rule 1), so the README says to pin a SHA where ci-kit's lint or zizmor runs, and to use the per-action paths where ci-kit's lint checks the wiring.

[docs/marketplace/README.template.md](marketplace/README.template.md) is the listing repository's README.

### Owner checklist: Marketplace

Done once:

1. Turn on 2FA, if it isn't already, and accept the GitHub Marketplace Developer Agreement for the account that will own the listing repository.
2. Create the public repository `alipajand/ci-kit-action` for the listing, with the MIT license. The listing's README names it; to use another name, change it in `docs/marketplace/README.template.md` first. Keep it free of workflows, tests and anything else the action doesn't need. Turn on immutable releases, and add a tag ruleset for `refs/tags/v*` (deletion, update and non-fast-forward, no bypass actors), as this repository has: the listing's README promises both.
3. Search the Marketplace to confirm that "ci-kit change-aware CI" is free. If it isn't, change `name:` in the template and in `test/marketplace.test.mjs` in this repository first.

For each ci-kit release from v1.4.0:

4. Render the template at that release:

   <!-- doctest: skip owner: renders the listing from a release on GitHub -->
   ```bash
   tag=v2.2.0
   sha="$(gh api repos/alipajand/ci-kit/commits/$tag --jq .sha)"
   raw() { gh api -H "Accept: application/vnd.github.raw" "repos/alipajand/ci-kit/contents/docs/marketplace/$1?ref=$sha"; }
   # Drop the template's own header comment, and the README's doctest markers, which are this repository's.
   raw action.template.yml | awk 'body || !/^#/ { body = 1; print }' \
     | sed -e "s/CI_KIT_SHA/$sha/g" -e "s/CI_KIT_VERSION/$tag/g" > action.yml
   raw README.template.md | grep -v '^<!-- doctest:' \
     | sed -e "s/CI_KIT_SHA/$sha/g" -e "s/CI_KIT_VERSION/$tag/g" > README.md
   ```

   Commit `action.yml` and `README.md` to the listing repository, with the MIT `LICENSE`. Sign the commit.

5. In the listing repository, draft a release with the same tag (`v2.2.0`):
   - tick "Publish this Action to the GitHub Marketplace", and fix anything the form reports;
   - choose the categories, for example Continuous integration as primary and Code quality as secondary, if the dropdown has them;
   - publish the release.
6. Check the listing before linking it from this repository's README:
   - the listing page shows the name and branding, and its snippet resolves;
   - `gh api repos/alipajand/ci-kit-action/immutable-releases` reports them enabled, and `gh release view <tag> --repo alipajand/ci-kit-action --json isImmutable` reports `true`;
   - `gh api repos/alipajand/ci-kit-action/rulesets` lists the active `refs/tags/v*` ruleset with no bypass actors.

## Reproduction records

Releases older than `scripts/pack-check.mjs` were reproduced by hand with `npm pack --ignore-scripts` in a clean checkout of the tag. `v1.3.0`, packed with npm 12.2.1 on Node 24.22.1, reproduces the released `ci-kit-1.3.0.tgz`: `d2d1b68573771e1cdb5fd8bde2e0b45301466778cad7ef8137e1165c20c71847`. Releases up to 1.3.2 name the tarball `ci-kit-<version>.tgz`, and those before 1.4.0 carry no SBOM.
