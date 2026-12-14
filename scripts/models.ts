// The model and effort each agent is asked for, read from a project's
// `factory.models`, so the benchmark and the smoke run spend what
// the team's own project would, not each agent's personal default.

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

export type Models = Readonly<Record<string, { readonly model?: string; readonly reasoning_effort?: string }>>;

/** `factory.models` of a project's agentic.config.yaml, so the benchmark runs the models the team runs. */
export function modelsFrom(configPath: string): Models {
  const parsed = parseYaml(readFileSync(configPath, "utf8")) as { factory?: { models?: Models } } | null;
  return parsed?.factory?.models ?? {};
}

/** The `factory.models` block of an agentic.config.yaml, indented under `factory:`; none when no model is named. */
export function modelLines(models: Models | undefined): string[] {
  const entries = Object.entries(models ?? {}).filter(([, m]) => m.model !== undefined || m.reasoning_effort !== undefined);
  if (entries.length === 0) return [];
  return ["  models:", ...entries.flatMap(([agent, m]) => [`    ${agent}:`, ...(m.model ? [`      model: ${JSON.stringify(m.model)}`] : []), ...(m.reasoning_effort ? [`      reasoning_effort: ${m.reasoning_effort}`] : [])])];
}

/** One line naming the model and effort each agent ran on, for the report. */
export function modelsText(models: Models | undefined, agents: readonly string[]): string {
  return agents.map((a) => { const m = models?.[a]; return `${a} on ${m?.model ?? "its own default model"}${m?.reasoning_effort ? ` at ${m.reasoning_effort} effort` : ""}`; }).join("; ");
}
