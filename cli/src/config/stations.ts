// Stations (ADR-065, FR-STATION-01): the kinds of worker a unit
// gets. Without a `factory.stations` block the factory has exactly one — the
// implicit builder, filled by `factory.harness` and instructed by WORKFLOW.md
// — and behaves as it always has. A block adds stations (today: an
// inspector); each is checked here with a typed error, so a bad station never
// reaches the line.

import { isAbsolute, join, normalize } from "node:path";
import { ConfigLoadError } from "./config-error.ts";
import { loadStationSkill, StationSkillError } from "../stations/skill.ts";

export type StationRole = "builder" | "inspector";
export type StationOutput = "change" | "holdout_tests";

export interface Station {
  readonly id: string;
  readonly role: StationRole;
  readonly harness: "none" | "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh" | "auto";
  /** The station's skill folder (ADR-073); null for the builder, whose standard work is WORKFLOW.md (ADR-065 D5). */
  readonly skill: string | null;
  readonly autonomy: "low" | "medium" | "high";
  readonly allowed_commands: readonly string[];
  /** Paths the station may write, relative to its own workspace. */
  readonly write_scope: readonly string[];
  readonly output: StationOutput;
  /** The inspector's holdout test command, `{file}` for one test file; null: the check named `test_unit` followed by the file. */
  readonly test_command: string | null;
  /** True for the inspector every project gets without declaring one (ADR-083): the builder's agent in a separate session. */
  readonly implicit?: true;
  /** Per kind of holdout file: the first whose `files` glob matches a holdout file's path runs it, before `test_command`. */
  readonly test_commands?: readonly StationTestCommand[];
  /** Run once in each holdout copy before its tests, so they have the project's dependencies; null: project.commands.install when declared. */
  readonly setup_command?: string;
  /** the project's secrets the inspector's holdout setup and tests read, by name. */
  readonly secrets?: readonly string[];
  /** The model and reasoning effort this station's agent runs with, over factory.models; absent: factory.models, else the agent's own default. */
  readonly model?: AgentModel;
  /** The inspector's budget per session; absent for the builder, whose attempts factory.timeout_minutes bounds. */
  readonly budget?: StationBudget;
}

export interface StationTestCommand {
  readonly files: string;
  readonly run: string;
  /** Where the command runs, relative to the workspace root, with `{file}` relative to it (ADR-083); the root when absent. */
  readonly dir?: string;
}

export interface StationBudget {
  readonly timeLimitMs: number;
  readonly maxToolCalls: number;
}

/** A model and reasoning effort an agent is asked to run with. */
export interface AgentModel {
  readonly model?: string;
  readonly reasoning_effort?: string;
}

export class StationConfigError extends ConfigLoadError {
  readonly failure_mode = "config.station_invalid";
  constructor(readonly station: string, readonly reason: "unknown_role" | "missing_skill" | "write_scope_outside_workspace" | "bypass_permission" | "invalid", message: string) {
    super(`factory.stations.${station}: ${message}`);
    this.name = "StationConfigError";
  }
}

const ROLES: ReadonlySet<string> = new Set<StationRole>(["builder", "inspector"]);
const AUTONOMY: ReadonlySet<string> = new Set(["low", "medium", "high"]);
const OUTPUT_OF: Readonly<Record<StationRole, StationOutput>> = { builder: "change", inspector: "holdout_tests" };
const DEFAULT_WRITE_SCOPE: Readonly<Record<StationRole, readonly string[]>> = { builder: ["."], inspector: ["holdout/"] };
// With no factory timeout given: the turn bound a builder gets by default (factory.timeout_minutes).
const INSPECTOR_TIME_LIMIT_MINUTES = 45;
// A careful inspection reads, writes and runs a few dozen times; hundreds is a session going round in circles (one ran 370 on a small ticket).
const INSPECTOR_MAX_TOOL_CALLS = 200;
// terafactory's own skill for each role but the builder's, under factory/skills/ (ADR-073).
const DEFAULT_SKILL: Readonly<Record<Exclude<StationRole, "builder">, string>> = { inspector: "acceptance-tests" };
// Any of these in a station's commands would hand the agent a bypass-all mode (FR-EXEC-02, ADR-037).
const BYPASS_FLAGS = ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-skip-permissions", "--yolo", "--auto-approve-all", "--permission-mode auto", "--permission-mode=auto"];

