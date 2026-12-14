// Each agent's models for Settings: read from the agent, kept for a
// day or until its version or saved credential changes, and a saved value it does not list refused.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agentCatalogs, cachedCatalogs, notOffered, type AgentCatalog } from "../../cli/src/services/model-catalog.ts";
import type { ModelCatalog } from "../../cli/src/harness/harness-client.ts";

const CODEX: ModelCatalog = {
  models: [{ id: "gpt-6-astra", label: "GPT-6-Astra", efforts: ["low", "medium", "ultra"], default_effort: "low" }, { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium"], default_effort: "medium" }],
  default_model: { id: "gpt-6-astra", label: "GPT-6-Astra" },
  efforts: [{ id: "low", label: "low" }, { id: "medium", label: "medium" }, { id: "ultra", label: "ultra" }],
  default_effort: "low",
};
const CLAUDE: ModelCatalog = { models: [{ id: "sonnet", label: "Sonnet 5" }], default_model: { id: "default", label: "Opus (1M context)" }, efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], default_effort: "high" };
const T0 = Date.parse("2026-09-30T10:00:00Z");
const HOUR = 60 * 60 * 1000;

describe("the agents' models (KT-229)", () => {
  it("reads each agent once, keeps it for a day or until its version changes, and reads again on refresh", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-catalog-"));
    try {
      let reads = 0;
      const source = (version: string) => ({ agent: "codex", version, read: async () => { reads++; return CODEX; } });
      const first = await agentCatalogs(root, [source("0.154.0")], false, () => T0);
      assert.deepEqual(first["codex"], { ok: true, catalog: CODEX, read_at: "2026-09-30T10:00:00.000Z", version: "0.154.0" });
      await agentCatalogs(root, [source("0.154.0")], false, () => T0 + 23 * HOUR);
      assert.equal(reads, 1, "under a day old: the kept list");
      await agentCatalogs(root, [source("0.155.0")], false, () => T0 + HOUR);
      assert.equal(reads, 2, "a new agent version may list new models");
      await agentCatalogs(root, [source("0.155.0")], true, () => T0 + HOUR);
      assert.equal(reads, 3, "refresh always reads");
      await agentCatalogs(root, [source("0.155.0")], false, () => T0 + 26 * HOUR);
      assert.equal(reads, 4, "over a day old: read again");
      assert.deepEqual(Object.keys(cachedCatalogs(root)), ["codex"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads again when the agent's saved credential changes, since another key offers other models", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-catalog-"));
    try {
      let reads = 0;
      const source = (credential?: string) => ({ agent: "opencode", version: "1.18.35", ...(credential ? { credential } : {}), read: async () => { reads++; return CODEX; } });
      await agentCatalogs(root, [source()], false, () => T0);
      await agentCatalogs(root, [source("ollama_cloud_api_key@2026-10-09T08:00:00.000Z")], false, () => T0 + HOUR);
      assert.equal(reads, 2, "a key saved after the list was read");
      await agentCatalogs(root, [source("ollama_cloud_api_key@2026-10-09T08:00:00.000Z")], false, () => T0 + 2 * HOUR);
      assert.equal(reads, 2, "the same key: the kept list");
      await agentCatalogs(root, [source()], false, () => T0 + 3 * HOUR);
      assert.equal(reads, 3, "the key removed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says why an agent could not be read, shows the others, and keeps its last good list for later", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-catalog-"));
    try {
      const got = await agentCatalogs(root, [{ agent: "claude-code", read: async () => { throw new Error("no response to \"initialize\" within 30000ms"); } }, { agent: "codex", read: async () => CODEX }], false, () => T0);
      assert.deepEqual(got["claude-code"], { ok: false, detail: "could not read claude-code's models: no response to \"initialize\" within 30000ms" });
      assert.equal(got["codex"]?.ok, true);
      mkdirSync(join(root, ".terafactory", "runtime"), { recursive: true });
      writeFileSync(join(root, ".terafactory", "runtime", "agent-models.json"), "{not json");
      assert.deepEqual(cachedCatalogs(root), {}, "an unreadable cache is no reading");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a model, or an effort for the chosen model, that the agent does not list, and trusts an agent never read", () => {
    const catalogs: Record<string, AgentCatalog> = { codex: { ok: true, catalog: CODEX, read_at: "" }, "claude-code": { ok: true, catalog: CLAUDE, read_at: "" } };
    assert.equal(notOffered({ codex: { model: "gpt-5.5", reasoning_effort: "medium" }, "claude-code": { model: "sonnet", reasoning_effort: "low" } }, catalogs), null);
    assert.equal(notOffered({ "claude-code": { model: "default" } }, catalogs), null, "the agent's own default is always a choice");
    assert.equal(notOffered({ codex: { model: "gpt-4" } }, catalogs), 'codex does not offer the model "gpt-4"; choose one it lists');
    assert.equal(notOffered({ codex: { model: "gpt-5.5", reasoning_effort: "ultra" } }, catalogs), 'codex does not offer reasoning effort "ultra" with gpt-5.5; choose one it lists');
    assert.equal(notOffered({ codex: { reasoning_effort: "ultra" } }, catalogs), null, "with no model named, the default model's efforts");
    assert.equal(notOffered({ cline: { model: "anything" } }, catalogs), null, "an agent whose list was never read refuses it itself, at the unit");
  });
});
