// One-command signing setup (FR-CERT-05, design.md §9.7). Creates
// an ed25519 key outside the repository, records its public half in the
// committed keyring, turns on `signing.provider: ssh`, and points
// TERA_SIGNING_SSH_KEY at the key in the git-ignored .env the adapter loader
// already reads — so certificates are signed without a manual export. The
// private key never enters the repository.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseDocument } from "yaml";

import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import { ignoreEnvFile, setEnvVar } from "../config/env-file.ts";
import { setYamlValue } from "../config/yaml-edit.ts";
import { canSavePolicy, commitPolicy, ConfigCommitError, defaultBase, type ConfigChangeActor } from "../services/config-commit.ts";
import { configPathFor, managedFilePath, settingsManaged } from "../config/managed-settings.ts";
import { recordManagedFile } from "../services/settings-history.ts";
import { createHash } from "node:crypto";

// ssh-keygen and local git on an existing clone; 30s covers a cold machine.
const COMMAND_TIMEOUT_MS = 30_000;
const CONFIG_FILE = "agentic.config.yaml";
const ENV_FILE = ".env";
const KEY_ENV = "TERA_SIGNING_SSH_KEY";
const KEY_ID = /^[A-Za-z0-9._-]+$/;

export class SigningSetupError extends Error {
  constructor(message: string, readonly failure_mode: "signing.key_in_repository" | "signing.keygen_failed" | "signing.keyring_invalid" | "signing.commit_failed" | "signing.invalid_key_id") {
    super(message);
    this.name = "SigningSetupError";
  }
}

export interface Keyring {
  readonly schema_version: 1;
  current: string;
  keys: { key_id: string; public_key: string; valid_from: string; valid_until?: string; revoked: boolean }[];
}

export interface SigningInitOptions {
  readonly repoRoot: string;
  readonly projectName: string;
  /** Repository path of the keyring (`signing.keyring`). */
  readonly keyringPath: string;
  readonly keyPath?: string;
  readonly keyId?: string;
  /** Commit the config and keyring as a policy change (the certifier reads both from the trusted branch). */
  readonly commit?: boolean;
  /** The person the commit names. */
  readonly who?: ConfigChangeActor;
  readonly now?: () => Date;
}

export interface SigningInitResult {
  readonly keyPath: string;
  readonly keyId: string;
  readonly createdKey: boolean;
  readonly addedToKeyring: boolean;
  readonly committed: boolean;
}

/** The private key's file name for a project. */
export function keyFileName(projectName: string): string {
  return `${projectName.replace(/[^A-Za-z0-9._-]/g, "-")}-ed25519`;
}

/** Default private-key location: under the user's config directory, never the repository. */
export function defaultKeyPath(projectName: string): string {
  return join(homedir(), ".config", "terafactory", "keys", keyFileName(projectName));
}

