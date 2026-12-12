# CLI reference

Every `ci-kit` command, its options and its exit codes. The [README](../README.md#cli) has the list in short, and the [actions](../README.md) run the same code in CI.

| Command | Since | What it does |
| --- | --- | --- |
| `lint` | 1.0.0 | The workflow rules ([RULES.md](../RULES.md)) and the config against the planned workflow, like the `lint` action |
| `plan`, `result`, `merge-conflict` | 1.0.0 | The actions' logic, reading the Actions environment |
| `settings` | 1.4.0 | A read-only check of the branch rules, rulesets and CODEOWNERS ([Settings check](#settings-check)) |
| `discover` | 1.4.0 | Static repository discovery ([Repository discovery](#repository-discovery)) |
| `verify` | 1.4.0 | The [protected verifier](../README.md#protected-verifier), as the `verify` action runs it |
| `release check`, `release verify`, `release verify-upgrade` | 1.4.0 | Release readiness and published-release verification ([below](#release-commands)) |
| `generate` | 1.6.0 | The planned workflow from the config and the manifests ([Workflow generation](#workflow-generation)) |
| `init`, `validate`, `doctor`, `explain` | 1.5.0 | Local onboarding: the starter files, the config check, a health check and a plan explained ([Onboarding commands](#onboarding-commands)) |
| `diff` | 1.6.0 | How the head's config plans a change differently from the base's ([Onboarding commands](#onboarding-commands)) |
| `diagnose` | 1.7.0 | Why a run is in the state CI result found, and what to do ([Onboarding commands](#onboarding-commands)) |
| `policy check` | 1.7.0 | A read-only report of the branch rules, CODEOWNERS, workflows and config CI result relies on ([Policy check](#policy-check)) |
| `migrate`, `upgrade` | 1.5.0 | Config version migrations, and moving the ci-kit pins to a verified release ([Onboarding commands](#onboarding-commands)) |
| `verify-evidence` | 1.7.0 | Check saved run evidence (`ci-kit.evidence/v1`) offline against a repository and commit ([Run evidence](#run-evidence)) |

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> lint [--root .] [--config .github/ci-kit.json] [--json]
```

npm 12 refuses git-hosted packages unless `--allow-git=all` is passed, which is why the flag is there.

`lint` reads workflows only where it is certain of what GitHub reads ([RULES.md](../RULES.md) 34). A part a rule depends on that is written with an anchor, alias, tag, merge key, complex key, directive, an escape YAML 1.2 doesn't define or a flow form it doesn't model is a finding of that rule, never a pass; rewrite it as plain block YAML, or silence the line with `# ci-kit-ignore: <rule> <reason>`.

## Onboarding commands

`init`, `generate`, `validate`, `doctor`, `explain`, `diff`, `diagnose`, `migrate` and `upgrade` run outside Actions and share one set of conventions ([`src/cli.mjs`](../src/cli.mjs)):

- Arguments are strict: an unknown or valueless option is a usage error, printed to stderr, and so is an option given twice, except one the synopsis marks `...` (`explain`'s, `diff`'s and `diagnose`'s `--label`), which repeats.
- `--json` prints one document and nothing else. Its `version` is the command's contract id, `ci-kit.<command>/v1`, and `schema/ci-kit.<command>.v1.json` describes it ([docs/COMPATIBILITY.md](COMPATIBILITY.md#cli-contracts) lists them). Additive changes keep `v1`; read it ignoring properties you don't know.
- Exit codes: `0` ok, `1` findings or a failed check, `2` usage error, `3` configuration error, `4` environment or I/O error (a file that can't be read, a commit git can't resolve, a check that couldn't run). The commands that came before keep their own codes: for the `release` commands, `3` still means `not verified`.
- A command that writes takes `--dry-run`, which runs the same checks and writes nothing: it exits as the real run would, unless a write itself fails (a directory that isn't writable), which only the real run can find. Writes are idempotent and replace a file that exists with other content only with an explicit flag, after printing its diff. A write takes only a plain path below the root (no `..`, no absolute path), and is refused when a directory or file on that path below the root is a symbolic link, a Windows junction or another link Node.js reports. Every file a command writes is staged in a temporary file before any is published, so a failure while writing them (a directory that isn't writable) writes nothing. Only a failure while publishing, such as a rename the OS refuses, leaves the files published before it written; the report lists them (exit 4), and running the command again writes the rest.
- The commands that write (`init`, `migrate`, `upgrade` and `generate --write`) need a trusted checkout: one that only you, or processes running as you, can change while the command runs. Don't run them over a checkout another user can write, or with more privileges than the checkout's owner (as root, for example). Against a process that changes the checkout while they write, they guarantee this much, and no more ([#82](https://github.com/alipajand/ci-kit/issues/82)). No platform, Linux included, confines a write to the root unconditionally; what follows narrows the windows and reports what it finds:
  - The root is resolved once, when the write starts, following any symbolic link in `--root` or above it. The root, each directory above it and each directory below it on the way to a file are looked up by path again after every directory ci-kit creates, and before and after every file it publishes. One that was moved, replaced or turned into a link stops the write (exit 4), and a file published before that is reported.
  - Each directory below the root is held open from its first lookup, so ci-kit needs read access, not only write access, to every directory it writes in: one it can't open (mode 0300) is named and nothing is written (exit 4). A directory is refused unless what was opened is what was looked up and its real path is the one expected. That catches a link, junction or other reparse point swapped in between, and one Node.js follows without reporting it as a link (on Windows, a junction to a volume path or a volume mount point).
  - On Linux, when `/proc/self/fd` resolves a descriptor (it does on a standard Linux; ci-kit checks before each write), the lookups, the directories ci-kit creates, its temporary files and each file's final name are resolved in the directory held open, as `openat` would, so a directory swapped in at the same path after its check doesn't redirect them. Otherwise (macOS and Windows always, and a Linux without a working `/proc`) they are resolved by path.
  - On every platform, the rename (or link) that publishes a file looks its temporary file up by path. When that path resolves to no entry (its directory was moved, or replaced by one without that name, after the last check), the publish fails, and nothing is written. That isn't containment: a lookup that resolves to anything lets the publish go ahead, and doesn't prove the directory is unchanged. A directory moved after the last check with a link left at its old path, or a move inside the rename itself, can still put the file outside the root: by path through the link, and on Linux with the directory held open. A replacement directory holding another file at the temporary name gets that file published instead. The identity check after the publish can report such a change while it is still visible (exit 4), but it doesn't prevent it, can't guarantee to detect it (a directory put back before the check passes it), and can't undo it. A directory or temporary file created through a directory moved or replaced just before can also land outside the root; the write then stops, and ci-kit tries to remove the temporary file (best effort, as below).
  - Temporary files have a random name of fixed length (`.ci-kit-<16 hex>.tmp`, in the target's directory), are created exclusively, and get the permissions any new file there gets: the umask or a default ACL, and on Windows the directory's inherited ACL. That is the same access the file they become has, and ci-kit sets no mode of its own. So anyone who could read the published file can read its temporary file while it is staged, and anyone who could write the published file could change the temporary file before the rename. The content check before the publish catches a change made before it runs, but not one made after it and before the rename, which no later check looks for (such a process could rewrite the published file afterwards anyway). Before each publish, ci-kit checks that the temporary file still holds the content it wrote (read back through the descriptor that created it, held open until then, so any mode the umask leaves works) and that its name is still the file ci-kit created (same device and inode, one link). If a check fails, the write stops, and a file that took a temporary file's name is left where it is. These are checks before publication, not a guarantee at it: the rename names the file again by path, so a replacement after the last check can get a different file published (as above). Removing a temporary file is best effort and checks identity only: ci-kit removes it after checking that its name still holds the file it created, through the directory held open on Linux and by path elsewhere, so a temporary file in a directory moved away is left there on macOS and Windows. A process killed while writing (a crash, `kill -9`) leaves its temporary files, possibly one for every file it was writing: they are inert (GitHub reads no `.tmp` file as a workflow), a later run uses new names, and any `.ci-kit-*.tmp` file no command is writing can be deleted.
  - A write to a target between ci-kit's last check of it and the rename is lost: a plain file system has no compare-and-swap.
  - Network and FUSE file systems may not keep a file's identity stable or make a rename atomic, and on a file system without hard links (FAT, exFAT) a file can't be created (exit 4). On Windows, replacing a file another program holds open without delete sharing fails (exit 4).

  What the commands read is a separate matter, below.

### Reader-side risks

These concern what ci-kit reads, not where it writes, and the writer's hardening above doesn't change them. Each reader only reads, as the user running it (or in the plan job, in Actions): a redirected read can show or use a file from outside the repository, but writes nothing there.

- `readTarget` in [`src/cli.mjs`](../src/cli.mjs), the read `init`, `migrate`, `upgrade` and `generate --write` plan from, looks each part of the path up without following a link, then reads the file by name. A directory replaced in between makes it read another file, whose content can show up in a printed diff or decide what is planned. Before it publishes anything, the writer reads every target again through the directories it holds open, and a target that differs from what was planned stops the write (exit 4).
- `discover`'s listing (`listRepository` in [`src/discover.mjs`](../src/discover.mjs)) never follows a symbolic link, but a directory replaced while it is listed isn't caught, so discovery, and the config `init` and `generate` derive from it, can describe files that aren't in the repository. Its file reads open without following a link and check the file and its parent after the open.
- The component reader (`checkoutReader` in [`src/adapters/reader.mjs`](../src/adapters/reader.mjs), behind `components`, the workspace graph, the config the actions and commands read from the checkout, `lint`'s workflow reads, `generate` and the plan action) checks each path's real path and refuses a symbolic link anywhere on it, a file that isn't regular and one over its limit (1 MiB). It then opens the file without following a final link or waiting on a FIFO, and reads at most that limit through the descriptor, which must be the file it checked (device and inode). A directory above the file replaced between the check and the open can still redirect the read: Node.js has no `openat`. In Actions that needs another process changing the checkout during the plan job; the template's plan job runs only `actions/checkout` and the plan action. [#103](https://github.com/alipajand/ci-kit/issues/103) tracks every reader and what remains.
- `generate`'s config read is bound to the file it checked: the descriptor must be the same file (device and inode) as the path before and after the open, so a redirected read is refused (exit 4).
- On Windows, all of these readers follow a reparse point Node.js's `lstat` doesn't report as a link (a junction to a `\\?\Volume{…}` path, a volume mount point), with no race needed. The writer refuses one with its real-path check; the readers don't.

### The commands

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
ci-kit init [--root <dir>] [--force] [--dry-run] [--json]
ci-kit generate [--root <dir>] [--config <path>] [--write] [--dry-run] [--json]
ci-kit validate [--root <dir>] [--config <path>] [--json]
ci-kit doctor [--root <dir>] [--config <path>] [--json]
ci-kit explain --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]
ci-kit explain <path> [--ref <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]
ci-kit diff --base <rev> [--head <rev>] [--branch <name>] [--label <name>]... [--root <dir>] [--config <path>] [--json]
ci-kit diagnose [--needs <file>] [--run-id <id> [--attempt <n>]] [--repository <owner/name>] [--event <name>] [--branch <name>] [--draft|--ready] [[--label <name>]... | --no-labels] [--log <file>] [--root <dir>] [--config <path>] [--json]
ci-kit migrate [--root <dir>] [--config <path>] [--to <version>] [--dry-run] [--json]
ci-kit upgrade --to <vX.Y.Z> [--repository <owner/name>] [--branch <name>] [--signers <file>] [--root <dir>] [--dry-run] [--json]
```

- `init` writes the starter `.github/ci-kit.json` and `.github/workflows/ci.yml` from [`templates/`](../templates/) where they're absent. The config's `workspaces` is [discovery's](#repository-discovery) suggestion when the root declares JavaScript workspaces, otherwise the template's. A file that's already there is reported as `unchanged` or `kept` (with its diff), and `--force` replaces a `kept` one. Run it twice and the second run writes nothing. Its ci-kit pins are the all-zero placeholder, which `ci-kit doctor` fails until you pin a release.
- `validate` loads the config with the validator the plan uses and checks it against [`ci-kit.config.v1.json`](../schema/ci-kit.config.v1.json): exit 0 when it loads, 3 when it doesn't (or there is none), 4 when it can't be read. Each problem has a JSON pointer into the config and says which check found it (`schema` or `validator`). On a legacy config (no `version` key) a place only the schema rejects is a warning: the plan accepts it, and `"version": 1` would make it an error ([docs/VERSIONING.md](VERSIONING.md#the-configs-version)).
- `doctor` checks the setup without the network: the Node.js version, a git repository, the config, its workflow, `ci-kit lint`, and the ci-kit pins (one full commit SHA, not the placeholder) fail it (exit 1); three governance hints only warn (`config-source: base`, a CODEOWNERS owner for the config and the workflow, a [protected verifier](../README.md#protected-verifier)). [Settings check](#settings-check) reads what GitHub holds.
- `explain` plans the change from `--base` to `--head` (default `HEAD`) as a ready pull request, with the same planner, both commits' workspace and component graphs and the working tree's config, then traces each affected workspace to a changed file, a dependency (with its kind when the config declares the edge or `crossEcosystemEdges` derives it) or an uncertain edge, and each planned job to what selects it. `--branch` names the base branch (default: one outside `fullBranches`) and `--label` adds a pull request label. It reads git and writes nothing. CI can still differ where the run reads the config from the base, or the pull request is a draft or conflicts.
- `explain <path>` (1.7.0; [#19](https://github.com/alipajand/ci-kit/issues/19)) explains one repository path instead of a change: a file, a directory (every file git tracks below it) or `.` (the whole repository); a path the commit doesn't have is explained as a file added there. It reads the workspace and component graph at `--ref` (default `HEAD`) from git and plans a ready pull request that changes only that path, with `planJobs`, the planner the plan action runs, and takes every reason from the same selection, so for that change, that graph and that config it explains exactly the jobs the plan selects. It is a simulation at one commit: a pull request's plan also reads the base's graph, its config may come from the base (`config-source: base`), and it can change other files, so a pull request that renames, removes or re-links a workspace or component, or changes more, can select more jobs than the explanation shows. The run's own plan and CI result decide what a pull request must run. It reports the workspaces and components that own the path and the adapter that read each (`owners`, with its manifest); every affected name with what affected it and, for a dependent, the edge it was reached through (its `kind`, its `source`: `manifest`, `declared` or `derived`, and its provenance, the file and, where known, the line) and the chain of names from the path's owner to it, the shortest one the planner's closure follows (each name once, so a cycle ends, and at most 1,000 edges: past that `truncated` is set and the plan is `full`); and each job with what selects it (`workspaces`, the changed `files` and the `patterns` of its `paths` that match them, a `"*"` selection) or, outside `impact`, the mode that decides alone. It says what makes the plan run more: an uncertain name (a declared edge to nothing, which the planner treats as affected by every change), a component ci-kit can't read, a file nothing places, a long chain. `--branch` and `--label` work as with `--base`, and `--base` and `--head` can't be mixed with a path, nor `--ref` with `--base`. `--json` prints `ci-kit.explain-path/v1` ([`schema/ci-kit.explain-path.v1.json`](../schema/ci-kit.explain-path.v1.json)), the same bytes for the same commit, config and arguments. It reads git and writes nothing. A pull request that changes other files too can select more.
- `diff` reads the config at `--base` and at `--head` (default `HEAD`) from git, not the working tree, and plans the same change, as `explain` does, once with each: the base's config is the one `config-source: base` plans the pull request with, and the head's is the one `config-source: workspace` plans it with and every change plans with once it merges. It lists where the two configs differ (a JSON pointer each, defaults filled in), each config's mode and reason, and each job whose plan differs: `runs` (skipped with the base's config, run with the head's), `skipped`, `added` or `removed`. A base without the config is the adoption pull request, which `config-source: base` plans with every job (bootstrap), and the base's plan says so. A head without the config, a config that doesn't load on either side, or a head config larger than 1 MiB (git reads it, but every read of the checkout's copy refuses it once it merges), exits 3: the plan fails on it in CI, so every job runs. It reads git and writes nothing.
- `diagnose` (1.7.0) gives the diagnostics CI result's summary shows (see [What CI result requires](../README.md#what-ci-result-requires)) for a run, locally. One of `--needs` and `--run-id` is required. `--needs <file>` reads a saved `toJSON(needs)` of the result job and also prints CI result's own verdict on it; `--run-id <id>` reads the run's jobs from the API (`GITHUB_TOKEN` with `actions: read`, `--repository` or `GITHUB_REPOSITORY`), which tells a timeout from a failure and names the failed step, and the event, base branch, draft state and labels from the run and its pull request (the draft state and labels as they are now; reading the pull request needs `pull-requests: read`, and without it pass `--branch`, `--draft` or `--ready`, and `--label` or `--no-labels`; given all three, the pull request isn't read). The jobs are those of the attempt the run reports, or `--attempt <n>`'s; with saved needs from a run that has several attempts, the API refines them only when `--attempt` says which. The API has no job outputs, so with `--run-id` alone the plan isn't classified; give both to have the plan from the file and the rest from the API. `--event`, `--branch`, `--draft` or `--ready`, and `--label` or `--no-labels` set the context (default: a ready pull request into a branch outside `fullBranches`). The config is the working tree's, so a run with `config-source: base` or `plan-evidence` can differ, and a manual run with `pinnedSha` isn't judged locally, nor is a merge group planned with `mergeQueue` impact unless `--branch` or the run names its target branch. It reads no log unless you pass `--log <file>`, a job log you saved: it then shows at most 20 lines ending at the last `##[error]`, with every `::add-mask::` value of that log and every token shape it knows (GitHub, npm, AWS, Slack, GitLab, JWT, PEM keys, `Bearer`, credentials in a URL, `password=`-style assignments, a quoted value whole) replaced by `***`, each line as plain text. Redaction is a best effort, not a guarantee: read an excerpt before you paste it anywhere. Exit 0 when CI result passes (or, with `--run-id` alone, the run has completed and nothing was diagnosed), 1 when there is something to fix. It writes nothing.
- `migrate` rewrites the config as a newer config version, one step per version ([docs/VERSIONING.md](VERSIONING.md#migrations)). Version 1 is the only one today, so it checks the config and writes nothing. A config that doesn't load, or is newer than this ci-kit reads, exits 3, and a migrated config that wouldn't load isn't written.
- `upgrade` moves the workflows' ci-kit pins to the commit of release `--to`, and only after verifying that release. From each old pin that is a release commit it runs the [`release verify-upgrade`](#release-commands) checks, with the signers that release's `.github/release-signers` names: the new commit is the tag's, a newer release descending from the old pin, and every `release verify` check passes, the provenance attestation included. A pin no release vouches for (the templates' all-zero placeholder) needs `--signers <file>`, and the release is checked with `release verify`. A failed check exits 1 and one that couldn't run (no `gh`, no network) exits 4; either way nothing is written, and there is no option to skip the verification. It rewrites only the SHA and its `# vX.Y.Z` comment, leaves pins of another repository alone (pass `--repository` when the workflows pin more than one), and `--dry-run` verifies and shows the diff without writing. A workflow saved after `upgrade` read it (while the release was being verified, say) stops the upgrade before any file is written: every target is read again before the first write, and each once more right before it is replaced. A write that fails part way exits 4 and the report lists the files already written (`partially applied: …`). What's left is the moment between that last check and the rename, where a concurrent write would be lost: a plain file system has no compare-and-swap. It reads GitHub with `GITHUB_TOKEN` when set, as `release verify` does.

`lint`, `settings`, `release` and `result` take `--json` too: one document on stdout, its `version` `ci-kit.<command>/v1` and its schema in [`schema/`](../schema/), with the exit codes they always had. `lint` lists its findings with `rule`, `file`, `line` and `message`; `settings` and `release` list each check with its status; `result` gives its verdict lines. Every command has a golden `--json` (or, for `plan`, `merge-conflict` and `verify`, outputs) test and an exit-code test; `test/cli-contracts.test.mjs` holds the inventory.


## Workflow generation

`ci-kit generate` writes the planned workflow, at the config's `workflow` path (`.github/workflows/ci.yml` by default), from the config and the repository's manifests, wired the way the template is, so it passes `ci-kit lint` as written: the plan job's outputs, the fail-open guard on each planned job, the always-run guard, the release-job conditions and the result job that needs every job. It checks its own output with `ci-kit lint` before printing it. Each planned job runs the test command the ecosystem adapters ([docs/ECOSYSTEMS.md](ECOSYSTEMS.md)) find for each component it selects. Without a `.github/ci-kit.json`, it derives one from [discovery](#repository-discovery) (the adapters of the ecosystems it finds, each with an `include` for a component discovery finds that the adapter's own scan doesn't, such as a Go module no `go.work` names, a `test-<dir>` job per component and a `workflow-rules` always-run job) and writes it too; review its jobs before you commit it. With `--config <path>`, the workflow passes that path to the plan, result and lint actions.

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> generate [--root .] [--config .github/ci-kit.json] [--write] [--dry-run] [--json]
```

- It previews by default: it prints each file it would create, or the diff against one that's there. `--write` creates the files that are absent and never overwrites one: when a file exists with other content, it writes nothing and exits 1. Both files are staged before either is published, so a failure while writing them (a directory that isn't writable, say) writes neither (exit 4). Only a failure while publishing, after the config is in place and before the workflow is, leaves the config written without the workflow; the output says which files were written (exit 4), and a second run writes the rest. `--write --dry-run` says what `--write` would do and runs its checks: a file that exists with other content exits 1 in both. It can't foresee a failure while writing, which only `--write` finds. Before writing, `--write` reads the config again: one edited since generate read it exits 4 with nothing written (an edit in the moment between that check and the writes isn't seen). It follows the [onboarding commands'](#onboarding-commands) conventions otherwise: `--json` prints a `ci-kit.generate/v1` document ([schema](../schema/ci-kit.generate.v1.json)), and the exit codes are theirs.
- Every action comes from a reviewed pin table checked into ci-kit (`src/action-pins.json`), each pin the template also uses equal to the template's; nothing is resolved over the network. The ci-kit actions carry the template's all-zero placeholder: pin them to a release commit SHA.
- generate never writes a step that passes without doing its work. A component without a test command, a job that selects only paths, an always-run or release job other than `workflow-rules`, and a package manager without a reviewed install step (Yarn, Bun) each get a step named `… (not generated)` that fails with a message saying what to put there. A command, name or directory that isn't one line of plain text is never written into the workflow; its step fails instead.
- A tool the runner image lacks gets a setup step before the tests: uv (`astral-sh/setup-uv`, no cache), Poetry (`pipx install` at a fixed version), Terraform (`hashicorp/setup-terraform`) and OpenTofu (`opentofu/setup-opentofu`). A Poetry project is installed (`poetry -C <dir> install`) and a bundle (`bundle install`, with the command's `BUNDLE_GEMFILE`, outside the system gems) before its tests. A Node.js package run in its own directory, outside the root's workspaces, is installed there (`npm ci --prefix <dir>`). The interpreters and other toolchains are the runner image's; add a setup step pinned by SHA to choose their version.
- The output is deterministic (jobs sorted, components by directory, no timestamp), so a second run is a no-op.
- A draft profile (`draft: { "jobs": [...] }`) is wired as the template wires it: the plan job runs on a draft, and each profile job runs there only when the plan succeeded and selected it; every other job skips a draft. Without a profile, every job, the plan job included, skips a draft, and CI result fails it.
- Not generated yet, and refused with exit 3: a config with `manual` or `remerge`. Also refused: a planned job named `evidence` or `mode` in any case, which are the plan job's own outputs, and two jobs whose ids differ only in case anywhere in the workflow: the plan and result jobs, always-run, planned and release jobs (the runner reads job ids, outputs and `needs` ignoring case). generate reads only the repository's own config: one that is a symbolic link, sits below one, or isn't a regular file exits 4. It opens the file it checked without following a link, checks the path again and reads only when the open file is the one it checked, so a path swapped in between exits 4 too; an ancestor replaced and put back in that moment isn't detected. With no `fullBranches`, the workflow has no `push` trigger, and release jobs are refused (exit 3): their guard would always skip them, while on the pull request that adopts ci-kit CI result requires every job to succeed, so it could never pass. Name the branches they run for, or adopt without `release.jobs`. With them named, open the adopting pull request into one of those branches: into any other, the release jobs skip and CI result, which requires every job there, fails. A release job's condition compares `github.base_ref` with `==`, which GitHub evaluates ignoring case, and Actions has no case-sensitive comparison; CI result matches `fullBranches` exactly. So a pull request into a branch that differs from a full branch only in case (`Main`) runs the release job though CI result doesn't require it: CI result passes it if it succeeds and fails if it fails. It never skips a release job that CI result requires.


## Repository discovery

`ci-kit discover` reports what a repository is made of, from its files alone: its ecosystems, components, workspaces, lockfiles, the test and build commands its manifests declare, its workflows and its `.github/ci-kit.json`. The text output is a summary (ecosystems, components, workspaces, workflows, the config, the suggestion and what's unknown); lockfiles and the declared test and build commands are only in the `--json` output. It's read-only and static. It runs no package manager or repository code, makes no network request and writes nothing, and it doesn't change what the plan or CI result do.

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
npx --yes --allow-git=all github:alipajand/ci-kit#<sha> discover [--root .] [--json]
```

| Ecosystem | Files | Workspaces from |
| --- | --- | --- |
| `node` (npm, pnpm, Yarn, Bun) | `package.json`, `pnpm-workspace.yaml`, the lockfiles by name | `workspaces` (a list or `{ "packages": [...] }`), `pnpm-workspace.yaml` `packages` |
| `go` | `go.mod`, `go.work`, `go.sum` | `go.work` `use` |
| `rust` | `Cargo.toml`, `Cargo.lock` | `[workspace] members` and `exclude` |
| `python` | `pyproject.toml` (`[project]`, `[tool.poetry]`), `setup.py`/`setup.cfg`, the lockfiles by name | `[tool.uv.workspace] members` and `exclude` |
| `jvm` (Java, Kotlin) | `settings.gradle(.kts)`, `build.gradle(.kts)`, `pom.xml` | Gradle `include` with string literals, Maven `<modules>` |
| `dotnet` (C#, F#, Visual Basic) | `*.sln`, `*.slnx`, project files (any `*.<x>proj`) by name, `packages.lock.json` | the projects a solution lists |
| `ruby` (Bundler, RubyGems) | `*.gemspec` (its `name`), `Gemfile`, `gems.rb`, `Gemfile.lock`, `gems.locked` by name | none: each gemspec is a gem, a bundle without one an application |
| `docker` | `Dockerfile`, `Dockerfile.<x>`, `<x>.Dockerfile`, the Compose files by name | none: each Dockerfile's directory is a component |
| `terraform` (and OpenTofu) | `.tf`, `.tofu` (and `.json`), `.terraform.lock.hcl` | none: each module directory is a component |

`--json` prints a `ci-kit.discovery/v1` document. Its lists are sorted, except the ones that repeat a declaration: a workspace's `patterns` and the config's `workspaces` keep the order they're written in, since that order can matter (a later negation undoes an earlier pattern). The same tree gives the same output. Lockfiles, `setup.py`, `setup.cfg`, .NET project files, `Gemfile` and `gems.rb` are noted by name and never parsed; a gemspec is tokenized for its `name` only, never run. Each finding says how it's known: `declared` (a manifest says so) or `inferred` (a file's presence suggests it, such as a lockfile); a workspace's `toolConfidence` is `unknown` when neither `packageManager` nor a lockfile names the tool. What discovery can't be sure of goes in `unknown` with the file and the reason, and is never guessed: an invalid or oversized manifest, a workspace pattern it can't read the way the tool does, two lockfiles for different managers, a Gradle `include` that isn't a string literal, a Gradle project a `projectDir` override may move (its default directory isn't reported as a member), a TOML string escape TOML 1.0 doesn't have, a `go.work` `use` line it can't read, Maven modules inside a profile, a solution line it can't read or a project a solution lists that isn't there, two project files or two gemspecs in one directory, a gem name that isn't a string literal or sits in a gemspec that calls `eval` or the like, both a `Gemfile` and a `gems.rb`.

`suggestion.workspaces` is a value for the config's `workspaces` key, from the root's JavaScript workspaces: their `<dir>` and `<dir>/*` patterns as they are, or the member directories they match today when a pattern is one ci-kit doesn't read (`**`, a negation). It's `null` when discovery can't tell: workspace roots below the repository root, two declarations that disagree or either of which has a pattern it can't read, an unreadable manifest, `package.json` files below the root with no workspaces declared, or a scan that left something out (a limit, a directory it couldn't list, a symbolic link it didn't follow) where a declaration could be. With a valid config, `config.workspacesMatchSuggestion` says whether the two agree.

Discovery is a report. What the plan selects by comes from the config: `workspaces` for package workspaces, and `components` for the ecosystem adapters ([docs/ECOSYSTEMS.md](ECOSYSTEMS.md)).

The scan is bounded: directories more than 12 levels down aren't entered, it stops after 50,000 entries, a file over 512 KiB isn't parsed and it reads at most 16 MiB in all. A directory is read an entry at a time, only as far as the entries left allow; one with more isn't listed at all and the scan stops there, so the result doesn't depend on the order the file system returns entries in. A root it can't list is an error (exit 2), not an empty report. It never follows a symbolic link, so it can't read outside the root: just before it lists a directory it checks again that no part of the path has become a link, and it opens a file first (never following a link, never blocking on a FIFO) and then checks that the opened file is a regular file, that no directory above it has become a link and that the path still names the file it opened. A process writing to the tree at the same moment still has the short window between the directory check and the read (Node can't walk directories by descriptor), so run it on a checkout nobody else is changing. Neither output prints a `##[` marker from a manifest: text shows it as `#?[`, JSON writes `\u0023#[`, which parses to the same value. It skips `node_modules`, `.git`, `vendor`, `target`, virtual environments and build caches (`scan.skip` lists them). A limit that cuts the scan short is reported in `unknown`.


## Settings check

CI result can only be as strong as the repository settings around it: if nothing requires a pull request, or "CI result" isn't a required check, or a pull request can edit the workflow that judges it without anyone's review, a passing verdict doesn't stop a merge. `ci-kit settings` reads those settings and reports them. It only reads (GET requests, nothing is changed), and a setting the token can't read is reported as unknown, never as compliant.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> settings --repository owner/name [--branch main] [--check "CI result"] [--json]
```

| Setting | Level | Holds when |
| --- | --- | --- |
| `pull-request` | required | A ruleset or branch protection requires a pull request |
| `required-check` | required | The result job's check (its `name:` in the workflow, or `--check`) is a required status check. A `name:` with an expression needs `--check`. |
| `code-owner-review` | required | Pull requests need a code owner's approval (any rule that applies to the branch) |
| `codeowners` | required | CODEOWNERS gives an owner GitHub can assign (it exists and can write, per GitHub's CODEOWNERS errors) to the workflow, the config, every root agent instruction file (whether or not it exists yet: a pull request can add one; one the checkout names in another case, as it is named), itself, and each CODEOWNERS location GitHub reads before it (a pull request that adds one there would replace it). A 404 counts as no file only once the branch's contents are readable |
| `checkout` | required | The checkout's workflow and config are the branch's: the report reads the workflow, the config and the check name from the checkout (`--root`), so run it on a checkout of `--branch` |
| `no-force-push`, `no-deletion` | required | Force pushes and deleting the branch are blocked |
| `up-to-date`, `signed-commits` | recommended | The branch must be up to date before merging; commits must be signed |
| `bypass`, `maintainers` | note | Who can bypass the rulesets, and whether one person maintains the repository alone |

Rulesets and classic branch protection both count. A setting fails only when both were read and neither holds it; when either couldn't be read, it's unknown. The command exits 0 only when every required setting was read and holds, 1 otherwise, and 2 on bad input (an expression in the result job's `name:` without `--check`, too). Error messages are escaped as workflow commands expect, so text from the config stays on one line. Classic branch protection can only be read with admin access (`administration: read` for a fine-grained token, which a workflow's `GITHUB_TOKEN` can't get), and the collaborator list needs push access. With less, those answers are unknown and the report says so; settings held by rulesets, which any token that can read the repository sees, still pass. Organization-required workflows aren't read.

The report doesn't change what CI result checks, and a compliant report isn't a guarantee: it says the settings that docs/TRUST_MODEL.md relies on are in place today. A solo maintainer who requires code-owner review blocks their own pull requests; docs/TRUST_MODEL.md, "Solo maintainers", has the options.


## Policy check

`ci-kit policy check` (1.7.0) builds on the [settings check](#settings-check) to report the governance CI result relies on, as one `ci-kit.policy/v1` document. It reads CODEOWNERS, every workflow and the config through GET requests at the branch's current commit, and the branch rules (rulesets and classic branch protection) by the branch's name, since GitHub keeps them per branch, not per commit. A rule changed while the command runs can therefore be read from a different moment than the files: the report's commit names the files it read, not one snapshot of the whole state. It reads nothing from the checkout, so a pull request's own copy of a workflow or of the policy can't change the report. It never changes a setting: fixing a finding stays with the maintainers.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> policy check --repository owner/name [--branch main] [--config .github/ci-kit.json] [--check "CI result"] [--policy .github/ci-kit-policy.json] [--policy-repository org/policies --policy-ref <sha>] [--json]
```

| Check | Passes when |
| --- | --- |
| `config` | The branch has a ci-kit config that loads |
| `pull-request` | A ruleset or branch protection requires a pull request |
| `required-check` | The result job's check (its `name:`, the policy's `requiredCheck`, or `--check`) is a required status check |
| `no-planned-required` | No other job of the planned workflow, the plan job included, is required on its own ([rule 15](../RULES.md)). CI result judges those jobs, and a job the plan skips reports a skipped check, which satisfies a rule that requires it. A job's checks are matched by its `name:` (or id), with a matrix suffix (`name (…)`) for a job with a `strategy:` and, for a job that calls a reusable workflow, as `name / …`. A required check matched only through an expression in a job's `name:` is unknown |
| `code-owner-review` | Pull requests need a code owner's approval |
| `codeowners` | CODEOWNERS gives an owner GitHub can assign to every workflow and to a new one (`.github/workflows/<new>.yml` and `<new>.yaml`), the config, the policy file, the agent instruction files (each one already in the commit, each root file, the same names in a subdirectory, and a new file in each instruction directory, as `src/plan.mjs` lists them), the reviewer config (`agent-pr-reviewer-lite.config.json`), each path the policy adds, and CODEOWNERS itself |
| `config-source` | Every ci-kit plan step in the plan job and every result step in the CI result job reads the config from the base (`config-source: base`) |
| `pinned-actions` | Every action in every workflow is pinned to a full commit SHA (an image to a digest), as lint's `pinned-uses` checks, and no ci-kit action is on the all-zero placeholder. An inline `# ci-kit-ignore: pinned-uses <reason>` counts; the config's `lint.ignore` doesn't |
| `fork-secrets` | No workflow a fork's pull request can start with the base's secrets (`pull_request_target`, `workflow_run`, `issue_comment`) reads a secret, other than one the policy allows it by name. `secrets: inherit` (quoted or not) and the whole `secrets` context are never allowed; `secrets.GITHUB_TOKEN` is the run's own token and isn't counted. An expression is read across the lines it spans, a double-quoted string as YAML decodes its escapes (`\x73ecrets` is `secrets`), and a `#` line inside a `run: \|` script counts, since GitHub substitutes it too. A job's `secrets:` mapping is read name by name against the allowances; a `secrets:` value or a double-quoted string ci-kit can't decode (an alias, a tag, an escape YAML doesn't define) is unknown |

The CLI also reports R15's agent governance checks (1.8.0, [R15](design/R15-agent-capability-engine.md#governance-checks)), after the checks above. They are always `recommended`, so they never change `ok` or the exit code. The `policy` action doesn't run them: no action reaches the agent engine. A repository without a grants file, or with one that grants no agent, gets `pass` with "no agent grants". Otherwise a check that can't read what it needs is `unknown`, and an invalid grants file fails each. The grants are the default branch's, so with `--branch` naming another branch every check but `agent-role` is `unknown`.

| Check | Requires |
| --- | --- |
| `agent-grants-owned` | CODEOWNERS gives an owner GitHub can assign (read against its CODEOWNERS errors, as `codeowners` reads them) to the grants file the trusted source reads and to the security policy (`SECURITY.md`, `.github/SECURITY.md`, `docs/SECURITY.md`) |
| `agent-no-bypass` | No agent App is an `Integration` bypass actor on the branch's rulesets, and no agent is in classic protection's review bypass allowances. For an agent account, any bypass actor other than an `Integration` or `DeployKey` (a role, team, organization admin or enterprise owner, or a type ci-kit doesn't know), and a team allowance, is `unknown`, since whether the account holds it isn't read. For an App, a type ci-kit doesn't know is `unknown`. A ruleset that hides its bypass list is `unknown` |
| `agent-role` | No agent account has `admin` or `maintain` on the repository (`GET /user/{id}`, then the collaborator permission, with the account's id checked in both answers). A custom role is `unknown` unless it is based on `admin` (a fail), since its base permission folds `maintain` into `write`. An App's installation permissions can't be read with a user's token, so for an App it is `unknown` |
| `agent-no-self-review` | When the branch requires an approval (an approving review count, or a ruleset's required reviewers), no agent account has `write`, `maintain` or `admin`, or a custom role based on `write` or `admin`, since GitHub would count its approval. For an App it is `unknown` |

A check whose input the token can't read is `unknown`, never `pass`, and an unknown required check fails the report as a failing one does. The default read-only `GITHUB_TOKEN` (`contents: read`) is enough for a repository whose rules are rulesets: it reads the rules, the files, and the summary of classic branch protection that the branch itself returns, which says whether classic protection is on and which checks it requires. Classic protection's review settings are shown only to a token that can read the repository's administration (a fine-grained token with `administration: read`), so on a branch protected only classically `pull-request` and `code-owner-review` are unknown with the default token. A public repository can be checked with no token at all. With less access the checks that need it are unknown.

The optional policy file (`.github/ci-kit-policy.json`, [`schema/ci-kit.policy-file.v1.json`](../schema/ci-kit.policy-file.v1.json)) is read from a trusted ref: the branch's commit, or with `--policy-repository` and `--policy-ref` a pinned commit (a full SHA) of another repository, such as an organization's policy repository. A policy file on the branch is only as trusted as the branch: on a branch contributors can push to without review, read the policy from a pinned commit of a repository they can't change. It can name the required check, add paths CODEOWNERS must cover, allow named secrets in a workflow a fork can start, and report `no-planned-required`, `pinned-actions` or `fork-secrets` as `recommended`, whose failures don't fail the report. The other checks are what CI result's verdict relies on, so they stay required: a policy file can't turn one off. The protected verifier's template reads its App key on `workflow_run`, so a repository that runs it allows that secret by name:

<!-- doctest: skip fragment: a policy file, checked by test/policy.test.mjs against its schema -->
```json
{
  "version": 1,
  "forkSecrets": { ".github/workflows/ci-kit-verify.yml": ["CI_KIT_VERIFY_PRIVATE_KEY"] }
}
```

Exit codes follow the [onboarding commands](#onboarding-commands): `0` every required check was read and passes, `1` one failed or couldn't be read, `2` a usage error, `3` a policy file that isn't valid (or one named that isn't there), `4` a policy file that couldn't be read. On a branch the token can't read, the optional policy file is skipped and every check that reads the branch is unknown; one named with `--policy` or `--policy-repository` that can't be read is still `4`. Not in this version: organization-wide reports and remediation.

The `policy` action (1.7.0) runs the same check in a workflow, with the run's own token by default. It needs `contents: read` for rulesets and files. On a branch protected only by classic protection, it also needs `administration: read` to read the review settings: without it they are `unknown`, and the step fails. It writes the report to the log and the job summary, sets the outputs `ok` (`true` or `false`) and `report` (the `ci-kit.policy/v1` document as JSON text), and fails the step unless every required check was read and passes. A usage error (an input it won't use) sets neither output. `ok` is the report's verdict, not the step's outcome: the step can still fail after the outputs are set (writing the summary, say), so a workflow that continues past a failed step (`continue-on-error`, `if: always()`) checks `steps.<id>.outcome` too. Its inputs are the command's options: `repository` (the run's repository when empty), `branch` (the event's repository's default branch when empty, else `main`), `config`, `check`, `policy`, `policy-repository` and `policy-ref`, and `token`. Like the command, it reads through GET requests only and never changes a setting. The report, with workflow paths and the names of the secrets they read, goes into the calling run's log, summary and outputs, which everyone who can see that run can read. So when `repository` names another repository, run the action only where the run's audience can already read that repository. In a job, for example:

<!-- doctest: skip fragment: a job's steps; the action's own tests run it (test/policy.test.mjs) -->
```yaml
permissions:
  contents: read
steps:
  - uses: alipajand/ci-kit/policy@0000000000000000000000000000000000000000 # v1.8.0 or later: replace with the release commit SHA
    with:
      branch: main
```

## Agent authorization

`ci-kit agent authorize` (1.8.0, [R15](design/R15-agent-capability-engine.md), [#28](https://github.com/alipajand/ci-kit/issues/28)) decides whether an AI agent may take one action, and prints the decision as a `ci-kit.authorization/v1` record ([`schema/ci-kit.authorization.v1.json`](../schema/ci-kit.authorization.v1.json)) inside a `ci-kit.agent/v1` document ([`schema/ci-kit.agent.v1.json`](../schema/ci-kit.agent.v1.json)). It decides and reports; it never writes, pushes, opens or comments, locally or on GitHub.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> agent authorize --action <capability> [--kind <kind>] [--repository owner/name] [--base <rev> --head <rev>] [--path <path>]... [--branch <name>] [--pull-request <n>] [--issue <n>] [--artifact <file>] [--config .github/ci-kit.json] [--root .] [--json]
```

Nothing a caller passes can widen what is allowed:

- **Identity** is the token's, read through `GET /user`: a user token's account, by numeric id (`authenticatedBy: user-token`). An App installation token's identity isn't established yet ([the recorded reads](evidence/agent-reads/README.md)), so every action it requests is denied (`context-unknown`, fact `actor`). No option names an identity.
- **Apps.** A pull request's bot author counts as an App only through a grants entry whose `botUserId` it is, once GitHub confirms that entry's mapping: `GET /apps/{appSlug}` names its `appId`, and `GET /users/{appSlug}[bot]` is a `Bot` with its `botUserId`. A mismatch or a failed read leaves the author unknown.
- **Grants** come from `.github/ci-kit-agents.json` ([`schema/ci-kit.agent-grants.v1.json`](../schema/ci-kit.agent-grants.v1.json)) at the default branch's tip, always: `--pull-request` names the target, never where the grants are read, so a pull request opened against an older base can't bring back a grant since revoked. They follow at most one redirect to a policy repository's commit pinned by full SHA. No option names a grants file, and a pull request's own copy is never read. With no grants file, nobody is granted anything.
- **Facts** come from GitHub and the local clone: a branch's protection (branch protection or any ruleset; a new branch that no ruleset covers is unknown), a pull request's draft state and author, the base's workflows (every `.yml` and `.yaml` file directly in `.github/workflows`, each checked against its blob id; a link, a submodule, a name in another case or a listing that may be cut off makes them unknown) and config, and with `--base` and `--head` the objects changed between two commits of the clone, with their content facts read from the blobs. The `--base` commit must be in the history of the default branch's tip the grants were read at (GitHub's compare says so), so a change can't start from a branch that already carries other work; otherwise the objects are unknown, and an action that needs them denies. A pull request into another branch is otherwise judged by the default branch's grants, like any other; its base branch isn't part of the decision. ci-kit walks the two commits' trees itself and checks every commit, tree and blob it reads against its id, so an object store written by hand can't stand one object in for another. A fact that can't be read is unknown, and an unknown fact denies.
- **The config path** is the one the base's workflows give ci-kit: every `config` input (in any case) of any step or reusable-workflow call, since a renamed fork or a local wrapper passes it on, or `.github/ci-kit.json` for a ci-kit step that gives none. Inputs that aren't a plain block mapping (a flow mapping, an alias), a `config` ci-kit can't resolve (an expression, null), or more than one path make the config unknown, and so does a step or a list of steps ci-kit can't read with certainty (a key like `with :`, a flow list). Each local action the base's workflows use, other than ci-kit's own, is read at the base too: one that names ci-kit, gives a `config` input or uses another local action could run ci-kit with a config the workflows don't show, so it makes the config unknown, and so does one that can't be read. `--config` can only add a path to the one that applies, the default included, so naming another one leaves the config unknown rather than moving it.
- **Git** runs with every `GIT_*` variable of the caller removed, and a submodule is an entry like any other, whatever a `.gitmodules` says. An ignore line's fact covers the line after it and every line nested under either. `--artifact` must be outside the clone: not in its worktree, its git directory, any linked worktree, its hooks directory (wherever `core.hooksPath` puts it), its object directories (alternates too) or a config file git reads for it, compared after resolving links and folding case; an existing file that is a link, isn't a regular file or has another hard link makes that unknown.
- **The environment** is the caller's own process: `GITHUB_TOKEN`, `GITHUB_REPOSITORY` and `GITHUB_API_URL` are trusted as given. The command reads the API only through fixed paths, and a caller who can set its environment can already act with its token.

The decision runs the evaluator's twelve checks ([the design](design/R15-agent-capability-engine.md#the-evaluator)). Hard-denied capabilities, such as `pr.merge`, `pr.approve`, `pr.mark-ready`, `release.publish` and `tag.create`, deny before any grant is read. A remote mutation (`branch.push-draft`, `pr.open-draft`, `pr.update-draft`) also needs the revalidation and history rules a later stage adds, so for now this command only reports what the grant allows. When it runs as an action pinned to a full commit, the record names that ci-kit (`implementation`); otherwise that field is null. `--json` prints the document, and the text form prints the decision, the fact or capability it names, the paths it names, and notes on what couldn't be read. Exit codes: `0` allow, `1` deny, `2` a usage error, `4` an error ci-kit didn't expect.

### Agent check

`ci-kit agent check` (1.8.0, [R15](design/R15-agent-capability-engine.md#ci-kit-agent-check-an-optional-ci-integration), [#113](https://github.com/alipajand/ci-kit/issues/113)) audits whether an agent-authored pull request stayed inside its grant, and prints a `ci-kit.agent-check/v1` document ([`schema/ci-kit.agent-check.v1.json`](../schema/ci-kit.agent-check.v1.json)). It is optional and read-only: it reads GitHub's API and the git objects of a local clone, runs no code from the pull request, writes nothing, isn't a required check, and isn't connected to the protected verifier. Run it from a trusted checkout, never on `pull_request_target`.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> agent check --pull-request <n> [--repository owner/name] [--root .] [--json]
```

It runs eight steps: classify the pull request and every authenticated identity on it (its author and App, commit authors and committers, the head ref's activity actors, and whoever marked it ready or converted it to a draft in its timeline; a review, close or reopen doesn't count, and an unreadable timeline or an event ci-kit doesn't recognize leaves it `unknown`), with the grants file's trusted history (a revoked agent stays an agent: revocation removes authorization, not scrutiny); read the grants from the trusted source; read the changed objects in the clone; read the declared kind, which needs exactly one `ci-kit-kind:` body line and one `ci-kit/kind:` label, agreeing on a known kind; reconstruct the draft history from the timeline; audit each agent event on the head branch (a push over its own before-to-after difference, a creation against its trusted baseline, an opening from its reconstructed head, an update for each pull request open when the push landed); authorize the cumulative change against the **current** base, which the document names (`cumulative.base.sha`); and audit the ready transitions (an agent marking a pull request ready is a deny).

Every decision is the evaluator's, with the current grants, so it reports whether a change falls within the current grant (`withinCurrentGrant`), never whether it was authorized when it happened. After the base moves, the step 7 verdict can change: the landing-base verdict is the write path's post-push check, not this audit's. A fact it can't read or order is `unknown`, never an allow, and so is a decision that needed one. GitHub's activity listing hasn't been shown to keep a ref's history without gaps (assumption A1) or to age it out uniformly (A2) ([the trial](evidence/activity-trial/README.md)), so a branch creation's and an opening's baselines are `unknown` and, until the owner accepts that evidence, an audit with either ends `unknown`. No option sets those assumptions, names a grants file, an identity or a fact.

Exit codes: `0` allow, or not-applicable (every authenticated identity is a person's, every listing was complete, and nothing claims an agent); `1` deny or unknown; `2` a usage error; `3` an invalid grants file; `4` a grants file that couldn't be read, or an error ci-kit didn't expect.

### Agent plan

`ci-kit agent plan` (1.8.0, [R14](design/R14-ai-contribution-planning.md), [#27](https://github.com/alipajand/ci-kit/issues/27)) prints the contribution contract for a task: what it may touch and what must be proven before review, as a `ci-kit.contribution/v1` contract ([`schema/ci-kit.contribution.v1.json`](../schema/ci-kit.contribution.v1.json)) inside a `ci-kit.agent-plan/v1` document ([`schema/ci-kit.agent-plan.v1.json`](../schema/ci-kit.agent-plan.v1.json)). `--check` recomputes a contract someone hands you. Both are read-only and write nothing; a contract is a local artifact or a pull request attachment, never committed.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> agent plan --kind <kind> --scope <entry>... [--issue <n>] [--branch <name>] [--repository owner/name] [--root .] [--json]
GITHUB_TOKEN=<token> npx --yes --allow-git=all github:alipajand/ci-kit#<sha> agent plan --check <contract.json> [--head <sha>] [--pull-request <n>] [--evidence <file>]... [--repository owner/name] [--root .] [--json]
```

Every derived field comes from the default branch's tip, read through the API, and from the clone at that commit: the repository and base, the grants, config and CODEOWNERS digests, the token's identity, R15's decision for each action the task needs (`draft.local`, and `branch.push-draft` and `pr.open-draft` with `--branch`), the workspaces and components the scope can reach, the verification requirement, and the code owners to review. No option names a grants file, an identity or a base. The scope uses R15's restricted language; an entry outside the grant, or any deny, rejects the contract (exit 1).

A directory or suffix entry can't hold an always-denied or grantable-policy path however it is granted: `exclusions` names every such glob the entry could reach, and a path matching one is denied at every write. An exact grantable-policy path (kind `ci`) sets `review.policyChange`. A contract carries no check's result: `verification.evidence` is empty, `verification.recomputation` is `not-active` and independent review is required, and `--check` compares them like every derived field.

The verification requirement plans exact paths with the planner itself, as a ready pull request into the base. An exact path another kind owns (a lockfile, an infrastructure root) brings that kind's floor. A directory or suffix entry gets a sound over-approximation, and `full` wherever it can't decide. The kind's floor raises it, and nothing narrower than the changed paths' plan is ever accepted after the change.

`--check` recomputes every derived and declared field and reports, as independent results:

- **consistency**: every field equals the recomputed one (`unknown` once the base has moved, since no option names an older base to recompute at);
- **freshness**: the base is still the remote tip of its branch and the policy digests still match; with `--pull-request`, the pull request's base ref is still the contract's and `--head` is its head. `stale` or `unknown` exits 1;
- **the change** at `--head`: every changed path, old and new, is inside `task.scope`, the evaluator allows its actual objects, and the after-change requirement (`after`: the union of the contract's requirement, the floors of every kind the change touches, such as a lockfile's, and the change's own plan) needs nothing the contract doesn't plan;
- **evidence** (`--evidence`): each document's consistency (level 2), execution (level 3, `unknown` here) and provenance (level 4, always `unknown`: ci-kit verifies no authenticated binding of a document's bytes);
- **recomputation** (level 5): the protected verifier's check run on the head, counted only when it is the pinned verifier App's and its `external_id` records exactly the contract's base (#112). No verifier App is pinned in trusted policy in this version, so it is `not-active` without a verifier check run and `unknown` with one: never `pass`.

With `--pull-request`, the contract's identity must be the pull request's opener (its author's user id, or the App it was opened through). The pull request's head must be the contract's `task.branch` in this repository, not a fork. The kind must agree with the body's `ci-kit-kind:` line and the `ci-kit/kind:` label. Every push to the head branch is bound too (`pushes`), before and after the pull request opened: each authenticated push actor in the head ref's retained activity must be the contract's entry, or a person. Another current entry's push, or a revoked agent's, is `deny`. A grants history that wasn't read completely, a Bot no entry names, an actor that can't be classified, a listing that doesn't end at `--head`, or a branch whose retained history doesn't start at its creation is `unknown`. A complete push history needs assumption A1 (gap-free retained activity), which production doesn't establish, so `pushes` is `unknown` and `--check --pull-request` exits 1 until it is. No consumer passes evidence for a head it didn't read: freshness is `stale` when `--head` isn't the pull request's head, the change and `after` are computed from `--head`'s objects, and `ci-kit agent check` judges every agent push, and the cumulative change against the current base, on its own.

`--check` also reports what the contract's asserted `findings` raise (`findings`: review, or full verification over the derived requirement). Findings never change consistency or the verdict, and a finding that isn't as an importer writes it raises review.

Exit codes: `0` an accepted contract, or a check that passed; `1` a rejected contract or a failed check (including a contract that isn't a JSON object); `2` a usage error, or a contract file that isn't strict JSON; `3` an invalid grants file; `4` a grants file or contract file that couldn't be read.

### Agent findings

`ci-kit agent findings import` (1.8.0, [R14](design/R14-ai-contribution-planning.md#integrations)) reads one tool's JSON output and prints it as asserted findings, in a `ci-kit.agent-findings/v1` document ([`schema/ci-kit.agent-findings.v1.json`](../schema/ci-kit.agent-findings.v1.json)). With `--contract`, it also prints the contract with the findings appended. Findings sit outside the contract's digest, so the digest doesn't change. It reads the two files and nothing else: no network, no environment, no repository.

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
ci-kit agent findings import --tool <policy|diagnose|ark|context-doctor|pr-reviewer> --file <json> [--contract <contract.json>] [--json]
```

Each importer reads one pinned version of its tool's output:

| `--tool` | Output | Raises review | Raises full verification |
| --- | --- | --- | --- |
| `policy` | `ci-kit policy check --json`, `ci-kit.policy/v1` | A required check that fails, or any check that is unknown | Never |
| `diagnose` | `ci-kit diagnose --json`, `ci-kit.diagnose/v1` | Every diagnosis, and a diagnosis that couldn't be made | An unusable plan, broken wiring, a required job skipped |
| `ark` | `ark audit --json`, agent-readiness-kit 1.0.0 | A finding that fails | Never |
| `context-doctor` | agent-context-doctor 1.0.0's JSON report | An issue of high or medium severity, baseline or not | Never |
| `pr-reviewer` | `agent-pr-reviewer-lite --format json`, 1.0.0 | Every finding | Never |

ci-kit's own reports are additive within version 1, so a newer 1.x report is read: a check id, class or property this version doesn't know is kept, and a diagnosis class it doesn't know raises review and full verification. The three outside tools carry no version in their output, so the importer matches exactly the pinned version's keys. Output in another version or shape is never dropped. The same goes for output that isn't strict UTF-8 JSON, or is larger than 1 MiB: each becomes one `unknown` finding that raises review. An import keeps at most 1,000 findings, plus one more that raises review for the rest. Imported text is untrusted, because a tool can quote repository content. It is redacted as `diagnose` redacts a log, kept to one line, cut to 500 characters, and never parsed. A finding can raise review or full verification and never lowers either. The code owners to ask always come from the base's CODEOWNERS, never from a finding (agent-pr-reviewer-lite's `owners` are dropped).

Exit codes: `0` imported (output it couldn't read is an `unknown` finding, not an error); `2` a usage error, or a contract that isn't a strict JSON object; `4` a file that couldn't be read.

### Agent draft

`ci-kit agent draft` ([R16](https://github.com/alipajand/ci-kit/issues/29)) writes reviewable drafts of a contribution from a `ci-kit.contribution/v1` contract, the one `ci-kit agent plan` prints, into a directory you name, once R15 allows it. It prints a `ci-kit.agent-draft/v1` document ([`schema/ci-kit.agent-draft.v1.json`](../schema/ci-kit.agent-draft.v1.json)). It reads the contract file, the clone's git objects, and through GET requests the token's identity and the grants on the default branch; it writes nothing but the drafts. It pushes nothing, opens nothing, makes no network write and never applies a draft to the working tree.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> ci-kit agent draft --contract <contract.json> --out <dir> [--head <rev>] [--repository owner/name] [--root .] [--force] [--dry-run] [--json]
```

`--contract` is the bare contract: the `contract` property of `agent plan --json`'s document. The drafts are templates for a person, or the agent, to fill in and review. Each kind gets its own (`src/agent/templates.mjs`):

| File | Kinds | What it holds |
| --- | --- | --- |
| `pull-request.md` | Every kind but `issue` and `review` | The body of a draft pull request: one `ci-kit-kind: <kind>` line (what `agent check` and `agent plan --check --pull-request` read) and one `ci-kit-contract: <digest>` line, the scope, the required verification, the code owners (in a code block, so nobody is mentioned), the capabilities the contract records, the kind's review checklist, and the contract's asserted plan, encoded so it can't add a link, markup or a mention (a zero-width space follows each `@`) |
| `comment.md` | `issue`, `review` | A comment for a person to post. A review comment never approves: `pr.approve` is hard-denied |
| `change-summary.md` | Every kind but `issue` and `review` | What the scope reaches, what must run and who reviews, and with `--head` every changed path |
| `change.patch` | With `--head` | The change from the contract's base to `--head`, as a patch `git apply` reads. ci-kit builds it from blobs checked against their ids, so git's diff settings and attributes can't change it, and keeps every byte, a UTF-8 byte order mark included. A patch can't carry a binary file, so a change with one is refused, by path |
| `adr.md` | `adr`, `ci`, `infrastructure`, `database-migration` | An architecture decision record, status proposed |
| `release-notes.md` | Every kind but `issue` and `review` | An entry for CHANGELOG.md's Unreleased section, or for `release-preparation` a release's notes. ci-kit never tags or publishes |

**A contract authorizes nothing.** Its digest is an unkeyed SHA-256 over its own fields: it shows that nobody edited a contract `agent plan` printed, and anyone can write a contract with any identity, scope and decisions and compute a digest that covers it. So the contract is checked first, as a precondition only: it must hold to its schema, its digest must cover its derived and declared fields (so a field edited by hand is refused), its kind must be one the taxonomy knows, its scope unambiguous, its branch plain, its plan within bounds, its identity known, every capability it records allowed, and its repository the one `--repository` (or `GITHUB_REPOSITORY`) names. Then R15 decides, as [`agent authorize`](#agent-authorization) does:

- the token's identity (`GET /user`) must be known and be the contract's `agent.identity`;
- the grants are read from their trusted source only, the default branch's tip: never the clone, the contract or an option;
- `artifact.write` (for the contract's kind) must allow every draft at its real place in `--out`, which must be an existing directory outside the clone's working tree;
- with `--head`, the commit must descend from the contract's base, change something, and change only regular text files inside `task.scope` (a path outside it, a binary file, a symbolic link, a submodule or a type change refuses the draft); the contract's base must be in the default branch's history; and `branch.push-draft` must allow the change's actual objects on the contract's branch.

The decisions are in `authorizations`. Any problem, or any decision other than allow, refuses the draft and writes nothing.

The same contract and head always give the same bytes: no clock, no absolute path, no environment. The file names are fixed, and nothing in a contract names one. Writes follow the [onboarding commands](#onboarding-commands)' writer: idempotent, staged in full before any file is published, never through a symbolic link, and a draft you edited is kept unless you pass `--force`, which replaces it. No directory on the way down to `--out` may be a symbolic link either, from the deepest directory it shares with the working directory (name a directory elsewhere, such as macOS's `/tmp`, by its real path). `--dry-run` writes nothing. Drafts inside the clone are refused: they would leave the working tree dirty, and `agent publish` refuses a dirty tree. A contract file doesn't belong in the repository either ([R14](design/R14-ai-contribution-planning.md#fields)).

Exit codes: `0` drafted (or, with `--dry-run`, would be; a kept file is a note); `1` refused, nothing written: a contract, change or `--out` that was refused, another repository or identity, no grants file, or a decision that wasn't allow; `2` a usage error, or a contract file that isn't strict JSON; `3` an invalid grants file; `4` a grants file or the token's identity that couldn't be read, a contract file that couldn't be read, or a draft that couldn't be written safely (a symbolic link on the way, a file changed while it was written).

### Agent publish

`ci-kit agent publish` (R16) is the separate step that would open the draft's pull request. **Remote publication is disabled in this release**: ci-kit holds no credential of its own and makes no network write, so `publish` checks everything opening a draft pull request would need, reports every blocking reason, and then always refuses the write. It prints a `ci-kit.agent-publish/v1` document ([`schema/ci-kit.agent-publish.v1.json`](../schema/ci-kit.agent-publish.v1.json)) whose `ok` and `published` are always `false`. Nothing in it pushes, opens, comments, marks a pull request ready, merges, approves, tags or releases.

<!-- doctest: skip synopsis: <token> and the bracketed options are placeholders -->
```bash
GITHUB_TOKEN=<token> ci-kit agent publish --contract <contract.json> --draft <dir> [--repository owner/name] [--root .] [--json]
```

Each check is `pass`, `fail`, or `unknown` when a read it needed failed, and `unknown` is never a pass:

- **contract**: as `agent draft` checks it, for this repository, with a `task.branch`, and of a kind that opens a pull request. The digest only detects an edit, so **grant** decides again;
- **draft**: `pull-request.md` in `--draft`, a regular file reached through no symbolic link, with one `ci-kit-contract:` line naming this contract's digest and one `ci-kit-kind:` line naming its kind;
- **tree**: the clone is on the contract's branch, nothing is staged, changed or untracked (ignored files don't count), and HEAD descends from the contract's base and changes something;
- **base**: the contract's base is still the tip of its branch, read through the API, so a local ref never counts (a moved base is `stale`), and the grants' digest is the one the contract recorded;
- **grant**: the grants from their trusted source (the default branch's tip; no option names another), the token's identity, which must be the contract's, and R15's decisions for `branch.push-draft` and `pr.open-draft` over HEAD's actual objects (`authorizations`). No grants file, an invalid or unreadable one, an unknown identity or any deny refuses;
- **scope**: every changed path, old and new, inside `task.scope`, and no symbolic link, submodule or type change, as `agent draft` refuses one;
- **remote**: always `fail`: remote publication is disabled in this release.

The reads are GET requests through `src/github.mjs` and read-only git in the clone. Exit codes: never `0`; `1` refused; `2` a usage error, or a contract file that isn't strict JSON; `3` an invalid grants file; `4` a grants file or contract file that couldn't be read.

## Run evidence

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
ci-kit verify-evidence <evidence.json> --repo <owner/name> --sha <sha> [--repo-id <id>] [--base <sha>] [--event <name>] [--workflow <path>] [--workflow-blob <sha>] [--config-digest <sha256:hex>] [--run-id <id>] [--attempt <n>] [--head-sha <sha>] [--json]
ci-kit verify <evidence.json> --repo <owner/name> --sha <sha> [...]
```

`verify-evidence` (1.7.0) checks the run evidence CI result writes with `run-evidence: write` ([schema](../schema/ci-kit.evidence.v1.json), [trust model](TRUST_MODEL.md#run-evidence)), offline: it reads the file and nothing else. `ci-kit verify` with a file as its first argument is the same command; with options only it is still the [protected verifier](../README.md#protected-verifier), which never takes a file. It follows the [onboarding commands' conventions](#onboarding-commands): its contract is `ci-kit.verify-evidence/v1` ([schema](../schema/ci-kit.verify-evidence.v1.json)).

It exits 0 only when every check passes, and 1 with every problem it found otherwise:

- **encoding**: the bytes are UTF-8 with no byte order mark, one JSON object, in canonical form (keys sorted, no whitespace, strings as `JSON.stringify` writes them, safe integers only), followed by at most one line feed. A truncated file, reordered or duplicate keys, an unneeded escape, `2.0` or a CRLF fail.
- **contract**: `contract` is `ci-kit.evidence/v1`. Any other version fails: a newer document isn't read as this one.
- **digest**: `digest` is the SHA-256 of every other field's canonical JSON, so an edited field fails unless the digest was recomputed too.
- **shape**: the [schema](../schema/ci-kit.evidence.v1.json), which is closed: a field the contract doesn't list fails.
- **consistency**, **config** and **verdict**: the fields agree. A verdict that went by the plan did so with the judge's config digest; a passing verdict has no failed, cancelled or missing job, every job a usable plan selected succeeded, and with an unusable plan every planned job did; a pull request appears exactly on `pull_request` runs; the workflow ref names the workflow path in this repository. The verdict must be `pass`.
- **repository**, **commit**, and each expectation given: `--repo` (without case, as GitHub names are; `--repo-id` survives a rename), `--sha` (the run's `GITHUB_SHA`: on a pull request, GitHub's merge commit; `--head-sha` checks the pull request's head), `--base`, `--event`, `--workflow`, `--workflow-blob` (`git rev-parse <commit>:<path>`), `--config-digest` (`sha256:` and the hex SHA-256 of the config file's bytes), `--run-id` and `--attempt`. Evidence of another run of the same commit passes unless you name the run.

A malformed option, a missing file argument, `--repo` or `--sha` is a usage error (exit 2); a file that can't be read exits 4. A pass means the file is intact and consistent with what you checked it against, not that CI result wrote it: check an attestation over it for that ([trust model](TRUST_MODEL.md#run-evidence)).

## Release commands

`release` is for maintainers and for anyone checking a release. It separates two states, and none of its commands can tag, move a ref, publish a package or upload an asset (a test runs all three with logging wrappers around git, npm and gh and a recording `fetch`, and checks that only reads happened and no ref changed):

- `release check`: **local readiness**, before the owner tags (see [CONTRIBUTING.md](../CONTRIBUTING.md#releasing)). Local git and npm only, no network.
- `release verify` and `release verify-upgrade`: **remote availability**, after the release workflow published. Read-only: GET requests to the GitHub API (through `src/github.mjs`) and `gh attestation verify`.

Each prints a table of `pass`, `FAIL`, `not verified` and `note` rows and exits 0 when every check passes, 1 when one fails, 3 when none failed but some couldn't be verified, and 2 on a usage error. A check that can't run (no network, no `gh`, a rate limit, a field GitHub doesn't return) is `not verified`, never `pass`. In Actions each `FAIL` is an `::error` and each `not verified` a `::warning`.

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
node bin/ci-kit.mjs release check [--tag vX.Y.Z] [--branch main] [--commit <sha>] [--only <check,...>] [--signers <file>]
                                  [--sbom <file>] [--tarball <file>] [--no-runtime-deps] [--json]
npm run release:check               # the same, with --no-runtime-deps: ci-kit has no runtime dependencies
```

| Check | Passes when |
| --- | --- |
| `version` | the tag (default `v` plus the package.json version) is `vX.Y.Z` or `vX.Y.Z-<prerelease>`, without `+` build metadata, and names the package.json version |
| `changelog` | CHANGELOG.md has a `## X.Y.Z ` heading |
| `changelog-date` | that heading reads `## X.Y.Z (YYYY-MM-DD)` with a real date |
| `unreleased` | nothing is left under `## Unreleased` |
| `doc-refs` | every `<owner>/<name>/<action>@<ref>` in the tracked Markdown and `templates/` has a `# vX.Y.Z` comment naming the version, and pins `<sha>` or the commit that tag points to locally. Placeholders pass: `<sha>` with no comment (a path in prose, not a pin), the Marketplace template's `CI_KIT_SHA`, and the all-zero SHA, with `# vX.Y.Z` under `templates/` and with the version elsewhere (guide samples that `ci-kit lint` runs). A real SHA always needs the version and the tag's commit |
| `clean-tree` | `git status` shows no changed or untracked file |
| `branch` | HEAD is on the first-parent history of the local branch `--branch` (default `main`; `origin/main`, `refs/heads/…` and `refs/remotes/…` work too, a tag never does): a commit the branch itself pointed to, such as a release pull request's merge commit, not one it holds only as a merge's second parent, such as that pull request's head ([#110](https://github.com/alipajand/ci-kit/issues/110)). With `--commit <sha>`, HEAD must also be that commit, the one you accepted. Judged with local git only |
| `tag-absent` | the tag doesn't exist locally yet |
| `signing-key` | git's `user.signingkey` (OpenPGP key ID or fingerprint, or SSH key) is one of the expected signers in `.github/release-signers` (or `--signers`) |
| `pack-reproducible` | two `npm pack` runs give the same SHA-256 (the code `scripts/pack-check.mjs` uses) |
| `pack-files` | every file in the packed tarball is covered by package.json `files` (`*`, `**`, `?` and `[...]` as npm reads them), or is one npm always ships (package.json, README, LICENSE, COPYING, `main`, `bin`); no `!` entry is shipped, and every entry ships something. A tarball that can't be read as tar reads it (a truncated member, a global pax header, a file outside `package/`) fails |
| `sbom` | the CycloneDX SBOM (`npm sbom`, without the dev dependencies; or `--sbom`) names the package.json and the tarball's package, and lists exactly the lockfile's runtime packages, covering every declared and bundled dependency; with `--no-runtime-deps`, none at all |

git runs only `status`, `rev-parse`, `show-ref`, `merge-base`, `rev-list`, `ls-files`, `cat-file` and `config --get`, behind an allow-list, and npm packs with `--ignore-scripts --offline` into a temporary directory. When everything passes it prints the tagging commands for you to run, with the tag naming HEAD's full commit SHA: `git tag -s vX.Y.Z -m vX.Y.Z <sha>`, never a tag of whatever HEAD is where you run it. Run it with `--commit <the accepted sha>` so the check also fails when HEAD isn't that commit. The release workflow runs `--only version,changelog,branch` on the pushed tag and `--only sbom --sbom <file> --tarball <file> --no-runtime-deps` on the SBOM it attaches, so both are checked by the same code.

The synopses below use `node bin/ci-kit.mjs`, the form in a ci-kit checkout. Outside one, run the same commands from GitHub at a commit you trust (1.4.0 or later): `npx --yes --allow-git=all github:alipajand/ci-kit#<trusted sha> release verify --tag v<version> --repository alipajand/ci-kit --signers <file>`. Name the repository and the tag: without them the command reads them from your project's `package.json` (or `GITHUB_REPOSITORY`) and checks your project, not ci-kit. It needs `--signers` too, because your project has no `.github/release-signers`; [Install and verify](INSTALL.md#versions) shows how to get a trusted copy.

<!-- doctest: skip synopsis: the bracketed options are placeholders -->
```bash
node bin/ci-kit.mjs release verify [--tag vX.Y.Z] [--repository owner/name] [--branch main] [--signers <file>] [--json]
```

| Check | Passes when |
| --- | --- |
| `tag-signed` | the tag is annotated, GitHub verifies its signature, and the signer (the hashed issuer fingerprint) is in `.github/release-signers` or `--signers`; without a signers list it is `not verified` |
| `tag-commit` | the tagged commit is on `--branch`'s first-parent history: GitHub's compare says identical, or ahead with a commit list whose first parents, followed from the branch's tip, reach the tagged commit (at most 10 pages of 100 commits; past that it isn't verified). A commit the branch holds only as a merge's second parent fails, except the two accepted deviations pinned in `src/release-verify.mjs` at their exact commits: v1.4.1 (`8600f30`) and v1.7.0 (`48957f2`) ([#110](https://github.com/alipajand/ci-kit/issues/110)) |
| `release-immutable` | the release names the tag, isn't a draft, and is immutable |
| `release-workflow` | a successful push run of `.github/workflows/release.yml` for the tag and its commit exists |
| `assets` | `SHA256SUMS` lists exactly one tarball, every listed asset downloads and hashes to its line (and to GitHub's own digest), and nothing else is attached but the tarball's two Sigstore bundles (`<tarball>.sigstore.json` and `<tarball>.sbom.sigstore.json`), which also match GitHub's digest. A confirmed mismatch fails even when another download got no answer |
| `sbom` | the published SBOM matches the downloaded tarball and the tag's package-lock.json; `not verified` for a release without one (before 1.4.0) |
| `attestation` | `gh attestation verify` accepts the tarball's SLSA provenance, signed by `release.yml` at `refs/tags/<tag>` and the tagged commit, on a GitHub-hosted runner. It verifies the attached bundle when the release has one, else GitHub's copy (the row says which); `not verified` without `gh` or GitHub |
| `sbom-attestation` | the same for the CycloneDX SBOM attestation, whose verified predicate must also be the attached SBOM |

The repository defaults to `GITHUB_REPOSITORY`, then package.json `repository`; `GITHUB_TOKEN` is optional for a public repository. `gh` must be installed and signed in (or have `GH_TOKEN`) for the attestation checks.

<!-- doctest: skip synopsis: <sha> and the bracketed options are placeholders -->
```bash
node bin/ci-kit.mjs release verify-upgrade --from <old sha> --to <new sha> [--repository owner/name] [--signers <file>] [--json]
```

Upgrade provenance, for a pin bump such as a Dependabot pull request: the new SHA must be the commit of a release tag (`to-release`), descend from the old one with a newer version (`ancestry`; a downgrade or a side branch fails), and pass every `release verify` check for that tag. The expected signers come from `--signers`, else from `.github/release-signers` at the old pin, so the release you already trust names who may sign the next one; an old pin without that file leaves `tag-signed` not verified.

`ci-kit upgrade` ([Onboarding commands](#onboarding-commands)) runs these checks and moves the pins only when they all pass.


## Actions commands

`settings` is described in [Settings check](#settings-check), `policy check` in [Policy check](#policy-check), `discover` in [Repository discovery](#repository-discovery), and `generate` in [Workflow generation](#workflow-generation). `verify [--run-id <id>] [--check-name <name>] [--app-id <id>] [--approve-policy <pr> --head-sha <sha>] [--no-check]` is the [protected verifier](../README.md#protected-verifier): it reads the run from `--run-id` or the `workflow_run` event, and `--no-check` prints the verdict without posting it. `plan`, `result` (reads `NEEDS`, and `PINNED_SHA` or `--sha`) and `merge-conflict [--fail]` read the same environment GitHub Actions sets: `GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`, `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY`, `GITHUB_REPOSITORY`, `GITHUB_TOKEN`.

`plan` and `result` take `--config-source workspace|base` (the `config-source` input), and `result` takes `--plan-evidence off|verify|recompute` (the `plan-evidence` input) and `--plan-authenticity off|api` (the `plan-authenticity` input; `api` needs `verify` or `recompute`, and `GITHUB_TOKEN` with `actions: read`). Plan evidence binds to `GITHUB_RUN_ID`, `GITHUB_SHA`, `GITHUB_WORKFLOW_REF` and `GITHUB_WORKFLOW_SHA`, and records its producer from `GITHUB_JOB`, `GITHUB_RUN_ATTEMPT`, `GITHUB_ACTION`, `GITHUB_ACTION_REPOSITORY` and `GITHUB_ACTION_REF`, so set them when you replay a run locally. `--plan-authenticity api` also needs `GITHUB_JOB` (the judge's own job) and reads the run's jobs from the API, so it fails closed on a replay of a run the token can't read. It looks for the ci-kit result action step in that job, so in a workflow it works only through the action: `ci-kit result --plan-authenticity api` in a `run:` step finds no result step, and the plan is unusable.
