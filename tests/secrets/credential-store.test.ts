// AC1: agents' credentials are kept encrypted (AES-256-GCM), never
// in plain text on disk, refused under a wrong key or after tampering, and
// redacted everywhere once read.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialsPath, CredentialStoreError, forgetCredential, keyFilePath, readCredentials, saveCredential } from "../../cli/src/secrets/credential-store.ts";
import { redactText } from "../../cli/src/harness/redaction.ts";

const SECRET = "sk-ant-" + "TEST-only-a1b2c3d4e5f6g7h8";
const cred = { kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: SECRET }, saved_at: "2026-10-05T10:00:00Z", saved_by: "admin" };

function withRoot(fn: (root: string, env: NodeJS.ProcessEnv) => void): void {
  const root = mkdtempSync(join(tmpdir(), "tera-creds-"));
  try {
    fn(root, { HOME: join(root, "home"), TERA_CREDENTIALS_KEY: randomBytes(32).toString("base64") });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("agent credential store", () => {
  it("round-trips a credential and never writes its value in plain text", () => withRoot((root, env) => {
    saveCredential(root, "claude-code", cred, env);
    const onDisk = readFileSync(credentialsPath(root), "utf8");
    assert.doesNotMatch(onDisk, /sk-ant|ANTHROPIC_API_KEY|anthropic_api_key/);
    assert.equal(statSync(credentialsPath(root)).mode & 0o777, 0o600);
    assert.deepEqual(readCredentials(root, env).credentials["claude-code"], cred);
    assert.equal(redactText(`key ${SECRET}`).includes(SECRET), false, "a read value is redacted from then on");
  }));

  it("refuses a wrong key and a tampered file, using nothing of either", () => withRoot((root, env) => {
    saveCredential(root, "claude-code", cred, env);
    const wrong = { ...env, TERA_CREDENTIALS_KEY: randomBytes(32).toString("base64") };
    assert.throws(() => readCredentials(root, wrong), (e: unknown) => e instanceof CredentialStoreError && e.failure_mode === "credentials.unreadable");
    const blob = JSON.parse(readFileSync(credentialsPath(root), "utf8")) as { data: string };
    const flipped = Buffer.from(blob.data, "base64");
    flipped[0] = flipped[0]! ^ 0xff;
    writeFileSync(credentialsPath(root), JSON.stringify({ ...blob, data: flipped.toString("base64") }));
    assert.throws(() => readCredentials(root, env), (e: unknown) => e instanceof CredentialStoreError && e.failure_mode === "credentials.unreadable");
  }));

  it("makes a 0600 key file once when the environment names no key", () => withRoot((root, env) => {
    const noKey = { HOME: env["HOME"] };
    saveCredential(root, "codex", { ...cred, kind: "openai_api_key", values: { OPENAI_API_KEY: "sk-test-1234567890" } }, noKey);
    assert.equal(statSync(keyFilePath(noKey)).mode & 0o777, 0o600);
    assert.equal(readCredentials(root, noKey).credentials["codex"]!.values["OPENAI_API_KEY"], "sk-test-1234567890");
  }));

  it("names a missing key instead of starting over, and refuses a key of the wrong size", () => withRoot((root, env) => {
    saveCredential(root, "claude-code", cred, env);
    assert.throws(() => readCredentials(root, { HOME: env["HOME"] }), /key is missing/);
    assert.throws(() => saveCredential(root, "codex", cred, { ...env, TERA_CREDENTIALS_KEY: "c2hvcnQ=" }), (e: unknown) => e instanceof CredentialStoreError && e.failure_mode === "credentials.key_invalid");
  }));

  it("forgets one agent's credential and removes the file with the last", () => withRoot((root, env) => {
    saveCredential(root, "claude-code", cred, env);
    saveCredential(root, "codex", { ...cred, kind: "openai_api_key", values: { OPENAI_API_KEY: "sk-x-123456789" } }, env);
    assert.equal(forgetCredential(root, "claude-code", env), true);
    assert.deepEqual(Object.keys(readCredentials(root, env).credentials), ["codex"]);
    assert.equal(forgetCredential(root, "claude-code", env), false);
    forgetCredential(root, "codex", env);
    assert.equal(existsSync(credentialsPath(root)), false);
  }));
});
