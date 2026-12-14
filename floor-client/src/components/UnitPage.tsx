// One unit, at /units/<unit_id> (docs/design.md §13.6-§13.7, PRD §8.2
// card detail tabs). The nine sections come from the server already
// gated per role; this page only says why a section is empty.

import { OpenPr } from "./OpenPr.tsx";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { UnitDetail } from "../../../cli/src/types/generated/unit-detail.ts";
import { agentAloneText, agentName, approvalText, haltText, recoveryLabel, spentText, waitingFull } from "../board.ts";
import type { FactoryState } from "../../../cli/src/types/generated/factory-state.ts";
import { AgentBadge, TicketKey } from "./Board.tsx";
import { Link } from "./Link.tsx";
import { reportSections, type ReportInfo } from "../pages.ts";
import { ExportControl } from "./ExportControl.tsx";
import type { Me } from "../api.ts";
import { ActionButton, NOTHING_ALLOWED, PAUSED_REASON, RecoveryControls, type Allowed } from "./Controls.tsx";
import { reasonWords } from "../../../cli/src/certify/reason-words.ts";
import { questionCategoryTitle } from "../../../cli/src/loop/question-category.ts";

export const TABS = [
  ["spec", "Spec & ACs"], ["timeline", "Timeline"], ["gates", "Gates"], ["inspection", "Inspection"], ["security", "Security"], ["transcript", "Transcript"], ["instructions", "Instructions"], ["diff", "Diff"],
  ["evidence", "Evidence"], ["halt_log", "Halt log"], ["plan", "Plan"], ["memory", "Memory"],
] as const;
export type TabId = (typeof TABS)[number][0];

const STATE_WORD: Readonly<Record<string, string>> = {
  queued: "In backlog", planned: "Planned", building: "Building", verifying: "Testing", certified: "Certified",
  releasing: "Releasing", released: "Released", halted: "Stopped", superseded: "Superseded",
};
const OUTCOME_WORD = { PASS: "Passed", FAIL: "Failed", INCONCLUSIVE: "Unclear", NOT_RUN: "Not run" } as const;

