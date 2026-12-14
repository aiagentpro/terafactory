// Each agent's model and reasoning effort on Settings: chosen from
// what the installed agent lists, so a new model shows up when the agent is
// updated. The first choice is the agent's own default, named, which follows
// the vendor's default as it moves; on a server a model must be named instead.

import type { JSX } from "preact";
import type { AgentModel } from "../../../cli/src/config/stations.ts";
import type { ModelCatalog } from "../../../cli/src/harness/harness-client.ts";
import type { AgentCatalog } from "../../../cli/src/services/model-catalog.ts";

/** What the agent ran on the last time policy named no model: what its default was then. */
export type LastRan = { readonly name?: string; readonly reasoning_effort?: string } | undefined;

/** The efforts to offer: the chosen model's own, else the default model's, else every effort the agent lists. */
function effortsFor(catalog: ModelCatalog, model: string | undefined): readonly string[] {
  const own = catalog.models.find((m) => m.id === (model || catalog.default_model?.id))?.efforts;
  return own && own.length > 0 ? own : catalog.efforts.map((e) => e.id);
}

/** The effort the agent uses with `model` when policy names none. */
function defaultEffort(catalog: ModelCatalog, model: string | undefined): string | undefined {
  return catalog.models.find((m) => m.id === (model || catalog.default_model?.id))?.default_effort ?? catalog.default_effort;
}

const effortLabel = (catalog: ModelCatalog, id: string): string => catalog.efforts.find((e) => e.id === id)?.label ?? id;

function Chosen({ agent, value, catalog, required, onChange }: { agent: string; value: AgentModel; catalog: ModelCatalog; required: boolean; onChange: (next: AgentModel) => void }): JSX.Element {
  const efforts = effortsFor(catalog, value.model);
  const fallbackEffort = defaultEffort(catalog, value.model);
  const chosen = catalog.models.find((m) => m.id === value.model);
  const pick = (key: keyof AgentModel, v: string): void => {
    const next = { ...value, [key]: v };
    // A new model keeps the effort only when it offers it.
    if (key === "model" && next.reasoning_effort && !effortsFor(catalog, v).includes(next.reasoning_effort)) next.reasoning_effort = "";
    onChange(next);
  };
  return (
    <>
      <label for={`settings-model-${agent}`}>Model</label>
      <select id={`settings-model-${agent}`} class="text-input" value={value.model ?? ""} onChange={(e) => pick("model", (e.target as HTMLSelectElement).value)}>
        {required ? <option value="" disabled>Choose a model</option> : <option value="">{catalog.default_model ? `Agent default: ${catalog.default_model.label}` : "Agent default"}</option>}
        {catalog.models.map((m) => <option key={m.id} value={m.id}>{m.label.toLowerCase() === m.id.toLowerCase() ? m.label : `${m.label} (${m.id})`}</option>)}
        {value.model && !chosen && value.model !== catalog.default_model?.id && <option value={value.model}>{`${value.model} (not offered now)`}</option>}
      </select>
      <label for={`settings-effort-${agent}`}>Reasoning effort</label>
      <select id={`settings-effort-${agent}`} class="text-input" value={value.reasoning_effort ?? ""} onChange={(e) => pick("reasoning_effort", (e.target as HTMLSelectElement).value)}>
        <option value="">{fallbackEffort ? `Model default: ${effortLabel(catalog, fallbackEffort)}` : "Model default"}</option>
        {efforts.map((id) => <option key={id} value={id}>{effortLabel(catalog, id)}</option>)}
        {value.reasoning_effort && !efforts.includes(value.reasoning_effort) && <option value={value.reasoning_effort}>{`${value.reasoning_effort} (not offered now)`}</option>}
      </select>
      {chosen?.detail && <span class="muted settings__model-detail">{chosen.detail}</span>}
    </>
  );
}

/** Free text, for an agent whose list could not be read: the agent itself refuses a value it does not offer. */
function Typed({ agent, value, lastRan, required, onChange }: { agent: string; value: AgentModel; lastRan: LastRan; required: boolean; onChange: (next: AgentModel) => void }): JSX.Element {
  return (
    <>
      <label for={`settings-model-${agent}`}>Model</label>
      <input id={`settings-model-${agent}`} class="text-input mono" value={value.model ?? ""} placeholder={required ? "a model it offers (required here)" : lastRan?.name ? `its default (last ran on ${lastRan.name})` : "its default"} onInput={(e) => onChange({ ...value, model: (e.target as HTMLInputElement).value })} />
      <label for={`settings-effort-${agent}`}>Reasoning effort</label>
      <input id={`settings-effort-${agent}`} class="text-input mono" value={value.reasoning_effort ?? ""} placeholder={lastRan?.reasoning_effort ? `its default (last ran at ${lastRan.reasoning_effort})` : "its default"} onInput={(e) => onChange({ ...value, reasoning_effort: (e.target as HTMLInputElement).value })} />
    </>
  );
}

/** One agent's row: dropdowns from its list when read, typed values otherwise, and why. */
export function ModelChoice({ agent, value, catalog, lastRan, required = false, onChange }: { agent: string; value: AgentModel; catalog: AgentCatalog | undefined; lastRan: LastRan; required?: boolean; onChange: (next: AgentModel) => void }): JSX.Element {
  return (
    <div class="settings__model" role="group" aria-label={`${agent} model`}>
      <strong>{agent}</strong>
      {catalog?.ok ? <Chosen agent={agent} value={value} catalog={catalog.catalog} required={required} onChange={onChange} /> : <Typed agent={agent} value={value} lastRan={lastRan} required={required} onChange={onChange} />}
      {catalog && !catalog.ok && <span class="muted settings__model-detail">{catalog.detail}</span>}
      {lastRan?.name && <span class="muted settings__model-detail">{`Last ran on its default: ${lastRan.name}${lastRan.reasoning_effort ? ` at ${lastRan.reasoning_effort}` : ""}`}</span>}
    </div>
  );
}
