// The hosted platform's own pages (ADR-080): the
// organization picker at the root, an organization's home with its
// projects, and Access & roles: members and invitations, teams, projects,
// role bindings and joining by domain. Every change is authorized on the
// server; the page offers only what the person's roles allow.

import { Fragment, type JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ROLE_LABEL } from "../roles.ts";
import { registeredStartPaths } from "../pages.ts";
import { at } from "../base.ts";
import { ChecklistPanel, orgSteps, SetupSummary } from "./Onboarding.tsx";
import { KeyFields, keyMissing, typedValues } from "./AgentSetup.tsx";
import { AgentBadge } from "./Board.tsx";
import { agentName } from "../board.ts";
import {
  closeAccessRequest, fetchAccessRequests, type AccessRequestView, fetchAdminGithub, type GithubAppView,
  adminChangeOrg, adminCreateOrg, adminDeleteOrg, adminResendInvitation, adminSupport, adminVerify, fetchAdminMe, fetchAdminOrgs, type OrgSummary,
  fetchOrgSettings, saveOrgSettings, fetchOrgAgentKeys, saveOrgAgentKey, forgetOrgAgentKey, type AgentCredentialView,
  orgResendInvitation, addGithubProject, addGithubToken, checkGithubConnection, removeGithubConnection, withdrawGithubRequest, type GithubConnectionCheck, type GithubConnectionView, deleteOrganization, renameOrganization, deleteProject, forgetProjectBacklog, fetchOrgGithub, fetchOrgRepositories, type GithubRepositoryView, type OrgGithubView, adminEnroll, adminEnrollConfirm, fetchMonthUsage, fetchOrg, fetchOrgUsage, fetchPlatformMe, fetchSso, ssoAddDomain, ssoConfigure, ssoRequire, ssoVerifyDomain, type SsoView, joinOrganization, orgBindRole, orgCreateOnGithub, orgCreatePlatformProject, orgCreateProject, orgCreateTeam, orgMoveToGithub, orgDeleteTeam, orgInvite, orgRemoveMember, orgSetJoining, orgSetMemberRoles, orgSetMemberSignOffs, orgSetTeamMembers, orgSetTeamSignOffs, orgUnbindRole, type Me, type MonthUsage, type OrgUsage, type OrgView, type PackOption, type PlatformMe, type ApprovalItem, fetchOrgApprovals,
} from "../api.ts";
import type { OrganizationDefaults, OrganizationSettings } from "../../../cli/src/config/organization-rules.ts";
import { MINIMUM_WORDS, type OrganizationMinimums, type SwitchMinimum } from "../../../cli/src/config/organization-words.ts";

export type Status = { readonly tone: "ok" | "bad" | "wait"; readonly text: string } | null;
const label = (role: string, view?: OrgView | null): string => ROLE_LABEL[role as keyof typeof ROLE_LABEL] ?? view?.custom_roles.find((c) => c.id === role)?.name ?? role;

/** In a project's floor rail: the person's organizations, to switch between, and the admin console for staff. */
export function OrgSwitcher({ current, initial = null }: { current: string | null; initial?: PlatformMe | null }): JSX.Element | null {
  const [me, setMe] = useState<PlatformMe | null>(initial);
  useEffect(() => {
    if (initial) return;
    void fetchPlatformMe().then((r) => { if (r.ok) setMe(r.body); });
  }, []);
  if (!me) return null;
  const admin = me.staff ? <a class="link-button" href="/admin">terafactory admin</a> : null;
  if (me.organizations.length < 2) return admin;
  return (
    <>
      <label class="project-switch">
        <span class="rail__title">Organization</span>
        <select class="text-input" value={current ?? ""} onChange={(e) => window.location.assign(`/o/${(e.target as HTMLSelectElement).value}/`)}>
          {me.organizations.map((o) => <option key={o.slug} value={o.slug}>{o.name}</option>)}
        </select>
      </label>
      {admin}
    </>
  );
}

/**
 * The platform's top bar: the brand, the organization and a
 * switcher for someone in more than one, the admin console for staff (to
 * anyone else it does not exist), and the person with Sign out.
 */
export function PlatformBar({ current, initial = null, admin = false, waiting: given = null }: { current: { readonly slug: string; readonly name: string } | null; initial?: PlatformMe | null; /** On the admin console itself. */ admin?: boolean; /** Changes waiting for this person's signature in `current`; read when absent. */ waiting?: number | null }): JSX.Element {
  const [me, setMe] = useState<PlatformMe | null>(initial);
  const [waiting, setWaiting] = useState<number | null>(given);
  useEffect(() => {
    if (initial) return;
    void fetchPlatformMe().then((r) => { if (r.ok) setMe(r.body); });
  }, []);
  useEffect(() => {
    if (given !== null || !current || admin) return;
    void fetchOrgApprovals(current.slug).then((r) => { if (r.ok) setWaiting(r.body.approvals.length); });
  }, [current?.slug]);
  const orgs = me?.organizations ?? [];
  return (
    <header class="platform-bar">
      <a class="brand" href="/"><span class="brand__mark" aria-hidden="true"></span><span class="brand__word">terafactory</span></a>
      {admin ? <span class="platform-bar__place">Admin console</span>
        : current && orgs.length > 1 ? (
          <label class="platform-bar__org">
            <span class="visually-hidden">Organization</span>
            <select value={current.slug} onChange={(e) => window.location.assign(`/o/${(e.target as HTMLSelectElement).value}/`)}>
              {orgs.map((o) => <option key={o.slug} value={o.slug}>{o.name}</option>)}
            </select>
          </label>
        ) : current ? <span class="platform-bar__place">{current.name}</span> : null}
      <span class="platform-bar__end">
        {current && !admin && waiting !== null && waiting > 0 && <a class="platform-bar__approvals" href={`/o/${current.slug}/approvals`}>{`Approvals `}<span class="chip">{waiting}</span></a>}
        {admin ? <a class="platform-bar__link" href="/">Your organizations</a> : me?.staff && <a class="platform-bar__link" href="/admin">terafactory admin</a>}
        {me && <span class="platform-bar__who" title={me.account.email}>{me.account.email}</span>}
        <form method="post" action="/auth/logout"><button type="submit" class="link-button">Sign out</button></form>
      </span>
    </header>
  );
}

// How often the notice re-reads the organization's use: about as often as the queue moves.
const USAGE_REFRESH_MS = 60_000;

/** Why an organization's tickets wait at its plan's limit, in a sentence. */
export function planLimitText(u: OrgUsage): string {
  const waiting = u.used.queued === 0 ? "" : ` ${u.used.queued} ticket${u.used.queued === 1 ? " waits" : "s wait"} for it.`;
  if (u.at_limit === "budget") return `This month's agent spend, $${u.used.spent_usd.toFixed(2)}, has reached the ${u.plan} plan's $${(u.limits.budget_usd ?? 0).toFixed(2)}: no new ticket starts until next month or a plan change.${waiting}`;
  if (u.at_limit === "sandbox_minutes") return `This month's ${Math.floor(u.used.sandbox_minutes)} sandbox minutes have reached the ${u.plan} plan's ${u.limits.sandbox_minutes ?? 0}: no new ticket starts until next month or a plan change.${waiting}`;
  return `The ${u.plan} plan runs ${u.limits.max_running} ticket${u.limits.max_running === 1 ? "" : "s"} at once, and ${u.used.running === 1 ? "one is" : `${u.used.running} are`} running: the next starts when one finishes.${waiting}`;
}

const megabytes = (b: number): string => `${(b / 1_048_576).toFixed(b < 10_485_760 ? 1 : 0)} MB`;
const against = (used: string, limit: string | null): string => (limit === null ? used : `${used} of ${limit}`);

