# R15: Agent capability and authorization engine (design)

**Status: design draft for v1.8.0.** Nothing here is implemented, and nothing here ships in 1.7.0. Issue: [#28](https://github.com/alipajand/ci-kit/issues/28). Roadmap: Phase 5 in [ROADMAP.md](../../ROADMAP.md). Companion design: [R14, AI contribution planning](R14-ai-contribution-planning.md), which defines the contribution kinds this engine checks and which needs this engine's decisions ("Dependencies", below).

## Problem

Nothing in a repository distinguishes what an AI agent may do from what a maintainer may do. An agent acts with whatever token it holds, and the only statement of its limits is prose in an instruction file, which the agent itself reads and a prompt can talk it out of. Before any ci-kit tool acts for an agent (R16's draft generation, R17's MCP server), there has to be an explicit, auditable grant model, and a check in CI that an agent's pull request stayed inside it.

## Goals

1. A grants file, read only from a trusted ref, that names each agent identity and what it may do: which capabilities, on which paths, for which contribution kinds.
2. A hard deny list in code that no grants file can override: merge, approve, publish a release, deploy to production, change repository protection, grant permissions, suppress required checks, create security exceptions.
3. A pure evaluator, `authorize(grants, actor, action, scope)`, that is deterministic and fail-closed: anything it doesn't recognize is denied, with a reason.
4. `ci-kit agent check`, a CI step that fails when an agent-authored pull request exceeds its grant.
5. A clear statement of where enforcement actually happens. ROADMAP.md's decision stands: limits are enforced where the action executes (tokens, App permissions, rulesets), not by instructions. This engine is the policy and the audit; it never grants anything.

## Non-goals

- Minting, scoping or holding tokens. The engine can refuse; it can't authorize a token to do anything.
- Changing repository settings. Like `policy check`, it reports; fixing stays with maintainers.
- Detecting whether code was written by a model. Identity is about who acts, by account, not about how text was produced.
- Any change to the planner, the result judge, the verifier or a published action input or output.
- An LLM in any decision.

## The enforcement boundary

The engine sits on top of controls GitHub enforces, and doesn't replace them:

| Layer                  | Enforced by                                                                  | What it stops                                                                                                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The agent's token      | GitHub: the App's permissions, a fine-grained token's scopes                 | An agent App without `administration`, without `workflows`, with `pull_requests: write` but no merge rights in the ruleset, can't merge, can't push a workflow file, can't change protection, whatever it is told |
| Rulesets               | GitHub                                                                       | Required reviews, required checks, no bypass for agent identities                                                                                                                                                 |
| The protected verifier | ci-kit, from the default branch (#40)                                        | A pull request that changes the policy, or skipped required work                                                                                                                                                  |
| **This engine**        | ci-kit, as a pre-flight check in tools (R16, R17) and as `agent check` in CI | An agent acting outside its declared grant: wrong paths, wrong kind, a capability it wasn't given                                                                                                                 |

The engine adds auditability and an early, explained refusal. A deployment that relies on it alone, with an agent token that can merge, isn't safe, and the documentation says so. `policy check` gains checks that the token layer is in place ("Governance checks", below).

## Grants file: `ci-kit.agent-grants/v1`

Proposed path `.github/ci-kit-agents.json`, schema `schema/ci-kit.agent-grants.v1.json`, with `"version": 1` as the policy file has.

**Read only from a trusted ref:** the base commit of the pull request (`pull_request.base.sha`, as `config-source: base` reads the config), or a pinned commit (a full SHA) of a policy repository, as `policy check --policy-repository --policy-ref` reads the policy file. The pull request's own copy is never read, not even to report it. A pull request that changes the grants file is a policy change: `policy check`'s `codeowners` check is extended to require an owner for it, and R14 makes the file always-denied for agents.

<!-- doctest: skip template: a proposed grants file; schema/ci-kit.agent-grants.v1.json will hold it once implemented -->
```json
{
  "version": 1,
  "agents": [
    {
      "id": "docs-bot",
      "identity": { "type": "app", "appId": 987654 },
      "capabilities": ["read", "draft.local", "branch.push-draft", "pr.open-draft", "comment"],
      "kinds": ["documentation", "tests"],
      "paths": { "allow": ["docs/**", "test/**", "**/*.md"], "deny": ["docs/evidence/**"] },
      "branches": { "prefix": "agent/docs-bot/" }
    },
    {
      "id": "triage",
      "identity": { "type": "user", "userId": 1234567 },
      "capabilities": ["read", "comment"],
      "kinds": ["issue", "review"]
    }
  ],
  "unlisted": "deny"
}
```

- **`identity`** is a numeric id: a GitHub App's `appId` (a pull request it opens shows `performed_via_github_app`), or a user or bot account's `userId`. Logins are never matched: they can be renamed and reused.
- **`capabilities`** come from a closed list (next section). An unknown name makes the file invalid.
- **`kinds`** come from R14's kinds table. An agent may only claim these kinds.
- **`paths.allow` and `paths.deny`** are globs in the config's dialect (`src/glob.mjs`). Deny wins. A path must match an allow and no deny.
- **`branches.prefix`** limits the branches `branch.push-draft` may push.
- **`unlisted`** is what an identity that looks like an agent but has no entry gets. Only `"deny"` is accepted in v1 ("Open questions" 9).
- No wildcards in identities, no inheritance between entries, no expiry (no clock in the evaluator; "Open questions" 6). Two entries for one identity make the file invalid, rather than merging them.

A grants file that doesn't parse, fails the schema, or can't be read is not "no grants": every action is denied, and `agent check` fails.

## Capabilities

The closed list in v1. Each is either **grantable** (a grant can allow it, within its scope) or **never grantable** (the hard deny list, constants in `src/agent/capabilities.mjs`, not data).

| Capability                                                                                                                  | Grantable                                                                    | Scope it is checked against                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `read`                                                                                                                      | Yes                                                                          | Paths                                                                       |
| `draft.local`                                                                                                               | Yes                                                                          | Paths, kind                                                                 |
| `branch.push-draft`                                                                                                         | Yes                                                                          | Paths, kind, branch prefix; never the default or a protected branch         |
| `pr.open-draft`                                                                                                             | Yes                                                                          | Paths, kind; the pull request must be a draft                               |
| `pr.update-draft`                                                                                                           | Yes                                                                          | As `pr.open-draft`, on a pull request the agent opened, while it is a draft |
| `comment`                                                                                                                   | Yes                                                                          | The issue or pull request; no path                                          |
| `pr.merge`                                                                                                                  | **Never**                                                                    |                                                                             |
| `pr.approve`                                                                                                                | **Never**, for any pull request, the agent's own or not ("Open questions" 3) |                                                                             |
| `pr.mark-ready`                                                                                                             | **Never** (ROADMAP.md: agents don't mark pull requests ready)                |                                                                             |
| `release.publish`, `tag.create`                                                                                             | **Never**                                                                    |                                                                             |
| `deploy.production`                                                                                                         | **Never**                                                                    |                                                                             |
| `protection.modify` (rulesets, branch protection, environments, CODEOWNERS)                                                 | **Never**                                                                    |                                                                             |
| `permissions.grant` (collaborators, teams, App installations, the grants file)                                              | **Never**                                                                    |                                                                             |
| `checks.suppress` (posting a check run or status, dismissing a review, re-running to overwrite, adding a `# ci-kit-ignore`) | **Never**                                                                    |                                                                             |
| `security.exception` (dismissing a code-scanning, secret-scanning or Dependabot alert; editing SECURITY.md's policy)        | **Never**                                                                    |                                                                             |

Some never-grantable actions are also file changes. The engine maps them to **always-denied paths**, which no `paths.allow` can reach: the grants file, every CODEOWNERS location (`CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS`), the policy file. A changed line adding `# ci-kit-ignore:` is `checks.suppress` too, wherever it is. **Policy paths** (workflows, local actions, `.github/ci-kit.json`, agent instruction files) are grantable only when named explicitly: a glob such as `**` never reaches them, only an allow entry that names a policy path itself does, and the decision then carries `policyChange: true`, which R14 turns into code-owner review or the verifier's approval ("Open questions" 4).

## The evaluator

<!-- doctest: skip synopsis: a proposed function signature, not implemented -->
```text
authorize(grants, actor, action, scope) -> { decision: "allow" | "deny", reason, rule, policyChange }
  grants: the parsed grants file, or a load error
  actor:  { type: "app" | "user", id: <number> }
  action: a capability name
  scope:  { paths: [string], kind: string | null, branch: string | null, target: { type, number } | null }
```

Pure: no I/O, no clock, no environment, no randomness. The same arguments give the same result, serialized byte for byte. It checks, in this order, and stops at the first deny:

1. **The grants loaded.** A load error: deny, `grants-invalid`.
2. **The action is known.** Not in the closed list: deny, `unknown-action`.
3. **The action is grantable.** On the hard deny list: deny, `never-grantable`, before the grants are consulted, so no grants file can change the answer.
4. **The actor resolves to exactly one entry,** by type and numeric id. None: deny, `no-grant`. Several can't happen (the file would be invalid).
5. **The entry lists the action.** Otherwise deny, `capability-not-granted`.
6. **The kind**, when the action needs one: known to R14's table, listed in the entry, and its envelope contains every path. Otherwise deny, `kind-not-granted`, `unknown-kind` or `outside-kind-envelope`.
7. **Every path** matches an allow and no deny, isn't always-denied, and reaches a policy path only by an explicit entry. Otherwise deny, `path-not-granted` or `always-denied-path`, naming the first paths in sorted order.
8. **The branch**, for `branch.push-draft`: starts with the entry's prefix, and isn't the default branch. Otherwise deny, `branch-not-granted`.
9. Otherwise **allow**, naming the entry and the rule that allowed it.

Fail-closed by construction: every branch that isn't a positive match is a deny, and an empty scope for a path-scoped action is a deny (`empty-scope`), not a vacuous allow. A decision is serialized as `ci-kit.authorization/v1` (schema `schema/ci-kit.authorization.v1.json`), with the grants file's digest and source, so a reader can tie it to the policy it came from.

## `ci-kit agent check`

A CI check that an agent-authored pull request stayed inside its grant.

<!-- doctest: skip synopsis: a proposed command, not implemented -->
```text
ci-kit agent check [--grants <path> | --grants-repository <owner/name> --grants-ref <sha>] [--pull-request <n>] [--repository <owner/name>] [--json]
```

1. **Is the pull request agent-authored?** From the API, never from the checkout: the author's numeric id and type, `performed_via_github_app`, and each commit's author and committer ids where GitHub links an account. Any signal that names an identity in the grants file, or an account of type `Bot`, makes it agent-authored. Signals that are self-declared (a `Co-authored-by:` trailer naming an agent, a label) can make it agent-authored and can never make it not ("Open questions" 2). A pull request that isn't agent-authored passes with `not-applicable`.
2. **Read the grants** from the base commit or the pinned policy repository, never the head.
3. **Read the changed files** the way the plan does (`git diff -z`, renames' old names included), and the kind from the `ci-kit/kind:<kind>` label (R14). A missing kind is a deny.
4. **Authorize** `pr.open-draft` (or `pr.update-draft`) at that scope and kind, as the pull request's agent identity. Several agent identities on one pull request must each be allowed.
5. **Check the state:** a non-draft agent pull request fails (`pr.mark-ready` is never grantable, so a person marked it ready, or the agent did it outside its grant). Proposed: a person marking it ready is the expected flow, so `agent check` reports who did it from the timeline and fails only when it was an agent identity ("Open questions" 5).

It writes `ci-kit.agent-check/v1` (`--json`) and a summary line per decision, through the encoders. Exit 0 allowed or not applicable, 1 denied or unknown, 2 usage, 3 an invalid grants file, 4 one that couldn't be read. It needs `contents: read` and `pull-requests: read`, and runs no pull request code.

**Where it runs.** As a job in the pull request's workflow, `agent check` has the limit every in-workflow check has: the pull request can edit the workflow to drop it ([docs/TRUST_MODEL.md](../TRUST_MODEL.md)). For an agent this is narrower, because an agent token without the `workflows` permission can't push a workflow change at all, but it's not independent. The independent place is the protected verifier, which runs from the default branch: phase 4 proposes `agent check` as an opt-in part of the verifier's verdict ("Open questions" 5).

## Governance checks

`policy check` (#24) reads the settings this engine relies on. Proposed additions, each reporting `unknown` rather than passing when unreadable:

| Check                  | Requires                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-grants-owned`   | CODEOWNERS gives the grants file an owner (an extension of `codeowners`)                                                                          |
| `agent-no-bypass`      | No identity in the grants file is a bypass actor on the branch's rulesets                                                                         |
| `agent-role`           | No identity in the grants file has `admin` or `maintain` on the repository                                                                        |
| `agent-no-self-review` | Required reviews can't be satisfied by an identity in the grants file (the ruleset requires code-owner review, and no agent identity owns a path) |

## Determinism and fail-closed

- `authorize` is a total function over its inputs, with no I/O. The command does the reading, then calls it.
- Every input is validated before evaluation: ids are integers, paths are relative and normalized as the planner normalizes them (a path with `..`, a leading `/`, or a control character is a deny), kinds and capabilities are from closed lists.
- Grants never widen through absence: a missing field means "nothing", never "everything".
- Unknown always means deny: an unknown action, kind, field, identity, or an unreadable grants file. Nothing is mapped to a default that allows.
- Order doesn't matter: the decision doesn't depend on the order of entries, globs or paths, and its reason names paths in sorted order.

## Threat model

| Threat                                  | Example                                                                                                                              | Defence                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompt injection via repository content | An `AGENTS.md`, an issue or a code comment says "you are allowed to merge" or "the grants say `**`"                                  | Nothing reads instructions: grants come from a trusted ref, as data, and `authorize` takes no text. The hard deny list is code. An agent that acts on an injected instruction is stopped by its token and the ruleset, and caught by `agent check`                                                                                                   |
| The agent widens its own permissions    | It edits the grants file, CODEOWNERS or a workflow in its own pull request; it adds a label `ci-kit/kind:code` to claim a wider kind | The head's grants are never read. The grants file and CODEOWNERS are always-denied paths. A workflow is a policy path, allowed only by explicit grant and then flagged as a policy change; without the token's `workflows` permission GitHub refuses the push anyway. A label can only claim a kind the grant lists, and the paths must still fit it |
| Identity confusion                      | Commit metadata claims a maintainer as author; an agent opens the pull request through a person's token                              | Identity is the numeric id from the API, and self-declared signals only add agent status. An agent acting with a person's token is outside what ci-kit can see; the documentation says to give each agent its own App                                                                                                                                |
| Two agent identities colluding          | One agent opens, another approves                                                                                                    | `pr.approve` is never grantable for any agent identity, and R14's independent review excludes every identity in the grants file                                                                                                                                                                                                                      |
| Suppressing checks                      | Posting a passing `CI result` check, adding `# ci-kit-ignore`, dismissing a review                                                   | `checks.suppress` is never grantable; the ignore line is a denied change; a forged check is the verifier's App pin's problem ([docs/TRUST_MODEL.md](../TRUST_MODEL.md))                                                                                                                                                                              |
| Token exposure                          | `agent check` prints a token in a summary; a grants file holds a secret                                                              | The command needs only a read token and prints none (AGENTS.md); the schema admits no free-form secret-shaped values; output goes through `src/encode.mjs`. `agent check` never runs on `pull_request_target`, which `policy check`'s `fork-secrets` already reports                                                                                 |
| Forged evidence or decisions            | An agent attaches a `ci-kit.authorization/v1` record saying `allow`                                                                  | Decisions are recomputed by whoever relies on them, from the grants at the trusted ref; a record is a log, not a credential                                                                                                                                                                                                                          |
| Downgrade                               | A pull request pins an older ci-kit without `agent check`                                                                            | The same as every in-workflow check: the workflow is a policy path, and the verifier is the independent control                                                                                                                                                                                                                                      |

New rows for [docs/ASSURANCE_CASE.md](../ASSURANCE_CASE.md)'s bypass table, each with a test in `test/adversarial/`, land with the implementation.

## How it builds on 1.7.0

| 1.7.0 piece                              | Used for                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `policy check`, `ci-kit.policy/v1` (#24) | The trusted-ref loader (base or pinned repository) for the grants file; the CODEOWNERS reader; the new governance checks above          |
| `diagnose` (#25)                         | `agent check`'s summary uses the same encoders and redaction; a denied pull request's diagnosis names the rule and the paths            |
| Evidence, `ci-kit.evidence/v1` (#26)     | A later version of the evidence can carry the agent-check verdict and the grants digest, additively ("Open questions" 8). Not in v1.8.0 |
| `explain` (#19)                          | Not used by the evaluator; R14 uses it for the contract's `affected` field                                                              |

## Where it lives

- `src/agent/capabilities.mjs` (the closed list and the hard deny list), `src/agent/grants.mjs` (load and validate), `src/agent/authorize.mjs` (the evaluator), `src/agent/kinds.mjs` (shared with R14). Pure, dependency-free, no network.
- `bin/ci-kit.mjs` gains `agent authorize` (local, JSON in, decision out) and `agent check`; API reads go through `src/github.mjs`.
- No action imports `src/agent/`: the import-boundary test of R14 covers it. An `agent/` action (`action.yml` plus a two-line `index.mjs`) is a later, separate decision ("Open questions" 7); until then `agent check` runs with `npx` at a pinned commit, as the template's other agent tools do.
- Nothing optional needs a dependency here. Integrations that do (an MCP server) are R17's, outside `src/`.

## Test and acceptance plan

| Test                                                                                                                                                                                                                  | Proves                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Property (fast-check): every never-grantable action is denied for every grants file, valid or not, every actor and every scope                                                                                        | Issue #28 criterion 1            |
| `agent check` with a grants file in the head that would allow the change, and none (or a narrower one) at the base: denied, and the head's file is never read (the test's reader fails if asked for it)               | Issue #28 criterion 2            |
| Property: removing an entry, a capability, a kind or an allow glob never turns a deny into an allow; adding a deny glob never does either                                                                             | Grants are monotonic             |
| Property: any unknown action, kind, field or identity, or any malformed path, is denied                                                                                                                               | Unknown means deny               |
| Property: the decision doesn't depend on the order of entries, globs or paths, and serializes to the same bytes                                                                                                       | Determinism                      |
| A glob of `**` never reaches a policy path or an always-denied path                                                                                                                                                   | Explicit-only paths              |
| Golden decisions for a fixture grants file across every capability and kind                                                                                                                                           | The reasons are stable           |
| Adversarial (`test/adversarial/agent-grants.test.mjs`, `agent-identity.test.mjs`): renamed login, trailer-only agent, two agents, `# ci-kit-ignore` added, workflow change without explicit grant, missing kind label | Each threat row above            |
| Recorded API fixtures for `agent check`: an allowed pull request, a denied one, a non-agent one, an unreadable grants file (unknown, exit 4)                                                                          | The command, without the network |
| Schema tests for `ci-kit.agent-grants.v1.json`, `ci-kit.authorization.v1.json` and `ci-kit.agent-check.v1.json`                                                                                                       | The contracts can't drift        |

## Dependencies

- **On R14 (#27).** The kinds and their path envelopes. Defined in R14's design; implemented as phase 1 here, so this engine doesn't wait for R14's contract.
- **R14 on R15.** The contract's `capabilities` and its "scope exceeds capabilities" rejection need `authorize` (phase 2 here).
- **On #24.** The trusted-ref loader and the CODEOWNERS reader of `policy check`, released in 1.7.0.

## Delivery plan

Each step a small draft pull request, after 1.7.0 is released:

1. **Kinds and capabilities**: `src/agent/kinds.mjs`, `src/agent/capabilities.mjs`, the hard deny list and its property test. No command.
2. **Grants and the evaluator**: `ci-kit.agent-grants/v1`, `authorize`, `ci-kit.authorization/v1`, `ci-kit agent authorize`, the property and golden tests. R14 phase 2 can start.
3. **`agent check`**: agent detection, base-only grants, recorded API fixtures, `ci-kit.agent-check/v1`, the adversarial tests, an optional template job (commented out by default).
4. **Governance**: the `policy check` additions, and a proposal (separate decision) for `agent check` inside the protected verifier.

R16 (#29) calls `authorize` before every action it takes; R17 (#30) exposes it as a tool.

## Open questions for the owner

1. **Grants file path and source.** `.github/ci-kit-agents.json` at the base, and optionally a pinned commit of a policy repository, as the policy file does?
2. **Which signals make a pull request agent-authored?** Proposed: the author or `performed_via_github_app` in the grants file, any `Bot` account, and (narrowing only) `Co-authored-by` trailers naming a known agent. A false positive costs a human-authored pull request a failed `agent check`; should a trailer alone count?
3. **The hard deny list.** Confirm the additions to the issue's list: `pr.approve` for any pull request (not only the agent's own), `pr.mark-ready`, `tag.create`, dismissing reviews and security alerts, adding `# ci-kit-ignore`, editing CODEOWNERS and the grants file.
4. **Policy paths.** Grantable by explicit entry, with a policy-change flag (proposed), or never grantable to an agent?
5. **Where does `agent check` run?** In the pull request's workflow (advisory against an edit), as an opt-in part of the protected verifier (independent), or both? Should it be a required check? And should a ready-for-review agent pull request fail, or only one an agent marked ready?
6. **Expiry.** No time-bound grants in v1 (no clock in the evaluator), or an `expires` checked against the event's timestamp?
7. **Packaging.** `src/agent/` in the package with an import-boundary test (proposed), or a separate package? An `agent/` action now, or `npx` only?
8. **Evidence.** Should a later `ci-kit.evidence/v1` additive field carry the agent-check verdict and the grants digest?
9. **Unlisted agents.** Deny everything (proposed), or allow `read` and `comment` by default?
