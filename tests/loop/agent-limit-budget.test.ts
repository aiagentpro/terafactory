// an attempt the agent's account cut short (agent_limit) built
// nothing, so once the unit is resumed it does not count against the
// ticket's attempts: on AW-100 a Codex limit and a later false finding left
// one real attempt of three.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { recoverNow, type ControlDeps } from "../../cli/src/services/control.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf } from "../stations/helpers.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const NO_DEPS = {} as ControlDeps;

/** An agent whose account is at its limit on the first turn, changes nothing on the second, and builds the ticket on the third. */
function limitedOnce(): HarnessClient {
  const none = new NoneHarnessClient();
  let turns = 0;
  let worktree = "";
  const build = () => { if (turns++ >= 2) writeFileSync(join(worktree, "built.txt"), "ok\n"); };
  return {
    run: async (unitId, w, promptPath, digest) => {
      worktree = w;
      const result = await none.run(unitId, w, promptPath, digest);
      if (turns === 0) {
        turns++;
        return { ...result, exit_code: 1, failure_kind: "usage_limit", final_message: "You've hit your usage limit." };
      }
      build();
      return result;
    },
    resume: async (id, promptPath) => {
      build();
      return none.resume(id, promptPath);
    },
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

describe("an attempt cut short by the agent's account (KT-262)", () => {
  it("is not counted against the ticket's attempts once the unit is resumed", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [LIM-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      writeFileSync(join(f.root, "agentic.config.yaml"), readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace(/max_attempts: \d+/, "max_attempts: 2"));
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "two attempts"], { cwd: f.root });
      const harness = limitedOnce();
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness });
      const halts = () => eventsOf(f.root).filter((e) => e.type === "unit.halted").map((e) => (e.payload as { halt_code: string }).halt_code);
      assert.deepEqual(halts(), ["agent_limit"]);
      assert.equal(await recoverNow(f.root, "LIM-1", "resume", OP, NO_DEPS), "resumed");
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness });
      assert.deepEqual(halts(), ["agent_limit"], "both real attempts were left: the first changed nothing, the second built it");
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
    } finally {
      f.cleanup();
    }
  });
});

describe("an attempt made by no agent (KT-382)", () => {
  it("is not counted against the ticket's attempts once the unit is recovered", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [NONE-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "ready"], { cwd: f.root });
      // As on ACQA-101: an attempt by no agent, then a stop that was the environment's (git_error).
      const run = intake({ consumerRoot: f.root, sourceKey: trackerSourceKey("kanban", "NONE-1"), deliveryId: "NONE-1", title: "Build it", relationship: { requester: "op", assignees: [] } });
      run.registry.transitionUnit("NONE-1", "planned", { kind: "system", component: "scheduler" });
      run.registry.transitionUnit("NONE-1", "building", { kind: "system", component: "scheduler" });
      run.registry.recordUnitEvent("NONE-1", "attempt.started", { station: "builder", attempt_no: 1 }, { kind: "harness", component: "none" }, 1);
      run.registry.recordAttempt("NONE-1", { exitCode: 0, terminalState: "completed", durationMs: 0 }, { kind: "harness", component: "none" });
      run.registry.recordHalt("NONE-1", { code: "git_error" }, { kind: "system", component: "loop" });
      assert.equal(await recoverNow(f.root, "NONE-1", "repair_environment", OP, { environmentHealthy: async () => true } as unknown as ControlDeps), "environment_repaired");
      // max_attempts is 2: the agent builds it wrong on its first turn and right on its second, so both must be left.
      let turns = 0;
      let worktree = "";
      const none = new NoneHarnessClient();
      const agent: HarnessClient = {
        run: async (unitId, w, promptPath, digest) => { worktree = w; writeFileSync(join(w, "built.txt"), turns++ >= 1 ? "ok\n" : "not yet\n"); return none.run(unitId, w, promptPath, digest); },
        resume: async (id, promptPath) => { writeFileSync(join(worktree, "built.txt"), turns++ >= 1 ? "ok\n" : "not yet\n"); return none.resume(id, promptPath); },
        stop: (id) => none.stop(id),
        events: (id) => none.events(id),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const halts = eventsOf(f.root).filter((e) => e.type === "unit.halted").map((e) => (e.payload as { halt_code: string }).halt_code);
      assert.deepEqual(halts, ["git_error"], "not attempts_exhausted: the no-agent attempt cost nothing");
      assert.ok(turns >= 2, "the agent had both its attempts");
    } finally {
      f.cleanup();
    }
  });

  it("stops as the account's limit when the agent's session fails with its limit's words, and as an unavailable agent otherwise (KT-760)", async () => {
    const halt = async (words: string): Promise<{ code: string; detail: string }> => {
      const f = fixtureRepo(PROJECT);
      try {
        writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [LIM-1] Build it\n\n## Done\n");
        writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
        spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "a ticket"], { cwd: f.root });
        const none = new NoneHarnessClient();
        // As on a QA project: the turn's JSON-RPC error, untyped by any client.
        const failing: HarnessClient = { run: async () => { throw new Error(words); }, resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
        await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: failing });
        const p = eventsOf(f.root).filter((e) => e.type === "unit.halted").at(-1)!.payload as { halt_code: string };
        const detail = readFileSync(join(f.root, ".terafactory", "runtime", "halt-log", readdirSync(join(f.root, ".terafactory", "runtime", "halt-log"))[0]!), "utf8");
        return { code: p.halt_code, detail };
      } finally {
        f.cleanup();
      }
    };
    const limited = await halt("5 failed: -32603 Internal error: API Error: 400 You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.");
    assert.equal(limited.code, "agent_limit", "the organization's key is spent, not the agent unavailable");
    assert.match(limited.detail, /regain access on 2026-11-01/, "with when access returns");
    assert.equal((await halt("spawn claude-agent-acp ENOENT")).code, "harness_unavailable");
  });
});

