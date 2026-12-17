// The Settings page: the agent, the runner, the
// inspector station, the project's named checks and their reports (
// ADR-066), the required
// checks, the attempt limit and merging, chosen here
// instead of in agentic.config.yaml. It shows the values in force and which
// agents and runners can work on this machine; the server refuses what cannot
// work and commits a save on the default branch naming who made it.

import type { ComponentChildren, JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { SettingsCheck, SettingsInput, SettingsValues, SettingsView } from "../../../cli/src/services/settings.ts";
import type { NarrativeMeta } from "../../../cli/src/services/narrative.ts";
import type { AgentCatalog } from "../../../cli/src/services/model-catalog.ts";
import type { AgentReadiness } from "../../../cli/src/harness/readiness.ts";
import { approveNarrative, draftNarrative, draftChecks, fetchAgentReadiness, fetchModels, fetchSecrets, fetchSettings, publicationText, removeSecret, saveSettings, setSecret } from "../api.ts";
import type { SecretsView } from "../../../cli/src/services/project-secrets.ts";
import { ModelChoice } from "./ModelChoices.tsx";
import { BootstrapPanel } from "./BootstrapPanel.tsx";
import { Link } from "./Link.tsx";
import { ActionButton } from "./Controls.tsx";
import { at } from "../base.ts";
import { ProjectChecklist } from "./Onboarding.tsx";
import { buildersOf, expectedIndependence, proposeInspector, type ProposedIndependence } from "../../../cli/src/services/inspector-proposal.ts";

// What a certificate says about the inspection, as Settings words it.
const INDEPENDENCE_WORDS: Readonly<Record<ProposedIndependence, string>> = {
  different_vendor: "an inspection by a different vendor's agent",
  different_session: "an inspection by a different session of the same vendor's agent",
};

const TEST_REPORT_OPTIONS = [["none", "None: pass or fail for the whole check"], ["junit-xml", "JUnit XML"], ["tap", "TAP"], ["go-test", "Go (go test -v)"], ["json-test-reporter", "JSON (Jest-style)"]] as const;
// A new report is read from the check's folder by default; the person changes it when the runner writes elsewhere.
const DEFAULT_REPORT_PATH = "test-results.xml";
const gateOf = (name: string): string => `command.${name}`;
// A check that runs a CI job's steps shows them whole, up to this many lines before it scrolls.
const MAX_SCRIPT_ROWS = 12;
// A new service is looked for beside the check, as CI services are.
const NEW_NEED = { name: "", host: "localhost", port: 0 } as const;
type Need = NonNullable<SettingsCheck["needs"]>[number];

/** One check's row: its name, whether it is required, its command, and behind a fold its per-test report and the services it needs. */
function CheckRow({ check, index, required, onRequired, onChange, onRemove }: { check: SettingsCheck; index: number; required: boolean; onRequired: (on: boolean) => void; onChange: (next: SettingsCheck) => void; onRemove: () => void }): JSX.Element {
  const id = `settings-check-${index}`;
  const extras = [check.report ? `reports each test (${check.report.format})` : null, check.needs && check.needs.length > 0 ? `needs ${check.needs.map((n) => n.name || "a service").join(" and ")}` : null].filter((x): x is string => x !== null);
  return (
    <div class="check-row" role="group" aria-label={check.name ? `Check ${check.name}` : "New check"}>
      <div class="check-row__head">
        <span class="field">
          <label for={`${id}-name`}>Name</label>
          <input id={`${id}-name`} class="text-input mono" value={check.name} onInput={(e) => onChange({ ...check, name: (e.target as HTMLInputElement).value })} />
        </span>
        <label class="choice choice--inline"><input type="checkbox" checked={required} disabled={check.name === "" || check.run.trim() === ""} onChange={(e) => onRequired((e.target as HTMLInputElement).checked)} /><span class="choice__name">Required to certify</span></label>
        <button type="button" class="link-button check-row__remove" aria-label={`Remove ${check.name || "this check"}`} onClick={onRemove}>Remove</button>
      </div>
      <span class="field">
        <label for={`${id}-run`}>Command</label>
        <textarea id={`${id}-run`} class="text-input mono" rows={Math.min(MAX_SCRIPT_ROWS, check.run.split("\n").length)} value={check.run} onInput={(e) => onChange({ ...check, run: (e.target as HTMLTextAreaElement).value })} />
      </span>
      <details class="check-row__more" open={check.name === ""}>
        <summary>{extras.length > 0 ? `Per-test report and services: ${extras.join(", ")}` : "Per-test report and services"}</summary>
        <div class="check-row__more-body">
          <span class="field">
            <label for={`${id}-report`}>How it reports each test</label>
            <select id={`${id}-report`} class="text-input" value={check.report?.format ?? "none"} onChange={(e) => {
              const format = (e.target as HTMLSelectElement).value;
              onChange(format === "none" ? { name: check.name, run: check.run, ...(check.needs ? { needs: check.needs } : {}) } : { ...check, report: { format: format as NonNullable<SettingsCheck["report"]>["format"], path: check.report?.path ?? DEFAULT_REPORT_PATH } });
            }}>
              {TEST_REPORT_OPTIONS.map(([f, label]) => <option key={f} value={f}>{label}</option>)}
            </select>
          </span>
          {check.report && (
            <span class="field">
              <label for={`${id}-report-path`}>Report file, inside the repository</label>
              <input id={`${id}-report-path`} class="text-input mono" value={check.report.path} onInput={(e) => onChange({ ...check, report: { ...check.report!, path: (e.target as HTMLInputElement).value } })} />
            </span>
          )}
          <fieldset class="settings__needs">
            <legend>Needs running</legend>
            <p class="field__hint">A service the check needs beside it, as its CI starts one (a database, a cache). When one is down the ticket stops for repair instead of the agent being told the check failed.</p>
            {(check.needs ?? []).map((n, j) => {
              const setNeed = (next: Need): void => onChange({ ...check, needs: (check.needs ?? []).map((x, k) => (k === j ? next : x)) });
              return (
                <div key={j} class="settings__need" role="group" aria-label={`${check.name || "check"} service ${j + 1}`}>
                  <input class="text-input" aria-label={`Service ${j + 1} name`} placeholder="postgres" value={n.name} onInput={(e) => setNeed({ ...n, name: (e.target as HTMLInputElement).value })} />
                  <input class="text-input mono" aria-label={`Service ${j + 1} host`} value={n.host} onInput={(e) => setNeed({ ...n, host: (e.target as HTMLInputElement).value })} />
                  <input class="text-input mono" type="number" min={1} max={65535} aria-label={`Service ${j + 1} port`} value={n.port || ""} onInput={(e) => setNeed({ ...n, port: Number((e.target as HTMLInputElement).value) })} />
                  <button type="button" class="link-button" onClick={() => onChange({ ...check, needs: (check.needs ?? []).filter((_, k) => k !== j) })}>{`Remove ${n.name || `service ${j + 1}`}`}</button>
                </div>
              );
            })}
            <button type="button" class="link-button" onClick={() => onChange({ ...check, needs: [...(check.needs ?? []), { ...NEW_NEED }] })}>Add a service</button>
          </fieldset>
        </div>
      </details>
    </div>
  );
}

/** A group of Settings: its name and what it decides on the left, its controls on the right. */
/** The codebase narrative: what terafactory keeps, a draft by the agent for the person to correct, and its approval. */
function NarrativeField({ meta }: { meta: NarrativeMeta | null }): JSX.Element {
  const [state, setState] = useState<{ readonly text: string | null; readonly by: string | null; readonly busy: boolean; readonly note: string | null }>({ text: null, by: null, busy: false, note: null });
  const ask = async (): Promise<void> => {
    setState({ text: null, by: null, busy: true, note: null });
    const r = await draftNarrative();
    if (!r.ok) return setState({ text: null, by: null, busy: false, note: `Could not draft it: ${r.detail}` });
    if (!r.body.ok) return setState({ text: null, by: null, busy: false, note: `Could not draft it: ${r.body.detail}` });
    setState({ text: r.body.narrative, by: r.body.drafted_by, busy: false, note: null });
  };
  const approve = async (): Promise<void> => {
    if (state.text === null) return;
    setState({ ...state, busy: true, note: null });
    const r = await approveNarrative(state.text);
    if (!r.ok) return setState({ ...state, busy: false, note: `Not saved: ${r.detail}` });
    if (!r.body.ok) return setState({ ...state, busy: false, note: `Not saved: ${r.body.detail ?? "refused"}` });
    setState({ text: null, by: null, busy: false, note: r.body.committed ? "Saved in Terafactory's own narrative file, never in AGENTS.md: every agent session reads it from now on." : "Written to Terafactory's own narrative file, never to AGENTS.md; commit it with the next policy change." });
  };
  return (
    <div class="field">
      <p class="field__hint">{meta ? `The codebase narrative was written ${meta.date} by ${meta.by}, for base ${meta.base}.` : "No codebase narrative is kept yet."}</p>
      {state.text !== null && (
        <>
          <p class="notice" role="status">{`Drafted by ${state.by}, reading the repository without changing it. Correct what is wrong, then approve: nothing is written before that.`}</p>
          <label for="settings-narrative">The narrative</label>
          <textarea id="settings-narrative" class="text-input mono" rows={18} value={state.text} onInput={(e) => setState({ ...state, text: (e.target as HTMLTextAreaElement).value })} />
        </>
      )}
      {state.note && <p class={`notice${state.note.startsWith("Could not") || state.note.startsWith("Not saved") ? " connection__status--bad" : ""}`} role="status">{state.note}</p>}
      <div class="connection__actions">
        <button type="button" class="action__button" disabled={state.busy} onClick={() => void ask()}>{state.busy && state.text === null ? "Drafting…" : "Ask the agent to draft the narrative"}</button>
        {state.text !== null && <button type="button" class="action__button action__button--primary" disabled={state.busy} onClick={() => void approve()}>Approve and save</button>}
      </div>
    </div>
  );
}

function Section({ id, title, lead, children }: { id: string; title: string; lead: string; children: ComponentChildren }): JSX.Element {
  return (
    <div class="sheet__row" role="group" aria-labelledby={id}>
      <div class="sheet__lead"><h2 id={id}>{title}</h2><p>{lead}</p></div>
      <div class="sheet__body">{children}</div>
    </div>
  );
}

// The three security gates and what each scanner choice means, in the words Settings shows (ADR-117).
const SECURITY_GATES = [
  { key: "sast", gate: "security.sast", title: "Code scanning", hint: "Flaws in the code itself: injection, unsafe commands, weak cryptography, unsafe deserialisation." },
  { key: "secrets", gate: "security.secrets", title: "Secret scanning", hint: "Keys, tokens and passwords written into the code." },
  { key: "deps", gate: "security.deps", title: "Dependency scanning", hint: "Packages with known vulnerabilities, and the version that fixes each." },
] as const;
const SCANNER_WORDS: Readonly<Record<string, string>> = {
  none: "Off",
  terafactory: "Terafactory's scanners (Bandit, eslint-plugin-security, Opengrep)",
  semgrep: "Semgrep, on your own Semgrep account",
  snyk: "Snyk",
  sonar: "Sonar (SonarQube Server or Cloud)",
  gitleaks: "Gitleaks",
  trivy: "Trivy",
};

/** Which scanner each security gate runs, whether it is required to certify, and whose account a scanner on one runs on (ADR-117). */
function SecuritySection({ view, values, set }: { view: SettingsView; values: SettingsValues; set: <K extends keyof SettingsValues>(key: K, value: SettingsValues[K]) => void }): JSX.Element {
  const sec = values.security;
  const required = (gate: string): boolean => values.required_gates.includes(gate);
  const setRequired = (gate: string, on: boolean): void => set("required_gates", on ? [...values.required_gates.filter((g) => g !== gate), gate] : values.required_gates.filter((g) => g !== gate));
  return (
    <Section id="settings-security" title="Security" lead="Every change is scanned while it is built, and its base the same way. A required scanner fails a change only on findings it introduced, at or above the severity below, and the builder is told each one to fix before anyone reviews it.">
      {SECURITY_GATES.map((g) => {
        const chosen = sec[g.key];
        const account = view.security_accounts[chosen];
        return (
          <div key={g.key} class="settings__scanner">
            <span class="field">
              <label for={`settings-security-${g.key}`}>{g.title}</label>
              <select id={`settings-security-${g.key}`} class="text-input" value={chosen} onChange={(e) => set("security", { ...sec, [g.key]: (e.target as HTMLSelectElement).value })}>
                {view.security_options[g.key].map((o) => <option key={o} value={o}>{SCANNER_WORDS[o] ?? o}</option>)}
              </select>
              <span class="field__hint">{g.hint}</span>
            </span>
            {account && (
              <p class="field__hint" role="status">
                {account.yours
                  ? `Runs on your own ${account.label} account, from this project's secrets.`
                  : account.platform
                    ? `Runs on Terafactory's ${account.label}. To use your own, add ${account.credentials.join(" and ")} under Secrets for checks.`
                    : `Needs your ${account.label} account: add ${account.credentials.join(" and ")} under Secrets for checks. Until then the scan does not run.`}
              </p>
            )}
            {chosen === "sonar" && <p class="field__hint">Each scan is analysed in a project of its own on the Sonar server, deleted afterwards, so the token needs permission to create projects. For SonarQube Cloud also add SONAR_ORGANIZATION.</p>}
            {g.key === "secrets" && chosen === "none" && view.managed && <p class="field__hint" role="status">Secret scanning is off for this project. Terafactory scans every hosted project's changes for secrets unless its Engineering Lead turns it off, as was done here; the settings history shows who and when.</p>}
            {chosen === "none" && required(g.gate) && <p class="field__hint" role="status">{`${g.gate} is still required, so with no scanner it is NOT_RUN on every change and no change certifies; choose a scanner or stop requiring it.`}</p>}
            {(chosen !== "none" || required(g.gate)) && (
              <label class="choice"><input type="checkbox" checked={required(g.gate)} onChange={(e) => setRequired(g.gate, (e.target as HTMLInputElement).checked)} /><span class="choice__text"><span class="choice__name">{`Required to certify (${g.gate})`}</span><span class="choice__hint">{required(g.gate) ? "A finding the change introduced, at or above the severity below, stops it until the builder fixes it; one already on the base does not." : "Off: it runs only when policy elsewhere names it."}</span></span></label>
            )}
          </div>
        );
      })}
      {sec.deps === "snyk" && <p class="field__hint" role="status">Snyk checks licences by its organization's own licence policy, set in Snyk.</p>}
      {sec.deps === "trivy" && (
        <span class="field">
          <label for="settings-security-licences">Licences a dependency may be under</label>
          <input id="settings-security-licences" class="text-input mono" placeholder="any licence" value={(sec.allowed_licences ?? []).join(", ")} onChange={(e) => set("security", { ...sec, allowed_licences: (e.target as HTMLInputElement).value.split(",").map((x) => x.trim()).filter(Boolean) })} />
          <span class="field__hint">SPDX ids, comma separated (MIT, Apache-2.0, BSD-3-Clause). Set, a package the change adds under any other licence stops it, named; empty, licences are not checked.</span>
        </span>
      )}
      <span class="field">
        <label for="settings-security-fail-at">Fail at</label>
        <select id="settings-security-fail-at" class="text-input" value={sec.fail_at} onChange={(e) => set("security", { ...sec, fail_at: (e.target as HTMLSelectElement).value as SettingsValues["security"]["fail_at"] })}>
          {view.security_options.fail_at.map((sv) => <option key={sv} value={sv}>{`${sv} and above`}</option>)}
        </select>
        <span class="field__hint">The lowest severity a required scanner fails a change on.</span>
      </span>
      {values.security_exceptions.length > 0 && (
        <fieldset class="settings__exceptions">
          <legend>Findings let stand</legend>
          <p class="field__hint">Each was let stand from the ticket that found it. It holds only while the code it is in stays as it was; a change to that code is scanned again.</p>
          <ul>
            {values.security_exceptions.map((e) => (
              <li key={e.fingerprint}>
                <span class="mono">{`${e.rule} in ${e.file}`}</span>
                <span class="field__hint">{` by ${e.by} on ${e.at.slice(0, 10)}: ${e.reason}`}</span>
                {" "}<button type="button" class="link-button" onClick={() => set("security_exceptions", values.security_exceptions.filter((x) => x.fingerprint !== e.fingerprint))}>Remove</button>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
    </Section>
  );
}

/** Where an agent stands on this machine, in words. */
export const agentState = (a: AgentReadiness): string => (a.ready ? `ready${a.version ? ` (${a.version})` : ""}${a.runs_on ? `: runs on ${a.runs_on}` : ""}` : !a.installed ? "not installed" : a.credential === "missing" ? "no credential saved" : "installed, not signed in");

/**
 * One agent on this machine: a ready one in a line; one not ready
 * with the vendor's command to copy and Check again, which asks the server to
 * look again and hands a ready result back so it can be chosen at once.
 */
/** `managed`: the platform runs the agent, so its way to ready is a saved key under Connections, never a command on a person's machine. */
export function AgentCard({ agent, onChecked, managed = false }: { agent: AgentReadiness; onChecked: (next: AgentReadiness) => void; managed?: boolean }): JSX.Element {
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const cmd = agent.fix_command;
  const at = cmd && agent.fix ? agent.fix.indexOf(cmd) : -1;
  const check = async (): Promise<void> => {
    setChecking(true);
    setNote(null);
    const r = await fetchAgentReadiness(agent.agent);
    setChecking(false);
    if (!r.ok) return setNote(`Could not check it again: ${r.detail}`);
    if (!r.body.ready) setNote(`Still ${agentState(r.body)}.`);
    onChecked(r.body);
  };
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(cmd!);
      setNote("Copied. Run it in a terminal on this machine, then Check again.");
    } catch {
      setNote("This browser would not copy it: select the command and copy it.");
    }
  };
  if (agent.ready) return <li class="connection__status--ok"><strong>{agent.agent}</strong>{` ${agentState(agent)}`}</li>;
  return (
    <li class="settings__agent connection__status--bad">
      <span><strong>{agent.agent}</strong>{` ${agentState(agent)}`}</span>
      {managed ? <span class="muted">{"Its sessions run on your company's own key or cloud account. "}<Link href="/agents">Set it up on the Agents page</Link>{", which takes the key and chooses the agent."}</span>
      : cmd && at >= 0 ? (
        <>
          <span class="muted">{`${agent.fix!.slice(0, at).replace(/:\s*$/, "")}, in a terminal on this machine${agent.fix!.slice(at + cmd.length)}:`}</span>
          <span class="settings__agent-command">
            <code class="mono">{cmd}</code>
            <button type="button" class="link-button" onClick={() => void copy()}>Copy</button>
          </span>
        </>
      ) : agent.credential === "missing"
        ? <span class="muted">{"Its sessions run on your company's own key or cloud account. "}<Link href="/agents">Set it up on the Agents page</Link>{", which takes the key and chooses the agent."}</span>
        : agent.fix && <span class="muted">{agent.fix}</span>}
      <span>
        <button type="button" class="action__button" disabled={checking} onClick={() => void check()}>{checking ? "Checking…" : "Check again"}</button>
      </span>
      {note && <span class="muted" role="status">{note}</span>}
    </li>
  );
}

/** When the oldest list shown was read, in the viewer's words. */
function readAt(by: Readonly<Record<string, AgentCatalog>>): string {
  const times = Object.values(by).flatMap((c) => (c.ok ? [Date.parse(c.read_at)] : []));
  return times.length > 0 ? `at ${new Date(Math.min(...times)).toLocaleString()}` : "just now";
}

export function SettingsForm({ view, onSaved, catalogs: given }: { view: SettingsView; onSaved: (note: string) => void; catalogs?: Readonly<Record<string, AgentCatalog>> }): JSX.Element {
  // On a server each agent runs on a named model: one that has none starts on the balanced one chosen for it, to change before saving (ADR-095).
  const withDefaults = (values: SettingsValues): SettingsValues => {
    if (!view.model_required) return values;
    const models = { ...values.models };
    for (const [agent, chosen] of Object.entries(view.model_defaults ?? {})) if (!models[agent]?.model) models[agent] = { ...chosen, ...(models[agent]?.reasoning_effort ? { reasoning_effort: models[agent]!.reasoning_effort } : {}) };
    return { ...values, models };
  };
  const chosenForYou = view.model_required ? Object.keys(view.model_defaults ?? {}).filter((a) => !view.values.models[a]?.model) : [];
  const [v, setV] = useState<SettingsValues>(withDefaults(view.values));
  const [pair, setPair] = useState("");
  // Agents as last checked: Check again replaces one, so an agent installed while the page is open can be chosen.
  const [agents, setAgents] = useState<readonly AgentReadiness[]>(view.agents);
  // Each agent's models, read from the agent after the page shows (reading can take seconds); Refresh reads again.
  const [catalogs, setCatalogs] = useState<{ readonly by: Readonly<Record<string, AgentCatalog>> | null; readonly busy: boolean; readonly note: string | null }>({ by: given ?? null, busy: false, note: null });
  const readModels = async (refresh: boolean): Promise<void> => {
    setCatalogs((c) => ({ ...c, busy: true, note: null }));
    const r = await fetchModels(refresh);
    setCatalogs((c) => (r.ok ? { by: r.body, busy: false, note: null } : { ...c, busy: false, note: `The agents' models could not be read: ${r.detail}` }));
  };
  useEffect(() => {
    if (!given) void readModels(false);
  }, []);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Checks the agent drafted: shown for the person to correct, saved only with Save, which records who drafted them.
  const [draft, setDraft] = useState<{ readonly by: string | null; readonly busy: boolean; readonly note: string | null }>({ by: null, busy: false, note: null });
  const askDraft = async (): Promise<void> => {
    setDraft({ by: null, busy: true, note: null });
    const r = await draftChecks();
    if (!r.ok) return setDraft({ by: null, busy: false, note: `Could not draft them: ${r.detail}` });
    if (!r.body.ok) return setDraft({ by: null, busy: false, note: `Could not draft them: ${r.body.detail}` });
    const drafted = r.body.checks;
    setV({ ...v, checks: drafted, required_gates: [...new Set([...v.required_gates.filter((g) => !g.startsWith("command.")), ...drafted.map((c) => gateOf(c.name))])] });
    setDraft({ by: r.body.drafted_by, busy: false, note: null });
  };
  // A server: agents run on keys saved under Connections, not on this machine's sign-ins.
  const server = view.model_required;
  const set = <K extends keyof SettingsValues>(k: K, value: SettingsValues[K]): void => setV({ ...v, [k]: value });
  const readyOf = (agent: string) => agents.find((a) => a.agent === agent);
  const builders = buildersOf(v.harness, v.candidates);
  const proposal = proposeInspector(builders, agents.filter((a) => a.ready).map((a) => a.agent));
  // The chosen agents this machine cannot run yet: named before Save, which the server would refuse.
  // The agents a ticket will run a session on: each must have a model named on a server, so each is asked for in Essentials (ADR-095).
  const inUse = [...new Set([...builders, ...(v.inspector.enabled && v.inspector.harness ? [v.inspector.harness] : [])])];
  const modelRow = (agent: string) => (
    <ModelChoice key={agent} agent={agent} value={v.models[agent] ?? {}} catalog={catalogs.by?.[agent]} lastRan={view.agent_defaults[agent]} required={view.model_required} onChange={(next) => set("models", { ...v.models, [agent]: next })} />
  );
  const notReady = [...new Set([...builders, ...(v.inspector.enabled && v.inspector.harness ? [v.inspector.harness] : [])])].filter((a) => readyOf(a)?.ready === false);
  const checked = (next: AgentReadiness): void => {
    const was = readyOf(next.agent);
    setAgents(agents.map((a) => (a.agent === next.agent ? next : a)));
    // Newly ready: its models can be read now.
    if (next.ready && !was?.ready) void readModels(true);
  };
  const save = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    // A pack's settings go without what was left empty; the loader names what is still missing.
    // Packs are the Compliance page's to save: this page never sends them, so it cannot put back what was changed there.
    const rest = Object.fromEntries(Object.entries(v).filter(([k]) => k !== "packs")) as SettingsInput;
    const input: SettingsInput = draft.by ? { ...rest, drafted_by: draft.by } : rest;
    const r = await saveSettings(input);
    setBusy(false);
    if (!r.ok) return setProblem(r.detail);
    onSaved(r.body.outcome === "unchanged" ? "Nothing changed." : r.body.settings_version !== undefined
      ? `Saved ${r.body.changed.join(", ")} as settings version ${r.body.settings_version}. The next ticket uses it.`
      : `Saved ${r.body.changed.join(", ")}${r.body.committed ? `, committed on ${view.base}` : ""}. The loop uses it from its next unit.${publicationText(r.body.published)}`);
  };
  // A check added here can be required in the same save; one removed or renamed here is not offered under its old name.
  const saved = new Set(view.values.checks.map((c) => gateOf(c.name)));
  const gates = [...new Set([...view.options.gates.filter((g) => !saved.has(g)), ...v.checks.filter((c) => c.name !== "" && c.run.trim() !== "").map((c) => gateOf(c.name))])].sort();
  // A check is required under its own name as a gate (certified on CI, the CI job's) or as command.<name>: one switch for both.
  const names = v.checks.map((c) => c.name).filter((n) => n !== "");
  const isRequired = (name: string): boolean => v.required_gates.includes(name) || v.required_gates.includes(gateOf(name));
  // A newly required check is named as the project already names its required checks.
  const plain = view.values.required_gates.some((g) => view.values.checks.some((c) => c.name === g));
  const requiredAs = (name: string): string => (plain ? name : gateOf(name));
  const without = (gates: readonly string[], name: string): string[] => gates.filter((g) => g !== name && g !== gateOf(name));
  const setRequired = (name: string, on: boolean): void => set("required_gates", on ? [...without(v.required_gates, name), requiredAs(name)] : without(v.required_gates, name));
  // Security gates are chosen in their own section below.
  const others = gates.filter((g) => !names.includes(g) && !names.some((n) => gateOf(n) === g) && !SECURITY_GATES.some((s) => s.gate === g));
  const setCheck = (i: number, next: SettingsCheck): void => {
    const was = v.checks[i]!;
    const checks = v.checks.map((c, j) => (j === i ? next : c));
    // A renamed check stays required under its new name.
    const required = next.name !== was.name ? v.required_gates.map((g) => (g === gateOf(was.name) ? gateOf(next.name) : g === was.name ? next.name : g)) : v.required_gates;
    setV({ ...v, checks, required_gates: required });
  };
  const removeCheck = (i: number): void => setV({ ...v, checks: v.checks.filter((_, j) => j !== i), required_gates: without(v.required_gates, v.checks[i]!.name) });
  // A suggested check whose CI job is already required is added as a pre-check: required too, it would be the same job run again here.
  const covers = view.suggested_covered_by ?? {};
  const addCheck = (check: SettingsCheck): void => setV({ ...v, checks: [...v.checks, check], required_gates: check.run.trim() !== "" && check.name !== "" && covers[check.name] === undefined ? [...without(v.required_gates, check.name), requiredAs(check.name)] : v.required_gates });
  const suggestions = view.suggested_checks.filter((s) => !v.checks.some((c) => c.name === s.name));
  const agentOption = (a: string) => {
    const r = readyOf(a);
    return <option key={a} value={a}>{a}{r ? (r.ready ? "" : " (not ready)") : ""}</option>;
  };
  // On a server an agent is ready once the company's key is saved; elsewhere, once it is installed and signed in on this machine.
  const here = server ? "" : " on this machine";
  const last = view.history?.[0];
  return (
    <form class="sheet__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {view.no_project_checks && <p class="notice sheet__notice" role="status" data-no-project-checks>{`${view.no_project_checks.line} ${view.no_project_checks.fix}`}</p>}
      {!view.can_commit && <p class="notice sheet__notice" role="alert">{`A save is committed on a policy branch cut from ${view.base} and reaches it by pull request. Check out ${view.base}, or the open tera/policy- branch, to save.`}</p>}
      <Section id="settings-essentials" title="Essentials" lead="What a project needs to start: the agent that builds and the model it runs on, and whether every change is inspected (and by which agent, on which model). Everything else has a default that suits a typical project and is under Advanced.">
        <span class="field">
          <label for="settings-harness">Agent</label>
          <select id="settings-harness" class="text-input" value={v.harness} onChange={(e) => set("harness", (e.target as HTMLSelectElement).value as SettingsValues["harness"])}>
            {/* A server offers no none: a project set up without an agent is asked for one. */}
            {!view.options.harness.includes(v.harness) && v.harness === "none" && <option value="none" disabled>Choose an agent</option>}
            {view.options.harness.map((a) => (a === "auto" ? <option key={a} value={a}>auto (chosen per ticket from outcomes)</option> : a === "none" ? <option key={a} value={a}>none (the loop runs, nothing is built)</option> : agentOption(a)))}
          </select>
        </span>
        {(() => {
          // What a ticket does when its agent's account is out of quota: another ready agent takes it (ADR-095), so the page says who.
          const builder: string | null = v.harness === "auto" || v.harness === "none" ? null : v.harness;
          const others = agents.filter((a) => a.ready && a.agent !== builder).map((a) => a.agent);
          return others.length > 0
            ? <p class="field__hint" data-fallback="ready">{`If an agent's account hits its usage limit, its ticket goes to another agent that is ready: ${others.join(", ")}.`}</p>
            : <p class="field__hint" data-fallback="none">{`No other agent is ready, so a ticket stops when its agent's account hits its usage limit, until it is free. ${server ? "Save another agent's key under Connections" : "Install and sign in another agent"} and tickets are handed over on their own.`}</p>;
        })()}
        {v.harness === "auto" && (
          <fieldset class="settings__candidates">
            <legend>Agents auto chooses from</legend>
            {view.options.harness.filter((a) => a !== "auto" && a !== "none").map((a) => (
              <label key={a}><input type="checkbox" checked={v.candidates.includes(a)} onChange={(e) => set("candidates", (e.target as HTMLInputElement).checked ? [...v.candidates, a] : v.candidates.filter((c) => c !== a))} />{a}</label>
            ))}
            {v.candidates.filter((c) => !view.options.harness.includes(c)).map((c) => (
              <label key={c}><input type="checkbox" checked onChange={() => set("candidates", v.candidates.filter((x) => x !== c))} /><span class="mono">{c}</span></label>
            ))}
            <label for="settings-candidate-pair">An agent on a chosen model, routed on its own record <span class="muted">(agent@model, agent:effort or agent@model:effort)</span></label>
            <span class="settings__pair">
              <input id="settings-candidate-pair" class="text-input mono" value={pair} placeholder="claude-code@sonnet" onInput={(e) => setPair((e.target as HTMLInputElement).value.trim())} />
              <button type="button" class="link-button" disabled={pair === "" || v.candidates.includes(pair)} onClick={() => { set("candidates", [...v.candidates, pair]); setPair(""); }}>Add</button>
            </span>
          </fieldset>
        )}
        {notReady.length > 0 && (
          <p class="notice" role="status">{`${notReady.join(" and ")} ${notReady.length > 1 ? "are" : "is"} not ready${here} yet. ${server ? "Save its key under Connections, then Check again" : "Run the command below, then Check again"}; until then Save is refused, since the first ticket would stop.`}</p>
        )}
        {inUse.length > 0 && (
          <div class="settings__models settings__models--essential" data-essential="models">
            {chosenForYou.length > 0 && <p class="notice" role="status" data-model-defaults="chosen">{`Chosen for you: ${chosenForYou.map((a) => `${a} on ${view.model_defaults![a]!.model}`).join(", ")}. A balanced model each, so a ticket never runs on a vendor's dearest default. Change any of them, then Save.`}</p>}
            {inUse.map(modelRow)}
          </div>
        )}
        {v.inspector.enabled && v.inspector.harness
          ? <p class="field__hint">{`Every change is inspected by ${v.inspector.harness}${view.inspector_default ? " by default" : ""}: a second session writes holdout tests from the ticket's criteria, which the builder never sees, and each certificate records ${INDEPENDENCE_WORDS[expectedIndependence(builders, v.inspector.harness)]}.`}</p>
          : <p class="field__hint">{v.inspector.enabled ? "Choose the agent that inspects every change." : "Inspection is off: certificates rest on the builder's own tests."}</p>}
        <div class="choices">
          <label class="choice"><input type="checkbox" checked={v.inspector.enabled} onChange={(e) => set("inspector", { ...v.inspector, enabled: (e.target as HTMLInputElement).checked })} /><span class="choice__text"><span class="choice__name">Inspect every change</span></span></label>
        </div>
        {v.inspector.enabled && (
          <>
        <span class="field">
          <label for="settings-inspector">Inspector agent</label>
          <select id="settings-inspector" class="text-input" value={v.inspector.harness ?? ""} onChange={(e) => set("inspector", { ...v.inspector, harness: (e.target as HTMLSelectElement).value })}>
            <option value="">Choose an agent</option>
            {view.options.harness.filter((a) => a !== "auto" && a !== "none").map(agentOption)}
          </select>
        </span>
          </>
        )}
      </Section>
      <details class="settings__advanced">
        <summary>Advanced</summary>
      <Section id="settings-agent" title="Agents" lead={server ? "Which agents are ready, the model each runs on and where they run. Each runs on the company's own key, saved under Connections." : "Which agents are ready, the model each runs on and where they run."}>
        <ul class="settings__agents" aria-label={`Agents${here}`}>
          {agents.map((a) => <AgentCard key={a.agent} agent={a} onChecked={checked} managed={view.managed === true} />)}
        </ul>
        {/* Agent defaults are the right start; the models stay one click away, open when a server must name one. */}
        <details class="settings__models-details" open={view.model_required || Object.keys(v.models).length > 0}>
        <summary>Model and reasoning effort</summary>
        <fieldset class="settings__models">
          <legend class="visually-hidden">Model and reasoning effort</legend>
          <p class="field__hint">{view.model_required
            ? "Set on every ticket's session. The choices are what each agent on this server lists, so a new model appears when the agent is updated. Each agent the line uses needs a model named here: its own default would bill the company's key for whatever the vendor picks, often its dearest model."
            : "Set on every ticket's session, whatever each agent's own settings on this machine say. The choices are what each installed agent lists, so a new model appears when the agent is updated. Agent default follows the vendor's default as it changes; a named model stays until someone changes it here."}</p>
          {agents.filter((a) => !inUse.includes(a.agent)).map((a) => modelRow(a.agent))}
          {agents.every((a) => inUse.includes(a.agent)) && <p class="field__hint">Every agent here is in use: its model is under Essentials.</p>}
          <p class="field__hint">
            {catalogs.busy ? "Reading each agent's models…" : catalogs.by ? `Read from the agents ${readAt(catalogs.by)}.` : ""}{" "}
            <button type="button" class="link-button" disabled={catalogs.busy} onClick={() => void readModels(true)}>Read the lists again</button>
          </p>
          {catalogs.note && <p class="notice connection__status--bad" role="alert">{catalogs.note}</p>}
        </fieldset>
        </details>
        {/* On the platform every ticket runs in its own sandbox there: there is no runner to choose. */}
        {!view.managed && (
          <span class="field">
            <label for="settings-runner">Runner</label>
            <select id="settings-runner" class="text-input" value={v.runner} onChange={(e) => set("runner", (e.target as HTMLSelectElement).value as SettingsValues["runner"])}>
              {view.runners.map((r) => <option key={r.runner} value={r.runner}>{r.runner}{r.ready ? "" : " (not available here)"}</option>)}
            </select>
          </span>
        )}
        {/* What stands between the agent and the host as the saved settings place it (ADR-092). */}
        {/* A server from before sends no isolation: say nothing rather than break the page. */}
        {view.isolation && <p class="field__hint" data-isolation={view.isolation.level}>{view.isolation.why}</p>}
      </Section>
      <Section id="settings-inspection" title="Inspection" lead="A second agent session checks each change against the ticket's criteria with tests the builder never sees.">
        <div class="choices">
          <label class="choice"><input type="checkbox" checked={v.require_independent_inspection} onChange={(e) => set("require_independent_inspection", (e.target as HTMLInputElement).checked)} /><span class="choice__text"><span class="choice__name">Strict verification</span><span class="choice__hint">Certify a change only when an independent inspection passed, and accept a criterion as met only on an independent proof or a required check, never on a test the builder named. Off (the default), a change whose inspection could not run is certified on its checks alone.</span></span></label>
        </div>
        {v.inspector.enabled && (
          <>
            <div class="field">
              <p class="field__hint">{view.inspector_runners_source === "declared" ? "Holdout tests run as the policy declares:" : "Holdout tests run with what the repository's own manifests show:"}</p>
              {view.inspector_runners.length > 0
                ? <ul class="settings__runners">{view.inspector_runners.map((r) => <li key={`${r.dir}:${r.stack}`}>{`${r.stack}${r.dir === "." ? "" : ` in ${r.dir}/`}: ${r.run ? `${r.runner ? `${r.runner}, ` : ""}${r.run}` : "no runner known; name one with test_commands in agentic.config.yaml"}`}</li>)}</ul>
                : <p class="field__hint">No stack found in the repository yet; holdout tests run once its manifests show one, or with the command below.</p>}
            </div>
            <details class="settings__override">
              <summary>Override the command</summary>
              <label for="settings-test-command">Command that runs one holdout test ({"{file}"} is the test); empty keeps what was detected</label>
              <input id="settings-test-command" class="text-input" value={v.inspector.test_command ?? ""} onInput={(e) => set("inspector", { ...v.inspector, test_command: (e.target as HTMLInputElement).value })} />
            </details>
          </>
        )}
        {proposal && (!v.inspector.enabled || v.inspector.harness !== proposal.harness) && (
          <p class="settings__proposal">
            {proposal.independence === "different_vendor"
              ? `${proposal.harness} is ready and comes from another vendor than the builder, so it cannot share the builder's blind spots. `
              : `No agent from another vendor is ready; a second ${proposal.harness} session can inspect, and certificates will record a different session. `}
            <button type="button" class="button" onClick={() => set("inspector", { ...v.inspector, enabled: true, harness: proposal.harness })}>{`Inspect with ${proposal.harness}`}</button>
          </p>
        )}
      </Section>
      <Section id="settings-checks" title="Checks" lead={`Commands run on every change, read from ${view.base} so the agent cannot change them. A change is certified once every required check passes.`}>
        {view.sandbox && (view.sandbox.failure
          ? <p class="notice" role="status">{`The sandbox could not be asked which programs it has: ${view.sandbox.failure}.`}</p>
          : view.sandbox.missing.length > 0
            ? <p class="notice notice--wait" role="status">{`The sandbox does not have ${view.sandbox.missing.join(", ")}, which the checks or the inspector's tests call. A check that needs one stops for the environment, without costing an attempt; add the program to the repository's toolchain (its manifests or CI setup) or change the check.`}</p>
            : <p class="field__hint">{`The sandbox has every program the checks and the inspector's tests call (${view.sandbox.tools.join(", ") || "none"}), checked ${new Date(view.sandbox.checked_at).toLocaleString()}.`}</p>)}
        {v.checks.length === 0 && <p class="field__hint">No check yet.</p>}
        {v.checks.map((c, i) => <CheckRow key={i} check={c} index={i} required={c.name !== "" && isRequired(c.name)} onRequired={(on) => setRequired(c.name, on)} onChange={(next) => setCheck(i, next)} onRemove={() => removeCheck(i)} />)}
        {v.checks.length > 0 && !v.checks.some((c) => c.report) && (
          <p class="notice" role="status">No check reports each test, so an acceptance criterion that names a test cannot be certified: a passing check says nothing about one test.</p>
        )}
        {draft.by && <p class="notice" role="status">{`Drafted by ${draft.by}, reading the repository without changing it. Check each command, correct what is wrong, then Save: nothing is written before that.`}</p>}
        {draft.note && <p class="notice connection__status--bad" role="alert">{draft.note}</p>}
        <div class="connection__actions">
          <button type="button" class="action__button" onClick={() => addCheck({ name: "", run: "" })}>Add a check</button>
          <button type="button" class={`action__button${v.checks.length === 0 ? " action__button--primary" : ""}`} disabled={draft.busy} onClick={() => void askDraft()}>{draft.busy ? "Drafting…" : "Ask the agent to draft the checks"}</button>
        </div>
        {suggestions.length > 0 && (
          <div class="settings__suggestions" aria-label="Suggested checks">
            <p class="field__hint">{`Suggested from ${view.suggested_from ?? "this repository"}; added when you press Add, saved when you press Save:`}</p>
            <ul>
              {suggestions.map((s) => (
                <li key={s.name}>
                  {s.run.includes("\n")
                    ? <details><summary><span class="mono">{gateOf(s.name)}</span>{` runs ${s.run.split("\n").length} lines${s.report ? `, reports each test (${s.report.format})` : ""}${s.needs ? `, needs ${s.needs.map((n) => n.name).join(" and ")}` : ""}`}</summary><pre class="mono">{s.run}</pre></details>
                    : <span class="mono">{`${gateOf(s.name)}: ${s.run}${s.report ? ` (${s.report.format} at ${s.report.path})` : ""}`}</span>}
                  {" "}<button type="button" class="link-button" onClick={() => addCheck(s)}>{`Add ${s.name}`}</button>
                  {covers[s.name] !== undefined && <span class="field__hint">{` Added as a pre-check, not required: the CI job "${covers[s.name]}" is already required and certifies it on its own run.`}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {others.length > 0 && (
          <fieldset class="settings__gates">
            <legend>Other gates required to certify</legend>
            <p class="field__hint">Scanners and suites the policy names besides the checks above.</p>
            {others.map((g) => (
              <label key={g} class="choice"><input type="checkbox" checked={v.required_gates.includes(g)} onChange={(e) => set("required_gates", (e.target as HTMLInputElement).checked ? [...v.required_gates, g] : v.required_gates.filter((x) => x !== g))} /><span class="choice__text"><span class="choice__name mono">{g}</span></span></label>
            ))}
          </fieldset>
        )}
      </Section>
      <SecuritySection view={view} values={v} set={set} />
      <Section id="settings-repository" title="This repository" lead="How it runs and what it talks to, read from its own files, and the narrative every agent session reads; the builder and the inspector are told the same.">
        {view.repository_facts.length > 0 && <ul class="settings__runners">{view.repository_facts.map((line) => <li key={line}>{line}</li>)}</ul>}
        <NarrativeField meta={view.narrative} />
      </Section>
      <Section id="settings-environment" title="Environment" lead="Whether Terafactory has proven that this project installs, builds and tests, the baseline of its default branch, and what it could not fix, each with a way to act on it.">
        <BootstrapPanel />
      </Section>
      <Section id="settings-merging" title="Merging" lead={`What happens to a change once it is certified.`}>
        {view.merge_rules_words && <p class="field__hint">{view.merge_rules_words}</p>}
        <div class="choices">
          <label class="choice"><input type="checkbox" checked={v.auto_merge} onChange={(e) => set("auto_merge", (e.target as HTMLInputElement).checked)} /><span class="choice__text"><span class="choice__name">{`Merge certified work into ${view.base} automatically`}</span><span class="choice__hint">{v.auto_merge ? "The merge queue re-checks each change on the latest base and merges it once certified." : `Off: certified work waits on its branch (tera/<ticket>) for a person to merge.`}</span></span></label>
          {/* Certification blocks the merge only when the branch requires terafactory/certify. */}
          {view.merge_rules && view.merge_rules.protected !== null && !view.merge_rules.required_checks.includes("terafactory/certify") && (
            <div class="notice notice--wait" role="status">
              <p>{`${view.base} does not require the terafactory/certify check, so anyone who can merge on GitHub can merge a change before it is certified (the floor then shows it merged, not certified).`}</p>
              <ActionButton label={`Require terafactory/certify on ${view.base}`} confirm={`Make ${view.base} require terafactory/certify before any pull request merges`} request={{ kind: "require-certify" }} paused={false} onDone={() => onSaved(`${view.base} now requires terafactory/certify.`)} />
            </div>
          )}
          {view.merge_rules?.required_checks.includes("terafactory/certify") && <p class="field__hint">{`${view.base} requires terafactory/certify: a pull request merges only once it is certified.`}</p>}
          {/* On the platform a save is a settings version kept there (ADR-085): there is no commit to route. */}
          {!view.managed && (
            <label class="choice"><input type="checkbox" checked={v.policy_changes === "direct"} onChange={(e) => set("policy_changes", (e.target as HTMLInputElement).checked ? "direct" : "pull_request")} /><span class="choice__text"><span class="choice__name">{`Apply changes to Settings and Connections straight to ${view.base}`}</span><span class="choice__hint">{v.policy_changes === "direct" ? `Each save is pushed to ${view.base} at once. If ${view.base} is protected, it goes into a pull request instead, and the floor says why.` : `Off: each save goes into one pull request into ${view.base} for a person to merge; later saves join it.`}</span></span></label>
          )}
        </div>
      </Section>
      <Section id="settings-limits" title="Limits" lead="How much the line takes on at once, and when a ticket stops for a person. The defaults suit a typical project.">
        <div class="fields fields--3">
          <span class="field">
            <label for="settings-attempts">Attempts per ticket</label>
            <input id="settings-attempts" class="text-input" type="number" min={1} max={20} value={v.max_attempts} onInput={(e) => set("max_attempts", Number((e.target as HTMLInputElement).value))} />
          </span>
          <span class="field">
            <label for="settings-spend">Spend per ticket (USD)</label>
            <input id="settings-spend" class="text-input" type="number" min={1} value={v.usd_per_ticket} onInput={(e) => set("usd_per_ticket", Number((e.target as HTMLInputElement).value))} />
          </span>
        </div>
        <div class="fields">
          <span class="field">
            <label for="settings-concurrent">Tickets at once</label>
            <input id="settings-concurrent" class="text-input" type="number" min={1} max={view.concurrency.max} value={v.max_concurrent} onInput={(e) => set("max_concurrent", Number((e.target as HTMLInputElement).value))} />
          </span>
          <span class="field">
            <label for="settings-ci-wait">Wait for CI (minutes)</label>
            <input id="settings-ci-wait" class="text-input" type="number" min={1} value={v.ci_wait_minutes} onInput={(e) => set("ci_wait_minutes", Number((e.target as HTMLInputElement).value))} />
            <span class="field__hint">How long a pull request's checks may run once they have started.</span>
          </span>
        </div>
        {/* Run-level guards are off until set: a stopped unit's card offers to raise the one it hit. */}
        <div class="fields fields--3">
          <span class="field">
            <label for="settings-run-minutes">Run time limit (minutes)</label>
            <input id="settings-run-minutes" class="text-input" type="number" min={1} value={v.max_runtime_minutes ?? ""} placeholder="off" onInput={(e) => { const n = Number((e.target as HTMLInputElement).value); if (n >= 1) set("max_runtime_minutes", n); }} />
          </span>
          <span class="field">
            <label for="settings-run-tokens">Run token limit</label>
            <input id="settings-run-tokens" class="text-input" type="number" min={1} value={v.max_tokens_per_run ?? ""} placeholder="off" onInput={(e) => { const n = Number((e.target as HTMLInputElement).value); if (n >= 1) set("max_tokens_per_run", n); }} />
          </span>
          <span class="field">
            <label for="settings-run-cost">Run cost limit (USD)</label>
            <input id="settings-run-cost" class="text-input" type="number" min={1} value={v.max_cost_usd_per_run ?? ""} placeholder="off" onInput={(e) => { const n = Number((e.target as HTMLInputElement).value); if (n >= 1) set("max_cost_usd_per_run", n); }} />
          </span>
        </div>
        <p class="field__hint">{`${concurrencyText(v.max_concurrent, v.runner, view.concurrency, view.managed === true)} A ticket stops for a person after its last attempt, or once its agent has spent its spend limit.`}</p>
      </Section>
      </details>
      {problem && <p class="notice connection__status--bad sheet__notice" role="alert">{problem}</p>}
      <footer class="sheet__foot">
        <span class="muted">{last ? `Version ${last.version}, saved by ${last.changed_by} on ${new Date(last.changed_at).toLocaleString()}.` : view.managed ? "" : `Saved in agentic.config.yaml on ${view.base}.`}</span>
        <button type="submit" class="action__button action__button--primary" disabled={busy || !view.can_commit}>{busy ? "Saving…" : "Save settings"}</button>
      </footer>
    </form>
  );
}

/** What "Tickets at once" means for this runner and machine, in words. */
export function concurrencyText(value: number, runner: string, c: SettingsView["concurrency"], hosted = false): string {
  const base = value === 1 ? "One ticket at a time: each waits for the one before it." : `Up to ${value} tickets build at once, each on its own branch, with its own checks and certificate.`;
  if (hosted) return `${base} Each runs in its own sandbox on the platform, within your plan's limit.`;
  if (runner !== "local") return `${base} They run on the ${runner} runner, not this machine.`;
  return value > c.recommended_local
    ? `${base} This machine suits about ${c.recommended_local} on the local runner; more may slow every ticket down. A remote runner (GitHub Actions, Kubernetes) takes more.`
    : `${base} This machine suits up to ${c.recommended_local} on the local runner.`;
}

/** The project's secrets for its checks: named, set and rotated here, never shown back; those the CI reads are asked for. */
export function SecretsPanel({ initial = null }: { initial?: SecretsView | null }): JSX.Element | null {
  const [view, setView] = useState<SecretsView | null>(initial);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [note, setNote] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const reload = async (): Promise<void> => {
    const r = await fetchSecrets();
    if (r.ok) setView(r.body);
  };
  useEffect(() => {
    if (!initial) void reload();
  }, []);
  if (!view) return null;
  const save = async (): Promise<void> => {
    const r = await setSecret(name.trim(), value);
    setValue("");
    if (!r.ok) return setNote({ ok: false, text: r.detail });
    setNote({ ok: true, text: `${name.trim()} is saved; checks that declare it read it from their next run.` });
    setName("");
    await reload();
  };
  const remove = async (secret: string): Promise<void> => {
    const r = await removeSecret(secret);
    setNote(r.ok ? { ok: true, text: `${secret} is removed.` } : { ok: false, text: r.detail });
    await reload();
  };
  const missing = view.ci_uses.filter((c) => !c.set);
  return (
    <section class="panel connection" aria-labelledby="secrets-title">
      <header class="connection__head"><h2 id="secrets-title">Secrets for checks</h2><span class="chip">{`${view.secrets.length} set`}</span></header>
      <p class="muted">Values the checks need, such as a test database password. A check reads only the secrets listed for it in the project's check settings; values are kept encrypted and never shown again.</p>
      {missing.length > 0 && <p class="notice notice--wait" role="status">{`Your CI reads ${missing.map((m) => m.name).join(", ")}, not set here yet.`}</p>}
      <ul class="connection__list">
        {view.secrets.map((s) => (
          <li key={s.name}><span class="mono">{s.name}</span><span class="muted">{` · set by ${s.set_by}, ${new Date(s.set_at).toLocaleString()}`}</span> <button type="button" class="link-button" onClick={() => void remove(s.name)}>{`Remove ${s.name}`}</button></li>
        ))}
      </ul>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label for="secret-name">Name</label>
        <input id="secret-name" class="text-input mono" list="secret-ci-names" value={name} placeholder="TEST_DB_PASSWORD" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        <datalist id="secret-ci-names">{missing.map((m) => <option key={m.name} value={m.name} />)}</datalist>
        <label for="secret-value">Value</label>
        <input id="secret-value" class="text-input" type="password" autoComplete="off" value={value} onInput={(e) => setValue((e.target as HTMLInputElement).value)} />
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={name.trim() === "" || value === ""}>Save secret</button></span>
        {note && <p class={`connection__status connection__status--${note.ok ? "ok" : "bad"}`} role="status" aria-live="polite">{note.text}</p>}
      </form>
    </section>
  );
}

export function SettingsPage({ initial = null }: { initial?: SettingsView | null }): JSX.Element {
  const [view, setView] = useState<SettingsView | null>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  // The form is made afresh from the settings as saved, once they are read back, never from the ones it replaced.
  const [formKey, setFormKey] = useState(0);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    if (initial && version === 0) return;
    void fetchSettings().then((r) => {
      if (!r.ok) return setProblem(r.detail);
      setView(r.body);
      setFormKey((k) => k + 1);
    });
  }, [version]);
  if (problem) return <p class="notice">{`Settings could not load: ${problem}.`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading settings"></div>;
  return (
    <section class="connections settings-page" aria-labelledby="settings-title">
      <header class="settings-page__head">
        <h1 id="settings-title">Settings</h1>
        <p class="muted">{view.managed
          ? "The factory's policy for this project, kept by Terafactory. A save applies at once as a new version, recorded with who made it; no pull request is opened."
          : `The factory's policy, as agentic.config.yaml holds it. A save is committed on ${view.base} naming who made it; the loop reads it at its next unit.`}</p>
      </header>
      {view.organization_rules && view.organization_rules.length > 0 && <p class="notice">{`Your organization requires that ${view.organization_rules.join(", ")}. Settings below that are refused; an organization Admin changes it.`}</p>}
      {saved && <p class="notice connection__status--ok" role="status" aria-live="polite">{saved}</p>}
      {/* What setup rests on, once the first change is certified: kept here, off the board. */}
      {view.managed && <ProjectChecklist place="settings" />}
      <div class="panel sheet">
        <SettingsForm key={formKey} view={view} onSaved={(note) => { setSaved(note); setVersion((x) => x + 1); }} />
      </div>
      <SecretsPanel />
      {view.managed && <SettingsHistory history={view.history ?? []} />}
    </section>
  );
}

/** The versions terafactory keeps for this project, and the file that runs it locally. */
export function SettingsHistory({ history }: { history: NonNullable<SettingsView["history"]> }): JSX.Element {
  return (
    <section class="settings-history" aria-labelledby="settings-history">
      <h2 id="settings-history">Versions</h2>
      <p class="muted"><a href={at("/api/settings/download")} download="agentic.config.yaml">Download agentic.config.yaml</a>, <a href={at("/api/settings/download?file=WORKFLOW.md")} download="WORKFLOW.md">WORKFLOW.md</a> and <a href={at("/api/settings/download?file=AGENTS.md")} download="AGENTS.md">Terafactory's notes</a>: what is in force, to keep beside your code or review offline.</p>
      {history.length > 0 && (
        <ol class="settings-history__list" reversed>
          {history.map((v) => (
            <li key={v.version}><span class="mono">v{v.version}</span> · {new Date(v.changed_at).toLocaleString()} · {v.changed_by}: {v.summary}</li>
          ))}
        </ol>
      )}
    </section>
  );
}
