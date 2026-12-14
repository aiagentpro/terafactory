// Typed view of agentic.config.yaml — the consumer project profile.
// Validated against factory/schema/agentic.config.schema.yaml on every
// load; defaults applied here so callers never see undefined for a
// field the schema declares a default for. Design: docs/design.md §17.

import { parseRecipe, type Recipe } from "../bootstrap/recipe.ts";
import { candidateAgent } from "../routing/candidate.ts";
import { parseStations, type AgentModel, type Station } from "./stations.ts";
import type { RateCard } from "../routing/rate-card.ts";
import { candidateModel, pairKey, parseCandidate } from "../routing/candidate.ts";
import { ConfigLoadError } from "./config-error.ts";
import { configPathFor } from "./managed-settings.ts";
import { withOrganizationRules } from "./organization-rules.ts";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { formatValidationErrors, sharedSchemaValidator } from "../schema/validator.ts";
import { migrate as migrateFixedCommands } from "../migrations/agentic-config/fixed-commands-to-checks.ts";
import { migrate as migrateRoles } from "../migrations/agentic-config/roles-v1-to-v2.ts";
import { migrate as migratePackSetup } from "../migrations/agentic-config/pack-setup.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import { loadPacks, packRequiredGates, packRetention, PackLoadError, shippedSetupPacks, type LoadedPack, type PackPin } from "../packs/load.ts";
import type { AgentId } from "../types/generated/vocabulary.ts";
import { sectionNames } from "../schema/sections.ts";

export interface ProjectProfile {
  readonly name: string;
  /** Tracker project/team key used in API calls (e.g. "ENG" for Jira). Defaults to name. */
  readonly tracker_key: string;
  /** The stack a new project's walking skeleton is built on; unset, the description's or the simplest that fits. */
  readonly stack?: string;
  readonly languages: readonly string[];
  readonly default_base: string;
  readonly tracker: string;
  readonly tracker_issue_types: TrackerIssueTypes;
  readonly git_host: string;
  readonly deploy: string;
  readonly observability: string;
  readonly secrets: string;
  readonly notify: string;
  readonly environments: readonly EnvironmentDecl[];
  readonly commands: ProjectCommands;
}

/**
 * Tracker issue type names. Each logical type (the lowercase string used
 * on tera_tracker_create_issue) maps to the name the tracker expects.
 * Standard Jira values are the defaults; teams that renamed "Epic" set
 * overrides in agentic.config.yaml.project.tracker_issue_types.
 */
export interface TrackerIssueTypes {
  readonly epic: string;
  readonly story: string;
  readonly task: string;
  readonly bug: string;
  readonly test: string;
}

export interface EnvironmentDecl {
  readonly name: string;
  readonly promote_from?: string;
  readonly auto_promote_when?: string;
  readonly mode: "auto" | "manual" | "two_person";
}

/** A per-test report a check's runner writes, which a criterion's named test is judged by. */
export interface CheckReport {
  readonly format: "junit-xml" | "tap" | "json-test-reporter";
  readonly path: string;
}

/** A service a check needs running beside it: a database or cache the CI provides. */
export interface CheckNeed {
  readonly name: string;
  readonly host: string;
  readonly port: number;
  /** The CI service's image, its port inside the container and its plain environment: what terafactory starts when it does not answer (AC2). */
  readonly image?: string;
  readonly container_port?: number;
  readonly env?: Readonly<Record<string, string>>;
}

/** One named check (ADR-066): its shell command, its per-test report when its runner writes one, and what it needs running. */
/** One step of a check (ADR-066 D9): its name, shell line, folder, and whether it prepares the machine. */
export interface CheckStep {
  readonly name: string;
  readonly run: string;
  readonly dir?: string;
  readonly setup?: boolean;
}

export interface ProjectCheck {
  /** The check's script; for a check of steps, the steps written as one, for reading and display. */
  readonly run: string;
  /** Ordered steps, each run even when an earlier one failed; absent for a one-script check. */
  readonly steps?: readonly CheckStep[];
  /** The job's plain environment, set for every step. */
  readonly env?: Readonly<Record<string, string>>;
  readonly report?: CheckReport;
  readonly needs?: readonly CheckNeed[];
  /** the project's secrets this check reads, by name. */
  readonly secrets?: readonly string[];
  /** while attempting, the command that runs only what covers the change, `{files}` the changed files. */
  readonly narrow?: string;
}

/** A check's steps as one script, for reading (toolsOf, doctor) and display: each in its folder. */
export function stepsScript(steps: readonly CheckStep[]): string {
  return steps.map((s) => (s.dir && s.dir !== "." ? `(cd ${JSON.stringify(s.dir)} && ${s.run})` : s.run)).join("\n");
}

// Where a need is looked for when the config names no host: beside the check, as CI services are.
const DEFAULT_NEED_HOST = "localhost";

/** The project's checks by name; `command.<name>` is the gate that runs one. */
export type ProjectCommands = Readonly<Record<string, ProjectCheck>>;

