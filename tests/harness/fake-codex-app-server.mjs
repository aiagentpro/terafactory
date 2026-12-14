#!/usr/bin/env node
// Fake Codex app-server fixture for W3-RUNNER-001 tests. Speaks the real
// wire shape (newline-delimited JSON-RPC, no "jsonrpc" field, method
// names like thread/start / turn/start / item/*) closely enough to
// drive the real client (cli/src/harness/codex-client.ts) through a
// full session — this is NOT a mock of the client, it's a stand-in for
// a binary this sandbox has no credentials to run for real.
import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const markerFile = process.argv[2];
const rl = createInterface({ input: process.stdin });
let nextApprovalRequestId = 9000;
const pendingApprovalReplies = new Map(); // id -> { method, approval, threadId, turnId, resolve }

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

// Shapes follow codex-cli 0.154.0 (`codex app-server generate-json-schema`):
// every turn event carries threadId; fileChange items list `changes[].path`;
// usage arrives as thread/tokenUsage/updated.
function finishTurn(promptText, threadId = "thr_test1", turnId = "turn_test1") {
  // Like an agent's own hook firing mid-turn: forward it to the loop's per-unit hook target.
  if (process.env.TERA_HOOK_INGEST && promptText.includes("CALL_HOOK")) {
    spawnSync(process.env.TERA_HOOK_INGEST, ["--hook", "PreToolUse"], { input: JSON.stringify({ text: "about to run npm test" }) });
  }
  // An agent that really edits its worktree, for runners that carry the change back as a patch.
  if (promptText.includes("WRITE_BUILT")) writeFileSync(`${process.cwd()}/built.txt`, "ok\n");
  const emit = () => {
    // Codex's own plan and a reasoning summary, as app-server sends them.
    if (promptText.includes("SHOW_PLAN")) {
      write({ method: "turn/plan/updated", params: { threadId, turnId, explanation: null, plan: [{ step: "Read the ticket", status: "completed" }, { step: "Write the test", status: "inProgress" }, { step: "Make it pass", status: "pending" }] } });
      write({ method: "item/completed", params: { threadId, turnId, item: { type: "reasoning", id: "r1", summary: ["The fix belongs in the parser,", `not the caller; key ghp_${"R".repeat(36)} is unrelated.`], content: [] } } });
      write({ method: "turn/plan/updated", params: { threadId, turnId, explanation: null, plan: [{ step: "Read the ticket", status: "completed" }, { step: "Write the test", status: "completed" }, { step: "Make it pass", status: "inProgress" }] } });
    }
    write({ method: "item/started", params: { threadId, turnId, item: { type: "agentMessage", id: "item1", status: "inProgress" } } });
    write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "item1", text: "Wor" } });
    write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "item1", text: "king..." } });
    write({ method: "item/completed", params: { threadId, turnId, item: { type: "commandExecution", id: "cmd1", command: "npm test", cwd: process.cwd(), commandActions: [], status: "completed", exitCode: 0 } } });
    write({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "item1", text: `Done: ${promptText.slice(0, 20)}` } } });
    write({ method: "item/completed", params: { threadId, turnId, item: { type: "fileChange", id: "item2", status: "completed", changes: [{ path: `${process.cwd()}/src/index.ts`, kind: { type: "update" }, diff: "" }, { path: "tests/index.test.ts", kind: { type: "add" }, diff: "" }] } } });
    write({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total: { totalTokens: 154, inputTokens: 120, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 34, reasoningOutputTokens: 0 } } } });
    write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  };
  if (promptText.includes("SLOW_TURN")) {
    // The agent runs a command, then keeps working for a while: a test can read the transcript mid-turn.
    write({ method: "item/completed", params: { threadId, turnId, item: { type: "commandExecution", id: "cmd0", command: "npm run typecheck", cwd: process.cwd(), commandActions: [], status: "completed", exitCode: 0 } } });
    setTimeout(emit, 1500);
    return;
  }
  if (process.env.FAKE_CODEX_SUBAGENT === "1") {
    // A sub-agent finishes its own turn, on its own thread, before the main agent is done.
    const sub = "thr_subagent";
    write({ method: "turn/started", params: { threadId: sub, turn: { id: "turn_sub", status: "inProgress" } } });
    write({ method: "item/completed", params: { threadId: sub, turnId: "turn_sub", item: { type: "agentMessage", id: "sub1", text: "sub-agent: No files changed." } } });
    write({ method: "turn/completed", params: { threadId: sub, turn: { id: "turn_sub", status: "completed" } } });
    setTimeout(emit, 50);
    return;
  }
  emit();
}

