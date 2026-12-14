#!/usr/bin/env node
// A stand-in for `kubectl` (tests): records every call and the
// manifests applied, answers `auth can-i` from FAKE_KUBE_CAN, reports the
// policy probe as FAKE_KUBE_EGRESS ("closed" once enforced, or "open").
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const state = process.env.FAKE_KUBE_STATE;
const args = process.argv.slice(2).filter((a, i, all) => !(a === "--context" || all[i - 1] === "--context" || a === "--namespace" || all[i - 1] === "--namespace"));
appendFileSync(join(state, "calls.jsonl"), JSON.stringify(process.argv.slice(2)) + "\n");
const pods = join(state, "pods.json");
const live = existsSync(pods) ? JSON.parse(readFileSync(pods, "utf8")) : [];
if (args[0] === "auth") { console.log(process.env.FAKE_KUBE_CAN ?? "yes"); process.exit(0); }
if (args[0] === "apply") {
  const list = JSON.parse(readFileSync(0, "utf8"));
  appendFileSync(join(state, "applied.jsonl"), JSON.stringify(list) + "\n");
  for (const item of list.items) if (item.kind === "Pod") live.push(item.metadata.name);
  writeFileSync(pods, JSON.stringify(live));
  process.exit(0);
}
if (args[0] === "get") process.exit(live.includes(args[2]) ? 0 : 1);
if (args[0] === "wait") process.exit(0);
if (args[0] === "exec") { console.log(process.env.FAKE_KUBE_EGRESS ?? "closed"); process.exit(0); }
if (args[0] === "delete") { writeFileSync(pods, "[]"); process.exit(0); }
process.stderr.write(`fake kubectl: unhandled ${args.join(" ")}\n`);
process.exit(2);
