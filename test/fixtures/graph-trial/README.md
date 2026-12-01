# Real-API trial fixture (#26)

Manifests the component-graph trial ([scripts/graph-trial.mjs](../../../scripts/graph-trial.mjs)) reads through GitHub's git database API at a pushed commit of this repository, with `include` patterns that point the node and go adapters here. Each directory is a case a reader has to answer the way the planner does:

- `node/ok`, `node/dep`: valid packages, `dep` depending on `ok`.
- `node/broken`: a `package.json` that isn't valid JSON.
- `node/missing`: a directory the pattern names, with no `package.json`.
- `node/huge`: a valid `package.json` larger than the 1 MiB a checkout reader reads.
- `node/aliased`: a symbolic link to `node/ok`.
- `go/a`: a module that replaces `b` with `../b`; `go/b`: a `go.mod` that doesn't parse; `go/c`: no `go.mod`.

Nothing here is run. The trial's results are in [docs/evidence/graph-trial](../../../docs/evidence/graph-trial/README.md).