/** The organization's use this month against its plan, for its Admins. Metered by tickets, minutes, spend, seats and storage; never lines of code. */
const monthName = (month: string): string => (/^\d{4}-\d{2}$/.test(month) ? new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en", { month: "long", year: "numeric", timeZone: "UTC" }) : month);
const planName = (plan: string): string => sentence(plan.replace(/_/g, " "));

export function UsagePanel({ org, initial = null }: { org: string; initial?: { readonly usage: MonthUsage; readonly plan: OrgUsage } | null }): JSX.Element | null {
  const [view, setView] = useState(initial);
  useEffect(() => {
    if (!initial) void fetchMonthUsage(org).then((r) => { if (r.ok) setView(r.body); });
  }, [org]);
  if (!view) return null;
  const { usage: u, plan: p } = view;
  const rows: [string, string][] = [
    ["Tickets worked", String(u.tickets)],
    ["At once", against(String(p.used.running), String(p.limits.max_running))],
    ["Sandbox minutes", against(String(Math.floor(u.sandbox_minutes)), p.limits.sandbox_minutes === null ? null : String(p.limits.sandbox_minutes))],
    ["Agent spend", against(`$${u.spent_usd.toFixed(2)}`, p.limits.budget_usd === null ? null : `$${p.limits.budget_usd.toFixed(2)}`)],
    ["Seats", against(String(u.seats), p.limits.max_seats === null ? null : String(p.limits.max_seats))],
    ["Storage", megabytes(u.storage_bytes)],
  ];
  return (
    <section class="panel connection" aria-labelledby="usage-title">
      <header class="connection__head"><h2 id="usage-title">{`Usage in ${monthName(u.month)}`}</h2><span class="chip">{`${planName(p.plan)} plan`}</span></header>
      <dl class="usage">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </section>
  );
}

/** The next way to offer when one cannot work (ADR-108): each a fallback for the one before. */
const NEXT_WAY: Readonly<Record<string, string>> = {
  personal: "Try connecting your own GitHub account instead, below.",
  token: "Try a fine-grained personal access token instead, below.",
  classic: "Try a classic token (repo scope) instead, below: some organizations block fine-grained ones.",
  none: "Or start without GitHub: keep the project on terafactory below, and move it to GitHub later.",
};
const withNext = (detail: string, next?: string): string => (next && NEXT_WAY[next] ? `${detail}. ${NEXT_WAY[next]}` : detail);

/** One connection: what it is, what uses it, and its check and removal for who may. */
function ConnectionRow({ org, c, admin, repository, onChanged }: { org: string; c: GithubConnectionView; admin: boolean; repository: string; onChanged: () => void }): JSX.Element {
  const [check, setCheck] = useState<GithubConnectionCheck | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const days = c.token_expires_at ? Math.floor((Date.parse(c.token_expires_at) - Date.now()) / 86_400_000) : null;
  const run = async (): Promise<void> => {
    setStatus({ tone: "wait", text: `Checking ${c.label}.` });
    const r = await checkGithubConnection(org, c.id, repository || undefined);
    setStatus(r.ok ? null : { tone: "bad", text: r.detail });
    if (r.ok) setCheck(r.body);
  };
  const remove = async (): Promise<void> => {
    const r = await removeGithubConnection(org, c.id);
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    onChanged();
  };
  return (
    <li class="gh-connection">
      <span class="gh-connection__name">{c.label}</span>
      <span class="muted">{`${c.projects === 0 ? "No projects" : c.projects === 1 ? "1 project" : `${c.projects} projects`}${c.kind === "app" ? `; ${c.repository_selection === "all" ? "all its repositories" : "the repositories chosen on GitHub"}` : ""}${days !== null ? `; ends in ${days} day${days === 1 ? "" : "s"}` : ""}`}</span>
      {days !== null && days < 14 && <span class="connection__status connection__status--bad">{"The token ends soon: create a new one and connect it again; the projects on it keep working."}</span>}
      {admin && (
        <span class="connection__actions">
          <button type="button" class="link-button" onClick={() => void run()}>{repository ? `Check, with ${repository}` : "Check"}</button>
          <a href={c.manage_url} rel="noopener noreferrer" target="_blank">{c.kind === "app" ? "Choose repositories on GitHub" : "Tokens on GitHub"}</a>
          <button type="button" class="link-button" disabled={c.projects > 0} title={c.projects > 0 ? "Projects use it" : undefined} onClick={() => void remove()}>Remove</button>
        </span>
      )}
      {check && (
        <div class={`connection__status connection__status--${check.ok ? "ok" : "bad"}`} role="status">
          <p>{check.ok ? `Works: it reaches ${check.repositories} repositor${check.repositories === 1 ? "y" : "ies"}${check.repository ? `, and can clone, push and open pull requests on ${check.repository.full_name}` : ""}.` : `It reaches ${check.repositories} repositor${check.repositories === 1 ? "y" : "ies"}, but:`}</p>
          {!check.ok && <ul>{check.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
          {!check.ok && <p><a href={check.fix} rel="noopener noreferrer" target="_blank">Fix it on GitHub</a></p>}
        </div>
      )}
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </li>
  );
}

/** A personal access token kept as a connection: fine-grained first, classic where those are blocked, on github.com or an Enterprise Server. */
function TokenForm({ org, onAdded }: { org: string; onAdded: () => void }): JSX.Element {
  const [token, setToken] = useState("");
  const [host, setHost] = useState("");
  const [status, setStatus] = useState<Status>(null);
  const web = host.trim() ? `https://${host.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "")}` : "https://github.com";
  const save = async (): Promise<void> => {
    setStatus({ tone: "wait", text: "Checking the token with GitHub." });
    const r = await addGithubToken(org, token.trim(), host.trim() || undefined);
    setToken("");
    if (!r.ok) return setStatus({ tone: "bad", text: withNext(r.detail, r.next) });
    setStatus({ tone: "ok", text: `Connected as ${r.body.connection.label}.` });
    onAdded();
  };
  return (
    <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <label for="gh-token">Personal access token</label>
      <input id="gh-token" class="text-input mono" type="password" autocomplete="off" value={token} placeholder="github_pat_…" onInput={(e) => setToken((e.target as HTMLInputElement).value)} />
      <span class="field__hint">
        {"A "}<a href={`${web}/settings/personal-access-tokens/new`} rel="noopener noreferrer" target="_blank">fine-grained token</a>{" for the repositories terafactory works on, with Contents and Pull requests read and write. If your organization blocks those, a "}
        <a href={`${web}/settings/tokens/new?scopes=repo&description=terafactory`} rel="noopener noreferrer" target="_blank">classic token</a>{" with the repo scope, which reaches all your repositories. Its pull requests appear as you. It is checked with GitHub, then kept sealed and never shown again."}
      </span>
      <label for="gh-host">GitHub Enterprise Server host (optional)</label>
      <input id="gh-host" class="text-input mono" value={host} placeholder="github.example.com" onInput={(e) => setHost((e.target as HTMLInputElement).value)} />
      <span class="connection__actions"><button type="submit" class="action__button" disabled={token.trim() === ""}>Connect with the token</button></span>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </form>
  );
}

/** What GitHub's return said, once, from the address it came back to; a request shows as waiting instead. */
const GITHUB_RETURNS: Readonly<Record<string, { readonly tone: "ok" | "wait"; readonly text: string }>> = {
  connected: { tone: "ok", text: "GitHub is connected." },
  cancelled: { tone: "wait", text: "GitHub's sign-in was cancelled; nothing was connected." },
};
function GithubReturned(): JSX.Element | null {
  const [said] = useState(() => (typeof location === "undefined" ? undefined : GITHUB_RETURNS[new URLSearchParams(location.search).get("github") ?? ""]));
  // Said once: the address loses it, so a reload or a shared link does not say it again.
  useEffect(() => {
    if (typeof location === "undefined" || !new URLSearchParams(location.search).has("github")) return;
    const url = new URL(location.href);
    url.searchParams.delete("github");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  }, []);
  if (!said) return null;
  return <p class={`notice notice--${said.tone}`} role="status">{said.text}</p>;
}

/** A request to a GitHub organization's owners, waiting: shown at the top of Projects, never inside a fold. */
function WaitingRequest({ org, gh, admin, onChanged }: { org: string; gh: OrgGithubView; admin: boolean; onChanged: () => void }): JSX.Element | null {
  if (gh.waiting.length === 0) return null;
  return (
    <div class="notice notice--wait" role="status">
      <p>{`Waiting for an owner of the GitHub organization to approve terafactory. GitHub emailed the owners ${gh.waiting[0]!.by}'s request; nobody else gets an email. An owner approves it on GitHub, in the organization's Settings, under GitHub Apps.`}</p>
      {gh.appeared.length > 0 && (
        <p>{`Installed since you asked: ${gh.appeared.map((a) => a.account_login).join(", ")}. If that is your request, `}<a href={`/o/${org}/github/connect?for=organization`}>finish connecting</a>{": GitHub confirms you reach it."}</p>
      )}
      {admin && <p><button type="button" class="link-button" onClick={() => void withdrawGithubRequest(org, gh.waiting[0]!.state).then(onChanged)}>Withdraw the request</button>{" Meanwhile you can connect your own account or a token."}</p>}
    </div>
  );
}

/**
 * Connecting an installation of the App that already exists:
 * GitHub's install page opens its settings instead and never comes back, so
 * this goes through GitHub's sign-in, which does. A person's own account
 * always goes that way; here, an organization's name is asked only to
 * choose among several.
 */
function InstalledAlready({ org }: { org: string }): JSX.Element {
  const [account, setAccount] = useState("");
  const href = `/o/${org}/github/connect?for=organization&installed=1${account.trim() ? `&account=${encodeURIComponent(account.trim())}` : ""}`;
  return (
    <details class="gh-ways__installed">
      <summary>Already installed on GitHub?</summary>
      <div class="gh-ways__installed-body">
        <p class="muted">Where terafactory is installed already, GitHub's page opens its settings and does not come back here. Connect it through GitHub's sign-in instead: GitHub says which organizations' installations you reach.</p>
        <label for="gh-installed-account">GitHub organization <span class="muted">(only if you belong to several)</span></label>
        <input id="gh-installed-account" class="text-input mono" value={account} placeholder="acme" onInput={(e) => setAccount((e.target as HTMLInputElement).value)} />
        <a class="action__button" href={href}>Connect the one installed</a>
      </div>
    </details>
  );
}

/**
 * The organization's GitHub connections (ADR-108), managed apart
 * from adding projects: each connection with its check and removal, and the
 * ways to connect another, each saying who can.
 */
export function GithubConnections({ org, gh, admin, repository = "", problems = [], onChanged }: { org: string; gh: OrgGithubView; admin: boolean; /** The repository chosen to add, checked with a connection when given. */ repository?: string; problems?: readonly string[]; onChanged: () => void }): JSX.Element {
  const count = gh.connections.length;
  return (
    <section class="panel connection" aria-labelledby="github-title">
      <header class="connection__head"><h2 id="github-title">GitHub connections</h2></header>
      {count > 0
        ? <ul class="gh-connections">{gh.connections.map((c) => <ConnectionRow key={c.id} org={org} c={c} admin={admin} repository={repository} onChanged={onChanged} />)}</ul>
        : <p>{admin ? "Connect GitHub to add projects from its repositories. Choose the way that fits; each says who can do it." : "Not connected yet; an Admin connects it."}</p>}
      {problems.length > 0 && <ul class="connection__status connection__status--bad">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {admin && (
        <>
          <h3 class="gh-ways__title">{count === 0 ? "Ways to connect" : "Connect another way"}</h3>
          <dl class="gh-ways">
            {gh.app && (
              <>
                <dt>Your company's GitHub organization</dt>
                <dd>
                  <p>An owner of the GitHub organization installs the App and chooses its repositories. Anyone else sends the owners a request, which waits here until one approves.</p>
                  <a class="action__button action__button--primary" href={`/o/${org}/github/connect?for=organization`}>Connect an organization</a>
                  <InstalledAlready org={org} />
                </dd>
                <dt>Your own GitHub account</dt>
                <dd>
                  <p>Anyone can, for the repositories they own. GitHub signs you in, then terafactory connects the App on your account, or installs it there first. Good for trying terafactory on your own repositories.</p>
                  <a class="action__button" href={`/o/${org}/github/connect?for=personal`}>Connect your account</a>
                </dd>
              </>
            )}
            <dt>A personal access token</dt>
            <dd><TokenForm org={org} onAdded={onChanged} /></dd>
          </dl>
        </>
      )}
    </section>
  );
}

/** Where a project's code lives, as its card says it. */
const codeHome = (repoUrl: string): string => (repoUrl.startsWith("platform:") ? "Kept on terafactory" : `GitHub · ${repoUrl.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "")}`);

/** Moving a platform-kept repository to GitHub: every branch with its history, into an empty repository the installation reaches. */
function MoveToGithub({ slug, onMoved }: { slug: string; onMoved: (said: string) => void }): JSX.Element {
  const [repository, setRepository] = useState("");
  const [busy, setBusy] = useState(false);
  const move = async (): Promise<void> => {
    setBusy(true);
    const r = await orgMoveToGithub(slug, repository.trim());
    setBusy(false);
    onMoved(r.ok ? `${slug} moved to ${r.body.repository}, with its history. Its pull requests go there from now on.` : r.detail);
  };
  return (
    <details class="org-card__move">
      <summary>Move to GitHub</summary>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void move(); }}>
        <label for={`move-${slug}`}>Empty GitHub repository the installation reaches</label>
        <input id={`move-${slug}`} class="text-input mono" value={repository} placeholder="acme/card-payments" onInput={(e) => setRepository((e.target as HTMLInputElement).value)} />
        <span class="field__hint">Every branch and tag is pushed with its history, so certificates and cited lines still hold. This cannot be undone.</span>
        <span class="connection__actions"><button type="submit" class="action__button" disabled={busy || repository.trim() === ""}>{busy ? "Moving…" : "Move it"}</button></span>
      </form>
    </details>
  );
}

// An organization's name is at most this long, as the server holds it.
const MAX_ORG_NAME = 120;

/** The organization's name, for its Admins to correct: the name people see; its address keeps its short name. */
export function OrgNamePanel({ org }: { org: { readonly slug: string; readonly name: string } }): JSX.Element {
  const [name, setName] = useState(org.name);
  const [status, setStatus] = useState<Status>(null);
  const save = async (): Promise<void> => {
    setStatus({ tone: "wait", text: "Saving…" });
    const r = await renameOrganization(org.slug, name.trim());
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    // The name is in the header and every list: the page reads it again.
    window.location.reload();
  };
  const changed = name.trim() !== "" && name.trim() !== org.name;
  return (
    <section class="panel connection" aria-labelledby="org-name-title">
      <header class="connection__head"><h2 id="org-name-title">Organization name</h2></header>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label for="org-name">The name people see</label>
        <input id="org-name" class="text-input" value={name} maxLength={MAX_ORG_NAME} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        <span class="field__hint">{`Its address keeps its short name, ${org.slug}, so links and invitations already sent still work. The change is recorded in the organization's audit log.`}</span>
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={!changed || status?.tone === "wait"}>Save the name</button></span>
      </form>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </section>
  );
}

/** The organization's data, for its Admins: everything the platform holds, as one download, and the deletion of all of it. */
export function DataPanel({ org }: { org: { readonly slug: string; readonly name: string } }): JSX.Element {
  const [confirm, setConfirm] = useState("");
  const [status, setStatus] = useState<Status>(null);
  const remove = async (): Promise<void> => {
    const r = await deleteOrganization(org.slug, confirm.trim());
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    window.location.assign(r.body.next);
  };
  return (
    <section class="panel connection" aria-labelledby="data-title">
      <header class="connection__head"><h2 id="data-title">Your organization's data</h2></header>
      <p>The export holds the organization's records, every project's event chains as written (<span class="mono">terafactory audit verify</span> checks them offline) and its evidence, transcripts and certificates. Certificates and provenance are also on each repository's records branch.</p>
      <p><a class="action__button action__button--primary" href={`/o/${org.slug}/api/org/export`} download>Download the export</a></p>
      <form class="connection__form danger" onSubmit={(e) => { e.preventDefault(); void remove(); }}>
        <h3>Delete the organization</h3>
        <label for="delete-confirm">{`To delete ${org.name} and everything of it, type ${org.slug}`}</label>
        <input id="delete-confirm" class="text-input mono" value={confirm} onInput={(e) => setConfirm((e.target as HTMLInputElement).value)} autoComplete="off" />
        <span class="field__hint">Its objects, project checkouts and records go now; its backups within 30 days. People's own accounts stay.</span>
        <span class="connection__actions"><button type="submit" class="action__button action__button--stop" disabled={confirm.trim() !== org.slug}>Delete the organization</button></span>
      </form>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </section>
  );
}

const ORG_AGENTS = ["claude-code", "codex", "opencode"] as const;
// What each minimum means for a project, under its name.
const MINIMUM_HINTS: Readonly<Record<SwitchMinimum, string>> = {
  inspection: "No project can turn its inspector off.",
  all_checks_required: "A change is certified only once every check its project defines has passed.",
  merge_by_person: "The factory never merges. A certified change waits for someone to merge it.",
};
const sentence = (s: string): string => `${s[0]!.toUpperCase()}${s.slice(1)}`;

/** The organization's settings (ADR-085, FR-SAAS-11): defaults new projects start from, and minimums every project holds at once. `initial` lets tests render it. */
/** One agent's key for the whole organization: what is saved, and a form to add or replace it. */
function OrgAgentKey({ org, view, onChanged }: { org: string; view: AgentCredentialView; onChanged: (note: string) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<Status>(null);
  const name = agentName(view.agent);
  const chosen = view.kinds.find((k) => k.id === kind) ?? view.kinds[0];
  const typed = chosen ? typedValues(chosen, values) : {};
  const save = async (): Promise<void> => {
    if (!chosen) return;
    setStatus({ tone: "wait", text: `Testing the key with ${chosen.label.replace(/ API key$/, "")}…` });
    const r = await saveOrgAgentKey(org, { agent: view.agent, kind: chosen.id, values: typed });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    onChanged(`${name}: ${r.body.detail}; saved for every project. A project chooses ${name} on its Agents page with one press.`);
  };
  const forget = async (): Promise<void> => {
    const r = await forgetOrgAgentKey(org, view.agent);
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    onChanged(`${name}: the key is removed. Projects that use ${name} build nothing until another key is saved.`);
  };
  return (
    <li class="org-keys__row">
      <span class="org-keys__who">
        <AgentBadge agent={view.agent} size={24} />
        <span class="agent-setup__who">
          <strong>{name}</strong>
          <span class="muted">{view.saved ? `${view.saved.label}, saved by ${view.saved.saved_by} on ${new Date(view.saved.saved_at).toLocaleDateString()}` : "No key saved"}</span>
        </span>
        <span class="org-keys__actions">
          <button type="button" class="action__button" onClick={() => { setOpen(!open); setStatus(null); }}>{open ? "Cancel" : view.saved ? "Replace the key" : "Add a key"}</button>
          {view.saved && !open && <button type="button" class="link-button link-button--danger" onClick={() => void forget()}>Remove</button>}
        </span>
      </span>
      {open && chosen && (
        <form class="org-keys__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <KeyFields idPrefix={`org-key-${view.agent}`} kinds={view.kinds} kind={chosen} onKind={(k) => { setKind(k); setValues({}); }} values={values} onValues={setValues} />
          <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={keyMissing(chosen, typed) || status?.tone === "wait"}>Test and save</button></span>
        </form>
      )}
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </li>
  );
}

/** The organization's agent keys: saved once, used by every project; Admins only. */
export function OrgAgentKeys({ org, initial = null }: { org: string; initial?: readonly AgentCredentialView[] | null }): JSX.Element {
  const [agents, setAgents] = useState<readonly AgentCredentialView[] | null>(initial);
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = (): void => void fetchOrgAgentKeys(org).then((r) => (r.ok ? setAgents(r.body.agents) : setProblem(r.detail)));
  useEffect(() => {
    if (!initial) load();
  }, []);
  return (
    <section class="panel connection org-keys" aria-labelledby="org-keys-title">
      <h2 id="org-keys-title">Agent keys</h2>
      <p class="muted">The model keys your agents run on, for every project in the organization. Each is tested with its provider before it is saved, kept encrypted and never shown again; spend is on your provider's bill.</p>
      {note && <p class="connection__status connection__status--ok" role="status" aria-live="polite">{note}</p>}
      {problem && <p class="connection__status connection__status--bad" role="alert">{`The keys could not load: ${problem}.`}</p>}
      {agents && <ul class="org-keys__list">{agents.filter((a) => a.kinds.length > 0).map((a) => <OrgAgentKey key={`${a.agent}-${a.saved?.saved_at ?? "none"}`} org={org} view={a} onChanged={(n) => { setNote(n); load(); }} />)}</ul>}
    </section>
  );
}

export function OrgSettingsPanel({ org, initial = null, packOptions = [] }: { org: string; initial?: OrganizationSettings | null; packOptions?: readonly PackOption[] }): JSX.Element {
  const [saved, setSaved] = useState<OrganizationSettings | null>(initial);
  const [packs, setPacks] = useState<readonly PackOption[]>(packOptions);
  const [d, setD] = useState<OrganizationDefaults>(initial?.defaults ?? {});
  const [m, setM] = useState<OrganizationMinimums>(initial?.minimums ?? {});
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    if (!initial) void fetchOrgSettings(org).then((r) => { if (r.ok) { setSaved(r.body); setD(r.body.defaults); setM(r.body.minimums); setPacks(r.body.pack_options ?? []); } });
  }, []);
  const agent = d.harness ?? "";
  const model = agent ? d.models?.[agent]?.model ?? "" : "";
  const whole = (v: string): number | undefined => (v.trim() === "" ? undefined : Number(v));
  const set = (k: keyof OrganizationDefaults, v: unknown): void => setD((x) => { const next = { ...x } as Record<string, unknown>; if (v === undefined || v === "") delete next[k]; else next[k] = v; return next as OrganizationDefaults; });
  const save = async (): Promise<void> => {
    setStatus({ tone: "wait", text: "Saving…" });
    const r = await saveOrgSettings(org, { defaults: d, minimums: m });
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setSaved(r.body.settings);
    setStatus({ tone: "ok", text: `Saved as version ${r.body.settings.version}. The minimums hold on every project now; the defaults apply to projects set up from now on.` });
  };
  if (!saved) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the organization's settings"></div>;
  return (
    <section class="panel sheet" aria-labelledby="org-settings-title">
      <header class="sheet__head">
        <h2 id="org-settings-title">Settings for every project</h2>
        {saved.version > 0 && <span class="chip">{`v${saved.version}`}</span>}
      </header>
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div class="sheet__row" role="group" aria-labelledby="org-minimums-title">
          <div class="sheet__lead">
            <h3 id="org-minimums-title">Minimums every project holds</h3>
            <p>They apply to every project at once. A project's own Settings refuses a value below them.</p>
          </div>
          <div class="sheet__body choices">
            {(Object.keys(MINIMUM_WORDS) as SwitchMinimum[]).map((k) => (
              <label key={k} class="choice">
                <input type="checkbox" checked={m[k] === true} onChange={(e) => setM({ ...m, [k]: (e.target as HTMLInputElement).checked })} />
                <span class="choice__text"><span class="choice__name">{sentence(MINIMUM_WORDS[k])}</span><span class="choice__hint">{MINIMUM_HINTS[k]}</span></span>
              </label>
            ))}
          </div>
        </div>
        {packs.length > 0 && (
          <div class="sheet__row" role="group" aria-labelledby="org-packs-title">
            <div class="sheet__lead">
              <h3 id="org-packs-title">Compliance packs every project uses</h3>
              <p>Each project fills in the pack's settings in its own Settings, and cannot turn it off. A pack gathers evidence for an assessment; it never claims compliance.</p>
            </div>
            <div class="sheet__body choices">
              {packs.map((p) => (
                <label key={p.id} class="choice">
                  <input type="checkbox" checked={(m.packs ?? []).includes(p.id)} onChange={(e) => setM({ ...m, packs: (e.target as HTMLInputElement).checked ? [...(m.packs ?? []), p.id] : (m.packs ?? []).filter((x) => x !== p.id) })} />
                  <span class="choice__text"><span class="choice__name">{p.name}</span><span class="choice__hint mono">{p.id}</span></span>
                </label>
              ))}
            </div>
          </div>
        )}
        <div class="sheet__row" role="group" aria-labelledby="org-defaults-title">
          <div class="sheet__lead">
            <h3 id="org-defaults-title">Defaults a new project starts from</h3>
            <p>A project set up from now on starts with these, and its own Settings can change them. Left empty, the project chooses.</p>
          </div>
          <div class="sheet__body">
            <div class="fields fields--2">
              <span class="field">
                <label for="org-agent">Agent</label>
                <select id="org-agent" class="text-input" value={agent} onChange={(e) => set("harness", (e.target as HTMLSelectElement).value || undefined)}>
                  <option value="">Chosen in each project</option>
                  {ORG_AGENTS.map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
              </span>
              <span class="field">
                <label for="org-model">{agent ? `${agent}'s model` : "Model"}</label>
                <input id="org-model" class="text-input mono" value={model} disabled={!agent} placeholder={agent ? "e.g. sonnet" : "Choose an agent first"} onInput={(e) => { const v = (e.target as HTMLInputElement).value; set("models", v.trim() ? { ...(d.models ?? {}), [agent]: { model: v } } : undefined); }} />
              </span>
            </div>
            <div class="fields fields--3">
              <span class="field">
                <label for="org-attempts">Attempts per ticket</label>
                <input id="org-attempts" class="text-input" type="number" min={1} max={10} value={d.max_attempts ?? ""} onInput={(e) => set("max_attempts", whole((e.target as HTMLInputElement).value))} />
              </span>
              <span class="field">
                <label for="org-concurrent">Tickets at once</label>
                <input id="org-concurrent" class="text-input" type="number" min={1} value={d.max_concurrent ?? ""} onInput={(e) => set("max_concurrent", whole((e.target as HTMLInputElement).value))} />
              </span>
              <span class="field">
                <label for="org-budget">Spend per ticket (USD)</label>
                <input id="org-budget" class="text-input" type="number" min={1} value={d.usd_per_ticket ?? ""} onInput={(e) => set("usd_per_ticket", whole((e.target as HTMLInputElement).value))} />
              </span>
            </div>
            <label class="choice">
              <input type="checkbox" checked={d.auto_merge === true} disabled={m.merge_by_person === true} onChange={(e) => set("auto_merge", (e.target as HTMLInputElement).checked ? true : undefined)} />
              <span class="choice__text"><span class="choice__name">The factory merges certified changes</span><span class="choice__hint">{m.merge_by_person === true ? "Off while the minimums say a person merges every change." : "Each certified change is merged to the default branch without waiting for a person."}</span></span>
            </label>
          </div>
        </div>
        <footer class="sheet__foot">
          <span class="muted">{saved.version > 0 ? `Version ${saved.version}, saved by ${saved.changed_by} on ${new Date(saved.changed_at).toLocaleString()}.` : "Not set yet: every project keeps its own settings."}</span>
          <button type="submit" class="action__button action__button--primary">Save settings</button>
        </footer>
      </form>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </section>
  );
}

/** Says so when the organization is at its plan's limit; nothing otherwise. */
export function PlanLimitNotice({ org, initial = null }: { org: string; initial?: OrgUsage | null }): JSX.Element | null {
  const [usage, setUsage] = useState<OrgUsage | null>(initial);
  useEffect(() => {
    if (initial) return;
    const read = (): void => void fetchOrgUsage(org).then((r) => { if (r.ok) setUsage(r.body); });
    read();
    const t = setInterval(read, USAGE_REFRESH_MS);
    return () => clearInterval(t);
  }, [org]);
  // Only a limit that holds tickets back is worth a notice.
  if (!usage?.at_limit || (usage.at_limit === "concurrency" && usage.used.queued === 0)) return null;
  return <p class="notice notice--wait" role="status">{planLimitText(usage)}</p>;
}

const signOffWords = (role: string): string => role.replace(/_/g, " ");

/** The changes waiting for this person's signature across the organization's projects. `initial` lets tests render it. */
export function ApprovalsPanel({ org, initial = null }: { org: string; initial?: readonly ApprovalItem[] | null }): JSX.Element {
  const [items, setItems] = useState<readonly ApprovalItem[] | null>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!initial) void fetchOrgApprovals(org).then((r) => (r.ok ? setItems(r.body.approvals) : setProblem(r.detail)));
  }, [org]);
  if (problem) return <p class="notice">{`Approvals could not load: ${problem}.`}</p>;
  if (!items) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading approvals"></div>;
  return (
    <section class="panel connection" aria-labelledby="approvals-title">
      <header class="connection__head"><h2 id="approvals-title">Waiting for your approval</h2>{items.length > 0 && <span class="chip">{items.length}</span>}</header>
      <p class="muted">Changes whose every check passed and that wait only for a person in a role you hold to review and sign. Once signed each is certified, and merged when its project merges certified work.</p>
      {items.length === 0 ? <p class="platform__empty">Nothing waits for your signature.</p> : (
        <ul class="roster">
          {items.map((i) => (
            <li key={`${i.project}/${i.unit_id}`} class="roster__row approval-row">
              <span class="roster__name"><span class="mono">{i.unit_id}</span><span class="muted">{` in ${i.project}`}</span></span>
              <span class="approval-row__what">
                {i.title && <span>{i.title}</span>}
                <span class="muted">{`${i.controls.map((c) => `${c.title} (as ${signOffWords(c.role)})`).join("; ")}. Waiting since ${new Date(i.since).toLocaleString()}.`}</span>
              </span>
              <a class="action__button action__button--primary roster__end" href={i.link}>Review and sign</a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The platform's root: the organizations a person belongs to, and those their email's domain may join. */
export function OrgPicker({ initial = null }: { initial?: PlatformMe | null }): JSX.Element {
  const [me, setMe] = useState<PlatformMe | null>(initial);
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    if (initial) return;
    void fetchPlatformMe().then((r) => (r.ok ? setMe(r.body) : setStatus({ tone: "bad", text: r.detail })));
  }, []);
  if (!me) return status ? <p class="notice">{status.text}</p> : <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading your organizations"></div>;
  const join = async (id: string): Promise<void> => {
    const r = await joinOrganization(id);
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    window.location.assign(r.body.next);
  };
  return (
    <div class="platform">
      <PlatformBar current={null} initial={me} />
    <main class="platform__page" aria-labelledby="orgs-title">
      <h1 id="orgs-title">Your organizations</h1>
      {me.staff && <p><a class="action__button" href="/admin">terafactory admin</a></p>}
      {me.organizations.length === 0 && me.joinable.length === 0 && <p class="notice">You do not belong to an organization yet. Ask an Admin of yours to invite you, with the address you signed in with ({me.account.email}). To set up a new company, sign out and use Request access on the home page; terafactory sets it up and invites its first Admin.</p>}
      <ul class="org-cards">
        {me.organizations.map((o) => <li key={o.slug}><a class="org-card" href={`/o/${o.slug}/`}><span class="org-card__name">{o.name}</span>{o.status !== "active" && <span class="muted">{` · ${o.status}`}</span>}</a></li>)}
      </ul>
      {me.joinable.length > 0 && (
        <section class="panel connection" aria-labelledby="join-title">
          <header class="connection__head"><h2 id="join-title">Join your company's organization</h2></header>
          <ul class="roster">{me.joinable.map((o) => <li key={o.id} class="roster__row roster__row--line"><span class="roster__name">{o.name}</span> <button type="button" class="action__button roster__end" onClick={() => void join(o.id)}>Join</button></li>)}</ul>
        </section>
      )}
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status">{status.text}</p>}
    </main>
    </div>
  );
}

function RoleChecks({ roles, chosen, view, onChange, name }: { roles: readonly string[]; chosen: readonly string[]; view: OrgView; onChange: (next: string[]) => void; name: string }): JSX.Element {
  return (
    <div class="role-pills" role="group" aria-label={name}>
      {roles.map((r) => <label key={r} class="role-pill"><input type="checkbox" checked={chosen.includes(r)} onChange={(e) => onChange((e.target as HTMLInputElement).checked ? [...chosen, r] : chosen.filter((x) => x !== r))} />{label(r, view)}</label>)}
    </div>
  );
}

/** A pack's sign-off role in words: risk_owner is "Risk owner". */
const signOffWord = (role: string): string => sentence(role.replace(/_/g, " "));

/** Who may sign a pack's control for a revision: the roles the packs ask for, as pills; read-only to anyone who may not manage people. */
function SignOffChecks({ chosen, offered, may, name, onChange }: { chosen: readonly string[]; offered: readonly string[]; may: boolean; name: string; onChange: (next: string[]) => void }): JSX.Element | null {
  if (!may) return chosen.length > 0 ? <span class="muted sign-offs">{`Signs for: ${chosen.map(signOffWord).join(", ")}`}</span> : null;
  return (
    <div class="sign-offs" role="group" aria-label={name}>
      <span class="sign-offs__label">Signs for</span>
      <div class="role-pills">
        {[...new Set([...offered, ...chosen])].map((r) => <label key={r} class="role-pill role-pill--quiet"><input type="checkbox" checked={chosen.includes(r)} onChange={(e) => onChange((e.target as HTMLInputElement).checked ? [...chosen, r] : chosen.filter((x) => x !== r))} />{signOffWord(r)}</label>)}
      </div>
    </div>
  );
}

/** Access & roles for one organization; `initial` lets tests render it without a server. */
type AccessPart = "people" | "joining" | "project";
const ALL_PARTS: readonly AccessPart[] = ["people", "joining", "project"];

export function OrgAccess({ me, initial = null, onChange, githubProjects = false, parts = ALL_PARTS }: { me: Me; initial?: OrgView | null; onChange?: (view: OrgView) => void; /** Projects are added from GitHub, not by a typed URL. */ githubProjects?: boolean; /** Which of its parts this section of the shell shows. */ parts?: readonly AccessPart[] }): JSX.Element {
  const [view, setView] = useState<OrgView | null>(initial);
  const [status, setStatus] = useState<Status>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRoles, setInviteRoles] = useState<string[]>(["engineer"]);
  const [team, setTeam] = useState("");
  const [project, setProject] = useState({ slug: "", repo_url: "" });
  const [binding, setBinding] = useState({ role: "engineer", project_id: "", subject: "" });
  const [domains, setDomains] = useState<string | null>(null);
  const may = me.actions?.manage_people === true;
  const reload = async (note?: string): Promise<void> => {
    const r = await fetchOrg();
    if (r.ok) {
      setView(r.body);
      // The page's own lists (its projects) show what was just changed here.
      onChange?.(r.body);
    }
    if (note) setStatus({ tone: "ok", text: note });
  };
  useEffect(() => {
    if (!initial) void reload();
  }, []);
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading access and roles"></div>;
  const act = async (work: Promise<{ ok: boolean; detail?: string }>, note: string): Promise<void> => {
    setStatus({ tone: "wait", text: "Saving." });
    const r = await work;
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail ?? "refused" });
    await reload(note);
  };
  // A kept invitation whose email could not be sent stays listed, with why and its Resend.
  const sendInvite = async (): Promise<void> => {
    setStatus({ tone: "wait", text: "Saving." });
    const to = inviteEmail.trim();
    const r = await orgInvite(to, inviteRoles);
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setInviteEmail("");
    await reload(r.body.outcome === "invited_unsent" ? `Invitation kept for ${to}, but ${r.body.detail ?? "its email was not sent"}.` : `Invitation sent to ${to}. If it does not arrive, they can look in spam, or you can send it again.`);
  };
  const email = (accountId: string | null): string => view.members.find((m) => m.account_id === accountId)?.email ?? "someone";
  const teamName = (id: string | null): string => view.teams.find((t) => t.id === id)?.name ?? "a team";
  const projectName = (id: string | null): string => (id === null ? "the whole organization" : view.projects.find((p) => p.id === id)?.slug ?? "a project");
  return (
    <div class="platform__stack">
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
      {parts.includes("people") && <>
      <section class="panel connection" aria-labelledby="members-title">
        <header class="connection__head"><h3 id="members-title">Members</h3><span class="chip">{`${view.members.length}`}</span></header>
        <ul class="roster">
          {view.members.map((m) => (
            <li key={m.account_id} class="roster__row">
              <span class="roster__name">{m.email}</span>
              <div class="roster__holds">
                {may ? <RoleChecks roles={view.roles} chosen={m.roles} view={view} name={`${m.email}'s roles`} onChange={(roles) => void act(orgSetMemberRoles(m.account_id, roles), `${m.email}'s roles saved.`)} /> : <span class="muted">{m.roles.map((r) => label(r, view)).join(", ") || "no organization roles"}</span>}
                <SignOffChecks chosen={m.signs_for} offered={view.sign_off_roles} may={may} name={`What ${m.email} signs for`} onChange={(next) => void act(orgSetMemberSignOffs(m.account_id, next), `${m.email}'s sign-offs saved.`)} />
              </div>
              {may && <button type="button" class="link-button roster__end" aria-label={`Remove ${m.email}`} onClick={() => void act(orgRemoveMember(m.account_id), `${m.email} removed.`)}>Remove</button>}
            </li>
          ))}
          {view.invitations.map((i) => (
            <li key={i.id} class="roster__row roster__row--pending">
              <span class="roster__name">{i.email}</span>
              <span class="muted">{`Invited as ${i.roles.map((r) => label(r, view)).join(", ")}, until ${new Date(i.expires_at).toLocaleDateString()}`}</span>
              {may && <button type="button" class="link-button roster__end" aria-label={`Send ${i.email}'s invitation again`} onClick={() => void act(orgResendInvitation(i.id), `Invitation sent again to ${i.email}, its link good for another week.`)}>Resend</button>}
            </li>
          ))}
        </ul>
        {may && (
          <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void sendInvite(); }}>
            <label for="invite-email">Invite by email</label>
            <input id="invite-email" class="text-input" type="email" value={inviteEmail} onInput={(e) => setInviteEmail((e.target as HTMLInputElement).value)} />
            <RoleChecks roles={view.roles} chosen={inviteRoles} view={view} name="Roles to invite with" onChange={setInviteRoles} />
            <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={inviteEmail.trim() === "" || inviteRoles.length === 0}>Invite</button></span>
          </form>
        )}
      </section>

      <section class="panel connection" aria-labelledby="teams-title">
        <header class="connection__head"><h3 id="teams-title">Teams</h3></header>
        {view.teams.length === 0 && <p class="muted">No teams yet. A team groups people so a role can be given to all of them at once.</p>}
        {view.teams.length > 0 && (
          <ul class="roster">
            {view.teams.map((t) => (
              <li key={t.id} class="roster__row">
                <span class="roster__name">{t.name}{t.source ? <span class="muted">{` from ${t.source}`}</span> : null}</span>
                <div class="roster__holds">
                  <div class="role-pills" role="group" aria-label={`${t.name}'s members`}>
                    {view.members.map((m) => <label key={m.account_id} class="role-pill"><input type="checkbox" disabled={!may} checked={t.members.includes(m.account_id)} onChange={(e) => void act(orgSetTeamMembers(t.id, (e.target as HTMLInputElement).checked ? [...t.members, m.account_id] : t.members.filter((x) => x !== m.account_id)), `${t.name} saved.`)} />{m.email}</label>)}
                  </div>
                  <SignOffChecks chosen={t.signs_for} offered={view.sign_off_roles} may={may} name={`What ${t.name} signs for`} onChange={(next) => void act(orgSetTeamSignOffs(t.id, next), `${t.name}'s sign-offs saved.`)} />
                </div>
                {may && <button type="button" class="link-button roster__end" aria-label={`Delete ${t.name}`} onClick={() => void act(orgDeleteTeam(t.id), `${t.name} deleted.`)}>Delete</button>}
              </li>
            ))}
          </ul>
        )}
        {may && (
          <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void act(orgCreateTeam(team.trim()), `${team.trim()} created.`).then(() => setTeam("")); }}>
            <label for="team-name">New team</label>
            <input id="team-name" class="text-input" value={team} onInput={(e) => setTeam((e.target as HTMLInputElement).value)} />
            <span class="connection__actions"><button type="submit" class="action__button" disabled={team.trim() === ""}>Create team</button></span>
          </form>
        )}
      </section>

      <section class="panel connection" aria-labelledby="bindings-title">
        <header class="connection__head"><h3 id="bindings-title">Roles on projects</h3></header>
        {view.bindings.length === 0 ? <p class="muted">No roles on projects yet. Organization roles apply on every project; give one here to apply on one project only.</p> : (
          <ul class="roster">
            {view.bindings.map((b) => <li key={b.id} class="roster__row roster__row--line"><span>{`${label(b.role, view)} for ${b.team_id ? teamName(b.team_id) : email(b.account_id)} on ${projectName(b.project_id)}`}</span>{may && <button type="button" class="link-button roster__end" onClick={() => void act(orgUnbindRole(b.id), "Role taken away.")}>Remove</button>}</li>)}
          </ul>
        )}
        {may && (
          <form class="sentence-form" onSubmit={(e) => { e.preventDefault(); const [kind, id] = binding.subject.split(":"); void act(orgBindRole({ role: binding.role, project_id: binding.project_id || null, ...(kind === "team" ? { team_id: id! } : { account_id: id! }) }), "Role given."); }}>
            <label for="binding-subject">Give</label>
            <select id="binding-subject" class="text-input" value={binding.subject} onChange={(e) => setBinding({ ...binding, subject: (e.target as HTMLSelectElement).value })}>
              <option value="">Choose a team or a person</option>
              {view.teams.map((t) => <option key={t.id} value={`team:${t.id}`}>{`Team ${t.name}`}</option>)}
              {view.members.map((m) => <option key={m.account_id} value={`account:${m.account_id}`}>{m.email}</option>)}
            </select>
            <label for="binding-role">the role</label>
            <select id="binding-role" class="text-input" value={binding.role} onChange={(e) => setBinding({ ...binding, role: (e.target as HTMLSelectElement).value })}>{view.roles.map((r) => <option key={r} value={r}>{label(r, view)}</option>)}</select>
            <label for="binding-project">on</label>
            <select id="binding-project" class="text-input" value={binding.project_id} onChange={(e) => setBinding({ ...binding, project_id: (e.target as HTMLSelectElement).value })}>
              <option value="">the whole organization</option>
              {view.projects.map((p) => <option key={p.id} value={p.id}>{p.slug}</option>)}
            </select>
            <button type="submit" class="action__button" disabled={binding.subject === ""}>Give role</button>
          </form>
        )}
      </section>
      </>}

      {may && parts.includes("joining") && (
        <section class="panel connection" aria-labelledby="joining-title">
          <header class="connection__head"><h3 id="joining-title">Joining by email domain</h3></header>
          <form class="connection__form" onSubmit={(e) => { e.preventDefault(); const list = (domains ?? view.organization.join_domains.join(", ")).split(",").map((d) => d.trim()).filter(Boolean); void act(orgSetJoining(list, view.organization.join_role), list.length > 0 ? "Joining saved." : "Joining turned off."); }}>
            <label for="join-domains">People with a verified email in these domains may join as {label(view.organization.join_role, view)}</label>
            <input id="join-domains" class="text-input mono" aria-describedby="join-domains-hint" value={domains ?? view.organization.join_domains.join(", ")} onInput={(e) => setDomains((e.target as HTMLInputElement).value)} />
            <span id="join-domains-hint" class="field__hint">Separate domains with commas. Leave it empty to turn joining off.</span>
            <span class="connection__actions"><button type="submit" class="action__button">Save</button></span>
          </form>
        </section>
      )}

      {me.actions?.connect && !githubProjects && parts.includes("project") && (
        <section class="panel connection" aria-labelledby="new-project-title">
          <header class="connection__head"><h3 id="new-project-title">Add a project</h3></header>
          <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void act(orgCreateProject({ slug: project.slug.trim(), repo_url: project.repo_url.trim() }), `${project.slug.trim()} added.`).then(() => setProject({ slug: "", repo_url: "" })); }}>
            <label for="project-slug">Short name</label>
            <input id="project-slug" class="text-input mono" value={project.slug} placeholder="web" onInput={(e) => setProject({ ...project, slug: (e.target as HTMLInputElement).value })} />
            <label for="project-repo">Repository clone URL</label>
            <input id="project-repo" class="text-input mono" value={project.repo_url} placeholder="https://github.com/acme/web.git" onInput={(e) => setProject({ ...project, repo_url: (e.target as HTMLInputElement).value })} />
            <span class="connection__actions"><button type="submit" class="action__button" disabled={project.slug.trim() === "" || project.repo_url.trim() === ""}>Add project</button></span>
          </form>
        </section>
      )}
    </div>
  );
}

