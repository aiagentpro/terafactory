// Floor identity (W7-AUTH-001, FR-PERSONA-02).
// Three providers: OIDC and GitHub for any shared deployment, and
// a clearly labelled local provider for development on localhost. Sessions live in server
// memory behind an HttpOnly cookie; roles come from membership and are
// re-read on every request, so a role change takes effect immediately.

import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as oidc from "openid-client";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { Persona } from "../types/generated/vocabulary.ts";
import { migrateIdentity } from "../migrations/agentic-config/roles-v1-to-v2.ts";
import { LEGACY_ROLES, ROLE_NAMES, roleName, type CustomRole, type Role } from "./roles.ts";
import { authzMatrix, defineCustomRoles, PERSONAS } from "./authz.ts";
import { exchangeCode, githubAuthorizeUrl, githubMember, readGithubPerson, type GithubConfig, type GithubFetch, type GithubPerson } from "./github-auth.ts";
import { registerSecretValues } from "../harness/redaction.ts";
import { OIDC_PRESETS, oidcMember, OidcPersonError, readOidcPerson, type OidcPerson } from "./oidc-person.ts";

/** How long a session may sit unused before it ends (ADR-089): long enough that the morning after an overnight run is not a login. */
export const SESSION_IDLE_MS = 168 * 60 * 60 * 1000;
/** The most a session lasts from sign-in, however it is used (ADR-089): a month, so a forgotten browser does not stay signed in forever. */
export const SESSION_ABSOLUTE_MS = 720 * 60 * 60 * 1000;
/** How recently a person must have signed in to take an action that changes policy, people or the line (ADR-089). */
export const STEP_UP_MS = 24 * 60 * 60 * 1000;

/** A window in minutes as a person reads it: "30 minutes", "8 hours", "24 hours". */
export function windowWords(minutes: number): string {
  if (minutes % 60 !== 0 || minutes < 60) return `${minutes} minutes`;
  return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
}
/** The audit records a renewal at most this often: every request renews, and one record per request would bury the rest. */
export const SESSION_RENEW_AUDIT_MS = 60 * 1000;
/** How long an OIDC login may take between redirect and callback before its state is discarded. */
export const LOGIN_TTL_MS = 10 * 60 * 1000;
/** Per-request timeout for the identity provider (CLAUDE.md E.3), in the seconds openid-client expects. */
export const OIDC_TIMEOUT_S = 10;
/** How often a GitHub session's organization and team membership is read again: someone removed loses access within this. */
export const GITHUB_RECHECK_MS = 60 * 1000;
export const SESSION_COOKIE = "tera_floor_session";
/** On the local sign-in page (FR-PERSONA-02): what this sign-in is, and what to use instead when sharing the floor. */
export const SETUP_CODE_BANNER = "First sign-in to this server: enter the setup code from the server's log, then set up sign in with GitHub for your team.";
export const LOCAL_BANNER = "Trial sign-in, with no password: choose a person to see the floor as they would. Turn on your company's single sign-on before sharing the floor with your team.";

// How each role's view is named to the person viewing it, most senior first: one with several roles is named by the first.
const ROLE_VIEW: readonly Persona[] = ["engineering_lead", "delivery_lead", "product_owner", "executive", "engineer", "reviewer", "qa", "auditor", "admin", "stakeholder"];

/** The label on every view while the local provider is in use (FR-PERSONA-02): who you are, why it matters, and one next step for your role. */
export interface LocalBanner {
  readonly text: string;
  readonly action?: { readonly label: string; readonly href: string };
}

/**
 * The local sign-in label for `who`, one line in the header. Someone who may
 * manage people is told anyone here can sign in as anyone; anyone else is
 * told whose view they are previewing, and how to switch. Chosen on the
 * server from the person's grants.
 */
export function localBanner(who: Pick<Identity, "id" | "roles">, managesPeople: boolean, setupCode = false): LocalBanner {
  // A Team Server's first sign-in: only the person with the setup code is here.
  if (setupCode) return { text: `Signed in with this server's setup code as ${who.id}. Set up sign-in for your team before anyone else joins.`, action: { label: "Set up sign-in", href: "/server-setup#sign-in" } };
  if (managesPeople) {
    return { text: `Trial sign-in as ${who.id}, no password: anyone on this computer can sign in as anyone. Turn on single sign-on before sharing.` };
  }
  const role = ROLE_VIEW.find((r) => who.roles.includes(r));
  const view = role ? ROLE_NAMES[role] : undefined;
  return {
    text: `Previewing as ${who.id}${view ? `, ${view} view` : ", no role yet"} (trial sign-in, no password).`,
    action: { label: "Switch person", href: "/auth/login" },
  };
}
/** The one local user when membership lists nobody, so a fresh install can open its own floor. */
export const DEFAULT_LOCAL_USER = { id: "local-admin", roles: ["admin", "engineering_lead"] as Persona[] };

export type IdentityProvider = "local" | "oidc" | "github";

export type SessionAction = "session_start" | "session_renew" | "session_step_up" | "session_revoke" | "session_expire";

