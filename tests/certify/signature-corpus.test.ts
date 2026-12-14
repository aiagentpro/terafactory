// W2-CERT-012, NFR-TRUST-02, FR-CERT-05 — signature integrity
// measured: every signature fixture (tests/corpus/certificate/
// signature-cases.json, plus the signing cases of negative-cases.json)
// verifies or fails closed exactly as expected, with real ssh keys through
// the shipped signing adapter.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCertificate, type CertificateContext } from "../../cli/src/certify/certificate.ts";
import { signCertificate, verifyCertificate, type VerifyResult } from "../../cli/src/certify/sign.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE } from "../evidence/helpers.ts";
import { certifyCase, readCorpus, isSigningCase, SIGNING_FIELDS, type CorpusCase } from "./corpus.ts";
import { generateKey, writeKeyring, type KeyringEntry, type TestKey } from "./keys.ts";

const ctx: CertificateContext = {
  subject: { commit: COMMIT, tree: TREE, base: BASE, repository: "https://git.example/demo.git" },
  policy: { ref: "refs/remotes/origin/main:agentic.config.yaml", digest: POLICY_DIGEST },
  producer: { version: "0.1.0-corpus", environment_id: "sha256:" + "e".repeat(64) },
  verifier: { identity: "corpus@test", mode: "self_certified" },
  certifiedAt: new Date("2026-09-25T12:00:00.000Z"),
};

const INTERPRETED = new Set([...SIGNING_FIELDS, "case", "expected_verify", "expected_verify_result", "schema_invalid", "reason"]);

function tamper(cert: Certificate, how: string | undefined, attacker: () => Promise<Certificate>): Promise<Certificate> | Certificate {
  switch (how) {
    case undefined:
      return cert;
    case "verdict":
      return { ...cert, verdict: cert.verdict === "CERTIFIED" ? "FAILED" : "CERTIFIED" };
    case "verifier_mode":
      return { ...cert, verifier: { ...cert.verifier, mode: "independent" } };
    case "evidence_digest":
      return { ...cert, checks: { ...cert.checks, required: [{ ...cert.checks.required[0]!, evidence_digest: "sha256:" + "0".repeat(64) }] } };
    case "evidence_root":
      return { ...cert, evidence_root: { ...cert.evidence_root!, digest: "sha256:" + "0".repeat(64) } };
    case "strip": {
      const out = { ...cert };
      delete out.signature;
      return out;
    }
    case "strip_root":
      return { ...cert, evidence_root: { digest: cert.evidence_root!.digest } };
    case "wrong_signer":
      return attacker();
    default:
      throw new Error(`unknown signature_tamper ${how}`);
  }
}

/** Signs a fixed certificate as the case describes and verifies it; returns "verified" or the failure reason. */
async function runCase(c: CorpusCase): Promise<string> {
  const unknown = Object.keys(c).filter((k) => !INTERPRETED.has(k));
  if (unknown.length > 0) throw new Error(`signature case "${c.case}" has fields no rule interprets: ${unknown.join(", ")}`);
  const dir = mkdtempSync(join(tmpdir(), "tera-sig-corpus-"));
  try {
    const keys = new Map<string, TestKey>();
    const key = (id: string) => keys.get(id) ?? (keys.set(id, generateKey(dir, id)), keys.get(id)!);
    const signerId = String(c.signature_key_id);
    const signer = key(signerId);
    const signingRing = writeKeyring(join(dir, "signing.json"), signerId, [{ key: signer }]);

    const certificate = buildCertificate(certifyCase({ case: "signature fixture", expected_verdict: "CERTIFIED" }), ctx);
    process.env.TERA_SIGNING_SSH_KEY = signer.privateKey;
    const signed = await signCertificate(certificate, { repoRoot: dir, provider: "ssh", keyringPath: signingRing });

    // "wrong_signer": an attacker's key signs, and the result claims the trusted key's id.
    const attacker = async (): Promise<Certificate> => {
      const rogue = key("attacker");
      process.env.TERA_SIGNING_SSH_KEY = rogue.privateKey;
      const forged = await signCertificate(certificate, { repoRoot: dir, provider: "ssh", keyringPath: writeKeyring(join(dir, "rogue.json"), "attacker", [{ key: rogue }]) });
      return {
        ...forged,
        evidence_root: { ...forged.evidence_root!, signature: { ...forged.evidence_root!.signature!, key_id: signerId } },
        signature: { ...forged.signature!, key_id: signerId },
      };
    };
    const presented = await tamper(signed, c.signature_tamper as string | undefined, attacker);

    const entries: KeyringEntry[] = [
      ...((c.known_keys as string[] | undefined) ?? []).map((id) => ({ key: key(id), ...(c.key_valid_from ? { valid_from: c.key_valid_from as string } : {}) })),
      ...((c.revoked_keys as string[] | undefined) ?? []).map((id) => ({ key: key(id), revoked: true })),
    ];
    const verifyRing = writeKeyring(join(dir, "verify.json"), entries[0]?.key.key_id ?? signerId, entries.length > 0 ? entries : [{ key: key("placeholder") }]);
    const result: VerifyResult = await verifyCertificate(presented, { repoRoot: dir, provider: "ssh", keyringPath: verifyRing });
    return result.valid ? "verified" : result.reason;
  } finally {
    delete process.env.TERA_SIGNING_SSH_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("signature integrity (NFR-TRUST-02)", () => {
  const signatureCases = readCorpus("signature-cases.json");
  const negativeSigning = readCorpus("negative-cases.json").filter(isSigningCase);

  for (const c of signatureCases) {
    it(`${c.case} → ${c.expected_verify}`, async () => {
      assert.equal(await runCase(c), c.expected_verify);
    });
  }

  for (const c of negativeSigning) {
    it(`negative corpus: ${c.case} fails closed`, async () => {
      assert.equal(c.expected_verify_result, "fail_closed");
      assert.notEqual(await runCase(c), "verified");
    });
  }

  it("the fixtures cover valid, tampered, unknown-key and revoked-key signatures", () => {
    const expected = new Set(signatureCases.map((c) => c.expected_verify));
    for (const outcome of ["verified", "signature_invalid", "evidence_root_mismatch", "unknown_key", "revoked_key", "unsigned", "key_not_valid_at_signing"]) {
      assert.ok(expected.has(outcome), `no fixture expects ${outcome}`);
    }
  });

  it("rejects a signature case with a field no rule interprets", async () => {
    await assert.rejects(runCase({ case: "x", signature_key_id: "k", expected_verify: "verified", key_typo: 1 }), /no rule interprets: key_typo/);
  });
});
