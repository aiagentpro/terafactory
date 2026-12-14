/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/intake-relationship-changed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadIntakeRelationshipChanged {
  requester: string | null;
  assignees: string[];
  blocked_by?: string[];
  url?: string;
}
