// W3-CORE-008 event log. docs/design.md §8.2, §14.5.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

import { appendEvent, readEventLog, CorruptEventLogError } from "../../cli/src/loop/event-log.ts";
import type { NewEvent } from "../../cli/src/loop/event-log.ts";

function makeEvent(overrides: Partial<NewEvent> = {}): NewEvent {
  return {
    schema_version: 1,
    event_id: `evt-${Math.random().toString(36).slice(2)}`,
    ts: new Date().toISOString(),
    trace_id: "trace-1",
    run_id: "run-1",
    actor: { kind: "system", id: "test" },
    type: "run.created",
    payload: { source_key: "none:t1" },
    ...overrides,
  };
}

describe("event-log", () => {
  it("appends and reads back events in order", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-eventlog-"));
    const path = join(cwd, "events.jsonl");
    appendEvent(path, makeEvent());
    appendEvent(path, makeEvent({ type: "unit.state_changed", unit_id: "u1", payload: { from: "queued", to: "planned" } }));
    const events = readEventLog(path);
    assert.equal(events.length, 2);
    assert.equal(events[0]!.type, "run.created");
    assert.equal(events[1]!.type, "unit.state_changed");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("chains prev_hash to the previous event's content_hash, first event's prev_hash is null", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-eventlog-"));
    const path = join(cwd, "events.jsonl");
    const e1 = appendEvent(path, makeEvent());
    const e2 = appendEvent(path, makeEvent({ type: "unit.state_changed", unit_id: "u1", payload: { from: "queued", to: "planned" } }));
    assert.equal(e1.prev_hash, null);
    assert.equal(e2.prev_hash, e1.content_hash);
    assert.ok(e1.content_hash?.startsWith("sha256:"));
    rmSync(cwd, { recursive: true, force: true });
  });

  it("returns an empty array for a log that doesn't exist yet", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-eventlog-"));
    assert.deepEqual(readEventLog(join(cwd, "nope.jsonl")), []);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("silently drops a truncated final line (simulated kill mid-append)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-eventlog-"));
    const path = join(cwd, "events.jsonl");
    appendEvent(path, makeEvent());
    appendFileSync(path, '{"schema_version":1,"event_id":"evt-broken","trace_i'); // no trailing newline — simulates a kill mid-write
    const events = readEventLog(path);
    assert.equal(events.length, 1, "the truncated event must not appear");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("throws CorruptEventLogError when a non-final line is unparseable (real corruption, not a kill)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-eventlog-"));
    const path = join(cwd, "events.jsonl");
    appendEvent(path, makeEvent());
    appendEvent(path, makeEvent({ type: "unit.state_changed", unit_id: "u1", payload: { from: "queued", to: "planned" } }));
    const raw = readFileSync(path, "utf8").split("\n");
    raw[0] = "this is not json at all";
    appendFileSync(join(cwd, "corrupt.jsonl"), raw.join("\n"));
    assert.throws(() => readEventLog(join(cwd, "corrupt.jsonl")), CorruptEventLogError);
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("appendEvent — concurrent writers from separate processes (FR-INTAKE-01)", () => {
  it("serializes appends so the hash chain never forks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-evlog-race-"));
    try {
      const path = join(dir, "events.jsonl");
      const child = resolve(import.meta.dirname, "event-log-append-child.mjs");
      const startAt = String(Date.now() + 1_500);
      const writers = 6;
      const perWriter = 40;
      await Promise.all(
        Array.from(
          { length: writers },
          (_, i) =>
            new Promise<void>((res, rej) => {
              const p = spawn(process.execPath, ["--import", "tsx", child, path, `w${i}`, String(perWriter), startAt], { cwd: resolve(import.meta.dirname, "../..") });
              let err = "";
              p.stderr.on("data", (b) => (err += b));
              p.on("close", (code) => (code === 0 ? res() : rej(new Error(`writer ${i} exited ${String(code)}: ${err}`))));
            }),
        ),
      );
      const events = readEventLog(path); // throws CorruptEventLogError on a forked chain
      assert.equal(events.length, writers * perWriter);
      for (let i = 1; i < events.length; i++) assert.equal(events[i]!.prev_hash, events[i - 1]!.content_hash, `event ${i} chains to its predecessor`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

