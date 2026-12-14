// (ADR-067 D1): File a fix from a unit halted baseline_failing. On
// the account-free kanban.md tracker: the fix card is filed with its one
// criterion and taken in, the halted card waits on it, a second unit halted
// on the same gate is linked to the same fix, and the fix's run knows the
// gate it fixes. The route is authorized server-side.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { fileBaseFixNow, fileFixNow, type FileFixContext } from "../../cli/src/services/file-fix.ts";
import { PolicyNotice } from "../../floor-client/src/components/Shell.tsx";
import { ControlError, resumeFixedBaseNow } from "../../cli/src/services/control.ts";
import { baseAdvance } from "../../cli/src/loop/ci-baseline.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { writeHaltLogEntry } from "../../cli/src/audit/halt-log-writer.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { LineControls, RecoveryControls, resultText } from "../../floor-client/src/components/Controls.tsx";
import { startFloor } from "../floor/helpers.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const SCHED = { kind: "system" as const, component: "scheduler" };
const OPERATOR = { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true };

function git(root: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

/** A kanban project with DEMO-1 and DEMO-3 halted baseline_failing on command.typecheck, each on its own branch from main. */
function project(): { root: string; base: string; ctx: FileFixContext; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-file-fix-"));
  writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] Remove the browser code\n- [DEMO-3] Archive the legacy state\n");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "c0");
  const base = git(root, "rev-parse", "HEAD");
  for (const key of ["DEMO-1", "DEMO-3"]) {
    git(root, "branch", `tera/${key}`);
    const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", key), deliveryId: `d-${key}`, title: key, relationship: { requester: "op", assignees: [] } });
    run.registry.transitionUnit(key, "planned", SCHED);
    run.registry.transitionUnit(key, "building", SCHED);
    run.registry.recordHalt(key, { code: "baseline_failing", gate: "command.typecheck" }, SCHED);
    writeHaltLogEntry(root, { failureMode: "baseline_failing", traceId: run.registry.runTraceId, context: { run_id: run.runId, unit_id: key, detail: "command.typecheck fails the same way on the base: 21 errors in 5 files" } });
  }
  const ctx: FileFixContext = {
    tracker: { kind: "kanban", kanbanPath: "kanban.md", backlogStates: [], activeState: "Ready", keyPrefix: "DEMO" },
    defaultBranch: "main", gitHost: "none", checkCommand: (gate) => (gate === "command.typecheck" ? "make typecheck" : null),
  };
  return { root, base, ctx, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("File a fix (KT-201 D1)", () => {
  it("files the fix with its one criterion, takes it in, makes the halted unit wait on it, and links a second unit to the same fix", async () => {
    const p = project();
    try {
      assert.deepEqual(await fileFixNow(p.root, OP, "DEMO-1", p.ctx), { fix: "DEMO-4", created: true });
      const kanban = readFileSync(join(p.root, "kanban.md"), "utf8");
      assert.match(kanban, /- \[DEMO-1\] Remove the browser code\n {2}Blocked by: DEMO-4/);
      assert.match(kanban, /- \[DEMO-4\] Fix command\.typecheck on main/);
      assert.match(kanban, /command\.typecheck already fails on main at [0-9a-f]{7}, before any change: command\.typecheck fails the same way on the base: 21 errors in 5 files/);
      assert.match(kanban, /The check runs: make typecheck/);
      assert.match(kanban, /DEMO-4-AC1: given main with this fix, when command\.typecheck runs, then it passes \(check: command\.typecheck\)\./);

      assert.deepEqual(await fileFixNow(p.root, OP, "DEMO-3", p.ctx), { fix: "DEMO-4", created: false }, "one open fix per gate and branch");
      assert.equal(readFileSync(join(p.root, "kanban.md"), "utf8").match(/Fix command\.typecheck/g)?.length, 1);
      assert.match(readFileSync(join(p.root, "kanban.md"), "utf8"), /- \[DEMO-3\] Archive the legacy state\n {2}Blocked by: DEMO-4/);

      const filed = loadFactoryEvents(p.root).filter((e) => e.type === "intake.fix_filed").map((e) => e.payload as Record<string, unknown>);
      assert.deepEqual(filed.map((f) => [f["fix"], f["gate"], f["default_branch"], f["base"], f["for_unit"], f["filed_by"], f["created"]]), [
        ["DEMO-4", "command.typecheck", "main", p.base, "DEMO-1", "op", true],
        ["DEMO-4", "command.typecheck", "main", p.base, "DEMO-3", "op", false],
      ]);
      const actions = loadFactoryEvents(p.root).filter((e) => e.type === "operator_action" && (e.payload as { action: string }).action === "file_fix").map((e) => (e.payload as { outcome: string }).outcome);
      assert.deepEqual(actions, ["filed the fix for command.typecheck on main; DEMO-1 waits on it in kanban.md", "linked to the open fix for command.typecheck on main; DEMO-3 waits on it in kanban.md"]);
    } finally {
      p.cleanup();
    }
  });

  it("holds a new ticket behind the open fix for a required check, linked to it, while the fix itself is built (R2)", async () => {
    const p = project();
    try {
      writeFileSync(join(p.root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n    typecheck: \"true\"\nfactory:\n  harness: none\ncertify:\n  required_gates: [command.typecheck]\n");
      writeFileSync(join(p.root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}.\n");
      git(p.root, "add", "-A");
      git(p.root, "commit", "-q", "-m", "config");
      await fileFixNow(p.root, OP, "DEMO-1", p.ctx);
      writeFileSync(join(p.root, "kanban.md"), readFileSync(join(p.root, "kanban.md"), "utf8").replace("## Ready\n", "## Ready\n- [DEMO-5] Add the export button\n"));
      const pass = await runOnce({ repoRoot: p.root, terafactoryRoot: REPO_ROOT });
      // DEMO-1, halted on the red base, waits on its fix too; DEMO-5 was held and linked by this pass.
      assert.deepEqual(pass.waiting, [{ identifier: "DEMO-1", blockedBy: ["DEMO-4"] }, { identifier: "DEMO-5", blockedBy: ["DEMO-4"] }]);
      assert.deepEqual(pass.dispatched.map((d) => d.identifier).filter((id) => id === "DEMO-4" || id === "DEMO-5"), ["DEMO-4"], "the fix is built; the ticket waits");
      assert.match(readFileSync(join(p.root, "kanban.md"), "utf8"), /- \[DEMO-5\] Add the export button\n {2}Blocked by: DEMO-4/);
    } finally {
      p.cleanup();
    }
  });

  it("resumes every ticket halted on the red base once its base is fixed, and none before (R3)", async () => {
    const p = project();
    try {
      const deps = { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true, baseAdvance: (unitId: string, gate: string | null) => baseAdvance({ repoRoot: p.root, gitHost: "none", defaultBase: "main", branch: `tera/${unitId}`, gate }) };
      const before = await resumeFixedBaseNow(p.root, OP, deps);
      assert.deepEqual(before.resumed, []);
      assert.deepEqual(before.refused.map((r) => r.unit), ["DEMO-1", "DEMO-3"]);
      assert.match(before.refused[0]!.detail, /main has not moved since the unit's base/);
      writeFileSync(join(p.root, "fix.txt"), "types fixed\n");
      git(p.root, "add", "-A");
      git(p.root, "commit", "-q", "-m", "fix the type check");
      const after = await resumeFixedBaseNow(p.root, OP, deps);
      assert.deepEqual([after.resumed, after.refused], [["DEMO-1", "DEMO-3"], []]);
      await assert.rejects(resumeFixedBaseNow(p.root, OP, deps), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.nothing_to_do");
    } finally {
      p.cleanup();
    }
  });

  it("files the fix for a red check before any ticket ran into it, once (R1)", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-base-fix-"));
    try {
      writeFileSync(join(root, "kanban.md"), "## Ready\n");
      git(root, "init", "-q", "-b", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "c0");
      const ctx: FileFixContext = { tracker: { kind: "kanban", kanbanPath: "kanban.md", backlogStates: [], activeState: "Ready", keyPrefix: "DEMO" }, defaultBranch: "main", gitHost: "none" };
      assert.deepEqual(await fileBaseFixNow(root, OP, "python-checks", ctx), { fix: "DEMO-1", created: true });
      assert.deepEqual(await fileBaseFixNow(root, OP, "python-checks", ctx), { fix: "DEMO-1", created: false });
      assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /Filed from the terafactory floor before any ticket ran: tickets that need this check wait on it\./);
      const filed = loadFactoryEvents(root).filter((e) => e.type === "intake.fix_filed").map((e) => e.payload as Record<string, unknown>);
      assert.deepEqual(filed.map((f) => [f["fix"], f["gate"], "for_unit" in f]), [["DEMO-1", "python-checks", false]]);
      const notice = renderToString(<PolicyNotice policy={{ pending: true, trusted: "origin/main", failing_on_base: ["python-checks"] } as never} allowed={OPERATOR} />);
      assert.match(notice, />File a fix for python-checks</);
      assert.equal(resultText({ kind: "file-fix", gate: "python-checks" }, "fix_filed", ["DEMO-1"]), "Filed the fix: DEMO-1. Tickets that need python-checks wait on it.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a unit not halted on a red base", async () => {
    const p = project();
    try {
      const other = intake({ consumerRoot: p.root, sourceKey: trackerSourceKey("kanban", "DEMO-9"), deliveryId: "d-9", title: "x", relationship: { requester: "op", assignees: [] } });
      other.registry.transitionUnit("DEMO-9", "planned", SCHED);
      await assert.rejects(fileFixNow(p.root, OP, "DEMO-9", p.ctx), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.not_baseline_failing");
      await assert.rejects(fileFixNow(p.root, OP, "NOPE-1", p.ctx), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.unit_not_found");
    } finally {
      p.cleanup();
    }
  });

  it("is offered on a unit halted baseline_failing, and says what happened", () => {
    const html = renderToString(<RecoveryControls unitId="DEMO-1" actions={["resume", "change_policy"]} haltCode="baseline_failing" allowed={OPERATOR} paused={false} />);
    assert.match(html, />File a fix</);
    assert.doesNotMatch(renderToString(<RecoveryControls unitId="DEMO-1" actions={["resume"]} haltCode="operator_stop" allowed={OPERATOR} paused={false} />), /File a fix/);
    assert.equal(resultText({ kind: "file-fix", unit_id: "DEMO-3" }, "fix_linked", ["DEMO-4"]), "Linked to the open fix DEMO-4; DEMO-3 waits on it: press Resume once it is merged.");
    const card = { unitId: "DEMO-1", halt: { halt_code: "baseline_failing", gate: "command.typecheck", loop_count: 0, recovery_actions: ["resume", "change_policy"] } };
    const view = { columns: [], andon: { Building: [card] } } as unknown as Parameters<typeof LineControls>[0]["view"];
    assert.match(renderToString(<LineControls view={view} allowed={OPERATOR} paused={false} line={{ running: false }} />), />Resume tickets waiting on a fixed base \(1\)</);
    assert.equal(resultText({ kind: "recover", scope: "fixed_base" }, "resumed", []), "Nothing resumed: the default branch still fails their check. Merge the fix first.");
  });

  it("is authorized server-side: an operator files it, a manager is denied", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-file-fix-route-"));
    const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
    run.registry.transitionUnit("DEMO-1", "planned", SCHED);
    const asked: string[] = [];
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
      fileFix: async (who, unitId) => { asked.push(`${who.id}:${unitId}`); return { fix: "DEMO-4", created: true }; },
      fileBaseFix: async (who, gate) => { asked.push(`${who.id}:${gate}`); return { fix: "DEMO-7", created: true }; },
    };
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }] } }, { controls });
    const post = (body: unknown) => floor.call("/api/actions/file-fix", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      await floor.signIn("mgr");
      assert.equal((await post({ unit_id: "DEMO-1" })).status, 403);
      await floor.signIn("op");
      assert.equal((await post({ unit_id: "NOPE-1" })).status, 404);
      const byGate = await post({ gate: "python-checks" });
      assert.deepEqual([byGate.status, JSON.parse(byGate.body).units], [202, ["DEMO-7"]]);
      const r = await post({ unit_id: "DEMO-1" });
      assert.equal(r.status, 202);
      assert.deepEqual([JSON.parse(r.body).outcome, JSON.parse(r.body).units], ["fix_filed", ["DEMO-4"]]);
      assert.deepEqual(asked, ["op:python-checks", "op:DEMO-1"]);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
