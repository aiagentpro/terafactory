// An organization's model keys on the platform are its own (BOOT.12): kept
// in its own file, never in one file every organization shares. The file the
// platform kept for all of them before is taken by the organization whose
// key opens it, and no other; a rotation seals the organization's file again.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { credentialsPath, orgCredentialsPath, readCredentials, resealOrgCredentials, saveCredential, withSealingKeys, type SealingKeys } from "../../cli/src/secrets/credential-store.ts";

// Every organization numbers its keys the same way, so a key id never says whose a file is.
const ring = (orgId: string, versions = 1): SealingKeys & { orgId: string } => {
  const keys = Array.from({ length: versions }, (_, i) => ({ id: `v${i + 1}`, key: randomBytes(32) }));
  return { orgId, current: keys.at(-1)!, get: (id) => keys.find((k) => k.id === id) };
};
const credential = (key: string) => ({ kind: "api_key", values: { ANTHROPIC_API_KEY: key }, saved_at: "2026-10-10T00:00:00Z" }) as unknown as Parameters<typeof saveCredential>[2];

function volume(): { data: string; env: NodeJS.ProcessEnv; done: () => void } {
  const data = mkdtempSync(join(tmpdir(), "tera-org-creds-"));
  return { data, env: { TERA_SERVER_DATA: data }, done: () => rmSync(data, { recursive: true, force: true }) };
}

describe("an organization's model keys are its own (BOOT.12)", () => {
  it("two organizations each save and read their own key, in their own file", () => {
    const v = volume();
    const acme = ring("acme");
    const globex = ring("globex");
    try {
      withSealingKeys(acme, () => saveCredential(v.data, "claude-code", credential("sk-ant-acme-0000"), v.env));
      withSealingKeys(globex, () => saveCredential(v.data, "claude-code", credential("sk-ant-globex-0000"), v.env));
      assert.equal(withSealingKeys(acme, () => readCredentials(v.data, v.env)).credentials["claude-code"]!.values["ANTHROPIC_API_KEY"], "sk-ant-acme-0000");
      assert.equal(withSealingKeys(globex, () => readCredentials(v.data, v.env)).credentials["claude-code"]!.values["ANTHROPIC_API_KEY"], "sk-ant-globex-0000");
      assert.ok(existsSync(orgCredentialsPath(v.data, "acme")) && existsSync(orgCredentialsPath(v.data, "globex")));
      assert.ok(!existsSync(join(v.data, "agent-credentials.enc")), "no file is shared");
    } finally {
      v.done();
    }
  });

  it("outside an organization's keyring, a Team Server keeps its one file as before", () => {
    const v = volume();
    try {
      assert.equal(credentialsPath("/repo", v.env), join(v.data, "agent-credentials.enc"));
      assert.equal(withSealingKeys(ring("acme"), () => credentialsPath("/repo", v.env)), orgCredentialsPath(v.data, "acme"));
    } finally {
      v.done();
    }
  });

  it("the file every organization shared goes to the organization whose key opens it, and to no other", () => {
    const v = volume();
    const acme = ring("acme");
    const globex = ring("globex");
    const shared = join(v.data, "agent-credentials.enc");
    try {
      // How the platform kept it before: one file, sealed under acme's key by a keyring that named no organization.
      const acmeBefore: SealingKeys = { current: acme.current, get: acme.get };
      withSealingKeys(acmeBefore, () => saveCredential(v.data, "claude-code", credential("sk-ant-acme-1111"), v.env));
      assert.ok(existsSync(shared));
      assert.deepEqual(withSealingKeys(globex, () => readCredentials(v.data, v.env)).credentials, {}, "another organization reads nothing of it");
      assert.ok(existsSync(shared), "and leaves it for its owner");
      assert.equal(withSealingKeys(acme, () => readCredentials(v.data, v.env)).credentials["claude-code"]!.values["ANTHROPIC_API_KEY"], "sk-ant-acme-1111");
      assert.ok(!existsSync(shared) && existsSync(orgCredentialsPath(v.data, "acme")), "its owner takes it");
    } finally {
      v.done();
    }
  });

  it("a rotation seals the organization's file under its newest key, so it reads after the old key is retired", () => {
    const v = volume();
    const before = ring("acme", 1);
    try {
      withSealingKeys(before, () => saveCredential(v.data, "codex", credential("sk-openai-acme-2222"), v.env));
      const newer = { id: "v2", key: randomBytes(32) };
      const both: SealingKeys & { orgId: string } = { orgId: "acme", current: newer, get: (id) => (id === "v1" ? before.current : id === "v2" ? newer : undefined) };
      assert.equal(resealOrgCredentials(v.data, both), 1);
      const retired: SealingKeys & { orgId: string } = { orgId: "acme", current: newer, get: (id) => (id === "v2" ? newer : undefined) };
      assert.equal(withSealingKeys(retired, () => readCredentials(v.data, v.env)).credentials["codex"]!.values["ANTHROPIC_API_KEY"], "sk-openai-acme-2222");
      assert.equal(resealOrgCredentials(v.data, ring("globex")), 0, "an organization with no keys saved has nothing to seal");
    } finally {
      v.done();
    }
  });
});
