// The supported-load fixture (NFR-PERF-01, NFR-PERF-02): 1,000 retained
// runs, 100 of them with an active unit, each worked by a builder and an
// inspector station, written through the real run
// registry so every event is validated and chained exactly as the loop
// writes it. Deterministic apart from event ids and timestamps.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";

export const SUPPORTED_RUNS = 1000;
export const SUPPORTED_ACTIVE = 100;

const W = { kind: "system" as const, component: "scheduler" };
const C = { kind: "system" as const, component: "certifier" };
const R = { kind: "system" as const, component: "release_service" };
const I = { kind: "system" as const, component: "inspection" };

/** Writes the fixture under `<root>/.terafactory/runtime/runs/`. Active units are the last SUPPORTED_ACTIVE, alternating building and verifying. */
export function seedSupportedLoad(root: string, runs = SUPPORTED_RUNS, active = SUPPORTED_ACTIVE): void {
  const dir = join(root, ".terafactory", "runtime", "runs");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < runs; i++) {
    const unit = `LOAD-${i + 1}`;
    const runId = `RUN-${unit}`;
    const r = RunRegistry.create(join(dir, runId), `tracker:jira:${unit}`, W, `sha256:${"a".repeat(64)}`, { runId });
    r.transitionUnit(unit, "planned", W);
    r.transitionUnit(unit, "building", W);
    r.recordAttempt(unit, { exitCode: 0, terminalState: "turn_complete", cost: { tokensIn: 1000, tokensOut: 300, usd: 1.25 }, durationMs: 90_000 }, { kind: "harness", component: i % 3 === 0 ? "codex" : "claude-code" });
    // Two stations per unit: an inspector of the other vendor wrote holdout tests alongside the builder.
    r.recordUnitEvent(unit, "inspection.finished", { station: "inspector", agent: i % 3 === 0 ? "claude-code" : "codex", result: "written", tests: ["AC-1"], drafted_criteria: false, out_of_scope: [] }, I);
    const isActive = i >= runs - active;
    if (isActive && i % 2 === 0) continue;
    r.transitionUnit(unit, "verifying", W);
    r.recordUnitEvent(unit, "gate.finished", { gate_id: "unit", outcome: "PASS", evidence_id: `ev-${unit}` }, { kind: "adapter", component: "ci" });
    r.recordUnitEvent(unit, "gate.finished", { gate_id: "holdout.acceptance", outcome: "PASS", evidence_id: `ev-holdout-${unit}` }, { kind: "system", component: "verifier" });
    if (isActive) continue;
    r.recordUnitEvent(unit, "certify.decided", { verdict: "CERTIFIED", certificate_id: `cert-${unit}`, self_certified: false }, C);
    r.transitionUnit(unit, "certified", C);
    r.transitionUnit(unit, "releasing", R);
    r.transitionUnit(unit, "released", R);
    r.endRun("released", R);
  }
}
