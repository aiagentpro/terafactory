/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/envelope.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface EventEnvelope {
  schema_version: 1;
  /**
   * ULID — sortable, unique, the replay cursor.
   */
  event_id: string;
  ts: string;
  trace_id: string;
  run_id: string;
  unit_id?: string | null;
  attempt_no?: number | null;
  actor: {
    kind: "system" | "operator" | "harness" | "pack" | "adapter";
    id: string;
  };
  type: string;
  payload: {
    [k: string]: unknown;
  };
  prev_hash?: string | null;
  content_hash?: string | null;
}
