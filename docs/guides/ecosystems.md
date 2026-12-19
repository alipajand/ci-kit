# Polyglot repositories: jobs by component

Outside JavaScript, ci-kit reads a repository's component graph from its own manifests: Go modules, Python projects, Rust crates, JVM and .NET projects, Ruby gems, Docker images and Terraform modules. The config's `components` key turns an ecosystem's adapter on, and a job selects components by name in its `workspaces` list, as it selects JavaScript workspaces. A change to a component affects it and every component that depends on it, across ecosystems when you ask for that.

Every sample here runs in CI (`test/docs.test.mjs`): the repository below is written to disk and committed, and each explanation is printed by this checkout's `ci-kit explain`, which plans with the same planner and adapters as the plan action. [ECOSYSTEMS.md](../ECOSYSTEMS.md) is the reference: what each adapter reads, the edge kinds, the compatibility matrix and what makes a graph unknown.

## The repository

A Go library and a Go service in one `go.work`, the service's container image, and a Python tool that isn't in any workspace:

<!-- doctest: repo -->
```json
{
  "go.work": "go 1.22\n\nuse (\n\t./libs/money\n\t./services/api\n)\n",
  "libs/money/go.mod": "module example.com/shop/money\n\ngo 1.22\n",
  "libs/money/round.go": "package money\n",
  "services/api/go.mod": "module example.com/shop/api\n\ngo 1.22\n\nrequire example.com/shop/money v0.0.0\n",
  "services/api/main.go": "package main\n",
  "services/api/Dockerfile": "FROM golang:1.22\nCOPY . /src\nRUN go build -o /api .\n",
  "tools/report/pyproject.toml": "[project]\nname = \"report\"\nversion = \"0.1.0\"\n"
}
```

## The config

<!-- doctest: config -->
```json
{
  "version": 1,
  "components": ["go", { "adapter": "python", "include": ["tools/*"] }, { "adapter": "docker", "include": ["services/api"] }],
  "crossEcosystemEdges": true,
  "jobs": {
    "test-money": { "workspaces": ["example.com/shop/money"] },
    "test-api": { "workspaces": ["example.com/shop/api"] },
    "image-api": { "workspaces": ["api"] },
    "test-report": { "workspaces": ["report"] }
  }
}
```

- `go` reads `go.work` (or a lone `go.mod`): each module is a component named by its module path, and a `require` of another module in the workspace is an edge.
- `python` finds projects through a workspace manifest; `include` adds directories no manifest lists, here `tools/report`. Its name is the project's `name`.
- `docker` finds images in Compose files, or in a directory an `include` pattern names that holds a `Dockerfile`, named by the directory: `api`.
- `crossEcosystemEdges` lets an image depend on the components of other ecosystems its build reads. It is off by default.

Each adapter may be listed once, and each entry is an id or `{ "adapter": "<id>", "include": [patterns] }`. The other ids are `node`, `rust`, `jvm`, `dotnet`, `ruby` and `terraform`: each one's manifests and limits are in [ECOSYSTEMS.md](../ECOSYSTEMS.md#compatibility-matrix).

## Why a path selects what it does

`ci-kit explain <path>` simulates a pull request that changes only that path, at `HEAD`, and prints who owns it, the chain of edges to each dependent, with each edge's kind, source and file, and the jobs it selects. It reads the graph from git, so the sample first commits the repository; `tail` drops the first line, which names the commit.

A change to the library affects the service that requires it, then the image that builds the service:

<!-- doctest: run -->
```bash
git init -q && git add -A && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m init
ci-kit explain libs/money/round.go | tail -n +2
```

<!-- doctest: output -->
```text
owner example.com/shop/money: go component at libs/money (libs/money/go.mod)
mode impact: affects api, example.com/shop/api, example.com/shop/money
affected api: depends on example.com/shop/api (build, derived edge, services/api/Dockerfile); chain example.com/shop/money → example.com/shop/api → api
affected example.com/shop/api: depends on example.com/shop/money (build, manifest edge, services/api/go.mod:5); chain example.com/shop/money → example.com/shop/api
affected example.com/shop/money: owns libs/money/round.go
job test-money: runs (affected workspace(s) example.com/shop/money)
job test-api: runs (affected workspace(s) example.com/shop/api)
job image-api: runs (affected workspace(s) api)
job test-report: skipped (nothing it selects changed)
```

The `api` edge is `derived`: the image reads the service's directory. Without `crossEcosystemEdges`, `image-api` would run only for changes inside the image's own build context.

A change to the Python tool affects only the tool:

<!-- doctest: run -->
```bash
ci-kit explain tools/report/pyproject.toml | tail -n +2
```

<!-- doctest: output -->
```text
owner report: python component at tools/report (tools/report/pyproject.toml)
mode impact: affects report
affected report: owns tools/report/pyproject.toml
job test-money: skipped (nothing it selects changed)
job test-api: skipped (nothing it selects changed)
job image-api: skipped (nothing it selects changed)
job test-report: runs (affected workspace(s) report)
```

## What ci-kit can't read, it doesn't guess

A file no component, workspace input or job path claims plans `full`: every job runs. So does a manifest an adapter can't read completely, such as a Dockerfile instruction ci-kit doesn't know, when the change reaches it: a changed file in its directory, or a change that affects any component of its ecosystem, since the unknown component's dependencies aren't known either. A change elsewhere plans as usual ([ECOSYSTEMS.md](../ECOSYSTEMS.md)). Under one config, a pull request's manifests can add impact but never remove it: on a pull request the plan reads each adapter's graph at the base and at the head, and uses the owners and dependents from both. The config itself is another matter: with the default `config-source: workspace` the plan reads the pull request's own config, which could drop an adapter or add `noImpact` paths. Use `config-source: base` so the base branch's config decides ([Trusted config](trusted-config.md)).

<!-- doctest: run -->
```bash
printf 'notes\n' > NOTES.txt && git add NOTES.txt && git -c user.name=me -c user.email=me@example.com -c commit.gpgsign=false commit -q --no-verify -m notes
ci-kit explain NOTES.txt | tail -n +2
```

<!-- doctest: output -->
```text
owner: none (no workspace or component owns it)
mode full: outside any mapped path: NOTES.txt
unplaced NOTES.txt: no workspace, input or job path, so the plan runs every job
job test-money: runs (the plan is full: outside any mapped path: NOTES.txt)
job test-api: runs (the plan is full: outside any mapped path: NOTES.txt)
job image-api: runs (the plan is full: outside any mapped path: NOTES.txt)
job test-report: runs (the plan is full: outside any mapped path: NOTES.txt)
```

List such files in `noImpact` when they can't affect any job.

## The protected verifier

The protected verifier doesn't reconstruct component graphs yet ([#26](https://github.com/alipajand/ci-kit/issues/26)). When the base's config sets `components` or `crossEcosystemEdges`, it requires every job, so run every job on the branches it protects (`fullBranches` or a `fullLabels` label). See the [README](../../README.md) and [TRUST_MODEL.md](../TRUST_MODEL.md).
