# Test adapter contract

Workflows run end-to-end and contract tests only through this contract.
Adding a new implementation means implementing all functions below; golden
tests in `tests/adapters/test-none.test.ts` must pass unchanged.

## Functions (POSIX shell)

Every function:
- Sources `adapters/runtime/common.sh` for engine helpers.
- Logs structured JSON to stderr with `trace_id`.
- Writes its result (machine-readable JSON) to stdout.
- Exits 0 on success, non-zero on failure.
- Reads secrets only from env vars named in `agentic.config.yaml`.

```
tera_test_e2e_run         <config_path> <output_path>
tera_test_contract_run    <spec_path> <base_url> <output_path>
```

`<config_path>` is a directory containing the Playwright config (or equivalent).
`<spec_path>` is a path to an OpenAPI spec file (JSON or YAML).
`<output_path>` is where the adapter writes its report file: JSON for
`tera_test_e2e_run`, JUnit XML for `tera_test_contract_run`, which
certification's test-report reader takes.

## Output JSON schemas

`tera_test_e2e_run` success:
```json
{
  "ok": true,
  "tool": "playwright",
  "passed": 0,
  "failed": 0,
  "skipped": 0,
  "output_path": "<path>"
}
```

`tera_test_contract_run` success: a run that tested the API. `failed` counts
the operations it got wrong and `failing` names them (at most 20); `errored`
counts operations that could not be tested beside others that were.
```json
{
  "ok": true,
  "tool": "schemathesis",
  "passed": 0,
  "failed": 0,
  "errored": 0,
  "failing": ["GET /items"],
  "output_path": "<path>"
}
```

A contract run that decided nothing is never `ok`: `reason` is
`spec_invalid` (the spec did not load), `service_unreachable` (every
operation failed on the network) or `run_failed` (a crash, or no readable
report), with `exit_code` and `detail`, the end of the tool's own output
with credentials taken out.

Error:
```json
{ "ok": false, "reason": "...", "tool": "<name>" }
```

## "Not configured" mode

When `test=none`, each function returns:
```json
{ "ok": false, "reason": "not_configured", "operation": "<function>" }
```

## Implementations shipped in v1

- `none` — returns `not_configured` for all operations.
- `playwright` — E2E tests via `npx playwright test`.
- `schemathesis` — contract tests via Schemathesis 4's `schemathesis run --url`.
