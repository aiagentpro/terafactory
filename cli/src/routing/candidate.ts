// A routing candidate (AC5, design.md §11.8): an agent, or an agent
// with the model and reasoning effort it builds with, written
// `claude-code@sonnet`, `codex:medium` or `codex@gpt-5.5:medium`. Routing
// keeps each pair's record apart, keyed by the model and effort a unit was
// asked to run on, so a record on one model never stands for another.

import type { AgentModel } from "../config/stations.ts";
import type { AgentId } from "../types/generated/vocabulary.ts";

// agent, then @model (any characters but whitespace), then :effort (a lowercase word), each optional after the agent.
const CANDIDATE = /^(codex|claude-code|cline|opencode|kimi-code|dsh)(?:@(\S+?))?(?::([a-z][a-z0-9_-]{0,31}))?$/;

export interface RoutingCandidate {
  /** As policy writes it. */
  readonly id: string;
  readonly agent: AgentId;
  /** The model and effort the candidate names; absent for a bare agent. */
  readonly model?: AgentModel;
}

export class CandidateError extends Error {
  readonly failure_mode = "config.routing_invalid";
}

/** Reads a candidate as policy writes it; throws CandidateError for one that names no known agent. */
export function parseCandidate(id: string): RoutingCandidate {
  const m = CANDIDATE.exec(id);
  if (!m) throw new CandidateError(`routing candidate "${id}" is not agent, agent@model, agent:effort or agent@model:effort`);
  const model = { ...(m[2] ? { model: m[2] } : {}), ...(m[3] ? { reasoning_effort: m[3] } : {}) };
  return { id, agent: m[1] as AgentId, ...(Object.keys(model).length > 0 ? { model } : {}) };
}

/** The agent a candidate runs; the candidate itself when it is not one (validated elsewhere). */
export const candidateAgent = (id: string): string => CANDIDATE.exec(id)?.[1] ?? id;

/**
 * The key a unit's record is kept under: its agent, then the model and
 * effort it was asked to run on, in the candidate grammar. Two units share a
 * record only when both were asked for the same agent, model and effort.
 */
export function pairKey(agent: string, asked?: { readonly model?: string; readonly name?: string; readonly reasoning_effort?: string }): string {
  const model = asked?.model ?? asked?.name;
  return `${agent}${model ? `@${model}` : ""}${asked?.reasoning_effort ? `:${asked.reasoning_effort}` : ""}`;
}

/** What a candidate asks its agent for: policy's model for the agent, the station's over it, the candidate's own over both. */
export function candidateModel(candidate: RoutingCandidate, policy: AgentModel | undefined, station: AgentModel | undefined): AgentModel | undefined {
  const asked: AgentModel = { ...policy, ...station, ...candidate.model };
  return asked.model || asked.reasoning_effort ? asked : undefined;
}
