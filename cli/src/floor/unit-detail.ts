// One unit's detail for one viewer (W6-FLOOR-002, design.md §13.6-§13.7,
// factory/schema/contracts/unit-detail.schema.yaml). Each of the eight
// sections is read from where the loop wrote it and gated by its own matrix
// row over the viewer's roles together (ADR-113); a withheld section carries no data, and a
// transcript or evidence read is audited before it is returned.

import type { Role } from "./roles.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { AGENT_STDERR_FILE, readAgentStderr } from "../harness/agent-output.ts";
import { parsePlanLine, type PlanEntry } from "../harness/plan.ts";
import { instructions } from "./instructions.ts";
import { timeline } from "./timeline.ts";
import { unitViewFor } from "./view.ts";
import { buildReport, criterionTexts, reportFor } from "../certify/report.ts";
import { redactText } from "../harness/redaction.ts";
import type { SessionProvenanceRecord as Provenance } from "../types/generated/provenance.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { readEventLog } from "../loop/event-log.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import { runEventsPath } from "../audit/event-chain.ts";
import { runtimeDir, haltLogDir } from "../runtime/runtime-state.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { anyRoleGrants, outcomesReadable, type Subject } from "./authz.ts";
import { prefetchDiff, readDiff, runGit, type GitRunner } from "./git.ts";
import { noTiming, type Timing } from "./server-timing.ts";
import type { SensitiveFieldClass } from "./audit.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import type { UnitDetail } from "../types/generated/unit-detail.ts";
import type { GateOutcome } from "../types/generated/vocabulary.ts";
import { draftedCriteriaDigest, HOLDOUT_GATE_ID, keptInspection } from "../loop/inspection.ts";
import { HOLDOUT_RULE_GATE } from "../loop/proof-methods.ts";
import { worstOutcome } from "../evidence/outcome.ts";
import { unitBranch } from "../loop/orchestrator.ts";
import { readFindingsReport, type SecurityFinding } from "../evidence/security-findings.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";

/** Lines of one attempt's transcript sent to the page; enough for a working session, bounded so one unit cannot stall the floor. */
export const TRANSCRIPT_MAX_LINES = 2000;

export interface UnitDetailOptions {
  readonly consumerRoot: string;
  readonly state: FactoryState;
  /** The unit's run's events, from wherever the floor reads them; its log on disk when absent. */
  readonly runEvents?: readonly EventEnvelope[];
  readonly roles: readonly Role[];
  /** The viewer's authorization subject for the unit's run: ended or not, and recorded relationships. */
  readonly subject: Subject;
  /** Records a sensitive read; throws if it cannot, and then nothing is returned. */
  readonly audit: (fieldClass: SensitiveFieldClass) => void;
  readonly git?: GitRunner;
  /** factory.auto_merge as configured now; the page says where certified work waits when it is off. */
  readonly autoMerge?: boolean;
  /** Where each section's time is recorded for the response's Server-Timing. */
  readonly timing?: Timing;
}

type Sections = UnitDetail["sections"];

const SECURITY_GATE = /^security\.(sast|secrets|deps)$/;
// Findings a page shows per scanner; the full list is in the stored report.
const SECURITY_FINDINGS_SHOWN = 100;
type SecurityScanner = NonNullable<NonNullable<Sections["security"]>["scanners"]>[number];

/**
 * Each security gate's scan as the unit's latest attempt left it:
 * its outcome and counts for whoever may see outcomes, and for evidence
 * readers each finding, open, pre-existing or let stand, and those an earlier
 * attempt introduced that a later one fixed, with the attempt that did.
 */
