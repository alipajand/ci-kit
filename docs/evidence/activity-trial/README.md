# The repository activity listing, against the real API (R15, #113 section 2)

R15's historical rules read `GET /repos/{owner}/{repo}/activity`: the head check, the completeness witnesses W1 and W2, and creation-baseline rules (a) and (b) ([the design](../../design/R15-agent-capability-engine.md), "The retention assumption"). GitHub documents the endpoint's pagination, but no retention window and no completeness marker. [#113](https://github.com/alipajand/ci-kit/issues/113) asks for a real-API trial of how the listing pages, ends and ages out before W2 may be enabled. [scripts/activity-trial.mjs](../../../scripts/activity-trial.mjs) is that trial. It ran with a user token against this repository, read-only, and created nothing. It isn't in the package, and CI doesn't run it, since it needs a token and the network.

[results.json](results.json) holds what it recorded: counts, types, orders, page shapes, statuses and every request's path and status. It holds no id, login, commit, branch name other than `main`, or absolute time. Times are kept only as ages and differences in whole days.

## What was observed

These are observations of one repository on one day, not guarantees.

| Question | Observed |
| --- | --- |
| Paging | Every page of 100 carried a `rel="next"` link with an `after` cursor, written as `/repositories/{id}/activity?…`, not as the request's `/repos/{owner}/{repo}/…` path. The last page had no `next` link. `listAll` read the unfiltered listing to its end: 742 entries in 8 pages |
| Order | Newest first by timestamp throughout. Timestamps are whole seconds. 32 neighbouring pairs in the unfiltered listing share a second, so the order within a second rests on GitHub's listing order, which isn't documented |
| Ref filter | The listing filtered to `refs/heads/main` (89 entries) held exactly the unfiltered listing's `main` entries, in the same order. So did five sampled branches whose newest entry is a deletion |
| Unfiltered and filtered coverage | Over this repository's whole life, filtered and unfiltered agree. That says nothing about how either ages out |
| Historical coverage | The repository is 20 days old, and its oldest activity entry is from the day it was created. **No entry has aged out, so retention can't be observed here** |
| Branch creation and deletion | Deleted branches keep their entries: `branch_creation`, pushes, `branch_deletion`. A recreated name lists both incarnations in order (creation, deletion, creation, deletion) |
| Pull request merges | 84 `pr_merge` entries on `main`, each a merged pull request. A merged pull request's timeline gives `merged` and `closed` in the same second, and its open interval and draft history reconstruct |
| Merge queue | This repository uses no merge queue: no `merge_queue_merge` entry was observed |
| Never-used name | A filtered listing for a name never used is empty and complete. It can't show that a name was never used, only what an unused one returns |
| Errors | A repository that doesn't exist is 404. An `activity_type` filter value GitHub doesn't know is **200**, not an error: a filter typo would read as an empty or unfiltered listing. ci-kit sends no `activity_type` filter |
| Head check | On `main`, the newest entry of any type ended at the branch's head |

## W1, W2 and assumption A, reconciled

The design's assumption A ("The retention assumption") and #113's descriptions of W1 and W2 disagree on one point. #113 says W1 is sound without any retention assumption. The design says W1 depends on A. Both are partly right, because A makes two separate claims, and ci-kit now names them apart (`src/agent/replay.mjs`, `UNESTABLISHED`):

| Part | Claim | Needed by |
| --- | --- | --- |
| **A1**, gap-free | A ref's retained entries have no interior gap: nothing between its newest and oldest retained entry is missing | W1 (a push missing between a creation and the head would go unreplayed), and creation rule (a) |
| **A2**, uniform age | GitHub drops entries only by age, from the old end, uniformly across refs | W2 (an unfiltered entry older than T shows every ref is covered back to T), and creation rule (b) |

W1 doesn't need A2: an incarnation whose entries aged out is the documented limit of the replay contract, and the new creation's difference covers its content. It does need A1. #113's "sound without any assumption" holds only with A1.

## What this trial establishes

- **Neither A1 nor A2.** GitHub documents neither. The trial shows filtered and unfiltered listings agreeing, with no gap, over a repository too young to have lost anything to retention. Agreement over 20 days isn't a guarantee, and no aged-out entry was observed, so nothing here shows how entries age out. A successful listing doesn't establish completeness.
- **The paging behaviour `listAll` relies on.** Links are followed only when they name this repository by its numeric id or its name. The cursor is the only thing taken from a link. A listing ends only on a page without `next`.

## What stays disabled

Production passes `UNESTABLISHED`. With it, W1 and W2 are `unknown`, and so are both creation-baseline rules. Every replay of a branch name's history is `unknown`, and so is every creation. So `branch.push-draft`, `pr.open-draft` and `pr.update-draft` can't be revalidated, and no ci-kit command performs them. `agent check` reports `unknown` for everything that depends on A, never a pass. The conditional rules are implemented and tested with A1 and A2 assumed (`test/agent-replay.test.mjs`).

## The owner decision this needs

Enabling W1 or W2 is the owner's decision. The evidence can't make it, because no API response can show a retention guarantee. The choices are:

1. Keep A1 and A2 unestablished. Remote agent writes stay unavailable, and the audit stays `unknown` for anything that depends on history. This is the current state.
2. Accept A1 alone, as an operational assumption recorded with this evidence. W1 and rule (a) would become available, W2 and rule (b) would stay `unknown`, and the risk named above would be accepted.
3. Ask GitHub for a documented retention and completeness guarantee, and enable whatever it covers.

A later trial on a repository older than GitHub's retention window, if one exists, could observe how entries age out. That would still be an observation, not a guarantee.

## Running it again

<!-- doctest: skip network: reads GitHub's API with a token -->
```bash
(
  set +e +x; staged=
  trap 'code=$?; [ -z "$staged" ] || rm -f "$staged" || [ "$code" -ne 0 ] || code=1; exit "$code"' EXIT
  trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
  token=$(env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN gh auth token --hostname github.com) || exit
  staged=$(mktemp docs/evidence/activity-trial/results.XXXXXX) || exit
  GITHUB_TOKEN=$token node scripts/activity-trial.mjs > "$staged" &&
    node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))' "$staged" &&
    mv "$staged" docs/evidence/activity-trial/results.json
)
```

Each run writes its own staged file, so two runs never share one, and the run replaces the record only when the trial succeeded and its output parses as JSON. A refused, failed or interrupted run leaves the last `results.json` as it was, removes its staged file, and still exits with the failed step's status: the cleanup runs on exit, also after an interrupt (the signal becomes an exit), keeps that status, and turns a failed cleanup after a successful run into 1. The subshell turns `errexit` off so a failing step reaches that cleanup in zsh as in bash, and turns tracing off so an inherited `set -x` never writes the token to stderr. So does a run in which a required read failed: the trial checks its own log of every request (any answer but 200 or 404, outside the deliberate error probes) and every listing it records, prints nothing and exits 1, so a partial record never replaces a complete one. The token is the stored GitHub.com login's, by name (`--hostname github.com`): never the default host's, which could be a GitHub Enterprise Server's, and never an inherited `GH_TOKEN` or `GITHUB_TOKEN`, which `gh` would otherwise prefer and which could hold another host's token, so the acquisition runs with those variables removed. The procedure stops when there is no such login.

The trial reads only `https://api.github.com`. It refuses to start when `GITHUB_API_URL` names any other origin, so an inherited setting never receives the token or supplies the record.
