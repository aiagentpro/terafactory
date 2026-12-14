// People and roles from the floor (FR-FLOOR-01, design.md §13.3,
// ADR-048). Who may sign in and with which roles is floor.identity's static
// membership in agentic.config.yaml; the Settings page edits it, and every
// save is a policy change committed naming who made it. The floor re-reads
// membership on each request, so a change takes effect at once. At least one
// Admin always remains: only an Admin can change who signs in, so removing
// the last would lock everyone out of it.

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parse as parseYaml, parseDocument } from "yaml";

import { ConfigLoadError, loadConfigFromText, type LoadedConfig } from "../config/config-loader.ts";
import { FloorAuthError, parseIdentityConfig, type IdentityConfig, type MemberRow } from "../floor/auth.ts";
import { authzMatrix, PERSONAS } from "../floor/authz.ts";
import { currentRoles, LEGACY_ROLES, type CustomRole, type Role } from "../floor/roles.ts";
import type { Persona } from "../types/generated/vocabulary.ts";
import { canSavePolicy, commitPolicy, ConfigCommitError, defaultBase, type ConfigChangeActor } from "./config-commit.ts";
import { configPathFor } from "../config/managed-settings.ts";

// Bounds on what one save writes: a team's people, each a short list.
const MAX_MEMBERS = 500;
const MAX_ID_CHARS = 200;
const MAX_LIST = 50;
// An OIDC identity is the email the provider verified.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A local sign-in id is typed on the login page: letters, digits and . _ @ -.
const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
// A GitHub sign-in is the person's login: letters, digits and single hyphens.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export class PeopleError extends Error {
  constructor(message: string, readonly failure_mode: "people.invalid" | "people.last_admin" | "people.not_committable" | "people.write_failed") {
    super(message);
    this.name = "PeopleError";
  }
}

export interface PeopleView {
  readonly provider: IdentityConfig["provider"];
  readonly members: readonly MemberRow[];
  /** The roles a member may hold: the built-in ones in the matrix's order, then the custom ones. */
  readonly roles: readonly Role[];
  /** Roles the company named itself. */
  readonly custom_roles: readonly CustomRole[];
  /** Every capability with each built-in role's decision, for copying a role. */
  readonly capabilities: readonly { readonly id: string; readonly description: string; readonly decisions: Readonly<Record<string, string>> }[];
  /** The checks a QA or validation lead may own: the required gates, and "*" for every unit. */
  readonly checks: readonly string[];
  /** static: the people listed here; git_host_teams or idp_groups: roles from GitHub teams and identity-provider groups, people listed here as well. */
  readonly source: "static" | "git_host_teams" | "idp_groups";
  /** Each GitHub team's roles and the floor teams whose projects its members see. */
  readonly teams: readonly TeamMapping[];
  /** Each identity-provider group's roles. */
  readonly groups: readonly GroupMapping[];
  /** The ways people sign in: the provider, and a second one beside it. */
  readonly providers: readonly IdentityConfig["provider"][];
  /** The OIDC provider's preset, which says how its groups are named. */
  readonly oidc_preset?: NonNullable<IdentityConfig["oidc"]>["preset"];
  readonly can_commit: boolean;
  readonly base: string;
}

export type TeamMapping = NonNullable<NonNullable<IdentityConfig["membership"]>["teams"]>[number];
export type GroupMapping = NonNullable<NonNullable<IdentityConfig["membership"]>["groups"]>[number];
/** What one save of Access & roles may change beside the people: GitHub teams, identity-provider groups, custom roles; each kept when absent. */
export interface MembershipInput {
  readonly teams?: unknown;
  readonly groups?: unknown;
  readonly custom_roles?: unknown;
}
// A group as an identity provider names it: an email, an object id or a name.
const GROUP_KEY = /^[^\s\n\r\0][^\n\r\0]{0,255}$/;
// org/team-slug, as GitHub names a team.
const TEAM_KEY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The identity block as the config holds it; the local provider when there is none. */
function identityOf(config: LoadedConfig): IdentityConfig {
  return parseIdentityConfig(config.floor.identity);
}

/** People as the page shows them: the static members, or none yet (the floor then signs in one local operator). */
export function describePeople(consumerRoot: string, config: LoadedConfig): PeopleView {
  return peopleView(identityOf(config), [...config.certify.required_gates, "*"], { can_commit: canSavePolicy(consumerRoot), base: defaultBase(consumerRoot) });
}

