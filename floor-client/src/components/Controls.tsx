// The closed action set on the floor (docs/design.md §8.5, ADR-042,
// FR-FLOOR-04): stop a unit, stop or resume the line, take the recovery a
// stop names, add work. Further controls arrive story by story (ADR-063).
// Each control shows only when the viewer's
// roles allow it, pauses while the feed is not live, and says what happened.

import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { postAction, type ActionRequest, type LineForWork, type Me, type Shell } from "../api.ts";
import { checkAgainLabel, lineForWorkText, recoveryLabel, type BoardView } from "../board.ts";

export type Allowed = NonNullable<Me["actions"]>;
export const NOTHING_ALLOWED: Allowed = { stop_unit: false, stop_line: false, recover: false, add_work: false };

/** Why controls are paused while the feed reconnects, with the terminal route that still works. */
export const PAUSED_REASON = "Controls pause while the floor reconnects. From a terminal: terafactory stop --line.";

const EFFECT_TEXT: Readonly<Record<string, string>> = {
  resumed: "Resumed. The line continues it on its next pass.",
  environment_repaired: "Environment repaired. The line continues it on its next pass.",
  replanned: "Replanning from the corrected ticket on the line's next pass.",
  policy_changed_reverified: "Re-verifying under the new policy.",
  superseded: "Superseded by the new revision.",
};

/** The sentence a finished action leaves on screen, using the action's own verb. */
export function resultText(req: ActionRequest, outcome: string, units: readonly string[], line?: LineForWork): string {
  if (req.kind === "intake") return `Added ${units[0] ?? "the work"}. The line picks it up on its next poll.${lineForWorkText(line)}`;
  if (req.kind === "stop") return "scope" in req ? `Stopped the line${units.length > 0 ? `: ${units.length} ${units.length === 1 ? "unit" : "units"} stopped` : ""}.` : `Stopped ${units[0] ?? "the unit"}.`;
  if (req.kind === "line") return req.action === "restart" ? "The audit trail verified; the line restarted." : `The line is running${units.length > 0 ? `; resumed ${units.join(", ")}` : ""}.`;
  if (req.kind === "clarify") return `Added to ${req.unit_id}'s ticket. Press Correct input to plan it again with the clarification.`;
  if (req.kind === "answer") return `Answered on ${req.unit_id}'s ticket. The line plans it again with your answer on its next pass.`;
  if (req.kind === "raise-limit") return `Raised to ${req.to}. Press Change policy to check ${req.unit_id} again under it.`;
  if (req.kind === "merge-first-change") return `Merged ${req.unit_id} into the default branch, never certified. The environment proof is reading the checks it added: apply them on the Environment page, and every later story is certified on them.`;
  if (req.kind === "give-back") return `Gave ${req.unit_id} back to the backlog. Send it again to start it over.`;
  if (req.kind === "sign-control") return `Signed ${req.rule_id} for ${req.unit_id}'s revision.`;
  if (req.kind === "grant-exception") return outcome === "exception_pending"
    ? `Granted for ${req.unit_id}; policy needs a second person to grant it too before it counts.`
    : `Granted: ${req.unit_id} is checked again and published, and waits for a person to merge it. terafactory/certify stays failed.`;
  if (req.kind === "file-fix") return "gate" in req
    ? `${outcome === "fix_linked" ? "A fix is already open" : "Filed the fix"}: ${units[0] ?? ""}. Tickets that need ${req.gate} wait on it.${lineForWorkText(line)}`
    : `${outcome === "fix_linked" ? "Linked to the open fix" : "Filed the fix"} ${units[0] ?? ""}; ${req.unit_id} waits on it: press Resume once it is merged.${lineForWorkText(line)}`;
  if ("scope" in req && req.scope === "fixed_base") return units.length > 0 ? `Resumed ${units.join(", ")} on the fixed base.` : "Nothing resumed: the default branch still fails their check. Merge the fix first.";
  if ("scope" in req) return `Resumed the line: ${units.length} ${units.length === 1 ? "unit" : "units"} back in progress.`;
  return EFFECT_TEXT[outcome] ?? `Done: ${outcome}.`;
}

