// The floor's page registry (ADR-121): pages the open client does not know are
// registered by a module the build adds (floor-client/src/extension/index.ts),
// and routes, titles and navigation read them from here. The server still
// authorizes every call; `view` only decides what the page offers.

import type { JSX } from "preact";
import type { GithubRepositoryView, Me, OrgGithubView, OrgView } from "./api.ts";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";
import type { IconName } from "./components/Icon.tsx";

export interface PageDef<P = Readonly<Record<string, string>>> {
  /** Names the page in a route; unique. */
  readonly id: string;
  /** The page's parameters when `path` is its address, else null. */
  readonly match: (path: string) => P | null;
  readonly path: (params: P) => string;
  readonly title: (params: P) => string;
  /** The `Me.views` key that opens it; without it the page says why it is closed. */
  readonly view: string;
  readonly denied: string;
  /** Pages of one group share a navigation entry. */
  readonly group: string;
  readonly component: (props: { readonly params: P; readonly me: Me }) => JSX.Element;
}

export interface NavDef {
  readonly group: string;
  readonly label: string;
  readonly icon: IconName;
  readonly href: string;
  /** The `Me.views` key that shows the entry. */
  readonly view: string;
}

/** Parameters as the router carries them; a page's own type is narrower, so it is erased on the way in. */
const pages: PageDef[] = [];
const nav: NavDef[] = [];

/** Adds a page and, once per group, its navigation entry; an id used twice is a bug. */
export function registerPage<P extends Readonly<Record<string, string>>>(def: PageDef<P>, entry?: NavDef): void {
  if (pages.some((p) => p.id === def.id)) throw new Error(`page ${def.id} is registered twice`);
  pages.push(def as unknown as PageDef);
  if (entry) nav.push(entry);
}

export const pageNamed = (id: string): PageDef | undefined => pages.find((p) => p.id === id);

/** The registered page at `path` with its parameters, or null. */
export function pageAt(path: string): { readonly id: string; readonly params: Readonly<Record<string, string>> } | null {
  for (const p of pages) {
    const params = p.match(path);
    if (params) return { id: p.id, params };
  }
  return null;
}

/** The navigation entries registered pages add, in registration order. */
export const navEntries = (): readonly NavDef[] => nav;

/** The end-of-run report of a unit, as its page shows it. */
export type ReportInfo = NonNullable<UnitDetail["sections"]["report"]["report"]>;

/** Where on the unit page's report a registered section sits: after the criteria, or after the drafted documents. */
export type ReportSlot = "criteria" | "documents";
export type ReportSection = (report: ReportInfo) => JSX.Element | null;
const sections: { readonly slot: ReportSlot; readonly render: ReportSection }[] = [];

/** Adds a section to the unit page's end-of-run report. */
export function registerReportSection(slot: ReportSlot, render: ReportSection): void {
  sections.push({ slot, render });
}

/** The registered sections of a slot, rendered for one report; each may render nothing. */
export const reportSections = (slot: ReportSlot, report: ReportInfo): readonly JSX.Element[] => sections.filter((s) => s.slot === slot).flatMap((s) => s.render(report) ?? []);

/** What a registered way of starting a project is given to draw its form. */
export interface StartFormProps {
  readonly org: string;
  readonly gh: OrgGithubView;
  readonly repos: readonly GithubRepositoryView[] | null;
  readonly onConnect: () => void;
  readonly onReread: () => void;
}

/** A way to start a project beyond the open ones (an idea, a repository): what it is, what it needs, its steps with their state and its form. */
export interface StartPathDef {
  readonly id: string;
  readonly title: string;
  readonly what: string;
  readonly needs: string;
  readonly steps: (view: Pick<OrgView, "projects" | "agent_key_saved">, gh: Pick<OrgGithubView, "connections">) => readonly { readonly label: string; readonly done: boolean }[];
  readonly form: (props: StartFormProps) => JSX.Element;
}

const startPaths: StartPathDef[] = [];

/** Adds a way to start a project, listed after the open ones; an id used twice is a bug. */
export function registerStartPath(def: StartPathDef): void {
  if (startPaths.some((p) => p.id === def.id)) throw new Error(`start path ${def.id} is registered twice`);
  startPaths.push(def);
}

export const registeredStartPaths = (): readonly StartPathDef[] => startPaths;

/** Forgets every registration; tests only, so each starts from the open client. */
export function clearPages(): void {
  pages.length = 0;
  nav.length = 0;
  sections.length = 0;
  startPaths.length = 0;
}
