/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/notify-failed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadNotifyFailed {
  notification: "terminal" | "halt" | "release" | "rollback" | "person" | "agent_limit";
  to?: string;
  adapter: string;
  reason: string;
}