export interface StationDefaults {
  readonly harness: Station["harness"];
  readonly autonomy: Station["autonomy"];
  readonly allowed_commands: readonly string[];
  /** The agents routing may choose under `harness: auto`, in order; the implicit inspector is the first (ADR-083). */
  readonly candidates?: readonly string[];
  /** factory.timeout_minutes: an inspector is never cut shorter than a builder's turn unless its station says so (ADR-092). */
  readonly timeout_minutes?: number;
}

type RawStation = { role?: unknown; harness?: Station["harness"]; skill?: unknown; autonomy?: unknown; allowed_commands?: string[]; write_scope?: string[]; output?: StationOutput; test_command?: string; test_commands?: StationTestCommand[]; setup_command?: string; secrets?: string[]; model?: string; reasoning_effort?: string; time_limit_minutes?: number; max_tool_calls?: number };

/**
 * The factory's stations from `factory.stations` (validated by the schema
 * for shape), with the implicit builder first. Throws StationConfigError for
 * an unknown role, a missing or invalid skill, a write scope outside the
 * station's workspace, or a bypass-all permission.
 */
export function parseStations(raw: Record<string, unknown> | undefined, defaults: StationDefaults, consumerRoot: string, terafactoryRoot: string): Station[] {
  const entries = Object.entries(raw ?? {}).filter(([id]) => id !== "schema_version") as [string, RawStation][];
  const builderRaw = entries.find(([id]) => id === "builder")?.[1];
  const stations: Station[] = [station("builder", builderRaw ?? {}, defaults, consumerRoot, terafactoryRoot)];
  // An inspector declared with no agent is inspection turned off (ADR-083).
  for (const [id, s] of entries) if (id !== "builder" && !(id === "inspector" && s.harness === "none")) stations.push(station(id, s, defaults, consumerRoot, terafactoryRoot));
  // Every project with a builder is inspected (ADR-083): without a declaration, the builder's agent in a separate session.
  if (!entries.some(([id]) => id === "inspector")) {
    const agent = implicitInspectorAgent(stations[0]!.harness, defaults.candidates ?? []);
    if (agent) stations.push({ ...station("inspector", { harness: agent }, defaults, consumerRoot, terafactoryRoot), implicit: true });
  }
  return stations;
}

/** The implicit inspector's agent: the builder's, or under auto the first candidate; none when nothing builds. */
function implicitInspectorAgent(builder: Station["harness"], candidates: readonly string[]): Station["harness"] | null {
  if (builder === "none") return null;
  if (builder !== "auto") return builder;
  const first = candidates[0];
  return first === undefined || first === "none" || first === "auto" ? null : (first as Station["harness"]);
}

