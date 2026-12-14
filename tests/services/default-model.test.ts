// ADR-095: an agent with no named model on a server runs on a balanced one,
// read from its own list where it has been read; claude-code runs Sonnet.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { defaultModelFor } from "../../cli/src/services/default-model.ts";
import type { ModelCatalog } from "../../cli/src/harness/harness-client.ts";

const CODEX: ModelCatalog = {
  models: [
    { id: "gpt-5.6", label: "GPT-5.6", detail: "Most capable, for hard problems.", efforts: ["low", "medium", "high"] },
    { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", detail: "Older balanced model for straightforward work.", efforts: ["low", "medium", "high"] },
  ],
  default_model: { id: "gpt-5.6", label: "GPT-5.6" },
  efforts: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
};

describe("the model an agent runs on when none is named (ADR-095)", () => {
  it("runs claude-code on Sonnet at high effort, from its list when read and by alias when not", () => {
    assert.deepEqual(defaultModelFor("claude-code", undefined), { model: "sonnet", reasoning_effort: "high" });
    const read: ModelCatalog = { models: [{ id: "claude-opus-5-5", label: "Opus 5.5" }, { id: "claude-sonnet-5-5", label: "Sonnet 5.5" }], efforts: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }] };
    assert.deepEqual(defaultModelFor("claude-code", read), { model: "claude-sonnet-5-5", reasoning_effort: "high" });
  });
  it("runs codex on the model its list calls balanced, not the list's most capable default", () => {
    assert.deepEqual(defaultModelFor("codex", CODEX), { model: "gpt-5.6-terra", reasoning_effort: "high" });
  });
  it("asks high effort where the model offers it, else medium (ADR-092, KT-723)", () => {
    const capped: ModelCatalog = { models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "medium"] }], efforts: [] };
    assert.deepEqual(defaultModelFor("claude-code", capped), { model: "claude-sonnet-5-5", reasoning_effort: "medium" });
    const none: ModelCatalog = { models: [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: ["low"] }], efforts: [] };
    assert.deepEqual(defaultModelFor("claude-code", none), { model: "claude-sonnet-5-5" });
  });
  it("falls back to the list's default for an agent with no balanced model, and to nothing when no list was read", () => {
    const plain: ModelCatalog = { models: [{ id: "glm-5.3", label: "GLM 5.3" }], default_model: { id: "glm-5.3", label: "GLM 5.3" }, efforts: [] };
    assert.deepEqual(defaultModelFor("opencode", plain), { model: "glm-5.3" });
    assert.equal(defaultModelFor("codex", undefined), null);
  });
});
