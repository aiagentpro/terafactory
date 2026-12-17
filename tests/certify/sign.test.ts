// W2-CERT-010, FR-CERT-05 — certificate and
// evidence-root signing: the ssh signing adapter (golden, real
// ssh-keygen), the keyring read from the trusted ref, and verification
// failing closed on tampered payloads, unknown and revoked keys.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { certifySubject } from "../../cli/src/certify/certify.ts";
import { certificateHeadline } from "../../cli/src/certify/label.ts";
import { evidenceRootOf, merkleRoot, readTrustedKeyring, SigningError, verifyCertificate } from "../../cli/src/certify/sign.ts";
import { runCertifyCommand } from "../../cli/src/cli/certify.ts";
import { verifyAgainstTrustedPolicy } from "../../cli/src/certify/verify.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { commitFile, git } from "./git-fixture.ts";
import { signedFixture } from "./signed-fixture.ts";
import { generateKey, keyringJson, writeKeyring } from "./keys.ts";

function tmp(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function ssh(fn: string, args: string[], env: Record<string, string>, cwd: string) {
  const r = await callAdapter({ category: "signing", impl: "ssh", fn, args, repoRoot: cwd, env: { ...process.env, ...env } });
  return r.parsed as Record<string, unknown>;
}

describe("merkleRoot", () => {
  const a = "sha256:" + "a".repeat(64);
  const b = "sha256:" + "b".repeat(64);
  const c = "sha256:" + "c".repeat(64);

  it("is order-independent and changes with any member", () => {
    assert.equal(merkleRoot([a, b, c]), merkleRoot([c, a, b]));
    assert.notEqual(merkleRoot([a, b, c]), merkleRoot([a, b]));
    assert.notEqual(merkleRoot([a, b]), merkleRoot([a, c]));
    assert.match(merkleRoot([a]), /^sha256:[0-9a-f]{64}$/);
  });

  it("distinguishes no evidence from any evidence", () => {
    assert.notEqual(merkleRoot([]), merkleRoot([a]));
    assert.equal(merkleRoot([]), merkleRoot([]));
  });
});

describe("signing=ssh adapter (golden, real ssh-keygen)", () => {
  function setup() {
    const t = tmp("tera-ssh-sign-");
    const k1 = generateKey(t.dir, "key-2026");
    const k0 = generateKey(t.dir, "key-2025");
    const other = generateKey(t.dir, "key-other");
    const ring = writeKeyring(join(t.dir, "keyring.json"), "key-2026", [
      { key: k1, valid_from: "2026-01-01T00:00:00Z" },
      { key: k0, valid_from: "2025-01-01T00:00:00Z", revoked: true },
    ]);
    const payload = join(t.dir, "payload");
    writeFileSync(payload, "certificate bytes");
    const env = { TERA_SIGNING_SSH_KEY: k1.privateKey, TERA_SIGNING_KEYRING: ring };
    return { ...t, k1, k0, other, ring, payload, env };
  }

  it("signs with the keyring's current key and records provider and rotation", async () => {
    const s = setup();
    try {
      const signed = await ssh("tera_signing_sign", [s.payload], s.env, s.dir);
      assert.equal(signed.ok, true);
      assert.equal(signed.key_id, "key-2026");
      assert.equal(signed.key_provider, "ssh");
      assert.deepEqual(signed.rotation, { valid_from: "2026-01-01T00:00:00Z" });
      assert.match(String(signed.signature), /^[A-Za-z0-9+/=]+$/);
      const verified = await ssh("tera_signing_verify", [s.payload, String(signed.signature), "key-2026", "2026-09-25T12:00:00Z"], s.env, s.dir);
      assert.deepEqual(verified, { ok: true, operation: "verify", verified: true, key_id: "key-2026", reason: null });
    } finally {
      s.cleanup();
    }
  });

  it("fails closed on a tampered payload, an unknown key, a revoked key and a signature outside the key's window", async () => {
    const s = setup();
    try {
      const sig = String((await ssh("tera_signing_sign", [s.payload], s.env, s.dir)).signature);
      writeFileSync(join(s.dir, "tampered"), "certificate bytes!");
      const cases: [string[], string][] = [
        [[join(s.dir, "tampered"), sig, "key-2026", "2026-09-25T12:00:00Z"], "signature_invalid"],
        [[s.payload, sig, "key-unknown", "2026-09-25T12:00:00Z"], "unknown_key"],
        [[s.payload, sig, "key-2025", "2025-06-01T00:00:00Z"], "revoked_key"],
        [[s.payload, sig, "key-2026", "2025-12-31T23:59:59Z"], "key_not_valid_at_signing"],
        [[s.payload, "bm90IGEgc2lnbmF0dXJl", "key-2026", "2026-09-25T12:00:00Z"], "signature_invalid"],
        [[s.payload, sig, "key-2026", "not-a-date"], "signature_invalid"],
      ];
      for (const [args, reason] of cases) {
        const r = await ssh("tera_signing_verify", args, s.env, s.dir);
        assert.equal(r.verified, false, `${reason}: ${JSON.stringify(r)}`);
        assert.equal(r.reason, reason);
      }
    } finally {
      s.cleanup();
    }
  });

  it("a signature by a key the keyring lists under another id does not verify", async () => {
    const s = setup();
    try {
      writeKeyring(join(s.dir, "other-ring.json"), "key-other", [{ key: s.other }]);
      const sig = String((await ssh("tera_signing_sign", [s.payload], { TERA_SIGNING_SSH_KEY: s.other.privateKey, TERA_SIGNING_KEYRING: join(s.dir, "other-ring.json") }, s.dir)).signature);
      const r = await ssh("tera_signing_verify", [s.payload, sig, "key-2026", "2026-09-25T12:00:00Z"], s.env, s.dir);
      assert.equal(r.reason, "signature_invalid");
    } finally {
      s.cleanup();
    }
  });

  it("refuses to sign with a private key that is not the keyring's current key, or when the current key is revoked", async () => {
    const s = setup();
    try {
      assert.equal((await ssh("tera_signing_sign", [s.payload], { ...s.env, TERA_SIGNING_SSH_KEY: s.other.privateKey }, s.dir)).reason, "key_mismatch");
      writeKeyring(s.ring, "key-2025", [{ key: s.k0, revoked: true }]);
      assert.equal((await ssh("tera_signing_sign", [s.payload], { ...s.env, TERA_SIGNING_SSH_KEY: s.k0.privateKey }, s.dir)).reason, "current_key_revoked");
    } finally {
      s.cleanup();
    }
  });

  it("reports missing configuration as typed failures, and never prints key material", async () => {
    const s = setup();
    try {
      const { TERA_SIGNING_SSH_KEY: _k, ...noKey } = s.env;
      void _k;
      const r = await callAdapter({ category: "signing", impl: "ssh", fn: "tera_signing_sign", args: [s.payload], repoRoot: s.dir, env: { PATH: process.env.PATH!, ...noKey } });
      assert.deepEqual(r.parsed, { ok: false, reason: "env_not_set", operation: "sign", detail: "TERA_SIGNING_SSH_KEY" });
      const missingRing = await ssh("tera_signing_keys", [], { TERA_SIGNING_KEYRING: join(s.dir, "absent.json") }, s.dir);
      assert.equal(missingRing.reason, "keyring_missing");
      const keys = await ssh("tera_signing_keys", [], s.env, s.dir);
      assert.equal(keys.current, "key-2026");
      assert.deepEqual((keys.keys as { key_id: string; revoked: boolean }[]).map((k) => [k.key_id, k.revoked]), [["key-2026", false], ["key-2025", true]]);
      assert.equal(JSON.stringify(keys).includes("ssh-ed25519"), false);
      const priv = readFileSync(s.k1.privateKey, "utf8");
      const signed = await callAdapter({ category: "signing", impl: "ssh", fn: "tera_signing_sign", args: [s.payload], repoRoot: s.dir, env: { ...process.env, ...s.env } });
      assert.equal(signed.stdout.includes(priv.split("\n")[1]!), false);
      assert.equal(signed.stderr.includes(priv.split("\n")[1]!), false);
    } finally {
      s.cleanup();
    }
  });

  it("signing=none is not configured for every operation", async () => {
    const t = tmp("tera-sign-none-");
    try {
      for (const fn of ["tera_signing_sign", "tera_signing_verify", "tera_signing_keys"]) {
        const r = await callAdapter({ category: "signing", impl: "none", fn, args: [], repoRoot: t.dir });
        assert.deepEqual(r.parsed, { ok: false, reason: "not_configured", operation: fn.replace("tera_signing_", "") });
      }
    } finally {
      t.cleanup();
    }
  });
});

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    return await fn();
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

async function captured(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const o = process.stdout.write.bind(process.stdout);
  let out = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    return { code: await fn(), out };
  } finally {
    process.stdout.write = o;
  }
}