/** The loop's own policy (design §3.3, §17.7). Read at dispatch, never a runtime flag. */
export interface FactoryConfig {
  readonly harness: "none" | "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh" | "auto";
  readonly autonomy: "low" | "medium" | "high";
  readonly allowed_commands: readonly string[];
  readonly runner: "local" | "docker" | "github-actions" | "kubernetes" | "fargate";
  /** The model and reasoning effort each agent builds with, as policy; an agent not listed runs on its own default. */
  readonly models: Readonly<Record<string, AgentModel>>;
  readonly max_concurrent: number;
  readonly max_attempts: number;
  /** The same failure on this many attempts in a row stops the unit for a person instead of spending the rest (ACQA-12); 0 turns it off. */
  readonly repeat_failure_limit: number;
  /** A ticket is split into children only after this many attempts tried to build it; 0 leaves the split to the agent (ADR-095). */
  readonly split_after_attempts: number;
  /** How long started CI is waited on before checks_unavailable (ADR-095). */
  readonly ci_wait_minutes: number;
  readonly timeout_minutes: number;
  readonly budget: {
    readonly tokens_per_ticket: number;
    readonly usd_per_ticket: number;
    readonly max_tokens_per_run?: number;
    readonly max_runtime_minutes?: number;
    readonly max_cost_usd_per_run?: number;
  };
  /** What a session's tokens are priced at when its agent reports no dollars; empty: such cost stays not reported. */
  readonly rate_card: RateCard;
  readonly auto_merge: boolean;
  /** How a policy change reaches the default branch: a pull request, or pushed straight to it. */
  readonly policy_changes: "pull_request" | "direct";
  /** the agents a ticket is handed to, in order, when its agent's account hits a usage limit. */
  readonly fallback: readonly AgentId[];
  /** the project's secrets an agent session may read, by name; none by default. */
  readonly session_secrets: readonly string[];
  /** how long a limited agent is set aside when its message names no time. */
  readonly limit_cooldown_minutes: number;
  /** `agent`: the attempt commit's author is the agent that wrote it; `repository`: the configured git identity. */
  readonly commit_author: "agent" | "repository";
  /** FR-EXEC-05: deterministic local queue, or the git host's own merge queue (design §11.5). */
  readonly merge_queue: "local" | "host";
  /** The branch each certificate, its evidence and the unit's provenance are committed to. */
  readonly records_branch: string;
  readonly ready_filter?: string;
  /** FR-INTAKE-02: the tracker account terafactory works as — tickets assigned to it are intake. */
  readonly assignee?: string;
  /** The project's own criteria-drafting skill folder, relative to the project; terafactory's otherwise (ADR-073). */
  readonly criteria_skill?: string;
  /** The project's own checks-drafting skill folder, relative to the project; terafactory's otherwise (ADR-073). */
  readonly checks_skill?: string;
  /** The project's own codebase-narrative skill folder, relative to the project; terafactory's otherwise. */
  readonly narrative_skill?: string;
  readonly wip_limits: {
    readonly per_station: Readonly<Record<string, number>>;
    readonly per_harness: Readonly<Record<string, number>>;
  };
  readonly halt_scope: "unit" | "dependents" | "line";
  readonly worktree: { readonly mirror_ignored_paths: readonly string[] };
  /** The factory's stations, the implicit builder first (ADR-065). */
  readonly stations: readonly Station[];
}

/** Runner overrides beyond factory.runner's default (design §11.7). */
export interface RunnerConfig {
  readonly by_ticket_class: Readonly<Record<string, string>>;
  readonly max_concurrent: Readonly<Record<string, number>>;
  /** Keep a halted unit's workspace for inspection instead of destroying it. */
  readonly retain_halted: boolean;
  /** The container runner's policy. */
  readonly docker: {
    readonly image?: string; readonly env: readonly string[]; readonly egress: readonly string[]; readonly proxy_image?: string;
    /** Per-container limits and the lockfile-keyed cache. */
    readonly cpus?: number; readonly memory?: string; readonly pids_limit?: number; readonly disk?: string; readonly cache?: boolean;
    /** The project's dependencies installed once per lockfile and given to each unit copy-on-write. */
    readonly deps?: boolean;
    /** The pinned image of each unit's own container engine, for tests that start containers; used only in a gVisor or VM sandbox. */
    readonly engine_image?: string;
    /** Set only by a server's or the platform's sandbox (TERA_SERVER_SANDBOX), never by a project's config. */
    readonly runtime?: string; readonly deny_private_networks?: boolean;
    /** A sandbox's CPU weight against the host's own services and its rank for the out-of-memory killer. */
    readonly cpu_shares?: number; readonly oom_score_adj?: number;
  };
  /** The environment recipe a bootstrap proved (BOOT.1): how the project is installed, built and tested in the sandbox. */
  readonly environment?: Recipe;
  /** Checks in a container while the agent runs here (R2); absent, checks run on this machine. */
  readonly checks_container?: { readonly image: string; readonly proxy_image: string; readonly egress: readonly string[]; readonly cache: boolean };
  /** The GitHub Actions runner's policy. */
  readonly github_actions: { readonly workflow: string; readonly cli?: string };
  /** The Kubernetes runner's policy. */
  readonly kubernetes: { readonly context?: string; readonly namespace: string; readonly image?: string; readonly env_secret?: string; readonly egress_cidrs: readonly string[]; readonly cpu?: string; readonly memory?: string };
  /** The Fargate runner's policy. */
  readonly fargate: { readonly region?: string; readonly profile?: string; readonly cluster?: string; readonly task_definition?: string; readonly container?: string; readonly subnets: readonly string[]; readonly security_groups: readonly string[]; readonly bucket?: string; readonly prefix: string };
}

