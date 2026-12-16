// The customer's own model-provider credentials for each agent:
// which kinds each agent takes, how one is
// tested with its provider before it is saved, and the environment an agent
// session gets from it — its own credential and no other. terafactory pays
// for, resells and intermediates no model usage: the agent programs call the
// provider directly with the customer's credential.

import { createHash, createHmac, sign as rsaSign } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { redactText } from "./redaction.ts";
import type { StoredCredential } from "../secrets/credential-store.ts";

export interface CredentialField {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
  readonly optional?: boolean;
}

export interface CredentialKind {
  readonly id: string;
  readonly label: string;
  readonly fields: readonly CredentialField[];
  /** Set alongside the fields, e.g. the switch that points Claude Code at Bedrock. */
  readonly fixed?: Readonly<Record<string, string>>;
  /** Where a person gets it and what it must be allowed to do. */
  readonly help?: { readonly url: string; readonly note: string };
}

const key = (name: string, label: string): CredentialField => ({ name, label, secret: true });
const setting = (name: string, label: string): CredentialField => ({ name, label, secret: false });

/** The credential kinds each agent takes, in the agents' own variable names. */
export const AGENT_CREDENTIAL_KINDS: Readonly<Record<string, readonly CredentialKind[]>> = {
  "claude-code": [
    { id: "anthropic_api_key", label: "Anthropic API key", fields: [key("ANTHROPIC_API_KEY", "API key")], help: { url: "https://console.anthropic.com/settings/keys", note: "an API key of your organization's workspace; spend is on its bill" } },
    {
      id: "bedrock", label: "Amazon Bedrock", fixed: { CLAUDE_CODE_USE_BEDROCK: "1" },
      help: { url: "https://console.aws.amazon.com/iam/", note: "an IAM user's keys that may invoke the Bedrock models in the region (bedrock:InvokeModel, bedrock:InvokeModelWithResponseStream)" },
      fields: [setting("AWS_REGION", "Region"), key("AWS_ACCESS_KEY_ID", "Access key id"), key("AWS_SECRET_ACCESS_KEY", "Secret access key"), { ...key("AWS_SESSION_TOKEN", "Session token"), optional: true }],
    },
    {
      id: "vertex", label: "Google Vertex AI", fixed: { CLAUDE_CODE_USE_VERTEX: "1" },
      help: { url: "https://console.cloud.google.com/iam-admin/serviceaccounts", note: "a service account key with the Vertex AI User role on the project" },
      fields: [setting("CLOUD_ML_REGION", "Region"), setting("ANTHROPIC_VERTEX_PROJECT_ID", "Project id"), key("GOOGLE_SERVICE_ACCOUNT_JSON", "Service account key (JSON)")],
    },
    { id: "foundry", label: "Microsoft Foundry", help: { url: "https://ai.azure.com/", note: "the resource's name and one of its keys" }, fixed: { CLAUDE_CODE_USE_FOUNDRY: "1" }, fields: [setting("ANTHROPIC_FOUNDRY_RESOURCE", "Resource name"), key("ANTHROPIC_FOUNDRY_API_KEY", "API key")] },
  ],
  codex: [
    { id: "openai_api_key", label: "OpenAI API key", fields: [key("OPENAI_API_KEY", "API key")], help: { url: "https://platform.openai.com/api-keys", note: "a project key; spend is on its bill" } },
    { id: "azure_openai", label: "Azure OpenAI", help: { url: "https://portal.azure.com/", note: "the resource's endpoint and one of its keys" }, fields: [setting("AZURE_OPENAI_BASE_URL", "Endpoint, e.g. https://<resource>.openai.azure.com/openai/v1"), key("AZURE_OPENAI_API_KEY", "API key")] },
  ],
  opencode: [
    { id: "anthropic_api_key", label: "Anthropic API key", fields: [key("ANTHROPIC_API_KEY", "API key")], help: { url: "https://console.anthropic.com/settings/keys", note: "an API key of your organization's workspace; spend is on its bill" } },
    { id: "openai_api_key", label: "OpenAI API key", fields: [key("OPENAI_API_KEY", "API key")], help: { url: "https://platform.openai.com/api-keys", note: "a project key; spend is on its bill" } },
    { id: "openrouter_api_key", label: "OpenRouter API key", fields: [key("OPENROUTER_API_KEY", "API key")], help: { url: "https://openrouter.ai/keys", note: "a key with a credit limit set" } },
    { id: "moonshot_api_key", label: "Moonshot (Kimi) API key", fields: [key("MOONSHOT_API_KEY", "API key")], help: { url: "https://platform.moonshot.ai/console/api-keys", note: "an API key of your Moonshot account" } },
    // OpenCode's ollama-cloud provider reads OLLAMA_API_KEY (models.dev).
    { id: "ollama_cloud_api_key", label: "Ollama Cloud API key", fields: [key("OLLAMA_API_KEY", "API key")], help: { url: "https://ollama.com/settings/keys", note: "an API key of your Ollama account" } },
  ],
};

