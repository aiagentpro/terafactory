// what the agent is doing reaches the floor while it works. Through
// the real loop and the real Codex app-server client (against the fake
// app-server): each command and message becomes a typed, redacted
// harness.activity event; the agent's own hook, called mid-turn through the
// per-unit TERA_HOOK_INGEST target, becomes a harness.hook event; the hook
// configuration is gone once the attempt ends.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { hookDir } from "../../cli/src/harness/hooks.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

describe("the agent at work, live (KT-127)", () => {
  it("records the client's activity and the agent's own hook as typed events, then removes the hook target", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it CALL_HOOK\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex"));
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n    codex: ${process.execPath} ${FAKE_CODEX}\ntracker:\n`));
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");

      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT });

      const runs = join(runtimeDir(f.root), "runs");
      const events = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
      const activity = events.filter((e) => e.type === "harness.activity");
      assert.ok(activity.length > 0, "the client's lines became activity events");
      assert.ok(activity.every((e) => e.actor.kind === "harness" && e.actor.id === "codex" && e.unit_id === "CERT-1"));
      const kinds = new Set(activity.map((e) => (e.payload as { kind: string }).kind));
      assert.ok(kinds.has("command") || kinds.has("message"), JSON.stringify([...kinds]));
      const hook = events.find((e) => e.type === "harness.hook");
      assert.deepEqual(hook?.payload, { hook_name: "PreToolUse", text: "about to run npm test" }, "the agent's own hook reached the log through TERA_HOOK_INGEST");
      assert.equal(existsSync(hookDir(f.root, "codex", "CERT-1")), false, "no hook target outlives the attempt");
      // (6) One stream: every activity line is also in the attempt transcript that 's tool-call summary and transcript hash are computed from.
      const transcript = readdirSync(runs).flatMap((r) => {
        const t = join(runs, r, "attempts", "CERT-1", "1", "transcript");
        return existsSync(t) ? [readFileSync(t, "utf8")] : [];
      }).join("\n");
      for (const e of activity) assert.ok(transcript.includes((e.payload as { text: string }).text), (e.payload as { text: string }).text);
    } finally {
      f.cleanup();
    }
  });
});
