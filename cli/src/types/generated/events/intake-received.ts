/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/intake-received.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadIntakeReceived {
  source_key: string;
  delivery_id?: string;
  title?: string;
  url?: string;
  requester?: string | null;
  assignees?: string[];
  blocked_by?: string[];
}
