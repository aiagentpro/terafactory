// Set up the agent: one card where the line needs an agent, so a
// person chooses it and pastes its key in one place instead of going from
// Connections to Settings. A key the organization already saved is used as
// it is; the server tests a new one before anything is chosen.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchAgentSetup, setUpAgent, type AgentSetupView } from "../api.ts";
import { agentName } from "../board.ts";
import { AgentBadge } from "./Board.tsx";

type Agent = AgentSetupView["agents"][number];

/** What an agent runs on, in a line under its name. */
function runsOn(a: Agent, keys: boolean): string {
  if (a.saved) return `Uses your organization's saved ${a.saved}`;
  if (!keys) return a.ready ? "Ready on this machine" : "Not ready on this machine: see Settings";
  const first = a.kinds[0]?.label;
  if (a.runs_on) return `Runs on ${a.runs_on.replace(/;.*$/, "")}${first ? `, or on your ${first}` : ""}`;
  return first ? `Uses an ${first}` : "Takes a key";
}

type KeyKind = Agent["kinds"][number];

/** The values typed for `kind`, without empty fields or another kind's. */
export const typedValues = (kind: KeyKind, values: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter(([f, v]) => v.trim() !== "" && kind.fields.some((x) => x.name === f)));

/** Whether a field the kind needs is still empty. */
export const keyMissing = (kind: KeyKind, typed: Readonly<Record<string, string>>): boolean => kind.fields.some((f) => !f.optional && !typed[f.name]);

