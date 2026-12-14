// W6-FLOOR-008: identical input, identical output, on every
// surface. For a fixed event sequence and policy, the lifecycle state
// (each run's status; each unit's state, station, halt and blockers) is
// byte-identical from the read model, `terafactory status`, the floor API,
// a cursor replay of the per-run logs, the board the client draws and the
// audience export, and the fold itself is byte-stable and independent of
// the order runs are read in. design.md §8.4; NFR-DETERMINISM-01, FR-EVENT-02.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents, orderedRunIds } from "../../cli/src/readmodel/load.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runEventsPath } from "../../cli/src/audit/event-chain.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { readStatus } from "../../cli/src/cli/status.ts";
import { buildExport } from "../../cli/src/services/export.ts";
import { canonicalJson } from "../../cli/src/runtime/canonical-json.ts";
import { boardView } from "../../floor-client/src/board.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { seedSampleFloor } from "./sample-floor.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

/** The frozen projection clock (CLAUDE.md D.4); every surface is asked at this instant. */
const NOW = new Date("2026-09-26T12:00:00.000Z");
const WIP = { Building: 4, Testing: 1 };

/** The lifecycle state NFR-DETERMINISM-01 compares: what each run and unit is, not how it is drawn. */
function lifecycle(s: Pick<FactoryState, "runs" | "units">): string {
  return canonicalJson({
    runs: Object.fromEntries(Object.entries(s.runs).map(([id, r]) => [id, r.status])),
    units: Object.fromEntries(Object.entries(s.units).map(([id, u]) => [id, { state: u.state, station: u.station, halted_from: u.halted_from ?? null, halt: u.halt ? { code: u.halt.halt_code, recovery: u.halt.recovery_actions } : null, blocked_by: u.blocked_by ?? [] }])),
  });
}

describe("replay determinism across surfaces (NFR-DETERMINISM-01)", () => {
  let root: string;
  let floor: TestFloor;
  let reference: string;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-determinism-"));
    seedSampleFloor(root);
    RunRegistry.resume(join(root, ".terafactory", "runtime", "runs", "RUN-KT-207")).recordRunEvent("intake.relationship_changed", { requester: null, assignees: [], blocked_by: ["KT-199", "KT-203"] }, { kind: "system", component: "intake" });
    reference = lifecycle(projectFactoryState(loadFactoryEvents(root), { now: NOW, wipLimits: WIP }));
    floor = await startFloor(root, { provider: "local" }, { now: () => NOW, wipLimits: WIP });
    await floor.signIn("local-admin");
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("folds the same events to the same bytes, every time", () => {
    const events = loadFactoryEvents(root);
    const a = canonicalJson(projectFactoryState(events, { now: NOW, wipLimits: WIP }));
    const b = canonicalJson(projectFactoryState(loadFactoryEvents(root), { now: NOW, wipLimits: WIP }));
    assert.equal(a, b);
    assert.equal(JSON.stringify(projectFactoryState(events, { now: NOW, wipLimits: WIP })), JSON.stringify(projectFactoryState(events, { now: NOW, wipLimits: WIP })), "even plain JSON: maps are built in sorted order");
  });

  it("does not depend on the order runs are read in", () => {
    const byRun = orderedRunIds(root).map((id) => readEventLog(runEventsPath(root, id)));
    const reversed = [...byRun].reverse().flat();
    assert.equal(lifecycle(projectFactoryState(reversed, { now: NOW, wipLimits: WIP })), reference);
  });

  it("terafactory status reports the read model byte for byte", () => {
    assert.equal(canonicalJson(readStatus(root, NOW).floor), canonicalJson(projectFactoryState(loadFactoryEvents(root), { now: NOW, wipLimits: {} })));
    assert.equal(lifecycle(readStatus(root, NOW).floor), reference);
  });

  it("the floor API serves the same lifecycle", async () => {
    const view = JSON.parse((await floor.call("/api/floor")).body) as FactoryState;
    assert.equal(lifecycle(view), reference);
    const runs = JSON.parse((await floor.call("/api/runs")).body) as { run_id: string; run: FactoryState["runs"][string] }[];
    assert.deepEqual(Object.fromEntries(runs.map((r) => [r.run_id, r.run.status])), JSON.parse(reference).runs);
  });

  it("a cursor replay of every run's log folds to the same lifecycle", async () => {
    const events: EventEnvelope[] = [];
    for (const id of orderedRunIds(root)) events.push(...(JSON.parse((await floor.call(`/api/runs/${id}/events`)).body) as EventEnvelope[]));
    assert.equal(lifecycle(projectFactoryState(events, { now: NOW, wipLimits: WIP })), reference);
    // Resuming from a cursor in the middle gives the same result as reading from the start.
    const id = "RUN-KT-201";
    const all = JSON.parse((await floor.call(`/api/runs/${id}/events`)).body) as EventEnvelope[];
    const tail = JSON.parse((await floor.call(`/api/runs/${id}/events?after=${all[2]!.event_id}`)).body) as EventEnvelope[];
    // The first read was itself audited, so the log may have grown; the resumed tail starts exactly where the cursor was.
    assert.deepEqual(tail.slice(0, all.length - 3).map((e) => e.event_id), all.slice(3).map((e) => e.event_id));
    assert.ok(!tail.some((e) => all.slice(0, 3).some((x) => x.event_id === e.event_id)), "nothing before the cursor comes back");
  });

  it("the board the client draws places every unit where the read model does", async () => {
    const view = JSON.parse((await floor.call("/api/floor")).body) as FactoryState;
    const board = boardView(view);
    const placed = new Map<string, string>();
    for (const c of board.columns) for (const card of c.cards) placed.set(card.unitId, `${card.station}:running`);
    for (const [station, cards] of Object.entries(board.andon)) for (const card of cards ?? []) placed.set(card.unitId, `${station}:halted`);
    const expected = JSON.parse(reference).units as Record<string, { state: string; station: string }>;
    for (const [id, u] of Object.entries(expected)) {
      if (u.state === "released" || u.state === "superseded") assert.equal(placed.has(id), false, `${id} has left the board`);
      else assert.equal(placed.get(id), `${u.station}:${u.state === "halted" ? "halted" : "running"}`, id);
    }
  });

  it("the export reports the same state for every unit", () => {
    const events = loadFactoryEvents(root);
    const state = projectFactoryState(events, { now: NOW, wipLimits: WIP });
    const expected = JSON.parse(reference).units as Record<string, { state: string; station: string }>;
    for (const runId of Object.keys(state.runs)) {
      const out = buildExport({ consumerRoot: root, runId, audience: "engineering_lead", exporter: { id: "op", roles: ["admin", "engineering_lead"] }, exporterSubject: {}, state, events, now: NOW, exportId: `export-${runId}` });
      for (const u of out.report.units) assert.deepEqual({ state: u.state, station: u.station }, { state: expected[u.unit_id]!.state, station: expected[u.unit_id]!.station }, u.unit_id);
      const again = buildExport({ consumerRoot: root, runId, audience: "engineering_lead", exporter: { id: "op", roles: ["admin", "engineering_lead"] }, exporterSubject: {}, state, events, now: NOW, exportId: `export-${runId}` });
      assert.equal(again.sidecar.content_hash, out.sidecar.content_hash, "the same export twice has the same content hash");
    }
  });
});