export function securitySection(records: readonly EvidenceRecord[], blob: (digest: string) => string | null, findings: boolean): NonNullable<Sections["security"]> {
  const gates = [...new Set(records.filter((r) => SECURITY_GATE.test(r.gate_id)).map((r) => r.gate_id))].sort();
  if (gates.length === 0) return { status: "not_recorded" };
  const reportOf = (r: EvidenceRecord) => {
    const a = r.artifacts?.find((x) => x.kind === "report");
    const text = a ? blob(a.digest) : null;
    return text ? readFindingsReport(text) : null;
  };
  const scanners = gates.map((gate): SecurityScanner => {
    const runs = records.filter((r) => r.gate_id === gate).sort((a, b) => (a.attempt_no ?? 0) - (b.attempt_no ?? 0) || (a.finished_at ?? "").localeCompare(b.finished_at ?? ""));
    const last = runs.at(-1)!;
    const sum = (last.summary ?? {}) as { tool?: string; versions?: Record<string, string>; account?: "client" | "platform"; reason?: string; detail?: string; fail_at?: SecurityScanner["fail_at"]; db?: SecurityScanner["db"]; introduced?: number; preexisting?: number; fixed?: number; excepted?: SecurityScanner["excepted"] };
    const report = reportOf(last);
    const base: SecurityScanner = {
      gate_id: gate, tool: sum.tool ?? "?", outcome: last.outcome, introduced: sum.introduced ?? 0, preexisting: sum.preexisting ?? 0, fixed: sum.fixed ?? 0,
      ...(sum.versions && Object.keys(sum.versions).length > 0 ? { versions: { ...sum.versions } } : {}),
      ...(sum.account ? { account: sum.account } : {}), ...(sum.reason ? { reason: sum.reason } : {}), ...(sum.detail ? { detail: sum.detail } : {}), ...(sum.fail_at ? { fail_at: sum.fail_at } : {}),
      ...(sum.db ? { db: { updated_at: sum.db.updated_at ?? null, ...(sum.db.update_failed !== undefined ? { update_failed: sum.db.update_failed } : {}), ...(last.finished_at ? { scanned_at: last.finished_at } : {}) } } : {}),
      ...(report && report.not_run.length > 0 ? { not_run: report.not_run.map((n) => ({ ...n })) } : {}),
      ...(sum.excepted && sum.excepted.length > 0 ? { excepted: sum.excepted } : {}),
    };
    if (!findings) return base;
    const now = new Set((report?.findings ?? []).map((f) => f.fingerprint));
    // An earlier attempt's open finding the latest no longer has: the builder fixed it, in the first attempt that did not have it.
    const fixed = new Map<string, { readonly f: SecurityFinding; readonly at: number }>();
    runs.slice(0, -1).forEach((r, i) => {
      for (const f of reportOf(r)?.findings ?? []) {
        if (f.introduced === false || now.has(f.fingerprint) || fixed.has(f.fingerprint)) continue;
        const gone = runs.slice(i + 1).find((later) => !(reportOf(later)?.findings ?? []).some((x) => x.fingerprint === f.fingerprint));
        fixed.set(f.fingerprint, { f, at: gone?.attempt_no ?? (runs.indexOf(gone ?? last) + 1) });
      }
    });
    const row = (f: SecurityFinding, state: "introduced" | "preexisting" | "excepted" | "fixed", at?: number) => ({
      tool: f.tool, rule: f.rule, severity: f.severity, file: f.file, line: f.line, message: f.message, fingerprint: f.fingerprint, state,
      ...(at !== undefined ? { fixed_in_attempt: at } : {}), ...(f.package ? { package: f.package } : {}), ...(f.version ? { version: f.version } : {}), ...(f.fixed_version ? { fixed_version: f.fixed_version } : {}), ...(f.licence ? { licence: f.licence } : {}),
    });
    const open = (report?.findings ?? []).map((f) => row(f, f.excepted ? "excepted" : f.introduced === false ? "preexisting" : "introduced"));
    return { ...base, findings: [...open, ...[...fixed.values()].map(({ f, at }) => row(f, "fixed", at))].slice(0, SECURITY_FINDINGS_SHOWN) };
  });
  return { status: "available", scanners };
}

