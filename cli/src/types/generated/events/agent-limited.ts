/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/agent-limited.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadAgentLimited {
  agent: string;
  station: string;
  until: string;
  handed_to: string | null;
}