const SSO_FIELDS: Readonly<Record<string, readonly { readonly key: string; readonly label: string; readonly secret?: boolean }[]>> = {
  okta: [{ key: "domain", label: "Okta domain" }, { key: "auth_server", label: "Authorization server (optional)" }, { key: "client_id", label: "Client ID" }, { key: "client_secret", label: "Client secret", secret: true }],
  entra: [{ key: "tenant", label: "Directory (tenant) ID" }, { key: "client_id", label: "Application (client) ID" }, { key: "client_secret", label: "Client secret", secret: true }],
  google: [{ key: "client_id", label: "Client ID" }, { key: "client_secret", label: "Client secret", secret: true }],
  github: [{ key: "github_org", label: "GitHub organization" }],
};

/** The organization's own sign-on: proved domains, the provider, and whether it is required; an Admin's. `initial` lets tests render it. */
export function SsoPanel({ initial = null }: { initial?: SsoView | null }): JSX.Element | null {
  const [view, setView] = useState<SsoView | null>(initial);
  const [status, setStatus] = useState<Status>(null);
  const [domain, setDomain] = useState("");
  const [choice, setChoice] = useState("okta");
  const [values, setValues] = useState<Record<string, string>>({});
  const reload = async (note?: string): Promise<void> => {
    const r = await fetchSso();
    if (r.ok) setView(r.body);
    if (note) setStatus({ tone: "ok", text: note });
  };
  useEffect(() => {
    if (!initial) void reload();
  }, []);
  if (!view) return null;
  const act = async (work: Promise<{ ok: boolean; detail?: string }>, note: string): Promise<void> => {
    setStatus({ tone: "wait", text: "Saving." });
    const r = await work;
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail ?? "refused" });
    await reload(note);
  };
  const verified = view.domains.some((d) => d.verified);
  return (
    <section class="panel connection" aria-labelledby="sso-title">
      <header class="connection__head"><h3 id="sso-title">Single sign-on</h3><span class="chip">{view.config ? `${view.config.preset ?? view.config.kind}${view.config.required ? " · required" : ""}` : "Not set up"}</span></header>
      <p class="muted">Your people sign in with your company's own accounts, and their groups or GitHub teams decide their teams here. First prove your email domain is yours.</p>
      {view.domains.length > 0 && (
        <ul class="roster">
          {view.domains.map((d) => (
            <li key={d.domain} class="roster__row roster__row--line">
              <span class="mono roster__name">{d.domain}</span>
              {d.verified ? <span class="chip chip--ok">verified</span> : <>
                <span class="dns-record"><span class="muted">{"Add a TXT record "}</span><code>{d.record}</code><span class="muted">{" with the value "}</span><code>{d.value}</code></span>
                <button type="button" class="action__button roster__end" onClick={() => void act(ssoVerifyDomain(d.domain), `${d.domain} verified.`)}>Verify</button></>}
            </li>
          ))}
        </ul>
      )}
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void ssoAddDomain(domain.trim()).then((r) => (r.ok ? reload(`Add the TXT record for ${domain.trim()}, then verify.`) : setStatus({ tone: "bad", text: r.detail }))); setDomain(""); }}>
        <label for="sso-domain">Email domain</label>
        <input id="sso-domain" class="text-input mono" value={domain} placeholder="acme.com" onInput={(e) => setDomain((e.target as HTMLInputElement).value)} />
        <span class="connection__actions"><button type="submit" class="action__button" disabled={domain.trim() === ""}>Add domain</button></span>
      </form>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void act(ssoConfigure(choice === "github" ? { kind: "github", ...values } : { kind: "oidc", preset: choice, ...values }), "Single sign-on saved."); setValues({}); }}>
        <label for="sso-provider">Provider</label>
        <select id="sso-provider" class="text-input" value={choice} onChange={(e) => { setChoice((e.target as HTMLSelectElement).value); setValues({}); }}>
          <option value="okta">Okta</option><option value="entra">Microsoft Entra ID</option><option value="google">Google Workspace</option><option value="github">GitHub organization</option>
        </select>
        {(SSO_FIELDS[choice] ?? []).map((f) => (
          <span key={f.key} class="connection__field">
            <label for={`sso-${f.key}`}>{f.label}</label>
            <input id={`sso-${f.key}`} class="text-input mono" {...(f.secret ? { type: "password", autocomplete: "off" } : {})} value={values[f.key] ?? ""} onInput={(e) => setValues({ ...values, [f.key]: (e.target as HTMLInputElement).value })} />
            {f.secret && <span class="field__hint">Kept sealed, never shown again.</span>}
          </span>
        ))}
        <p class="field__hint">{`Redirect URL to register with the provider: ${typeof window === "undefined" ? "" : window.location.origin}/auth/sso/callback. Name your teams' source as idp:<group> or github:<org>/<team> to sync them.`}</p>
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary">Save single sign-on</button></span>
      </form>
      {view.config && <label class="choice"><input type="checkbox" disabled={!verified} checked={view.config.required} onChange={(e) => void act(ssoRequire((e.target as HTMLInputElement).checked), "Saved.")} /><span class="choice__text"><span class="choice__name">Require it for everyone at our verified domains</span>{!verified && <span class="choice__hint">Verify a domain first.</span>}</span></label>}
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </section>
  );
}

