// W2-CERT-011, NFR-TRUST-01 — certification integrity measured
// across the full negative and conformance corpus: 100% expected verdicts,
// zero false CERTIFIED, every case's certificate schema-valid and
// reproducible. Set TERA_CORPUS_REPORT=<path> to write the measurement as
// release evidence.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";

import { buildCertificate, serializeCertificate, type CertificateContext } from "../../cli/src/certify/certificate.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE } from "../evidence/helpers.ts";
import { certifyCase, isSigningCase, readCorpus, type CorpusCase } from "./corpus.ts";

const ctx: CertificateContext = {
  subject: { commit: COMMIT, tree: TREE, base: BASE, repository: "https://git.example/demo.git" },
  policy: { ref: "refs/remotes/origin/main:agentic.config.yaml", digest: POLICY_DIGEST },
  producer: { version: "0.1.0-corpus", environment_id: "sha256:" + "e".repeat(64) },
  verifier: { identity: "corpus@test", mode: "self_certified" },
  certifiedAt: new Date("2026-09-25T12:00:00.000Z"),
};

interface Row {
  readonly corpus: string;
  readonly case: string;
  readonly expected: string;
  readonly actual: string;
}

function measure(): { rows: Row[]; report: Record<string, unknown> } {
  const rows: Row[] = [];
  for (const [corpus, cases] of [["negative", readCorpus("negative-cases.json")], ["conformance", readCorpus("conformance-cases.json")]] as [string, CorpusCase[]][]) {
    for (const c of cases.filter((x) => !isSigningCase(x))) {
      const evaluation = certifyCase(c);
      const certificate = buildCertificate(evaluation, ctx);
      assert.equal(contractValidator().check("certificate.schema.yaml", certificate).ok, true, c.case);
      // Reproducible: the same case evaluated again yields the same certificate bytes.
      assert.equal(serializeCertificate(buildCertificate(certifyCase(c), ctx)), serializeCertificate(certificate), c.case);
      rows.push({ corpus, case: c.case, expected: String(c.expected_verdict), actual: certificate.verdict });
    }
  }
  const mismatches = rows.filter((r) => r.expected !== r.actual);
  const falseCertified = rows.filter((r) => r.actual === "CERTIFIED" && r.expected !== "CERTIFIED");
  return {
    rows,
    report: {
      schema_version: 1,
      requirement: "NFR-TRUST-01",
      total: rows.length,
      matched: rows.length - mismatches.length,
      false_certified: falseCertified.length,
      mismatches,
    },
  };
}

describe("certification integrity across the full corpus (NFR-TRUST-01)", () => {
  it("every negative and conformance case reaches its expected verdict, with zero false CERTIFIED", (t) => {
    const { rows, report } = measure();
    t.diagnostic(`corpus: ${report.matched}/${report.total} expected verdicts, ${report.false_certified} false CERTIFIED`);
    if (process.env.TERA_CORPUS_REPORT) writeFileSync(process.env.TERA_CORPUS_REPORT, `${JSON.stringify(report, null, 2)}\n`);
    assert.deepEqual(report.mismatches, []);
    assert.equal(report.false_certified, 0);
    assert.ok(rows.some((r) => r.actual === "CERTIFIED"), "the corpus must include cases that legitimately certify");
    assert.ok(rows.filter((r) => r.corpus === "negative").every((r) => r.actual !== "CERTIFIED"));
  });

  it("covers every verdict and every outcome", () => {
    const { rows } = measure();
    for (const verdict of ["CERTIFIED", "NOT_CERTIFIED", "FAILED"]) {
      assert.ok(rows.some((r) => r.expected === verdict), `no case expects ${verdict}`);
    }
    const all = [...readCorpus("negative-cases.json"), ...readCorpus("conformance-cases.json")];
    const text = JSON.stringify(all);
    for (const outcome of ["PASS", "FAIL", "INCONCLUSIVE", "NOT_RUN"]) assert.ok(text.includes(`"${outcome}"`), `no case uses ${outcome}`);
  });
});