/** The spec with `inspector_drafting` while a ticket that states no criteria has an inspector session started and not finished (boutique #20). */
export function draftingNow(section: Sections["spec"], runDir: string, unitId: string, events: readonly EventEnvelope[]): Sections["spec"] {
  if (section.status !== "available" || (section.criteria ?? []).length > 0) return section;
  const started = existsSync(join(runDir, "inspection", unitId));
  const finished = events.some((e) => e.unit_id === unitId && e.type === "inspection.finished");
  return started && !finished ? { ...section, inspector_drafting: true } : section;
}

/** The ticket text and the unit's acceptance criteria with the check each maps to, as the loop recorded them at dispatch (W4). */
export function spec(runDir: string, unitId: string): Sections["spec"] {
  const path = join(runDir, "traceability", `${unitId}.yaml`);
  const ticket = join(runDir, "ticket", `${unitId}.md`);
  if (!existsSync(path) && !existsSync(ticket)) return { status: "not_recorded" };
  const description = existsSync(ticket) ? { description: readFileSync(ticket, "utf8").trim() } : {};
  if (!existsSync(path)) return { status: "available", ...description, criteria: [] };
  const report = parseYaml(readFileSync(path, "utf8")) as { entries: { ac_id: string; priority: "must" | "should" | "could"; check: string; check_ref?: string; status: "covered" | "not_assessed"; drafted_by?: "inspector" }[]; coverage: number };
  return { status: "available", ...description, criteria: report.entries.map((e) => ({ ac_id: e.ac_id, priority: e.priority, check: e.check, ...(e.check_ref !== undefined ? { check_ref: e.check_ref } : {}), status: e.status, ...(e.drafted_by ? { drafted_by: e.drafted_by } : {}) })), coverage: report.coverage };
}

/** The spec with each criterion's own words, so a developer reads what it asks, not only its id and gate (ADR-095). */
function withCriterionTexts(section: Sections["spec"], runDir: string, unitId: string, events: readonly EventEnvelope[]): Sections["spec"] {
  if (section.status !== "available" || !section.criteria) return section;
  const texts = criterionTexts(runDir, unitId, events);
  return { ...section, criteria: section.criteria.map((c) => (texts.has(c.ac_id) ? { ...c, text: redactText(texts.get(c.ac_id)!) } : c)) };
}

/** The spec with, when the inspector drafted its criteria, who approved them as they stand. */
function withDraftedApproval(section: Sections["spec"], runDir: string, unitId: string, events: readonly EventEnvelope[]): Sections["spec"] {
  const kept = keptInspection(runDir, unitId);
  if (section.status !== "available" || !kept || kept.kind !== "written" || !kept.drafted) return section;
  const target = `${unitId}:${draftedCriteriaDigest(kept)}`;
  const approval = events.filter((e) => e.unit_id === unitId && e.type === "operator_action" && (e.payload as { action?: string; target?: string }).action === "approve_criteria" && (e.payload as { target?: string }).target === target).at(-1);
  return { ...section, drafted_approval: { approved_by: approval ? approval.actor.id : null } };
}

/** Where the inspector station's session wrote its transcript (inspection.ts). */
const inspectorTranscriptPath = (runDir: string, unitId: string): string => join(runDir, "inspection", unitId, "transcript");

const CODE_WITHHELD = "[code withheld: the inspector's tests stay hidden]";

/**
 * The inspector's transcript with every fenced code block replaced: its
 * plan, messages, commands and file names show, the holdout tests it wrote
 * never do.
 */
export function withoutCode(lines: readonly string[]): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of lines) {
    const fences = (line.match(/```/g) ?? []).length;
    if (fenced || fences > 0) {
      const before = fenced ? "" : line.slice(0, line.indexOf("```"));
      if (before.trim() !== "") out.push(before.trimEnd());
      if (out.at(-1) !== CODE_WITHHELD) out.push(CODE_WITHHELD);
      if (fences % 2 === 1) fenced = !fenced;
      continue;
    }
    out.push(line);
  }
  return out;
}

