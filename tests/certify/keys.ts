// Real OpenSSH ed25519 keys and keyrings for the signing tests; generated
// per test in a temp directory, never committed.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export interface TestKey {
  readonly key_id: string;
  readonly privateKey: string;
  readonly publicKey: string;
}

export function generateKey(dir: string, key_id: string): TestKey {
  const privateKey = join(dir, key_id);
  const r = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", key_id, "-f", privateKey], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ssh-keygen: ${r.stderr}`);
  return { key_id, privateKey, publicKey: readFileSync(`${privateKey}.pub`, "utf8").trim() };
}

export interface KeyringEntry {
  readonly key: TestKey;
  readonly valid_from?: string;
  readonly valid_until?: string;
  readonly revoked?: boolean;
}

export function keyringJson(current: string, entries: readonly KeyringEntry[]): string {
  return `${JSON.stringify({
    schema_version: 1,
    current,
    keys: entries.map((e) => ({
      key_id: e.key.key_id,
      public_key: e.key.publicKey,
      valid_from: e.valid_from ?? "2026-01-01T00:00:00Z",
      ...(e.valid_until ? { valid_until: e.valid_until } : {}),
      revoked: e.revoked ?? false,
    })),
  }, null, 2)}\n`;
}

export function writeKeyring(path: string, current: string, entries: readonly KeyringEntry[]): string {
  writeFileSync(path, keyringJson(current, entries));
  return path;
}