/** Credentials an agent could otherwise pick up from the server's own environment: a session with a saved credential gets none of them. */
const AMBIENT_CREDENTIALS = [
  "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "AWS_PROFILE", "GOOGLE_APPLICATION_CREDENTIALS",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
] as const;

/** Every variable any credential kind sets: the ones a session must not inherit from elsewhere. */
export const CREDENTIAL_VARIABLES: readonly string[] = [...new Set([
  ...Object.values(AGENT_CREDENTIAL_KINDS).flatMap((kinds) => kinds.flatMap((k) => [...k.fields.map((f) => f.name), ...Object.keys(k.fixed ?? {})])),
  ...AMBIENT_CREDENTIALS,
])].sort();

export class CredentialInputError extends Error {
  readonly failure_mode = "credentials.invalid";
  constructor(message: string) {
    super(message);
    this.name = "CredentialInputError";
  }
}

export function kindOf(agent: string, kind: string): CredentialKind {
  const k = AGENT_CREDENTIAL_KINDS[agent]?.find((c) => c.id === kind);
  if (!k) throw new CredentialInputError(`${agent} takes ${(AGENT_CREDENTIAL_KINDS[agent] ?? []).map((c) => c.id).join(", ") || "no credential here"}, not ${kind}`);
  return k;
}

