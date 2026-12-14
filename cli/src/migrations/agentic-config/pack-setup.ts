// agentic.config.yaml: a pin of one of terafactory's own packs from before it
// had a setup (the EU AI Act pack 0.1.0) becomes a pin of the version this
// install ships, setting up (ADR-099). Its settings the shipped
// schema still takes are kept; a pack switched on before every control was
// ready no longer certifies against what it lacks, and a person finishes its
// setup and turns it on. A pin from a path or a registry is never touched.

/** The shipped packs this migration moves: each id, the version it moves to, and the settings that version takes. */
export interface ShippedSetupPack {
  readonly id: string;
  readonly version: string;
  readonly settings: readonly string[];
}

type Pin = { readonly version?: unknown; readonly source?: unknown; readonly settings?: unknown; readonly state?: unknown };

/** Whether `pin` is a terafactory: pin of `pack` at another version, from before the pack had a setup. */
const behind = (pin: Pin, pack: ShippedSetupPack): boolean =>
  pin.source === `terafactory:${pack.id}` && pin.version !== pack.version && pin.state === undefined;

/** The config with each such pin moved to the shipped version, setting up; any other config is returned unchanged. Pure. */
export function migrate(doc: unknown, shipped: readonly ShippedSetupPack[]): unknown {
  const packs = (doc as { packs?: unknown } | null)?.packs;
  if (!packs || typeof packs !== "object" || Array.isArray(packs)) return doc;
  const pins = packs as Record<string, Pin>;
  const moved = shipped.filter((p) => pins[p.id] && behind(pins[p.id]!, p));
  if (moved.length === 0) return doc;
  const next: Record<string, unknown> = { ...pins };
  for (const p of moved) {
    const settings = pins[p.id]!.settings;
    const kept = settings && typeof settings === "object" && !Array.isArray(settings) ? Object.fromEntries(Object.entries(settings).filter(([k]) => p.settings.includes(k))) : {};
    next[p.id] = { version: p.version, source: `terafactory:${p.id}`, settings: kept, state: "setting_up" };
  }
  return { ...(doc as Record<string, unknown>), packs: next };
}
