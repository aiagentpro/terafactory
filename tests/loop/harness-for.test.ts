// one WORKFLOW.md names each agent's command, and factory.harness
// alone picks the agent. The demo project runs on Claude Code or Codex
// without editing WORKFLOW.md.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { harnessFor, OrchestratorConfigError } from "../../cli/src/loop/orchestrator.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { loadWorkflow } from "../../cli/src/loop/workflow.ts";
import { AcpClient, CLAUDE_CODE_ACP_COMMAND, CLAUDE_CODE_ACP_VERSION, claudeCodeAcpCommand } from "../../cli/src/harness/acp-client.ts";
import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DEMO = join(REPO_ROOT, "examples", "demo-spec");

async function demoWith(harness: string, workflowEdit?: (text: string) => string) {
  const root = mkdtempSync(join(tmpdir(), "tera-harness-for-"));
  cpSync(join(DEMO, "agentic.config.yaml"), join(root, "agentic.config.yaml"));
  cpSync(join(DEMO, "WORKFLOW.md"), join(root, "WORKFLOW.md"));
  writeFileSync(join(root, "agentic.config.yaml"), readFileSync(join(root, "agentic.config.yaml"), "utf8").replace(/harness: none\b/, `harness: ${harness}`));
  if (workflowEdit) writeFileSync(join(root, "WORKFLOW.md"), workflowEdit(readFileSync(join(root, "WORKFLOW.md"), "utf8")));
  const config = await loadConfig(root, REPO_ROOT);
  const workflow = loadWorkflow(join(root, "WORKFLOW.md"));
  return { root, pick: () => harnessFor(config, workflow, root) };
}

const commandOf = (client: unknown): string | undefined => (client as { options: { command?: string } }).options.command;

