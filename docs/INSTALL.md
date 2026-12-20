# Install, pin and verify

How to install a ci-kit release, pin it, and check that it is the release the maintainers signed. The [README](../README.md#adopting-ci-kit) has the quick start.

## Install and verify

| Channel | Status |
| --- | --- |
| The actions, pinned to a release tag or commit SHA | the supported way to run ci-kit in CI (`verify` only once set up: [VERIFIER_SETUP.md](VERIFIER_SETUP.md)) |
| The CLI, run from GitHub at a release tag or pinned commit | available |
| The release tarball on each GitHub release | available |
| npm: [`@alipajand/ci-kit`](https://www.npmjs.com/package/@alipajand/ci-kit) | published from 2.1.0 |
| GitHub Marketplace: [ci-kit change-aware CI](https://github.com/marketplace/actions/ci-kit-change-aware-ci), from [alipajand/ci-kit-action](https://github.com/alipajand/ci-kit-action) | listed from v2.1.0: a wrapper of `plan`, `result`, `merge-conflict` and `lint`, with the limits [DISTRIBUTION.md](DISTRIBUTION.md#the-decision-a-thin-listing-repository-option-b) lists |

Every release is an immutable GitHub release carrying the packed tarball, its `SHA256SUMS`, a CycloneDX SBOM, and signed build-provenance and SBOM attestations. [DISTRIBUTION.md](DISTRIBUTION.md) records how each channel is published.

**Actions.** Pin the release tag (`alipajand/ci-kit/plan@v2.2.0`), or resolve it to its commit and pin that SHA ("Pinning", below). `gh release verify` checks GitHub's attestation that the release is immutable; it doesn't check who signed the tag. If you already pin 1.4.0 or later, run `release verify` from that pin ([Verifying a release](#verifying-a-release)) before you move to a new one:

<!-- doctest: skip network: reads the release from GitHub -->
```bash
gh api repos/alipajand/ci-kit/commits/v2.2.0 --jq .sha
gh release verify v2.2.0 --repo alipajand/ci-kit
```

**First adoption.** With no earlier pin to trust, check the signer yourself before you run any ci-kit code. The maintainer's key fingerprint is `63DF B662 BD99 D9B0 D424  97BF C641 62BF 1DC9 041E`. The commands below import the key GitHub serves for the maintainer's account into a new, empty keyring (`GNUPGHOME`), so no other key you hold can satisfy the check. They verify the tag in a clone that checks nothing out, require the signature to come from that fingerprint (not from a list the tag itself supplies), and write that fingerprint as the signers file:

<!-- doctest: skip network: clones the repository and fetches the maintainer's key from GitHub -->
```bash
FPR=63DFB662BD99D9B0D42497BFC64162BF1DC9041E   # the maintainer's key, as above
export GNUPGHOME="$(mktemp -d)" &&
  curl -fsSL https://github.com/alipajand.gpg | gpg --import &&
  git clone --quiet --no-checkout https://github.com/alipajand/ci-kit ci-kit-src &&
  git -C ci-kit-src verify-tag --raw v2.2.0 2> ci-kit-tag.status &&
  grep -q '^\[GNUPG:\] GOODSIG ' ci-kit-tag.status &&
  grep -q "^\[GNUPG:\] VALIDSIG .* $FPR\$" ci-kit-tag.status &&
  echo "$FPR" > ci-kit-signers &&
  git -C ci-kit-src rev-parse 'v2.2.0^{commit}'
```

The chain stops at the first failed step. `git verify-tag` must succeed on its own; its GnuPG status lines are kept in `ci-kit-tag.status` rather than piped, so a failure can't be masked. The status must then hold `GOODSIG`, which GnuPG reports only for a good signature from a key that is neither revoked nor expired (otherwise it reports `REVKEYSIG`, `EXPKEYSIG` or `BADSIG`), and a `VALIDSIG` line naming `$FPR` as the primary key. A signature from any other key, or from a revoked one, stops the chain before anything runs. Only then run the full check from the commit the last command printed, which is the SHA to pin:

<!-- doctest: skip network: reads a published release and its attestations from GitHub -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<verified sha> release verify --tag v2.2.0 --repository alipajand/ci-kit --signers ci-kit-signers
```

**CLI from GitHub.** Pin the same release, by tag or by SHA; npm 12 refuses a git-hosted package without `--allow-git=all`:

<!-- doctest: skip synopsis: <sha> is the release commit -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#v2.2.0 lint
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint
```

**Release tarball.** Download it, verify the checksum and the build provenance, then run the CLI from the file. The commands are chained with `&&`, so a failed check stops the run before the tarball is executed. `SHA256SUMS` also lists the SBOM, so download it too:

<!-- doctest: skip network: downloads and verifies a published release -->
```bash
gh release download v2.2.0 --repo alipajand/ci-kit --pattern '*.tgz' --pattern '*.cdx.json' --pattern SHA256SUMS &&
  sha256sum --check SHA256SUMS &&   # on macOS: shasum -a 256 --check SHA256SUMS
  gh attestation verify alipajand-ci-kit-2.2.0.tgz --repo alipajand/ci-kit --signer-workflow alipajand/ci-kit/.github/workflows/release.yml --source-ref refs/tags/v2.2.0 &&
  npm exec --yes --package="$PWD/alipajand-ci-kit-2.2.0.tgz" -- ci-kit lint   # an absolute path: npm reads ./ from its project root
```

**npm.** The package is on npm from 2.1.0, as the attested release tarball itself: npm's integrity hash matches the GitHub release's, and `gh attestation verify` (above) checks the file `npm pack @alipajand/ci-kit@<version>` downloads. From 2.2.0 the release workflow publishes each version with trusted publishing and an npm provenance statement (`dist.attestations`), which `npm audit signatures` verifies. 2.1.0 was published by hand and has none ([DISTRIBUTION.md](DISTRIBUTION.md#the-first-publication-through-the-workflow)). The package's only interface is the `ci-kit` command. It has no JavaScript API, and `import` of the package or of its `src/` files is unsupported and refused:

Check the package before running it. The commands are chained with `&&`, so a failed check stops before `ci-kit` runs. Run them at the root of the project that will use ci-kit. The install adds the package as an exact dev dependency, changing package.json and the lockfile: `npm audit signatures` checks the project's declared dependencies, and would skip a package installed with `--no-save`. `npx --no` refuses to fetch anything that isn't installed. Set `VERSION` to a version npm lists (`npm view @alipajand/ci-kit versions`; ignore `0.0.0-stage`, a placeholder npm made when the package was created):

<!-- doctest: skip network: reads the package from npm -->
```bash
VERSION=2.2.0   # the release you adopt
npm view "@alipajand/ci-kit@$VERSION" dist.integrity dist.attestations.url &&
  npm install --ignore-scripts --save-dev --save-exact "@alipajand/ci-kit@$VERSION" &&
  npm audit signatures &&
  npx --no ci-kit lint
```

`--ignore-scripts` skips the install scripts of every package the command installs, not only ci-kit's (it has none). If it also installed a dependency of your project that needs its install script, a native module say, run `npm rebuild` at the project root before you build.

## Pinning: release tags or SHAs

Pin every ci-kit action to the same release, in one of two forms: plan and result in particular read each other's outputs.

- **A release tag**: `uses: alipajand/ci-kit/plan@v2.2.0`. This is what `ci-kit init` and `ci-kit generate` write.
- **A commit SHA**: `uses: alipajand/ci-kit/plan@<sha> # v2.2.0`, with `<sha>` the commit the signed `v2.2.0` tag points to and the tag as a comment. Existing SHA pins keep working.

`ci-kit lint` (`pinned-uses`), `ci-kit doctor` and `ci-kit policy check` accept a tag pin only when the repository is exactly `alipajand/ci-kit` (in any case), the tag is an exact `vMAJOR.MINOR.PATCH`, and the release is one this ci-kit knows: every earlier release from its release table, or its own version. An alias (`v2`, `v2.0`), a prerelease, a later tag, a branch, a fork's tag or a look-alike repository isn't pinned. A `# vX.Y.Z` comment is never evidence of a release: lint reads a SHA pin's release from its commit. Every other action still needs a full commit SHA, and a `docker://` image a digest. A tag pin trusts the repository's protections, a SHA pin only git ([TRUST_MODEL.md](TRUST_MODEL.md#release-tags)).

**Requiring SHAs.** A policy that accepts no tag sets `"lint": { "requireSha": true }` in `.github/ci-kit.json`: lint, doctor and policy check then require a full commit SHA for ci-kit's actions too, and `ci-kit upgrade` writes SHAs ([CONFIGURATION.md](CONFIGURATION.md#keys)). An organization's policy file can set `"requireSha": true` for `policy check` alone ([Policy check](CLI.md#policy-check)). The protected verifier needs SHA pins: it accepts a reduced plan only when the CI workflow's plan step and its own step pin the same commit ([VERIFIER_SETUP.md](VERIFIER_SETUP.md#before-you-start-reduced-plans-need-sha-pins)).

**zizmor.** zizmor's `unpinned-uses` audit asks for a hash by default, so it reports a tag pin. Allow ci-kit's tags in `.github/zizmor.yml` and keep the hash policy for every other action:

<!-- doctest: skip fragment: a zizmor configuration file -->
```yaml
rules:
  unpinned-uses:
    config:
      policies:
        "alipajand/ci-kit/*": ref-pin
```

zizmor's `ref-pin` takes any ref, a branch included; `ci-kit lint` is what holds the ref to an exact release tag ci-kit knows, so run both.

**Upgrading.** Dependabot's `github-actions` ecosystem proposes upgrades, and `ci-kit release verify-upgrade` checks one before you merge it. `ci-kit upgrade --to <tag>` moves the pins only after verifying the release: a tag pin of `alipajand/ci-kit` stays a tag when the target is a release the running ci-kit knows (run the new release's CLI to move to it by tag), and with `lint.requireSha` it writes SHAs. [CHANGELOG.md](../CHANGELOG.md) lists what each release changed. Moving from 1.x to 2.0 has an order of its own: add `version` with `ci-kit migrate` and merge it while CI still runs 1.x, then move the pins ([MIGRATING-2.0.md](MIGRATING-2.0.md)).

## Verifying a release

To check a release in one go (the tag's signature and signer, the immutable release, the release workflow run, every asset against `SHA256SUMS`, the SBOM and both attestations), or a pin bump before you merge it, run the CLI at a commit you already trust, such as your current pin (`<trusted sha>`), from GitHub. No install or checkout is needed.

With a pin older than 1.4.0, which has no `release` commands, or none, follow [first adoption](#install-and-verify) instead. `release verify` reads the maintainers' key fingerprints from `.github/release-signers` in the current directory, which your project doesn't have: take the file from the commit you trust and pass it with `--signers`. `verify-upgrade` reads it from the old pin itself:

<!-- doctest: skip network: reads a published release and its attestations from GitHub -->
```bash
gh api "repos/alipajand/ci-kit/contents/.github/release-signers?ref=<trusted sha>" -H "Accept: application/vnd.github.raw" > ci-kit-signers
npx --yes --allow-git=all github:alipajand/ci-kit#<trusted sha> release verify --tag v<version> --repository alipajand/ci-kit --signers ci-kit-signers
npx --yes --allow-git=all github:alipajand/ci-kit#<trusted sha> release verify-upgrade --from <old sha> --to <new sha> --repository alipajand/ci-kit
```

Both are read-only ([CLI](CLI.md)). In a ci-kit checkout, `node bin/ci-kit.mjs` runs the same commands.

To check the SBOM attestation on its own:

<!-- doctest: skip network: verifies a release's SBOM attestation on GitHub -->
```bash
gh attestation verify alipajand-ci-kit-2.2.0.tgz --repo alipajand/ci-kit --predicate-type https://cyclonedx.org/bom --signer-workflow alipajand/ci-kit/.github/workflows/release.yml --source-ref refs/tags/v2.2.0
```

## Rebuilding a release

You can rebuild a release yourself and compare it with the published tarball. `npm pack` writes fixed timestamps and file modes, so the same tree packed by the same npm version gives the same bytes; the release notes name the Node and npm versions the release was packed with. In a clean checkout of the tag:

<!-- doctest: skip network: downloads a release's SHA256SUMS from GitHub -->
```bash
gh release download v<version> --repo alipajand/ci-kit --pattern SHA256SUMS
node scripts/pack-check.mjs --sums SHA256SUMS
```

[scripts/pack-check.mjs](../scripts/pack-check.mjs) needs Node and npm only: it packs twice with `npm pack --ignore-scripts`, fails if the packs differ, then compares the digest with `SHA256SUMS` (or `--expect <sha256>`). The release workflow publishes nothing unless this holds: it packs twice, a separate job packs the tag again on a fresh runner, and all three digests must match.
