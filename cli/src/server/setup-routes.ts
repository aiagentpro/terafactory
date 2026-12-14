// The Team Server's guided first run (design.md §11.10): the
// checklist of what is left between the first sign-in and the first
// certified change, and the server-level steps a project's own floor cannot
// take: sign-in for the team (GitHub, or Google Workspace, Microsoft Entra
// ID or Okta from a preset) and the GitHub App the server works as. Every
// step is authorized here, on the server (ADR-048); each answer says what is
// done and links to the page that does the rest.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { FloorAuth, Identity } from "../floor/auth.ts";
import { anyRoleGrants } from "../floor/authz.ts";
import { githubAppConfigured } from "../adapters/github-app.ts";
import { readCredentials } from "../secrets/credential-store.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { readServerConfig, writeServerConfig } from "./server-config.ts";
import { FirstRunError, retireSetupCode, saveGithubApp, saveGithubSignIn, saveOidcSignIn } from "./first-run.ts";

// In the order a team takes them: the server's own steps, then the project's on its floor.
export const ONBOARDING_STEPS = ["sign_in", "git_host", "project", "project_set_up", "people", "agent", "tracker", "policy", "first_ticket", "first_certified"] as const;
export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingStep {
  readonly id: OnboardingStepId;
  readonly done: boolean;
  /** What doing it means, as the checklist shows it. */
  readonly label: string;
  /** The page that does it. */
  readonly href: string;
}

export interface Onboarding {
  readonly steps: readonly OnboardingStep[];
  /** When the first person signed in to this server, and when every step was first done: the first run's time (AC4). */
  readonly started_at: string | null;
  readonly finished_at: string | null;
}

export interface SetupProject {
  readonly name: string;
  readonly root: string;
}

export interface SetupDeps {
  readonly dataDir: string;
  readonly auth: FloorAuth;
  readonly env: NodeJS.ProcessEnv;
  readonly projects: () => readonly SetupProject[];
  readonly now: () => Date;
  /** Mints an installation token with the App the person entered; its account, or throws GitHub's reason. */
  readonly testGithubApp: (env: NodeJS.ProcessEnv) => Promise<{ readonly account?: string | null }>;
  /** Reads an OIDC issuer's discovery document, throwing when it is not an OpenID provider. */
  readonly discoverOidc: (issuer: string) => Promise<void>;
}

// A local git read of a remote-tracking ref.
const GIT_TIMEOUT_MS = 10_000;
// A request body here is a few ids and one PEM key.
const MAX_BODY_BYTES = 32_768;

const LABELS: Readonly<Record<OnboardingStepId, readonly [string, string]>> = {
  sign_in: ["Set up sign-in for your team", "/server-setup#sign-in"],
  people: ["Give your colleagues their roles", "/people"],
  git_host: ["Connect the GitHub App the server works as", "/server-setup#github-app"],
  agent: ["Save an agent's credentials", "/connections"],
  project: ["Add a repository", "/server-setup#project"],
  project_set_up: ["Set the project up: its checks, services and policy", "/"],
  tracker: ["Connect the tracker", "/connections"],
  policy: ["Merge the policy pull request to the default branch", "/settings"],
  first_ticket: ["Send a ticket from the Backlog", "/floor/backlog"],
  first_certified: ["See the first change certified", "/history"],
};

const firstRunPath = (dataDir: string): string => join(dataDir, "first-run.json");

function projectConfig(root: string): { tracker?: string; base?: string } | null {
  const path = join(root, "agentic.config.yaml");
  if (!existsSync(path)) return null;
  const doc = (parseYaml(readFileSync(path, "utf8")) ?? {}) as { project?: { tracker?: string; default_base?: string } };
  return { ...(doc.project?.tracker ? { tracker: doc.project.tracker } : {}), ...(doc.project?.default_base ? { base: doc.project.default_base } : {}) };
}

/** Whether the policy is on the default branch the certifier trusts, as the last fetch saw it. */
function policyOnBase(root: string, base: string): boolean {
  return spawnSync("git", ["cat-file", "-e", `origin/${base}:agentic.config.yaml`], { cwd: root, timeout: GIT_TIMEOUT_MS }).status === 0;
}

