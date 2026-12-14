// the agent is set up from one card where the line needs one. The
// key is tested and saved, then the agent is chosen on its model, in one
// step; a key the organization saved is used with one press, and a key that
// is refused chooses nothing. Choosing needs configure_policy; typing a key
// needs manage_credentials too.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";
import { describeAgentSetup, setUpAgent, type AgentSetupDeps } from "../../cli/src/services/agent-setup.ts";
import { AgentCredentialError } from "../../cli/src/services/agent-credentials.ts";
import { SettingsError, type SettingsInput, type SettingsView } from "../../cli/src/services/settings.ts";
import type { AgentCredentialView } from "../../cli/src/services/agent-credentials.ts";
import type { FloorConnections, FloorSettings } from "../../cli/src/floor/server.ts";
import { AgentSetup } from "../../floor-client/src/components/AgentSetup.tsx";
import { Header } from "../../floor-client/src/components/Shell.tsx";
import type { AgentSetupView } from "../../floor-client/src/api.ts";
import { startFloor } from "./helpers.ts";

const KEY = "sk-ant-TEST-only-1a2b3c4d5e6f";
const KINDS: AgentCredentialView["kinds"] = [{ id: "anthropic_api_key", label: "Anthropic API key", help: { url: "https://console.anthropic.com/settings/keys", note: "an API key of your organization's workspace; spend is on its bill" }, fields: [{ name: "ANTHROPIC_API_KEY", label: "API key", secret: true, optional: false }] }];
const WHO = { id: "admin@acme.test", roles: ["admin"] };

/** Settings as a server describes them, with no agent chosen; `ready` names the agents a key is saved for. */
function settingsView(ready: readonly string[], over: Partial<SettingsView["values"]> = {}): SettingsView {
  return {
    options: { harness: ["claude-code", "codex", "opencode", "auto"] },
    values: { harness: "none", models: {}, ...over },
    agents: ["claude-code", "codex", "opencode"].map((agent) => ({ agent, installed: true, ready: ready.includes(agent), credential: ready.includes(agent) ? "saved" : "missing" })),
    model_defaults: { "claude-code": { model: "claude-sonnet-4-6" } },
  } as unknown as SettingsView;
}

function deps(ready: string[], log: string[], over: Partial<AgentSetupDeps> = {}): AgentSetupDeps {
  return {
    describe: async () => settingsView(ready),
    save: async (input: SettingsInput) => { log.push(`save ${JSON.stringify(input)}`); return { changed: ["harness", "models"] }; },
    saveKey: async (input) => { log.push(`key ${input.agent} ${input.kind}`); ready.push(input.agent); return { ok: true, detail: "Anthropic accepted the key" }; },
    ...over,
  };
}

