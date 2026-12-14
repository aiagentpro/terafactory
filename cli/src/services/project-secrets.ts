// A project's secrets for its checks, managed in the browser (
// CLAUDE.md principle B): values an Engineering Lead adds on Settings (a
// test database password, an API stub key), kept sealed in the project's
// runtime directory under the store's key, never shown back. A secret
// reaches only the checks and holdout runs that declare it, and an agent
// session only when policy names it; every value is redacted everywhere.
// Who set or removed which secret, and when, is recorded; the value never is.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { openSealed, PROJECT_SECRETS_AAD as AAD, projectSecretsPath, sealTo } from "../secrets/credential-store.ts";
import { registerSecretValues } from "../harness/redaction.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";

// An environment variable's name, as checks read it.
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
// A secret is a token or a password, not a file.
const MAX_SECRET_CHARS = 16_384;

interface SecretFile {
  readonly schema_version: 1;
  readonly secrets: Readonly<Record<string, { readonly value: string; readonly set_by: string; readonly set_at: string }>>;
}

export class ProjectSecretError extends Error {
  constructor(readonly failure_mode: "secrets.invalid", message: string) {
    super(message);
    this.name = "ProjectSecretError";
  }
}

export { projectSecretsPath };
export const secretsAuditPath = (consumerRoot: string): string => join(runtimeDir(consumerRoot), "audit", "secrets.jsonl");

function read(consumerRoot: string, env: NodeJS.ProcessEnv): SecretFile {
  const file = (openSealed(projectSecretsPath(consumerRoot), AAD, "the project's secrets", env) as SecretFile | null) ?? { schema_version: 1, secrets: {} };
  registerSecretValues(Object.values(file.secrets).map((s) => s.value));
  return file;
}

function audit(consumerRoot: string, entry: { readonly by: string; readonly action: "set" | "removed"; readonly name: string }, now: Date): void {
  mkdirSync(join(runtimeDir(consumerRoot), "audit"), { recursive: true });
  appendFileSync(secretsAuditPath(consumerRoot), `${JSON.stringify({ schema_version: 1, at: now.toISOString(), ...entry })}\n`);
}

export interface SecretsView {
  /** Each secret by name, who set it and when; never its value. */
  readonly secrets: readonly { readonly name: string; readonly set_by: string; readonly set_at: string }[];
  /** The secrets the repository's CI workflows read, and whether each is set here (AC4). */
  readonly ci_uses: readonly { readonly name: string; readonly set: boolean }[];
}

/** The names the repository's GitHub Actions workflows read as `${{ secrets.NAME }}`, GITHUB_TOKEN aside (the host makes it). */
export function ciSecretNames(consumerRoot: string): string[] {
  const dir = join(consumerRoot, ".github", "workflows");
  if (!existsSync(dir)) return [];
  const names = new Set<string>();
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    for (const m of readFileSync(join(dir, f), "utf8").matchAll(/\$\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) names.add(m[1]!);
  }
  names.delete("GITHUB_TOKEN");
  return [...names].sort();
}

export function describeSecrets(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): SecretsView {
  const file = read(consumerRoot, env);
  return {
    secrets: Object.entries(file.secrets).map(([name, s]) => ({ name, set_by: s.set_by, set_at: s.set_at })).sort((a, b) => a.name.localeCompare(b.name)),
    ci_uses: ciSecretNames(consumerRoot).map((name) => ({ name, set: name in file.secrets })),
  };
}

/** Adds or rotates a secret; refused for a name that is not an environment variable's, or a value that is empty or too long. */
export function setSecret(consumerRoot: string, name: string, value: string, who: { readonly id: string }, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): void {
  if (!SECRET_NAME.test(name)) throw new ProjectSecretError("secrets.invalid", `${name} is not a secret's name: capital letters, digits and underscores, as the check reads it`);
  if (value === "" || value.length > MAX_SECRET_CHARS) throw new ProjectSecretError("secrets.invalid", `${name} needs a value of up to ${MAX_SECRET_CHARS} characters`);
  registerSecretValues([value]);
  const file = read(consumerRoot, env);
  sealTo(projectSecretsPath(consumerRoot), AAD, { schema_version: 1, secrets: { ...file.secrets, [name]: { value, set_by: who.id, set_at: now.toISOString() } } }, env);
  audit(consumerRoot, { by: who.id, action: "set", name }, now);
}

/** Removes a secret; false when there was none of that name. */
export function removeSecret(consumerRoot: string, name: string, who: { readonly id: string }, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): boolean {
  const file = read(consumerRoot, env);
  if (!(name in file.secrets)) return false;
  const rest = Object.fromEntries(Object.entries(file.secrets).filter(([n]) => n !== name));
  sealTo(projectSecretsPath(consumerRoot), AAD, Object.keys(rest).length === 0 ? null : { schema_version: 1, secrets: rest }, env);
  audit(consumerRoot, { by: who.id, action: "removed", name }, now);
  return true;
}

/**
 * The values of `names` for one run that declares them: a check's
 * `secrets`, the inspector's, or `factory.session_secrets` for an agent
 * session. A name not set here is left out, so the run sees what the person
 * has added and nothing else.
 */
export function secretsFor(consumerRoot: string, names: readonly string[], env: NodeJS.ProcessEnv = process.env): Readonly<Record<string, string>> {
  if (names.length === 0 || !existsSync(projectSecretsPath(consumerRoot))) return {};
  const file = read(consumerRoot, env);
  return Object.fromEntries(names.filter((n) => n in file.secrets).map((n) => [n, file.secrets[n]!.value]));
}
