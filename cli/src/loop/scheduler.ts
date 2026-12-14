// Dependency-frontier scheduler (W3-RUNNER-008, FR-PLAN-03, FR-EXEC-04).
// Design: docs/design.md §11.3. Pure logic over the unit graph and
// current unit states — no I/O; the caller persists the result against
// the frozen `scheduler-state.schema.yaml` contract
// (tests/fixtures/contracts/frontier/scheduler-state.json).
//
// Algorithm (§11.3):
//  1. Frontier = units in `planned` whose dependencies are all satisfied
//     and which have no unresolved file-touch conflict edge to a unit
//     currently `building`/`verifying`.
//  2. Order the frontier by topological rank, then risk, then age.
//  3. Admit while every applicable WIP counter is below its limit
//     (and the overall concurrency cap allows another attempt).
//  4. Observed writes are compared against predicted files to raise
//     conflict edges that block a later unit's merge.

import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { buildConflictMatrix } from "../branching/file-touch-matrix.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import type { UnitState } from "../types/generated/vocabulary.ts";
import type { SchedulerState } from "../types/generated/scheduler-state.ts";

export type Risk = "low" | "medium" | "high";

export interface SchedulableUnit {
  readonly unitId: string;
  readonly state: UnitState;
  readonly dependsOn: readonly string[];
  /** `epic-plan`'s predicted_files (FR-PLAN-03) — used for conflict detection before any attempt has run. */
  readonly predictedFiles: readonly string[];
  /** Files actually written so far (attempt.finished.files_written, most recent attempt) — supersedes predictedFiles for an in-flight unit once known (design.md §11.3 step 4). */
  readonly observedFiles?: readonly string[];
  readonly risk: Risk;
  /** Higher = has been waiting longer since becoming ready. Any monotonically increasing counter (a sequence number, ms since queued) works — only relative order matters. */
  readonly age: number;
  readonly harness: string;
}

export interface WipLimits {
  readonly perStation?: Readonly<Record<string, number>>;
  readonly perHarness?: Readonly<Record<string, number>>;
}

export interface ConflictEdge {
  readonly blockingUnitId: string;
  readonly blockedUnitId: string;
  readonly files: readonly string[];
}

export interface FrontierEntry {
  readonly unitId: string;
  readonly rank: number;
  readonly risk: Risk;
}

export interface SchedulerInput {
  readonly units: readonly SchedulableUnit[];
  readonly wipCounts: { readonly perStation: Readonly<Record<string, number>>; readonly perHarness: Readonly<Record<string, number>> };
  readonly wipLimits: WipLimits;
  /** factory.max_concurrent — an overall cap independent of per-station/harness limits. */
  readonly maxConcurrent?: number;
}

export interface SchedulerOutput {
  readonly frontier: readonly FrontierEntry[];
  readonly conflictEdges: readonly ConflictEdge[];
  /** The subset of `frontier` actually admitted this cycle, in admission order. */
  readonly admitted: readonly string[];
}

// A dependency is satisfied once its unit has left the build/verify
// pipeline's "still changing" states — i.e. it has reached verification
// or later. Certification (W2) isn't built yet, so "the policy-required
// typed result" design.md names isn't checkable yet; this is the most
// specific check available today and is narrowed, not widened, once
// certification lands (implementation-defined, docs/symphony-
// conformance.md).
const DEPENDENCY_SATISFIED_STATES: ReadonlySet<UnitState> = new Set(["verifying", "certified", "releasing", "released"]);

// Lower sorts first. Low risk first: an autonomous scheduler with no
// human triage loop prioritizes the safest available work, not the
// riskiest (implementation-defined choice, docs/symphony-conformance.md
// — design.md names "risk" as a tiebreak without specifying direction).
const RISK_RANK: Readonly<Record<Risk, number>> = { low: 0, medium: 1, high: 2 };

function dependenciesSatisfied(unit: SchedulableUnit, unitsById: ReadonlyMap<string, SchedulableUnit>): boolean {
  return unit.dependsOn.every((depId) => {
    const dep = unitsById.get(depId);
    return dep !== undefined && DEPENDENCY_SATISFIED_STATES.has(dep.state);
  });
}

const IN_FLIGHT_STATES: ReadonlySet<UnitState> = new Set(["building", "verifying"]);

function filesFor(unit: SchedulableUnit): readonly string[] {
  return unit.observedFiles && unit.observedFiles.length > 0 ? unit.observedFiles : unit.predictedFiles;
}

/** Conflict edges between an in-flight unit and a candidate whose files overlap (design.md §11.3 step 4). */
function computeConflictEdges(inFlight: readonly SchedulableUnit[], candidates: readonly SchedulableUnit[]): ConflictEdge[] {
  if (inFlight.length === 0 || candidates.length === 0) return [];
  const touches = [
    ...inFlight.map((u) => ({ storyKey: u.unitId, files: filesFor(u) })),
    ...candidates.map((u) => ({ storyKey: u.unitId, files: filesFor(u) })),
  ];
  const inFlightIds = new Set(inFlight.map((u) => u.unitId));
  const candidateIds = new Set(candidates.map((u) => u.unitId));
  const edges: ConflictEdge[] = [];
  for (const conflict of buildConflictMatrix(touches)) {
    const [blocking, blocked] = inFlightIds.has(conflict.a) ? [conflict.a, conflict.b] : inFlightIds.has(conflict.b) ? [conflict.b, conflict.a] : [null, null];
    if (blocking === null || !candidateIds.has(blocked!)) continue; // both in-flight, or both candidates — not this edge's concern
    edges.push({ blockingUnitId: blocking, blockedUnitId: blocked!, files: conflict.sharedFiles });
  }
  return edges;
}

