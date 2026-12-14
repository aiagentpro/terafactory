/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/operator-action.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadOperatorAction {
  action:
    | "intake"
    | "stop_unit"
    | "stop_line"
    | "recover"
    | "export"
    | "open"
    | "file_fix"
    | "give_back"
    | "clarify"
    | "answer"
    | "grant_exception"
    | "sign_control"
    | "change_settings"
    | "approve_criteria"
    | "raise_limit"
    | "session_start"
    | "session_renew"
    | "session_step_up"
    | "session_revoke"
    | "session_expire"
    | "skip_tracker"
    | "merge_first_change"
    | "merge_without_certificate"
    | "discard_plan";
  target?: string | null;
  outcome: string;
  roles?: (
    | (
        | "admin"
        | "engineering_lead"
        | "delivery_lead"
        | "product_owner"
        | "engineer"
        | "qa"
        | "reviewer"
        | "auditor"
        | "executive"
        | "stakeholder"
      )
    | ("requester" | "operator" | "qa_validation" | "manager")
  )[];
}