function readLines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter((l) => l !== "");
}

/** The latest plan each station reported: the builder's per attempt, then the inspector's. */
function plans(runDir: string, unitId: string, inspectorStation: string): Sections["plan"] {
  const latest = (path: string) => (existsSync(path) ? readLines(path).map(parsePlanLine).filter((p): p is PlanEntry[] => p !== null).at(-1) : undefined);
  const out: NonNullable<Sections["plan"]["plans"]> = [];
  const dir = join(runDir, "attempts", unitId);
  const attempts = existsSync(dir) ? readdirSync(dir).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b) : [];
  for (const n of attempts) {
    const entries = latest(join(dir, String(n), "transcript"));
    const station = ranByOf(join(dir, String(n)), n)?.station ?? "builder";
    if (entries) out.push({ station, role: "builder", attempt_no: n, entries });
  }
  const inspector = latest(inspectorTranscriptPath(runDir, unitId));
  if (inspector) out.push({ station: inspectorStation, role: "inspector", entries: inspector });
  return out.length === 0 ? { status: "not_recorded" } : { status: "available", plans: out };
}

function transcript(runDir: string, unitId: string, inspectorStation: string): Sections["transcript"] {
  const dir = join(runDir, "attempts", unitId);
  const inspectorPath = inspectorTranscriptPath(runDir, unitId);
  const inspectorLines = existsSync(inspectorPath) ? withoutCode(readLines(inspectorPath)) : null;
  const inspector = inspectorLines ? { inspector: { station: inspectorStation, lines: inspectorLines.slice(-TRANSCRIPT_MAX_LINES), ...(inspectorLines.length > TRANSCRIPT_MAX_LINES ? { truncated: true } : {}) } } : {};
  if (!existsSync(dir)) return inspectorLines ? { status: "available", attempts: [], ...inspector } : { status: "not_recorded" };
  const attempts = readdirSync(dir)
    // An agent that crashed before writing a line still left its stderr.
    .filter((n) => /^\d+$/.test(n) && (existsSync(join(dir, n, "transcript")) || existsSync(join(dir, n, AGENT_STDERR_FILE))))
    .map(Number)
    .sort((a, b) => a - b)
    .map((n) => {
      const at = join(dir, String(n));
      const lines = existsSync(join(at, "transcript")) ? readFileSync(join(at, "transcript"), "utf8").split("\n").filter((l) => l !== "") : [];
      const stderr = readAgentStderr(at);
      const ranBy = ranByOf(at, n);
      return {
        attempt_no: n, lines: lines.slice(-TRANSCRIPT_MAX_LINES), ...(lines.length > TRANSCRIPT_MAX_LINES ? { truncated: true } : {}),
        ...(ranBy ? { ran_by: ranBy } : {}), ...(stderr ? { agent_stderr: stderr } : {}),
      };
    });
  return attempts.length === 0 && !inspectorLines ? { status: "not_recorded" } : { status: "available", attempts, ...inspector };
}

type RanBy = NonNullable<NonNullable<NonNullable<Sections["transcript"]["attempts"]>[number]["ran_by"]>>;

/** What ran an attempt, from the provenance record the loop wrote for it; undefined when there is none. */
function ranByOf(attemptDir: string, attemptNo: number): RanBy | undefined {
  const path = join(attemptDir, `provenance-attempt-${attemptNo}.json`);
  if (!existsSync(path)) return undefined;
  const p = JSON.parse(readFileSync(path, "utf8")) as Provenance;
  const model = [p.model?.name, p.model?.reasoning_effort].filter(Boolean).join(", ");
  return {
    ...(p.station ? { station: p.station } : {}),
    ...(p.agent?.id ? { agent: p.agent.id } : {}),
    ...(p.agent?.version ? { agent_version: p.agent.version } : {}),
    ...(model ? { model } : {}),
    ...(p.runner?.kind ? { runner: p.runner.kind } : {}),
    ...(p.runner?.image_digest ? { image_digest: p.runner.image_digest } : {}),
    ...(p.inputs?.permission_tier ? { permission_tier: p.inputs.permission_tier } : {}),
  };
}

