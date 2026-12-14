// The benchmark and the smoke run ask each agent for the model and effort a
// team's project names in `factory.models`, not each agent's
// personal default: the runs spend what the team's own line would.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { config } from "../../scripts/bench-precision.ts";
import { modelsFrom, modelsText } from "../../scripts/models.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

describe("models for the benchmark and the smoke run", () => {
  it("reads a project's factory.models and writes it into each generated project, which the loop loads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-models-"));
    try {
      writeFileSync(join(dir, "team.yaml"), "factory:\n  harness: codex\n  models:\n    codex:\n      model: gpt-test-small\n      reasoning_effort: medium\n    claude-code:\n      model: sonnet\n");
      const models = modelsFrom(join(dir, "team.yaml"));
      writeFileSync(join(dir, "agentic.config.yaml"), config("claude-code", 2, "codex", 3, models));
      const loaded = await loadConfig(dir, REPO_ROOT);
      assert.deepEqual(loaded.factory.models, { codex: { model: "gpt-test-small", reasoning_effort: "medium" }, "claude-code": { model: "sonnet" } });
      assert.equal(modelsText(models, ["claude-code", "codex", "opencode"]), "claude-code on sonnet; codex on gpt-test-small at medium effort; opencode on its own default model");
      writeFileSync(join(dir, "agentic.config.yaml"), config("codex", 2));
      assert.deepEqual((await loadConfig(dir, REPO_ROOT)).factory.models, {}, "no models named: each agent's own default");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