/** The values a kind needs, each one line (the service account key excepted), nothing it does not read. */
export function validateCredentialValues(agent: string, kind: string, values: Readonly<Record<string, unknown>>): Readonly<Record<string, string>> {
  const k = kindOf(agent, kind);
  const unknown = Object.keys(values).filter((n) => !k.fields.some((f) => f.name === n));
  if (unknown.length > 0) throw new CredentialInputError(`${k.label} does not read ${unknown.join(", ")}`);
  const out: Record<string, string> = {};
  for (const f of k.fields) {
    const v = values[f.name];
    if (v === undefined || v === "") {
      if (f.optional) continue;
      throw new CredentialInputError(`${k.label} needs ${f.label} (${f.name})`);
    }
    if (typeof v !== "string") throw new CredentialInputError(`${f.name} must be text`);
    const trimmed = v.trim();
    if (f.name !== "GOOGLE_SERVICE_ACCOUNT_JSON" && /[\r\n]/.test(trimmed)) throw new CredentialInputError(`${f.name} must be one line`);
    out[f.name] = trimmed;
  }
  if (k.id === "vertex") {
    try {
      const sa = JSON.parse(out["GOOGLE_SERVICE_ACCOUNT_JSON"]!) as { client_email?: unknown; private_key?: unknown };
      if (typeof sa.client_email !== "string" || typeof sa.private_key !== "string") throw new Error("no client_email or private_key");
    } catch (e) {
      throw new CredentialInputError(`the service account key is not a Google service account JSON key (${(e as Error).message})`);
    }
  }
  if (k.id === "azure_openai" && !/^https:\/\//.test(out["AZURE_OPENAI_BASE_URL"]!)) throw new CredentialInputError("the Azure OpenAI endpoint must be an https URL");
  return out;
}

export interface CredentialProbe {
  readonly ok: boolean;
  readonly detail: string;
  /** What the provider reports about spend and limit, when it says (OpenRouter does). */
  readonly provider_usage?: { readonly used_usd: number; readonly limit_usd: number | null };
}

export type Fetch = (url: string, init: { readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string; readonly signal: AbortSignal }) => Promise<{ readonly status: number; text(): Promise<string> }>;

// One provider round trip; a slow provider must not hang the page.
const TEST_TIMEOUT_MS = 20_000;

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const hmac = (k: Buffer | string, s: string): Buffer => createHmac("sha256", k).update(s).digest();

/**
 * AWS Signature Version 4 headers: a GET with no body by default (Bedrock's
 * ListFoundationModels); with `method` and `body`, any request, the body's
 * digest sent as x-amz-content-sha256 as S3 requires (platform/objects.ts).
 */
export function sigV4Headers(opts: { readonly region: string; readonly host: string; readonly path: string; readonly query: string; readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken?: string; readonly service: string; readonly now: Date; readonly method?: string; readonly body?: Buffer }): Record<string, string> {
  const amzDate = opts.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payload = createHash("sha256").update(opts.body ?? "").digest("hex");
  const headers: Record<string, string> = { host: opts.host, "x-amz-date": amzDate, ...(opts.sessionToken ? { "x-amz-security-token": opts.sessionToken } : {}), ...(opts.method ? { "x-amz-content-sha256": payload } : {}) };
  const names = Object.keys(headers).sort();
  const canonical = [opts.method ?? "GET", opts.path, opts.query, ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), payload].join("\n");
  const scope = `${day}/${opts.region}/${opts.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${opts.secretAccessKey}`, day), opts.region), opts.service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
  // fetch sets Host itself from the URL; it was signed, not sent.
  const sent = Object.fromEntries(Object.entries(headers).filter(([n]) => n !== "host"));
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** A signed JWT asking Google for a cloud-platform token for this service account. */
export function googleAssertion(serviceAccountJson: string, now: Date): { readonly tokenUri: string; readonly assertion: string } {
  const sa = JSON.parse(serviceAccountJson) as { client_email: string; private_key: string; token_uri?: string };
  const tokenUri = sa.token_uri ?? "https://oauth2.googleapis.com/token";
  const iat = Math.floor(now.getTime() / 1000);
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: tokenUri, iat, exp: iat + 3600 })}`;
  return { tokenUri, assertion: `${unsigned}.${rsaSign("RSA-SHA256", Buffer.from(unsigned), sa.private_key).toString("base64url")}` };
}

async function answer(fetcher: Fetch, url: string, headers: Record<string, string>, method = "GET", body?: string): Promise<{ readonly status: number; readonly text: string }> {
  const r = await fetcher(url, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  return { status: r.status, text: await r.text() };
}

const verdict = (provider: string, status: number, text: string): CredentialProbe => {
  if (status >= 200 && status < 300) return { ok: true, detail: `${provider} accepted the credential` };
  const why = (() => {
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      return typeof j.error === "string" ? j.error : j.error?.message ?? j.message ?? "";
    } catch {
      return text.slice(0, 200);
    }
  })();
  return { ok: false, detail: redactText(`${provider} refused the credential (HTTP ${status}${why ? `: ${why}` : ""})`) };
};

/** Tests a credential with its provider using read-only calls that spend no model usage. */
export async function testCredential(kind: string, values: Readonly<Record<string, string>>, opts: { readonly fetch?: Fetch; readonly now?: Date } = {}): Promise<CredentialProbe> {
  const fetcher: Fetch = opts.fetch ?? (fetch as unknown as Fetch);
  const now = opts.now ?? new Date();
  try {
    switch (kind) {
      case "anthropic_api_key": {
        const r = await answer(fetcher, "https://api.anthropic.com/v1/models", { "x-api-key": values["ANTHROPIC_API_KEY"]!, "anthropic-version": "2023-06-01" });
        return verdict("Anthropic", r.status, r.text);
      }
      case "openai_api_key": {
        const r = await answer(fetcher, "https://api.openai.com/v1/models", { authorization: `Bearer ${values["OPENAI_API_KEY"]}` });
        return verdict("OpenAI", r.status, r.text);
      }
      case "moonshot_api_key": {
        const r = await answer(fetcher, "https://api.moonshot.ai/v1/models", { authorization: `Bearer ${values["MOONSHOT_API_KEY"]}` });
        return verdict("Moonshot", r.status, r.text);
      }
      case "ollama_cloud_api_key": {
        // Its model list answers without a key; the account call is the one that refuses a bad key.
        const r = await answer(fetcher, "https://ollama.com/api/me", { authorization: `Bearer ${values["OLLAMA_API_KEY"]}` }, "POST");
        return verdict("Ollama Cloud", r.status, r.text);
      }
      case "openrouter_api_key": {
        const r = await answer(fetcher, "https://openrouter.ai/api/v1/key", { authorization: `Bearer ${values["OPENROUTER_API_KEY"]}` });
        const v = verdict("OpenRouter", r.status, r.text);
        if (!v.ok) return v;
        const d = (JSON.parse(r.text) as { data?: { usage?: number; limit?: number | null } }).data;
        return typeof d?.usage === "number" ? { ...v, provider_usage: { used_usd: d.usage, limit_usd: typeof d.limit === "number" ? d.limit : null } } : v;
      }
      case "azure_openai": {
        const base = values["AZURE_OPENAI_BASE_URL"]!.replace(/\/+$/, "");
        const r = await answer(fetcher, `${base}/models`, { "api-key": values["AZURE_OPENAI_API_KEY"]! });
        return verdict("Azure OpenAI", r.status, r.text);
      }
      case "foundry": {
        const r = await answer(fetcher, `https://${values["ANTHROPIC_FOUNDRY_RESOURCE"]}.services.ai.azure.com/anthropic/v1/models`, { "x-api-key": values["ANTHROPIC_FOUNDRY_API_KEY"]!, "anthropic-version": "2023-06-01" });
        return verdict("Microsoft Foundry", r.status, r.text);
      }
      case "bedrock": {
        const region = values["AWS_REGION"]!;
        const host = `bedrock.${region}.amazonaws.com`;
        const query = "byProvider=anthropic";
        const headers = sigV4Headers({ region, host, path: "/foundation-models", query, accessKeyId: values["AWS_ACCESS_KEY_ID"]!, secretAccessKey: values["AWS_SECRET_ACCESS_KEY"]!, ...(values["AWS_SESSION_TOKEN"] ? { sessionToken: values["AWS_SESSION_TOKEN"] } : {}), service: "bedrock", now });
        const r = await answer(fetcher, `https://${host}/foundation-models?${query}`, headers);
        return verdict("Amazon Bedrock", r.status, r.text);
      }
      case "vertex": {
        const { tokenUri, assertion } = googleAssertion(values["GOOGLE_SERVICE_ACCOUNT_JSON"]!, now);
        const r = await answer(fetcher, tokenUri, { "content-type": "application/x-www-form-urlencoded" }, "POST", new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString());
        return verdict("Google", r.status, r.text);
      }
      default:
        return { ok: false, detail: `no test for ${kind}` };
    }
  } catch (e) {
    return { ok: false, detail: redactText(`the provider could not be reached: ${(e as Error).message}`) };
  }
}

