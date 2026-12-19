# Upgrading within 1.x, and moving to 2.0

Every 1.x release keeps the contracts in [VERSIONING.md](../VERSIONING.md): a config, workflow and set of action inputs that work on one 1.x release work on every later one, and plan the same. Security fixes are the exception: they can make a plan run more jobs, never fewer. 1.3.2 disabled `remerge` ([GHSA-6w26-j475-gv7x](https://github.com/alipajand/ci-kit/security/advisories/GHSA-6w26-j475-gv7x)), so a re-merge of a head that had passed, which planned no jobs, now runs the jobs its changes select, with no opt-in. What changes your setup is opt-in, a key or input you add when you want it. This guide lists those opt-ins by release, shows how to move a legacy config to `"version": 1`, and points to what 2.0 changes.

Every sample here runs in CI (`test/docs.test.mjs`) with this checkout's `ci-kit`.

## Upgrade ci-kit first, then the config

The config's schema is closed: a ci-kit that doesn't know a key rejects the config, and fails closed. So move the action pins to the new release first, then add the keys it brings. `ci-kit upgrade --to vX.Y.Z` verifies the release first, as `release verify-upgrade` does (the new pin is a release tag's commit, a newer version that descends from the old pin, and it passes every `release verify` check), and only then moves the pins, keeping a tag pin a tag; `--dry-run` shows the change. It reads GitHub, so it isn't sampled here: see the [CLI reference](../CLI.md#onboarding-commands).

## The opt-ins, by release

| Release | Opt-in | What it changes |
| --- | --- | --- |
| 1.3.0 | `exactPlan` | CI result requires a usable plan, and a skipped result for each planned job the plan deselects |
| 1.3.2 | `fullLabels` | Pull request labels that force a `full` plan on a ready pull request |
| 1.4.0 | `"version": 1` | The config is held to the published schema where the legacy reading is lenient (below) |
| 1.4.0 | `config-source: base` (action input) | A pull request is planned and judged by its base branch's config, not its own ([Trusted config](trusted-config.md)) |
| 1.4.0 | `components` | Component graphs from ecosystem manifests (`"docker"` and `"terraform"` in 1.5.0) ([Polyglot repositories](ecosystems.md)) |
| 1.5.0 | `mergeQueue` | `{ "plan": "impact" }` plans a `merge_group` run from its changes; needs `config-source: base` ([Merge queues](merge-queues.md)) |
| 1.6.0 | `workspaceDependencies`, `crossEcosystemEdges` | Declared edges between components, and edges derived between ecosystems |
| 1.6.0 | `draft` | A draft profile: the only jobs that run on a draft pull request. CI result still fails every draft |
| 1.8.0 | `.github/ci-kit-agents.json` | The agent grants file read by `ci-kit agent` and the agent governance checks ([AI agents](agents.md)) |
| 1.9.0 | `migrationDirectories`, `adrDirectory` | The `database-migration` and `adr` kinds' path envelopes for `ci-kit agent` ([AI agents](agents.md)) |
| Unreleased | `lint.requireSha` | Require a full commit SHA for ci-kit's own actions too; otherwise an exact ci-kit release tag (`@v2.0.0`) counts as pinned ([pinning](../INSTALL.md#pinning-release-tags-or-shas)) |

[CONFIGURATION.md](../CONFIGURATION.md#keys) has each key's default and meaning, and [CHANGELOG.md](../../CHANGELOG.md) has each release's known limitations. A ci-kit older than the release in the table rejects that key.

## From a legacy config to `"version": 1`

A config with no `version` key was legacy version 1 in 1.x. 2.0 refuses it, with a message that names the fix:

<!-- doctest: config fails -->
```json
{
  "workflow": ".github/workflows/ci.yml",
  "jobs": { "test": { "paths": ["src/**"] } }
}
```

`ci-kit migrate` adds `"version": 1`, and changes nothing else in the file. Run it, and merge the change, while CI still runs ci-kit 1.4.0 or later, then upgrade ([MIGRATING-2.0.md](../MIGRATING-2.0.md#the-configs-version)). It refuses a version this ci-kit doesn't read, with the usage exit code:

<!-- doctest: run exit=2 -->
```bash
ci-kit migrate --to 2 --dry-run
```

With the key, the config loads:

<!-- doctest: config -->
```json
{
  "version": 1,
  "workflow": ".github/workflows/ci.yml",
  "jobs": { "test": { "paths": ["src/**"] } }
}
```

<!-- doctest: run -->
```bash
ci-kit validate
```

<!-- doctest: output -->
```text
validate: .github/ci-kit.json is valid (version 1).
```

A warning in 1.x's legacy reading, such as an unknown key inside `lint` or `release`, is an error with `"version": 1`, so `ci-kit migrate` doesn't write a config that leaned on it: fix what `ci-kit validate` reports first.

## Moving to 2.0

[MIGRATING-2.0.md](../MIGRATING-2.0.md) says what 2.0 changes for a 1.x repository and the order to move in: `version` required, the base's config by default with `config-source: workspace` as an explicit opt-out, a missing or invalid base config failing closed, and `ci-kit upgrade` checking a 1.x → 2.0 move before it writes.
