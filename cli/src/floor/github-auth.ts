// Sign in with GitHub (design.md §13.2): a GitHub OAuth app signs
// people in, only members of the configured organizations get in, and with
// membership source git_host_teams their roles come from the GitHub teams
// they are on. The person's GitHub token stays in the server's memory with
// their session, is redacted, and is used only to re-read their membership.

import type { IdentityConfig, MemberRow } from "./auth.ts";
import type { Role } from "./roles.ts";
import { registerSecretValues } from "../harness/redaction.ts";
import type { Persona } from "../types/generated/vocabulary.ts";

export type GithubConfig = NonNullable<IdentityConfig["github"]>;
export type TeamRow = NonNullable<NonNullable<IdentityConfig["membership"]>["teams"]>[number];

/** The scopes the floor asks for: who the person is, their verified emails, and their organizations and teams. */
export const GITHUB_SCOPES = ["read:user", "user:email", "read:org"] as const;
// One GitHub round trip; a slow GitHub must not hang a sign-in.
const GITHUB_TIMEOUT_MS = 10_000;
// GitHub returns at most 100 teams a page; ten pages cover any one person.
const TEAM_PAGES = 10;

/** The roles a server's first admin gets, from the organization's owners, while no team is mapped and nobody is listed (AC4). */
export const BOOTSTRAP_ROLES: readonly Persona[] = ["admin", "engineering_lead"];

export type GithubFetch = (url: string, init: { readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string; readonly signal: AbortSignal }) => Promise<{ readonly status: number; json(): Promise<unknown> }>;

export class GithubSignInError extends Error {
  readonly failure_mode = "floor.login_failed";
  constructor(message: string) {
    super(message);
    this.name = "GithubSignInError";
  }
}

const apiOf = (cfg: GithubConfig): string => (cfg.api_url ?? "https://api.github.com").replace(/\/+$/, "");
const webOf = (cfg: GithubConfig): string => (cfg.web_url ?? "https://github.com").replace(/\/+$/, "");

/** Where the browser goes to sign in with GitHub. */
export function githubAuthorizeUrl(cfg: GithubConfig, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: cfg.client_id, redirect_uri: redirectUri, scope: GITHUB_SCOPES.join(" "), state, allow_signup: "false" });
  return `${webOf(cfg)}/login/oauth/authorize?${q.toString()}`;
}

