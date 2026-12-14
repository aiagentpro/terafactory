// The builder's own services (ADR-092 point 6): the agent alone on a
// laptop has the project's database and cache running while it works, so in
// a sandbox the builder gets them too, started once for the unit's life from
// the same CI images the checks use, under names of its own on the unit's
// network so they never answer for a check's or a holdout copy's. The
// session gets the checks' plain environment pointed at them. Evidence never
// comes from them: each check pass still starts its own, fresh.

import type { TrustedPolicy } from "../certify/policy-ref.ts";
import type { ServiceProvider } from "../runtime/runner/services.ts";
import { imageNeeds } from "./inspection.ts";

export interface BuilderServices {
  /** The checks' plain environment, every address of a started service pointed at the builder's own. */
  readonly env: Readonly<Record<string, string>>;
  readonly started: readonly string[];
  readonly failed: readonly { readonly name: string; readonly detail: string }[];
  stop(): void;
}

/** Starts the services the project's checks declare for the builder's session; undefined when they declare none. */
export async function startBuilderServices(policy: TrustedPolicy, provider: ServiceProvider): Promise<BuilderServices | undefined> {
  const needs = imageNeeds(policy);
  if (needs.length === 0) return undefined;
  // Not waited for: a database is up in seconds, while the agent is still reading the code.
  const services = await provider.start(needs, async () => []);
  const plain: Record<string, string> = {};
  for (const check of Object.values(policy.config.project.commands)) for (const [k, v] of Object.entries(check.env ?? {})) if (!(k in plain)) plain[k] = v;
  const pointed = services.env(plain);
  const env = Object.fromEntries(Object.keys(plain).flatMap((k) => (typeof pointed[k] === "string" ? [[k, pointed[k]!]] : [])));
  return { env, started: services.started, failed: services.failed, stop: () => services.stop() };
}
