/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/context-unavailable.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadContextUnavailable {
  provider_id: string;
  reason: "no_command_or_url" | "command_not_found" | "command_unparseable" | "graph_missing";
}
