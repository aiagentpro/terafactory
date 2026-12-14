# Security adapter contract

Workflows interact with security scanning tools only through this contract.
Adding a new implementation means implementing all functions below; golden
tests in `tests/adapters/security-none.test.ts` must pass unchanged.

## Functions (POSIX shell)

Every function:
- Sources `adapters/runtime/common.sh` for engine helpers.
- Logs structured JSON to stderr with `trace_id`.
- Writes its result (machine-readable JSON) to stdout.
- Exits 0 on success, non-zero on failure.
- Reads secrets only from env vars named in `agentic.config.yaml`.

`<target_path>` is the consumer repo root.
`<output_path>` is where the adapter writes the shared findings report
(below); every implementation writes the same one, through `findings.py`
(ADR-117 D3).

```
tera_security_sast_scan        <target_path> <output_path>
tera_security_secrets_scan     <target_path> <output_path>
tera_security_deps_scan        <target_path> <output_path>
```

## Output JSON schemas

Success:
```json
{
  "ok": true,
  "tool": "<name>",
  "findings_count": 0,
  "severity_counts": { "critical": 0, "high": 0, "medium": 0, "low": 0 },
  "versions": { "<tool>": "<version>" },
  "output_path": "<path>"
}
```

The report at `<output_path>`:
```json
{
  "schema_version": 1,
  "tools": ["bandit", "opengrep"],
  "not_run": [{ "tool": "eslint-plugin-security", "reason": "tool_not_installed" }],
  "versions": { "opengrep": "1.33.1", "bandit": "1.9.4" },
  "findings": [{
    "tool": "opengrep", "rule": "go-sql-string-concat", "severity": "high",
    "file": "svc/db.go", "line": 12, "message": "...", "fingerprint": "<32 hex>",
    "cwe": "CWE-89",
    "package": "flask", "version": "0.12", "advisory": "CVE-2023-30861", "fixed_version": "2.3.2"
  }]
}
```
`severity` is one of `critical`, `high`, `medium`, `low`. The fingerprint is
the tool, rule, file and the text the finding matched, never its line, so it
survives lines above it moving. A secret's value, and any value a scanner's
message quotes for one, is never written. `not_run` names a scanner the
target needed that could not run. `versions` names each scanner that ran with
the version it reported of itself (`unknown` when it would not say), and for
Sonar the server's version too, so the record names what judged the change.

Error: a scan that could not decide is never `ok` and never zero findings.
```json
{ "ok": false, "reason": "...", "tool": "<name>", "exit_code": 2, "detail": "<the tool's own words>" }
```
`reason` is `run_failed` (the tool exited with a failure or wrote no
report), `report_unparseable`, `not_configured` (an account-backed tool
without its credentials), or `no_supported_files` (nothing of a language the
scanner reads).

Tool not installed:
```json
{ "ok": false, "reason": "tool_not_installed", "tool": "<name>", "install": "<cmd>" }
```

## "Not configured" mode

When `security=none`, each function returns:
```json
{ "ok": false, "reason": "not_configured", "operation": "<function>" }
```

## Implementations shipped in v1

- `none` — returns `not_configured` for all operations.
- `terafactory` — static analysis by the scanners the image carries: Bandit
  (Python), eslint-plugin-security (JavaScript, TypeScript) and Opengrep with
  terafactory's own rule pack (`rules/`, one test file beside each rule, run by
  `opengrep test`), each with the change's own suppressions ignored.
- `semgrep` — static analysis by `semgrep ci` on the client's own Semgrep
  account (`SEMGREP_APP_TOKEN` from the project's secrets).
- `snyk` — dependencies by `snyk test --all-projects` and code by `snyk code
  test`, on the project's Snyk account (`SNYK_TOKEN`, `SNYK_ORG` from its
  secrets) or else the platform's; a `deepcode ignore` comment is a finding.
- `sonar` — static analysis by the SonarScanner on the project's Sonar server
  (`SONAR_HOST_URL`, `SONAR_TOKEN`, `SONAR_ORGANIZATION` for SonarQube Cloud)
  or else the platform's, each scan in a project of its own that is deleted
  afterwards; security issues and hotspots only, and a `NOSONAR` comment is a
  finding.
- `gitleaks` — secrets in the tree via `gitleaks dir`.
- `trivy` — dependency vulnerabilities and secrets via `trivy fs`.
