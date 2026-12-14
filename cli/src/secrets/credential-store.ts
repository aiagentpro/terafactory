// The agents' credentials (design.md §11.11): each agent's own
// model-provider credential, kept encrypted (AES-256-GCM) in the project's
// runtime directory, never in the repository, never shown back. The key is
// TERA_CREDENTIALS_KEY (32 bytes, base64) when the environment sets it, as a
// Team Server should from outside its volume; else a key file made once
// beside the agents' own sign-ins in HOME, mode 0600. On the platform each
// organization's requests run inside its keyring (withSealingKeys):
// its files are sealed under its own key, named in the file, and never under
// a host key. Every value read is registered for redaction before it is used
// (FR-AUDIT-02, NFR-SAAS-03).

import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { registerSecretValues } from "../harness/redaction.ts";

export const CREDENTIALS_SCHEMA_VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
// Binds the ciphertext to what it is, so a blob from elsewhere does not decrypt as credentials.
export const CREDENTIALS_AAD = "terafactory-agent-credentials-v1";

export interface CredentialTest {
  readonly ok: boolean;
  readonly at: string;
  /** What the provider answered, redacted; never the credential. */
  readonly detail: string;
}

export interface StoredCredential {
  /** The credential kind (agent-credentials.ts), e.g. anthropic_api_key or bedrock. */
  readonly kind: string;
  /** Variable name → value, as the agent reads them. */
  readonly values: Readonly<Record<string, string>>;
  /** Spend per calendar month at which the agent is set aside for the rest of the month; none when absent. */
  readonly monthly_limit_usd?: number;
  readonly saved_at: string;
  readonly saved_by: string;
  readonly test?: CredentialTest;
}

export interface CredentialFile {
  readonly schema_version: number;
  readonly credentials: Readonly<Record<string, StoredCredential>>;
}

export class CredentialStoreError extends Error {
  constructor(readonly failure_mode: "credentials.key_invalid" | "credentials.unreadable" | "credentials.key_retired", message: string) {
    super(message);
    this.name = "CredentialStoreError";
  }
}

const CREDENTIALS_FILE = "agent-credentials.enc";

/** An organization's own credentials file on the platform: its model keys, never shared with another organization. */
export const orgCredentialsPath = (dataDir: string, orgId: string): string => join(dataDir, "orgs", orgId, CREDENTIALS_FILE);

/**
 * The project's credentials file: on a Team Server one file on the data
 * volume, shared by every project; on the platform, inside an
 * organization's keyring, that organization's own file.
 */
export const credentialsPath = (consumerRoot: string, env: NodeJS.ProcessEnv = process.env): string => {
  const data = env["TERA_SERVER_DATA"];
  const org = scoped.getStore()?.orgId;
  if (data && org) return orgCredentialsPath(data, org);
  return data ? join(data, CREDENTIALS_FILE) : join(runtimeDir(consumerRoot), CREDENTIALS_FILE);
};

/** Where the key lives when TERA_CREDENTIALS_KEY is not set. */
export const keyFilePath = (env: NodeJS.ProcessEnv): string => join(env["HOME"] ?? homedir(), ".config", "terafactory", "credentials.key");

/** A keyring sealed files are kept under in place of the store's own key: an organization's on the platform. */
export interface SealingKeys {
  /** The organization the keys are, on the platform: its files are its own. */
  readonly orgId?: string;
  readonly current: { readonly id: string; readonly key: Buffer };
  get(id: string): { readonly id: string; readonly key: Buffer } | undefined;
}

const scoped = new AsyncLocalStorage<SealingKeys>();

/** Runs `fn` with every sealed file read and written under `keys`. */
export function withSealingKeys<T>(keys: SealingKeys, fn: () => T): T {
  return scoped.run(keys, fn);
}

/** Whether this call runs inside a keyring, where nothing may be kept in clear. */
export const sealingScoped = (): boolean => scoped.getStore() !== undefined;

/** Whether this runs on a server (a Team Server, or the platform's per-organization work), where agents bill the company's saved credential. */
export const onServer = (env: NodeJS.ProcessEnv = process.env): boolean => env["TERA_SERVER_DATA"] !== undefined || sealingScoped();