/** FR-CERT-01 — the certifier reads policy only from this block, resolved from a trusted ref. */
export interface CertifyConfig {
  readonly trusted_policy_ref?: string;
  /** The policy's own required gates and every gate its packs add (design §12.7): a pack adds, never removes. */
  readonly required_gates: readonly string[];
  /** The required gates as the policy itself declares them, without its packs', for the page that edits them. */
  readonly declared_required_gates: readonly string[];
  readonly on_inconclusive: "fail" | "not_certified";
  readonly on_not_run: "fail" | "not_certified";
  readonly freshness_ttl_s: number;
  readonly refuse_unsigned: boolean;
  /** A unit whose ticket maps no acceptance criteria: `fail` holds it NOT_CERTIFIED, `allow` certifies on gates alone. */
  readonly criteria_missing: "fail" | "allow";
  readonly require_independent_inspection: boolean;
  /** Who may prove a must criterion (ADR-071 D2): `named_test` any mapped check, `independent` only holdout proof or an existing required check. */
  readonly criteria_proof: "named_test" | "independent";
  /** Baseline exceptions (ADR-069 D4): two_person needs a second, different person's grant. */
  readonly exceptions: { readonly two_person: boolean };
  readonly review?: { readonly reviewer: string; readonly block_at: "low" | "medium" | "high" | "critical"; readonly command?: string };
  /** A CI gate's per-test report, uploaded by the CI job as an artifact (ADR-066 D7); keyed by gate id. */
  readonly ci_reports: Readonly<Record<string, CiReport>>;
}

/** Where a CI job's per-test report is: the artifact the job uploads, the report file in it, and its format. */
export interface CiReport {
  readonly artifact: string;
  readonly file: string;
  readonly format: CheckReport["format"];
}

export interface ReleaseHealthSignal {
  readonly signal_id: string;
  readonly adapter: string;
  readonly threshold: number;
  readonly window_s?: number;
  readonly soak_s?: number;
}

/** FR-RELEASE-* — eligibility, health and rollback policy (design §10). */
export interface ReleaseConfig {
  readonly health: readonly ReleaseHealthSignal[];
  readonly on_inconclusive_health: "rollback" | "halt";
}

/** Evidence continuity in the customer's own repo (design §9.2, moat 2). */
export interface EvidenceConfig {
  readonly commit: boolean;
  /** Days evidence is kept, when the policy or a pack sets it (FR-REG-04). */
  readonly retention_days?: number;
}

/** Certificate and evidence-root signing (design §9.7, FR-CERT-05). */
export interface SigningConfig {
  readonly provider: "none" | "ssh";
  /** Repository path of the public keyring, read from the trusted ref. */
  readonly keyring: string;
}

/** Audit chain retention (design §14.5). */
export interface AuditConfig {
  readonly retention_days: number;
}

/** `floor` block (design.md §13.1-§13.2); `identity` is checked against its contract when the floor starts. */
export interface FloorConfig {
  readonly identity: unknown;
  readonly bind: string;
  readonly public_url?: string;
  /** Repositories rolled up by team and portfolio scope (FR-FLOOR-06). */
  readonly projects?: readonly { readonly id: string; readonly path: string; readonly team: string }[];
}

export interface TelemetryConfig {
  readonly share: boolean;
  readonly endpoint?: string;
  /** Ticket class names that may leave the repository; any other is shared as "other". */
  readonly share_classes: readonly string[];
  /** Statistics over fewer units are never shared. */
  readonly min_sample_size: number;
  /** The region the endpoint stores data in, as the project declares it. */
  readonly region?: string;
  /** Regions data may be sent to; unset: any. */
  readonly allowed_regions?: readonly string[];
}

// Five units before an agent's record on a class may leave: small enough to share early, large enough that no single change shows through.
export const DEFAULT_SHARE_MIN_SAMPLE = 5;

export interface TicketClass {
  readonly name: string;
  readonly labels: readonly string[];
  readonly files: readonly string[];
}

/** Each candidate's record key: what it asks its agent for, policy's model and the builder station's folded in. */
function candidateKeys(candidates: readonly string[], factory: FactoryConfig): Record<string, string> {
  const builder = factory.stations.find((s) => s.role === "builder")?.model;
  return Object.fromEntries(candidates.map((id) => {
    const c = parseCandidate(id);
    return [id, pairKey(c.agent, candidateModel(c, Object.hasOwn(factory.models, c.agent) ? factory.models[c.agent] : undefined, builder))];
  }));
}

