// The end-of-run report (FR-CERT-04, design.md §9.6): what was
// done, the proof for each criterion, and what is left for a person, in
// one place. Built only from the unit's recorded events, its traceability
// report and its evidence, so the same run always gives the same report;
// it never claims more than the certificate says. The unit page shows it,
// the PR carries it as its description, the ticket as its status comment.

import { documentText, draftedFor } from "../packs/documents.ts";
import { shippedPacks } from "../packs/load.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { EvidenceStore } from "../evidence/store.ts";
import { extensions } from "../extension/registry.ts";
import { reasonWords } from "./reason-words.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { UnitDetail } from "../types/generated/unit-detail.ts";
import type { GateOutcome, UsdSource } from "../types/generated/vocabulary.ts";
import { combinedSource, usdSourceOf } from "../routing/rate-card.ts";
import { HOLDOUT_RULE_GATE, HOLDOUT_TEST_GATE, isHoldoutGate } from "../loop/proof-methods.ts";
import { readCertificates } from "../floor/records.ts";
import { controlGaps } from "./controls.ts";
import { attestationsFor } from "./attestation.ts";
import { redactText } from "../harness/redaction.ts";
import { TEST_INTEGRITY_GATE, type IntegrityFinding } from "../loop/test-integrity.ts";
import { keptInspection, type UndecidedReason } from "../loop/inspection.ts";
import { criteriaFromDescription } from "../loop/traceability.ts";

export type UnitReport = NonNullable<UnitDetail["sections"]["report"]["report"]>;
type Criterion = UnitReport["criteria"][number];

// The agent's own summary in the report: its last message, bounded.
const SUMMARY_MAX_CHARS = 4_000;

const REASON_STATUS: Readonly<Record<string, Criterion["status"]>> = {
  criterion_not_assessed: "not_assessed", criterion_no_test_report: "not_assessed", criterion_not_independent: "unproven", criterion_passes_on_base: "unproven", criterion_test_not_found: "unproven", criterion_check_fail: "failed",
  criterion_check_inconclusive: "inconclusive", criterion_check_not_run: "not_run",
};
const GATE_STATUS: Readonly<Record<GateOutcome, Criterion["status"]>> = { PASS: "proven", FAIL: "failed", INCONCLUSIVE: "inconclusive", NOT_RUN: "not_run" };

/** How a criterion is proven, in a developer's words rather than the factory's gate names. */
export function proofWords(gate: string): string {
  if (gate === HOLDOUT_TEST_GATE) return "an independent test";
  if (gate === HOLDOUT_RULE_GATE) return "an independent code rule";
  if (gate === TEST_INTEGRITY_GATE) return "no test removed or weakened";
  if (gate.startsWith("command.")) return `the project's check \`${gate.slice("command.".length)}\``;
  return `CI job \`${gate}\``;
}

// Why an independent proof decided nothing, in words a developer can act on: every reason a proof gives has its words, so none reads "could not decide".
const UNDECIDED_WHY: Readonly<Record<UndecidedReason, string>> = {
  criteria_unapproved: "the criteria were drafted for this ticket and wait for a Product Owner or an Engineering Lead to approve them (the unit's Spec & ACs tab)",
  tool_missing: "the test could not run: a program it needs is not in the sandbox",
  stack_unsupported: "the test could not run: terafactory's sandbox does not carry its language yet",
  setup_failed: "the test's setup could not run in the sandbox",
  dependency_missing: "the test could not run: a dependency the project declares is not installed in the sandbox",
  host_unreachable: "the test could not run: a host it needs could not be resolved from the sandbox",
  timed_out: "the test ran out of time",
  test_missing: "the independent test was not written",
  passes_on_base: "the test already passes before the change, so it proves nothing about it",
  no_tests_ran: "the test runner ran no test",
  not_configured: "the test is in a folder no runner runs",
  rule_invalid: "the independent code rule is not a valid rule",
  base_not_run: "the test could not be run on the code before the change, so it could not show the change made the difference",
  not_kept: "the independent proof was not kept from an earlier inspection",
  proof_broken: "the test breaks in its own setup before it checks anything",
};

// Why a criterion measured on the legacy system is not assessed: the certificate claims no measurement it does not have.
const UNMEASURED_WHY = "it is measured on the legacy system, and none is connected, so the certificate makes no performance claim; connect the system it runs on to measure it";

