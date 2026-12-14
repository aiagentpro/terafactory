/* eslint-disable */
/**
 * Generated from factory/schema/contracts/budget-ledger.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface BudgetLedger {
  schema_version: 1;
  scope: "run" | "unit";
  /**
   * run_id when scope=run, unit_id when scope=unit.
   */
  subject_id: string;
  spent: {
    tokens: number;
    usd: number;
    wall_clock_seconds: number;
    attempts: number;
  };
  /**
   * Snapshot of the limits this ledger is checked against at the time it was last evaluated (factory.budget.* for scope=run, factory.budget.tokens_per_ticket/usd_per_ticket for scope=unit). A null limit means unbounded.
   *
   */
  limits: {
    max_tokens?: number | null;
    max_usd?: number | null;
    max_wall_clock_seconds?: number | null;
  };
  exceeded: boolean;
  exceeded_reason?: "max_tokens" | "max_usd" | "max_wall_clock_seconds";
  updated_at: string;
}