/** The organization's sections, each at its own address under /o/<org>/. */
export type OrgSection = "projects" | "approvals" | "people" | "sign-on" | "settings" | "usage";
const SECTION_PATH: Readonly<Record<OrgSection, string>> = { projects: "", approvals: "approvals", people: "people", "sign-on": "sign-on", settings: "settings", usage: "usage" };

/** The section an address under /o/<org>/ is for; Projects for any other. */
export function sectionOf(pathname: string): OrgSection {
  const rest = /^\/o\/[^/]+\/([a-z-]*)/.exec(pathname)?.[1] ?? "";
  return (Object.entries(SECTION_PATH).find(([, p]) => p === rest)?.[0] as OrgSection | undefined) ?? "projects";
}

/** An organization's projects, as cards that open each one's floor; an Admin can delete one to set its repository up again. */
function ProjectList({ org, view, canAdd, admin = false, onDeleted }: { org: string; view: OrgView | null; canAdd: boolean; admin?: boolean; onDeleted?: () => void }): JSX.Element {
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirm, setConfirm] = useState("");
  const [status, setStatus] = useState<Status>(null);
  if (!view) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the projects"></div>;
  const remove = async (id: string, slug: string): Promise<void> => {
    const r = await deleteProject(org, id, confirm.trim());
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    forgetProjectBacklog(org, slug);
    setDeleting(null);
    setConfirm("");
    setStatus({ tone: "ok", text: `${slug} is deleted. Add its repository again to set it up from the start.` });
    onDeleted?.();
  };
  const said = status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>;
  if (view.projects.length === 0) return <>{said}<p class="platform__empty">{canAdd ? "No projects yet: start one above, from an idea, a GitHub repository or legacy code." : "No projects yet. An Admin adds them."}</p></>;
  return (
    <>
      <ul class="org-cards">
        {view.projects.map((p) => (
          <li key={p.id} class="org-cards__item">
            <a class="org-card" href={`/o/${org}/p/${p.slug}/`}>
              <span class="org-card__name">{p.name}</span>
              <span class="org-card__meta mono">{codeHome(p.repo_url)}</span>
              <span class="org-card__go">Open floor →</span>
            </a>
            {canAdd && p.repo_url.startsWith("platform:") && <a class="link-button" href={at(`/api/org/projects/${encodeURIComponent(p.slug)}/bundle`)} download>Download repository</a>}
            {canAdd && p.repo_url.startsWith("platform:") && <MoveToGithub slug={p.slug} onMoved={(text) => setStatus({ tone: "ok", text })} />}
            {admin && deleting !== p.id && <button type="button" class="link-button org-card__delete" onClick={() => { setDeleting(p.id); setConfirm(""); setStatus(null); }}>Delete…</button>}
            {admin && deleting === p.id && (
              <form class="connection__form danger org-card__danger" onSubmit={(e) => { e.preventDefault(); void remove(p.id, p.slug); }}>
                <label for={`delete-${p.id}`}>{`To delete ${p.slug}, type its short name`}</label>
                <input id={`delete-${p.id}`} class="text-input mono" value={confirm} onInput={(e) => setConfirm((e.target as HTMLInputElement).value)} autoComplete="off" />
                <span class="field__hint">Its runs, records, settings and checkout here go now. The repository and its records branch on GitHub are not touched. Stop its line first if work is running.</span>
                <span class="connection__actions">
                  <button type="submit" class="action__button action__button--stop" disabled={confirm.trim() !== p.slug}>Delete the project</button>
                  <button type="button" class="link-button" onClick={() => setDeleting(null)}>Keep it</button>
                </span>
              </form>
            )}
          </li>
        ))}
      </ul>
      {said}
    </>
  );
}

