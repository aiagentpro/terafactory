// The wire shapes of the organization pages' calls, as the hosted platform
// serves them. They are written here, not imported, so the open client does not
// reach into the closed platform (ADR-121); tests/platform/org-wire-types.test.ts
// proves each equal to the platform's own type.

import type { CustomRole } from "../../cli/src/floor/roles.ts";

export interface OrgView {
  readonly organization: { readonly slug: string; readonly name: string; readonly join_domains: readonly string[]; readonly join_role: string };
  readonly members: readonly { readonly account_id: string; readonly email: string; readonly name: string | null; readonly roles: readonly string[]; readonly signs_for: readonly string[] }[];
  readonly invitations: readonly { readonly id: string; readonly email: string; readonly roles: readonly string[]; readonly expires_at: string }[];
  readonly teams: readonly { readonly id: string; readonly name: string; readonly source: string | null; readonly members: readonly string[]; readonly signs_for: readonly string[] }[];
  readonly projects: readonly { readonly id: string; readonly slug: string; readonly name: string; readonly repo_url: string }[];
  readonly bindings: readonly { readonly id: string; readonly role: string; readonly project_id: string | null; readonly team_id: string | null; readonly account_id: string | null }[];
  readonly custom_roles: readonly CustomRole[];
  readonly roles: readonly string[];
  /** The sign-off roles terafactory's own packs ask for, offered beside any the organization already uses. */
  readonly sign_off_roles: readonly string[];
  /** Whether any agent's model key is saved for the organization; set by the platform's server, which keeps them. */
  readonly agent_key_saved?: boolean;
}

export interface ApprovalItem {
  readonly project: string;
  readonly unit_id: string;
  readonly title: string | null;
  /** The roles it waits for that the person holds. */
  readonly roles: readonly string[];
  readonly controls: readonly { readonly control_id: string; readonly title: string; readonly role: string }[];
  readonly since: string;
  /** Its page, at the report with the Sign buttons. */
  readonly link: string;
}

export interface SsoView {
  readonly config: { readonly kind: string; readonly preset: string | null; readonly issuer: string | null; readonly client_id: string | null; readonly github_org: string | null; readonly required: boolean } | null;
  readonly domains: readonly { readonly domain: string; readonly verified: boolean; readonly record: string; readonly value: string }[];
}

export interface OrgSummary {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly plan: string;
  readonly members: number;
  readonly created_at: string;
}