describe("choosing the agent with factory.harness alone (KT-159)", () => {
  it("runs the demo on Claude Code through the ACP adapter version terafactory ships, and a project's own pin still wins (KT-361)", async () => {
    const d = await demoWith("claude-code");
    try {
      const client = d.pick();
      assert.ok(client instanceof AcpClient);
      assert.equal(commandOf(client), claudeCodeAcpCommand());
      assert.equal(claudeCodeAcpCommand(() => CLAUDE_CODE_ACP_VERSION), "claude-agent-acp", "the pinned version installed (the server image): run it, fetching nothing");
      assert.equal(claudeCodeAcpCommand(() => "0.81.2"), CLAUDE_CODE_ACP_COMMAND, "another version installed: the pinned one through npx");
      assert.equal(claudeCodeAcpCommand(() => undefined), CLAUDE_CODE_ACP_COMMAND);
    } finally {
      rmSync(d.root, { recursive: true, force: true });
    }
    const pinned = await demoWith("claude-code", (t) => t.replace(/agent:\n/, "agent:\n  commands:\n    claude-code: npx -y @agentclientprotocol/claude-agent-acp@0.81.2\n"));
    try {
      assert.equal(commandOf(pinned.pick()), "npx -y @agentclientprotocol/claude-agent-acp@0.81.2");
    } finally {
      rmSync(pinned.root, { recursive: true, force: true });
    }
  });

  it("runs the same demo on Codex with its own default command", async () => {
    const d = await demoWith("codex");
    try {
      const client = d.pick();
      assert.ok(client instanceof CodexAppServerClient);
      assert.equal(commandOf(client), undefined, "the Claude command is not handed to Codex");
    } finally {
      rmSync(d.root, { recursive: true, force: true });
    }
  });

  it("falls back to agent.command, and names agent.commands.<harness> when an ACP agent has none", async () => {
    const legacy = await demoWith("claude-code", (t) => t.replace(/agent:\n/, "agent:\n  command: my-acp-agent\n"));
    try {
      assert.equal(commandOf(legacy.pick()), "my-acp-agent");
    } finally {
      rmSync(legacy.root, { recursive: true, force: true });
    }
    const missing = await demoWith("cline");
    try {
      assert.throws(() => missing.pick(), (err: unknown) => err instanceof OrchestratorConfigError && /agent\.commands\.cline/.test(err.message));
    } finally {
      rmSync(missing.root, { recursive: true, force: true });
    }
  });

  it("starts OpenCode and Kimi Code from their own CLIs with no WORKFLOW.md command, and a WORKFLOW.md one still wins (KT-231, KT-232)", async () => {
    // Not installed where its installer puts it: each is started by its bare name.
    const saved = { KIMI_INSTALL_DIR: process.env["KIMI_INSTALL_DIR"] };
    process.env["KIMI_INSTALL_DIR"] = "/nonexistent-kimi";
    for (const [harness, command] of [["opencode", "opencode acp"], ["kimi-code", "kimi acp"]] as const) {
      const d = await demoWith(harness);
      try {
        const client = d.pick();
        assert.ok(client instanceof AcpClient, harness);
        assert.equal(commandOf(client), command);
      } finally {
        rmSync(d.root, { recursive: true, force: true });
      }
    }
    if (saved.KIMI_INSTALL_DIR === undefined) delete process.env["KIMI_INSTALL_DIR"]; else process.env["KIMI_INSTALL_DIR"] = saved.KIMI_INSTALL_DIR;
    const pinned = await demoWith("kimi-code", (t) => t.replace(/agent:\n/, "agent:\n  commands:\n    kimi-code: /opt/kimi/bin/kimi acp\n"));
    try {
      assert.equal(commandOf(pinned.pick()), "/opt/kimi/bin/kimi acp");
    } finally {
      rmSync(pinned.root, { recursive: true, force: true });
    }
  });

  it("on a server runs claude-code on Sonnet when no model is named, instead of refusing to start (ADR-095)", async () => {
    const d = await demoWith("claude-code");
    const before = process.env["TERA_SERVER_DATA"];
    process.env["TERA_SERVER_DATA"] = d.root;
    try {
      const config = await loadConfig(d.root, REPO_ROOT);
      const workflow = loadWorkflow(join(d.root, "WORKFLOW.md"));
      // The model is chosen for it; what is still refused here is the company's credential, which the test does not hold.
      assert.throws(() => harnessFor(config, workflow, d.root), (e: unknown) => e instanceof OrchestratorConfigError && /company's own credential/.test(e.message) && !/no model chosen/.test(e.message));
    } finally {
      if (before === undefined) delete process.env["TERA_SERVER_DATA"];
      else process.env["TERA_SERVER_DATA"] = before;
      rmSync(d.root, { recursive: true, force: true });
    }
  });

  it("on a server starts no agent without a named model, but still reads its list of models", async () => {
    const d = await demoWith("opencode");
    const before = process.env["TERA_SERVER_DATA"];
    process.env["TERA_SERVER_DATA"] = d.root;
    try {
      const config = await loadConfig(d.root, REPO_ROOT);
      const workflow = loadWorkflow(join(d.root, "WORKFLOW.md"));
      assert.throws(() => harnessFor(config, workflow, d.root), (e: unknown) => e instanceof OrchestratorConfigError && /opencode has no model chosen/.test(e.message));
      assert.ok(harnessFor(config, workflow, d.root, undefined, undefined, undefined, "list") instanceof AcpClient);
      writeFileSync(join(d.root, "agentic.config.yaml"), readFileSync(join(d.root, "agentic.config.yaml"), "utf8").replace(/^factory:\n/m, "factory:\n  models:\n    opencode: { model: ollama-cloud/glm-5.3 }\n"));
      assert.ok(harnessFor(await loadConfig(d.root, REPO_ROOT), workflow, d.root) instanceof AcpClient);
    } finally {
      if (before === undefined) delete process.env["TERA_SERVER_DATA"];
      else process.env["TERA_SERVER_DATA"] = before;
      rmSync(d.root, { recursive: true, force: true });
    }
  });
});
