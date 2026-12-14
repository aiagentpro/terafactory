// A realistic floor for board tests and previews: units in every board
// station, two stops in the andon lane, certified and held decisions, and
// several agents. Written through the real producers, so every event
// passes the store's write-time validation.

import { mkdirSync, writeFileSync } from "node:fs";
import { stringify as stringifyYaml } from "yaml";
import { join } from "node:path";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import type { UnitState } from "../../cli/src/types/generated/vocabulary.ts";
import { writeHaltLogEntry } from "../../cli/src/audit/halt-log-writer.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";

const W = {
  scheduler: { kind: "system" as const, component: "scheduler" },
  certifier: { kind: "system" as const, component: "certifier" },
  release: { kind: "system" as const, component: "release_service" },
  ci: { kind: "adapter" as const, component: "ci" },
};
const PATH: readonly UnitState[] = ["planned", "building", "verifying", "certified", "releasing", "released"];
export const SAMPLE_POLICY = `sha256:${"3f9a1c".padEnd(64, "0")}`;

interface Spec {
  readonly key: string;
  readonly source: string;
  readonly to: UnitState;
  readonly agent?: string;
  readonly attempts?: number;
  readonly usd?: number;
  readonly gates?: readonly [string, "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN"][];
  readonly verdict?: "CERTIFIED" | "NOT_CERTIFIED";
  readonly halt?: { readonly code: string; readonly loop: number; readonly recovery: readonly ("resume" | "repair_environment" | "correct_input" | "change_policy" | "supersede_revision")[] };
}

export const SAMPLE_UNITS: readonly Spec[] = [
  { key: "KT-207", source: "tracker:jira:KT-207", to: "planned" },
  { key: "KT-203", source: "tracker:jira:KT-203", to: "building", agent: "codex", attempts: 1, usd: 1.84 },
  { key: "GH-84", source: "tracker:github:84", to: "building", agent: "claude-code", attempts: 2, usd: 3.7, gates: [["lint", "PASS"]] },
  { key: "ENG-38", source: "tracker:linear:ENG-38", to: "building", agent: "kimi-code", attempts: 1, usd: 0.48 },
  { key: "KT-199", source: "tracker:jira:KT-199", to: "verifying", agent: "codex", attempts: 1, usd: 2.61, gates: [["lint", "PASS"], ["types", "PASS"], ["unit", "PASS"], ["e2e", "NOT_RUN"]] },
  { key: "KT-196", source: "tracker:jira:KT-196", to: "certified", agent: "codex", attempts: 1, usd: 2.95, gates: [["lint", "PASS"], ["types", "PASS"], ["unit", "PASS"], ["e2e", "PASS"]], verdict: "CERTIFIED" },
  { key: "GH-80", source: "tracker:github:80", to: "certified", agent: "opencode", attempts: 1, usd: 1.1, gates: [["lint", "PASS"], ["unit", "PASS"], ["security", "INCONCLUSIVE"]], verdict: "CERTIFIED" },
  { key: "KT-190", source: "tracker:jira:KT-190", to: "releasing", agent: "codex", attempts: 1, usd: 2.2, gates: [["lint", "PASS"], ["unit", "PASS"]], verdict: "CERTIFIED" },
  { key: "KT-188", source: "tracker:jira:KT-188", to: "released", agent: "codex", attempts: 1, usd: 1.9, gates: [["unit", "PASS"]], verdict: "CERTIFIED" },
  { key: "ENG-36", source: "tracker:linear:ENG-36", to: "building", agent: "claude-code", attempts: 2, usd: 6.24, halt: { code: "budget_exceeded", loop: 2, recovery: ["change_policy"] } },
  { key: "KT-201", source: "tracker:jira:KT-201", to: "verifying", agent: "codex", attempts: 3, usd: 5.4, gates: [["lint", "PASS"], ["unit", "FAIL"]], verdict: "NOT_CERTIFIED", halt: { code: "attempts_exhausted", loop: 3, recovery: ["correct_input", "change_policy"] } },
];

