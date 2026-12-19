# Installing and verifying ci-kit

How to pin a ci-kit release, check that it is the release the maintainers signed, and rebuild it yourself. The [README](../README.md#adopting-ci-kit) has the quick start.

## Versions

Pin a release commit SHA, never a tag or a branch: `alipajand/ci-kit/plan@<sha> # v2.0.0`, with `<sha>` the commit that the signed `v2.0.0` tag points to ([Install and verify](#install-and-verify) shows how to resolve and check it). Pin every ci-kit action to the same release: plan and result in particular read each other's outputs. Release tags are immutable. Every release commit and tag is signed, and [CHANGELOG.md](../CHANGELOG.md) lists what changed. Dependabot's `github-actions` ecosystem proposes upgrades.

From 1.2.1, the [release workflow](../.github/workflows/release.yml) publishes each release from its tag. Every release is immutable and carries the packed tarball, its `SHA256SUMS`, and a signed SLSA build provenance attestation. To verify a download:

<!-- doctest: skip network: verifies a published release on GitHub -->
```bash
gh attestation verify alipajand-ci-kit-2.0.0.tgz --repo alipajand/ci-kit --signer-workflow alipajand/ci-kit/.github/workflows/release.yml --source-ref refs/tags/v2.0.0
gh release verify v2.0.0 --repo alipajand/ci-kit
```

Releases up to 1.3.2 name the tarball `ci-kit-<version>.tgz`.

From 1.4.0 (1.3.2 and earlier have none), each release also carries a CycloneDX SBOM (`alipajand-ci-kit-<version>.cdx.json`, from `npm sbom`, without the dev dependencies: it lists no components, because ci-kit has no runtime dependencies) and a signed SBOM attestation for the tarball. The release workflow publishes nothing unless the tarball is reproducible: it packs it twice, and a separate job packs the tag again on a fresh runner, and all three SHA-256 digests must match. To check the SBOM attestation:

<!-- doctest: skip network: verifies a release's SBOM attestation on GitHub -->
```bash
gh attestation verify alipajand-ci-kit-2.0.0.tgz --repo alipajand/ci-kit --predicate-type https://cyclonedx.org/bom --signer-workflow alipajand/ci-kit/.github/workflows/release.yml --source-ref refs/tags/v2.0.0
```

To check a release in one go (the tag's signature and signer, the immutable release, the release workflow run, every asset against `SHA256SUMS`, the SBOM and both attestations), or a pin bump before you merge it, run the CLI at a commit you already trust, such as your current pin (`<trusted sha>`), from GitHub. No install or checkout is needed.

The `release` commands exist from 1.4.0, so `<trusted sha>` must be the commit of a 1.4.0 release or later; with an older pin, or none, follow the [first adoption](#install-and-verify) steps below instead. `release verify` reads the maintainers' key fingerprints from `.github/release-signers` in the current directory, which your project doesn't have: take the file from the commit you trust and pass it with `--signers`. `verify-upgrade` reads it from the old pin itself:

<!-- doctest: skip network: reads a published release and its attestations from GitHub -->
```bash
gh api "repos/alipajand/ci-kit/contents/.github/release-signers?ref=<trusted sha>" -H "Accept: application/vnd.github.raw" > ci-kit-signers
npx --yes --allow-git=all github:alipajand/ci-kit#<trusted sha> release verify --tag v<version> --repository alipajand/ci-kit --signers ci-kit-signers
npx --yes --allow-git=all github:alipajand/ci-kit#<trusted sha> release verify-upgrade --from <old sha> --to <new sha> --repository alipajand/ci-kit
```

Both are read-only ([CLI](CLI.md)). In a ci-kit checkout, `node bin/ci-kit.mjs` runs the same commands.

You can rebuild a release yourself and compare it with the published tarball. `npm pack` writes fixed timestamps and file modes, so the same tree packed by the same npm version gives the same bytes; the release notes name the Node and npm versions the release was packed with. In a clean checkout of the tag:

<!-- doctest: skip network: downloads a release's SHA256SUMS from GitHub -->
```bash
gh release download v<version> --repo alipajand/ci-kit --pattern SHA256SUMS
node scripts/pack-check.mjs --sums SHA256SUMS
```

[scripts/pack-check.mjs](../scripts/pack-check.mjs) needs Node and npm only: it packs twice with `npm pack --ignore-scripts`, fails if the packs differ, then compares the digest with `SHA256SUMS` (or `--expect <sha256>`). For a release older than the script, the same check by hand:

<!-- doctest: skip network: needs a clean checkout of the v1.3.0 tag -->
```bash
npm pack --ignore-scripts --silent && shasum -a 256 ci-kit-1.3.0.tgz
```

`v1.3.0` packed with npm 12.2.1 on Node 24.22.1 reproduces the released `ci-kit-1.3.0.tgz`: `d2d1b68573771e1cdb5fd8bde2e0b45301466778cad7ef8137e1165c20c71847`.


## Install and verify

| Channel | Status |
| --- | --- |
| The actions, pinned to a release commit SHA | the supported way to run ci-kit in CI (`verify` only once set up: [Protected verifier](../README.md#protected-verifier)) |
| The CLI, run from GitHub at a pinned commit | available |
| The release tarball on each GitHub release | available from 1.2.1: `ci-kit-<version>.tgz`, and `alipajand-ci-kit-<version>.tgz` from 1.4.0 |
| npm: [`@alipajand/ci-kit`](https://www.npmjs.com/package/@alipajand/ci-kit) | prepared, not yet published |
| GitHub Marketplace, through a separate listing repository | prepared, not yet listed |

The action paths (`alipajand/ci-kit/plan@<sha>` and the others) stay as they are. [docs/DISTRIBUTION.md](DISTRIBUTION.md) covers the npm package, the Marketplace listing and the steps left to the owner.

**Actions.** Resolve the tag to its commit, check the release, and pin that SHA. `gh api` only resolves the tag, and `gh release verify` checks GitHub's attestation that the release is immutable. Neither checks who signed the tag. If you already pin 1.4.0 or later, run `release verify --tag v2.0.0` from that pin with `--signers`, as [above](#versions), before you pin the new SHA:

<!-- doctest: skip network: reads the release from GitHub -->
```bash
gh api repos/alipajand/ci-kit/commits/v2.0.0 --jq .sha
gh release verify v2.0.0 --repo alipajand/ci-kit
```

**First adoption.** With no earlier pin to trust, check the signer yourself before you run any ci-kit code. The maintainer's key fingerprint is `63DF B662 BD99 D9B0 D424  97BF C641 62BF 1DC9 041E`. The commands below import the key GitHub serves for the maintainer's account into a new, empty keyring (`GNUPGHOME`), so no other key you hold can satisfy the check. They verify the tag in a clone that checks nothing out, require the signature to come from that fingerprint (not from a list the tag itself supplies), and write that fingerprint as the signers file:

<!-- doctest: skip network: clones the repository and fetches the maintainer's key from GitHub -->
```bash
FPR=63DFB662BD99D9B0D42497BFC64162BF1DC9041E   # the maintainer's key, as above
export GNUPGHOME="$(mktemp -d)" &&
  curl -fsSL https://github.com/alipajand.gpg | gpg --import &&
  git clone --quiet --no-checkout https://github.com/alipajand/ci-kit ci-kit-src &&
  git -C ci-kit-src verify-tag --raw v2.0.0 2> ci-kit-tag.status &&
  grep -q '^\[GNUPG:\] GOODSIG ' ci-kit-tag.status &&
  grep -q "^\[GNUPG:\] VALIDSIG .* $FPR\$" ci-kit-tag.status &&
  echo "$FPR" > ci-kit-signers &&
  git -C ci-kit-src rev-parse 'v2.0.0^{commit}'
```

The chain stops at the first failed step. `git verify-tag` must succeed on its own; its GnuPG status lines are kept in `ci-kit-tag.status` rather than piped, so a failure can't be masked. The status must then hold `GOODSIG`, which GnuPG reports only for a good signature from a key that is neither revoked nor expired (otherwise it reports `REVKEYSIG`, `EXPKEYSIG` or `BADSIG`), and a `VALIDSIG` line naming `$FPR` as the primary key. A signature from any other key, or from a revoked one, stops the chain before anything runs. Only then run the full check from the commit the last command printed, which is the SHA to pin:

<!-- doctest: skip network: reads a published release and its attestations from GitHub -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<verified sha> release verify --tag v2.0.0 --repository alipajand/ci-kit --signers ci-kit-signers
```

**CLI from GitHub.** Pin the same SHA. npm then fetches exactly that commit:

<!-- doctest: skip synopsis: <sha> is the release commit -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint
```

**Release tarball.** Download it, verify the checksum and the build provenance, then run the CLI from the file. The commands are chained with `&&`, so a failed check stops the run before the tarball is executed. From 1.4.0 the file is `alipajand-ci-kit-<version>.tgz` (up to 1.3.2, `ci-kit-<version>.tgz`), and `SHA256SUMS` also lists the SBOM, so download it too:

<!-- doctest: skip network: downloads and verifies a published release -->
```bash
gh release download v2.0.0 --repo alipajand/ci-kit --pattern '*.tgz' --pattern '*.cdx.json' --pattern SHA256SUMS &&
  sha256sum --check SHA256SUMS &&   # on macOS: shasum -a 256 --check SHA256SUMS
  gh attestation verify alipajand-ci-kit-2.0.0.tgz --repo alipajand/ci-kit --signer-workflow alipajand/ci-kit/.github/workflows/release.yml --source-ref refs/tags/v2.0.0 &&
  npm exec --yes --package="$PWD/alipajand-ci-kit-2.0.0.tgz" -- ci-kit lint   # an absolute path: npm reads ./ from its project root
```

**npm, once published.** The package isn't on npm yet: publishing is the owner's step ([docs/DISTRIBUTION.md](DISTRIBUTION.md)), and until then the commands below fail. Once it is enabled, the release workflow publishes the attested release tarball itself, so npm's integrity hash matches the GitHub release, and npm adds its own provenance statement. The first version may be published by hand without npm provenance (docs/DISTRIBUTION.md). The package's only interface is the `ci-kit` command. It has no JavaScript API, and `import` of the package or of its `src/` files is unsupported and refused:

Check the package before running it. The commands are chained with `&&`, so a failed check stops before `ci-kit` runs. Run them at the root of the project that will use ci-kit. The install adds the package as an exact dev dependency, changing package.json and the lockfile: `npm audit signatures` checks the project's declared dependencies, and would skip a package installed with `--no-save`. `npx --no` refuses to fetch anything that isn't installed. Set `VERSION` to a version npm lists (`npm view @alipajand/ci-kit versions`): a release is on npm only once it is published there, so 2.0.0 needs its own publication even when an earlier version is on npm:

<!-- doctest: skip network: reads the package from npm -->
```bash
VERSION=2.0.0   # the release you adopt, once npm lists it
npm view "@alipajand/ci-kit@$VERSION" dist.integrity dist.attestations.url &&
  npm install --ignore-scripts --save-dev --save-exact "@alipajand/ci-kit@$VERSION" &&
  npm audit signatures &&
  npx --no ci-kit lint
```

`--ignore-scripts` skips the install scripts of every package the command installs, not only ci-kit's (it has none). If it also installed a dependency of your project that needs its install script, a native module say, run `npm rebuild` at the project root before you build.