function diff(consumerRoot: string, base: string | undefined, head: string | undefined, git: GitRunner): Sections["diff"] {
  if (!base || !head || /^0+$/.test(base)) return { status: "not_recorded" };
  // Revisions not in this checkout (a remote runner's worktree, a pruned branch): the diff is not recorded here.
  const d = readDiff(consumerRoot, { base, head }, git);
  if (!d) return { status: "not_recorded" };
  return { status: "available", base, head, files: [...d.files], patch: d.patch, ...(d.truncated ? { truncated: true } : {}) };
}

/** What a halt-log file says of its unit; files are written once under a unique name, so each is read once. */
interface HaltFact {
  readonly unit_id: string | undefined;
  readonly halt_id: string;
  readonly failure_mode: string;
  readonly timestamp: string;
}
const haltFacts = new Map<string, HaltFact>();

function haltFact(dir: string, file: string): HaltFact {
  const path = join(dir, file);
  let fact = haltFacts.get(path);
  if (!fact) {
    const e = parseYaml(readFileSync(path, "utf8")) as { halt_id?: string; failure_mode?: string; timestamp?: string; context?: { unit_id?: string } } | null;
    // The loop records the unit in the entry's context (cli/src/audit/halt-log-writer.ts callers).
    fact = { unit_id: e?.context?.unit_id, halt_id: e?.halt_id ?? file.replace(/\.yaml$/, ""), failure_mode: e?.failure_mode ?? "unknown", timestamp: e?.timestamp ?? "" };
    haltFacts.set(path, fact);
  }
  return fact;
}

function haltLog(consumerRoot: string, unitId: string): Sections["halt_log"] {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return { status: "not_recorded" };
  const entries = readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort().flatMap((f) => {
    const fact = haltFact(dir, f);
    return fact.unit_id === unitId ? [{ halt_id: fact.halt_id, failure_mode: fact.failure_mode, timestamp: fact.timestamp }] : [];
  });
  return entries.length === 0 ? { status: "not_recorded" } : { status: "available", entries };
}

/** A unit has an outcome to report once the certifier decided or it stopped; not while it is queued, planned, building or waiting to be certified. */
function hasOutcome(state: string, events: readonly { readonly type: string }[]): boolean {
  return state === "halted" || events.some((e) => e.type === "certify.decided");
}

