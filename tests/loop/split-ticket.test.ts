// an agent that judges a ticket too large writes unit-plan.yaml
// instead of code. The loop validates it, writes the children to kanban.md
// with `Blocked by:` lines, supersedes the parent, and later passes take
// the children in dependency order. An invalid plan gets feedback, then a
// unit_plan_invalid HALT. Real git, the none adapters, a scripted agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { stringify as toYaml } from "yaml";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { KanbanMdTracker } from "../../cli/src/loop/kanban-tracker.ts";
import { listBacklog, takeIntoFactory } from "../../cli/src/services/backlog.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function unitPlan(parent: string) {
  const child = (ref: string, title: string, dependsOn: string[]) => ({
    ref, title, ...(dependsOn.length ? { depends_on: dependsOn } : {}),
    acceptance_criteria: [{ ac_id: `${parent}-${ref}`, given: "the project", when: "the checks run", then: "they pass", priority: "must", check: "command.test_unit", check_ref: "built.txt" }],
    predicted_files: [`${ref}.txt`], risk: { level: "low" },
  });
  return { schema_version: 1, parent, children: [child("core", "Build the core", []), child("wire", "Wire it up", ["core"])] };
}

/** Writes `plans[unit]` (as YAML) for a unit it has a plan for, on every turn; builds the others. */
function agent(plans: Record<string, () => unknown>): HarnessClient & { prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  const sessions = new Map<string, { unit: string; worktree: string }>();
  const work = (unit: string, worktree: string, promptPath: string) => {
    prompts.push(readFileSync(promptPath, "utf8"));
    const doc = plans[unit]?.();
    if (doc) writeFileSync(join(worktree, "unit-plan.yaml"), toYaml(doc));
    else writeFileSync(join(worktree, "built.txt"), "ok\n");
  };
  return {
    prompts,
    run: async (u, w, p, d) => {
      work(u, w, p);
      const result = await none.run(u, w, p, d);
      sessions.set(result.session_id, { unit: u, worktree: w });
      return result;
    },
    resume: (i, p) => {
      const s = sessions.get(i)!;
      work(s.unit, s.worktree, p);
      return none.resume(i, p);
    },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

// splitAfter 0 leaves the split to the agent, as before ADR-095; the default asks for a build attempt first.
function project(splitAfter?: number) {
  const f = fixtureRepo(PROJECT);
  if (splitAfter !== undefined) {
    const config = join(f.root, "agentic.config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("  max_attempts: 2\n", `  max_attempts: 2\n  split_after_attempts: ${splitAfter}\n`));
  }
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build the whole feature\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

function events(root: string, type: string): { unit: string; payload: Record<string, unknown> }[] {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")).filter((e) => e.type === type).map((e) => ({ unit: e.unit_id ?? "", payload: e.payload as Record<string, unknown> })));
}

describe("an oversized ticket is split into children (KT-141)", () => {
  it("writes the children with their blockers, supersedes the parent, and builds the children in dependency order", async () => {
    const f = project(0);
    try {
      const a = agent({ "CERT-1": () => unitPlan("CERT-1") });
      const first = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.deepEqual(first.dispatched.map((d) => [d.identifier, d.kind, d.kind === "decomposed" ? d.children : null]), [["CERT-1", "decomposed", ["CERT-2", "CERT-3"]]]);
      const kanban = readFileSync(join(f.root, "kanban.md"), "utf8");
      assert.match(kanban, /- \[CERT-2\] Build the core\n {2}Parent: CERT-1/);
      assert.match(kanban, /- \[CERT-3\] Wire it up\n(?: {2}.*\n)* {2}Blocked by: CERT-2/);
      const issues = await new KanbanMdTracker(join(f.root, "kanban.md")).fetchIssuesByIds(["CERT-3"]);
      assert.deepEqual(issues[0]!.blocked_by, [{ id: "CERT-2", identifier: "CERT-2", state: "Ready" }]);
      const decomposed = events(f.root, "unit.decomposed");
      assert.deepEqual(decomposed.map((e) => [e.unit, e.payload["children"]]), [["CERT-1", [{ ref: "core", key: "CERT-2" }, { ref: "wire", key: "CERT-3" }]]]);
      assert.equal(git(f.root, "log", "--format=%s", "-1", "--all", "--grep", "CERT-1"), "", "the parent's plan is never committed");
      assert.deepEqual(events(f.root, "run.terminal").map((e) => e.payload["terminal_state"]), ["superseded"], "the parent's run ends superseded");

      const second = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.deepEqual(second.dispatched.map((d) => [d.identifier, d.kind]), [["CERT-1", "skipped"], ["CERT-2", "verifying"]]);
      assert.deepEqual(second.waiting, [{ identifier: "CERT-3", blockedBy: ["CERT-2"] }], "the dependent child waits for its blocker");

      const third = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      const cert3 = third.dispatched.find((d) => d.identifier === "CERT-3");
      assert.equal(cert3?.kind, "verifying", "the blocker is certified, so the dependent child is taken in");
      assert.deepEqual(third.waiting, []);
    } finally {
      f.cleanup();
    }
  });

  it("sends an invalid plan back to the agent with the problems, then HALTs unit_plan_invalid", async () => {
    const f = project(0);
    try {
      const bad = () => ({ ...unitPlan("CERT-1"), children: [unitPlan("CERT-1").children[0]] });
      const a = agent({ "CERT-1": bad });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.equal(dispatched[0]!.kind, "halted");
      assert.equal(dispatched[0]!.kind === "halted" ? dispatched[0]!.reason : null, "unit_plan_invalid");
      assert.equal(a.prompts.length, 2, "one retry with feedback, within max_attempts");
      assert.match(a.prompts[1]!, /unit-plan\.yaml was rejected: .*children/);
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /CERT-2/, "no child is created from an invalid plan");
    } finally {
      f.cleanup();
    }
  });

  it("refuses a plan written before any attempt tried to build, and builds the whole ticket on the next turn (ADR-095)", async () => {
    const f = project();
    try {
      let turns = 0;
      const a = agent({ "CERT-1": () => (turns++ === 0 ? unitPlan("CERT-1") : null) });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.equal(dispatched[0]!.kind, "verifying", "the ticket was built whole");
      assert.match(a.prompts[1]!, /unit-plan\.yaml was refused: no attempt has tried to build CERT-1/);
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /CERT-2/, "no child is created");
    } finally {
      f.cleanup();
    }
  });

  // ADR-097: a session that died at once (a CLI error) did not try the ticket, so the plan after it is still refused.
  it("does not count a session that ended at once with nothing written as a try that earns a split", async () => {
    const f = project();
    try {
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  max_attempts: 2\n", "  max_attempts: 3\n"));
      git(f.root, "commit", "-qam", "three attempts");
      let turns = 0;
      const a = agent({ "CERT-1": () => (turns++ === 0 ? unitPlan("CERT-1") : null) });
      let crashed = false;
      const crashedFirst: HarnessClient = {
        ...a,
        run: async (u, w, p, d) => {
          if (crashed) return a.run(u, w, p, d);
          crashed = true;
          return { ...(await new NoneHarnessClient().run(u, w, p, d)), session_id: "crashed", exit_code: 1, terminal_state: "failed", duration_ms: 1_000, final_message: "agent CLI exited" };
        },
        resume: (i, p) => (i === "crashed" ? Promise.reject(new Error("no such session")) : a.resume(i, p)),
      };
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: crashedFirst });
      assert.equal(dispatched[0]!.kind, "verifying", "the ticket was built whole");
      assert.match(a.prompts[1]!, /unit-plan\.yaml was refused: no attempt has tried to build CERT-1/, "the plan after the crash was refused");
    } finally {
      f.cleanup();
    }
  });

  it("halts unit_plan_invalid when the agent only ever writes a plan, creating no children", async () => {
    const f = project();
    try {
      const a = agent({ "CERT-1": () => unitPlan("CERT-1") });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.equal(dispatched[0]!.kind === "halted" ? dispatched[0]!.reason : null, "unit_plan_invalid");
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /CERT-2/);
    } finally {
      f.cleanup();
    }
  });

  it("a split ticket put back in the backlog is offered again and a person's send builds it whole in a new run (ADR-095)", async () => {
    const f = project(0);
    try {
      const first = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent({ "CERT-1": () => unitPlan("CERT-1") }) });
      const splitRun = first.dispatched[0]!.runId;
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n- [CERT-1] Build the whole feature\n\n## Ready\n\n## Done\n");
      const tracker = { kind: "kanban", kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "Ready" };
      const offered = await listBacklog(f.root, tracker);
      assert.deepEqual(offered.kind === "ok" && offered.tickets.map((t) => t.key), ["CERT-1"], "a split parent is not held once it is back in a backlog state");
      await takeIntoFactory(f.root, { id: "op", roles: ["admin", "engineering_lead"], provider: "local" }, "CERT-1", tracker);
      const unit = projectFactoryState(loadFactoryEvents(f.root), { now: new Date() }).units["CERT-1"]!;
      assert.notEqual(unit.run_id, splitRun, "a new run, the split one kept as it ended");
      assert.equal(unit.state, "queued");
    } finally {
      f.cleanup();
    }
  });

  it("does not hold a ticket back on a blocker already in a terminal tracker state", async () => {
    const f = project();
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] First\n- [CERT-2] Second\n  Blocked by: CERT-9\n\n## Done\n- [CERT-9] Already shipped\n");
      git(f.root, "commit", "-qam", "tickets");
      const { dispatched, waiting } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent({}) });
      assert.deepEqual(dispatched.map((d) => [d.identifier, d.kind]), [["CERT-1", "verifying"], ["CERT-2", "verifying"]], "a blocker in a terminal tracker state does not hold a ticket back");
      assert.deepEqual(waiting, []);
    } finally {
      f.cleanup();
    }
  });
});