/** Roles that see and send work; an Admin who holds none of them can run the company's access but cannot set a project up. */
const DELIVERY_ROLES: readonly string[] = ["engineering_lead", "delivery_lead", "product_owner", "engineer", "qa", "reviewer", "executive", "auditor", "stakeholder"];

/** Says what an Admin who holds no delivery role cannot do yet, and gives them the one: Engineering Lead, which sets a project up and chooses its agent. */
export function DeliveryRoleNotice({ me, view, onGranted }: { me: Me; view: OrgView | null; onGranted: () => void }): JSX.Element | null {
  const [status, setStatus] = useState<string | null>(null);
  if (!view || !me.roles.includes("admin")) return null;
  const mine = view.members.find((m) => m.email.toLowerCase() === me.id.toLowerCase());
  if (!mine || mine.roles.some((r) => DELIVERY_ROLES.includes(r) || view.custom_roles.some((c) => c.id === r))) return null;
  const grant = async (): Promise<void> => {
    setStatus("Giving you Engineering Lead.");
    const r = await orgSetMemberRoles(mine.account_id, [...mine.roles, "engineering_lead"]);
    if (r.ok) onGranted();
    else setStatus(r.detail);
  };
  return (
    <section class="notice notice--wait" aria-labelledby="delivery-role-title">
      <h2 id="delivery-role-title">You can invite people and connect tools, but not set a project up yet</h2>
      <p>Admin runs the company's access, connections and keys. Setting a project up, choosing its agent and sending work belong to the Engineering Lead role. Give yourself that role, or invite someone who holds it, under People.</p>
      <p><button type="button" class="action__button action__button--primary" onClick={() => void grant()}>Give me Engineering Lead</button></p>
      {status && <p role="status" aria-live="polite">{status}</p>}
    </section>
  );
}