/** Access & roles for an identity block, wherever it is kept (a project's config or a Team Server's server.yaml). */
export function peopleView(identity: IdentityConfig, checks: readonly string[], where: { readonly can_commit: boolean; readonly base: string }): PeopleView {
  const m = identity.membership;
  return {
    provider: identity.provider, providers: [identity.provider, ...(identity.additional_provider ? [identity.additional_provider] : [])], ...(identity.oidc?.preset ? { oidc_preset: identity.oidc.preset } : {}),
    members: m?.static ?? [], roles: [...PERSONAS, ...(m?.custom_roles ?? []).map((c) => c.id)], custom_roles: m?.custom_roles ?? [], capabilities: capabilityRows(), checks,
    source: m?.source ?? "static", teams: m?.teams ?? [], groups: m?.groups ?? [], ...where,
  };
}

/** The matrix's rows as Access & roles shows them when a role is copied; the composite review row is no capability. */
export function capabilityRows(): PeopleView["capabilities"] {
  return authzMatrix().capabilities.filter((c) => c.id !== "live_mutable_actions").map((c) => ({ id: c.id, description: (c as { description?: string }).description ?? c.id, decisions: c.decisions }));
}

/** One sample sign-in per role for local development: each lands on its own view. */
export function samplePeople(): MemberRow[] {
  return PERSONAS.map((role) => ({ id: `sample-${role.replace(/_/g, "-")}`, roles: [role], ...(role === "qa" ? { owns_checks: ["*"] } : {}) }));
}

const strings = (v: unknown, what: string, id: string): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MAX_LIST || !v.every((x) => typeof x === "string" && x.trim() !== "" && x.length <= MAX_ID_CHARS && !/[\n\r\0]/.test(x))) {
    throw new PeopleError(`${id}'s ${what} must be a list of names, one per line`, "people.invalid");
  }
  const list = [...new Set((v as string[]).map((x) => x.trim()))];
  return list.length > 0 ? list : undefined;
};

/** A list of roles as typed: the earlier names read forward, each built in or a defined custom role. */
function rolesOf(v: unknown, known: readonly string[]): Role[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new PeopleError("roles are a list", "people.invalid");
  const roles = currentRoles(v.map(String));
  const bad = roles.find((x) => !known.includes(x));
  if (bad !== undefined) throw new PeopleError(`${bad} is not a role; the roles are ${known.join(", ")}`, "people.invalid");
  return roles;
}

// A custom role's id: lower case, as roles are named in the matrix.
const CUSTOM_ROLE_ID = /^[a-z][a-z0-9_]{1,40}$/;
const DECISION_WORDS = new Set(["yes", "no", "read", "assigned", "relevant", "aggregate", "historical", "summary", "full", "own", "revision", "none", "except_change_policy"]);

/** Refuses a custom role the floor must not write: a built-in's name, copying no built-in role, or naming what is not a capability. */
export function checkedCustomRoles(input: unknown): CustomRole[] {
  if (!Array.isArray(input) || input.length > MAX_LIST) throw new PeopleError(`custom roles are a list of at most ${MAX_LIST}`, "people.invalid");
  const capabilities = new Set(authzMatrix().capabilities.map((c) => c.id));
  const seen = new Set<string>();
  return input.map((raw: unknown): CustomRole => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const id = typeof r["id"] === "string" ? r["id"].trim() : "";
    const name = typeof r["name"] === "string" ? r["name"].trim() : "";
    if (!CUSTOM_ROLE_ID.test(id)) throw new PeopleError(`${id || "a custom role"} needs an id of lower-case letters, digits and underscores`, "people.invalid");
    if ((PERSONAS as readonly string[]).includes(id) || id in LEGACY_ROLES) throw new PeopleError(`${id} is a built-in role: copy it under a name of your own`, "people.invalid");
    if (seen.has(id)) throw new PeopleError(`custom role ${id} is defined twice`, "people.invalid");
    seen.add(id);
    if (name === "" || name.length > 60) throw new PeopleError(`custom role ${id} needs a name people read, up to 60 characters`, "people.invalid");
    const from = String(r["from"] ?? "");
    if (!(PERSONAS as readonly string[]).includes(from)) throw new PeopleError(`custom role ${id} must copy a built-in role (${PERSONAS.join(", ")})`, "people.invalid");
    const caps = r["capabilities"] && typeof r["capabilities"] === "object" ? (r["capabilities"] as Record<string, unknown>) : {};
    for (const [cap, word] of Object.entries(caps)) {
      if (!capabilities.has(cap)) throw new PeopleError(`custom role ${id} names ${cap}, which is not a capability`, "people.invalid");
      if (typeof word !== "string" || !DECISION_WORDS.has(word)) throw new PeopleError(`custom role ${id} gives ${cap} the word ${String(word)}, which is not a decision`, "people.invalid");
    }
    return { id, name, from: from as Persona, ...(Object.keys(caps).length > 0 ? { capabilities: caps as Record<string, string> } : {}) };
  });
}

