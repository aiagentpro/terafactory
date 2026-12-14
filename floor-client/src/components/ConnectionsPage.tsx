// Connections: connect the tracker and git host, and turn signing
// on, from the floor instead of editing files. Secrets are typed into
// password fields and sent once; the page only ever learns whether each is
// set. Test connection checks the typed values live before anything is saved.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ORG_BASE } from "../base.ts";
import { addProject, fetchProjectChecklist, fetchProjects, skipTracker, type ProjectsView, discoverConnection, fetchConnections, forgetAgentCredential, forgetGithubToken, saveAgentCredential, type AgentCredentialView, publicationText, type PolicyPublication, saveConnection, testConnection, turnOnSigning, type ConnectionInput, type ConnectionView, type ConnectionsView, type Discovery, type EnvField } from "../api.ts";
import { Link } from "./Link.tsx";
import { SetupSteps } from "./SetupPage.tsx";

const TITLES: Readonly<Record<ConnectionView["category"], string>> = { tracker: "Tracker", git_host: "Git host" };
const IMPL_NAMES: Readonly<Record<string, string>> = { none: "None (kanban.md / local branches)", jira: "Jira", linear: "Linear", github: "GitHub" };
const TRACKER_FIELDS = [
  ["tracker_key", "Project key", "The short key, e.g. KAN"],
  ["assignee", "terafactory's account", "Jira account id or Linear email the factory works as"],
  ["backlog_states", "Backlog states", "Comma-separated: tickets waiting here show on the floor"],
  ["active_states", "Active states", "Comma-separated: tickets here are picked up"],
] as const;

// The label that sends a GitHub issue to the factory (ADR-100): GitHub assigns issues only to people, so no account is asked.
const GITHUB_LABEL = "terafactory";

type Status = { readonly tone: "ok" | "bad" | "wait"; readonly text: string } | null;

function asText(v: string | readonly string[] | undefined): string {
  return Array.isArray(v) ? v.join(", ") : typeof v === "string" ? v : "";
}

/** One connection's form; `fields` are the variables the chosen adapter reads. */
/** Who terafactory works as on GitHub, and the one fix when GitHub refuses a saved token (ADR-066 D6). */
function GithubSignInLine({ github, onChanged }: { github: NonNullable<ConnectionsView["github"]>; onChanged: (note: string) => void }): JSX.Element {
  const [problem, setProblem] = useState<string | null>(null);
  const forget = async (): Promise<void> => {
    const r = await forgetGithubToken();
    if (!r.ok) return setProblem(r.detail);
    onChanged(github.without_saved ? `The saved token is removed; terafactory works as ${github.without_saved} with your gh sign-in.` : "The saved token is removed. Run gh auth login on this machine, or save a token GitHub accepts.");
  };
  return (
    <>
      <p class={`connection__status connection__status--${github.ok ? "ok" : "bad"}`} role={github.ok ? "status" : "alert"}>{github.detail}</p>
      {!github.ok && github.source === "saved" && (
        <span class="connection__actions"><button type="button" class="action__button action__button--primary" onClick={() => void forget()}>{github.without_saved ? `Remove the saved token and use ${github.without_saved}` : "Remove the saved token"}</button></span>
      )}
      {problem && <p class="connection__status connection__status--bad" role="alert">{problem}</p>}
    </>
  );
}

