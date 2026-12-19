## What and why

<!-- What changes, and the problem it solves. Link the issue if there is one. -->

## Checks

- [ ] `npm test` passes
- [ ] `node bin/ci-kit.mjs lint` is clean, plus actionlint and zizmor if a workflow or template changed
- [ ] The docs that own the behavior (README, docs/CONFIGURATION.md, docs/ACTIONS.md, docs/CLI.md), RULES.md, templates and CHANGELOG.md updated where it changed
- [ ] Nothing here can make CI result pass when a required job didn't run
