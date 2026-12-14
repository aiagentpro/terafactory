// One ordered story of how a unit came to its verdict (
// FR-FLOOR-02, ADR-051, design.md §13.7): each attempt with its agent's
// steps, the gates run on its commit, the feedback the next attempt got and
// its own diff, then the inspector's session and the certifier's decision.
// Built only from the event log and the records the loop stored, so it reads
// the same after the run and after a floor restart.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { SessionProvenanceRecord as Provenance } from "../types/generated/provenance.ts";
import type { UnitDetail } from "../types/generated/unit-detail.ts";
import type { GitRunner } from "./git.ts";
import { readDiff } from "./git.ts";
import { withoutCode } from "./unit-detail.ts";
import { combinedSource, usdSourceOf } from "../routing/rate-card.ts";
import { EvidenceStore } from "../evidence/store.ts";
import type { TimedPhase } from "../loop/phase-timing.ts";

type Section = UnitDetail["sections"]["timeline"];
type AttemptEntry = NonNullable<Section["attempts"]>[number];
type Step = AttemptEntry["steps"][number];

// Steps kept per attempt: a long session still shows its end, the transcript tab keeps the rest.
const STEPS_MAX = 400;
// A step's text on the timeline; the transcript has it whole.
const STEP_MAX_CHARS = 2_000;
// Patch bytes per attempt; the file list and counts are always whole.
const ATTEMPT_PATCH_MAX_BYTES = 50_000;

const KIND_OF_PREFIX: readonly [string, Step["kind"] | "permission"][] = [
  ["[agent] ", "message"], ["[command] ", "command"], ["[file-change] ", "file_change"], ["[tool-call] ", "tool_call"],
  ["[reasoning] ", "reasoning"], ["[plan] ", "plan"], ["[turn/error] ", "error"], ["[permission] ", "permission"],
];

/** A transcript's lines as timeline steps; a line with no known prefix continues the step before it (a multi-line message). */
export function stepsOf(lines: readonly string[]): Step[] {
  const steps: Step[] = [];
  for (const line of lines) {
    const hit = KIND_OF_PREFIX.find(([prefix]) => line.startsWith(prefix));
    if (hit) {
      const text = line.slice(hit[0].length);
      // A permission line says what terafactory decided: selected is allowed, decline or cancelled is refused.
      const kind: Step["kind"] = hit[1] !== "permission" ? hit[1] : / -> (decline|cancelled)\b/.test(text) ? "refused" : "allowed";
      steps.push({ kind, text });
    } else if (line.startsWith("[")) {
      continue; // the session's own bookkeeping ([session/new], [turn/completed]…)
    } else if (steps.length > 0 && steps.at(-1)!.kind === "message") {
      steps[steps.length - 1] = { ...steps.at(-1)!, text: `${steps.at(-1)!.text}\n${line}` };
    }
  }
  return steps.slice(-STEPS_MAX).map((s) => (s.text.length > STEP_MAX_CHARS ? { ...s, text: `${s.text.slice(0, STEP_MAX_CHARS - 1)}…` } : s));
}

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l !== "") : [];
}

