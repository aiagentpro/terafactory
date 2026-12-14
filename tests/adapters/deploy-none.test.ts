import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

describe("deploy=none adapter (golden)", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-deploy-none-"));
    writeFileSync(
      join(consumerRoot, "agentic.config.yaml"),
      "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n  deploy: none\n",
    );
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  for (const fn of [
    "tera_deploy_health_check",
    "tera_deploy_get_env_vars",
    "tera_deploy_get_latest_sha",
    "tera_deploy_promote",
    "tera_deploy_rollback",
    "tera_deploy_logs",
  ]) {
    it(`${fn} returns not_configured`, async () => {
      const result = await callAdapter({
        category: "deploy",
        impl: "none",
        fn,
        args: ["prod"],
        repoRoot: consumerRoot,
      });
      assert.equal(result.ok, true);
      const json = result.parsed as { ok: false; reason: string; operation: string };
      assert.equal(json.ok, false);
      assert.equal(json.reason, "not_configured");
    });
  }
});
