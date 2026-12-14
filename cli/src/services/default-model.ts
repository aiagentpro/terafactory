// The model an agent runs on when nobody has named one (ADR-095). On a
// server every session must run on a named model: the vendor's own default
// is often its dearest and bills the company's key. A project that has
// not named one is given a balanced choice, read from the agent's own list
// where it has been read, and shown on Settings to change; never a stop.

import type { AgentModel } from "../config/stations.ts";
import type { ModelCatalog } from "../harness/harness-client.ts";

// The efforts a default is asked at, first offered wins: both stations at full strength, as the agent would be run alone (ADR-092).
const EFFORTS = ["high", "medium"];
// Claude Code accepts its alias: it follows the Sonnet line as it moves.
const CLAUDE_CODE_MODEL = "sonnet";

const effortFor = (catalog: ModelCatalog | undefined, model: string | undefined): string | undefined => {
  if (!catalog) return EFFORTS[0];
  const own = catalog.models.find((m) => m.id === (model ?? catalog.default_model?.id))?.efforts;
  const offered = own && own.length > 0 ? own : catalog.efforts.map((e) => e.id);
  return EFFORTS.find((e) => offered.includes(e));
};

/**
 * A balanced model for `agent`, with a reasoning effort the model offers, or
 * null when nothing can be chosen without a person (no list read and no
 * built-in choice): Claude Code runs Sonnet; another agent runs the model its
 * own list describes as balanced, else the list's default. Builder and
 * inspector are asked high effort where the model offers it, else medium.
 */
export function defaultModelFor(agent: string, catalog: ModelCatalog | undefined): AgentModel | null {
  let model: string | undefined;
  if (agent === "claude-code") {
    model = catalog?.models.find((m) => /sonnet/i.test(m.id) || /sonnet/i.test(m.label))?.id ?? CLAUDE_CODE_MODEL;
  } else if (catalog) {
    model = catalog.models.find((m) => /balanced/i.test(`${m.label} ${m.detail ?? ""}`))?.id ?? catalog.default_model?.id ?? undefined;
  }
  if (!model) return null;
  const effort = effortFor(catalog, model);
  return { model, ...(effort ? { reasoning_effort: effort } : {}) };
}