/** Sets up signing for the repository; idempotent — a second run changes nothing. Throws SigningSetupError. */
export function initSigning(opts: SigningInitOptions): SigningInitResult {
  const keyPath = resolve(opts.keyPath ?? defaultKeyPath(opts.projectName));
  const inside = relative(resolve(opts.repoRoot), keyPath);
  if (!inside.startsWith("..") && !isAbsolute(inside)) {
    throw new SigningSetupError(`the private key must live outside the repository, got ${keyPath}`, "signing.key_in_repository");
  }
  const now = (opts.now ?? (() => new Date()))();
  const keyId = opts.keyId ?? `${opts.projectName}-${now.toISOString().slice(0, 10).replace(/-/g, "")}`.replace(/[^A-Za-z0-9._-]/g, "-");
  if (!KEY_ID.test(keyId)) throw new SigningSetupError(`key id ${JSON.stringify(keyId)} must match ${KEY_ID}`, "signing.invalid_key_id");

  if (opts.commit === true && existsSync(configPathFor(opts.repoRoot)) && !canSavePolicy(opts.repoRoot)) {
    const base = defaultBase(opts.repoRoot);
    throw new SigningSetupError(`signing is committed on a policy branch cut from ${base}; check out ${base} or the open tera/policy- branch first`, "signing.commit_failed");
  }
  const createdKey = ensureKey(keyPath, opts.projectName);
  const publicKey = readFileSync(`${keyPath}.pub`, "utf8").trim();
  // On the platform the keyring is kept with the settings, never in the repository (ADR-090 D4): the certifier trusts that copy.
  const managed = settingsManaged(opts.repoRoot);
  const keyringFile = keyringFileFor(opts.repoRoot, opts.keyringPath);
  const next = recordInKeyring(existsSync(keyringFile) ? parseKeyring(keyringFile) : null, publicKey, keyId, now);
  if (next && managed) recordManagedFile(opts.repoRoot, "keyring.json", keyringText(next), `turned on certificate signing with ${next.current}`, opts.who);
  else if (next) writeKeyring(keyringFile, next);
  const addedToKeyring = next !== null;
  enableSshSigning(configPathFor(opts.repoRoot));
  setEnvVar(join(opts.repoRoot, ENV_FILE), KEY_ENV, keyPath);
  // A platform checkout hides its .env in .git/info/exclude; the repository's .gitignore is not terafactory's to edit there.
  if (!managed) ignoreEnvFile(join(opts.repoRoot, ".gitignore"));
  let committed = false;
  try {
    committed = opts.commit === true && commitPolicy(opts.repoRoot, [CONFIG_FILE, opts.keyringPath, ".gitignore"].filter((p) => existsSync(p === CONFIG_FILE ? configPathFor(opts.repoRoot) : join(opts.repoRoot, p))), "Turn on certificate signing (terafactory signing init)", opts.who);
  } catch (err) {
    if (err instanceof ConfigCommitError) throw new SigningSetupError(err.message, "signing.commit_failed");
    throw err;
  }
  return { keyPath, keyId: currentKeyId(keyringFile), createdKey, addedToKeyring, committed };
}

function ensureKey(keyPath: string, projectName: string): boolean {
  if (existsSync(keyPath) && existsSync(`${keyPath}.pub`)) return false;
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const run = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `terafactory-${projectName}`, "-f", keyPath], { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS });
  if (run.status !== 0 || run.error) throw new SigningSetupError(`ssh-keygen failed: ${(run.stderr || run.error?.message || String(run.status)).trim()}`, "signing.keygen_failed");
  chmodSync(keyPath, 0o600);
  return true;
}

/** The keyring with the key as current, or null when it already is; the caller writes it. */
function recordInKeyring(current: Keyring | null, publicKey: string, keyId: string, now: Date): Keyring | null {
  const material = (line: string) => line.split(/\s+/).slice(0, 2).join(" ");
  const keyring: Keyring = current ? structuredClone(current) : { schema_version: 1, current: keyId, keys: [] };
  const existing = keyring.keys.find((k) => material(k.public_key) === material(publicKey) && !k.revoked);
  if (existing && keyring.current === existing.key_id) return null;
  if (existing) {
    keyring.current = existing.key_id;
  } else {
    if (keyring.keys.some((k) => k.key_id === keyId)) throw new SigningSetupError(`keyring already has a different key named ${keyId}; pass --key-id`, "signing.invalid_key_id");
    keyring.keys.push({ key_id: keyId, public_key: publicKey, valid_from: now.toISOString(), revoked: false });
    keyring.current = keyId;
  }
  return keyring;
}

/** Where the project's keyring is: the platform's copy when it keeps the settings, else the repository's file. */
export function keyringFileFor(repoRoot: string, keyringPath: string): string {
  return settingsManaged(repoRoot) ? managedFilePath(repoRoot, "keyring.json") : join(repoRoot, keyringPath);
}

/**
 * During a hosted setup the keyring was made in the checkout before the
 * platform kept the settings; it is taken in as the platform's copy, once,
 * so the checkout can be put back as it was (ADR-090 D4).
 */
export function keepSigningKeyring(repoRoot: string): boolean {
  const named = parseDocument(readFileSync(configPathFor(repoRoot), "utf8")).getIn(["signing", "keyring"]);
  const made = join(repoRoot, typeof named === "string" ? named : ".terafactory-keyring.json");
  if (!settingsManaged(repoRoot) || !existsSync(made) || existsSync(managedFilePath(repoRoot, "keyring.json"))) return false;
  const keyring = parseKeyring(made);
  recordManagedFile(repoRoot, "keyring.json", keyringText(keyring), `the signing keyring, made at setup with ${keyring.current}`);
  return true;
}

