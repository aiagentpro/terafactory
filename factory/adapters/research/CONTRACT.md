# Research adapter contract

Workflows fetch web pages and run searches only through this contract.
Adding a new implementation means implementing all functions below; golden
tests in `tests/adapters/research-none.test.ts` must pass unchanged.

## Functions (POSIX shell)

Every function:
- Sources `adapters/runtime/common.sh` for engine helpers.
- Logs structured JSON to stderr with `trace_id`.
- Writes its result (machine-readable JSON) to stdout.
- Exits 0 on success, non-zero on failure.
- Reads secrets only from env vars named in `agentic.config.yaml`.

```
tera_research_fetch     <url> <output_path>
tera_research_search    <query> <output_path>
```

`<url>` is the URL to fetch as readable text/markdown.
`<query>` is a natural-language search query.
`<output_path>` is where the adapter writes the retrieved content.

## Output JSON schemas

Success:
```json
{
  "ok": true,
  "provider": "<name>",
  "output_path": "<path>",
  "char_count": 0
}
```

Error:
```json
{ "ok": false, "reason": "...", "provider": "<name>" }
```

No HTTP client:
```json
{ "ok": false, "reason": "no_http_client" }
```

## "Not configured" mode

When `research=none`, each function returns:
```json
{ "ok": false, "reason": "not_configured", "operation": "<function>" }
```

## Implementations shipped in v1

- `none` — returns `not_configured` for all operations.
- `jina` — zero-config fetch/search via r.jina.ai and s.jina.ai.
- `firecrawl` — fetch/search via Firecrawl API (requires FIRECRAWL_API_KEY).
