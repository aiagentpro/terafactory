// The board's view model (docs/design.md §13.7): pure functions from the
// viewer's FactoryState to what the Floor draws. No DOM, so the rules
// (which column, which lane, what the header says) are tested directly.

import type { FactoryState, UnitSummary } from "../../cli/src/types/generated/factory-state.ts";
import type { GateOutcome, Station } from "../../cli/src/types/generated/vocabulary.ts";
import type { FleetJobs, LineForWork } from "./api.ts";
import { questionCategoryTitle } from "../../cli/src/loop/question-category.ts";
import { agentAloneOf } from "../../cli/src/routing/halt-class.ts";

/** Board columns, in flow order. Released units leave the board for Signed history. */
export const BOARD_STATIONS: readonly Station[] = ["Backlog", "Planned", "Building", "Testing", "Certified", "Releasing"];
/** The policy gate column sits after this station (§13.7). */
export const GATE_AFTER: Station = "Testing";

/** A new product's planning unit (ADR-109): it writes a plan, never code, so it is no build at a station. */
export const isPlanUnit = (id: string): boolean => id.startsWith("PLAN-");

export interface CheckMark {
  readonly gate: string;
  readonly outcome: GateOutcome;
}

export interface CardView {
  readonly unitId: string;
  readonly source: string | null;
  /** The ticket title intake recorded, or null when none was. */
  readonly title: string | null;
  /** The ticket's link in its tracker, when intake recorded one. */
  readonly ticketUrl?: string | null;
  readonly station: Station;
  readonly agent: string | null;
  /** Why routing chose this unit's agent; null with a fixed harness or before routing decided. */
  readonly routing: string | null;
  /** Taken in, not started yet (queued or planned), so the card says why instead of how it is built. */
  readonly queued?: boolean;
  /** Why it has not started, in words: its place in line, what it waits on; null before the loop says. */
  readonly waiting?: string | null;
  /** The kind of that reason, so a worker's queue on the platform can say it better than the loop's place in line. */
  readonly waitingFor?: NonNullable<UnitSummary["waiting"]>["reason"] | null;
  /** Its criteria were drafted and approved before it started, so it waits only for a worker. */
  readonly criteriaDrafted?: boolean;
  /** The inspector station's agent, when one worked the unit alongside the builder. */
  readonly inspector: string | null;
  readonly attempts: number;
  readonly costUsd: number;
  /** Tokens the agent reported, for when it reports no price. */
  readonly tokens: number;
  readonly checks: readonly CheckMark[];
  readonly signed: boolean;
  readonly certificateId: string | null;
  readonly blockedBy: readonly string[];
  readonly prNumber: number | null;
  readonly halt: UnitSummary["halt"] | null;
  /** The roles a change held only for a signature waits for. */
  readonly awaitingApproval?: readonly string[];
  /** Why the latest decision was not CERTIFIED, as reason kinds, while the unit waits. */
  readonly heldReasons: readonly string[];
  /** Its change reached the default branch: by the factory or outside it, certified or not. */
  readonly merged?: UnitSummary["merged"] | null;
  /** What the agent is doing right now, when the viewer may read it. */
  readonly activity: string | null;
  /** A halted unit's agent's last stderr lines, when the viewer may read the transcript. */
  readonly agentOutput: readonly string[];
  /** Resumed by the sign-off its hold waited for: its checked commit is being certified. */
  readonly certifyingSigned?: boolean;
  /** Steps done and in all of the builder's own plan, while it builds. */
  readonly planProgress: { readonly done: number; readonly total: number } | null;
}

export interface ColumnView {
  readonly station: Station;
  readonly cards: readonly CardView[];
  readonly active: number;
  readonly limit: number | null;
  readonly full: boolean;
}