/** What changed among the custom roles, in words for the audit. */
export function customRoleChanges(before: readonly CustomRole[], after: readonly CustomRole[]): string[] {
  const was = new Map(before.map((c) => [c.id, c]));
  const now = new Map(after.map((c) => [c.id, c]));
  return [
    ...after.filter((c) => !was.has(c.id)).map((c) => `defined role ${c.id} (${c.name}, from ${c.from})`),
    ...before.filter((c) => !now.has(c.id)).map((c) => `removed role ${c.id}`),
    ...after.filter((c) => was.has(c.id) && JSON.stringify(was.get(c.id)) !== JSON.stringify(c)).map((c) => `changed role ${c.id} (${c.name})`),
  ];
}

/**
 * The membership a save makes, and what changed in words: people, GitHub
 * teams and custom roles each as given, or kept as they are when not given.
 * Refused when a role named is neither built in nor defined, or no Admin
 * would remain.
 */
export function nextMembership(identity: IdentityConfig, membersInput: unknown, input: MembershipInput = {}): { readonly membership: NonNullable<IdentityConfig["membership"]>; readonly changed: readonly string[] } {
  const now = identity.membership;
  const signsIn = (p: IdentityConfig["provider"]): boolean => identity.provider === p || identity.additional_provider === p;
  if (input.teams !== undefined && !signsIn("github")) throw new PeopleError("roles from GitHub teams need sign in with GitHub", "people.invalid");
  if (input.groups !== undefined && !signsIn("oidc")) throw new PeopleError("roles from identity-provider groups need sign-in through Google, Microsoft, Okta or another OIDC provider", "people.invalid");
  const custom = input.custom_roles !== undefined ? checkedCustomRoles(input.custom_roles) : now?.custom_roles ?? [];
  const known = [...PERSONAS, ...custom.map((c) => c.id)];
  const mapped = now?.source !== undefined && now.source !== "static";
  // Teams and groups already mapped stay mapped when only people are saved.
  const teams = input.teams !== undefined ? checkedTeams(input.teams, known) : mapped && now.teams ? now.teams.map((t) => ({ ...t })) : undefined;
  const groups = input.groups !== undefined ? checkedGroups(input.groups, known) : mapped && now.groups ? now.groups.map((g) => ({ ...g })) : undefined;
  if (input.teams === undefined) for (const t of teams ?? []) rolesOf(t.roles, known);
  if (input.groups === undefined) for (const g of groups ?? []) rolesOf(g.roles, known);
  const keepsSource = mapped && teams === undefined && groups === undefined;
  const source: NonNullable<IdentityConfig["membership"]>["source"] = teams !== undefined ? "git_host_teams" : groups !== undefined ? "idp_groups" : keepsSource ? now.source : "static";
  // With two ways to sign in, a person is their verified email, the same through either.
  const idKind = identity.additional_provider ? "oidc" : identity.provider;
  const rows = checkedMembers(membersInput, idKind, [...(teams ?? []), ...(groups ?? [])], known, source !== "static");
  const changed = [
    ...customRoleChanges(now?.custom_roles ?? [], custom), ...peopleChanges(now?.static ?? [], rows),
    ...(teams !== undefined ? teamChanges(now?.teams ?? [], teams) : []), ...(groups !== undefined ? groupChanges(now?.groups ?? [], groups) : []),
  ];
  const membership: NonNullable<IdentityConfig["membership"]> = {
    source,
    ...(teams !== undefined ? { teams } : {}),
    ...(groups !== undefined ? { groups } : {}),
    ...(source === "static" || rows.length > 0 ? { static: rows } : {}),
    ...(custom.length > 0 ? { custom_roles: custom } : {}),
  };
  return { membership, changed };
}

