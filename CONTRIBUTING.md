# Contributing to Terafactory

Thanks for your interest. Terafactory is pre-v1 and follows a strict
discipline so the product stays predictable. This guide is what a change
has to meet.

## Set up

```bash
git clone https://github.com/aiagentpro/terafactory.git
cd terafactory
npm ci
npm run ci          # typecheck + lint + tests must pass
npm run ci:quick    # typecheck + lint + the tests your change touches, while working
```

Pre-commit hooks catch most CI failures before a push:

```bash
pip install pre-commit
pre-commit install
```

Tests need no accounts: fixtures use the `none` adapters only. Tests that
reach a real tracker, git host or runner are in `tests/integration/` and
run only when their environment variables are set.

## Where things are

- `cli/src/loop/` the loop: poll, dispatch, scheduler, publish, merge queue,
  recovery.
- `cli/src/harness/` clients for coding agents (Codex app-server, ACP).
- `cli/src/{certify,evidence,provenance}` proof: gates, certifier,
  certificate, signing.
- `cli/src/{readmodel,floor}` and `floor-client/` the event projection, the
  floor server and its browser client.
- `factory/adapters/<category>/<impl>.sh` every external operation, behind
  one `CONTRACT.md` per category.
- `factory/server/` the Team Server image; `factory/runner/` session images.
- `examples/demo-spec/` the account-free reference project.

## Rules every change meets

1. **Adapters own the outside world.** Loop code never calls a tracker, git
   host or deploy target directly; it calls `tera_<category>_<operation>`
   through an adapter, or a TypeScript client under `cli/src/harness/` or
   `cli/src/runtime/runner/`. An adapter is claimed as supported only with
   its implementation, golden tests and a credentialed integration test.
2. **No project-specific values in source.** Names, ids and URLs live in
   `agentic.config.yaml` or `WORKFLOW.md`. Fixtures use synthetic data.
3. **Secrets only in the environment.** Config names a variable
   (`*_ENV`), never a value. Logs and audit records are redacted before
   they are written; fixtures use stub keys.
4. **Typed contracts.** Data crossing a component boundary has a schema;
   persisted documents carry `schema_version`. Gate outcomes are `PASS`,
   `FAIL`, `INCONCLUSIVE` or `NOT_RUN` and policy decides their effect.
5. **Fail closed, fail loudly.** Certification rejects missing, stale,
   tampered or policy-mismatched evidence. Errors carry a `failure_mode`
   and a trace id; every external call has a timeout; no empty `catch`.
6. **Authorization is server-side.** Every role restriction is enforced
   before projection; a client never decides who may see or do something.
7. **Tests are part of the change.** New behaviour lands with tests;
   security boundaries get negative tests; tests are deterministic.
8. **No shortcuts.** No `TODO` without an issue reference, no commented-out
   code, no unused imports or stubs, no copy-paste between modules beyond a
   few lines, no refactor bundled with a feature.
9. **Bash** adapters start with `set -euo pipefail` and are ShellCheck
   clean; **TypeScript** passes `tsc --noEmit` and ESLint.

## Naming

- Docs under `docs/`: `lowercase-kebab.md`. Source files: kebab-case for
  TypeScript and shell, `camelCase` identifiers, `PascalCase` types.
- Adapter functions: `tera_<category>_<operation>`.
- Environment variables: `TERA_<NAME>`. Never `TF_` or `tf_`.
- CLI commands: lowercase, single words or kebab compounds.

## Workflow

1. Open an issue describing the change; for anything non-trivial, agree the
   direction first.
2. Branch from `dev`: `feature/<slug>` or `fix/<slug>`.
3. Keep a pull request to one concern. Say why in the description and which
   behaviour changes; update the documentation in the same change.
4. CI must pass. Do not bypass hooks with `--no-verify`.

Commit messages state why, not what.

## Licence and the agreement

Terafactory is Apache-2.0. Outside contributions come under the agreement
in `CLA.md`, which you accept through the CLA Assistant check on your first
pull request; an outside pull request is merged only after that check passes.
CLA Assistant is not enabled on the repository yet and will be before the
first outside pull request is accepted, so until then the agreement is not in
force. Report vulnerabilities as `SECURITY.md` describes (the Security tab,
"Report a vulnerability"), never in a public issue.