export function buildUnitDetail(unitId: string, opts: UnitDetailOptions): UnitDetail | undefined {
  const unit = opts.state.units[unitId];
  if (!unit) return undefined;
  const runDir = join(runtimeDir(opts.consumerRoot), "runs", unit.run_id);
  const subject = opts.subject;
  const may = (cap: Parameters<typeof anyRoleGrants>[0], s: object = subject): boolean => anyRoleGrants(cap, opts.roles, s);
  const runEvents = opts.runEvents ?? readEventLog(runEventsPath(opts.consumerRoot, unit.run_id));
  const events = runEvents.filter((e) => e.unit_id === unitId);
  // Taken in as the read model has it: its run's intake, else its first event.
  const takenInAt = runEvents.find((e) => e.type === "intake.received")?.ts ?? events[0]?.ts;
  const t = opts.timing ?? noTiming;
  // The unit's evidence is read once for the evidence and inspection sections alike.
  let stored: ReturnType<EvidenceStore["listForUnit"]> | undefined;
  const evidenceOf = (): NonNullable<typeof stored> => (stored ??= t.time("evidence", () => new EvidenceStore({ repoRoot: opts.consumerRoot }).listForUnit(unitId)));

  const fullEvidence = may("gate_evidence");
  const gateItems = Object.entries(unit.gates ?? {}).map(([gate_id, g]) => ({ gate_id, outcome: g.outcome, ...(fullEvidence && g.evidence_id ? { evidence_id: g.evidence_id } : {}) }));
  const outcomes = outcomesReadable(opts.roles, subject);
  const gates: Sections["gates"] = !outcomes
    ? { status: "withheld" }
    : gateItems.length === 0 ? { status: "not_recorded" } : { status: "available", items: gateItems };

  let evidence: Sections["evidence"] = { status: "withheld" };
  if (fullEvidence) {
    const records = evidenceOf();
    evidence = records.length === 0 && !unit.certificate_id
      ? { status: "not_recorded" }
      : { status: "available", certificate_id: unit.certificate_id ?? null, records: records.map((r) => ({ evidence_id: r.evidence_id, gate_id: r.gate_id, outcome: r.outcome, content_hash: r.content_hash, finished_at: r.finished_at })) };
  }

  // The inspector's holdout gate: outcomes for anyone who may see gate outcomes, what was observed for full evidence readers; never a holdout test.
  let inspection: Sections["inspection"] = { status: "withheld" };
  if (outcomes) {
    const finished = events.filter((e) => e.type === "inspection.finished").at(-1)?.payload as { station: string; agent?: string; result: "written" | "failed"; drafted_criteria: boolean } | undefined;
    // The inspector's tests and its rules each have a record (ADR-070); the tests' one, else the rules', stands for the inspection.
    const records = [HOLDOUT_GATE_ID, HOLDOUT_RULE_GATE].flatMap((g) => evidenceOf().filter((r) => r.gate_id === g).slice(-1));
    const record = records[0];
    const criteria = records.flatMap((r) => (r.summary as { criteria?: { ac_id: string; outcome: GateOutcome; reason?: string; observed?: string }[] } | undefined)?.criteria ?? [])
      .map((c) => ({ ac_id: c.ac_id, outcome: c.outcome, ...(c.reason ? { reason: c.reason } : {}), ...(fullEvidence && c.observed ? { observed: c.observed } : {}) }));
    inspection = !finished && !record ? { status: "not_recorded" } : {
      status: "available",
      ...(finished ? { station: finished.station, ...(finished.agent ? { agent: finished.agent } : {}), result: finished.result, drafted_criteria: finished.drafted_criteria } : {}),
      ...(record ? { outcome: worstOutcome(records.map((r) => r.outcome)), criteria, ...(fullEvidence ? { evidence_id: record.evidence_id } : {}) } : {}),
    };
  }

  const readsTranscript = may("redacted_transcript");
  const inspectorStation = (events.filter((e) => e.type === "inspection.finished").at(-1)?.payload as { station?: string } | undefined)?.station ?? "inspector";

  const memoryEntries = events.filter((e) => e.type === "learn.delta_written").map((e) => {
    const p = e.payload as { entry_heading: string; terminal_outcome: "PASS" | "FAIL" | "HALT" };
    return { entry_heading: p.entry_heading, terminal_outcome: p.terminal_outcome, ts: e.ts };
  });

  const detail: UnitDetail = {
    schema_version: 1,
    unit_id: unitId,
    run_id: unit.run_id,
    source: opts.state.runs[unit.run_id]?.source ?? null,
    ...(opts.state.runs[unit.run_id]?.url ? { url: opts.state.runs[unit.run_id]!.url! } : {}),
    // The unit summary under the board's rule: no evidence ids, no transcript-level fields without the grant (§13.4).
    unit: unitViewFor(unit, opts.roles, subject),
    ...(opts.autoMerge !== undefined ? { merge: { auto: opts.autoMerge, branch: unitBranch(unitId) } } : {}),
    sections: {
      // What was done, the proof and what is left: outcomes for anyone who may see them, evidence ids and the agent's own words only for their readers.
      // Only once the unit has an outcome: while it works, "left for a person" would read as a failure (rehearsal 4).
      report: !outcomes ? { status: "withheld" }
        : !hasOutcome(unit.state, events) ? { status: "not_recorded" }
        : { status: "available", report: t.time("report", () => reportFor(buildReport(opts.consumerRoot, runDir, unitId, events), { evidenceIds: fullEvidence, agentSummary: readsTranscript })) },
      spec: t.time("spec", () => draftingNow(withCriterionTexts(withDraftedApproval(spec(runDir, unitId), runDir, unitId, events), runDir, unitId, runEvents), runDir, unitId, events)),
      inspection,
      // Each security gate's scan: outcomes and counts for outcome readers, findings for evidence readers.
      security: !outcomes ? { status: "withheld" } : t.time("security", () => {
        const store = new EvidenceStore({ repoRoot: opts.consumerRoot });
        return securitySection(evidenceOf(), (digest) => {
          const path = store.blobPath(digest);
          return path && existsSync(path) ? readFileSync(path, "utf8") : null;
        }, fullEvidence);
      }),
      gates,
      // One ordered story, at the transcript's level; each attempt's diff and evidence ids only for their readers.
      timeline: readsTranscript ? t.time("timeline", () => timeline({ consumerRoot: opts.consumerRoot, runDir, unitId, events, ...(takenInAt ? { takenInAt } : {}), diffs: may("diff_and_files"), evidenceIds: fullEvidence, ...(opts.git ? { git: opts.git } : {}) })) : { status: "withheld" },
      transcript: readsTranscript ? t.time("transcript", () => transcript(runDir, unitId, inspectorStation)) : { status: "withheld" },
      // What each agent was told and held to, at the transcript's level.
      instructions: readsTranscript ? t.time("instructions", () => instructions(runDir, unitId, events)) : { status: "withheld" },
      diff: may("diff_and_files") ? t.time("diff", () => diff(opts.consumerRoot, unit.revision?.base, unit.revision?.commit, opts.git ?? runGit)) : { status: "withheld" },
      evidence,
      halt_log: t.time("halt-log", () => haltLog(opts.consumerRoot, unitId)),
      // Each station's own plan, from its transcript: agent text, so at the transcript's level.
      plan: readsTranscript ? t.time("plan", () => plans(runDir, unitId, inspectorStation)) : { status: "withheld" },
      memory: memoryEntries.length === 0 ? { status: "not_recorded" } : { status: "available", entries: memoryEntries },
    },
  };
  // Audited before anything leaves: a read that cannot be recorded is not made.
  if (detail.sections.transcript.status === "available" || detail.sections.plan.status === "available" || detail.sections.instructions.status === "available" || detail.sections.timeline.status === "available" || detail.sections.report.report?.summary !== undefined) opts.audit("transcript");
  const timelineIds = (detail.sections.timeline.attempts ?? []).some((a) => a.gates.some((g) => g.evidence_id !== undefined)) || (detail.sections.report.report?.gates ?? []).some((g) => g.evidence_id !== undefined);
  if (detail.sections.evidence.status === "available" || gateItems.some((g) => "evidence_id" in g) || inspection.evidence_id !== undefined || timelineIds) opts.audit("evidence_full");
  return detail;
}

