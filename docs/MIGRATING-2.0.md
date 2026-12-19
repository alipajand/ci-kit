# Migrating from 1.x to 2.0

ci-kit 2.0.0 is unreleased. This page says what it changes for a repository that runs 1.x, and the order to move in so no pull request is left without a passing CI result ([#44](https://github.com/alipajand/ci-kit/issues/44)). [VERSIONING.md](VERSIONING.md) is the policy behind it.

## What changes

| | 1.x | 2.0 |
| --- | --- | --- |
| `config-source` on `ci-kit/plan` and `ci-kit/result`, and `--config-source` in the CLI, when it is omitted | `workspace`: a pull request is planned and judged by its own `.github/ci-kit.json` | `base`: a pull request is planned and judged by its base commit's config, so a change to the config applies once it's merged |
| `config-source: workspace`, written out | the default | an explicit opt-out that `ci-kit lint` reports (`workspace-config`) |
| A config without `version` | read as legacy version 1, leniently in a few places; from 1.8.0 `plan` and `validate` note that 2.0 will require the key | refused: the plan fails, so every job runs, and CI result fails |
| `ci-kit migrate` on a config without `version` | writes nothing, and notes that the key is missing | adds `"version": 1` |
| A `ci-kit release` usage error (an unknown subcommand or option, a malformed value, `verify` without a repository or tag) | its message and the synopsis on stdout | the same text on stderr, and nothing on stdout, as the onboarding commands print theirs; the exit code is still 2 |
| The actions contract | `ci-kit.actions/v1` | `ci-kit.actions/v2`: the same inputs and outputs, with `config-source` defaulting to `base` ([schema](../schema/ci-kit.actions.v2.json)) |

A script that reads `ci-kit release`'s usage error from stdout reads stderr instead (`2>&1` keeps both on one stream); one that checks the exit code needs no change. A table, a `--json` document and the job summary stay on stdout as before.

Nothing else about the config changes: it is still contract version 1, held to [the same schema](../schema/ci-kit.config.v1.json), which now lists `version` as required.

## Move in this order

The order matters because 2.0 reads the base's config. The pull request that moves the pins to 2.0 is planned and judged by the config on its base branch, so that config must already have `version`. If it doesn't, 2.0 refuses it, the plan fails and CI result fails for every pull request, the upgrade included, until an administrator merges past it.

1. **Add `version`, on 1.x.** Any release from 1.4.0 reads `"version": 1`. Run `ci-kit validate`, fix what it reports, then `ci-kit migrate`, which adds the key and changes nothing else in the file. Merge that pull request while CI still runs 1.x.
2. **Decide where the config comes from.** If the plan and result steps already set `config-source: base`, as the template has since 1.4.0, nothing changes. If they omit it, 2.0 reads the base's config: a pull request that edits the config is planned and judged by the base's copy, and the change applies once it's merged. To keep the 1.x behaviour, set `config-source: workspace` on both steps with an ignore comment for the lint finding.
3. **Upgrade.** `ci-kit upgrade --to v2.0.0` checks the repository before it reads anything from GitHub. It stops (exit 3, nothing written) while the config has no `version`, and it notes each plan or result step whose meaning changes: one that omits `config-source`, and one that sets `workspace`. Then it verifies the release and moves the pins as for any upgrade. Move `ci-kit/plan` and `ci-kit/result` together.

## The config's version

A config without `version` is refused with a message that names the fix:

<!-- doctest: config fails -->
```json
{
  "jobs": { "test": { "paths": ["src/**"] } }
}
```

The same config with the key loads:

<!-- doctest: config -->
```json
{
  "version": 1,
  "jobs": { "test": { "paths": ["src/**"] } }
}
```

1.x read a config without `version` leniently: it ignored unknown keys inside `markdownOnly`, `remerge`, `release`, `manual` and `lint`, and read null as absent in a few places. 2.0 has no lenient reading, so `ci-kit migrate` checks the config as `"version": 1` before it writes, and a config that leaned on that leniency isn't written; `ci-kit validate` shows each place to fix.

<!-- doctest: repo -->
```json
{
  ".github/ci-kit.json": {
    "$schema": "https://raw.githubusercontent.com/alipajand/ci-kit/main/schema/ci-kit.config.v1.json",
    "jobs": { "test": { "paths": ["src/**"] } }
  }
}
```

`ci-kit validate` refuses it (exit 3), by the schema and the validator:

<!-- doctest: run exit=3 -->
```bash
ci-kit validate
```

<!-- doctest: output -->
```text
::error file=.github/ci-kit.json,title=ci-kit validate::must have version
::error file=.github/ci-kit.json,title=ci-kit validate::version is required: ci-kit 2.0 no longer reads a config without it as legacy version 1. Add "version": 1 (ci-kit migrate adds it; docs/MIGRATING-2.0.md)
```

`ci-kit migrate` adds the key after `$schema`, and changes nothing else in the file:

<!-- doctest: run -->
```bash
ci-kit migrate
ci-kit validate
```

<!-- doctest: output -->
```text
migrated .github/ci-kit.json (version 1 → 1)
--- a/.github/ci-kit.json
+++ b/.github/ci-kit.json
@@ -1,5 +1,6 @@
 {
   "$schema": "https://raw.githubusercontent.com/alipajand/ci-kit/main/schema/ci-kit.config.v1.json",
+  "version": 1,
   "jobs": {
     "test": {
       "paths": [
note: .github/ci-kit.json has no version key (legacy version 1, which ci-kit 2.0 refuses): added "version": 1. Merge it while CI still runs ci-kit 1.4.0 or later, then upgrade to 2.0 (docs/MIGRATING-2.0.md)
validate: .github/ci-kit.json is valid (version 1).
```

On a pull request, a base config without `version` fails closed like any base config that can't be read: the plan fails, so every job runs, and CI result fails. A base with no config at all is the adoption pull request, as in 1.x with `config-source: base`: every job runs and every job in `needs` must succeed ([Trusted config](../README.md#trusted-config)).

The `ci-kit agent` commands read the base's config the same way. Without `version`, the config's directories (`migrationDirectories`, `adrDirectory`) are unknown, so a `database-migration` or `adr` change is never inside its kind's envelope (`context-unknown`), and `agent plan` requires every job.

The configs that released 1.x versions documented without `version` are kept as they were recorded (`test/fixtures/compat/`). 2.0 refuses each one with the message above, and plans it as its release did once `ci-kit migrate` has added the key; `test/compat.test.mjs` holds both.

## Keeping the pull request's own config

`workspace` stays available for a repository that wants a pull request to plan itself with its own config, such as a private repository where every author can change the workflow anyway. Set it on both steps, and keep the lint finding with a reason on the input's line:

<!-- doctest: skip fragment: two steps of a workflow -->
```yaml
      - id: plan
        uses: alipajand/ci-kit/plan@0000000000000000000000000000000000000000 # vX.Y.Z: replace with a release commit SHA
        with:
          config-source: workspace # ci-kit-ignore: workspace-config every author can edit the workflow anyway
      # …
      - uses: alipajand/ci-kit/result@0000000000000000000000000000000000000000 # vX.Y.Z: replace with a release commit SHA
        with:
          config-source: workspace # ci-kit-ignore: workspace-config every author can edit the workflow anyway
          needs: ${{ toJSON(needs) }}
```

`"lint": { "ignore": { "workspace-config": [".github/workflows/ci.yml"] } }` in the config turns the rule off for a workflow instead. The plan and result steps must still read the same source (`config-source`).