type Phase = { readonly kind: "idle" } | { readonly kind: "confirm" } | { readonly kind: "pending" } | { readonly kind: "done"; readonly text: string; readonly ok: boolean };

/**
 * One action button. With `confirm`, the first press asks once in words
 * (the viewer's own action, not an approval of the agent's work).
 */
export function ActionButton({ label, request, paused, confirm, tone = "plain", onDone }: {
  label: string; request: ActionRequest | null; paused: boolean; confirm?: string; tone?: "plain" | "stop"; onDone?: () => void;
}): JSX.Element {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const run = async (): Promise<void> => {
    if (!request) return;
    setPhase({ kind: "pending" });
    const r = await postAction(request);
    setPhase(r.ok ? { kind: "done", ok: true, text: resultText(request, r.outcome, r.units, r.line) } : { kind: "done", ok: false, text: r.detail });
    if (r.ok) onDone?.();
  };
  const press = (): void => {
    if (confirm && phase.kind !== "confirm") setPhase({ kind: "confirm" });
    else void run();
  };
  return (
    <span class="action">
      {phase.kind === "confirm" ? (
        <>
          <button type="button" class={`action__button action__button--${tone}`} disabled={paused} onClick={press}>{confirm}</button>
          <button type="button" class="action__button" onClick={() => setPhase({ kind: "idle" })}>Keep running</button>
        </>
      ) : (
        <button type="button" class={`action__button action__button--${tone}`} disabled={paused || phase.kind === "pending" || request === null} aria-busy={phase.kind === "pending"} title={paused ? PAUSED_REASON : undefined} onClick={press}>{label}</button>
      )}
      <span class={`action__result${phase.kind === "done" && !phase.ok ? " action__result--refused" : ""}`} role="status">{phase.kind === "done" ? phase.text : ""}</span>
    </span>
  );
}

// A pass starts when its time comes; two minutes late is not a slow pass but a loop that stopped making them.
const LINE_OVERDUE_MS = 2 * 60_000;

/** When a live loop's next pass is long overdue: it has stopped making passes. */
export function lineOverdue(line: Shell["line"], now: number): boolean {
  return Boolean(line?.running && (line.state === "waiting" || line.state === "backing_off") && line.next_pass_at && now - Date.parse(line.next_pass_at) > LINE_OVERDUE_MS);
}

/** A live loop that is not working through tickets: backing off after a failed pass, or no longer making passes. */
export function lineNotWorking(line: Shell["line"], now: number): boolean {
  return Boolean(line?.running && (line.state === "backing_off" || lineOverdue(line, now)));
}

/** Why a line with no agent chosen takes no ticket; the card that sets one up sits under the header. */
export const needsAgentText = (line: Shell["line"]): string => line?.needs_key
  ? "No agent is set up, so no ticket is built. Choose the agent and paste its model key below."
  : "No agent is chosen, so no ticket is built. Choose one below; your organization's saved key is used.";

/** What the running loop is doing, in words. */
export function lineLoopText(line: Shell["line"], now: number): string | null {
  if (!line?.running) return null;
  if (line.state === "paused") return "The line is stopped; the loop takes no new work until it is resumed.";
  if (line.state === "needs_agent") return needsAgentText(line);
  if (line.state === "running") return "A pass is running now.";
  if (lineOverdue(line, now)) return `The line has made no pass since ${new Date(line.last_pass?.finished_at ?? line.next_pass_at!).toLocaleTimeString()}; it may be stuck. Verify and restart it.`;
  const next = line.next_pass_at ? Math.max(0, Math.round((Date.parse(line.next_pass_at) - now) / 1000)) : null;
  const when = next === null ? "" : next === 0 ? " now" : ` in ${next} s`;
  // The loop's own reason (already redacted), so a configuration problem is fixed from the floor instead of waited out.
  const why = line.last_pass?.error ? `: ${line.last_pass.error.replace(/\.$/, "")}` : "";
  if (line.state === "backing_off" && line.last_pass?.failure_mode === "audit.chain_broken") return `The audit trail did not verify${why}; the line takes no work until it does. Verify and restart it.`;
  return line.state === "backing_off" ? `The last pass failed${why}; retrying${when}.` : `Next pass${when}.`;
}