/** Routing inputs: ticket classes and the telemetry window. */
export interface RoutingConfig {
  readonly window_days: number;
  readonly ticket_classes: readonly TicketClass[];
  /** harness: auto — the agents, or agent@model:effort pairs, routing may choose, in policy order. */
  readonly candidates: readonly string[];
  /** Candidate → the key its record is kept under: its agent and what it asks for, policy's model folded in (routing/candidate.ts); a candidate absent is keyed as written. */
  readonly keys?: Readonly<Record<string, string>>;
  readonly min_samples: number;
  readonly min_pass_rate: number;
  /** Rotate a class's tickets over candidates short of min_samples units of it. */
  readonly explore: boolean;
  readonly max_cost_per_certified_usd?: number;
}

// Three units of a class before an agent's record counts, and four in five of them certified: enough to trust, low enough to learn fast.
export const DEFAULT_ROUTING_MIN_SAMPLES = 3;
export const DEFAULT_ROUTING_MIN_PASS_RATE = 0.8;

// A month of outcomes: enough units per agent and class to compare, recent enough to reflect today's agents.
export const DEFAULT_TELEMETRY_WINDOW_DAYS = 30;

export interface ContextProvider {
  readonly id: string;
  readonly kind: "mcp";
  readonly command?: string;
  readonly url?: string;
}

export interface ContextConfig {
  readonly providers: readonly ContextProvider[];
  /** How much of the repository's own guidance each session is given. */
  readonly guidance: GuidanceBudget;
}

export interface GuidanceBudget {
  readonly file_chars: number;
  readonly total_chars: number;
}

/** A brownfield CLAUDE.md is tens of thousands of characters; whole, within a budget a ticket still fits beside. */
export const DEFAULT_GUIDANCE_BUDGET: GuidanceBudget = { file_chars: 32_000, total_chars: 96_000 };

/**
 * Per-framework skill install configuration (ADR-032). File-based
 * frameworks use install_path; MCP-type frameworks use mcp_command.
 */
export interface SkillFrameworkConfig {
  readonly version: string;
  readonly install_path: string;
  readonly mcp_command?: string;
  readonly tools?: readonly string[];
}

export type SkillsConfig = Readonly<Record<string, SkillFrameworkConfig>>;

// A vulnerability database is published daily; three days covers a weekend's outage before a scan decides nothing.
const DEFAULT_DB_MAX_AGE_HOURS = 72;

export interface SecurityConfig {
  readonly sast: string;
  readonly secrets: string;
  readonly deps: string;
  readonly halt_on_high: boolean;
  /** A required `security.*` gate FAILs on any finding at or above this severity. */
  readonly fail_at: "critical" | "high" | "medium" | "low";
  /** Findings an Engineering Lead let stand, each by its fingerprint. */
  readonly exceptions: readonly SecurityException[];
  /** A dependency scan on a vulnerability database older than this decides nothing. */
  readonly db_max_age_hours: number;
  /** SPDX ids a dependency may be under; empty: licences are not looked up. */
  readonly allowed_licences: readonly string[];
}

export interface SecurityException {
  readonly fingerprint: string;
  readonly rule: string;
  readonly file: string;
  readonly reason: string;
  readonly by: string;
  readonly at: string;
}

export interface TestAdapterConfig {
  readonly e2e: string;
  readonly contract: string;
  readonly api_spec?: string;
}

export interface PerfThresholds {
  readonly p95_ms: number;
  readonly error_rate: number;
}

export interface PerfConfig {
  readonly provider: string;
  readonly smoke_script?: string;
  readonly thresholds: PerfThresholds;
}

export interface DbConfig {
  readonly provider: string;
  readonly migrations_dir?: string;
}

export interface ContainerConfig {
  readonly provider: string;
  readonly image_name?: string;
  readonly dockerfile: string;
}

export interface ResearchConfig {
  readonly provider: string;
}

/** The bootstrap loop's policy (BOOT, docs/bootstrap-loop.md §7, §9): budgets, and what happens to a finding. */
export interface BootstrapConfig {
  readonly max_iterations: number;
  readonly max_wall_minutes: number;
  readonly step_timeout_minutes: number;
  /** A test step with no limit of its own is cut here and said to be a sample; 0 runs tests to the step limit. */
  readonly test_smoke_minutes: number;
  /** Within the sample, tests are ended after this long once test files are seen finishing, when the repository's CI was read; 0: no soft cut. */
  readonly test_soft_cut_minutes: number;
  readonly repair: boolean;
  readonly recommendations: {
    readonly mode: "off" | "ask" | "auto_raise";
    readonly auto_raise_min_severity: "low" | "medium" | "high";
    readonly max_stories_per_run: number;
  };
}