export function ConnectionForm({ view, options, fields, onSaved, github, managedApp = false }: { managedApp?: boolean; view: ConnectionView; options: readonly string[]; fields: Readonly<Record<string, readonly EnvField[]>>; onSaved: (note: string) => void; github?: ConnectionsView["github"] }): JSX.Element {
  // A project on GitHub with an App installed takes that repository's issues unless another tracker is chosen: one Save connects them.
  const defaultsToIssues = view.category === "tracker" && view.impl === "none" && github?.source === "app" && options.includes("github");
  const [impl, setImpl] = useState(defaultsToIssues ? "github" : view.impl);
  const [settings, setSettings] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(view.settings).map(([k, v]) => [k, asText(v)])));
  const [env, setEnv] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<Status>(null);
  const [found, setFound] = useState<Extract<Discovery, { ok: true }> | null>(null);
  const current = impl === view.impl ? view.env : (fields[impl] ?? []);
  // A GitHub sign-in that works needs no token: the field stays out of the way, for someone who wants one anyway.
  const byOwnSignIn = impl === "github" && github?.ok === true && github.source !== "saved";
  const input = (): ConnectionInput => ({
    category: view.category, impl,
    // GitHub takes issues by label: an account left from another tracker is not sent.
    ...(view.category === "tracker" ? { settings: Object.fromEntries(Object.entries(settings).filter(([k]) => k !== "default_base" && !(impl === "github" && k === "assignee"))) } : {}),
    env: Object.fromEntries(Object.entries(env).filter(([, v]) => v.trim() !== "")),
  });
  const run = async (what: "test" | "save"): Promise<void> => {
    setStatus({ tone: "wait", text: what === "test" ? "Testing the connection." : "Saving." });
    const r = what === "test" ? await testConnection(input()) : await saveConnection(input());
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    if (what === "test") {
      const t = r.body as { ok: boolean; detail: string };
      // A test only checks: a tracker chosen here but not yet saved is not connected, however well it answered (QA 2026-10-17).
      const unsaved = impl !== view.impl;
      return setStatus({ tone: t.ok ? "ok" : "bad", text: t.ok && unsaved ? `${t.detail} Not connected yet: press Save.` : t.detail });
    }
    setEnv({});
    const saved = r.body as { note: string; published?: PolicyPublication };
    onSaved(`${TITLES[view.category]}: ${saved.note}${publicationText(saved.published)}`);
  };
  const id = (name: string) => `conn-${view.category}-${name}`;
  // Jira is looked up from its login: the account, the project and the statuses a person would otherwise type.
  const lookUp = async (key?: string): Promise<void> => {
    setStatus({ tone: "wait", text: "Looking up your Jira." });
    const base = input();
    // Only a project chosen from the list is sent: what the fields hold may be another tracker's leftovers.
    const r = await discoverConnection({ ...base, settings: key ? { tracker_key: key } : {} });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    if (!r.body.ok) return setStatus({ tone: "bad", text: r.body.detail });
    const d = r.body;
    setFound(d);
    const fill = { ...settings, assignee: d.settings.assignee, ...(d.settings.tracker_key ? { tracker_key: d.settings.tracker_key, backlog_states: d.settings.backlog_states.join(", "), active_states: d.settings.active_states.join(", ") } : {}) };
    setSettings(fill);
    setStatus(d.project
      ? { tone: "ok", text: `Found ${d.project} as ${d.account.name || d.account.id}: tickets waiting in ${d.settings.backlog_states.join(", ") || "no not-started status"}; the factory takes them to ${d.settings.active_states.join(", ") || "no in-progress status"}. Every ticket assigned to ${d.account.name || "this account"} in ${d.settings.active_states.join(", ") || "that status"} is built, so if you work tickets yourself, connect an account only the factory uses. Check below, then Save.` }
      : { tone: "ok", text: `Signed in as ${d.account.name || d.account.id}. Choose the project.` });
  };
  const lookedUp = impl === "jira";
  // The fields show once Jira has been looked up, or when Jira is what is connected now.
  const known = Boolean(found?.project) || (view.impl === "jira" && impl === "jira" && Boolean(view.settings["tracker_key"]));
  const trackerFields = (impl === "github" ? [] : TRACKER_FIELDS).map(([key, label, hint]) => (
    <span key={key} class="connection__field">
      <label for={id(key)}>{label}</label>
      <input id={id(key)} class="text-input" value={settings[key] ?? ""} placeholder={hint} onInput={(e) => setSettings({ ...settings, [key]: (e.target as HTMLInputElement).value })} />
    </span>
  ));
  return (
    <section class="panel connection" aria-labelledby={`${view.category}-title`}>
      <header class="connection__head">
        <h2 id={`${view.category}-title`}>{TITLES[view.category]}</h2>
        <span class={`chip${view.ready ? " chip--ok" : ""}`}>{view.ready ? `Connected: ${IMPL_NAMES[view.impl] ?? view.impl}` : `Needs setup: ${IMPL_NAMES[view.impl] ?? view.impl}`}</span>
      </header>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void run("save"); }}>
        <label for={id("impl")}>Use</label>
        <select id={id("impl")} class="text-input" value={impl} onChange={(e) => setImpl((e.target as HTMLSelectElement).value)}>
          {options.map((o) => <option key={o} value={o}>{IMPL_NAMES[o] ?? o}</option>)}
        </select>
        {view.category === "tracker" && impl !== "none" && !lookedUp && trackerFields}
        {view.category === "tracker" && impl === "github" && <p class="muted">{"An open issue waits in the Backlog. Sending it adds the "}<strong class="mono">{GITHUB_LABEL}</strong>{" label, which the repository gets the first time; adding that label on GitHub sends an issue too, and removing it gives the issue back. Nobody needs to be assigned."}</p>}
        {impl === "github" && github && <GithubSignInLine github={github} onChanged={onSaved} />}
        {impl === "github" && view.category === "tracker" && view.impl !== "github" && github?.source === "app" && <p class="muted">This project's GitHub issues are used. Press Save to connect them.</p>}
        {impl === "github" && view.category === "tracker" && managedApp && github?.lacks_issues && (
          <div class="connection__status connection__status--bad" role="alert">
            <p>{"GitHub will not show this App any issues until it is allowed to. Two clicks on GitHub, once:"}</p>
            <ol>
              <li>
                <a href={github.app_slug ? `https://github.com/settings/apps/${github.app_slug}/permissions` : "https://github.com/settings/apps"} target="_blank" rel="noopener noreferrer">Open the App's permissions</a>
                {", set "}<strong>Issues</strong>{" to Read and write, and Save changes."}
              </li>
              <li>
                <a href="https://github.com/settings/installations" target="_blank" rel="noopener noreferrer">Open Installed GitHub Apps</a>
                {", choose this App and accept the new permission."}
              </li>
            </ol>
            <p>{"Then press Test connection."}</p>
          </div>
        )}
        {(() => {
          const field = (f: EnvField) => (
            <span key={f.name} class="connection__field">
              <label for={id(f.name)}>
                <span class="mono">{f.name}</span>
                {f.optional && <span class="muted"> (optional)</span>}
                {f.set === true && <span class="chip chip--ok">set</span>}
              </label>
              <input id={id(f.name)} class="text-input" type={f.secret ? "password" : "text"} autoComplete="off" value={env[f.name] ?? ""} aria-describedby={`${id(f.name)}-help`}
                placeholder={f.secret ? (f.set ? "Saved. Type a new value to replace it" : f.hint) : (f.value ?? f.hint)} onInput={(e) => setEnv({ ...env, [f.name]: (e.target as HTMLInputElement).value })} />
              <span id={`${id(f.name)}-help`} class="field__hint">
                {f.hint}
                {f.url && <>{" "}<a href={f.url} target="_blank" rel="noopener noreferrer">Where to get it</a></>}
                {f.permissions && <>{" "}{f.permissions}</>}
              </span>
            </span>
          );
          // Signed in already (a person's gh, or the platform's App): a token or another App stays folded away for whoever wants one.
          const byApp = github?.source === "app" && github.ok === true;
          const elsewhere = current.filter((f) => f.name === "GH_TOKEN" || (byApp && f.name.startsWith("GITHUB_APP_")));
          return byOwnSignIn && elsewhere.length > 0
            ? <>{current.filter((f) => !elsewhere.includes(f)).map(field)}<details class="connection__field"><summary>{byApp ? "Use another sign-in" : "Use a token instead"}</summary><p class="muted">Checked with GitHub before it is saved; it then takes the place of the sign-in above.</p>{elsewhere.map(field)}</details></>
            : current.map(field);
        })()}
        {lookedUp && (
          <>
            <span class="connection__actions"><button type="button" class={`action__button${known ? "" : " action__button--primary"}`} onClick={() => void lookUp(found?.project ?? (view.impl === "jira" ? settings["tracker_key"] || undefined : undefined))}>Look up from Jira</button></span>
            {found && !found.project && found.projects.length > 0 && (
              <span class="connection__field">
                <label for={id("project")}>Project</label>
                <select id={id("project")} class="text-input" value="" onChange={(e) => void lookUp((e.target as HTMLSelectElement).value)}>
                  <option value="">Choose a project</option>
                  {found.projects.map((p) => <option key={p.key} value={p.key}>{`${p.name} (${p.key})`}</option>)}
                </select>
              </span>
            )}
            {known && <fieldset class="connection__field"><legend>What terafactory will use</legend>{trackerFields}</fieldset>}
          </>
        )}
        <span class="connection__actions">
          <button type="button" class="action__button" onClick={() => void run("test")}>Test connection</button>
          <button type="submit" class="action__button action__button--primary">Save</button>
        </span>
        {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
      </form>
    </section>
  );
}