// Units a stop would halt: taken in or being built or verified; certified work is done and is not stopped.
const IN_PROGRESS_STATIONS: ReadonlySet<string> = new Set(["Planned", "Building", "Testing"]);

/**
 * One line control, never two: Stop the line while the loop runs
 * (it stops the work in progress and ends the loop), otherwise Start the
 * line (it starts the loop and resumes what a person stopped).
 */
export function LineControls({ view, allowed, paused, line, onChanged, now = Date.now() }: { view: BoardView; allowed: Allowed; paused: boolean; line?: Shell["line"]; onChanged?: () => void; now?: number }): JSX.Element | null {
  if (!allowed.stop_line || !line) return null;
  const inProgress = view.columns.filter((c) => IN_PROGRESS_STATIONS.has(c.station)).reduce((n, c) => n + c.cards.length, 0);
  const stoppedByPerson = Object.values(view.andon).flat().filter((c) => c?.halt?.halt_code === "operator_stop").length;
  // Tickets halted on a red default branch, resumed together once its fix is merged (R3).
  const onRedBase = Object.values(view.andon).flat().filter((c) => c?.halt?.halt_code === "baseline_failing").length;
  const running = line.running && line.state !== "paused";
  const after = onChanged ? { onDone: onChanged } : {};
  return (
    <div class="line-controls">
      {onRedBase > 0 && allowed.recover && <ActionButton key="fixed-base" label={`Resume tickets waiting on a fixed base (${onRedBase})`} request={{ kind: "recover", scope: "fixed_base" }} paused={paused} {...after} />}
      {running && lineNotWorking(line, now) && <ActionButton key="restart" label="Verify and restart" tone="stop" request={{ kind: "line", action: "restart" }} paused={paused} {...after} />}
      {running
        ? <ActionButton key="stop" label="Stop the line" tone="stop" confirm={inProgress > 0 ? `Stop the line and ${inProgress} ${inProgress === 1 ? "unit" : "units"} in progress` : "Stop the line now"} request={{ kind: "stop", scope: "line" }} paused={paused} {...after} />
        : <ActionButton key="start" label={stoppedByPerson > 0 ? `Start the line (resumes ${stoppedByPerson})` : "Start the line"} request={{ kind: "line" }} paused={paused} {...after} />}
    </div>
  );
}

/** Which of a stop's controls this viewer gets, beyond the recoveries it names. */
function recoveryExtras(actions: readonly string[], haltCode: string | undefined, allowed: Allowed, asked = false, mergeHere = false): { answer: boolean; clarify: boolean; fileFix: boolean; giveBack: boolean; except: boolean; mergeFirst: boolean } {
  return {
    // A first change with no pull request is merged here by whoever sets policy (ADR-110).
    mergeFirst: mergeHere && haltCode === "not_certified" && allowed.configure === true,
    // The builder's questions are answered here, and the answer re-plans the unit with nothing else to press.
    answer: asked && actions.includes("correct_input") && allowed.add_work,
    // A ticket the agent could not read right is clarified here, then Correct input re-plans it.
    clarify: !asked && actions.includes("correct_input") && allowed.add_work,
    // A red default branch is fixed as a ticket of its own, filed from here where work lives (D1).
    fileFix: haltCode === "baseline_failing" && allowed.add_work,
    // A ticket that should not be built goes back to the backlog, with why.
    giveBack: haltCode !== undefined && allowed.stop_unit,
    // Ship past the red check while its fix is open (ADR-069); the server refuses it without the fix and the proof.
    except: haltCode === "baseline_failing" && allowed.grant_exception === true,
  };
}

