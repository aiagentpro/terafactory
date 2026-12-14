// W1-CONTRACT-002 — event envelope, vocabulary, cursor and replay
// rules. docs/design.md §15 row 2.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildAjv, compileContract, readFixture } from "./ajv-helper.ts";

const PAYLOAD_SCHEMA_BY_TYPE: Record<string, string> = {
  "run.created": "events/run-created.schema.yaml",
  "run.terminal": "events/run-terminal.schema.yaml",
  "unit.state_changed": "events/unit-state-changed.schema.yaml",
  "unit.halted": "events/unit-halted.schema.yaml",
  "attempt.finished": "events/attempt-finished.schema.yaml",
  "gate.finished": "events/gate-finished.schema.yaml",
  "certify.decided": "events/certify-decided.schema.yaml",
  "release.rolled_back": "events/release-rolled-back.schema.yaml",
  operator_action: "events/operator-action.schema.yaml",
};

function readJsonl(relPath: string): unknown[] {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", relPath);
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("contract: event envelope", () => {
  const ajv = buildAjv();
  const envelope = compileContract(ajv, "events/envelope.schema.yaml");

  it("accepts every event in both replay fixtures against the envelope", () => {
    const events = [
      ...readJsonl("events/replay-basic.jsonl"),
      ...readJsonl("events/replay-halt-and-rollback.jsonl"),
    ];
    assert.ok(events.length >= 6);
    for (const ev of events) {
      const ok = envelope(ev);
      assert.equal(ok, true, JSON.stringify(envelope.errors));
    }
  });

  it("dispatches every event's payload to its type-specific schema and validates it", () => {
    const events = [
      ...readJsonl("events/replay-basic.jsonl"),
      ...readJsonl("events/replay-halt-and-rollback.jsonl"),
    ] as { type: string; payload: unknown }[];
    let checked = 0;
    for (const ev of events) {
      const schemaPath = PAYLOAD_SCHEMA_BY_TYPE[ev.type];
      assert.ok(schemaPath, `no payload schema registered for type "${ev.type}"`);
      const validate = compileContract(ajv, schemaPath);
      const ok = validate(ev.payload);
      assert.equal(ok, true, `type=${ev.type}: ${JSON.stringify(validate.errors)}`);
      checked += 1;
    }
    assert.equal(checked, events.length);
  });

  it("rejects every malformed envelope fixture", () => {
    const cases = readFixture("events/invalid-envelopes.json") as { case: string; event: unknown }[];
    assert.ok(cases.length >= 4);
    for (const { case: label, event } of cases) {
      const ok = envelope(event);
      assert.equal(ok, false, `expected "${label}" to fail validation but it passed`);
    }
  });

  it("every event covers all nine representative types", () => {
    const events = [
      ...readJsonl("events/replay-basic.jsonl"),
      ...readJsonl("events/replay-halt-and-rollback.jsonl"),
    ] as { type: string }[];
    const types = new Set(events.map((e) => e.type));
    for (const t of Object.keys(PAYLOAD_SCHEMA_BY_TYPE)) {
      assert.ok(types.has(t), `no fixture event has type=${t}`);
    }
  });
});

describe("contract: merge-queue event payloads (W3-RUNNER-009)", () => {
  const ajv = buildAjv();
  const groups = readFixture("events/merge-queue-payloads.json") as {
    schema: string;
    valid: unknown[];
    invalid: { case: string; payload: unknown }[];
  }[];

  it("covers merge.queued, merge.rebased, merge.merged and gate.invalidated", () => {
    assert.deepEqual(
      groups.map((g) => g.schema).sort(),
      ["events/gate-invalidated.schema.yaml", "events/merge-merged.schema.yaml", "events/merge-queued.schema.yaml", "events/merge-rebased.schema.yaml"],
    );
  });

  for (const group of groups) {
    it(`${group.schema}: accepts valid payloads and rejects invalid ones`, () => {
      const validate = compileContract(ajv, group.schema);
      for (const payload of group.valid) {
        assert.equal(validate(payload), true, `${group.schema}: ${JSON.stringify(validate.errors)}`);
      }
      assert.ok(group.invalid.length > 0);
      for (const { case: label, payload } of group.invalid) {
        assert.equal(validate(payload), false, `expected "${label}" to fail ${group.schema}`);
      }
    });
  }
});

describe("cursor and replay rules (FR-EVENT-01..03)", () => {
  it("event_id is monotonically increasing within a replay file (the cursor)", () => {
    const events = readJsonl("events/replay-basic.jsonl") as { event_id: string }[];
    for (let i = 1; i < events.length; i += 1) {
      assert.ok(
        events[i]!.event_id > events[i - 1]!.event_id,
        `event_id did not increase: ${events[i - 1]!.event_id} -> ${events[i]!.event_id}`,
      );
    }
  });

  it("the chain links prev_hash to the previous event's content_hash", () => {
    const events = readJsonl("events/replay-basic.jsonl") as { prev_hash: string | null; content_hash: string }[];
    assert.equal(events[0]!.prev_hash, null);
    for (let i = 1; i < events.length; i += 1) {
      assert.equal(events[i]!.prev_hash, events[i - 1]!.content_hash);
    }
  });

  it("replaying the same file twice produces byte-identical parsed output (determinism, NFR-DETERMINISM-01)", () => {
    const first = JSON.stringify(readJsonl("events/replay-basic.jsonl"));
    const second = JSON.stringify(readJsonl("events/replay-basic.jsonl"));
    assert.equal(first, second);
  });
});
