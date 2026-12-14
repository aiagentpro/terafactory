// The read model (W5-EVT-002, design.md §8.4). One pure fold of an event
// sequence into FactoryState: status, board, API and export all call this
// and nothing else, so they cannot disagree (FR-EVENT-02). Output maps are
// built in sorted key order so equal inputs serialize to equal bytes.

import { routingReason } from "../routing/route.ts";
import type { RoutingDecision } from "../types/generated/routing-decision.ts";
import { webUrl } from "../runtime/web-url.ts";
import { namedRecovery } from "../loop/halt-codes.ts";
import { PLAN_UNIT_PREFIX } from "../loop/factory-queue.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { FactoryState, Question, RunSummary, UnitSummary } from "../types/generated/factory-state.ts";
import type { CertificateVerdict, GateOutcome, RecoveryAction, Station, UnitState, UsdSource } from "../types/generated/vocabulary.ts";

/** Window for "today" counts: the 24 hours before `now`, so the fold needs no timezone. */
const DAY_MS = 86_400_000;
/** Signed-history strip length on the floor (design.md §13.7); older records stay in History. */
export const RECENT_CERTIFICATES = 10;
/** Throughput history: seven 24-hour windows, oldest first, the week a manager compares against. */
const DAILY_WINDOWS = [6, 5, 4, 3, 2, 1, 0];
const WEEK_MS = 7 * DAY_MS;

// Backlog is the tracker's own waiting tickets; a ticket the factory has taken in is Planned from then on.
const STATION_OF: Readonly<Record<Exclude<UnitState, "halted" | "superseded">, Station>> = {
  queued: "Planned",
  planned: "Planned",
  building: "Building",
  // The PR's checks and certification (ADR-098): the factory testing the change, not a stage of its own.
  verifying: "Testing",
  certified: "Certified",
  releasing: "Releasing",
  released: "Released",
};
const STATIONS: readonly Station[] = ["Backlog", "Planned", "Building", "Testing", "Certified", "Releasing", "Released"];
const WORKING: ReadonlySet<UnitState> = new Set(["building", "verifying"]);

export interface ProjectOptions {
  /** The clock the projection is computed at; tests pass a fixed one (CLAUDE.md D.4). */
  readonly now: Date;
  /** `factory.wip_limits.per_station` from the trusted policy, keyed by station. */
  readonly wipLimits?: Readonly<Record<string, number>>;
}

interface UnitAcc {
  runId: string;
  state: UnitState;
  lastStation: Station;
  haltedFrom: UnitState | null;
  halt: UnitSummary["halt"] | null;
  attempts: { attempt_no: number; terminal_state: string; ended_at: string; duration_ms?: number; cost?: { tokens_in: number; tokens_out: number; usd: number; usd_reported?: boolean; usd_source?: UsdSource } }[];
  cost: { tokens_in: number; tokens_out: number; usd: number };
  gates: Map<string, { outcome: GateOutcome; evidence_id: string }>;
  certificateId: string | null;
  signed: boolean;
  heldReasons: string[] | null;
  /** A new project's first change, held for a person's merge at some point (ADR-110, ADR-112): never counted as held at the gate. */
  firstChange: boolean;
  /** Where the unit's work reached the default branch, and how. */
  merged: { by: string | null; certified: boolean; factory: boolean; pr_number?: number; at: string } | null;
  verdict: CertificateVerdict | null;
  certifiedAt: number | null;
  decidedAt: number | null;
  revision: { commit?: string; base?: string };
  prNumber: number | null;
  prUrl: string | null;
  agent: string | null;
  /** The attempt the agent is on right now, from attempt.started until attempt.finished. */
  currentAttempt: number | null;
  /** Back in building (resumed, or just planned) with no agent, check or pull request since: it waits to start. */
  awaitingStart: boolean;
  /** Resumed by the sign-off its hold waited for; cleared once it is decided again or an agent starts. */
  certifyingSigned: boolean;
  /** The agent that drafted the criteria approved for it, from intake.criteria_approved; null when a person wrote them or none were. */
  criteriaDraftedBy: string | null;
  /** Why routing chose the unit's agent, from routing.decided. */
  routing: { agent: string; class: string; reason: string } | null;
  /** The inspector station that worked the unit, from inspection.finished. */
  inspector: { station: string; agent?: string; result: "written" | "failed" } | null;
  /** The agent's latest activity line. */
  activity: { kind: "message" | "command" | "file_change" | "tool_call"; text: string; at: string } | null;
  operatorTouched: boolean;
  firstSeen: number;
  createdAt: string;
  haltedAt: string | null;
  queue: { rank: number; state: "queued" | "rebased" } | null;
  /** Why it has not started, while queued or planned. */
  waiting: NonNullable<UnitSummary["waiting"]> | null;
  releasedAt: number | null;
  /** Gate results by the attempt whose commit they ran on; a gate finishes after its attempt does. */
  attemptGates: Map<number, Map<string, { outcome: GateOutcome; evidence_id: string }>>;
  /** The agent's last stderr lines before its session failed; shown only while the unit is halted. */
  agentOutput: string[] | null;
  /** The builder's plan progress and the attempt it belongs to. */
  plan: { attempt: number | null; done: number; total: number } | null;
}