function station(id: string, s: RawStation, defaults: StationDefaults, consumerRoot: string, terafactoryRoot: string): Station {
  const role = (s.role ?? id) as string;
  if (!ROLES.has(role)) throw new StationConfigError(id, "unknown_role", `role "${role}" is not a station terafactory runs (builder, inspector)`);
  if (role !== id) throw new StationConfigError(id, "invalid", `a station is keyed by its role; "${id}" declares role "${role}"`);
  const r = role as StationRole;
  const autonomy = (s.autonomy ?? defaults.autonomy) as string;
  if (!AUTONOMY.has(autonomy)) throw new StationConfigError(id, "bypass_permission", `autonomy "${autonomy}" is not a permission tier (low, medium, high); no bypass-all mode exists`);
  const commands = s.allowed_commands ?? [...defaults.allowed_commands];
  const bypass = commands.find((c) => BYPASS_FLAGS.some((f) => c.includes(f)));
  if (bypass) throw new StationConfigError(id, "bypass_permission", `allowed command "${bypass}" would bypass every approval`);
  const scope = s.write_scope ?? [...DEFAULT_WRITE_SCOPE[r]];
  const outside = scope.find((p) => isAbsolute(p) || normalize(p).split(/[\\/]/).includes(".."));
  if (outside !== undefined) throw new StationConfigError(id, "write_scope_outside_workspace", `write scope "${outside}" is outside the station's workspace`);
  let skill: string | null = null;
  if (r === "builder") {
    if (s.skill !== undefined) throw new StationConfigError(id, "invalid", "the builder's standard work is WORKFLOW.md (ADR-065 D5); remove skill");
  } else {
    skill = typeof s.skill === "string" ? join(consumerRoot, s.skill) : join(terafactoryRoot, "factory", "skills", DEFAULT_SKILL[r]);
    // Checked here, so a bad skill never reaches the line.
    try {
      loadStationSkill(skill);
    } catch (err) {
      if (err instanceof StationSkillError) throw new StationConfigError(id, "missing_skill", err.message);
      throw err;
    }
  }
  if (s.output !== undefined && s.output !== OUTPUT_OF[r]) throw new StationConfigError(id, "invalid", `a ${r} produces ${OUTPUT_OF[r]}, not ${s.output}`);
  const harness = s.harness ?? (r === "builder" ? defaults.harness : undefined);
  if (harness === undefined) throw new StationConfigError(id, "invalid", `the ${r} needs a harness (the agent that fills it)`);
  // Routing (harness: auto) chooses the builder's agent per unit; an inspector's agent is fixed so its independence can be judged.
  if (harness === "auto" && r !== "builder") throw new StationConfigError(id, "invalid", `the ${r}'s agent is fixed; harness: auto routes only the builder`);
  const testCommand = s.test_command ?? null;
  if (testCommand !== null && BYPASS_FLAGS.some((f) => testCommand.includes(f))) throw new StationConfigError(id, "bypass_permission", `test command "${testCommand}" would bypass every approval`);
  const bypassTest = s.test_commands?.find((c) => BYPASS_FLAGS.some((f) => c.run.includes(f)));
  if (bypassTest) throw new StationConfigError(id, "bypass_permission", `test command "${bypassTest.run}" would bypass every approval`);
  if (s.setup_command !== undefined && BYPASS_FLAGS.some((f) => s.setup_command!.includes(f))) throw new StationConfigError(id, "bypass_permission", `setup command "${s.setup_command}" would bypass every approval`);
  const model: AgentModel = { ...(s.model ? { model: s.model } : {}), ...(s.reasoning_effort ? { reasoning_effort: s.reasoning_effort } : {}) };
  // The builder's attempts are bounded by factory.timeout_minutes; its schema has no budget keys.
  const budget: StationBudget | undefined = r === "builder" ? undefined : { timeLimitMs: (s.time_limit_minutes ?? defaults.timeout_minutes ?? INSPECTOR_TIME_LIMIT_MINUTES) * 60_000, maxToolCalls: s.max_tool_calls ?? INSPECTOR_MAX_TOOL_CALLS };
  return { id, role: r, harness, skill, ...(budget ? { budget } : {}), autonomy: autonomy as Station["autonomy"], allowed_commands: commands, write_scope: scope, output: OUTPUT_OF[r], test_command: testCommand, ...(s.test_commands !== undefined ? { test_commands: s.test_commands.map((c) => ({ files: c.files, run: c.run, ...(c.dir !== undefined ? { dir: c.dir } : {}) })) } : {}), ...(s.setup_command !== undefined ? { setup_command: s.setup_command } : {}), ...(s.secrets !== undefined ? { secrets: s.secrets } : {}), ...(Object.keys(model).length > 0 ? { model } : {}) };
}
