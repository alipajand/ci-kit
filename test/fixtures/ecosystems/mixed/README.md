# Mixed-language fixture

One repository across four ecosystems, for the cross-language graph (`src/graph.mjs`, #19):

- `libs/common` and `services/api` are Go modules in one `go.work`; the api requires `common`.
- `compose.yaml` builds the `api` image from `services/api/Dockerfile`, with the repository root as its context, so the image reads both Go modules.
- `infra/lambda` is a Terraform module that runs the image as a Lambda function and calls `infra/network`. Nothing in its files names the image, so the config declares the edge (`runtime`).
- `web/client` is a node package generated from `services/api/openapi.yaml` (a declared `generated` edge), and `web/app` depends on it.

`mixed.graph.json`, beside this directory, is the golden graph: what `readGraph` reads here.
