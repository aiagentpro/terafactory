// Materializes certificate corpus cases (tests/corpus/certificate/) into a
// real evidence store, trusted policy and subject, and certifies them with
// the real evaluator. Each case field is interpreted generically, so a new
// case is data, not code; a field no rule understands fails the run.

import { readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { evaluate, type Evaluation, type EvaluationPolicy } from "../../cli/src/certify/certifier.ts";
import { computeEvidenceHash } from "../../cli/src/evidence/store.ts";
import type { AcceptanceCriterion } from "../../cli/src/types/generated/unit-plan.ts";
import type { GateOutcome } from "../../cli/src/types/generated/vocabulary.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE, draft, newStore, tempRepo } from "../evidence/helpers.ts";

export interface CorpusCase {
  readonly case: string;
  readonly expected_verdict?: string;
  readonly expected_verify_result?: string;
  readonly [field: string]: unknown;
}

export function readCorpus(name: string): CorpusCase[] {
  const path = resolve(import.meta.dirname, "..", "corpus", "certificate", name);
  return (JSON.parse(readFileSync(path, "utf8")) as { cases: CorpusCase[] }).cases;
}

/** Fields that describe a case rather than a scenario, and fields a signing suite (not the evaluator) consumes. */
const DESCRIPTIVE = new Set(["case", "schema_invalid", "expected_verdict", "expected_verify_result", "expected_verify", "reason", "certificate", "certificate_partial"]);
export const SIGNING_FIELDS = new Set(["signature_key_id", "known_keys", "revoked_keys", "signature_tamper", "key_valid_from"]);

const SCENARIO_FIELDS = new Set([
  "policy_required_gates", "policy", "evidence_subject_commit", "certificate_subject_commit", "evidence_subject_tree",
  "evidence_policy_digest", "certifier_trusted_policy_digest", "evidence_finished_at", "evidence_freshness_ttl_s",
  "certify_at", "evidence_content_hash_recorded", "evidence_content_hash_recomputed", "artifact_digest_recorded",
  "artifact_digest_recomputed", "artifact_deleted", "producer_supplied_verdict", "acceptance_criteria",
  "evidence_raw_outcome", "evidence_corrupt", "evidence_outcomes",
]);

export function isSigningCase(c: CorpusCase): boolean {
  return Object.keys(c).some((k) => SIGNING_FIELDS.has(k));
}

type Check = { gate_id: string; outcome: GateOutcome; finished_at?: string; scope?: "narrow" | "full" };

/** Certifies one evaluator case end to end; throws if the case has a field no rule interprets. */
export function certifyCase(c: CorpusCase): Evaluation {
  const unknown = Object.keys(c).filter((k) => !DESCRIPTIVE.has(k) && !SCENARIO_FIELDS.has(k));
  if (unknown.length > 0) throw new Error(`corpus case "${c.case}" has fields no rule interprets: ${unknown.join(", ")}`);

  const cert = (c.certificate_partial ?? c.certificate) as { checks?: { required?: Check[] } } | undefined;
  const checks: Check[] = (c.evidence_outcomes as Check[] | undefined) ?? cert?.checks?.required ?? [{ gate_id: "ci.unit_tests", outcome: "PASS" }];
  const requiredGates = (c.policy_required_gates as string[] | undefined) ?? (checks.length > 0 ? checks.map((ch) => ch.gate_id) : ["ci.unit_tests"]);
  const policyCertify = ((c.policy as { certify?: Record<string, string> } | undefined)?.certify ?? {}) as Partial<EvaluationPolicy["certify"]>;
  const policy: EvaluationPolicy = {
    ref: "refs/remotes/origin/main:agentic.config.yaml",
    digest: (c.certifier_trusted_policy_digest as string | undefined) ?? POLICY_DIGEST,
    // Corpus expectations are written against "missing evidence is not certified".
    certify: { required_gates: requiredGates, on_inconclusive: "fail", on_not_run: "not_certified", ...policyCertify },
  };
  const subject = { commit: (c.certificate_subject_commit as string | undefined) ?? COMMIT, tree: TREE, base: BASE };
  const now = new Date((c.certify_at as string | undefined) ?? "2026-09-25T12:00:00.000Z");

  const repo = tempRepo("tera-corpus-");
  try {
    const store = newStore(repo);
    const withArtifact = "artifact_digest_recorded" in c || c.artifact_deleted === true;
    for (const check of checks) {
      const blob = withArtifact ? store.putBlob(`report for ${check.gate_id}`) : undefined;
      const record = store.write(draft({
        gate_id: check.gate_id,
        outcome: check.outcome,
        subject: {
          commit: (c.evidence_subject_commit as string | undefined) ?? COMMIT,
          tree: TREE,
          base: BASE,
        },
        producer: {
          ...draft().producer,
          policy_digest: (c.evidence_policy_digest as string | undefined) ?? POLICY_DIGEST,
        },
        ...(c.evidence_finished_at ? { finished_at: c.evidence_finished_at as string, started_at: c.evidence_finished_at as string } : {}),
        ...(check.finished_at ? { finished_at: check.finished_at, started_at: check.finished_at } : {}),
        ...(check.scope ? { scope: check.scope } : {}),
        ...(c.evidence_freshness_ttl_s !== undefined ? { freshness_ttl_s: c.evidence_freshness_ttl_s as number } : {}),
        ...(c.producer_supplied_verdict ? { summary: { verdict: c.producer_supplied_verdict } } : {}),
        ...(blob ? { artifacts: [{ kind: "report" as const, uri: "report.json", digest: blob }] } : {}),
      }));
      const path = resolve(store.root, TREE, encodeURIComponent(check.gate_id), `${record.evidence_id}.yaml`);
      const rewrite = (edit: (doc: Record<string, unknown>) => void) => {
        const doc = parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
        edit(doc);
        writeFileSync(path, stringifyYaml(doc));
      };
      if (c.evidence_content_hash_recorded !== undefined) rewrite((doc) => { doc.outcome = doc.outcome === "PASS" ? "FAIL" : "PASS"; });
      if (c.evidence_raw_outcome !== undefined) rewrite((doc) => { doc.outcome = c.evidence_raw_outcome; });
      // Re-hashed so only the location check can catch it.
      if (c.evidence_subject_tree !== undefined) rewrite((doc) => {
        (doc.subject as Record<string, string>).tree = c.evidence_subject_tree as string;
        delete doc.content_hash;
        doc.content_hash = computeEvidenceHash(doc as Parameters<typeof computeEvidenceHash>[0]);
      });
      if (c.evidence_corrupt === "unparseable") writeFileSync(path, "schema_version: 1\nsubject: {commit: [");
      if (blob && "artifact_digest_recorded" in c) writeFileSync(store.blobPath(blob)!, "swapped report");
      if (blob && c.artifact_deleted === true) unlinkSync(store.blobPath(blob)!);
    }
    const criteria = (c.acceptance_criteria as Pick<AcceptanceCriterion, "ac_id" | "priority" | "check">[] | undefined) ?? [];
    return evaluate({ store, subject, policy, criteria, now });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
