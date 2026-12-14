// Persisting a proven recipe (BOOT.3, docs/bootstrap-loop.md §10): the
// recipe goes into agentic.config.yaml under `runner.environment`, and the
// holdout runners the loop verified go into the inspector's `test_commands`,
// all as one edit that the policy branch carries to review. Nothing here
// touches `certify.*`: a recipe says how to run the project, never which
// gates are required (FR-CERT-01). The config is edited through the YAML
// document, so every comment and every key the person wrote stays.

import { parse as parseYaml } from "yaml";

import { setYamlBlock, setYamlPath } from "../config/yaml-edit.ts";
import { runnerOf } from "../loop/holdout-runners.ts";
import { mapRepository, type StackFound } from "../services/repo-survey.ts";
import { recipeFromConfigText, type Recipe, type RecipeWorkspace } from "./recipe.ts";

/** A recipe without its empty lists and maps, so what a person reviews is what it says. */
function tidy(recipe: Recipe): Record<string, unknown> {
  const out: Record<string, unknown> = { schema_version: recipe.schema_version };
  if (recipe.system_packages.length > 0) out["system_packages"] = [...recipe.system_packages];
  if (recipe.toolchains.length > 0) out["toolchains"] = recipe.toolchains.map((t) => ({ ...t }));
  if (recipe.workspaces.length > 0) out["workspaces"] = recipe.workspaces.map((w) => JSON.parse(JSON.stringify(w)) as unknown);
  if (recipe.services.length > 0) out["services"] = recipe.services.map((s) => JSON.parse(JSON.stringify(s)) as unknown);
  if (Object.keys(recipe.env).length > 0) out["env"] = JSON.parse(JSON.stringify(recipe.env)) as unknown;
  if (recipe.provenance) out["provenance"] = { ...recipe.provenance };
  return out;
}

export interface InspectorTarget {
  /** The agent that fills the inspector: declared, or the implicit one. */
  readonly harness: string;
  /** The `files` globs already declared in test_commands. */
  readonly declaredFiles: readonly string[];
}

/** The holdout runners the recipe adds: verified ones for stacks the detectors have no runner for, and not already declared. */
export function holdoutAdditions(recipe: Recipe, stacks: readonly StackFound[], declared: readonly string[]): { readonly files: string; readonly run: string; readonly dir?: string }[] {
  const out: { files: string; run: string; dir?: string }[] = [];
  for (const w of recipe.workspaces) {
    const h = w.holdout;
    if (!h) continue;
    const detected = stacks.filter((s) => s.dir === w.dir).map((s) => runnerOf(s)).some((r) => r.command !== null);
    const files = w.dir === "." || h.dir ? h.files : `${w.dir}/${h.files}`;
    // A runner the detectors already have for this folder is theirs; one the project declared is the project's.
    if (detected || declared.includes(files) || out.some((o) => o.files === files)) continue;
    out.push({ files, run: h.run, ...(h.dir ?? (w.dir === "." ? undefined : w.dir) ? { dir: (h.dir ?? w.dir) as string } : {}) });
  }
  return out;
}

/**
 * `configText` with the recipe written under `runner.environment`, and the
 * given holdout runners under the inspector's `test_commands`. The inspector
 * block needs its agent, so it is written only when `inspector` is given.
 */
export function configWithRecipe(configText: string, recipe: Recipe, inspector: InspectorTarget | null, additions: readonly { files: string; run: string; dir?: string }[]): string {
  let text = setYamlBlock(configText, ["runner", "environment"], tidy(recipe));
  if (inspector && additions.length > 0) {
    const doc = (parseYaml(text) ?? {}) as { factory?: { stations?: { inspector?: Record<string, unknown> } } };
    const existing = doc.factory?.stations?.inspector ?? {};
    const declared = Array.isArray(existing["test_commands"]) ? (existing["test_commands"] as { files: string; run: string; dir?: string }[]) : [];
    const merged = { ...existing, harness: existing["harness"] ?? inspector.harness, test_commands: [...declared, ...additions] };
    text = setYamlPath(text, ["factory", "stations", "schema_version"], 1);
    text = setYamlBlock(text, ["factory", "stations", "inspector"], merged);
  }
  return text;
}

/** The recipe a repository's config holds, or null. */
export function recipeInConfig(configText: string): Recipe | null {
  const p = recipeFromConfigText(configText);
  return p && p.ok ? p.recipe : null;
}

/** The workspaces whose commands differ from the recipe the config already holds: what a re-run would change. */
export function changedWorkspaces(before: Recipe | null, after: Recipe): string[] {
  const key = (w: RecipeWorkspace): string => JSON.stringify(w);
  const was = new Map((before?.workspaces ?? []).map((w) => [w.dir + "\0" + w.stack, key(w)]));
  return after.workspaces.filter((w) => was.get(w.dir + "\0" + w.stack) !== key(w)).map((w) => w.dir);
}

/** The survey's stacks for `root`, for the holdout detection `holdoutAdditions` defers to. */
export const stacksOf = (root: string): readonly StackFound[] => mapRepository(root).stacks;
