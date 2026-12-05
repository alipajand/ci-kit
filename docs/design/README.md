# Design documents

Designs for roadmap items that aren't implemented yet. A design here describes a proposal, not ci-kit's behavior: [README.md](../../README.md), [docs/CLI.md](../CLI.md) and [docs/TRUST_MODEL.md](../TRUST_MODEL.md) describe what ci-kit does today.

| Design | Issue | Target | Status |
| --- | --- | --- | --- |
| [R14: AI contribution planning](R14-ai-contribution-planning.md) | [#27](https://github.com/alipajand/ci-kit/issues/27) | v1.8.0, optional extension | Draft, open questions for the owner |
| [R15: Agent capability and authorization engine](R15-agent-capability-engine.md) | [#28](https://github.com/alipajand/ci-kit/issues/28) | v1.8.0, optional extension | Draft, open questions for the owner |

Both follow the invariants in [ROADMAP.md](../../ROADMAP.md): the planner stays deterministic, the result judge stays fail-closed, published 1.x interfaces keep working, the core has no runtime dependencies, and no LLM is needed for normal CI.