export const DEFAULT_BOOTSTRAP: BootstrapConfig = {
  max_iterations: 6,
  max_wall_minutes: 45,
  step_timeout_minutes: 15,
  test_smoke_minutes: 5,
  test_soft_cut_minutes: 2,
  repair: true,
  recommendations: { mode: "ask", auto_raise_min_severity: "medium", max_stories_per_run: 10 },
};

export interface LoadedConfig {
  readonly project: ProjectProfile;
  readonly factory: FactoryConfig;
  readonly runner: RunnerConfig;
  readonly bootstrap: BootstrapConfig;
  readonly certify: CertifyConfig;
  readonly release: ReleaseConfig;
  readonly evidence: EvidenceConfig;
  readonly audit: AuditConfig;
  readonly floor: FloorConfig;
  readonly signing: SigningConfig;
  readonly skills: SkillsConfig;
  readonly security: SecurityConfig;
  readonly test: TestAdapterConfig;
  readonly perf: PerfConfig;
  readonly db: DbConfig;
  readonly container: ContainerConfig;
  readonly research: ResearchConfig;
  /** The raw sections an extension owns (ADR-121 D5), by name; present only where their schema file is. */
  readonly sections: Readonly<Record<string, unknown>>;
  readonly telemetry: TelemetryConfig;
  readonly routing: RoutingConfig;
  readonly context: ContextConfig;
  /** The packs the policy pins and has switched on, read and checked (design §12): these add to certification. */
  readonly packs: readonly LoadedPack[];
  /** Packs pinned while their setup is not finished (ADR-099): read and checked, adding nothing to certification. */
  readonly packs_setting_up: readonly LoadedPack[];
}

/** A check as the config writes it, a command or { run, report }, as one shape. */
function projectCheck(name: string, value: string | (Omit<ProjectCheck, "needs" | "run"> & { run?: string; needs?: readonly (Omit<CheckNeed, "host"> & { host?: string })[] })): ProjectCheck {
  if (typeof value === "string") return { run: value };
  const { needs, run, steps, ...rest } = value;
  // Exactly one of a script and steps (ADR-066 D9): the schema lists both, the loader decides.
  if ((run === undefined) === (steps === undefined)) throw new ConfigLoadError(`project.commands.${name} needs exactly one of run and steps`);
  const script = { run: steps ? stepsScript(steps) : run!, ...(steps ? { steps } : {}) };
  return needs && needs.length > 0 ? { ...rest, ...script, needs: needs.map((n) => ({ ...n, host: n.host ?? DEFAULT_NEED_HOST })) } : { ...rest, ...script };
}

const DEFAULT_ISSUE_TYPES: TrackerIssueTypes = {
  epic: "Epic",
  story: "Story",
  task: "Task",
  bug: "Bug",
  test: "Test",
};

// Loop defaults per design §3.3: one session at a time, three attempts,
// a 45-minute attempt, no auto-merge, medium autonomy.
const DEFAULT_FACTORY: FactoryConfig = {
  harness: "none",
  autonomy: "medium",
  allowed_commands: [],
  runner: "local",
  models: {},
  // Five tickets at once by default: independent tickets build side by side; overlapping ones still wait (ADR-094).
  max_concurrent: 5,
  max_attempts: 3,
  repeat_failure_limit: 3,
  split_after_attempts: 1,
  ci_wait_minutes: 90,
  timeout_minutes: 45,
  budget: { tokens_per_ticket: 2_000_000, usd_per_ticket: 10 },
  rate_card: [],
  auto_merge: false,
  fallback: [],
  session_secrets: [],
  limit_cooldown_minutes: 60,
  commit_author: "agent",
  merge_queue: "local",
  records_branch: "terafactory/records",
  policy_changes: "pull_request",
  wip_limits: { per_station: {}, per_harness: {} },
  halt_scope: "unit",
  worktree: { mirror_ignored_paths: ["node_modules", ".venv", "target", "vendor"] },
  stations: [],
};

const DEFAULT_RUNNER: RunnerConfig = { by_ticket_class: {}, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } };
const DEFAULT_CERTIFY: CertifyConfig = {
  required_gates: [],
  declared_required_gates: [],
  on_inconclusive: "not_certified",
  on_not_run: "not_certified",
  freshness_ttl_s: 86_400,
  refuse_unsigned: false,
  criteria_missing: "allow",
  require_independent_inspection: false,
  criteria_proof: "named_test",
  exceptions: { two_person: false },
  ci_reports: {},
};
const DEFAULT_RELEASE: ReleaseConfig = { health: [], on_inconclusive_health: "rollback" };
const DEFAULT_EVIDENCE: EvidenceConfig = { commit: false };
const DEFAULT_AUDIT: AuditConfig = { retention_days: 365 };
/** Localhost with the labelled local provider: a fresh install can open its own floor and nothing else can. */
const DEFAULT_FLOOR: FloorConfig = { identity: { provider: "local" }, bind: "127.0.0.1:7433" };
const DEFAULT_SIGNING: SigningConfig = { provider: "none", keyring: ".terafactory-keyring.json" };

