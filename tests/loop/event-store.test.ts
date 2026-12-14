// W5-EVT-001 event store: write-time validation and the factory
// index. docs/design.md §8.1-§8.2; FR-EVENT-01.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { appendEvent, readEventLog, validateEvent, payloadContract, InvalidEventError, headPath } from "../../cli/src/loop/event-log.ts";
import type { NewEvent } from "../../cli/src/loop/event-log.ts";
import { RunRegistry, factoryIndexPath } from "../../cli/src/loop/run-registry.ts";
import { verifyEventChain } from "../../cli/src/audit/event-chain.ts";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures", "contracts", "events");
const INTAKE = { kind: "system" as const, component: "intake" };

function event(overrides: Partial<NewEvent> = {}): NewEvent {
  return {
    schema_version: 1,
    event_id: "evt-1",
    ts: "2026-09-26T10:00:00Z",
    trace_id: "trace-1",
    run_id: "run-1",
    actor: { kind: "system", id: "test" },
    type: "run.created",
    payload: { source_key: "none:t1" },
    ...overrides,
  };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "tera-eventstore-"));
}

function rejects(fn: () => unknown, why: RegExp): void {
  assert.throws(fn, (e: unknown) => e instanceof InvalidEventError && e.failure_mode === "audit.invalid_event" && why.test(e.message));
}

describe("event store: write-time validation (FR-EVENT-01)", () => {
  it("rejects every malformed envelope in the frozen negative corpus and writes nothing", () => {
    const cases = JSON.parse(readFileSync(join(FIXTURES, "invalid-envelopes.json"), "utf8")) as { case: string; event: NewEvent }[];
    assert.ok(cases.length >= 4);
    for (const c of cases) {
      const dir = tmp();
      const path = join(dir, "events.jsonl");
      rejects(() => appendEvent(path, c.event), /envelope/);
      assert.equal(existsSync(path), false, `nothing may be appended for: ${c.case}`);
      assert.equal(existsSync(headPath(path)), false, `the head must not move for: ${c.case}`);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an event whose type has no payload schema, because an untyped record is not an event", () => {
    rejects(() => validateEvent(event({ type: "floor.clicked", payload: {} })), /no payload schema \(events\/floor-clicked\.schema\.yaml\)/);
  });

  it("rejects a known type whose payload breaks its contract", () => {
    rejects(() => validateEvent(event({ type: "unit.state_changed", unit_id: "u1", payload: { from: "queued", to: "done" } })), /unit\.state_changed payload/);
    rejects(() => validateEvent(event({ payload: {} })), /run\.created payload/);
  });

  it("leaves an existing log and its head untouched when a later append is rejected", () => {
    const dir = tmp();
    const path = join(dir, "events.jsonl");
    appendEvent(path, event());
    const before = readFileSync(path, "utf8");
    const headBefore = readFileSync(headPath(path), "utf8");
    rejects(() => appendEvent(path, event({ event_id: "evt-2", type: "unit.state_changed", payload: { from: "queued" } })), /payload/);
    assert.equal(readFileSync(path, "utf8"), before);
    assert.equal(readFileSync(headPath(path), "utf8"), headBefore);
    assert.equal(verifyEventChain(path).ok, true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("carries the trace, run, unit and type of the rejected event for the error record (CLAUDE.md E.1)", () => {
    try {
      validateEvent(event({ trace_id: "trace-9", run_id: "run-9", unit_id: "UNIT-9", type: "unit.state_changed", payload: {} }));
      assert.fail("expected rejection");
    } catch (e) {
      assert.ok(e instanceof InvalidEventError);
      assert.equal(e.trace_id, "trace-9");
      assert.equal(e.run_id, "run-9");
      assert.equal(e.unit_id, "UNIT-9");
      assert.equal(e.event_type, "unit.state_changed");
    }
  });

  it("accepts every event in the frozen replay fixtures, so the corpus and the store agree", () => {
    for (const name of ["replay-basic.jsonl", "replay-halt-and-rollback.jsonl"]) {
      const lines = readFileSync(join(FIXTURES, name), "utf8").split("\n").filter((l) => l.trim() !== "");
      assert.ok(lines.length > 0);
      for (const line of lines) validateEvent(JSON.parse(line));
    }
  });

  it("maps event types to their payload schema file name", () => {
    assert.equal(payloadContract("certify.decided"), "events/certify-decided.schema.yaml");
    assert.equal(payloadContract("intake.duplicate_ignored"), "events/intake-duplicate-ignored.schema.yaml");
    assert.equal(payloadContract("operator_action"), "events/operator-action.schema.yaml");
  });
});

describe("event store: factory index (design.md §8.2)", () => {
  it("indexes only run.created and run.terminal, in a chain of its own", () => {
    const root = tmp();
    const runDir = join(root, "runtime", "runs", "RUN-1");
    mkdirSync(runDir, { recursive: true });
    const registry = RunRegistry.create(runDir, "none:t1", INTAKE, undefined, { runId: "RUN-1" });
    registry.transitionUnit("UNIT-1", "planned", { kind: "system", component: "planner" });
    registry.endRun("released", { kind: "system", component: "release_service" });

    const index = factoryIndexPath(runDir);
    assert.equal(index, join(root, "runtime", "events.jsonl"));
    const indexed = readEventLog(index!);
    assert.deepEqual(indexed.map((e) => e.type), ["run.created", "run.terminal"]);
    assert.ok(indexed.every((e) => e.run_id === "RUN-1"));
    assert.equal(verifyEventChain(index!).ok, true);
    assert.equal(readEventLog(join(runDir, "events.jsonl")).length, 3);
    rmSync(root, { recursive: true, force: true });
  });

  it("writes no index for a registry outside a runs/ directory", () => {
    const dir = tmp();
    assert.equal(factoryIndexPath(join(dir, "adhoc")), null);
    RunRegistry.create(join(dir, "adhoc"), "none:t1", INTAKE);
    assert.equal(existsSync(join(dir, "events.jsonl")), false);
    rmSync(dir, { recursive: true, force: true });
  });
});
