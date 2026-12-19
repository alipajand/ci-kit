# Terraform and OpenTofu: jobs by module

How to select jobs by component in Terraform modules. Every sample here runs in CI (`test/docs.test.mjs`): the repository is written to disk and committed, and each explanation is printed by this checkout's `ci-kit explain`, which plans with the same planner and adapters as the plan action. The [polyglot guide](ecosystems.md) covers configs with several ecosystems, and [ECOSYSTEMS.md](../ECOSYSTEMS.md) is the reference for what the `terraform` adapter reads and what makes its graph unknown.

## The repository

A root module that calls two local modules, one of which calls the other, and a separate stack found through `include`.

<!-- doctest: repo -->
```json
{
  "main.tf": "module \"network\" {\n  source = \"./modules/network\"\n}\n\nmodule \"app\" {\n  source = \"./modules/app\"\n}\n",
  "modules/network/main.tf": "variable \"cidr\" {\n  default = \"10.0.0.0/16\"\n}\n",
  "modules/app/main.tf": "module \"subnet\" {\n  source = \"../network\"\n}\n",
  "stacks/dns/main.tf": "variable \"zone\" {\n  default = \"example.com\"\n}\n"
}
```

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "components": [{ "adapter": "terraform", "include": ["stacks/*"] }],
  "jobs": {
    "plan-root": { "workspaces": ["."] },
    "plan-network": { "workspaces": ["modules/network"] },
    "plan-app": { "workspaces": ["modules/app"] },
    "plan-dns": { "workspaces": ["stacks/dns"] }
  }
}
```

- `terraform` reads the root module, each `include` directory, and every module a local `module` `source` (`./x`, `../x`) reaches. A module is a directory with `.tf` or `.tofu` files, and is named by its directory (`.` at the root). It tokenizes HCL and never runs `terraform init`.
- A local `source` is an edge, and so is a path a module reads outside its own directory (`${path.module}/..`, a file function's relative argument). A registry, git or HTTP `source` is outside the repository: no edge.
- A `source` that isn't one string literal, a `.tf.json` file or a file function whose path ci-kit can't read is unknown.

## Why a path selects what it does

`ci-kit explain <path>` simulates a pull request that changes only that path. It reads the graph from git, so the first sample commits the repository; `tail` drops the first line, which names the commit.

A change to `modules/network` affects every component that depends on it, directly or through another:

<!-- doctest: run -->
```bash
git init -q && git add -A && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m init
ci-kit explain modules/network/main.tf | tail -n +2
```

<!-- doctest: output -->
```text
owner modules/network: terraform component at modules/network (modules/network/main.tf)
mode impact: affects ., modules/app, modules/network
affected .: depends on modules/network (build, manifest edge, main.tf); chain modules/network → .
affected modules/app: depends on modules/network (build, manifest edge, modules/app/main.tf); chain modules/network → modules/app
affected modules/network: owns modules/network/main.tf
job plan-root: runs (affected workspace(s) .)
job plan-network: runs (affected workspace(s) modules/network)
job plan-app: runs (affected workspace(s) modules/app)
job plan-dns: skipped (nothing it selects changed)
```

A change to a component nothing depends on affects only that component:

<!-- doctest: run -->
```bash
ci-kit explain stacks/dns/main.tf | tail -n +2
```

<!-- doctest: output -->
```text
owner stacks/dns: terraform component at stacks/dns (stacks/dns/main.tf)
mode impact: affects stacks/dns
affected stacks/dns: owns stacks/dns/main.tf
job plan-root: skipped (nothing it selects changed)
job plan-network: skipped (nothing it selects changed)
job plan-app: skipped (nothing it selects changed)
job plan-dns: runs (affected workspace(s) stacks/dns)
```

## The protected verifier

The protected verifier doesn't reconstruct component graphs yet ([#26](https://github.com/alipajand/ci-kit/issues/26)). When the base's config sets `components`, it requires every job, so run every job on the branches it protects (`fullBranches` or a `fullLabels` label).
