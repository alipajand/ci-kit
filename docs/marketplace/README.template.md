# ci-kit change-aware CI

The GitHub Marketplace listing of [ci-kit](https://github.com/alipajand/ci-kit). This action runs one of ci-kit's four actions, pinned to ci-kit CI_KIT_VERSION (`CI_KIT_SHA`):

| `command` | Runs |
| --- | --- |
| `plan` | `alipajand/ci-kit/plan`: decides which jobs a change needs |
| `result` | `alipajand/ci-kit/result`: the one required check, which fails unless every job ran as planned |
| `merge-conflict` | `alipajand/ci-kit/merge-conflict`: stops a job when the pull request conflicts with its base |
| `lint` | `alipajand/ci-kit/lint`: checks the workflows against ci-kit's rules |

Any other `command` fails the step. The inputs and outputs are those of the action that runs. See the [ci-kit README](https://github.com/alipajand/ci-kit#readme) for the workflow wiring and the configuration.

Pin a commit SHA, not a tag, and keep the tag as a comment:

<!-- doctest: skip template: CI_KIT_VERSION and <sha> are filled in when the listing is rendered -->
```yaml
- uses: <this repository>@<sha> # CI_KIT_VERSION
  with:
    command: plan
    config-source: base
```

**Lint coverage.** `ci-kit lint` recognizes ci-kit's plan and result steps by their `uses:` path. It doesn't recognize this wrapper, so its wiring rules don't check a workflow that uses it. For those checks, use the four actions directly: `uses: alipajand/ci-kit/plan@CI_KIT_SHA # CI_KIT_VERSION`, and the same for `result`, `merge-conflict` and `lint`.

Issues and security reports go to [alipajand/ci-kit](https://github.com/alipajand/ci-kit). MIT licensed.