function provenanceOf(dir: string, attemptNo: number): Provenance | undefined {
  const path = join(dir, `provenance-attempt-${attemptNo}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Provenance) : undefined;
}

export interface TimelineOptions {
  readonly consumerRoot: string;
  readonly runDir: string;
  readonly unitId: string;
  readonly events: readonly EventEnvelope[];
  /** When the unit was taken in (its run's intake.received, else its first event): the start of its wait to start. */
  readonly takenInAt?: string;
  /** Whether each attempt's diff may be shown (diff_and_files). */
  readonly diffs: boolean;
  /** Whether evidence ids may be shown (gate_evidence read). */
  readonly evidenceIds: boolean;
  readonly git?: GitRunner;
}

/** The unit's timeline, or not_recorded when it never started an attempt or an inspection. */
export function timeline(o: TimelineOptions): Section {
  const attempts = new Map<number, AttemptEntry>();
  const entry = (n: number): AttemptEntry => {
    let a = attempts.get(n);
    if (!a) {
      a = { attempt_no: n, station: "builder", steps: [], gates: [] };
      attempts.set(n, a);
    }
    return a;
  };
  let inspector: Section["inspector"];
  let inspectorMs: number | undefined;
  let endedAt: string | undefined;
  let certifier: Section["certifier"];
  const milestones: NonNullable<Section["milestones"]> = [];
  let finishedSoFar = 0;

  for (const e of o.events) {
    const p = e.payload as Record<string, unknown>;
    switch (e.type) {
      case "attempt.started": {
        const a = entry(p.attempt_no as number);
        a.station = typeof p.station === "string" ? p.station : a.station;
        a.started_at = e.ts;
        if (e.actor.kind === "harness") a.agent = e.actor.id;
        break;
      }
      case "attempt.finished": {
        // The envelope's number, or the count so far for a log written before it carried one.
        const a = entry(e.attempt_no ?? finishedSoFar + 1);
        finishedSoFar = Math.max(finishedSoFar, a.attempt_no);
        a.ended_at = e.ts;
        a.terminal_state = p.terminal_state as string;
        if (typeof p.duration_ms === "number") a.duration_ms = p.duration_ms;
        if (p.cost) a.cost = { ...(p.cost as NonNullable<AttemptEntry["cost"]>) };
        if (e.actor.kind === "harness") a.agent ??= e.actor.id;
        break;
      }
      case "gate.finished":
        if (typeof e.attempt_no === "number") entry(e.attempt_no).gates.push({ gate_id: p.gate_id as string, outcome: p.outcome as AttemptEntry["gates"][number]["outcome"], ...(o.evidenceIds ? { evidence_id: p.evidence_id as string } : {}) });
        else milestones.push({ at: e.ts, kind: "gate_rerun", text: `${String(p.gate_id)}: ${String(p.outcome)}` });
        break;
      case "attempt.feedback":
        if (typeof e.attempt_no === "number") entry(e.attempt_no).feedback = { reason: p.reason as string, failed: [...((p.failed as string[] | undefined) ?? [])], text: p.text as string };
        break;
      case "agent.limited":
        milestones.push({ at: e.ts, kind: "agent_limited", text: `${String(p.agent)} at the ${String(p.station)} hit its account's limit until ${String(p.until)}; ${typeof p.handed_to === "string" ? `${p.handed_to} took the work` : "no other agent was ready"}` });
        break;
      case "inspection.finished":
        if (typeof p.duration_ms === "number") inspectorMs = p.duration_ms;
        inspector = { station: p.station as string, ...(typeof p.agent === "string" ? { agent: p.agent } : {}), result: p.result as "written" | "failed", tests: [...(p.tests as string[])], at: e.ts, steps: [] };
        break;
      case "certify.decided":
        endedAt = e.ts;
        certifier = {
          at: e.ts, verdict: p.verdict as NonNullable<Section["certifier"]>["verdict"], signed: p.signed === true,
          ...(typeof p.assurance === "string" ? { assurance: p.assurance } : {}),
          reasons: ((p.reasons as { kind: string; gate_id?: string; ac_id?: string }[] | undefined) ?? []).map((r) => ({ ...r })),
        };
        break;
      case "unit.packages_installed":
        milestones.push({ at: e.ts, kind: "packages_installed", text: (p.packages as string[]).join(", ") });
        break;
      case "unit.pr_opened":
        milestones.push({ at: e.ts, kind: "pr_opened", text: `Pull request #${String(p.pr_number)}` });
        break;
      case "unit.halted":
        endedAt = e.ts;
        milestones.push({ at: e.ts, kind: "halted", text: String(p.halt_code) });
        break;
      case "merge.merged":
        endedAt = e.ts;
        milestones.push({ at: e.ts, kind: "merged", text: String(p.commit).slice(0, 12) });
        break;
      case "unit.merged":
        endedAt = e.ts;
        milestones.push({ at: e.ts, kind: "merged", text: `outside the factory${typeof p.merged_by === "string" ? ` by ${p.merged_by}` : ""}, ${p.certified === true ? "certified" : "not certified"}` });
        break;
      default:
        break;
    }
  }

  const dir = join(o.runDir, "attempts", o.unitId);
  for (const a of attempts.values()) {
    const at = join(dir, String(a.attempt_no));
    a.steps = stepsOf(lines(join(at, "transcript")));
    const commit = provenanceOf(at, a.attempt_no)?.execution?.commits?.[0]?.sha;
    if (commit) a.commit = commit;
    if (commit && o.diffs) {
      const d = readDiff(o.consumerRoot, { commit }, o.git);
      if (d) {
        const patchTruncated = d.truncated || Buffer.byteLength(d.patch) > ATTEMPT_PATCH_MAX_BYTES;
        a.diff = {
          files: d.files.map((f) => ({ ...f })),
          added: d.files.reduce((n, f) => n + (f.added ?? 0), 0),
          removed: d.files.reduce((n, f) => n + (f.removed ?? 0), 0),
          patch: d.patch.slice(0, ATTEMPT_PATCH_MAX_BYTES),
          ...(patchTruncated ? { truncated: true } : {}),
        };
      }
    }
  }
  // The inspector's own steps, its code withheld: its tests stay hidden.
  if (inspector) inspector.steps = stepsOf(withoutCode(lines(join(o.runDir, "inspection", o.unitId, "transcript"))));

  const ordered = [...attempts.values()].sort((x, y) => x.attempt_no - y.attempt_no);
  if (ordered.length === 0 && !inspector && !certifier) return { status: "not_recorded" };
  const sum = (f: (a: AttemptEntry) => number | undefined): number => ordered.reduce((n, a) => n + (f(a) ?? 0), 0);
  const usdSource = combinedSource(ordered.map((a) => usdSourceOf(a.cost)));
  const stages = stagesOf(o, ordered, inspector?.at, inspectorMs, endedAt);
  return {
    status: "available",
    ...(stages ? { stages } : {}),
    attempts: ordered,
    ...(inspector ? { inspector } : {}),
    ...(certifier ? { certifier } : {}),
    milestones,
    totals: {
      attempts: ordered.length,
      duration_ms: sum((a) => a.duration_ms),
      tokens_in: sum((a) => a.cost?.tokens_in),
      tokens_out: sum((a) => a.cost?.tokens_out),
      usd: Math.round(sum((a) => a.cost?.usd) * 1e6) / 1e6,
      // Dollars are a total only when every attempt reported them.
      usd_reported: ordered.length > 0 && ordered.every((a) => a.cost?.usd_reported === true),
      ...(usdSource ? { usd_source: usdSource } : {}),
    },
  };
}

