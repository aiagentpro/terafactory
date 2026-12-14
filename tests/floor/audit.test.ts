// W7-AUTH-003 access audit. docs/design.md §13.4; FR-PERSONA-03.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get } from "node:http";

import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { verifyEventChain } from "../../cli/src/audit/event-chain.ts";
import { forgetRecordedReads, recordOperatorAction, recordSensitiveRead, SENSITIVE_READ_WINDOW_MS } from "../../cli/src/floor/audit.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const SCHED = { kind: "system" as const, component: "scheduler" };
const GATE = { kind: "adapter" as const, component: "ci" };

function sensitiveReads(runDir: string): { actor: string; view: string; field_class: string; roles: string[] }[] {
  return readEventLog(eventsPath(runDir))
    .filter((e) => e.type === "operator.sensitive_read")
    .map((e) => ({ actor: e.actor.id, ...(e.payload as { view: string; field_class: string; roles: string[] }) }));
}

/** Fails instead of hanging when the stream stops short: a stuck stream is a bug to report, not to wait on. */
const STREAM_TEST_TIMEOUT_MS = 5000;

function streamUntil(port: number, path: string, cookie: string, count: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let seen = 0;
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`stream sent ${seen} of ${count} events within ${STREAM_TEST_TIMEOUT_MS} ms`));
    }, STREAM_TEST_TIMEOUT_MS);
    const req = get({ host: "127.0.0.1", port, path, headers: { cookie } }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        seen += (chunk.match(/^id: /gm) ?? []).length;
        if (seen >= count) {
          clearTimeout(timer);
          req.destroy();
          resolve();
        }
      });
    });
    req.on("error", (e) => (seen >= count ? undefined : reject(e)));
  });
}

describe("access audit (FR-PERSONA-03)", () => {
  let root: string;
  let floor: TestFloor;
  const runDir = (id: string): string => join(root, ".terafactory", "runtime", "runs", id);

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-audit-"));
    mkdirSync(join(root, ".terafactory", "runtime", "runs"), { recursive: true });
    const withGates = RunRegistry.create(runDir("RUN-G"), "none:g", SCHED, undefined, { runId: "RUN-G" });
    withGates.recordUnitEvent("U1", "gate.finished", { gate_id: "unit", outcome: "PASS", evidence_id: "EV1" }, GATE);
    withGates.recordUnitEvent("U1", "gate.finished", { gate_id: "e2e", outcome: "FAIL", evidence_id: "EV2" }, GATE);
    RunRegistry.create(runDir("RUN-L"), "none:l", SCHED, undefined, { runId: "RUN-L" }).transitionUnit("U2", "planned", SCHED);
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "opmgr", roles: ["admin", "engineering_lead", "executive"] }] } }, { pollMs: 20 });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("records a sensitive read before a response carries evidence, with actor, roles and view, and the same read again within the window once (KT-234)", async () => {
    forgetRecordedReads();
    await floor.signIn("op");
    const before = sensitiveReads(runDir("RUN-G")).length;
    await floor.call("/api/runs/RUN-G/events");
    await floor.call("/api/runs/RUN-G/events");
    const reads = sensitiveReads(runDir("RUN-G")).slice(before);
    assert.deepEqual(reads, [
      { actor: "op", view: "/api/runs/RUN-G/events", field_class: "evidence_full", roles: ["admin", "engineering_lead"], target: "run:RUN-G" },
    ] as unknown as typeof reads);
  });

  it("records each reader, roles, target, field class and view apart, and the same read again after the window (KT-234)", () => {
    forgetRecordedReads();
    const op = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
    const read = { runId: "RUN-G", unitId: "U1", view: "/api/units/U1", fieldClass: "transcript" as const, target: "unit:U1" };
    const count = () => sensitiveReads(runDir("RUN-G")).length;
    const before = count();
    const t0 = Date.parse("2026-09-30T21:00:00Z");
    recordSensitiveRead(root, op, read, t0);
    recordSensitiveRead(root, op, read, t0 + 3_000);
    recordSensitiveRead(root, op, read, t0 + SENSITIVE_READ_WINDOW_MS - 1);
    assert.equal(count(), before + 1, "re-reads within the window are the one read");
    recordSensitiveRead(root, { ...op, id: "qa" }, read, t0 + 1);
    recordSensitiveRead(root, { ...op, roles: ["admin", "engineering_lead", "auditor"] }, read, t0 + 1);
    recordSensitiveRead(root, op, { ...read, unitId: "U2", target: "unit:U2" }, t0 + 1);
    recordSensitiveRead(root, op, { ...read, fieldClass: "evidence_full" }, t0 + 1);
    recordSensitiveRead(root, op, { ...read, view: "/api/runs/RUN-G/events" }, t0 + 1);
    assert.equal(count(), before + 6, "another reader, roles, target, class or view is another read");
    recordSensitiveRead(root, op, read, t0 + SENSITIVE_READ_WINDOW_MS);
    assert.equal(count(), before + 7, "after the window, the read is recorded again");
    assert.equal(verifyEventChain(eventsPath(runDir("RUN-G"))).ok, true);
  });

  it("records nothing for lifecycle-only reads, and a read for someone whose other role grants what one role does not (ADR-113)", async () => {
    await floor.signIn("op");
    await floor.call("/api/runs/RUN-L/events");
    assert.equal(sensitiveReads(runDir("RUN-L")).length, 0);
    await floor.signIn("opmgr");
    const before = sensitiveReads(runDir("RUN-G")).length;
    await floor.call("/api/runs/RUN-G/events");
    assert.equal(sensitiveReads(runDir("RUN-G")).length, before + 1, "the lead's read is not narrowed by the manager's aggregate, and it is recorded");
  });

  it("records once per field class per stream connection, however many such events it sends", async () => {
    await floor.signIn("op");
    const before = sensitiveReads(runDir("RUN-G")).length;
    await streamUntil(floor.port, "/api/runs/RUN-G/stream", floor.cookie, 3);
    const reads = sensitiveReads(runDir("RUN-G")).slice(before);
    assert.equal(reads.length, 1);
    assert.equal(reads[0]!.view, "/api/runs/RUN-G/stream");
  });

  it("sends nothing when a read that needs a record cannot be recorded", async () => {
    forgetRecordedReads();
    await floor.signIn("op");
    chmodSync(runDir("RUN-G"), 0o500);
    try {
      const r = await floor.call("/api/runs/RUN-G/events");
      assert.equal(r.status, 500);
      assert.equal(JSON.parse(r.body).failure_mode, "floor.internal_error");
      assert.ok(!r.body.includes("EV1"), "no evidence left the server");
    } finally {
      chmodSync(runDir("RUN-G"), 0o700);
    }
  });

  it("records operator actions with the acting roles, and every audit keeps the chain intact", () => {
    recordOperatorAction(root, { id: "op", roles: ["admin", "engineering_lead"], provider: "local" }, { runId: "RUN-L", unitId: "U2", action: "stop_unit", target: "U2", outcome: "stopped" });
    const act = readEventLog(eventsPath(runDir("RUN-L"))).find((e) => e.type === "operator_action")!;
    assert.equal(act.actor.id, "op");
    assert.equal(act.unit_id, "U2");
    assert.deepEqual(act.payload, { action: "stop_unit", target: "U2", outcome: "stopped", roles: ["admin", "engineering_lead"] });
    assert.equal(verifyEventChain(eventsPath(runDir("RUN-G"))).ok, true);
    assert.equal(verifyEventChain(eventsPath(runDir("RUN-L"))).ok, true);
  });
});