export interface SessionCredentials {
  /** Variables to set in the session, over the server's own environment. */
  readonly set: Readonly<Record<string, string>>;
  /** Variables the session must not inherit: every other credential. */
  readonly unset: readonly string[];
  /** Codex `-c` overrides pointing it at the credential's provider, when the agent is Codex. */
  readonly codexOverrides: readonly string[];
}

/**
 * The environment one agent session gets from its saved credential: that
 * credential, and none of the others the server may hold. Vertex's service
 * account key is written to a 0600 file in the runtime directory, which
 * Google's libraries read by path.
 */
export function sessionCredentials(agent: string, stored: StoredCredential, runtimeDirectory: string): SessionCredentials {
  const kind = kindOf(agent, stored.kind);
  const set: Record<string, string> = { ...(kind.fixed ?? {}) };
  for (const [name, value] of Object.entries(stored.values)) {
    if (name === "GOOGLE_SERVICE_ACCOUNT_JSON") continue;
    set[name] = value;
  }
  if (kind.id === "vertex") {
    const dir = join(runtimeDirectory, "agent-credentials");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${agent}-vertex.json`);
    atomicWriteFileSync(file, stored.values["GOOGLE_SERVICE_ACCOUNT_JSON"]!);
    chmodSync(file, 0o600);
    set["GOOGLE_APPLICATION_CREDENTIALS"] = file;
  }
  const unset = CREDENTIAL_VARIABLES.filter((v) => !(v in set));
  const toml = (s: string): string => JSON.stringify(s);
  const codexOverrides = agent !== "codex" ? [] : kind.id === "openai_api_key"
    ? ["model_provider=\"terafactory_openai\"", `model_providers.terafactory_openai={name=${toml("OpenAI (customer key)")},base_url=${toml("https://api.openai.com/v1")},env_key="OPENAI_API_KEY",wire_api="responses"}`]
    : ["model_provider=\"terafactory_azure\"", `model_providers.terafactory_azure={name=${toml("Azure OpenAI (customer key)")},base_url=${toml(stored.values["AZURE_OPENAI_BASE_URL"]!.replace(/\/+$/, ""))},env_key="AZURE_OPENAI_API_KEY",wire_api="responses"}`];
  return { set, unset, codexOverrides };
}

// The company's own credential in the server's environment (set by whoever runs it), which Claude Code reads directly.
const CLAUDE_COMPANY_ENV = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"] as const;

/**
 * The credential kind an agent can run on from the process environment alone:
 * every field it needs set, or the cloud switch of one that takes the account
 * from the environment. Names only; no value is read out of the answer.
 */
export function credentialKindInEnv(agent: string, env: NodeJS.ProcessEnv): CredentialKind | undefined {
  const set = (name: string): boolean => (env[name] ?? "") !== "";
  return AGENT_CREDENTIAL_KINDS[agent]?.find((k) => k.fields.filter((f) => !f.optional).every((f) => set(f.name)) || Object.keys(k.fixed ?? {}).some(set));
}

/**
 * On a Team Server (TERA_SERVER_DATA set), why an agent may not run for the
 * team, or null when it may. Claude Code and Codex there run on a credential
 * the company saved or set for the server, never on one person's plan
 * sign-in acting for everyone's tickets.
 */
export function teamCredentialRefusal(agent: string, saved: boolean, env: NodeJS.ProcessEnv): string | null {
  if (env["TERA_SERVER_DATA"] === undefined || saved) return null;
  if (agent === "claude-code" && CLAUDE_COMPANY_ENV.some((v) => (env[v] ?? "") !== "")) return null;
  if (agent !== "claude-code" && agent !== "codex") return null;
  return `${agent} on a Team Server runs on the company's own credential, not a person's plan sign-in: save one for ${agent} on Connections (an API key or a cloud account)`;
}