interface RunAcc {
  source: string;
  policyDigest: string | null;
  startedAt: string;
  endedAt: string | null;
  tokens: number;
  usd: number;
  durationMs: number;
  title: string | null;
  url: string | null;
  requester: string | null;
  assignees: string[];
  blockedBy: string[];
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

function sortedRecord<V>(entries: Iterable<[string, V]>): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [k, v] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) out[k] = v;
  return out;
}

/** Building, with the builder's turn over and its checks running: the factory is testing the change (ADR-098). */
function testingNow(u: Pick<UnitAcc, "state" | "currentAttempt" | "awaitingStart" | "attempts" | "certifyingSigned">): boolean {
  return u.state === "building" && (u.certifyingSigned || (u.currentAttempt === null && !u.awaitingStart && u.attempts.length > 0));
}

function stationOf(state: UnitState, lastStation: Station): Station {
  // A halted or superseded unit stays under the station where it stopped (PRD §8.2 andon lane).
  return state === "halted" || state === "superseded" ? lastStation : STATION_OF[state];
}

/** Held at the policy gate: decided and not certified, other than a first change nothing could certify because no check existed yet (ADR-110). */
function held(u: Pick<UnitAcc, "verdict" | "heldReasons" | "firstChange">): boolean {
  return u.verdict !== null && u.verdict !== "CERTIFIED" && !u.firstChange && !(u.heldReasons ?? []).includes("no_required_gates");
}

function newUnit(runId: string, firstSeen: number, createdAt: string): UnitAcc {
  return {
    createdAt, haltedAt: null,
    runId, state: "queued", lastStation: "Backlog", haltedFrom: null, halt: null, attempts: [],
    cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, gates: new Map(), certificateId: null, signed: false, heldReasons: null, firstChange: false, merged: null, verdict: null,
    certifiedAt: null, decidedAt: null, revision: {}, prNumber: null, prUrl: null, agent: null, routing: null, inspector: null, currentAttempt: null, awaitingStart: false, certifyingSigned: false, criteriaDraftedBy: null, activity: null, operatorTouched: false, firstSeen, queue: null, waiting: null, releasedAt: null, attemptGates: new Map(), agentOutput: null, plan: null,
  };
}

