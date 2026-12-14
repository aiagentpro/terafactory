// every unit always has a next move. A unit a pass left mid-station
// (a crash, a killed process, an older build: AW-9 on the acme-web testbed
// sat in verifying after a FAILED certification with no halt and no button)
// halts with a typed recovery on the next pass; a verdict other than
// CERTIFIED halts not_certified instead of waiting for ever; the loop's own
// halts record their code, so the recovery they name can be taken.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { recoverNow } from "../../cli/src/services/control.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { runRunCommand } from "../../cli/src/cli/run.ts";
import { linePath } from "../../cli/src/loop/line.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { Identity } from "../../cli/src/floor/auth.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const OP: Identity = { id: "op", roles: ["admin", "engineering_lead"], provider: "local" };
const DEPS = { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true };
const SCHED = { kind: "system" as const, component: "scheduler" };
const HARNESS = { kind: "harness" as const, component: "codex" };
const CERTIFIER = { kind: "system" as const, component: "certifier" };

function kanbanRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-next-move-"));
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n");
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}: {{ issue.title }}.\n");
  writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] Build the thing\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "c0"]]) {
    assert.equal(spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd: root }).status, 0);
  }
  return root;
}

/** DEMO-1 taken in and left mid-station by a pass that never finished it. */
function leftBy(root: string, walk: (registry: ReturnType<typeof intake>["registry"]) => void): void {
  const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d-1", title: "Build the thing", relationship: { requester: "op", assignees: [] } });
  walk(run.registry);
}

const floor = (root: string): FactoryState => projectFactoryState(loadFactoryEvents(root), { now: new Date() });

/** The units that have no next move: mid-station with no pass at work, or halted with nothing to take (AC-3). */
function withoutNextMove(state: FactoryState): string[] {
  return Object.entries(state.units)
    .filter(([, u]) => (u.state === "planned" || u.state === "building") || (u.state === "halted" && (u.halt?.recovery_actions.length ?? 0) === 0))
    .map(([id]) => id);
}

describe("every unit has a next move (KT-206)", () => {
  it("halts a unit a pass left building as stalled, which resumes as-is and is continued", async () => {
    const root = kanbanRepo();
    try {
      leftBy(root, (r) => { r.transitionUnit("DEMO-1", "planned", SCHED); r.transitionUnit("DEMO-1", "building", SCHED); });
      const pass = await runOnce({ repoRoot: root, terafactoryRoot: ROOT });
      assert.deepEqual(pass.dispatched.map((d) => [d.identifier, d.kind, "reason" in d ? d.reason : null]), [["DEMO-1", "halted", "stalled"]]);
      assert.deepEqual(floor(root).units["DEMO-1"]!.halt?.recovery_actions, ["resume"]);
      assert.deepEqual(withoutNextMove(floor(root)), []);
      assert.equal(await recoverNow(root, "DEMO-1", "resume", OP, DEPS), "resumed", "a stall's cause is not in the unit, so it resumes as-is");
      const next = await runOnce({ repoRoot: root, terafactoryRoot: ROOT });
      assert.deepEqual(next.dispatched.map((d) => [d.identifier, d.kind]), [["DEMO-1", "verifying"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("halts a unit an older build left verifying after a FAILED certification as not_certified, naming the verdict and reasons (AW-9)", async () => {
    const root = kanbanRepo();
    try {
      leftBy(root, (r) => {
        r.transitionUnit("DEMO-1", "planned", SCHED);
        r.transitionUnit("DEMO-1", "building", SCHED);
        r.recordAttempt("DEMO-1", { exitCode: 0, terminalState: "end_turn", durationMs: 1000 }, HARNESS);
        r.transitionUnit("DEMO-1", "verifying", SCHED);
        r.recordUnitEvent("DEMO-1", "certify.decided", { verdict: "FAILED", certificate_id: "C-1", self_certified: true, reasons: [{ kind: "gate_fail", gate_id: "python-checks" }, { kind: "criterion_check_inconclusive", ac_id: "DEMO-1-AC1", gate_id: "python-checks" }] }, CERTIFIER);
      });
      const pass = await runOnce({ repoRoot: root, terafactoryRoot: ROOT });
      const d = pass.dispatched[0]!;
      assert.equal(d.kind === "halted" && d.reason, "not_certified");
      if (d.kind === "halted") assert.equal(d.detail, "certification came back FAILED: gate_fail (python-checks), criterion_check_inconclusive (python-checks); nothing will change it without a recovery");
      assert.deepEqual(floor(root).units["DEMO-1"]!.halt?.recovery_actions, ["correct_input", "change_policy", "repair_environment"]);
      assert.deepEqual(withoutNextMove(floor(root)), []);
      // repair_environment re-verifies through building; the loop continues it on the next pass.
      assert.equal(await recoverNow(root, "DEMO-1", "repair_environment", OP, DEPS), "environment_repaired");
      assert.equal(floor(root).units["DEMO-1"]!.state, "building");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records the loop's own halts with their code, so the recovery they name can be taken", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "examples/seeded-failures/template-error"));
    try {
      const pass = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
      assert.deepEqual(pass.dispatched.map((d) => (d.kind === "halted" ? d.reason : d.kind)), ["input_invalid"]);
      const unit = Object.values(floor(repo.root).units)[0]!;
      assert.equal(unit.halt?.halt_code, "input_invalid");
      assert.deepEqual(unit.halt?.recovery_actions, ["correct_input"]);
      assert.deepEqual(withoutNextMove(floor(repo.root)), []);
    } finally {
      repo.cleanup();
    }
  });

  it("run --once refuses while the line runs, so a pass never takes the line's units for stranded", async () => {
    const root = kanbanRepo();
    try {
      mkdirSync(runtimeDir(root), { recursive: true });
      const cwd = process.cwd();
      const err: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((s: string) => (err.push(s), true)) as typeof process.stderr.write;
      try {
        process.chdir(root);
        // The test runner's parent process, alive and not this one, stands in for the running line.
        writeFileSync(linePath(root), JSON.stringify({ schema_version: 1, pid: process.ppid, host: hostname(), started_at: "2026-09-29T16:00:00Z", interval_ms: 30000, state: "running", next_pass_at: null, last_pass: null }));
        assert.equal(await runRunCommand(["--once"]), 1);
      } finally {
        process.chdir(cwd);
        process.stderr.write = write;
      }
      assert.match(err.join(""), /the line is already running \(pid \d+/);
      assert.equal(floor(root).units["DEMO-1"], undefined, "nothing was taken in");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
