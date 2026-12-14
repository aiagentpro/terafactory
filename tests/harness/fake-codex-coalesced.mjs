#!/usr/bin/env node
// Fake Codex app-server for the turn-completion race (codex-client.ts
// watchTurn): writes the turn/start response and turn/completed in ONE
// stdout write, so both arrive in the same chunk. With argv[2] === "exit"
// it instead exits right after answering turn/start, mid-turn.
import { createInterface } from "node:readline";

const mode = process.argv[2];
const rl = createInterface({ input: process.stdin });
const line = (obj) => JSON.stringify(obj) + "\n";

rl.on("line", (raw) => {
  if (raw.trim() === "") return;
  const msg = JSON.parse(raw);
  if (msg.method === "initialize") process.stdout.write(line({ id: msg.id, result: {} }));
  else if (msg.method === "thread/start") process.stdout.write(line({ id: msg.id, result: { thread: { id: "thr_race" } } }));
  else if (msg.method === "turn/start") {
    if (mode === "exit") {
      process.stdout.write(line({ id: msg.id, result: { turn: { id: "turn_race" } } }), () => process.exit(0));
      return;
    }
    process.stdout.write(
      line({ id: msg.id, result: { turn: { id: "turn_race" } } }) +
        line({ method: "item/completed", params: { item: { type: "agentMessage", id: "i1", text: "same chunk" } } }) +
        line({ method: "turn/completed", params: { turn: { status: "completed" }, usage: { input_tokens: 1, output_tokens: 1 } } }),
    );
  }
});