/** How many controls RecoveryControls shows this viewer for a stop: the count behind the board's "All options". */
export function recoveryOptionCount(actions: readonly string[], haltCode: string | undefined, allowed: Allowed, asked = false, mergeHere = false): number {
  return (allowed.recover ? actions.length : 0) + Object.values(recoveryExtras(actions, haltCode, allowed, asked, mergeHere)).filter(Boolean).length;
}

/** The answer box for a unit whose builder stopped with questions: the questions, then one answer for all of them. */
export function AnswerBox({ unitId, questions, paused, onDone }: { unitId: string; questions: readonly string[]; paused: boolean; onDone?: () => void }): JSX.Element {
  const [answer, setAnswer] = useState("");
  return (
    <span class="recovery-controls__answer">
      <textarea class="text-input" aria-label={`Answer ${unitId}'s questions`} placeholder={questions.length > 1 ? "one answer covering every question" : "the answer"} maxLength={2000} rows={3} value={answer} onInput={(e) => setAnswer((e.target as HTMLTextAreaElement).value)} />
      <ActionButton label="Answer" request={answer.trim() !== "" ? { kind: "answer", unit_id: unitId, text: answer.trim() } : null} paused={paused} {...(onDone ? { onDone } : {})} />
    </span>
  );
}

/** What merging a held change does, said beside its button, which asks once more before it merges (ADR-110, ADR-112). */
export function MergeFirstChange({ unitId, paused, onDone, first = true }: { unitId: string; paused: boolean; onDone?: () => void; /** The project's first change, or a later one held with no pull request. */ first?: boolean }): JSX.Element {
  return (
    <span class="recovery-controls__first">
      <span class="muted">{first
        ? `${unitId} is the project's first change, and its independent checks did not certify it. Review its files on this page, then merge it: it goes on the default branch without a certificate, and terafactory reads the checks it added so every later story is certified on them.`
        : `${unitId} is not certified, and with no git host there is no pull request to merge it from. Check it again or send it back to the builder; or review its files on this page and merge it, without a certificate.`}</span>
      <ActionButton label={first ? "Merge the first change" : "Merge without a certificate"} confirm={`Merge ${unitId} into the default branch without a certificate`} request={{ kind: "merge-first-change", unit_id: unitId }} paused={paused} {...(onDone ? { onDone } : {})} />
    </span>
  );
}

