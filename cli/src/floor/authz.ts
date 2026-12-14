// Floor authorization (W7-AUTH-002, design.md §13.3-§13.4, PRD §9.5,
// FR-PERSONA-01). The capability x persona matrix is data
// (factory/schema/authz-matrix.yaml); this module gives each decision word
// its meaning and is called before a projection is built. Actions, row
// visibility and field reads all take the union of a person's roles: a role
// added never takes access away (ADR-113, PRD §8.5).

import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { factoryDir } from "../adapters/loader.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { Persona } from "../types/generated/vocabulary.ts";
import type { CustomRole, Role } from "./roles.ts";

export type Decision =
  | "yes" | "no" | "read" | "assigned" | "relevant" | "aggregate" | "historical" | "summary"
  | "full" | "own" | "revision" | "closed_operator_set" | "assigned_recovery" | "none"
  /** Grants nothing, like `none`: a role that is not about delivery (Admin) neither grants nor narrows a person's other roles. */
  | "neutral"
  /** Every typed recovery but change_policy (the Delivery Lead, ADR-078). */
  | "except_change_policy";

export type Capability =
  | "own_ticket_status" | "all_active_units" | "redacted_transcript" | "diff_and_files" | "gate_evidence" | "policy"
  | "stop_own_unit" | "stop_factory" | "typed_recovery" | "evidence_export" | "enter_work" | "target_backlog" | "approve_criteria" | "raise_limit" | "merge_pull_request"
  | "configure_connections" | "manage_credentials" | "manage_people" | "configure_policy" | "grant_exception" | "sign_control" | "routing_telemetry" | "signed_history" | "team_view" | "estate_view" | "estate_source";

/** The roles in the matrix's order (ADR-078). */
export const PERSONAS: readonly Persona[] = ["admin", "engineering_lead", "delivery_lead", "product_owner", "engineer", "qa", "reviewer", "auditor", "executive", "stakeholder"];

export interface Matrix {
  readonly schema_version: 2;
  readonly capabilities: readonly { readonly id: string; readonly decisions: Readonly<Record<Persona, Decision>> }[];
}

/**
 * What a request touches. Relationship flags come from recorded facts
 * (relationships.ts): the requester and assignees intake recorded, the gates
 * a QA lead owns; an unrecorded relationship is false and its decision denies.
 */
export interface Subject {
  readonly runSettled?: boolean;
  /** The request asks only for aggregate numbers (counts, throughput), no unit's details. */
  readonly aggregate?: boolean;
  /** The request asks only for a summary (outcomes, not evidence bodies). */
  readonly summary?: boolean;
  readonly own?: boolean;
  readonly assigned?: boolean;
  readonly relevant?: boolean;
  readonly revision?: boolean;
  /** A unit held for a sign-off role this person holds, or one they signed: that unit alone, at the report's level, never its transcript or evidence. */
  readonly signer?: boolean;
  /** A typed recovery that changes policy (change_policy), which except_change_policy withholds. */
  readonly policyChange?: boolean;
}

export class AuthzDeniedError extends Error {
  readonly failure_mode = "authz.denied";
  constructor(readonly capability: Capability, readonly roles: readonly Role[], readonly rule: string) {
    super(`${capability} denied: ${rule}`);
    this.name = "AuthzDeniedError";
  }
}

let loaded: Matrix | undefined;

/** The matrix from factory/schema/authz-matrix.yaml, validated against its contract once per process. */
export function authzMatrix(): Matrix {
  if (loaded) return loaded;
  const raw = parseYaml(readFileSync(join(factoryDir(), "schema", "authz-matrix.yaml"), "utf8")) as unknown;
  const check = contractValidator().check("authz-matrix.schema.yaml", raw);
  if (!check.ok) throw new Error(`authz-matrix.yaml is invalid: ${describeContractErrors(check.errors)}`);
  loaded = raw as Matrix;
  return loaded;
}

// The custom roles in force: set from membership whenever the sign-in reads it, so every check in this process sees the same roles.
let custom: ReadonlyMap<string, CustomRole> = new Map();
// On the hosted platform, one organization's custom roles for one request and everything it awaits (ADR-080); they win over the process's.
const scoped = new AsyncLocalStorage<ReadonlyMap<string, CustomRole>>();

/** Runs `fn` with `roles` as the custom roles of every check it makes, and of every check in what it awaits. */
export function withCustomRoles<T>(roles: readonly CustomRole[], fn: () => T): T {
  return scoped.run(new Map(roles.map((r) => [r.id, r])), fn);
}

/** Puts `roles` in force for every check; a role no longer defined grants nothing from then on. */
export function defineCustomRoles(roles: readonly CustomRole[]): void {
  custom = new Map(roles.map((r) => [r.id, r]));
}

/**
 * The matrix with `roles` as columns of their own, for a platform serving
 * many organizations (ADR-080): each request passes its organization's
 * matrix to the checks, so one organization's custom roles never reach
 * another's, and nothing is held in process-wide state.
 */
export function matrixWithCustomRoles(roles: readonly CustomRole[], base: Matrix = authzMatrix()): Matrix {
  if (roles.length === 0) return base;
  return {
    ...base,
    capabilities: base.capabilities.map((row) => ({
      ...row,
      decisions: { ...row.decisions, ...Object.fromEntries(roles.map((r) => [r.id, (r.capabilities?.[row.id] as Decision | undefined) ?? (row.decisions as Readonly<Record<string, Decision>>)[r.from] ?? "none"])) },
    })),
  } as Matrix;
}

