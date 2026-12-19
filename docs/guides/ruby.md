# Ruby: jobs by gem

How to select jobs by component in Bundler path gems. Every sample here runs in CI (`test/docs.test.mjs`): the repository is written to disk and committed, and each explanation is printed by this checkout's `ci-kit explain`, which plans with the same planner and adapters as the plan action. The [polyglot guide](ecosystems.md) covers configs with several ecosystems, and [ECOSYSTEMS.md](../ECOSYSTEMS.md) is the reference for what the `ruby` adapter reads and what makes its graph unknown.

## The repository

Two gems in one repository, both listed in the root `Gemfile` with `path:`, one depending on the other.

<!-- doctest: repo -->
```json
{
  "Gemfile": "source \"https://rubygems.org\"\n\ngem \"shop-core\", path: \"gems/shop-core\"\ngem \"shop-billing\", path: \"gems/shop-billing\"\n",
  "gems/shop-core/shop-core.gemspec": "Gem::Specification.new do |spec|\n  spec.name = \"shop-core\"\n  spec.version = \"0.1.0\"\n  spec.summary = \"Core types\"\n  spec.files = Dir[\"lib/**/*.rb\"]\nend\n",
  "gems/shop-core/lib/shop/core.rb": "module Shop; end\n",
  "gems/shop-billing/shop-billing.gemspec": "Gem::Specification.new do |spec|\n  spec.name = \"shop-billing\"\n  spec.version = \"0.1.0\"\n  spec.summary = \"Billing\"\n  spec.files = Dir[\"lib/**/*.rb\"]\n  spec.add_dependency \"shop-core\"\nend\n",
  "gems/shop-billing/lib/shop/billing.rb": "require \"shop/core\"\n"
}
```

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "components": ["ruby"],
  "jobs": {
    "test-core": { "workspaces": ["shop-core"] },
    "test-billing": { "workspaces": ["shop-billing"] }
  }
}
```

- `ruby` reads the gems the root `Gemfile` (or `gems.rb`) reaches: `gem "x", path:`, `gemspec path:`, the gemspecs a `path` block offers, and the same in `eval_gemfile` files and each component's own Gemfile. It tokenizes Ruby and never runs Ruby or Bundler.
- A gem is named by its gemspec's `name`. A gemspec's `add_dependency` (runtime or development), or a Gemfile `gem`, naming another component is an edge.
- Anything that could add a dependency the tokens don't show (a name that isn't a string literal, `eval`, `Gem::Specification.load`) is unknown. The root `Gemfile`, `Gemfile.lock` and `.ruby-version` belong to no component.

## Why a path selects what it does

`ci-kit explain <path>` simulates a pull request that changes only that path. It reads the graph from git, so the first sample commits the repository; `tail` drops the first line, which names the commit.

A change to `shop-core` affects every component that depends on it, directly or through another:

<!-- doctest: run -->
```bash
git init -q && git add -A && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m init
ci-kit explain gems/shop-core/lib/shop/core.rb | tail -n +2
```

<!-- doctest: output -->
```text
owner shop-core: ruby component at gems/shop-core (gems/shop-core/shop-core.gemspec)
mode impact: affects shop-billing, shop-core
affected shop-billing: depends on shop-core (build, manifest edge, gems/shop-billing/shop-billing.gemspec:6); chain shop-core → shop-billing
affected shop-core: owns gems/shop-core/lib/shop/core.rb
job test-core: runs (affected workspace(s) shop-core)
job test-billing: runs (affected workspace(s) shop-billing)
```

A change to a component nothing depends on affects only that component:

<!-- doctest: run -->
```bash
ci-kit explain gems/shop-billing/lib/shop/billing.rb | tail -n +2
```

<!-- doctest: output -->
```text
owner shop-billing: ruby component at gems/shop-billing (gems/shop-billing/shop-billing.gemspec)
mode impact: affects shop-billing
affected shop-billing: owns gems/shop-billing/lib/shop/billing.rb
job test-core: skipped (nothing it selects changed)
job test-billing: runs (affected workspace(s) shop-billing)
```

## The protected verifier

The protected verifier doesn't reconstruct component graphs yet ([#26](https://github.com/alipajand/ci-kit/issues/26)). When the base's config sets `components`, it requires every job, so run every job on the branches it protects (`fullBranches` or a `fullLabels` label).