const keyringText = (keyring: Keyring): string => `${JSON.stringify(keyring, null, 2)}\n`;

/** An SSH public key's fingerprint as ssh-keygen -l shows it (SHA256:<base64>), for a person to compare (ADR-090 D4). */
export function keyFingerprint(publicKey: string): string {
  const blob = publicKey.trim().split(/\s+/)[1] ?? "";
  return `SHA256:${createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;
}

function parseKeyring(path: string): Keyring {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    throw new SigningSetupError(`${path} is not JSON: ${(cause as Error).message}`, "signing.keyring_invalid");
  }
  const check = contractValidator().check("signing-keyring.schema.yaml", parsed);
  if (!check.ok) throw new SigningSetupError(`${path} is invalid: ${describeContractErrors(check.errors)}`, "signing.keyring_invalid");
  return parsed as Keyring;
}

function writeKeyring(path: string, keyring: Keyring): void {
  const check = contractValidator().check("signing-keyring.schema.yaml", keyring);
  if (!check.ok) throw new SigningSetupError(`refusing to write an invalid keyring: ${describeContractErrors(check.errors)}`, "signing.keyring_invalid");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, keyringText(keyring));
}

function currentKeyId(path: string): string {
  return parseKeyring(path).current;
}

// Edits the YAML document in place so the project's comments and layout survive.
function enableSshSigning(configPath: string): void {
  const text = readFileSync(configPath, "utf8");
  if (parseDocument(text).getIn(["signing", "provider"]) === "ssh") return;
  writeFileSync(configPath, setYamlValue(text, "signing", "provider", "ssh"));
}

export interface SigningStatus {
  readonly provider: "none" | "ssh";
  /** `valid: false` when the file exists but fails the keyring contract; `problem` says why. */
  readonly keyring: { readonly present: boolean; readonly valid: boolean; readonly current?: string; readonly keys: number; readonly revoked: number; readonly problem?: string; /** The current key's, to compare with a certificate's signer. */ readonly fingerprint?: string };
  /** TERA_SIGNING_SSH_KEY from the environment or .env, and whether that file exists. */
  readonly key: { readonly configured: boolean; readonly exists: boolean };
  readonly ready: boolean;
}

/** What `signing status` and the floor report: whether new certificates will be signed. */
export function signingStatus(repoRoot: string, provider: "none" | "ssh", keyringPath: string, env: NodeJS.ProcessEnv = process.env): SigningStatus {
  const path = keyringFileFor(repoRoot, keyringPath);
  let keyring: SigningStatus["keyring"] = { present: false, valid: false, keys: 0, revoked: 0 };
  if (existsSync(path)) {
    try {
      const k = parseKeyring(path);
      const current = k.keys.find((x) => x.key_id === k.current);
      keyring = { present: true, valid: true, current: k.current, keys: k.keys.length, revoked: k.keys.filter((x) => x.revoked).length, ...(current ? { fingerprint: keyFingerprint(current.public_key) } : {}) };
    } catch (err) {
      if (!(err instanceof SigningSetupError)) throw err;
      keyring = { present: true, valid: false, keys: 0, revoked: 0, problem: err.message };
    }
  }
  const fromFile = existsSync(join(repoRoot, ENV_FILE)) ? readFileSync(join(repoRoot, ENV_FILE), "utf8").split("\n").map((l) => l.replace(/^export\s+/, "")).find((l) => l.startsWith(`${KEY_ENV}=`))?.slice(KEY_ENV.length + 1) : undefined;
  const keyFile = env[KEY_ENV] ?? fromFile;
  const key = { configured: keyFile !== undefined && keyFile !== "", exists: keyFile !== undefined && keyFile !== "" && existsSync(keyFile) };
  return { provider, keyring, key, ready: provider === "ssh" && keyring.current !== undefined && key.exists };
}
