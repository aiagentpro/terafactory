# AGENTS.md

For contributors, and for coding agents working on terafactory itself.
Humans own this file; agents do not edit it. For the full change rules read
`CONTRIBUTING.md`; for how the product works read `docs/concepts.md`.

## What this repository is

terafactory drives a coding agent (Codex, Claude Code, any ACP agent) on a
ticket until the change is certified and merged. It is a TypeScript
implementation of the OpenAI Symphony orchestration contract plus proof:
evidence, a signed certificate and an audit trail per change.

## Layout

- `cli/src/loop/` the loop: poll, dispatch, scheduler, publish, merge queue,
  recovery, inspection.
- `cli/src/harness/` clients for coding agents (Codex app-server, ACP).
- `cli/src/{certify,evidence,provenance}` gates, certifier, certificate, signing.
- `cli/src/{readmodel,floor}` and `floor-client/` event projection, the floor
  server and its Preact client (built into `factory/floor`).
- `cli/src/runtime/runner/` local, Docker and Kubernetes runners.
- `factory/adapters/<category>/<impl>.sh` every outside operation, one
  `CONTRACT.md` per category; `factory/schema/` typed contracts;
  `factory/guardrails.md` HALT codes and permission tiers.
- `factory/server/` the server image (`compose.local.yaml` for a local run).
- `examples/demo-spec/` the account-free reference project.
- `tests/` node:test; `tests/integration/` is gated by environment variables.

## Commands

```bash
npm ci
npx tsc --noEmit                 # typecheck
npx eslint <changed files>       # lint
node --import tsx --test tests/<area>/<file>.test.ts   # one test file
npm run ci:quick                 # typecheck, lint and the tests your change touches
npm run ci                       # typecheck + lint + all tests (before a pull request)
```

Run test files one at a time while working; the full suite is for CI.
Tests need no accounts: fixtures use the `none` adapters only.

## Rules

- No harness-specific files ship: no `.claude/`, `.codex/` or `.cursor/`
  directories in the package or under `examples/`. This file is the agent
  interface; agent support is a client under `cli/src/harness/`.
- Names: adapter functions `tera_<category>_<operation>`, environment
  variables `TERA_<NAME>`; never `tf_` or `TF_`.
- Adapters own the outside world. Loop code never calls a tracker, git host
  or deploy target directly; it goes through an adapter or a client under
  `cli/src/harness/` or `cli/src/runtime/runner/`.
- Secrets live only in environment variables; config names the variable
  (`*_ENV`), never a value. Logs and audit records are redacted before they
  are written. Fixtures use stub keys.
- No project-specific names, ids or URLs in source; they belong in
  `agentic.config.yaml` or `WORKFLOW.md`.
- Certification fails closed; gate outcomes are `PASS`, `FAIL`,
  `INCONCLUSIVE`, `NOT_RUN`. A model reviewer is evidence, never the verdict.
- Every role restriction is enforced server-side, never only in the client.
- Never prompt the agent to commit, push or open pull requests; the loop
  does that through `tera_git_*`.
- New behaviour lands with tests; security boundaries get negative tests;
  tests are deterministic. No `TODO` without an issue, no commented-out code.
- Bash adapters start with `set -euo pipefail` and are ShellCheck clean.
- Branch from `dev`, one concern per pull request, never push to `main`,
  never bypass hooks. Commit messages say why, not what.
