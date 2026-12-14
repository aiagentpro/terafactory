import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { SchemaValidator } from "../../cli/src/schema/validator.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const TERAFACTORY_ROOT = resolve(__dirname, "../..");

const MINIMAL_PROJECT = {
  name: "demo",
  languages: ["typescript"],
  default_base: "main",
  tracker: "none",
  git_host: "github",
};


describe("SchemaValidator", () => {
  it("validates a minimal agentic.config.yaml payload", async () => {
    const v = new SchemaValidator(TERAFACTORY_ROOT);
    const result = await v.validate("agentic.config.schema.yaml", {
      project: MINIMAL_PROJECT,
    });
    assert.equal(result.ok, true);
  });

  it("rejects an invalid payload and surfaces errors", async () => {
    const v = new SchemaValidator(TERAFACTORY_ROOT);
    const result = await v.validate("agentic.config.schema.yaml", {
      project: { languages: 999 },
    });
    assert.equal(result.ok, false);
  });

  it("accepts a factory block with loop policy", async () => {
    const v = new SchemaValidator(TERAFACTORY_ROOT);
    const result = await v.validate("agentic.config.schema.yaml", {
      project: MINIMAL_PROJECT,
      factory: { harness: "codex", autonomy: "medium", max_attempts: 3, runner: "docker" },
    });
    assert.equal(result.ok, true);
  });

  it("rejects an unknown harness and any bypass-style key", async () => {
    const v = new SchemaValidator(TERAFACTORY_ROOT);
    const bad = await v.validate("agentic.config.schema.yaml", {
      project: MINIMAL_PROJECT,
      factory: { harness: "yolo-agent" },
    });
    assert.equal(bad.ok, false);
    const bypass = await v.validate("agentic.config.schema.yaml", {
      project: MINIMAL_PROJECT,
      factory: { skip_permissions: true },
    });
    assert.equal(bypass.ok, false);
  });

  it("rejects the retired policy and llm blocks", async () => {
    const v = new SchemaValidator(TERAFACTORY_ROOT);
    const result = await v.validate("agentic.config.schema.yaml", {
      project: MINIMAL_PROJECT,
      policy: { chain: { plan: { mode: "auto" } } },
    });
    assert.equal(result.ok, false);
    const llm = await v.validate("agentic.config.schema.yaml", {
      project: MINIMAL_PROJECT,
      llm: { provider: "anthropic" },
    });
    assert.equal(llm.ok, false);
  });

});