/** A merge outside the factory in words: who, and whether the work was certified when it merged. */
export function mergedText(m: NonNullable<UnitDetail["unit"]["merged"]>): string {
  const how = `Merged outside the factory${m.by ? ` by ${m.by}` : ""}${m.pr_number ? ` (pull request #${m.pr_number})` : ""}`;
  return m.certified ? `${how}, after it was certified.` : `${how}, without a certificate. It is on the default branch but was never certified; its checks and certificate say why.`;
}
const HOLDOUT_REASON: Readonly<Record<string, string>> = { test_missing: "the inspector wrote no test for it", not_configured: "no test command is set", timed_out: "the test ran out of time" };

type Scan = NonNullable<NonNullable<UnitDetail["sections"]["security"]>["scanners"]>[number];
const SCAN_TITLE: Readonly<Record<string, string>> = { "security.sast": "Code scanning", "security.secrets": "Secret scanning", "security.deps": "Dependency scanning" };
const FINDING_STATE: Readonly<Record<string, string>> = { introduced: "New in this change", preexisting: "Already on the base", excepted: "Let stand", fixed: "Fixed" };

/** One security gate's scan on a ticket: what it judged, and each finding for those who may read evidence. */
function SecurityScan({ scan, unitId, except }: { scan: Scan; unitId: string; except?: { readonly paused: boolean; readonly onDone?: () => void } }): JSX.Element {
  // As old as it was when the change was scanned: measured against the reader's clock, every scan would look staler each day.
  const age = scan.db?.updated_at ? Math.floor(((scan.db.scanned_at ? Date.parse(scan.db.scanned_at) : Date.now()) - Date.parse(scan.db.updated_at)) / 3_600_000) : null;
  return (
    <section class="security-scan" aria-labelledby={`scan-${scan.gate_id}`}>
      <h3 id={`scan-${scan.gate_id}`}>
        <span class={`check check--${scan.outcome.toLowerCase()}`} aria-hidden="true">{{ PASS: "✓", FAIL: "✕", INCONCLUSIVE: "?", NOT_RUN: "" }[scan.outcome]}</span>
        {`${SCAN_TITLE[scan.gate_id] ?? scan.gate_id}: ${OUTCOME_WORD[scan.outcome].toLowerCase()}`}
      </h3>
      <p class="section-lead">
        {`${scan.versions ? Object.entries(scan.versions).map(([tool, version]) => `${tool} ${version}`).join(", ") : scan.tool}${scan.account === "client" ? ", on your own account" : scan.account === "platform" ? ", on terafactory's account" : ""}. `}
        {`${scan.introduced} new in this change, ${scan.preexisting} already on the base${scan.fixed > 0 ? `, ${scan.fixed} the change fixed` : ""}${scan.fail_at ? `; it fails at ${scan.fail_at} and above` : ""}.`}
        {age !== null ? ` Its vulnerability database is ${age} hours old${scan.db?.update_failed ? " (updating it failed)" : ""}.` : ""}
      </p>
      {scan.detail && <p class="notice">{scan.detail}</p>}
      {(scan.not_run ?? []).length > 0 && <p class="notice notice--wait">{`Not run here: ${(scan.not_run ?? []).map((n) => `${n.tool} (${n.reason.replace(/_/g, " ")})`).join(", ")}.`}</p>}
      {(scan.excepted ?? []).length > 0 && <ul class="security-scan__excepted">{(scan.excepted ?? []).map((e) => <li key={e.fingerprint}>{`${e.rule} in ${e.file}, let stand by ${e.by}: ${e.reason}`}</li>)}</ul>}
      {scan.findings === undefined
        ? <p class="empty-note">Each finding is shown to those who may read the evidence.</p>
        : scan.findings.length === 0 ? <p class="empty-note">No finding.</p>
        : <table class="detail-table">
            <thead><tr><th scope="col">Where</th><th scope="col">Severity</th><th scope="col">Finding</th><th scope="col">State</th></tr></thead>
            <tbody>{scan.findings.map((f) => (
              <tr key={`${f.fingerprint}-${f.state}`}>
                <td class="mono">{f.package ? `${f.file}: ${f.package}${f.version ? `@${f.version}` : ""}` : `${f.file}${f.line ? `:${f.line}` : ""}`}</td>
                <td>{f.severity}</td>
                <td><span class="mono">{`${f.tool}/${f.rule}`}</span><div>{f.message}{f.fixed_version ? ` Fixed in ${f.fixed_version}.` : ""}</div></td>
                <td>{f.state === "fixed" && f.fixed_in_attempt ? `Fixed in attempt ${f.fixed_in_attempt}` : FINDING_STATE[f.state]}{f.state === "introduced" && except && <LetStand unitId={unitId} gateId={scan.gate_id} finding={f} except={except} />}</td>
              </tr>
            ))}</tbody>
          </table>}
    </section>
  );
}

/** Lets one finding stand, with a reason: policy, so only an Engineering Lead sees it. */
function LetStand({ unitId, gateId, finding, except }: { unitId: string; gateId: string; finding: { readonly fingerprint: string; readonly rule: string; readonly file: string }; except: { readonly paused: boolean; readonly onDone?: () => void } }): JSX.Element {
  const [reason, setReason] = useState("");
  return (
    <details class="let-stand">
      <summary>Let it stand</summary>
      <label for={`let-stand-${finding.fingerprint}`}>Why it may stand</label>
      <input id={`let-stand-${finding.fingerprint}`} class="text-input" value={reason} maxLength={1000} placeholder="A false positive, or a risk accepted" onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
      {reason.trim() !== "" && <ActionButton label="Let it stand" confirm={`Let ${finding.rule} in ${finding.file} stand for this project until its code changes`} request={{ kind: "security-exception", unit_id: unitId, gate_id: gateId, fingerprint: finding.fingerprint, reason: reason.trim() }} paused={except.paused} {...(except.onDone ? { onDone: except.onDone } : {})} />}
    </details>
  );
}

function Empty({ status }: { status: "withheld" | "not_recorded" }): JSX.Element {
  return status === "withheld"
    ? <p class="empty-note">Hidden for your role.</p>
    : <p class="empty-note">Not recorded yet.</p>;
}

/** How a criterion is proven, in a developer's words rather than a gate id (ADR-095). */
const proofLabel = (gate: string): string => gate === "holdout.acceptance" ? "Independent test" : gate === "holdout.rule" ? "Independent code rule" : gate.startsWith("command.") ? `Check ${gate.slice("command.".length)}` : gate === "NOT_ASSESSED" ? "Nothing proves it yet" : `CI job ${gate}`;

function Section({ id, detail, open = () => undefined, approve, except }: { id: TabId; detail: UnitDetail; /** Shows another tab at one of its entries (the timeline opens an evidence record). */ open?: (tab: TabId, anchor: string) => void; /** May approve criteria the inspector drafted, and what follows. */ approve?: { readonly paused: boolean; readonly onDone?: () => void }; /** May let a security finding stand, and what follows. */ except?: { readonly paused: boolean; readonly onDone?: () => void } }): JSX.Element {
  const s = detail.sections;
  switch (id) {
    case "spec":
      if (s.spec.status !== "available") return <Empty status={s.spec.status} />;
      return (
        <>
          {s.spec.description && <pre class="ticket-text">{s.spec.description}</pre>}
          {(s.spec.criteria ?? []).length === 0
            ? s.spec.inspector_drafting
              ? <p class="section-lead" role="status">The ticket states no acceptance criteria, so the inspector is drafting them from the ticket now, while the builder starts. They show here once written, usually within a few minutes.</p>
              : <p class="section-lead">The ticket states no acceptance criteria. Write them in the ticket as lines like <code>AC-1: given …, when …, then … (check: command.&lt;check&gt;::test name)</code>, or let the inspector draft them when every change is inspected.</p>
            : <p class="section-lead">{`${Math.round((s.spec.coverage ?? 0) * 100)}% of must-have criteria are covered by a check.`}</p>}
          {s.spec.drafted_approval && (s.spec.drafted_approval.approved_by
            ? <p class="notice">{`The ticket stated no acceptance criteria; the inspector drafted these, and ${s.spec.drafted_approval.approved_by} approved them.`}</p>
            : <div class="notice notice--wait" role="status">
                <p>The ticket stated no acceptance criteria, so the inspector drafted these. They are checked and shown, but decide nothing until a Product Owner or an Engineering Lead approves them.</p>
                {approve && <ActionButton label="Approve the drafted criteria" confirm={`Approve the criteria the inspector drafted for ${detail.unit_id}: they then decide whether the change is certified`} request={{ kind: "approve-criteria", unit_id: detail.unit_id }} paused={approve.paused} {...(approve.onDone ? { onDone: approve.onDone } : {})} />}
              </div>)}
          {(s.spec.criteria ?? []).length > 0 && <table class="detail-table">
            <thead><tr><th scope="col">Criterion</th><th scope="col">Priority</th><th scope="col">Proven by</th><th scope="col">Test</th><th scope="col">Status</th></tr></thead>
            <tbody>{(s.spec.criteria ?? []).map((c) => <tr key={c.ac_id}><td><strong>{c.ac_id}</strong>{c.drafted_by && <span class="chip">Drafted by inspector</span>}{c.text && <div class="criterion__text">{c.text}</div>}</td><td>{c.priority}</td><td>{proofLabel(c.check.split("::")[0]!)}</td><td class="mono">{c.check.startsWith("holdout.") ? "written by the inspector" : c.check_ref ?? c.check.split("::")[1] ?? "Whole check"}</td><td>{c.status === "covered" ? "Covered" : "Not assessed"}</td></tr>)}</tbody>
          </table>}
        </>
      );
    case "gates":
      if (s.gates.status !== "available") return <Empty status={s.gates.status} />;
      return (
        <ul class="gate-list">
          {(s.gates.items ?? []).map((g) => (
            <li key={g.gate_id}>
              <span class={`check check--${g.outcome.toLowerCase()}`} aria-hidden="true">{{ PASS: "✓", FAIL: "✕", INCONCLUSIVE: "?", NOT_RUN: "" }[g.outcome]}</span>
              <span class="gate-list__name">{g.gate_id}</span>
              <span>{OUTCOME_WORD[g.outcome]}</span>
              {g.evidence_id && <span class="mono muted">{g.evidence_id}</span>}
            </li>
          ))}
        </ul>
      );
    case "inspection": {
      const i = s.inspection;
      if (i.status !== "available") return i.status === "not_recorded" ? <p class="empty-note">No inspector station worked this unit.</p> : <Empty status={i.status} />;
      return (
        <>
          <p class="section-lead">
            {i.agent ? <span class="card__agent"><AgentBadge agent={i.agent} />{`${i.agent} inspected this unit`}</span> : "An inspector station worked this unit"}
            {i.result === "failed" ? ". Its session did not finish, so its tests did not run." : i.outcome ? `. Holdout tests: ${OUTCOME_WORD[i.outcome].toLowerCase()}.` : ". Its tests run when the builder's attempt is checked."}
            {i.drafted_criteria ? " The ticket stated no criteria; the inspector drafted them (see Spec & ACs)." : ""}
          </p>
          {(i.criteria ?? []).length > 0 && <table class="detail-table">
            <thead><tr><th scope="col">Criterion</th><th scope="col">Result</th><th scope="col">What was observed</th></tr></thead>
            <tbody>{(i.criteria ?? []).map((c) => <tr key={c.ac_id}><td class="mono">{c.ac_id}</td><td>{OUTCOME_WORD[c.outcome]}{c.reason ? ` (${HOLDOUT_REASON[c.reason] ?? c.reason})` : ""}</td><td>{c.observed ? <pre class="transcript">{c.observed}</pre> : <span class="muted">{c.outcome === "FAIL" ? "Hidden for your role" : "Nothing to show"}</span>}</td></tr>)}</tbody>
          </table>}
          {i.evidence_id && <p class="mono muted">{i.evidence_id}</p>}
          <p class="empty-note">The inspector's tests themselves are never shown here: the builder must not see them.</p>
        </>
      );
    }
    case "security": {
      const sec = s.security;
      if (!sec || sec.status === "not_recorded") return <p class="empty-note">No security scanner is required for this project. Choose one in Settings, Security.</p>;
      if (sec.status === "withheld") return <Empty status="withheld" />;
      return <>{(sec.scanners ?? []).map((sc) => <SecurityScan key={sc.gate_id} scan={sc} unitId={detail.unit_id} {...(except ? { except } : {})} />)}</>;
    }
    case "transcript":
      if (s.transcript.status !== "available") return <Empty status={s.transcript.status} />;
      return (
        <>
          {(s.transcript.attempts ?? []).map((a, i, all) => (
            <details key={a.attempt_no} open={i === all.length - 1}>
              <summary>{`Attempt ${a.attempt_no}`}{a.truncated ? " (latest lines only)" : ""}</summary>
              {a.ran_by && <RanBy ranBy={a.ran_by} />}
              {a.lines.length > 0 ? <TranscriptLines lines={a.lines} /> : <p class="muted">The agent wrote nothing to the transcript.</p>}
              {a.agent_stderr && (
                <details class="agent-stderr">
                  <summary>{`The agent's own output (${a.agent_stderr.length} ${a.agent_stderr.length === 1 ? "line" : "lines"})`}</summary>
                  <pre class="transcript">{a.agent_stderr.join("\n")}</pre>
                </details>
              )}
            </details>
          ))}
          {s.transcript.inspector && (
            <details open={(s.transcript.attempts ?? []).length === 0}>
              <summary>{`Inspector (${s.transcript.inspector.station})`}{s.transcript.inspector.truncated ? " (latest lines only)" : ""}</summary>
              <p class="muted">Its tests stay hidden: code it wrote or quoted is withheld here.</p>
              <TranscriptLines lines={s.transcript.inspector.lines} />
            </details>
          )}
        </>
      );
    case "timeline":
      if (s.timeline.status !== "available") return <Empty status={s.timeline.status} />;
      return <Timeline timeline={s.timeline} open={open} />;
    case "instructions":
      if (s.instructions.status !== "available") return <Empty status={s.instructions.status} />;
      return (
        <>
          <p class="muted">What terafactory told each agent, exactly as it received it, and what it held the session to.</p>
          {(s.instructions.attempts ?? []).map((a, i, all) => <InstructionsFor key={`${a.role}-${a.attempt_no ?? 0}`} attempt={a} open={i === all.length - 1} />)}
        </>
      );
    case "diff":
      if (s.diff.status !== "available") return <Empty status={s.diff.status} />;
      return (
        <>
          <p class="section-lead mono">{`${s.diff.base} → ${s.diff.head}`}</p>
          <table class="detail-table">
            <thead><tr><th scope="col">File</th><th scope="col">Added</th><th scope="col">Removed</th></tr></thead>
            <tbody>{(s.diff.files ?? []).map((f) => <tr key={f.path}><td class="mono">{f.path}</td><td>{f.added ?? "binary"}</td><td>{f.removed ?? "binary"}</td></tr>)}</tbody>
          </table>
          <pre class="diff">{(s.diff.patch ?? "").split("\n").map((l, i) => <span key={i} class={l.startsWith("+") && !l.startsWith("+++") ? "diff__add" : l.startsWith("-") && !l.startsWith("---") ? "diff__del" : ""}>{`${l}\n`}</span>)}</pre>
          {s.diff.truncated && <p class="empty-note">The patch is longer than the page shows; the file list is complete.</p>}
        </>
      );
    case "evidence":
      if (s.evidence.status !== "available") return <Empty status={s.evidence.status} />;
      return (
        <>
          <p class="section-lead">{s.evidence.certificate_id ? <>Certificate <Link class="mono" href={`/records/${encodeURIComponent(s.evidence.certificate_id)}`}>{s.evidence.certificate_id}</Link></> : "No certificate yet."}</p>
          <table class="detail-table">
            <thead><tr><th scope="col">Evidence</th><th scope="col">Gate</th><th scope="col">Outcome</th><th scope="col">Content hash</th></tr></thead>
            <tbody>{(s.evidence.records ?? []).map((r) => <tr key={r.evidence_id} id={`evidence-${r.evidence_id}`}><td class="mono">{r.evidence_id}</td><td>{r.gate_id}</td><td>{OUTCOME_WORD[r.outcome]}</td><td class="mono muted">{r.content_hash.slice(0, 19)}</td></tr>)}</tbody>
          </table>
        </>
      );
    case "halt_log":
      if (s.halt_log.status !== "available") return <Empty status={s.halt_log.status} />;
      return (
        <table class="detail-table">
          <thead><tr><th scope="col">When</th><th scope="col">Failure mode</th><th scope="col">Entry</th></tr></thead>
          <tbody>{(s.halt_log.entries ?? []).map((e) => <tr key={e.halt_id}><td>{e.timestamp}</td><td class="mono">{e.failure_mode}</td><td class="mono muted">{e.halt_id}</td></tr>)}</tbody>
        </table>
      );
    case "plan":
      if (s.plan.status !== "available") return <Empty status={s.plan.status} />;
      return (
        <>
          <p class="muted">Each agent's own plan, as it reported it. Shown, never approved: the checks and the certificate decide.</p>
          {(s.plan.plans ?? []).map((p, i, all) => <PlanChecklist key={`${p.station}-${p.attempt_no ?? "i"}`} plan={p} open={i === all.length - 1 || p.role === "inspector"} />)}
        </>
      );
    case "memory":
      if (s.memory.status !== "available") return <Empty status={s.memory.status} />;
      return <ul class="memory-list">{(s.memory.entries ?? []).map((m) => <li key={m.ts}><strong>{m.entry_heading}</strong><span class="muted">{` ${m.terminal_outcome}, ${m.ts}`}</span></li>)}</ul>;
  }
}

/** States a person can still stop (cli/src/services/control.ts STOPPABLE). */
const STOPPABLE = new Set(["queued", "planned", "building", "verifying", "releasing"]);

/** `paused`: the floor feed is stale or reconnecting, so the unit's controls wait with the reason, as the board's do. */
export function UnitPage({ detail, title = null, initialTab, allowed = NOTHING_ALLOWED, onChanged, me, paused = false, units = {} }: { detail: UnitDetail; title?: string | null; initialTab?: TabId; allowed?: Allowed; onChanged?: () => void; me?: Pick<Me, "roles" | "actions">; paused?: boolean; units?: FactoryState["units"] }): JSX.Element {
  const after = onChanged ? { onDone: onChanged } : {};
  const u = detail.unit;
  const [tab, setTab] = useState<TabId>(initialTab ?? (u.state === "halted" ? "gates" : "spec"));
  // The board's "All options" opens this page at its recovery controls.
  // Opened to recover, or to sign: the report holds each control's Sign button.
  useEffect(() => { if (window.location.hash === "#recover" || window.location.hash === "#sign") document.getElementById(window.location.hash.slice(1))?.scrollIntoView({ block: "center" }); }, []);
  const onKey = (e: KeyboardEvent): void => {
    const i = TABS.findIndex(([id]) => id === tab);
    const next = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i + TABS.length - 1) % TABS.length : -1;
    if (next === -1) return;
    e.preventDefault();
    setTab(TABS[next]![0]);
    (document.getElementById(`tab-${TABS[next]![0]}`) as HTMLElement | null)?.focus();
  };
  return (
    <article class="unit-page">
      <nav class="crumbs" aria-label="Breadcrumb"><Link href="/">Floor</Link><span aria-hidden="true">/</span><TicketKey unitId={detail.unit_id} source={detail.source} url={detail.url} /></nav>
      <header class="unit-page__head">
        <h1>{title ?? detail.unit_id}</h1>
        {/* Held for nothing but a signature: waiting for a person, not stopped. */}
        <span class={`state state--${u.state === "halted" && (u.awaiting_approval || u.halt?.first_change || u.halt?.merge_here) ? "approval" : u.state}`}>{u.state === "halted" && u.halt?.first_change ? "Waiting for you to merge" : u.state === "halted" && u.halt?.merge_here ? "Held for your review" : u.state === "halted" && u.awaiting_approval ? `Waiting for approval in ${u.station}` : <>{u.merged && !u.merged.certified ? "Merged, not certified" : STATE_WORD[u.state] ?? u.state}{u.state === "halted" && ` in ${u.station}`}</>}</span>
        {allowed.stop_unit && STOPPABLE.has(u.state) && <ActionButton label="Stop this unit" tone="stop" confirm={`Stop ${detail.unit_id} now`} request={{ kind: "stop", unit_id: detail.unit_id }} paused={paused} {...after} />}
      </header>
      {paused && (allowed.stop_unit || allowed.recover) && (STOPPABLE.has(u.state) || u.state === "halted") && <p class="notice notice--wait" role="status">{`The floor is not live, so this page may be out of date. ${PAUSED_REASON}`}</p>}
      {(u.state === "queued" || u.state === "planned") && waitingFull(u.waiting, units) && <p class="notice notice--wait" role="status">{`Not started yet. ${waitingFull(u.waiting, units)}.`}</p>}
      {u.state === "halted" && u.awaiting_approval ? (
        <p class="notice" role="status">{`${approvalText(u.awaiting_approval.roles)}. Every check passed: once it is signed, it is certified and goes to merge.`}</p>
      ) : u.halt && (
        <p class="unit-page__cause" role="status">
          {/* A first change has one step, its merge (ADR-112): no recoveries that do not apply, and no comparison with a failed check. */}
          {u.halt.first_change ? `${haltText(u.halt)}.` : `${haltText(u.halt)}. Recovery: ${u.halt.recovery_actions.map(recoveryLabel).join(" or ")}.`}
          {!u.halt.first_change && !u.halt.merge_here && !u.halt.checks_unrun && !u.halt.documents_pending && agentAloneText(u.halt.halt_code) && <span class="unit-page__alone">{` ${agentAloneText(u.halt.halt_code)}`}</span>}
        </p>
      )}
      {(u.held_reasons ?? []).length > 0 && (u.state !== "building" && u.state !== "planned" ? (
        <div class="unit-page__cause" role="status">
          <p>Not certified yet. The factory's policy holds it because:</p>
          <ul>{u.held_reasons!.map((k) => <li key={k}>{reasonWords(k)}</li>)}</ul>
        </div>
      ) : (
        // Back at work after a recovery or a signature: the last decision is being made again, so it is not shown as the current one.
        <div class="notice notice--wait" role="status">
          <p>{`Being checked again. It was held before because: ${u.held_reasons!.map((k) => reasonWords(k)).join("; ")}. It is certified once its checks pass.`}</p>
        </div>
      ))}
      {u.merged && !u.merged.factory && (
        <p class={u.merged.certified ? "notice" : "unit-page__cause"} role="status">{mergedText(u.merged)}</p>
      )}
      {u.state === "certified" && !u.merged && detail.merge && !detail.merge.auto && (
        <p class="notice" role="status">{`Certified. The change waits on its branch, ${detail.merge.branch}, for a person to merge it (git merge ${detail.merge.branch}, or its pull request); turn on merging in Settings to have the factory merge certified work.`}</p>
      )}
      {u.state === "halted" && detail.limit_raise && (
        <div class="notice" role="group" aria-label="Raise the limit">
          <p>{`${detail.unit_id} stopped on its ${detail.limit_raise.label.toLowerCase()} of ${detail.limit_raise.from} ${detail.limit_raise.unit}. Raising it to ${detail.limit_raise.to} ${detail.limit_raise.unit} is a change to Settings; then Change policy checks it again under the new limit.`}</p>
          {detail.limit_raise.may
            ? <ActionButton label={`Raise to ${detail.limit_raise.to} ${detail.limit_raise.unit}`} confirm={`Save ${detail.limit_raise.label.toLowerCase()} as ${detail.limit_raise.to} ${detail.limit_raise.unit} (it is ${detail.limit_raise.from} now)`} request={{ kind: "raise-limit", unit_id: detail.unit_id, to: detail.limit_raise.to }} paused={paused} {...after} />
            : <p class="field__hint">Only an Engineering Lead or an Admin can raise it.</p>}
        </div>
      )}
      {u.state === "halted" && u.halt?.question && <QuestionsAsked question={u.halt.question} />}
      {u.state === "halted" && u.halt && <RecoveryControls unitId={detail.unit_id} actions={u.awaiting_approval ? [] : u.halt.first_change ? u.halt.recovery_actions.filter((x) => x === "repair_environment") : u.halt.recovery_actions} mergeHere={u.halt.merge_here === true} haltCode={u.halt.halt_code} firstChange={u.halt.first_change === true} allowed={allowed} paused={paused} {...(u.halt.question ? { questions: u.halt.question.questions } : {})} {...after} />}
      <dl class="unit-facts">
        <div><dt>Agent</dt><dd>{u.agent ? <span class="card__agent"><AgentBadge agent={u.agent} />{agentName(u.agent)}</span> : "Not recorded yet"}</dd></div>
        <div><dt>Attempts</dt><dd>{u.current_attempt ? `${u.attempts?.length ?? 0} done, attempt ${u.current_attempt} running` : (u.attempts?.length ?? 0)}</dd></div>
        <div><dt>Spent</dt><dd>{spentText(u.cost?.usd ?? 0, (u.cost?.tokens_in ?? 0) + (u.cost?.tokens_out ?? 0)) ?? "Not recorded yet"}</dd></div>
        <div><dt>Pull request</dt><dd>{u.pr?.number ? <OpenPr number={u.pr.number} url={u.pr.url} /> : "Not opened yet"}</dd></div>
        <div><dt>Certificate</dt><dd>{u.certificate_id ? <Link class="mono" href={`/records/${encodeURIComponent(u.certificate_id)}`} title="Open the signed record: signature, evidence and the tamper check">{u.certificate_id}</Link> : "None yet"}</dd></div>
      </dl>
      {me && <ExportControl me={me} runId={detail.run_id} unitId={detail.unit_id} />}
      {detail.sections.report.report && <Report report={detail.sections.report.report} firstChange={u.halt?.first_change === true || u.halt?.merge_here === true || (u.merged !== undefined && u.merged !== null && !u.merged.certified)} unitId={detail.unit_id} signAs={u.state === "halted" || u.state === "verifying" ? allowed.sign_as ?? [] : []} paused={paused} {...after} />}
      <div class="tabs" role="tablist" aria-label="Unit detail" onKeyDown={onKey}>
        {TABS.map(([id, label]) => (
          <button key={id} id={`tab-${id}`} type="button" role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`} tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}>
            {label}
            {detail.sections[id]?.status === "withheld" && <span class="visually-hidden"> (hidden for your role)</span>}
          </button>
        ))}
      </div>
      <section class="tab-panel" id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`}>
        <Section id={tab} detail={detail} open={(to, anchor) => {
          setTab(to);
          // After the tab renders, bring the entry into view.
          setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ block: "center" }), 0);
        }} {...(me?.actions?.approve_criteria ? { approve: { paused, ...after } } : {})} {...(me?.actions?.configure ? { except: { paused, ...after } } : {})} />
      </section>
    </article>
  );
}

