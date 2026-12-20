# ci-kit change-aware CI

The GitHub Marketplace listing of [ci-kit](https://github.com/alipajand/ci-kit). This action runs one of ci-kit's four actions, pinned to ci-kit CI_KIT_VERSION (`CI_KIT_SHA`):

| `command` | Runs |
| --- | --- |
| `plan` | `alipajand/ci-kit/plan`: decides which jobs a change needs |
| `result` | `alipajand/ci-kit/result`: the one required check, which fails unless every job ran as planned |
| `merge-conflict` | `alipajand/ci-kit/merge-conflict`: stops a job when the pull request conflicts with its base |
| `lint` | `alipajand/ci-kit/lint`: checks the workflows against ci-kit's rules |

Any other `command` fails the step. The inputs and outputs are those of the action that runs. See ci-kit's [workflow wiring](https://github.com/alipajand/ci-kit/blob/main/docs/ACTIONS.md) and its [configuration reference](https://github.com/alipajand/ci-kit/blob/main/docs/CONFIGURATION.md).

## Usage

Pin this listing's release tag. Its releases are immutable, and a tag ruleset with no bypass blocks moving or deleting a `v*` tag, so `CI_KIT_VERSION` keeps naming one commit, which pins ci-kit's own actions by full commit SHA:

<!-- doctest: skip template: CI_KIT_VERSION is filled in when the listing is rendered -->
```yaml
- uses: alipajand/ci-kit-action@CI_KIT_VERSION
  with:
    command: plan
    config-source: base
```

A commit SHA works too: `alipajand/ci-kit-action@<sha> # CI_KIT_VERSION`.

## Limitations

- **`ci-kit lint` fails a workflow that uses this wrapper**, also when it runs through this wrapper's `lint` command. It knows ci-kit's plan and result steps only by their `uses:` paths, so it reports the wrapper's plan step under `plan-isolation` and the result job under `result-job`, and it can't check the wiring rules (`config-source`, `plan-evidence`). `plan-authenticity: api` fails with this wrapper too. If you run ci-kit's lint, use ci-kit's actions directly: `uses: alipajand/ci-kit/plan@CI_KIT_VERSION`, and the same for `result`, `merge-conflict` and `lint`. Lint accepts those by exact release tag, unless your config sets `lint.requireSha`: then pin them by commit SHA too.
- **`ci-kit lint` and zizmor report this listing's tag as unpinned** (`pinned-uses`, `unpinned-uses`): ci-kit's lint takes only `alipajand/ci-kit`'s own exact release tags as pinned, and zizmor asks for a hash. Where either runs, pin a commit SHA: `alipajand/ci-kit-action@<sha> # CI_KIT_VERSION`.
- **Four commands only.** `policy` and the protected verifier, `verify`, aren't wrapped: use `alipajand/ci-kit/policy` and `alipajand/ci-kit/verify` directly.

Issues and security reports go to [alipajand/ci-kit](https://github.com/alipajand/ci-kit). MIT licensed.