async function call(fetcher: GithubFetch, url: string, token: string): Promise<{ readonly status: number; readonly body: unknown }> {
  const r = await fetcher(url, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
}

/** Exchanges the code GitHub returned for the person's token; registered for redaction at once. */
export async function exchangeCode(cfg: GithubConfig, secret: string, code: string, redirectUri: string, fetcher: GithubFetch): Promise<string> {
  const r = await fetcher(`${webOf(cfg)}/login/oauth/access_token`, {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: cfg.client_id, client_secret: secret, code, redirect_uri: redirectUri }), signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const body = (await r.json()) as { access_token?: string; error?: string; error_description?: string };
  if (r.status !== 200 || typeof body.access_token !== "string") throw new GithubSignInError(`GitHub did not sign you in: ${body.error_description ?? body.error ?? `HTTP ${r.status}`}`);
  registerSecretValues([body.access_token]);
  return body.access_token;
}

export interface GithubPerson {
  readonly login: string;
  readonly name?: string;
  readonly emails: readonly string[];
  /** The configured organizations the person is an active member of, and whether they own each. */
  readonly orgs: readonly { readonly org: string; readonly owner: boolean }[];
  /** `org/slug`, lower case, for every team they are on. */
  readonly teams: readonly string[];
}

/** Who the token's person is on GitHub, as far as the floor needs: login, verified emails, organizations and teams. */
export async function readGithubPerson(cfg: GithubConfig, token: string, fetcher: GithubFetch): Promise<GithubPerson> {
  const api = apiOf(cfg);
  const user = await call(fetcher, `${api}/user`, token);
  if (user.status !== 200) throw new GithubSignInError(`GitHub refused the sign-in (HTTP ${user.status})`);
  const u = user.body as { login: string; name?: string | null };
  const emails = await call(fetcher, `${api}/user/emails`, token);
  // The primary email first: it links this sign-in to an OIDC one when no domain decides.
  const verified = emails.status === 200 ? (emails.body as { email: string; verified: boolean; primary?: boolean }[]).filter((e) => e.verified).sort((a, b) => Number(b.primary === true) - Number(a.primary === true)).map((e) => e.email.toLowerCase()) : [];
  const orgs: { org: string; owner: boolean }[] = [];
  for (const org of cfg.organizations) {
    const m = await call(fetcher, `${api}/user/memberships/orgs/${encodeURIComponent(org)}`, token);
    const b = m.body as { state?: string; role?: string } | null;
    if (m.status === 200 && b?.state === "active") orgs.push({ org: org.toLowerCase(), owner: b.role === "admin" });
  }
  const teams: string[] = [];
  for (let page = 1; page <= TEAM_PAGES; page++) {
    const t = await call(fetcher, `${api}/user/teams?per_page=100&page=${page}`, token);
    if (t.status !== 200) break;
    const rows = t.body as { slug: string; organization: { login: string } }[];
    teams.push(...rows.map((r) => `${r.organization.login}/${r.slug}`.toLowerCase()));
    if (rows.length < 100) break;
  }
  return { login: u.login, ...(u.name ? { name: u.name } : {}), emails: verified, orgs, teams: [...new Set(teams)].sort() };
}

/** A person's own row: by login, or by a verified email, the id with an OIDC provider beside GitHub. */
function listedRow(person: GithubPerson, rows: readonly MemberRow[]): MemberRow | undefined {
  const names = new Set([person.login.toLowerCase(), ...person.emails]);
  return rows.find((r) => names.has(r.id.toLowerCase()));
}

/**
 * The membership row a GitHub person signs in with, or why they may not:
 * outside every configured organization nobody gets in; with
 * git_host_teams the union of their mapped teams' rows (the first admin
 * from the owners while nothing is mapped); with static membership the row
 * listed for their login.
 */
export function githubMember(person: GithubPerson, identity: IdentityConfig, project?: string): MemberRow | { readonly refused: string } {
  const github = identity.github!;
  if (person.orgs.length === 0) return { refused: `${person.login} is not a member of ${github.organizations.join(" or ")} on GitHub` };
  const aliases = [...new Set([person.login, ...person.emails])];
  const membership = identity.membership;
  if (membership?.source !== undefined && membership.source !== "static") {
    const mapped = membership.teams ?? [];
    // A team row scoped to one project grants only on it.
    const rows = mapped.filter((r) => person.teams.includes(r.team.toLowerCase()) && (r.project === undefined || r.project === project));
    if (rows.length === 0) {
      if (mapped.length === 0 && (membership.groups ?? []).length === 0 && (membership.static ?? []).length === 0 && person.orgs.some((o) => o.owner)) return { id: person.login, roles: [...BOOTSTRAP_ROLES], aliases };
      const listed = listedRow(person, membership.static ?? []);
      if (listed) return { ...listed, id: person.login, aliases: [...new Set([...(listed.aliases ?? []), ...aliases])] };
      return { refused: `${person.login} is on no GitHub team this floor maps to a role` };
    }
    // A person's own row adds to what their teams give (one person through GitHub or OIDC).
    const listed = listedRow(person, membership.static ?? []);
    const union = (pick: (r: TeamRow) => readonly string[] | undefined, own: readonly string[] | undefined): string[] | undefined => {
      const all = [...new Set([...rows.flatMap((r) => pick(r) ?? []), ...(own ?? [])])].sort();
      return all.length > 0 ? all : undefined;
    };
    const teams = union((r) => r.projects, listed?.teams);
    const owns = union((r) => r.owns_checks, listed?.owns_checks);
    const signs = union((r) => r.signs_for, listed?.signs_for);
    return {
      id: person.login, roles: union((r) => r.roles, listed?.roles) as Role[], aliases: [...new Set([...(listed?.aliases ?? []), ...aliases])],
      ...(listed?.project_roles ? { project_roles: listed.project_roles } : {}), ...(teams ? { teams } : {}), ...(owns ? { owns_checks: owns } : {}), ...(signs ? { signs_for: signs } : {}),
    };
  }
  const listed = listedRow(person, membership?.static ?? []);
  if (!listed) return { refused: `${person.login} is not listed among this floor's people` };
  return { ...listed, id: person.login, aliases: [...new Set([...(listed.aliases ?? []), ...aliases])] };
}
