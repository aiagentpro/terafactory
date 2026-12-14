#!/usr/bin/env node
// Fake ACP-speaking agent fixture for W3-RUNNER-002 tests. Speaks the
// real ACP wire shape (standard JSON-RPC 2.0, newline-delimited, method
// names initialize/session-new/session-prompt/session-update) fetched
// from agentclientprotocol.com for the ACP verification spike — a
// stand-in for a real agent binary this sandbox has no credentials to
// run, not a mock of the client under test.
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";

const rl = createInterface({ input: process.stdin });
let sessionCounter = 0;

// Modes as claude-agent-acp 0.81.2 reports them when ~/.claude defaultMode is auto (captured 2026-09-27).
function modesFor(kind) {
  const all = [
    { id: "default", name: "Manual", _meta: { kind: "standard" } },
    { id: "acceptEdits", name: "Accept edits", _meta: { kind: "standard" } },
    { id: "plan", name: "Plan", _meta: { kind: "plan" } },
    { id: "auto", name: "Auto", _meta: { kind: "auto_review" } },
    { id: "bypassPermissions", name: "Bypass permissions", _meta: { kind: "full_access" } },
  ];
  if (kind === "auto") return { modes: { currentModeId: "auto", availableModes: all } };
  if (kind === "auto_only") return { modes: { currentModeId: "auto", availableModes: all.filter((m) => m.id !== "default") } };
  return {};
}
// Config options as claude-agent-acp 0.81.2 reports them (captured 2026-09-30), with FAKE_ACP_CONFIG=claude.
let config = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "opus", options: [
    { value: "default", name: "Default (recommended)", description: "Opus (1M context)" },
    { value: "opus[1m]", name: "Opus 5.5", description: "Opus 5.5 with 1M context" },
    { value: "claude-fable-5-1[1m]", name: "Fable 5.1", description: "Fable 5.1 · Most capable for your hardest and longest-running tasks" },
    { value: "sonnet", name: "Sonnet 5", description: "Sonnet 5 · Efficient for routine tasks" },
    { value: "haiku", name: "Haiku 4.5" },
    { value: "opus", name: "Opus" },
  ] },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "high", options: ["default", "low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value[0].toUpperCase() + value.slice(1) })) },
  { id: "fast", name: "Fast mode", category: "model_config", type: "select", currentValue: "off", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] },
];
const configFor = () => (process.env.FAKE_ACP_CONFIG === "claude" ? { configOptions: config } : {});
// Like a real agent, this process only knows sessions it created or loaded.
let reportedUsd = 0;
const known = new Set();

function write(obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
}

