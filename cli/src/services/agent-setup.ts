// Setting up the agent in one step: the key is tested and saved,
// then the agent is chosen on a model, so a person never goes from
// Connections to Settings to make the line take tickets. Each half is the
// action Connections and Settings already take, with their checks and their
// record of who made the change.

import type { CredentialProbe } from "../harness/agent-credentials.ts";
import type { ConfigChangeActor } from "./config-commit.ts";
import type { AgentCredentialInput, AgentCredentialView } from "./agent-credentials.ts";
import { defaultModelFor } from "./default-model.ts";
import type { AgentCatalog } from "./model-catalog.ts";
import { SettingsError, type SettingsInput, type SettingsView } from "./settings.ts";
import type { AgentModel } from "../config/stations.ts";

export interface AgentSetupInput {
  readonly agent: string;
  /** The key to save first; absent when the organization's saved key is used. */
  readonly key?: { readonly kind: string; readonly values: Readonly<Record<string, unknown>> };
}

export interface AgentSetupDeps {
  readonly describe: () => Promise<SettingsView>;
  readonly save: (input: SettingsInput, who: ConfigChangeActor) => Promise<{ readonly changed: readonly string[] }>;
  /** The agents' models, read from the agents when none is cached (starting one takes seconds). */
  readonly models?: (refresh: boolean) => Promise<Readonly<Record<string, AgentCatalog>>>;
  /** Absent where agents run on this machine's own sign-ins: then no key is taken here. */
  readonly saveKey?: (input: AgentCredentialInput, who: { readonly id: string }) => Promise<CredentialProbe>;
}

export interface AgentSetupResult {
  /** The provider's word on the key saved now; absent when none was typed. */
  readonly key?: string;
  readonly model: string;
  readonly changed: readonly string[];
}

/** The agents a person sets up from one card: each with whether it can work now and on what. */
export interface AgentSetupView {
  /** The agent building tickets now; null while none is chosen. */
  readonly chosen: string | null;
  /** The agent the card offers first: one whose key is already saved, so a second project needs only one press. */
  readonly suggested: string | null;
  /** Whether keys are saved here (a server); elsewhere agents run on this machine's own sign-ins. */
  readonly keys: boolean;
  /** Whether this person may save a key (an Admin's, manage_credentials); others choose an agent whose key is saved. */
  readonly can_save_key: boolean;
  readonly agents: readonly {
    readonly agent: string;
    readonly ready: boolean;
    /** The saved key's kind, e.g. "Anthropic API key"; null when none is saved. */
    readonly saved: string | null;
    /** Ready with no key: what its sessions run on instead (OpenCode's free models). */
    readonly runs_on?: string;
    readonly kinds: AgentCredentialView["kinds"];
  }[];
}

export function describeAgentSetup(view: SettingsView, credentials: readonly AgentCredentialView[] | null, canSaveKey: boolean): AgentSetupView {
  const agents = view.options.harness.filter((a) => a !== "auto" && a !== "none").map((agent) => {
    const r = view.agents.find((x) => x.agent === agent);
    const c = credentials?.find((x) => x.agent === agent);
    return { agent, ready: r?.ready === true, saved: c?.saved?.label ?? null, ...(r?.runs_on ? { runs_on: r.runs_on } : {}), kinds: c?.kinds ?? [] };
  });
  const chosen = view.values.harness === "none" ? null : view.values.harness;
  const suggested = agents.find((a) => a.saved !== null && a.ready);
  return { chosen, suggested: suggested?.agent ?? null, keys: credentials !== null, can_save_key: credentials !== null && canSaveKey, agents };
}

/** The model the agent runs on: the one chosen before, else the balanced default, read from the agent when none is cached. */
async function modelFor(agent: string, view: SettingsView, deps: AgentSetupDeps): Promise<AgentModel> {
  const kept = view.values.models[agent];
  if (kept?.model?.trim()) return kept;
  const cached = view.model_defaults?.[agent];
  if (cached) return cached;
  const read = deps.models ? (await deps.models(false))[agent] : undefined;
  const chosen = read?.ok ? defaultModelFor(agent, read.catalog) : null;
  if (!chosen) throw new SettingsError(`${agent}'s models could not be read${read && !read.ok ? `: ${read.detail}` : ""}; choose its model in Settings`, "settings.not_ready");
  return chosen;
}

/**
 * Saves the key when one is given (refused, nothing changes), then makes
 * `agent` the project's builder on its model. Throws the credential's or
 * the settings' own error, which names what to fix.
 */
export async function setUpAgent(input: AgentSetupInput, who: ConfigChangeActor, deps: AgentSetupDeps): Promise<AgentSetupResult> {
  let view = await deps.describe();
  if (!view.options.harness.includes(input.agent) || input.agent === "auto" || input.agent === "none") throw new SettingsError(`${input.agent} is not an agent this project can choose`, "settings.invalid");
  let detail: string | undefined;
  if (input.key) {
    if (!deps.saveKey) throw new SettingsError("agents here run on this machine's own sign-in; no key is saved on this page", "settings.invalid");
    detail = (await deps.saveKey({ agent: input.agent, kind: input.key.kind, values: input.key.values }, who)).detail;
    // Readiness now counts the key just saved.
    view = await deps.describe();
  }
  const model = await modelFor(input.agent, view, deps);
  const saved = await deps.save({ harness: input.agent as SettingsView["values"]["harness"], models: { ...view.values.models, [input.agent]: model } }, who);
  return { ...(detail !== undefined ? { key: detail } : {}), model: model.model ?? "", changed: saved.changed };
}