/** Each criterion's text ("Given …, when …, then …"): from those approved at intake, else those the inspector drafted. */
export function criterionTexts(runDir: string, unitId: string, events: readonly EventEnvelope[]): Map<string, string> {
  const out = new Map<string, string>();
  const say = (c: { ac_id: string; given: string; when: string; then: string }): void => void out.set(c.ac_id, `Given ${c.given}, when ${c.when}, then ${c.then}`);
  for (const e of events.filter((x) => x.type === "intake.criteria_approved")) {
    const lines = ((e.payload as { criteria?: { line?: string }[] }).criteria ?? []).map((c) => c.line ?? "").join("\n");
    for (const c of criteriaFromDescription(lines) ?? []) say(c);
  }
  const inspection = keptInspection(runDir, unitId);
  if (inspection?.kind === "written") for (const c of inspection.criteria) if (!out.has(c.ac_id)) say(c);
  return out;
}

/** The agent's last message in its last builder attempt's transcript: its own account of the change. */
function agentSummary(runDir: string, unitId: string, lastAttempt: number | undefined): string | undefined {
  if (lastAttempt === undefined) return undefined;
  const path = join(runDir, "attempts", unitId, String(lastAttempt), "transcript");
  if (!existsSync(path)) return undefined;
  const lines = readFileSync(path, "utf8").split("\n");
  const start = lines.map((l) => l.startsWith("[agent] ")).lastIndexOf(true);
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("["));
  const text = [lines[start]!.slice("[agent] ".length), ...(end < 0 ? rest : rest.slice(0, end))].join("\n").trim();
  return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS - 1)}…` : text;
}

/**
 * The unit's report. `events` are the unit's own, oldest first. Throws
 * nothing for a unit that has not finished: its report says what is known.
 */
export function buildReport(consumerRoot: string, runDir: string, unitId: string, events: readonly EventEnvelope[]): UnitReport {
  const gates = new Map<string, { outcome: GateOutcome; evidence_id: string }>();
  let decided: Record<string, unknown> | undefined;
  let halted: Record<string, unknown> | undefined;
  let prUrl: string | undefined;
  let attempts = 0;
  let lastAttempt: number | undefined;
  let durationMs = 0;
  let tokens = 0;
  let usd = 0;
  const sources: (UsdSource | null)[] = [];
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    if (e.type === "gate.finished") gates.set(p.gate_id as string, { outcome: p.outcome as GateOutcome, evidence_id: p.evidence_id as string });
    else if (e.type === "gate.invalidated" && gates.get(p.gate_id as string)?.evidence_id === p.evidence_id) gates.delete(p.gate_id as string);
    else if (e.type === "certify.decided") decided = p;
    else if (e.type === "unit.halted") halted = p;
    else if (e.type === "unit.state_changed" && p.to !== "halted") halted = undefined;
    else if (e.type === "unit.pr_opened" && typeof p.pr_url === "string") prUrl = p.pr_url;
    else if (e.type === "attempt.finished") {
      attempts += 1;
      lastAttempt = e.attempt_no ?? attempts;
      durationMs += typeof p.duration_ms === "number" ? p.duration_ms : 0;
      const cost = p.cost as { tokens_in?: number; tokens_out?: number; usd?: number; usd_reported?: boolean; usd_source?: UsdSource } | undefined;
      tokens += (cost?.tokens_in ?? 0) + (cost?.tokens_out ?? 0);
      usd += cost?.usd ?? 0;
      sources.push(usdSourceOf(cost));
    }
  }

  const reasons = ((decided?.reasons as { kind: string; gate_id?: string; ac_id?: string }[] | undefined) ?? []);
  // The holdout gates' records carry each criterion's outcome: the inspector's tests and its rules (ADR-070).
  const stored = new EvidenceStore({ repoRoot: consumerRoot }).listForUnit(unitId);
  const holdoutRecords = [HOLDOUT_TEST_GATE, HOLDOUT_RULE_GATE].flatMap((g) => stored.filter((r) => r.gate_id === g).slice(-1));
  const holdoutCriteria = holdoutRecords.flatMap((r) => (r.summary as { criteria?: { ac_id: string; outcome: GateOutcome; kept?: boolean; reason?: string }[] } | undefined)?.criteria ?? []);
  const undecided = new Map(holdoutCriteria.flatMap((c) => (c.outcome !== "PASS" && c.reason ? [[c.ac_id, UNDECIDED_WHY[c.reason as UndecidedReason] ?? "the independent proof could not decide"] as const] : [])));
  const texts = criterionTexts(runDir, unitId, events);
  const holdout = new Map(holdoutCriteria.map((c) => [c.ac_id, c.outcome]));
  const kept = new Set(holdoutCriteria.filter((c) => c.kept === true && c.outcome === "PASS").map((c) => c.ac_id));
  const tracePath = join(runDir, "traceability", `${unitId}.yaml`);
  const entries = existsSync(tracePath)
    ? ((parseYaml(readFileSync(tracePath, "utf8")) as { entries?: { ac_id: string; priority: Criterion["priority"]; check: string; check_ref?: string; status: string; reason?: string }[] }).entries ?? [])
    : [];
  const criteria: Criterion[] = entries.map((c) => {
    const reason = reasons.find((r) => r.ac_id === c.ac_id);
    const gate = gates.get(c.check);
    // A holdout gate fails as a whole when any criterion does; each criterion stands on its own outcome in its record.
    const outcome = isHoldoutGate(c.check) && holdout.has(c.ac_id) ? holdout.get(c.ac_id)! : gate?.outcome;
    const judged: Criterion["status"] = c.status === "not_assessed" ? "not_assessed" : reason ? REASON_STATUS[reason.kind] ?? "unproven" : outcome ? GATE_STATUS[outcome] : "not_run";
    const status = judged === "proven" && kept.has(c.ac_id) ? "kept" : judged;
    return {
      ac_id: c.ac_id, priority: c.priority, check: c.check, ...(c.check_ref && !isHoldoutGate(c.check) ? { test: c.check_ref } : {}), status,
      ...(gate ? { evidence_id: gate.evidence_id } : {}), ...(holdout.has(c.ac_id) ? { holdout: holdout.get(c.ac_id)! } : {}),
      ...(texts.has(c.ac_id) ? { text: redactText(texts.get(c.ac_id)!) } : {}), ...(undecided.has(c.ac_id) ? { why: undecided.get(c.ac_id)! } : c.reason === "legacy_runtime_unconnected" ? { why: UNMEASURED_WHY } : {}),
    };
  });

  const left: UnitReport["left"] = [];
  // Held for nothing but a person's signature: it waits, it is not stopped, and the recoveries are not what it needs.
  const signOffOnly = halted !== undefined && halted.halt_code === "not_certified" && reasons.length > 0 && reasons.every((r) => r.kind === "control_not_proven");
  if (halted) left.push({ kind: "halt", text: signOffOnly ? "Held on a control that a named role signs: every check passed, and each control below that is not proven names that role." : `Stopped: ${String(halted.halt_code)}. Recovery: ${(halted.recovery_actions as string[]).join(" or ")}.` });
  for (const c of criteria) {
    if (c.status !== "proven" && c.status !== "kept") left.push({ kind: "criterion", text: `${c.ac_id} (${c.priority}): ${c.status.replace("_", " ")}${c.test ? `, named test "${c.test}"` : ""}` });
    if (c.holdout !== undefined && c.holdout !== "PASS") left.push({ kind: "criterion", text: `${c.ac_id}: its independent ${c.check === HOLDOUT_RULE_GATE ? "code rule" : "test"} ${c.holdout === "FAIL" ? "failed" : c.holdout === "INCONCLUSIVE" ? "decided nothing" : "did not run"}${undecided.has(c.ac_id) ? `: ${undecided.get(c.ac_id)}` : ""}` });
  }
  // A holdout gate's own outcome is each criterion's, already said above; another check is said once, in words.
  for (const [gate_id, g] of [...gates].sort(([a], [b]) => a.localeCompare(b))) if (!isHoldoutGate(gate_id) && (g.outcome === "NOT_RUN" || g.outcome === "INCONCLUSIVE")) left.push({ kind: "gate", text: `${proofWords(gate_id)}: ${g.outcome === "NOT_RUN" ? "did not run" : "decided nothing"}` });
  // A control not proven is listed once, with its own gaps, below.
  for (const r of reasons) if (!r.ac_id && r.kind !== "control_not_proven" && !(r.gate_id && gates.has(r.gate_id))) left.push({ kind: "reason", text: r.gate_id ? `${r.gate_id}: ${reasonWords(r.kind)}` : `Not certified: ${reasonWords(r.kind)}` });

  // Each pack control as the unit's certificate sealed it: evidence for it, never a claim of compliance.
  const certificateId = typeof decided?.certificate_id === "string" ? decided.certificate_id : null;
  const sealed = certificateId ? readCertificates(consumerRoot).valid.find((c) => c.certificate.certificate_id === certificateId)?.certificate : undefined;
  // When each sign-off was given and what the person said, from their own attestation records.
  const signedRecords = new Map(sealed ? attestationsFor(consumerRoot, { commit: sealed.subject.commit, tree: sealed.subject.tree }).map((a) => [a.attestation_id, a] as const) : []);
  const controls: NonNullable<UnitReport["controls"]> = (sealed?.controls ?? []).map((c) => ({
    control_id: c.control_id, framework: c.framework, coverage: c.coverage,
    gaps: controlGaps(c),
    ...(c.scope ? { scope: [...c.scope.paths] } : {}),
    // A control that does not apply asks nobody to sign (ADR-075).
    sign: c.coverage === "NOT_APPLICABLE" ? [] : c.attestations.map((a) => {
      const record = a.attestation_id ? signedRecords.get(a.attestation_id) : undefined;
      return { rule_id: a.rule_id, role: a.role, ...(a.by ? { by: a.by } : {}), ...(record ? { at: record.at, ...(record.note ? { note: redactText(record.note) } : {}) } : {}) };
    }),
  }));
  for (const c of controls) if (c.coverage === "NOT_PROVEN") left.push({ kind: "control", text: `\`${c.control_id}\`: ${c.gaps.join("; ")}` });

  // Tests removed because a criterion asks for it, as the builder explained them: shown, never hidden.
  const integrity = stored.filter((r) => r.gate_id === TEST_INTEGRITY_GATE).at(-1);
  const integrityFindings = (integrity?.summary as { findings?: IntegrityFinding[] } | undefined)?.findings ?? [];
  const removals = integrityFindings.flatMap((f) => (f.kind === "explained" ? [{ file: f.file, criterion: f.criterion, why: f.why }] : []));
  // Tests that kept their names but none of their assertions: for the person who signs to read, never hidden.
  for (const f of integrityFindings) if (f.kind === "test_cases_rewritten") left.push({ kind: "review", text: `\`${f.file}\`: ${f.tests.length === 1 ? "a test keeps its name" : `${f.tests.length} tests keep their names`} but none of the assertions ${f.tests.length === 1 ? "it" : "they"} had (${f.tests.join(", ")}); read ${f.tests.length === 1 ? "it" : "them"} before signing` });

  // What an extension adds to the report (an impact section, for one), from the same evidence.
  const added = extensions.reportFields(stored);

  const summary = agentSummary(runDir, unitId, lastAttempt);
  // Dollars are a total only when every attempt's are known.
  const usdSource = combinedSource(sources);
  return {
    unit_id: unitId,
    verdict: (decided?.verdict as UnitReport["verdict"]) ?? null,
    ...(typeof decided?.assurance === "string" ? { assurance: decided.assurance } : {}),
    signed: decided?.signed === true,
    certificate_id: (decided?.certificate_id as string | null | undefined) ?? null,
    ...(summary ? { summary } : {}),
    criteria,
    ...(controls.length > 0 ? { controls } : {}),
    ...(sealed && draftsFor(consumerRoot, sealed.subject.commit).length > 0 ? { documents: draftsFor(consumerRoot, sealed.subject.commit) } : {}),
    ...(removals.length > 0 ? { removals } : {}),
    ...added,
    // A legacy slice's equivalence as its certificate sealed it.
    ...(sealed?.equivalence ? { equivalence: { layers: sealed.equivalence.layers.map((l) => ({ layer: l.layer, outcome: l.outcome })), runs: sealed.equivalence.runs.map((r) => ({ ...r })) } } : {}),
    // What the change was measured to cost on the legacy platform, as its certificate sealed it.
    ...(sealed?.measurements ? { measurements: sealed.measurements.map((m) => ({ job: m.job, metric: m.metric, runs: m.runs, required_runs: m.required_runs, before: m.before, after: m.after, outcome: m.outcome })) } : {}),
    gates: [...gates].sort(([a], [b]) => a.localeCompare(b)).map(([gate_id, g]) => ({ gate_id, outcome: g.outcome, evidence_id: g.evidence_id })),
    attempts,
    duration_ms: durationMs,
    tokens,
    ...(usdSource ? { usd: Math.round(usd * 1e6) / 1e6, usd_source: usdSource } : {}),
    left,
    ...(prUrl ? { pr_url: prUrl } : {}),
  };
}