/** One change of a session, as the sign-in hands it to whoever records it (ADR-089). */
export interface SessionAuditEvent {
  readonly action: SessionAction;
  readonly userId: string;
  readonly roles: readonly Role[];
  readonly session: string;
  readonly detail: string;
}

// 16 hex characters of the digest: enough to tell one person's sessions apart, nothing to replay.
const SESSION_REF_CHARS = 16;

/** The short name a session goes by in the audit and in the sessions list; never the token. */
export function sessionRef(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, SESSION_REF_CHARS);
}

/** A session as its owner sees it in the list (ADR-089). */
export interface SessionSummary {
  readonly ref: string;
  readonly via: IdentityProvider | "email" | "google" | "sso";
  readonly started_at: string;
  readonly last_seen_at: string;
  readonly current: boolean;
}

/** The three numbers that bound a session, in milliseconds (ADR-089). */
export interface SessionPolicy {
  readonly idleMs: number;
  readonly absoluteMs: number;
  readonly stepUpMs: number;
}

/** The policy an identity block names, with the defaults; idle never exceeds the absolute cap. */
export function sessionPolicy(identity: Pick<IdentityConfig, "session_hours" | "idle_hours" | "step_up_minutes">): SessionPolicy {
  const absoluteMs = identity.session_hours !== undefined ? identity.session_hours * 3_600_000 : SESSION_ABSOLUTE_MS;
  const idleMs = identity.idle_hours !== undefined ? identity.idle_hours * 3_600_000 : SESSION_IDLE_MS;
  return { absoluteMs, idleMs: Math.min(idleMs, absoluteMs), stepUpMs: identity.step_up_minutes !== undefined ? identity.step_up_minutes * 60_000 : STEP_UP_MS };
}

/** Whether `next` is a path on this floor: a step-up returns there, and an address elsewhere is never followed. */
export function localPath(next: string | null | undefined): string {
  return typeof next === "string" && /^\/(?![/\\])/.test(next) ? next : "/";
}

export interface IdentityConfig {
  readonly provider: IdentityProvider;
  /** A second way to sign in beside `provider`: GitHub and one OIDC provider together. */
  readonly additional_provider?: "oidc" | "github";
  /** The most a session lasts from sign-in, in hours (ADR-089). */
  readonly session_hours?: number;
  /** How long a session may sit unused, in hours (ADR-089). */
  readonly idle_hours?: number;
  /** How recently a person must have signed in for actions that change policy, people or the line, in minutes (ADR-089). */
  readonly step_up_minutes?: number;
  readonly oidc?: {
    readonly issuer: string; readonly client_id: string; readonly client_secret_env: string; readonly scopes?: readonly string[];
    readonly preset?: "google" | "entra" | "okta"; readonly groups_claim?: string; readonly email_domains?: readonly string[];
  };
  readonly github?: { readonly client_id: string; readonly client_secret_env: string; readonly organizations: readonly string[]; readonly api_url?: string; readonly web_url?: string };
  readonly membership?: {
    readonly source: "static" | "git_host_teams" | "idp_groups";
    readonly static?: readonly MemberRow[];
    readonly teams?: readonly { readonly team: string; readonly roles: readonly Role[]; readonly project?: string; readonly projects?: readonly string[]; readonly owns_checks?: readonly string[]; readonly signs_for?: readonly string[] }[];
    /** Identity-provider groups and the roles they grant. */
    readonly groups?: readonly { readonly group: string; readonly roles: readonly Role[]; readonly project?: string; readonly projects?: readonly string[]; readonly owns_checks?: readonly string[]; readonly signs_for?: readonly string[] }[];
    /** Roles the company names itself. */
    readonly custom_roles?: readonly CustomRole[];
  };
}

/** One person in static membership: roles, the names trackers know them by, and the checks they own. */
export interface MemberRow {
  readonly id: string;
  readonly roles: readonly Role[];
  /** Roles on one Team Server project each, beside `roles`. */
  readonly project_roles?: Readonly<Record<string, readonly Role[]>>;
  readonly aliases?: readonly string[];
  readonly owns_checks?: readonly string[];
  readonly teams?: readonly string[];
  readonly signs_for?: readonly string[];
}

export interface Identity {
  readonly id: string;
  readonly display_name?: string;
  readonly roles: readonly Role[];
  readonly provider: IdentityProvider;
  /** Names trackers record for this person; a requester or assignee equal to the id or one of these is this identity. */
  readonly aliases?: readonly string[];
  /** Gate ids whose units are relevant to this person ("*" for every unit). */
  readonly owns_checks?: readonly string[];
  /** Teams whose projects this person's team and portfolio scopes include. */
  readonly teams?: readonly string[];
  /** Sign-off roles this person holds for pack controls. */
  readonly signs_for?: readonly string[];
}

export type AuthFailure = "floor.identity_invalid" | "floor.bind_refused" | "floor.unauthenticated" | "floor.login_failed";

