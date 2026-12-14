// FR-CERT-04, design.md §13.7: "See what tampering does" on a
// signed record. The real verifier (real ssh signatures, keyring from the
// trusted ref) and the real evidence check refuse the copies changed in
// memory, the original still verifies, nothing under .terafactory changes,
// and the route follows the record's own read rules.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { certifySubject } from "../../cli/src/certify/certify.ts";
import { verifyAgainstTrustedPolicy } from "../../cli/src/certify/verify.ts";
import { tamperCheck, type TamperCheck } from "../../cli/src/floor/tamper.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { generateKey, keyringJson } from "../certify/keys.ts";
import { signedFixture } from "../certify/signed-fixture.ts";
import type { OriginClone } from "../certify/git-fixture.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

/** Every file under `dir` with its content hash, to show a check changed nothing. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

describe("see what tampering does (KT-182)", () => {
  let keys: string;
  let f: OriginClone;
  let cert: Certificate;
  let floor: TestFloor;
  const members: { id: string; roles: Persona[] }[] = [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "aud", roles: ["auditor"] }, { id: "mgr", roles: ["executive"] }, { id: "req", roles: ["stakeholder"] }];
  const verify = (c: Certificate) => verifyAgainstTrustedPolicy(f.clone, c);

  before(async () => {
    keys = mkdtempSync(join(tmpdir(), "tera-tamper-keys-"));
    const k = generateKey(keys, "factory-2026");
    f = signedFixture({ keys: [k], keyring: keyringJson("factory-2026", [{ key: k }]) });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    const result = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
    delete process.env.TERA_SIGNING_SSH_KEY;
    cert = result.certificate;
    // The decision the loop records beside the certificate, so the floor lists it.
    const registry = RunRegistry.create(join(f.clone, ".terafactory", "runtime", "runs", "RUN-1"), "unit/U-1", { kind: "system", component: "test" }, undefined, { runId: "RUN-1" });
    registry.recordUnitEvent("U-1", "certify.decided", {
      verdict: cert.verdict, certificate_id: cert.certificate_id, self_certified: true,
      certificate_digest: `sha256:${createHash("sha256").update(readFileSync(result.paths.certificate)).digest("hex")}`,
    }, { kind: "system", component: "certifier" });
    floor = await startFloor(f.clone, { provider: "local", membership: { source: "static", static: members } }, {
      context: { project: { name: "demo", defaultBranch: "main", trackers: [] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: {} }), verifyCertificate: verify },
    });
  });
  after(async () => {
    await floor.close();
    f.cleanup();
    rmSync(keys, { recursive: true, force: true });
  });

  it("refuses the changed certificate and the changed evidence with the verifier's own reasons, and leaves the original verifying and untouched", async () => {
    assert.equal(cert.verdict, "CERTIFIED");
    const before = snapshot(join(f.clone, ".terafactory"));
    const t = await tamperCheck(f.clone, cert, verify, true);
    assert.deepEqual(t.certificate, { changed: "the test.unit check changed from Passed to Failed in a copy of the certificate", refused: true, result: "certificate: signature_invalid" });
    assert.deepEqual(t.evidence, { changed: "the test.unit check changed from Passed to Failed in a copy of its evidence record", refused: true, result: "evidence: content_hash_mismatch" });
    assert.equal(t.original_intact, true);
    assert.deepEqual(snapshot(join(f.clone, ".terafactory")), before, "nothing on disk changed");
    assert.match((await tamperCheck(f.clone, cert, verify, false)).certificate.changed, /^one check changed/, "no gate named when the viewer cannot read outcomes");
  });

  it("runs from the record page for any role that may read the record, and refuses the others", async () => {
    for (const who of ["op", "aud"]) {
      await floor.signIn(who);
      const r = await floor.call(`/api/records/${cert.certificate_id}/tamper-check`);
      assert.equal(r.status, 200, `${who}: ${r.body}`);
      const t = JSON.parse(r.body) as TamperCheck;
      assert.equal(t.certificate.refused && t.evidence!.refused && t.original_intact, true);
    }
    await floor.signIn("req");
    const denied = await floor.call(`/api/records/${cert.certificate_id}/tamper-check`);
    assert.equal(denied.status, 403);
    assert.equal(JSON.parse(denied.body).failure_mode, "authz.denied");
  });

  it("has nothing to show on a record that does not verify", async () => {
    await floor.signIn("op");
    const dir = join(f.clone, ".terafactory", "evidence", cert.subject.tree, "test.unit");
    const file = join(dir, readdirSync(dir).find((n) => n.endsWith(".yaml"))!);
    const original = readFileSync(file, "utf8");
    try {
      rmSync(file);
      const r = await floor.call(`/api/records/${cert.certificate_id}/tamper-check`);
      assert.equal(r.status, 409);
      assert.equal(JSON.parse(r.body).failure_mode, "floor.tamper_unavailable");
    } finally {
      writeFileSync(file, original);
    }
  });
});
