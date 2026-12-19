# Upgrading within 1.x, and preparing for 2.0

Every 1.x release keeps the contracts in [VERSIONING.md](../VERSIONING.md): a config, workflow and set of action inputs that work on one 1.x release work on every later one, and plan the same. Security fixes are the exception: they can make a plan run more jobs, never fewer. 1.3.2 disabled `remerge` ([GHSA-6w26-j475-gv7x](https://github.com/alipajand/ci-kit/security/advisories/GHSA-6w26-j475-gv7x)), so a re-merge of a head that had passed, which planned no jobs, now runs the jobs its changes select, with no opt-in. What changes your setup is opt-in, a key or input you add when you want it. This guide lists those opt-ins by release, shows how to move a legacy config to `"version": 1`, and says what 2.0 is planned to change.

Every sample here runs in CI (`test/docs.test.mjs`) with this checkout's `ci-kit`.

## Upgrade ci-kit first, then the config

The config's schema is closed: a ci-kit that doesn't know a key rejects the config, and fails closed. So move the action pins to the new release first, then add the keys it brings. `ci-kit upgrade --to vX.Y.Z` verifies the release first, as `release verify-upgrade` does (the new pin is a release tag's commit, a newer version that descends from the old pin, and it passes every `release verify` check), and only then moves the pins; `--dry-run` shows the change. It reads GitHub, so it isn't sampled here: see the [CLI reference](../CLI.md#onboarding-commands).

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

The [README](../../README.md#configuration) has each key's default and meaning, and [CHANGELOG.md](../../CHANGELOG.md) has each release's known limitations. A ci-kit older than the release in the table rejects that key.

## From a legacy config to `"version": 1`

A config with no `version` key is legacy version 1: it is read exactly as 1.x always read it, and `ci-kit validate` says so:

<!-- doctest: config -->
```json
{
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
validate: .github/ci-kit.json is valid (legacy version 1, no version key).
validate: This ci-kit config has no "version" key, so it is read as legacy version 1. ci-kit 2.0 is planned to require it (#44): add "version": 1 once ci-kit validate shows no warnings. Nothing else changes in 1.x.
```

`ci-kit migrate` rewrites a config to a newer config version. Version 1 is the only one so far, so it has nothing to rewrite, and says what to do instead:

<!-- doctest: run -->
```bash
ci-kit migrate --dry-run
```

<!-- doctest: output -->
```text
note: .github/ci-kit.json is already version 1: nothing to migrate
note: .github/ci-kit.json has no version key (legacy version 1): add "version": 1 once ci-kit validate shows no warnings
```

It refuses a version this ci-kit doesn't read, with the usage exit code:

<!-- doctest: run exit=2 -->
```bash
ci-kit migrate --to 2 --dry-run
```

Once `ci-kit validate` shows no warnings, add the key. Nothing else about the plan changes:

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

A warning in the legacy reading, such as an unknown key inside `lint` or `release`, is an error with `"version": 1`: fix it before adding the key.

## Preparing for 2.0

2.0 is planned, not released, and its scope may change; [#44](https://github.com/alipajand/ci-kit/issues/44) tracks it and draft PR [#138](https://github.com/alipajand/ci-kit/pull/138) holds the work. As planned:

- the config's `version` key is required, so a legacy config stops loading: add `"version": 1` now, as above;
- a pull request is planned and judged by the trusted base branch's config by default, as `config-source: base` does in 1.x, with an explicit opt-out for the workspace's own config;
- a missing or invalid config fails closed;
- `ci-kit upgrade` refuses a transition the config isn't ready for.

What 1.x does today doesn't change: no 1.x release makes any of these the default. Each 2.0 change will come with a CHANGELOG entry saying what changed in meaning, a release that reads both versions when the config version changes, and a `ci-kit migrate` step ([VERSIONING.md](../VERSIONING.md#migrations)).
