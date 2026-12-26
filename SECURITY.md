# Security policy

ci-kit runs inside other repositories' CI with their workflow token, so a flaw in it can affect them. Please report vulnerabilities privately.

## Reporting a vulnerability

Use **[Report a vulnerability](https://github.com/alipajand/ci-kit/security/advisories/new)** (GitHub private vulnerability reporting). Don't open a public issue, pull request or discussion for a suspected vulnerability.

Include the affected version or commit, a description, steps to reproduce, and the impact you expect.

## What happens next

1. **Acknowledgement** within 5 business days.
2. **Assessment.** The maintainer reproduces the report, decides whether it's in scope, and rates its severity with CVSS. You hear the outcome either way.
3. **Fix.** The fix is developed in a private fork of the advisory, with a regression test, and reviewed before release. The target is 30 days for a high or critical issue.
4. **Release.** A new version ships with a GitHub security advisory and, where it applies, a CVE. Users are told to move their pins to the new release.
5. **Credit.** You're credited in the advisory and the changelog unless you ask not to be.

Please keep the report private until the advisory is published.

## Supported versions

Only the latest release gets security fixes. Pin an exact release tag or a release commit SHA ([docs/INSTALL.md](docs/INSTALL.md#pinning-release-tags-or-shas)) and let Dependabot propose upgrades.

## Scope

In scope:

- the `plan`, `result`, `merge-conflict`, `lint`, `verify` and `policy` actions;
- the `ci-kit` CLI;
- the templates;
- this repository's own workflows.

Examples: a way to make CI result pass when a required job didn't run, a token or secret reaching a log, a command or expression injection, or a way to make a workflow run untrusted code.

What ci-kit does and doesn't promise, and how it defends against these, is in the [assurance case](docs/ASSURANCE_CASE.md).

Out of scope: findings in a repository that uses ci-kit but configures it against [RULES.md](RULES.md), and the third-party actions this repository pins (report those upstream).

Known limitations, both under a trusted checkout (one only the user running ci-kit can change while it runs). A report that shows a supported way to reach these races across a privilege or ownership boundary is in scope.

- Writer: the commands that write files (`init`, `migrate`, `upgrade`, `generate --write`) check every directory's identity around each change, but no platform confines a write to the repository unconditionally.
- Readers: since 1.7.0, the checkout readers refuse a symbolic link anywhere on the path, read only a regular file, and at most 1 MiB, but a directory replaced between a check and an open can still redirect a read.

[docs/CLI.md](docs/CLI.md#onboarding-commands) gives what the writer guarantees and what each reader does ("Reader-side risks").

## Dispositions

### Checkout readers followed links and read without bound (#103, fixed in 1.7.0)

**What was confirmed.** Reproduced on `main` at `1ee8ab6`, by a pull request that commits a symbolic link:

- **Lint** read a workflow linked out of the checkout and quoted its lines in annotations (`.github/workflows/evil.yml → ../../../outside/secret.yml`).
- **The workspace graph** read a linked `package.json`, or a linked workspace directory, from outside the checkout. The outside manifest's `name` reached the plan's summary and outputs.
- **The workspace graph** read `package.json → /dev/zero` until the runner killed the process (exit 137).
- **The config** read a linked `.github/ci-kit.json`. V8's JSON error quoted the first bytes of the target, about 10, in the plan's `::error::`.

Impact: confidentiality, because bytes of any file the runner user can read reach logs, annotations or outputs, and availability, because the runner's memory is exhausted. No way for these to make CI result pass a job that should have run was found: a read that fails, fails the plan, and every job runs.

**Affected versions.** Every release from v1.0.0 through v1.6.0. The workspace graph, the config and lint read the checkout by path with `readFileSync` in each of them. The component reader's check-then-read-by-name window, closed by the same fix, exists from v1.4.0. It needs a concurrent process, not a committed file.

**Privileges and exposure.** The actions run as the runner user, with the job's token, and they run on a checkout the pull request supplies. Three cases:

- **The supported setup ([RULES.md](RULES.md)):** a `pull_request` trigger, read-only permissions, `persist-credentials: false`, a GitHub-hosted runner for the plan job, and no `pull_request_target` or `workflow_run` running pull request code. Here the workflow that runs ci-kit comes from the pull request itself, so its author can already run any command with the same privileges and print the same files. The defects give that author nothing new. On a public repository the logs are public, but so is anything the pull request's own steps print.
- **A setup that breaks [RULES.md](RULES.md) 7:** a `pull_request_target` or `workflow_run` workflow that checks out pull request code and runs ci-kit on it. Its job can hold secrets and a write token, and the workflow file isn't the author's. Here the defects could disclose a file the author couldn't otherwise reach, or exhaust a runner the author couldn't otherwise run code on.
- **The CLI on a checkout someone else prepared:** a reviewer or an agent running `ci-kit lint` or `plan` on a fetched pull request branch. The output goes to whoever runs it, and to wherever they post it.

**Assessment.** These are vulnerabilities against ci-kit's own stated model: the checkout is untrusted (docs/ASSURANCE_CASE.md), and this file said the readers refuse a link they find. So they're eligible for a GitHub security advisory. Severity is low in the supported setup, where they add no capability. It's moderate only in setups RULES.md already rejects.

**Disposition.**

- Fixed in 1.7.0, with a security note in the changelog.
- No 1.6.x maintenance release. Only the latest release is supported (above), and the supported setup gains no exposure. The fix also changes behavior, which suits a minor release: a linked or oversized manifest, config or workflow is now an error, and `config` must be a plain repository path.
- The advisory ([GHSA-5w3j-h53j-m33w](https://github.com/alipajand/ci-kit/security/advisories/GHSA-5w3j-h53j-m33w)) was published on 2026-12-26, rated moderate (CVSS 3.1: 4.8), without a CVE.

**Regression tests** (`test/checkout-reads.test.mjs`):

- the workspace graph refuses a linked manifest and a linked directory, and reads up to the limit and no further;
- the config isn't read through a link, past its limit or from outside the repository;
- lint doesn't read or quote a linked workflow;
- a FIFO is refused without waiting on it;
- a manifest or config linked to `/dev/zero` is refused without reading it;
- end to end, a pull request's linked manifest fails the plan, and the outside file's content appears in no output.

**Not claimed.** Neither the readers nor the CLI writer contain reads or writes to the repository unconditionally ("Known limitations", above).

**Native code and runtime dependencies: declined for 1.7.0.** Real containment would need native code on every platform:

- `openat2` with `RESOLVE_BENEATH` on Linux;
- an `openat` walk on POSIX;
- `CreateFileW` with reparse-point checks and handle-relative opens on Windows.

They're declined because:

- consumers run the actions without installing anything, and a native addon would need a prebuilt binary for every runner platform and Node version, which is new supply-chain surface and breaks the reproducible single-tarball release;
- what they'd close needs a process racing the read, or a checkout the user already trusts;
- reading the head through git objects (P1 in [#106](https://github.com/alipajand/ci-kit/issues/106)) removes the working-tree risks for the actions' graph reads with built-ins alone. It is done since 1.8.0 for the head's workspace and component manifests; the config and lint's workflows are still read from the working tree.

Revisiting them needs a separate decision. The built-in proposals, P1 to P7, are recorded in [#106](https://github.com/alipajand/ci-kit/issues/106), each with its reason and the evidence it shipped with; [CHANGELOG.md](CHANGELOG.md) records the ones that have shipped.
