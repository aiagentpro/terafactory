// each agent takes the customer's own credential. Values are
// validated, tested with the provider by a read-only call that spends no
// model usage, and given only to that agent's sessions; on a Team Server
// Claude Code and Codex never run on one person's plan sign-in.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CREDENTIAL_VARIABLES, CredentialInputError, googleAssertion, sessionCredentials, sigV4Headers, teamCredentialRefusal, testCredential, validateCredentialValues, type Fetch } from "../../cli/src/harness/agent-credentials.ts";
import { isolatedCodexCommand } from "../../cli/src/harness/codex-client.ts";
import { sessionEnv } from "../../cli/src/harness/jsonrpc-stdio.ts";

const NOW = new Date("2026-10-05T12:36:00Z");
const KEY = "sk-TEST-only-0123456789abcdef";

interface Sent { url: string; method: string; headers: Readonly<Record<string, string>>; body?: string }
function fakeFetch(status: number, body: unknown, sent: Sent[] = []): Fetch {
  return async (url, init) => {
    sent.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
    return { status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
  };
}

describe("agent credentials", () => {
  it("accepts only the variables a kind reads, each on one line", () => {
    assert.deepEqual(validateCredentialValues("claude-code", "anthropic_api_key", { ANTHROPIC_API_KEY: ` ${KEY} ` }), { ANTHROPIC_API_KEY: KEY });
    assert.throws(() => validateCredentialValues("claude-code", "anthropic_api_key", { ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: "x" }), /does not read OPENAI_API_KEY/);
    assert.throws(() => validateCredentialValues("claude-code", "bedrock", { AWS_REGION: "us-east-1" }), /needs Access key id/);
    assert.throws(() => validateCredentialValues("codex", "openai_api_key", { OPENAI_API_KEY: "a\nb" }), /one line/);
    assert.throws(() => validateCredentialValues("codex", "anthropic_api_key", {}), CredentialInputError);
    assert.throws(() => validateCredentialValues("claude-code", "vertex", { CLOUD_ML_REGION: "us-east5", ANTHROPIC_VERTEX_PROJECT_ID: "p", GOOGLE_SERVICE_ACCOUNT_JSON: "{}" }), /not a Google service account/);
    assert.throws(() => validateCredentialValues("codex", "azure_openai", { AZURE_OPENAI_BASE_URL: "http://x", AZURE_OPENAI_API_KEY: "k" }), /https/);
    assert.deepEqual(validateCredentialValues("claude-code", "bedrock", { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "s" }), { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "s" });
  });

  it("tests each key with its provider's read-only endpoint", async () => {
    const cases: [string, Record<string, string>, string, (h: Readonly<Record<string, string>>) => boolean][] = [
      ["anthropic_api_key", { ANTHROPIC_API_KEY: KEY }, "https://api.anthropic.com/v1/models", (h) => h["x-api-key"] === KEY && h["anthropic-version"] === "2023-06-01"],
      ["openai_api_key", { OPENAI_API_KEY: KEY }, "https://api.openai.com/v1/models", (h) => h["authorization"] === `Bearer ${KEY}`],
      ["moonshot_api_key", { MOONSHOT_API_KEY: KEY }, "https://api.moonshot.ai/v1/models", (h) => h["authorization"] === `Bearer ${KEY}`],
      ["azure_openai", { AZURE_OPENAI_BASE_URL: "https://acme.openai.azure.com/openai/v1/", AZURE_OPENAI_API_KEY: KEY }, "https://acme.openai.azure.com/openai/v1/models", (h) => h["api-key"] === KEY],
      ["foundry", { ANTHROPIC_FOUNDRY_RESOURCE: "acme", ANTHROPIC_FOUNDRY_API_KEY: KEY }, "https://acme.services.ai.azure.com/anthropic/v1/models", (h) => h["x-api-key"] === KEY],
    ];
    for (const [kind, values, url, headersOk] of cases) {
      const sent: Sent[] = [];
      const r = await testCredential(kind, values, { fetch: fakeFetch(200, { data: [] }, sent), now: NOW });
      assert.equal(r.ok, true, kind);
      assert.equal(sent[0]!.url, url, kind);
      assert.equal(sent[0]!.method, "GET", `${kind} spends no model usage`);
      assert.ok(headersOk(sent[0]!.headers), kind);
    }
  });

  it("tests an Ollama Cloud key with its account call, since its model list answers any key", async () => {
    const sent: Sent[] = [];
    assert.equal((await testCredential("ollama_cloud_api_key", { OLLAMA_API_KEY: KEY }, { fetch: fakeFetch(200, { name: "someone" }, sent), now: NOW })).ok, true);
    assert.deepEqual([sent[0]!.url, sent[0]!.method, sent[0]!.headers["authorization"]], ["https://ollama.com/api/me", "POST", `Bearer ${KEY}`]);
    const refused = await testCredential("ollama_cloud_api_key", { OLLAMA_API_KEY: KEY }, { fetch: fakeFetch(401, { error: "unauthorized" }), now: NOW });
    assert.deepEqual([refused.ok, refused.detail], [false, "Ollama Cloud refused the credential (HTTP 401: unauthorized)"]);
    assert.deepEqual(validateCredentialValues("opencode", "ollama_cloud_api_key", { OLLAMA_API_KEY: ` ${KEY} ` }), { OLLAMA_API_KEY: KEY });
  });

  it("reads OpenRouter's own spend and limit", async () => {
    const r = await testCredential("openrouter_api_key", { OPENROUTER_API_KEY: KEY }, { fetch: fakeFetch(200, { data: { usage: 12.5, limit: 100 } }), now: NOW });
    assert.deepEqual(r.provider_usage, { used_usd: 12.5, limit_usd: 100 });
  });

  it("reports a refusal with the provider's words and never the key", async () => {
    const r = await testCredential("anthropic_api_key", { ANTHROPIC_API_KEY: KEY }, { fetch: fakeFetch(401, { error: { message: `invalid x-api-key ${KEY}` } }), now: NOW });
    assert.equal(r.ok, false);
    assert.match(r.detail, /Anthropic refused the credential \(HTTP 401: invalid x-api-key/);
    const unreachable = await testCredential("openai_api_key", { OPENAI_API_KEY: KEY }, { fetch: async () => { throw new Error("getaddrinfo ENOTFOUND"); }, now: NOW });
    assert.match(unreachable.detail, /could not be reached: getaddrinfo ENOTFOUND/);
  });

  it("signs Bedrock's model listing with SigV4, the session token included", async () => {
    const h = sigV4Headers({ region: "us-east-1", host: "bedrock.us-east-1.amazonaws.com", path: "/foundation-models", query: "byProvider=anthropic", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", sessionToken: "TOKEN", service: "bedrock", now: NOW });
    assert.equal(h["x-amz-date"], "20261005T123600Z");
    assert.equal(h["x-amz-security-token"], "TOKEN");
    assert.equal(h["host"], undefined, "fetch sends Host from the URL");
    assert.match(h["authorization"]!, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261005\/us-east-1\/bedrock\/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    const again = sigV4Headers({ region: "us-east-1", host: "bedrock.us-east-1.amazonaws.com", path: "/foundation-models", query: "byProvider=anthropic", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", sessionToken: "TOKEN", service: "bedrock", now: NOW });
    assert.equal(again["authorization"], h["authorization"], "deterministic for the same request and time");
    const sent: Sent[] = [];
    await testCredential("bedrock", { AWS_REGION: "eu-west-1", AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret" }, { fetch: fakeFetch(200, {}, sent), now: NOW });
    assert.equal(sent[0]!.url, "https://bedrock.eu-west-1.amazonaws.com/foundation-models?byProvider=anthropic");
  });

  it("asks Google for a token with a JWT the service account's key signs", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const sa = JSON.stringify({ client_email: "tera@p.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });
    const { tokenUri, assertion } = googleAssertion(sa, NOW);
    assert.equal(tokenUri, "https://oauth2.googleapis.com/token");
    const [header, claims, signature] = assertion.split(".");
    assert.ok(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature!, "base64url")));
    const c = JSON.parse(Buffer.from(claims!, "base64url").toString()) as Record<string, unknown>;
    assert.deepEqual([c["iss"], c["aud"], c["scope"]], ["tera@p.iam.gserviceaccount.com", tokenUri, "https://www.googleapis.com/auth/cloud-platform"]);
    const sent: Sent[] = [];
    const r = await testCredential("vertex", { CLOUD_ML_REGION: "us-east5", ANTHROPIC_VERTEX_PROJECT_ID: "p", GOOGLE_SERVICE_ACCOUNT_JSON: sa }, { fetch: fakeFetch(200, { access_token: "t" }, sent), now: NOW });
    assert.equal(r.ok, true);
    assert.match(sent[0]!.body!, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=/);
  });

  it("gives a session its own credential and unsets every other one", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-session-cred-"));
    try {
      const s = sessionCredentials("claude-code", { kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY }, saved_at: "", saved_by: "" }, root);
      assert.deepEqual(s.set, { ANTHROPIC_API_KEY: KEY });
      assert.ok(s.unset.includes("OPENAI_API_KEY") && s.unset.includes("CLAUDE_CODE_USE_BEDROCK") && s.unset.includes("CLAUDE_CODE_OAUTH_TOKEN"));
      assert.ok(!s.unset.includes("ANTHROPIC_API_KEY"));
      const env = sessionEnv({ PATH: "/bin", OPENAI_API_KEY: "someone-else", CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_API_KEY: "ambient" }, s.set, s.unset);
      assert.deepEqual(env, { PATH: "/bin", ANTHROPIC_API_KEY: KEY });
      const bedrock = sessionCredentials("claude-code", { kind: "bedrock", values: { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "S" }, saved_at: "", saved_by: "" }, root);
      assert.equal(bedrock.set["CLAUDE_CODE_USE_BEDROCK"], "1");
      const vertex = sessionCredentials("claude-code", { kind: "vertex", values: { CLOUD_ML_REGION: "r", ANTHROPIC_VERTEX_PROJECT_ID: "p", GOOGLE_SERVICE_ACCOUNT_JSON: "{\"k\":1}" }, saved_at: "", saved_by: "" }, root);
      const file = vertex.set["GOOGLE_APPLICATION_CREDENTIALS"]!;
      assert.equal(readFileSync(file, "utf8"), "{\"k\":1}");
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(vertex.set["GOOGLE_SERVICE_ACCOUNT_JSON"], undefined, "the key itself is not in the environment");
      assert.ok(CREDENTIAL_VARIABLES.every((v) => v in vertex.set || vertex.unset.includes(v)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("points Codex at the customer's key with config overrides, quoted for bash", () => {
    const openai = sessionCredentials("codex", { kind: "openai_api_key", values: { OPENAI_API_KEY: KEY }, saved_at: "", saved_by: "" }, tmpdir());
    const { command, isolated } = isolatedCodexCommand("codex app-server", openai.codexOverrides);
    assert.equal(isolated, true);
    assert.match(command, /-c 'model_provider="terafactory_openai"'/);
    assert.match(command, /-c 'model_providers\.terafactory_openai=\{name="OpenAI \(customer key\)",base_url="https:\/\/api\.openai\.com\/v1",env_key="OPENAI_API_KEY",wire_api="responses"\}'/);
    assert.doesNotMatch(command, new RegExp(KEY), "the key travels in the environment, never the command line");
    const azure = sessionCredentials("codex", { kind: "azure_openai", values: { AZURE_OPENAI_BASE_URL: "https://a.openai.azure.com/openai/v1/", AZURE_OPENAI_API_KEY: KEY }, saved_at: "", saved_by: "" }, tmpdir());
    assert.match(azure.codexOverrides[1]!, /base_url="https:\/\/a\.openai\.azure\.com\/openai\/v1",env_key="AZURE_OPENAI_API_KEY"/);
    assert.deepEqual(sessionCredentials("claude-code", { kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY }, saved_at: "", saved_by: "" }, tmpdir()).codexOverrides, []);
  });

  it("on a Team Server, refuses Claude Code and Codex on a person's plan sign-in", () => {
    const server = { TERA_SERVER_DATA: "/data" };
    assert.match(teamCredentialRefusal("claude-code", false, server)!, /company's own credential/);
    assert.match(teamCredentialRefusal("codex", false, server)!, /save one for codex on Connections/);
    assert.equal(teamCredentialRefusal("claude-code", true, server), null);
    assert.equal(teamCredentialRefusal("claude-code", false, { ...server, ANTHROPIC_API_KEY: "company" }), null);
    assert.equal(teamCredentialRefusal("claude-code", false, { ...server, CLAUDE_CODE_USE_BEDROCK: "1" }), null);
    assert.equal(teamCredentialRefusal("opencode", false, server), null);
    assert.equal(teamCredentialRefusal("codex", false, {}), null, "a laptop runs on its owner's own sign-in");
  });
});

describe("an agent session's credentials, end to end", () => {
  it("starts the agent with its own saved key and none of the server's others", async () => {
    const { AcpClient } = await import("../../cli/src/harness/acp-client.ts");
    const { appendFileSync, writeFileSync } = await import("node:fs");
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-cred-"));
    const log = join(cwd, "cred.log");
    appendFileSync(log, "");
    const saved = { ANTHROPIC_API_KEY: process.env["ANTHROPIC_API_KEY"], OPENAI_API_KEY: process.env["OPENAI_API_KEY"], CLAUDE_CODE_USE_BEDROCK: process.env["CLAUDE_CODE_USE_BEDROCK"], FAKE_ACP_CRED_LOG: process.env["FAKE_ACP_CRED_LOG"] };
    Object.assign(process.env, { ANTHROPIC_API_KEY: "ambient-person-key", OPENAI_API_KEY: "codex-company-key", CLAUDE_CODE_USE_BEDROCK: "1", FAKE_ACP_CRED_LOG: log });
    try {
      writeFileSync(join(cwd, "prompt.md"), "Fix it.");
      const credentials = sessionCredentials("claude-code", { kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY }, saved_at: "", saved_by: "" }, cwd);
      const launched: string[][] = [];
      const client = new AcpClient({ command: `${process.execPath} ${join(import.meta.dirname, "fake-acp-agent.mjs")}`, agent: "claude-code", policy: { autonomy: "high", allowedCommands: [] }, consumerRoot: cwd, credentials, launch: (_u, command, names) => { launched.push([...(names ?? [])]); return command; } });
      await client.run("U1", cwd, join(cwd, "prompt.md"), "sha256:x");
      assert.deepEqual(JSON.parse(readFileSync(log, "utf8").trim()), { anthropic: KEY, openai: null, bedrock: null });
      assert.deepEqual(launched, [["ANTHROPIC_API_KEY"]], "a runner that wraps the session passes the credential's names through");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("passes the credential's names into a container session", async () => {
    const { dockerRunner } = await import("../../cli/src/runtime/runner/docker.ts");
    const runner = dockerRunner(tmpdir(), { kind: "docker", docker: { image: "node:22-alpine@sha256:" + "0".repeat(64), env: ["TZ"], egress: [] } } as never, "true");
    const command = runner.launch({ id: "u1", path: "/w/u1", branch: "b" } as never, "agent --acp", ["ANTHROPIC_API_KEY"]);
    assert.match(command, /'-e' 'TZ' '-e' 'ANTHROPIC_API_KEY'/);
    assert.doesNotMatch(command, new RegExp(KEY));
  });
});
