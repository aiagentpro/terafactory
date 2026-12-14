// `certify verify` re-reads the evidence a certificate names when
// it is in the repository. An edited, deleted or substituted record fails
// with its reason; a repository without the evidence verifies the
// certificate alone and says so. Real loop run, real ssh signing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { initSigning } from "../../cli/src/certify/signing-setup.ts";
import { checkLocalEvidence } from "../../cli/src/certify/evidence-check.ts";
import { runCertifyCommand } from "../../cli/src/cli/certify.ts";
import type { Certificate } from "../../cli/src/types/generated/certificate.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

async function certified() {
  const f = fixtureRepo(PROJECT);
  const keys = mkdtempSync(join(tmpdir(), "tera-evcheck-keys-"));
  initSigning({ repoRoot: f.root, projectName: "certifiable", keyringPath: ".terafactory-keyring.json", keyPath: join(keys, "k"), commit: true });
  const none = new NoneHarnessClient();
  const agent: HarnessClient = {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
  await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
  const dir = join(f.root, ".terafactory", "certificates");
  const certPath = readdirSync(dir, { recursive: true }).map(String).filter((p) => p.endsWith(".json") && !p.includes("intoto")).map((p) => join(dir, p))[0]!;
  const cert = JSON.parse(readFileSync(certPath, "utf8")) as Certificate;
  const evidence = readdirSync(join(f.root, ".terafactory", "evidence", cert.subject.tree, "command.test_unit")).map((n) => join(f.root, ".terafactory", "evidence", cert.subject.tree, "command.test_unit", n));
  return { root: f.root, certPath, cert, evidence: evidence[0]!, cleanup: () => { f.cleanup(); rmSync(keys, { recursive: true, force: true }); } };
}

async function verify(root: string, certPath: string): Promise<{ code: number; out: string }> {
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    const code = await runCertifyCommand(["verify", certPath, "--policy-ref", "main"], root);
    return { code, out };
  } finally {
    process.stdout.write = write;
  }
}

describe("certify verify re-checks local evidence (KT-138)", () => {
  it("verifies a signed certificate with its evidence intact, and says it re-checked it", async () => {
    const c = await certified();
    try {
      assert.deepEqual(checkLocalEvidence(c.root, c.cert), { kind: "intact", checked: 2 }, "the check's record and the loop's test.integrity record");
      const r = await verify(c.root, c.certPath);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /VERIFIED .* signed by certifiable-/);
      assert.match(r.out, /evidence: 2 record\(s\) re-checked, intact/);
    } finally {
      c.cleanup();
    }
  });

  it("fails when an evidence file was edited after certification, even though the signature still holds", async () => {
    const c = await certified();
    try {
      writeFileSync(c.evidence, readFileSync(c.evidence, "utf8").replace("exit_code: 0", "exit_code: 1"));
      const r = await verify(c.root, c.certPath);
      assert.equal(r.code, 1);
      assert.match(r.out, /NOT VERIFIED — evidence: command\.test_unit \S+ content_hash_mismatch/);
    } finally {
      c.cleanup();
    }
  });

  it("fails when the evidence of a certificate kept in this repository was deleted", async () => {
    const c = await certified();
    try {
      unlinkSync(c.evidence);
      const r = await verify(c.root, c.certPath);
      assert.equal(r.code, 1);
      assert.match(r.out, /NOT VERIFIED — evidence: command\.test_unit \S+ missing/);
      assert.equal(checkLocalEvidence(c.root, c.cert).kind, "broken", "one of its records is gone while another is here");
      rmSync(join(c.root, ".terafactory", "evidence"), { recursive: true, force: true });
      assert.equal(checkLocalEvidence(c.root, c.cert).kind, "not_local", "the same certificate from elsewhere would verify alone");
    } finally {
      c.cleanup();
    }
  });

  it("verifies the certificate alone, and says so, in a repository without the evidence", async () => {
    const c = await certified();
    const other = mkdtempSync(join(tmpdir(), "tera-evcheck-elsewhere-"));
    try {
      cpSync(c.root, other, { recursive: true });
      rmSync(join(other, ".terafactory"), { recursive: true, force: true });
      // An auditor receives the certificate as a file; the evidence stayed with the team.
      cpSync(c.certPath, join(other, "received-certificate.json"));
      const r = await verify(other, join(other, "received-certificate.json"));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /evidence: not in this repository/);
    } finally {
      rmSync(other, { recursive: true, force: true });
      c.cleanup();
    }
  });
});
