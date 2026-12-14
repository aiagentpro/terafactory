/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/harness-activity.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadHarnessActivity {
  kind: "message" | "command" | "file_change" | "tool_call";
  text: string;
}
