# Container adapter contract

Workflows build, scan, and sign container images only through this contract.
Adding a new implementation means implementing all functions below; golden
tests in `tests/adapters/container-none.test.ts` must pass unchanged.

## Functions (POSIX shell)

Every function:
- Sources `adapters/runtime/common.sh` for engine helpers.
- Logs structured JSON to stderr with `trace_id`.
- Writes its result (machine-readable JSON) to stdout.
- Exits 0 on success, non-zero on failure.
- Reads secrets only from env vars named in `agentic.config.yaml`.

```
tera_container_build    <context_path> <image_tag> <output_path>
tera_container_sbom     <image_ref> <output_path>
tera_container_sign     <image_ref> <output_path>
```

`<context_path>` is the Docker build context (directory containing Dockerfile).
`<image_tag>` is the fully qualified image tag, e.g. `myapp:abc1234`.
`<image_ref>` is the image reference for SBOM/signing, e.g. `myapp@sha256:...`.
`<output_path>` is where the adapter writes its JSON report file.

## Output JSON schemas

`tera_container_build` success:
```json
{
  "ok": true,
  "tool": "docker",
  "image_id": "<sha256>",
  "image_tag": "<tag>",
  "output_path": "<path>"
}
```

`tera_container_sbom` success:
```json
{
  "ok": true,
  "tool": "syft",
  "format": "cyclonedx-json",
  "output_path": "<path>"
}
```

`tera_container_sign` success:
```json
{
  "ok": true,
  "tool": "cosign",
  "method": "keyless",
  "rekor_url": "<url>",
  "image_ref": "<ref>"
}
```

Error:
```json
{ "ok": false, "reason": "...", "tool": "<name>" }
```

## "Not configured" mode

When `container=none`, each function returns:
```json
{ "ok": false, "reason": "not_configured", "operation": "<function>" }
```

## Implementations shipped in v1

- `none` — returns `not_configured` for all operations.
- `docker-buildkit` — image build via Docker BuildKit.
- `syft` — SBOM generation in CycloneDX format.
- `cosign` — keyless signing via Sigstore/Rekor.
