// a line that is backing off or no longer making passes is shown as
// not working, with its reason, and an operator can verify the audit trail
// and restart it from the floor. Found on the acme-web testbed: the loop
// stopped on an audit-chain break at 16:55, then hung with line.json still
// promising its next pass, and the floor said nothing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { linePath, runContinuously } from "../../cli/src/loop/line.ts";
import { AuditChainBrokenError } from "../../cli/src/audit/event-chain.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { restartLine } from "../../cli/src/services/control-context.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { Header } from "../../floor-client/src/components/Shell.tsx";
import { LineControls, lineLoopText, lineNotWorking, lineOverdue } from "../../floor-client/src/components/Controls.tsx";
import { boardView } from "../../floor-client/src/board.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import type { Shell } from "../../floor-client/src/api.ts";
import type { RunOnceSummary } from "../../cli/src/loop/orchestrator.ts";
import { startFloor } from "./helpers.ts";

const OPERATOR = { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true };
const NOW = Date.parse("2026-09-29T17:56:00Z");
const SCHED = { kind: "system" as const, component: "scheduler" };

const hung: Shell["line"] = { running: true, state: "waiting", next_pass_at: "2026-09-29T16:55:56Z", interval_ms: 30000, stops: 1, last_pass: { finished_at: "2026-09-29T16:55:26Z" } };
const chainBroken: Shell["line"] = { running: true, state: "backing_off", next_pass_at: "2026-09-29T17:56:30Z", interval_ms: 30000, stops: 1, last_pass: { finished_at: "2026-09-29T17:55:50Z", error: "audit chain broken: run R-1 (deletion)", failure_mode: "audit.chain_broken" } };
const healthy: Shell["line"] = { running: true, state: "waiting", next_pass_at: "2026-09-29T17:56:20Z", interval_ms: 30000, stops: 0, last_pass: null };

describe("a line that is not working, in words (KT-207)", () => {
  it("names a hung loop and an audit-trail stop, and leaves a healthy one alone", () => {
    assert.equal(lineOverdue(hung, NOW), true);
    assert.equal(lineOverdue(healthy, NOW), false);
    assert.deepEqual([lineNotWorking(hung, NOW), lineNotWorking(chainBroken, NOW), lineNotWorking(healthy, NOW)], [true, true, false]);
    assert.match(lineLoopText(hung, NOW)!, /^The line has made no pass since .+; it may be stuck\. Verify and restart it\.$/);
    assert.equal(lineLoopText(chainBroken, NOW), "The audit trail did not verify: audit chain broken: run R-1 (deletion); the line takes no work until it does. Verify and restart it.");
    assert.equal(lineLoopText(healthy, NOW), "Next pass in 20 s.");
  });

  it("shows the pill as not working, and offers Verify and restart beside Stop the line", () => {
    const view = boardView(projectFactoryState([], { now: new Date(NOW) }));
    const html = renderToString(<Header view={view} theme="system" onTheme={() => {}} allowed={OPERATOR} loop={hung} now={NOW} />);
    assert.match(html, /line-pill--stops[^"]*"><span class="line-pill__dot" aria-hidden="true"><\/span>Line not working/);
    assert.doesNotMatch(html, /Running on its own/);
    const controls = renderToString(<LineControls view={view} allowed={OPERATOR} paused={false} line={chainBroken} now={NOW} />);
    assert.match(controls, />Verify and restart</);
    assert.match(controls, />Stop the line</);
    assert.doesNotMatch(renderToString(<LineControls view={view} allowed={OPERATOR} paused={false} line={healthy} now={NOW} />), /Verify and restart/);
  });
});

describe("line.json types a failed pass (KT-207)", () => {
  it("records the error's failure_mode beside its redacted text", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-typed-"));
    try {
      const stop = new AbortController();
      let seen: Record<string, unknown> = {};
      await runContinuously({
        consumerRoot: root, intervalMs: 1000, signal: stop.signal,
        pass: async (): Promise<RunOnceSummary> => { stop.abort(); throw new AuditChainBrokenError(["run R-1 (deletion)"]); },
        sleep: async () => { seen = JSON.parse(readFileSync(linePath(root), "utf8")) as Record<string, unknown>; },
      });
      const last = seen["last_pass"] as { failure_mode?: string; error?: string };
      assert.equal(last.failure_mode, "audit.chain_broken");
      assert.match(last.error ?? "", /^audit chain broken: run R-1 \(deletion\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("restarting the line from the floor (KT-207)", () => {
  it("restarts for an operator and records it on the runs with open work, refuses a broken trail, denies other roles", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-restart-"));
    mkdirSync(join(root, ".terafactory", "runtime", "runs"), { recursive: true });
    const runDir = join(root, ".terafactory", "runtime", "runs", "RUN-1");
    RunRegistry.create(runDir, "tracker:kanban:DEMO-1", SCHED, undefined, { runId: "RUN-1" }).transitionUnit("DEMO-1", "planned", SCHED);
    let answer: Awaited<ReturnType<NonNullable<FloorControls["restartLine"]>>> = { ok: false, failure_mode: "audit.chain_broken", detail: "audit chain broken: run RUN-9 (mutation)" };
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
      startLine: () => ({ ok: true, pid: process.pid }),
      restartLine: async () => {
        if (answer.ok) writeFileSync(linePath(root), JSON.stringify({ schema_version: 1, pid: process.pid, host: hostname(), started_at: "2026-09-29T18:00:00Z", interval_ms: 30000, state: "waiting", next_pass_at: null, last_pass: null }));
        return answer;
      },
    };
    const users = [{ id: "op", roles: ["admin" as const, "engineering_lead" as const] }, { id: "mgr", roles: ["executive" as const] }];
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: users } }, { controls });
    const post = (body: unknown) => floor.call("/api/actions/line", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      await floor.signIn("mgr");
      assert.equal((await post({ action: "restart" })).status, 403);
      await floor.signIn("op");
      const refused = await post({ action: "restart" });
      assert.equal(refused.status, 409);
      assert.deepEqual([JSON.parse(refused.body).failure_mode, JSON.parse(refused.body).detail], ["audit.chain_broken", "audit chain broken: run RUN-9 (mutation)"]);
      assert.equal((await post({ action: "reboot" })).status, 400);
      answer = { ok: true, pid: process.pid };
      const restarted = await post({ action: "restart" });
      assert.equal(restarted.status, 202);
      assert.deepEqual([JSON.parse(restarted.body).outcome, JSON.parse(restarted.body).units], ["line_restarted", ["DEMO-1"]]);
      const acts = readEventLog(eventsPath(runDir)).filter((e) => e.type === "operator_action").map((e) => [e.actor.id, (e.payload as { outcome: string }).outcome]);
      assert.deepEqual(acts, [["op", "restarted after the audit trail verified"]]);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never restarts over a broken audit trail, naming the run", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-restart-real-"));
    try {
      const runDir = join(root, ".terafactory", "runtime", "runs", "RUN-1");
      RunRegistry.create(runDir, "tracker:kanban:DEMO-1", SCHED, undefined, { runId: "RUN-1" }).transitionUnit("DEMO-1", "planned", SCHED);
      const lines = readFileSync(eventsPath(runDir), "utf8").split("\n").filter(Boolean);
      writeFileSync(eventsPath(runDir), `${lines.slice(1).join("\n")}\n`);
      const r = await restartLine(root);
      assert.equal(r.ok, false);
      if (!r.ok) assert.deepEqual([r.failure_mode, /run RUN-1/.test(r.detail)], ["audit.chain_broken", true]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
