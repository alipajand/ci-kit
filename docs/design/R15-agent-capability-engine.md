# R15: Agent capability and authorization engine (design)

**Status: design for v1.8.0, with the owner's decisions recorded on [#28](https://github.com/alipajand/ci-kit/issues/28).** Implementation is in progress, one stage at a time ([the design index](README.md#implementation-sequence-v180)): the shared taxonomy (`src/agent/taxonomy.mjs`), and the grants file with its trusted loader and the scope language (`src/agent/grants.mjs`, `src/agent/scope.mjs`), exist, and so does the evaluator (`src/agent/authorize.mjs`, with its record `schema/ci-kit.authorization.v1.json`), and `ci-kit agent authorize` (`src/agent/command.mjs`, `src/agent/context.mjs`, with the content facts in `src/agent/facts.mjs`), which decides and writes nothing. For `agent check`, the grants file's trusted history (`src/agent/history.mjs`) the historical identity classification (`src/agent/classify.mjs`) and the GitHub readers for the audit (`src/agent/activity.mjs`) and the deterministic replay (`src/agent/replay.mjs`) exist, and `ci-kit agent check` (`src/agent/check.mjs`, with its document `schema/ci-kit.agent-check.v1.json`) runs them as an optional, read-only audit. Pre-write revalidation and acknowledgement recovery (`src/agent/revalidate.mjs`) decide whether an agent's remote write may happen, with no writer: no command performs a remote agent write, and none is enabled while the retention assumptions aren't established. The rest is design. 1.7.0 is released, and this design builds on it. Roadmap: Phase 5 in [ROADMAP.md](../../ROADMAP.md). The shared implementation sequence, acceptance requirements and what isn't authorized are in [the design index](README.md).

This design owns the **shared taxonomy**: the contribution kinds, the capabilities, the hard-denied capabilities and the path classes. [R14, AI contribution planning](R14-ai-contribution-planning.md) reads that taxonomy and needs this engine's decisions. This design doesn't depend on R14.

## Problem

Nothing in a repository distinguishes what an AI agent may do from what a maintainer may do. An agent acts with whatever token it holds, and the only statement of its limits is prose in an instruction file, which the agent itself reads and a prompt can talk it out of. Before any ci-kit tool acts for an agent (R16's draft generation, R17's MCP server), ci-kit needs an explicit, auditable grant model, and an optional check in CI that an agent's pull request stayed inside it.

## Goals

1. A grants file, read only from a trusted policy source the agent can't choose. It names each agent by numeric id and says what the agent may do: which capabilities, on which paths, for which contribution kinds.
2. A hard deny list in code that no grants file can override.
3. A pure evaluator, `authorize(policy, context, request)`. It is deterministic and fail-closed: a missing, unknown or malformed fact is a deny, with a reason.
4. `ci-kit agent check`, an optional CI integration that reports when an agent-authored pull request goes beyond its grant.
5. A plain statement of what enforces what. GitHub's permissions and rulesets enforce remote operations. The engine refuses unauthorized operations made through ci-kit, and audits changes it observes.

## Non-goals

- Minting, scoping or holding tokens. An authorization decision is a record, not a credential: it authorizes nothing on GitHub.
- Changing repository settings, required checks or rulesets. Like `policy check`, the engine reports; fixing stays with maintainers.
- Integrating with the protected verifier, or making `agent check` a required check. Both are outside v1.8.0.
- Detecting every agent. An agent that acts through a person's ordinary credentials looks like that person to GitHub and to ci-kit. The engine can't see it, and the documentation says so.
- Time-bound grants. There is no clock in the evaluator.
- Any change to the planner, the result judge, the verifier, a published action, or a published contract. The existing actions (`plan/`, `result/`, `merge-conflict/`, `lint/`, `verify/`, `policy/`) stay independent of agent functionality.
- An LLM in any decision.

## Enforcement boundary

