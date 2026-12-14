// What is left between a new project and its first certified change:
// a list each step of which is done by a recorded fact, names who does it, and
// links to the page that does it. The organization's steps come from what its
// home already loads; the project's from /api/onboarding.

import { Fragment, type JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchProjectChecklist, type ProjectChecklistView } from "../api.ts";
import { Link } from "./Link.tsx";

export interface ListedStep {
  readonly id: string;
  readonly done: boolean;
  readonly label: string;
  readonly href: string;
  readonly who: string;
  readonly optional?: boolean;
  /** An address outside the project's own pages (the organization's); a plain link, not the router's. */
  readonly external?: boolean;
}

/** Whole minutes between two instants, or null when either is absent. */
export function minutesBetween(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 60_000) : null;
}

// While setup is unfinished, how often the board's checklist is read again for a step no unit's move shows.
const CHECKLIST_POLL_MS = 20_000;

const stepLink = (s: ListedStep): JSX.Element => (s.external ? <a href={s.href}>{s.label}</a> : <Link href={s.href}>{s.label}</Link>);

/**
 * Every step, the one to take now marked with who takes it. In an `ordered`
 * list (a project's, each step resting on the one before) a required step
 * behind it cannot be taken yet: it is said quietly, under Later, with no
 * link; an optional one can be taken any time and keeps its link.
 */
function StepList({ steps, ordered = false }: { steps: readonly ListedStep[]; ordered?: boolean }): JSX.Element {
  // The step to take now, said as such, so a person new to the product knows where they are.
  const next = steps.find((s) => !s.done && s.optional !== true)?.id;
  const at = steps.findIndex((s) => s.id === next);
  const later = (s: ListedStep, i: number): boolean => ordered && next !== undefined && i > at && !s.done && s.optional !== true;
  const firstLater = steps.findIndex(later);
  return (
    <ol class="onboarding__steps">
      {steps.map((s, i) => later(s, i) ? (
        <Fragment key={s.id}>
          {i === firstLater && <li class="onboarding__later" aria-hidden="true">Later</li>}
          <li class="onboarding__step onboarding__step--later">
            <span aria-hidden="true">○</span>
            <span>{s.label}</span>
            <span class="visually-hidden"> (later)</span>
          </li>
        </Fragment>
      ) : (
        <li key={s.id} class={s.done ? "onboarding__step onboarding__step--done" : s.id === next ? "onboarding__step onboarding__step--next" : "onboarding__step"} {...(s.id === next ? { "aria-current": "step" as const } : {})}>
          <span aria-hidden="true">{s.done ? "✓" : s.id === next ? "→" : "○"}</span>
          {s.done ? <span>{s.label}</span> : stepLink(s)}
          <span class="muted">{` ${s.optional ? "(optional) " : ""}${s.done ? "" : `· ${s.who}`}`}</span>
          <span class="visually-hidden">{s.done ? " (done)" : " (to do)"}</span>
        </li>
      ))}
    </ol>
  );
}

export function ChecklistPanel({ title, steps, note }: { title: string; steps: readonly ListedStep[]; note?: string | null }): JSX.Element | null {
  const left = steps.filter((s) => !s.done && s.optional !== true).length;
  const done = steps.filter((s) => s.done).length;
  return (
    <section class="panel onboarding" aria-labelledby={`onboarding-${title.replace(/\W+/g, "-").toLowerCase()}`}>
      <header class="connection__head">
        <h2 id={`onboarding-${title.replace(/\W+/g, "-").toLowerCase()}`}>{title}</h2>
        <span class="chip">{left === 0 ? "All done" : `${done} of ${steps.length} done`}</span>
      </header>
      {note && <p class="muted">{note}</p>}
      <StepList steps={steps} />
    </section>
  );
}

/**
 * The checklist on a project's board: one line, the step to take now
 * with who takes it and how far along the required steps are, every step
 * behind Show all, so the board stays the first thing seen.
 */
export function NextStepPanel({ steps }: { steps: readonly ListedStep[] }): JSX.Element | null {
  const required = steps.filter((s) => s.optional !== true);
  const next = required.find((s) => !s.done);
  if (!next) return null;
  return (
    <section class="panel onboarding onboarding--next" aria-labelledby="onboarding-getting-started">
      <p class="onboarding__line">
        <strong id="onboarding-getting-started">Getting started</strong>
        <span class="chip">{`${required.filter((s) => s.done).length} of ${required.length} done`}</span>
        <span class="onboarding__now"><span class="muted">Next: </span>{stepLink(next)}<span class="muted">{` · ${next.who}`}</span></span>
      </p>
      <details class="onboarding__all">
        <summary>Show all steps</summary>
        <StepList steps={steps} ordered />
      </details>
    </section>
  );
}

