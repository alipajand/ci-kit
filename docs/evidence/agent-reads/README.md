# `ci-kit agent authorize`: the reads, against the real API (R15, #28)

R15's design (docs/design/R15-agent-capability-engine.md, "Identity and attribution") requires each identity read to be checked against GitHub's documentation and a recorded response before ci-kit relies on it. This directory holds that record for the reads `ci-kit agent authorize` makes. [scripts/agent-reads-trial.mjs](../../../scripts/agent-reads-trial.mjs) recorded it with a user token against this repository, read-only. It isn't in the package, and CI doesn't run it, since it needs a token and the network.

[reads.json](reads.json) holds what was recorded: every request with its path and status (commit SHAs replaced by `<commit>`); for `GET /user` only the names of the fields GitHub returned and the types of the two ci-kit reads; and for the App-mapping reads, made for GitHub's own public `github-actions` App, the same: field names, the type of each `id` and the bot account's `type`. No id or other value from an account is recorded.

## What it confirms

| Read | Recorded | What ci-kit relies on |
| --- | --- | --- |
| `GET /user` (user token) | 200; `id` is a positive safe integer; `type` is `User` | The account's numeric `id`, accepted only when `type` is `User`. Nothing else in the answer is read |
| `GET /repos/{owner}/{repo}` | 200 | The repository's numeric id and default branch, which the grants and the decision are bound to |
| `GET /repos/{owner}/{repo}/git/ref/heads/{branch}` | 200 | The default branch's tip: the trusted commit |
| `GET …/contents/.github/ci-kit-agents.json?ref=<commit>` | 404, then `GET …/commits/<commit>` 200 | A 404 means "no grants file" only once the commit itself is visible: the grants are `absent`, and every action denies `no-grant` |
| `GET …/contents/.github/workflows?ref=<commit>` and each file | 200 | The base's workflows, each checked against its blob id. On this repository they give ci-kit `.github/ci-kit.json`, and no config path is unknown |
| `GET …/compare/<base>...<tip>?per_page=1` | 200 each: the tip and its parent are in the tip's history (`identical`, `ahead`, with the merge base the commit named); the tip isn't in its parent's | A change's `--base` must be in the history of the default branch's tip the grants were read at |
| `GET /apps/{slug}` and `GET /users/{slug}[bot]` (for `github-actions`) | 200 each; both `id`s positive safe integers, and the same when read again; the bot account's `type` is `Bot`. The trial takes its expected ids from the first reads, so their second agreement shows the reads are repeatable, not that the two ids belong to one App | A grants entry's `appId` and `botUserId`, confirmed only when the first names `appId` and the second is a `Bot` with `botUserId`. A pull request's bot author is an App only then |
| `GET …/branches/{branch}` and `GET …/rules/branches/{branch}` | 200 for `main` (protected); 404 and an empty rule list for a branch that doesn't exist | An existing branch's `protected`, or any ruleset rule, is protected. A new branch no ruleset covers is `unknown`, because classic protection patterns can't be listed without admin access |

## What isn't established

- **An App installation token's identity.** `GET /user` refuses an installation token, and the design's alternative, the GraphQL `viewer { login databaseId }`, isn't documented for installation tokens. ci-kit provisions no App (that is the owner's decision), so no response is recorded. Until one is, an installation token's identity is `unknown`, and every action it requests denies (`context-unknown`, fact `actor`).
- **An App actor.** The mapping reads are recorded and used for a pull request's author, but an actor comes only from the token in use, and an installation token's identity isn't established (above). So the evaluator never receives an App actor yet, and nothing an App entry grants is allowed.

## Running it again

<!-- doctest: skip network: reads GitHub's API with a token -->
```bash
GITHUB_TOKEN=$(gh auth token) node scripts/agent-reads-trial.mjs > docs/evidence/agent-reads/reads.json
```
