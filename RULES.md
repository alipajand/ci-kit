# CI rules

The rules every GitHub Actions setup using ci-kit follows. **Lint** marks the ones `ci-kit lint` checks. **zizmor** and **actionlint** mark the ones those tools check. Run all three in CI, because none of them covers the others.

## Supply chain

1. **Pin every action to a full commit SHA**, with the tag as a comment: `uses: actions/checkout@<40-hex sha> # v6.1.0`. Pin Docker images by `@sha256:` digest. A tag can be moved; a SHA can't. The one exception is ci-kit's own actions, which may also be pinned to an exact release tag that ci-kit knows (`uses: alipajand/ci-kit/plan@v2.2.0`): its releases are immutable and a ruleset blocks moving their tags ([docs/INSTALL.md](docs/INSTALL.md#pinning-release-tags-or-shas) says which tags count, and what a tag pin trusts). A policy that wants SHAs everywhere sets `"lint": { "requireSha": true }` in the config. zizmor reports a tag pin unless its config allows `alipajand/ci-kit/*` by `ref-pin` ([docs/INSTALL.md](docs/INSTALL.md#pinning-release-tags-or-shas)). Reference this repository's own actions as `uses: $/path`: it runs the path at the running commit, needs no checkout, and can't load an action written into the workspace by an earlier step, as `./path` can. _Lint (`pinned-uses`), zizmor._
2. **Let Dependabot propose upgrades**, with a cooldown so a freshly compromised release isn't adopted the day it ships:

   <!-- doctest: skip fragment: an entry of .github/dependabot.yml's updates list -->
   ```yaml
   - package-ecosystem: github-actions
     directory: /
     schedule: { interval: weekly }
     cooldown: { default-days: 7 }
   ```

3. **Pin tool versions** run with `pipx run`, `uvx` or `npx` (`zizmor==1.31.1`, not `zizmor`).

## Permissions and credentials

4. **Set top-level `permissions: contents: read`**, and grant more per job, with a comment saying why (`pull-requests: read # the merge-conflict check`). _Lint (`permissions`), zizmor._
5. **Set `persist-credentials: false` on every checkout.** A step that needs to push gets its own token explicitly. _Lint (`checkout-credentials`), zizmor._
6. **Never interpolate untrusted context into `run:`.** Pass `github.event.*`, `github.head_ref` and similar through `env:` and quote the variable. _zizmor._
7. **No `pull_request_target` or `workflow_run` running pull request code.** _zizmor._
8. **Never echo secrets or untrusted inputs to logs or summaries.** Validate the shape of an input (a 40-hex SHA, say) before printing it.

## Cost and speed

9. **Every job sets `timeout-minutes`.** The default is six hours. _Lint (`timeout`)._
10. **Set `concurrency` per pull request with `cancel-in-progress`**, and per commit for pushes, so a newer push cancels an older run but one merge never cancels another's validation. _Lint (`concurrency`)._
    A workflow triggered by `merge_group` gives each merge group its own group (its commit: `${{ github.event.pull_request.number || github.sha }}`), since GitHub keeps one pending run per group and a shared one lets a queued run cancel or replace another. Lint evaluates each `${{ }}` in the group as it would run on `merge_group` (`github.head_ref` is empty and the pull request null there; text outside `${{ }}` is literal) and fails a group that isn't unique to the run, or that it can't evaluate or read for certain: a block scalar other than one paragraph of equally indented lines under `|`, `|-`, `>` or `>-`, a line it can't take as a key of the workflow or a job, or an `on:` that could add `merge_group` in a form it doesn't read. _Lint (`merge-queue`)._
11. **Run only what the change needs.** Map jobs to workspaces and paths in `.github/ci-kit.json`, and skip Markdown-only pull requests. Anything unmapped runs everything.
12. **Pin runner images** (`ubuntu-24.04`, not `ubuntu-latest`), so an image upgrade is a change you make, not one that happens to you.

## Drafts

13. **Trigger on `ready_for_review` and `converted_to_draft`.** A workflow that skips drafts but doesn't trigger on `ready_for_review` never runs when the draft is marked ready. Moving a pull request back to draft cancels the in-flight run. _Lint (`draft-ready`)._
14. **A draft fails CI result**, so it can't be merged by accident. Its jobs don't run, except a draft profile's (`"draft": { "jobs": [...] }`), which run for early feedback while CI result still fails the draft. With a profile, the plan job runs on drafts, and each profile job skips a draft only when the plan didn't succeed: `(github.event.pull_request.draft != true || needs.changes.result == 'success')`. _Lint (`draft-profile`)._

## Required checks

15. **Make one check required: CI result.** A skipped job counts as passing, so a required job check is one bad `if:` away from waving a pull request through. The protected verifier's check (rule 31) can sit next to it or replace it; job checks never should. _Lint (`result-job`)._
16. **CI result runs `if: always()`, `needs` every job, and judges with a `ci-kit/result` step of its own.** A judge inside a composite action or a called reusable workflow isn't seen, so lint reports the job. By default, an unusable plan requires every planned job to succeed. With `exactPlan` enabled, an unusable plan fails the result and each deselected planned job must report `skipped`. _Lint (`result-job`)._
17. **Planned jobs fail open.** They run unless the plan succeeded and said skip: `!cancelled() && (needs.changes.result != 'success' || needs.changes.outputs.<job> != 'false')`. _Lint (`plan-guard`)._
18. **Always-run jobs run whenever the plan didn't succeed.** _Lint (`always-run`)._
19. **The config and the workflow agree.** Every job the config names exists, and the plan job exposes each planned job. _Lint (`config`, `plan-job`, `config-job`)._

## Release branches

20. **A pull request into a release branch runs everything**, release jobs included, and so does a push to it: the merged commit isn't the one the pull request tested.
21. **A manual run has its own entry point** (`workflow_dispatch`) that runs named release jobs on a pinned commit. It never reuses the pull request path. The pinned SHA must match the run's checkout. Otherwise its checks report on a different commit from the one they tested.

## Agent instructions

22. **Audit the agent instruction files in CI**: AGENTS.md, CLAUDE.md, and the Cursor, Copilot and MCP config. Fail on medium or worse: unsafe permissions, contradictions, or commands that don't exist. _agent-readiness-action with `context-audit`._
23. **Never let a pull request lower the agent-readiness score.** Compare against the base (`baseline-ref`, `max-score-drop: 0`), and keep `min-score` at the current score.
24. **Agent instruction files are never "just docs".** A change to one runs the always-run jobs, even with the Markdown-only skip on. The list covers the current agent tools and ignores case. _ci-kit plan._
25. **Flag the files a human must review**, and read the reviewer's config from the base so a pull request can't change its own review. _agent-pr-reviewer-lite with `--config-ref`._
26. **Pin tools installed from git to a commit SHA**, and allow git installs explicitly (`npm install --allow-git=all github:owner/repo#<sha>`). ci-kit's own exact release tag is the exception, as in rule 1 (`github:alipajand/ci-kit#v2.2.0`).

## Policy

27. **Plan and judge a pull request with the base's config.** `ci-kit/plan` and `ci-kit/result` read `.github/ci-kit.json` from the pull request's base commit (`config-source: base`, the default since 2.0.0; set it on a 1.x release), so a pull request can't narrow its own jobs by editing it. Don't set `config-source: workspace`, which plans and judges a pull request with its own config; keep a deliberate one with `# ci-kit-ignore: workspace-config <reason>` on its line. A step that omits the input reads what its pinned release defaults to, which lint takes from the pin's commit or from an exact release tag of `alipajand/ci-kit` it knows (rule 1): ci-kit knows each release's commit, and a `# v2.0.0` comment, an alias tag (`@v2`), a later tag or a fork's tag is only a claim, which can make the verdict stricter but never `base`. That is `base` on a 2.x release's commit, `workspace` on a 1.x release's commit or a pin that claims one (reported like one written out), and not known on any other commit or on a local `./<name>` or `$/<name>` action (in another repository, a wrapper that may run any release), so write `config-source: base` out. A release before 1.4.0 has no such input and reads the pull request's own config whatever the step says; a pin that claims one is reported too. Lint reports the opt-out on each ci-kit plan or result step it finds, in any job of any workflow, and reports a step or an input it can't read with certainty (an expression, a flow `with:`, a value the action doesn't know, a `uses:` it can't tie to a step) instead of reading it as `base`. It reads the workflow's own steps: a ci-kit step inside a composite action or a reusable workflow that a job calls isn't seen. Every plan and result step must read the same source, a second one in the same job too. _Lint (`config-source`, `workspace-config`)._
28. **Make the policy files code-owned.** List the workflows, `.github/ci-kit.json` and the agent instruction files in CODEOWNERS and require code-owner review on the protected branches. A pull request still supplies its own workflow file, and only review, a workflow the organization requires, or the protected verifier (rule 31) stops a rewritten result job from merging.
29. **The plan job only plans.** It checks out (`actions/checkout`, before the plan) and runs `ci-kit/plan` once, and nothing else. A step before the plan could run pull request code that rewrites the config, the clone or the event file the plan reads; a step after it could write the outputs the job forwards, with the plan job's token. Give it read-only permissions (`contents: read`, and `pull-requests: read` for the merge-conflict check), no `env:` on the job or its steps, and none of the workflow's variables that change what the plan runs (`NODE_OPTIONS`-like loaders, `PATH`, `BASH_ENV`, `GIT_*`), no `container:`, `services:` or matrix, and a GitHub-hosted runner, selected by one GitHub-hosted label (`ubuntu-24.04`): a group, a custom label or an expression could reach a self-hosted one. `plan-authenticity: api` (rule 30) holds the run's own plan job to this, and the protected verifier notes a base workflow that breaks it. _Lint (`plan-isolation`); `# ci-kit-ignore: plan-isolation <reason>` on the line, for an ephemeral self-hosted runner, say._
30. **Bind the verdict to the plan's evidence.** Forward the plan's `evidence` output and set `plan-evidence: recompute` on `ci-kit/result`. `verify` makes a plan from another config, run or commit unusable; only `recompute` also makes a plan that selects less than the judge's own unusable, which is what a replaced plan step writing self-consistent evidence produces. An unusable plan makes every planned job required. Add `plan-authenticity: api` (with `actions: read` on the result job) to also require that the evidence came from the plan step of this run's plan job. `run-evidence: write` (run evidence, a portable record of the verdict) reads the same output for the plan's config digest, so it needs it forwarded too. These check the run, not the workflow file: rule 28, or a required workflow, still has to protect it (docs/TRUST_MODEL.md). _Lint (`plan-evidence`)._
31. **Verify the run from outside it.** Add the protected verifier (`templates/.github/workflows/ci-kit-verify.yml`) and, once it has passed an end-to-end test, make its **ci-kit verify** check a required check, next to or in place of CI result. It runs from the default branch on `workflow_run`, executes no pull request code, checks the run's identity and job inventory, recomputes the plan from the base's policy, and fails a pull request that changes a workflow, a local action or the config. Post it with a token from a GitHub App only the verifier's environments hold the key to, and pin the required check to that App's `integration_id` (docs/VERIFIER_SETUP.md). Until then it isn't independently trusted. Merge a policy change only through the audited approval, never a bypass. It is not a human review (docs/TRUST_MODEL.md, "Solo maintainers").

## Merge queues

32. **Plan a merge group from its own changes only with the base's config.** `mergeQueue: { "plan": "impact" }` plans a `merge_group` run from its base commit to its head, with the config read from that base commit, and only into a branch outside `fullBranches`. Without the key, or with anything ci-kit can't check, every job runs. Trigger on `merge_group` (`types: [checks_requested]`), set `config-source: base` on the plan and result steps, and require CI result in the ruleset that turns the queue on. No earlier run is reused. _Lint (`merge-queue`), ci-kit plan and result._

## Workflow files

33. **Keep workflow files plain text.** Use no control character but a tab, and no NEL, LS or PS: YAML 1.1 reads those three as line breaks and YAML 1.2 as text, so one parser can see a key another doesn't. LF and CRLF line endings both read the same. _Lint (`workflow-text`)._
34. **Write what the rules read as plain block YAML.** Lint decodes plain scalars, `''` in single quotes, YAML 1.2's double-quoted escapes and one-line flow lists exactly, and reads nothing else for certain: an anchor, alias, tag, merge key (`<<`), complex key (`? `), directive, another escape or flow form. Where one of those sits in a part a rule reads (`on:` and its `types:`, a concurrency group, a job's keys, a `uses:`, the plan and result wiring), that rule reports that it can't read the workflow with certainty instead of passing, on every such line, so an ignore on one line clears only that line. Text inside a scalar (a `run: |` script, a branch filter) is never read as structure. Rewrite it as plain block YAML, or, once you've checked it, silence it with `# ci-kit-ignore: <rule> <reason>`. _Lint (the rule that reads it)._

## Silencing a rule

Turn a rule off for some workflows with `"lint": { "ignore": { "<rule>": ["<glob>"] } }`, or for one line with `# ci-kit-ignore: <rule> <reason>` on that line or the line above. Always give the reason.
