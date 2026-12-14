// A Team Server's guided first run: the checklist from the first
// sign-in to the first certified change, and the server's own steps (sign
// in with GitHub for the team, the GitHub App it works as, the first
// repository), each tested before it is kept. The checklist also sits on
// the floor's home for whoever sets the server up, until every step is done.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchServerSetup, saveServerGithubApp, saveServerSignIn, type ServerSetupView } from "../api.ts";
import { ProjectsPanel } from "./ConnectionsPage.tsx";
import { Link } from "./Link.tsx";

type Status = { readonly tone: "ok" | "bad" | "wait"; readonly text: string } | null;

/** Minutes since the first sign-in, or the whole first run once it finished. */
function elapsed(view: ServerSetupView, now: number): string | null {
  if (!view.started_at) return null;
  const end = view.finished_at ? Date.parse(view.finished_at) : now;
  const minutes = Math.max(0, Math.round((end - Date.parse(view.started_at)) / 60_000));
  return view.finished_at ? `First certified change ${minutes} min after the first sign-in` : `${minutes} min since the first sign-in`;
}

/** What is left, each step linking to the page that does it; `initial` lets tests render it without a server. */
export function OnboardingChecklist({ initial = null, hideWhenDone = false }: { initial?: ServerSetupView | null; hideWhenDone?: boolean }): JSX.Element | null {
  const [view, setView] = useState<ServerSetupView | null>(initial);
  useEffect(() => {
    if (initial) return;
    void fetchServerSetup().then((r) => { if (r.ok) setView(r.body); });
  }, []);
  if (!view) return null;
  const left = view.steps.filter((s) => !s.done).length;
  if (hideWhenDone && left === 0) return null;
  const clock = elapsed(view, Date.now());
  return (
    <section class="panel onboarding" aria-labelledby="onboarding-title">
      <header class="connection__head">
        <h2 id="onboarding-title">Getting started</h2>
        <span class="chip">{left === 0 ? "All done" : `${view.steps.length - left} of ${view.steps.length} done`}</span>
      </header>
      {clock && <p class="muted">{clock}</p>}
      <ol class="onboarding__steps">
        {view.steps.map((s) => (
          <li key={s.id} class={s.done ? "onboarding__step onboarding__step--done" : "onboarding__step"}>
            <span aria-hidden="true">{s.done ? "✓" : "○"}</span>
            {s.done ? <span>{s.label}</span> : <Link href={s.href}>{s.label}</Link>}
            <span class="visually-hidden">{s.done ? " (done)" : " (to do)"}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

type SignInChoice = "github" | "google" | "entra" | "okta";

/** What each way to sign in asks for, and the steps to get it from the provider. */
const SIGN_IN: Readonly<Record<SignInChoice, { readonly name: string; readonly fields: readonly { readonly key: string; readonly label: string; readonly hint?: string; readonly secret?: boolean; readonly placeholder?: string }[]; readonly steps: (callback: string) => readonly string[] }>> = {
  github: {
    name: "GitHub",
    fields: [{ key: "client_id", label: "Client ID" }, { key: "client_secret", label: "Client secret", secret: true }, { key: "organizations", label: "Organizations", hint: "comma-separated", placeholder: "acme" }],
    steps: (cb) => ["In your organization's settings, open Developer settings → OAuth Apps → New OAuth App.", `Set the authorization callback URL to ${cb}.`, "Generate a client secret and copy the client ID and secret here.", "Organization owners come in as Admin and Engineering Lead; map GitHub teams to roles under People."],
  },
  google: {
    name: "Google Workspace",
    fields: [{ key: "client_id", label: "Client ID", placeholder: "123….apps.googleusercontent.com" }, { key: "client_secret", label: "Client secret", secret: true }, { key: "email_domains", label: "Workspace domain", placeholder: "acme.com" }, { key: "admin_email", label: "Your email", hint: "you become the first Admin" }],
    steps: (cb) => ["In Google Cloud console, choose a project and turn on the Cloud Identity API (for groups).", "Under APIs & Services → OAuth consent screen, make the app Internal to your Workspace and add the scope cloud-identity.groups.readonly.", `Under Credentials → Create credentials → OAuth client ID → Web application, add the redirect URI ${cb}.`, "Copy the client ID and secret here, with your Workspace domain.", "Map Google groups (by their email) to roles under People."],
  },
  entra: {
    name: "Microsoft Entra ID",
    fields: [{ key: "tenant", label: "Directory (tenant) ID", placeholder: "6f1c2b3a-…" }, { key: "client_id", label: "Application (client) ID" }, { key: "client_secret", label: "Client secret", secret: true }, { key: "email_domains", label: "Email domains", hint: "optional, comma-separated" }, { key: "admin_email", label: "Your email", hint: "you become the first Admin" }],
    steps: (cb) => ["In the Microsoft Entra admin center, open App registrations → New registration, for accounts in this directory only.", `Add a Web redirect URI: ${cb}.`, "Under Token configuration → Add groups claim, choose Security groups, and on the Enterprise application set Assignment required and assign the groups that use the floor.", "Under Certificates & secrets, add a client secret; copy it with the tenant and application IDs here.", "Map groups (by their object ID) to roles under People."],
  },
  okta: {
    name: "Okta",
    fields: [{ key: "domain", label: "Okta domain", placeholder: "acme.okta.com" }, { key: "auth_server", label: "Authorization server", hint: "optional: default, or empty for the org server" }, { key: "client_id", label: "Client ID" }, { key: "client_secret", label: "Client secret", secret: true }, { key: "email_domains", label: "Email domains", hint: "optional, comma-separated" }, { key: "admin_email", label: "Your email", hint: "you become the first Admin" }],
    steps: (cb) => ["In the Okta admin console, open Applications → Create App Integration → OIDC → Web Application.", `Set the sign-in redirect URI to ${cb}, and grant type Authorization Code and Refresh Token.`, "Under Sign On → OpenID Connect ID Token, set the groups claim to groups, matching the groups that use the floor; assign those groups to the app.", "Copy the client ID and secret here, with your Okta domain.", "Map Okta groups (by name) to roles under People."],
  },
};

/** Sign-in for the team: GitHub, Google Workspace, Microsoft Entra ID or Okta, or one of them beside GitHub; `initialChoice` lets tests render one. */
export function SignInForm({ current, onDone, initialChoice = "github" }: { current: ServerSetupView["sign_in"]; onDone: () => void; initialChoice?: SignInChoice }): JSX.Element {
  const [choice, setChoice] = useState<SignInChoice>(initialChoice);
  const [values, setValues] = useState<Record<string, string>>({});
  const [keep, setKeep] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const spec = SIGN_IN[choice];
  const callback = `${typeof window === "undefined" ? "" : window.location.origin}/auth/callback`;
  // Beside the provider already on: an OIDC preset beside GitHub, or GitHub beside an OIDC provider.
  const canKeep = (current === "github" && choice !== "github") || (current === "oidc" && choice === "github");
  const required = spec.fields.filter((f) => !f.hint?.startsWith("optional") && !(keep && f.key === "admin_email"));
  const save = async (): Promise<void> => {
    setStatus({ tone: "wait", text: `Checking ${spec.name} and saving sign-in.` });
    const r = await saveServerSignIn({ provider: choice, ...values, ...(canKeep && keep ? { keep_current: true } : {}) });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setStatus({ tone: "ok", text: `Sign in with ${spec.name} is on. Sign in again.` });
    onDone();
    window.location.assign(r.body.next);
  };
  return (
    <section id="sign-in" class="panel connection" aria-labelledby="sign-in-title">
      <header class="connection__head"><h2 id="sign-in-title">Sign-in for your team</h2><span class="chip">{current === "local" ? "Setup code only" : current === "github" ? "GitHub" : "Single sign-on"}</span></header>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label for="signin-provider">Sign in with</label>
        <select id="signin-provider" class="text-input" value={choice} onChange={(e) => { setChoice((e.target as HTMLSelectElement).value as SignInChoice); setValues({}); setStatus(null); }}>
          {(Object.keys(SIGN_IN) as SignInChoice[]).map((k) => <option key={k} value={k}>{SIGN_IN[k].name}</option>)}
        </select>
        <details class="signin-guide" open>
          <summary>{`Set up ${spec.name}, step by step`}</summary>
          <ol>{spec.steps(callback).map((step, i) => <li key={i}>{step}</li>)}</ol>
        </details>
        {spec.fields.filter((f) => !(keep && f.key === "admin_email")).map((f) => (
          <span key={f.key} class="connection__field">
            <label for={`signin-${f.key}`}>{f.label}{f.secret ? <span class="muted"> (kept encrypted on this server, never shown again)</span> : f.hint ? <span class="muted">{` (${f.hint})`}</span> : null}</label>
            <input id={`signin-${f.key}`} class="text-input mono" {...(f.secret ? { type: "password", autocomplete: "off" } : {})} value={values[f.key] ?? ""} placeholder={f.placeholder ?? ""} onInput={(e) => setValues({ ...values, [f.key]: (e.target as HTMLInputElement).value })} />
          </span>
        ))}
        {canKeep && <label class="connection__check"><input type="checkbox" checked={keep} onChange={(e) => setKeep((e.target as HTMLInputElement).checked)} />{`Keep ${current === "github" ? "GitHub" : "single sign-on"} too: people choose either, the same person by their verified email`}</label>}
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={required.some((f) => (values[f.key] ?? "").trim() === "")}>{`Turn on sign in with ${spec.name}`}</button></span>
        {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
      </form>
    </section>
  );
}

function GithubAppForm({ onDone }: { onDone: () => void }): JSX.Element {
  const [appId, setAppId] = useState("");
  const [installation, setInstallation] = useState("");
  const [key, setKey] = useState("");
  const [status, setStatus] = useState<Status>(null);
  const save = async (): Promise<void> => {
    setStatus({ tone: "wait", text: "Testing the App with GitHub." });
    const r = await saveServerGithubApp({ app_id: appId.trim(), installation_id: installation.trim(), private_key: key });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setKey("");
    setStatus({ tone: "ok", text: `Connected: the server works as the App${r.body.account ? ` installed on ${r.body.account}` : ""}.` });
    onDone();
  };
  return (
    <section id="github-app" class="panel connection" aria-labelledby="github-app-title">
      <header class="connection__head"><h2 id="github-app-title">GitHub App</h2></header>
      <p class="muted">The server clones, pushes and opens pull requests as a GitHub App, never as a person. Create one with Contents, Pull requests, Checks and Issues read and write, install it on your repositories, and enter its id, the installation id and a private key.</p>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label for="app-id">App ID</label>
        <input id="app-id" class="text-input mono" inputMode="numeric" value={appId} onInput={(e) => setAppId((e.target as HTMLInputElement).value)} />
        <label for="app-installation">Installation ID <span class="muted">(the number at the end of the installation's address)</span></label>
        <input id="app-installation" class="text-input mono" inputMode="numeric" value={installation} onInput={(e) => setInstallation((e.target as HTMLInputElement).value)} />
        <label for="app-key">Private key <span class="muted">(the .pem file's contents; kept encrypted, never shown again)</span></label>
        <textarea id="app-key" class="text-input mono" rows={4} value={key} onInput={(e) => setKey((e.target as HTMLTextAreaElement).value)} />
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={appId.trim() === "" || installation.trim() === "" || key.trim() === ""}>Test and connect</button></span>
        {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
      </form>
    </section>
  );
}

/** The server's first run; `initial` lets tests render it without a server. */
export function ServerSetupPage({ initial = null }: { initial?: ServerSetupView | null }): JSX.Element {
  const [view, setView] = useState<ServerSetupView | null>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (initial && version === 0) return;
    void fetchServerSetup().then((r) => (r.ok ? setView(r.body) : setProblem(r.detail)));
  }, [version]);
  if (problem) return <p class="notice">{`The server's setup could not load: ${problem}.`}</p>;
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the server's setup"></div>;
  const refresh = () => setVersion((v) => v + 1);
  return (
    <section class="connections" aria-labelledby="server-setup-title">
      <h1 id="server-setup-title">Set up this server</h1>
      <p class="muted">From here to the first certified change: set up sign-in, connect GitHub, add a repository and set it up, then send a ticket from the Backlog. Nothing needs a terminal or a file edited by hand.</p>
      <OnboardingChecklist key={version} initial={version === 0 ? view : null} />
      {view.can_configure && <SignInForm current={view.sign_in} onDone={refresh} />}
      {view.can_configure && <GithubAppForm onDone={refresh} />}
      <div id="project"><ProjectsPanel /></div>
    </section>
  );
}