/** One way to start a project (ADR-108, FR-SAAS-12): what it needs from the person, and its steps with their state. */
interface TryPath {
  readonly id: string;
  readonly title: string;
  readonly what: string;
  readonly needs: string;
  readonly steps: readonly { readonly label: string; readonly done: boolean }[];
}

/** The three ways to start a project, each a checklist read from what is recorded. */
export function tryPaths(view: Pick<OrgView, "projects" | "agent_key_saved">, gh: Pick<OrgGithubView, "connections">): readonly TryPath[] {
  const kept = view.projects.some((p) => p.repo_url.startsWith("platform:"));
  const keyed = view.agent_key_saved === true;
  const fromGithub = view.projects.some((p) => !p.repo_url.startsWith("platform:"));
  return [
    {
      id: "greenfield", title: "An idea", what: "Say what to build; terafactory plans it into stories and builds them, the walking skeleton first, each change certified. No GitHub or tracker needed: the code is kept here, or in a new GitHub repository.",
      needs: "an agent's model key (Anthropic or OpenAI)",
      steps: [
        { label: "Name it and say what it should do", done: kept },
        { label: "Set it up, then set up the agent: choose it and paste its model key", done: kept && keyed },
        { label: "Watch your idea get planned, then the first stories built and certified", done: false },
      ],
    },
    {
      id: "brownfield", title: "A GitHub repository", what: "Point terafactory at a repository you have; it proves the build and tests, then works tickets on it as pull requests, each certified.",
      needs: "a GitHub connection (your company's organization, your own account, or a token) and an agent's model key",
      steps: [
        { label: "Connect GitHub", done: gh.connections.length > 0 },
        { label: "Add the repository as a project", done: fromGithub },
        { label: "Set it up, set up the agent with its model key, then send it a ticket", done: fromGithub && keyed },
      ],
    },
    ...registeredStartPaths().map((p) => ({ id: p.id, title: p.title, what: p.what, needs: p.needs, steps: p.steps(view, gh) })),
  ];
}

// A project's name as a person reads it in a list; what it does is said beside it.
export const SHORT_NAME_MAX = 80;

/** A new product from an idea: kept on terafactory or in a new GitHub repository, its idea planned once set up. */
function IdeaForm({ connections }: { connections: readonly GithubConnectionView[] }): JSX.Element {
  const usable = connections.filter((c) => c.kind === "token" || c.account_type === "Organization");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [idea, setIdea] = useState("");
  const [where, setWhere] = useState<string>("kept");
  const [status, setStatus] = useState<Status>(null);
  const address = slug.trim() || slugFor(name);
  const start = async (): Promise<void> => {
    setStatus({ tone: "wait", text: where === "kept" ? `Starting ${name.trim()}.` : `Creating ${address} on GitHub.` });
    const r = where === "kept"
      ? await orgCreatePlatformProject({ slug: address, name: name.trim(), ...(idea.trim() ? { idea: idea.trim() } : {}) })
      : await orgCreateOnGithub({ name: address, slug: address, connection: where, ...(idea.trim() ? { idea: idea.trim() } : {}) });
    if (!r.ok) return setStatus({ tone: "bad", text: withNext(r.detail, r.next) });
    window.location.assign(r.body.next);
  };
  const short = idea.trim() !== "" && idea.trim().length < 40;
  return (
    <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void start(); }}>
      <label for="idea-name">A short name</label>
      <input id="idea-name" class="text-input" maxLength={SHORT_NAME_MAX} value={name} placeholder="Expense tracker" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      <label for="idea-text">What should it do? <span class="muted">(optional; or say it on its board later)</span></label>
      <textarea id="idea-text" class="text-input" rows={4} value={idea} placeholder="A web app where staff submit expenses with a receipt photo, managers approve them, and finance exports approved ones each month." onInput={(e) => setIdea((e.target as HTMLTextAreaElement).value)} />
      {short && <span class="field__hint">Say what it is for, who uses it and what it must do: 40 characters at least.</span>}
      <fieldset class="idea-where">
        <legend>Where its code lives</legend>
        <label><input type="radio" name="idea-where" checked={where === "kept"} onChange={() => setWhere("kept")} /> Kept on terafactory: no GitHub needed; download it or move it to GitHub later</label>
        {usable.map((c) => <label key={c.id}><input type="radio" name="idea-where" checked={where === c.id} onChange={() => setWhere(c.id)} />{` A new private GitHub repository, through ${c.label}`}</label>)}
      </fieldset>
      <label for="idea-slug">Short name in its address <span class="muted">(optional)</span></label>
      <input id="idea-slug" class="text-input mono" value={slug} placeholder={address || "expense-tracker"} onInput={(e) => setSlug((e.target as HTMLInputElement).value)} />
      <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={address === "" || short}>Start the product</button></span>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </form>
  );
}

/** A project from a repository one of the organization's connections reaches, proved before it starts. */
export function RepositoryForm({ org, gh, repos, chosen, onChosen, onConnect, onReread }: { org: string; gh: OrgGithubView; repos: readonly GithubRepositoryView[] | null; chosen: string; onChosen: (repo: string) => void; onConnect: () => void; /** Reads the repositories again, after more are granted on GitHub. */ onReread: () => void }): JSX.Element {
  const [slug, setSlug] = useState("");
  const [status, setStatus] = useState<Status>(null);
  if (gh.connections.length === 0) {
    return <p>Connect GitHub first: your company's organization, your own account, or a token. <button type="button" class="link-button" onClick={onConnect}>Connect GitHub</button></p>;
  }
  const open = (repos ?? []).filter((r) => !r.added);
  const byConnection = [...new Set(open.map((r) => r.connection_label))];
  const add = async (): Promise<void> => {
    const repo = open.find((r) => r.full_name === chosen);
    setStatus({ tone: "wait", text: `Cloning ${chosen} and checking it can push and open pull requests.` });
    const r = await addGithubProject(org, chosen, slug.trim(), repo?.connection);
    if (!r.ok) return setStatus({ tone: "bad", text: withNext(r.detail, r.next) });
    window.location.assign(r.body.next);
  };
  if (repos === null) return <p class="muted">Reading the repositories your connections reach.</p>;
  return (
    <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      {open.length === 0
        ? <p class="muted">Every repository your connections reach is a project already.</p>
        : (
          <>
            <label for="github-repo">Repository</label>
            <select id="github-repo" class="text-input" value={chosen} onChange={(e) => onChosen((e.target as HTMLSelectElement).value)}>
              <option value="">Choose a repository</option>
              {byConnection.map((label) => (
                <optgroup key={label} label={`Through ${label}`}>
                  {open.filter((r) => r.connection_label === label).map((r) => <option key={r.full_name} value={r.full_name}>{`${r.full_name}${r.private ? " (private)" : ""}`}</option>)}
                </optgroup>
              ))}
            </select>
            <label for="github-slug">Short name <span class="muted">(optional)</span></label>
            <input id="github-slug" class="text-input mono" value={slug} placeholder={open.find((r) => r.full_name === chosen)?.name ?? "web"} onInput={(e) => setSlug((e.target as HTMLInputElement).value)} />
            <span class="field__hint">Before the project starts, terafactory checks it can clone, push and open pull requests there.</span>
            <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={chosen === ""}>Add and set up</button></span>
          </>
        )}
      <span class="field__hint">
        {"Not listed? Choose more repositories on GitHub, in a new tab: "}
        {gh.connections.map((c, i) => <Fragment key={c.id}>{i > 0 && ", "}<a href={c.manage_url} rel="noopener noreferrer" target="_blank">{c.label}</a></Fragment>)}
        {"; then "}<button type="button" class="link-button" onClick={onReread}>Read again</button>{". Or "}<button type="button" class="link-button" onClick={onConnect}>connect another way</button>{"."}
      </span>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
    </form>
  );
}

/**
 * Starting a project (ADR-108): from an idea or a GitHub repository,
 * and any way an extension registers, the same on every organization. With no project yet
 * they fill the page with their steps; once projects exist they open from
 * New project, compact.
 */
export function NewProject({ org, view, gh, repos, chosen, onChosen, onConnect, onReread, first }: { org: string; view: Pick<OrgView, "projects" | "agent_key_saved">; gh: OrgGithubView; repos: readonly GithubRepositoryView[] | null; chosen: string; onChosen: (repo: string) => void; onConnect: () => void; onReread: () => void; /** No project yet: the paths with their steps. */ first: boolean }): JSX.Element {
  return (
    <section class={first ? "panel try" : "panel try try--compact"} aria-labelledby="try-title">
      <h2 id="try-title">{first ? "What do you want to start from?" : "Start a new project from"}</h2>
      {first && <p class="muted">Each way is complete on its own.</p>}
      <div class="try__paths">
        {tryPaths(view, gh).map((path) => (
          <article key={path.id} class="try__path" aria-labelledby={`try-${path.id}`}>
            <h3 id={`try-${path.id}`}>{path.title}</h3>
            <p>{path.what}</p>
            {first && <p class="try__needs">{`You bring ${path.needs}.`}</p>}
            {first && (
              <ol class="onboarding__steps">
                {path.steps.map((s) => <li key={s.label} class={s.done ? "onboarding__step onboarding__step--done" : "onboarding__step"}>{s.label}</li>)}
              </ol>
            )}
            {path.id === "greenfield" && <IdeaForm connections={gh.connections} />}
            {path.id === "brownfield" && <RepositoryForm org={org} gh={gh} repos={repos} chosen={chosen} onChosen={onChosen} onConnect={onConnect} onReread={onReread} />}
            {registeredStartPaths().find((p) => p.id === path.id)?.form({ org, gh, repos, onConnect, onReread })}
          </article>
        ))}
      </div>
    </section>
  );
}

/**
 * The organization's projects: starting a new one from
 * an idea, a repository or legacy code; the projects with where each one's
 * code lives; and GitHub, as one line whose connections open for managing.
 */
