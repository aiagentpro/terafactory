// A regulatory pack's setup on Settings (ADR-099): terafactory reads
// the repository and proposes every setting with where it read it, drafts the
// documents it keeps for the project, and lists each control as Live or what
// it needs. A person confirms the proposals, confirms each document, gives
// the sign-off roles and turns the pack on; once on, every control is
// enforced. The server decides every step; this page only asks.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { complianceAction, fetchCompliance, fetchOrg, fetchSettings, orgSetMemberSignOffs, saveSettings, type ComplianceView, type OrgView } from "../api.ts";
import { PackRow, withoutEmpty } from "./PackSettings.tsx";
import type { SettingsPackOption, SettingsView } from "../../../cli/src/services/settings.ts";

type Settings = Record<string, unknown>;
// About what a line of an answer's box holds at the page's width, so a proposal shows whole without scrolling.
const ANSWER_CHARS_PER_LINE = 65;
type Thresholds = Record<string, { min?: number; max?: number }>;

const words = (key: string): string => `${key[0]!.toUpperCase()}${key.slice(1).replace(/_/g, " ")}`;
const at = (s: Settings, path: string): unknown => path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Settings)[k] : undefined), s);
const globs = (v: unknown): string => (Array.isArray(v) ? v.join(", ") : "");
const split = (t: string): string[] => t.split(",").map((x) => x.trim()).filter(Boolean);

/** The settings with every proposal applied where the project has not said otherwise: what the person is asked to confirm. */
function proposed(view: ComplianceView): Settings {
  const out = structuredClone(view.settings) as Settings;
  for (const p of view.proposals) {
    if (at(out, p.setting) !== undefined) continue;
    const path = p.setting.split(".");
    let node = out;
    for (const k of path.slice(0, -1)) node = (node[k] ??= {}) as Settings;
    node[path.at(-1)!] = structuredClone(p.value);
  }
  return out;
}

function set(s: Settings, path: string, value: unknown): Settings {
  const out = structuredClone(s);
  const keys = path.split(".");
  let node = out;
  for (const k of keys.slice(0, -1)) node = (node[k] && typeof node[k] === "object" ? node[k] : (node[k] = {})) as Settings;
  if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) delete node[keys.at(-1)!];
  else node[keys.at(-1)!] = value;
  return out;
}