function SigningPanel({ signing, onDone, managed = false }: { signing: ConnectionsView["signing"]; onDone: () => void; managed?: boolean }): JSX.Element {
  const [status, setStatus] = useState<Status>(null);
  const on = async (): Promise<void> => {
    setStatus({ tone: "wait", text: "Creating the key and the keyring." });
    const r = await turnOnSigning();
    setStatus(r.ok ? { tone: "ok", text: `Signing is on with key ${r.body.key_id}${r.body.committed ? "; committed" : ""}.${publicationText(r.body.published)}` } : { tone: "bad", text: r.detail });
    if (r.ok) onDone();
  };
  return (
    <section class="panel connection" aria-labelledby="signing-title">
      <header class="connection__head">
        <h2 id="signing-title">Certificate signing</h2>
        <span class={`chip${signing.ready ? " chip--ok" : ""}`}>{signing.ready ? `Signing with ${signing.keyring.current ?? "the current key"}` : "Certificates are not signed"}</span>
      </header>
      <p class="muted">{managed
        ? "The private key stays with your organization on terafactory. The public keyring is kept here and published to the repository's records branch with every certificate, so anyone can check a seal from a clone, without asking terafactory."
        : "The private key stays outside the repository; its public key goes into the committed keyring, so anyone can check a certificate's seal."}</p>
      {signing.keyring.fingerprint && <p class="muted">{"Current key: "}<span class="mono">{signing.keyring.fingerprint}</span>. A certificate signed by it names this key.</p>}
      {!signing.ready && <button type="button" class="action__button action__button--primary" onClick={() => void on()}>Turn on signing</button>}
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </section>
  );
}