export class FloorAuthError extends Error {
  constructor(message: string, readonly failure_mode: AuthFailure) {
    super(message);
    this.name = "FloorAuthError";
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Validates the `floor.identity` block against the frozen identity contract plus the rules the contract cannot express. */
export function parseIdentityConfig(input: unknown): IdentityConfig {
  // Membership naming the roles before ADR-078 reads as the company roles.
  const raw = migrateIdentity(input);
  const check = contractValidator().check("identity.schema.yaml", raw);
  if (!check.ok) throw new FloorAuthError(`floor.identity is invalid: ${describeContractErrors(check.errors)}`, "floor.identity_invalid");
  const cfg = raw as IdentityConfig;
  const signsIn = (p: IdentityProvider): boolean => cfg.provider === p || cfg.additional_provider === p;
  if (cfg.additional_provider !== undefined) {
    if (cfg.provider === "local" || cfg.additional_provider === cfg.provider) throw new FloorAuthError("floor.identity.additional_provider is GitHub beside an OIDC provider, or an OIDC provider beside GitHub", "floor.identity_invalid");
    if (!cfg[cfg.additional_provider]) throw new FloorAuthError(`floor.identity.additional_provider ${cfg.additional_provider} needs floor.identity.${cfg.additional_provider}`, "floor.identity_invalid");
  }
  if (cfg.provider === "oidc" && !cfg.oidc) throw new FloorAuthError("floor.identity.provider oidc needs floor.identity.oidc (issuer, client_id, client_secret_env)", "floor.identity_invalid");
  if (cfg.membership?.source === "git_host_teams" && !signsIn("github")) {
    throw new FloorAuthError("floor.identity.membership.source git_host_teams needs provider github: roles come from the teams of the person GitHub signs in", "floor.identity_invalid");
  }
  if (cfg.membership?.source === "idp_groups" && !signsIn("oidc")) {
    throw new FloorAuthError("floor.identity.membership.source idp_groups needs an OIDC provider: roles come from the groups the identity provider names", "floor.identity_invalid");
  }
  if (signsIn("github")) {
    if (!cfg.github) throw new FloorAuthError("floor.identity.provider github needs floor.identity.github (client_id, client_secret_env, organizations)", "floor.identity_invalid");
    for (const u of [cfg.github.api_url, cfg.github.web_url]) {
      if (u !== undefined && new URL(u).protocol !== "https:" && !LOOPBACK.has(new URL(u).hostname)) throw new FloorAuthError(`GitHub address ${u} must use https`, "floor.identity_invalid");
    }
  }
  checkRoles(cfg);
  if (signsIn("oidc")) {
    const issuer = new URL(cfg.oidc!.issuer);
    if (issuer.protocol !== "https:" && !LOOPBACK.has(issuer.hostname)) {
      throw new FloorAuthError(`OIDC issuer ${cfg.oidc!.issuer} must use https`, "floor.identity_invalid");
    }
  }
  return cfg;
}

/** Every role membership names is built in or defined in custom_roles; a custom role copies a built-in one and names only real capabilities. */
function checkRoles(cfg: IdentityConfig): void {
  const m = cfg.membership;
  const builtIn = new Set<string>(PERSONAS);
  const defined = new Set<string>();
  const capabilities = new Set(authzMatrix().capabilities.map((c) => c.id));
  for (const c of m?.custom_roles ?? []) {
    if (builtIn.has(c.id) || c.id in LEGACY_ROLES) throw new FloorAuthError(`custom role ${c.id} takes a built-in role's name; built-in roles are copied, never edited`, "floor.identity_invalid");
    if (defined.has(c.id)) throw new FloorAuthError(`custom role ${c.id} is defined twice`, "floor.identity_invalid");
    const unknown = Object.keys(c.capabilities ?? {}).find((k) => !capabilities.has(k));
    if (unknown) throw new FloorAuthError(`custom role ${c.id} names ${unknown}, which is not a capability`, "floor.identity_invalid");
    defined.add(c.id);
  }
  const named = [
    ...(m?.static ?? []).flatMap((r) => [...r.roles, ...Object.values(r.project_roles ?? {}).flat()]),
    ...(m?.teams ?? []).flatMap((t) => t.roles),
  ];
  const missing = named.find((r) => !builtIn.has(r) && !defined.has(r));
  if (missing) throw new FloorAuthError(`${missing} is not a role: the roles are ${PERSONAS.join(", ")}${defined.size > 0 ? ` and the custom ${[...defined].join(", ")}` : ""}`, "floor.identity_invalid");
}

/**
 * Refuses to serve beyond this machine without real identity and transport
 * security: a non-loopback bind needs OIDC, and TLS or an explicit reverse
 * proxy that terminates it.
 */
export function assertBindAllowed(opts: { readonly host: string; readonly provider: IdentityProvider; readonly tls: boolean; readonly behindProxy: boolean; readonly setupCode?: boolean }): void {
  if (LOOPBACK.has(opts.host)) return;
  // A Team Server's first sign-in: local, but only with the code its log printed, and only behind its TLS proxy.
  if (opts.provider === "local" && opts.setupCode === true && opts.behindProxy) return;
  if (opts.provider === "local") {
    throw new FloorAuthError(`binding ${opts.host} needs floor.identity.provider oidc or github; the local provider is for localhost only`, "floor.bind_refused");
  }
  if (!opts.tls && !opts.behindProxy) {
    throw new FloorAuthError(`binding ${opts.host} needs --tls or --behind-proxy`, "floor.bind_refused");
  }
}

/** Roles for `id` from static membership. An identity with no membership row gets none and can read nothing. */
export function rolesFor(id: string, cfg: IdentityConfig): Role[] {
  return [...(memberRow(id, cfg)?.roles ?? [])];
}

function memberRow(id: string, cfg: IdentityConfig): MemberRow | undefined {
  const rows: readonly MemberRow[] = cfg.membership?.static ?? (cfg.provider === "local" ? [DEFAULT_LOCAL_USER] : []);
  return rows.find((r) => r.id === id);
}

function localUsers(cfg: IdentityConfig): readonly { readonly id: string; readonly roles: readonly Role[] }[] {
  return cfg.membership?.static ?? [DEFAULT_LOCAL_USER];
}

interface Session {
  readonly userId: string;
  readonly displayName?: string;
  /** Sign-in time: the absolute lifetime counts from here and nothing moves it. */
  readonly startedAt: number;
  /** The last request: the idle lifetime counts from here. */
  lastSeenAt: number;
  /** The last time the person proved who they are: sign-in, or a step-up. */
  authenticatedAt: number;
  /** The last renewal the audit recorded. */
  renewAuditedAt: number;
  readonly via: "local" | "oidc" | "github";
  /** A GitHub session: the person's token (memory only, redacted), who GitHub says they are, and when that was read. */
  github?: { readonly token: string; person: GithubPerson; checkedAt: number };
  /** An OIDC session: who the provider says they are with their groups, the refresh token that re-reads them (memory only), and when. */
  oidc?: { person: OidcPerson; refreshToken?: string; checkedAt: number };
}

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) break; // a login form is a user id; anything larger is not one
  }
  return new URLSearchParams(body);
}

