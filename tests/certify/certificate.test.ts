// W2-CERT-008, FR-CERT-03, design.md §9.5 — canonical,
// reproducible certificate and in-toto statement.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { evaluate, type EvaluationPolicy } from "../../cli/src/certify/certifier.ts";
import {
  buildCertificate,
  CERTIFICATE_PREDICATE_TYPE,
  serializeCertificate,
  toInTotoStatement,
  writeCertificate,
  type CertificateContext,
} from "../../cli/src/certify/certificate.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { canonicalJson } from "../../cli/src/runtime/canonical-json.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE, draft, tempRepo } from "../evidence/helpers.ts";

const GOLDEN = resolve(import.meta.dirname, "..", "fixtures", "certify", "canonical-certificate.json");

const policy: EvaluationPolicy = {
  ref: "refs/remotes/origin/main:agentic.config.yaml",
  digest: POLICY_DIGEST,
  certify: { required_gates: ["test.unit", "security.sast"], on_inconclusive: "fail", on_not_run: "fail" },
};
const ctx: CertificateContext = {
  subject: { commit: COMMIT, tree: TREE, base: BASE, repository: "https://git.example/demo.git" },
  policy: { ref: policy.ref, digest: policy.digest },
  producer: { version: "0.1.0-test", environment_id: "sha256:" + "e".repeat(64) },
  verifier: { identity: "ci@runner", mode: "self_certified" },
  certifiedAt: new Date("2026-09-25T12:00:00.000Z"),
};
const now = new Date("2026-09-25T12:00:00.000Z");
const criteria = [{ ac_id: "AC1", priority: "must" as const, check: "test.unit" }];

/** A store with fixed ids so its content — and every certificate over it — is fully determined. */
function fixedStore(repo: string): EvidenceStore {
  let n = 0;
  const store = new EvidenceStore({ repoRoot: repo, newId: () => `01J9FIXED${String(++n).padStart(17, "0")}` });
  store.write(draft({ gate_id: "test.unit", finished_at: "2026-09-25T10:00:30.000Z" }));
  store.write(draft({ gate_id: "security.sast", finished_at: "2026-09-25T10:01:00.000Z" }));
  store.write(draft({ gate_id: "lint", outcome: "FAIL", required: false }));
  return store;
}