type RanByInfo = NonNullable<NonNullable<UnitDetail["sections"]["transcript"]["attempts"]>[number]["ran_by"]>;

/** What ran an attempt, from its provenance record. */
/** What the builder asked when it stopped: its category, every question and what it looked at first. */
export function QuestionsAsked({ question }: { question: NonNullable<NonNullable<UnitDetail["unit"]["halt"]>["question"]> }): JSX.Element {
  return (
    <section class="notice notice--wait questions-asked" aria-label="The agent's questions">
      <p><strong>{`Needs an answer: ${questionCategoryTitle(question.category)}`}</strong></p>
      <ol>{question.questions.map((q, i) => <li key={i}>{q}</li>)}</ol>
      <p class="muted">{`The agent looked at: ${question.looked_at.join("; ")}`}</p>
    </section>
  );
}

function RanBy({ ranBy }: { ranBy: RanByInfo }): JSX.Element {
  const facts: [string, string | undefined][] = [
    ["Station", ranBy.station],
    ["Agent", ranBy.agent ? `${ranBy.agent}${ranBy.agent_version ? ` ${ranBy.agent_version}` : ""}` : undefined],
    ["Model", ranBy.model],
    ["Runner", ranBy.runner ? `${ranBy.runner}${ranBy.image_digest ? ` (${ranBy.image_digest.slice(0, 19)})` : ""}` : undefined],
    ["Permission tier", ranBy.permission_tier],
  ];
  return (
    <dl class="ran-by">
      {facts.filter(([, v]) => v !== undefined).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
    </dl>
  );
}

const STEP_MARK: Record<string, string> = { completed: "Done", in_progress: "Working", pending: "To do" };

type PlanInfo = NonNullable<UnitDetail["sections"]["plan"]["plans"]>[number];

/** One station's plan as a checklist. */
function PlanChecklist({ plan, open }: { plan: PlanInfo; open: boolean }): JSX.Element {
  const done = plan.entries.filter((e) => e.status === "completed").length;
  const who = plan.role === "inspector" ? `Inspector (${plan.station})` : `${plan.station === "builder" ? "Builder" : plan.station}${plan.attempt_no ? `, attempt ${plan.attempt_no}` : ""}`;
  return (
    <details class="plan" open={open}>
      <summary>{`${who}: ${done} of ${plan.entries.length} steps done`}</summary>
      <ol class="plan__steps">
        {plan.entries.map((e, i) => <li key={i} class={`plan__step plan__step--${e.status}`}><span class="plan__mark">{STEP_MARK[e.status]}</span><span>{e.step}</span></li>)}
      </ol>
    </details>
  );
}

/** Transcript lines, with the agent's reasoning collapsed and its plan updates summarized. */
function TranscriptLines({ lines }: { lines: readonly string[] }): JSX.Element {
  const parts: JSX.Element[] = [];
  let plain: string[] = [];
  const flush = (): void => {
    if (plain.length > 0) parts.push(<pre key={parts.length} class="transcript">{plain.join("\n")}</pre>);
    plain = [];
  };
  for (const line of lines) {
    if (line.startsWith("[reasoning] ")) {
      flush();
      parts.push(<details key={parts.length} class="reasoning"><summary>Reasoning</summary><p>{line.slice("[reasoning] ".length)}</p></details>);
    } else if (line.startsWith("[plan] ")) {
      let steps: { status?: string }[] = [];
      try {
        steps = JSON.parse(line.slice("[plan] ".length)) as { status?: string }[];
      } catch {
        plain.push(line);
        continue;
      }
      flush();
      parts.push(<p key={parts.length} class="transcript-plan">{`Plan updated: ${steps.filter((x) => x.status === "completed").length} of ${steps.length} steps done`}</p>);
    } else {
      plain.push(line);
    }
  }
  flush();
  return <>{parts}</>;
}

type InstructionsInfo = NonNullable<UnitDetail["sections"]["instructions"]["attempts"]>[number];

const VERIFIED_TEXT: Record<InstructionsInfo["verified"], string> = {
  verified: "Verified: matches the digest recorded for this attempt",
  mismatch: "Does not match the digest recorded for this attempt: the stored prompt was changed",
  not_recorded: "No digest was recorded for this attempt",
};

/** One attempt's instructions and what was enforced around it. */
function InstructionsFor({ attempt: a, open }: { attempt: InstructionsInfo; open: boolean }): JSX.Element {
  const who = a.role === "inspector" ? `Inspector (${a.station})` : `Builder, attempt ${a.attempt_no ?? "?"}`;
  const e = a.enforced;
  return (
    <details class="instructions" open={open}>
      <summary>{who}</summary>
      <p class={`instructions__check instructions__check--${a.verified}`} role={a.verified === "mismatch" ? "alert" : undefined}>{VERIFIED_TEXT[a.verified]}<span class="mono">{` ${a.prompt_digest.slice(0, 19)}…`}</span></p>
      <dl class="ran-by">
        <div><dt>Permission tier</dt><dd>{e.permission_tier ?? "Not recorded"}</dd></div>
        <div><dt>Personal agent settings</dt><dd>{e.agent_settings === "isolated" ? "Not loaded" : e.agent_settings === "operator" ? "Loaded (a custom agent command)" : e.agent_settings === "repository" ? "The repository's own, in the sandbox (no one's personal settings)" : "Not recorded"}</dd></div>
        <div><dt>Allowed commands</dt><dd>{e.allowed_commands === undefined ? "Not recorded" : e.allowed_commands.length === 0 ? "Any the tier allows" : e.allowed_commands.join(", ")}</dd></div>
        <div><dt>May write</dt><dd>{e.write_scope === undefined ? "Not recorded" : e.write_scope.join(", ")}</dd></div>
        <div><dt>Tool calls</dt><dd>{e.tool_calls === undefined ? "Not recorded" : `${e.tool_calls}, ${e.refused ?? 0} refused`}</dd></div>
        <div><dt>Context</dt><dd>{a.context_providers.length === 0 ? "None" : a.context_providers.join(", ")}{a.context_unavailable.length > 0 ? `; unavailable: ${a.context_unavailable.map((u) => `${u.id} (${u.reason})`).join(", ")}` : ""}</dd></div>
      </dl>
      {e.refusals.length > 0 && (
        <details class="instructions__refusals">
          <summary>{`What terafactory refused (${e.refusals.length})`}</summary>
          <pre class="transcript">{e.refusals.join("\n")}</pre>
        </details>
      )}
      {a.parts.map((p) => (
        <details key={p.kind} class="instructions__part" open={p.kind === "feedback" || p.kind === "ticket"}>
          <summary>{p.title}{p.truncated ? " (first part only)" : ""}{p.kind === "standard_work" && a.workflow_digest ? <span class="mono muted">{` ${a.workflow_digest.slice(0, 19)}…`}</span> : null}</summary>
          <pre class="transcript">{p.text}</pre>
        </details>
      ))}
    </details>
  );
}

type TimelineInfo = UnitDetail["sections"]["timeline"];
type TimelineAttempt = NonNullable<TimelineInfo["attempts"]>[number];
type TimelineStep = TimelineAttempt["steps"][number];

const STEP_WORD: Record<TimelineStep["kind"], string> = {
  message: "Said", command: "Ran", file_change: "Edited", tool_call: "Tool", reasoning: "Thought", plan: "Plan",
  error: "Error", allowed: "Allowed", refused: "Refused",
};
const REASON_WORD: Record<string, string> = {
  gate_fail: "failed", gate_inconclusive: "was inconclusive", gate_not_run: "did not run", criterion_not_assessed: "has no check",
  criterion_test_not_found: "its named test was not found", criterion_not_independent: "only the builder's own test proves it", criterion_passes_on_base: "its proof already passed before the change", criterion_check_fail: "its check failed", criterion_check_inconclusive: "its check was inconclusive",
  criterion_check_not_run: "its check did not run", no_required_gates: "policy requires no gate", unsigned_refused: "policy refuses unsigned certificates",
  criteria_missing: "the unit has no acceptance criteria", inspection_not_independent: "policy requires independent inspection", inspection_claim_contradicted: "the inspection claim is contradicted",
};

const minutes = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 6000) / 10} min`);
const costText = (c: TimelineAttempt["cost"]): string | null => (c === undefined ? null : c.usd_source === "rate_card" ? `$${(c.usd ?? 0).toFixed(2)} priced from the rate card` : c.usd_reported === false || (c.usd ?? 0) === 0 ? `${((c.tokens_in ?? 0) + (c.tokens_out ?? 0)).toLocaleString("en-US")} tokens` : `$${(c.usd ?? 0).toFixed(2)}`);
const fileAnchor = (attempt: number, path: string): string => `attempt-${attempt}-file-${path.replace(/[^A-Za-z0-9_.-]/g, "_")}`;

function Steps({ steps, attempt, diffFiles }: { steps: readonly TimelineStep[]; attempt?: number; diffFiles?: ReadonlySet<string> }): JSX.Element {
  return (
    <ol class="timeline__steps">
      {steps.map((st, i) => (
        <li key={i} class={`timeline__step timeline__step--${st.kind}`}>
          <span class="timeline__kind">{STEP_WORD[st.kind]}</span>
          {st.kind === "file_change" && attempt !== undefined && diffFiles
            ? <span>{st.text.split(", ").map((p, j) => <>{j > 0 ? ", " : ""}{diffFiles.has(p) ? <a href={`#${fileAnchor(attempt, p)}`}>{p}</a> : p}</>)}</span>
            : st.kind === "reasoning" ? <details><summary>Reasoning</summary><span>{st.text}</span></details>
            : <span class="timeline__text">{st.text}</span>}
        </li>
      ))}
    </ol>
  );
}

