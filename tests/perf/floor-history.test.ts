// AC1, NFR-SAAS-05: the floor stays fast as history grows. At
// 50,000 events, most of them view-audit records as on a busy Team Server,
// a floor view's p95 is under one second, because the floor keeps parsed
// events between requests and reads only what was appended since.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedSupportedLoad } from "./supported-load.ts";
import { startFloor, type TestFloor } from "../floor/helpers.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";

/** NFR-SAAS-05: p95 floor view under 1 s at 50,000 events. */
const BUDGET_P95_MS = 1000;
const TARGET_EVENTS = 50_000;
const SAMPLES = 20;
const SEED_TIMEOUT_MS = 240_000;
const p95 = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;

describe("floor latency with a long history (KT-314, NFR-SAAS-05)", { timeout: SEED_TIMEOUT_MS * 2 }, () => {
  let root: string;
  let floor: TestFloor;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-history-"));
    seedSupportedLoad(root);
    // View-audit records make up most of a busy server's history (84% on the testbed): written straight to the run logs.
    const runs = join(root, ".terafactory", "runtime", "runs");
    const ids = readdirSync(runs).sort();
    const have = loadFactoryEvents(root).length;
    for (let i = 0; i < TARGET_EVENTS - have; i++) {
      const run = ids[i % ids.length]!;
      appendFileSync(join(runs, run, "events.jsonl"), `${JSON.stringify({ schema_version: 1, event_id: `view-${i}`, ts: "2026-10-06T09:00:00.000Z", trace_id: "t", run_id: run, unit_id: null, actor: { kind: "operator", id: "viewer" }, type: "operator.sensitive_read", payload: { view: "/api/floor", field_class: "transcript", roles: ["engineering_lead"], target: null } })}\n`);
    }
    floor = await startFloor(root);
    await floor.signIn("local-admin");
  }, { timeout: SEED_TIMEOUT_MS });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves a floor view within one second at p95", async (t) => {
    assert.ok(loadFactoryEvents(root).length >= TARGET_EVENTS);
    // The first view parses the history once; the budget is for every view after it.
    assert.equal((await floor.call("/api/floor")).status, 200);
    const times: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const started = performance.now();
      const r = await floor.call("/api/floor");
      times.push(performance.now() - started);
      assert.equal(r.status, 200);
    }
    t.diagnostic(`p95 floor view at ${TARGET_EVENTS} events: ${p95(times).toFixed(0)} ms`);
    assert.ok(p95(times) < BUDGET_P95_MS, `p95 ${p95(times).toFixed(0)} ms`);
  });
});