export function ProjectsArea({ org, view, gh, connect, admin, onChanged }: { org: string; view: OrgView | null; gh: OrgGithubView | null; connect: boolean; admin: boolean; onChanged: () => void }): JSX.Element {
  const [adding, setAdding] = useState(false);
  const [managing, setManaging] = useState(false);
  const [repos, setRepos] = useState<readonly GithubRepositoryView[] | null>(null);
  const [problems, setProblems] = useState<readonly string[]>([]);
  const [chosen, setChosen] = useState("");
  const [ghNow, setGhNow] = useState<OrgGithubView | null>(gh);
  useEffect(() => setGhNow(gh), [gh]);
  const reloadGh = (): void => void fetchOrgGithub(org).then((r) => { if (r.ok) setGhNow(r.body); });
  const count = ghNow?.connections.length ?? 0;
  const readRepos = (): void => {
    setRepos(null);
    void fetchOrgRepositories(org).then((r) => {
      if (!r.ok) return setProblems([r.detail]);
      setRepos(r.body.repositories);
      setProblems(r.body.problems.map((p) => p.detail));
    });
  };
  useEffect(() => {
    if (connect && count > 0) readRepos();
  }, [count]);
  const first = view !== null && view.projects.length === 0;
  const openConnections = (): void => {
    setManaging(true);
    if (typeof document !== "undefined") requestAnimationFrame(() => document.getElementById("github-title")?.scrollIntoView({ behavior: "smooth" }));
  };
  return (
    <section aria-labelledby="projects-title" class="platform__stack">
      <div class="projects__head">
        <h2 id="projects-title">Projects</h2>
        {connect && view && !first && <button type="button" class="action__button action__button--primary" aria-expanded={adding} onClick={() => setAdding(!adding)}>{adding ? "Close" : "+ New project"}</button>}
      </div>
      <GithubReturned />
      {ghNow && <WaitingRequest org={org} gh={ghNow} admin={connect} onChanged={reloadGh} />}
      {connect && view && ghNow && (first || adding) && <NewProject org={org} view={view} gh={ghNow} repos={repos} chosen={chosen} onChosen={setChosen} onConnect={openConnections} onReread={readRepos} first={first} />}
      <ProjectList org={org} view={view} canAdd={connect} admin={admin} onDeleted={onChanged} />
      {ghNow?.available && (
        <p class="gh-status">
          {count > 0 ? `GitHub: ${ghNow.connections.map((c) => c.label).join(", ")}` : "GitHub: not connected"}
          {problems.length > 0 && <span class="connection__status connection__status--bad">{` · ${problems.length} connection${problems.length === 1 ? "" : "s"} need attention`}</span>}
          {" · "}
          <button type="button" class="link-button" aria-expanded={managing} onClick={() => setManaging(!managing)}>{managing ? "Hide connections" : count > 0 ? "Manage connections" : "Connect GitHub"}</button>
        </p>
      )}
      {ghNow?.available && managing && <GithubConnections org={org} gh={ghNow} admin={connect} repository={chosen} problems={problems} onChanged={reloadGh} />}
    </section>
  );
}

/** What an Admin has left on the organization itself, until GitHub is connected, someone can set projects up and one is added. */
/** Who holds Engineering Lead in the organization, by name or email, then by team. */
export function engineeringLeads(view: OrgView): string[] {
  const named = view.members.filter((m) => m.roles.includes("engineering_lead")).map((m) => m.name ?? m.email);
  const bound = view.bindings.filter((b) => b.role === "engineering_lead").map((b) => (b.team_id ? "a team" : view.members.find((m) => m.account_id === b.account_id)?.email)).filter((n): n is string => typeof n === "string");
  return [...new Set([...named, ...bound])];
}

function OrgChecklist({ org, view, gh }: { org: string; view: OrgView; gh: OrgGithubView }): JSX.Element | null {
  const steps = orgSteps({ githubAvailable: gh.available, githubConnected: gh.connections.length > 0, deliveryRoleHeld: engineeringLeads(view).length > 0, projects: view.projects, org, admin: true });
  if (steps.slice(0, -1).every((s) => s.done)) {
    const facts = [
      ...(gh.connections.length > 0 ? [`GitHub ${gh.connections.map((c) => c.account_login).join(", ")}`] : []),
      `${view.projects.length} project${view.projects.length === 1 ? "" : "s"}`,
      `Engineering Lead: ${engineeringLeads(view).join(", ")}`,
    ];
    return <SetupSummary line={`Set up: ${facts.join(" · ")}`} steps={steps} links={[{ label: "People", href: `/o/${org}/people`, external: true }]} />;
  }
  return <ChecklistPanel title="Getting started" steps={steps} note="Each step is done by what is recorded, not by a click. The rest, a project's tracker, key and agent, is on its own board." />;
}

/** An organization's home on the platform: the top bar, its sections as tabs, and the section asked for. `initial` and `section` let tests render it. */
export function OrgHome({ me, initial = null, github = null, section: given }: { me: Me; initial?: OrgView | null; github?: OrgGithubView | null; section?: OrgSection }): JSX.Element {
  const [view, setView] = useState<OrgView | null>(initial);
  const [gh, setGh] = useState<OrgGithubView | null>(github);
  const org = me.platform_org!;
  useEffect(() => {
    if (!initial) void fetchOrg().then((r) => { if (r.ok) setView(r.body); });
    if (!github) void fetchOrgGithub(org.slug).then((r) => { if (r.ok) setGh(r.body); });
  }, []);
  const admin = me.roles.includes("admin");
  const connect = me.actions?.connect === true;
  const tabs: readonly (readonly [OrgSection, string])[] = [["projects", "Projects"], ["approvals", "Approvals"], ["people", "People"], ...(connect ? [["sign-on", "Sign-on"] as const] : []), ...(admin ? [["settings", "Settings"] as const, ["usage", "Usage and data"] as const] : [])];
  const asked = given ?? sectionOf(typeof window === "undefined" ? `/o/${org.slug}/` : window.location.pathname);
  const section = tabs.some(([id]) => id === asked) ? asked : "projects";
  const reload = (): void => void fetchOrg().then((r) => { if (r.ok) setView(r.body); });
  return (
    <div class="platform">
      <PlatformBar current={org} />
      <main class="platform__page" aria-labelledby="org-title">
        <header class="platform__head">
          <h1 id="org-title">{org.name}</h1>
          <nav class="platform__tabs" aria-label={`${org.name}'s sections`}>
            {tabs.map(([id, name]) => <a key={id} href={`/o/${org.slug}/${SECTION_PATH[id]}`} aria-current={id === section ? "page" : undefined}>{name}</a>)}
          </nav>
        </header>
        <PlanLimitNotice org={org.slug} />
        {typeof window !== "undefined" && new URLSearchParams(window.location.search).get("github") === "connected" && <p class="notice" role="status">GitHub is connected. Choose New project, then A GitHub repository, to add one.</p>}
        {typeof window !== "undefined" && new URLSearchParams(window.location.search).get("github") === "requested" && <p class="notice notice--wait" role="status">Your request went to the owners of that GitHub organization: GitHub emails them, not you. It waits below until one approves. Meanwhile you can connect your own account or a token.</p>}
        <DeliveryRoleNotice me={me} view={view} onGranted={() => window.location.reload()} />
        {section === "projects" && connect && view && gh && <OrgChecklist org={org.slug} view={view} gh={gh} />}
        {section === "projects" && (
          <div class="platform__stack">
            <ProjectsArea org={org.slug} view={view} gh={gh} connect={connect} admin={admin} onChanged={reload} />
            {gh && !gh.available && <OrgAccess me={me} initial={view} key={view ? "loaded" : "loading"} onChange={setView} parts={["project"]} />}
          </div>
        )}
        {section === "approvals" && <ApprovalsPanel org={org.slug} />}
        {section === "people" && <OrgAccess me={me} initial={view} key={view ? "loaded" : "loading"} onChange={setView} parts={["people"]} />}
        {section === "sign-on" && (
          <div class="platform__stack">
            <OrgAccess me={me} initial={view} key={view ? "loaded" : "loading"} onChange={setView} parts={["joining"]} />
            <SsoPanel />
          </div>
        )}
        {section === "settings" && (
          <div class="platform__stack">
            <OrgNamePanel org={org} />
            <OrgAgentKeys org={org.slug} />
            <OrgSettingsPanel org={org.slug} />
          </div>
        )}
        {section === "usage" && (
          <div class="platform__stack">
            <UsagePanel org={org.slug} />
            <DataPanel org={org} />
          </div>
        )}
      </main>
    </div>
  );
}

/** The platform admin console for terafactory staff: a code first, then organizations, never their records; `initial` lets tests render it. */
/** Setting up the staff member's authenticator from a QR code; `done` once a code from it is confirmed. */
export function StaffEnrollment({ open, done, initial = null }: { open: boolean; done: () => void; initial?: { readonly qr: string; readonly key: string } | null }): JSX.Element {
  const [shown, setShown] = useState(initial);
  const [code, setCode] = useState("");
  const [status, setStatus] = useState<Status>(null);
  useEffect(() => {
    if (open && !initial) void adminEnroll().then((r) => (r.ok ? setShown(r.body) : setStatus({ tone: "bad", text: r.detail })));
  }, []);
  if (!open) {
    return (
      <main class="signin" aria-labelledby="admin-title">
        <h1 id="admin-title">terafactory admin</h1>
        <p>Your authenticator is not set up, and the day to set it up has passed. Ask a terafactory operator to run <span class="mono">terafactory platform staff add &lt;your email&gt; --reset</span>, then open this page again.</p>
      </main>
    );
  }
  return (
    <main class="signin" aria-labelledby="admin-title">
      <h1 id="admin-title">Set up your authenticator</h1>
      <p>The admin console asks for a code from an authenticator app each time you open it. Scan this with Google Authenticator, Microsoft Authenticator, 1Password or Authy on your phone, then type the 6-digit code it shows.</p>
      {shown ? <img class="enroll__qr" src={shown.qr} alt="QR code to scan with your authenticator app" width={240} height={240} /> : <div class="board-skeleton" role="status" aria-busy="true" aria-label="Making your QR code"></div>}
      {shown && <p class="muted">Cannot scan it? Add an account by key instead, time based: <span class="mono">{shown.key}</span></p>}
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void adminEnrollConfirm(code.trim()).then((r) => (r.ok ? done() : setStatus({ tone: "bad", text: r.detail }))); setCode(""); }}>
        <label for="enroll-code">6-digit code from your app</label>
        <input id="enroll-code" class="text-input mono" inputMode="numeric" autocomplete="one-time-code" value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} />
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={!shown || !/^\d{6}$/.test(code.trim())}>Confirm</button></span>
      </form>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="alert">{status.text}</p>}
    </main>
  );
}

/** A short name for a company, from its name: what the console suggests when inviting it from a request. */
export function slugFor(company: string): string {
  return company.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
}