/** One unit's story in order: attempts, checks, feedback, inspector and certifier. */
/** Where the unit's time went: the stages overlap, since the inspector works beside the first attempt. */
function Stages({ stages: s }: { stages: NonNullable<TimelineInfo["stages"]> }): JSX.Element {
  const row = (label: string, ms: number | undefined): [string, number][] => (ms !== undefined ? [[label, ms]] : []);
  // In the order a ticket goes through them: criteria are drafted before it is taken in, its workspace is prepared while it waits to start.
  const rows: [string, number][] = [
    ...row("Drafting criteria", s.phases?.criteria_ms),
    ...row("Waiting to start", s.waiting_ms),
    ...row("Preparing the workspace (while waiting)", s.phases?.workspace_ms),
    ["Agent sessions", s.agent_ms],
    ...row("Inspector (beside the first attempt)", s.inspector_ms),
    ...(s.waiting_for_inspector_ms > 0 ? [["Waiting for the inspector", s.waiting_for_inspector_ms] as [string, number]] : []),
    ...row("Publishing", s.phases?.publish_ms),
    ...s.checks.map((c): [string, number] => [`${c.gate_id}${c.runs > 1 ? ` (${c.runs} runs)` : ""}`, c.ms]),
    ...(s.setup ? [[`Holdout dependency setup${s.setup.reused > 0 ? `, reused ${s.setup.reused}×` : ""}`, s.setup.ms] as [string, number]] : []),
    ...row("Certification", s.phases?.certify_ms),
  ];
  return (
    <details class="timeline__stages">
      <summary>{`Where the time went: ${minutes(s.total_ms)} in all`}</summary>
      <table class="stages">
        <tbody>{rows.map(([label, ms]) => <tr key={label}><th scope="row">{label}</th><td>{minutes(ms)}</td></tr>)}</tbody>
      </table>
    </details>
  );
}

