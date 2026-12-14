// Who an OIDC sign-in is, and the roles their identity-provider groups give
// them (design.md §13.2): Google Workspace, Microsoft Entra ID and
// Okta all sign in through OIDC; they differ only in where the person's
// groups are read. Entra ID and Okta put them in an ID token claim; Google
// lists them through its Cloud Identity API with the person's own token.
// Groups are mapped to roles like GitHub teams are, and re-read at each
// sign-in and each re-check, so someone removed from a group loses its roles.

import type { IdentityConfig, MemberRow } from "./auth.ts";
import type { Role } from "./roles.ts";
import type { GithubFetch } from "./github-auth.ts";

export type OidcConfig = NonNullable<IdentityConfig["oidc"]>;
export type OidcPreset = NonNullable<OidcConfig["preset"]>;

export class OidcPersonError extends Error {
  readonly failure_mode = "floor.login_failed";
  constructor(message: string) {
    super(message);
    this.name = "OidcPersonError";
  }
}

export interface OidcPerson {
  readonly sub: string;
  /** Verified, lower case; absent when the provider vouches for none. */
  readonly email?: string;
  readonly name?: string;
  /** As the provider names them: a group's email (Google), object id (Entra ID) or name (Okta). */
  readonly groups: readonly string[];
}

/** Where each preset's issuer is, the scopes it needs, and its sign-in button. */
export const OIDC_PRESETS: Readonly<Record<OidcPreset, { readonly label: string; readonly scopes: readonly string[] }>> = {
  // Google's ID token has no groups; Cloud Identity lists them, read-only, with the person's token.
  google: { label: "Google", scopes: ["openid", "email", "profile", "https://www.googleapis.com/auth/cloud-identity.groups.readonly"] },
  // offline_access: a refresh token, so groups are re-read without the person signing in again.
  entra: { label: "Microsoft", scopes: ["openid", "email", "profile", "offline_access"] },
  okta: { label: "Okta", scopes: ["openid", "email", "profile", "groups", "offline_access"] },
};

/** The issuer a preset's few answers make. */
export function presetIssuer(preset: OidcPreset, input: { readonly tenant?: string; readonly domain?: string; readonly auth_server?: string }): string {
  if (preset === "google") return "https://accounts.google.com";
  if (preset === "entra") {
    // The tenant's id, not its domain: Entra ID's discovery names the issuer by id, and the issuer must match.
    if (!input.tenant || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.tenant)) throw new OidcPersonError("Microsoft Entra ID needs the directory (tenant) id, a GUID from the app registration's Overview");
    return `https://login.microsoftonline.com/${input.tenant}/v2.0`;
  }
  if (!input.domain || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(input.domain)) throw new OidcPersonError("Okta needs your Okta domain, like acme.okta.com");
  // The org authorization server unless a custom one is named; `default` is Okta's own custom server.
  return input.auth_server ? `https://${input.domain}/oauth2/${encodeURIComponent(input.auth_server)}` : `https://${input.domain}`;
}

// Cloud Identity's transitive groups of one member; at most this many pages of 500.
const GOOGLE_GROUP_PAGES = 10;
// One Cloud Identity call, as long as a GitHub API call may take.
const GOOGLE_TIMEOUT_MS = 10_000;