/** Companies' requests for access from the landing page: invite one, which fills in the form below, or dismiss it. */
function AccessRequests({ requests, onInvite, onDismiss }: { requests: readonly AccessRequestView[]; onInvite: (r: AccessRequestView) => void; onDismiss: (r: AccessRequestView) => void }): JSX.Element {
  return (
    <section class="panel connection" aria-labelledby="requests-title">
      <header class="connection__head"><h2 id="requests-title">Requests for access</h2><span class="chip">{requests.length}</span></header>
      {requests.length === 0 ? <p class="muted">No open requests. Companies ask from the landing page.</p> : (
        <ul class="access-requests">
          {requests.map((r) => (
            <li key={r.id} class="access-request">
              <span class="access-request__who"><strong>{r.company}</strong><span class="muted">{` · ${r.team_size} engineers · ${new Date(r.at).toLocaleDateString()}`}</span></span>
              <span>{r.name} <span class="mono">{`<${r.email}>`}</span></span>
              {r.note && <span class="access-request__note">{r.note}</span>}
              <span class="connection__actions">
                <button type="button" class="action__button action__button--primary" onClick={() => onInvite(r)}>Invite</button>
                <button type="button" class="link-button" onClick={() => onDismiss(r)}>Dismiss</button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The platform's GitHub App: which it is, and registering it on GitHub from here, keys never shown. `initial` lets tests render it. */
export function GithubAppPanel({ initial = null }: { initial?: { readonly app: GithubAppView | null; readonly can_register: boolean } | null }): JSX.Element | null {
  const [view, setView] = useState(initial);
  const [owner, setOwner] = useState("");
  useEffect(() => {
    if (!initial) void fetchAdminGithub().then((r) => { if (r.ok) setView(r.body); });
  }, []);
  if (!view) return null;
  const app = view.app;
  return (
    <section class="panel connection" aria-labelledby="github-app-title">
      <header class="connection__head"><h2 id="github-app-title">GitHub App</h2><span class={`chip${app ? " chip--ok" : ""}`}>{app ? "Registered" : "Not set up"}</span></header>
      {app
        ? <p>{"Organizations connect GitHub through "}<a href={app.html_url} rel="noopener noreferrer" target="_blank">{app.slug}</a>{app.owner ? `, owned by ${app.owner}` : ""}{app.source === "env" ? ", set in this host's environment." : `, registered here ${app.registered_at ? new Date(app.registered_at).toLocaleDateString() : ""}.`}</p>
        : <p>Organizations connect their GitHub through this platform's own GitHub App. Register it once: GitHub opens with its settings filled in, and its keys come back sealed, never shown.</p>}
      {view.can_register && (
        <form class="platform__inline" method="get" action="/admin/github/register">
          <label for="github-owner">GitHub organization to own it <span class="muted">(empty: your own account)</span></label>
          <input id="github-owner" class="text-input mono" name="owner" value={owner} placeholder="terafactory" onInput={(e) => setOwner((e.target as HTMLInputElement).value)} />
          <button type="submit" class={`action__button${app ? "" : " action__button--primary"}`}>{app ? "Register a new App" : "Register the GitHub App"}</button>
        </form>
      )}
    </section>
  );
}

export function AdminConsole({ initial = null }: { initial?: { readonly verified: boolean; readonly organizations: readonly OrgSummary[]; readonly requests?: readonly AccessRequestView[] } | null }): JSX.Element {
  const [verified, setVerified] = useState<boolean | null>(initial?.verified ?? null);
  const [enrollment, setEnrollment] = useState<{ readonly enrolled: boolean; readonly open: boolean }>({ enrolled: true, open: false });
  const [orgs, setOrgs] = useState<readonly OrgSummary[]>(initial?.organizations ?? []);
  const [code, setCode] = useState("");
  const [status, setStatus] = useState<Status>(null);
  const [made, setMade] = useState({ slug: "", name: "", plan: "design_partner", admin_email: "" });
  const [requests, setRequests] = useState<readonly AccessRequestView[]>(initial?.requests ?? []);
  // The request being invited: closed as invited once its organization is made.
  const [fromRequest, setFromRequest] = useState<string | null>(null);
  const [support, setSupport] = useState<{ id: string; reason: string; minutes: number } | null>(null);
  const [removing, setRemoving] = useState<{ id: string; slug: string; name: string; typed: string } | null>(null);
  const remove = async (): Promise<void> => {
    if (!removing) return;
    setStatus({ tone: "wait", text: `Deleting ${removing.slug}.` });
    const r = await adminDeleteOrg(removing.id, removing.typed.trim());
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    setRemoving(null);
    await reload(`${removing.slug} deleted, with everything the platform held of it.`);
  };
  const reload = async (note?: string): Promise<void> => {
    const r = await fetchAdminOrgs();
    if (r.ok) setOrgs(r.body.organizations);
    const q = await fetchAccessRequests();
    if (q.ok) setRequests(q.body.requests);
    if (note) setStatus({ tone: "ok", text: note });
  };
  useEffect(() => {
    if (initial) return;
    void fetchAdminMe().then((r) => {
      if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
      setEnrollment({ enrolled: r.body.enrolled, open: r.body.enroll_open });
      setVerified(r.body.verified);
      if (r.body.verified) void reload();
    });
  }, []);
  const act = async (work: Promise<{ ok: boolean; detail?: string }>, note: string): Promise<void> => {
    setStatus({ tone: "wait", text: "Saving." });
    const r = await work;
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail ?? "refused" });
    await reload(note);
  };
  if (verified === null) return status ? <p class="notice">{status.text}</p> : <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the console"></div>;
  if (!verified && !enrollment.enrolled) return <StaffEnrollment open={enrollment.open} done={() => { setEnrollment({ enrolled: true, open: false }); setVerified(true); void reload("Your authenticator is set up."); }} />;
  if (!verified) {
    return (
      <main class="signin" aria-labelledby="admin-title">
        <h1 id="admin-title">terafactory admin</h1>
        <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void adminVerify(code.trim()).then((r) => (r.ok ? (setVerified(true), reload()) : setStatus({ tone: "bad", text: r.detail }))); setCode(""); }}>
          <label for="admin-code">Code from your authenticator</label>
          <input id="admin-code" class="text-input mono" inputMode="numeric" autocomplete="one-time-code" value={code} onInput={(e) => setCode((e.target as HTMLInputElement).value)} />
          <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={!/^\d{6}$/.test(code.trim())}>Continue</button></span>
        </form>
        {status && <p class={`connection__status connection__status--${status.tone}`} role="alert">{status.text}</p>}
      </main>
    );
  }
  const invite = (r: AccessRequestView): void => {
    setMade({ slug: slugFor(r.company), name: r.company, plan: "design_partner", admin_email: r.email });
    setFromRequest(r.id);
    document.getElementById("org-slug")?.focus();
  };
  const create = async (): Promise<void> => {
    const input = { ...made, slug: made.slug.trim(), name: made.name.trim(), admin_email: made.admin_email.trim() };
    setStatus({ tone: "wait", text: "Saving." });
    const r = await adminCreateOrg(input);
    if (!r.ok) return setStatus({ tone: "bad", text: r.detail });
    if (fromRequest) await closeAccessRequest(fromRequest, "invited");
    setFromRequest(null);
    setMade({ slug: "", name: "", plan: "design_partner", admin_email: "" });
    await reload(r.body.emailed ? `${input.slug} created; its first Admin is invited.` : `${input.slug} created, but ${r.body.detail ?? "its invitation email was not sent"}. Use Resend invitation on its row.`);
  };
  return (
    <div class="platform">
      <PlatformBar current={null} admin />
    <main class="platform__page" aria-labelledby="admin-title">
      <header class="platform__head"><h1 id="admin-title">terafactory admin</h1></header>
      <p class="muted">Organizations and their plans. Nothing of an organization's records is shown here; support access is read-only, time-limited, and its Admins are told why.</p>
      {status && <p class={`connection__status connection__status--${status.tone}`} role="status" aria-live="polite">{status.text}</p>}
      <GithubAppPanel />
      <AccessRequests requests={requests} onInvite={invite} onDismiss={(r) => void act(closeAccessRequest(r.id, "dismissed"), `${r.company}'s request dismissed.`)} />
      <form class="platform__inline" method="get" action="/api/admin/usage.csv">
        <label for="usage-month">Usage for billing, by month</label>
        <input id="usage-month" class="text-input mono" type="month" name="month" required />
        <button type="submit" class="action__button">Download CSV</button>
      </form>
      <table class="admin-table">
        <thead><tr><th scope="col">Organization</th><th scope="col">Plan</th><th scope="col">Members</th><th scope="col">Status</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead>
        <tbody>
          {orgs.map((o) => (
            <tr key={o.id}>
              <td><input class="text-input" aria-label={`${o.slug}'s name`} defaultValue={o.name} onChange={(e) => { const v = (e.target as HTMLInputElement).value.trim(); if (v !== "" && v !== o.name) void act(adminChangeOrg(o.id, { name: v }), `${o.slug} renamed ${v}.`); }} /> <span class="muted mono">{o.slug}</span></td>
              <td><input class="text-input mono" aria-label={`${o.slug}'s plan`} value={o.plan} onChange={(e) => void act(adminChangeOrg(o.id, { plan: (e.target as HTMLInputElement).value }), `${o.slug}'s plan saved.`)} /></td>
              <td>{o.members}</td>
              <td>{o.status}</td>
              <td><span class="admin-table__actions">
                <button type="button" class="link-button" onClick={() => void act(adminChangeOrg(o.id, { status: o.status === "active" ? "suspended" : "active" }), `${o.slug} ${o.status === "active" ? "suspended" : "resumed"}.`)}>{o.status === "active" ? "Suspend" : "Resume"}</button>{" "}
                {o.members === 0 && <><button type="button" class="link-button" onClick={() => void act(adminResendInvitation(o.id), `${o.slug}'s first invitation sent again, good for another week.`)}>Resend invitation</button>{" "}</>}
                <button type="button" class="link-button" onClick={() => setSupport({ id: o.id, reason: "", minutes: 60 })}>Support access</button>{" "}
                <button type="button" class="link-button link-button--danger" onClick={() => setRemoving({ id: o.id, slug: o.slug, name: o.name, typed: "" })}>Delete</button>
              </span></td>
            </tr>
          ))}
        </tbody>
      </table>
      {support && (
        <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void adminSupport(support.id, support.reason.trim(), support.minutes).then((r) => (r.ok ? window.location.assign(r.body.next) : setStatus({ tone: "bad", text: r.detail }))); }}>
          <label for="support-reason">Why (the organization's Admins are told)</label>
          <input id="support-reason" class="text-input" value={support.reason} onInput={(e) => setSupport({ ...support, reason: (e.target as HTMLInputElement).value })} />
          <label for="support-minutes">For how many minutes</label>
          <input id="support-minutes" class="text-input mono" type="number" min={5} max={480} value={support.minutes} onInput={(e) => setSupport({ ...support, minutes: Number((e.target as HTMLInputElement).value) })} />
          <span class="connection__actions"><button type="submit" class="action__button" disabled={support.reason.trim().length < 10}>Open read-only access</button> <button type="button" class="link-button" onClick={() => setSupport(null)}>Cancel</button></span>
        </form>
      )}
      {removing && (
        <form class="connection__form org-delete" aria-labelledby="org-delete-title" onSubmit={(e) => { e.preventDefault(); void remove(); }}>
          <h2 id="org-delete-title">{`Delete ${removing.name}`}</h2>
          <p>Everything the platform holds of it is removed and cannot be brought back: its projects and their checkouts, settings, signing keys, stored evidence and history, its people's access and its GitHub connections. Only a record that it was deleted, and by whom, is kept.</p>
          <p class="muted">Its repositories on GitHub are not touched, and the terafactory App stays installed there until someone removes it on GitHub. A ticket being worked refuses the deletion: stop its lines first.</p>
          <label for="org-delete-confirm">{`Type ${removing.slug} to confirm`}</label>
          <input id="org-delete-confirm" class="text-input mono" autocomplete="off" value={removing.typed} onInput={(e) => setRemoving({ ...removing, typed: (e.target as HTMLInputElement).value })} />
          <span class="connection__actions"><button type="submit" class="action__button action__button--danger" disabled={removing.typed.trim() !== removing.slug}>Delete the organization</button> <button type="button" class="link-button" onClick={() => setRemoving(null)}>Cancel</button></span>
        </form>
      )}
      <section class="panel connection" aria-labelledby="create-org-title">
        <header class="connection__head"><h2 id="create-org-title">Invite a company</h2></header>
        <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <label for="org-slug">Short name (in its address)</label>
          <input id="org-slug" class="text-input mono" value={made.slug} placeholder="acme" onInput={(e) => setMade({ ...made, slug: (e.target as HTMLInputElement).value })} />
          <label for="org-name">Name</label>
          <input id="org-name" class="text-input" value={made.name} placeholder="Acme Ltd" onInput={(e) => setMade({ ...made, name: (e.target as HTMLInputElement).value })} />
          <label for="org-plan">Plan</label>
          <input id="org-plan" class="text-input mono" value={made.plan} onInput={(e) => setMade({ ...made, plan: (e.target as HTMLInputElement).value })} />
          <label for="org-admin">First Admin's email</label>
          <input id="org-admin" class="text-input" type="email" value={made.admin_email} onInput={(e) => setMade({ ...made, admin_email: (e.target as HTMLInputElement).value })} />
          <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={made.slug.trim() === "" || made.admin_email.trim() === ""}>Create and invite</button></span>
        </form>
      </section>
    </main>
    </div>
  );
}
