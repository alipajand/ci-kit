# Design documents

The designs behind ci-kit's optional agent features, with the owner's decisions recorded. Both are implemented as optional, read-only CLI commands that no action imports (1.8.0 and 1.9.0); the parts that stay off are listed below. Where a design and the code differ, [docs/CLI.md](../CLI.md), the [AI agents guide](../guides/agents.md) and [docs/TRUST_MODEL.md](../TRUST_MODEL.md) describe what ci-kit does.

| Design                                                                           | Issue                                                | Shipped                                                                                                                                                                                                                                                        | Not active                                                                                                                                                                               |
| -------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [R15: Agent capability and authorization engine](R15-agent-capability-engine.md) | [#28](https://github.com/alipajand/ci-kit/issues/28) | 1.8.0: the taxonomy, the grants file and scope language, the evaluator and `ci-kit agent authorize`, `ci-kit agent check` (an optional, read-only audit), pre-write revalidation as a decision with no writer, the governance checks in `policy check`         | Remote agent writes ([#147](https://github.com/alipajand/ci-kit/issues/147)); `agent check`'s creation and opening baselines stay `unknown` until the retention assumptions are accepted |
| [R14: AI contribution planning](R14-ai-contribution-planning.md)                 | [#27](https://github.com/alipajand/ci-kit/issues/27) | 1.8.0: the verification requirement, the contract, `agent plan` and `--check`, the findings importers; 1.9.0: every contribution kind, and R16's `agent draft` and `agent publish` consume the contract ([#29](https://github.com/alipajand/ci-kit/issues/29)) | Evidence levels 3 to 5 ([#99](https://github.com/alipajand/ci-kit/issues/99)); remote draft publication                                                                                  |

The two issues under "Not active", [#147](https://github.com/alipajand/ci-kit/issues/147) and [#99](https://github.com/alipajand/ci-kit/issues/99), were closed as not planned on 2026-12-24. [ROADMAP.md](../../ROADMAP.md#deferred) says where what each would need is kept.

Both follow the invariants in [ROADMAP.md](../../ROADMAP.md): the planner stays deterministic, the result judge stays fail-closed, published interfaces keep working, the core has no runtime dependencies, and no LLM is needed for normal CI.

R15 owns the shared taxonomy (contribution kinds, capabilities, hard denies, path classes and the restricted scope language) and doesn't depend on R14. R14 depends on R15's taxonomy and its `authorize` evaluator.

## Implementation sequence (v1.8.0)

The sequence 1.8.0 followed, kept as the record. Each stage was its own small draft pull request, with signed and signed-off commits and the verification AGENTS.md requires.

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

Each design maps its tests to these:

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