/** The finished checklist as one line of what setup rests on; the steps reopen on demand, so nothing is stored (ADR-051). */
export function SetupSummary({ line, steps, links = [], note = null }: { line: string; steps: readonly ListedStep[]; links?: readonly { readonly label: string; readonly href: string; readonly external?: boolean }[]; note?: string | null }): JSX.Element {
  return (
    <details class="panel setup-summary">
      <summary>
        <span>{line}</span>
        <span class="muted setup-summary__action">Show setup steps</span>
      </summary>
      <ChecklistPanel title="Setup steps" steps={steps} note={note} />
      {links.length > 0 && (
        <p class="setup-summary__links">
          {links.map((l) => (l.external ? <a key={l.href} href={l.href}>{l.label}</a> : <Link key={l.href} href={l.href}>{l.label}</Link>))}
        </p>
      )}
    </details>
  );
}

const READY_PHRASES: Readonly<Record<string, string>> = {
  tracker: "tracker connected",
  no_tracker: "no tracker yet",
  agent_key: "agent key saved",
  agent: "agent chosen",
  first_ticket: "first ticket sent",
  first_certified: "first change certified",
  describe: "product described",
  approve: "plan approved",
  merge_first: "first change merged",
  checks: "checks applied",
};

/**
 * A project's checklist. On the board, while its first
 * change is not certified: the step to take now, to whoever may take it or
 * sets the project up. Once one is, the board shows nothing of it, even if a
 * step later goes undone (the line's own notices say what is wrong then), and
 * Settings shows what setup rests on, with the time the first change took.
 * `initial` lets tests render it.
 */
export function ProjectChecklist({ initial = null, place = "board", setsUp = false, refreshOn = "" }: { initial?: ProjectChecklistView | null; place?: "board" | "settings"; /** The viewer connects or configures the project: shown the next step whoever takes it. */ setsUp?: boolean; /** Changes whenever the board's units do: the checklist is read again then. */ refreshOn?: string }): JSX.Element | null {
  const [view, setView] = useState<ProjectChecklistView | null>(initial);
  const settledNow = view !== null && (view.first_certified_at !== null || view.steps.every((s) => s.done || s.optional === true));
  useEffect(() => {
    if (initial) return;
    void fetchProjectChecklist().then((r) => { if (r.ok) setView(r.body); });
  }, [refreshOn]);
  // A step done with no unit moving (a plan discarded, a key saved elsewhere) shows within a poll while setup is unfinished.
  useEffect(() => {
    if (initial || settledNow) return undefined;
    const t = setInterval(() => void fetchProjectChecklist().then((r) => { if (r.ok) setView(r.body); }), CHECKLIST_POLL_MS);
    return () => clearInterval(t);
  }, [settledNow]);
  if (!view) return null;
  const complete = view.steps.every((s) => s.done || s.optional === true);
  const settled = complete || view.first_certified_at !== null;
  if (place === "settings") {
    if (!settled) return null;
    const took = minutesBetween(view.first_ticket_at, view.first_certified_at);
    const note = took !== null ? `The first change was certified ${took} minute${took === 1 ? "" : "s"} after its ticket was sent.` : null;
    const line = `Ready: ${view.steps.filter((s) => s.done).map((s) => READY_PHRASES[s.id] ?? s.label).join(", ")}`;
    return <SetupSummary line={line} steps={view.steps} note={note} links={[{ label: "Connections", href: "/connections" }]} />;
  }
  if (settled) return null;
  const next = view.steps.find((s) => !s.done && s.optional !== true);
  if (!next || !(setsUp || next.yours === true)) return null;
  return <NextStepPanel steps={view.steps} />;
}

/** What an organization's home has facts for: GitHub connected, a delivery role held, a project added. */
export function orgSteps(f: { readonly githubAvailable: boolean; readonly githubConnected: boolean; readonly deliveryRoleHeld: boolean; readonly projects: readonly { readonly slug: string }[]; readonly org: string; readonly admin: boolean }): ListedStep[] {
  const first = f.projects[0];
  return [
    // GitHub is one way in; a project kept on terafactory needs none (ADR-108).
    ...(f.githubAvailable ? [{ id: "github", done: f.githubConnected || f.projects.length > 0, label: "Connect GitHub (an organization, your own account or a token), or keep a project on terafactory", href: `/o/${f.org}/`, who: "an Admin", external: true }] : []),
    { id: "role", done: f.deliveryRoleHeld, label: "Give someone the Engineering Lead role, who sets projects up", href: `/o/${f.org}/people`, who: "an Admin", external: true },
    { id: "project", done: f.projects.length > 0, label: "Add a project: from GitHub, or kept on terafactory", href: `/o/${f.org}/`, who: "an Admin", external: true },
    { id: "project_setup", done: false, label: first ? `Set ${first.slug} up: its tracker, an agent's key and the agent` : "Then set the project up: its tracker, an agent's key and the agent", href: first ? `/o/${f.org}/p/${first.slug}/?setup=1` : `/o/${f.org}/`, who: "an Engineering Lead", external: true },
  ];
}
