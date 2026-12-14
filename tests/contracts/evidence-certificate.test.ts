// W1-CONTRACT-003 (evidence/certificate/attestation) and
// W1-CONTRACT-004 (eligibility). docs/design.md §15 rows 3-4.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readCorpus(name: string): unknown {
  const path = resolve(import.meta.dirname, "..", "corpus", "certificate", name);
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("contract: evidence-record.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "evidence-record.schema.yaml");

  it("accepts a fully-bound evidence record", () => {
    const ok = validate({
      schema_version: 1,
      evidence_id: "01J9EVID0001",
      trace_id: "trace-1",
      run_id: "01J9RUN00001",
      unit_id: "KT-104",
      attempt_no: 1,
      gate_id: "ci.unit_tests",
      required: true,
      outcome: "PASS",
      subject: { commit: "b2c3d4e", tree: "e5f6a7b", base: "0000000", repository: "terafactory/terafactory" },
      producer: {
        command: "npm test",
        tool: { name: "node:test", version: "22.10.0" },
        environment_id: "env-ci-1",
        policy_digest: "sha256:" + "1".repeat(64),
      },
      inputs: [{ path_or_uri: "package.json", digest: "sha256:abc" }],
      started_at: "2026-09-25T10:06:00Z",
      finished_at: "2026-09-25T10:06:30Z",
      content_hash: "sha256:def",
    });
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });

  it("rejects a record missing its producer binding (FR-VERIFY-02)", () => {
    const ok = validate({
      schema_version: 1,
      evidence_id: "01J9EVID0002",
      run_id: "01J9RUN00001",
      unit_id: "KT-104",
      gate_id: "ci.unit_tests",
      required: true,
      outcome: "PASS",
      subject: { commit: "b2c3d4e", tree: "e5f6a7b" },
      inputs: [],
      started_at: "2026-09-25T10:06:00Z",
      finished_at: "2026-09-25T10:06:30Z",
      content_hash: "sha256:def",
    });
    assert.equal(ok, false);
  });

  it("rejects an outcome outside the four-value vocabulary (FR-VERIFY-03)", () => {
    const ok = validate({
      schema_version: 1,
      evidence_id: "01J9EVID0003",
      run_id: "01J9RUN00001",
      unit_id: "KT-104",
      gate_id: "ci.unit_tests",
      required: true,
      outcome: "CONDITIONAL_PASS",
      subject: { commit: "b2c3d4e", tree: "e5f6a7b" },
      producer: { command: "x", tool: { name: "x", version: "1" }, environment_id: "e", policy_digest: "sha256:" + "0".repeat(64) },
      inputs: [],
      started_at: "2026-09-25T10:06:00Z",
      finished_at: "2026-09-25T10:06:30Z",
      content_hash: "sha256:def",
    });
    assert.equal(ok, false);
  });
});

describe("contract: certificate.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "certificate.schema.yaml");

  it("accepts the valid corpus certificate", () => {
    const cert = readCorpus("valid-certificate.json");
    const ok = validate(cert);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });

  it("rejects the schema-invalid negative case (empty certificate)", () => {
    const corpus = readCorpus("negative-cases.json") as { cases: { case: string; schema_invalid: boolean; certificate?: unknown }[] };
    const empty = corpus.cases.find((c) => c.case === "no evidence at all")!;
    assert.equal(empty.schema_invalid, true);
    const ok = validate(empty.certificate);
    assert.equal(ok, false);
  });

  it("declares 100% of the negative corpus as NOT_CERTIFIED or FAILED, never CERTIFIED (NFR-TRUST-01)", () => {
    const corpus = readCorpus("negative-cases.json") as { cases: { expected_verdict?: string; expected_verify_result?: string }[] };
    for (const c of corpus.cases) {
      if (c.expected_verdict) {
        assert.notEqual(c.expected_verdict, "CERTIFIED", `a negative case must never expect CERTIFIED: ${JSON.stringify(c)}`);
      }
      if (c.expected_verify_result) {
        assert.equal(c.expected_verify_result, "fail_closed");
      }
    }
  });

  it("has at least 14 negative cases covering missing/stale/tampered/policy-mismatched/unsigned evidence", () => {
    const corpus = readCorpus("negative-cases.json") as { cases: unknown[] };
    assert.ok(corpus.cases.length >= 14, `expected >=14 negative cases, found ${corpus.cases.length}`);
  });
});

describe("contract: attestation.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "attestation.schema.yaml");

  it("wraps the valid certificate as an in-toto v1 statement", () => {
    const cert = readCorpus("valid-certificate.json");
    const ok = validate({
      _type: "https://in-toto.io/Statement/v1",
      predicateType: "https://terafactory.dev/certificate/v1",
      subject: [{ name: "terafactory/terafactory", digest: { sha1: "b".repeat(40) } }],
      predicate: cert,
    });
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});

describe("contract: eligibility.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "eligibility.schema.yaml");

  it("accepts a PASS decision bound to a certificate", () => {
    const ok = validate({
      schema_version: 1,
      eligibility_id: "01J9ELIG0001",
      subject: { commit: "b2c3d4e", tree: "e5f6a7b" },
      certificate_id: "01J9CERT0001",
      environment: "prod",
      policy: { ref: "refs/heads/main:agentic.config.yaml", digest: "sha256:" + "3".repeat(64) },
      decision: "PASS",
      reasons: [{ code: "ok", detail: "certificate valid and environment mode auto" }],
      attestations: [],
      decided_at: "2026-09-25T10:10:00Z",
    });
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });

  it("accepts a FAIL decision with a certificate_missing reason (FR-RELEASE-01)", () => {
    const ok = validate({
      schema_version: 1,
      eligibility_id: "01J9ELIG0002",
      subject: { commit: "b2c3d4e", tree: "e5f6a7b" },
      certificate_id: "01J9CERT0001",
      environment: "prod",
      policy: { ref: "refs/heads/main:agentic.config.yaml", digest: "sha256:" + "3".repeat(64) },
      decision: "FAIL",
      reasons: [{ code: "certificate_missing", detail: "no certificate found for this revision" }],
      decided_at: "2026-09-25T10:10:00Z",
    });
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });

  it("rejects a decision outside PASS/FAIL", () => {
    const ok = validate({
      schema_version: 1,
      eligibility_id: "01J9ELIG0003",
      subject: { commit: "b2c3d4e", tree: "e5f6a7b" },
      certificate_id: "01J9CERT0001",
      environment: "prod",
      policy: { ref: "x", digest: "sha256:" + "3".repeat(64) },
      decision: "CONDITIONAL",
      reasons: [],
      decided_at: "2026-09-25T10:10:00Z",
    });
    assert.equal(ok, false);
  });
});