/** The commit ids a unit's page diffs: its revision, and each attempt's own commit from the provenance the loop wrote. */
function diffRangesOf(consumerRoot: string, state: FactoryState, unitId: string): ({ base: string; head: string } | { commit: string })[] {
  const unit = state.units[unitId];
  if (!unit) return [];
  const ranges: ({ base: string; head: string } | { commit: string })[] = [];
  if (unit.revision?.base && unit.revision.commit) ranges.push({ base: unit.revision.base, head: unit.revision.commit });
  const dir = join(runtimeDir(consumerRoot), "runs", unit.run_id, "attempts", unitId);
  if (!existsSync(dir)) return ranges;
  for (const n of readdirSync(dir).filter((f) => /^\d+$/.test(f))) {
    const path = join(dir, n, `provenance-attempt-${n}.json`);
    if (!existsSync(path)) continue;
    const sha = (JSON.parse(readFileSync(path, "utf8")) as Provenance).execution?.commits?.[0]?.sha;
    if (sha) ranges.push({ commit: sha });
  }
  return ranges;
}

/** Runs the unit's git reads off the event loop and keeps them, so building its page does no git of its own. */
/**
 * The page of a halted unit that is held for nothing but a signature, with
 * the roles it waits for, so its page says waiting for approval as the
 * board does. Any other unit's page is returned as is.
 */
