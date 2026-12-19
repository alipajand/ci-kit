# Compatibility and migration policy

This is what ci-kit promises about the things other code and other people depend on, what may change in a release, and how a change that breaks one of them reaches you ([#16](https://github.com/alipajand/ci-kit/issues/16)). [COMPATIBILITY.md](COMPATIBILITY.md) is generated from the source and lists what exists today: the runtimes, the mode for each event, the action interfaces and the CLI contracts.

## The contracts

Each contract has a version of its own, separate from the package version.

| Contract                                          | Version today                                     | Described by                                                                                    |
| ------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `.github/ci-kit.json`                             | 1 (`"version": 1`; 1.x also reads no `version` key as legacy 1) | [`schema/ci-kit.config.v1.json`](../schema/ci-kit.config.v1.json)                               |
| The actions' inputs and outputs                   | `ci-kit.actions/v2` from 2.0.0; `ci-kit.actions/v1` in 1.x | [`schema/ci-kit.actions.v2.json`](../schema/ci-kit.actions.v2.json), [`schema/ci-kit.actions.v1.json`](../schema/ci-kit.actions.v1.json) |
| The plan's `jobs` output                          | 1                                                 | [`schema/ci-kit.plan-jobs.v1.json`](../schema/ci-kit.plan-jobs.v1.json)                         |
| `ci-kit discover --json`                          | `ci-kit.discovery/v1`                                           | the CLI reference's [Repository discovery](CLI.md#repository-discovery)                                                                  |
| The `--json` documents of the onboarding commands | `ci-kit.<command>/v1`                             | `schema/ci-kit.<command>.v1.json`, listed in [COMPATIBILITY.md](COMPATIBILITY.md#cli-contracts) |
| The onboarding commands' exit codes               | 0 to 4                                            | [COMPATIBILITY.md](COMPATIBILITY.md#cli-contracts)                                              |
| Ecosystem adapters                                | `adapter/v1`                                      | [ECOSYSTEMS.md](ECOSYSTEMS.md)                                                                  |

The tests hold each schema to the code that reads or writes it (`test/schema.test.mjs`, `test/cli-conventions.test.mjs`), so a contract can't drift from what ci-kit does without failing CI.

## Schemas

ci-kit publishes machine-readable contracts in [`schema/`](../schema/), part of every release and of the package, whether npm or `npx github:alipajand/ci-kit#v2.0.0` installs it:

| File                                                                                                                                                 | What it describes                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci-kit.config.v1.json`                                                                                                                              | `.github/ci-kit.json`, version 1 (JSON Schema 2020-12).                                                                                                                                                                                                                                                                    |
| `ci-kit.actions.v2.json`                                                                                                                             | Every input and output of the actions, `verify` included (`ci-kit.actions/v2`, from 2.0.0): required or not, its default, and a JSON Schema for its string value. `ci-kit.actions.v1.json` (`ci-kit.actions/v1`, 1.x) stays published; version 2 differs only in `config-source`'s default, `base` instead of `workspace`. |
| `ci-kit.plan-jobs.v1.json`                                                                                                                           | The plan's `jobs` output, parsed: planned job id → `true` or `false` (JSON Schema 2020-12).                                                                                                                                                                                                                                |
| `ci-kit.<command>.v1.json`                                                                                                                           | The `--json` document of `init`, `generate`, `validate`, `doctor`, `explain`, `diff`, `migrate` and `upgrade` (`ci-kit.<command>/v1`), see [Onboarding commands](CLI.md#onboarding-commands), and of `lint`, `settings`, `release` and `result`, which take `--json` too.                                                  |
| `ci-kit.agent.v1.json`, `ci-kit.agent-check.v1.json`, `ci-kit.authorization.v1.json`, `ci-kit.agent-grants.v1.json`, `ci-kit.agent-taxonomy.v1.json` | 1.8.0, R15: the `--json` documents of `ci-kit agent authorize` and `ci-kit agent check`, the decision record inside them, the grants file `.github/ci-kit-agents.json`, and the shared agent taxonomy ([CLI.md](CLI.md#agent-authorization)).                                                                              |
| `ci-kit.agent-plan.v1.json`, `ci-kit.contribution.v1.json`, `ci-kit.agent-findings.v1.json`                                                          | 1.8.0, R14: the `--json` documents of `ci-kit agent plan` and `ci-kit agent findings import`, and the contribution contract inside them ([CLI.md](CLI.md#agent-plan)).                                                                                                                                                     |
| `ci-kit.agent-draft.v1.json`, `ci-kit.agent-publish.v1.json`                                                                                         | 1.9.0, R16: the `--json` documents of `ci-kit agent draft` and `ci-kit agent publish` ([CLI.md](CLI.md#agent-draft)).                                                                                                                                                                                                      |
| `ci-kit.explain-path.v1.json`                                                                                                                        | The `--json` document of `ci-kit explain <path>` (`ci-kit.explain-path/v1`, 1.7.0): owners, edges with their provenance, chains and the jobs one path selects.                                                                                                                                                             |

The config validator also checks rules the schema doesn't: a job id appears only once across `jobs`, `alwaysRun`, `release.jobs`, `planJob` and `resultJob`; at most one job claims the `"*"` workspace; every `manual.jobs` entry is in `release.jobs`; no adapter is listed twice in `components`; and every `components` `include` pattern is one ci-kit can read. A config the schema rejects is always rejected. 1.x also reads a config without `version`, leniently where it always was: it ignores unknown keys inside `markdownOnly`, `remerge`, `release`, `manual` and `lint`, and reads null as absent in a few places. 2.0.0 has no lenient reading: the schema requires `version`, and so does the validator. The tests (`test/schema.test.mjs`) hold the schemas, the validator, every `action.yml` and the plan's outputs to each other, so drift fails CI.

## What a version allows

- **Additive changes stay in the same version.** A new optional config key, a new action input with a default, a new output, a new property in a `--json` document, a new enum value where the schema's description allows one, a new adapter id, a new CLI command or option. Read a `--json` document ignoring properties you don't know. The plan's `jobs` output is different: its keys are job ids, not fields, so keep every entry, including a job you don't recognise (dropping one loses a job the plan selected). The output schemas describe documents as open for this reason; ci-kit's own tests close them, so nothing appears undocumented. The config is the exception: its schema is closed (`additionalProperties: false`), so a config that uses a new key needs a ci-kit that reads it. Upgrade ci-kit before adding the key. ci-kit always rejects an unknown top-level key. 1.x read a legacy config (no `version`) leniently, ignoring unknown keys inside `markdownOnly`, `remerge`, `release`, `manual` and `lint` with a warning; 2.0 refuses a config without `version`, and with `"version": 1` those keys are errors.
- **A breaking change needs a new version.** Removing something, renaming it, making it required, narrowing what it accepts, or changing what it means. The new version gets its own schema file (`ci-kit.config.v2.json`, `ci-kit.<command>.v2.json`) and its own contract id. The old file stays published.
- **The package follows semantic versioning over all of them.** A release that drops a contract version, or changes a default that changes what a plan selects, is a major release. A release that adds a contract version is a minor release, and the version before it is still read.
- **Fail closed across versions.** A ci-kit that meets a config version it doesn't read rejects the config: the plan fails and CI result requires every job. An older ci-kit never reads a newer config as if it were an older one.

## The config's version

The config's `version` key is the switch between config contracts. `$schema` is for editors: ci-kit doesn't read it (a versioned config only has to give a string), so pointing it at another schema changes nothing about how the config is read.

- **No `version`: legacy version 1 in 1.x, an error from 2.0.0.** 1.x reads it exactly as it always did, leniently in a few places ([Schemas](#schemas) lists them). 2.0.0 refuses it, with a message that points to `ci-kit migrate`, which adds the key ([#44](https://github.com/alipajand/ci-kit/issues/44), [MIGRATING-2.0.md](MIGRATING-2.0.md)).
- **`"version": 1`.** The same contract, held to the published schema, which lists `version` as required from 2.0.0. A ci-kit older than 1.4.0 rejects `version` as an unknown key, and fails closed: add it after upgrading to 1.4.0, and before upgrading to 2.0.0. Requiring a key normally needs a new schema file (above). This is the one place a published schema changes in place: `version` is the key that names the contract, a config that has it reads exactly as before, and the only config the change rejects is the one 1.x called legacy. An editor that validates a config without `version` against the schema's `main` URL flags it once 2.0.0 is on `main`.
- **Any other version** is an error in a ci-kit that doesn't read it.

In 1.x, `ci-kit validate` shows the difference before you add `version`: on a legacy config it reports each place the schema rejects as a warning with its JSON pointer, and still exits 0, because the plan accepts it. With `"version": 1` the same places are errors, and from 2.0.0 every config is held to them.

<!-- doctest: config -->
```json
{
  "$schema": "https://raw.githubusercontent.com/alipajand/ci-kit/main/schema/ci-kit.config.v1.json",
  "version": 1,
  "jobs": {
    "test": { "paths": ["src/**", "test/**"] }
  }
}
```

## Migrations

When a config version 2 exists, it comes with:

1. its schema, `schema/ci-kit.config.v2.json`, published next to version 1's;
2. a release that reads both versions, so you can upgrade ci-kit first and the config second;
3. a migration step in `ci-kit migrate` (`MIGRATIONS` in `src/migrate.mjs`), which rewrites a version 1 config as version 2, shows the diff with `--dry-run`, and writes nothing when the result wouldn't validate;
4. a CHANGELOG entry that says what changed in meaning, not only in shape.

A version is dropped only in a major release, and only after at least one minor release that read both it and its successor. The legacy reading (no `version` key) was to go with version 1; [#44](https://github.com/alipajand/ci-kit/issues/44) decided to drop it in 2.0.0 instead, while version 1 itself stays. Every release from 1.4.0 reads both forms, so a repository can add the key on 1.x before it upgrades, and must: with `config-source: base` the default, the pull request that upgrades is planned by the base's config. `ci-kit migrate` adds the key, and `ci-kit upgrade` refuses to move the pins to 2.0 while the config lacks it. As a deprecation (below), 2.0.0 also waited for a 1.x minor release that warns on a config without `version`: 1.8.0 is that release.

The [upgrade guide](guides/migrating.md) lists the opt-ins by release, and walks a legacy config to `"version": 1`; [MIGRATING-2.0.md](MIGRATING-2.0.md) says what 2.0 changes.

## Deprecations

A key or input that is going away keeps working and warns first. It warns for at least one minor release before a major release removes it, and the CHANGELOG names the release that deprecated it. When a feature has to stop working sooner, for safety, ci-kit keeps accepting the key so the config still loads, ignores it with a warning, and documents why: `remerge` is accepted and ignored since 1.3.2 ([remerge is disabled](CONFIGURATION.md#remerge-is-disabled)).

A changed default is a breaking change too. 2.0.0 changes `config-source`'s default from `workspace` to `base`, so the actions contract is `ci-kit.actions/v2`, with `ci-kit.actions/v1` still published, and `ci-kit lint` reports the old behaviour where a workflow asks for it (`workspace-config`).

## The CLI

The commands that came before the onboarding conventions (`lint`, `plan`, `result`, `merge-conflict`, `settings`, `verify`, `discover`, `release`) keep their arguments, output and exit codes, except that from 2.0 `release` prints a usage error to stderr, as the onboarding commands do, where 1.x printed it to stdout; the `release` commands use 3 for `not verified`. `lint`, `settings`, `release` and `result` also take `--json`, an additive option whose document follows the same contract rules (`ci-kit.<command>/v1`). The onboarding commands (`init`, `generate`, `validate`, `doctor`, `explain`, `diff`, `migrate`, `upgrade`) follow the conventions in the CLI reference's [Onboarding commands](CLI.md#onboarding-commands): a new option or a new document property is additive, and changing an exit code's meaning or a property's meaning needs a new contract version.
