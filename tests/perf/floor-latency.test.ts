// W6-FLOOR-007: the floor's latency budgets at the supported
// load of 1,000 retained runs and 100 active units. NFR-PERF-01: p95
// event-to-visible within 2 s. NFR-PERF-02: p95 initial view within 2 s.
// Measured through the real server and stream, over real files.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, type IncomingMessage } from "node:http";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { activityRecorder } from "../../cli/src/harness/activity.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { seedSupportedLoad, SUPPORTED_ACTIVE, SUPPORTED_RUNS } from "./supported-load.ts";
import { startFloor, type TestFloor } from "../floor/helpers.ts";

/** NFR-PERF-01 and NFR-PERF-02: both budgets are 2 s at p95. */
const BUDGET_P95_MS = 2000;
/** Samples per measurement: enough for a p95 that is not a single outlier. */
const SAMPLES = 20;
/** Seeding 1,000 runs through the registry takes about ten seconds on a laptop. */
const SEED_TIMEOUT_MS = 180_000;

const p95 = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;

describe("floor latency at the supported load (NFR-PERF-01, NFR-PERF-02)", { timeout: SEED_TIMEOUT_MS * 2 }, () => {
  let root: string;
  let floor: TestFloor;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-perf-"));
    seedSupportedLoad(root);
    floor = await startFloor(root);
    await floor.signIn("local-admin");
  }, { timeout: SEED_TIMEOUT_MS });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the initial view within budget", async (t) => {
    const first = JSON.parse((await floor.call("/api/floor")).body) as FactoryState;
    assert.equal(Object.keys(first.runs).length, SUPPORTED_RUNS);
    assert.equal(Object.values(first.units).filter((u) => u.state === "building" || u.state === "verifying").length, SUPPORTED_ACTIVE);
    assert.ok(Object.values(first.units).every((u) => u.agent && u.inspector?.agent && u.inspector.agent !== u.agent), "every unit shows two stations (KT-166)");
    const times: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const t = performance.now();
      const [page, me, view] = await Promise.all([floor.call("/"), floor.call("/api/me"), floor.call("/api/floor")]);
      times.push(performance.now() - t);
      assert.ok([200, 503].includes(page.status), "the page is served (503 only when the client is not built)");
      assert.equal(me.status, 200);
      assert.equal(view.status, 200);
    }
    t.diagnostic(`p95 initial view ${p95(times).toFixed(0)} ms`);
    assert.ok(p95(times) <= BUDGET_P95_MS, `p95 initial view ${p95(times).toFixed(0)} ms`);
  });

  it("shows a new event on an open floor within budget", async (t) => {
    const pushes: { at: number; lastEventId: string | null }[] = [];
    let res: IncomingMessage | undefined;
    const req = request({ host: "127.0.0.1", port: floor.port, path: "/api/floor/stream", headers: { cookie: floor.cookie } }, (r) => {
      res = r;
      let buf = "";
      r.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        let end: number;
        while ((end = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, end);
          buf = buf.slice(end + 2);
          const data = frame.split("\n").find((l) => l.startsWith("data: "));
          if (frame.includes("event: floor") && data) pushes.push({ at: performance.now(), lastEventId: (JSON.parse(data.slice(6)) as FactoryState).projection.last_event_id });
        }
      });
    });
    req.end();
    try {
      while (pushes.length === 0) await new Promise((r) => setTimeout(r, 20));
      const times: number[] = [];
      const active = `LOAD-${SUPPORTED_RUNS - 1}`;
      const registry = RunRegistry.resume(join(root, ".terafactory", "runtime", "runs", `RUN-${active}`));
      for (let i = 0; i < SAMPLES; i++) {
        const start = performance.now();
        registry.recordUnitEvent(active, "gate.finished", { gate_id: `perf-${i}`, outcome: "PASS", evidence_id: `ev-perf-${i}` }, { kind: "adapter", component: "ci" });
        const id = registry.lastEventId;
        while (!pushes.some((p) => p.at >= start && p.lastEventId === id)) {
          if (performance.now() - start > BUDGET_P95_MS * 5) assert.fail(`event ${i} never reached the floor`);
          await new Promise((r) => setTimeout(r, 5));
        }
        times.push(pushes.find((p) => p.at >= start && p.lastEventId === id)!.at - start);
      }
      t.diagnostic(`p95 event-to-visible ${p95(times).toFixed(0)} ms`);
      assert.ok(p95(times) <= BUDGET_P95_MS, `p95 event-to-visible ${p95(times).toFixed(0)} ms`);
    } finally {
      res?.destroy();
      req.destroy();
    }
  });

  it("shows an agent's latest activity line on the card within budget, bursts coalesced (KT-127)", async (t) => {
    const first = JSON.parse((await floor.call("/api/floor")).body) as FactoryState;
    const building = Object.entries(first.units).find(([, u]) => u.state === "building")![0];
    const registry = RunRegistry.resume(join(root, ".terafactory", "runtime", "runs", `RUN-${building}`));
    const shown: { at: number; text: string | undefined }[] = [];
    let res: IncomingMessage | undefined;
    const req = request({ host: "127.0.0.1", port: floor.port, path: "/api/floor/stream", headers: { cookie: floor.cookie } }, (r) => {
      res = r;
      let buf = "";
      r.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        let end: number;
        while ((end = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, end);
          buf = buf.slice(end + 2);
          const data = frame.split("\n").find((l) => l.startsWith("data: "));
          if (frame.includes("event: floor") && data) shown.push({ at: performance.now(), text: (JSON.parse(data.slice(6)) as FactoryState).units[building]?.activity?.text });
        }
      });
    });
    req.end();
    try {
      while (shown.length === 0) await new Promise((r) => setTimeout(r, 20));
      const recorder = activityRecorder((a) => registry.recordUnitEvent(building, "harness.activity", a, { kind: "harness", component: "codex" }));
      const times: number[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        const start = performance.now();
        // A burst like an agent running several tools at once; only the newest must reach the card.
        for (let j = 0; j < 5; j++) recorder.push(`[command] step ${i}.${j}`);
        const want = `step ${i}.4`;
        while (!shown.some((p) => p.at >= start && p.text === want)) {
          if (performance.now() - start > BUDGET_P95_MS * 5) assert.fail(`activity ${i} never reached the floor`);
          await new Promise((r) => setTimeout(r, 5));
        }
        times.push(shown.find((p) => p.at >= start && p.text === want)!.at - start);
      }
      recorder.flush();
      t.diagnostic(`p95 activity-to-visible ${p95(times).toFixed(0)} ms`);
      assert.ok(p95(times) <= BUDGET_P95_MS, `p95 activity-to-visible ${p95(times).toFixed(0)} ms`);
    } finally {
      res?.destroy();
      req.destroy();
    }
  });
});