/** What is done and what is left, read from the server and its projects as they are now. */
export function onboarding(deps: Pick<SetupDeps, "dataDir" | "auth" | "env" | "projects" | "now">): Onboarding {
  const server = readServerConfig(deps.dataDir);
  const membership = server.identity?.membership;
  const projects = deps.projects();
  const setUp = projects.map((p) => ({ ...p, config: projectConfig(p.root) })).filter((p) => p.config !== null);
  let events: ReturnType<typeof loadFactoryEvents> = [];
  for (const p of setUp) events = events.concat(loadFactoryEvents(p.root));
  const done: Record<OnboardingStepId, boolean> = {
    sign_in: deps.auth.provider !== "local",
    people: (membership?.teams?.length ?? 0) > 0 || (membership?.static?.length ?? 0) > 1,
    git_host: githubAppConfigured(deps.env),
    agent: Object.keys(readCredentials(deps.dataDir, { ...deps.env, TERA_SERVER_DATA: deps.dataDir }).credentials).length > 0,
    project: projects.length > 0,
    project_set_up: setUp.length > 0,
    tracker: setUp.some((p) => p.config!.tracker !== undefined && p.config!.tracker !== "none"),
    policy: setUp.some((p) => policyOnBase(p.root, p.config!.base ?? "main")),
    first_ticket: events.some((e) => e.type === "unit.state_changed"),
    first_certified: events.some((e) => e.type === "certify.decided" && (e.payload as { verdict?: string }).verdict === "CERTIFIED"),
  };
  const steps = ONBOARDING_STEPS.map((id) => ({ id, done: done[id], label: LABELS[id][0], href: LABELS[id][1] }));
  // The first run's clock: started by the first look at this checklist, stopped when every step is first done.
  const kept = existsSync(firstRunPath(deps.dataDir)) ? (JSON.parse(readFileSync(firstRunPath(deps.dataDir), "utf8")) as { started_at?: string; finished_at?: string }) : {};
  const started = kept.started_at ?? deps.now().toISOString();
  const finished = kept.finished_at ?? (steps.every((s) => s.done) ? deps.now().toISOString() : undefined);
  if (kept.started_at !== started || kept.finished_at !== finished) {
    atomicWriteFileSync(firstRunPath(deps.dataDir), `${JSON.stringify({ schema_version: 1, started_at: started, ...(finished ? { finished_at: finished } : {}) })}\n`);
  }
  return { steps, started_at: started, finished_at: finished ?? null };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) return null;
  }
  try {
    const v = JSON.parse(body) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    // Not JSON: refused as a bad request by the caller.
    return null;
  }
}

/** Who may see the checklist: those who set the server and its projects up. */
const mayView = (who: Identity): boolean => anyRoleGrants("configure_connections", who.roles, {}) || anyRoleGrants("configure_policy", who.roles, {});

/**
 * Serves /api/server/*: GET setup (the checklist and what is set up), POST
 * sign-in (GitHub sign-in for every project) and POST github-app (the App
 * the server works as, tested before it is kept). Returns false for any
 * other path. Sign-in and the App need configure_connections (an Admin).
 */
export async function routeServerSetup(req: IncomingMessage, res: ServerResponse, url: URL, who: Identity | undefined, deps: SetupDeps): Promise<boolean> {
  if (!url.pathname.startsWith("/api/server/")) return false;
  if (!who) {
    json(res, 401, { ok: false, failure_mode: "floor.unauthenticated", detail: "sign in at /auth/login" });
    return true;
  }
  if (url.pathname === "/api/server/setup" && req.method === "GET") {
    if (!mayView(who)) {
      json(res, 403, { ok: false, failure_mode: "authz.denied", detail: `${who.id} does not set this server up` });
      return true;
    }
    json(res, 200, { ...onboarding(deps), sign_in: deps.auth.provider, can_configure: anyRoleGrants("configure_connections", who.roles, {}) });
    return true;
  }
  const action = url.pathname === "/api/server/sign-in" ? "sign_in" : url.pathname === "/api/server/github-app" ? "github_app" : null;
  if (!action || req.method !== "POST") {
    json(res, 404, { ok: false, failure_mode: "floor.not_found", detail: `no route ${req.method} ${url.pathname}` });
    return true;
  }
  if (!anyRoleGrants("configure_connections", who.roles, {})) {
    json(res, 403, { ok: false, failure_mode: "authz.denied", detail: `${who.id} may not change the server's connections (configure_connections)` });
    return true;
  }
  const body = await readBody(req);
  if (!body) {
    json(res, 400, { ok: false, failure_mode: "floor.bad_request", detail: "the body is a JSON object" });
    return true;
  }
  try {
    if (action === "sign_in") {
      const server = readServerConfig(deps.dataDir);
      // GitHub, or Google Workspace, Microsoft Entra ID or Okta from a preset.
      const identity = body["provider"] === undefined || body["provider"] === "github"
        ? saveGithubSignIn(deps.dataDir, body, deps.env, server.identity)
        : await saveOidcSignIn(deps.dataDir, { ...body, preset: body["provider"] }, deps.env, server.identity, deps.discoverOidc);
      writeServerConfig(deps.dataDir, { ...server, identity });
      // From now on everyone signs in with GitHub; the setup code signs nobody in.
      deps.auth.reconfigure(identity);
      retireSetupCode(deps.dataDir);
      json(res, 200, { ok: true, outcome: "sign_in_set_up", provider: identity.provider, ...(identity.additional_provider ? { additional_provider: identity.additional_provider } : {}), next: "/auth/login" });
    } else {
      const saved = await saveGithubApp(deps.dataDir, body, deps.env, deps.testGithubApp);
      json(res, 200, { ok: true, outcome: "github_app_connected", account: saved.account });
    }
  } catch (e) {
    if (!(e instanceof FirstRunError)) throw e;
    json(res, e.failure_mode === "first_run.test_failed" ? 409 : 400, { ok: false, failure_mode: e.failure_mode, detail: e.message });
  }
  return true;
}
