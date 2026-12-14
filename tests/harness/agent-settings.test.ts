// (FR-EXEC-02, FR-PROV-01): the clients start every agent session
// without the operator's personal agent setup, and say so on the result and
// in the provenance record. The real agents are checked in
// tests/integration/agent-settings.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { AcpClient } from "../../cli/src/harness/acp-client.ts";
import { CODEX_ISOLATION, CodexAppServerClient, isolatedCodexCommand } from "../../cli/src/harness/codex-client.ts";
import { buildProvenanceRecord } from "../../cli/src/provenance/record.ts";

const POLICY = { autonomy: "high" as const, allowedCommands: [] };
const node = process.execPath;

describe("agent sessions without the operator's personal settings (KT-181)", () => {
  it("ACP: session/new and session/load ask Claude Code to load no settings file and no MCP server but terafactory's, with the account's claude.ai connectors off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-acp-settings-"));
    const log = join(dir, "meta.log");
    const previous = process.env.FAKE_ACP_META_LOG;
    process.env.FAKE_ACP_META_LOG = log;
    try {
      writeFileSync(join(dir, "p.md"), "fix it");
      const client = new AcpClient({ command: `${node} ${resolve(import.meta.dirname, "fake-acp-agent.mjs")}`, agent: "claude-code", policy: POLICY, consumerRoot: dir });
      const first = await client.run("U1", dir, join(dir, "p.md"), "sha256:x");
      const again = await client.resume(first.session_id, join(dir, "p.md"));
      assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ['new {"claudeCode":{"options":{"settingSources":[],"strictMcpConfig":true}}} claudeai=false', 'load {"claudeCode":{"options":{"settingSources":[],"strictMcpConfig":true}}}']);
      assert.deepEqual([first.agent_settings, again.agent_settings], ["isolated", "isolated"]);
    } finally {
      if (previous === undefined) delete process.env.FAKE_ACP_META_LOG;
      else process.env.FAKE_ACP_META_LOG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Codex: the overrides go right after app-server, however codex is started; anything else is reported as not isolated", () => {
    const flags = CODEX_ISOLATION.map((a) => (a === "-c" ? a : `'${a}'`)).join(" ");
    assert.deepEqual(isolatedCodexCommand("codex app-server"), { command: `codex app-server ${flags}`, isolated: true });
    assert.deepEqual(isolatedCodexCommand("codex app-server | tee wire.jsonl"), { command: `codex app-server ${flags} | tee wire.jsonl`, isolated: true });
    assert.equal(isolatedCodexCommand("/opt/bin/codex app-server --listen stdio").command, `/opt/bin/codex app-server ${flags} --listen stdio`);
    assert.equal(isolatedCodexCommand("npx -y @openai/codex app-server").isolated, true);
    assert.deepEqual(isolatedCodexCommand("node .tera-it/agent.mjs"), { command: "node .tera-it/agent.mjs", isolated: false });
    assert.equal(isolatedCodexCommand("codex app-serverx").isolated, false);
  });

  it("Codex: a command terafactory cannot isolate is recorded as the operator's settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-codex-settings-"));
    try {
      writeFileSync(join(dir, "p.md"), "fix it");
      const result = await new CodexAppServerClient({ command: `${node} ${resolve(import.meta.dirname, "fake-codex-app-server.mjs")}`, policy: POLICY, consumerRoot: dir }).run("U1", dir, join(dir, "p.md"), "sha256:x");
      assert.equal(result.agent_settings, "operator");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the provenance record names the settings the session ran with", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-prov-settings-"));
    try {
      writeFileSync(join(dir, "prompt.md"), "p");
      const record = buildProvenanceRecord({
        unitId: "U1", attemptNo: 1, runId: "R", traceId: "t", promptPath: join(dir, "prompt.md"), policyDigest: `sha256:${"a".repeat(64)}`,
        runner: { kind: "local", environmentId: "e" }, commits: [], interventions: [],
        result: { exit_code: 0, terminal_state: "completed", session_id: "s", cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, duration_ms: 1, files_written: [], agent_settings: "isolated" },
      });
      assert.equal(record.inputs?.agent_settings, "isolated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
