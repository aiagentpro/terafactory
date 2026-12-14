// The repair step (BOOT.2, docs/bootstrap-loop.md §7): the project's own agent,
// in a read-only session, is shown the failing steps of a real run and the
// recipe, and answers with typed patch operations. It reads the repository
// and writes nothing; what it answers is parsed and applied by patch.ts, and
// the next probe, not the agent, says whether it was right. The agent
// proposes; it never decides.

import { stringify as stringifyYaml } from "yaml";

import { redactText } from "../harness/redaction.ts";
import { loadStationSkill, renderStationSkill, StationSkillError } from "../stations/skill.ts";
import { tailOf } from "./classify.ts";
import { patchFromAnswer, type PatchOp } from "./patch.ts";
import { recipeBody, type Recipe } from "./recipe.ts";
import { ownCommand } from "./tools.ts";
import type { StepProbe, Verdict } from "./types.ts";

// Enough of each failing step's output to see why, and no more than a session's prompt should carry.
const FAILURE_TAIL_CHARS = 3_000;
const MAX_FAILURES_SHOWN = 6;
const MAX_HISTORY_SHOWN = 8;

/** One repair already tried in this bootstrap, so the agent is not asked to repeat it. */
export interface RepairAttempt {
  readonly iteration: number;
  readonly ops: readonly string[];
  /** What the next probe showed: "progressed", "no change", "refused: ...". */
  readonly result: string;
}

export type RepairProposal =
  | { readonly ok: true; readonly ops: readonly PatchOp[] }
  | { readonly ok: false; readonly kind: "invalid" | "refused" | "agent_failed"; readonly problems: readonly string[] };

/** Asks the project's agent `prompt` read-only and returns its answer; injected so the loop is testable without an agent. */
export type AskAgent = (prompt: string) => Promise<({ readonly ok: true; readonly answer: string } | { readonly ok: false; readonly detail: string }) & { /** What the session cost, when known. */ readonly usd?: number }>;

/** One line per operation, for the history the agent is shown and for events. */
export function describeOps(ops: readonly PatchOp[]): string[] {
  return ops.map((o) => {
    switch (o.op) {
      case "add_system_package": return `add system package ${o.package}`;
      case "set_toolchain": return `set ${o.name} ${o.version}`;
      case "set_env": return `set env ${o.name} (${o.spec.kind})`;
      case "add_service": return `add service ${o.service.name} (${o.service.image})`;
      case "set_command": return `set ${o.step} in ${o.workspace}: ${ownCommand(o.run).slice(0, 80)}`;
      case "set_image": return `set image of ${o.workspace} to ${o.image}`;
      case "add_workspace": return `add workspace ${o.workspace.dir}`;
      case "remove_workspace": return `remove workspace ${o.dir}`;
      case "set_holdout": return `set holdout runner of ${o.workspace}`;
    }
  });
}

function failureBlock(s: StepProbe): string {
  return [`### ${s.step} in ${s.workspace} (${s.class}, exit ${s.exit_code ?? "none"})`, "", `\`${s.run.split("\n")[0]!.slice(0, 200)}\``, "", "```", tailOf(s.output_tail, FAILURE_TAIL_CHARS).trimEnd(), "```"].join("\n");
}

/** The prompt for one repair, from the skill, the recipe, the failing steps and what was already tried. */
export function repairPrompt(skillDir: string, input: { readonly recipe: Recipe; readonly verdict: Verdict; readonly history: readonly RepairAttempt[]; readonly survey: string }): string {
  const skill = loadStationSkill(skillDir);
  const recipe = recipeBody(input.recipe);
  const shown = input.verdict.broken.slice(0, MAX_FAILURES_SHOWN);
  const more = input.verdict.broken.length - shown.length;
  return redactText(renderStationSkill(skill, {
    recipe: stringifyYaml(recipe).trimEnd(),
    failures: [...shown.map(failureBlock), ...(more > 0 ? [`(${more} more failing steps not shown)`] : []), ...(input.verdict.reasons.length > 0 ? ["", ...input.verdict.reasons.map((r) => `- ${r}`)] : [])].join("\n\n"),
    history: input.history.length > 0
      ? input.history.slice(-MAX_HISTORY_SHOWN).map((h) => `- attempt ${h.iteration}: ${h.ops.join("; ") || "no operations"} → ${h.result}`).join("\n")
      : "- none: this is the first repair",
    survey: input.survey || "- nothing recorded",
  }));
}

/** Asks for a repair and parses what comes back. Never throws for an agent's answer. */
export async function proposeRepair(skillDir: string, input: { readonly recipe: Recipe; readonly verdict: Verdict; readonly history: readonly RepairAttempt[]; readonly survey: string }, ask: AskAgent): Promise<RepairProposal> {
  let prompt: string;
  try {
    prompt = repairPrompt(skillDir, input);
  } catch (err) {
    if (err instanceof StationSkillError) return { ok: false, kind: "agent_failed", problems: [err.message] };
    throw err;
  }
  const asked = await ask(prompt);
  if (!asked.ok) return { ok: false, kind: "agent_failed", problems: [asked.detail] };
  const patch = patchFromAnswer(asked.answer);
  return patch.ok ? { ok: true, ops: patch.ops } : { ok: false, kind: patch.kind, problems: patch.problems };
}

/** The prompt for deriving holdout runners: the workspaces that build and test green but have none. */
export function holdoutPrompt(skillDir: string, input: { readonly recipe: Recipe; readonly workspaces: readonly { readonly dir: string; readonly stack: string; readonly test: string }[]; readonly survey: string }): string {
  const skill = loadStationSkill(skillDir);
  const recipe = recipeBody(input.recipe);
  return redactText(renderStationSkill(skill, {
    recipe: stringifyYaml(recipe).trimEnd(),
    failures: input.workspaces.map((w) => `- ${w.dir} (${w.stack}); its tests run with \`${w.test.split("\n")[0]!.slice(0, 160)}\``).join("\n"),
    survey: input.survey || "- nothing recorded",
    history: "",
  }));
}

/** Asks for holdout runners and parses the answer as a patch (only set_holdout is expected; the loop applies it like any patch). */
export async function proposeHoldouts(skillDir: string, input: { readonly recipe: Recipe; readonly workspaces: readonly { readonly dir: string; readonly stack: string; readonly test: string }[]; readonly survey: string }, ask: AskAgent): Promise<RepairProposal> {
  let prompt: string;
  try {
    prompt = holdoutPrompt(skillDir, input);
  } catch (err) {
    if (err instanceof StationSkillError) return { ok: false, kind: "agent_failed", problems: [err.message] };
    throw err;
  }
  const asked = await ask(prompt);
  if (!asked.ok) return { ok: false, kind: "agent_failed", problems: [asked.detail] };
  const patch = patchFromAnswer(asked.answer);
  if (!patch.ok) return { ok: false, kind: patch.kind, problems: patch.problems };
  // Nothing but a holdout runner may come back from this question.
  const other = patch.ops.find((o) => o.op !== "set_holdout");
  return other ? { ok: false, kind: "refused", problems: [`${other.op} was not asked for`] } : { ok: true, ops: patch.ops };
}