describe("buildCertificate", () => {
  // a reviewer reads what each security scan judged, on the certificate itself (and so in the in-toto predicate).
  it("carries each security gate's scan: the tool, each scanner's version, its database, what the change introduced, what the base had, what it fixed and what a lead let stand", () => {
    const repo = tempRepo();
    try {
      let n = 0;
      const store = new EvidenceStore({ repoRoot: repo, newId: () => `01J9SECUR${String(++n).padStart(17, "0")}` });
      store.write(draft({ gate_id: "test.unit", finished_at: "2026-09-25T10:00:30.000Z" }));
      store.write(draft({ gate_id: "security.sast", finished_at: "2026-09-25T10:01:00.000Z", summary: { tool: "bandit,opengrep", versions: { bandit: "1.9.4", opengrep: "1.33.1" }, introduced: 0, preexisting: 2, fixed: 1, db: { updated_at: "2026-09-25T06:00:00Z" }, excepted: [{ fingerprint: "a".repeat(32), rule: "opengrep/js-sql-string-concat", file: "src/db.ts", by: "lead@acme.test", reason: "parameterised below" }] } }));
      const cert = buildCertificate(evaluate({ store, subject: ctx.subject, policy, criteria, now }), ctx);
      const sast = cert.checks.required.find((c) => c.gate_id === "security.sast")!;
      assert.deepEqual(sast.security, { tool: "bandit,opengrep", versions: { bandit: "1.9.4", opengrep: "1.33.1" }, introduced: 0, preexisting: 2, fixed: 1, db_updated_at: "2026-09-25T06:00:00Z", excepted: [{ rule: "opengrep/js-sql-string-concat", file: "src/db.ts", by: "lead@acme.test", reason: "parameterised below" }] });
      assert.equal(cert.checks.required.find((c) => c.gate_id === "test.unit")!.security, undefined, "only a scanner's gate");
      assert.equal(contractValidator().check("certificate.schema.yaml", cert).ok, true, "still the frozen contract, additively");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("two producers over the same inputs emit byte-identical canonical certificates", () => {
    const a = tempRepo();
    const b = tempRepo();
    try {
      fixedStore(a);
      // The second producer reads a copy of the same evidence, from its own checkout.
      cpSync(join(a, ".terafactory"), join(b, ".terafactory"), { recursive: true });
      const certA = buildCertificate(evaluate({ store: new EvidenceStore({ repoRoot: a }), subject: ctx.subject, policy, criteria, now }), ctx);
      const certB = buildCertificate(evaluate({ store: new EvidenceStore({ repoRoot: b }), subject: ctx.subject, policy, criteria, now }), ctx);
      assert.equal(serializeCertificate(certA), serializeCertificate(certB));
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("matches the committed golden canonical serialization (protocol stability)", () => {
    const repo = tempRepo();
    try {
      const cert = buildCertificate(evaluate({ store: fixedStore(repo), subject: ctx.subject, policy, criteria, now }), ctx);
      assert.equal(serializeCertificate(cert), readFileSync(GOLDEN, "utf8").trim());
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // ADR-097: a criterion whose hidden test the builder was shown keeps its outcome and is marked as no longer independent.
  it("marks a criterion whose hidden test was shown to the builder, without changing the verdict", () => {
    const repo = tempRepo();
    try {
      const cert = buildCertificate(evaluate({ store: fixedStore(repo), subject: ctx.subject, policy, criteria, now }), { ...ctx, revealed: ["AC1"] });
      assert.equal(cert.verdict, "CERTIFIED");
      assert.deepEqual(cert.acceptance_criteria, [{ ac_id: "AC1", check: "test.unit", outcome: "PASS", revealed: true }]);
      assert.equal(contractValidator().check("certificate.schema.yaml", cert).ok, true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("binds the evidence it rests on, the policy and the criteria", () => {
    const repo = tempRepo();
    try {
      const cert = buildCertificate(evaluate({ store: fixedStore(repo), subject: ctx.subject, policy, criteria, now }), ctx);
      assert.equal(cert.verdict, "CERTIFIED");
      assert.equal(cert.schema_version, "0.1.0");
      assert.deepEqual(cert.checks.required.map((c) => [c.gate_id, c.outcome]), [["test.unit", "PASS"], ["security.sast", "PASS"]]);
      assert.deepEqual(cert.checks.optional.map((c) => [c.gate_id, c.outcome]), [["lint", "FAIL"]]);
      assert.match(cert.checks.required[0]!.evidence_digest, /^sha256:[0-9a-f]{64}$/);
      assert.deepEqual(cert.acceptance_criteria, [{ ac_id: "AC1", check: "test.unit", outcome: "PASS" }]);
      assert.equal(cert.timestamps.verified_at, "2026-09-25T10:01:00.000Z");
      assert.equal(cert.timestamps.freshness_until, "2026-09-26T10:00:30.000Z");
      assert.equal(cert.eligibility_ref, null);
      assert.equal(contractValidator().check("certificate.schema.yaml", cert).ok, true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("changes certificate_id and bytes when any input changes, and keeps certificate_id a ULID at certifiedAt", () => {
    const repo = tempRepo();
    try {
      const evaluation = evaluate({ store: fixedStore(repo), subject: ctx.subject, policy, criteria, now });
      const base = buildCertificate(evaluation, ctx);
      assert.match(base.certificate_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
      assert.equal(base.certificate_id.slice(0, 10), buildCertificate(evaluation, { ...ctx, verifier: { ...ctx.verifier, identity: "other" } }).certificate_id.slice(0, 10));
      for (const variant of [
        { ...ctx, verifier: { identity: "other@runner", mode: "self_certified" as const } },
        { ...ctx, policy: { ...ctx.policy, digest: "sha256:" + "9".repeat(64) } },
        { ...ctx, certifiedAt: new Date("2026-09-25T12:00:01.000Z") },
      ]) {
        const other = buildCertificate(evaluation, variant);
        assert.notEqual(other.certificate_id, base.certificate_id);
        assert.notEqual(serializeCertificate(other), serializeCertificate(base));
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("records a synthesized NOT_RUN with empty evidence id and digest, never an invented one", () => {
    const repo = tempRepo();
    try {
      const cert = buildCertificate(evaluate({ store: new EvidenceStore({ repoRoot: repo }), subject: ctx.subject, policy, now }), ctx);
      assert.equal(cert.verdict, "FAILED");
      assert.deepEqual(cert.checks.required[0], { gate_id: "test.unit", outcome: "NOT_RUN", evidence_id: "", evidence_digest: "" });
      assert.equal(cert.timestamps.verified_at, ctx.certifiedAt.toISOString());
      assert.equal("freshness_until" in cert.timestamps, false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("in-toto statement and persistence", () => {
  it("wraps the certificate as an in-toto v1 statement over the commit", () => {
    const repo = tempRepo();
    try {
      const cert = buildCertificate(evaluate({ store: fixedStore(repo), subject: ctx.subject, policy, now }), ctx);
      const statement = toInTotoStatement(cert);
      assert.equal(statement.predicateType, CERTIFICATE_PREDICATE_TYPE);
      assert.deepEqual(statement.subject, [{ name: "https://git.example/demo.git", digest: { sha1: COMMIT } }]);
      assert.deepEqual(statement.predicate, cert);
      assert.throws(() => toInTotoStatement({ ...cert, subject: { ...cert.subject, commit: "abc1234" } }), /attestation.schema.yaml/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("writes the canonical certificate and statement under .terafactory/certificates/<commit>/", () => {
    const repo = tempRepo();
    try {
      const cert = buildCertificate(evaluate({ store: fixedStore(repo), subject: ctx.subject, policy, now }), ctx);
      const paths = writeCertificate(repo, cert);
      assert.equal(paths.certificate, join(repo, ".terafactory", "certificates", COMMIT, `${cert.certificate_id}.json`));
      assert.equal(readFileSync(paths.certificate, "utf8"), serializeCertificate(cert));
      assert.equal(readFileSync(paths.statement, "utf8"), canonicalJson(toInTotoStatement(cert)));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