/** Refuses a group mapping the floor must not write: a blank or multi-line name, mapped twice, or a role outside the matrix. */
export function checkedGroups(input: unknown, known: readonly string[] = PERSONAS): GroupMapping[] {
  if (!Array.isArray(input) || input.length > MAX_MEMBERS) throw new PeopleError(`groups is a list of at most ${MAX_MEMBERS} identity-provider groups`, "people.invalid");
  const seen = new Set<string>();
  return input.map((raw: unknown): GroupMapping => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const group = typeof r["group"] === "string" ? r["group"].trim() : "";
    if (!GROUP_KEY.test(group)) throw new PeopleError(`${group || "a group"} is not a group: write it as your identity provider names it (an email, an object id or a name), on one line`, "people.invalid");
    if (seen.has(group.toLowerCase())) throw new PeopleError(`${group} is mapped twice`, "people.invalid");
    seen.add(group.toLowerCase());
    const roles = rolesOf(r["roles"], known);
    if (roles.length === 0) throw new PeopleError(`${group} needs at least one role`, "people.invalid");
    const project = typeof r["project"] === "string" && r["project"].trim() !== "" ? r["project"].trim() : undefined;
    const projects = strings(r["projects"], "projects", group);
    const owns = strings(r["owns_checks"], "owned checks", group);
    const signs = strings(r["signs_for"], "sign-off roles", group);
    return { group, roles, ...(project ? { project } : {}), ...(projects ? { projects } : {}), ...(owns ? { owns_checks: owns } : {}), ...(signs ? { signs_for: signs } : {}) };
  });
}

/** What changed in the group mapping, in words for the commit. */
export function groupChanges(before: readonly GroupMapping[], after: readonly GroupMapping[]): string[] {
  const was = new Map(before.map((g) => [g.group, g]));
  const now = new Map(after.map((g) => [g.group, g]));
  return [
    ...after.filter((g) => !was.has(g.group)).map((g) => `mapped group ${g.group} (${g.roles.join(", ")})`),
    ...before.filter((g) => !now.has(g.group)).map((g) => `unmapped group ${g.group}`),
    ...after.filter((g) => was.has(g.group) && JSON.stringify(was.get(g.group)) !== JSON.stringify(g)).map((g) => `changed group ${g.group} (${g.roles.join(", ")})`),
  ];
}

/** Refuses a team mapping the floor must not write: not org/slug, mapped twice, or a role outside the matrix. */
export function checkedTeams(input: unknown, known: readonly string[] = PERSONAS): TeamMapping[] {
  if (!Array.isArray(input) || input.length > MAX_MEMBERS) throw new PeopleError(`teams is a list of at most ${MAX_MEMBERS} GitHub teams`, "people.invalid");
  const seen = new Set<string>();
  return input.map((raw: unknown): TeamMapping => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const team = typeof r["team"] === "string" ? r["team"].trim() : "";
    if (!TEAM_KEY.test(team)) throw new PeopleError(`${team || "a team"} is not a GitHub team: write it as organization/team-slug`, "people.invalid");
    if (seen.has(team.toLowerCase())) throw new PeopleError(`${team} is mapped twice`, "people.invalid");
    seen.add(team.toLowerCase());
    // A role named before ADR-078 is saved as the role it became.
    const roles = rolesOf(r["roles"], known);
    if (roles.length === 0) throw new PeopleError(`${team} needs at least one role`, "people.invalid");
    const project = typeof r["project"] === "string" && r["project"].trim() !== "" ? r["project"].trim() : undefined;
    const projects = strings(r["projects"], "projects", team);
    const owns = strings(r["owns_checks"], "owned checks", team);
    const signs = strings(r["signs_for"], "sign-off roles", team);
    return { team, roles, ...(project ? { project } : {}), ...(projects ? { projects } : {}), ...(owns ? { owns_checks: owns } : {}), ...(signs ? { signs_for: signs } : {}) };
  });
}

