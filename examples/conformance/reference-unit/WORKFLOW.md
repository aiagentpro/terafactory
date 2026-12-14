---
tracker:
  path: kanban.md
  active_states: [Ready]
---
You are working on {{ issue.identifier }}: {{ issue.title }}.

This is a small JavaScript package with no dependencies. `npm test` runs
`node --test`.

1. Read the failing test in `test/` and the source in `src/`.
2. Change `src/` only, so that `npm test` passes. Do not edit the tests.
3. Run `npm test` and confirm it passes, then stop.