export function withApproval(detail: UnitDetail, approval: { readonly roles: readonly string[]; readonly since: string; readonly only_sign_offs: boolean } | undefined): UnitDetail {
  const [first, ...rest] = approval?.roles ?? [];
  if (!approval?.only_sign_offs || first === undefined || detail.unit.state !== "halted") return detail;
  return { ...detail, unit: { ...detail.unit, awaiting_approval: { roles: [first, ...rest], since: approval.since } } };
}

/** The unit's page with the limit it stopped on and the amount it would be raised to, and whether this person may raise it. */
export function withLimitRaise(detail: UnitDetail, raise: { readonly key: string; readonly label: string; readonly unit: string; readonly from: number; readonly to: number } | null, may: boolean): UnitDetail {
  if (!raise || detail.unit.state !== "halted") return detail;
  return { ...detail, limit_raise: { ...raise, may } } as UnitDetail;
}

export async function warmUnitDiffs(consumerRoot: string, state: FactoryState, unitId: string, git: GitRunner = runGit): Promise<void> {
  await Promise.all(diffRangesOf(consumerRoot, state, unitId).map((r) => prefetchDiff(consumerRoot, r, git)));
}

/** A unit in one of these states has no attempt writing to its files; its page changes only when its run's events do. */
const SETTLED_STATES: ReadonlySet<string> = new Set(["certified", "released", "halted", "superseded"]);
/** Pages kept; a page can hold a transcript, so this is a few dozen, not every unit. */
const DETAIL_CACHE_MAX = 40;

/**
 * buildUnitDetail with a memory: a settled unit's page, built for
 * the same run events, viewer roles and subject, is not built again, and each
 * read is audited as it was when the page was built. A unit still working is
 * always built, since its files change between events.
 */
export function unitDetailCache(): (unitId: string, opts: UnitDetailOptions) => UnitDetail | undefined {
  const kept = new Map<string, { readonly detail: UnitDetail; readonly audits: readonly SensitiveFieldClass[] }>();
  return (unitId, opts) => {
    const unit = opts.state.units[unitId];
    const events = opts.runEvents;
    if (!unit || !events || !SETTLED_STATES.has(unit.state)) return buildUnitDetail(unitId, opts);
    const digest = createHash("sha256").update(JSON.stringify([unit, opts.roles, opts.subject, opts.autoMerge ?? null, opts.state.runs[unit.run_id] ?? null])).digest("hex");
    const key = `${opts.consumerRoot}\0${unitId}\0${events.length}\0${events.at(-1)?.event_id ?? ""}\0${digest}`;
    const hit = kept.get(key);
    if (hit) {
      for (const c of hit.audits) opts.audit(c);
      kept.delete(key);
      kept.set(key, hit);
      return hit.detail;
    }
    const audits: SensitiveFieldClass[] = [];
    const detail = buildUnitDetail(unitId, { ...opts, audit: (c) => { audits.push(c); opts.audit(c); } });
    if (detail) {
      kept.set(key, { detail, audits });
      if (kept.size > DETAIL_CACHE_MAX) kept.delete(kept.keys().next().value as string);
    }
    return detail;
  };
}