describe("setting up the agent in one step (KT-659)", () => {
  it("tests and saves the key, then chooses the agent on its default model", async () => {
    const log: string[] = [];
    const done = await setUpAgent({ agent: "claude-code", key: { kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY } } }, WHO, deps([], log));
    assert.deepEqual(done, { key: "Anthropic accepted the key", model: "claude-sonnet-4-6", changed: ["harness", "models"] });
    assert.deepEqual(log, ["key claude-code anthropic_api_key", `save ${JSON.stringify({ harness: "claude-code", models: { "claude-code": { model: "claude-sonnet-4-6" } } })}`]);
  });

  it("chooses nothing when the provider refuses the key", async () => {
    const log: string[] = [];
    const refuse = deps([], log, { saveKey: async () => { throw new AgentCredentialError("credentials.refused", "Anthropic refused the key: invalid x-api-key"); } });
    await assert.rejects(setUpAgent({ agent: "claude-code", key: { kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: "wrong" } } }, WHO, refuse), /invalid x-api-key/);
    assert.deepEqual(log, [], "no settings saved");
  });

  it("uses the key already saved, keeps a model chosen before, and reads the agent's models when none is cached", async () => {
    const log: string[] = [];
    await setUpAgent({ agent: "claude-code" }, WHO, deps(["claude-code"], log, { describe: async () => settingsView(["claude-code"], { models: { "claude-code": { model: "claude-opus-4-6" } } }) }));
    assert.match(log[0]!, /"claude-code":\{"model":"claude-opus-4-6"\}/, "the person's own choice of model stands");
    const read: string[] = [];
    await setUpAgent({ agent: "codex" }, WHO, deps(["codex"], read, { models: async () => ({ codex: { ok: true, read_at: "2026-10-28T00:00:00Z", catalog: { models: [{ id: "gpt-5.6-terra", label: "GPT-5.6 Terra", detail: "balanced" }], default_model: null, efforts: [] } } }) } as unknown as Partial<AgentSetupDeps>));
    assert.match(read[0]!, /"codex":\{"model":"gpt-5\.6-terra"/);
    await assert.rejects(setUpAgent({ agent: "codex" }, WHO, deps(["codex"], [])), (e: unknown) => e instanceof SettingsError && /choose its model in Settings/.test(e.message));
    await assert.rejects(setUpAgent({ agent: "auto" }, WHO, deps([], [])), /not an agent this project can choose/);
  });

  it("offers first the agent whose key the organization saved", () => {
    const saved: AgentCredentialView[] = ["claude-code", "codex", "opencode"].map((agent) => ({ agent, kinds: KINDS, spent_this_month_usd: 0, at_limit: false, ...(agent === "codex" ? { saved: { kind: "openai_api_key", label: "OpenAI API key", set: ["OPENAI_API_KEY"], settings: {}, saved_at: "2026-10-28T00:00:00Z", saved_by: "admin" } } : {}) }));
    const view = describeAgentSetup(settingsView(["codex"]), saved, false);
    assert.deepEqual([view.chosen, view.suggested, view.keys, view.can_save_key], [null, "codex", true, false]);
    assert.deepEqual(view.agents.map((a) => [a.agent, a.saved]), [["claude-code", null], ["codex", "OpenAI API key"], ["opencode", null]]);
    assert.equal(describeAgentSetup(settingsView([]), null, true).keys, false, "on a person's machine no key is taken here");
  });

  it("sets up through the floor only for whoever chooses the agent, and a typed key only for an Admin", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-agent-setup-"));
    const saved: string[] = [];
    const settings = { describe: async () => settingsView(["claude-code"]), save: async (input: SettingsInput) => { saved.push(String(input.harness)); return { changed: ["harness"], committed: false }; } } as unknown as FloorSettings;
    const connections = {
      reloadControls: async () => undefined, reloadContext: async () => ({}),
      agentCredentials: { save: async (input: { agent: string }) => { saved.push(`key ${input.agent}`); return { ok: true, detail: "Anthropic accepted the key" }; }, forget: () => true },
    } as unknown as FloorConnections;
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "lead", roles: ["engineering_lead"] }, { id: "eng", roles: ["engineer"] }] } }, { settings, connections });
    const post = (body: unknown) => floor.call("/api/actions/agent-setup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      await floor.signIn("eng");
      assert.equal((await floor.call("/api/agent-setup")).status, 403);
      assert.equal((await post({ agent: "claude-code" })).status, 403);
      await floor.signIn("lead");
      assert.equal(JSON.parse((await floor.call("/api/agent-setup")).body).can_save_key, false);
      assert.equal((await post({ agent: "claude-code", kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY } })).status, 403, "a key is an Admin's to save");
      const chosen = await post({ agent: "claude-code" });
      assert.equal(chosen.status, 202, chosen.body);
      assert.deepEqual(saved, ["claude-code"], "an Engineering Lead chooses an agent whose key is saved");
      await floor.signIn("op");
      const both = await post({ agent: "claude-code", kind: "anthropic_api_key", values: { ANTHROPIC_API_KEY: KEY } });
      assert.equal(both.status, 202, both.body);
      assert.deepEqual([JSON.parse(both.body).outcome, JSON.parse(both.body).model], ["agent_set_up", "claude-sonnet-4-6"]);
      assert.doesNotMatch(both.body, new RegExp(KEY));
      assert.deepEqual(saved.slice(1), ["key claude-code", "claude-code"]);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the setup card (KT-659)", () => {
  const agents = (saved: string | null): AgentSetupView["agents"] => [
    { agent: "claude-code", ready: saved !== null, saved, kinds: KINDS },
    { agent: "codex", ready: false, saved: null, kinds: [{ id: "openai_api_key", label: "OpenAI API key", fields: [{ name: "OPENAI_API_KEY", label: "API key", secret: true, optional: false }] }] },
    { agent: "opencode", ready: true, saved: null, runs_on: "its free models, with no key; save a provider's key under Connections for others", kinds: KINDS },
  ];

  it("asks for the key in a password field and says where to get one when none is saved", () => {
    const html = renderToString(<AgentSetup initial={{ chosen: null, suggested: null, keys: true, can_save_key: true, agents: agents(null) }} />);
    assert.match(html, /Set up the agent that builds your tickets/);
    assert.match(html, /Claude Code[\s\S]*Uses an Anthropic API key/);
    assert.match(html, /OpenCode[\s\S]*Runs on its free models, with no key, or on your Anthropic API key/);
    assert.match(html, /<label for="agent-setup-ANTHROPIC_API_KEY">Anthropic API key<\/label><input[^>]*type="password"/);
    assert.match(html, /href="https:\/\/console\.anthropic\.com\/settings\/keys"[^>]*>Get one</);
    assert.match(html, />Test the key and use Claude Code</);
  });

  it("uses the organization's saved key with one press, and offers another", () => {
    const html = renderToString(<AgentSetup initial={{ chosen: null, suggested: "claude-code", keys: true, can_save_key: true, agents: agents("Anthropic API key") }} />);
    assert.match(html, /Uses your organization's saved Anthropic API key/);
    assert.doesNotMatch(html, /type="password"/);
    assert.match(html, />Use Claude Code</);
    assert.match(html, />Use a different key</);
  });

  it("tells a person who may not save a key that an Admin does", () => {
    const html = renderToString(<AgentSetup initial={{ chosen: null, suggested: null, keys: true, can_save_key: false, agents: agents(null) }} />);
    assert.doesNotMatch(html, /type="password"/);
    assert.match(html, /only an organization Admin saves one/);
    assert.match(html, /<button type="submit"[^>]*disabled/);
  });

  it("reads Needs an agent in the warning colour, not the running one", () => {
    const html = renderToString(<Header view={null} theme="light" onTheme={() => undefined} loop={{ running: true, state: "needs_agent", needs_key: true }} />);
    assert.match(html, /line-pill line-pill--needs/);
    assert.match(html, /Choose the agent and paste its model key below\./);
  });
});
