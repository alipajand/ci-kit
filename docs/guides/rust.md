# Rust: jobs by crate

How to select jobs by component in a Cargo workspace. Every sample here runs in CI (`test/docs.test.mjs`): the repository is written to disk and committed, and each explanation is printed by this checkout's `ci-kit explain`, which plans with the same planner and adapters as the plan action. The [polyglot guide](ecosystems.md) covers configs with several ecosystems, and [ECOSYSTEMS.md](../ECOSYSTEMS.md) is the reference for what the `rust` adapter reads and what makes its graph unknown.

## The repository

A Cargo workspace: a core crate, a crate that depends on it by `path`, and a server binary that depends on that one.

<!-- doctest: repo -->
```json
{
  "Cargo.toml": "[workspace]\nmembers = [\"crates/*\", \"apps/server\"]\nresolver = \"2\"\n",
  "crates/core/Cargo.toml": "[package]\nname = \"shop-core\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
  "crates/core/src/lib.rs": "pub fn total() -> u32 { 0 }\n",
  "crates/proto/Cargo.toml": "[package]\nname = \"shop-proto\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\nshop-core = { path = \"../core\" }\n",
  "crates/proto/src/lib.rs": "pub use shop_core::total;\n",
  "apps/server/Cargo.toml": "[package]\nname = \"server\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[dependencies]\nshop-proto = { path = \"../../crates/proto\" }\n",
  "apps/server/src/main.rs": "fn main() {}\n"
}
```

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "components": ["rust"],
  "jobs": {
    "test-core": { "workspaces": ["shop-core"] },
    "test-proto": { "workspaces": ["shop-proto"] },
    "test-server": { "workspaces": ["server"] }
  }
}
```

- `rust` reads the root `Cargo.toml`: its `[workspace] members` (globs, minus `exclude`) and every crate a `path` dependency, `[workspace.dependencies]` path, `[patch]` or `[replace]` reaches.
- A crate is named by its `[package] name`. A dependency in `[dependencies]`, `[dev-dependencies]` or `[build-dependencies]` (also under `[target.<cfg>]`) that names another crate is an edge; case, `-` and `_` are ignored, and a `package` rename is followed.
- A nested `[workspace]` inside a crate, or `members` written as a table, is unknown: the plan runs every job rather than guess.

## Why a path selects what it does

`ci-kit explain <path>` simulates a pull request that changes only that path. It reads the graph from git, so the first sample commits the repository; `tail` drops the first line, which names the commit.

A change to `shop-core` affects every component that depends on it, directly or through another:

<!-- doctest: run -->
```bash
git init -q && git add -A && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m init
ci-kit explain crates/core/src/lib.rs | tail -n +2
```

<!-- doctest: output -->
```text
owner shop-core: rust component at crates/core (crates/core/Cargo.toml)
mode impact: affects server, shop-core, shop-proto
affected server: depends on shop-proto (build, manifest edge, apps/server/Cargo.toml:7); chain shop-core → shop-proto → server
affected shop-core: owns crates/core/src/lib.rs
affected shop-proto: depends on shop-core (build, manifest edge, crates/proto/Cargo.toml:7); chain shop-core → shop-proto
job test-core: runs (affected workspace(s) shop-core)
job test-proto: runs (affected workspace(s) shop-proto)
job test-server: runs (affected workspace(s) server)
```

A change to a component nothing depends on affects only that component:

<!-- doctest: run -->
```bash
ci-kit explain apps/server/src/main.rs | tail -n +2
```

<!-- doctest: output -->
```text
owner server: rust component at apps/server (apps/server/Cargo.toml)
mode impact: affects server
affected server: owns apps/server/src/main.rs
job test-core: skipped (nothing it selects changed)
job test-proto: skipped (nothing it selects changed)
job test-server: runs (affected workspace(s) server)
```

## The protected verifier

The protected verifier doesn't reconstruct component graphs yet ([#26](https://github.com/alipajand/ci-kit/issues/26)). When the base's config sets `components`, it requires every job, so run every job on the branches it protects (`fullBranches` or a `fullLabels` label).
