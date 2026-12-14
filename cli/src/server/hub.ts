// The Team Server's one floor over several projects (design.md
// §11.10): one sign-in shared by every project, a floor handler per
// project over its own repository, line and records, and the project a
// request is for chosen by the tera_project cookie. Which projects a person
// may open is decided here, on the server, from the project's team and the
// person's teams (ADR-048); the project's own handler then authorizes as
// always.

import type { IncomingMessage, ServerResponse } from "node:http";
import { localBanner, type FloorAuth, type Identity } from "../floor/auth.ts";
import { anyRoleGrants } from "../floor/authz.ts";
import { isAppRoute, defaultClientDir, serveAsset, servePage } from "../floor/static.ts";

export const PROJECT_COOKIE = "tera_project";

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

export interface HubProject {
  readonly name: string;
  readonly team?: string;
  /** The project's floor; absent while it is not set up or its config cannot be read. */
  readonly handler?: Handler;
  readonly detail?: string;
}

export interface HubOptions {
  readonly auth: FloorAuth;
  readonly projects: () => readonly HubProject[];
  /** Adds a repository as a project (clone, line, floor); absent on a server that cannot. */
  readonly addProject?: (input: { readonly repo: string; readonly name?: string; readonly team?: string }, who: Identity) => Promise<HubProject>;
  /** The server's own routes (/api/server/*: the first run); true when one answered. */
  readonly serverRoutes?: (req: IncomingMessage, res: ServerResponse, url: URL, who: Identity | undefined) => Promise<boolean>;
  /** The floor client, served by the hub itself while no project is set up; the package's by default. */
  readonly clientDir?: string;
}

function cookieOf(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Whether `who` may open `project`: one with no team is open to everyone signed in, else only to its team's members. */
export function mayOpen(project: Pick<HubProject, "team">, who: Pick<Identity, "teams">): boolean {
  return project.team === undefined || (who.teams ?? []).includes(project.team);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    // A project is a URL and two names.
    if (body.length > 8192) return null;
  }
  try {
    const v = JSON.parse(body) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // Not JSON: refused as a bad request below.
    return null;
  }
}

/** The hub's request handler. */
export function createHub(opts: HubOptions): Handler {
  return (req, res) => {
    void route(req, res).catch((e: unknown) => {
      if (!res.headersSent) json(res, 500, { ok: false, failure_mode: "floor.internal_error", detail: e instanceof Error ? e.message : String(e) });
    });
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://floor.local");
    const all = opts.projects();
    const ready = all.filter((p) => p.handler);
    // Sign-in is the server's, shared by every project.
    if (await opts.auth.handle(req, res, url)) return;
    await opts.auth.revalidate(req);
    const who = opts.auth.identify(req);
    if (opts.serverRoutes && (await opts.serverRoutes(req, res, url, who))) return;
    // Open to its team, or to someone given roles on that project alone.
    const open = who ? all.filter((p) => mayOpen(p, who) || (opts.auth.identify(req, p.name)?.roles.length ?? 0) > who.roles.length) : [];
    if (url.pathname === "/api/projects") {
      if (!who) return json(res, 401, { ok: false, failure_mode: "floor.unauthenticated", detail: "sign in at /auth/login" });
      if (req.method === "GET") {
        const current = chosen(req, open)?.name ?? null;
        return json(res, 200, { current, projects: open.map((p) => ({ name: p.name, ...(p.team ? { team: p.team } : {}), ready: p.handler !== undefined, ...(p.detail ? { detail: p.detail } : {}) })), can_add: opts.addProject !== undefined && anyRoleGrants("configure_connections", who.roles, {}) });
      }
      if (req.method === "POST") {
        if (!opts.addProject) return json(res, 404, { ok: false, failure_mode: "floor.not_found", detail: "this server cannot add projects" });
        if (!anyRoleGrants("configure_connections", who.roles, {})) return json(res, 403, { ok: false, failure_mode: "authz.denied", detail: `${who.id} may not add projects (configure_connections)` });
        const body = await readBody(req);
        if (!body || typeof body["repo"] !== "string" || body["repo"].trim() === "") return json(res, 400, { ok: false, failure_mode: "floor.bad_request", detail: "a project takes repo (its clone URL), and optionally name and team" });
        try {
          const added = await opts.addProject({ repo: body["repo"].trim(), ...(typeof body["name"] === "string" && body["name"].trim() ? { name: body["name"].trim() } : {}), ...(typeof body["team"] === "string" && body["team"].trim() ? { team: body["team"].trim() } : {}) }, who);
          return json(res, 202, { ok: true, outcome: "project_added", units: [], project: { name: added.name, ready: added.handler !== undefined, ...(added.detail ? { detail: added.detail } : {}) } });
        } catch (e) {
          const mode = (e as { failure_mode?: string }).failure_mode ?? "server.project_failed";
          return json(res, 409, { ok: false, failure_mode: mode, detail: e instanceof Error ? e.message : String(e) });
        }
      }
      return json(res, 404, { ok: false, failure_mode: "floor.not_found", detail: `no route ${req.method} ${url.pathname}` });
    }
    // Sign-in, assets and pages are the same in every project: the first project that is set up serves them before anyone is known.
    // Nothing to serve yet (none added, or none could be checked out): the server's first run.
    if (ready.length === 0) return firstRun(req, res, url, who);
    const target = who ? chosen(req, open.filter((p) => p.handler)) : ready[0];
    if (!target?.handler) {
      if (who && url.pathname.startsWith("/api/")) return json(res, 403, { ok: false, failure_mode: "authz.denied", detail: open.length === 0 ? `no project on this server is open to ${who.id}` : "no project you may open is set up yet" });
      return ready[0]!.handler!(req, res);
    }
    return target.handler(req, res);
  }

  /**
   * No project is set up yet: the hub serves the floor client and
   * answers who is signed in with `server_setup`, so the page opens on the
   * server's first run; every other API waits for a project.
   */
  function firstRun(req: IncomingMessage, res: ServerResponse, url: URL, who: Identity | undefined): void {
    const clientDir = opts.clientDir ?? defaultClientDir();
    if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true });
    if (req.method === "GET" && serveAsset(res, url.pathname, clientDir, req)) return;
    if (req.method === "GET" && isAppRoute(url.pathname)) {
      if (!who) {
        res.writeHead(302, { location: "/auth/login", "cache-control": "no-store" });
        res.end();
        return;
      }
      return servePage(res, clientDir);
    }
    if (!who) return json(res, 401, { ok: false, failure_mode: "floor.unauthenticated", detail: "sign in at /auth/login" });
    if (req.method === "GET" && url.pathname === "/api/me") {
      return json(res, 200, {
        id: who.id, roles: who.roles, provider: opts.auth.provider, ...(who.display_name ? { display_name: who.display_name } : {}), server_setup: true,
        ...(opts.auth.setupCodeRequired ? { banner: localBanner(who, true, true).text } : {}),
        actions: { stop_unit: false, stop_line: false, recover: false, add_work: false, connect: anyRoleGrants("configure_connections", who.roles, {}), configure: anyRoleGrants("configure_policy", who.roles, {}) },
      });
    }
    return json(res, 503, { ok: false, failure_mode: "server.no_project", detail: "no project on this server is set up yet" });
  }

  /** The project the request's cookie names, when the person may open it; else their first. */
  function chosen<T extends HubProject>(req: IncomingMessage, open: readonly T[]): T | undefined {
    const wanted = cookieOf(req, PROJECT_COOKIE);
    return open.find((p) => p.name === wanted) ?? open[0];
  }
}
