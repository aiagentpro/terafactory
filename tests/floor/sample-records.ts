// Certificates for floor tests (Git, History, signed record), written the
// way the certifier writes them (cli/src/certify/certificate.ts) so each is
// contract-valid. Written certificates name evidence records written beside
// them, as the certifier's do; nothing here is signed unless asked.

import { writeCertificate } from "../../cli/src/certify/certificate.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { SAMPLE_POLICY } from "./sample-floor.ts";

const hex = (c: string): string => c.repeat(64).slice(0, 64);

export interface SampleCertificate {
  readonly id: string;
  readonly commit: string;
  readonly verdict?: Certificate["verdict"];
  readonly mode?: Certificate["verifier"]["mode"];
  readonly completeness?: "complete" | "partial" | "unknown";
  readonly certifiedAt?: string;
  readonly gates?: readonly (readonly [string, Certificate["checks"]["required"][number]["outcome"]])[];
}

export function sampleCertificate(s: SampleCertificate): Certificate {
  const at = s.certifiedAt ?? "2026-09-26T10:00:00.000Z";
  return {
    schema_version: "0.1.0",
    certificate_id: s.id,
    subject: { commit: s.commit, tree: s.commit.slice(0, 40), base: "0".repeat(40), repository: "example/demo" },
    policy: { ref: "refs/heads/main:agentic.config.yaml", digest: SAMPLE_POLICY },
    checks: {
      required: (s.gates ?? [["unit", "PASS"], ["lint", "PASS"]]).map(([gate_id, outcome], i) => ({ gate_id, outcome, evidence_id: `ev-${s.id}-${i}`, evidence_digest: `sha256:${hex(String(i + 1))}` })),
      optional: [],
    },
    producer: { tool: "terafactory", version: "0.1.0", environment_id: "env-1" },
    verifier: { identity: "terafactory-certifier", mode: s.mode ?? "independent" },
    ...(s.completeness ? { provenance: { completeness: s.completeness, record_digest: `sha256:${hex("e")}` } } : {}),
    inputs_digest: `sha256:${hex("f")}`,
    timestamps: { verified_at: at, certified_at: at },
    verdict: s.verdict ?? "CERTIFIED",
  };
}

let evidenceSeq = 0;
const nextEvidenceId = (): string => `01J9SAMP${String(++evidenceSeq).padStart(18, "0")}`;

/** The certificate and, for each check, the evidence record it names in `root`'s store. */
export function writeSampleCertificate(root: string, s: SampleCertificate): Certificate {
  const c = sampleCertificate(s);
  const store = new EvidenceStore({ repoRoot: root, newId: nextEvidenceId });
  const bind = (k: Certificate["checks"]["required"][number]): Certificate["checks"]["required"][number] => {
    const r = store.write({
      trace_id: `trace-${s.id}`, run_id: `run-${s.id}`, unit_id: s.id, attempt_no: 1, gate_id: k.gate_id, required: true, outcome: k.outcome,
      subject: { commit: c.subject.commit, tree: c.subject.tree, base: c.subject.base, repository: c.subject.repository },
      producer: { command: "npm test", tool: { name: "node:test", version: "22.10.0" }, environment_id: "env-1", policy_digest: SAMPLE_POLICY },
      inputs: [{ path_or_uri: "package.json", digest: `sha256:${hex("a")}` }],
      started_at: "2026-09-25T10:00:00.000Z", finished_at: "2026-09-25T10:00:30.000Z", freshness_ttl_s: 86400,
    });
    return { ...k, evidence_id: r.evidence_id, evidence_digest: r.content_hash };
  };
  const bound: Certificate = { ...c, checks: { required: c.checks.required.map(bind), optional: c.checks.optional.map(bind) } };
  writeCertificate(root, bound);
  return bound;
}