const AGENT_NAMES: Readonly<Record<string, string>> = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode" };
const usd = (n: number): string => `$${n.toFixed(2)}`;

/**
 * One agent's own model-provider credential: the company's key or
 * cloud account, tested with the provider before it is saved, never shown
 * back; with this month's spend against an optional limit.
 */
export function AgentCredentialForm({ view, onSaved }: { view: AgentCredentialView; onSaved: (note: string) => void }): JSX.Element {
  const [kind, setKind] = useState(view.saved?.kind ?? view.kinds[0]!.id);
  const [values, setValues] = useState<Record<string, string>>({});
  const [limit, setLimit] = useState(view.saved?.monthly_limit_usd !== undefined ? String(view.saved.monthly_limit_usd) : "");
  const [status, setStatus] = useState<Status>(null);
  const chosen = view.kinds.find((k) => k.id === kind) ?? view.kinds[0]!;
  const name = AGENT_NAMES[view.agent] ?? view.agent;
  const id = (field: string) => `cred-${view.agent}-${field}`;
  const save = async (): Promise<void> => {
    setStatus({ tone: "wait", text: `Testing with the provider.` });
    const typed = Object.fromEntries(Object.entries(values).filter(([f, v]) => v.trim() !== "" && chosen.fields.some((c) => c.name === f)));
    const r = await saveAgentCredential({ agent: view.agent, kind, values: typed, ...(limit.trim() !== "" ? { monthly_limit_usd: Number(limit) } : {}) });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setValues({});
    onSaved(`${name}: ${r.body.detail}; saved.`);
  };
  const forget = async (): Promise<void> => {
    const r = await forgetAgentCredential(view.agent);
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    onSaved(`${name}: the saved credential is removed.`);
  };
  const health = view.saved
    ? view.at_limit ? { cls: "", text: `At its limit: ${usd(view.spent_this_month_usd)} of ${usd(view.saved.monthly_limit_usd ?? 0)} this month` } : { cls: view.saved.test?.ok ? " chip--ok" : "", text: `${view.saved.label}${view.saved.test?.ok ? ", accepted" : ""}` }
    : { cls: "", text: "No credential saved" };
  return (
    <section class="panel connection" aria-labelledby={id("title")}>
      <header class="connection__head">
        <h3 id={id("title")}>{name}</h3>
        <span class={`chip${health.cls}`}>{health.text}</span>
      </header>
      <p class="muted">{view.saved ? `Saved by ${view.saved.saved_by}${view.saved.test ? `; ${view.saved.test.detail}` : ""}. ` : ""}{`Spent this month by terafactory's sessions: ${usd(view.spent_this_month_usd)}${view.saved?.monthly_limit_usd !== undefined ? ` of ${usd(view.saved.monthly_limit_usd)}` : ""}.`}</p>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label for={id("kind")}>Credential</label>
        <select id={id("kind")} class="text-input" value={kind} onChange={(e) => setKind((e.target as HTMLSelectElement).value)}>
          {view.kinds.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
        {chosen.help && <span class="field__hint">{`${chosen.help.note}. `}<a href={chosen.help.url} target="_blank" rel="noopener noreferrer">Where to get it</a>{" Runs here use API or cloud keys, not subscription sign-ins."}</span>}
        {chosen.fields.map((f) => {
          const isSaved = view.saved?.kind === kind && view.saved.set.includes(f.name);
          const multiline = f.name === "GOOGLE_SERVICE_ACCOUNT_JSON";
          const placeholder = f.secret ? (isSaved ? "Saved. Type a new value to replace it" : f.label) : (view.saved?.kind === kind ? view.saved.settings[f.name] ?? f.label : f.label);
          const onInput = (e: Event) => setValues({ ...values, [f.name]: (e.target as HTMLInputElement | HTMLTextAreaElement).value });
          return (
            <span key={f.name} class="connection__field">
              <label for={id(f.name)}>
                {f.label} <span class="mono muted">{f.name}</span>
                {f.optional && <span class="muted"> (optional)</span>}
                {isSaved && <span class="chip chip--ok">set</span>}
              </label>
              {multiline
                ? <textarea id={id(f.name)} class="text-input" rows={3} autoComplete="off" value={values[f.name] ?? ""} placeholder={placeholder} onInput={onInput} />
                : <input id={id(f.name)} class="text-input" type={f.secret ? "password" : "text"} autoComplete="off" value={values[f.name] ?? ""} placeholder={placeholder} onInput={onInput} />}
            </span>
          );
        })}
        <span class="connection__field">
          <label for={id("limit")}>Monthly limit in US dollars <span class="muted">(optional; at the limit the line hands {name}'s tickets to the next agent until the month ends)</span></label>
          <input id={id("limit")} class="text-input" inputMode="decimal" value={limit} onInput={(e) => setLimit((e.target as HTMLInputElement).value)} />
        </span>
        <span class="connection__actions">
          <button type="submit" class="action__button action__button--primary">Test and save</button>
          {view.saved && <button type="button" class="action__button" onClick={() => void forget()}>Remove</button>}
        </span>
        {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
      </form>
    </section>
  );
}

/** A Team Server's projects: each repository the server serves, and, for an Admin, adding one. */
export function ProjectsPanel({ initial = null }: { initial?: ProjectsView | null }): JSX.Element | null {
  const [view, setView] = useState<ProjectsView | null>(initial);
  const [repo, setRepo] = useState("");
  const [team, setTeam] = useState("");
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    if (initial) return;
    void fetchProjects().then((r) => { if (r.ok) setView(r.body); });
  }, []);
  if (!view) return null;
  const add = async (): Promise<void> => {
    setStatus({ tone: "wait", text: "Cloning the repository and starting its line." });
    const r = await addProject({ repo: repo.trim(), ...(team.trim() ? { team: team.trim() } : {}) });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setRepo("");
    setTeam("");
    setStatus({ tone: "ok", text: r.body.project.ready ? `${r.body.project.name} is on the server; choose it in the sidebar.` : `${r.body.project.name} is cloned: ${r.body.project.detail ?? "set it up to start its line"}.` });
    const again = await fetchProjects();
    if (again.ok) setView(again.body);
  };
  return (
    <section class="panel connection" aria-labelledby="projects-title">
      <header class="connection__head"><h2 id="projects-title">Projects</h2><span class="chip">{`${view.projects.length} on this server`}</span></header>
      <ul class="connection__list">
        {view.projects.map((p) => <li key={p.name}><span class="mono">{p.name}</span>{p.team ? <span class="muted">{` · team ${p.team}`}</span> : <span class="muted"> · everyone</span>}{!p.ready && <span class="muted">{` · ${p.detail ?? "not set up"}`}</span>}</li>)}
      </ul>
      {view.can_add && (
        <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <label for="project-repo">Repository clone URL</label>
          <input id="project-repo" class="text-input mono" value={repo} placeholder="https://github.com/acme/web.git" onInput={(e) => setRepo((e.target as HTMLInputElement).value)} />
          <label for="project-team">Team <span class="muted">(optional: only its members open the project)</span></label>
          <input id="project-team" class="text-input" value={team} onInput={(e) => setTeam((e.target as HTMLInputElement).value)} />
          <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={repo.trim() === ""}>Add project</button></span>
          {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
        </form>
      )}
    </section>
  );
}

/** The Connections page; `initial` lets tests render it without a server. */
/**
 * Setup's tracker step: it is passed by connecting a tracker or by
 * choosing, on record, to go on without one; never by leaving it blank.
 */
function TrackerStep({ decided, onSkipped }: { decided: boolean | null; onSkipped: () => void }): JSX.Element {
  const [problem, setProblem] = useState<string | null>(null);
  if (decided === null) return <span class="muted">Checking the tracker…</span>;
  if (decided) return <Link href="/settings?setup=1">Next: Choose the agent and checks</Link>;
  const skip = async (): Promise<void> => {
    const r = await skipTracker();
    if (r.ok) onSkipped();
    else setProblem(r.detail);
  };
  return (
    <span class="setup-steps__held">
      <span>Choose the tracker your tickets come from below and press Save: Next appears once it is saved.</span>
      <button type="button" class="link-button" onClick={() => void skip()}>Go on without a tracker for now</button>
      {problem && <span class="connection__status--bad" role="status">{problem}</span>}
    </span>
  );
}

export function ConnectionsPage({ initial = null, settingUp = false, trackerDecided = null }: { initial?: ConnectionsView | null; settingUp?: boolean; /** Tests give it; the page reads it from the project's checklist. */ trackerDecided?: boolean | null }): JSX.Element {
  const [view, setView] = useState<ConnectionsView | null>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  // The forms re-render from the saved state, so the confirmation lives here.
  const [saved, setSaved] = useState<string | null>(null);
  const [decided, setDecided] = useState<boolean | null>(trackerDecided);
  useEffect(() => {
    if (settingUp && !(trackerDecided !== null && version === 0)) {
      // A step passed on this page stays passed: on the platform the checklist reads events a few seconds after they are recorded.
      void fetchProjectChecklist().then((r) => setDecided((was) => was === true || (r.ok ? r.body.steps.some((s) => (s.id === "tracker" || s.id === "no_tracker") && s.done) : false)));
    }
    if (initial && version === 0) return;
    void fetchConnections().then((r) => (r.ok ? setView(r.body) : setProblem(r.detail)));
  }, [version]);
  if (problem) return <p class="notice">{`Connections could not load: ${problem}.`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading connections"></div>;
  const refresh = (note?: string) => {
    if (note) setSaved(note);
    setVersion((v) => v + 1);
  };
  return (
    <>
    {settingUp && <SetupSteps at="connections" held={<TrackerStep decided={decided} onSkipped={() => { setDecided(true); refresh("Going on without a tracker for now; it is recorded, and the board says so until one is connected."); }} />} />}
    <section class="connections" aria-labelledby="connections-title">
      <h1 id="connections-title">Connections</h1>
      <p class="muted">{view.managed
        ? "Connect the tools the factory works with. Credentials are kept encrypted for your organization and never shown again; settings are saved as the project's policy and apply at once."
        : "Connect the tools the factory works with. Credentials are kept in this project's .env, never in the repository; settings are saved as the project's policy and reach the repository by pull request."}</p>
      {saved && <p class="notice connection__status--ok" role="status" aria-live="polite">{saved}</p>}
      {view.connections.map((c) => <ConnectionForm key={`${c.category}-${c.impl}-${version}`} view={c} options={view.options[c.category]} fields={view.env_for[c.category]} onSaved={refresh} {...(view.github ? { github: view.github } : {})} managedApp={view.managed === true} />)}
      {/* A Team Server's projects; on the platform they are the organization's, on its home. */}
      {ORG_BASE === "" && <ProjectsPanel />}
      <SigningPanel signing={view.signing} onDone={() => refresh()} managed={view.managed === true} />
      {view.agents && view.agents.length > 0 && (
        <section class="connections__agents" aria-labelledby="agent-credentials-title">
          <h2 id="agent-credentials-title">Agent credentials</h2>
          <p class="muted">Each agent runs on your company's own API key or cloud account, sent only to that agent's sessions. terafactory never sees your model bill and resells no model usage; values are kept encrypted on this server and never shown again.</p>
          {view.agents.map((a) => <AgentCredentialForm key={`${a.agent}-${version}`} view={a} onSaved={refresh} />)}
        </section>
      )}
    </section>
    </>
  );
}
