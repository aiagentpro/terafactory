// The frame around every view (docs/design.md §13.7): the sidebar with the
// view switcher, projects, agents and the running WORKFLOW.md, and the
// header that states the line in one sentence.

import { at, BASE } from "../base.ts";
import { OrgSwitcher, PlanLimitNotice } from "./PlatformPages.tsx";
import { rolesText } from "../roles.ts";
import { Fragment, type ComponentChildren, type JSX } from "preact";
import type { FactoryState } from "../../../cli/src/types/generated/factory-state.ts";
import { chooseProject, fetchProjects, type Me, type ProjectsView, type Shell } from "../api.ts";
import { useEffect, useState } from "preact/hooks";
import { agentName, headlineText, money, weekChangeText, type BoardView } from "../board.ts";
import { pathOf, type Route } from "../router.ts";
import type { ThemeChoice } from "../tokens.ts";
import { agentsView, percent, type AgentRow } from "../views.ts";
import { ThemeSwitch } from "./ThemeSwitch.tsx";
import { ActionButton, AddWork, LineControls, lineLoopText, lineNotWorking, NOTHING_ALLOWED, type Allowed } from "./Controls.tsx";
import { AgentBadge } from "./Board.tsx";
import { Link } from "./Link.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { SearchButton } from "./Search.tsx";
import { AskButton, AskDrawer } from "./Ask.tsx";
import { viewsFor } from "./Personas.tsx";
import { navEntries, pageNamed, type NavDef } from "../pages.ts";

/** The primary views (PRD §8.2, ADR-061), in switcher order. */
export const PRIMARY_VIEWS = [["floor", "Floor", "/"], ["git", "Git", "/git"], ["agents", "Agents", "/agents"], ["history", "History", "/history"]] as const;

function lineWord(state: FactoryState | null, loop: Shell["line"] | undefined): string {
  if (!state) return "Loading";
  if (state.line?.stopped) return "Stopped";
  // The server counts stops over the whole floor, so every role's sidebar reads the same.
  const stops = loop?.stops ?? Object.values(state.units).filter((u) => u.state === "halted").length;
  if (stops > 0) return `${stops} ${stops === 1 ? "stop" : "stops"}`;
  if (loop?.state === "needs_agent") return "Needs an agent";
  // Only a live loop is running; otherwise the line waits for Start.
  return loop?.running ? "Running" : "Idle";
}

// The rail stays short: a signer's older sign-offs are on the History view.
const SIGNED_SHOWN = 5;

// Where each primary view and each place to manage the factory sits in the rail.
/** The entries registered pages add that this person's views open. */
const shown = (me: Me): readonly NavDef[] => navEntries().filter((n) => me.views?.[n.view] === true);

const VIEW_ICONS: Readonly<Record<(typeof PRIMARY_VIEWS)[number][0], IconName>> = { floor: "floor", git: "git", agents: "agents", history: "history" };

function NavLink({ href, icon, current, children, aside }: { href: string; icon: IconName; current: boolean; children: ComponentChildren; aside?: ComponentChildren }): JSX.Element {
  return (
    <Link class="nav-link" href={href} aria-current={current ? "page" : undefined}>
      <Icon name={icon} />
      <span class="nav-link__label">{children}</span>
      {aside !== undefined && <span class="nav-link__aside">{aside}</span>}
    </Link>
  );
}

/** An agent's record in one line: builders by rate and cost, an inspector by what it inspected; both when it has done both. */
function agentStats(a: AgentRow): string {
  const inspected = a.inspected > 0 ? `${a.inspected} inspected` : null;
  if (a.certified === 0) return inspected ? `${inspected} · nothing certified yet` : "Nothing certified yet";
  const built = `${percent(a.firstPassRate)} first pass · ${a.costPerCertified ? `${money(a.costPerCertified)} a change` : "cost not recorded"}`;
  return inspected ? `${built} · ${inspected}` : built;
}