async function googleGroups(email: string, accessToken: string, fetcher: GithubFetch): Promise<string[]> {
  const groups: string[] = [];
  let page = "";
  for (let i = 0; i < GOOGLE_GROUP_PAGES; i++) {
    const query = encodeURIComponent(`member_key_id == '${email.replace(/'/g, "")}' && 'cloudidentity.googleapis.com/groups.discussion_forum' in labels`);
    const url = `https://cloudidentity.googleapis.com/v1/groups/-/memberships:searchTransitiveGroups?query=${query}&pageSize=500${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`;
    const r = await fetcher(url, { method: "GET", headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" }, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
    // Refused: the person may not list them (signed out); anything else is Google being unreachable now.
    if (r.status === 401 || r.status === 403) throw new OidcPersonError(`Google did not list your groups (HTTP ${r.status}); the Cloud Identity API must be on for the sign-in app's project`);
    if (r.status !== 200) throw new Error(`Google's Cloud Identity API answered HTTP ${r.status}`);
    const body = (await r.json()) as { memberships?: { groupKey?: { id?: string } }[]; nextPageToken?: string };
    for (const m of body.memberships ?? []) if (m.groupKey?.id) groups.push(m.groupKey.id.toLowerCase());
    if (!body.nextPageToken) break;
    page = body.nextPageToken;
  }
  return groups;
}

/**
 * The person an ID token's claims (and, for Google, its access token) name.
 * Throws OidcPersonError when the provider withheld the groups: Entra ID's
 * group overage (more groups than fit in a token) or a Google that will not
 * list them.
 */
export async function readOidcPerson(cfg: OidcConfig, claims: Readonly<Record<string, unknown>>, accessToken: string, fetcher: GithubFetch): Promise<OidcPerson> {
  const sub = String(claims["sub"] ?? "");
  // An unverified email could belong to anyone who typed it at the provider; only a verified one names a person.
  const email = typeof claims["email"] === "string" && claims["email_verified"] === true ? claims["email"].toLowerCase() : undefined;
  const name = typeof claims["name"] === "string" ? claims["name"] : undefined;
  let groups: string[];
  if (cfg.preset === "google") {
    groups = email ? await googleGroups(email, accessToken, fetcher) : [];
  } else {
    const names = claims["_claim_names"] as Record<string, unknown> | undefined;
    const claim = cfg.groups_claim ?? "groups";
    if (names && claim in names) throw new OidcPersonError("you are in more groups than Microsoft puts in a sign-in; ask your admin to send only the groups assigned to the application");
    const raw = claims[claim];
    groups = Array.isArray(raw) ? raw.filter((g): g is string => typeof g === "string").map((g) => g.toLowerCase()) : [];
  }
  return { sub, ...(email ? { email } : {}), ...(name ? { name } : {}), groups: [...new Set(groups)].sort() };
}

type GroupRow = NonNullable<NonNullable<IdentityConfig["membership"]>["groups"]>[number];

/**
 * The membership row an OIDC person signs in with, or why they may not: an
 * email outside the provider's domains gets nobody in; with mapped
 * membership, the union of their mapped groups' rows (a group row for one
 * project grants only on it), else the static row listed for their id,
 * else refused; with static membership, that row, or no roles at all.
 */
export function oidcMember(person: OidcPerson, identity: IdentityConfig, project?: string): MemberRow | { readonly refused: string } {
  const who = person.email ?? person.sub;
  const domains = identity.oidc?.email_domains ?? [];
  if (domains.length > 0 && !domains.some((d) => person.email?.endsWith(`@${d}`))) return { refused: `${who} is not in ${domains.join(" or ")}` };
  const membership = identity.membership;
  const listed = (membership?.static ?? []).find((r) => r.id.toLowerCase() === who || (r.aliases ?? []).some((a) => a.toLowerCase() === who));
  const aliases = [...new Set([...(listed?.aliases ?? []), ...(person.email ? [person.email] : [])])];
  if (membership?.source !== undefined && membership.source !== "static") {
    const rows = (membership.groups ?? []).filter((r) => person.groups.includes(r.group.toLowerCase()) && (r.project === undefined || r.project === project));
    if (rows.length > 0) {
      // A person's own row adds to what their groups give.
      const union = (pick: (r: GroupRow) => readonly string[] | undefined, own: readonly string[] | undefined): string[] | undefined => {
        const all = [...new Set([...rows.flatMap((r) => pick(r) ?? []), ...(own ?? [])])].sort();
        return all.length > 0 ? all : undefined;
      };
      const teams = union((r) => r.projects, listed?.teams);
      const owns = union((r) => r.owns_checks, listed?.owns_checks);
      const signs = union((r) => r.signs_for, listed?.signs_for);
      return {
        id: who, roles: [...new Set([...rows.flatMap((r) => r.roles), ...(listed?.roles ?? [])])].sort() as Role[], aliases,
        ...(listed?.project_roles ? { project_roles: listed.project_roles } : {}),
        ...(teams ? { teams } : {}), ...(owns ? { owns_checks: owns } : {}), ...(signs ? { signs_for: signs } : {}),
      };
    }
  }
  // Mapped: nobody gets in on a group the floor does not map. Static: in with no roles, seeing nothing, as before groups (ADR-048).
  if (!listed) return membership?.source !== undefined && membership.source !== "static" ? { refused: `${who} is in no group this floor maps to a role` } : { id: who, roles: [], ...(aliases.length > 0 ? { aliases } : {}) };
  return { ...listed, id: who, aliases };
}
