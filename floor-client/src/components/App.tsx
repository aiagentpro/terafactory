// Wires identity, the live floor feed and the route to the views, and owns
// the required states (§13.7): loading, live, stale, reconnecting, denied,
// empty and line stopped. Every view reads the same feed.

import { at, BASE, withinMount } from "../base.ts";
import { ProfilePage } from "./ProfilePage.tsx";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { FactoryState } from "../../../cli/src/types/generated/factory-state.ts";
import { fetchBacklog, fetchHistory, keptBacklog, fetchMe, fetchShell, fetchUnit, postAction, subscribeFloor, type ActionResult, type AvailableTicket, type BacklogResult, type FleetJobs, type FloorFeed, type HistoryView, type Me, type Shell, type UnitResult } from "../api.ts";
import { UnitPage } from "./UnitPage.tsx";
import { EpicPage, TicketPage } from "./TicketPage.tsx";
import { ThemeSwitch } from "./ThemeSwitch.tsx";
import { boardView, intakeNotice, isPlanUnit, type BoardView, type IntakeResult } from "../board.ts";
import { BacklogList, type BulkSend } from "./BacklogList.tsx";
import { bulkSentText, sendTickets } from "../send-tickets.ts";
import { Board } from "./Board.tsx";
import { Frame, Header, PolicyNotice } from "./Shell.tsx";
import { EmptyScope } from "./EmptyScope.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import { EnvironmentPage } from "./EnvironmentPage.tsx";
import { CompliancePage } from "./ComplianceSetup.tsx";
import { PeoplePage } from "./PeoplePage.tsx";
import { SetupPage, SetupSteps } from "./SetupPage.tsx";
import { AddWork, NOTHING_ALLOWED, PAUSED_REASON, type Allowed } from "./Controls.tsx";
import { AndonInboxView, CostPanel, DagViewPanel, FloorTabs, PolicyPanel, ThroughputPanel, TimelinePanel } from "./FloorViews.tsx";
import { AgentsPage } from "./AgentsPage.tsx";
import { AgentSetupWhenNeeded } from "./AgentSetup.tsx";
import { TeamPage } from "./TeamPage.tsx";
import { GitPage } from "./GitPage.tsx";
import { HistoryPage, RecordPage, SignedStrip } from "./HistoryPage.tsx";
import { SearchButton, SearchDialog, useSearchShortcut } from "./Search.tsx";
import { PortfolioPage } from "./PortfolioPage.tsx";
import { ConnectionsPage } from "./ConnectionsPage.tsx";
import { Link } from "./Link.tsx";
import { OnboardingChecklist, ServerSetupPage } from "./ServerSetupPage.tsx";
import { ProjectChecklist } from "./Onboarding.tsx";
import { DescribeProduct } from "./DescribeProduct.tsx";
import { AdminConsole, OrgHome, OrgPicker } from "./PlatformPages.tsx";
import { AuditorViewPage, EngineerView, homeFor, ManagerView, QaView, RequesterView, ReviewerView } from "./Personas.tsx";
import { applyThemeChoice, storedTheme } from "../theme.ts";
import { routeOf, titleFor, type Route } from "../router.ts";
import { pageNamed } from "../pages.ts";
import { andonInbox, FLOOR_VIEWS, isStale, type FloorViewId } from "../views.ts";
import type { ThemeChoice } from "../tokens.ts";
import { CriteriaReview, type CriteriaStart } from "./CriteriaReview.tsx";

/** How often the page re-checks whether its view has gone stale; well under STALE_AFTER_MS. */
const STALE_CHECK_MS = 5_000;
/** How often the shell (line status, git chip) is re-read; the poll interval is 30 s by default. */
const SHELL_REFRESH_MS = 10_000;
/** How often a building unit's page re-reads its transcript; a few seconds reads as live without loading the server. */
const UNIT_LIVE_REFRESH_MS = 3_000;
/** How often the backlog is re-read while a ticket's criteria are drafted; a draft takes about a minute. */
const DRAFT_POLL_MS = 5_000;
// A backlog answer older than this was kept, not fresh: the page asks again shortly after (the floor refreshes it behind; ).
const BACKLOG_BEHIND_MS = 10_000;
// Long enough for the floor's refresh behind the kept answer to finish, for a tracker of a few pages.
const BACKLOG_RECHECK_MS = 3_000;

