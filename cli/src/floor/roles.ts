// The roles before ADR-078 and the company roles they became.
// Configs, membership and trial sign-ins that still name the earlier roles
// are read through this map; events recorded under them keep those names
// and are read through it too, never rewritten, so hash chains stay intact.
// An operator becomes the Admin and the Engineering Lead together: everything
// an operator could do before stays possible (the Delivery Lead's grants are
// a subset of the Engineering Lead's).

import type { Persona } from "../types/generated/vocabulary.ts";

/** Each earlier role name and the roles it is read as now. */
export const LEGACY_ROLES: Readonly<Record<string, readonly Persona[]>> = {
  operator: ["admin", "engineering_lead"],
  requester: ["stakeholder"],
  qa_validation: ["qa"],
  manager: ["executive"],
};

/** `roles` with every earlier name read as its company roles, in first-seen order, without repeats; unknown names are kept for the schema to refuse. */
export function currentRoles(roles: readonly string[]): string[] {
  return [...new Set(roles.flatMap((r): readonly string[] => LEGACY_ROLES[r] ?? [r]))];
}

/** Whether any of `roles` is an earlier name. */
export function hasLegacyRoles(roles: readonly unknown[]): boolean {
  return roles.some((r) => typeof r === "string" && r in LEGACY_ROLES);
}

/** Each role's name as people read it: the job titles of ADR-078. */
export const ROLE_NAMES: Readonly<Record<Persona, string>> = {
  admin: "Admin", engineering_lead: "Engineering Lead", delivery_lead: "Delivery Lead", product_owner: "Product Owner", engineer: "Engineer",
  qa: "QA", reviewer: "Reviewer", auditor: "Auditor", executive: "Executive", stakeholder: "Stakeholder",
};

/** A role a person holds: a built-in one, or a custom role's id. */
export type Role = Persona | (string & {});

/** A role a company names itself: a copy of a built-in role's capabilities, some changed. */
export interface CustomRole {
  readonly id: string;
  readonly name: string;
  readonly from: Persona;
  /** Capability id to decision word, over the role it copies. */
  readonly capabilities?: Readonly<Record<string, string>>;
}

/** A role's name as people read it: a built-in's job title, a custom role's own name, else its id. */
export function roleName(role: Role, custom: readonly CustomRole[] = []): string {
  return (ROLE_NAMES as Readonly<Record<string, string>>)[role] ?? custom.find((c) => c.id === role)?.name ?? role;
}
