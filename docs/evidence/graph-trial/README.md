# Component-graph reconstruction: the real-API trial (#26)

The protected verifier's component-graph reconstruction ([src/verify-graph.mjs](../../../src/verify-graph.mjs)) is off. This trial is part of the evidence for deciding whether to turn it on ([docs/VERIFIER.md](../../VERIFIER.md), "Component-graph reconstruction: acceptance"). For each case it builds one pull request's component graph twice from the same two commits and compares the results:

- **The planner's graph.** The base is read through git (`readComponentsAtCommit`). The head is read from a checkout (`readComponentsInCheckout`): the head's tree written out by `git checkout-index` from a scratch index, with an empty directory for each submodule, as actions/checkout leaves one. (The recorded run used `git archive`, which applies `export-ignore` and `export-subst`; none of the cases' repositories uses either on a manifest, and the harness no longer depends on that.) The two are merged by `mergeComponentGraphs`, as `ci-kit plan` merges them.
- **The verifier's graph.** `componentGraphs` reads it through `verifierApi`, against GitHub's real git database API (`/git/trees`, `/git/blobs`), and `meteredApi` meters every request.

Both graphs are then planned with `planJobs` for the files `git diff` lists between the two commits. The config has one job per component the planner found (the first 60 by name), plus a catch-all job `rest` with `paths: ["**"]`, so a changed root file doesn't make the plan `full`. `fullBranches` is empty, so a pull request into `main` plans by its changes.

[scripts/graph-trial.mjs](../../../scripts/graph-trial.mjs) is the harness. It isn't in the package, and CI doesn't run it, since it needs a token and the network. It never runs a repository's code. It reads git objects from a bare repository holding only the two commits, fetched with hooks off, and the adapters read manifests as text.

- [cases.json](cases.json) lists the cases: the repository, the exact base and head commits, the adapters, and what each covers.
- [results.json](results.json) holds everything recorded for each case: the config and its digest, the changed files, each graph's digest, component and unknown counts, the plans and selected jobs, the parity, and the cost of the API reads.
- [burst.json](burst.json) holds the concurrent-demand run.
- [faults.json](faults.json) holds the fault run: one case read under the provisional limits with a budget too small, a deadline too short, and an injected network failure ("Faults", below).

## Results

**16 of 16 cases are equal**: for each one, the graph read through the API has the planner's digest (components, edges and unknowns, sha256 over the canonical JSON), and the two plans select the same jobs. No case mismatched. Every one of the 1443 requests in the run recorded here answered 200.

| Case | Repository | Covers | Base → head | Changed files | Components | Unknown | Graph digest | Jobs selected | Parity |
| --- | --- | --- | --- | ---: | ---: | ---: | --- | --- | --- |
| cobra | spf13/cobra | small single-language | `ad460ea8f249` → `adbc8813901b` | 3 | 1 | 0 | `135a6b902877` | impact: 1 of 2 | equal |
| requests | psf/requests | small single-language | `611c6162cbc4` → `3c7baaa05ab4` | 2 | 1 | 0 | `b3cb1b49ae9a` | impact: 1 of 2 | equal |
| vite | vitejs/vite | JavaScript/TypeScript monorepo | `14c73999a67c` → `b0fee6802283` | 2 | 248 | 2 | `d5ee83fa4688` | full: 61 of 61 | equal |
| vite-rename | vitejs/vite | JavaScript/TypeScript monorepo; component rename | `085a0ab704bf` → `3dcf7bd9418e` | 15 | 230 | 2 | `b461cb3addea` | full: 61 of 61 | equal |
| babel-add | babel/babel | JavaScript/TypeScript monorepo; component addition | `3d2976372beb` → `df953746867b` | 168 | 166 | 0 | `cc3e2ac001b3` | impact: 53 of 61 | equal |
| babel-remove | babel/babel | JavaScript/TypeScript monorepo; component removal | `06cd2d235222` → `3035a9242af1` | 32 | 168 | 0 | `31e17313d200` | impact: 49 of 61 | equal |
| babel-rename | babel/babel | JavaScript/TypeScript monorepo; component rename | `0c51d8f213c9` → `f3fca5945dcf` | 239 | 174 | 0 | `bc2ea32e2ac1` | impact: 50 of 61 | equal |
| turborepo-rename | vercel/turborepo | mixed-language component graph; component rename | `1dead3cc9d42` → `f81062f6a99d` | 155 | 21 | 1 | `a6bfd7ba976d` | full: 22 of 22 | equal |
| turborepo-add | vercel/turborepo | mixed-language component graph; component addition | `84f0773c3fa6` → `62d4d9719671` | 24 | 22 | 1 | `e63d11483c1d` | full: 23 of 23 | equal |
| turborepo-rename-app | vercel/turborepo | mixed-language component graph; component rename | `3d69e42f5b1f` → `0a01c2ded74e` | 170 | 22 | 1 | `2b064d735618` | full: 22 of 22 | equal |
| arrow | apache/arrow | mixed-language component graph; submodules | `a130249e5e95` → `d5c9f8313f76` | 1 | 0 | 1 | `ce3506c9cbb7` | full: 1 of 1 | equal |
| kubernetes | kubernetes/kubernetes | large repository | `c92a66da9306` → `4738781fff52` | 2 | 36 | 0 | `5b86855c6ffa` | impact: 1 of 37 | equal |
| rust | rust-lang/rust | large repository; truncated recursive tree; submodules | `75a3786afbc9` → `16311efcb3be` | 577 | 126 | 4 | `c1295dc539f4` | full: 61 of 61 | equal |
| linux | torvalds/linux | large repository; truncated recursive tree | `95c201c4d3b7` → `19cc08c1a6a6` | 3 | 0 | 0 | `d9a98721a6cf` | impact: 1 of 1 | equal |
| definitelytyped | DefinitelyTyped/DefinitelyTyped | large repository; budget | `9b06ed7f0e73` → `8541299bc765` | 6 | 1 | 1 | `813fc79f41a9` | full: 2 of 2 | equal |
| ci-kit | alipajand/ci-kit | missing manifest; malformed manifest; oversized manifest; symbolic link; component addition | `2123674abb30` → `7ba666a36bbe` | 28 | 4 | 7 | `b8c1c652e7fe` | full: 5 of 5 | equal |

Graph digests are shortened here; [results.json](results.json) has them whole, with each case's config, config digest and the jobs each side selected.

The cases plan by impact where nothing unknown is reached (cobra, requests, babel-add, babel-remove, babel-rename, kubernetes, linux): babel's selections differ from case to case and match on both sides. The others plan `full` because a change reaches a manifest ci-kit can't read, and the reconstruction finds the same unknowns as the planner, reason for reason:

- vite: the member pattern "packages/**/__tests__/**" isn't one ci-kit reads; not valid JSON
- vite-rename: the member pattern "packages/**/__tests__/**" isn't one ci-kit reads; not valid JSON
- turborepo-rename: not TOML ci-kit can read
- turborepo-add: not TOML ci-kit can read
- turborepo-rename-app: not TOML ci-kit can read
- arrow: not YAML ci-kit can read (line 307: a quoted scalar that isn't closed on its line)
- rust: not TOML ci-kit can read
- definitelytyped: "types/**": a ** pattern matches more than 1000 directories
- ci-kit: the require block isn't closed; no go.mod where a use or replace points; no package.json where a workspace or the config's include names; unreadable: test/fixtures/graph-trial/node/aliased/package.json is or passes through a symbolic link; not valid JSON

What each category exercised:

- **Small single-language repositories** (cobra, requests): one Go module and one Python package; the changes reach no component.
- **JavaScript/TypeScript monorepos** (vite, babel): pnpm and Yarn workspaces with 166 to 248 components, a member pattern ci-kit doesn't read, and a `package.json` that isn't valid JSON (a UTF-8 BOM fixture in vite).
- **Mixed-language component graphs** (turborepo, arrow): Rust crates and Node packages with `crossEcosystemEdges` on, and arrow with eight adapters on (Go, Rust, JVM, .NET, Ruby, Python, Node and Docker), where none finds a component from the root's manifests and the Compose file is one ci-kit can't read.
- **Large repositories with truncated recursive trees** (rust, linux): GitHub truncated both commits' recursive listings, so the reconstruction read the root tree by its SHA and then one tree at a time (159 trees for rust). kubernetes and DefinitelyTyped are large but weren't truncated; DefinitelyTyped's `types/**` workspace pattern meets the planner's 1,000-directory limit on both sides.
- **Component additions, removals and renames**: babel adds a plugin package, removes three, and renames one; vite renames a playground package; turborepo renames a crate and an app, and adds a package.
- **Submodules**: rust and arrow have them. Nothing below a gitlink is read on either side.
- **Missing, malformed and oversized manifests, and symbolic links**: real ones are in the table above (invalid JSON, TOML and YAML ci-kit can't read). The rest is in this repository's own fixture, [test/fixtures/graph-trial](../../../test/fixtures/graph-trial/README.md), read through the API at the pushed commit that adds it (the `ci-kit` case, equal like the rest): a `package.json` that isn't JSON, a directory with no manifest, a 1.05 MB manifest over the checkout reader's 1 MiB, a symbolic link to a package, a `go.mod` that doesn't parse, and a directory with no `go.mod`.

One failure was seen live. In an earlier run of the same cases, the first request for vite failed with a socket error (`UND_ERR_SOCKET`), and the reconstruction required every job (61 of 61), as it must: [observed-failure.json](observed-failure.json). The case is equal when rerun. Another run that session failed the same way.

## Cost

| Case | Requests (trees + blobs) | Answered from the cache | Hit rate | Bytes | Largest answer | Latency p50 / p95 / max | Wall time | Rate limit used |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| cobra | 3 (2 + 1) | 1 | 25% | 33 KiB | 16 KiB | 271 / 401 / 401 ms | 0.9 s | 3 |
| requests | 3 (2 + 1) | 1 | 25% | 72 KiB | 34 KiB | 298 / 391 / 391 ms | 1.0 s | 3 |
| vite | 254 (2 + 252) | 258 | 50% | 2.1 MiB | 960 KiB | 235 / 323 / 837 ms | 62.9 s | 256 |
| vite-rename | 236 (2 + 234) | 236 | 50% | 1.8 MiB | 848 KiB | 266 / 355 / 2878 ms | 67.5 s | 254 |
| babel-add | 171 (2 + 169) | 162 | 49% | 24.0 MiB | 11.8 MiB | 268 / 352 / 1371 ms | 49.1 s | 177 |
| babel-remove | 172 (2 + 170) | 163 | 49% | 22.8 MiB | 11.2 MiB | 256 / 372 / 1576 ms | 48.5 s | 202 |
| babel-rename | 178 (2 + 176) | 170 | 49% | 26.8 MiB | 13.1 MiB | 259 / 367 / 1354 ms | 50.0 s | 197 |
| turborepo-rename | 26 (2 + 24) | 22 | 46% | 4.2 MiB | 2.1 MiB | 300 / 682 / 684 ms | 8.5 s | 38 |
| turborepo-add | 26 (2 + 24) | 23 | 47% | 7.7 MiB | 3.8 MiB | 304 / 661 / 725 ms | 8.8 s | 27 |
| turborepo-rename-app | 25 (2 + 23) | 23 | 48% | 4.1 MiB | 2.0 MiB | 332 / 609 / 633 ms | 8.8 s | 29 |
| arrow | 3 (2 + 1) | 1 | 25% | 2.8 MiB | 1.3 MiB | 386 / 591 / 591 ms | 1.3 s | 3 |
| kubernetes | 39 (2 + 37) | 37 | 49% | 20.2 MiB | 10.1 MiB | 269 / 1076 / 1151 ms | 12.4 s | 41 |
| rust | 290 (159 + 131) | 244 | 46% | 31.9 MiB | 15.8 MiB | 259 / 332 / 1698 ms | 80.2 s | 300 |
| linux | 4 (4 + 0) | 0 | 0% | 33.6 MiB | 16.8 MiB | 234 / 2475 / 2475 ms | 5.4 s | 4 |
| definitelytyped | 5 (2 + 3) | 3 | 38% | 35.6 MiB | 17.8 MiB | 281 / 2191 / 2191 ms | 5.3 s | 5 |
| ci-kit | 8 (2 + 6) | 1 | 11% | 423 KiB | 213 KiB | 235 / 417 / 417 ms | 2.3 s | 9 |

"Requests" counts what reached GitHub; an answer from the cache isn't one. "Rate limit used" is GitHub's own count (`x-ratelimit-used`, per reset window), so other traffic on the same token in that window is in it too.

**Requests and bytes.** One verification reads two commits. Most made 3 to 40 requests. The largest observed was rust, with 290 requests (159 trees, 131 blobs) and 32 MiB. vite made 254 and babel about 175. Bytes are dominated by the recursive tree listings: one answer for linux or DefinitelyTyped is 17 to 18 MiB, read whole before anything else.

**Cache.** One verification has one object cache, keyed by the repository and each object's SHA. Within it, the head reuses every tree and blob it shares with the base. On every monorepo here that saved 46 to 50% of the requests: vite would have made 512 without it, and rust 534. The cache lasts for one verification only. Sharing it across runs would need storage that no pull request can write to, and this change adds none.

**Latency.** Reads are sequential, one request at a time, at a median of 230 to 390 ms. A verification's wall time is therefore close to its request count times 0.3 s: rust took 80 s and vite 63 s. The trial ran with a deadline of 120 s a commit; the provisional limits make it 120 s for the base and the head together, which at this latency binds near 400 requests, about where the 400-request graph budget does. rust (80 s) and vite (63 s) fit in both. A verification that reaches either requires every job.

**The primary rate limit.** The trial ran on a user's OAuth token (5,000 requests an hour, the `core` resource the git database endpoints count against). The verifier runs as a GitHub App installation, which this trial didn't have. Per GitHub's documentation, an installation gets at least 5,000 requests an hour, rising with the organization's repositories and users to 12,500, and 15,000 on GitHub Enterprise Cloud. A reconstruction starts only while at least the quota floor is left (1,000 requests or 20% of the limit, the larger; [docs/VERIFIER.md](../../VERIFIER.md), criterion 17). The floor is checked once, at the start, so these figures count verifications one after another, each starting above it. At 5,000 an hour the floor is 1,000, which leaves 4,000: 13 verifications an hour of the largest observed (rust's 290 requests) or 15 of vite's size (254 requests), not counting the rest of the verifier's own reads (the run, its jobs, the pull request, the workflow and config). Under the provisional budget the acceptance decision set since, it is 10 verifications an hour that spend their whole graph budget (400 requests), or 8 that spend all 500. At 12,500 an hour the floor is 2,500, which leaves 10,000 (39 of vite's size, 25 at 400, 20 at 500), and at 15,000 it is 3,000, which leaves 12,000 (47, 30, 24). One more verification can start just above the floor and spend below it, by at most its own 500 requests. Verifications that start together can each do that, so concurrent demand can take the quota further below the floor ([docs/VERIFIER.md](../../VERIFIER.md), "Concurrency: the evaluation"). Anything else that uses the installation's quota in the same hour comes out of the same share. At the trial's experimental ceiling (600 a commit, 1,200 a verification) it would have been 3 an hour at 5,000. These figures supersede the ones recorded with the acceptance decisions (about 19 of vite's size, 12 and 10 under the provisional budget), which divided the whole 5,000 and left out the floor. With one reconstruction at a time per installation, if that is enforced ([docs/VERIFIER.md](../../VERIFIER.md), "Concurrency: the evaluation"), time bounds them too: at most 30 an hour that each run to the 120-second deadline, or about 57 of vite's 63 s.

**Concurrent demand and secondary limits.** GitHub's secondary limits allow at most 100 concurrent requests and 900 points a minute on the REST API, where a GET is one point. [burst.json](burst.json) ran four vite reconstructions at once: 1,016 requests in 75.6 s, about 807 a minute. All of them answered 200, all four graphs had the same digest, and no secondary limit was met. Since each verification is sequential, concurrency stays low. Instead, about four large verifications at once per installation reach the per-minute limit, and a fifth would likely pass it. The trial didn't exceed the limit on purpose, since it ran on a person's token. A 403 or 429, primary or secondary, requires every job. It isn't retried. Tests cover this ("bounded cost (#26)" in [test/verify-graph.test.mjs](../../../test/verify-graph.test.mjs)), not a live limit.

**Failures.** Two of the trial's runs had a request fail with a network error (`fetch failed`, `UND_ERR_SOCKET`). Each time, the reconstruction required every job. A failure like this costs a full run, never coverage. The retry policy decided since tries such a read once more, within the same budget and deadline, and requires every job when the retry fails too.

## Faults

[faults.json](faults.json) reads turborepo-rename (a mixed-language graph, 26 requests) through the real API with the provisional limits and the retry policy (`GRAPH_LIMITS`, `VERIFIER_LIMITS`), four times, each with one thing made to fail. The harness wraps the real API's `get` to count the requests started (attempts), answered (an HTTP status came back) and cancelled, waits 3 s after the reconstruction returns, and checks that nothing more starts or settles.

| Run | What failed | Outcome | Attempts | Answered | Cancelled | Started or in flight after return |
| --- | --- | --- | --- | --- | --- | --- |
| budget | a graph budget of 20 requests | stopped: "would take more than 20 API requests" | 20 | 20 | 0 | 0 |
| deadline | a deadline of 2,000 ms | stopped at 2,010 ms: "took more than 2000 ms" | 5 | 4 | 1 | 0 |
| retried | a network failure injected into the 5th request | completed, the planner's digest; `retries: 1`, `requests: 27` | 27 | 26 | 0 | 0 |
| retryFailed | the 5th request and its retry | stopped: the retry's failure | 6 | 4 | 0 | 0 |

The graph budget is taken before a request is sent, so the 21st was never sent. The deadline aborted the one request in flight, recorded with status 0 and no bytes, and none followed. The retry was one more request on the same budget: 27 attempts for 26 answers, and the graph equal to the planner's. A retry that also failed stopped the reconstruction, and the verifier then requires every job. The faults are injected; the trial didn't wait for a real network failure.

## Scope

What these 16 cases establish, and what they don't. They are preliminary acceptance evidence ([#94](https://github.com/alipajand/ci-kit/pull/94)).

- **They establish** that, for these commit pairs, the graphs read through GitHub's real git database API equal the planner's, and the plans select the same jobs; and the cost of those reads on a user's OAuth token.
- **They ran under the earlier limits**: 600 requests and 120 s for each commit. Every case's total for both commits (at most 290) fits the provisional budget of 400 graph requests for a verification, and every case's time fits its shared 120 s.
- **The fault run adds**, on the real API with a user's token, graph-budget exhaustion, cancellation at the deadline and retry accounting ("Faults").
- **They don't cover** the protected verifier end to end (`componentGraphs` was called directly, with no run, check or verdict), scoped plans with declared cross-ecosystem edges, a GitHub App installation token, the plan job's version-skew check (the workspace-only path included), the verification's 500-request budget and its reserve, the mandatory inventory check after a graph fallback, the quota floor, or concurrent demand under one reconstruction at a time per installation. Those are covered by tests against the fake API ([docs/VERIFIER.md](../../VERIFIER.md), criteria 7 and 13 to 18) and remain for the extended trial on an authorized App installation, which has to pass before the reconstruction is turned on.

## Reproducing it

The cases need only public repositories. Fetch each case's two commits into a bare repository, then run the harness with a token that can read them:

<!-- doctest: skip network: fetches public repositories and reads GitHub's API -->
```bash
repos="$HOME/graph-trial-repos"
mkdir -p "$repos"
node -e 'for (const c of require("./docs/evidence/graph-trial/cases.json")) console.log(c.repository, c.base, c.head)' |
  while read -r repo base head; do
    dir="$repos/${repo%%/*}__${repo#*/}.git"
    [ -d "$dir" ] || git init -q --bare "$dir"
    git -C "$dir" -c core.hooksPath=/dev/null fetch -q --depth=1 --no-tags "https://github.com/$repo" "$base" "$head"
  done
GITHUB_TOKEN="$(gh auth token)" node scripts/graph-trial.mjs \
  --cases docs/evidence/graph-trial/cases.json --repos "$repos" --out results.json
```

`--only <id,…>` reruns some cases and keeps the others' results from `--out`. `--burst <id> --concurrency <n>` runs one case's reconstruction `n` times at once and prints what that demand met. `--faults <id>` runs one case under each injected fault and prints [faults.json](faults.json)'s shape.