/** The recoveries a stop names, one button each; supersede needs the new revision's commit. */
export function RecoveryControls({ unitId, actions, allowed, paused, onDone, haltCode, questions, firstChange = false, mergeHere = false }: { unitId: string; actions: readonly string[]; allowed: Allowed; paused: boolean; onDone?: () => void; haltCode?: string; questions?: readonly string[]; /** The project's first change (ADR-110). */ firstChange?: boolean; /** Held with no pull request to merge it from: a person may merge it here (ADR-112). */ mergeHere?: boolean }): JSX.Element | null {
  const [commit, setCommit] = useState("");
  const [reason, setReason] = useState("");
  const [clarification, setClarification] = useState("");
  const asked = questions !== undefined && questions.length > 0;
  const merges = firstChange || mergeHere;
  const { answer, clarify, fileFix, giveBack, except, mergeFirst } = recoveryExtras(actions, haltCode, allowed, asked, merges);
  if (recoveryOptionCount(actions, haltCode, allowed, asked, merges) === 0) return null;
  return (
    <div class="recovery-controls" id="recover" role="group" aria-label={`Recover ${unitId}`}>
      {mergeFirst && <MergeFirstChange unitId={unitId} paused={paused} first={firstChange} {...(onDone ? { onDone } : {})} />}
      {answer && <AnswerBox unitId={unitId} questions={questions ?? []} paused={paused} {...(onDone ? { onDone } : {})} />}
      {clarify && (
        <span class="recovery-controls__clarify">
          <input class="text-input" aria-label={`Clarify ${unitId}`} placeholder="what the ticket should say" maxLength={2000} value={clarification} onInput={(e) => setClarification((e.target as HTMLInputElement).value)} />
          <ActionButton label="Clarify ticket" request={clarification.trim() !== "" ? { kind: "clarify", unit_id: unitId, text: clarification.trim() } : null} paused={paused} {...(onDone ? { onDone } : {})} />
        </span>
      )}
      {giveBack && (
        <span class="recovery-controls__give-back">
          <input class="text-input" aria-label={`Why ${unitId} is given back`} placeholder="why it is given back" maxLength={2000} value={reason} onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
          <ActionButton label="Give back" tone="stop" confirm={`Give ${unitId} back to the backlog`} request={reason.trim() !== "" ? { kind: "give-back", unit_id: unitId, reason: reason.trim() } : null} paused={paused} {...(onDone ? { onDone } : {})} />
        </span>
      )}
      {fileFix && <ActionButton key="file-fix" label="File a fix" request={{ kind: "file-fix", unit_id: unitId }} paused={paused} {...(onDone ? { onDone } : {})} />}
      {except && <ActionButton key="grant-exception" label="Grant an exception" confirm={`Let a person merge ${unitId} past a check the default branch already fails, while its fix is open`} request={{ kind: "grant-exception", unit_id: unitId }} paused={paused} {...(onDone ? { onDone } : {})} />}
      {allowed.recover && actions.map((action) => action === "supersede_revision" ? (
        <span key={action} class="recovery-controls__supersede">
          <input class="text-input mono" aria-label="New revision's commit" placeholder="commit" value={commit} onInput={(e) => setCommit((e.target as HTMLInputElement).value.trim())} />
          <ActionButton label={recoveryLabel(action)} request={/^[0-9a-f]{7,64}$/.test(commit) ? { kind: "recover", unit_id: unitId, action, commit } : null} paused={paused} {...(onDone ? { onDone } : {})} />
        </span>
      ) : (
        <ActionButton key={action} label={merges ? (action === "repair_environment" ? "Check again" : recoveryLabel(action)) : checkAgainLabel(action, haltCode)} request={{ kind: "recover", unit_id: unitId, action }} paused={paused} {...(onDone ? { onDone } : {})} />
      ))}
    </div>
  );
}

export interface CriterionDraft { readonly given: string; readonly when: string; readonly then: string; readonly check: string; readonly test: string }
/** A blank criterion proven in `check`: the project's check that reports each test; any other configured check can be typed instead. */
export const newCriterion = (check: string): CriterionDraft => ({ given: "", when: "", then: "", check, test: "" });
const CRITERION_PARTS = [["given", "Given"], ["when", "When"], ["then", "Then"]] as const;

/** The intake request for a draft: blank criteria rows are left out, a test only when named. */
export function intakeRequest(title: string, description: string, criteria: readonly CriterionDraft[], type?: "story" | "bug"): ActionRequest | null {
  if (title.trim() === "") return null;
  const typed = criteria.filter((c) => [c.given, c.when, c.then, c.test].some((x) => x.trim() !== ""));
  return {
    kind: "intake", title: title.trim(), ...(type ? { type } : {}),
    ...(description.trim() ? { description: description.trim() } : {}),
    ...(typed.length > 0 ? { criteria: typed.map((c) => ({ given: c.given, when: c.when, then: c.then, check: c.check, ...(c.test.trim() ? { test: c.test.trim() } : {}) })) } : {}),
  };
}