function storeKey(env: NodeJS.ProcessEnv, create: boolean): Buffer | null {
  const fromEnv = env["TERA_CREDENTIALS_KEY"];
  if (fromEnv !== undefined && fromEnv !== "") {
    const key = Buffer.from(fromEnv, "base64");
    if (key.length !== KEY_BYTES) throw new CredentialStoreError("credentials.key_invalid", `TERA_CREDENTIALS_KEY must be ${KEY_BYTES} bytes in base64 (openssl rand -base64 32)`);
    return key;
  }
  const file = keyFilePath(env);
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
    if (key.length !== KEY_BYTES) throw new CredentialStoreError("credentials.key_invalid", `${file} does not hold a ${KEY_BYTES}-byte key`);
    return key;
  }
  if (!create) return null;
  const key = randomBytes(KEY_BYTES);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, `${key.toString("base64")}\n`);
  chmodSync(file, 0o600);
  return key;
}

const EMPTY: CredentialFile = { schema_version: CREDENTIALS_SCHEMA_VERSION, credentials: {} };

/**
 * A sealed file's contents (AES-256-GCM under the store's key, bound to
 * `aad`), or null when there is no file. `what` names it in the refusal a
 * missing key, a wrong key or a changed file gives.
 */
export function openSealed(path: string, aad: string, what: string, env: NodeJS.ProcessEnv = process.env): unknown {
  if (!existsSync(path)) return null;
  let blob: { iv: string; tag: string; data: string; key_id?: string };
  try {
    blob = JSON.parse(readFileSync(path, "utf8")) as typeof blob;
  } catch (err) {
    throw new CredentialStoreError("credentials.unreadable", `${what} cannot be read (${(err as Error).message.split("\n")[0]}); save them again`);
  }
  const ring = scoped.getStore();
  if (ring && blob.key_id === undefined) throw new CredentialStoreError("credentials.unreadable", `${what} were not sealed under this organization's key; save them again`);
  const key = ring ? ring.get(blob.key_id!)?.key : storeKey(env, false);
  if (ring && !key) throw new CredentialStoreError("credentials.key_retired", `${what} were sealed under key ${blob.key_id}, which this organization no longer holds; save them again`);
  if (!key) throw new CredentialStoreError("credentials.unreadable", `${what} are saved but their key is missing (TERA_CREDENTIALS_KEY or ${keyFilePath(env)}); set the key, or save them again`);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.data, "base64")), decipher.final()]).toString("utf8")) as unknown;
  } catch (err) {
    // A wrong key, a torn or tampered file: GCM refuses it, and nothing of it is used.
    throw new CredentialStoreError("credentials.unreadable", `${what} cannot be read with this key (${(err as Error).message.split("\n")[0]}); save them again`);
  }
}