export interface BoardView {
  readonly columns: readonly ColumnView[];
  /** Halted units, keyed by the station where they stopped. */
  readonly andon: Readonly<Partial<Record<Station, readonly CardView[]>>>;
  /** Units held only for a person's signature: waiting for approval, not stopped. */
  readonly approvals: readonly CardView[];
  readonly gate: { readonly passed: number; readonly held: number; readonly policy: string | null };
  readonly releasedToday: number;
  /**
   * running: work in progress and a change recorded recently; quiet: work in progress but nothing
   * recorded for LINE_QUIET_MS (the loop may not be running); idle: nothing in progress; empty: no work at all.
   */
  readonly headline: { readonly state: "running" | "quiet" | "idle" | "empty"; readonly stops: number; readonly quietMs: number; readonly waiting: number };
  readonly metrics: {
    readonly costPerCertified: number | null;
    readonly certifiedToday: number;
    /** Certified changes on record, all time: the anchor that says the line has run before, whatever the day's count. */
    readonly certifiedTotal: number;
    /** Certified changes that needed a person, of those certified in the window. */
    readonly peopleNeeded: { readonly needed: number; readonly of: number } | null;
    /** Cost per certified change last week, when both weeks certified something, to show the change beside this week's. */
    readonly lastWeekCost: number | null;
    readonly thisWeekCost: number | null;
  };
}

const ORDINAL_SUFFIX: Readonly<Record<string, string>> = { one: "st", two: "nd", few: "rd", other: "th" };
const ordinals = new Intl.PluralRules("en", { type: "ordinal" });
/** 2 → "2nd", 13 → "13th". */
export function ordinal(n: number): string {
  return `${n}${ORDINAL_SUFFIX[ordinals.select(n)] ?? "th"}`;
}

// A card names this many tickets ahead of a unit; the rest are counted.
const NAMED_AHEAD = 3;
const names = (ids: readonly string[]): string => ids.length <= NAMED_AHEAD ? ids.join(", ") : `${ids.slice(0, NAMED_AHEAD).join(", ")} and ${ids.length - NAMED_AHEAD} more`;

/** Why a unit has not started, as its card says it: next, its place and who is ahead, a blocker, a fix, a slot, an overlap. */
export function waitingText(w: UnitSummary["waiting"] | undefined): string | null {
  if (!w) return null;
  const on = w.on ?? [];
  if (w.reason === "blocker") return on.length > 0 ? `Waits for ${names(on)} to finish first` : "Waits for another ticket to finish first";
  if (w.reason === "fix") return on.length > 0 ? `Waits for ${names(on)}: a check it needs fails on the default branch` : "Waits for a fix: a check it needs fails on the default branch";
  if (w.reason === "overlap") return `Waits for ${on.length > 0 ? names(on) : "another ticket"}: both change ${w.paths && w.paths.length > 0 ? names(w.paths) : "the same code"}`;
  if (w.reason === "slot") return on.length > 0 ? `Next as soon as ${on[0]} has a free slot` : "Next as soon as a slot is free";
  const position = w.position ?? 1;
  if (position === 1) return "Next in line";
  const ahead = w.ahead ?? [];
  return `${ordinal(position)} in line${ahead.length > 0 ? `, after ${names(ahead)}` : ""}`;
}

/**
 * The waiting text, saying which of the tickets it waits for are stopped:
 * a stopped ticket never finishes by itself, so the wait is a person's.
 */
export function waitingFull(w: UnitSummary["waiting"] | undefined, units: FactoryState["units"]): string | null {
  const text = waitingText(w);
  if (!text || (w!.reason !== "blocker" && w!.reason !== "overlap")) return text;
  const stopped = (w!.on ?? []).filter((id) => units[id]?.state === "halted");
  if (stopped.length === 0) return text;
  return `${text}. ${names(stopped)} ${stopped.length === 1 ? "is stopped and needs" : "are stopped and need"} a person first`;
}

// What the next ticket waits for when the workers hold it for the host's headroom.
const HOST_HOLD: Readonly<Record<NonNullable<FleetJobs["held"]>, string>> = { memory: "the host has memory free", load: "the host's CPUs are less busy" };

/**
 * What a card taken in but not started says. A stopped line says
 * so; a ticket waiting on another ticket or a fix says that; on the platform
 * the worker queue says where it stands, and the next one whether
 * the host has the room for it, since a job, not the
 * loop's pass, takes it; otherwise the loop's own reason, or its next pass.
 */
