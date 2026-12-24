# AI agents

ci-kit has optional CLI commands for AI agents that contribute to a repository. R15, the [agent capability engine](../design/R15-agent-capability-engine.md), gives a grants file that says what each agent may do, `ci-kit agent authorize` to decide one action against it, and `ci-kit agent check` to audit an agent's pull request. R14, [contribution planning](../design/R14-ai-contribution-planning.md), gives `ci-kit agent plan` to state what a task may touch and must prove before review, and `ci-kit agent findings import` to add other tools' findings to that. `ci-kit policy check` gains four agent governance checks. These shipped in 1.8.0; 1.9.0 added `ci-kit agent draft`, `ci-kit agent publish` (checks only) and the [MCP server](#mcp-server).

Every command here decides and reports. None writes, pushes, opens, comments or merges for an agent, locally or on GitHub. No action runs them, and no workflow needs them.

Every sample here runs in CI (`test/docs.test.mjs`). `agent authorize`, `agent check`, `agent plan` and `policy check` read GitHub's API, so this guide describes them and runs only argument checks that fail before any read. `agent findings import` reads two local files, so its samples run as written. [docs/CLI.md](../CLI.md#agent-authorization) is the reference for every option and exit code.

## What is active and what isn't

These are not active:

- **Remote agent writes.** No ci-kit command performs one. The revalidation a remote write needs depends on two assumptions about GitHub's activity listing: A1, that a ref's retained activity has no gap, and A2, that entries age out only by age, uniformly. GitHub documents neither, and [the trial](../evidence/activity-trial/README.md) establishes neither. So `branch.push-draft`, `pr.open-draft` and `pr.update-draft` can't be revalidated, and every decision that depends on that history is `unknown`. Accepting A1 or A2 is the owner's decision.
- **An App installation token's identity.** It isn't established ([the recorded reads](../evidence/agent-reads/README.md)). `agent authorize` denies every action requested with one. ci-kit provisions no App.
- **The protected verifier and its component-graph reconstruction.** Both stay off ([VERIFIER.md](../VERIFIER.md#component-graph-reconstruction-acceptance)), activating them isn't planned ([what it would need](../VERIFIER.md#what-activation-would-need)), and no verifier App is pinned in trusted policy. So R14's level 5, the verifier's recomputation, is never `pass`.
- **Mandatory enforcement.** No new check is required. `agent check` is optional and isn't connected to the verifier. The governance checks are `recommended`, run only in the CLI, and never change `policy check`'s exit code.

The engine refuses and audits. It doesn't enforce anything on GitHub: the agent token's permissions and the branch's rulesets do ([the enforcement boundary](../design/R15-agent-capability-engine.md#enforcement-boundary)). A deployment whose agent token can merge isn't made safe by a grants file.

### What a remote write would need

None of this is planned. [#147](https://github.com/alipajand/ci-kit/issues/147) tracked remote draft publication until the owner closed it as not planned on 2026-12-24 ([ROADMAP.md](../../ROADMAP.md#deferred)), and nothing here authorizes it. Before any ci-kit command pushed a branch or opened a pull request:

- Retention assumptions A1 and A2 accepted by the owner ([the trial](../evidence/activity-trial/README.md#the-owner-decision-this-needs) lists the choices). Until then revalidation ends `unknown` and refuses every write.
- An App installation token's identity established from a recorded response. Today it is `unknown`, so every App action denies.
- Pre-write revalidation and the read of the draft state after each push wired to a writer, with acknowledgement recovery ([the design](../design/R15-agent-capability-engine.md), "Revalidation before every mutation").
- The owner's explicit decision to enable remote agent writes.

Once enabled, it would have to hold that:

- publishing with a stale base, changed grants, a moved head or no grant is refused. `agent publish`'s checks report each today, and they would have to gate the write;
- the pull request is opened as a draft only, and nothing is ever marked ready, merged, approved, tagged or released;
- revalidation runs before the push and before the opening, and the draft state is read again after each push;
- no mutation is reachable through the MCP server without its gate. A local-draft MCP tool is deferred with it and needs the same decision.

## The commands

With no subcommand, `ci-kit agent` prints its usage and exits 2. The CLI runs as in [adopting](adopting.md#3-lint-it). [CLI.md](../CLI.md#agent-authorization) is the reference for every agent command's options and exit codes; this guide shows how they fit together.

<!-- doctest: run exit=2 -->
```bash
ci-kit agent 2>&1
```

<!-- doctest: output -->
```text
ci-kit agent: needs a subcommand: authorize, check, plan, findings, draft or publish
usage: ci-kit agent authorize --action <capability> [--kind <kind>] [--repository <owner/name>] [--base <rev> --head <rev>] [--path <path>]... [--branch <name>] [--pull-request <n>] [--issue <n>] [--artifact <file>] [--config <path>] [--root <dir>] [--json]
       ci-kit agent check --pull-request <n> [--repository <owner/name>] [--root <dir>] [--json]
       ci-kit agent plan --kind <kind> --scope <entry>... [--issue <n>] [--branch <name>] [--repository <owner/name>] [--root <dir>] [--json]
       ci-kit agent plan --check <contract.json> [--head <sha>] [--pull-request <n>] [--evidence <file>]... [--repository <owner/name>] [--root <dir>] [--json]
       ci-kit agent findings import --tool <policy|diagnose|ark|context-doctor|pr-reviewer> --file <json> [--contract <contract.json>] [--json]
       ci-kit agent draft --contract <contract.json> --out <dir> [--head <rev>] [--repository <owner/name>] [--root <dir>] [--force] [--dry-run] [--json]
       ci-kit agent publish --contract <contract.json> --draft <dir> [--repository <owner/name>] [--root <dir>] [--json]
exit codes: 0 ok; 1 findings, or a check failed; 2 usage error; 3 configuration error; 4 environment or I/O error, or a check that couldn't run
```

No option names a grants file, an identity, a base or a fact. A caller can't widen what is allowed.

`agent draft` and `agent publish` are R16's ([#29](https://github.com/alipajand/ci-kit/issues/29)). `agent draft` writes reviewable local drafts from a contract. `agent publish` runs its checks and stops: remote publication is disabled in this release. The [CLI reference](../CLI.md#agent-draft) has both.

## The grants file

The grants live in `.github/ci-kit-agents.json`, described by [`schema/ci-kit.agent-grants.v1.json`](../../schema/ci-kit.agent-grants.v1.json). This repository grants a documentation App and lets one account triage. The ids are examples:

<!-- doctest: repo -->
```json
{
  ".github/ci-kit-agents.json": {
    "version": 1,
    "agents": [
      {
        "id": "docs-bot",
        "identity": { "type": "app", "appId": 987654, "appSlug": "docs-bot", "botUserId": 123456789 },
        "capabilities": ["read", "artifact.write", "draft.local", "branch.push-draft", "pr.open-draft", "pr.update-draft", "comment"],
        "kinds": ["documentation"],
        "local": { "allow": ["docs/**", "**/*.md"], "deny": ["docs/evidence/**"] },
        "remote": { "allow": ["docs/**"], "deny": ["docs/evidence/**"] },
        "branches": { "prefix": "agent/docs-bot/" }
      },
      {
        "id": "triage",
        "identity": { "type": "user", "userId": 1234567 },
        "capabilities": ["read", "comment"],
        "kinds": ["issue", "review"]
      }
    ],
    "alwaysDenied": ["infra/prod/**"]
  },
  ".github/CODEOWNERS": "* @octo-org/maintainers\n",
  "SECURITY.md": "# Security\n\nReport a vulnerability privately to the maintainers.\n"
}
```

ci-kit has no offline command that loads a grants file. The commands that read GitHub load it and report one that isn't valid; this guide's CI writes the file above but doesn't load it.

**Where it's read.** Always from a source the agent can't choose: the default branch's tip for `agent authorize`, `agent plan` and `policy check`. `agent check` reads the pull request's base commit when it targets the default branch, and the default branch's tip otherwise. A file that holds only a `source` redirects once, to the same path at a full commit SHA of a policy repository. A pull request's own copy is never read, so a pull request can't grant itself anything.

**What it says.**

- `identity` is a numeric id, never a login: an account's `userId`, or an App's `appId` with its `appSlug` and its bot account's `botUserId`. ci-kit confirms an App's mapping through GitHub before using the entry. A mismatch or a failed read leaves it unknown.
- `capabilities` come from a closed list: `read`, `artifact.write`, `draft.local`, `branch.push-draft`, `pr.open-draft`, `pr.update-draft` and `comment`.
- `kinds` are the contribution kinds the agent may declare, from [R14's 13 kinds](../design/R14-ai-contribution-planning.md#contribution-kinds). Each kind has a path envelope and a verification floor.
- `local` and `remote` are separate scopes. A `local` grant never implies a remote one.
- `policyPaths` names exact policy paths (a workflow, say), for `draft.local` only. A directory entry never reaches one.
- `branches.prefix` limits where `branch.push-draft` may push. It ends with `/`.
- `alwaysDenied` adds paths no agent may change. It can't remove one.

An identity with no entry gets nothing. There are no wildcards, no inheritance and no expiry. With no grants file, nobody is granted anything. A grants file that doesn't parse, fails the schema or can't be read isn't "no grants": every action is denied.

**Scopes** use a restricted language, so that containment is decided by comparing strings:

| Entry | Means |
| --- | --- |
| `a/b/c.ext` | Exactly that path |
| `a/b/**` | Every path under `a/b` |
| `a/b/**/*.ext` | Every path under `a/b` ending in `.ext` |
| `**/*.ext` | Every path ending in `.ext` |

Any other entry is rejected, never interpreted: `docs/*.md` makes the file invalid as "an ambiguous path entry". So does a hard-denied capability: `pr.approve` in `capabilities` is refused with "pr.approve is hard-denied: no grants file can enable it".

**What no grant reaches.** Some capabilities are hard-denied in code: `pr.merge`, `pr.approve`, `pr.mark-ready`, `release.publish`, `tag.create`, `deploy.production`, `protection.modify`, `permissions.grant`, `permissions.expand`, `checks.suppress` and `security.exception`. Some paths are always denied: the grants file, CODEOWNERS, `.github/ci-kit-policy.json` and the security policy (`SECURITY.md`, `.github/SECURITY.md`, `docs/SECURITY.md`). An agent may still write a patch for one of them as an `artifact.write`, outside the working tree, for a person to apply. A change that adds a `# ci-kit-ignore:` line or changes the config's `lint` key is denied whatever its path. Policy paths (workflows, local actions, the config, the agent instruction files) need an exact `policyPaths` entry for `draft.local`, and are denied for every remote action in 1.8.0. The [path classes](../design/R15-agent-capability-engine.md#path-classes) list them all.

A removed entry still marks its identity as an agent: `agent check` treats every identity named in any version of the grants file's history as one. Revoking a grant removes what an agent may do, not the scrutiny of what it did.

## Deciding one action: `agent authorize`

`ci-kit agent authorize --action <capability>` decides whether the token's identity may take one action. For example, `ci-kit agent authorize --repository octo-org/app --action draft.local --kind documentation --base <sha> --head HEAD` decides a local draft over the objects changed between two commits of the clone. `--base` must be in the history of the default branch's tip the grants were read at.

- **Identity** is the token's, read through `GET /user`. An App installation token is denied (`context-unknown`, fact `actor`).
- **Facts** come from GitHub and the local clone: the branch's protection, a pull request's draft state and author, the base's workflows and config, and the changed objects with their content. A fact that can't be read is unknown, and an unknown fact denies.
- **The decision** runs [the evaluator's twelve checks](../design/R15-agent-capability-engine.md#the-evaluator) in order, and the first deny wins. The text form prints `allow:` with the entry that allows it, or `deny:` with the reason, the step and the fact, capability or paths it names. `--json` prints a `ci-kit.agent/v1` document holding the `ci-kit.authorization/v1` record. A record is a log, not a credential.
- **A remote action** (`branch.push-draft`, `pr.open-draft`, `pr.update-draft`) also needs revalidation, which isn't active. An `allow` for one reports what the grant allows. Nothing acts on it.

## Auditing a pull request: `agent check`

`ci-kit agent check --pull-request <n>` audits whether an agent-authored pull request stayed inside its grant, and prints a `ci-kit.agent-check/v1` document with `--json`. It is optional and read-only. It reads GitHub's API and the git objects of a local clone, runs no code from the pull request and writes nothing. It isn't a required check, isn't in the templates and isn't connected to the protected verifier. Run it from a trusted checkout, never on `pull_request_target`. Its token needs `contents: read`, `pull-requests: read` and `issues: read`.

It classifies every authenticated identity on the pull request: the author, commit authors, the head branch's pushers and timeline actors. It then audits each agent push, the opening, the cumulative change against the current base, and the ready transitions. An agent marking a pull request ready, approving one or merging one is a deny.

The pull request declares its kind twice, and both must agree on a kind the grant lists: exactly one `ci-kit-kind: documentation` line in the body, and exactly one `ci-kit/kind:documentation` label. Neither matches a grant.

Every decision uses the current grants. `withinCurrentGrant` says whether a change falls within today's grant, never whether it was authorized when it happened.

**What it reports today.** An `allow`, or not-applicable for a person's pull request, needs the branch's history shown complete, which needs A1. A1 isn't established, so in production the audit ends `unknown` or `deny` and exits 1, whoever authored the pull request. Its per-event decisions still show what falls within the grant.

## Planning a contribution: `agent plan`

`ci-kit agent plan --kind <kind> --scope <entry>...` prints the contribution contract for a task, `ci-kit.contribution/v1`, inside a `ci-kit.agent-plan/v1` document. For example: `ci-kit agent plan --repository octo-org/app --kind documentation --scope 'docs/**' --branch agent/docs-bot/typos`.

Every derived field comes from the default branch's tip, read through the API, and from the clone at that commit: the base, the grants, config and CODEOWNERS digests, the token's identity, R15's decisions for the actions the task needs (`draft.local`, and with `--branch` also `branch.push-draft` and `pr.open-draft`; `comment` on `--issue` for `issue` and `review`, which change no path), the components the scope can reach, the verification requirement and the code owners to ask. A scope entry outside the grant, or any deny, rejects the contract (exit 1).

Some kinds' path envelopes come from the repository: `tests` from the test directories discovery finds, `infrastructure` from the `docker` and `terraform` adapters' component directories, `database-migration` from the config's `migrationDirectories` and `adr` from its `adrDirectory`. When the base has none, the kind has no paths, so set those keys before an agent plans either kind.

The verification requirement plans exact paths with the planner itself. A directory or suffix entry gets an over-approximation, and `full` wherever ci-kit can't decide. The kind's floor raises it, and nothing removes a job.

A contract carries no check's result: `verification.evidence` is empty, `verification.recomputation` is `not-active`, and independent review is required. A contract is a local file or a pull request attachment, never committed.

### Checking a contract: `--check`

`ci-kit agent plan --check <contract.json>` treats a contract as a claim and recomputes every field. It reports independent results:

- **consistency**: every field equals the recomputed one;
- **freshness**: the contract's base is still the default branch's tip and the policy digests still match. `stale` or `unknown` exits 1;
- **the change** at `--head`: every changed path is inside the task's scope, the evaluator allows its objects, and the work it needs is no more than the contract plans;
- **evidence** (`--evidence`): for each run evidence document, level 2 (consistency) is checked; level 3 (an observed run) is `unknown`; level 4 (provenance) is always `unknown`. These are reported, never required;
- **recomputation** (level 5): no verifier App is pinned in this version, so it is `not-active` with no verifier check run on the head, and `unknown` with one. It is never `pass`. `unknown` fails the check.

With `--pull-request`, the contract is also bound to the pull request's opener, head branch and kind, and to every push to the head branch (`pushes`). A complete push history needs A1, so `pushes` is `unknown` and `--check --pull-request` exits 1 for now.

The task comes from the contract, so `--check` refuses the options that would set it:

<!-- doctest: run exit=2 -->
```bash
ci-kit agent plan --check contract.json --repository octo-org/app --kind documentation 2>&1 | sed -n 1p
```

<!-- doctest: output -->
```text
ci-kit agent: --check takes the task from the contract, not --kind
```

A pull request's head is checked as a commit you name, so `--pull-request` needs `--head`:

<!-- doctest: run exit=2 -->
```bash
ci-kit agent plan --check contract.json --repository octo-org/app --pull-request 7 2>&1 | sed -n 1p
```

<!-- doctest: output -->
```text
ci-kit agent: --pull-request needs --head, the head the contract is checked at
```

## Governance checks in `policy check`

`ci-kit policy check` reports four more checks after its own ([docs/CLI.md](../CLI.md#policy-check)):

| Check | Requires |
| --- | --- |
| `agent-grants-owned` | CODEOWNERS gives an owner GitHub can assign to the grants file and the security policy, and not only an agent |
| `agent-no-bypass` | No agent can bypass the branch's rulesets or its review requirement |
| `agent-role` | No agent account has `admin` or `maintain` on the repository |
| `agent-no-self-review` | When the branch requires an approval, no agent's approval would count |

They are `recommended`, so they never change `ok` or the exit code. Only the CLI runs them; the `policy` action's report is unchanged. A repository with no grants file, or one that grants no agent, gets `pass` with "no agent grants". An invalid grants file fails each. A check that can't read what it needs is `unknown`, never `pass`. For an App, `agent-role` is `unknown`, and so is `agent-no-self-review` when the branch requires an approval: a user's token can't read an installation's permissions. With `--branch` naming a branch other than the default, every check but `agent-role` is `unknown`, since the grants are the default branch's. Making any of them `required` is the owner's decision.

## Importing findings: `agent findings import`

`ci-kit agent findings import` reads one tool's JSON output and prints it as findings. It reads its input files and nothing else: no network, no environment, no repository. A finding can raise review or full verification, never lower either.

This repository holds a `policy check --json` report for the repository above, cut down to the config check and the four agent checks, and a file that isn't agent-pr-reviewer-lite's output:

<!-- doctest: repo -->
```json
{
  "policy.json": {
    "version": "ci-kit.policy/v1",
    "ok": true,
    "repository": "octo-org/app",
    "branch": "main",
    "commit": "1111111111111111111111111111111111111111",
    "policy": { "source": "default", "path": ".github/ci-kit-policy.json" },
    "checks": [
      { "id": "config", "level": "required", "status": "pass", "detail": ".github/ci-kit.json loads" },
      { "id": "agent-grants-owned", "level": "recommended", "status": "pass", "detail": ".github/CODEOWNERS owns .github/ci-kit-agents.json, SECURITY.md, .github/SECURITY.md, docs/SECURITY.md" },
      { "id": "agent-no-bypass", "level": "recommended", "status": "pass", "detail": "no agent can bypass the branch's rulesets or review requirement" },
      { "id": "agent-role", "level": "recommended", "status": "unknown", "detail": "App 987654: an App's installation permissions aren't read" },
      { "id": "agent-no-self-review", "level": "recommended", "status": "unknown", "detail": "App 987654: an App's installation permissions aren't read" }
    ],
    "failed": 0,
    "unknown": 0
  },
  "review.json": { "tool": "something else" }
}
```

The report is `ok`: its required checks pass, and the agent checks are only recommended. Imported, the two unknown agent checks each raise review. Passing checks aren't findings:

<!-- doctest: run -->
```bash
ci-kit agent findings import --tool policy --file policy.json
```

<!-- doctest: output -->
```text
policy: 2 finding(s), format ci-kit.policy/v1
  unknown agent-role: recommended check is unknown: App 987654: an App's installation permissions aren't read
  unknown agent-no-self-review: recommended check is unknown: App 987654: an App's installation permissions aren't read
raises: review yes, verification none
```

Each importer reads one pinned version of its tool's output. Output in another shape isn't dropped: it becomes one `unknown` finding that raises review.

<!-- doctest: run -->
```bash
ci-kit agent findings import --tool pr-reviewer --file review.json
```

<!-- doctest: output -->
```text
pr-reviewer: 1 finding(s), format unknown
  unknown unknown-output: agent-pr-reviewer-lite/1.0.0: the output isn't agent-pr-reviewer-lite/1.0.0
raises: review yes, verification none
```

With `--contract <contract.json>`, which needs `--json`, the document's `contract` is the contract with the findings appended; save it with `jq .contract`. Findings sit outside the contract's digest, and `agent plan --check` reports what they raise without changing its verdict. Imported text is untrusted: it is kept to one line, redacted, cut to 500 characters and never parsed. The code owners to ask always come from the base's CODEOWNERS, never from a finding.

## MCP server

`ci-kit mcp` (1.9.0, R17, [#30](https://github.com/alipajand/ci-kit/issues/30)) serves two of the commands above, `agent plan` and `agent plan --check` (the tools `agent_plan` and `agent_plan_check`; `agent authorize`, `agent check` and `agent findings import` aren't tools), and `discover`, `explain`, `policy check`, `diagnose` and `verify-evidence`, as Model Context Protocol tools over stdio, so an agent from any provider can ask ci-kit the same questions without a shell. A client starts it as a subprocess in the repository it should read; the [CLI reference](../CLI.md#mcp-server) has a client configuration, the tool table and every rule.

One message per line, JSON-RPC 2.0. A session starts with `initialize`, whose answer names the server's version (left out below). A call to the reserved mutation tool is refused, since this version serves none and no flag enables one, and a path that leaves the repository is a tool error:

<!-- doctest: run -->
```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"guide","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"agent_draft","arguments":{}}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"explain_path","arguments":{"path":"../outside"}}}' \
  | ci-kit mcp | tail -n +2
```

<!-- doctest: output -->
```text
{"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"mutation is disabled: agent_draft changes the repository, and this version of the server serves no mutation tool","data":{"reason":"mutation-disabled"}}}
{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\"exitCode\":2,\"document\":null,\"error\":\"path: the path must not have an empty, `.` or `..` segment\"}"}],"structuredContent":{"exitCode":2,"document":null,"error":"path: the path must not have an empty, `.` or `..` segment"},"isError":true}}
```

The server reads `GITHUB_TOKEN`, `GITHUB_REPOSITORY` and `GITHUB_API_URL` from its own environment (the client's `env` for the server), for `policy_check`, `agent_plan` and `agent_plan_check`; no tool argument takes a token. Give it a read-only token: no tool writes, and the token is never printed.

## What it doesn't cover

An agent that acts through a person's ordinary credentials looks like that person, to GitHub and to ci-kit. A self-declared trailer or label never matches a grant; it only adds scrutiny. ci-kit doesn't judge whether a change is correct: like CI result, it says what ran and what must be reviewed ([docs/TRUST_MODEL.md](../TRUST_MODEL.md)).
