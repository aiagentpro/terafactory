// on the floor: an agent's credential is saved only once its
// provider accepts it, shown back only by kind and names, removable, and
// a credential that has spent its monthly limit sets the agent aside until
// the month ends (hands its tickets over). Only a person who may
// change connections can save one.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";
import { AgentCredentialError, describeAgentCredentials, enforceCredentialLimits, forgetAgentCredential, monthOf, saveAgentCredential } from "../../cli/src/services/agent-credentials.ts";
import { readCredentials } from "../../cli/src/secrets/credential-store.ts";
import { limitedAgents } from "../../cli/src/routing/agent-limits.ts";
import type { Fetch } from "../../cli/src/harness/agent-credentials.ts";
import type { FloorConnections } from "../../cli/src/floor/server.ts";
import { ConnectionsPage } from "../../floor-client/src/components/ConnectionsPage.tsx";
import type { ConnectionsView } from "../../floor-client/src/api.ts";
import { startFloor } from "../floor/helpers.ts";

const KEY = "sk-ant-TEST-only-9f8e7d6c5b4a";
const NOW = new Date("2026-10-15T09:00:00Z");
const accepts: Fetch = async () => ({ status: 200, text: async () => "{}" });
const refuses: Fetch = async () => ({ status: 401, text: async () => JSON.stringify({ error: { message: "invalid x-api-key" } }) });

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "tera-agent-creds-"));
  const before = process.env["TERA_CREDENTIALS_KEY"];
  process.env["TERA_CREDENTIALS_KEY"] = randomBytes(32).toString("base64");
  try {
    await fn(root);
  } finally {
    if (before === undefined) delete process.env["TERA_CREDENTIALS_KEY"];
    else process.env["TERA_CREDENTIALS_KEY"] = before;
    rmSync(root, { recursive: true, force: true });
  }
}

