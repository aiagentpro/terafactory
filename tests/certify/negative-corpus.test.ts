// W2-CERT-007, FR-CERT-02, design.md §9.4 — the full negative
// corpus through the real certifier: zero false CERTIFIED.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { certifyCase, isSigningCase, readCorpus } from "./corpus.ts";

const cases = readCorpus("negative-cases.json");

describe("negative corpus — fail closed", () => {
  for (const c of cases.filter((x) => !isSigningCase(x))) {
    it(`${c.case} → ${c.expected_verdict}`, () => {
      const result = certifyCase(c);
      assert.notEqual(result.decision.verdict, "CERTIFIED");
      assert.equal(result.decision.verdict, c.expected_verdict, JSON.stringify(result.decision.reasons));
    });
  }

  it("control: the same materializer with no defect certifies (so the negatives fail for their own reason)", () => {
    const result = certifyCase({ case: "control", expected_verdict: "CERTIFIED" });
    assert.equal(result.decision.verdict, "CERTIFIED");
    assert.deepEqual(result.dropped, []);
  });

  const dropReasons: Record<string, string> = {
    "stale subject — evidence commit does not match certificate subject.commit": "subject_mismatch",
    "stale policy digest": "policy_mismatch",
    "expired freshness_ttl_s": "freshness_expired",
    "tampered content_hash": "content_hash_mismatch",
    "tampered artifact blob digest": "artifact_digest_mismatch",
    "conditional-equivalent outcome written straight to disk": "schema_invalid",
    "evidence bound to another tree stored under the subject tree": "location_mismatch",
    "unparseable evidence record": "unparseable",
    "artifact blob deleted": "artifact_missing",
    "a narrow PASS is the only run of a required check": "narrow_scope",
  };
  for (const [name, reason] of Object.entries(dropReasons)) {
    it(`drops the evidence in "${name}" as ${reason}`, () => {
      const c = cases.find((x) => x.case === name);
      assert.ok(c, `corpus case "${name}" missing`);
      assert.deepEqual(certifyCase(c).dropped.map((d) => d.reason), [reason]);
    });
  }

  it("covers the design.md §9.4 minimum: missing, absent gate, stale subject/policy, expiry, tampered hash and blob", () => {
    const names = cases.map((c) => c.case).join("\n");
    for (const required of ["no evidence", "required gate absent", "stale subject", "stale policy", "freshness", "tampered content_hash", "tampered artifact blob", "INCONCLUSIVE", "producer-supplied verdict", "must-priority"]) {
      assert.match(names, new RegExp(required), `corpus lacks a "${required}" case`);
    }
  });

  it("every case is either an evaluator case or a signing case with an expected verify result", () => {
    for (const c of cases) {
      if (isSigningCase(c)) assert.equal(c.expected_verify_result, "fail_closed", c.case);
      else assert.ok(c.expected_verdict, c.case);
    }
  });

  it("rejects a corpus case with a field no rule interprets, rather than silently passing it", () => {
    assert.throws(() => certifyCase({ case: "x", expected_verdict: "FAILED", evidence_typo: 1 }), /no rule interprets: evidence_typo/);
  });
});