export interface FloorAuthOptions {
  readonly identity: IdentityConfig;
  /** Public base URL of the floor, used for the OIDC redirect URI; a function when the port is known only after listen. */
  readonly publicUrl: string | (() => string);
  readonly secure: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  /** Membership as it is now: re-read on each request, so people changed on Settings take effect at once; null keeps `identity`'s. */
  readonly membership?: () => IdentityConfig["membership"] | null;
  /** GitHub's API, for sign in with GitHub; fetch by default. */
  readonly fetch?: GithubFetch;
  /** A Team Server's first run: the local sign-in also asks for the setup code its log printed, so it may face the internet. */
  readonly setupCode?: (code: string) => boolean;
  /** Where each session start, renewal, step-up, revocation and expiry is recorded (ADR-089). */
  readonly audit?: (event: SessionAuditEvent) => void;
}

/**
 * What a floor needs from its sign-in: FloorAuth on a Team Server, or the
 * hosted platform's sign-in, which resolves the person before the floor
 * sees the request.
 */
export interface FloorSignIn {
  readonly provider: IdentityProvider;
  readonly setupCodeRequired: boolean;
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  revalidate(req: IncomingMessage): Promise<void>;
  identify(req: IncomingMessage, project?: string): Identity | undefined;
  /** The people the team view groups, for the organization `req` is for. */
  members(req: IncomingMessage): readonly MemberRow[];
  /** Whether the person proved who they are within the step-up window (ADR-089); a trial sign-in always has. */
  recentlyAuthenticated(req: IncomingMessage): boolean;
  /** The minutes a step-up lasts, for the page to say. */
  stepUpMinutes(req: IncomingMessage): number;
  /** The signed-in person's own sessions, this one marked. */
  listSessions(req: IncomingMessage): Promise<readonly SessionSummary[]>;
  /** Ends one of the signed-in person's own sessions; false when they have none by that name. */
  revokeSession(req: IncomingMessage, ref: string): Promise<boolean>;
}

/** A sign-in started to renew a session's proof of who it is (ADR-089): which session, and where to go after. */
interface StepUp {
  readonly sid: string;
  readonly next: string;
}

/** Sessions and the /auth/* routes for one floor server. */
export class FloorAuth implements FloorSignIn {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, { verifier: string; nonce: string; expiresAt: number; stepUp?: StepUp }>();
  private readonly githubPending = new Map<string, { expiresAt: number; stepUp?: StepUp }>();
  private oidcConfig: oidc.Configuration | undefined;
  private readonly now: () => number;