/** What setup read and what the person confirms: the system's purpose and Annex III area, its paths, its checks and its evaluation. */
function SystemForm({ view, onSaved, busy, act }: { view: ComplianceView; onSaved: () => void; busy: boolean; act: (action: string, extra?: Record<string, unknown>, done?: string) => Promise<boolean> }): JSX.Element {
  const [draft, setDraft] = useState<Settings>(() => proposed(view));
  useEffect(() => setDraft(proposed(view)), [view]);
  const source = new Map(view.proposals.map((p) => [p.setting, p.source]));
  const from = (setting: string): JSX.Element | null => (source.has(setting) ? <span class="field__hint">{`Read from ${source.get(setting)}.`}</span> : null);
  const id = `cs-${view.pack}`;
  const thresholds = ((draft.evaluations as { thresholds?: Thresholds } | undefined)?.thresholds ?? {});
  const unconfirmed = view.proposals.some((p) => at(view.settings, p.setting) === undefined);
  return (
    <form class="pack-group" onSubmit={(e) => { e.preventDefault(); void act("save", { settings: draft }, "Saved: these settings now hold for every change the pack checks.").then((ok) => ok && onSaved()); }}>
      <span class="field">
        <label for={`${id}-purpose`}>What the system is for</label>
        <textarea id={`${id}-purpose`} class="text-input" rows={3} value={String(at(draft, "classification.purpose") ?? "")} onInput={(e) => setDraft(set(draft, "classification.purpose", (e.target as HTMLTextAreaElement).value))} />
        {from("classification.purpose")}
      </span>
      <span class="field">
        <label for={`${id}-category`}>Where the Act places it</label>
        <select id={`${id}-category`} class="text-input" value={String(at(draft, "classification.category") ?? "")} onChange={(e) => setDraft(set(draft, "classification.category", (e.target as HTMLSelectElement).value))}>
          <option value="">Choose…</option>
          {view.categories.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
        {from("classification.category")}
      </span>
      <span class="field">
        <label for={`${id}-provider`}>Who places the system on the market (the provider)</label>
        <input id={`${id}-provider`} class="text-input" value={String(at(draft, "provider.name") ?? "")} placeholder="Company name and address" onInput={(e) => setDraft(set(draft, "provider.name", (e.target as HTMLInputElement).value))} />
        <label for={`${id}-contact`}>How deployers and authorities reach them</label>
        <input id={`${id}-contact`} class="text-input" value={String(at(draft, "provider.contact") ?? "")} placeholder="An email address or phone number" onInput={(e) => setDraft(set(draft, "provider.contact", (e.target as HTMLInputElement).value))} />
        <span class="field__hint">The one thing only you can say: it is written into every document.</span>
      </span>
      {(["model", "data", "code", "evaluations"] as const).map((k) => (
        <span class="field" key={k}>
          <label for={`${id}-${k}`}>{`Where the ${k === "code" ? "code that uses the model" : k} is`}</label>
          <input id={`${id}-${k}`} class="text-input mono" value={globs(at(draft, `system.${k}`))} placeholder={`${k}/**`} onInput={(e) => setDraft(set(draft, `system.${k}`, split((e.target as HTMLInputElement).value)))} />
          {from(`system.${k}`) ?? <span class="field__hint">Paths or globs, separated by commas.</span>}
        </span>
      ))}
      {(["event_logging", "human_oversight"] as const).map((k) => (
        <span class="field" key={k}>
          <label for={`${id}-${k}`}>{k === "event_logging" ? "The test that proves the system logs its decisions (Art. 12)" : "The test that proves a person can override or stop it (Art. 14)"}</label>
          <input id={`${id}-${k}`} class="text-input mono" value={String((draft[k] as { command?: string } | undefined)?.command ?? "")} onInput={(e) => { const c = (e.target as HTMLInputElement).value.trim(); setDraft(set(draft, k, c ? { command: c } : undefined)); }} />
          {from(k) ?? <span class="field__hint">None found in the repository; open a ticket for it below.</span>}
        </span>
      ))}
      <span class="field">
        <label for={`${id}-report`}>The evaluation report (Art. 15)</label>
        <input id={`${id}-report`} class="text-input mono" value={String((draft.evaluations as { report?: string } | undefined)?.report ?? "")} onInput={(e) => setDraft(set(draft, "evaluations.report", (e.target as HTMLInputElement).value.trim()))} />
        {from("evaluations") ?? <span class="field__hint">None found; open a ticket for it below.</span>}
      </span>
      {Object.keys(thresholds).length > 0 && (
        <table class="detail-table">
          <caption>What the system must keep, from today's results</caption>
          <thead><tr><th scope="col">Metric</th><th scope="col">At least</th><th scope="col">At most</th></tr></thead>
          <tbody>{Object.entries(thresholds).map(([m, t]) => (
            <tr key={m}><th scope="row" class="mono">{m}</th>
              {(["min", "max"] as const).map((b) => <td key={b}><input aria-label={`${m} ${b === "min" ? "at least" : "at most"}`} class="text-input" type="number" step="any" value={t[b] ?? ""} onInput={(e) => { const v = (e.target as HTMLInputElement).value; setDraft(set(draft, `evaluations.thresholds.${m}.${b}`, v === "" ? undefined : Number(v))); }} /></td>)}
            </tr>
          ))}</tbody>
        </table>
      )}
      <div class="connection__actions">
        <button type="submit" class="action__button action__button--primary" disabled={busy}>{unconfirmed ? "Confirm what terafactory read" : "Save these settings"}</button>
      </div>
    </form>
  );
}

/**
 * One kept document: its status, then each part only the provider can state
 * as a field of its own, its question as the label and the agent's proposal
 * filled in, so the person accepts or corrects each and confirms them all in
 * one step. The whole text stays readable and editable beneath.
 */
export function DocumentRow({ pack, doc, busy, act }: { pack: string; doc: ComplianceView["documents"][number]; busy: boolean; act: (action: string, extra?: Record<string, unknown>, done?: string) => Promise<boolean> }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const latest = doc.latest;
  const [answers, setAnswers] = useState<string[]>(() => (latest?.parts ?? []).map((p) => p.proposed ?? ""));
  useEffect(() => setAnswers((latest?.parts ?? []).map((p) => p.proposed ?? "")), [latest?.version]);
  if (doc.repository_path) return <li class="compliance-doc"><div class="compliance-doc__head"><strong>{doc.title}</strong><span class="chip">{`In the repository at ${doc.repository_path}`}</span></div></li>;
  const status = !latest ? "Not drafted yet" : latest.confirmed ? `Confirmed v${latest.version} by ${latest.confirmed.by}` : doc.confirmed_version ? `v${latest.version} drafted; v${doc.confirmed_version} confirmed` : `v${latest.version} drafted by ${latest.by}`;
  const parts = latest?.parts ?? [];
  const proposed = parts.filter((p) => p.proposed).length;
  const unanswered = answers.filter((a) => a.trim() === "").length;
  const id = `doc-${pack}-${doc.id}`;
  return (
    <li class="compliance-doc">
      <div class="compliance-doc__head">
        <strong>{doc.title}</strong>
        <span class={`chip${latest?.confirmed ? " chip--done" : ""}`}>{status}</span>
      </div>
      {latest && !latest.confirmed && parts.length === 0 && (
        <div class="connection__actions"><button type="button" class="action__button action__button--primary" disabled={busy} onClick={() => void act("confirm", { document: doc.id, version: latest.version }, `${doc.title} v${latest.version} confirmed.`)}>{`Confirm v${latest.version}`}</button></div>
      )}
      {latest && !latest.confirmed && parts.length > 0 && (
        <form class="compliance-doc__parts" onSubmit={(e) => { e.preventDefault(); void act("answer", { document: doc.id, version: latest.version, answers }, `${doc.title}: your answers are in, and the document is confirmed.`); }}>
          <p class="field__hint">{`${parts.length} part${parts.length === 1 ? "" : "s"} only the provider can state${proposed > 0 ? `; the agent proposed ${proposed === parts.length ? "an answer for each" : `answers for ${proposed}`} from the repository. Accept or correct them` : ". Answer them"}, then confirm.`}</p>
          {proposed < parts.length && (
            <div class="notice notice--wait" role="status">
              <p>{`${parts.length - proposed} of these ${parts.length - proposed === 1 ? "has" : "have"} no proposed answer: this draft was written before the agent proposed answers, or without it. Draft the documents again to have every answer proposed for you to accept or correct.`}</p>
              <div class="connection__actions"><button type="button" class="action__button" disabled={busy} onClick={() => void act("draft")}>Draft again with proposed answers</button></div>
            </div>
          )}
          {parts.map((p, i) => (
            <span class="field" key={i}>
              <label for={`${id}-${i}`}>{`${p.question[0]!.toUpperCase()}${p.question.slice(1)}`}</label>
              <textarea id={`${id}-${i}`} class="text-input" rows={Math.min(10, Math.max(2, Math.ceil((answers[i] ?? "").length / ANSWER_CHARS_PER_LINE) + 1))} value={answers[i] ?? ""} placeholder={p.proposed ? undefined : "Only you can say this"} onInput={(e) => setAnswers(answers.map((a, j) => (j === i ? (e.target as HTMLTextAreaElement).value : a)))} />
              {p.proposed && answers[i] !== p.proposed && <button type="button" class="link-button" onClick={() => setAnswers(answers.map((a, j) => (j === i ? p.proposed! : a)))}>Put the proposal back</button>}
            </span>
          ))}
          <div class="connection__actions">
            <button type="submit" class="action__button action__button--primary" disabled={busy || unanswered > 0} title={unanswered > 0 ? `${unanswered} still to answer` : undefined}>{unanswered > 0 ? `Confirm (${unanswered} still to answer)` : "Confirm with these answers"}</button>
          </div>
        </form>
      )}
      {latest && (
        <details class="compliance-doc__text" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
          <summary>Read the whole document, or rewrite it</summary>
          <textarea aria-label={doc.title} class="text-input mono" rows={22} value={text ?? latest.text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
          {text !== null && <div class="connection__actions"><button type="button" class="action__button" disabled={busy} onClick={() => void act("edit", { document: doc.id, text }, `${doc.title}: your rewrite is kept as a new version.`).then((ok) => ok && setText(null))}>Keep my rewrite as a new version</button></div>}
          <p class="field__hint">{`Kept by terafactory, every version with who wrote or confirmed it.${doc.id === "technical_documentation" ? " Its evidence section is composed from the project's certificates and is not part of what you confirm." : ""}`}</p>
        </details>
      )}
    </li>
  );
}

/** Who signs for each role the pack asks for; on the platform an Admin gives the role here. */
function Roles({ view, busy, onChanged }: { view: ComplianceView; busy: boolean; onChanged: (note: string) => void }): JSX.Element {
  const [org, setOrg] = useState<OrgView | null>(null);
  useEffect(() => { if (view.managed) void fetchOrg().then((r) => r.ok && setOrg(r.body)); }, [view.managed]);
  return (
    <ul class="settings__runners">
      {view.roles.map((r) => {
        const holders = org?.members.filter((m) => m.signs_for.includes(r.role)) ?? [];
        return (
          <li key={r.role}>
            <strong>{words(r.role)}</strong>
            <span class="muted">{r.held === null ? " Given in Access & roles (signs_for)." : holders.length > 0 ? ` ${holders.map((m) => m.name ?? m.email).join(", ")}` : r.held ? " Someone holds it." : " No one holds it yet."}</span>
            {org && (
              <select aria-label={`Who signs as ${words(r.role).toLowerCase()}`} class="text-input" disabled={busy} value="" onChange={(e) => {
                const m = org.members.find((x) => x.account_id === (e.target as HTMLSelectElement).value);
                if (m) void orgSetMemberSignOffs(m.account_id, [...new Set([...m.signs_for, r.role])]).then((res) => onChanged(res.ok && res.body.ok ? `${m.email} now signs as ${words(r.role).toLowerCase()}.` : `Not given: ${res.ok ? "refused" : res.detail}. An Admin gives sign-off roles.`));
              }}>
                <option value="">Give this role to…</option>
                {org.members.filter((m) => !m.signs_for.includes(r.role)).map((m) => <option key={m.account_id} value={m.account_id}>{m.name ?? m.email}</option>)}
              </select>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A setup pack on Settings: off, setting up with its checklist, or on and enforced. */
export function ComplianceSetup({ pack, required }: { pack: SettingsPackOption; required: boolean }): JSX.Element {
  const [view, setView] = useState<ComplianceView | null>(null);
  const [state, setState] = useState(pack.state);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ readonly text: string; readonly bad: boolean } | null>(null);
  const load = async (): Promise<void> => {
    const r = await fetchCompliance(pack.id);
    if (r.ok) {
      setView(r.body);
      setState(r.body.state);
    } else setNote({ text: `Could not read the setup: ${r.detail}`, bad: true });
  };
  useEffect(() => { if (state !== "off") void load(); }, []);
  const act = async (action: string, extra: Record<string, unknown> = {}, done?: string): Promise<boolean> => {
    setBusy(true);
    setNote(null);
    const r = await complianceAction(pack.id, action, extra);
    setBusy(false);
    const ok = r.ok && r.body.ok;
    const detail = r.ok ? r.body.detail : r.detail;
    if (!ok) setNote({ text: detail ?? "refused", bad: true });
    else setNote({ text: action === "raise" ? `Opened ${r.ok ? r.body.ticket : ""}: send it to the factory from the backlog; once it merges, its control is ready.${detail ? ` ${detail}` : ""}` : action === "draft" && r.ok ? `Drafted ${(r.body.drafted ?? []).length} documents${r.body.by && r.body.by !== "terafactory" ? ` with ${r.body.by}, reading the repository` : " from the templates and the repository"}. Read each, then confirm it.` : done ?? "Done.", bad: false });
    if (ok) await load();
    return ok;
  };
  const name = pack.framework?.name ?? pack.id;
  if (state === "off" || !view) {
    return (
      <div class="pack-row" role="group" aria-label={name}>
        <span class="choice__text">
          <span class="choice__name">{name}</span>
          <span class="choice__hint">{`${pack.framework ? `${pack.framework.version}, read as of ${pack.framework.as_of}. ` : ""}${pack.controls.length} controls, every one checked on every change once it is on. terafactory reads the repository, proposes what it found and drafts the documents the law asks for; you confirm them.`}</span>
        </span>
        {state === "off" && <div class="connection__actions"><button type="button" class="action__button" disabled={busy} onClick={() => void act("start", {}, `${name} is being set up: nothing changes for your tickets until you turn it on.`)}>{`Set up ${name}`}</button></div>}
        {state !== "off" && !view && <p class="field__hint">Reading the setup…</p>}
        {note && <p class={`notice${note.bad ? " notice--stop" : ""}`} role="status">{note.text}</p>}
      </div>
    );
  }
  const r = view.readiness;
  const live = r.lines.filter((l) => l.live).length;
  const drafted = view.documents.some((d) => d.latest);
  return (
    <div class="pack-row" role="group" aria-label={name}>
      <span class="choice__text">
        <span class="choice__name">{name}</span>
        <span class="choice__hint">{state === "on" ? `On: all ${r.lines.length} lines are enforced on every change, and a change that misses one is not certified.` : r.applies ? `Setting up: ${live} of ${r.lines.length} ready. Nothing changes for your tickets until you turn it on.` : "You said the system is not a high-risk AI system: the pack does not apply. Switch it off, or choose its Annex III area."}</span>
      </span>
      <div class="pack-row__body">
        <details open={state === "setting_up"}>
          <summary>1. What terafactory read of the system</summary>
          <SystemForm view={view} onSaved={() => undefined} busy={busy} act={act} />
        </details>
        <details open={state === "setting_up" && Object.keys(view.settings).length > 0}>
          <summary>{`2. The documents terafactory keeps (${view.documents.filter((d) => d.confirmed_version !== null || d.repository_path).length} of ${view.documents.length} confirmed)`}</summary>
          <p class="field__hint">Drafted from the repository and your answers above; only parts the provider alone can state are left for you. A change that touches what a document describes gets its update drafted, and the risk owner's sign-off confirms it.</p>
          {!view.settings["provider"] && <p class="field__hint">Name the provider in step 1 first: every document is written for them.</p>}
          <div class="connection__actions"><button type="button" class="action__button" disabled={busy || !view.settings["provider"]} onClick={() => void act("draft")}>{busy ? "Drafting… this takes a few minutes" : drafted ? "Draft them again from the repository" : "Draft the documents"}</button></div>
          <ul class="compliance-docs">{view.documents.map((d) => <DocumentRow key={d.id} pack={pack.id} doc={d} busy={busy} act={act} />)}</ul>
        </details>
        <details open={state === "setting_up" && view.roles.some((x) => x.held === false)}>
          <summary>3. Who signs</summary>
          <p class="field__hint">On a change to the model or its data, the risk owner accepts the remaining risk and confirms the documents' updates, and the compliance officer signs the conformity assessment. Any other change needs no one.</p>
          <Roles view={view} busy={busy} onChanged={(text) => { setNote({ text, bad: text.startsWith("Not given") }); void load(); }} />
        </details>
        <details open={state === "setting_up"}>
          <summary>{`4. Every control (${live} of ${r.lines.length} ready)`}</summary>
          <ul class="settings__runners">{r.lines.map((l) => <li key={l.id}><span class={l.live ? "seal" : "muted"}>{l.live ? "Ready" : "Needs"}</span>{` ${l.title}`}{!l.live && <span class="muted">{`: ${l.needs.join(", ")}`}</span>}</li>)}</ul>
          {view.missing.length > 0 && (
            <>
              <p class="field__hint">What the system itself lacks can be built by the factory like any ticket:</p>
              <ul class="settings__runners">{view.missing.map((m) => <li key={m.need}>{m.title} <button type="button" class="link-button" disabled={busy} onClick={() => void act("raise", { need: m.need })}>Open a ticket for it</button></li>)}</ul>
            </>
          )}
        </details>
        {note && <p class={`notice${note.bad ? " notice--stop" : ""}`} role="status">{note.text}</p>}
        <div class="connection__actions">
          {state === "setting_up" && r.applies && <button type="button" class="action__button action__button--primary" disabled={busy || !r.ready} title={r.ready ? undefined : "Every line must be ready first"} onClick={() => void act("turn-on", {}, `${name} is on: every control is checked on every change from now on.`)}>{`Turn ${name} on`}</button>}
          {state === "setting_up" && r.applies && !r.ready && <span class="field__hint" role="status">{`Not yet: ${[...new Set(r.lines.filter((l) => !l.live).flatMap((l) => l.needs))].join("; ")}.`}</span>}
          {!required && <button type="button" class="action__button action__button--stop" disabled={busy} onClick={() => { if (window.confirm(`Switch ${name} off? Its documents stay kept, with every version.`)) void act("off", {}, `${name} is off.`); }}>Switch off</button>}
        </div>
      </div>
    </div>
  );
}

/**
 * The Compliance page (Manage, Compliance): every regulatory pack of
 * terafactory's in one place, the only place they are switched on. A pack
 * with a setup is set up and turned on through it; a pack without one is
 * switched on with its settings and saved here.
 */
export function CompliancePage({ initial = null }: { initial?: SettingsView | null }): JSX.Element {
  const [view, setView] = useState<SettingsView | null>(initial);
  const [packs, setPacks] = useState<Readonly<Record<string, Readonly<Record<string, unknown>>>>>(() => (initial ? plainPacks(initial) : {}));
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<{ readonly text: string; readonly bad: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async (): Promise<void> => {
    const r = await fetchSettings();
    if (!r.ok) return setProblem(r.detail);
    setView(r.body);
    setPacks(plainPacks(r.body));
  };
  useEffect(() => { if (!initial) void load(); }, []);
  if (problem) return <p class="notice">{`Compliance could not load: ${problem}.`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading compliance"></div>;
  const others = view.pack_options.filter((p) => !p.setup);
  const save = async (): Promise<void> => {
    setBusy(true);
    setNote(null);
    // A pack's settings go without what was left empty; the loader names what is still missing.
    const r = await saveSettings({ packs: Object.fromEntries(Object.entries(packs).map(([id, st]) => [id, (withoutEmpty(st) ?? {}) as Record<string, unknown>])) });
    setBusy(false);
    if (!r.ok) return setNote({ text: r.detail, bad: true });
    setNote({ text: r.body.outcome === "unchanged" ? "Nothing changed." : "Saved: the next ticket is checked with these packs.", bad: false });
    await load();
  };
  const missing = view.required_packs.filter((id) => !(id in view.values.packs));
  return (
    <section class="connections settings-page compliance-page" aria-labelledby="compliance-title">
      <header class="settings-page__head">
        <h1 id="compliance-title">Compliance</h1>
        <p class="muted">Packs that check every change against a law or standard, record evidence per control for an assessment, and ask the people responsible to sign where the law says so. Evidence for each control, never a statement that the project complies.</p>
      </header>
      <div class="panel">
        {view.pack_options.filter((p) => p.setup).map((p) => <div key={p.id} class="compliance-page__section"><ComplianceSetup pack={p} required={view.required_packs.includes(p.id)} /></div>)}
        {others.length > 0 && (
          <div class="compliance-page__section">
            {others.map((p) => {
              const required = view.required_packs.includes(p.id);
              return <PackRow key={p.id} pack={p} on={p.id in packs || required} required={required} value={packs[p.id] ?? {}}
                onToggle={(on) => setPacks(on ? { ...packs, [p.id]: view.values.packs[p.id] ?? {} } : Object.fromEntries(Object.entries(packs).filter(([id]) => id !== p.id)))}
                onChange={(next) => setPacks({ ...packs, [p.id]: next })} />;
            })}
            {missing.length > 0 && <p class="notice" role="status">{`Your organization requires ${missing.join(" and ")}: switch it on above and save.`}</p>}
            {view.packs_elsewhere.length > 0 && <p class="field__hint">{`Also pinned in agentic.config.yaml: ${view.packs_elsewhere.join(", ")}.`}</p>}
            {note && <p class={`notice${note.bad ? " notice--stop" : ""}`} role="status">{note.text}</p>}
            <div class="connection__actions"><button type="button" class="action__button action__button--primary" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save these packs"}</button></div>
          </div>
        )}
      </div>
    </section>
  );
}

/** The packs without a setup the project has on, with their settings: what this page's Save sends (a pack with a setup is its setup's). */
function plainPacks(view: SettingsView): Record<string, Readonly<Record<string, unknown>>> {
  const plain = new Set(view.pack_options.filter((p) => !p.setup).map((p) => p.id));
  return Object.fromEntries(Object.entries(view.values.packs).filter(([id]) => plain.has(id)));
}
