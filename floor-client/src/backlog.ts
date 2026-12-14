// The Backlog tab's view model: pure functions from the
// tracker's waiting tickets to what the list draws — whether each is ready to
// send, the quick views and their counts, the groups by epic, sprint or type,
// the order within them, and the view's place in the URL. No DOM, so every
// rule is tested directly.

import type { AvailableTicket } from "./api.ts";

/** A kind of staged work as the backlog draws it, registered by the extension that raises it; the open client registers none. */
export interface WorkGrouping {
  /** What the grouping is called on the Group control. */
  readonly label: string;
  /** The group a ticket of this kind sits in; `rank` orders groups, and tickets of an `ordered` group are listed by `order`. */
  group(t: AvailableTicket): { readonly id: string; readonly title: string; readonly note?: string; readonly rank: readonly (string | number)[]; readonly ordered?: boolean };
  order?(t: AvailableTicket): number;
  /** A chip on the ticket's row. */
  chip?(t: AvailableTicket): string | null;
}

const workGroupings = new Map<string, WorkGrouping>();

export function registerWorkGrouping(kind: string, grouping: WorkGrouping): void {
  workGroupings.set(kind, grouping);
}

const groupingOf = (t: AvailableTicket): WorkGrouping | undefined => (t.work ? workGroupings.get(t.work.kind) : undefined);

/** The words for the staged-work grouping: the first registered grouping's label. */
export const workLabel = (): string => [...workGroupings.values()][0]?.label ?? "Work";

/** The chip a ticket's staged work gives its row; none when no registered grouping has one. */
export const workChip = (t: AvailableTicket): string | null => groupingOf(t)?.chip?.(t) ?? null;

export type BacklogGroup = "work" | "epic" | "sprint" | "type" | "none";
export type BacklogQuick = "all" | "sprint" | "bugs" | "ready" | "blocked";
export type BacklogSort = "priority" | "updated" | "key";

export interface BacklogQuery {
  readonly q: string;
  readonly quick: BacklogQuick;
  readonly group: BacklogGroup;
  readonly sort: BacklogSort;
}

export const DEFAULT_QUERY: BacklogQuery = { q: "", quick: "all", group: "epic", sort: "priority" };

/**
 * Whether a ticket can be sent as it is: it states its criteria (ready), its
 * criteria are drafted when it is sent, it says too little to draft from,
 * another ticket still blocks it, its draft fell short and a person finishes
 * it, or the next pass takes it already.
 */
export type Readiness = "ready" | "needs_criteria" | "thin" | "blocked" | "finish" | "queued" | "review";

// Shorter than this, a description gives a drafting agent too little to write criteria from.
const THIN_DESCRIPTION_CHARS = 60;

export function readiness(t: AvailableTicket): Readiness {
  if (t.ready) return "queued";
  // Sent with its plan when the plan is approved, never alone before.
  if (t.in_review) return "review";
  if (t.draft?.kind === "failed") return "finish";
  if ((t.blocked_by ?? []).length > 0) return "blocked";
  if ((t.stated_criteria ?? 0) > 0) return "ready";
  return (t.description ?? "").trim().length < THIN_DESCRIPTION_CHARS ? "thin" : "needs_criteria";
}

export const READINESS_WORDS: Readonly<Record<Readiness, string>> = {
  ready: "Ready",
  needs_criteria: "Criteria drafted on send",
  thin: "Little to go on",
  blocked: "Blocked",
  finish: "Criteria need a person",
  queued: "Next pass takes it",
  review: "In the plan to review",
};

/** Sent together with others only when nothing stands in its way; one ticket can still be sent alone whatever its readiness. */
export function sendsInBulk(t: AvailableTicket): boolean {
  const r = readiness(t);
  return r === "ready" || r === "needs_criteria" || r === "thin";
}

const QUICK_TEST: Readonly<Record<BacklogQuick, (t: AvailableTicket) => boolean>> = {
  all: () => true,
  sprint: (t) => t.sprint?.state === "active",
  bugs: (t) => t.type?.kind === "bug",
  ready: (t) => readiness(t) === "ready",
  blocked: (t) => readiness(t) === "blocked",
};

export const QUICK_VIEWS: readonly { readonly id: BacklogQuick; readonly label: string }[] = [
  { id: "all", label: "All" }, { id: "sprint", label: "Current sprint" }, { id: "bugs", label: "Bugs" }, { id: "ready", label: "Ready" }, { id: "blocked", label: "Blocked" },
];