/** Seals `value` into `path` with a fresh IV, mode 0600; removes the file when `value` is null. */
export function sealTo(path: string, aad: string, value: unknown, env: NodeJS.ProcessEnv = process.env): void {
  if (value === null) {
    rmSync(path, { force: true });
    return;
  }
  const ring = scoped.getStore();
  const key = ring ? ring.current.key : storeKey(env, true)!;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify({ schema_version: CREDENTIALS_SCHEMA_VERSION, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"), ...(ring ? { key_id: ring.current.id } : {}) })}\n`);
  chmodSync(path, 0o600);
}

/**
 * Before credentials were kept per organization, the platform kept one file
 * for every organization, sealed under whichever saved last. It becomes the
 * file of the organization whose key opens it, and no other's.
 */
function adoptSharedFile(env: NodeJS.ProcessEnv): void {
  const data = env["TERA_SERVER_DATA"];
  const org = scoped.getStore()?.orgId;
  if (!data || !org) return;
  const own = orgCredentialsPath(data, org);
  const shared = join(data, CREDENTIALS_FILE);
  if (existsSync(own) || !existsSync(shared)) return;
  try {
    openSealed(shared, CREDENTIALS_AAD, "the agents' credentials", env);
  } catch (err) {
    // Another organization's file: this one's key cannot open it, so it is left for its owner.
    if (err instanceof CredentialStoreError) return;
    throw err;
  }
  mkdirSync(dirname(own), { recursive: true });
  renameSync(shared, own);
}

/** The stored credentials, decrypted, every value registered for redaction; empty when none were saved. */
export function readCredentials(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): CredentialFile {
  adoptSharedFile(env);
  const parsed = openSealed(credentialsPath(consumerRoot, env), CREDENTIALS_AAD, "the agents' credentials", env) as CredentialFile | null;
  if (!parsed) return EMPTY;
  for (const c of Object.values(parsed.credentials)) registerSecretValues(Object.values(c.values));
  return parsed;
}

/** Whether a server keeps no agent's credential: then Settings refuses Claude Code and Codex until one is saved. */
export function noAgentKeySaved(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!onServer(env)) return false;
  try {
    return Object.keys(readCredentials(consumerRoot, env).credentials).length === 0;
  } catch (err) {
    // A file saved but unreadable is a key saved: Connections and Settings say what is wrong with it.
    if (err instanceof CredentialStoreError) return false;
    throw err;
  }
}

/** What to do when no agent works for the project: on a server, the one setup card on the Agents page, which takes the key too. */
export const chooseAgentStep = (consumerRoot: string, env: NodeJS.ProcessEnv = process.env): string =>
  !onServer(env) ? "choose one in Settings"
  : noAgentKeySaved(consumerRoot, env) ? "set it up on the Agents page: choose the agent and paste its model key"
  : "set it up on the Agents page, which uses the key your organization saved";

/** Replaces the stored credentials, encrypted with a fresh IV. */
export function writeCredentials(consumerRoot: string, file: CredentialFile, env: NodeJS.ProcessEnv = process.env): void {
  sealTo(credentialsPath(consumerRoot, env), CREDENTIALS_AAD, Object.keys(file.credentials).length === 0 ? null : file, env);
}

export function saveCredential(consumerRoot: string, agent: string, credential: StoredCredential, env: NodeJS.ProcessEnv = process.env): void {
  const now = readCredentials(consumerRoot, env);
  registerSecretValues(Object.values(credential.values));
  writeCredentials(consumerRoot, { schema_version: CREDENTIALS_SCHEMA_VERSION, credentials: { ...now.credentials, [agent]: credential } }, env);
}

export function forgetCredential(consumerRoot: string, agent: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const now = readCredentials(consumerRoot, env);
  if (!(agent in now.credentials)) return false;
  const rest = Object.fromEntries(Object.entries(now.credentials).filter(([a]) => a !== agent));
  writeCredentials(consumerRoot, { schema_version: CREDENTIALS_SCHEMA_VERSION, credentials: rest }, env);
  return true;
}

/** The connections' tokens where nothing may be kept in clear: sealed beside the checkout in place of .env. */
export const sealedEnvPath = (consumerRoot: string): string => join(runtimeDir(consumerRoot), "connections.enc");
export const SEALED_ENV_AAD = "terafactory-connections-env-v1";

/** The sealed connection variables, registered for redaction; empty when there are none. */
export function readSealedEnv(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const vars = (openSealed(sealedEnvPath(consumerRoot), SEALED_ENV_AAD, "the connections' tokens", env) as Record<string, string> | null) ?? {};
  registerSecretValues(Object.values(vars));
  return vars;
}

/** Sets (a string) or removes (null) sealed connection variables. */
export function writeSealedEnv(consumerRoot: string, changes: Readonly<Record<string, string | null>>, env: NodeJS.ProcessEnv = process.env): void {
  const vars: Record<string, string> = { ...readSealedEnv(consumerRoot, env) };
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) delete vars[k];
    else vars[k] = v;
  }
  sealTo(sealedEnvPath(consumerRoot), SEALED_ENV_AAD, Object.keys(vars).length === 0 ? null : vars, env);
}

/** The project's secrets for its checks (services/project-secrets.ts). */
export const projectSecretsPath = (consumerRoot: string): string => join(runtimeDir(consumerRoot), "project-secrets.enc");
export const PROJECT_SECRETS_AAD = "terafactory-project-secrets-v1";

/** Every sealed file a checkout may hold, with what binds each. */
const CHECKOUT_SEALED_FILES: readonly { readonly path: (root: string) => string; readonly aad: string; readonly what: string }[] = [
  { path: (root) => credentialsPath(root, {}), aad: CREDENTIALS_AAD, what: "the agents' credentials" },
  { path: sealedEnvPath, aad: SEALED_ENV_AAD, what: "the connections' tokens" },
  { path: projectSecretsPath, aad: PROJECT_SECRETS_AAD, what: "the project's secrets" },
];

/** Seals an organization's own credentials file again under its keyring's newest key; 1 when there was one, else 0. */
export function resealOrgCredentials(dataDir: string, keys: SealingKeys & { readonly orgId: string }): number {
  const env = { TERA_SERVER_DATA: dataDir };
  return withSealingKeys(keys, () => {
    const file = readCredentials(dataDir, env);
    if (Object.keys(file.credentials).length === 0) return 0;
    writeCredentials(dataDir, file, env);
    return 1;
  });
}

/** Seals every sealed file of a checkout again under the keyring's newest key; returns how many were. */
export function resealCheckout(consumerRoot: string, keys: SealingKeys): number {
  return withSealingKeys(keys, () => {
    let n = 0;
    for (const f of CHECKOUT_SEALED_FILES) {
      const value = openSealed(f.path(consumerRoot), f.aad, f.what);
      if (value === null) continue;
      sealTo(f.path(consumerRoot), f.aad, value);
      n += 1;
    }
    return n;
  });
}
