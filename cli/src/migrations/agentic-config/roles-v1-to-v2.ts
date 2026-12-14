// agentic.config.yaml: floor.identity membership names the company roles of
// ADR-078 (matrix v2). Before, it named the seven earlier roles;
// each is read as the roles it became (cli/src/floor/roles.ts), the static
// rows' and GitHub team rows' alike. The file itself is rewritten the next
// time people are saved on the floor.

import { currentRoles, hasLegacyRoles } from "../../floor/roles.ts";

type Rows = readonly Record<string, unknown>[];

function membershipOf(doc: unknown): { readonly static?: Rows; readonly teams?: Rows } | undefined {
  const m = (doc as { floor?: { identity?: { membership?: unknown } } } | null)?.floor?.identity?.membership;
  return m && typeof m === "object" ? (m as { static?: Rows; teams?: Rows }) : undefined;
}

const legacyRow = (r: Record<string, unknown>): boolean => Array.isArray(r["roles"]) && hasLegacyRoles(r["roles"] as unknown[]);

/** Whether this parsed config's membership still names an earlier role. */
export function needsMigration(doc: unknown): boolean {
  const m = membershipOf(doc);
  return [...(m?.static ?? []), ...(m?.teams ?? [])].some(legacyRow);
}

/** The identity block (floor.identity) with its roles read as the company roles; anything else unchanged. Pure. */
export function migrateIdentity<T>(identity: T): T {
  const m = (identity as { membership?: { static?: Rows; teams?: Rows } } | null)?.membership;
  if (!m) return identity;
  const rows = (list: Rows | undefined): Rows | undefined => list?.map((r) => (legacyRow(r) ? { ...r, roles: currentRoles(r["roles"] as string[]) } : r));
  const next = { ...m, ...(m.static ? { static: rows(m.static) } : {}), ...(m.teams ? { teams: rows(m.teams) } : {}) };
  return { ...(identity as object), membership: next } as T;
}

/** The config with floor.identity's roles migrated; any other config is returned unchanged. Pure: the input is not modified. */
export function migrate(doc: unknown): unknown {
  if (!needsMigration(doc)) return doc;
  const d = doc as { floor: { identity: unknown } };
  return { ...d, floor: { ...d.floor, identity: migrateIdentity(d.floor.identity) } };
}