/** The kept documents drafted for `commit` by any of terafactory's packs (ADR-099 D5), for the risk owner to read before signing. */
function draftsFor(consumerRoot: string, commit: string): NonNullable<UnitReport["documents"]> {
  return shippedPacks().flatMap((m) => (m.documents ?? []).flatMap((d) => {
    const v = draftedFor(consumerRoot, m.id, d.id, commit);
    return v ? [{ pack: m.id, document: d.id, title: d.title, version: v.version, by: v.by, summary: v.summary, ...(v.confirmed ? { confirmed_by: v.confirmed.by } : {}), text: documentText(consumerRoot, m.id, d.id, v.version) }] : [];
  }));
}

/** The report for one audience: without evidence ids, or without the agent's own words, as that audience's rule says. */
export function reportFor(report: UnitReport, opts: { readonly evidenceIds: boolean; readonly agentSummary: boolean }): UnitReport {
  const { summary, ...rest } = report;
  return {
    ...rest,
    ...(opts.agentSummary && summary !== undefined ? { summary } : {}),
    ...(report.impact ? { impact: opts.evidenceIds ? report.impact : (({ evidence_id: _id, ...i }) => i)(report.impact) } : {}),
    criteria: report.criteria.map(({ evidence_id, ...c }) => (opts.evidenceIds && evidence_id ? { ...c, evidence_id } : c)),
    gates: report.gates.map(({ evidence_id, ...g }) => (opts.evidenceIds && evidence_id ? { ...g, evidence_id } : g)),
  };
}