export function queueText(card: Pick<CardView, "unitId" | "waiting" | "waitingFor" | "criteriaDrafted">, lineStopped: boolean, jobs?: FleetJobs): string {
  if (lineStopped) return "The line is stopped: press Start to build it";
  if (card.waiting && (card.waitingFor === "blocker" || card.waitingFor === "fix" || card.waitingFor === "overlap")) return card.waiting;
  if (jobs?.running.includes(card.unitId)) return card.waiting && card.waitingFor === "slot" ? card.waiting : "A worker has picked it up: starting";
  // Drafted while it waited: what is left is a worker, not the criteria.
  const drafted = (text: string): string => (card.criteriaDrafted ? `Criteria drafted; ${text[0]!.toLowerCase()}${text.slice(1)}` : text);
  const place = jobs?.queued.indexOf(card.unitId) ?? -1;
  if (place === 0) return drafted(`Next when ${jobs!.held ? HOST_HOLD[jobs!.held] : "a worker is free"}${jobs!.running.length > 0 ? ` (working on ${names(jobs!.running)})` : ""}`);
  if (place > 0) return drafted(`${ordinal(place + 1)} in line for a worker, after ${names(jobs!.queued.slice(0, place))}`);
  return card.waiting ?? "Waiting for the line's next pass";
}

function card(unitId: string, u: UnitSummary, source: string | null, title: string | null, ticketUrl: string | null, units: FactoryState["units"]): CardView {
  return {
    unitId,
    source,
    title,
    ticketUrl,
    station: u.station,
    agent: u.agent ?? null,
    routing: u.routing?.reason ?? null,
    queued: (u.state === "queued" || u.state === "planned" || u.awaiting_start === true) && u.certifying_signed !== true,
    waiting: waitingFull(u.waiting, units),
    waitingFor: u.waiting?.reason ?? null,
    criteriaDrafted: u.criteria_drafted_by !== undefined,
    inspector: u.inspector ? u.inspector.agent ?? u.inspector.station : null,
    attempts: u.attempts?.length ?? 0,
    costUsd: u.cost?.usd ?? 0,
    tokens: (u.cost?.tokens_in ?? 0) + (u.cost?.tokens_out ?? 0),
    checks: Object.entries(u.gates ?? {}).map(([gate, g]) => ({ gate, outcome: g.outcome })),
    // The hold's own certificate is not this decision's: a signed-off unit shows no seal until it is decided again.
    signed: u.signed === true && u.certificate_id !== null && u.certificate_id !== undefined && u.state !== "halted" && u.certifying_signed !== true,
    certificateId: u.certificate_id ?? null,
    blockedBy: u.blocked_by ?? [],
    prNumber: u.pr?.number ?? null,
    halt: u.halt ?? null,
    ...(u.awaiting_approval ? { awaitingApproval: u.awaiting_approval.roles } : {}),
    heldReasons: u.held_reasons ?? [],
    merged: u.merged ?? null,
    activity: u.activity?.text ?? null,
    agentOutput: u.agent_output ?? [],
    planProgress: u.plan_progress ?? null,
    ...(u.certifying_signed ? { certifyingSigned: true } : {}),
  };
}

/** The short policy label for the gate: the newest run's policy digest, or null when none is recorded. */
function policyLabel(state: FactoryState): string | null {
  const runs = Object.values(state.runs).filter((r) => r.policy_digest).sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
  const digest = runs[0]?.policy_digest;
  return digest ? digest.replace(/^sha256:/, "").slice(0, 7) : null;
}