rl.on("line", (line) => {
  if (line.trim() === "") return;
  const msg = JSON.parse(line);
  // Lets a test validate every client request against the real Codex schema.
  if (process.env.FAKE_CODEX_REQUEST_LOG && msg.method !== undefined) appendFileSync(process.env.FAKE_CODEX_REQUEST_LOG, JSON.stringify({ ...msg, tmpdir: process.env.TMPDIR }) + "\n");

  if (msg.id !== undefined && msg.method === undefined && (msg.result !== undefined || msg.error !== undefined)) {
    // A reply to a server-initiated request (e.g. an approval request).
    const logged = msg.error !== undefined ? `error=${msg.error.code}` : `result=${JSON.stringify(msg.result)}`;
    if (markerFile) appendFileSync(markerFile, `id=${msg.id} ${logged}\n`);
    const pending = pendingApprovalReplies.get(msg.id);
    if (pending) {
      pendingApprovalReplies.delete(msg.id);
      if (process.env.FAKE_CODEX_REPLY_LOG) appendFileSync(process.env.FAKE_CODEX_REPLY_LOG, JSON.stringify({ method: pending.method, reply: msg }) + "\n");
      // Real 0.154 cannot parse anything but {decision} and never proceeds — fail loudly instead of hanging.
      if (pending.approval && typeof msg.result?.decision !== "string") {
        write({ method: "turn/completed", params: { threadId: pending.threadId, turn: { id: pending.turnId, status: "failed", error: { message: `malformed approval reply ${logged}` } } } });
        return;
      }
      pending.resolve();
    }
    return;
  }

  if (msg.method === "initialize") {
    write({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "initialized") return;
  // model/list as codex 0.154 answers it (captured 2026-09-30), over two pages.
  if (msg.method === "model/list") {
    const efforts = (list) => list.map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} effort` }));
    const pages = [
      [{ id: "gpt-6-astra", model: "gpt-6-astra", displayName: "GPT-6-Astra", description: "Frontier", isDefault: true, hidden: false, defaultReasoningEffort: "low", supportedReasoningEfforts: efforts(["low", "medium", "high", "xhigh", "max", "ultra"]) }],
      [{ id: "gpt-5.5", model: "gpt-5.5", displayName: "GPT-5.5", description: "Everyday", isDefault: false, hidden: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: efforts(["low", "medium", "high", "xhigh"]) }],
    ];
    const page = msg.params?.cursor === "2" ? 1 : 0;
    write({ id: msg.id, result: { data: pages[page], nextCursor: page === 0 ? "2" : null } });
    return;
  }

  if (msg.method === "thread/start") {
    // like codex 0.154, a model it does not know is refused; otherwise the thread reports its model and the configured effort.
    if (msg.params.model === "gpt-unknown") {
      write({ id: msg.id, error: { code: -32600, message: "model gpt-unknown is not supported" } });
      return;
    }
    if (process.env.FAKE_CODEX_MODELS === "1") {
      write({ id: msg.id, result: { thread: { id: "thr_test1", model: msg.params.model ?? "gpt-6-astra", modelProvider: "openai", reasoningEffort: "ultra" } } });
      write({ method: "thread/started", params: { thread: { id: "thr_test1" } } });
      return;
    }
    write({ id: msg.id, result: { thread: { id: "thr_test1" } } });
    write({ method: "thread/started", params: { thread: { id: "thr_test1" } } });
    return;
  }
  if (msg.method === "thread/resume") {
    // Lets a test prove the resumed agent runs in the unit's worktree, not the caller's cwd.
    if (markerFile) appendFileSync(markerFile, `resume-cwd=${process.cwd()}\n`);
    write({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }

  if (msg.method === "turn/start" && msg.params.effort === "ludicrous") {
    write({ id: msg.id, error: { code: -32600, message: "reasoning effort ludicrous is not advertised by the model" } });
    return;
  }
  if (msg.method === "turn/start" && process.env.FAKE_CODEX_REJECT_TURN === "1") {
    // Like codex-cli 0.154 rejecting an approvalPolicy value it does not know.
    if (process.env.FAKE_CODEX_PID_FILE) appendFileSync(process.env.FAKE_CODEX_PID_FILE, String(process.pid));
    write({ id: msg.id, error: { code: -32600, message: "Invalid request" } });
    return;
  }
  if (msg.method === "turn/start") {
    const threadId = msg.params.threadId;
    const turnId = "turn_test1";
    const promptText = msg.params.input?.[0]?.text ?? "";
    write({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    write({ method: "turn/started", params: { turn: { id: turnId } } });

    if (promptText.includes("USAGE_LIMIT")) {
      // Mid-turn, the agent said something first; then the account hit its limit.
      if (promptText.includes("AFTER_MESSAGE")) write({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "item0", text: "Can you arrange a factory fix for this gate name?" } } });
      // Like a real account at its limit: a failed turn with a typed codexErrorInfo.
      write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "You've hit your usage limit. Try again at 1:44 PM.", codexErrorInfo: "usageLimitExceeded" } } } });
      return;
    }
    // --fail-every-turn: a seeded agent that fails every turn, a continued session's too, whose prompt is only the feedback.
    if (promptText.includes("FAIL_ME") || process.argv.includes("--fail-every-turn")) {
      write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "seeded failure" } } } });
      return;
    }
    // Each scripted server request must be answered before the turn finishes, as a real app-server waits.
    const ask = (requests) => {
      let remaining = requests.length;
      for (const { method, params, approval = true } of requests) {
        const id = nextApprovalRequestId++;
        pendingApprovalReplies.set(id, { method, approval, threadId, turnId, resolve: () => --remaining === 0 && finishTurn(promptText, threadId, turnId) });
        write({ method, id, params: { threadId, turnId, startedAtMs: 0, ...params } });
      }
    };
    const announceFileChange = (itemId, path) =>
      write({ method: "item/started", params: { threadId, turnId, item: { type: "fileChange", id: itemId, status: "inProgress", changes: [{ path, kind: { type: "update" }, diff: "" }] } } });

    if (promptText.includes("REQUEST_APPROVAL_BOTH_VIOLATIONS")) {
      // One network-touching command and one outside-worktree file change: both allowlist violation kinds (W3-RUNNER-004).
      announceFileChange("fc_out", "/etc/passwd");
      ask([
        { method: "item/commandExecution/requestApproval", params: { itemId: "cmd_net", command: "curl http://evil.example", cwd: process.cwd() } },
        { method: "item/fileChange/requestApproval", params: { itemId: "fc_out", grantRoot: null } },
      ]);
      return;
    }
    if (promptText.includes("REQUEST_UNANNOUNCED_FILE_CHANGE")) {
      ask([{ method: "item/fileChange/requestApproval", params: { itemId: "fc_ghost", grantRoot: null } }]);
      return;
    }
    if (promptText.includes("REQUEST_USER_INPUT")) {
      ask([{ method: "item/tool/requestUserInput", approval: false, params: { itemId: "ui1", isBlocking: true, questions: [{ id: "q1", header: "Choose", question: "Which one?" }] } }]);
      return;
    }
    if (promptText.includes("REQUEST_APPROVAL")) {
      announceFileChange("fc_in", `${process.cwd()}/src/index.ts`);
      ask([
        { method: "item/commandExecution/requestApproval", params: { itemId: "cmd_echo", command: "echo hi", cwd: process.cwd() } },
        { method: "item/fileChange/requestApproval", params: { itemId: "fc_in", grantRoot: null } },
      ]);
      return;
    }

    finishTurn(promptText, threadId, turnId);
    return;
  }
});