  constructor(private opts: FloorAuthOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Signs in another way from now on (a Team Server's sign-in set up in the browser); everyone signs in again. */
  reconfigure(identity: IdentityConfig, setupCode?: FloorAuthOptions["setupCode"]): void {
    const next: { -readonly [K in keyof FloorAuthOptions]: FloorAuthOptions[K] } = { ...this.opts, identity };
    if (setupCode) next.setupCode = setupCode;
    else delete next.setupCode;
    this.opts = next;
    this.oidcConfig = undefined;
    this.sessions.clear();
  }

  /** Gates the local sign-in by a setup code from now on (a Team Server's first run). */
  requireSetupCode(check: NonNullable<FloorAuthOptions["setupCode"]>): void {
    this.opts = { ...this.opts, setupCode: check };
  }

  /** Whether the local sign-in is gated by a setup code. */
  get setupCodeRequired(): boolean {
    return this.opts.setupCode !== undefined;
  }

  get provider(): IdentityProvider {
    return this.opts.identity.provider;
  }

  /** Static membership as it is now: the team view groups requesters by their `teams`. */
  members(): readonly MemberRow[] {
    return this.identity().membership?.static ?? [];
  }

  /** The identity config with membership as it is now. */
  private identity(): IdentityConfig {
    const live = this.opts.membership?.();
    if (live === null || live === undefined && this.opts.membership === undefined) {
      defineCustomRoles(this.opts.identity.membership?.custom_roles ?? []);
      return this.opts.identity;
    }
    const rest = Object.fromEntries(Object.entries(this.opts.identity).filter(([k]) => k !== "membership")) as unknown as IdentityConfig;
    const identity = { ...rest, ...(live ? { membership: live } : {}) };
    // Every check in this process reads the custom roles membership defines now.
    defineCustomRoles(identity.membership?.custom_roles ?? []);
    return identity;
  }

  /**
   * The signed-in identity for `req`, with roles re-read from membership;
   * on a Team Server project, with the person's roles on that project too
   *. Undefined when there is no live session.
   */
  identify(req: IncomingMessage, project?: string): Identity | undefined {
    const sid = cookieValue(req, SESSION_COOKIE);
    const s = sid ? this.sessions.get(sid) : undefined;
    if (!sid || !s) return undefined;
    const now = this.now();
    const policy = this.policy();
    if (now - s.startedAt >= policy.absoluteMs) return this.end(sid, "session_expire", "reached its longest lifetime");
    if (now - s.lastSeenAt >= policy.idleMs) return this.end(sid, "session_expire", "unused for its idle lifetime");
    let row: MemberRow | undefined;
    if (s.github) {
      // Roles from the person's GitHub teams (or their listed row), against membership as it is now.
      const member = githubMember(s.github.person, this.identity(), project);
      if ("refused" in member) return this.end(sid, "session_expire", "GitHub no longer vouches for this person");
      row = member;
    } else if (s.oidc) {
      // Roles from the person's identity-provider groups, against the mapping as it is now.
      const member = oidcMember(s.oidc.person, this.identity(), project);
      if ("refused" in member) return this.end(sid, "session_expire", "the identity provider no longer vouches for this person");
      row = member;
    } else {
      row = memberRow(s.userId, this.identity());
      // A person removed from membership is signed out on their next request, not left holding a roleless session.
      if (!row) return this.end(sid, "session_expire", "removed from membership");
    }
    s.lastSeenAt = now;
    if (now - s.renewAuditedAt >= SESSION_RENEW_AUDIT_MS) {
      s.renewAuditedAt = now;
      this.audit("session_renew", s, sid, "used within its idle lifetime", row?.roles ?? []);
    }
    const roles = [...new Set([...(row?.roles ?? []), ...(project !== undefined ? row?.project_roles?.[project] ?? [] : [])])];
    return {
      id: s.userId, ...(s.displayName ? { display_name: s.displayName } : {}), roles, provider: s.github ? "github" : s.oidc ? "oidc" : this.provider,
      ...(row?.aliases ? { aliases: row.aliases } : {}), ...(row?.owns_checks ? { owns_checks: row.owns_checks } : {}), ...(row?.teams ? { teams: row.teams } : {}),
      ...(row?.signs_for ? { signs_for: row.signs_for } : {}),
    };
  }

  /**
   * Re-reads a GitHub session's organizations and teams once GITHUB_RECHECK_MS
   * has passed, before the request is identified: a person removed from the
   * organization or their mapped teams is signed out at their next request
   * after that. A GitHub that cannot be reached keeps the last answer.
   */
  async revalidate(req: IncomingMessage): Promise<void> {
    const sid = cookieValue(req, SESSION_COOKIE);
    const s = sid ? this.sessions.get(sid) : undefined;
    if (s?.oidc && this.now() - s.oidc.checkedAt >= GITHUB_RECHECK_MS) return this.revalidateOidc(sid!, s.oidc);
    if (!s?.github || this.now() - s.github.checkedAt < GITHUB_RECHECK_MS) return;
    try {
      s.github.person = await readGithubPerson(this.identity().github!, s.github.token, this.fetcher());
      s.github.checkedAt = this.now();
    } catch (e) {
      // A revoked token is a refusal: the session ends. A network failure keeps the last membership until the next check.
      if (e instanceof Error && /HTTP 401/.test(e.message)) this.end(sid!, "session_expire", "GitHub revoked the token");
    }
  }

  /**
   * Re-reads an OIDC session's person and groups with its refresh token:
   * a person the provider no longer signs in (disabled, removed, consent
   * withdrawn) is signed out; one whose groups changed has the roles they now
   * give at once. A provider that cannot be reached keeps the last answer.
   */
  private async revalidateOidc(sid: string, o: NonNullable<Session["oidc"]>): Promise<void> {
    o.checkedAt = this.now();
    if (!o.refreshToken) return;
    try {
      const tokens = await oidc.refreshTokenGrant(await this.config(), o.refreshToken);
      const claims = tokens.claims();
      registerSecretValues([tokens.access_token, ...(tokens.refresh_token ? [tokens.refresh_token] : [])]);
      if (tokens.refresh_token) o.refreshToken = tokens.refresh_token;
      // A refresh without an ID token says the person still signs in; their groups are read again only from one.
      if (claims) o.person = await readOidcPerson(this.identity().oidc!, claims as unknown as Record<string, unknown>, tokens.access_token, this.fetcher());
      else if (this.identity().oidc?.preset === "google" && o.person.email) o.person = await readOidcPerson(this.identity().oidc!, { sub: o.person.sub, email: o.person.email, email_verified: true, ...(o.person.name ? { name: o.person.name } : {}) }, tokens.access_token, this.fetcher());
    } catch (e) {
      // The provider refused the refresh: the person no longer signs in. A network failure keeps the last answer until the next check.
      if (e instanceof oidc.ResponseBodyError || e instanceof OidcPersonError) this.end(sid, "session_expire", "the identity provider refused the refresh");
    }
  }

  /** The id a GitHub sign-in is: the login, or with an OIDC provider beside it, the verified email that links both sign-ins. */
  private githubId(person: GithubPerson): string {
    const identity = this.identity();
    if (!(identity.provider === "oidc" || identity.additional_provider === "oidc")) return person.login;
    const domains = identity.oidc?.email_domains ?? [];
    return person.emails.find((e) => domains.some((d) => e.endsWith(`@${d}`))) ?? (domains.length === 0 ? person.emails[0] : undefined) ?? person.login;
  }

  private fetcher(): GithubFetch {
    return this.opts.fetch ?? (fetch as unknown as GithubFetch);
  }

  private policy(): SessionPolicy {
    return sessionPolicy(this.identity());
  }

  private audit(action: SessionAction, s: Pick<Session, "userId">, sid: string, detail: string, roles: readonly Role[] = []): void {
    this.opts.audit?.({ action, userId: s.userId, roles, session: sessionRef(sid), detail });
  }

  /** Ends a session and records why; returns undefined so a caller can `return` it. */
  private end(sid: string, action: SessionAction, detail: string): undefined {
    const s = this.sessions.get(sid);
    this.sessions.delete(sid);
    if (s) this.audit(action, s, sid, detail);
    return undefined;
  }

  recentlyAuthenticated(req: IncomingMessage): boolean {
    const sid = cookieValue(req, SESSION_COOKIE);
    const s = sid ? this.sessions.get(sid) : undefined;
    // A trial sign-in proves nothing a second one would: choosing a name is all it is.
    if (!s) return false;
    return s.via === "local" || this.now() - s.authenticatedAt < this.policy().stepUpMs;
  }

  stepUpMinutes(): number {
    return Math.round(this.policy().stepUpMs / 60_000);
  }

  async listSessions(req: IncomingMessage): Promise<readonly SessionSummary[]> {
    const mine = cookieValue(req, SESSION_COOKIE);
    const who = mine ? this.sessions.get(mine)?.userId : undefined;
    if (!mine || who === undefined) return [];
    return [...this.sessions].filter(([, s]) => s.userId === who).map(([sid, s]) => ({
      ref: sessionRef(sid), via: s.via, started_at: new Date(s.startedAt).toISOString(), last_seen_at: new Date(s.lastSeenAt).toISOString(), current: sid === mine,
    })).sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at));
  }

