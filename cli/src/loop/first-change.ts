// A project whose own checks are not applied yet (ADR-112): while the trusted
// policy requires no check, each change is held to the inspector's proofs its
// criteria name and the integrity check, a rule of terafactory's own, read
// from no part of the change (FR-CERT-01). The first change is the one made
// on a base with no code. On a project with no git host, a change still not
// certified is offered to a person to merge (ADR-110), never called failed.

import type { LoadedConfig } from "../config/config-loader.ts";
import { hasNoCode } from "../services/repo-survey.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import { HOLDOUT_RULE_GATE, HOLDOUT_TEST_GATE } from "./proof-methods.ts";
import { TEST_INTEGRITY_GATE } from "./test-integrity.ts";

/** Whether `consumerRoot`'s base (its default branch, as checked out) has no code yet: a new project. */
export function onNewProject(consumerRoot: string): boolean {
  return hasNoCode(consumerRoot);
}

/** Whether the project inspects its changes: an inspector station, declared or the implicit one (ADR-083). */
function inspected(config: Pick<LoadedConfig, "factory">): boolean {
  return config.factory.stations.some((s) => s.role === "inspector");
}

/**
 * What a change is held to while the project's own checks are not applied
 * (ADR-112): the integrity check and each of the inspector's proofs its
 * criteria name; null when the policy requires its own checks, nothing
 * inspects, or no criterion is proven by the inspector.
 */
export function proofGates(config: Pick<LoadedConfig, "factory" | "certify">, criteria: readonly Pick<AcceptanceCriterion, "check">[]): readonly string[] | null {
  if (config.certify.required_gates.length > 0 || !inspected(config)) return null;
  const proofs = [HOLDOUT_TEST_GATE, HOLDOUT_RULE_GATE].filter((g) => criteria.some((c) => c.check === g));
  return proofs.length === 0 ? null : [TEST_INTEGRITY_GATE, ...proofs];
}

/** The check a first change's CI criterion names: proven by an inspector's rule where the project is inspected, else not assessed. */
export function firstChangeCiCheck(config: Pick<LoadedConfig, "factory">): string {
  return inspected(config) ? HOLDOUT_RULE_GATE : "NOT_ASSESSED";
}
