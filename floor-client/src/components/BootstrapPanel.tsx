// The project's environment in Settings (BOOT.3, BOOT.4, BOOT.7): where it
// stands, in the same words the environment page uses, and the way there. The
// proof itself, live, and the findings with their actions are on that page.
// A finding is never only a warning: its row offers apply, raise or dismiss.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { BootstrapView } from "../../../cli/src/services/bootstrap-control.ts";
import type { Finding } from "../../../cli/src/bootstrap/findings.ts";
import { applyFindingFix, dismissFinding, fetchBootstrap, raiseFinding } from "../api.ts";
import { Link } from "./Link.tsx";

const SEVERITY_WORDS: Readonly<Record<Finding["severity"], string>> = { high: "High", medium: "Medium", low: "Low" };

/** What applying a fix did, in a person's words. */
const appliedWords = (b: { committed?: boolean; kept?: boolean; pull_request?: { readonly number: number } }): string =>
  b.pull_request ? `Opened pull request #${b.pull_request.number}. Once it is merged, prove the environment again to read the reports.`
    : b.kept ? "Applied: it is in the project's settings now, for the next ticket."
      : b.committed ? "Applied on the policy branch for review." : "Nothing to change.";

/** One finding with what can be done about it: apply its fix, raise it as a story, or dismiss it with a reason. */
export function FindingRow({ f, tracker, onChanged }: { f: Finding; tracker: string; onChanged: () => void }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  type Done = { ticket?: string; note?: string; committed?: boolean; kept?: boolean; pull_request?: { readonly number: number; readonly url: string } };
  const act = async (go: () => Promise<{ ok: true; body: { ok: boolean } & Done } | { ok: false; detail: string }>, done: (b: Done) => string): Promise<void> => {
    setBusy(true);
    setNote(null);
    const r = await go();
    setBusy(false);
    if (!r.ok) return setNote(`Not done: ${r.detail}`);
    setNote(done(r.body));
    onChanged();
  };
  const open = f.status === "open";
  return (
    <li class="finding" data-severity={f.severity}>
      <p class="finding__title"><strong>{f.title}</strong>{` · ${SEVERITY_WORDS[f.severity]} · ${f.status}${f.ticket ? ` as ${f.ticket}` : ""}`}{f.pull_request && <>{" · "}<a href={f.pull_request.url} target="_blank" rel="noreferrer">{`pull request #${f.pull_request.number}`}</a></>}</p>
      <p class="field__hint">{f.detail}</p>
      {f.evidence.length > 0 && <ul class="settings__runners">{f.evidence.map((e) => <li key={e} class="mono">{e}</li>)}</ul>}
      <p class="field__hint">{`Proposed fix: ${f.fix.detail}`}</p>
      {note && <p class={`notice${note.startsWith("Not done") ? " connection__status--bad" : ""}`} role="status">{note}</p>}
      {open && (
        <div class="connection__actions">
          {f.fix.auto_applicable && <button type="button" class="action__button action__button--primary" disabled={busy} onClick={() => void act(() => applyFindingFix(f.id), appliedWords)}>{f.fix.change?.kind === "open_ci_pull_request" ? "Open the pull request" : "Apply the fix"}</button>}
          {!f.fix.auto_applicable && f.fix.type !== "external_input" && tracker !== "none" && <button type="button" class="action__button" disabled={busy} onClick={() => void act(() => raiseFinding(f.id), (b) => `Raised as ${b.ticket}.${b.note ? ` ${b.note}` : ""}`)}>Raise as a story</button>}
          <button type="button" class="action__button" disabled={busy} onClick={() => setReason(reason === null ? "" : null)}>Dismiss…</button>
        </div>
      )}
      {!open && f.status === "raised" && f.ticket && f.evidence.length > 0 && tracker !== "none" && (
        <div class="connection__actions">
          <button type="button" class="action__button" disabled={busy} onClick={() => void act(() => raiseFinding(f.id), (b) => b.note ?? `Added the evidence to ${b.ticket}.`)}>{`Add the latest evidence to ${f.ticket}`}</button>
        </div>
      )}
      {open && reason !== null && (
        <div class="field">
          <label for={`dismiss-${f.id}`}>Why it is dismissed</label>
          <input id={`dismiss-${f.id}`} class="text-input" value={reason} onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
          <button type="button" class="action__button" disabled={busy || reason.trim() === ""} onClick={() => void act(() => dismissFinding(f.id, reason), () => "Dismissed.")}>Dismiss</button>
        </div>
      )}
    </li>
  );
}

/** Settings' summary of the environment: the readiness sentence and the way to the proof. */
export function BootstrapPanel(): JSX.Element {
  const [view, setView] = useState<BootstrapView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void fetchBootstrap().then((r) => (r.ok ? setView(r.body) : setError(r.detail)));
  }, []);
  if (error) return <p class="notice connection__status--bad" role="status">{`The environment could not be read: ${error}`}</p>;
  if (!view) return <p class="field__hint">Reading the project's environment…</p>;
  const open = view.findings.filter((f) => f.status === "open").length;
  return (
    <div class="field">
      <p class={`env-summary env-summary--${view.readiness.tone}`} role="status"><strong>{view.readiness.headline}</strong>{view.readiness.detail ? ` ${view.readiness.detail}` : ""}</p>
      <p class="field__hint">{open > 0 ? `${open} finding${open === 1 ? "" : "s"} wait for you: apply, raise as a story, or dismiss.` : "No findings wait for you."}</p>
      <div class="connection__actions"><Link class="action__button" href="/environment">{view.run.state === "running" || view.run.state === "queued" ? "Watch the proof" : "Open the environment"}</Link></div>
    </div>
  );
}