// Rank is the dependency chain's depth (0 = no dependencies), not a
// total order — two units with no dependency relation to each other
// must tie on rank so risk/age actually get to break the tie. (A total
// linear order, e.g. from topoSort, would make every unit's rank
// distinct and risk/age dead code.) A cycle can't happen here in
// practice — FR-PLAN-03's graph-construction step is responsible for
// rejecting cycles before units ever reach the scheduler — but ranks a
// node mid-cycle at 0 rather than recursing forever, so a malformed
// input degrades to "no priority information" instead of a stack
// overflow.
function computeRanks(units: readonly SchedulableUnit[]): ReadonlyMap<string, number> {
  const unitsById = new Map(units.map((u) => [u.unitId, u]));
  const rank = new Map<string, number>();
  const visiting = new Set<string>();

  function rankOf(id: string): number {
    const cached = rank.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0; // cycle guard
    const unit = unitsById.get(id);
    if (!unit || unit.dependsOn.length === 0) {
      rank.set(id, 0);
      return 0;
    }
    visiting.add(id);
    let maxDepRank = -1;
    for (const dep of unit.dependsOn) {
      if (unitsById.has(dep)) maxDepRank = Math.max(maxDepRank, rankOf(dep));
    }
    visiting.delete(id);
    const r = maxDepRank + 1;
    rank.set(id, r);
    return r;
  }

  for (const u of units) rankOf(u.unitId);
  return rank;
}

/** Computes this cycle's frontier, conflict edges, and which frontier units to admit under the current WIP/concurrency limits. Pure — the caller owns persisting the result and actually dispatching. */
export function computeSchedule(input: SchedulerInput): SchedulerOutput {
  const unitsById = new Map(input.units.map((u) => [u.unitId, u]));
  const inFlight = input.units.filter((u) => IN_FLIGHT_STATES.has(u.state));
  const plannedCandidates = input.units.filter((u) => u.state === "planned" && dependenciesSatisfied(u, unitsById));

  const conflictEdges = computeConflictEdges(inFlight, plannedCandidates);
  const blockedUnitIds = new Set(conflictEdges.map((e) => e.blockedUnitId));
  const eligible = plannedCandidates.filter((u) => !blockedUnitIds.has(u.unitId));

  const rankOf = computeRanks(input.units);

  const sorted = [...eligible].sort((a, b) => {
    const rankDiff = (rankOf.get(a.unitId) ?? Number.MAX_SAFE_INTEGER) - (rankOf.get(b.unitId) ?? Number.MAX_SAFE_INTEGER);
    if (rankDiff !== 0) return rankDiff;
    const riskDiff = RISK_RANK[a.risk] - RISK_RANK[b.risk];
    if (riskDiff !== 0) return riskDiff;
    const ageDiff = b.age - a.age; // older (higher age) first — avoids starvation
    if (ageDiff !== 0) return ageDiff;
    return a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0; // final deterministic tiebreak
  });

  const frontier: FrontierEntry[] = sorted.map((u, idx) => ({ unitId: u.unitId, rank: idx, risk: u.risk }));

  const perStationCounts: Record<string, number> = { ...input.wipCounts.perStation };
  const perHarnessCounts: Record<string, number> = { ...input.wipCounts.perHarness };
  const admitted: string[] = [];
  const buildingLimit = input.wipLimits.perStation?.["building"];

  for (const unit of sorted) {
    if (input.maxConcurrent !== undefined && admitted.length >= input.maxConcurrent) break;
    const stationCount = perStationCounts["building"] ?? 0;
    if (buildingLimit !== undefined && stationCount >= buildingLimit) continue;
    const harnessLimit = input.wipLimits.perHarness?.[unit.harness];
    const harnessCount = perHarnessCounts[unit.harness] ?? 0;
    if (harnessLimit !== undefined && harnessCount >= harnessLimit) continue;

    admitted.push(unit.unitId);
    perStationCounts["building"] = stationCount + 1;
    perHarnessCounts[unit.harness] = harnessCount + 1;
  }

  return { frontier, conflictEdges, admitted };
}

/** Renders a scheduler cycle's result against the frozen `scheduler-state.schema.yaml` contract. */
export function toSchedulerState(
  runId: string,
  output: SchedulerOutput,
  wipCounts: { readonly perStation: Readonly<Record<string, number>>; readonly perHarness: Readonly<Record<string, number>> },
  now: Date = new Date(),
): SchedulerState {
  return {
    schema_version: 1,
    run_id: runId,
    wip_counts: { per_station: { ...wipCounts.perStation }, per_harness: { ...wipCounts.perHarness } },
    frontier: output.frontier.map((f) => ({ unit_id: f.unitId, rank: f.rank, risk: f.risk })),
    conflict_edges: output.conflictEdges.map((e) => ({
      blocking_unit_id: e.blockingUnitId,
      blocked_unit_id: e.blockedUnitId,
      files: e.files as [string, ...string[]],
    })),
    updated_at: now.toISOString(),
  };
}

function schedulerStatePath(runDir: string): string {
  return join(runDir, "scheduler-state.yaml");
}

/** Atomically writes the scheduler state document alongside run.yaml/units/ (same `runDir` RunRegistry uses). */
export function writeSchedulerState(runDir: string, state: SchedulerState): void {
  atomicWriteFileSync(schedulerStatePath(runDir), stringifyYaml(state));
}
