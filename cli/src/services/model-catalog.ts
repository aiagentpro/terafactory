// The models and reasoning efforts each agent offers, for Settings' choices
//. Read from the installed agent itself, never from a list kept
// here, so a new model appears when the agent is updated. A reading is
// kept in .terafactory/runtime/agent-models.json for a day, or until the
// agent's version or saved credential changes; Refresh reads again.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ModelCatalog } from "../harness/harness-client.ts";
import type { AgentModel } from "../config/stations.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";

// Agents add models every few weeks; a day keeps Settings quick without showing a stale list for long.
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

/** One agent's catalog as Settings shows it: read, or why it could not be. */
export type AgentCatalog =
  | { readonly ok: true; readonly catalog: ModelCatalog; readonly read_at: string; readonly version?: string; readonly credential?: string }
  | { readonly ok: false; readonly detail: string };

export interface CatalogSource {
  readonly agent: string;
  /** The agent's version as readiness reports it; a different version reads the list again. */
  readonly version?: string;
  /** Which credential the agent runs on (its kind and when it was saved, never a value); another one offers other models. */
  readonly credential?: string;
  /** Reads the list from the agent; throws when it cannot. */
  readonly read: () => Promise<ModelCatalog>;
}

const cachePath = (consumerRoot: string): string => join(runtimeDir(consumerRoot), "agent-models.json");

/** The catalogs last read, by agent; empty when none were. */
export function cachedCatalogs(consumerRoot: string): Record<string, AgentCatalog & { ok: true }> {
  const path = cachePath(consumerRoot);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, AgentCatalog & { ok: true }>;
  } catch {
    // A cache that cannot be read is no reading: every agent is asked again.
    return {};
  }
}

/**
 * Each agent's catalog: the cached one while it is under a day old and the
 * agent's version and credential are unchanged, else read from the agent now (`refresh`
 * always reads). An agent that cannot be read says why; the rest still show.
 */
export async function agentCatalogs(consumerRoot: string, sources: readonly CatalogSource[], refresh: boolean, now: () => number = Date.now): Promise<Record<string, AgentCatalog>> {
  const cache = cachedCatalogs(consumerRoot);
  const out: Record<string, AgentCatalog> = {};
  let changed = false;
  for (const s of sources) {
    const kept = cache[s.agent];
    if (!refresh && kept && kept.version === s.version && kept.credential === s.credential && now() - Date.parse(kept.read_at) < CATALOG_TTL_MS) {
      out[s.agent] = kept;
      continue;
    }
    try {
      const read = { ok: true as const, catalog: await s.read(), read_at: new Date(now()).toISOString(), ...(s.version ? { version: s.version } : {}), ...(s.credential ? { credential: s.credential } : {}) };
      out[s.agent] = cache[s.agent] = read;
      changed = true;
    } catch (e) {
      out[s.agent] = { ok: false, detail: `could not read ${s.agent}'s models: ${(e as Error).message}` };
    }
  }
  if (changed) {
    mkdirSync(dirname(cachePath(consumerRoot)), { recursive: true });
    atomicWriteFileSync(cachePath(consumerRoot), `${JSON.stringify(cache, null, 2)}\n`);
  }
  return out;
}

/**
 * The first value in `models` an agent's last-read catalog does not offer,
 * worded for the person saving; null when every value is offered or the
 * agent's list was never read (the agent itself then refuses it at the unit).
 */
export function notOffered(models: Readonly<Record<string, AgentModel>>, catalogs: Readonly<Record<string, AgentCatalog>>): string | null {
  for (const [agent, m] of Object.entries(models)) {
    const c = catalogs[agent];
    if (!c?.ok) continue;
    const model = m.model?.trim();
    if (model && model !== c.catalog.default_model?.id && !c.catalog.models.some((x) => x.id === model)) return `${agent} does not offer the model "${model}"; choose one it lists`;
    const effort = m.reasoning_effort?.trim();
    const efforts = c.catalog.models.find((x) => x.id === (model || c.catalog.default_model?.id))?.efforts ?? c.catalog.efforts.map((e) => e.id);
    if (effort && !efforts.includes(effort)) return `${agent} does not offer reasoning effort "${effort}"${model ? ` with ${model}` : ""}; choose one it lists`;
  }
  return null;
}