describe("agent credentials on the floor", () => {
  it("saves a credential its provider accepts and shows it back by kind and names only", () => withRoot(async (root) => {
    const probe = await saveAgentCredential(root, { agent: "claude-code", kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY }, monthly_limit_usd: "50" }, { id: "admin" }, { now: NOW, fetch: accepts });
    assert.equal(probe.ok, true);
    const views = describeAgentCredentials(root, NOW);
    const claude = views.find((v) => v.agent === "claude-code")!;
    assert.equal(claude.saved?.kind, "anthropic_api_key");
    assert.deepEqual(claude.saved?.set, ["ANTHROPIC_API_KEY"]);
    assert.equal(claude.saved?.monthly_limit_usd, 50);
    assert.equal(claude.saved?.saved_by, "admin");
    assert.equal(claude.spent_this_month_usd, 0);
    assert.doesNotMatch(JSON.stringify(views), new RegExp(KEY), "the key never leaves the server");
    assert.deepEqual(views.map((v) => v.agent), ["claude-code", "codex", "opencode"]);
  }));

  it("does not save a refused credential, and keeps the one saved before", () => withRoot(async (root) => {
    await saveAgentCredential(root, { agent: "claude-code", kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY } }, { id: "admin" }, { now: NOW, fetch: accepts });
    await assert.rejects(saveAgentCredential(root, { agent: "claude-code", kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: "sk-ant-wrong-000000000000" } }, { id: "admin" }, { now: NOW, fetch: refuses }),
      (e: unknown) => e instanceof AgentCredentialError && e.failure_mode === "credentials.refused" && /invalid x-api-key/.test(e.message));
    assert.equal(readCredentials(root).credentials["claude-code"]!.values["ANTHROPIC_API_KEY"], KEY);
    await assert.rejects(saveAgentCredential(root, { agent: "codex", kind: "openai_api_key", values: { OPENAI_API_KEY: "k" }, monthly_limit_usd: -5 }, { id: "admin" }, { now: NOW, fetch: accepts }), /positive number/);
    assert.equal(forgetAgentCredential(root, "claude-code"), true);
    assert.equal(describeAgentCredentials(root, NOW)[0]!.saved, undefined);
  }));

  it("sets an agent aside until the month ends once its credential spends its limit", () => withRoot(async (root) => {
    await saveAgentCredential(root, { agent: "codex", kind: "openai_api_key", values: { OPENAI_API_KEY: "sk-test-123456789" }, monthly_limit_usd: 20 }, { id: "admin" }, { now: NOW, fetch: accepts });
    assert.deepEqual(enforceCredentialLimits(root, NOW, () => new Map([["codex", 19.99]])), []);
    assert.deepEqual(enforceCredentialLimits(root, NOW, () => new Map([["codex", 20.01]])), ["codex"]);
    const limit = limitedAgents(root, NOW).get("codex")!;
    assert.equal(limit.until, monthOf(NOW).next.toISOString());
    assert.match(limit.reason, /spent its monthly limit \(\$20\.01 of \$20\.00\)/);
    assert.deepEqual(enforceCredentialLimits(root, NOW, () => new Map([["codex", 25]])), [], "set aside once per month");
    assert.equal(limitedAgents(root, monthOf(NOW).next).has("codex"), false, "free again when the month turns");
  }));

  it("saves through the floor only for a person who may change connections", () => withRoot(async (root) => {
    const saved: string[] = [];
    const connections = {
      describe: async () => { throw new Error("not used"); },
      test: async () => ({ ok: true, detail: "" }),
      save: async () => { throw new Error("not used"); },
      initSigning: async () => { throw new Error("not used"); },
      reloadControls: async () => undefined,
      reloadContext: async () => { throw new Error("not used"); },
      agentCredentials: {
        save: async (input: { agent: string }) => { saved.push(input.agent); return { ok: true, detail: "Anthropic accepted the credential" }; },
        forget: () => true,
      },
    } as unknown as FloorConnections;
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "eng", roles: ["engineer"] }] } }, { connections });
    try {
      const body = JSON.stringify({ agent: "claude-code", kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY } });
      await floor.signIn("eng");
      const denied = await floor.call("/api/actions/agent-credential", { method: "POST", headers: { "content-type": "application/json" }, body });
      assert.equal(denied.status, 403);
      assert.deepEqual(saved, []);
      await floor.signIn("op");
      const ok = await floor.call("/api/actions/agent-credential", { method: "POST", headers: { "content-type": "application/json" }, body });
      assert.equal(ok.status, 202);
      assert.equal(JSON.parse(ok.body).outcome, "credential_saved");
      assert.doesNotMatch(ok.body, new RegExp(KEY));
      const gone = await floor.call("/api/actions/agent-credential-forget", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: "claude-code" }) });
      assert.equal(JSON.parse(gone.body).outcome, "credential_removed");
    } finally {
      await floor.close();
    }
  }));

  it("renders each agent's credential form with secrets as password fields that carry no value", () => {
    const view: ConnectionsView = {
      options: { tracker: ["none"], git_host: ["none"] },
      connections: [],
      env_for: { tracker: {}, git_host: {} },
      signing: { provider: "none", ready: false, keyring: { present: false, valid: false }, key: { configured: false, exists: false } },
      agents: [{
        agent: "claude-code",
        kinds: [{ id: "anthropic_api_key", label: "Anthropic API key", fields: [{ name: "ANTHROPIC_API_KEY", label: "API key", secret: true, optional: false }] }],
        saved: { kind: "anthropic_api_key", label: "Anthropic API key", set: ["ANTHROPIC_API_KEY"], settings: {}, saved_at: "2026-10-05T10:00:00Z", saved_by: "admin", test: { ok: true, at: "2026-10-05T10:00:00Z", detail: "Anthropic accepted the credential" }, monthly_limit_usd: 50 },
        spent_this_month_usd: 50.5,
        at_limit: true,
      }],
    };
    const html = renderToString(<ConnectionsPage initial={view} />);
    assert.match(html, /Agent credentials/);
    assert.match(html, /<input[^>]*id="cred-claude-code-ANTHROPIC_API_KEY"[^>]*type="password"[^>]*value(="")?[ />]/);
    assert.match(html, /Saved\. Type a new value to replace it/);
    assert.match(html, /At its limit: \$50\.50 of \$50\.00 this month/);
    assert.match(html, /resells no model usage/);
  });
});