export { ConfigLoadError } from "./config-error.ts";

/**
 * Load, validate and default agentic.config.yaml from repoRoot.
 * Throws ConfigLoadError when the file is missing, not YAML, or fails
 * schema validation.
 */
export async function loadConfig(repoRoot: string, terafactoryRoot: string): Promise<LoadedConfig> {
  // On the platform the settings it keeps, never the repository's file (ADR-085).
  const configPath = configPathFor(repoRoot);
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (cause) {
    throw new ConfigLoadError(`agentic.config.yaml not found at ${configPath}`, cause);
  }
  // The organization's minimums hold on every project it has on the platform (ADR-085).
  return loadConfigFromText(withOrganizationRules(repoRoot, raw), terafactoryRoot, repoRoot);
}

/**
 * Validate and default agentic.config.yaml content read from somewhere other
 * than the working tree (the certifier's trusted ref, FR-CERT-01). Throws
 * ConfigLoadError when the text is not YAML or fails schema validation.
 */
/** `consumerRoot`: where a station's instructions file is resolved (the project the text is the policy of); default the working directory. */
export async function loadConfigFromText(raw: string, terafactoryRoot: string, consumerRoot: string = process.cwd()): Promise<LoadedConfig> {
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (cause) {
    throw new ConfigLoadError(`agentic.config.yaml is not valid YAML`, cause);
  }
  // A config written before named checks reads as named checks (ADR-066).
  parsed = migrateFixedCommands(parsed);
  // Membership naming the roles before ADR-078 reads as the company roles.
  parsed = migrateRoles(parsed);
  // A pin of one of terafactory's own packs from before it had a setup reads as that pack setting up (ADR-099).
  parsed = migratePackSetup(parsed, shippedSetupPacks());

  const validator = sharedSchemaValidator(terafactoryRoot);
  const result = await validator.validate("agentic.config.schema.yaml", parsed);
  if (!result.ok) {
    throw new ConfigLoadError(
      `agentic.config.yaml failed schema validation:\n${formatValidationErrors(result.failure, parsed)}`,
    );
  }

  const root = parsed as {
    project: Partial<ProjectProfile> & {
      tracker_issue_types?: Partial<TrackerIssueTypes>;
      commands?: Record<string, Parameters<typeof projectCheck>[0]>;
      environments?: ReadonlyArray<Partial<EnvironmentDecl> & { name: string }>;
    };
    factory?: Partial<FactoryConfig> & { budget?: Partial<FactoryConfig["budget"]> };
    skills?: Record<string, Partial<SkillFrameworkConfig>>;
    security?: Partial<SecurityConfig>;
    test?: Partial<TestAdapterConfig>;
    perf?: { provider?: string; smoke_script?: string; thresholds?: Partial<PerfThresholds> };
    db?: Partial<DbConfig>;
    container?: Partial<ContainerConfig>;
    research?: Partial<ResearchConfig>;
    telemetry?: Partial<TelemetryConfig>;
    routing?: { window_days?: number; ticket_classes?: { name: string; labels?: string[]; files?: string[] }[]; candidates?: string[]; min_samples?: number; min_pass_rate?: number; explore?: boolean; max_cost_per_certified_usd?: number };
    context?: Partial<ContextConfig>;
    runner?: Partial<RunnerConfig>;
    bootstrap?: Partial<Omit<BootstrapConfig, "recommendations">> & { recommendations?: Partial<BootstrapConfig["recommendations"]> };
    certify?: Partial<CertifyConfig>;
    release?: Partial<ReleaseConfig>;
    evidence?: Partial<EvidenceConfig>;
    audit?: Partial<AuditConfig>;
    floor?: { identity?: unknown; bind?: string; public_url?: string };
    signing?: Partial<SigningConfig>;
    packs?: Readonly<Record<string, PackPin>>;
  };

  const project: ProjectProfile = {
    name: root.project.name ?? "unknown",
    tracker_key: root.project.tracker_key ?? root.project.name ?? "unknown",
    ...(root.project.stack ? { stack: root.project.stack } : {}),
    languages: Array.isArray(root.project.languages) && root.project.languages.length > 0
      ? root.project.languages
      : ["other"],
    default_base: root.project.default_base ?? "main",
    tracker: root.project.tracker ?? "none",
    tracker_issue_types: { ...DEFAULT_ISSUE_TYPES, ...(root.project.tracker_issue_types ?? {}) },
    git_host: root.project.git_host ?? "none",
    deploy: root.project.deploy ?? "none",
    observability: root.project.observability ?? "none",
    secrets: root.project.secrets ?? "env-file",
    notify: root.project.notify ?? "none",
    environments: (root.project.environments ?? []).map((env) => ({ ...env, mode: env.mode ?? "auto" })),
    commands: Object.fromEntries(Object.entries(root.project.commands ?? {}).map(([name, check]) => [name, projectCheck(name, check)])),
  };

  const factory: FactoryConfig = {
    ...DEFAULT_FACTORY,
    ...(root.factory ?? {}),
    budget: { ...DEFAULT_FACTORY.budget, ...(root.factory?.budget ?? {}) },
    wip_limits: {
      per_station: { ...(root.factory?.wip_limits?.per_station ?? {}) },
      per_harness: { ...(root.factory?.wip_limits?.per_harness ?? {}) },
    },
    worktree: { mirror_ignored_paths: root.factory?.worktree?.mirror_ignored_paths ?? DEFAULT_FACTORY.worktree.mirror_ignored_paths },
    stations: parseStations(
      root.factory?.stations as Record<string, unknown> | undefined,
      { harness: root.factory?.harness ?? DEFAULT_FACTORY.harness, autonomy: root.factory?.autonomy ?? DEFAULT_FACTORY.autonomy, allowed_commands: root.factory?.allowed_commands ?? DEFAULT_FACTORY.allowed_commands, candidates: (root.routing?.candidates ?? []).map(candidateAgent), timeout_minutes: root.factory?.timeout_minutes ?? DEFAULT_FACTORY.timeout_minutes },
      consumerRoot, terafactoryRoot,
    ),
  };
  // The environment recipe is read as any recipe is (BOOT.1): a secret, an unsafe command or an unknown key refuses the config.
  let environment: Recipe | undefined;
  if (root.runner?.environment !== undefined) {
    const parsed = parseRecipe(root.runner.environment);
    if (!parsed.ok) throw new ConfigLoadError(`runner.environment is not a valid recipe: ${parsed.problems.join("; ")}`);
    environment = parsed.recipe;
  }
  const bootstrap: BootstrapConfig = {
    ...DEFAULT_BOOTSTRAP,
    ...(root.bootstrap ?? {}),
    recommendations: { ...DEFAULT_BOOTSTRAP.recommendations, ...(root.bootstrap?.recommendations ?? {}) },
  };
  const runner: RunnerConfig = {
    by_ticket_class: { ...DEFAULT_RUNNER.by_ticket_class, ...(root.runner?.by_ticket_class ?? {}) },
    max_concurrent: { ...DEFAULT_RUNNER.max_concurrent, ...(root.runner?.max_concurrent ?? {}) },
    retain_halted: root.runner?.retain_halted ?? DEFAULT_RUNNER.retain_halted,
    docker: { ...DEFAULT_RUNNER.docker, ...(root.runner?.docker ?? {}) },
    ...(root.runner?.checks_container ? { checks_container: { ...root.runner.checks_container, egress: root.runner.checks_container.egress ?? [], cache: root.runner.checks_container.cache ?? true } } : {}),
    ...(environment ? { environment } : {}),
    github_actions: { ...DEFAULT_RUNNER.github_actions, ...(root.runner?.github_actions ?? {}) },
    kubernetes: { ...DEFAULT_RUNNER.kubernetes, ...(root.runner?.kubernetes ?? {}) },
    fargate: { ...DEFAULT_RUNNER.fargate, ...(root.runner?.fargate ?? {}) },
  };
  let pinned: LoadedPack[];
  try {
    pinned = await loadPacks(consumerRoot, terafactoryRoot, terafactoryVersion(), root.packs ?? {});
  } catch (err) {
    if (err instanceof PackLoadError) throw new ConfigLoadError(`${err.message} (${err.failure_mode})`, err);
    throw err;
  }
  const packs = pinned.filter((p) => p.state === "on");
  const packs_setting_up = pinned.filter((p) => p.state === "setting_up");
  const declaredGates = root.certify?.required_gates ?? DEFAULT_CERTIFY.required_gates;
  const certify: CertifyConfig = {
    ...DEFAULT_CERTIFY,
    ...(root.certify ?? {}),
    required_gates: [...new Set([...declaredGates, ...packRequiredGates(packs)])],
    declared_required_gates: [...declaredGates],
    exceptions: { ...DEFAULT_CERTIFY.exceptions, ...(root.certify?.exceptions ?? {}) },
    ...(root.certify?.trusted_policy_ref ? { trusted_policy_ref: root.certify.trusted_policy_ref } : {}),
  };
  const release: ReleaseConfig = { ...DEFAULT_RELEASE, ...(root.release ?? {}) };
  // A pack's retention is a minimum: the policy may raise it, and is refused for setting less (FR-REG-04).
  const minimum = packRetention(packs);
  if (root.audit?.retention_days !== undefined && minimum.audit_days !== undefined && root.audit.retention_days < minimum.audit_days) {
    throw new ConfigLoadError(`audit.retention_days is ${root.audit.retention_days}, below the ${minimum.audit_days} days a pack requires (pack.retention_below_minimum)`);
  }
  if (root.evidence?.retention_days !== undefined && minimum.evidence_days !== undefined && root.evidence.retention_days < minimum.evidence_days) {
    throw new ConfigLoadError(`evidence.retention_days is ${root.evidence.retention_days}, below the ${minimum.evidence_days} days a pack requires (pack.retention_below_minimum)`);
  }
  const evidenceDays = Math.max(root.evidence?.retention_days ?? 0, minimum.evidence_days ?? 0);
  const evidence: EvidenceConfig = { ...DEFAULT_EVIDENCE, ...(root.evidence ?? {}), ...(evidenceDays > 0 ? { retention_days: evidenceDays } : {}) };
  const audit: AuditConfig = { ...DEFAULT_AUDIT, ...(root.audit ?? {}), retention_days: Math.max(root.audit?.retention_days ?? DEFAULT_AUDIT.retention_days, minimum.audit_days ?? 0) };
  const floor: FloorConfig = { ...DEFAULT_FLOOR, ...(root.floor ?? {}) };
  const signing: SigningConfig = { ...DEFAULT_SIGNING, ...(root.signing ?? {}) };

  const skills: Record<string, SkillFrameworkConfig> = {};
  for (const [name, rawSkill] of Object.entries(root.skills ?? {})) {
    if (!rawSkill || typeof rawSkill.version !== "string") continue;
    skills[name] = {
      version: rawSkill.version,
      install_path: rawSkill.install_path ?? `_${name}`,
      ...(typeof rawSkill.mcp_command === "string" ? { mcp_command: rawSkill.mcp_command } : {}),
      ...(Array.isArray(rawSkill.tools) ? { tools: rawSkill.tools as string[] } : {}),
    };
  }

  return {
    project,
    factory,
    runner,
    bootstrap,
    certify,
    packs,
    packs_setting_up,
    release,
    evidence,
    audit,
    floor,
    signing,
    skills,
    security: {
      sast: root.security?.sast ?? "none",
      secrets: root.security?.secrets ?? "none",
      deps: root.security?.deps ?? "none",
      halt_on_high: root.security?.halt_on_high ?? false,
      fail_at: root.security?.fail_at ?? "high",
      exceptions: (root.security?.exceptions ?? []).map((e) => ({ ...e })),
      db_max_age_hours: root.security?.db_max_age_hours ?? DEFAULT_DB_MAX_AGE_HOURS,
      allowed_licences: [...(root.security?.allowed_licences ?? [])],
    },
    test: {
      e2e: root.test?.e2e ?? "none",
      contract: root.test?.contract ?? "none",
      ...(typeof root.test?.api_spec === "string" ? { api_spec: root.test.api_spec } : {}),
    },
    perf: {
      provider: root.perf?.provider ?? "none",
      ...(typeof root.perf?.smoke_script === "string" ? { smoke_script: root.perf.smoke_script } : {}),
      thresholds: {
        p95_ms: root.perf?.thresholds?.p95_ms ?? 1000,
        error_rate: root.perf?.thresholds?.error_rate ?? 0.01,
      },
    },
    db: {
      provider: root.db?.provider ?? "none",
      ...(typeof root.db?.migrations_dir === "string" ? { migrations_dir: root.db.migrations_dir } : {}),
    },
    container: {
      provider: root.container?.provider ?? "none",
      ...(typeof root.container?.image_name === "string" ? { image_name: root.container.image_name } : {}),
      dockerfile: root.container?.dockerfile ?? "Dockerfile",
    },
    research: { provider: root.research?.provider ?? "jina" },
    sections: Object.fromEntries([...sectionNames(terafactoryRoot)].filter((n) => n in (parsed as object)).map((n) => [n, (parsed as Record<string, unknown>)[n]])),
    routing: {
      window_days: root.routing?.window_days ?? DEFAULT_TELEMETRY_WINDOW_DAYS,
      ticket_classes: (root.routing?.ticket_classes ?? []).map((c) => ({ name: c.name, labels: c.labels ?? [], files: c.files ?? [] })),
      candidates: root.routing?.candidates ?? [],
      keys: candidateKeys(root.routing?.candidates ?? [], factory),
      min_samples: root.routing?.min_samples ?? DEFAULT_ROUTING_MIN_SAMPLES,
      min_pass_rate: root.routing?.min_pass_rate ?? DEFAULT_ROUTING_MIN_PASS_RATE,
      explore: root.routing?.explore ?? true,
      ...(root.routing?.max_cost_per_certified_usd !== undefined ? { max_cost_per_certified_usd: root.routing.max_cost_per_certified_usd } : {}),
    },
    telemetry: {
      share: root.telemetry?.share ?? false,
      ...(typeof root.telemetry?.endpoint === "string" ? { endpoint: root.telemetry.endpoint } : {}),
      share_classes: root.telemetry?.share_classes ?? [],
      min_sample_size: root.telemetry?.min_sample_size ?? DEFAULT_SHARE_MIN_SAMPLE,
      ...(root.telemetry?.region ? { region: root.telemetry.region } : {}),
      ...(root.telemetry?.allowed_regions ? { allowed_regions: root.telemetry.allowed_regions } : {}),
    },
    context: { providers: root.context?.providers ?? [], guidance: { ...DEFAULT_GUIDANCE_BUDGET, ...root.context?.guidance } },
  };
}
