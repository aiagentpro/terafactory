// A Team Server's first run (design.md §11.10): before anyone has
// set up sign-in, the first person signs in with a one-time setup code the
// server prints in its log, as the first Admin; from the browser they then
// set up sign in with GitHub and the GitHub App the server works as, each
// tested before it is kept. The secrets they enter (the OAuth app's client
// secret, the App's private key) are sealed on the volume under
// TERA_CREDENTIALS_KEY and put in the server's environment at start, never
// written to server.yaml, which names them only. Nobody edits a file or
// opens a terminal.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { openSealed, sealTo } from "../secrets/credential-store.ts";
import { registerSecretValues } from "../harness/redaction.ts";
import { FloorAuthError, parseIdentityConfig, type IdentityConfig } from "../floor/auth.ts";
import { onePemLine } from "../services/connections.ts";
import { presetIssuer } from "../floor/oidc-person.ts";

export class FirstRunError extends Error {
  constructor(readonly failure_mode: "first_run.invalid" | "first_run.test_failed", message: string) {
    super(message);
    this.name = "FirstRunError";
  }
}

// A setup code lasts a day: the person who started the server signs in soon after.
const SETUP_CODE_TTL_MS = 24 * 60 * 60_000;
// 15 bytes: 120 bits, written as three groups a person can type.
const SETUP_CODE_BYTES = 15;
/** The env var server.yaml names for the GitHub OAuth app's client secret saved here. */
export const GITHUB_OAUTH_SECRET_ENV = "TERA_GITHUB_OAUTH_SECRET";
/** The env var server.yaml names for the OIDC sign-in app's client secret saved here. */
export const OIDC_SECRET_ENV = "TERA_OIDC_CLIENT_SECRET";
/** What the browser may save at the server level, and nothing else. */
const SERVER_SECRET_NAMES = [GITHUB_OAUTH_SECRET_ENV, OIDC_SECRET_ENV, "GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_PRIVATE_KEY"] as const;
type ServerSecretName = (typeof SERVER_SECRET_NAMES)[number];
const AAD = "terafactory-server-secrets-v1";

const codePath = (dataDir: string): string => join(dataDir, "setup-code.json");
const secretsPath = (dataDir: string): string => join(dataDir, "server-secrets.enc");
const hash = (code: string): Buffer => createHash("sha256").update(code.replace(/[\s-]/g, "").toLowerCase()).digest();

/** A new one-time setup code for this start; only its hash is kept. */
export function issueSetupCode(dataDir: string, now: Date): string {
  const raw = randomBytes(SETUP_CODE_BYTES).toString("hex");
  const code = raw.match(/.{10}/g)!.join("-");
  atomicWriteFileSync(codePath(dataDir), `${JSON.stringify({ schema_version: 1, sha256: hash(code).toString("hex"), expires_at: new Date(now.getTime() + SETUP_CODE_TTL_MS).toISOString() })}\n`);
  return code;
}

