// The floor's routes (docs/design.md §13.7): stable deep links, all served
// the same page by the server (cli/src/floor/static.ts APP_ROUTES). Moving
// between them keeps the live feed open, so the history API is used rather
// than a page load.

import { at, withinMount } from "./base.ts";
import { pageAt, pageNamed } from "./pages.ts";
import { FLOOR_VIEWS, type FloorViewId } from "./views.ts";

/** Role view paths under /views/ (the leads' view is the floor at /). */
export const PERSONA_PATHS = ["requests", "engineer", "reviewer", "qa", "executive", "auditor"] as const;
/** Paths named after the roles before ADR-078, still followed. */
const EARLIER_PATHS: Readonly<Record<string, PersonaView>> = { requester: "requests", manager: "executive" };
export type PersonaView = (typeof PERSONA_PATHS)[number];

export type Route =
  | { readonly kind: "floor"; readonly view: FloorViewId }
  | { readonly kind: "git" }
  | { readonly kind: "agents" }
  | { readonly kind: "history" }
  | { readonly kind: "portfolio" }
  | { readonly kind: "team" }
  | { readonly kind: "connections" }
  | { readonly kind: "settings" }
  | { readonly kind: "environment" }
  | { readonly kind: "page"; readonly id: string; readonly params: Readonly<Record<string, string>> }
  | { readonly kind: "compliance" }
  | { readonly kind: "people" }
  | { readonly kind: "profile" }
  | { readonly kind: "server_setup" }
  | { readonly kind: "persona"; readonly persona: PersonaView }
  | { readonly kind: "unit"; readonly id: string }
  | { readonly kind: "ticket"; readonly key: string }
  | { readonly kind: "epic"; readonly key: string }
  | { readonly kind: "record"; readonly id: string }
  | { readonly kind: "missing" };

export function routeOf(mounted: string): Route {
  const path = withinMount(mounted);
  if (path === "/" || path === "") return { kind: "floor", view: "board" };
  const floor = /^\/floor\/([a-z]+)$/.exec(path)?.[1];
  if (floor) return FLOOR_VIEWS.some(([id]) => id === floor) ? { kind: "floor", view: floor as FloorViewId } : { kind: "missing" };
  if (path === "/git") return { kind: "git" };
  if (path === "/agents") return { kind: "agents" };
  if (path === "/history") return { kind: "history" };
  if (path === "/portfolio") return { kind: "portfolio" };
  if (path === "/team") return { kind: "team" };
  if (path === "/connections") return { kind: "connections" };
  if (path === "/settings") return { kind: "settings" };
  if (path === "/environment") return { kind: "environment" };
  if (path === "/compliance") return { kind: "compliance" };
  if (path === "/people") return { kind: "people" };
  if (path === "/profile") return { kind: "profile" };
  if (path === "/server-setup") return { kind: "server_setup" };
  const persona = /^\/views\/([a-z]+)$/.exec(path)?.[1];
  if (persona) {
    const view = EARLIER_PATHS[persona] ?? persona;
    return (PERSONA_PATHS as readonly string[]).includes(view) ? { kind: "persona", persona: view as PersonaView } : { kind: "missing" };
  }
  const unit = /^\/units\/([^/]+)$/.exec(path)?.[1];
  if (unit) return { kind: "unit", id: decodeURIComponent(unit) };
  const ticket = /^\/tickets\/([^/]+)$/.exec(path)?.[1];
  if (ticket) return { kind: "ticket", key: decodeURIComponent(ticket) };
  const epic = /^\/epics\/([^/]+)$/.exec(path)?.[1];
  if (epic) return { kind: "epic", key: decodeURIComponent(epic) };
  const record = /^\/records\/([^/]+)$/.exec(path)?.[1];
  if (record) return { kind: "record", id: decodeURIComponent(record) };
  const page = pageAt(path);
  return page ? { kind: "page", ...page } : { kind: "missing" };
}

export function pathOf(route: Route): string {
  switch (route.kind) {
    case "floor": return route.view === "board" ? "/" : `/floor/${route.view}`;
    case "unit": return `/units/${encodeURIComponent(route.id)}`;
    case "record": return `/records/${encodeURIComponent(route.id)}`;
    case "ticket": return `/tickets/${encodeURIComponent(route.key)}`;
    case "epic": return `/epics/${encodeURIComponent(route.key)}`;
    case "missing": return "/";
    case "persona": return `/views/${route.persona}`;
    case "page": return pageNamed(route.id)?.path(route.params) ?? "/";
    default: return `/${route.kind}`;
  }
}

/** Follows an in-app link without a page load; a modified click (new tab, new window) is left to the browser. */
export function navigate(e: MouseEvent, href: string): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  window.history.pushState(null, "", at(href));
  window.dispatchEvent(new PopStateEvent("popstate"));
}

const PERSONA_TITLE: Readonly<Record<PersonaView, string>> = { requests: "Your requests", engineer: "Your units", reviewer: "Review", qa: "QA sign-off", executive: "Throughput and cost", auditor: "Audit" };

/** The document title for a route, so every page names itself (WCAG 2.4.2). */
export function titleFor(route: Route): string {
  const page = route.kind === "floor" ? (route.view === "board" ? "Floor" : `Floor: ${FLOOR_VIEWS.find(([id]) => id === route.view)?.[1] ?? route.view}`)
    : route.kind === "git" ? "Git" : route.kind === "agents" ? "Agents" : route.kind === "history" ? "Signed history" : route.kind === "portfolio" ? "Portfolio" : route.kind === "team" ? "Team"
    : route.kind === "connections" ? "Connections" : route.kind === "settings" ? "Settings" : route.kind === "environment" ? "Environment" : route.kind === "page" ? (pageNamed(route.id)?.title(route.params) ?? "Not found") : route.kind === "people" ? "People" : route.kind === "profile" ? "Your notifications" : route.kind === "server_setup" ? "Set up this server" : route.kind === "persona" ? PERSONA_TITLE[route.persona]
    : route.kind === "unit" ? `Unit ${route.id}` : route.kind === "record" ? `Record ${route.id}` : route.kind === "ticket" ? `Story ${route.key}` : route.kind === "epic" ? `Epic ${route.key}` : "Not found";
  return `${page} · terafactory floor`;
}