const ms = (from: string, to: string): number => Math.max(0, Date.parse(to) - Date.parse(from));

type Stages = NonNullable<Section["stages"]>;
// Each timed phase's field on the stages.
const PHASE_FIELD = { workspace: "workspace_ms", criteria: "criteria_ms", publish: "publish_ms", certify: "certify_ms" } as const satisfies Record<TimedPhase, keyof NonNullable<Stages["phases"]>>;

/**
 * Where the unit's wall-clock went, from its events and evidence:
 * its agent's sessions, the inspector's, each check (summed over its runs),
 * the time the first attempt waited for the inspector, the holdout copy's
 * dependency setup, the wait from intake to the first attempt and the
 * phases unit.phase_timed records. The inspector runs beside the
 * first attempt, so the stages overlap and need not add up to the total.
 */
function stagesOf(o: TimelineOptions, attempts: readonly AttemptEntry[], inspectedAt: string | undefined, inspectorMs: number | undefined, endedAt: string | undefined): Stages | undefined {
  const start = attempts[0]?.started_at;
  if (!start) return undefined;
  const last = endedAt ?? attempts.at(-1)?.ended_at ?? start;
  const checks = new Map<string, { ms: number; runs: number }>();
  let setupMs = 0;
  let reused = 0;
  for (const r of new EvidenceStore({ repoRoot: o.consumerRoot }).listForUnit(o.unitId)) {
    if (r.run_id !== undefined && !o.runDir.endsWith(r.run_id)) continue;
    const c = checks.get(r.gate_id) ?? { ms: 0, runs: 0 };
    checks.set(r.gate_id, { ms: c.ms + ms(r.started_at, r.finished_at), runs: c.runs + 1 });
    const setup = (r.summary as { setup?: { ms: number; reused: boolean } } | undefined)?.setup;
    if (setup) {
      setupMs += setup.ms;
      reused += setup.reused ? 1 : 0;
    }
  }
  const firstEnded = attempts[0]?.ended_at;
  const phases: NonNullable<Stages["phases"]> = {};
  for (const e of o.events) {
    if (e.type !== "unit.phase_timed") continue;
    const p = e.payload as { phase: keyof typeof PHASE_FIELD; duration_ms: number };
    const field = PHASE_FIELD[p.phase];
    phases[field] = (phases[field] ?? 0) + p.duration_ms;
  }
  return {
    total_ms: ms(start, last),
    agent_ms: attempts.reduce((n, a) => n + (a.duration_ms ?? 0), 0),
    ...(inspectorMs !== undefined ? { inspector_ms: inspectorMs } : {}),
    waiting_for_inspector_ms: inspectedAt && firstEnded ? ms(firstEnded, inspectedAt) : 0,
    checks: [...checks].sort(([a], [b]) => a.localeCompare(b)).map(([gate_id, c]) => ({ gate_id, ms: c.ms, runs: c.runs })),
    ...(setupMs > 0 || reused > 0 ? { setup: { ms: setupMs, reused } } : {}),
    ...(o.takenInAt ? { waiting_ms: ms(o.takenInAt, start) } : {}),
    ...(Object.keys(phases).length > 0 ? { phases } : {}),
  };
}