rl.on("line", (line) => {
  if (line.trim() === "") return;
  const msg = JSON.parse(line);
  // Like a real ACP agent: a message without the JSON-RPC 2.0 envelope is not ACP, so it is dropped.
  if (msg.jsonrpc !== "2.0") return;

  if (msg.id !== undefined && msg.result !== undefined && msg.method === undefined) {
    // what the client answered a permission request with.
    if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `permission ${JSON.stringify(msg.result)}\n`);
    return; // reply to a server-initiated request (e.g. permission) — nothing further to do in this fixture
  }

  if (msg.method === "initialize") {
    // the environment OpenCode would read its inline config from, as the client started this process.
    if (process.env.FAKE_ACP_ENV_LOG) appendFileSync(process.env.FAKE_ACP_ENV_LOG, `env OPENCODE_CONFIG_CONTENT=${process.env.OPENCODE_CONFIG_CONTENT ?? ""}\n`);
    // whether the agent was told it runs in a sandbox.
    if (process.env.FAKE_ACP_SANDBOX_LOG) appendFileSync(process.env.FAKE_ACP_SANDBOX_LOG, `IS_SANDBOX=${process.env.IS_SANDBOX ?? ""}\n`);
    // the model-provider credentials this session can see.
    if (process.env.FAKE_ACP_CRED_LOG) appendFileSync(process.env.FAKE_ACP_CRED_LOG, `${JSON.stringify({ anthropic: process.env.ANTHROPIC_API_KEY ?? null, openai: process.env.OPENAI_API_KEY ?? null, bedrock: process.env.CLAUDE_CODE_USE_BEDROCK ?? null })}\n`);
    write({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake-acp-agent", version: "0.0.1" } } });
    return;
  }

  // like Kimi Code 2.1.1 before `kimi login`, the session itself is refused (captured 2026-09-30).
  if (msg.method === "session/new" && process.env.FAKE_ACP_AUTH === "required") {
    write({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = `sess_test${++sessionCounter}`;
    known.add(sessionId);
    // the context providers the client gave this session.
    if (process.env.FAKE_ACP_MCP_LOG) appendFileSync(process.env.FAKE_ACP_MCP_LOG, `new mcpServers=${JSON.stringify(msg.params.mcpServers)}\n`);
    // what the client asked the agent to load its settings from.
    if (process.env.FAKE_ACP_META_LOG) appendFileSync(process.env.FAKE_ACP_META_LOG, `new ${JSON.stringify(msg.params._meta ?? null)} claudeai=${process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? "unset"}\n`);
    write({ id: msg.id, result: { sessionId, ...modesFor(process.env.FAKE_ACP_MODES), ...configFor() } });
    return;
  }

  // the client sets the model and effort policy asks for; the answer is the options as they now stand.
  if (msg.method === "session/set_config_option") {
    if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `set_config_option ${msg.params.configId}=${msg.params.value}\n`);
    config = config.map((o) => (o.id === msg.params.configId ? { ...o, currentValue: msg.params.value } : o));
    write({ id: msg.id, result: { configOptions: config } });
    return;
  }

  // the client must move a self-deciding session to ask-first before it prompts.
  if (msg.method === "session/set_mode") {
    if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `set_mode ${msg.params.sessionId} ${msg.params.modeId}\n`);
    write({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/load") {
    known.add(msg.params.sessionId);
    if (process.env.FAKE_ACP_META_LOG) appendFileSync(process.env.FAKE_ACP_META_LOG, `load ${JSON.stringify(msg.params._meta ?? null)}\n`);
    if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `load ${msg.params.sessionId} cwd=${process.cwd()} param-cwd=${msg.params.cwd}\n`);
    write({ id: msg.id, result: { ...configFor() } });
    return;
  }

  if (msg.method === "session/cancel") {
    if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `cancel ${msg.params.sessionId}\n`);
    return;
  }

  if (msg.method === "session/prompt") {
    const { sessionId, prompt } = msg.params;
    if (!known.has(sessionId)) {
      write({ id: msg.id, error: { code: -32602, message: `Session not found: ${sessionId}` } });
      return;
    }
    const text = prompt?.[0]?.text ?? "";
    // An agent whose account refuses work answers the prompt with an error.
    if (text.includes("ACP_USAGE_LIMIT")) {
      write({ id: msg.id, error: { code: -32603, message: "Claude AI usage limit reached. Your limit will reset at 5pm." } });
      return;
    }
    if (text.includes("ACP_NOT_SIGNED_IN")) {
      write({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    if (text.includes("ACP_OTHER_ERROR")) {
      write({ id: msg.id, error: { code: -32603, message: "Internal error" } });
      return;
    }

    // As claude-agent-acp asks: a prose title, the file in the request's own locations and raw input.
    const prose = /PROSE_EDIT (\S+)/.exec(text);
    if (prose) {
      const file = prose[1].startsWith("/") ? prose[1] : `${process.cwd()}/${prose[1]}`;
      write({
        id: 9002,
        method: "session/request_permission",
        params: { sessionId, toolCall: { toolCallId: "call-prose", title: `Edit ${prose[1]}`, kind: "edit", locations: [{ path: file }], rawInput: { file_path: file, old_string: "a", new_string: "b" } }, options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }] },
      });
    } else if (/MCP_TOOL (\S+)/.test(text)) {
      // As claude-agent-acp titles a context provider's tool call: mcp__<provider>__<tool> (ADR-106).
      const title = /MCP_TOOL (\S+)/.exec(text)[1];
      write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call-mcp", title, kind: "other", status: "pending" } } });
      write({
        id: 9003,
        method: "session/request_permission",
        params: { sessionId, toolCall: { toolCallId: "call-mcp" }, options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "allow-always", name: "Always allow", kind: "allow_always" }] },
      });
    } else if (text.includes("REQUEST_PERMISSION_OUTSIDE_WORKTREE")) {
      write({
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call-outside", title: "/etc/passwd", kind: "edit", status: "pending" } },
      });
      write({
        id: 9001,
        method: "session/request_permission",
        params: { sessionId, toolCall: { toolCallId: "call-outside" }, options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }] },
      });
    } else if (text.includes("REQUEST_PERMISSION")) {
      write({
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call1", title: "src/index.ts", kind: "edit", status: "pending" } },
      });
      write({
        id: 9000,
        method: "session/request_permission",
        params: { sessionId, toolCall: { toolCallId: "call1" }, options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }] },
      });
    }

    // A turn that never ends, as an agent stuck in a long run: the client's turn timer has to end it (Tier 1, ADR-095).
    if (text.includes("NEVER_ANSWER")) return;

    if (text.includes("REFUSE_ME")) {
      write({ id: msg.id, result: { stopReason: "refusal" } });
      return;
    }

    // An ACP agent's plan and its streamed thinking.
    if (text.includes("SHOW_PLAN")) {
      write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "plan", entries: [{ content: "Read the ticket", priority: "high", status: "completed" }, { content: "Write the test", priority: "high", status: "in_progress" }] } } });
      write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "The test should " } } } });
      write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "cover the empty case." } } } });
    }
    // An agent whose answer the test wrote, e.g. drafted criteria; its prompt kept beside it.
    if (process.env.FAKE_ACP_ANSWER_FILE) {
      appendFileSync(`${process.env.FAKE_ACP_ANSWER_FILE}.asked`, `${JSON.stringify({ cwd: process.cwd(), prompt: text })}\n`);
      write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: readFileSync(process.env.FAKE_ACP_ANSWER_FILE, "utf8") } } } });
      write({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    // Two messages in one turn, as Claude Code sends a note before its summary.
    if (text.includes("TWO_MESSAGES")) write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m0", content: { type: "text", text: "Installing first." } } } });
    write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Wor" } } } });
    write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "king..." } } } });
    write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: ` Done: ${text.slice(0, 20)}` } } } });
    // As claude-agent-acp reports them: a prose title, the file in locations, and a terminal whose one-word title is not a file.
    write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call3", status: "completed", title: "Terminal", kind: "execute" } } });
    write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "call2", status: "completed", title: "Write src/index.ts", kind: "edit", locations: [{ path: `${process.cwd()}/src/index.ts` }] } } });
    // An agent that reports usage: its running session cost, and the turn's tokens on the prompt response.
    if (text.includes("REPORT_USAGE")) {
      reportedUsd += 0.25;
      write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 1000, size: 200000, cost: { amount: reportedUsd, currency: "USD" } } } });
      write({ id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 } } });
      return;
    }
    write({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
});