/** The day's certified changes that needed an operator, as a qualifier of the count, so it never reads as a count of stops. */
function peopleNeededText(needed: number): string {
  return needed === 0 ? "none needed a person" : needed === 1 ? "1 needed a person" : `${needed} needed a person`;
}

function initialsOf(name: string): string {
  const words = name.split(/[\s._@-]+/).filter(Boolean);
  return (words.length > 1 ? words[0]![0]! + words[1]![0]! : name.slice(0, 2)).toUpperCase();
}

/** The Team Server's project switcher: shown only when the viewer may open more than one project. */
export function ProjectSwitcher({ initial = null }: { initial?: ProjectsView | null }): JSX.Element | null {
  const [view, setView] = useState<ProjectsView | null>(initial);
  useEffect(() => {
    if (initial) return;
    // A floor serving one repository has no /api/projects: nothing to switch.
    void fetchProjects().then((r) => { if (r.ok) setView(r.body); });
  }, []);
  if (!view || view.projects.length < 2) return null;
  return (
    <label class="project-switch">
      <span class="rail__title">Project</span>
      <select class="text-input" value={view.current ?? ""} onChange={(e) => chooseProject((e.target as HTMLSelectElement).value)}>
        {view.projects.map((p) => <option key={p.name} value={p.name} disabled={!p.ready}>{p.ready ? p.name : `${p.name} (not set up)`}</option>)}
      </select>
    </label>
  );
}

/** The views a person's roles give that the rail does not already link: the floor, the primary views and Access & roles are there for everyone who may open them. */
export function roleViews(me: Me): readonly (readonly [string, string, string])[] {
  const linked = new Set<string>([...PRIMARY_VIEWS.filter(([id]) => me.views?.[id] !== false).map(([, , href]) => href), ...(me.actions?.manage_people ? ["/people"] : [])]);
  return viewsFor(me.roles).filter(([, , href]) => !linked.has(href));
}

