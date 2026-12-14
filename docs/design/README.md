# Design documents

Designs for roadmap items that aren't implemented yet. A design here describes a proposal, not ci-kit's behavior. [README.md](../../README.md), [docs/CLI.md](../CLI.md) and [docs/TRUST_MODEL.md](../TRUST_MODEL.md) describe what ci-kit does today.

| Design | Issue | Target | Status |
| --- | --- | --- | --- |
| [R15: Agent capability and authorization engine](R15-agent-capability-engine.md) | [#28](https://github.com/alipajand/ci-kit/issues/28) | v1.8.0, optional extension | Owner decisions recorded; stages 2 and 3 (the taxonomy, the grants file and the scope language), the evaluator and `ci-kit agent authorize` implemented; `ci-kit agent check` implemented as an optional, read-only audit (its creation and opening baselines stay `unknown` until the retention assumptions are accepted); pre-write revalidation and acknowledgement recovery implemented as a decision with no writer (no remote agent write is enabled) |
| [R14: AI contribution planning](R14-ai-contribution-planning.md) | [#27](https://github.com/alipajand/ci-kit/issues/27) | v1.8.0, optional extension | Owner decisions recorded; the verification requirement, the contract, `agent plan`, `--check` and the findings importers implemented; R16 ([#29](https://github.com/alipajand/ci-kit/issues/29), unreleased) consumes the contract with `agent draft` (local drafts) and `agent publish` (checks, then a refusal: remote publication is disabled) |

Both follow the invariants in [ROADMAP.md](../../ROADMAP.md): the planner stays deterministic, the result judge stays fail-closed, published 1.x interfaces keep working, the core has no runtime dependencies, and no LLM is needed for normal CI.

R15 owns the shared taxonomy (contribution kinds, capabilities, hard denies, path classes and the restricted scope language) and doesn't depend on R14. R14 depends on R15's taxonomy and its `authorize` evaluator.

## Implementation sequence (v1.8.0)

Each stage is its own small draft pull request, with signed and signed-off commits and the verification AGENTS.md requires.

1. Merge the design.
2. The shared contribution-kind and capability taxonomy, with the hard-denied capability definitions (R15).
3. The grants schema and its trusted loader (R15).
4. The pure evaluator and `ci-kit agent authorize` (R15).
5. `ci-kit agent check` (R15) and contribution planning, `ci-kit agent plan` (R14), in parallel.
6. Actual-diff validation: every changed object's old and new paths, the scope, and the verification union (R14, R15).
7. The governance checks in `policy check` (R15) and the findings importers (R14).
8. Adversarial, property, compatibility and hosted acceptance tests.
9. A signed draft v1.8.0 release pull request.

## Acceptance requirements

Tests to be written. Each design maps its tests to these:

- Hard denies can't be enabled by any grant.
- Unknown or malformed input denies.
- Scope widening is rejected.
- A pull request's own grants changes can't authorize that pull request.
- A revoked grant can't authorize.
- Untrusted input never reduces verification.
- Contracts are deterministic.
- Existing actions are independent of agent functionality.
- No model is needed for deterministic decisions.
- All published 1.x contracts are preserved.

## Not authorized by these designs

Activating the protected verifier, provisioning a GitHub App, any ruleset bypass, publishing to npm or the Marketplace, and creating or moving tags. Each stays a separate decision of the owner's.
