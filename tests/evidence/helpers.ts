// Shared synthetic evidence fixtures for tests/evidence and tests/certify.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EvidenceStore, type EvidenceDraft } from "../../cli/src/evidence/store.ts";

export const COMMIT = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1";
export const TREE = "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4";
export const BASE = "0123456789abcdef0123456789abcdef01234567";
export const POLICY_DIGEST = "sha256:" + "1".repeat(64);

export function tempRepo(prefix = "tera-evidence-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Deterministic, monotonically increasing ULID-shaped ids; each store gets its own sequence. */
export function sequentialIds(): () => string {
  let seq = 0;
  return () => `01J9EVID${String(++seq).padStart(18, "0")}`;
}

export function newStore(repoRoot: string, commitCopy = false): EvidenceStore {
  return new EvidenceStore({ repoRoot, commitCopy, newId: sequentialIds() });
}

export function draft(overrides: Partial<EvidenceDraft> = {}): EvidenceDraft {
  return {
    trace_id: "trace-1",
    run_id: "run-1",
    unit_id: "UNIT-1",
    attempt_no: 1,
    gate_id: "test.unit",
    required: true,
    outcome: "PASS",
    subject: { commit: COMMIT, tree: TREE, base: BASE, repository: "example/repo" },
    producer: {
      command: "npm test",
      tool: { name: "node:test", version: "22.10.0" },
      environment_id: "env-test-1",
      policy_digest: POLICY_DIGEST,
    },
    inputs: [{ path_or_uri: "package.json", digest: "sha256:" + "a".repeat(64) }],
    started_at: "2026-09-25T10:00:00.000Z",
    finished_at: "2026-09-25T10:00:30.000Z",
    freshness_ttl_s: 86400,
    ...overrides,
  };
}