export function boardView(state: FactoryState): BoardView {
  const byStation = new Map<Station, CardView[]>();
  const andon: Partial<Record<Station, CardView[]>> = {};
  const approvals: CardView[] = [];
  for (const [id, u] of Object.entries(state.units)) {
    // A plan being written is shown by the plan panel, never as a build at a station.
    if (isPlanUnit(id) && u.state !== "halted") continue;
    const run = state.runs[u.run_id];
    const c = card(id, u, run?.source ?? null, run?.title ?? null, run?.url ?? null, state.units);
    if (u.state === "halted" && u.awaiting_approval) approvals.push(c);
    else if (u.state === "halted") (andon[u.station] ??= []).push(c);
    else if (u.state !== "superseded" && u.state !== "released") byStation.set(u.station, [...(byStation.get(u.station) ?? []), c]);
  }
  const columns = BOARD_STATIONS.map((station) => {
    const w = state.wip[station];
    const limit = w?.limit ?? null;
    const active = w?.active ?? 0;
    return { station, cards: byStation.get(station) ?? [], active, limit, full: limit !== null && active >= limit };
  });
  const stops = Object.values(andon).reduce((n, list) => n + list.length, 0);
  const a = state.autonomy;
  return {
    columns,
    andon,
    approvals,
    gate: { passed: a?.certified_today ?? 0, held: a?.held_today ?? 0, policy: policyLabel(state) },
    releasedToday: state.throughput.released_per_day,
    headline: headlineOf(state, stops),
    metrics: {
      costPerCertified: state.throughput.cost_per_certified_change_usd > 0 ? state.throughput.cost_per_certified_change_usd : null,
      certifiedToday: a?.certified_today ?? state.throughput.certified_per_day,
      certifiedTotal: state.throughput.certified_total ?? 0,
      peopleNeeded: a && a.certified_today > 0 ? { needed: a.certified_today - a.certified_unattended_today, of: a.certified_today } : null,
      thisWeekCost: state.throughput.weekly?.current.cost_per_certified_change_usd ?? null,
      lastWeekCost: state.throughput.weekly?.previous.cost_per_certified_change_usd ?? null,
    },
  };
}

/**
 * With work in progress but no change recorded for this long, the floor stops saying the line is running:
 * an agent attempt records its result when it ends, and the longest seen take tens of minutes, so an hour of
 * silence means the loop is probably not running. Replaced by a real signal once agent activity is recorded.
 */
export const LINE_QUIET_MS = 60 * 60_000;
const IN_PROGRESS: ReadonlySet<string> = new Set(["planned", "building", "verifying", "releasing"]);

function headlineOf(state: FactoryState, stops: number): BoardView["headline"] {
  const units = Object.values(state.units);
  const waiting = units.filter((u) => u.state === "queued").length;
  const base = { stops, quietMs: state.projection.age_ms, waiting };
  if (units.length === 0) return { ...base, state: "empty" };
  if (!units.some((u) => IN_PROGRESS.has(u.state))) return { ...base, state: "idle" };
  return { ...base, state: state.projection.age_ms > LINE_QUIET_MS ? "quiet" : "running" };
}