/** A model key's fields: where it comes from when an agent takes several, then each value, and where to get one. */
export function KeyFields({ idPrefix, kinds, kind, onKind, values, onValues }: { idPrefix: string; kinds: readonly KeyKind[]; kind: KeyKind; onKind: (id: string) => void; values: Readonly<Record<string, string>>; onValues: (next: Record<string, string>) => void }): JSX.Element {
  const id = (part: string) => `${idPrefix}-${part}`;
  return (
    <div class="agent-setup__key">
      {kinds.length > 1 && (
        <span class="connection__field">
          <label for={id("kind")}>Key from</label>
          <select id={id("kind")} class="text-input" value={kind.id} onChange={(e) => onKind((e.target as HTMLSelectElement).value)}>
            {kinds.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
        </span>
      )}
      {kind.fields.map((f) => (
        <span key={f.name} class="connection__field">
          <label for={id(f.name)}>{f.secret && kind.fields.length === 1 ? kind.label : f.label}{f.optional && <span class="muted"> (optional)</span>}</label>
          {f.name === "GOOGLE_SERVICE_ACCOUNT_JSON"
            ? <textarea id={id(f.name)} class="text-input" rows={3} autoComplete="off" value={values[f.name] ?? ""} onInput={(e) => onValues({ ...values, [f.name]: (e.target as HTMLTextAreaElement).value })} />
            : <input id={id(f.name)} class="text-input" type={f.secret ? "password" : "text"} autoComplete="off" spellcheck={false} value={values[f.name] ?? ""} onInput={(e) => onValues({ ...values, [f.name]: (e.target as HTMLInputElement).value })} />}
        </span>
      ))}
      {kind.help && <span class="field__hint">{`${kind.help.note[0]!.toUpperCase()}${kind.help.note.slice(1)}. `}<a href={kind.help.url} target="_blank" rel="noopener noreferrer">Get one</a></span>}
    </div>
  );
}

/** Why the card was not loaded, for a person without the role that chooses the agent. */
const NOT_YOURS = "No agent is set up yet, so no ticket is built. An Engineering Lead sets it up here; an Admin can take that role under the organization's People.";

export function AgentSetup({ initial = null, onDone }: { initial?: AgentSetupView | null; onDone?: () => void }): JSX.Element {
  const [view, setView] = useState<AgentSetupView | null>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [kind, setKind] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [otherKey, setOtherKey] = useState(false);
  const [status, setStatus] = useState<{ readonly tone: "ok" | "bad" | "wait"; readonly text: string } | null>(null);
  useEffect(() => {
    if (initial) return;
    void fetchAgentSetup().then((r) => (r.ok ? setView(r.body) : setProblem(r.failure_mode === "authz.denied" ? NOT_YOURS : `The agents could not load: ${r.detail}.`)));
  }, []);
  if (problem) return <p class="notice" role="status">{problem}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the agents" />;
  const picked = view.agents.find((a) => a.agent === (agent ?? view.suggested ?? view.chosen ?? view.agents[0]?.agent)) ?? view.agents[0];
  if (!picked) return <p class="notice">No agent can be chosen for this project.</p>;
  const name = agentName(picked.agent);
  // A key is asked for on a server, unless one is saved or the agent runs without one; a person may still give another.
  const asksKey = view.keys && picked.kinds.length > 0 && (otherKey || (!picked.saved && !picked.runs_on));
  const chosenKind = picked.kinds.find((k) => k.id === kind) ?? picked.kinds[0];
  const typed = chosenKind ? typedValues(chosenKind, values) : {};
  const missing = asksKey && chosenKind ? !view.can_save_key || keyMissing(chosenKind, typed) : false;
  const usable = asksKey || picked.ready;
  const pick = (a: string): void => {
    setAgent(a);
    setKind(null);
    setValues({});
    setOtherKey(false);
    setStatus(null);
  };
  const submit = async (): Promise<void> => {
    setStatus({ tone: "wait", text: asksKey ? `Testing the key with ${chosenKind?.label.replace(/ API key$/, "") ?? "its provider"}…` : `Choosing ${name}…` });
    const r = await setUpAgent({ agent: picked.agent, ...(asksKey && chosenKind ? { kind: chosenKind.id, values: typed } : {}) });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setValues({});
    setStatus({ tone: "ok", text: `${name} builds your tickets now, on ${r.body.model}. The line takes the next ticket on its next pass.` });
    onDone?.();
  };
  const id = (part: string) => `agent-setup-${part}`;
  return (
    <section class="panel agent-setup" id="agent-setup" aria-labelledby={id("title")}>
      <h2 id={id("title")}>{view.chosen ? "Change the agent that builds your tickets" : "Set up the agent that builds your tickets"}</h2>
      <p class="muted">{view.keys
        ? "Nothing is built until an agent is set up. It runs on your organization's own model key, so spend is on your bill; the key is kept encrypted and never shown again."
        : "Nothing is built until an agent is set up. It runs on this machine with its own sign-in."}</p>
      <form class="agent-setup__form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <fieldset class="agent-setup__choices">
          <legend class="visually-hidden">Agent</legend>
          {view.agents.map((a) => (
            <label key={a.agent} class={`agent-setup__choice${a.agent === picked.agent ? " agent-setup__choice--on" : ""}`}>
              <input type="radio" name="agent" value={a.agent} checked={a.agent === picked.agent} onChange={() => pick(a.agent)} />
              <AgentBadge agent={a.agent} size={24} />
              <span class="agent-setup__who">
                <strong>{agentName(a.agent)}{a.agent === view.chosen && <span class="muted"> (building now)</span>}</strong>
                <span class="muted">{runsOn(a, view.keys)}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {asksKey && chosenKind && (view.can_save_key
          ? <KeyFields idPrefix="agent-setup" kinds={picked.kinds} kind={chosenKind} onKind={(k) => { setKind(k); setValues({}); }} values={values} onValues={setValues} />
          : <p class="field__hint">{`${name} needs a model key, and only an organization Admin saves one. Ask an Admin to save it here or under the organization's Settings, Agent keys; then choose ${name}.`}</p>)}
        <span class="connection__actions">
          <button type="submit" class="action__button action__button--primary" disabled={!usable || missing || status?.tone === "wait"}>{asksKey ? `Test the key and use ${name}` : `Use ${name}`}</button>
          {view.keys && picked.kinds.length > 0 && (picked.saved || picked.runs_on) && <button type="button" class="link-button" onClick={() => { setOtherKey(!otherKey); setValues({}); }}>{otherKey ? "Keep the saved key" : picked.saved ? "Use a different key" : "Use a key of your own"}</button>}
        </span>
        {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
      </form>
    </section>
  );
}

/**
 * The card where the line needs an agent: shown while it does, and kept after
 * the agent is set up so its confirmation is read, not swept away by the
 * refreshed line. A person who cannot choose the agent is told who can.
 */
export function AgentSetupWhenNeeded({ needed, canSetUp, onDone }: { needed: boolean; canSetUp: boolean; onDone?: (() => void) | undefined }): JSX.Element | null {
  const [shown, setShown] = useState(needed);
  useEffect(() => {
    if (needed) setShown(true);
  }, [needed]);
  if (!shown && !needed) return null;
  if (!canSetUp) return needed ? <p class="notice" role="status">{NOT_YOURS}</p> : null;
  return <AgentSetup {...(onDone ? { onDone } : {})} />;
}
