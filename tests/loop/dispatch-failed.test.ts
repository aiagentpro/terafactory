// one ticket that fails to start never stops the line. A ticket
// whose dispatch throws an error about it alone halts dispatch_failed with a
// recovery and a halt-log entry naming the cause, and the pass goes on to
// the other tickets; later passes skip it. An error about the whole line (a
// broken audit chain) still stops the pass. Real git, kanban.md, the none
// agent, through runOnce.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { AuditChainBrokenError } from "../../cli/src/audit/event-chain.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { defaultRecovery } from "../../cli/src/loop/halt-codes.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { haltLogCodes, REPO_ROOT } from "../examples/fixture-repo.ts";
import { haltText } from "../../floor-client/src/board.ts";

function kanbanRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-dispatch-failed-"));
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n");
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}: {{ issue.title }}.\n");
  writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] First\n- [DEMO-2] Second\n- [DEMO-3] Third\n");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-q", "-m", "c0"]]) spawnSync("git", args, { cwd: root });
  return root;
}

describe("one ticket that fails to start never stops the line (KT-217)", () => {
  it("halts that ticket dispatch_failed with a recovery and the cause, and dispatches the others (AC1)", async () => {
    const root = kanbanRepo();
    // DEMO-2 was taken in, but its run can no longer be written: starting it throws, about DEMO-2 alone.
    const taken = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-2"), deliveryId: "d", title: "Second" });
    const log = eventsPath(taken.runDir);
    chmodSync(log, 0o444);
    try {
      const first = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT });
      assert.deepEqual(first.dispatched.map((r) => [r.identifier, r.kind === "halted" ? r.reason : r.kind]), [["DEMO-1", "verifying"], ["DEMO-2", "dispatch_failed"], ["DEMO-3", "verifying"]]);
      const failed = first.dispatched[1]!;
      assert.match(failed.kind === "halted" ? failed.detail : "", /EACCES|permission denied/i, "the cause is named");
      assert.ok(haltLogCodes(root).includes("dispatch_failed"));
      assert.deepEqual(defaultRecovery("dispatch_failed"), ["repair_environment", "correct_input"]);
      assert.match(readFileSync(join(root, "AGENTS.memory.md"), "utf8"), /HALT\(dispatch_failed\)/, "learn ran for it");

      // Nothing could be recorded on the unit while its run was unwritable: once it is writable, the ticket simply builds.
      chmodSync(log, 0o644);
      const second = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT });
      assert.equal(second.dispatched.find((r) => r.identifier === "DEMO-2")?.kind, "verifying");
    } finally {
      chmodSync(log, 0o644);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records the halt on the unit when its run is writable, so later passes skip it until a recovery", async () => {
    const root = kanbanRepo();
    try {
      // DEMO-2's ticket text cannot be written (a folder is in its place): starting it throws, about DEMO-2 alone.
      const taken = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-2"), deliveryId: "d", title: "Second" });
      mkdirSync(join(taken.runDir, "ticket", "DEMO-2.md"), { recursive: true });
      const first = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT });
      assert.deepEqual(first.dispatched.map((r) => [r.identifier, r.kind === "halted" ? r.reason : r.kind]), [["DEMO-1", "verifying"], ["DEMO-2", "dispatch_failed"], ["DEMO-3", "verifying"]]);
      const halted = readEventLog(eventsPath(taken.runDir)).filter((e) => e.type === "unit.halted").map((e) => (e.payload as { halt_code: string; recovery_actions: string[] }));
      assert.deepEqual(halted.map((h) => [h.halt_code, h.recovery_actions]), [["dispatch_failed", ["repair_environment", "correct_input"]]]);
      // The floor card says it in words, with its recoveries (AC2).
      assert.equal(haltText({ halt_code: "dispatch_failed", gate: null, loop_count: 0, recovery_actions: ["repair_environment", "correct_input"] } as never), "Could not be started; the other tickets went on without it");
      const second = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT });
      assert.deepEqual(second.dispatched.find((r) => r.identifier === "DEMO-2"), { identifier: "DEMO-2", runId: taken.runId, kind: "skipped", state: "halted" }, "a halted ticket no longer holds up any pass");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still stops the pass for an error about the whole line: a broken audit chain", async () => {
    const root = kanbanRepo();
    try {
      await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT });
      const runs = join(runtimeDir(root), "runs");
      const log = join(runs, readdirSync(runs)[0]!, "events.jsonl");
      appendFileSync(log, `${JSON.stringify({ tampered: true })}\n`);
      await assert.rejects(runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT }), (e: unknown) => e instanceof AuditChainBrokenError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