  async revokeSession(req: IncomingMessage, ref: string): Promise<boolean> {
    const mine = cookieValue(req, SESSION_COOKIE);
    const who = mine ? this.sessions.get(mine)?.userId : undefined;
    if (!mine || who === undefined) return false;
    const found = [...this.sessions].find(([sid, s]) => s.userId === who && sessionRef(sid) === ref);
    if (!found) return false;
    this.end(found[0], "session_revoke", found[0] === mine ? "signed out" : "ended by its owner from another session");
    return true;
  }

  private startSession(res: ServerResponse, userId: string, displayName?: string, via: Pick<Session, "github" | "oidc"> = {}): void {
    const sid = randomBytes(32).toString("base64url");
    const policy = this.policy();
    const now = this.now();
    const kind = via.github ? "github" : via.oidc ? "oidc" : "local";
    this.sessions.set(sid, { userId, ...(displayName ? { displayName } : {}), startedAt: now, lastSeenAt: now, authenticatedAt: now, renewAuditedAt: now, via: kind, ...via });
    this.audit("session_start", { userId }, sid, `signed in with ${kind}`);
    const attrs = [`${SESSION_COOKIE}=${sid}`, "HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${Math.floor(policy.absoluteMs / 1000)}`];
    if (this.opts.secure) attrs.push("Secure");
    res.writeHead(303, { location: "/", "set-cookie": attrs.join("; "), "cache-control": "no-store" });
    res.end();
  }

  /** A step-up sign-in that came back as the same person: the session goes on, proven again (ADR-089). */
  private completeStepUp(res: ServerResponse, stepUp: StepUp, userId: string, via: Pick<Session, "github" | "oidc">): void {
    const s = this.sessions.get(stepUp.sid);
    if (!s || s.userId !== userId) throw new FloorAuthError("that sign-in is not the person this session is for; sign in again as them", "floor.login_failed");
    s.authenticatedAt = this.now();
    if (via.github && s.github) s.github = via.github;
    if (via.oidc && s.oidc) s.oidc = via.oidc;
    this.audit("session_step_up", s, stepUp.sid, "signed in again for a guarded action");
    res.writeHead(303, { location: stepUp.next, "cache-control": "no-store" });
    res.end();
  }

  /** The step-up this request asks for: a signed-in session and a place to come back to; none for an ordinary sign-in. */
  private stepUpOf(req: IncomingMessage, url: URL): StepUp | undefined {
    if (url.searchParams.get("step_up") !== "1") return undefined;
    const sid = cookieValue(req, SESSION_COOKIE);
    if (!sid || !this.sessions.has(sid)) return undefined;
    return { sid, next: localPath(url.searchParams.get("next")) };
  }

  private async config(): Promise<oidc.Configuration> {
    if (this.oidcConfig) return this.oidcConfig;
    const o = this.opts.identity.oidc!;
    const secret = (this.opts.env ?? process.env)[o.client_secret_env];
    if (!secret) throw new FloorAuthError(`environment variable ${o.client_secret_env} is not set`, "floor.identity_invalid");
    const issuer = new URL(o.issuer);
    const execute = issuer.protocol === "http:" ? [oidc.allowInsecureRequests] : []; // loopback issuers only, checked by parseIdentityConfig
    this.oidcConfig = await oidc.discovery(issuer, o.client_id, secret, undefined, { execute, timeout: OIDC_TIMEOUT_S });
    return this.oidcConfig;
  }

  private base(): string {
    return typeof this.opts.publicUrl === "function" ? this.opts.publicUrl() : this.opts.publicUrl;
  }

  private redirectUri(): string {
    return new URL("/auth/callback", this.base()).toString();
  }

  /** Handles /auth/*; returns false for any other path. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith("/auth/")) return false;
    try {
      if (url.pathname === "/auth/logout" && req.method === "POST") {
        const sid = cookieValue(req, SESSION_COOKIE);
        if (sid) this.end(sid, "session_revoke", "signed out");
        res.writeHead(303, { location: "/auth/login", "set-cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
        res.end();
        return true;
      }
      if (this.provider === "local") return await this.handleLocal(req, res, url);
      const second = this.opts.identity.additional_provider;
      if (!second) return this.provider === "github" ? await this.handleGithub(req, res, url) : await this.handleOidc(req, res, url);
      // Two ways to sign in: a page offering both; each callback is known by the state it started.
      if (url.pathname === "/auth/login" && req.method === "GET") return this.chooser(res, url.search);
      if (url.pathname === "/auth/login/github") return await this.handleGithub(req, res, new URL(`/auth/login${url.search}`, url));
      if (url.pathname === "/auth/login/oidc") return await this.handleOidc(req, res, new URL(`/auth/login${url.search}`, url));
      if (url.pathname === "/auth/callback") return this.githubPending.has(url.searchParams.get("state") ?? "") ? await this.handleGithub(req, res, url) : await this.handleOidc(req, res, url);
      return false;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, failure_mode: "floor.login_failed", trace_id: randomBytes(8).toString("hex"), detail: why, recovery_actions: [] }));
      return true;
    }
  }

  private chooser(res: ServerResponse, query: string): boolean {
    const preset = this.opts.identity.oidc?.preset;
    const oidcLabel = preset ? OIDC_PRESETS[preset].label : "single sign-on";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · Terafactory floor</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/app.css"></head><body><main class="signin"><div class="signin__brand"><img class="brand__logo brand__logo--dark" src="/assets/brand/terafactory-primary.svg" alt="Terafactory" width="148" height="26"><img class="brand__logo brand__logo--light" src="/assets/brand/terafactory-inverse.svg" alt="" width="148" height="26"></div><h1>Sign in to the floor</h1><a class="signin__user" href="/auth/login/oidc${escapeHtml(query)}">Sign in with ${escapeHtml(oidcLabel)}</a><a class="signin__user" href="/auth/login/github${escapeHtml(query)}">Sign in with GitHub</a></main></body></html>`);
    return true;
  }

  private async handleLocal(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const users = localUsers(this.identity());
    if (url.pathname === "/auth/login" && req.method === "GET") {
      const buttons = users.map((u) => `<button class="signin__user" name="user" value="${escapeHtml(u.id)}"><span>${escapeHtml(u.id)}</span><span class="signin__roles">${u.roles.map((r) => escapeHtml(roleName(r, this.identity().membership?.custom_roles))).join(", ") || "no roles"}</span></button>`).join("\n");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      // The floor's own stylesheet: its tokens, both themes following the system setting.
      const code = this.opts.setupCode
        ? `<p class="signin__banner" role="status">${SETUP_CODE_BANNER}</p><label class="signin__code">Setup code <input name="code" autocomplete="one-time-code" required spellcheck="false"></label>`
        : `<p class="signin__banner" role="status">${LOCAL_BANNER}</p>`;
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · Terafactory floor</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/app.css"></head><body><main class="signin"><div class="signin__brand"><img class="brand__logo brand__logo--dark" src="/assets/brand/terafactory-primary.svg" alt="Terafactory" width="148" height="26"><img class="brand__logo brand__logo--light" src="/assets/brand/terafactory-inverse.svg" alt="" width="148" height="26"></div><h1>Sign in to the floor</h1><form method="post" action="/auth/local" aria-label="Sign in as">${code}${buttons}</form></main></body></html>`);
      return true;
    }
    if (url.pathname === "/auth/local" && req.method === "POST") {
      const form = await readForm(req);
      const user = form.get("user") ?? "";
      if (!users.some((u) => u.id === user)) throw new FloorAuthError(`no local user ${user}`, "floor.login_failed");
      if (this.opts.setupCode && !this.opts.setupCode(form.get("code") ?? "")) throw new FloorAuthError("that is not this server's setup code; it is in the server's log, and a new one is printed at each start", "floor.login_failed");
      this.startSession(res, user);
      return true;
    }
    return false;
  }

  private async handleOidc(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname === "/auth/login" && req.method === "GET") {
      const config = await this.config();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const stepUp = this.stepUpOf(req, url);
      this.pending.set(state, { verifier, nonce, expiresAt: this.now() + LOGIN_TTL_MS, ...(stepUp ? { stepUp } : {}) });
      const o = this.opts.identity.oidc!;
      const target = oidc.buildAuthorizationUrl(config, {
        redirect_uri: this.redirectUri(),
        scope: (o.scopes ?? (o.preset ? OIDC_PRESETS[o.preset].scopes : ["openid", "profile", "email"])).join(" "),
        // Google gives a refresh token, which re-reads the person's groups, only when asked for offline access.
        // A step-up proves this browser still holds the provider's session, so it completes without a prompt.
        ...(o.preset === "google" ? { access_type: "offline", ...(stepUp ? {} : { prompt: "consent" }) } : {}),
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      res.writeHead(302, { location: target.href, "cache-control": "no-store" });
      res.end();
      return true;
    }
    if (url.pathname === "/auth/callback" && req.method === "GET") {
      const state = url.searchParams.get("state") ?? "";
      const login = this.pending.get(state);
      this.pending.delete(state);
      if (!login || login.expiresAt <= this.now()) throw new FloorAuthError("login state is unknown or expired; start again", "floor.login_failed");
      const current = new URL(url.pathname + url.search, this.base());
      const tokens = await oidc.authorizationCodeGrant(await this.config(), current, { pkceCodeVerifier: login.verifier, expectedState: state, expectedNonce: login.nonce });
      const claims = tokens.claims();
      if (!claims) throw new FloorAuthError("the identity provider returned no ID token", "floor.login_failed");
      // Tokens stay in memory and out of every log.
      registerSecretValues([tokens.access_token, ...(tokens.refresh_token ? [tokens.refresh_token] : [])]);
      const person = await readOidcPerson(this.opts.identity.oidc!, claims as unknown as Record<string, unknown>, tokens.access_token, this.fetcher());
      // With GitHub beside it, a person is their verified email, the same through either sign-in.
      if (this.opts.identity.additional_provider && !person.email) throw new FloorAuthError("your identity provider vouched for no verified email, which this floor needs to know you", "floor.login_failed");
      const member = oidcMember(person, this.identity());
      if ("refused" in member) throw new FloorAuthError(member.refused, "floor.login_failed");
      const oidcSession = { person, ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}), checkedAt: this.now() };
      if (login.stepUp) this.completeStepUp(res, login.stepUp, member.id, { oidc: oidcSession });
      else this.startSession(res, member.id, person.name, { oidc: oidcSession });
      return true;
    }
    return false;
  }

  private async handleGithub(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const cfg: GithubConfig = this.identity().github!;
    if (url.pathname === "/auth/login" && req.method === "GET") {
      const state = randomBytes(24).toString("base64url");
      const stepUp = this.stepUpOf(req, url);
      this.githubPending.set(state, { expiresAt: this.now() + LOGIN_TTL_MS, ...(stepUp ? { stepUp } : {}) });
      res.writeHead(302, { location: githubAuthorizeUrl(cfg, this.redirectUri(), state), "cache-control": "no-store" });
      res.end();
      return true;
    }
    if (url.pathname === "/auth/callback" && req.method === "GET") {
      const state = url.searchParams.get("state") ?? "";
      const login = this.githubPending.get(state);
      this.githubPending.delete(state);
      if (login === undefined || login.expiresAt <= this.now()) throw new FloorAuthError("login state is unknown or expired; start again", "floor.login_failed");
      const secret = (this.opts.env ?? process.env)[cfg.client_secret_env];
      if (!secret) throw new FloorAuthError(`environment variable ${cfg.client_secret_env} is not set`, "floor.identity_invalid");
      const token = await exchangeCode(cfg, secret, url.searchParams.get("code") ?? "", this.redirectUri(), this.fetcher());
      const person = await readGithubPerson(cfg, token, this.fetcher());
      const member = githubMember(person, this.identity());
      if ("refused" in member) throw new FloorAuthError(member.refused, "floor.login_failed");
      const githubSession = { token, person, checkedAt: this.now() };
      if (login.stepUp) this.completeStepUp(res, login.stepUp, this.githubId(person), { github: githubSession });
      else this.startSession(res, this.githubId(person), person.name, { github: githubSession });
      return true;
    }
    return false;
  }
}
