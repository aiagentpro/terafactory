# AGENTS.md — conventions for this repository

This is the local-first TODO sync engine described in `PRD.md`. Any coding
agent working here follows these conventions.

## Code

- TypeScript in strict mode (`tsconfig.json`); no `any`, no `@ts-ignore`.
- ES modules; import local files with their `.ts` extension.
- Source in `src/`, one concern per file; tests in `test/<name>.test.ts`.
- Pure functions where possible. Clocks and id generators are injected
  (see `src/operation.ts`) so tests are deterministic.
- No new runtime dependencies. Node's standard library is enough for v1.

## Tests

- `npm test` runs the suite with Node's test runner; `npm run typecheck`
  runs the compiler. Both must pass before you stop.
- Every acceptance criterion in the ticket or in `PRD.md` that the change
  touches gets a test named after it (for example `AC-2`).

## Scope

- Build only what the ticket asks. If the ticket needs something from
  another ticket, implement the smallest piece you need and say so in your
  final message.