const STATUS_WORD: Readonly<Record<Criterion["status"], string>> = {
  proven: "proven", kept: "kept (held before and after the change)", failed: "failed", not_assessed: "not assessed", unproven: "its named test was not found", not_run: "not run", inconclusive: "inconclusive",
};

/** The one-line verdict: exactly what the certificate says, or that there is none. */
export function reportHeadline(r: UnitReport): string {
  if (r.verdict === "CERTIFIED") return `Certified${r.assurance ? `, ${r.assurance}` : ""}${r.signed ? ", signed" : ", unsigned"}. Certified is not a release decision.`;
  if (r.verdict) return `Not certified: ${r.verdict}.`;
  return "No certificate yet.";
}

/** The report as Markdown, for the PR description and the ticket's status comment. */
export function renderReportMarkdown(r: UnitReport, links: { readonly floorUrl?: string } = {}): string {
  const lines = [`### terafactory report: ${r.unit_id}`, "", `**${reportHeadline(r)}**`, ""];
  if (r.summary) lines.push("**What the agent did** (its own words)", "", ...r.summary.split("\n").map((l) => `> ${l}`), "");
  if (r.criteria.length > 0) {
    lines.push("| Criterion | Priority | Proven by | Result |", "| --- | --- | --- | --- |");
    const cell = (t: string): string => t.replace(/\|/g, "\\|").replace(/\s+/g, " ");
    for (const c of r.criteria) lines.push(`| **${c.ac_id}**${c.text ? ` ${cell(c.text)}` : ""} | ${c.priority} | ${c.test ? `test \`${c.test}\` in ${proofWords(c.check)}` : proofWords(c.check)} | ${STATUS_WORD[c.status]}${c.why ? `: ${cell(c.why)}` : ""}${c.evidence_id ? ` (evidence \`${c.evidence_id}\`)` : ""} |`);
    lines.push("");
  }
  if (r.gates.length > 0) lines.push(`Checks: ${r.gates.map((g) => `${proofWords(g.gate_id)} ${g.outcome === "PASS" ? "passed" : g.outcome === "FAIL" ? "failed" : g.outcome === "NOT_RUN" ? "did not run" : "decided nothing"}`).join("; ")}.`, "");
  for (const m of extensions.reportMarkdown(r)) lines.push(m, "");
  if (r.removals && r.removals.length > 0) lines.push("**Tests removed because a criterion asks for it:**", ...r.removals.map((x) => `- \`${x.file}\` (${x.criterion}): ${x.why}`), "");
  const spend = r.usd !== undefined ? `$${r.usd.toFixed(2)}${r.usd_source === "rate_card" ? " (priced from the rate card)" : ""}` : `${r.tokens.toLocaleString("en-US")} tokens`;
  lines.push(`${r.attempts} ${r.attempts === 1 ? "attempt" : "attempts"}, ${Math.round(r.duration_ms / 1000)} s, ${spend}.`, "");
  lines.push(r.left.length === 0 ? "**Left for a person:** nothing." : "**Left for a person:**", ...r.left.map((l) => `- ${l.text}`));
  if (links.floorUrl) lines.push("", `Full session: ${links.floorUrl}`);
  return lines.join("\n");
}
