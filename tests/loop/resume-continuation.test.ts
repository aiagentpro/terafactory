// (W6-FLOOR-004): a person stops a unit mid-build, resumes it, and
// the next pass of the real loop continues it from its next attempt; a
// stopped unit nobody resumed is left alone. design.md §7.4, §8.5; FR-RUN-02,
// FR-RUN-03. Driven through `run --once` on tracker: none and git_host: none.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { attemptPromptPath } from "../../cli/src/loop/prompt.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { recoverNow, stopUnitNow } from "../../cli/src/services/control.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { eventsPath } from "../../cli/src/loop/run-registry.ts";
import type { Identity } from "../../cli/src/floor/auth.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const OP: Identity = { id: "op", roles: ["admin", "engineering_lead"], provider: "local" };
const DEPS = { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => false };

function kanbanRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-continue-"));
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n");
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}: {{ issue.title }}.\n");
  writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] Build the thing\n");
  for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=ci@test", "-c", "user.name=CI", "add", "-A"], ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-q", "-m", "c0"]]) {
    assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
  }
  return root;
}

/** The none harness, except that on its first attempt a person stops the unit from another surface as the attempt ends. */
function stoppingOnce(root: string): HarnessClient {
  const inner = new NoneHarnessClient();
  let stopped = false;
  return {
    run: async (unitId, worktree, promptPath, digest, signal) => {
      const r = await inner.run(unitId, worktree, promptPath, digest, signal);
      if (!stopped) {
        stopped = true;
        stopUnitNow(root, unitId, OP, "hold on");
      }
      return r;
    },
    resume: (id, p, signal) => inner.resume(id, p, signal),
    stop: (id) => inner.stop(id),
    events: (id) => inner.events(id),
    doesNoWork: true,
  };
}

describe("continuing a resumed unit (KT-74)", () => {
  it("leaves a stopped unit alone, then continues it from the next attempt once a person resumes it", async () => {
    const root = kanbanRepo();
    try {
      const harness = stoppingOnce(root);
      const first = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness });
      assert.deepEqual(first.dispatched.map((r) => [r.identifier, r.kind, "reason" in r ? r.reason : null]), [["DEMO-1", "halted", "operator_stop"]]);
      const runDir = join(runtimeDir(root), "runs", first.dispatched[0]!.runId);

      const attempt = readEventLog(eventsPath(runDir)).find((e) => e.type === "attempt.finished")!;
      assert.deepEqual(attempt.actor, { kind: "harness", id: "none" }, "an attempt is recorded as the configured agent's work, so the floor can name it");
      const idle = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness });
      assert.deepEqual(idle.dispatched.map((r) => [r.identifier, r.kind]), [["DEMO-1", "skipped"]], "a stop holds until a person resumes");

      assert.equal(await recoverNow(root, "DEMO-1", "resume", OP, DEPS), "resumed");
      const second = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness });
      assert.deepEqual(second.dispatched.map((r) => [r.identifier, r.kind]), [["DEMO-1", "verifying"]]);
      assert.ok(existsSync(attemptPromptPath(runDir, "DEMO-1", 2)), "the continued attempt has its own prompt directory");
      assert.match(readFileSync(attemptPromptPath(runDir, "DEMO-1", 2), "utf8"), /Work on DEMO-1: Build the thing\./);

      const third = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness });
      assert.deepEqual(third.dispatched.map((r) => [r.identifier, r.kind]), [["DEMO-1", "skipped"]], "a continued unit is continued once");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
