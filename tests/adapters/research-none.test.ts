// Golden tests for research=none adapter.
// Real impls (jina, firecrawl) must return not_configured for operations they
// don't own, and valid result JSON for operations they do own.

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

describe("research=none adapter (golden)", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-research-none-"));
    writeFileSync(
      join(consumerRoot, "agentic.config.yaml"),
      "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n",
    );
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("tera_research_fetch returns not_configured", async () => {
    const result = await callAdapter({
      category: "research",
      impl: "none",
      fn: "tera_research_fetch",
      args: ["https://example.com", join(consumerRoot, "fetch-output.md")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000060" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "research_fetch");
  });

  it("tera_research_search returns not_configured", async () => {
    const result = await callAdapter({
      category: "research",
      impl: "none",
      fn: "tera_research_search",
      args: ["how to deploy a node app", join(consumerRoot, "search-output.md")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000061" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "research_search");
  });
});