/**
 * The board with the tracker's waiting tickets and drag-and-drop
 * intake. The backlog is re-read whenever the floor changes and
 * after each take, so a taken ticket turns into its unit card.
 */
function LiveBoard({ board, units, allowed, paused, backlog: initial = null, proofCheck = "", lineRunning, jobs, only }: { board: BoardView; units: FactoryState["units"]; allowed: Allowed; paused: boolean; backlog?: BacklogResult | null; proofCheck?: string; lineRunning?: boolean | undefined; jobs?: FleetJobs | undefined; only?: readonly string[] }): JSX.Element {
  const [backlog, setBacklog] = useState<BacklogResult | null>(initial ?? (allowed.send_backlog ? keptBacklog() : null));
  const [taken, setTaken] = useState<IntakeResult | null>(null);
  const signature = board.columns.map((c) => `${c.station}:${c.cards.map((x) => x.unitId).join(",")}`).join("|");
  useEffect(() => {
    if (!allowed.send_backlog) return;
    let live = true;
    void fetchBacklog().then((b) => { if (live) setBacklog(b); });
    return () => { live = false; };
  }, [signature, allowed.send_backlog]);
  const [reviewing, setReviewing] = useState<{ readonly key: string; readonly title: string; readonly initial: CriteriaStart } | null>(null);
  const titleOf = (key: string): string => (backlog?.kind === "ok" ? backlog.tickets.find((t) => t.key === key)?.title : undefined) ?? key;
  // A dropped ticket goes in at once when it states its criteria, else they are drafted in the background and it goes in as drafted.
  const take = async (key: string): Promise<void> => {
    const r = await postAction({ kind: "intake", key });
    if (!r.ok && r.failure_mode === "control.no_drafting_agent") return setReviewing({ key, title: titleOf(key), initial: { criteria: [], draftedBy: null, note: r.detail } });
    if (r.ok && r.outcome === "drafting") return setBacklog(await fetchBacklog());
    await taken_(key, r);
  };
  // A draft that fell short is finished by a person, from where the agent left it.
  const finish = (ticket: AvailableTicket): void => {
    if (ticket.draft?.kind !== "failed") return;
    setReviewing({ key: ticket.key, title: ticket.title, initial: { criteria: ticket.draft.criteria.map((c) => ({ ...c, test: c.test ?? "" })), draftedBy: ticket.draft.drafted_by, note: ticket.draft.detail } });
  };
  // An old answer was shown at once while the floor asks the tracker again: the newer one replaces it in place.
  const behind = backlog?.kind === "ok" && !backlog.stale && (backlog.age_ms ?? 0) >= BACKLOG_BEHIND_MS;
  useEffect(() => {
    if (!behind || !allowed.send_backlog) return;
    const timer = setTimeout(() => void fetchBacklog().then(setBacklog), BACKLOG_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [behind, backlog, allowed.send_backlog]);
  const drafting = backlog?.kind === "ok" && backlog.tickets.some((t) => t.draft?.kind === "drafting");
  useEffect(() => {
    if (!drafting) return;
    const timer = setInterval(() => void fetchBacklog().then(setBacklog), DRAFT_POLL_MS);
    return () => clearInterval(timer);
  }, [drafting]);
  const taken_ = async (key: string, r: ActionResult): Promise<void> => {
    setReviewing(null);
    setTaken(r.ok ? { key, ok: true, ...(r.line ? { line: r.line } : {}) } : { key, ok: false, detail: r.detail });
    setBacklog(await fetchBacklog());
  };
  const waiting = backlog?.kind === "ok" ? backlog.tickets : [];
  const message = intakeNotice(taken, taken ? units[taken.key]?.state : undefined);
  // Several sent together go one after another through the same intake, so each is authorized and recorded as one.
  const [sending, setSending] = useState<BulkSend | null>(null);
  const sendMany = async (keys: readonly string[]): Promise<void> => {
    const outcome = await sendTickets(keys, (done) => setSending({ kind: "sending", done, of: keys.length }));
    setSending({ kind: "done", ok: outcome.failed.length === 0 && outcome.person.length === 0, text: bulkSentText(outcome) });
    setBacklog(await fetchBacklog());
  };
  if (board.headline.state === "empty" && waiting.length === 0) {
    return (
      <section class="empty">
        <h2>No work on the line yet</h2>
        <p>{backlog?.kind === "not_set_up" ? backlog.detail : "The line is waiting for tickets: assign one to terafactory in the tracker, or add a brief or spec. It picks it up on the next poll and starts planning."}</p>
        {backlog?.kind === "not_set_up" && allowed.connect && <p><Link href="/connections">Open Connections</Link></p>}
      </section>
    );
  }
  const canSend = allowed.send_backlog && !paused;
  return (
    <>
      {only ? (
        // The Backlog tab: the tracker's tickets as a grouped list, and Planned beside it to drop on.
        <div class="backlog-layout">
          <BacklogList tickets={waiting.filter((t) => t.draft?.kind !== "drafting")} onSend={canSend ? (key) => void take(key) : undefined} onSendMany={canSend ? sendMany : undefined} onFinish={finish} jobs={jobs} sending={sending} ageMs={backlog?.kind === "ok" ? backlog.age_ms : undefined} />
          <Board view={board} allowed={allowed} paused={paused} waiting={waiting} onTake={(key) => void take(key)} onFinish={finish} lineRunning={lineRunning} jobs={jobs} only={["Planned"]} />
        </div>
      ) : <Board view={board} allowed={allowed} paused={paused} waiting={waiting} onTake={(key) => void take(key)} onFinish={finish} lineRunning={lineRunning} jobs={jobs} />}
      {reviewing && <CriteriaReview ticketKey={reviewing.key} title={reviewing.title} initial={reviewing.initial} onDone={(r) => void taken_(reviewing.key, r)} onCancel={() => setReviewing(null)} proofCheck={proofCheck} />}
      {message !== null && <p class="notice" role="status" aria-live="polite">{message}</p>}
      {backlog?.kind === "error" && <p class="notice notice--wait" role="status">{`The tracker's backlog could not be read: ${backlog.detail}`}</p>}
      {backlog?.kind === "ok" && backlog.truncated && <p class="notice notice--wait" role="status">{`Showing the first ${backlog.tickets.length} waiting tickets: the tracker holds more.`}</p>}
      {backlog?.kind === "ok" && backlog.stale && <p class="notice notice--wait" role="status">{`The tracker did not answer, so this backlog is from ${Math.max(1, Math.round(backlog.stale.age_ms / 60_000))} min ago: ${backlog.stale.detail}`}</p>}
    </>
  );
}

/**
 * Whether the line takes work now: a loop running here, or the platform's
 * fleet, unless a person stopped it; undefined before the shell is
 * read, so no card says "stopped" on a guess.
 */
export function lineTakesWork(shell: Shell | null): boolean | undefined {
  if (!shell?.line) return undefined;
  return shell.line.running && shell.line.state !== "paused";
}

/** On the hosted platform: a project's floor lives under /o/<org>/p/<project>/, and its /api/me names no organization. */
export const onPlatform = (me: Me | null, base: string = BASE): boolean => me?.platform_org !== undefined || base.startsWith("/o/");

/** The stations the Backlog view shows. */
const BACKLOG_STATIONS: readonly string[] = ["Backlog", "Planned"];

function FloorSubview({ view, state, now, canConfigure = false, allowed, paused = false }: { view: FloorViewId; state: FactoryState; now: number; canConfigure?: boolean; allowed?: Allowed; paused?: boolean }): JSX.Element {
  switch (view) {
    case "andon": return <AndonInboxView state={state} {...(allowed ? { allowed } : {})} paused={paused} />;
    case "dag": return <DagViewPanel state={state} />;
    case "timeline": return <TimelinePanel state={state} now={now} />;
    case "cost": return <CostPanel state={state} />;
    case "throughput": return <ThroughputPanel state={state} />;
    case "policy": return <PolicyPanel canConfigure={canConfigure} />;
    case "board":
    case "backlog": return <></>;
  }
}

export function FloorView({ feed, theme = "dark", onTheme = () => undefined, me = null, view: sub = "board", now = Date.now(), onReconnect, shell = null, onSearch, history = null, backlog = null, onShellChanged }: {
  feed: FloorFeed | null; theme?: ThemeChoice; onTheme?: (t: ThemeChoice) => void; me?: Me | null; view?: FloorViewId; now?: number; onReconnect?: () => void; shell?: Shell | null; onSearch?: () => void; history?: HistoryView | null;
  /** Re-reads the shell right after a line action, so the header shows the new state at once. */
  onShellChanged?: () => void;
  /** The backlog as first read; tests pass it, the live page reads it itself. */
  backlog?: BacklogResult | null;
}): JSX.Element {
  if (feed === null) {
    return (
      <>
        <Header view={null} theme={theme} onTheme={onTheme} />
        <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the floor"></div>
      </>
    );
  }
  // Nothing on this floor is the viewer's to see: say why and what would change that.
  if (feed.kind === "denied") return <EmptyScope roles={me?.roles ?? []} />;
  if (feed.view === null) return <p class="notice notice--wait" role="status">Connection lost. Reconnecting to the floor.</p>;
  const board = boardView(feed.view);
  // Every unit and its state, so the checklist is read again when one moves.
  const unitStates = Object.entries(feed.view.units).map(([id, u]) => `${id}:${u.state}`).join(",");
  const allowed = me?.actions ?? NOTHING_ALLOWED;
  const stale = feed.kind === "live" && isStale(feed.receivedAt, now);
  // Controls act on what the viewer sees; a stale view is no basis for acting (§13.7 required states).
  const paused = feed.kind !== "live" || stale;
  const hasControls = Object.values(allowed).some(Boolean);
  const asOf = new Date(feed.receivedAt ?? 0).toLocaleTimeString();
  const line = feed.view.line;
  return (
    <>
      {feed.kind === "reconnecting" && (
        <p class="notice notice--wait" role="status">
          {`Connection lost. Showing the floor as of ${asOf}. Reconnecting.`}
          {hasControls && ` ${PAUSED_REASON}`}
          {onReconnect && <> <button type="button" class="action__button" onClick={onReconnect}>Reconnect now</button></>}
        </p>
      )}
      {stale && (
        <p class="notice notice--wait" role="status">
          {`The floor has not updated since ${asOf}. Showing it as of then.`}
          {hasControls && ` ${PAUSED_REASON}`}
          {onReconnect && <> <button type="button" class="action__button" onClick={onReconnect}>Reconnect now</button></>}
        </p>
      )}
      {line?.stopped && (
        <p class="notice notice--stop" role="status">{`The line was stopped by ${line.by ?? "a person"} at ${line.at ? new Date(line.at).toLocaleString() : "an unrecorded time"}. Start the line from the header to resume it.`}</p>
      )}
      <h1 class="visually-hidden">{sub === "board" ? "Floor" : `Floor: ${FLOOR_VIEWS.find(([id]) => id === sub)?.[1] ?? sub}`}</h1>
      <Header view={board} theme={theme} onTheme={onTheme} allowed={allowed} entry={me?.work_entry} proofCheck={me?.proof_check ?? ""} paused={paused} git={shell?.git ?? null} {...(onSearch ? { onSearch } : {})} project={shell?.project?.name ?? null} stopped={line?.stopped === true} {...(shell?.line ? { loop: shell.line } : {})} now={now} {...(onShellChanged ? { onLineChanged: onShellChanged } : {})} />
      {sub === "board" && <AgentSetupWhenNeeded needed={shell?.line?.state === "needs_agent" && line?.stopped !== true} canSetUp={allowed.configure === true} onDone={onShellChanged} />}
      {(shell?.policy?.pending || shell?.policy?.needs_pull) && <PolicyNotice policy={shell.policy} allowed={allowed} paused={paused} />}
      {/* On a Team Server, whoever sets it up sees what is left of the first run until it is done. */}
      {/* On the platform, the next step to whoever takes it, the Product Owner too, until the first change is certified. */}
      {sub === "board" && (onPlatform(me) ? (allowed.connect || allowed.configure || allowed.add_work) && <ProjectChecklist setsUp={allowed.connect === true || allowed.configure === true} refreshOn={unitStates} /> : (allowed.connect || allowed.configure) && <OnboardingChecklist hideWhenDone />)}
      {/* A project with nothing on its line yet can start from a description of the product. */}
      {/* With nothing on the line, or a plan to review or to read again (ADR-109). */}
      {sub === "board" && allowed.add_work && <DescribeProduct noWork={Object.keys(feed.view.units).length === 0} canApprove={allowed.send_backlog === true} planActive={Object.entries(feed.view.units).some(([id, u]) => isPlanUnit(id) && u.state !== "superseded" && u.state !== "released" && u.state !== "halted")} units={feed.view.units} />}
      <FloorTabs current={sub} needsPerson={andonInbox(feed.view, "oldest", "all").length} />
      {sub === "backlog" ? (
        // The Product Owner's home: what waits to be built and what is being planned, with Send to factory.
        <LiveBoard board={board} units={feed.view.units} allowed={allowed} paused={paused} backlog={backlog} proofCheck={me?.proof_check ?? ""} lineRunning={lineTakesWork(shell)} jobs={shell?.line?.jobs} only={BACKLOG_STATIONS} />
      ) : sub !== "board" ? <FloorSubview view={sub} state={feed.view} now={now} canConfigure={me?.actions?.configure === true} allowed={allowed} paused={paused} /> : (
        <>
          {/* Tracker entry is a sentence, not a control: it sits over the board it describes, not in the header. */}
          {me?.work_entry === "tracker" && <AddWork allowed={allowed} entry="tracker" paused={paused} hint />}
          <LiveBoard board={board} units={feed.view.units} allowed={allowed} paused={paused} backlog={backlog} proofCheck={me?.proof_check ?? ""} lineRunning={lineTakesWork(shell)} jobs={shell?.line?.jobs} />
          <div class="floor-bottom">
            <SignedStrip state={feed.view} history={history} />
          </div>
        </>
      )}
    </>
  );
}

export function App(): JSX.Element {
  const [me, setMe] = useState<Me | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [feed, setFeed] = useState<FloorFeed | null>(null);
  const [shell, setShell] = useState<Shell | null>(null);
  const [route, setRoute] = useState<Route>(() => routeOf(window.location.pathname));
  const [now, setNow] = useState(() => Date.now());
  const [connection, setConnection] = useState(0);
  // The viewer's choice; "system" until they pick a theme, and again when they pick System.
  const [theme, setTheme] = useState<ThemeChoice>(() => {
    const stored = storedTheme(window.localStorage);
    if (stored) document.documentElement.setAttribute("data-theme", stored);
    return stored ?? "system";
  });
  const onTheme = (t: ThemeChoice): void => {
    applyThemeChoice(t, document.documentElement, window.localStorage);
    setTheme(t);
  };
  // Every page names itself.
  useEffect(() => {
    document.title = titleFor(route);
  }, [route]);

  useEffect(() => {
    void fetchMe().then((r) => {
      if (r.kind === "signed_out") window.location.assign("/auth/login");
      else if (r.kind === "error") setProblem(r.detail);
      else {
        setMe(r.me);
        // `/` is the operator's floor; anyone else starts on their own view.
        const home = homeFor(r.me.roles);
        if (withinMount(window.location.pathname) === "/" && home !== "/") {
          window.history.replaceState(null, "", at(home));
          setRoute(routeOf(home));
        }
      }
    });
    const onPop = (): void => setRoute(routeOf(window.location.pathname));
    window.addEventListener("popstate", onPop);
    const tick = setInterval(() => setNow(Date.now()), STALE_CHECK_MS);
    return () => {
      window.removeEventListener("popstate", onPop);
      clearInterval(tick);
    };
  }, []);
  // The platform's own pages are no project's floor: no feed, no shell.
  const platformPage = me?.platform_root === true || me?.platform_org !== undefined;
  useEffect(() => (me && !me.setup_required && !me.server_setup && !platformPage ? subscribeFloor(setFeed) : undefined), [me, connection]);
  useEffect(() => {
    if (!me || me.setup_required || me.server_setup || platformPage) return;
    void fetchShell().then(setShell);
    // The line's loop and the git chip change without an event on the floor; re-read them now and then.
    const t = setInterval(() => void fetchShell().then(setShell), SHELL_REFRESH_MS);
    return () => clearInterval(t);
  }, [me]);
  // The strip's chain count comes from verified history, re-read when the floor has something new.
  const [history, setHistory] = useState<HistoryView | null>(null);
  const lastEvent = feed && feed.kind !== "denied" ? feed.view?.projection.last_event_id ?? null : null;
  useEffect(() => {
    // The platform's root and an organization's home have no history of their own.
    if (me && !me.platform_root && !me.platform_org && route.kind === "floor" && route.view === "board") void fetchHistory().then((h) => setHistory(h.kind === "ok" ? h.history : null));
  }, [me, route.kind, lastEvent]);
  const unitId = route.kind === "unit" ? route.id : undefined;
  const [unit, setUnit] = useState<UnitResult | null>(null);
  const [unitVersion, setUnitVersion] = useState(0);
  useEffect(() => setUnit(null), [unitId]);
  // Re-read the unit page whenever the floor records something new, not only on navigation.
  useEffect(() => {
    if (me && unitId) void fetchUnit(unitId).then(setUnit);
  }, [me, unitId, unitVersion, lastEvent]);
  // A building unit's transcript grows between events: re-read it now and then while it builds.
  const building = unit?.kind === "ok" && unit.detail.unit.state === "building";
  useEffect(() => {
    if (!building || !unitId) return;
    const t = setInterval(() => void fetchUnit(unitId).then(setUnit), UNIT_LIVE_REFRESH_MS);
    return () => clearInterval(t);
  }, [building, unitId]);

  const searchBox = useSearchShortcut();
  if (problem) return <p class="notice">{`The floor could not load: ${problem}.`}</p>;
  if (!me) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Signing in"></div>;
  const state = feed && feed.kind !== "denied" ? feed.view : null;
  // Every page with controls pauses them on the same condition as the board: a view that is not live (§13.7).
  const feedPaused = !feed || feed.kind !== "live" || isStale(feed.receivedAt, now);
  const frame = (children: JSX.Element): JSX.Element => (
    <Frame me={me} route={route} state={state} shell={shell}>
      {children}
      {searchBox.open && <SearchDialog onClose={searchBox.hide} />}
    </Frame>
  );
  const bar = <div class="topbar"><div class="topbar__end"><SearchButton onOpen={searchBox.show} platform={navigator.platform} /><ThemeSwitch theme={theme} onChoose={onTheme} /></div></div>;
  // A repository not set up yet has one screen; a first setup then walks Connections and Settings to the board.
  if (me.setup_required) return frame(<>{bar}<SetupPage /></>);
  // A Team Server with no project yet opens on its first run.
  if (me.server_setup || route.kind === "server_setup") return frame(<>{bar}<ServerSetupPage /></>);
  // The hosted platform's root, its admin console, and an organization's home.
  if (me.platform_root && withinMount(window.location.pathname) === "/admin") return <AdminConsole />;
  if (me.platform_root) return <OrgPicker />;
  if (me.platform_org) return <OrgHome me={me} />;
  const settingUp = new URLSearchParams(window.location.search).get("setup") === "1";
  switch (route.kind) {
    case "unit":
      return frame(
        <>
          {bar}
          {unit === null ? <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the unit"></div>
            : unit.kind === "ok" ? <UnitPage detail={unit.detail} title={state?.runs[unit.detail.run_id]?.title ?? null} units={state?.units ?? {}} allowed={me.actions ?? NOTHING_ALLOWED} me={me} paused={feedPaused} onChanged={() => setUnitVersion((v) => v + 1)} />
            : <p class="notice">{unit.kind === "missing" ? "There is no such unit on this floor." : unit.kind === "denied" ? "Your roles do not include this unit." : `The unit could not load: ${unit.detail}.`}</p>}
        </>,
      );
    case "persona": {
      const wait = <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading your view"></div>;
      const body = route.persona === "qa" ? <QaView me={me} /> : route.persona === "auditor" ? <AuditorViewPage />
        : !state ? (feed?.kind === "denied" ? <EmptyScope roles={me.roles} /> : wait)
        : route.persona === "requests" ? <RequesterView state={state} me={me} paused={feedPaused} />
        : route.persona === "engineer" ? <EngineerView state={state} />
        : route.persona === "reviewer" ? <ReviewerView state={state} />
        : <ManagerView state={state} />;
      return frame(<>{bar}{body}</>);
    }
    case "portfolio":
      return frame(<>{bar}<PortfolioPage /></>);
    case "team":
      return frame(<>{bar}<TeamPage /></>);
    case "connections":
      return frame(<>{bar}{me.actions?.connect ? <ConnectionsPage settingUp={settingUp} /> : <>{settingUp && <SetupSteps at="connections" />}<p class="notice">Your roles do not include Connections.</p></>}</>);
    case "settings":
      return frame(<>{bar}{settingUp && <SetupSteps at="settings" />}{me.actions?.configure ? <SettingsPage /> : <p class="notice">Your roles do not include Settings.</p>}</>);
    case "environment":
      return frame(<>{bar}{settingUp && <SetupSteps at="prove" />}{me.actions?.configure ? <EnvironmentPage settingUp={settingUp} /> : <p class="notice">Your roles do not include the environment.</p>}</>);
    case "page": {
      const def = pageNamed(route.id);
      if (!def) return frame(<>{bar}<p class="notice">There is nothing at this address on the floor.</p></>);
      if (me.views?.[def.view] !== true) return frame(<>{bar}<p class="notice">{def.denied}</p></>);
      return frame(<>{bar}<def.component params={route.params} me={me} /></>);
    }
    case "compliance":
      return frame(<>{bar}{me.actions?.configure ? <CompliancePage /> : <p class="notice">Your roles do not include compliance.</p>}</>);
    case "profile":
      return frame(<>{bar}<ProfilePage /></>);
    case "people":
      return frame(<>{bar}{me.actions?.manage_people ? <PeoplePage /> : <p class="notice">Your roles do not include Access &amp; roles.</p>}</>);
    case "history":
      return frame(<>{bar}<HistoryPage /></>);
    case "record":
      return frame(<>{bar}<RecordPage id={route.id} me={me} /></>);
    case "ticket": case "epic": {
      // Reading a waiting ticket is sending it (target_backlog, ADR-078); the server refuses it again to a role that may not.
      if (!me.actions?.send_backlog) return frame(<>{bar}<p class="notice">Your roles do not include the backlog.</p></>);
      const codeView = me.views?.git === true;
      return frame(<>{bar}{route.kind === "ticket"
        ? <TicketPage ticketKey={route.key} units={state?.units ?? {}} maySend={!feedPaused} codeView={codeView} />
        : <EpicPage epicKey={route.key} maySend={!feedPaused} codeView={codeView} jobs={shell?.line?.jobs} />}</>);
    }
    case "git":
      return frame(<>{bar}<GitPage now={now} project={shell?.project?.name ?? null} /></>);
    case "agents":
      return frame(<>{bar}<AgentSetupWhenNeeded needed={shell?.line?.state === "needs_agent"} canSetUp={me.actions?.configure === true} onDone={() => void fetchShell().then(setShell)} />{state ? <AgentsPage state={state} /> : <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading agents"></div>}</>);
    case "floor":
      return frame(<FloorView feed={feed} theme={theme} onTheme={onTheme} me={me} view={route.view} now={now} shell={shell} onSearch={searchBox.show} history={history} onReconnect={() => setConnection((c) => c + 1)} onShellChanged={() => void fetchShell().then(setShell)} />);
    default:
      return frame(<>{bar}<p class="notice">There is nothing at this address on the floor.</p></>);
  }
}
