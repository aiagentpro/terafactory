// Drafting a repository's checks when its CI shows none (ADR-066
// D3, ADR-060): the project's own agent reads the repository in a read-only
// session (agent-draft.ts) and answers with checks in the config's own shape.
// The draft is validated exactly as the loader validates the config, then
// shown on Settings for a person to correct and approve; nothing is written
// until they save. The agent drafts; it never decides.

import { parse as parseYaml } from "yaml";

import { ConfigLoadError, loadConfigFromText } from "../config/config-loader.ts";
import { askReadOnly, type ReadOnlyAgent } from "./agent-draft.ts";
import { loadStationSkill, renderStationSkill, StationSkillError } from "../stations/skill.ts";
import type { SettingsCheck } from "./settings.ts";

export type ChecksDraft =
  | { readonly ok: true; readonly checks: readonly SettingsCheck[]; readonly drafted_by: string }
  | { readonly ok: false; readonly detail: string };

export interface ChecksDraftDeps extends ReadOnlyAgent {
  /** The checks-drafting skill folder: terafactory's, or the project's own (ADR-073). */
  readonly skill: string;
  readonly terafactoryRoot: string;
}

// A drafted set of checks is a handful; more is not a draft a person can review.
const MAX_DRAFTED_CHECKS = 10;
// The one YAML block the instructions ask for; the last one wins if the agent wrote more.
const YAML_BLOCK = /```ya?ml\s*\n([\s\S]*?)```/g;
// A config the draft's commands are validated in: only the checks vary.
const VALIDATION_PROJECT = "project:\n  name: draft\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n";

/**
 * The checks in the agent's answer, validated as the config loader validates
 * them; null when the answer holds no YAML block of checks, or one the loader
 * would refuse, with why.
 */
export async function checksFromAnswer(answer: string, terafactoryRoot: string): Promise<{ readonly checks: SettingsCheck[] } | { readonly problem: string }> {
  const block = [...answer.matchAll(YAML_BLOCK)].at(-1)?.[1];
  if (!block) return { problem: "no YAML block of checks" };
  let parsed: unknown;
  try {
    parsed = parseYaml(block);
  } catch {
    return { problem: "its YAML block is not YAML" };
  }
  const commands = (parsed as { commands?: unknown } | null)?.commands;
  if (commands === null || typeof commands !== "object" || Array.isArray(commands) || Object.keys(commands).length === 0) return { problem: "no checks under commands" };
  if (Object.keys(commands).length > MAX_DRAFTED_CHECKS) return { problem: `more than ${MAX_DRAFTED_CHECKS} checks` };
  let config;
  try {
    config = await loadConfigFromText(`${VALIDATION_PROJECT}  commands: ${JSON.stringify(commands)}\n`, terafactoryRoot);
  } catch (err) {
    if (err instanceof ConfigLoadError) return { problem: `checks the config would refuse: ${err.message.split("\n").slice(1, 3).join("; ").trim()}` };
    throw err;
  }
  const checks = Object.entries(config.project.commands).map(([name, c]) => ({ name, run: c.run.trim(), ...(c.report ? { report: c.report } : {}), ...(c.needs ? { needs: c.needs } : {}) }));
  const empty = checks.find((c) => c.run === "");
  return empty ? { problem: `the ${empty.name} check has no command` } : { checks };
}

/** Drafts the repository's checks with the project's agent, read-only; the person approves them on Settings. */
export async function draftChecks(consumerRoot: string, deps: ChecksDraftDeps): Promise<ChecksDraft> {
  let prompt: string;
  try {
    prompt = renderStationSkill(loadStationSkill(deps.skill), {});
  } catch (err) {
    if (err instanceof StationSkillError) return { ok: false, detail: err.message };
    throw err;
  }
  const asked = await askReadOnly(consumerRoot, "checks", "draft the checks", prompt, deps);
  if (!asked.ok) return asked;
  const read = await checksFromAnswer(asked.answer, deps.terafactoryRoot);
  if ("problem" in read) return { ok: false, detail: `${deps.agent} answered with ${read.problem}; add the checks by hand` };
  return { ok: true, checks: read.checks, drafted_by: deps.agent };
}
