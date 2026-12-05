# Security policy

ci-kit runs inside other repositories' CI with their workflow token, so a flaw in it can affect them. Please report vulnerabilities privately.

## Reporting a vulnerability

Use **[Report a vulnerability](https://github.com/alipajand/ci-kit/security/advisories/new)** (GitHub private vulnerability reporting). Don't open a public issue, pull request or discussion for a suspected vulnerability.

Include the affected version or commit, a description, steps to reproduce, and the impact you expect.

## What happens next

1. **Acknowledgement** within 5 business days.
2. **Assessment.** The maintainer reproduces the report, decides whether it's in scope, and rates its severity with CVSS. You hear the outcome either way.
3. **Fix.** The fix is developed in a private fork of the advisory, with a regression test, and reviewed before release. The target is 30 days for a high or critical issue.
4. **Release.** A new version ships with a GitHub security advisory and, where it applies, a CVE. Users are told to move their pinned SHA to the new release.
5. **Credit.** You're credited in the advisory and the changelog unless you ask not to be.

Please keep the report private until the advisory is published.

## Supported versions

Only the latest release gets security fixes. Pin a release commit SHA and let Dependabot propose upgrades.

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

- Writer: the CLI commands that write files (`init`, `migrate`, `upgrade`, `generate --write`) hold each directory open and check every directory's identity around each change, but no platform confines a write to the repository unconditionally. The publish fails when its temporary file's path resolves to no entry (a directory moved or replaced after the last check), but a lookup that resolves to anything lets it go ahead and proves nothing more: a replacement holding another file at the temporary name gets that file published, and a directory moved after the last check with a link left in its place, or a move inside the rename itself, can still put the file outside the repository, where names are resolved by path (macOS, Windows, a Linux without `/proc`) through the link, and where they are bound to the directories held open (Linux with a working `/proc/self/fd`) with the held directory. The identity check after the publish can report it while the change is still visible (exit 4); it doesn't prevent it, can't guarantee to detect it (a directory put back first passes), and can't undo it. The [CLI reference](docs/CLI.md#onboarding-commands) states exactly what the writer guarantees, and [#82](https://github.com/alipajand/ci-kit/issues/82) records the assessment.
- Readers: the repository readers (planning a write, `discover`, the component reader behind `components`, `generate` and the plan action) refuse a symbolic link they find, but most check a path before they read it by name, so a directory replaced in between can redirect a read, and on Windows they follow a junction to a volume path. [Reader-side risks](docs/CLI.md#reader-side-risks) lists each one.