export function Sidebar({ me, route, state = null, shell = null, projects = null }: { me: Me; route?: Route; state?: FactoryState | null; shell?: Shell | null; projects?: ProjectsView | null }): JSX.Element {
  const current = route?.kind === "floor" || route?.kind === "unit" || route === undefined ? "floor" : route.kind === "record" ? "history" : route.kind;
  const agents = state ? agentsView(state) : null;
  const status = lineWord(state, shell?.line);
  const ownViews = roleViews(me);
  const tone = status === "Stopped" ? "stop" : /stop/.test(status) ? "wait" : status === "Running" ? "pass" : "idle";
  const who = me.display_name ?? me.id;
  return (
    <aside class="rail" aria-label="Views">
      <Link class="brand" href="/" aria-label="terafactory: open the floor"><span class="brand__mark" aria-hidden="true"></span><span class="brand__word">terafactory</span></Link>
      {BASE.startsWith("/o/") ? <>
        {/* Back to the organization's projects, people and settings. */}
        <a class="nav-link nav-link--plain" href={`/o/${BASE.split("/")[2] ?? ""}/`}><span class="nav-link__label">← All projects</span></a>
        <OrgSwitcher current={BASE.split("/")[2] ?? null} />
      </> : <ProjectSwitcher initial={projects} />}
      {shell?.project && (
        <Link class={`project-card project-card--${tone}`} href="/" aria-current={current === "floor" ? "page" : undefined} title={`Open the floor for ${shell.project.name}`}>
          <span class="project-card__dot" aria-hidden="true" />
          <span class="project-card__text">
            <span class="project-card__name">{shell.project.name}</span>
            <span class="project-card__status">{status === "Running" ? "Line running" : status === "Idle" ? "Line idle" : status === "Stopped" ? "Line stopped" : status === "Needs an agent" ? "Line needs an agent" : `${status} need a person`}</span>
          </span>
        </Link>
      )}
      <nav class="rail__nav" aria-label="Views">
        {/* Only the views this person's roles open; each route authorizes again. */}
        {PRIMARY_VIEWS.filter(([id]) => me.views?.[id] !== false).map(([id, label, href]) => <Fragment key={id}>
          <NavLink href={href} icon={VIEW_ICONS[id]} current={current === id}>{label}</NavLink>
          {/* Registered pages sit beside the floor: a registered group is where a team of its own works (ADR-104 §1). */}
          {id === "floor" && shown(me).map((n) => <NavLink key={n.group} href={n.href} icon={n.icon} current={route?.kind === "page" && pageNamed(route.id)?.group === n.group}>{n.label}</NavLink>)}
        </Fragment>)}
        {me.actions?.add_work && <AskButton class="nav-link nav-link--button" />}
      </nav>
      {me.awaiting_signature && me.awaiting_signature.length > 0 && (
        <nav class="rail__section" aria-labelledby="rail-sign">
          <h2 id="rail-sign" class="rail__title">Waiting for your signature</h2>
          {me.awaiting_signature.map((id) => (
            <Link key={id} class="nav-link nav-link--plain" href={`/units/${encodeURIComponent(id)}`} aria-current={route?.kind === "unit" && route.id === id ? "page" : undefined}><span class="nav-link__label mono">{id}</span></Link>
          ))}
        </nav>
      )}
      {me.signed && me.signed.length > 0 && (
        <nav class="rail__section" aria-labelledby="rail-signed">
          <h2 id="rail-signed" class="rail__title">You signed</h2>
          {me.signed.slice(0, SIGNED_SHOWN).map((id) => (
            <Link key={id} class="nav-link nav-link--plain" href={`/units/${encodeURIComponent(id)}`} aria-current={route?.kind === "unit" && route.id === id ? "page" : undefined}><span class="nav-link__label mono">{id}</span></Link>
          ))}
        </nav>
      )}
      {/* A role's own screen, unless the rail already links it (the floor, the history, Access & roles): never the same page twice. */}
      {ownViews.length > 0 && (
        <nav class="rail__section" aria-labelledby="rail-views">
          <h2 id="rail-views" class="rail__title">Your views</h2>
          {ownViews.map(([p, label, href]) => (
            <Link key={p} class="nav-link nav-link--plain" href={href} aria-current={route && pathOf(route) === href ? "page" : undefined}><span class="nav-link__label">{label}</span></Link>
          ))}
        </nav>
      )}
      {(shell?.portfolio || me.views?.team || me.actions?.connect || me.actions?.configure || me.actions?.manage_people) && (
        <nav class="rail__section" aria-labelledby="rail-manage">
          <h2 id="rail-manage" class="rail__title">Manage</h2>
          {shell?.portfolio && <NavLink href="/portfolio" icon="portfolio" current={route?.kind === "portfolio"}>Your teams' projects</NavLink>}
          {me.actions?.connect && <NavLink href="/connections" icon="connections" current={route?.kind === "connections"}>Connections</NavLink>}
          {me.actions?.configure && <NavLink href="/environment" icon="environment" current={route?.kind === "environment"}>Environment</NavLink>}
          {me.actions?.configure && <NavLink href="/compliance" icon="shield" current={route?.kind === "compliance"}>Compliance</NavLink>}
          {me.actions?.configure && <NavLink href="/settings" icon="settings" current={route?.kind === "settings"}>Settings</NavLink>}
          {me.actions?.manage_people && <NavLink href="/people" icon="people" current={route?.kind === "people"}>Access &amp; roles</NavLink>}
          {me.views?.team && <NavLink href="/team" icon="team" current={route?.kind === "team"}>Team</NavLink>}
        </nav>
      )}
      {agents && agents.length > 0 && (
        <section class="rail__section" aria-labelledby="rail-agents">
          <h2 id="rail-agents" class="rail__title rail__title--split">Agents<Link class="rail__more" href="/agents">Compare<Icon name="arrow" size={12} /></Link></h2>
          <ul class="rail__list">
            {agents.map((a) => (
              <li key={a.agent} class="rail__agent">
                <AgentBadge agent={a.agent} size={22} />
                <span class="rail__agent-name">{agentName(a.agent)}{a.working > 0 && <span class="rail__live">{`${a.working} working`}</span>}</span>
                <span class="rail__agent-stats">{agentStats(a)}</span>
                {a.firstPassRate !== null && <span class="rail__bar" aria-hidden="true"><span style={{ width: `${Math.round(a.firstPassRate * 100)}%` }} /></span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <div class="rail__spacer"></div>
      <div class="rail__who">
        <span class="rail__avatar" aria-hidden="true">{initialsOf(who)}</span>
        <span class="rail__who-text">
          <Link class="rail__who-name" href="/profile" title={`Signed in as ${me.id}: your notifications`}>{who}</Link>
          {/* A trial sign-in is named after its role: the role line would only repeat the name. */}
          {rolesText(me.roles) !== who && <span class="rail__muted">{rolesText(me.roles) || "no roles"}</span>}
        </span>
        <form method="post" action="/auth/logout"><button class="icon-button" type="submit" title={`Sign out ${me.id}`} aria-label="Sign out"><Icon name="signout" /></button></form>
      </div>
    </aside>
  );
}

/** The rules certification reads are not yet the ones set on this floor: say so, with the pull request that carries them. */
export function PolicyNotice({ policy, allowed = NOTHING_ALLOWED, paused = false }: { policy: NonNullable<Shell["policy"]>; allowed?: Allowed; paused?: boolean }): JSX.Element | null {
  // The local default branch fell behind and could not catch up safely by itself.
  // On the platform the setup pull request of before ADR-090 waits on nothing: its author closes it.
  if (policy.obsolete_pull_request) return <p class="notice policy-notice" role="status">{"Setup's "}<a href={policy.obsolete_pull_request.url} rel="noopener noreferrer" target="_blank">{`pull request #${policy.obsolete_pull_request.number}`}</a>{" is no longer needed: terafactory keeps this project's settings, workflow and signing keyring itself, and they already apply. Close it without merging."}</p>;
  // Setup proved the project's install and tests: until its checks are applied, tickets are certified on their hidden tests alone.
  if (!policy.pending && policy.checks_proposed) return <p class="notice notice--wait policy-notice" role="status">{"Setup proved this project's install and tests. "}<a href="/environment">Apply its checks on the Environment page</a>{": until then each ticket is certified on its hidden tests alone."}</p>;
  if (!policy.pending) return policy.needs_pull ? <p class="notice notice--wait policy-notice" role="status">{`This checkout's default branch is behind the remote: ${policy.needs_pull}.`}</p> : null;
  return (
    <p class="notice notice--wait policy-notice" role="status">
      {`Policy change waiting: certification still uses the rules on ${policy.trusted ?? "the remote"}. `}
      {policy.pull_request ? <>Merge <a href={policy.pull_request.url} rel="noopener noreferrer" target="_blank">{`pull request #${policy.pull_request.number}`}</a> to apply {policy.changes && policy.changes.length > 1 ? `its ${policy.changes.length} changes` : "it"}.</> : policy.how ? `To apply it: ${policy.how}.` : null}
      {/* What waits in the rolling pull request, and who made each change. */}
      {policy.changes && policy.changes.length > 0 && <ul class="policy-notice__changes">{policy.changes.map((c, i) => <li key={i}>{c.subject.replace(/ \(terafactory floor\)$/, "")}{c.by ? <span class="muted">{` · ${c.by}`}</span> : null}</li>)}</ul>}
      {policy.failing_on_base && policy.failing_on_base.length > 0 && ` Your CI fails ${policy.failing_on_base.join(" and ")} on it, and it changes none of your project's code: the default branch already fails ${policy.failing_on_base.length === 1 ? "that check" : "those checks"}. No ticket can be certified until it passes; fix it first, as a ticket of its own.`}
      {/* Filed now, before any ticket runs into it; tickets that need the check wait on the fix (R1, R2). */}
      {allowed.add_work && (policy.failing_on_base ?? []).map((gate) => <ActionButton key={gate} label={`File a fix for ${gate}`} request={{ kind: "file-fix", gate }} paused={paused} />)}
    </p>
  );
}

function gitText(git: NonNullable<Shell["git"]>): string {
  const sync = git.sync === null ? "no upstream" : git.sync.ahead === 0 && git.sync.behind === 0 ? "in sync" : `${git.sync.ahead} ahead, ${git.sync.behind} behind`;
  return `${sync}${git.worktrees > 0 ? `, ${git.worktrees} ${git.worktrees === 1 ? "worktree" : "worktrees"}` : ""}`;
}

/** The branch the line merges into and how it stands against its remote; opens the Git view. */
function GitChip({ git }: { git: NonNullable<Shell["git"]> }): JSX.Element {
  return (
    <Link class="git-chip" href="/git" title={`${git.branch}${git.head ? ` at ${git.head.slice(0, 7)}` : ""}: open the Git view`}>
      <Icon name="git" size={13} />
      <span class="mono">{git.branch}</span>
      <span class="git-chip__sync">{gitText(git)}</span>
    </Link>
  );
}

export function Header({ view, theme, onTheme, allowed = NOTHING_ALLOWED, entry, proofCheck = "", paused = false, git = null, onSearch, project = null, stopped = false, loop, now = Date.now(), onLineChanged }: { view: BoardView | null; theme: ThemeChoice; onTheme: (t: ThemeChoice) => void; allowed?: Allowed; entry?: Me["work_entry"]; proofCheck?: string; paused?: boolean; git?: Shell["git"]; onSearch?: () => void; project?: string | null; stopped?: boolean; loop?: Shell["line"]; now?: number; onLineChanged?: () => void }): JSX.Element {
  const headline = view ? headlineText(view.headline) : { lead: "Loading the floor…", detail: "" };
  // A running loop is the line running on its own, whatever the board shows.
  const loopText = lineLoopText(loop, now);
  // Recent movement with the loop not started is work left in flight, not a running line: say what the sidebar and the Start button say.
  const inFlight = view ? view.columns.filter((c) => c.station !== "Backlog" && c.station !== "Certified").reduce((n, c) => n + c.cards.length, 0) : 0;
  const notStarted = loop !== undefined && !loop.running && !stopped && view?.headline.state !== "empty" && view?.headline.state !== "idle";
  // A live loop that is backing off or no longer making passes is not running work, whatever its process says.
  const notWorking = !stopped && lineNotWorking(loop, now);
  const line = loop?.state === "needs_agent" && !stopped ? { lead: "Needs an agent.", detail: loopText ?? "" }
    : notWorking ? { lead: "Line not working.", detail: loopText ?? "" }
    : loop?.running && !stopped ? { lead: "Running on its own.", detail: `${loopText ?? ""}${headline.detail ? ` ${headline.detail}` : ""}` }
    : notStarted ? { lead: "Idle.", detail: [`${inFlight} ${inFlight === 1 ? "unit waits" : "units wait"} for the line to start.`, headlineText({ ...view!.headline, state: "running" }).detail].filter(Boolean).join(" ") }
    : headline;
  const m = view?.metrics;
  const week = m ? weekChangeText(m.thisWeekCost, m.lastWeekCost) : null;
  return (
    <header class="topbar">
      <div class="topbar__row">
        <div class="topbar__who">
          <div class="topbar__title">
            {project && <Link class="topbar__project" href="/" title={`The floor for ${project}`}>{project}</Link>}
            {git && <GitChip git={git} />}
          </div>
          <p class="topbar__line" title={`${line.lead} ${line.detail}`.trim()}>
            <span class={`line-pill line-pill--${stopped ? "stopped" : loop?.state === "needs_agent" ? "needs" : notWorking || view?.headline.stops ? "stops" : loop?.running ? "running" : notStarted || (view && view.headline.state !== "running") ? "idle" : "running"}`}><span class="line-pill__dot" aria-hidden="true" />{stopped ? "Line stopped" : line.lead.replace(/\.$/, "")}</span>
            {line.detail && <span class="topbar__detail">{` ${line.detail}`}</span>}
          </p>
        </div>
        <div class="topbar__end">
          {onSearch && <SearchButton onOpen={onSearch} platform={typeof navigator === "undefined" ? "" : navigator.platform} />}
          {allowed.add_work && <AskButton paused={paused} />}
          <AddWork allowed={allowed} entry={entry} paused={paused} proofCheck={proofCheck} />
          {view && <LineControls view={view} allowed={allowed} paused={paused} now={now} {...(loop ? { line: loop } : {})} {...(onLineChanged ? { onChanged: onLineChanged } : {})} />}
          <ThemeSwitch theme={theme} onChoose={onTheme} />
        </div>
      </div>
      {m && (
        <dl class="metrics">
          <div class="metric" title="The average over every certified change on record"><dt>Cost per certified change</dt><dd class={m.costPerCertified === null ? "metrics__none" : undefined}>{m.costPerCertified === null ? "Not recorded yet" : money(m.costPerCertified)}{week && <span class="metrics__delta">{week}</span>}</dd></div>
          <div class="metric" title="Certified in the 24 hours before now, and how many of those needed a person to step in"><dt>Certified, last 24 hours</dt><dd>{m.certifiedToday}{m.peopleNeeded && <span class="metrics__delta">{peopleNeededText(m.peopleNeeded.needed)}</span>}</dd></div>
          <div class="metric" title="Every certified change on record"><dt>Certified in all</dt><dd class={m.certifiedTotal === 0 ? "metrics__none" : undefined}>{m.certifiedTotal === 0 ? "Nothing certified yet" : m.certifiedTotal}</dd></div>
        </dl>
      )}
    </header>
  );
}

export function Banner({ text, action }: { text: string; action?: { readonly label: string; readonly href: string } | undefined }): JSX.Element {
  return (
    <p class="banner" role="status">
      <span>{text}</span>
      {action && <a class="banner__action" href={at(action.href)}>{action.label}</a>}
    </p>
  );
}

export function Frame({ me, children, route, state, shell }: { me: Me; children: ComponentChildren; route?: Route; state?: FactoryState | null; shell?: Shell | null }): JSX.Element {
  return (
    <div class="frame">
      <a class="skip-link" href="#content">Skip to content</a>
      <Sidebar me={me} {...(route ? { route } : {})} state={state ?? null} shell={shell ?? null} />
      <main class="main" id="content" tabIndex={-1}>
        <PhoneMenu me={me} />
        {me.banner && <Banner text={me.banner} action={me.banner_action} />}
        {BASE.startsWith("/o/") && <PlanLimitNotice org={BASE.split("/")[2] ?? ""} />}
        {children}
      </main>
      {/* Ask (ADR-111): beside every page, for whoever may ask for work. */}
      {me.actions?.add_work && <AskDrawer />}
    </div>
  );
}

/** The views and Sign out, for a screen too narrow for the rail; hidden by CSS from 768 px up. */
export function PhoneMenu({ me }: { me: Me }): JSX.Element {
  const personal = viewsFor(me.roles).filter(([, , href]) => href !== "/");
  return (
    <details class="phone-menu">
      <summary>Menu</summary>
      <nav class="phone-menu__nav" aria-label="Views">
        {PRIMARY_VIEWS.map(([id, label, href]) => <Fragment key={id}><Link href={href}>{label}</Link>{id === "floor" && shown(me).map((n) => <Link key={n.group} href={n.href}>{n.label}</Link>)}</Fragment>)}
        {personal.map(([p, label, href]) => <Link key={p} href={href}>{label}</Link>)}
        <span class="rail__muted">{`Signed in as ${me.id}${me.roles.length > 0 ? ` (${me.roles.join(", ")})` : ""}`}</span>
        <form method="post" action="/auth/logout"><button class="link-button" type="submit">Sign out</button></form>
      </nav>
    </details>
  );
}
