// Golden tests for container=none adapter.
// Real impls (docker-buildkit, syft, cosign) must return not_configured for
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

describe("container=none adapter (golden)", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-container-none-"));
    writeFileSync(
      join(consumerRoot, "agentic.config.yaml"),
      "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n",
    );
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("tera_container_build returns not_configured", async () => {
    const result = await callAdapter({
      category: "container",
      impl: "none",
      fn: "tera_container_build",
      args: [consumerRoot, "myapp:test", join(consumerRoot, "build-report.json")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000050" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "container_build");
  });

  it("tera_container_sbom returns not_configured", async () => {
    const result = await callAdapter({
      category: "container",
      impl: "none",
      fn: "tera_container_sbom",
      args: ["myapp:test", join(consumerRoot, "sbom.json")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000051" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "container_sbom");
  });

  it("tera_container_sign returns not_configured", async () => {
    const result = await callAdapter({
      category: "container",
      impl: "none",
      fn: "tera_container_sign",
      args: ["myapp@sha256:abc123", join(consumerRoot, "sign-report.json")],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000052" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
    assert.equal(json.operation, "container_sign");
  });
});
