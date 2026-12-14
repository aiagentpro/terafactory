/* eslint-disable */
/**
 * Generated from factory/schema/contracts/vocabulary.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "unit_state".
 */
export type UnitState =
  | "queued"
  | "planned"
  | "building"
  | "verifying"
  | "certified"
  | "releasing"
  | "released"
  | "halted"
  | "superseded";
/**
 * Display name for a unit_state on the floor (docs/design.md §7.3, §13.6).
 *
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "station".
 */
export type Station = "Backlog" | "Planned" | "Building" | "Testing" | "Certified" | "Releasing" | "Released";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "bootstrap_outcome".
 */
export type BootstrapOutcome =
  | "green"
  | "green_with_baseline"
  | "static_proven"
  | "needs_input"
  | "unconverged"
  | "empty";
/**
 * FR-VERIFY-03 — the only four valid gate outcomes.
 *
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "gate_outcome".
 */
export type GateOutcome = "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "check_scope".
 */
export type CheckScope = "narrow" | "full";
/**
 * Why a stored evidence record cannot be used (FR-VERIFY-01/02). A defect is never a gate outcome — the certifier treats the gate as having no record.
 *
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "evidence_defect".
 */
export type EvidenceDefect =
  | "unparseable"
  | "schema_invalid"
  | "content_hash_mismatch"
  | "location_mismatch"
  | "artifact_missing"
  | "artifact_digest_mismatch";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "certificate_verdict".
 */
export type CertificateVerdict = "CERTIFIED" | "NOT_CERTIFIED" | "FAILED";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "eligibility_decision".
 */
export type EligibilityDecision = "PASS" | "FAIL";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "question_category".
 */
export type QuestionCategory =
  | "requirement_unclear"
  | "requirements_conflict"
  | "decision_needed"
  | "information_missing"
  | "access_needed";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "recovery_action".
 */
export type RecoveryAction = "resume" | "repair_environment" | "correct_input" | "change_policy" | "supersede_revision";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "actor_kind".
 */
export type ActorKind = "system" | "operator" | "harness" | "pack" | "adapter";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "verifier_mode".
 */
export type VerifierMode = "self_certified" | "independent";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "run_terminal_state".
 */
export type RunTerminalState = "released" | "halted" | "superseded";
/**
 * The floor's roles, the job titles companies use (ADR-078, PRD §8.4/§9.5).
 *
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "persona".
 */
export type Persona =
  | "admin"
  | "engineering_lead"
  | "delivery_lead"
  | "product_owner"
  | "engineer"
  | "qa"
  | "reviewer"
  | "auditor"
  | "executive"
  | "stakeholder";
/**
 * A role as an event recorded it. Events written before ADR-078 carry the seven earlier names, read through an alias (cli/src/floor/roles.ts) and never rewritten, so hash chains stay intact.
 *
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "persona_recorded".
 */
export type PersonaRecorded = Persona | ("requester" | "operator" | "qa_validation" | "manager");
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "runner_kind".
 */
export type RunnerKind = "local" | "docker" | "github-actions" | "kubernetes" | "fargate";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "isolation_level".
 */
export type IsolationLevel = "none" | "container" | "gvisor" | "vm";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "agent_id".
 */
export type AgentId = "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh";
/**
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "agent_protocol".
 */
export type AgentProtocol = "codex-app-server" | "acp";
/**
 * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
 *
 * This interface was referenced by `CanonicalVocabularies`'s JSON-Schema
 * via the `definition` "usd_source".
 */
export type UsdSource = "reported" | "rate_card";

export interface CanonicalVocabularies {
  [k: string]: unknown;
}
