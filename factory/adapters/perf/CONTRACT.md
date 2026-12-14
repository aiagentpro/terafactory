# Perf adapter contract

Workflows run performance tests only through this contract.
Adding a new implementation means implementing all functions below; golden
tests in `tests/adapters/perf-none.test.ts` must pass unchanged.

## Functions (POSIX shell)

Every function:
- Sources `adapters/runtime/common.sh` for engine helpers.
- Logs structured JSON to stderr with `trace_id`.
- Writes its result (machine-readable JSON) to stdout.
- Exits 0 on success, non-zero on failure.
- Reads secrets only from env vars named in `agentic.config.yaml`.

`<script_path>` is the path to the k6 (or equivalent) test script.
`<output_path>` is where the adapter writes its JSON report file.

```
tera_perf_smoke_run    <script_path> <output_path>
```

## Output JSON schema

Success:
```json
{
  "ok": true,
  "tool": "k6",
  "p95_ms": 0,
  "error_rate": 0.0,
  "vus": 0,
  "duration_s": 0,
  "output_path": "<path>"
}
```

Error:
```json
{ "ok": false, "reason": "...", "tool": "<name>" }
```

## "Not configured" mode

When `perf=none`, each function returns:
```json
{ "ok": false, "reason": "not_configured", "operation": "<function>" }
```

## Implementations shipped in v1

- `none` — returns `not_configured` for all operations.
- `k6` — smoke run via `k6 run`.
