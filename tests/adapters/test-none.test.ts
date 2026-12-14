// Golden tests for test=none adapter.
// Real impls (playwright, schemathesis) must return not_configured for
// operations they don't own, and valid result JSON for operations they do own.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

interface AdapterJsonNotConfigured {
  readonly ok: false;
  readonly reason: "not_configured";
  readonly operation: string;
}

describe("test=none adapter (golden)", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-test-none-"));
    writeFileSync(
      join(consumerRoot, "agentic.config.yaml"),
      "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n",
    );
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("tera_test_e2e_run returns not_configured", async () => {
    const result = await callAdapter({
      category: "test",
      impl: "none",
      fn: "tera_test_e2e_run",
      args: [consumerRoot, join(consumerRoot, "e2e-report.json")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000020" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "e2e_run");
  });

  it("tera_test_contract_run returns not_configured", async () => {
    const result = await callAdapter({
      category: "test",
      impl: "none",
      fn: "tera_test_contract_run",
      args: [join(consumerRoot, "openapi.yaml"), "http://localhost:3000", join(consumerRoot, "contract-report.json")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000021" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "contract_run");
  });
});