/** A ticket matches the search when every word is in its key, title, epic, sprint or labels. */
function matches(t: AvailableTicket, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [t.key, t.title, t.epic?.title ?? "", t.epic?.key ?? "", t.sprint?.name ?? "", ...t.labels].join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** How many tickets each quick view holds under the search, so a view that is empty says so before it is chosen. */
export function quickCounts(tickets: readonly AvailableTicket[], q: string): Readonly<Record<BacklogQuick, number>> {
  const found = tickets.filter((t) => matches(t, q));
  return Object.fromEntries(QUICK_VIEWS.map(({ id }) => [id, found.filter(QUICK_TEST[id]).length])) as Record<BacklogQuick, number>;
}

/** Whether any ticket carries what a group needs; a tracker that says no sprints offers no sprint grouping. */
export function groupsOffered(tickets: readonly AvailableTicket[]): readonly BacklogGroup[] {
  return (["work", "epic", "sprint", "type", "none"] as const).filter((g) => g === "none" || tickets.some((t) => (g === "work" ? t.work : g === "epic" ? t.epic : g === "sprint" ? t.sprint : t.type) !== undefined));
}

/** The grouping a backlog opens with when its URL names none: by modernisation work where the factory raised any (ADR-104 §6), else by epic. */
export const openingGroup = (offered: readonly BacklogGroup[]): BacklogGroup => (offered.includes("work") ? "work" : DEFAULT_QUERY.group);

export interface BacklogGroupView {
  readonly id: string;
  readonly title: string;
  /** The group's own key and link in the tracker (an epic), when it has one. */
  readonly key?: string;
  readonly url?: string | null;
  /** What it says beside the title: a sprint's state. */
  readonly note?: string;
  readonly tickets: readonly AvailableTicket[];
  /** How many are ready, need criteria drafted, or are held, for the bar beside the title. */
  readonly mix: { readonly ready: number; readonly drafted: number; readonly held: number };
}

const byKey = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });
// Lower priority numbers come first (Symphony SPEC.md §8.2); a ticket with none after every one with a priority.
const byPriority = (a: AvailableTicket, b: AvailableTicket): number => (a.priority ?? Infinity) - (b.priority ?? Infinity) || byKey(a.key, b.key);
const SORTS: Readonly<Record<BacklogSort, (a: AvailableTicket, b: AvailableTicket) => number>> = {
  priority: byPriority,
  updated: (a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? "") || byKey(a.key, b.key),
  key: (a, b) => byKey(a.key, b.key),
};

const TYPE_ORDER = ["bug", "story", "task", "subtask", "epic"] as const;
const TYPE_TITLES: Readonly<Record<(typeof TYPE_ORDER)[number], string>> = { bug: "Bugs", story: "Stories", task: "Tasks", subtask: "Sub-tasks", epic: "Epics" };
const SPRINT_ORDER = { active: 0, future: 1, closed: 2 } as const;
const SPRINT_NOTE = { active: "Active", future: "Planned", closed: "Closed" } as const;

function mixOf(tickets: readonly AvailableTicket[]): BacklogGroupView["mix"] {
  const r = tickets.map(readiness);
  return { ready: r.filter((x) => x === "ready" || x === "queued").length, drafted: r.filter((x) => x === "needs_criteria" || x === "thin").length, held: r.filter((x) => x === "blocked" || x === "finish").length };
}