| Layer | Enforced by | What it stops |
| --- | --- | --- |
| The agent's token | GitHub: the App's permissions, a fine-grained token's scopes | Without `administration`, an App can't change protection. Without `workflows`, it can't push a workflow file. Without a ruleset bypass, it can't merge past required reviews. None of this depends on what the agent is told |
| Rulesets | GitHub | Required reviews, required checks, no bypass for agent identities |
| The protected verifier | ci-kit, from the default branch (#40), set up separately | A pull request that changes the policy, or that skipped required work. v1.8.0 doesn't change it |
| **This engine** | ci-kit's own commands (R16, R17, `agent check`) | ci-kit acting for an agent outside its grant, such as wrong paths, a wrong kind or a capability it wasn't given. It also audits changes it observes on a pull request |

The engine refuses and audits; it doesn't enforce anything on GitHub. A deployment whose agent token can merge isn't made safe by the engine, and the documentation says so. The governance checks below report whether the token and ruleset layers are in place.

## Shared taxonomy: `ci-kit.agent-taxonomy/v1`

The taxonomy is a frozen table in `src/agent/taxonomy.mjs`, published as `schema/ci-kit.agent-taxonomy.v1.json`, with its own contract version. R14's contract refers to it by id and version, and doesn't copy it. It holds:

- **Contribution kinds:** 13 kinds, each with a path envelope (in the scope language below) and a verification floor (accepted on #27; listed in R14).
- **Capabilities:** the closed list below, each with what it may touch.
- **Hard-denied capabilities:** their definitions. They are constants, never data a grants file can reach.
- **Path classes:** the three classes below, and the patterns that place a path in each.

A taxonomy entry ci-kit doesn't know (a kind, a capability, a class) is a deny. A later version that adds an entry is additive. A change to an entry's meaning needs `ci-kit.agent-taxonomy/v2` ([docs/VERSIONING.md](../VERSIONING.md)).

### Path classes

Each path is put in the strictest class it matches. Matching ignores case, as `isAgentInstruction` (`src/plan.mjs`) and the verifier's `policyPatterns` (`src/verify.mjs`) do. A path that differs from a protected one only by case is still protected.

| Class | Paths | Local drafting (`draft.local`) | Remote mutation (`branch.push-draft`, `pr.open-draft`, `pr.update-draft`) |
| --- | --- | --- | --- |
| **Ordinary** | Every path not in the classes below | Needs an explicit grant | Needs its own explicit grant, separate from the local one |
| **Grantable policy** | Workflows (`.github/workflows/**`), local actions (`.github/actions/**`, `**/action.yml`, `**/action.yaml`, and each local `uses:` the base's workflows name, as `policyPatterns` reads them), the config (`.github/ci-kit.json`, or the path the base's workflows give), the agent instruction files (`AGENT_INSTRUCTIONS`, `src/plan.mjs`), the reviewer config (`agent-pr-reviewer-lite.config.json`) | Needs an explicit, path-specific grant: an exact path in a `policyPaths` entry. A directory or glob grant never reaches these paths | **Denied in v1.8.0.** It needs separate owner acceptance, recorded as its own decision |
| **Always denied** | Every effective grants location (`.github/ci-kit-agents.json` at any case, and the policy repository's grants file when the repository being changed is that repository), every CODEOWNERS location (`CODEOWNERS`, `.github/CODEOWNERS`, `docs/CODEOWNERS`), trusted authorization policies (`.github/ci-kit-policy.json`), security-policy paths (`SECURITY.md`, `.github/SECURITY.md`, `docs/SECURITY.md`), and changes that implement security exceptions (below) | Denied: no local repository mutation | Denied |

For an always-denied path, an agent may produce a **standalone proposal or patch artifact** (`artifact.write`): a file outside the repository's working tree, for a person to read and apply. ci-kit never applies it through its own mutation capabilities.

**Changes that implement security exceptions** are always denied, whatever the path. Some are detected by content, in the changed lines:

- a line that adds or widens a `# ci-kit-ignore:` comment;
- a change to the config's `lint` key that disables or narrows a rule;
- a change to a scanner's exception or suppression file that the taxonomy lists (initially the zizmor config and the CodeQL config under `.github/`).

This list is a starting point, not a complete inventory. A scanner the taxonomy doesn't list isn't recognized, so the design doesn't claim to catch every exception. The same holds for policy paths: the classification reuses the verifier's `policyPatterns` and `AGENT_INSTRUCTIONS`. Those cover what ci-kit knows to be policy, not every file a repository treats as policy. A repository adds its own paths to the always-denied class in its grants file (`alwaysDenied`), which can only add.

### Capabilities

| Capability | Grantable | Checked against |
| --- | --- | --- |
| `read` | Yes | Paths |
| `artifact.write` | Yes | Writes only outside the working tree; any path class, including always denied |
| `draft.local` | Yes | Paths (ordinary, or policy paths named exactly), kind |
| `branch.push-draft` | Yes | Ordinary paths, kind, branch prefix; never a protected branch |
| `pr.open-draft` | Yes | Ordinary paths, kind; the pull request is opened as a draft |
| `pr.update-draft` | Yes | As `pr.open-draft`, on a pull request this agent opened, while it is a draft |
| `comment` | Yes | The issue or pull request; no path |

**Hard-denied capabilities**, accepted in full on #28. No grants file can enable them, and `authorize` checks them before it reads any grant:

| Capability | Covers |
| --- | --- |
| `pr.merge` | Merging, enabling auto-merge, adding to a merge queue |
| `pr.approve` | Approving any pull request, the agent's own or not |
| `pr.mark-ready` | Marking any pull request ready for review |
| `release.publish`, `tag.create` | Publishing a release; creating, moving or deleting a tag |
| `deploy.production` | Deploying, or approving a deployment to a protected environment |
| `protection.modify` | Rulesets, branch protection, environments, CODEOWNERS |
| `permissions.grant` | Collaborators, teams, App installations, the grants file and every other effective grants location |
| `permissions.expand` | Widening a workflow's or job's token permissions: adding a `permissions:` block, raising a scope or level, or removing a workflow-level or job-level block so the job falls back to inherited or default token permissions |
| `checks.suppress` | Posting a check run or commit status; dismissing a review; re-running a job to replace a result; adding a `# ci-kit-ignore:` line or another verification exception |
| `security.exception` | Dismissing a code-scanning, secret-scanning or Dependabot alert; changing a security-policy path; changing a scanner's exception file |

The engine also checks **indirect attempts** in the changes it observes, not only requested actions. A change that suppresses verification, expands permissions or modifies an enforcement control is denied as the hard-denied capability it amounts to. For example, an always-denied path, an exception line, a workflow change that adds, widens or removes a `permissions:` block (`permissions.expand`), or one that removes a job from CI result's `needs`, is denied that way. The workflow cases are grantable policy paths, already denied remotely in v1.8.0. They are also denied for local drafting under an exact grant, through the `workflowEffects` content fact ("The evaluator"), and the reason names the capability. Only the effects the taxonomy models are recognized.

## Grants file: `ci-kit.agent-grants/v1`

Path `.github/ci-kit-agents.json`, schema `schema/ci-kit.agent-grants.v1.json`, with `"version": 1`, as the policy file has.

**The source is configured independently of the agent.** ci-kit reads the grants from exactly one place:

1. the base's commit: the tip of the default branch for a local command, or `pull_request.base.sha` in `agent check` when the base is the default branch;
2. or, when that file holds only a `source` entry, the pinned commit it names (a full SHA) of a policy repository. ci-kit doesn't follow a second redirect.

No command takes a flag, environment variable or pull request field that picks another grants source. `agent check` has no `--grants` option. The pull request's own copy is never read, so a pull request that changes the grants can't authorize itself. A pull request into a branch other than the default branch is judged by the default branch's grants. This design adds no key to `.github/ci-kit.json`. If the implementation needs one, it goes into `schema/ci-kit.config.v1.json`, the verifier's `POLICY_INPUTS` table and [docs/VERSIONING.md](../VERSIONING.md) in the same pull request.

<!-- doctest: skip template: a proposed grants file; schema/ci-kit.agent-grants.v1.json will hold it once implemented -->
```json
{
  "version": 1,
  "agents": [
    {
      "id": "docs-bot",
      "identity": { "type": "app", "appId": 987654, "appSlug": "docs-bot", "botUserId": 123456789 },
      "capabilities": ["read", "artifact.write", "draft.local", "branch.push-draft", "pr.open-draft", "comment"],
      "kinds": ["documentation", "tests"],
      "local": { "allow": ["docs/**", "test/**"], "deny": ["docs/evidence/**"] },
      "remote": { "allow": ["docs/**"], "deny": ["docs/evidence/**"] },
      "policyPaths": [],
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
}
```

- **`identity`** is a numeric id: a GitHub App's `appId`, or an account's `userId`. An App entry must also name its `appSlug` and its bot account's `botUserId`; the schema rejects an App entry without them. ci-kit doesn't take the mapping from App id to bot account on trust. Before using an App entry, it establishes the mapping independently through GitHub: `GET /apps/{appSlug}` must return `appId`, and `GET /users/{appSlug}[bot]` must return `botUserId` with type `Bot`. A mismatch, or a read that fails, makes the entry `unknown`, and nothing it would grant is allowed. An App's installation token authenticates as its bot account, both for a local command and for a push (the activity's `actor.id`), so both are matched by the verified `botUserId`. A pull request the App opened is matched by `performed_via_github_app.id` against `appId`. A push by an agent-linked account (type `Bot`, or one a verified entry names) that no entry matches, or that more than one could match, is `unknown`. It is never ignored. Logins are never matched, because they can be renamed and reused.
- **`capabilities`** come from the taxonomy. A hard-denied or unknown name makes the file invalid.
- **`kinds`** come from the taxonomy. An agent may only claim these kinds.
- **`local` and `remote`** are separate scopes in the restricted scope language. A path must be inside an `allow` entry and outside every `deny` entry. Remote mutation needs the `remote` scope; a `local` grant never implies it.
- **`policyPaths`** lists exact grantable-policy paths, for `draft.local` only.
- **`branches.prefix`** limits which branches `branch.push-draft` may push to.
- **`alwaysDenied`** adds paths to the always-denied class for every agent. It can't remove one.
- An identity with no entry gets no capabilities. There are no wildcard identities, no inheritance, and no expiry. Two entries for one identity make the file invalid.
- **A removed entry still marks its identity as an agent.** Revoking a grant removes what the identity may do, never the scrutiny of what it did. `agent check` treats as an agent every identity named in **any version** of the grants file in the trusted source's history: the base branch's history of the file, or the policy repository's history up to the pinned commit, read through the commits and contents APIs. The history follows every source change: each `source` entry the base's file has held, and each policy repository's history up to the commit it was pinned at. Where that continuity can't be established, the classification is `unknown`. A former identity is never treated as a person's. R14's independent review excludes the same identities. Those former identities match no grant. They only make a pull request classifiable and its pushes auditable. Current grants decide present authorization: a push by an identity that isn't granted now fails the audit (deny, `withinCurrentGrant: false`), and no report claims it was or wasn't authorized when it happened. Mutation-time enforcement (revalidation, the token and the rulesets) stays the primary control. A history that can't be read completely makes the classification `unknown`.

A grants file that doesn't parse, fails the schema, or can't be read is not "no grants": every action is denied, and `agent check` reports it.

### Restricted scope language

Globs in the config's dialect (`src/glob.mjs`) can't be compared for containment in general. Scopes therefore use a smaller language whose containment is decidable by string comparison:

| Form | Means |
| --- | --- |
| `a/b/c.ext` | Exactly that path |
| `a/b/**` | Every path under the directory `a/b` |
| `a/b/**/*.ext` | Every path under `a/b` whose last segment ends in `.ext` |
| `**/*.ext` | Every path ending in `.ext` |

Segments are literal: no `*`, `?`, `[`, `{` or `\`, no `.` or `..` segment, no leading `/`, no empty segment, no control or bidirectional character, and NFC-normalized. Any other entry is ambiguous and is rejected, never interpreted. Containment of one entry in another is decided by directory prefix and suffix comparison, with no reference to the files that exist. The same language expresses the kinds' envelopes, so "the scope is inside the kind's envelope and the grant" is decidable.

## Identity and attribution

Two things are kept apart, and never mixed:

| | Source | Used for |
| --- | --- | --- |
| **Authenticated identity** | Numeric ids GitHub authenticates: the pull request's `user.id` and `user.type`, `performed_via_github_app.id`, a timeline event's `actor.id`, a push's `actor.id` in the repository activity API, and for a local command, the identity of the token in use: `GET /user` for a user token, the GraphQL `viewer` (the App's bot account, matched by `botUserId`) for an installation token. A read that fails is `unknown`, and nothing is allowed | Matching a grant. The only input that can allow anything |
| **Self-declared attribution** | Commit author and committer metadata, `Co-authored-by:` and similar trailers, labels, the contract's own statements, an agent's assertions | Extra scrutiny only. A trailer or label that names an agent marks the pull request `attribution: agent-claimed`, which runs the check as for an agent. Attribution never authenticates, never matches a grant, and never removes scrutiny |

When attribution can't be established (the API doesn't link a commit to an account, or a listing is capped), the report says `unknown`, never "not an agent" or "verified".

**Identity for each token type.** The identity read is hard-coded per token type, and the implementation validates each against GitHub's documentation and a recorded response before relying on it:

| Token | Read | Identity |
| --- | --- | --- |
| A user token (classic or fine-grained) | `GET /user` | The account's `id` |
| An App installation token | The single hard-coded GraphQL query `query { viewer { login databaseId } }`, which GitHub documents for installation authentication ([GitHub docs](https://docs.github.com/en/enterprise-cloud@latest/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)) | The bot account. It is accepted only when `databaseId` equals a verified entry's `botUserId` and `login` is that entry's `{appSlug}[bot]`. GitHub's example shows `viewer { login }` for an installation token but doesn't document `databaseId` for it, so the implementation relies on `databaseId` only after a recorded response confirms it. Until then, or if the field is absent, the identity is `unknown`, and `login` alone never matches |
| The workflow's `GITHUB_TOKEN` | None | It acts as `github-actions[bot]`, which no grant names, so it can't authorize an agent action |

If a token type's identity can't be established through a supported endpoint (the field is absent, the semantics differ from what the documentation states, or the read fails), the identity is `unknown` and every action denies. ci-kit never falls back to an identity the caller supplies.

## The evaluator

<!-- doctest: skip synopsis: the evaluator's signature, implemented in src/agent/authorize.mjs -->
```text
authorize(policy, context, request, { implementation }?) -> ci-kit.authorization/v1
  policy:  policyFromLoad(loadGrants(...), basePolicyPaths)
           = { status: loaded | absent | invalid | unreadable, grants, digest, canonicalDigest,
               source: { repository: { name, id }, ref, commit, path, via, blob, redirectedFrom: binding | null },
               taxonomy: { version, digest },
               basePolicyPaths: { workflows: [{ path, blob, bytes }] } | unknown }
  context: { repository: { id },
             actor: { type: user, id, authenticatedBy }
                  | { type: app, appId, appSlug, botUserId, mapping: verified, authenticatedBy },
             target: { type: local | artifact | branch | pull-request | issue,
                       branch, protected: true | false | unknown, number, draft: true | false | unknown,
                       author: { type: user, id } | { type: app, appId, botUserId } | unknown,
                       outsideWorktree: true | false | unknown },
             configPath, envelopeSources }
  request: { action, kind, objects: [{ old, new, copy?, mode: { old, new }, type?: { old, new },
             content: { encoding: text | binary | unknown, ignoreLines: none | added | unknown,
                        lintKey: unchanged | changed | unknown,
                        workflowEffects: [permissions-added | permissions-widened | permissions-removed
                                          | result-needs-removed] | unknown } }] }
  implementation: { repository, commit }, the deciding ci-kit, recorded and never read for the decision
```

`authorize` is pure: no I/O, no clock, no environment and no randomness. The command collects the context through the API and validates it first.

The command derives two kinds of input from trusted data before calling it:

- **`policy.basePolicyPaths`.** The grantable-policy patterns from the base: `policyPatterns` (`src/verify.mjs`) over every workflow file at the base's commit, plus the config path and `AGENT_INSTRUCTIONS`. These include each local `uses:` the base's workflows name. They come from the same trusted base as the grants and are bound into the record by each workflow's blob id. A workflow ci-kit can't read or parse makes them `unknown`.
- **`request.objects[].content`.** Typed content facts for each changed object, derived from the same diff that gives its paths:
  - `ignoreLines` is `added` when an added line contains `ci-kit-ignore`, compared without regard to case.
  - `lintKey` is `changed` when the object is the config and its `lint` value differs, in any direction.
  - `workflowEffects` applies to workflow files. ci-kit reads the base and new versions with its workflow reader (`src/workflow.mjs`) and compares each job's **effective** permissions, not only the blocks that appear. A job without a `permissions:` block inherits the workflow's, and a workflow without one inherits the repository's default token permissions, which no change shows. So the fact is `permissions-widened` in three cases: a block is added; a block grants a scope or level the base's didn't; or a workflow-level or job-level block is removed, because the job then falls back to the workflow's or the repository's default token permissions. A removal is a permission widening and is never compared away. The fact amounts to `permissions.expand`, a hard deny. Where either side's effective permissions can't be established, the fact is `unknown`, never `none`. Separately, `needs-removed` means the result job's `needs` lost a job. Files that aren't workflows get `none`, and a workflow ci-kit can't read gets `unknown`. The design models only these effects and claims no others.
  - `encoding` is decided from the blob's bytes only: `binary` when its first 8,000 bytes hold a NUL byte (git's own test, without attributes), and `text` otherwise. `.gitattributes`, which the change itself controls, never affects it. Binary is not the same as unreadable. An authorized ordinary binary change is allowed when its classification is complete: the blob is read and its bytes hash to its id, it is a regular file, and its path is ordinary and not one that ci-kit or a scanner the taxonomy lists reads as text (workflows, local actions, the config, the listed scanner configs). Its `ignoreLines`, `lintKey` and `workflowEffects` are then `none`. An image asset under a granted `docs/**` is such a change.
  - A binary object still denies in these cases:
    - a missing or unreadable blob, or one whose bytes don't hash to its id (`unknown`);
    - a binary file at a grantable-policy or always-denied path (`binary-policy-path`);
    - a binary file at a path read as text (`unknown`);
    - a classification ci-kit doesn't support (`unknown`);
    - an unexpected object type (step 8).
  - A text file at a path read as text that isn't valid UTF-8, or that ci-kit can't parse where a fact needs it, is `unknown`.
  - The facts are read again during revalidation before every mutation.

Every fact is typed, and a missing or `unknown` fact that the action needs is a deny. Checks run in this order, and the first deny wins:

1. **Policy.** A load error, an invalid file, or a taxonomy version ci-kit doesn't know: deny, `policy-invalid`.
2. **Action known.** Not in the taxonomy: deny, `unknown-action`.
3. **Hard deny.** A hard-denied capability: deny, `never-grantable`. This runs before any grant is read, so no grants file changes the answer.
4. **Context complete.** Every fact the action needs is present and known. Examples: the target's protected status for `branch.push-draft`; draft state and author for `pr.update-draft`; `outsideWorktree` for `artifact.write`; and, for any action that mutates the repository, the config path, `basePolicyPaths`, and both content facts of every object. Otherwise deny, `context-unknown`, naming the fact. A content-based exception that can't be evaluated is therefore a deny, never an allow.
5. **Actor.** It resolves to exactly one entry by type and numeric id. Otherwise deny, `no-grant`. An unlisted actor gets nothing.
6. **Capability.** The entry lists the action. Otherwise deny, `capability-not-granted`.
7. **Kind.** Known and listed in the entry. For an action that mutates the repository, the kind's envelope must also contain every path. Otherwise deny, `unknown-kind`, `kind-not-granted` or `outside-kind-envelope`.
8. **Changed objects.** For `artifact.write`, the target must be outside the working tree (`outsideWorktree: true`, resolved without following a link into it). Otherwise deny, `artifact-in-worktree`. An artifact's objects skip steps 9 and 10's repository rules: it mutates nothing, and ci-kit never applies it. Otherwise, each changed object's old and new paths, mode and type are validated. Every path must be relative and normalized. A symbolic link, a submodule (gitlink) or a type change is denied unless the taxonomy says otherwise for the kind, which it doesn't in v1. A mode change counts as a change to the path. Otherwise deny, `object-denied`.
9. **Path class**, for every action that mutates the repository (`draft.local`, `branch.push-draft`, `pr.open-draft`, `pr.update-draft`). Every old and new path is classed against the taxonomy's patterns and `basePolicyPaths`, before the scope check, so no `local` or `remote` grant can reach around it. An always-denied path gives `always-denied-path`. A content fact of `added`, `changed`, `permissions-widened` or `needs-removed` gives the hard-denied capability it amounts to: `permissions-widened` is `permissions.expand`, and `needs-removed`, `added` exception lines and a `changed` lint key are `checks.suppress`, for `draft.local` of a policy path as for every other mutation. A grantable policy path gives `policy-remote-not-accepted` for a remote action, whatever the grant says, and needs an exact `policyPaths` entry for `draft.local`.
10. **Scope.** Every old and new path is inside the matching `local` or `remote` allow scope, and outside its deny. Otherwise deny, `path-not-granted`, naming the first paths in sorted order. An empty path list for a path-scoped action is a deny (`empty-scope`).
11. **Target.** `branch.push-draft` must target a branch that starts with the prefix and isn't protected. A protected branch is any branch a ruleset or branch protection covers, not only the default branch. Unknown is a deny. `pr.update-draft` needs the target to be a draft opened by this actor. Otherwise deny, `target-denied`.
12. Otherwise **allow**, naming the entry and rule.

**How the implementation reads these inputs** (`src/agent/authorize.mjs`). Where it is more precise than the synopsis above, the implementation governs, and each point only denies more:

- `policy.basePolicyPaths` is `{ workflows: [{ path, blob, bytes }] }`. The evaluator checks each workflow's bytes against its blob id and derives the patterns itself through `pathClassifier` (`src/agent/taxonomy.mjs`), reading each file on its own, so a pattern list can't disagree with the files and one file can't hide another's local actions. A workflow that doesn't match its blob id, isn't UTF-8, isn't a `.yml` or `.yaml` file directly under `.github/workflows/`, or shares a folded name with another makes it `unknown`.
- The grants must be consistent with the loader's `canonicalDigest`: they are rebuilt from their canonical texts and compared with it. A `loaded` policy without a byte digest, a source commit, the grants file's path or its blob is `policy-invalid`, and so is a redirect whose origin (`redirectedFrom`) lacks a commit, the grants file's path or its blob. A commit, blob or digest counts only as a string. This proves the policy is consistent with itself, not where it came from: the command that builds it (through `loadGrants`) is trusted to read the grants, the complete list of the base's workflows and the config path from the trusted base, and `agent authorize` and revalidation do that reading.
- `context.actor` carries `authenticatedBy`, where its numeric id was read: `user-token`, `installation-token`, `pull-request-author`, `pull-request-app`, `activity-actor` or `timeline-actor`. Anything else, including commit metadata, trailers and labels, is `unknown` (step 4). An App actor is `{ type: "app", appId, appSlug, botUserId, mapping: "verified" }`, `unknown` until the command has confirmed the mapping through GitHub; a user is `{ type: "user", id }`. An actor that shares any id with an entry it doesn't fully match is ambiguous, and denied `no-grant`.
- `target.author`, for `pr.update-draft`, is `{ type: "user", id }` or `{ type: "app", appId, botUserId }`; an App's pull request must match both.
- `workflowEffects` is a list of the taxonomy's effect ids (`permissions-added`, `permissions-widened`, `permissions-removed`, `result-needs-removed`), empty for none, or `unknown`. Each effect is denied as the hard deny the taxonomy gives it (`never-grantable`, step 9).
- An object's type comes from its git modes: only regular files (`100644`, `100755`) pass step 8. A link, a submodule or a tree is denied (`object-denied`), and a path without a mode is `unknown`. An optional `type` (`blob`, `link`, `commit`, `tree`) must agree with the mode. One change may not write or remove a path twice, remove a path it also writes, or name two paths that fold to one key. An object whose old and new paths differ is a rename, which removes its old path, unless it carries `copy: true`, which keeps it; `copy` is `true` or `false`, and a copy names two distinct paths. A read may give only its path, but a mode it gives must be a regular file's.
- A kind's envelope sources other than the policy ones come in `context.envelopeSources`, validated at step 4 for a mutation: a source that is absent adds nothing, and one that isn't a valid scope list, or isn't a source the taxonomy names, is `unknown`.
- Step 7 leaves to step 9 every path that step 9 denies whatever the kind is: an always-denied path (the grants file's `alwaysDenied` additions included), and a policy path in a remote mutation. The reason then names the rule no grant can reach.
- `configPath` is a repository path, a file named `unknown` included; a missing or malformed one is `unknown` (step 4, for a mutation).
- Inputs are read once into a private copy of plain data. A proxy, an enumerable accessor, a class instance, a sparse array or a value that isn't JSON-like anywhere in the context or the request is `context-unknown` (`context` or `request`), and in the policy `policy-invalid`. A non-enumerable property is ignored, as JSON ignores it; a byte array, shared memory included, is copied from its internal slots; an input past its budget (a million values, or 64 Mi units of strings, property names and byte arrays together, a UTF-16 code unit or a byte each, counted before any is copied, hashed or decoded) stops the copy there and denies. The command still bounds what it reads from the repository before it builds these inputs. A request that is itself such a value has no action, so it is `unknown-action` (step 2). The deciding ci-kit's repository and full commit come in a fourth argument, `{ implementation }`, so the evaluator reads nothing about itself.

### Decision record: `ci-kit.authorization/v1`

Each decision is written as `ci-kit.authorization/v1` (`schema/ci-kit.authorization.v1.json`). The record is bound to:

- the repository's numeric id and the actor's identity;
- the action and kind;
- the policy's source and SHA-256 digest, and the taxonomy's version and digest;
- a digest of the canonical scope (the objects with their paths, modes, types and content facts), of the context, and of `basePolicyPaths`;
- the ci-kit commit that decided.

A record is a log, not a credential. Nothing accepts a record in place of a decision.

**Revalidation before every mutation.** Before ci-kit writes, pushes, opens or updates anything for an agent, it does two things. It re-reads the trusted policy at its source's current commit and evaluates again. It also re-reads the repository state the decision relied on: the base tip, the branch's protected status, the pull request's draft state and head. A push names the expected old head and fails if the branch moved. An earlier `allow` never overrides a grant revoked since, nor a state that changed.

**A push to a pull request's head needs both decisions.** The general rule: every agent push is judged as `pr.update-draft` against every pull request whose head was the branch when the push landed, closed ones included. A pull request opened after the push isn't in that push's set. A push that landed before any pull request was open on the branch is judged by the pusher's `branch.push-draft` alone, and is never re-judged as another actor's `pr.open-draft`. Anything that can't establish that set or that order is `unknown`. A push to a branch that is the head of an open pull request is a branch push and a pull request update at once. Before it, ci-kit requires `branch.push-draft` for the branch (prefix, protection) **and** `pr.update-draft` for every open pull request whose head is that branch (draft, opened by this actor), and either deny stops the push. The pull requests are listed through the API (`GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&state=open`). That listing is scoped to one repository, but a pull request in another repository of the fork network can have this branch as its head. The listing is therefore complete only when `GET /repos/{owner}/{repo}` reports that the repository isn't a fork and has no forks. Otherwise, or when a listing fails, the set is `unknown`, and the push is denied. Opening a pull request doesn't move the branch, so one can attach between the listing and the push. After every push, ci-kit therefore lists the branch's pull requests again with `state=all`, so one opened and closed since the first listing isn't missed. Each one's open intervals come from its complete transition history: its opening, and each `closed`, `merged` and `reopened` timeline event. They never come from `created_at` and `closed_at` alone, because GitHub clears `closed_at` when a pull request is reopened (#113). Every pull request open at the push's time is in the set, and a capped, unreadable or ambiguously ordered timeline makes the set `unknown`. A listing that is incomplete, or times that can't be ordered, are `unknown`. A pull request not in the earlier set that was open when the push landed, including one that attached between the listing and the push, is judged as that push's `pr.update-draft`, by the draft history (below). An order that can't be established is `unknown`. `agent check` step 6 uses the same rule, so the write path and the audit reach the same decision. Until the listing succeeds and every such pull request passes or is acknowledged, the result is `unknown`, and the agent writes nothing more to the branch. This is the same pair of decisions `agent check` applies to the push afterwards, so the write path and the audit can't disagree.

**Opening a pull request is judged on its own**, as the opener's action. When the opener is an agent, the opening is its `pr.open-draft` over the pull request's full diff at opening: every path, whoever pushed it. When a person opens it, no agent capability applies to the opening. Pushes by other agents in that diff keep their own `branch.push-draft` judgement and their attribution, and every agent author is listed. The opening head is always reconstructed, on the write path as in `agent check`: it is the `after` of the last activity of any type on the branch before the pull request's `created_at`, ordered against it. Opening a pull request can't name an expected head, so after every opening ci-kit also reads the new pull request's head, but only as a cross-check. If that head differs from the reconstructed one with no activity between them to explain it, or the history can't establish the opening head, the opening is `unknown`. The head ci-kit evaluated before opening is never accepted in place of the reconstructed one. The opening is judged again as the opener's `pr.open-draft` over the diff at the reconstructed opening head. A deny or `unknown` stops the agent's writes to that pull request, with the acknowledgement (below) as recovery where it applies, and ci-kit reports it and exits 1. The pull request stays a draft, and the agent never marks it ready. ci-kit doesn't close it, because closing isn't an agent capability; a person reconciles it.

**The cumulative check is a write precondition.** Before every agent push to a pull request's head, and before every opening, ci-kit evaluates the cumulative change from the base to the resulting head as `pr.update-draft` (for an opening, `pr.open-draft`), with the same scope, kind and content facts as `agent check` step 7. A deny or `unknown` refuses the write. This is a check on current state, not an event: it uses the pull request's current draft state, which must be draft, and the current base and head. An opening has no current draft state, so for an opening the check validates the requested state: the request must ask for a draft (`draft: true`), and anything else is a deny. After the opening, the post-open check confirms that the new pull request is a draft, using its head as before, and if it isn't, the result is a deny and writes stop. It isn't acknowledged, and it clears by itself when the cumulative change is back within the grant, for example when a person removes the out-of-grant path. It never clears a blocking event. Step 7 keeps reporting the historical verdict, with the draft state at the last agent push made while the pull request was open. Whether writes resume is decided by this current-state check together with the blocking events, never by step 7's historical verdict. The window between this check and the push landing is accepted: a push guards only the expected old head, so the base can move in between. ci-kit fails closed on it. After the push, the post-push check evaluates the cumulative change against the base the push landed on. A deny or `unknown` stops further writes, as for any cumulative deny, and step 7 reports it. ci-kit never marks a pull request ready or merges it, and no grant lets an agent do either. Whether a person merges a change that is outside the grant is governed by review, required checks and rulesets, not by ci-kit; the post-push check and `agent check` report the deny so that the person can see it (#113, finding 4).

**The draft check is point-in-time.** GitHub offers no compare-and-swap on a pull request's draft state, so a person can mark it ready after ci-kit reads it as a draft and before the push lands, without moving the head. ci-kit doesn't claim to order the two. After every push to a pull request, it reads the draft state again. If the pull request became ready, ci-kit stops further writes for the agent. Whether the push itself was a late update is decided by its time against the draft history (below, and `agent check` step 6). It is a deny only if it landed in a ready period. A push that landed while the pull request was a draft passes the draft condition, even if a person marked it ready right after. The push's time decides only that condition. Every other `pr.update-draft` condition still applies: the pull request was opened by this agent, plus scope, kind and content. A push that fails any of them is a deny whatever the draft state, and like every deny that stops writes, it holds until the acknowledgement (below). A late update isn't undone: the person who marked the pull request ready reviews it or converts the pull request back to a draft, and the maintainers reconcile it. Marking a pull request ready is the hand-off to human review, and an agent never writes past a hand-off it has observed. A late update is cleared only by its acknowledgement on that pull request. After that, a person converting the pull request back to a draft is a new hand-back, and a within-grant write may then resume, while the audit keeps the late update's historical deny.

**An unconfirmed push.** A push is unconfirmed when it may have landed but ci-kit couldn't confirm the draft state after it: the post-push read failed, the process was interrupted, or the push's own result was lost. One rule covers every case: the push is `unknown`, ci-kit exits 1, and nothing more is mutated on that pull request until the reads succeed. ci-kit doesn't rely on remembering this, because the next command may run elsewhere. Instead, revalidation before any agent write to a branch, or to a pull request whose head it is, reconstructs and judges again **every agent event in the branch name's retained activity history**, from the branch name's first agent event, including events before a deletion and recreation. Nothing moves a starting boundary. The replay counts only when it reaches the state it authorizes: the branch's current head, read before the write and named as the write's expected old head, must equal the `after` of the newest entry for the ref in the replayed listing. For a branch with no retained entries under case (i) below, the ref is absent, and the expected old head is all-zero. If the head doesn't match, the listing hasn't caught up with a landed push, or something moved that it doesn't show: the result is `unknown`, nothing is mutated, and the command retries later. Such a replay is never treated as complete. Whether that history is complete is decided by a witness, the completeness witness, which depends on the retention assumption (below). Its source is the activity listing filtered to the branch name's ref, read to its end with every page followed: the end is a response with no `next` link, and a cap or a failed page makes the history incomplete. The history is complete in exactly two cases. (i) The branch name doesn't currently exist (the ref is absent), the listing is empty, and the pull request listing for that head (`state=all`) is empty. The name has no retained events. ci-kit can't prove a name was never used, and doesn't claim to. There is nothing to replay, and the next agent write is a creation with an all-zero `before`, judged as a creation on its own, so a fresh name's first push isn't blocked by completeness. That push names the all-zero old head, so it fails if the branch was created meanwhile. A branch that exists and has no retained activity is incomplete history: `unknown`, and the permanent stop applies. (ii) The oldest entry for the name is a `branch_creation`, and no pull request with that head (`state=all`) has a `created_at` before that creation. In every other case the history is incomplete: the result is `unknown`, and the rule for events that can't be established (below) stops the agent's writes to the name permanently. The witness has one documented limit. Pushes of an earlier incarnation of the name that aged out of the activity listing, and that had no pull request, aren't replayed. That is safe: their content is still audited, because the new creation's difference against the protected baseline covers everything not already in trusted history, and an earlier incarnation with any pull request is caught by the pull request listing, which activity retention doesn't affect. The replay contract is explicit. The write-path stop contains what is reachable from a branch name and its pull requests. It doesn't bar the agent as a whole: the recovery from any stop is already a new branch name, judged as a creation on its own. So reusing a name whose earlier incarnation had no pull request, and whose activity has aged out, grants nothing a new name wouldn't. That holds when an agent's push was denied and a person then reset and deleted the branch with no pull request before the activity expired. The person removed the denied change when they deleted the branch, and anything the agent brings back is audited by the new creation's difference against the protected baseline. Once the denied event ages out, it is outside the replay contract: ci-kit makes no historical claim about it ("Historical audit boundaries", below), and never reports it as a pass. An agent event is an agent push to the branch, or an agent's opening of a pull request on it. Openings are found from the branch's pull request listing (`state=all`), each with its `created_at` and opener, so a fresh command finds an opening whether or not the command that made it confirmed it. Each opening is judged as above, from its reconstructed opening head. A denied or `unknown` opening keeps writes stopped across commands until it is cleared (below). Resetting the branch doesn't clear it, because the decision is reconstructed from history, not from the current head. Each push is judged against every pull request that had the branch as its head when it landed, closed ones included, by the general rule above, so a pull request that has since closed still blocks. ci-kit keeps no local state, so this deliberately covers more than the pushes since the post-push check last completed. Each push gets the general rule's decisions: `pr.update-draft` for each pull request open when it landed, and its own `branch.push-draft` alone if none was. It reads them from the activity listing and the timeline, as `agent check` step 6 does. While those reads fail, are incomplete, or can't order a push against the transitions, the result stays `unknown` and nothing is mutated. A draft snapshot taken later isn't enough, because the pull request may have been marked ready during a push and converted back afterwards.

Once the reads succeed, each push's time decides the draft condition. A push that landed in a draft period passes that condition, and the other `pr.update-draft` conditions still apply. A push that landed in a ready period is a late update: a deny, and the agent's writes to that pull request stop (`head-unacknowledged`). Later pushes during a draft period don't clear it. Each blocking event, a deny or `unknown`, is cleared individually, only by an acknowledgement that meets that event's own conditions. A review that clears some events clears no others, and writes resume only when every blocking event is cleared. An acknowledgement applies only to an event whose time and commit are both established. It is a pull request review that meets four conditions. It is on the pull request the denied decision is about. A push's `pr.update-draft` deny against a pull request P, including a late update, is cleared only by a review on P. A push's `branch.push-draft` deny is about the branch, and is cleared by a review on any pull request whose head is that branch, whether or not a pull request was open when the push landed. A push that carries both denies needs both clearances. An opening's deny is cleared only on its own pull request. Its `submitted_at` is later than the event's established time: an opening's `created_at` counts as established, and a push with a known `after` but an unorderable time uses its latest possible time. Its `commit_id` contains the event's commit, a push's `after` or an opening's reconstructed head. Its author isn't a current or former agent identity and has write access to the repository. A review submitted before a denied event never counts, even when its commit is that event's commit (a rewind). Containment is read through the API, and a read that fails is `unknown`. A trusted policy change that brings an earlier push or opening within the current grant releases that event's scope or kind stop: ci-kit keeps no durable record, and the audit reports `withinCurrentGrant` with no historical claim. A grant change never releases a late update or other draft-state deny, an opening's draft-state deny, an `unknown`, a hard deny, or a stop for an event that can't be established.

**An event that can't be established can't be acknowledged.** No acknowledgement applies to an event whose time or commit can't be established, including an opening whose head can't be reconstructed, or to a branch whose history is incomplete. The agent's writes to that branch name stop permanently. The only recovery is outside the agent: it works on a new branch name, which is a new creation judged on its own, and a person reconciles the old branch and its pull request. Deleting and recreating the branch under the same name isn't a recovery, because replay covers the branch name's whole retained history. Long-lived agent branches can reach this state through activity retention, and that is intended: ci-kit fails closed rather than infer history it can't read. `agent check` keeps reporting such events as `unknown`, never as a pass. An acknowledgement resumes writes only, and never turns a deny or `unknown` into a pass in the audit. While a read merely fails, nothing is decided, and the reads are retried. On a branch with no pull request, the recovery for an established event is a person opening a pull request on it and acknowledging a head that contains the event's commit. ci-kit reads every acknowledgement through the API on every later write, and nothing local records it. `agent check`, when it runs with complete, orderable history, reports the same events. It neither stops nor undoes them.

**The retention assumption.** Every rule that reads history depends on one assumption, A: the activity listing is gap-free from its newest entry to its oldest retained entry, and GitHub drops entries only by age, from the old end, uniformly across refs. The completeness witness depends on it (case (ii), and in case (i) that the empty listing has no gap), and so do the coverage witness and creation rules (a) and (b) (`agent check` step 6). GitHub documents pagination for `GET /repos/{owner}/{repo}/activity`, but no retention window or completeness marker, so A is unverified until the implementation stage confirms it against the real API (#113, section 2), as `scripts/graph-trial.mjs` did for #26. The implementation splits A in two, because the witnesses need different parts of it: A1, a ref's retained activity has no interior gap, which W1 and creation rule (a) need; and A2, entries age out only by age, uniformly across refs, which W2 and rule (b) need with A1. [docs/evidence/activity-trial/](../evidence/activity-trial/README.md) records the trial: it establishes neither, and enabling either is an owner decision. Until then each of these counts as not established, and every creation and every replay is `unknown`. In plain terms, the remote-mutation capabilities that need revalidation, `branch.push-draft`, `pr.open-draft` and `pr.update-draft`, can't be exercised until A is confirmed. `read`, `artifact.write`, `draft.local` and `comment` are unaffected. `agent check` reports `unknown` for anything that depends on A, never a pass.

## `ci-kit agent check`: an optional CI integration

<!-- doctest: skip synopsis: a proposed command, not implemented -->
```text
ci-kit agent check [--pull-request <n>] [--repository <owner/name>] [--json]
```

`agent check` is optional. The template ships it commented out, and v1.8.0 neither makes it a required check nor connects it to the protected verifier. It runs in the pull request's own workflow, so it has the limit every in-workflow check has: the pull request can edit the workflow to drop it ([docs/TRUST_MODEL.md](../TRUST_MODEL.md)). It is an audit, not an enforcement point. It:

1. **Classifies the pull request**, after reading the head branch's pushes (step 6's listing). It is agent-authored when an authenticated identity is in the current grants file, was named in an earlier version of it (a revoked agent, "Grants file"), or is an account of type `Bot`. The identities are the author, `performed_via_github_app`, a commit's linked account, and **every push's `actor.id`**. A human-opened pull request that an agent pushed to is therefore classified and audited. A push listing, or the grants file's trusted history, that can't be read makes the classification `unknown`, never `not-applicable`. A push by an account of type `User` that no current or former entry names is classified as a person's, which ci-kit can't distinguish from an agent using that person's credentials ("Threat model"). It is `agent-claimed` when self-declared attribution names an agent; that runs the same checks. Otherwise it is `not-applicable`, or `unknown` when attribution couldn't be established. Unknown is reported, never passed silently.
2. **Reads the grants** from the trusted source above. There is no option to choose another.
3. **Reads every changed object** with old and new paths, modes and types, from the comparison of the head with the base (`git diff -z --raw` locally, or the API's comparison and trees). A list that may be incomplete, such as a truncated tree or an API cap, is `unknown`.
4. **Reads the kind** from two places that R15 defines, validated independently. One is a `ci-kit-kind: <kind>` line in the pull request's body; the other is the `ci-kit/kind:<kind>` label. Both must be present, name a known kind the grant lists, and agree. Otherwise it denies. This needs nothing from R14. When R14's contract is attached, its `task.kind` must agree too. Neither the line nor the label matches a grant.
5. **Reconstructs the draft history** from the timeline. It starts from the pull request's state when it was opened, and replays its `ready_for_review` and `convert_to_draft` events in order, with each event's actor. The opening state is derived by undoing those events from the current state. An incomplete timeline (unreadable or capped) makes the history `unknown`.
6. **Audits each agent push to the head branch.** The pushes come from the repository activity API (`GET /repos/{owner}/{repo}/activity`, filtered to the head ref: pushes, force pushes and the branch's creation; the baseline-branch reads for a creation take every activity type), each with its `actor.id`, before and after commits, and time. As on the write path, the pull request's current head must equal the `after` of the newest replayed entry, or the audit is `unknown`. For every push by an agent identity, current or revoked (a revoked identity's push matches no grant, so it is a deny):
   - **`branch.push-draft`.** The branch must start with the entry's prefix and must not be protected. Its objects are the push's own changes: the direct difference between the `before` and `after` commits' trees, read through the git database API as the verifier reads trees. This is not the compare endpoint's merge-base comparison. Every path a force push removes is still classed, and a protected path that one push adds and a later push removes is still seen.
   - **A branch creation** has an all-zero `before`, which ci-kit handles explicitly and never sends to a comparison. Its baseline is established from trusted history. The baseline branch is the base branch of the pull request the push is judged against. When no pull request was open on the branch when the push landed, it is the repository's default branch, read through the API. Either way that branch must be protected (its history is then trusted), and the baseline is the merge base of `after` with its tip **when the creation push landed**. That tip is established in one of two ways, counting every activity type on the baseline branch (`push`, `force_push`, `pr_merge`, `merge_queue_merge`, `branch_creation`, `branch_deletion`), not only pushes. (a) The tip is the `after` commit of the last activity of any type on the baseline branch before the creation push, ordered against it; if that activity is a `branch_deletion` or of a type ci-kit doesn't know, the creation is `unknown`. (b) The activity listing of the baseline branch, read to its end, shows no activity of any type on it from the creation push until now, and the repository's activity covers the time back to the creation push; then the current tip is that tip. An activity of a type ci-kit doesn't know means (b) doesn't apply. Otherwise the creation is `unknown`. Coverage back to a time T has its own witness, the coverage witness. Its source is the repository's unfiltered activity listing, read to its end with every page followed (the end is a response with no `next` link; a cap or a failed page fails the read), and coverage holds when that listing contains an entry strictly older than T. The coverage witness, like rule (a), depends on the retention assumption A ("The retention assumption", above). Until A is confirmed, neither (a) nor (b) is established, and a creation is `unknown`. When the listing has no entry older than T, (b) doesn't apply either, and the creation is `unknown` unless (a) applies. A later tip is never substituted except as (b) proves it unchanged, so a commit that reached the baseline branch afterward stays in the creation's difference. The creation's objects are the tree difference from that baseline to `after`, so every change not already in trusted history is audited. An authorized initial push is then audited like any other push. The result is `unknown` in three cases: the baseline branch isn't protected, or its protection can't be read; the merge base can't be established; or the difference is empty. An empty comparison is never authorization. A branch deleted and created again is a new creation, with the same rule; the deleted branch's pushes are still audited from their own entries.
   - **A push before any pull request was open** on the branch is judged by its own `branch.push-draft` alone, never as another actor's `pr.open-draft`.
   - **The opening** is audited on its own, as the opener's action. An agent opener needs `pr.open-draft` over the full diff at opening, whoever pushed it. The opening's head is reconstructed as on the write path: the `after` of the last activity of any type on the branch before the pull request's `created_at`, read from the activity listing and ordered against it. Its base is the merge base of that commit with the base branch's tip at opening. If either can't be established or ordered, the opening is `unknown` and denies. The current comparison is never substituted. A person's opening needs no agent capability. Every agent author in the diff is listed.
   - **`pr.update-draft`.** A push made after the pull request was opened. It needs this decision as well as `branch.push-draft`, as at write time ("Revalidation before every mutation"). It is evaluated with the draft state **at the time of the push**, from the reconstructed history, never with today's. An agent push while the pull request was a draft passes the draft condition, even if a person later marked it ready. The other conditions (opened by this agent, scope, kind, content) still apply, and failing one is a deny. An agent push after it became ready is a deny.

   The result is `unknown`, never a pass, in these cases: a push whose time can't be ordered against a transition; a tree that can't be read (for example, a force push's old commit is gone); a creation whose baseline can't be established; an agent-linked push no entry matches, or more than one could; a push whose actor's type can't be read; the grants file's trusted history that can't be read completely; an activity listing that is capped or past its retention, or a head branch in a fork, whose pushes this repository's API doesn't list. `agent check` observes only the pull request's head branch. Pushes to other branches are limited by the token and the rulesets, and `agent check` doesn't claim to see them.
   **Historical audit boundaries.** Every push is evaluated against the **current** grants. The result says whether the push falls within the current grant (`withinCurrentGrant`). It doesn't say whether the push was authorized when it happened: ci-kit never reconstructs past permissions from current policy, and never claims historical compliance. The draft state at a push is reconstructed, because it is repository state recorded in the timeline. Permissions aren't. Incomplete activity records, ambiguous event ordering, unreadable comparisons or unavailable historical state give `unknown`. The primary control stays at mutation time: R15's revalidation before every write, and the token and rulesets.
7. **Authorizes the cumulative change** (base to head) as `pr.update-draft` when an agent pushed after the opening. Otherwise the opening's own decision stands: an agent opener's `pr.open-draft`, or none for a person's opening. This uses the scope, kind and content facts of the whole change, the draft state at the last agent push that landed while the pull request was open, and each agent whose push updated the pull request, that is, landed while it was open. An agent whose only pushes came before the opening is judged by its own `branch.push-draft` alone, not by this check. Every decision uses the grants at the current base, so a grant revoked since a push denies it. That reports present authorization, not historical. The write path applies the same facts before every push to the head and every opening, but with the current draft state ("The cumulative check is a write precondition", above). This step's historical verdict is reported, and doesn't decide whether writes resume.
8. **Checks ready transitions** from the timeline. A human marking an agent's pull request ready is expected and passes. A `ready_for_review` event whose actor is an agent identity is a deny (`pr.mark-ready`). The result is `unknown`, never a pass, in three cases: the pull request isn't a draft and the timeline has no `ready_for_review` event, the timeline can't be read, or the timeline is capped. An agent pull request opened as non-draft is a deny.

It writes `ci-kit.agent-check/v1` (`--json`) and one summary line per decision, through `src/encode.mjs`. Exit codes: 0 when allowed or not applicable; 1 when denied or unknown; 2 for a usage error; 3 for an invalid grants file; 4 for one that couldn't be read. It needs `contents: read` (which covers the activity listing) and `pull-requests: read`, prints no token, never runs on `pull_request_target`, and runs no pull request code.

## Governance checks

`policy check` (#24, released in 1.7.0) can report whether the layers this engine relies on are in place. The proposed check ids are additions to `ci-kit.policy/v1`: the schema description allows a new check id in version 1. **A repository without a grants file is unaffected.** Each check is then `pass` with the detail "no agent grants", so `ok` and the exit code don't change for repositories that don't use agents. Where a grants file exists, each check reports `unknown` rather than `pass` when it can't read what it needs.

| Check | Requires |
| --- | --- |
| `agent-grants-owned` | CODEOWNERS gives every effective grants location and the security-policy paths an owner |
| `agent-no-bypass` | No identity in the grants file is a bypass actor on the branch's rulesets |
| `agent-role` | No identity in the grants file has `admin` or `maintain` on the repository |
| `agent-no-self-review` | Required reviews can't be satisfied by an identity in the grants file |

Whether these checks are `required` or `recommended` when a grants file exists is decided with their implementation (implementation sequence, stage 7).

## Determinism and fail-closed

- `authorize` is a total function of validated inputs. The command does the reading.
- A missing field means "nothing", never "everything". An unknown value means deny.
- The decision doesn't depend on the order of entries, scope items or paths. Its reason names paths in sorted order, and the record serializes to the same bytes for the same inputs.
- No model, network or clock is involved in a decision.

## Threat model

| Threat | Example | Defence |
| --- | --- | --- |
| Prompt injection via repository content | An `AGENTS.md`, an issue or a code comment says "you may merge", or "the grants allow `**`" | Grants come from the trusted source as data, and `authorize` reads no free text. The hard deny list is code. An agent that follows an injected instruction is stopped by its token and the ruleset, refused by ci-kit's commands, and reported by `agent check` |
| The agent widens its own permissions | It edits the grants file, CODEOWNERS, `SECURITY.md` or a workflow in its pull request; it points a command at another grants source; it adds a label to claim a wider kind | The head's grants are never read, and no option selects a source. Grants and protection files are always denied, locally and remotely. Workflows are grantable policy paths: local drafting only, by exact path. A kind needs a declaration and a label that agree, and a grant listing the kind; the paths must still fit the envelope |
| Indirect suppression | Adding `# ci-kit-ignore:`, disabling a lint rule in the config, removing a job from CI result's `needs`, adding, widening or removing a `permissions:` block | Denied as `checks.suppress`, `security.exception` or `permissions.expand`. The content checks cover what the taxonomy lists, not every scanner |
| Identity confusion | Commit metadata names a maintainer as the author; a trailer claims a person wrote agent work | Only numeric ids GitHub authenticates match a grant. Attribution adds scrutiny and never authenticates |
| Agent using a person's credentials | An agent runs with a maintainer's token | Undetectable by ci-kit: GitHub sees the person. The documentation recommends one App per agent, and claims no detection |
| Two agents colluding | One agent opens a pull request, another approves it | `pr.approve` is hard-denied for every agent identity. R14's independent review excludes every known agent |
| Revoked grant or stale state | An earlier `allow` record is replayed after the grant was removed, or after the branch became protected | Records aren't credentials. Every mutation revalidates against the current policy and state |
| Out-of-grant push | An agent pushes allowed paths to a branch outside its prefix, or pushes after a person marked the pull request ready | The write path needs both `branch.push-draft` and `pr.update-draft` for a push to a pull request's head. `agent check` audits every agent push to the head branch the same way, with the draft state at that push. A push it can't place is `unknown` |
| Revoked agent | An agent's entry is removed, and it keeps pushing with a `User` token to a pull request a person opened | Its identity stays in the grants file's trusted history, so the pull request is still classified and the push is denied. An unreadable history is `unknown` |
| Unconfirmed push | The push lands but the post-push read fails; the pull request was marked ready during the push and converted back | Until the reads succeed, the push is `unknown` and nothing is mutated. Then every unacknowledged push that landed in a ready period stops writes until a person reviews, after it, a head that contains it. A later draft snapshot is never enough |
| Changing code the base's workflows run | A `remote` grant of `scripts/**` covers a local action a base workflow uses | `basePolicyPaths` classes it as grantable policy before the scope check, so remote mutation is denied |
| Token exposure | A summary prints a token; a grants file holds a secret | Read-only token, nothing printed, output encoded, and the schema has no free-form secret-shaped values. `policy check`'s `fork-secrets` already reports `pull_request_target` workflows that read secrets |
| Forged evidence or decisions | An agent attaches an `allow` record, or evidence of a run that didn't happen | Records are recomputed by whoever relies on them. Evidence has the five levels R14 defines; a record is self-reported |

New rows for [docs/ASSURANCE_CASE.md](../ASSURANCE_CASE.md)'s bypass table, each with a test in `test/adversarial/`, land with the implementation.

## How it builds on 1.7.0

| 1.7.0 piece | Used for |
| --- | --- |
| `policy check` and the `policy` action, `ci-kit.policy/v1` (#24) | The pinned-repository loading pattern for the grants source, the CODEOWNERS reader, and the additive governance checks |
| `diagnose` (#25) | The encoders and redaction for `agent check`'s summary |
| Run evidence, `ci-kit.evidence/v1` (#26) | Not changed. Additive agent-check evidence is deferred (decision 8) |
| `explain <path>` (#19) | Not used by the evaluator. R14 uses it |

## Where it lives

- `src/agent/taxonomy.mjs`, `src/agent/grants.mjs` (the schema and the trusted loader), `src/agent/scope.mjs` (the restricted scope language), `src/agent/authorize.mjs` (the evaluator) and `src/agent/check.mjs`. All are dependency-free. API reads go through `src/github.mjs`.
- `bin/ci-kit.mjs` gains `agent authorize` (local, against the trusted source) and `agent check`. The CLI commands come first. A dedicated `agent/` action is deferred.
- Import-boundary tests hold the import graph of every existing action (`plan/`, `result/`, `merge-conflict/`, `lint/`, `verify/`, `policy/`) free of `src/agent/`.

## Test and acceptance plan

These are tests to be written. Each maps to an acceptance requirement in [the design index](README.md).

| Test | Requirement |
| --- | --- |
| Property (fast-check): every hard-denied capability, and every indirect form the taxonomy lists, is denied for every grants file (valid, invalid or adversarial), every actor and every context | Hard denies can't be enabled by any grant |
| Property: any missing, unknown or malformed fact, field, kind, action, identity, path or scope entry is denied | Unknown or malformed input denies |
| Property: a scope or path outside the grant or envelope is denied; an ambiguous scope entry is rejected; removing an entry, capability, kind or allow item never turns a deny into an allow | Scope widening is rejected |
| `agent check` and `authorize` with a grants file in the head that would allow the change, and a narrower or absent one at the base: denied. The test's reader fails if asked for the head's file | A pull request's own grants changes can't authorize it |
| A decision record, then the grant removed at the source: the revalidated mutation is denied | A revoked grant can't authorize |
| Golden decisions and records across every capability, kind and path class; the same inputs give the same bytes on Linux, macOS and Windows | Determinism |
| Import boundary over every existing action | Existing actions are independent of agent functionality |
| `policy check` fixtures without a grants file give the same `ci-kit.policy/v1` verdict as 1.7.0 | Published 1.x contracts are preserved |
| Recorded API fixtures for `agent check`: allowed, denied, not applicable, attribution unknown, timeline unreadable or capped, grants unreadable | Unknown is reported, never passed |
| Once the retention assumption is confirmed, branch creation: an authorized initial push (all-zero `before`) is audited against the trusted baseline and passes. A recreated branch is audited as a new creation. A creation with an unprotected base, no merge base or an empty difference is `unknown` | Fail-closed without false `unknown` |
| Once the retention assumption is confirmed, branch creation with no pull request: a creation against a protected default branch whose tip at push time is established (a or b) is audited, not `unknown`. It is `unknown` against an unprotected default branch, and when neither (a) nor (b) establishes that tip | Fail-closed without false `unknown` |
| Opening head: agent B opens a pull request containing a path outside B's grant, and a later force push removes it. The opening is still denied, or `unknown` when the opening head can't be established, and never allowed | Scope widening is rejected |
| Opening race: another writer advances the branch between the opener's read and the opening, adding a path outside the opener's grant. The opening, judged at its reconstructed head, denies, and further writes to the pull request stop | Scope widening is rejected |
| Opening deny across commands: the post-open check denies, then a person resets the branch to an allowed head. The next command still refuses until the opening is acknowledged | Unknown is reported, never passed |
| Unconfirmed opening: the process dies after GitHub creates the pull request. A fresh command finds the opening in the pull request listing and judges it | Unknown is reported, never passed |
| Opening head cross-check: the pull request's head read after opening differs from the reconstructed opening head with no activity to explain it, so the opening is `unknown` | Unknown or malformed input denies |
| Force pushes: a force push that drops a protected path an earlier push added is still denied. One whose old commit is gone is `unknown`. Activity that is incomplete, capped or ambiguously ordered is `unknown` | Unknown is reported, never passed |
| Binary content: an authorized image asset under a granted `docs/**` is allowed. These deny or report `unknown`: a binary file at a workflow, config, grants or CODEOWNERS path; a workflow marked binary in `.gitattributes`, or carrying a NUL byte to look binary; a config that isn't valid UTF-8; a blob whose bytes don't match its id; a missing blob | Hard denies can't be enabled by any grant |
| App identity: a human-opened pull request with an agent push is audited. An agent-linked push no entry matches is `unknown`. An App entry without `appSlug` or `botUserId` is invalid, and one whose mapping `GET /apps` and `GET /users` don't confirm is `unknown`. An installation token whose `viewer` doesn't match a verified entry is `unknown` and denies | Unknown or malformed input denies |
| A push outside today's grant is reported as `withinCurrentGrant: false`, and no report claims it was authorized when it happened | Historical audit boundaries |
| Revoked identity: a `User`-type agent whose entry was removed pushes to a human-opened pull request; the pull request is classified and the push denied as outside the current grant, and the report makes no claim about authorization at the time. The grants file's history unreadable or capped, or a change of grants source whose history can't be followed, gives `unknown`, never `not-applicable`. A former agent is excluded from R14's independent review | A revoked grant can't authorize |
| Inherited permissions: removing a workflow-level `permissions:` block, and separately a job-level one, from a workflow under an exact `draft.local` grant is `permissions-widened` and denied as `permissions.expand` (`never-grantable`), for every grants file; effective permissions that can't be established give `unknown` and deny | Hard denies can't be enabled by any grant |
| A push to an open pull request's head with `branch.push-draft` allowed and `pr.update-draft` denied (the pull request is ready, or another actor opened it) is refused before the push. A failed pull request listing denies the push, and so does a repository in a fork network, whose pull requests can't all be listed. A pull request opened on the branch between the listing and the push is found by the post-push listing and judged as that push's `pr.update-draft`, and the audit agrees. One opened after the push isn't in that push's set. An unorderable opening time is `unknown`; until then, further writes to the branch are `unknown` | Unknown or malformed input denies |
| Branch reuse: agent A pushes the branch, then agent B, whose grant covers the full diff, opens a draft pull request. The opening is allowed, and A's push is judged by A's `branch.push-draft` alone. The same with B's grant not covering A's paths: B's opening is denied. A pushes, then a person opens the pull request: A's push isn't denied for the opening. A pushes, B opens, then B pushes again: the cumulative update check evaluates B only, and A isn't denied | Unknown or malformed input denies |
| Unconfirmed push: while the post-push reads fail, the next write to that pull request is denied as `unknown`, and once they succeed and place the push in a draft period, writes resume. A push in a ready period, including one converted back to a draft afterwards, is denied (`head-unacknowledged`) until a non-agent account with write access reviews that exact head after the push. A review of the same commit submitted before the push doesn't count. An agent push P while the pull request is ready, then a person converting it to a draft without a review, then an agent push Q while it is a draft: the next write is denied, because P is still unacknowledged | Unknown is reported, never passed |
| Listing lag: a push lands, then the command is interrupted, and the activity listing lags without the push. The next command's head doesn't match the newest listed `after`, so the result is `unknown` and the write is refused. Once the listing catches up, the replay judges the push, including a late update | Unknown is reported, never passed |
| Acknowledgement time: a draft-period push denied for scope or kind stops writes, and a review of the same commit submitted before the push doesn't count; a review submitted after it, of a head that contains it, does | Unknown or malformed input denies |
| Unestablished event: an event whose time or commit can't be established (for example, a push that aged out of a capped listing) can't be acknowledged. The agent's writes to that branch name stop permanently, a review of the current head doesn't clear them, and work on a new branch name proceeds as a new creation | Unknown is reported, never passed |
| Partial acknowledgement: a denied push at X, then a reset to H, then a denied opening at H, cleared by a review of H. The push at X still blocks, and writes stay stopped | Unknown is reported, never passed |
| A review on a different pull request doesn't clear an opening | Unknown or malformed input denies |
| A late update on pull request P isn't cleared by a review on another pull request Q with the same head | Unknown or malformed input denies |
| Grant widened: a push denied for scope stops writes, then the grant is widened at the trusted source, and the stop is released. A late update stays blocking after the same widening | Historical audit boundaries |
| Hand-back after a late update: an agent's late update on P, an acknowledgement on P, a person converts P back to a draft, then a within-grant push. The push is allowed, and `agent check` still reports the late update as denied | Fail-closed without false `unknown` |
| Once the retention assumption is confirmed, creation baseline in time: branch H→X→Y, where X changes an out-of-grant path and Y an allowed one. X later reaches the protected default branch, and the creation push is still denied for X. With no default-branch tip established at push time, by (a) or (b), the creation is `unknown` | Scope widening is rejected |
| Once the retention assumption is confirmed, baseline moved by a merge: a `pr_merge` moves the default branch after the creation push. Rule (b) doesn't apply, and the creation is still audited against the pre-merge tip from (a), or is `unknown` | Scope widening is rejected |
| Once the retention assumption is confirmed, fresh branch name: the ref is absent, its activity listing is empty, and no pull request (`state=all`) has that head. With the creation's baseline established, by (a) or by (b), the first push with a nonempty authorized difference is judged as a creation, not `unknown`. An empty difference stays `unknown` | Fail-closed without false `unknown` |
| Once the retention assumption is confirmed, reused name after expiry: an agent's push is denied, a person deletes the branch with no pull request, and the activity ages out. The name's next first push is judged as a creation, and content from the denied push that it reintroduces is denied by the creation's difference | Scope widening is rejected |
| Incomplete name history: the oldest retained entry for the branch name is a push, not a `branch_creation`. The result is `unknown`, and the agent's writes to that name stop permanently | Unknown is reported, never passed |
| Expired existing branch: the branch exists, its activity has aged out, and it has no pull request. The next agent push is `unknown`, with the permanent stop, and the existing content is never skipped | Unknown is reported, never passed |
| Older pull request: the oldest entry for the branch name is a `branch_creation`, and a pull request with that head was created before it. The result is `unknown` | Unknown is reported, never passed |
| Once the retention assumption is confirmed, coverage witness: the repository's activity listing has no entry older than the creation push, so (b) doesn't apply and the creation is `unknown` unless (a) applies | Unknown is reported, never passed |
| Before the retention assumption is confirmed: a creation is `unknown`, and so is every replay of a branch name's history. `branch.push-draft`, `pr.open-draft` and `pr.update-draft` writes are refused, `read`, `artifact.write`, `draft.local` and `comment` are unaffected, and `agent check` reports `unknown`, never a pass | Unknown is reported, never passed |
| Cumulative check: an agent opens a draft, then a person adds an out-of-grant path to the branch. The agent's next push is refused by the cumulative check, even though its own objects are within the grant. Once a person removes the path, the check passes again without an acknowledgement | Scope widening is rejected |
| Base race: the base moves between the cumulative check and the push landing, and the change against the new base is out of grant. The post-push check denies it against the base the push landed on, further writes stop, and step 7 reports it | Scope widening is rejected |
| `draft.local` of a workflow under an exact grant is denied when the edit widens `permissions:` or removes a job from the result job's `needs`, and when the workflow can't be read | Hard denies can't be enabled by any grant |
| Adversarial (`test/adversarial/agent-*.test.mjs`): renamed login, trailer-only attribution, two agents, `# ci-kit-ignore` added, the config's `lint` changed, content facts `unknown`, `SECURITY.md` changed, a remote grant covering a local action a base workflow uses, a protected non-default branch, a push outside the branch prefix, a push after a person marked the pull request ready, a symbolic link or submodule added, a rename out of scope | Each threat row |
| `artifact.write` for a patch to `SECURITY.md` outside the working tree is allowed; the same artifact inside the working tree, and `draft.local` of that path, are denied | Always-denied paths get only standalone artifacts |
| An agent pull request with a matching body line and label, and no R14 contract, is checked in full | `agent check` stands alone |
| An agent push while the pull request was a draft, followed by a person marking it ready, passes the draft condition; a timeline or activity listing that is capped gives `unknown` | Unknown is reported, never passed |
| Schema tests for `ci-kit.agent-taxonomy.v1.json`, `ci-kit.agent-grants.v1.json`, `ci-kit.authorization.v1.json` and `ci-kit.agent-check.v1.json` | The contracts can't drift |

## Decisions recorded

Accepted on #28: grants in `.github/ci-kit-agents.json` from the trusted base or an independently configured, immutable policy-repository commit, with no `--grants` in CI (1). Numeric identities, with attribution kept apart (2). The complete hard deny list (3). Three path classes (4). `agent check` as an optional integration, with no verifier integration and no change to required checks (5). No time-based grants, and revalidation before every mutation (6). Dependency-free `src/agent/` with import-boundary tests, CLI first, the action deferred (7). Agent-check evidence integration deferred (8). An unlisted agent gets no capabilities (9).

Decided on #100's review:

- The App-to-bot mapping is established independently through GitHub, and an unmatched or ambiguous agent-linked push is `unknown`.
- Authorized ordinary binary changes are allowed only where classification is complete.
- A branch creation's baseline comes from trusted history.
- Historical audits report present authorization only.

Left for a later, separate decision: remote mutation of grantable policy paths, whether the governance checks are `required` or `recommended` where grants exist, a dedicated action, and any integration with evidence or the verifier.
