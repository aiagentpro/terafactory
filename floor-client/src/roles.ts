// Each role's name as people read it (ADR-078), shared with the server.

import { ROLE_NAMES } from "../../cli/src/floor/roles.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";

export const ROLE_LABEL = ROLE_NAMES;

/** A person's roles in words, for the sidebar and pages. */
export const rolesText = (roles: readonly Persona[]): string => roles.map((r) => ROLE_LABEL[r] ?? r).join(", ");