/** Whether `code` is this server's setup code and has not expired. */
export function setupCodeValid(dataDir: string, code: string, now: Date): boolean {
  if (!existsSync(codePath(dataDir))) return false;
  const kept = JSON.parse(readFileSync(codePath(dataDir), "utf8")) as { sha256?: string; expires_at?: string };
  if (typeof kept.sha256 !== "string" || !(Date.parse(kept.expires_at ?? "") > now.getTime())) return false;
  const want = Buffer.from(kept.sha256, "hex");
  const got = hash(code);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Once sign-in is set up, the setup code signs nobody in. */
export function retireSetupCode(dataDir: string): void {
  rmSync(codePath(dataDir), { force: true });
}

function readSecrets(dataDir: string, env: NodeJS.ProcessEnv): Partial<Record<ServerSecretName, string>> {
  return (openSealed(secretsPath(dataDir), AAD, "the server's saved secrets", env) as Partial<Record<ServerSecretName, string>> | null) ?? {};
}

/** Puts the secrets saved from the browser into `env` at start; a variable already set (by the compose file) wins. Returns the names applied. */
export function loadServerSecrets(dataDir: string, env: NodeJS.ProcessEnv): string[] {
  const saved = readSecrets(dataDir, env);
  registerSecretValues(Object.values(saved).filter((v): v is string => typeof v === "string"));
  const applied: string[] = [];
  for (const [k, v] of Object.entries(saved)) {
    if (typeof v === "string" && (env[k] ?? "") === "") {
      env[k] = v;
      applied.push(k);
    }
  }
  return applied.sort();
}

function saveSecrets(dataDir: string, values: Partial<Record<ServerSecretName, string>>, env: NodeJS.ProcessEnv): void {
  const unknown = Object.keys(values).find((k) => !(SERVER_SECRET_NAMES as readonly string[]).includes(k));
  if (unknown) throw new FirstRunError("first_run.invalid", `${unknown} is not a secret this server keeps`);
  registerSecretValues(Object.values(values).filter((v): v is string => typeof v === "string"));
  sealTo(secretsPath(dataDir), AAD, { ...readSecrets(dataDir, env), ...values }, env);
  for (const [k, v] of Object.entries(values)) if (typeof v === "string") env[k] = v;
}

const text = (v: unknown, what: string): string => {
  if (typeof v !== "string" || v.trim() === "" || /[\r\n]/.test(v)) throw new FirstRunError("first_run.invalid", `${what} is needed, on one line`);
  return v.trim();
};

/**
 * Sign in with GitHub for the whole server, from the browser: the OAuth
 * app's client id and secret and the organizations whose members may sign
 * in. Roles come from GitHub teams, mapped on Access & roles; until then an
 * organization owner signs in as Admin and Engineering Lead.
 * Returns the identity to write to server.yaml; the secret is sealed here.
 */
export function saveGithubSignIn(dataDir: string, input: { readonly client_id?: unknown; readonly client_secret?: unknown; readonly organizations?: unknown; readonly keep_current?: unknown }, env: NodeJS.ProcessEnv, current?: IdentityConfig): IdentityConfig {
  const orgs = (Array.isArray(input.organizations) ? input.organizations : String(input.organizations ?? "").split(",")).map((o) => String(o).trim()).filter((o) => o !== "");
  if (orgs.length === 0) throw new FirstRunError("first_run.invalid", "name at least one GitHub organization whose members may sign in");
  const secret = input.client_secret === undefined || input.client_secret === "" ? env[GITHUB_OAUTH_SECRET_ENV] : text(input.client_secret, "the OAuth app's client secret");
  if (!secret) throw new FirstRunError("first_run.invalid", "the OAuth app's client secret is needed");
  const github = { client_id: text(input.client_id, "the OAuth app's client id"), client_secret_env: GITHUB_OAUTH_SECRET_ENV, organizations: orgs };
  // Beside the OIDC provider already on, or on its own; team mappings already made survive a change of the app or organizations.
  const beside = input.keep_current === true && current?.provider === "oidc" && current.oidc;
  const identity = checked(beside
    ? { ...current, additional_provider: "github", github, membership: current.membership ?? { source: "idp_groups", groups: [] } }
    : { provider: "github", github, membership: current?.provider === "github" && current.membership ? current.membership : { source: "git_host_teams", teams: [] } });
  saveSecrets(dataDir, { [GITHUB_OAUTH_SECRET_ENV]: secret }, env);
  return identity;
}

// One discovery read, as long as the floor's own OIDC discovery may take.
const DISCOVERY_TIMEOUT_MS = 10_000;

/** Reads `issuer`'s OpenID configuration and checks it names the same issuer, as sign-in's discovery will. */
export async function discoverIssuer(issuer: string): Promise<void> {
  const r = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const named = ((await r.json()) as { issuer?: unknown }).issuer;
  if (named !== issuer) throw new Error(`it names its issuer ${String(named)}`);
}

function checked(raw: unknown): IdentityConfig {
  try {
    return parseIdentityConfig(raw);
  } catch (e) {
    if (e instanceof FloorAuthError) throw new FirstRunError("first_run.invalid", e.message);
    throw e;
  }
}

/**
 * Sign-in through Google Workspace, Microsoft Entra ID or Okta,
 * from a preset and a few answers: the issuer is made from them and
 * `discover` reads its OpenID configuration before anything is kept. On its
 * own, the person setting it up is listed by their email as the first Admin,
 * since an identity provider has no organization owners to start from;
 * beside GitHub (`keep_current`), GitHub stays and both sign in. Roles then
 * come from groups mapped on Access & roles. Returns the identity to write
 * to server.yaml; the client secret is sealed here.
 */
export async function saveOidcSignIn(dataDir: string, input: Readonly<Record<string, unknown>>, env: NodeJS.ProcessEnv, current: IdentityConfig | undefined, discover: (issuer: string) => Promise<void>): Promise<IdentityConfig> {
  const preset = input["preset"];
  if (preset !== "google" && preset !== "entra" && preset !== "okta") throw new FirstRunError("first_run.invalid", "the provider is google, entra or okta");
  const domains = (Array.isArray(input["email_domains"]) ? input["email_domains"] : String(input["email_domains"] ?? "").split(",")).map((d) => String(d).trim().toLowerCase()).filter((d) => d !== "");
  if (preset === "google" && domains.length === 0) throw new FirstRunError("first_run.invalid", "name your Google Workspace domain, so only its people sign in");
  let issuer: string;
  try {
    issuer = presetIssuer(preset, { ...(typeof input["tenant"] === "string" ? { tenant: input["tenant"].trim() } : {}), ...(typeof input["domain"] === "string" ? { domain: input["domain"].trim().toLowerCase() } : {}), ...(typeof input["auth_server"] === "string" && input["auth_server"].trim() ? { auth_server: input["auth_server"].trim() } : {}) });
  } catch (e) {
    throw new FirstRunError("first_run.invalid", (e as Error).message);
  }
  const secret = input["client_secret"] === undefined || input["client_secret"] === "" ? env[OIDC_SECRET_ENV] : text(input["client_secret"], "the sign-in app's client secret");
  if (!secret) throw new FirstRunError("first_run.invalid", "the sign-in app's client secret is needed");
  const oidc = { issuer, client_id: text(input["client_id"], "the sign-in app's client id"), client_secret_env: OIDC_SECRET_ENV, preset, ...(domains.length > 0 ? { email_domains: domains } : {}) };
  const beside = input["keep_current"] === true && current?.provider === "github" && current.github;
  let identity: IdentityConfig;
  if (beside) {
    identity = checked({ ...current, additional_provider: "oidc", oidc });
  } else {
    const admin = text(input["admin_email"], "your own email at the identity provider (you are its first Admin)").toLowerCase();
    if (domains.length > 0 && !domains.some((d) => admin.endsWith(`@${d}`))) throw new FirstRunError("first_run.invalid", `${admin} is not in ${domains.join(" or ")}`);
    const kept = current?.provider === "oidc" ? current.membership : undefined;
    const rows = (kept?.static ?? []).filter((r) => r.id.toLowerCase() !== admin);
    identity = checked({ provider: "oidc", oidc, membership: { ...(kept ?? {}), source: "idp_groups", groups: kept?.groups ?? [], static: [{ id: admin, roles: ["admin", "engineering_lead"] }, ...rows] } });
  }
  try {
    await discover(issuer);
  } catch (e) {
    throw new FirstRunError("first_run.test_failed", `${issuer} did not answer as an OpenID provider: ${(e as Error).message}`);
  }
  saveSecrets(dataDir, { [OIDC_SECRET_ENV]: secret }, env);
  return identity;
}

/**
 * The GitHub App the server works as, from the browser: its id,
 * the installation id and its private key. `test` mints an installation
 * token with them before anything is kept; a refusal is returned as
 * first_run.test_failed with GitHub's reason and nothing saved.
 */
export async function saveGithubApp(dataDir: string, input: { readonly app_id?: unknown; readonly installation_id?: unknown; readonly private_key?: unknown }, env: NodeJS.ProcessEnv, test: (env: NodeJS.ProcessEnv) => Promise<{ readonly account?: string | null }>): Promise<{ readonly account: string | null }> {
  const appId = text(input.app_id, "the App's id");
  const installation = text(input.installation_id, "the installation id");
  if (!/^\d+$/.test(appId) || !/^\d+$/.test(installation)) throw new FirstRunError("first_run.invalid", "the App id and installation id are numbers, from the App's settings and its installation's address");
  let key: string;
  try {
    key = onePemLine(typeof input.private_key === "string" ? input.private_key : "");
  } catch (e) {
    throw new FirstRunError("first_run.invalid", (e as Error).message);
  }
  const values = { GITHUB_APP_ID: appId, GITHUB_APP_INSTALLATION_ID: installation, GITHUB_APP_PRIVATE_KEY: key };
  registerSecretValues([key]);
  let account: string | null;
  try {
    account = (await test({ ...env, ...values, GITHUB_APP_PRIVATE_KEY_PATH: "" })).account ?? null;
  } catch (e) {
    throw new FirstRunError("first_run.test_failed", `GitHub refused the App: ${(e as Error).message}`);
  }
  saveSecrets(dataDir, values, env);
  delete env["GITHUB_APP_PRIVATE_KEY_PATH"];
  return { account };
}