/** Refuses what the floor must not write: a bad or repeated id, a role outside the matrix, no operator left (unless GitHub teams grant one). */
export function checkedMembers(input: unknown, provider: IdentityConfig["provider"], mappings?: readonly (TeamMapping | GroupMapping)[], known: readonly string[] = PERSONAS, mapped = mappings !== undefined): MemberRow[] {
  if (!Array.isArray(input) || input.length > MAX_MEMBERS) throw new PeopleError(`people is a list of at most ${MAX_MEMBERS} members`, "people.invalid");
  const seen = new Set<string>();
  const rows = input.map((raw: unknown): MemberRow => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const id = typeof r["id"] === "string" ? r["id"].trim() : "";
    if (id === "" || id.length > MAX_ID_CHARS) throw new PeopleError("every member needs a sign-in id", "people.invalid");
    const valid = provider === "oidc" ? EMAIL.test(id) : provider === "github" ? GITHUB_LOGIN.test(id) : LOCAL_ID.test(id);
    if (!valid) {
      throw new PeopleError(provider === "oidc" ? `${id} is not an email: with OIDC sign-in a member is the email the provider verifies` : provider === "github" ? `${id} is not a GitHub login` : `${id} is not a sign-in id: letters, digits and . _ @ -`, "people.invalid");
    }
    const key = provider === "local" ? id : id.toLowerCase();
    if (seen.has(key)) throw new PeopleError(`${id} is listed twice`, "people.invalid");
    seen.add(key);
    const roles = rolesOf(r["roles"], known);
    // Roles on one project each: a person may hold roles on some projects only.
    const projectRoles = r["project_roles"] && typeof r["project_roles"] === "object" && !Array.isArray(r["project_roles"])
      ? Object.fromEntries(Object.entries(r["project_roles"] as Record<string, unknown>).map(([p, list]) => [p.trim(), rolesOf(list, known)] as const).filter(([p, list]) => p !== "" && list.length > 0))
      : {};
    if (roles.length === 0 && Object.keys(projectRoles).length === 0) throw new PeopleError(`${id} needs at least one role`, "people.invalid");
    const aliases = strings(r["aliases"], "aliases", id);
    const owns = strings(r["owns_checks"], "owned checks", id);
    const teams = strings(r["teams"], "teams", id);
    const signs = strings(r["signs_for"], "sign-off roles", id);
    const badSign = signs?.find((x) => !/^[a-z][a-z0-9_]*$/.test(x));
    if (badSign !== undefined) throw new PeopleError(`${badSign} is not a sign-off role name (lower case, digits and underscores)`, "people.invalid");
    return { id, roles, ...(Object.keys(projectRoles).length > 0 ? { project_roles: projectRoles } : {}), ...(aliases ? { aliases } : {}), ...(owns ? { owns_checks: owns } : {}), ...(teams ? { teams } : {}), ...(signs ? { signs_for: signs } : {}) };
  });
  // With teams or groups, an Admin may come from one; with nothing mapped or listed, the organization's owners are the first admins.
  const all = mappings ?? [];
  const mappedAdmin = mapped && (all.some((t) => t.roles.includes("admin")) || (all.length === 0 && rows.length === 0));
  if (!mappedAdmin && !rows.some((r) => r.roles.includes("admin"))) {
    throw new PeopleError("at least one Admin must remain: only an Admin can change who signs in, so without one nobody could add people again", "people.last_admin");
  }
  return rows;
}

/** What changed between two member lists, in words for the commit: added, removed, and whose roles or checks changed. */
export function peopleChanges(before: readonly MemberRow[], after: readonly MemberRow[]): string[] {
  const was = new Map(before.map((r) => [r.id, r]));
  const now = new Map(after.map((r) => [r.id, r]));
  const roles = (r: MemberRow): string => r.roles.join(", ");
  return [
    ...after.filter((r) => !was.has(r.id)).map((r) => `added ${r.id} (${roles(r)}${r.owns_checks ? `; owns ${r.owns_checks.join(", ")}` : ""})`),
    ...before.filter((r) => !now.has(r.id)).map((r) => `removed ${r.id}`),
    ...after.filter((r) => was.has(r.id) && JSON.stringify(was.get(r.id)) !== JSON.stringify(r)).map((r) => `changed ${r.id} (${roles(r)})`),
  ];
}

/** The config text with membership set to `rows` (and, with GitHub teams, `teams`); the provider and its settings are left as they are. */
export function withMembers(text: string, rows: readonly MemberRow[], teams?: readonly TeamMapping[]): string {
  const listed = rows.map((r) => ({ ...r, roles: [...r.roles] }));
  return withMembership(text, teams !== undefined
    ? { source: "git_host_teams", teams: teams.map((t) => ({ ...t, roles: [...t.roles] })), ...(listed.length > 0 ? { static: listed } : {}) }
    : { source: "static", static: listed });
}