/** The custom roles in force. */
export function customRoles(): readonly CustomRole[] {
  return [...custom.values()];
}

/**
 * A role's decision for a capability: a built-in role's from the matrix; a
 * custom role's own word where it changes one, else that of the role it
 * copies; an unknown role's is none, so it grants nothing.
 */
export function decisionFor(capability: Capability, role: Role, matrix: Matrix = authzMatrix()): Decision {
  const row = matrix.capabilities.find((c) => c.id === capability);
  if (!row) throw new Error(`authz-matrix.yaml has no row ${capability}`);
  const builtIn = (row.decisions as Readonly<Record<string, Decision>>)[role];
  if (builtIn !== undefined) return builtIn;
  const c = (scoped.getStore() ?? custom).get(role);
  if (!c) return "none";
  return (c.capabilities?.[capability] as Decision | undefined) ?? row.decisions[c.from];
}

/** Whether one decision word grants access to `subject`. Unknown or relationship words without a recorded fact deny. */
export function grants(decision: Decision, subject: Subject): boolean {
  switch (decision) {
    case "yes":
    case "read":
    case "full":
    case "closed_operator_set":
      return true;
    case "aggregate":
      return subject.aggregate === true;
    case "summary":
      return subject.summary === true || subject.aggregate === true;
    case "historical":
      return subject.runSettled === true;
    case "own":
      return subject.own === true;
    case "assigned":
    case "assigned_recovery":
      return subject.assigned === true;
    case "relevant":
      return subject.relevant === true;
    case "revision":
      return subject.revision === true;
    case "except_change_policy":
      return subject.policyChange !== true;
    case "no":
    case "none":
    case "neutral":
      return false;
  }
}

/** Union over roles: any role that grants is enough. Used for actions, for which units and runs are visible, and for field classes (ADR-113). */
export function anyRoleGrants(capability: Capability, roles: readonly Role[], subject: Subject, matrix?: Matrix): boolean {
  return roles.some((r) => grants(decisionFor(capability, r, matrix), subject));
}

/** Throws AuthzDeniedError naming the rule unless some role grants `capability` on `subject`. */
export function authorizeAction(capability: Capability, roles: readonly Role[], subject: Subject, matrix?: Matrix): void {
  if (anyRoleGrants(capability, roles, subject, matrix)) return;
  const rule = roles.length === 0
    ? "the identity has no roles"
    : roles.map((r) => `${r}: ${decisionFor(capability, r, matrix)}`).join(", ");
  throw new AuthzDeniedError(capability, roles, rule);
}

/**
 * A run is visible when a role sees all active units or may read its
 * tickets' status. For own_ticket_status, `read` means the viewer's own
 * tickets (requested or assigned), so it needs that relationship; the
 * auditor's `historical` covers any ended run and the manager's
 * `aggregate` only aggregate requests, as the words say.
 */
export function runVisible(roles: readonly Role[], subject: Subject, matrix?: Matrix): boolean {
  if (anyRoleGrants("all_active_units", roles, subject, matrix)) return true;
  if (subject.signer === true && anyRoleGrants("sign_control", roles, subject, matrix)) return true;
  const related = subject.own === true || subject.assigned === true;
  return roles.some((r) => {
    const d = decisionFor("own_ticket_status", r, matrix);
    return d === "read" ? related : grants(d, subject);
  });
}

/**
 * Whether gate outcomes and the certifier's report may be shown: a role's
 * summary grant, or a signer reading the unit it is asked
 * to sign, who cannot sign what they cannot read.
 */
export function outcomesReadable(roles: readonly Role[], subject: Subject, matrix?: Matrix): boolean {
  return anyRoleGrants("gate_evidence", roles, { ...subject, summary: true }, matrix) || (subject.signer === true && anyRoleGrants("sign_control", roles, subject, matrix));
}

/** Event types whose payload belongs to a redacted field class (design.md §13.4); others are lifecycle facts. */
const FIELD_CLASS_OF_EVENT: Readonly<Record<string, Capability>> = {
  "harness.activity": "redacted_transcript",
  "harness.hook": "redacted_transcript",
  "agent.output": "redacted_transcript",
  "agent.plan_updated": "redacted_transcript",
  "gate.finished": "gate_evidence",
  // Carries gate and check output, like the evidence it summarizes.
  "attempt.feedback": "gate_evidence",
  "gate.invalidated": "gate_evidence",
  "evidence.recorded": "gate_evidence",
  "evidence.invalidated": "gate_evidence",
  "run.policy_resolved": "policy",
};

/** The matrix row that governs an event's payload, or undefined for a lifecycle fact anyone who sees the run may read. */
export function fieldClassOfEvent(type: string): Capability | undefined {
  return FIELD_CLASS_OF_EVENT[type];
}

/** Whether an event may be sent to someone holding `roles`: some role must grant its field class. */
export function eventReadable(type: string, roles: readonly Role[], subject: Subject, matrix?: Matrix): boolean {
  const field = FIELD_CLASS_OF_EVENT[type];
  return field === undefined || anyRoleGrants(field, roles, subject, matrix);
}
