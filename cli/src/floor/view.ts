// The floor board's view of the read model for one viewer (design.md
// §13.3-§13.4, §13.7). A redaction of FactoryState, so it still satisfies
// the contract: only runs the viewer may see, gate outcomes only at the
// summary level a role allows, no evidence ids (those belong
// to the unit page and its audited read), agent telemetry only with the
// routing_telemetry grant, the agent's live activity line only with the
// redacted_transcript grant, and aggregates for an aggregate-only role.

import type { Role } from "./roles.ts";
import type { FactoryState, UnitSummary } from "../types/generated/factory-state.ts";
import { anyRoleGrants, outcomesReadable, runVisible, type Subject } from "./authz.ts";

/** Whether `roles` may see anything on the floor at all: some run, or the aggregate numbers. */
export function floorVisible(roles: readonly Role[], anyRunVisible: boolean): boolean {
  return anyRunVisible || anyRoleGrants("all_active_units", roles, { aggregate: true });
}

export function floorViewFor(state: FactoryState, roles: readonly Role[], subjectOf: (runId: string) => Subject, signable: ReadonlySet<string> = new Set(), approvals: ReadonlyMap<string, { readonly roles: readonly string[]; readonly since: string; readonly only_sign_offs: boolean }> = new Map()): FactoryState {
  const visible = new Set(Object.keys({ ...state.runs, ...Object.fromEntries(Object.values(state.units).map((u) => [u.run_id, true])) })
    .filter((id) => runVisible(roles, subjectOf(id))));
  const units: Record<string, UnitSummary> = {};
  for (const [id, u] of Object.entries(state.units)) {
    // A unit waiting on this person's signature shows alone; the rest of its run stays hidden.
    const signer = signable.has(id);
    if (!visible.has(u.run_id) && !signer) continue;
    const view = unitViewFor(u, roles, signer ? { ...subjectOf(u.run_id), signer: true } : subjectOf(u.run_id));
    // Waiting for a person to sign and nothing else: shown as awaiting approval, not as a stop.
    const approval = approvals.get(id);
    units[id] = approval?.only_sign_offs && approval.roles.length > 0 ? { ...view, awaiting_approval: { roles: [approval.roles[0]!, ...approval.roles.slice(1)], since: approval.since } } : view;
  }
  const view: FactoryState = {
    runs: Object.fromEntries(Object.entries(state.runs).filter(([id]) => visible.has(id))),
    units,
    frontier: state.frontier.filter((id) => units[id] !== undefined),
    wip: state.wip,
    throughput: state.throughput,
    projection: state.projection,
    recent_certificates: (state.recent_certificates ?? []).filter((c) => visible.has(c.run_id)),
    merge_queue: (state.merge_queue ?? []).filter((q) => units[q.unit_id] !== undefined),
  };
  if (state.autonomy) view.autonomy = state.autonomy;
  if (state.line) view.line = state.line;
  if (state.agents && anyRoleGrants("routing_telemetry", roles, {})) view.agents = state.agents;
  return view;
}

/**
 * One unit as `roles` may see it, the board's and the unit page's rule alike:
 * gate outcomes only at the summary level a role allows, no
 * evidence ids, per attempt as for the unit; the live activity line and the
 * agent's own output only with the redacted_transcript grant (§13.4).
 */
export function unitViewFor(u: UnitSummary, roles: readonly Role[], subject: Subject): UnitSummary {
  const outcomes = outcomesReadable(roles, subject);
  const { activity, agent_output: agentOutput, ...rest } = u;
  const readsTranscript = anyRoleGrants("redacted_transcript", roles, subject);
  const summaryOf = (gates: UnitSummary["gates"]) => (outcomes ? Object.fromEntries(Object.entries(gates ?? {}).map(([g, v]) => [g, { outcome: v.outcome }])) : {});
  return {
    ...rest,
    ...(activity !== undefined && readsTranscript ? { activity } : {}),
    ...(agentOutput && readsTranscript ? { agent_output: agentOutput } : {}),
    gates: summaryOf(u.gates),
    ...(u.attempts ? { attempts: u.attempts.map(({ gates, ...a }) => (gates && outcomes ? { ...a, gates: summaryOf(gates) } : a)) } : {}),
  };
}