describe("signed certificates end to end", () => {
  it("an account-free repository with no remote verifies against its own default branch, as the loop certified it", async () => {
    const t = tmp("tera-signed-");
    const k = generateKey(t.dir, "factory-2026");
    const f = signedFixture({ keys: [k], keyring: keyringJson("factory-2026", [{ key: k }]) });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    try {
      const { certificate: c, paths } = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      git(f.clone, "remote", "remove", "origin");
      await assert.rejects(verifyAgainstTrustedPolicy(f.clone, c), /no trusted policy ref/, "without a base branch there is nothing to trust");
      assert.deepEqual(await verifyAgainstTrustedPolicy(f.clone, c, undefined, "main"), { valid: true, key_id: "factory-2026" });
      assert.equal(await quiet(() => runCertifyCommand(["verify", paths.certificate], f.clone)), 0, "certify verify reads project.default_base");
    } finally {
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      t.cleanup();
    }
  });

  it("certify signs the certificate and its evidence root with the trusted keyring; verify accepts it", async () => {
    const t = tmp("tera-signed-");
    const k = generateKey(t.dir, "factory-2026");
    const f = signedFixture({ keys: [k], keyring: keyringJson("factory-2026", [{ key: k }]) });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    try {
      const result = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      const c = result.certificate;
      assert.equal(c.verdict, "CERTIFIED");
      assert.equal(c.signature?.key_id, "factory-2026");
      assert.equal(c.signature?.key_provider, "ssh");
      assert.equal(c.evidence_root?.digest, evidenceRootOf(c));
      assert.equal(c.evidence_root?.signature?.key_id, "factory-2026");
      assert.equal(certificateHeadline(c), "CERTIFIED · self-certified by ci@test · signed (factory-2026)");
      const keyring = readTrustedKeyring(f.clone, git(f.clone, "rev-parse", "origin/main"), "keys/keyring.json")!;
      try {
        assert.deepEqual(await verifyCertificate(c, { repoRoot: f.clone, provider: "ssh", keyringPath: keyring.path }), { valid: true, key_id: "factory-2026" });
      } finally {
        keyring.cleanup();
      }
      assert.equal(await quiet(() => runCertifyCommand(["verify", result.paths.certificate], f.clone)), 0);
    } finally {
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      t.cleanup();
    }
  });

  it("verify fails closed on a tampered verdict, a tampered evidence digest and a stripped signature", async () => {
    const t = tmp("tera-signed-");
    const k = generateKey(t.dir, "factory-2026");
    const f = signedFixture({ keys: [k], keyring: keyringJson("factory-2026", [{ key: k }]) });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    try {
      const { certificate: c } = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      const keyring = readTrustedKeyring(f.clone, git(f.clone, "rev-parse", "origin/main"), "keys/keyring.json")!;
      const ctx = { repoRoot: f.clone, provider: "ssh", keyringPath: keyring.path };
      try {
        const forged: Certificate = { ...c, verdict: "CERTIFIED", verifier: { ...c.verifier, mode: "independent" } };
        assert.deepEqual(await verifyCertificate(forged, ctx), { valid: false, part: "certificate", reason: "signature_invalid" });
        const swapped: Certificate = { ...c, checks: { ...c.checks, required: [{ ...c.checks.required[0]!, evidence_digest: "sha256:" + "0".repeat(64) }] } };
        assert.deepEqual(await verifyCertificate(swapped, ctx), { valid: false, part: "evidence_root", reason: "evidence_root_mismatch" });
        const stripped: Certificate = { ...c };
        delete stripped.signature;
        assert.deepEqual(await verifyCertificate(stripped, ctx), { valid: false, part: "certificate", reason: "unsigned" });
        const path = join(t.dir, "forged.json");
        writeFileSync(path, JSON.stringify(forged));
        assert.equal(await quiet(() => runCertifyCommand(["verify", path], f.clone)), 1);
      } finally {
        keyring.cleanup();
      }
    } finally {
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      t.cleanup();
    }
  });

  it("the CLI reports signature_invalid when only the signature of an otherwise unchanged certificate differs", async () => {
    const t = tmp("tera-signed-");
    const k = generateKey(t.dir, "factory-2026");
    const f = signedFixture({ keys: [k], keyring: keyringJson("factory-2026", [{ key: k }]) });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    try {
      const { paths } = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      const original = JSON.parse(readFileSync(paths.certificate, "utf8")) as Certificate;
      const sig = original.signature!.sig;
      // Swap the first character for another base64 one: same field, same length, same structure.
      const altered = { ...original, signature: { ...original.signature!, sig: (sig[0] === "A" ? "B" : "A") + sig.slice(1) } };
      assert.deepEqual(Object.keys(altered), Object.keys(original), "only a value changed, not the structure");
      const tampered = join(t.dir, "tampered.json");
      writeFileSync(tampered, JSON.stringify(altered));
      const ok = await captured(() => runCertifyCommand(["verify", paths.certificate], f.clone));
      assert.equal(ok.code, 0);
      assert.match(ok.out, /VERIFIED — /);
      const bad = await captured(() => runCertifyCommand(["verify", tampered], f.clone));
      assert.equal(bad.code, 1);
      assert.match(bad.out, /NOT VERIFIED — .*signature_invalid/);
    } finally {
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      t.cleanup();
    }
  });

  it("a change cannot sign with a key it added to its own copy of the keyring", async () => {
    const t = tmp("tera-signed-");
    const trusted = generateKey(t.dir, "factory-2026");
    const attacker = generateKey(t.dir, "attacker");
    const f = signedFixture({ keys: [trusted], keyring: keyringJson("factory-2026", [{ key: trusted }]) });
    try {
      commitFile(f.clone, "keys/keyring.json", keyringJson("attacker", [{ key: attacker }]), "PR trusts its own key");
      process.env.TERA_SIGNING_SSH_KEY = attacker.privateKey;
      await assert.rejects(certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" }), (e: unknown) =>
        e instanceof SigningError && e.failure_mode === "certify.signing_failed" && /key_mismatch/.test(e.message));
    } finally {
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      t.cleanup();
    }
  });

  it("a key revoked after issuance no longer verifies the certificates it signed", async () => {
    const t = tmp("tera-signed-");
    const k = generateKey(t.dir, "factory-2026");
    const f = signedFixture({ keys: [k], keyring: keyringJson("factory-2026", [{ key: k }]) });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    try {
      const { certificate: c } = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      const revokedRing = writeKeyring(join(t.dir, "revoked.json"), "factory-2026", [{ key: k, revoked: true }]);
      assert.deepEqual(await verifyCertificate(c, { repoRoot: f.clone, provider: "ssh", keyringPath: revokedRing }), { valid: false, part: "evidence_root", reason: "revoked_key" });
    } finally {
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      t.cleanup();
    }
  });

  it("with signing configured but no keyring at the trusted ref, certification errors rather than emitting unsigned", async () => {
    const t = tmp("tera-signed-");
    const k = generateKey(t.dir, "factory-2026");
    const f = signedFixture({ keys: [k], keyring: "", commitKeyring: false });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    try {
      await assert.rejects(certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" }), (e: unknown) =>
        e instanceof SigningError && e.failure_mode === "certify.keyring_unavailable");
      assert.equal(await quiet(() => runCertifyCommand([], f.clone)), 2);
    } finally {
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      t.cleanup();
    }
  });

  it("signing=none emits an unsigned certificate labelled so; refuse_unsigned makes it NOT_CERTIFIED", async () => {
    const lenient = signedFixture({ keys: [], keyring: "", provider: "none", commitKeyring: false });
    const strict = signedFixture({ keys: [], keyring: "", provider: "none", commitKeyring: false, refuseUnsigned: true });
    try {
      const a = (await certifySubject("HEAD", { repoRoot: lenient.clone, verifierIdentity: "ci@test" })).certificate;
      assert.equal(a.verdict, "CERTIFIED");
      assert.equal("signature" in a, false);
      assert.match(certificateHeadline(a), / · unsigned$/);
      const b = await certifySubject("HEAD", { repoRoot: strict.clone, verifierIdentity: "ci@test" });
      assert.equal(b.certificate.verdict, "NOT_CERTIFIED");
      assert.deepEqual(b.evaluation.decision.reasons, [{ kind: "unsigned_refused" }]);
      assert.deepEqual(await verifyCertificate(a, { repoRoot: lenient.clone, provider: "none" }), { valid: false, part: "certificate", reason: "unsigned" });
    } finally {
      lenient.cleanup();
      strict.cleanup();
    }
  });
});
