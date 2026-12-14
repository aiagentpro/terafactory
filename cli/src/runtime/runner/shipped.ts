// The runner kinds this package ships (FR-RUNNER-01, design.md §11.7); a kind
// missing here HALTs runner_policy_unsupported. The conformance suite runs
// every entry.

import { dockerRunner } from "./docker.ts";
import { githubActionsRunner } from "./github-actions.ts";
import { kubernetesRunner } from "./kubernetes.ts";
import { fargateRunner } from "./fargate.ts";
import { localRunner, type RunnerFactory, type RunnerKind } from "./runner.ts";

export const SHIPPED_RUNNERS: Readonly<Partial<Record<RunnerKind, RunnerFactory>>> = {
  local: (repoRoot) => localRunner(repoRoot),
  docker: (repoRoot, policy, env) => dockerRunner(repoRoot, policy, "docker", env),
  "github-actions": (repoRoot, policy, env, limits) => githubActionsRunner(repoRoot, policy, env, { turnTimeoutMs: limits.turnTimeoutMs }),
  kubernetes: (repoRoot, policy, env, limits) => kubernetesRunner(repoRoot, policy, env, { turnTimeoutMs: limits.turnTimeoutMs }),
  fargate: (repoRoot, policy, env, limits) => fargateRunner(repoRoot, policy, env, { turnTimeoutMs: limits.turnTimeoutMs }),
};
