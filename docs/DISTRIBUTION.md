# Distribution

How ci-kit reaches its users, and what has been prepared for npm and the GitHub Marketplace. Neither of those two channels is turned on. Publishing to either is the owner's decision ([GOVERNANCE.md](../GOVERNANCE.md), [ROADMAP.md](../ROADMAP.md)), and this file lists what the owner has to do by hand first.

## Channels

| Channel | Status | How a consumer uses it |
| --- | --- | --- |
| GitHub Actions at a pinned commit | Available | `uses: alipajand/ci-kit/plan@<sha> # v1.3.0` (also `result`, `merge-conflict`, `lint`) |
| CLI from GitHub | Available | `npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint` |
| Release tarball | Available, from 1.2.1 | the `ci-kit-<version>.tgz` asset of each [GitHub release](https://github.com/alipajand/ci-kit/releases), with `SHA256SUMS` and a signed SLSA provenance attestation |
| npm registry | Prepared, not published | `npx --yes ci-kit@<version> lint`, once published |
| GitHub Marketplace | Not listed | see [GitHub Marketplace](#github-marketplace) |

The README's [Install and verify](../README.md#install-and-verify) section has the commands that verify each channel.

## npm

### Package name

On 2026-11-28 `npm view ci-kit` answered 404: no package has that name. But `cikit` exists (version 0.0.0). npm blocks new unscoped names it considers too similar to an existing package ([package name guidelines](https://docs.npmjs.com/package-name-guidelines), [threats and mitigations](https://docs.npmjs.com/threats-and-mitigations)), and a name that differs from an existing one only by punctuation (`ci-kit` and `cikit`) is the usual case it refuses. The docs give no exact rule, so the only certain test is a publish. Expect `ci-kit` to be refused.

The proposed fallback is the scoped name `@alipajand/ci-kit`, which was also free on 2026-11-28. A scope has no similarity check, and it ties the package to the owner's npm account. What a rename changes:

- `name` in package.json. The command stays `ci-kit`, because `bin` names it.
- The packed file becomes `alipajand-ci-kit-<version>.tgz`. The release workflow uploads whatever `npm pack` writes, and the README's verification commands name the file.
- Install commands become `npx --yes @alipajand/ci-kit@<version> lint`.

Nothing is renamed yet. The name is the first owner decision below.

### What package.json carries

| Field | Value | Why |
| --- | --- | --- |
| `bin` | `ci-kit` → `bin/ci-kit.mjs` | the one supported entry point |
| `exports` | `{ "./package.json": "./package.json" }` | no module entry point (see below) |
| `files` | `bin/`, `src/`, the four action directories, `templates/` | the same tarball the release workflow packs and attests |
| `repository`, `bugs`, `homepage`, `license` | GitHub URLs, `MIT` | npm trusted publishing needs `repository.url` to match the repository exactly |
| `publishConfig` | `access: public`, `provenance: true`, `registry: https://registry.npmjs.org/` | a scoped package is private by default; provenance links each version to the workflow that published it; the registry is pinned so a user-level `.npmrc` can't redirect a publish |
| `private` | `true` | the safety latch: npm refuses to publish a private package |

`test/package.test.mjs` runs `npm pack --dry-run` and asserts its file list: exactly the tracked files under `files`, plus `LICENSE`, `README.md` and `package.json`, and no tests, workflows or docs. The same test checks the fields above.

### Supported entry points

The CLI (`ci-kit`, and `npx ci-kit`) is the only supported interface of the npm package. ci-kit has no JavaScript API. `exports` lists only `package.json`, so `import "ci-kit"` and deep imports such as `ci-kit/src/plan.mjs` fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`. `src/` is internal, and any release, a patch included, may change it. The actions aren't affected, because they import `src/` by relative path, and Node applies `exports` only to imports by package name.

### Publish workflow (prepared)

[docs/workflows/npm-publish.yml](workflows/npm-publish.yml) is the publish job. GitHub runs only workflows under `.github/workflows/`, so it does nothing where it is. CI lints it with actionlint and zizmor so it doesn't rot. Run by hand with a release tag (`workflow_dispatch`), it:

1. downloads the release's tarball and `SHA256SUMS`, and checks the checksum;
2. verifies the release's SLSA provenance attestation (`gh attestation verify`, signed by `release.yml` at that tag);
3. checks the packed `package.json`: the version matches the tag, the package is no longer private, `publishConfig` is intact, and there are no runtime dependencies;
4. runs `npm publish <tarball>` with npm [trusted publishing](https://docs.npmjs.com/trusted-publishers). The job's OIDC token (`id-token: write`) authenticates the publish, and npm writes its own provenance statement. No npm token exists anywhere: not in a secret, and not in `.npmrc`.

It publishes the attested release tarball instead of a fresh build, so the bytes on npm are the bytes on the GitHub release. The job runs in an `npm` environment, so a required reviewer approves each publish, and `dry-run` defaults to true. It needs npm 11.5.1 or later (Node 24 on the runner) and a GitHub-hosted runner.

### Owner checklist: npm

1. **Name.** Choose `ci-kit` or `@alipajand/ci-kit`. For the scoped name, the npm account (or organization) must own the `alipajand` scope. Rename in a pull request and update the README commands.
2. **Roadmap.** ROADMAP.md lists npm publishing under "Not planned". Move it to "Planned" in the same pull request that enables it.
3. **Enable in a release.** In the release pull request, delete `"private": true` from package.json, update the `private` assertion in `test/package.test.mjs`, and move `docs/workflows/npm-publish.yml` to `.github/workflows/npm-publish.yml`. The tarball of that release is the first one the workflow will accept.
4. **Environment.** In the repository settings, create an environment named `npm` with yourself as a required reviewer, limited to the `main` branch.
5. **Trusted publisher.** On npmjs.com, open the package's settings → Trusted Publisher → GitHub Actions: user `alipajand`, repository `ci-kit`, workflow `npm-publish.yml`, environment `npm`. npm doesn't validate the entry when you save it, and it must complete a publish within two days. npm's docs add the trusted publisher from the package's settings page. If a brand-new name can't get one before it exists, the first version needs a different path, and that is a separate owner decision. One option is a one-time manual publish of the verified release tarball with 2FA. That version would carry no npm provenance, but it would still match the release's attestation and checksum.
6. **Lock tokens out.** Under the package's Settings → Publishing access, choose "Require two-factor authentication and disallow tokens". Trusted publishing keeps working.
7. **Publish.** Run "Publish to npm" with the tag and `dry-run` checked, read the output, then run it again unchecked and approve the environment.
8. **Check.** Run the npm verification commands in the README.

## GitHub Marketplace

### Requirements

From GitHub's [publishing docs](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace) and [metadata syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax), as of 2026-11-28:

- The repository is public. ci-kit's is.
- One action metadata file, `action.yml` or `action.yaml`, at the repository root. Metadata files in subdirectories (ci-kit's four actions) are allowed but aren't listed.
- The repository should contain only the metadata file, code and files the action needs. ci-kit also has tests, docs, templates and its own workflows. Older versions of the docs flatly refused repositories with workflow files, and the current wording is softer. The release form reports problems when the listing box is ticked, so it shows whether this repository is accepted.
- The action's `name` is unique on the Marketplace, and it matches no user, organization, category or GitHub feature name.
- The publisher uses two-factor authentication and has accepted the GitHub Marketplace Developer Agreement.
- A listing is made per release, from the release form ("Publish this Action to the GitHub Marketplace", a primary category and an optional second one). GitHub doesn't review it.

### Options

**A. A root dispatcher action in this repository.** A root `action.yml` runs one JavaScript entry (`using: node24`) with a `command` input (`plan`, `result`, `merge-conflict` or `lint`) and the union of the four actions' inputs and outputs. It reuses `src/action.mjs`, and it ships in the same release as the four actions.

- Existing users don't notice it: `uses: alipajand/ci-kit/plan@<sha>` resolves `plan/action.yml` by path, whatever the root holds.
- It is one more public interface that 1.x must keep. The union of inputs and outputs is wider and vaguer than any single action.
- The entry must validate `command` against the four names before it prints anything, because `runAction` echoes an unknown command in its error.
- `${{ }}` stays out of the file except `default: ${{ github.token }}` (`test/actions.test.mjs` must cover the root file too). A JavaScript action needs no other expression.
- The Marketplace may refuse this repository because of its other files.

**B. A thin listing repository**, for example `alipajand/ci-kit-action`, holding only `action.yml`, a README and the license. It is a composite action with one step per command, each guarded by `if: inputs.command == '…'` and pinned to `alipajand/ci-kit/<command>@<sha>`.

- It meets "only the files the action needs" without changing this repository.
- Each ci-kit release needs a matching wrapper release that bumps four SHAs, and Dependabot can propose that bump.
- A user who pins the wrapper's SHA pins ci-kit transitively.

**C. Four listing repositories**, one per action. Each listing is clear, but this is four times the release work of B.

**D. No listing.** Keep the README's pinned-SHA instructions, which work today.

**Recommendation: B**, if a listing is wanted at all. A suits only if the release form accepts this repository, and it widens the 1.x surface. Either way, the Marketplace's copy-paste snippet uses a tag (`@v1.4.0`). ci-kit's README and RULES.md rule 1 still tell users to pin the commit SHA.

### Branding

`branding` goes in the listed `action.yml` only:

```yaml
branding:
  icon: check-circle
  color: green
```

- `color` is one of `white`, `black`, `yellow`, `blue`, `green`, `orange`, `red`, `purple` or `gray-dark`.
- `icon` is a [Feather](https://feathericons.com) v4.28.0 icon name, without brand icons or `coffee`, `columns`, `divide-circle`, `divide-square`, `divide`, `frown`, `hexagon`, `key`, `meh`, `mouse-pointer`, `smile`, `tool` and `x-octagon`.
- `check-circle` fits the one required check. `shield` and `git-pull-request` are alternatives.

### Sketch for option A

Not added to the repository. This is what a root `action.yml` would look like (inputs and outputs abbreviated):

```yaml
name: ci-kit
description: Change-aware CI for GitHub Actions. Plans the jobs a change needs and fails closed at the end.
author: alipajand
branding:
  icon: check-circle
  color: green
inputs:
  command:
    description: plan, result, merge-conflict or lint.
    required: true
  token:
    description: Token for the GitHub API lookups. See each action's own inputs.
    required: false
    default: ${{ github.token }}
  # … the union of the four actions' inputs, each documented as "used by <command>"
outputs:
  mode:
    description: (plan) draft, conflict, remerge, markdown, full or impact.
  # … the union of the four actions' outputs
runs:
  using: node24
  main: action.mjs
```

### Owner checklist: Marketplace

1. Pick an option (A to D).
2. Turn on 2FA, and accept the GitHub Marketplace Developer Agreement for the account that owns the listing repository.
3. Check that the action name is free: search the Marketplace for it.
4. Add `branding` to the listed `action.yml`.
5. Decide how a release gets the listing. `release.yml` publishes each release straight away, and published releases here are immutable. Either check that the listing box can still be ticked on a published release, or change `release.yml` to leave the release as a draft and publish it yourself from the release form.
6. In the release form, tick "Publish this Action to the GitHub Marketplace", fix anything it reports, and choose the categories: for example Continuous integration as primary and Code quality as secondary, if the dropdown has them.
7. Check the listing's page and its snippet, and add a line to the README pointing Marketplace users to the pinned-SHA form.