/** Folds `events` (oldest first within each run) into FactoryState. Pure: same events, options and clock give the same value. */
export function projectFactoryState(events: readonly EventEnvelope[], opts: ProjectOptions): FactoryState {
  const now = opts.now.getTime();
  const runs = new Map<string, RunAcc>();
  const units = new Map<string, UnitAcc>();
  const decisions: { e: EventEnvelope; pos: number }[] = [];
  let lastOperatorAt: number | null = null;
  let operatorActionsToday = 0;
  let latest: { e: EventEnvelope; t: number; pos: number } | null = null;
  let lineAction: { stopped: boolean; by: string; at: string; t: number } | null = null;
  const spend: { t: number; usd: number }[] = [];
  /** Inspections finished per agent: an inspector's record even when it has built nothing. */
  const inspected = new Map<string, number>();

  /** Runs a ticket was sent again after: their late events no longer touch the ticket's unit, which is the new run's. */
  const retired = new Set<string>();
  const unitFor = (e: EventEnvelope, pos: number): UnitAcc | null => {
    if (!e.unit_id || retired.has(e.run_id)) return null;
    let u = units.get(e.unit_id);
    if (!u) {
      u = newUnit(e.run_id, pos, e.ts);
      units.set(e.unit_id, u);
    }
    return u;
  };
  const moveTo = (u: UnitAcc, to: UnitState, t: number, ts: string): void => {
    if (to === "halted" && u.state !== "halted") {
      u.haltedFrom = u.state;
      u.haltedAt = ts;
      // Stopped by its checks, not while the agent worked: it stopped in Testing.
      if (testingNow(u)) u.lastStation = "Testing";
    }
    if (to !== "halted") {
      u.halt = null;
      u.haltedAt = null;
      u.agentOutput = null;
    }
    if (to !== "halted" && to !== "superseded") u.lastStation = STATION_OF[to];
    if (to === "released") u.releasedAt = t;
    if (to === "halted" || to === "superseded" || to === "released") u.queue = null;
    // Started, stopped or ended: it no longer waits for anything.
    if (to !== "queued" && to !== "planned") u.waiting = null;
    // Into building from a halt or the plan, nothing runs until an agent starts; a resumed unit's last activity is the attempt before.
    const entering = to === "building" && u.state !== "building";
    if (entering) u.awaitingStart = true;
    else if (to !== "building") u.awaitingStart = false;
    if (entering && u.state === "halted") u.activity = null;
    if (to !== "building" && to !== "verifying") u.certifyingSigned = false;
    u.state = to;
  };

  events.forEach((e, pos) => {
    const t = Date.parse(e.ts);
    // Reading a unit changes nothing on the floor; were it the latest event, a page re-reading on every new event would re-read for ever.
    if (e.type !== "operator.sensitive_read" && (!latest || t > latest.t || (t === latest.t && pos > latest.pos))) latest = { e, t, pos };
    const p = e.payload as Record<string, unknown>;
    const u = unitFor(e, pos);
    switch (e.type) {
      case "run.created":
        runs.set(e.run_id, {
          source: p.source_key as string,
          policyDigest: typeof p.policy_digest === "string" ? p.policy_digest : null,
          startedAt: e.ts, endedAt: null, tokens: 0, usd: 0, durationMs: 0, title: null, url: null, requester: null, assignees: [], blockedBy: [],
        });
        break;
      case "intake.received":
      case "intake.relationship_changed": {
        const r = runs.get(e.run_id);
        if (!r) break;
        // A ticket is a unit from the moment it is taken in, keyed as the loop keys it, so it sits in Backlog (PRD §8.3).
        const ticket = e.type === "intake.received" && r.source.startsWith("tracker:") ? r.source.split(":").slice(2).join(":") : "";
        // A ticket given back and sent again is a new run and a fresh unit; the ended run's history stays in the log.
        const prior = ticket ? units.get(ticket) : undefined;
        if (ticket && (!prior || (prior.runId !== e.run_id && prior.state === "superseded"))) {
          if (prior) retired.add(prior.runId);
          units.set(ticket, newUnit(e.run_id, pos, e.ts));
        }
        if (typeof p.title === "string") r.title = p.title;
        if (typeof p.url === "string") r.url = p.url;
        if ("requester" in p) r.requester = (p.requester as string | null) ?? null;
        if (Array.isArray(p.assignees)) r.assignees = [...(p.assignees as string[])].sort();
        if (Array.isArray(p.blocked_by)) r.blockedBy = [...(p.blocked_by as string[])].sort();
        break;
      }
      case "intake.criteria_approved": {
        // The ticket's unit, keyed as intake.received keyed it just before; the latest approval stands.
        const approved = typeof p.ticket === "string" ? units.get(p.ticket) : undefined;
        if (approved) approved.criteriaDraftedBy = typeof p.drafted_by === "string" && p.drafted_by !== "" ? p.drafted_by : null;
        break;
      }
      case "run.terminal": {
        const r = runs.get(e.run_id);
        if (r) r.endedAt = e.ts;
        break;
      }
      case "unit.state_changed":
        if (u) moveTo(u, p.to as UnitState, t, e.ts);
        break;
      case "unit.halted":
        if (u) {
          moveTo(u, "halted", t, e.ts);
          u.halt = { halt_code: p.halt_code as string, gate: (p.gate as string | null) ?? null, loop_count: p.loop_count as number, recovery_actions: namedRecovery(p.halt_code as string, p.recovery_actions as RecoveryAction[]), ...(p.question ? { question: p.question as Question } : {}), ...(typeof p.limit === "string" ? { limit: p.limit } : {}), ...(p.first_change === true ? { first_change: true as const } : {}), ...(p.merge_here === true ? { merge_here: true as const } : {}), ...(p.checks_unrun === true ? { checks_unrun: true as const } : {}), ...(p.documents_pending === true ? { documents_pending: true as const } : {}) };
          if (p.first_change === true) u.firstChange = true;
        }
        break;
      case "unit.waiting":
        if (u) u.waiting = { reason: p.reason as NonNullable<UnitSummary["waiting"]>["reason"], ...(typeof p.position === "number" ? { position: p.position } : {}), ...(Array.isArray(p.ahead) ? { ahead: [...(p.ahead as string[])] } : {}), ...(Array.isArray(p.on) ? { on: [...(p.on as string[])] } : {}), ...(Array.isArray(p.paths) ? { paths: [...(p.paths as string[])] } : {}) };
        break;
      case "routing.decided":
        if (u) u.routing = { agent: p.choice as string, class: p.class as string, reason: routingReason(p as unknown as RoutingDecision) };
        break;
      case "inspection.finished":
        // A planning unit is never inspected; one recorded before is no inspection.
        if (e.unit_id?.startsWith(PLAN_UNIT_PREFIX)) break;
        if (u) u.inspector = { station: p.station as string, ...(typeof p.agent === "string" ? { agent: p.agent } : {}), result: p.result as "written" | "failed" };
        if (typeof p.agent === "string") inspected.set(p.agent, (inspected.get(p.agent) ?? 0) + 1);
        break;
      case "agent.plan_updated":
        if (u) {
          const entries = p.entries as { status: string }[];
          u.plan = entries.length > 0 ? { attempt: e.attempt_no ?? null, done: entries.filter((x) => x.status === "completed").length, total: entries.length } : null;
        }
        break;
      case "agent.output":
        if (u) u.agentOutput = [...(p.lines as string[])];
        break;
      case "harness.activity":
        if (u) u.activity = { kind: p.kind as NonNullable<UnitAcc["activity"]>["kind"], text: p.text as string, at: e.ts };
        break;
      case "attempt.started":
        if (u) {
          u.awaitingStart = false;
          // The re-check failed and an agent works it again: it is building, not being certified.
          u.certifyingSigned = false;
          u.currentAttempt = p.attempt_no as number;
          if (e.actor.kind === "harness") u.agent = e.actor.id;
        }
        break;
      case "attempt.finished": {
        if (!u) break;
        u.currentAttempt = null;
        const cost = p.cost as { tokens_in?: number; tokens_out?: number; usd?: number; usd_reported?: boolean; usd_source?: UsdSource } | undefined;
        u.attempts.push({
          attempt_no: e.attempt_no ?? u.attempts.length + 1, terminal_state: p.terminal_state as string, ended_at: e.ts,
          ...(typeof p.duration_ms === "number" ? { duration_ms: p.duration_ms } : {}),
          ...(cost ? { cost: { tokens_in: cost.tokens_in ?? 0, tokens_out: cost.tokens_out ?? 0, usd: round6(cost.usd ?? 0), ...(typeof cost.usd_reported === "boolean" ? { usd_reported: cost.usd_reported } : {}), ...(cost.usd_source ? { usd_source: cost.usd_source } : {}) } } : {}),
        });
        spend.push({ t, usd: cost?.usd ?? 0 });
        if (e.actor.kind === "harness") u.agent = e.actor.id;
        const r = runs.get(e.run_id);
        if (cost) {
          u.cost.tokens_in += cost.tokens_in ?? 0;
          u.cost.tokens_out += cost.tokens_out ?? 0;
          u.cost.usd += cost.usd ?? 0;
          if (r) {
            r.tokens += (cost.tokens_in ?? 0) + (cost.tokens_out ?? 0);
            r.usd += cost.usd ?? 0;
          }
        }
        if (r && typeof p.duration_ms === "number") r.durationMs += p.duration_ms;
        break;
      }
      case "gate.finished":
        if (!u) break;
        u.awaitingStart = false;
        u.gates.set(p.gate_id as string, { outcome: p.outcome as GateOutcome, evidence_id: p.evidence_id as string });
        if (typeof e.attempt_no === "number") {
          const byGate = u.attemptGates.get(e.attempt_no) ?? new Map();
          byGate.set(p.gate_id as string, { outcome: p.outcome as GateOutcome, evidence_id: p.evidence_id as string });
          u.attemptGates.set(e.attempt_no, byGate);
        }
        break;
      case "gate.invalidated":
        // Only the invalidated evidence is dropped; a newer result for the same gate stands. An attempt's own record keeps what ran on it.
        if (u && u.gates.get(p.gate_id as string)?.evidence_id === p.evidence_id) u.gates.delete(p.gate_id as string);
        break;
      case "certify.decided":
        if (!u) break;
        u.verdict = p.verdict as CertificateVerdict;
        u.certificateId = (p.certificate_id as string | null | undefined) ?? null;
        u.signed = p.signed === true;
        u.heldReasons = u.verdict === "CERTIFIED" ? null : [...new Set(((p.reasons as { kind: string }[] | undefined) ?? []).map((r) => r.kind))].sort();
        u.certifiedAt = u.verdict === "CERTIFIED" ? t : null;
        u.decidedAt = t;
        u.certifyingSigned = false;
        decisions.push({ e, pos });
        break;
      case "merge.queued":
        if (u) u.queue = { rank: p.rank as number, state: "queued" };
        break;
      case "merge.rebased":
        if (u) {
          u.revision = { ...u.revision, commit: p.head as string, base: p.base as string };
          if (u.queue) u.queue = { ...u.queue, state: "rebased" };
        }
        break;
      case "unit.pr_opened":
        if (u) {
          u.awaitingStart = false;
          u.prNumber = p.pr_number as number;
          // A hand-edited log cannot put a javascript: or other link on the floor either.
          u.prUrl = webUrl(p.pr_url) ?? u.prUrl;
        }
        break;
      case "merge.merged":
        if (u) {
          u.revision = { ...u.revision, commit: p.commit as string };
          if (typeof p.pr_number === "number") u.prNumber = p.pr_number;
          u.queue = null;
          u.merged = { by: null, certified: true, factory: true, ...(typeof p.pr_number === "number" ? { pr_number: p.pr_number } : {}), at: e.ts };
        }
        break;
      case "unit.merged":
        if (u) u.merged = { by: (p.merged_by as string | null) ?? null, certified: p.certified === true, factory: false, ...(typeof p.pr_number === "number" ? { pr_number: p.pr_number } : {}), at: e.ts };
        break;
      case "operator_action":
        if (p.target === "line" && (lineAction === null || t >= lineAction.t)) lineAction = { stopped: p.action === "stop_line", by: e.actor.id, at: e.ts, t };
        lastOperatorAt = lastOperatorAt === null ? t : Math.max(lastOperatorAt, t);
        if (now - t < DAY_MS && t <= now) operatorActionsToday++;
        if (u) u.operatorTouched = true;
        // A sign-off that resumed its unit (sign-control.ts): the checked commit is certified next, with no agent asked.
        if (u && p.action === "sign_control" && u.state === "building" && typeof p.outcome === "string" && p.outcome.endsWith("; resumed")) u.certifyingSigned = true;
        break;
      default:
        break;
    }
  });

  const inWindow = (t: number | null): boolean => t !== null && t <= now && now - t < DAY_MS;

  // A recorded blocker holds a unit only while it is on this floor and not yet certified or further (PRD §8.2 "Waits on").
  const DONE: ReadonlySet<UnitState> = new Set(["certified", "releasing", "released", "superseded"]);
  const waitsOn = (u: UnitAcc): string[] => (runs.get(u.runId)?.blockedBy ?? []).filter((k) => units.has(k) && !DONE.has(units.get(k)!.state));
  const unitOut = sortedRecord<UnitSummary>([...units].map(([id, u]) => {
    const s: UnitSummary = {
      run_id: u.runId,
      state: u.state,
      station: testingNow(u) ? "Testing" : stationOf(u.state, u.lastStation),
      created_at: u.createdAt,
      blocked_by: DONE.has(u.state) ? [] : waitsOn(u),
      attempts: u.attempts.map((a) => {
        const gates = u.attemptGates.get(a.attempt_no);
        return { ...a, ...(a.cost ? { cost: { ...a.cost } } : {}), ...(gates ? { gates: sortedRecord([...gates].map(([g, v]) => [g, { ...v }])) } : {}) };
      }),
      cost: { tokens_in: u.cost.tokens_in, tokens_out: u.cost.tokens_out, usd: round6(u.cost.usd) },
      gates: sortedRecord([...u.gates].map(([g, v]) => [g, { ...v }])),
      certificate_id: u.certificateId,
      signed: u.signed,
      pr: u.prNumber === null ? null : { number: u.prNumber, ...(u.prUrl ? { url: u.prUrl } : {}) },
    };
    // Why it was not certified, while it waits on the floor: a stop says its own reason.
    if (u.heldReasons && u.heldReasons.length > 0 && u.state !== "halted" && !DONE.has(u.state) && !u.certifyingSigned) s.held_reasons = [...u.heldReasons] as NonNullable<UnitSummary["held_reasons"]>;
    if (u.state === "halted" && u.haltedFrom) s.halted_from = u.haltedFrom;
    if (u.merged) s.merged = { ...u.merged };
    if (u.waiting && (u.state === "queued" || u.state === "planned")) s.waiting = { ...u.waiting, ...(u.waiting.ahead ? { ahead: [...u.waiting.ahead] } : {}), ...(u.waiting.on ? { on: [...u.waiting.on] } : {}) };
    if (u.state === "halted" && u.halt) s.halt = { ...u.halt, ...(u.haltedAt ? { at: u.haltedAt } : {}) };
    if (u.state === "halted" && u.agentOutput) s.agent_output = [...u.agentOutput];
    // Only the running attempt's plan: a plan from an earlier attempt says nothing about this one.
    if (u.state === "building" && u.plan && u.currentAttempt !== null && u.plan.attempt === u.currentAttempt) s.plan_progress = { done: u.plan.done, total: u.plan.total };
    if (u.revision.commit || u.revision.base) s.revision = { ...u.revision };
    if (u.agent) s.agent = u.agent;
    if (u.inspector) s.inspector = { ...u.inspector };
    if (u.routing) s.routing = { ...u.routing };
    if (u.currentAttempt !== null && u.state === "building") s.current_attempt = u.currentAttempt;
    if (u.activity !== null && u.state === "building") s.activity = { ...u.activity };
    if (u.awaitingStart && u.state === "building") s.awaiting_start = true;
    if (u.certifyingSigned && (u.state === "building" || u.state === "verifying")) s.certifying_signed = true;
    if (u.criteriaDraftedBy !== null) s.criteria_drafted_by = u.criteriaDraftedBy;
    return [id, s];
  }));

  const runOut = sortedRecord<RunSummary>([...runs].map(([id, r]) => [id, {
    source: r.source,
    status: r.endedAt === null ? "in_progress" : "terminal",
    policy_digest: r.policyDigest,
    budget: { tokens_used: r.tokens, usd_used: round6(r.usd), wall_clock_seconds: Math.floor(r.durationMs / 1000) },
    started_at: r.startedAt,
    ended_at: r.endedAt,
    title: r.title,
    ...(r.url ? { url: r.url } : {}),
    requester: r.requester,
    assignees: [...r.assignees],
    blocked_by: [...r.blockedBy],
  }]));

  // Flow order, not alphabetical: every surface lists stations Backlog to Released.
  const wip = Object.fromEntries(STATIONS.map((station) => [station, {
    // A planning unit holds no station's place.
    active: [...units.entries()].filter(([id, u]) => !id.startsWith(PLAN_UNIT_PREFIX) && u.state !== "halted" && u.state !== "superseded" && (testingNow(u) ? "Testing" : STATION_OF[u.state]) === station).length,
    limit: opts.wipLimits?.[station] ?? null,
  }]));

  const certified = [...units.values()].filter((u) => u.verdict === "CERTIFIED");
  const certifiedToday = certified.filter((u) => inWindow(u.certifiedAt));
  const costPerCertified = (list: readonly UnitAcc[]): number =>
    list.length === 0 ? 0 : round6(list.reduce((sum, u) => sum + u.cost.usd, 0) / list.length);

  /** Certified in the `back`-th 7-day window before `now`, and what those changes cost on average. */
  const week = (back: number): { certified: number; cost_per_certified_change_usd: number | null } => {
    const end = now - back * WEEK_MS;
    const inWeek = certified.filter((u) => u.certifiedAt !== null && u.certifiedAt <= end && end - u.certifiedAt < WEEK_MS);
    return { certified: inWeek.length, cost_per_certified_change_usd: inWeek.length === 0 ? null : costPerCertified(inWeek) };
  };

  // The none session builds nothing: a unit run with it is no agent's record.
  // An agent that has only inspected has a record too: the rail lists every agent that has worked the line.
  const agentIds = new Set([...[...units.values()].map((u) => u.agent), ...inspected.keys()].filter((a): a is string => a !== null && a !== "none"));
  const agents = sortedRecord([...agentIds].map((id) => {
    const mine = [...units.values()].filter((u) => u.agent === id);
    const done = mine.filter((u) => u.verdict === "CERTIFIED");
    return [id, {
      units_working: mine.filter((u) => WORKING.has(u.state)).length,
      certified: done.length,
      first_pass_certified: done.filter((u) => u.attempts.length === 1).length,
      cost_per_certified_change_usd: costPerCertified(done),
      inspected: inspected.get(id) ?? 0,
    }];
  }));

  const recent = [...decisions]
    .sort((a, b) => Date.parse(b.e.ts) - Date.parse(a.e.ts) || b.pos - a.pos)
    .slice(0, RECENT_CERTIFICATES)
    .map(({ e }) => {
      const p = e.payload as { verdict: CertificateVerdict; self_certified: boolean; certificate_id?: string | null };
      return {
        unit_id: e.unit_id!, run_id: e.run_id, verdict: p.verdict, self_certified: p.self_certified,
        certificate_id: p.certificate_id ?? null, agent: units.get(e.unit_id!)?.agent ?? null, event_id: e.event_id, ts: e.ts,
      };
    });

  const mergeQueue = [...units]
    .filter(([, u]) => u.queue !== null)
    .map(([id, u]) => ({ unit_id: id, rank: u.queue!.rank, state: u.queue!.state }))
    .sort((a, b) => a.rank - b.rank || (a.unit_id < b.unit_id ? -1 : a.unit_id > b.unit_id ? 1 : 0));

  const frontier = [...units]
    .filter(([, u]) => u.state === "queued" || u.state === "planned")
    .sort(([, a], [, b]) => a.firstSeen - b.firstSeen)
    .map(([id]) => id);

  const last = latest as { e: EventEnvelope; t: number } | null;
  const line = lineAction as { stopped: boolean; by: string; at: string } | null;
  return {
    runs: runOut,
    units: unitOut,
    frontier,
    wip,
    throughput: {
      certified_per_day: certifiedToday.length,
      certified_total: certified.length,
      released_per_day: [...units.values()].filter((u) => inWindow(u.releasedAt)).length,
      cost_per_certified_change_usd: costPerCertified(certified),
      weekly: {
        current: week(0),
        previous: week(1),
      },
      daily: DAILY_WINDOWS.map((back) => {
        const end = now - back * DAY_MS;
        const inDay = (t: number | null): boolean => t !== null && t <= end && end - t < DAY_MS;
        const all = [...units.values()];
        return {
          ends_at: new Date(end).toISOString(),
          certified: all.filter((u) => u.verdict === "CERTIFIED" && inDay(u.certifiedAt)).length,
          released: all.filter((u) => inDay(u.releasedAt)).length,
          held: all.filter((u) => held(u) && inDay(u.decidedAt)).length,
          usd: round6(spend.filter((x) => inDay(x.t)).reduce((sum, x) => sum + x.usd, 0)),
        };
      }),
    },
    projection: { last_event_id: last ? last.e.event_id : null, age_ms: last ? Math.max(0, now - last.t) : 0 },
    autonomy: {
      last_operator_action_at: lastOperatorAt === null ? null : new Date(lastOperatorAt).toISOString(),
      operator_actions_today: operatorActionsToday,
      certified_today: certifiedToday.length,
      certified_unattended_today: certifiedToday.filter((u) => !u.operatorTouched).length,
      held_today: [...units.values()].filter((u) => held(u) && inWindow(u.decidedAt)).length,
    },
    agents,
    recent_certificates: recent,
    merge_queue: mergeQueue,
    line: line && line.stopped ? { stopped: true, by: line.by, at: line.at } : { stopped: false, by: null, at: null },
  };
}