function Timeline({ timeline: t, open }: { timeline: TimelineInfo; open: (tab: TabId, anchor: string) => void }): JSX.Element {
  const attempts = t.attempts ?? [];
  const totals = t.totals;
  return (
    <>
      {totals && (
        <p class="section-lead">{`${totals.attempts} ${totals.attempts === 1 ? "attempt" : "attempts"}, ${minutes(totals.duration_ms)}, ${totals.usd_reported ? `$${totals.usd.toFixed(2)}` : totals.usd_source === "rate_card" ? `$${totals.usd.toFixed(2)} priced from the rate card` : `${(totals.tokens_in + totals.tokens_out).toLocaleString("en-US")} tokens (the agent reported no price)`}`}</p>
      )}
      {t.stages && <Stages stages={t.stages} />}
      <ol class="timeline">
        {attempts.map((a, i) => {
          const files = new Set((a.diff?.files ?? []).map((f) => f.path));
          return (
            <li key={a.attempt_no} class="timeline__entry">
              <details open={i === attempts.length - 1}>
                <summary>
                  {`Attempt ${a.attempt_no}: ${a.station}${a.agent ? `, ${a.agent}` : ""}`}
                  {a.terminal_state ? `, ${a.terminal_state}` : ", running"}
                  {a.duration_ms !== undefined ? `, ${minutes(a.duration_ms)}` : ""}
                  {costText(a.cost) ? `, ${costText(a.cost)}` : ""}
                  {a.diff ? <span class="timeline__delta"><span class="diff__add">{` +${a.diff.added}`}</span><span class="diff__del">{` -${a.diff.removed}`}</span></span> : null}
                </summary>
                <Steps steps={a.steps} attempt={a.attempt_no} diffFiles={files} />
                {a.gates.length > 0 && (
                  <div class="timeline__gates">
                    <span class="timeline__kind">Checked</span>
                    {a.gates.map((g) => g.evidence_id
                      ? <button key={g.gate_id} type="button" class={`chip timeline__gate timeline__gate--${g.outcome}`} onClick={() => open("evidence", `evidence-${g.evidence_id}`)}>{`${g.gate_id}: ${OUTCOME_WORD[g.outcome]}`}</button>
                      : <span key={g.gate_id} class={`chip timeline__gate timeline__gate--${g.outcome}`}>{`${g.gate_id}: ${OUTCOME_WORD[g.outcome]}`}</span>)}
                  </div>
                )}
                {a.feedback && (
                  <div class="timeline__feedback">
                    <span class="timeline__kind">Told next</span>
                    <details><summary>{`Feedback to attempt ${a.attempt_no + 1}${a.feedback.failed.length > 0 ? ` (${a.feedback.failed.join(", ")})` : ""}`}</summary><pre class="transcript">{a.feedback.text}</pre></details>
                  </div>
                )}
                {a.diff && (
                  <details class="timeline__diff">
                    <summary>{`This attempt's change: ${a.diff.files.length} ${a.diff.files.length === 1 ? "file" : "files"}, +${a.diff.added} -${a.diff.removed}`}</summary>
                    <ul class="timeline__files">{a.diff.files.map((f) => <li key={f.path} id={fileAnchor(a.attempt_no, f.path)}><span class="mono">{f.path}</span>{` +${f.added ?? "binary"} -${f.removed ?? "binary"}`}</li>)}</ul>
                    <pre class="diff">{a.diff.patch.split("\n").map((l, k) => <span key={k} class={l.startsWith("+") && !l.startsWith("+++") ? "diff__add" : l.startsWith("-") && !l.startsWith("---") ? "diff__del" : ""}>{`${l}\n`}</span>)}</pre>
                    {a.diff.truncated && <p class="empty-note">The patch is longer than the page shows; the file list is complete.</p>}
                  </details>
                )}
              </details>
            </li>
          );
        })}
        {t.inspector && (
          <li class="timeline__entry">
            <details>
              <summary>{`Inspector: ${t.inspector.station}${t.inspector.agent ? `, ${t.inspector.agent}` : ""}, ${t.inspector.result === "written" ? `wrote ${t.inspector.tests.length} holdout ${t.inspector.tests.length === 1 ? "test" : "tests"}` : "failed"}`}</summary>
              <p class="muted">Its tests stay hidden: code it wrote or quoted is withheld here.</p>
              <Steps steps={t.inspector.steps} />
            </details>
          </li>
        )}
        {/* Milestones and the certifier's decision in the order they happened (rehearsal 4: the merge came after the verdict). */}
        {[
          ...(t.milestones ?? []).map((m, i) => ({ at: m.at, el: <li key={`m${i}`} class="timeline__entry timeline__milestone">{m.kind === "pr_opened" ? m.text : m.kind === "merged" ? `Merged as ${m.text}` : m.kind === "halted" ? `Stopped: ${m.text}` : m.kind === "packages_installed" ? `Installed in its sandbox, proposed for the toolchain: ${m.text}` : m.kind === "agent_limited" ? `Agent set aside: ${m.text}` : `Check rerun, ${m.text}`}</li> })),
          ...(t.certifier ? [{ at: t.certifier.at, el: (
            <li key="certifier" class="timeline__entry timeline__certifier">
              <strong>{`Certifier: ${t.certifier.verdict}`}</strong>
              {t.certifier.assurance ? `, ${t.certifier.assurance}` : ""}
              {t.certifier.signed ? ", signed" : ", unsigned"}
              {t.certifier.reasons.length > 0 && <ul>{t.certifier.reasons.map((r, i) => <li key={i}>{`${r.ac_id ?? r.gate_id ?? ""}${r.ac_id || r.gate_id ? ": " : ""}${REASON_WORD[r.kind] ?? r.kind}`}</li>)}</ul>}
            </li>
          ) }] : []),
        ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((x) => x.el)}
      </ol>
    </>
  );
}


const CRITERION_WORD: Record<ReportInfo["criteria"][number]["status"], string> = {
  proven: "Proven", kept: "Kept", failed: "Failed", not_assessed: "Not assessed", unproven: "Named test not found", not_run: "Not run", inconclusive: "Unclear",
};

/** A test id "path/file.py::Class::test_name" reads as its last part; the full id stays in the tooltip. */
export function shortTest(id: string): string {
  return id.split("::").pop() ?? id;
}

/** Test ids quoted in a sentence, shortened the same way. */
function shortTestsIn(text: string): string {
  return text.replace(/"([^"]*::)([^"]+)"/g, (_, _path: string, name: string) => `"${name}"`);
}

/** The end-of-run report at the top of the unit page: never more than the certificate says. */
// How each control's coverage reads: evidence for a control, never "compliant".
const COVERAGE_WORD: Readonly<Record<NonNullable<ReportInfo["controls"]>[number]["coverage"], string>> = { PROVEN: "Evidence complete", NOT_PROVEN: "Evidence missing", NOT_ASSESSED: "Not assessed", NOT_APPLICABLE: "Not applicable" };

function Report({ report: r, unitId, signAs, paused, onDone, firstChange = false }: { report: ReportInfo; unitId: string; signAs: readonly string[]; paused: boolean; onDone?: () => void; /** A new project's first change: what its checks proved, never called failed (ADR-112). */ firstChange?: boolean }): JSX.Element {
  const headline = r.verdict === "CERTIFIED"
    ? `Certified${r.assurance ? `, ${r.assurance}` : ""}${r.signed ? ", signed" : ", unsigned"}. Certified is not a release decision.`
    : firstChange ? "Not certified yet: what its independent checks proved so far."
    : r.verdict ? `Not certified: ${r.verdict.toLowerCase().replace(/_/g, " ")}.` : "No certificate yet.";
  return (
    <section class="report" id="sign" aria-label="End-of-run report">
      <p class={`report__headline${r.verdict === "CERTIFIED" ? " report__headline--certified" : ""}`}>{headline}</p>
      {r.criteria.length > 0 && (
        <ul class="report__criteria">
          {r.criteria.map((c) => (
            <li key={c.ac_id} class={`report__criterion report__criterion--${c.status}`}>
              <span class="mono">{c.ac_id}</span>
              <span>{CRITERION_WORD[c.status]}</span>
              <span class="muted" title={c.test ?? c.check}>{c.test ? `by "${shortTest(c.test)}"` : `by ${c.check}`}{c.holdout ? `, holdout ${OUTCOME_WORD[c.holdout].toLowerCase()}` : ""}</span>
              {c.evidence_id && <span class="mono muted">{c.evidence_id}</span>}
            </li>
          ))}
        </ul>
      )}
      {reportSections("criteria", r)}
      {(r.controls ?? []).length > 0 && (
        <ul class="report__controls" aria-label="Controls">
          {r.controls!.map((c) => (
            <li key={c.control_id} class={`report__control report__control--${c.coverage.toLowerCase()}`}>
              <span class="mono">{c.control_id}</span>
              <span>{COVERAGE_WORD[c.coverage]}</span>
              <span class="muted">{c.framework}</span>
              {c.gaps.length > 0 && <span class="muted">{c.gaps.join("; ")}</span>}
              {c.coverage === "NOT_APPLICABLE" && c.scope && <span class="muted">{`This change touches none of ${c.scope.join(", ")}`}</span>}
              {c.sign.filter((s) => s.by).map((s) => (
                <span key={`signed-${s.rule_id}`} class="report__signed">{`Approved and signed by ${s.by} as ${s.role.replace(/_/g, " ")}${s.at ? `, ${new Date(s.at).toLocaleString()}` : ""}${s.note ? `: "${s.note}"` : ""}`}</span>
              ))}
              {c.sign.filter((s) => !s.by && signAs.includes(s.role)).map((s) => (
                <ActionButton key={s.rule_id} label={`Sign ${s.rule_id} as ${s.role}`} confirm={`Sign ${s.rule_id} for ${unitId}'s revision as ${s.role}: you attest it, by name`} request={{ kind: "sign-control", unit_id: unitId, rule_id: s.rule_id }} paused={paused} {...(onDone ? { onDone } : {})} />
              ))}
            </li>
          ))}
        </ul>
      )}
      {r.documents && r.documents.length > 0 && (
        <div class="report__documents" aria-label="Documents drafted for this change">
          <p class="report__left">{r.documents.every((d) => d.confirmed_by) ? "Documents updated for this change, confirmed by the risk owner's sign-off:" : "Documents terafactory drafted for this change; signing as risk owner confirms them:"}</p>
          {r.documents.map((d) => (
            <details key={`${d.pack}-${d.document}`}>
              <summary>{`${d.title}, version ${d.version}: ${d.summary}${d.confirmed_by ? `; confirmed by ${d.confirmed_by}` : ""}`}</summary>
              <pre class="ticket-text">{d.text}</pre>
            </details>
          ))}
        </div>
      )}
      {reportSections("documents", r)}
      {r.removals && r.removals.length > 0 && (
        <>
          <p class="report__left">Tests removed because a criterion asks for it:</p>
          <ul>{r.removals.map((x) => <li key={x.file}><code>{x.file}</code>{` (${x.criterion}): ${x.why}`}</li>)}</ul>
        </>
      )}
      <p class="report__left">{r.left.length === 0 ? "Nothing is left for a person." : "Left for a person:"}</p>
      {r.left.length > 0 && <ul>{r.left.map((l, i) => <li key={i} title={l.text}>{shortTestsIn(l.text)}</li>)}</ul>}
      {r.summary && <details class="report__summary"><summary>What the agent says it did</summary><p>{r.summary}</p></details>}
    </section>
  );
}
