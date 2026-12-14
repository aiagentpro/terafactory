/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/run-terminal.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadRunTerminal {
  terminal_state: "released" | "halted" | "superseded";
}
