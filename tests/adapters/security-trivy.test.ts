// Golden tests for security=trivy's secret scan (ADR-099 D8): the EU AI Act
// pack's Art. 15 cybersecurity control. A stand-in trivy writes the report the
// real one would; the adapter counts its secrets by severity, says so when
// none are found, and says how to install trivy when it is missing.

import { after, before, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { trivyStub } from "../helpers/trivy-stub.ts";

describe("security=trivy secret scan (golden)", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-security-trivy-"));
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const scan = async (env: NodeJS.ProcessEnv) => (await callAdapter({ category: "security", impl: "trivy", fn: "tera_security_secrets_scan", args: [root, join(root, "secrets.json")], repoRoot: root, env, timeoutMs: 30_000 })).parsed as Record<string, unknown>;

  it("counts the secrets trivy reports, at the severity it gives them", async () => {
    const trivy = trivyStub(2);
    try {
      assert.deepEqual(await scan(trivy.env), { ok: true, tool: "trivy", findings_count: 2, severity_counts: { critical: 0, high: 2, medium: 0, low: 0 }, versions: { trivy: "0.74.0" }, output_path: join(root, "secrets.json") });
    } finally {
      trivy.cleanup();
    }
  });

  it("reports none when the tree carries no secret", async () => {
    const trivy = trivyStub(0);
    try {
      assert.equal((await scan(trivy.env))["findings_count"], 0);
    } finally {
      trivy.cleanup();
    }
  });

  it("says trivy is not installed, and how to install it", async () => {
    assert.deepEqual(await scan({ ...process.env, PATH: "/usr/bin:/bin" }), { ok: false, reason: "tool_not_installed", tool: "trivy", install: "https://github.com/aquasecurity/trivy/releases" });
  });
});