/** Writes the sample under `<root>/.terafactory/runtime/runs/`, one run per unit, as intake creates them. */
export function seedSampleFloor(root: string): void {
  const runs = join(root, ".terafactory", "runtime", "runs");
  mkdirSync(runs, { recursive: true });
  for (const u of SAMPLE_UNITS) {
    const runId = `RUN-${u.key}`;
    const runDir = join(runs, runId);
    const r = RunRegistry.create(runDir, u.source, W.scheduler, SAMPLE_POLICY, { runId });
    for (const to of PATH.slice(0, PATH.indexOf(u.to) + 1)) {
      if (to === "certified" && u.verdict) r.recordUnitEvent(u.key, "certify.decided", { verdict: u.verdict, certificate_id: u.verdict === "CERTIFIED" ? `cert-${u.key}` : null, self_certified: u.key === "GH-80", signed: u.verdict === "CERTIFIED" }, W.certifier);
      if (to === "verifying") {
        for (let i = 1; i <= (u.attempts ?? 0); i++) {
          r.recordAttempt(u.key, { exitCode: 0, terminalState: "turn_complete", cost: { tokensIn: 1000, tokensOut: 400, usd: (u.usd ?? 0) / (u.attempts ?? 1) }, durationMs: 60_000 }, { kind: "harness", component: u.agent! });
        }
      }
      const writer = to === "certified" ? W.certifier : to === "releasing" || to === "released" ? W.release : W.scheduler;
      r.transitionUnit(u.key, to, writer);
    }
    if (u.to === "building" || u.to === "planned") {
      for (let i = 1; i <= (u.attempts ?? 0); i++) {
        r.recordAttempt(u.key, { exitCode: 0, terminalState: "turn_complete", cost: { tokensIn: 1000, tokensOut: 400, usd: (u.usd ?? 0) / (u.attempts ?? 1) }, durationMs: 60_000 }, { kind: "harness", component: u.agent! });
      }
    }
    for (const [gate, outcome] of u.gates ?? []) r.recordUnitEvent(u.key, "gate.finished", { gate_id: gate, outcome, evidence_id: `ev-${u.key}-${gate}` }, W.ci);
    if (u.verdict === "NOT_CERTIFIED") r.recordUnitEvent(u.key, "certify.decided", { verdict: "NOT_CERTIFIED", certificate_id: null, self_certified: false }, W.certifier);
    if (u.halt) r.recordHalt(u.key, { code: u.halt.code, gate: u.halt.code === "attempts_exhausted" ? "unit" : null, loopCount: u.halt.loop, recovery: u.halt.recovery }, W.scheduler);
    if (u.to === "released") r.endRun("released", W.release);
  }
}

/**
 * Adds what the unit page reads for the stopped unit and the
 * certified attempt transcripts, the traceability report, a
 * halt-log entry and evidence records.
 */
export function seedUnitDetails(root: string): void {
  const runDir = join(root, ".terafactory", "runtime", "runs", "RUN-KT-201");
  for (const n of [1, 2, 3]) {
    const dir = join(runDir, "attempts", "KT-201", String(n));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript"), [`[attempt ${n}] read src/billing/prorate.ts`, "[command] npm test (allowed)", n === 3 ? "[result] prorate_rounding: expected 12.34, got 12.35" : "[result] 2 tests failed", "[secret] STRIPE_KEY=[REDACTED:secret]"].join("\n") + "\n");
    // What ran each attempt, and what the agent wrote to stderr on the last one.
    writeFileSync(join(dir, `provenance-attempt-${n}.json`), JSON.stringify({
      schema_version: 1, unit_id: "KT-201", attempt_no: n, station: "builder", agent: { id: "codex", version: "0.154.0", protocol: "codex-app-server" },
      model: { provider: "openai", name: "gpt-5.5", reasoning_effort: "high" }, runner: { kind: "local", environment_id: "env" }, inputs: { policy_digest: `sha256:${"a".repeat(64)}`, permission_tier: "medium" },
    }));
    if (n === 3) writeFileSync(join(dir, "agent-stderr"), "warning: rate limited, retrying\nerror: sandbox denied write to /tmp/cache\n");
  }
  mkdirSync(join(runDir, "traceability"), { recursive: true });
  writeFileSync(join(runDir, "traceability", "KT-201.yaml"), stringifyYaml({
    schema_version: 1, unit_id: "KT-201", outcome: "FAIL", reason: "all_must_covered", must_total: 2, must_covered: 2, coverage: 1,
    entries: [
      { ac_id: "AC-1", priority: "must", check: "unit::prorate_upgrade", status: "covered" },
      { ac_id: "AC-2", priority: "must", check: "unit::prorate_rounding", status: "covered" },
      { ac_id: "AC-3", priority: "should", check: "e2e::invoice_preview", status: "not_assessed" },
    ],
    uncovered_must: [],
  }));
  writeHaltLogEntry(root, { failureMode: "attempts_exhausted", traceId: "trace-kan-201", context: { run_id: "RUN-KT-201", unit_id: "KT-201", detail: "unit tests failed on every attempt" } });
  const store = new EvidenceStore({ repoRoot: root, newId: (() => { let n = 0; return () => `01J9EVID${String(++n).padStart(18, "0")}`; })() });
  for (const [unit, gate, outcome] of [["KT-196", "unit", "PASS"], ["KT-196", "e2e", "PASS"], ["KT-201", "unit", "FAIL"]] as const) {
    store.write({
      trace_id: `trace-${unit}`, run_id: `RUN-${unit}`, unit_id: unit, attempt_no: 1, gate_id: gate, required: true, outcome,
      subject: { commit: "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1", tree: "e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4", base: "0123456789abcdef0123456789abcdef01234567", repository: "example/demo" },
      producer: { command: "npm test", tool: { name: "node:test", version: "22.10.0" }, environment_id: "env-1", policy_digest: SAMPLE_POLICY },
      inputs: [{ path_or_uri: "package.json", digest: `sha256:${"a".repeat(64)}` }],
      started_at: "2026-09-25T10:00:00.000Z", finished_at: "2026-09-25T10:00:30.000Z", freshness_ttl_s: 86400,
    });
  }
}
