/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/agent-plan-updated.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadAgentPlanUpdated {
  station: string;
  entries: {
    step: string;
    status: "pending" | "in_progress" | "completed";
  }[];
}
