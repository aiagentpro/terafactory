#!/usr/bin/env node
// A scripted stand-in for a coding agent: speaks the Codex app-server wire protocol and
// "solves" DEMO-1 by copying the answer files beside it into the worktree. It exists so the
// demo runs the real loop, gates and certificate with no account and no model spend.
import { createInterface } from "node:readline";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// Answer file in this folder -> where it lands in the worktree.
const ANSWER = { "item.ts": "src/item.ts", "item.test.ts": "test/item.test.ts" };
const THREAD = "thr_scripted";
const TURN = "turn_scripted";

const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

function solve() {
  const changes = [];
  for (const [from, to] of Object.entries(ANSWER)) {
    const target = join(process.cwd(), to);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(HERE, from), target);
    changes.push({ path: target, kind: { type: "add" }, diff: "" });
  }
  return changes;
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
    const changes = solve();
    write({ method: "item/completed", params: { threadId, turnId: TURN, item: { type: "fileChange", id: "fc1", status: "completed", changes } } });
    write({ method: "item/completed", params: { threadId, turnId: TURN, item: { type: "agentMessage", id: "m1", text: "Implemented src/item.ts and its tests." } } });
    write({ method: "thread/tokenUsage/updated", params: { threadId, turnId: TURN, tokenUsage: { total: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 } } } });
    write({ method: "turn/completed", params: { threadId, turn: { id: TURN, status: "completed" } } });
  }
});