/** "1 h 12 min", "45 min": how long nothing has been recorded. */
export function quietFor(ms: number): string {
  const min = Math.floor(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

/** The header's one-line account of the line (§13.7 Copy); it claims the line is running only when something moved recently. */
export function headlineText(h: BoardView["headline"]): { lead: string; detail: string } {
  if (h.state === "empty") return { lead: "No work on the line yet.", detail: "" };
  const stops = h.stops === 0 ? "" : `${h.stops} ${h.stops === 1 ? "stop needs" : "stops need"} a person.`;
  if (h.state === "idle") return { lead: "Idle.", detail: [h.waiting > 0 ? `${h.waiting} planned, waiting for the next pass.` : "Nothing in progress.", stops].filter(Boolean).join(" ") };
  if (h.state === "quiet") return { lead: `No change recorded for ${quietFor(h.quietMs)}.`, detail: stops };
  return { lead: "Running on its own.", detail: stops };
}

/** Compact token counts: 492,310 → "492k". */
function compactTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/**
 * What a unit has spent, honestly: dollars when the agent reported a price; otherwise the tokens it
 * reported, saying no price was recorded (a Codex run reports tokens only); null when neither is on record.
 */
export function spentText(usd: number, tokens: number, short = false): string | null {
  if (usd > 0) return money(usd);
  if (tokens > 0) return short ? `${compactTokens(tokens)} tokens` : `${compactTokens(tokens)} tokens, no price recorded`;
  return null;
}

const TRACKER_NAMES: Readonly<Record<string, string>> = { jira: "Jira", github: "GitHub", linear: "Linear", kanban: "kanban.md", none: "kanban.md", custom: "Tracker" };

/** A tracker's name as people write it: `jira` is "Jira"; one terafactory has no name for keeps its own. */
export function trackerName(kind: string): string {
  return TRACKER_NAMES[kind] ?? kind;
}

// The agents terafactory runs (agentic.config.schema.yaml harness), as their makers write them.
const AGENT_NAMES: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", "kimi-code": "Kimi Code", cline: "Cline", dsh: "DeepSeek Harness" };

/** An agent's name for people: `claude-code` is "Claude Code"; an id terafactory has no name for is shown as it is. */
export function agentName(agent: string): string {
  return AGENT_NAMES[agent] ?? agent;
}

/** Where a unit came from, as the chip on its card: `tracker:jira:` is "Jira", `spec:…` is "Spec" (FR-INTAKE-01 source keys). */
export function sourceLabel(source: string | null): string | null {
  if (!source) return null;
  const [kind, sub] = source.split(":");
  if (kind === "tracker") return TRACKER_NAMES[sub ?? ""] ?? "Tracker";
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : null;
}

/** Dollars for display: two decimals, never a sign of precision the data does not have. */
export function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** Spend as every surface shows it: no agent run costs nothing, so zero means no price was recorded. */
export function recordedMoney(usd: number | null | undefined): string {
  return usd !== null && usd !== undefined && usd > 0 ? money(usd) : "Not recorded yet";
}

/** Plain-language cause for each registered HALT code (factory/guardrails.md §3); the typed code stays in the Halt log tab. */
const HALT_TEXT: Readonly<Record<string, string>> = {
  attempts_exhausted: "Failed its checks on every attempt",
  no_change: "Finished without changing anything",
  no_progress: "Stuck: nothing changed, the same checks fail",
  unit_plan_invalid: "Its plan for splitting the ticket did not validate",
  ticket_not_buildable: "The agent found the ticket cannot be built as written",
  budget_exceeded: "Went over its cost limit",
  timeout: "An attempt ran past its time limit",
  forbidden_command: "Tried a command, path or host outside its allowlist",
  harness_unavailable: "The agent could not start",
  agent_limit: "The agent's account hit a usage or plan limit",
  agent_signin: "The agent's credential was refused: reconnect it in the organization's agent keys",
  harness_policy_unsupported: "The agent cannot enforce a policy limit",
  runner_policy_unsupported: "The runner cannot enforce a sandbox limit",
  merge_conflict_unresolvable: "Could not rebase cleanly onto the base branch",
  merge_blocked: "Certified, waiting for a review or branch rule on the git host to merge",
  checks_unavailable: "Could not read the required checks",
  environment_unavailable: "A service a check needs is not running",
  baseline_failing: "A check already fails on the base branch",
  tracker_error: "The tracker returned an error",
  git_error: "The git host returned an error",
  secret_detected: "A secret appeared in its output",
  operator_stop: "Stopped by a person",
  input_invalid: "The ticket could not be turned into instructions",
  dispatch_failed: "Could not be started; the other tickets went on without it",
  not_certified: "Its checks did not certify it",
  proofs_not_ready: "The inspection could not prove the ticket's criteria as written",
  unclassified: "Stopped for a reason the line could not name",
};

/** The roles a held change waits for, in words: "change approver", "risk owner and compliance officer". */
export function approvalText(roles: readonly string[]): string {
  const words = roles.map((r) => r.replace(/_/g, " "));
  return `Waiting for the ${words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0]} to sign`;
}

export function haltText(halt: NonNullable<CardView["halt"]>): string {
  // The builder stopped with questions: what kind of answer it needs, not that it stopped.
  if (halt.question) return `Needs an answer: ${questionCategoryTitle(halt.question.category)}`;
  // A limit that stopped it is named with how far it got, not "its cost limit" for a time or token limit.
  if (halt.halt_code === "budget_exceeded" && halt.limit) return `Went over a limit: ${halt.limit}`;
  // A project's first change has no check to certify it: it waits for a person to merge it, not for a fix (ADR-110).
  if (halt.first_change) return "First change: waiting for you to review and merge it";
  // Its checks could not run where it ran: nothing was shown wrong with the change, and checking again is the step.
  if (halt.checks_unrun) return "Held: terafactory could not run its checks here, so nothing is shown wrong yet; check it again";
  // Held only by its compliance documents: the change is built and checked; the documents are a person's.
  if (halt.documents_pending) return "Built and checked: waiting for its compliance documents, then check it again";
  // Not certified with no pull request to merge it from: held for a person, never called failed (ADR-112).
  if (halt.merge_here) return "Held: review it, check it again or merge it";
  const base = HALT_TEXT[halt.halt_code] ?? `Stopped: ${halt.halt_code}`;
  return halt.halt_code === "attempts_exhausted" && halt.loop_count > 0 ? `${base} (${halt.loop_count} of ${halt.loop_count})` : base;
}

/** Whether the agent alone would have finished, said beside a stop (ADR-097); null where a person decided or it is not known. */
export function agentAloneText(code: string): string | null {
  const alone = agentAloneOf(code);
  // The independent check held it: what the factory adds, not a defect of its own.
  if (code === "not_certified") return "Claude Code or Codex working alone would have opened this pull request with no independent check; here the change waits for review with what that check found.";
  if (alone === "would_finish") return "Claude Code or Codex working alone would likely have finished this: the stop is the factory's own, and it is counted as a factory defect.";
  if (alone === "would_stop_too") return "Claude Code or Codex working alone would have stopped here too.";
  return null;
}

/** A recovery's button: on a change not certified, repairing the environment runs its checks again, so it says so. */
export function checkAgainLabel(action: string, haltCode: string | undefined): string {
  return action === "repair_environment" && haltCode === "not_certified" ? "Check again" : recoveryLabel(action);
}

/** ADR-042 recovery action names in sentence case: correct_input becomes "Correct input". */
export function recoveryLabel(action: string): string {
  const words = action.split("_");
  return [words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1), ...words.slice(1)].join(" ");
}

/** The week-over-week note under cost per certified change: "from $4.10 last week", or null when either week certified nothing. */
export function weekChangeText(thisWeek: number | null, lastWeek: number | null): string | null {
  if (thisWeek === null || lastWeek === null) return null;
  return thisWeek === lastWeek ? "same as last week" : `from ${money(lastWeek)} last week`;
}

/** What a drag-and-drop intake answered: taken, or refused with why. */
export type IntakeResult = { readonly key: string; readonly ok: true; readonly line?: LineForWork } | { readonly key: string; readonly ok: false; readonly detail: string };

/** What the line does about new work, in words; empty when it simply picks it up. */
export function lineForWorkText(line: LineForWork | undefined): string {
  return line === "started" ? " The line has started."
    : line === "paused" ? " The line is stopped: press Start the line to build it."
    : line === "not_permitted" ? " The line is not running; an operator starts it."
    : line === "unavailable" ? " The line is not running; start it with terafactory run."
    : "";
}

// A unit in one of these states is no longer being worked on, so it is not "on the line".
const OFF_THE_LINE: ReadonlySet<string> = new Set(["certified", "releasing", "released", "halted", "superseded"]);

/**
 * The notice under the board after an intake, derived from the unit's state
 * in the projection: shown while the ticket waits for a pass or is being
 * worked on, gone once its unit is certified, released, halted or superseded.
 */
export function intakeNotice(result: IntakeResult | null, unitState: string | undefined): string | null {
  if (result === null) return null;
  if (!result.ok) return `${result.key} was not taken: ${result.detail}`;
  if (unitState === undefined) return `${result.key} is on the line; the next pass picks it up.${lineForWorkText(result.line)}`;
  return OFF_THE_LINE.has(unitState) ? null : `${result.key} is on the line.`;
}
