// W8-INTAKE-001, FR-INTAKE-01. The same source event delivered
// twice — sequentially, or concurrently from separate processes — creates
// no second unit/run: every delivery returns the one run for its
// source_key, and redeliveries are recorded as intake.duplicate_ignored.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import { contentSourceKey, eventSourceKey, intake, InvalidSourceKeyError, IntakeClaimError, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { eventsPath } from "../../cli/src/loop/run-registry.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { registerSecretValues } from "../../cli/src/harness/redaction.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const ajv = buildAjv();
const PAYLOAD_SCHEMAS: Record<string, ReturnType<typeof compileContract>> = {
  "intake.received": compileContract(ajv, "events/intake-received.schema.yaml"),
  "intake.duplicate_ignored": compileContract(ajv, "events/intake-duplicate-ignored.schema.yaml"),
};

async function withRoot(body: (root: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "tera-intake-"));
  try {
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runs(root: string): string[] {
  const dir = join(runtimeDir(root), "runs");
  return readdirSync(dir).filter((d) => !d.endsWith(".tmp"));
}

function eventTypes(runDir: string): string[] {
  const events = readEventLog(eventsPath(runDir));
  for (const e of events) {
    const validate = PAYLOAD_SCHEMAS[e.type];
    if (validate) assert.ok(validate(e.payload), JSON.stringify(validate.errors));
  }
  return events.map((e) => e.type);
}

describe("intake — idempotent on source_key (FR-INTAKE-01)", () => {
  it("the same source delivered twice creates one run; the redelivery returns it and is recorded as a duplicate", async () => {
    await withRoot((root) => {
      const key = trackerSourceKey("jira", "KT-12");
      const first = intake({ consumerRoot: root, sourceKey: key, deliveryId: "d1" });
      const second = intake({ consumerRoot: root, sourceKey: key, deliveryId: "d2" });

      assert.equal(first.created, true);
      assert.equal(second.created, false);
      assert.equal(second.runId, first.runId);
      assert.deepEqual(runs(root), [first.runId]);
      assert.equal(first.registry.run.source_key, key);
      assert.deepEqual(eventTypes(second.runDir), ["run.created", "intake.received", "intake.duplicate_ignored"]);
      const dup = readEventLog(eventsPath(second.runDir)).at(-1)!;
      assert.deepEqual(dup.payload, { source_key: key, delivery_id: "d2" });
    });
  });

  it("a poll reading again a ticket it already took records nothing, and an account that is also a .env value is not a change every pass (KT-200)", async () => {
    await withRoot((root) => {
      const key = trackerSourceKey("jira", "KT-13");
      registerSecretValues(["factory-bot@example.test"]);
      const who = { requester: "factory-bot@example.test", assignees: ["factory-bot@example.test"] };
      const first = intake({ consumerRoot: root, sourceKey: key, deliveryId: "floor:1", relationship: { requester: "local-admin", assignees: [] } });
      for (let pass = 0; pass < 5; pass++) intake({ consumerRoot: root, sourceKey: key, deliveryId: `run-once:${pass}`, relationship: who, repoll: true });
      assert.deepEqual(eventTypes(first.runDir), ["run.created", "intake.received", "intake.relationship_changed"], "one real change, then quiet: no duplicate and no churn per poll");
      intake({ consumerRoot: root, sourceKey: key, deliveryId: "floor:2" });
      assert.equal(eventTypes(first.runDir).at(-1), "intake.duplicate_ignored", "a real redelivery is still recorded");
    });
  });

  it("different sources get different runs", async () => {
    await withRoot((root) => {
      const a = intake({ consumerRoot: root, sourceKey: trackerSourceKey("jira", "KT-1") });
      const b = intake({ consumerRoot: root, sourceKey: trackerSourceKey("jira", "KT-2") });
      assert.notEqual(a.runId, b.runId);
      assert.equal(runs(root).length, 2);
    });
  });

  it("concurrent deliveries from separate processes race to exactly one run with an intact event chain", async () => {
    await withRoot(async (root) => {
      const key = eventSourceKey("webhook", "delivery-42");
      const child = resolve(import.meta.dirname, "intake-child.mjs");
      const startAt = String(Date.now() + 1_500);
      const results = await Promise.all(
        Array.from(
          { length: 8 },
          (_, i) =>
            new Promise<{ runId: string; created: boolean }>((res, rej) => {
              const p = spawn(process.execPath, ["--import", "tsx", child, root, key, `d${i}`, startAt], { cwd: resolve(import.meta.dirname, "../..") });
              let out = "";
              let err = "";
              p.stdout.on("data", (b) => (out += b));
              p.stderr.on("data", (b) => (err += b));
              p.on("close", (code) => (code === 0 ? res(JSON.parse(out.trim()) as { runId: string; created: boolean }) : rej(new Error(`child ${i} exited ${String(code)}: ${err}`))));
            }),
        ),
      );

      assert.equal(new Set(results.map((r) => r.runId)).size, 1, "every delivery got the same run");
      assert.equal(results.filter((r) => r.created).length, 1, "exactly one delivery created it");
      assert.equal(runs(root).length, 1);
      const types = eventTypes(join(runtimeDir(root), "runs", results[0]!.runId)); // readEventLog throws on a forked chain
      assert.equal(types.filter((t) => t === "run.created").length, 1);
      assert.equal(types.filter((t) => t === "intake.received").length, 1);
      assert.equal(types.filter((t) => t === "intake.duplicate_ignored").length, 7);
    });
  });

  it("a claim whose run was never created (crash between claim and create) is created under the claimed run id", async () => {
    await withRoot((root) => {
      const key = trackerSourceKey("linear", "ENG-7");
      const claimDir = join(runtimeDir(root), "intake");
      mkdirSync(claimDir, { recursive: true });
      const hashed = createHash("sha256").update(key).digest("hex");
      writeFileSync(join(claimDir, `${hashed}.json`), JSON.stringify({ source_key: key, run_id: "01CRASHEDRUNID" }));

      const result = intake({ consumerRoot: root, sourceKey: key });

      assert.equal(result.created, true);
      assert.equal(result.runId, "01CRASHEDRUNID");
      assert.equal(result.registry.run.run_id, "01CRASHEDRUNID");
      assert.equal(intake({ consumerRoot: root, sourceKey: key }).created, false);
    });
  });

  it("rejects a malformed source_key and a corrupt claim with typed errors", async () => {
    await withRoot((root) => {
      for (const bad of ["KT-12", "ticket:KT-12", "tracker:", "tracker: KT-1"]) {
        assert.throws(() => intake({ consumerRoot: root, sourceKey: bad }), (err: unknown) => err instanceof InvalidSourceKeyError && err.failureMode === "invalid_source_key", bad);
      }
      const key = trackerSourceKey("github", "7");
      mkdirSync(join(runtimeDir(root), "intake"), { recursive: true });
      writeFileSync(join(runtimeDir(root), "intake", `${createHash("sha256").update(key).digest("hex")}.json`), "{not json");
      assert.throws(() => intake({ consumerRoot: root, sourceKey: key }), IntakeClaimError);
    });
  });

  it("content-addressed keys: the same brief or spec text is the same source", () => {
    assert.equal(contentSourceKey("brief", "Add a health endpoint"), contentSourceKey("brief", "Add a health endpoint"));
    assert.notEqual(contentSourceKey("brief", "a"), contentSourceKey("brief", "b"));
    assert.match(contentSourceKey("spec", "x"), /^spec:sha256:[0-9a-f]{64}$/);
  });
});
