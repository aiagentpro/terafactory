# DB adapter contract

Workflows run database migration operations only through this contract.
Adding a new implementation means implementing all functions below; golden
tests in `tests/adapters/db-none.test.ts` must pass unchanged.

## Functions (POSIX shell)

Every function:
- Sources `adapters/runtime/common.sh` for engine helpers.
- Logs structured JSON to stderr with `trace_id`.
- Writes its result (machine-readable JSON) to stdout.
- Exits 0 on success, non-zero on failure.
- Reads secrets only from env vars named in `agentic.config.yaml`.

`<migrations_dir>` is the path to the migrations directory.
`<output_path>` is where the adapter writes its JSON report file.

```
tera_db_migrate_lint    <migrations_dir> <output_path>
tera_db_migrate_plan    <migrations_dir> <output_path>
tera_db_migrate_apply   <migrations_dir>
```

## Output JSON schemas

`tera_db_migrate_lint` success:
```json
{
  "ok": true,
  "tool": "atlas",
  "error_count": 0,
  "warning_count": 0,
  "destructive_ops": 0,
  "output_path": "<path>"
}
```

`tera_db_migrate_plan` success:
```json
{ "ok": true, "tool": "atlas", "output_path": "<path>" }
```

`tera_db_migrate_apply` success:
```json
{ "ok": true, "tool": "atlas", "operation": "migrate_apply" }
```

Error:
```json
{ "ok": false, "reason": "...", "tool": "<name>" }
```

## "Not configured" mode

When `db=none`, each function returns:
```json
{ "ok": false, "reason": "not_configured", "operation": "<function>" }
```

## Implementations shipped in v1

- `none` — returns `not_configured` for all operations.
- `atlas` — migration lint, plan, and apply via the Atlas CLI.
