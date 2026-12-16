#!/usr/bin/env node
// A scripted stand-in for a coding agent: speaks the Codex app-server wire protocol and plays
// both stations on DEMO-1. As the inspector it writes the holdout tests beside it. As the builder
// its first attempt forgets half of DEMO-1-AC2 while its own tests pass; told so, it copies the
// correct files. It exists so the demo runs the real loop, gates and certificate with no account
// and no model spend.
import { createInterface } from "node:readline";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// Files in this folder -> where each lands in the workspace.
const FIRST_ATTEMPT = { "item.first.ts": "src/item.ts", "item.first.test.ts": "test/item.test.ts" };
const CORRECTED = { "item.ts": "src/item.ts", "item.test.ts": "test/item.test.ts" };
const HOLDOUT = { "holdout-ac1.ts": "holdout/DEMO-1-AC1.test.ts", "holdout-ac2.ts": "holdout/DEMO-1-AC2.test.ts" };
// One process is one session, so the builder and the inspector report different ones, as two real sessions would.
const THREAD = `thr_scripted_${process.pid}`;
const TURN = "turn_scripted";

const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

// The loop opens the inspector's session with its station skill, which starts with these words.
const isInspector = (input) => JSON.stringify(input ?? "").includes("You are the inspector for");

function copy(files) {
  const changes = [];
  for (const [from, to] of Object.entries(files)) {
    const target = join(process.cwd(), to);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(HERE, from), target);
    changes.push({ path: target, kind: { type: "add" }, diff: "" });
  }
  return changes;
}

let inspecting = false;
function work(input) {
  inspecting ||= isInspector(input);
  if (inspecting) return { changes: copy(HOLDOUT), text: "Wrote one holdout test per criterion." };
  // A worktree that already holds src/item.ts is a retry after a refused attempt.
  const retry = existsSync(join(process.cwd(), "src/item.ts"));
  return { changes: copy(retry ? CORRECTED : FIRST_ATTEMPT), text: "Implemented src/item.ts and its tests." };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return write({ id: msg.id, result: {} });
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    write({ id: msg.id, result: { thread: { id: msg.params?.threadId ?? THREAD } } });
    return write({ method: "thread/started", params: { thread: { id: msg.params?.threadId ?? THREAD } } });
  }
  if (msg.method === "turn/start") {
    const threadId = msg.params.threadId ?? THREAD;
    write({ id: msg.id, result: { turn: { id: TURN, status: "inProgress" } } });
    write({ method: "turn/started", params: { turn: { id: TURN } } });
    const { changes, text } = work(msg.params.input);
    write({ method: "item/completed", params: { threadId, turnId: TURN, item: { type: "fileChange", id: "fc1", status: "completed", changes } } });
    write({ method: "item/completed", params: { threadId, turnId: TURN, item: { type: "agentMessage", id: "m1", text } } });
    write({ method: "thread/tokenUsage/updated", params: { threadId, turnId: TURN, tokenUsage: { total: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 } } } });
    write({ method: "turn/completed", params: { threadId, turn: { id: TURN, status: "completed" } } });
  }
});