/** Rows of given / when / then, each with the check and the test that prove it. */
export function CriteriaEditor({ criteria, onChange, idPrefix, proofCheck = "" }: { criteria: readonly CriterionDraft[]; onChange: (next: readonly CriterionDraft[]) => void; idPrefix: string; proofCheck?: string }): JSX.Element {
  const setPart = (i: number, k: keyof CriterionDraft, v: string): void => onChange(criteria.map((c, j) => (j === i ? { ...c, [k]: v } : c)));
  return (
      <fieldset class="add-work__criteria">
        <legend>Acceptance criteria</legend>
        <p class="muted">Each is certified only when its check proves it; name the test that does, as it will be called.</p>
        {criteria.map((c, i) => (
          <div key={i} class="add-work__criterion" role="group" aria-label={`${idPrefix} ${i + 1}`}>
            {CRITERION_PARTS.map(([k, label]) => (
              <input key={k} class="text-input" aria-label={`${idPrefix} ${i + 1}: ${label}`} placeholder={label} value={c[k]} onInput={(e) => setPart(i, k, (e.target as HTMLInputElement).value)} />
            ))}
            <input class="text-input mono" aria-label={`${idPrefix} ${i + 1}: check that proves it`} placeholder="The check that proves it, e.g. command.test" value={c.check} onInput={(e) => setPart(i, "check", (e.target as HTMLInputElement).value)} />
            <input class="text-input" aria-label={`${idPrefix} ${i + 1}: test name`} placeholder="Test name" value={c.test} onInput={(e) => setPart(i, "test", (e.target as HTMLInputElement).value)} />
            {criteria.length > 1 && <button type="button" class="link-button" onClick={() => onChange(criteria.filter((_, j) => j !== i))}>{`Remove ${idPrefix.toLowerCase()} ${i + 1}`}</button>}
          </div>
        ))}
        <button type="button" class="link-button" onClick={() => onChange([...criteria, newCriterion(proofCheck)])}>Add a criterion</button>
      </fieldset>
  );
}

/**
 * Adds a card to kanban.md with its description and acceptance criteria
 *, or says where work enters when the project uses a networked
 * tracker. A ticket without criteria is built and checked, but the policy may
 * refuse to certify it.
 */
export function AddWork({ allowed, entry, paused, initialOpen = false, proofCheck = "", hint = false }: { allowed: Allowed; entry: Me["work_entry"]; paused: boolean; initialOpen?: boolean; proofCheck?: string; hint?: boolean }): JSX.Element | null {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [type, setType] = useState<"story" | "bug">("story");
  const [criteria, setCriteria] = useState<readonly CriterionDraft[]>([newCriterion(proofCheck)]);
  const [open, setOpen] = useState(initialOpen);
  if (!allowed.add_work || !entry) return null;
  if (hint) return entry === "tracker" ? <p class="add-work__hint">Add work here to create it in your tracker, drag a ticket from Backlog onto Planned, or assign it to terafactory in your tracker.</p> : null;
  if (!open) return <button type="button" class="action__button" disabled={paused} title={paused ? PAUSED_REASON : undefined} onClick={() => setOpen(true)}>Add work</button>;
  const reset = (): void => {
    setTitle("");
    setDescription("");
    setCriteria([newCriterion(proofCheck)]);
  };
  return (
    <form class="add-work add-work--open" role="dialog" aria-label="Add work" onSubmit={(e) => e.preventDefault()}>
      {/* On Jira, Linear or GitHub the work is created there, as a story or a bug, and taken into the factory. */}
      {entry === "tracker" && (
        <>
          <label for="add-work-type">Create in your tracker as</label>
          <select id="add-work-type" class="text-input" value={type} onChange={(e) => setType((e.target as HTMLSelectElement).value === "bug" ? "bug" : "story")}>
            <option value="story">Story</option>
            <option value="bug">Bug</option>
          </select>
        </>
      )}
      <label for="add-work-title">What to build</label>
      <input id="add-work-title" class="text-input" placeholder="Add a subtract(a, b) function to src/add.js" maxLength={200} value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
      <label for="add-work-description">Details <span class="muted">(optional)</span></label>
      <textarea id="add-work-description" class="text-input" rows={3} maxLength={4000} value={description} onInput={(e) => setDescription((e.target as HTMLTextAreaElement).value)} />
      <CriteriaEditor criteria={criteria} onChange={setCriteria} idPrefix="Criterion" proofCheck={proofCheck} />
      <div class="add-work__actions">
        <ActionButton label="Add work" request={intakeRequest(title, description, criteria, entry === "tracker" ? type : undefined)} paused={paused} onDone={reset} />
        <button type="button" class="link-button" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  );
}
