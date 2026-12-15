// A certificate may carry extension sections only an extension derives from evidence and recomputes: a verifier with none
// registered refuses to vouch for them and says so, typed; with one that recomputes them, it verifies as before.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { certifySubject } from "../../cli/src/certify/certify.ts";
import { verifyInRepository } from "../../cli/src/certify/verify.ts";
import { ExtensionRegistry, extensions } from "../../cli/src/extension/registry.ts";
import type { Extension } from "../../cli/src/extension/extension.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { signedFixture } from "./signed-fixture.ts";
import { generateKey, keyringJson } from "./keys.ts";

const SECTION: NonNullable<Certificate["extensions"]>[string] = { items: [{ id: "stub", gate_id: "stub.gate", outcome: "PASS" }], total: 1 };
const sectionExtension = (recompute: () => string | null): Extension => ({ id: "sections-stub", certificate: { sections: ["stub_section"], build: () => ({ stub_section: SECTION }), recompute } });

describe("certificate sections no registered extension recomputes", () => {
  it("are named by the registry only when the certificate carries them and no extension handles them", () => {
    const empty = new ExtensionRegistry();
    assert.deepEqual(empty.unverifiedSections({}), []);
    assert.deepEqual(empty.unverifiedSections({ extensions: { stub_section: SECTION } }), ["stub_section"]);
    const handled = new ExtensionRegistry();
    handled.register(sectionExtension(() => null));
    assert.deepEqual(handled.unverifiedSections({ extensions: { stub_section: SECTION } }), []);
  });

  it("make verification refuse with the typed sections, and verify again once an extension recomputes them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-sections-"));
    const k = generateKey(dir, "factory-2026");
    const f = signedFixture({ keys: [k], keyring: keyringJson("factory-2026", [{ key: k }]) });
    process.env.TERA_SIGNING_SSH_KEY = k.privateKey;
    const installed = (extensions as unknown as { installed: Extension[] }).installed;
    try {
      extensions.register(sectionExtension(() => null));
      const { certificate } = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      assert.deepEqual(certificate.extensions, { stub_section: SECTION });
      const withIt = await verifyInRepository(f.clone, certificate, false, undefined);
      assert.equal(withIt.verified, true, "an extension that recomputes the section lets it verify");

      // A process with no extension registered: the open edition.
      installed.splice(0);
      const open = await verifyInRepository(f.clone, certificate, false, undefined);
      assert.equal(open.verified, false);
      assert.deepEqual(open.verified === false ? open.unverified_sections : undefined, ["stub_section"]);
      assert.match(open.verified === false ? open.reason : "", /not verified: the certificate's stub_section extension section cannot be recomputed by this verifier/);

      // The section is sealed with the verdict: without it the same evidence digests differently.
      const { certificate: plain } = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      assert.equal(plain.extensions, undefined);
      assert.notEqual(plain.inputs_digest, certificate.inputs_digest);

      // An extension that finds the section does not follow from the evidence still refuses it.
      extensions.register(sectionExtension(() => "stub_section: its items do not follow from its evidence"));
      const refused = await verifyInRepository(f.clone, certificate, false, undefined);
      assert.deepEqual(refused, { verified: false, reason: "stub_section: its items do not follow from its evidence" });
    } finally {
      installed.splice(0);
      delete process.env.TERA_SIGNING_SSH_KEY;
      f.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