/** The tickets a query shows, grouped and in order; tickets in no group of the kind come last, under a group that says so. */
export function backlogGroups(tickets: readonly AvailableTicket[], query: BacklogQuery): readonly BacklogGroupView[] {
  const shown = tickets.filter((t) => matches(t, query.q) && QUICK_TEST[query.quick](t)).sort(SORTS[query.sort]);
  const groups = new Map<string, { title: string; key?: string; url?: string | null; note?: string; rank: readonly (string | number)[]; tickets: AvailableTicket[] }>();
  const add = (id: string, meta: () => Omit<NonNullable<ReturnType<typeof groups.get>>, "tickets">, t: AvailableTicket): void => {
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { ...meta(), tickets: [] }));
    g.tickets.push(t);
  };
  for (const t of shown) {
    if (query.group === "work") {
      // Each registered kind of staged work groups as it says, then the rest of the work.
      const g = groupingOf(t)?.group(t);
      if (g) add(g.id, () => ({ title: g.title, ...(g.note ? { note: g.note } : {}), rank: g.rank }), t);
      else add("maintenance", () => ({ title: "Maintenance", rank: [2] }), t);
    } else if (query.group === "none") add("all", () => ({ title: "All waiting tickets", rank: [0] }), t);
    else if (query.group === "epic") {
      if (t.epic) add(`epic:${t.epic.key}`, () => ({ title: t.epic!.title, key: t.epic!.key, url: t.epic!.url ?? null, rank: [0] }), t);
      else add("epic:", () => ({ title: "Not in an epic", rank: [1] }), t);
    } else if (query.group === "sprint") {
      if (t.sprint) add(`sprint:${t.sprint.id}`, () => ({ title: t.sprint!.name, note: SPRINT_NOTE[t.sprint!.state], rank: [SPRINT_ORDER[t.sprint!.state], t.sprint!.name] }), t);
      else add("sprint:", () => ({ title: "Not in a sprint", rank: [9] }), t);
    } else {
      const kind = t.type?.kind;
      if (kind) add(`type:${kind}`, () => ({ title: TYPE_TITLES[kind], rank: [TYPE_ORDER.indexOf(kind)] }), t);
      else add("type:", () => ({ title: "No type", rank: [9] }), t);
    }
  }
  // Epics in the order of their most urgent ticket, so the work that matters most is on top; sprints and types in their own order.
  // Equally urgent epics (none with a priority, as a plan's stories on the built-in kanban) keep their first ticket's place in the sort: by key, ascending.
  const firstRank = (g: { tickets: AvailableTicket[] }): number => Math.min(...g.tickets.map((t) => t.priority ?? Number.MAX_SAFE_INTEGER));
  return [...groups.entries()]
    .sort(([, a], [, b]) => {
      for (let i = 0; i < Math.max(a.rank.length, b.rank.length); i++) {
        const x = a.rank[i] ?? "", y = b.rank[i] ?? "";
        if (x !== y) return typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      }
      return query.group === "epic" ? firstRank(a) - firstRank(b) : 0;
    })
    // An ordered group's tickets are worked in order, whatever the sort: each is blocked by the one before.
    .map(([id, g]) => (g.tickets.some((t) => groupingOf(t)?.group(t).ordered) ? [id, { ...g, tickets: [...g.tickets].sort((a, b) => (groupingOf(a)?.order?.(a) ?? 0) - (groupingOf(b)?.order?.(b) ?? 0)) }] as const : [id, g] as const))
    .map(([id, g]) => ({ id, title: g.title, ...(g.key ? { key: g.key } : {}), ...(g.url !== undefined ? { url: g.url } : {}), ...(g.note ? { note: g.note } : {}), tickets: g.tickets, mix: mixOf(g.tickets) }));
}

/** The first `n` tickets in the backlog's own order, for the board's Backlog column. */
export function topOfBacklog(tickets: readonly AvailableTicket[], n: number): readonly AvailableTicket[] {
  return [...tickets].sort(byPriority).slice(0, n);
}

const QUICKS = new Set<string>(QUICK_VIEWS.map((v) => v.id));
const GROUPS = new Set<string>(["work", "epic", "sprint", "type", "none"]);
const SORT_IDS = new Set<string>(["priority", "updated", "key"]);

/** The view a URL's query names; anything unknown falls back to the default, so a shared link never breaks the page. */
export function queryFrom(search: string): BacklogQuery {
  const p = new URLSearchParams(search);
  const pick = <T extends string>(name: string, allowed: ReadonlySet<string>, fallback: T): T => {
    const v = p.get(name);
    return v !== null && allowed.has(v) ? (v as T) : fallback;
  };
  return { q: p.get("q") ?? "", quick: pick("view", QUICKS, DEFAULT_QUERY.quick), group: pick("group", GROUPS, DEFAULT_QUERY.group), sort: pick("sort", SORT_IDS, DEFAULT_QUERY.sort) };
}

/** The URL query for a view, naming only what differs from the default. */
export function querySearch(query: BacklogQuery): string {
  const p = new URLSearchParams();
  if (query.q.trim()) p.set("q", query.q.trim());
  if (query.quick !== DEFAULT_QUERY.quick) p.set("view", query.quick);
  if (query.group !== DEFAULT_QUERY.group) p.set("group", query.group);
  if (query.sort !== DEFAULT_QUERY.sort) p.set("sort", query.sort);
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** What the selection bar says about room to start them: how many start now and how many queue; null where the line has no worker queue. */
export function startsNowText(selected: number, free: number | undefined): string | null {
  if (free === undefined || selected === 0) return null;
  if (free === 0) return "No room to start more now: they queue for a worker";
  if (selected <= free) return selected === 1 ? "It can start now" : `All ${selected} can start now`;
  return `${free} can start now, the other ${selected - free} queue for a worker`;
}