/** The config text with floor.identity.membership set; the provider and its settings are left as they are. */
export function withMembership(text: string, membership: NonNullable<IdentityConfig["membership"]>): string {
  const doc = parseDocument(text);
  if (!doc.hasIn(["floor", "identity", "provider"])) doc.setIn(["floor", "identity", "provider"], "local");
  doc.setIn(["floor", "identity", "membership"], JSON.parse(JSON.stringify(membership)) as unknown);
  return String(doc);
}

/** What changed in the GitHub team mapping, in words for the commit. */
export function teamChanges(before: readonly TeamMapping[], after: readonly TeamMapping[]): string[] {
  const was = new Map(before.map((t) => [t.team, t]));
  const now = new Map(after.map((t) => [t.team, t]));
  return [
    ...after.filter((t) => !was.has(t.team)).map((t) => `mapped team ${t.team} (${t.roles.join(", ")})`),
    ...before.filter((t) => !now.has(t.team)).map((t) => `unmapped team ${t.team}`),
    ...after.filter((t) => was.has(t.team) && JSON.stringify(was.get(t.team)) !== JSON.stringify(t)).map((t) => `changed team ${t.team} (${t.roles.join(", ")})`),
  ];
}

/**
 * Saves the people: refused unless a policy change can be committed here,
 * when a member is not valid, or when no operator would remain; otherwise
 * written and committed naming `who`. Returns what changed, in words.
 */
export async function savePeople(consumerRoot: string, terafactoryRoot: string, input: unknown, who: ConfigChangeActor, mappings: MembershipInput = {}): Promise<{ readonly changed: readonly string[]; readonly committed: boolean }> {
  if (!canSavePolicy(consumerRoot)) throw new PeopleError(`people are committed on a policy branch cut from ${defaultBase(consumerRoot)}; check out ${defaultBase(consumerRoot)} or the open tera/policy- branch first`, "people.not_committable");
  const path = configPathFor(consumerRoot);
  const original = readFileSync(path, "utf8");
  const identity = identityOf(await loadConfigFromText(original, terafactoryRoot, consumerRoot));
  const { membership, changed } = nextMembership(identity, input, mappings);
  if (changed.length === 0) return { changed: [], committed: false };
  const next = withMembership(original, membership);
  try {
    parseIdentityConfig((await loadConfigFromText(next, terafactoryRoot, consumerRoot)).floor.identity);
  } catch (err) {
    if (err instanceof ConfigLoadError || err instanceof FloorAuthError) throw new PeopleError(err.message, "people.invalid");
    throw err;
  }
  writeFileSync(path, next);
  try {
    return { changed, committed: commitPolicy(consumerRoot, ["agentic.config.yaml"], `Change floor people: ${changed.join("; ")} (terafactory floor)`, who) };
  } catch (err) {
    writeFileSync(path, original);
    if (err instanceof ConfigCommitError) throw new PeopleError(err.message, "people.write_failed");
    throw err;
  }
}

/**
 * The static membership in the working tree's agentic.config.yaml, re-read
 * when the file changes, for the floor's sign-in: a member added or removed
 * on Settings signs in, or is refused, on their next request. Undefined when
 * the file lists nobody; null when it cannot be read now, so the floor keeps
 * the membership it last knew.
 */
export function liveMembership(consumerRoot: string): () => IdentityConfig["membership"] | null {
  const path = configPathFor(consumerRoot);
  let seen = -1;
  let cached: IdentityConfig["membership"] | null = null;
  return () => {
    // Not set up yet: the floor's own start-up identity stands.
    if (!existsSync(path)) return cached;
    try {
      const mtime = statSync(path).mtimeMs;
      if (mtime !== seen) {
        const doc = parseYaml(readFileSync(path, "utf8")) as { floor?: { identity?: unknown } } | null;
        cached = doc?.floor?.identity ? parseIdentityConfig(doc.floor.identity).membership : undefined;
        seen = mtime;
      }
    } catch (err) {
      // A file mid-edit or invalid: sign-in keeps what it last read; the loader refuses such a file with its own error.
      process.stderr.write(`${JSON.stringify({ event: "floor.membership_unreadable", failure_mode: "floor.identity_invalid", detail: err instanceof Error ? err.message : String(err) })}\n`);
    }
    return cached;
  };
}
