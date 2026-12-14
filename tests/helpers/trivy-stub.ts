// A stand-in trivy on PATH for the security gates the EU AI Act pack's Art. 15
// cybersecurity control needs (ADR-099 D8): it writes the report trivy would,
// with the findings a test gives, so the real adapter script runs end to end
// without the scanner or its vulnerability database.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A PATH whose trivy reports `secrets` secrets and no vulnerability; `cleanup` removes it. */
export function trivyStub(secrets = 0): { readonly env: NodeJS.ProcessEnv; readonly cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tera-trivy-"));
  const found = JSON.stringify({ Results: [{ Target: "app.env", Secrets: Array.from({ length: secrets }, () => ({ RuleID: "generic", Severity: "HIGH" })) }] });
  // Its version, and its vulnerability database made just now, as a real trivy reports them.
  writeFileSync(join(dir, "trivy"), `#!/bin/sh\nif [ "$1" = "version" ] && [ "$2" != "--format" ]; then printf 'Version: 0.74.0\\nVulnerability DB:\\n  Version: 2\\n'; exit 0; fi\nif [ "$1" = "version" ]; then printf '{"VulnerabilityDB":{"UpdatedAt":"%s"}}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"; exit 0; fi\nout=""\nwhile [ $# -gt 0 ]; do [ "$1" = "--output" ] && out="$2"; shift; done\nprintf '%s' '${found}' > "$out"\n`);
  chmodSync(join(dir, "trivy"), 0o755);
  return { env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}` }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
