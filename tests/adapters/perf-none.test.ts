// Golden tests for perf=none adapter.
// Real impls (k6) must return not_configured for operations they don't own,
// and valid result JSON for operations they do own.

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

describe("perf=none adapter (golden)", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-perf-none-"));
    writeFileSync(
      join(consumerRoot, "agentic.config.yaml"),
      "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n",
    );
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("tera_perf_smoke_run returns not_configured", async () => {
    const result = await callAdapter({
      category: "perf",
      impl: "none",
      fn: "tera_perf_smoke_run",
      args: [join(consumerRoot, "smoke.js"), join(consumerRoot, "perf-report.json")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000030" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "smoke_run");
  });
});
