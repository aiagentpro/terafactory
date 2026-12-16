// The Settings page's reads and writes: the agent, the runner, the
// inspector station, the project's named checks and their reports (
// ADR-066), the required
// checks, the attempt limit and whether certified work is merged,
// chosen on the floor instead of by editing agentic.config.yaml. A save edits only the lines
// it changes, is validated exactly as the loader validates the file, refuses
// an agent or runner that cannot work on this machine, and is committed on a
// policy branch bound for the default branch naming who changed it, so certification still reads policy
// from the trusted ref (FR-CERT-01). The loop reads it at its next unit.

import { spawnSync } from "node:child_process";
import { mergeAdvice, type MergeRules } from "./merge-rules.ts";
import { fsView, runtimeLines, runtimeOf } from "./repo-survey.ts";
import { readNarrative, readNarrativeFile, type NarrativeMeta } from "./narrative.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import { parseDocument, stringify as stringifyYaml } from "yaml";

import { ConfigLoadError, loadConfigFromText, stepsScript, type CheckNeed, type CheckReport, type CheckStep, type LoadedConfig, type SecurityException } from "../config/config-loader.ts";
import { deleteYamlPath, setYamlBlock, setYamlPath, setYamlValue, YamlEditError } from "../config/yaml-edit.ts";
import { agentInstalled, agentReadiness, keylessOf, type AgentReadiness } from "../harness/readiness.ts";
import { teamCredentialRefusal } from "../harness/agent-credentials.ts";
import { onServer, readCredentials } from "../secrets/credential-store.ts";
import { buildersOf, expectedIndependence, proposeInspector, type InspectorProposal, type ProposedIndependence } from "./inspector-proposal.ts";
import { detectHoldoutRunners } from "../loop/holdout-runners.ts";
import { holdoutCommandsDeclared } from "../loop/inspection.ts";
import { cachedCatalogs, notOffered, type AgentCatalog } from "./model-catalog.ts";
import { ACP_AGENTS } from "../harness/acp-client.ts";
import { agentCommand } from "../loop/orchestrator.ts";
import { loadWorkflow, type WorkflowDefinition } from "../loop/workflow.ts";
import { noProjectChecks } from "../config/checks.ts";
import { detectChecks, type DetectedChecks, coveredByRequiredJob } from "./detect-checks.ts";
import { NARROW_FILES } from "../evidence/command-gate.ts";
import { canSavePolicy, commitPolicy, ConfigCommitError, defaultBase, type ConfigChangeActor } from "./config-commit.ts";
import { configPathFor, currentSettings, settingsHistory, settingsManaged, type SettingsVersion, managedFilePath } from "../config/managed-settings.ts";
import { belowMinimums, organizationRules, requiredPacks, secretsChosen, withPlatformDefaults } from "../config/organization-rules.ts";
import { isShippedPack, shippedPacks, shippedSettingsSchema } from "../packs/load.ts";
import type { PackManifest } from "../types/generated/pack.ts";
import { readReadiness, type SandboxReadiness } from "../runtime/runner/readiness.ts";
import { isolationOf, isolationWords } from "../runtime/runner/isolation.ts";
import { serverSandbox } from "../runtime/runner/runner.ts";
import type { IsolationLevel } from "../types/generated/vocabulary.ts";
import type { AgentModel } from "../config/stations.ts";
import { defaultModelFor } from "./default-model.ts";
import { agentDefaults } from "../provenance/record.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { platformOffers, TOOL_ACCOUNTS } from "../evidence/tool-accounts.ts";
import { describeSecrets } from "./project-secrets.ts";
import { extensions } from "../extension/registry.ts";

/** The agents the page offers: those with a runner client, a readiness check and a credential kind, and `auto` over them. */
export const SETTINGS_AGENTS = ["claude-code", "codex", "opencode"] as const;
export const SETTINGS_RUNNERS = ["local", "docker", "github-actions", "kubernetes", "fargate"] as const;
export type SettingsAgent = (typeof SETTINGS_AGENTS)[number];
type Harness = SettingsAgent | "auto" | "none";
type RunnerKind = (typeof SETTINGS_RUNNERS)[number];

/** The CLI each runner needs on this machine to start a unit; local needs only git. */
const RUNNER_BIN: Readonly<Record<RunnerKind, string>> = { local: "git", docker: "docker", "github-actions": "gh", kubernetes: "kubectl", fargate: "aws" };
// `command -v` answers at once; a hung shell is not a ready runner.
const PROBE_TIMEOUT_MS = 10_000;

/** One named check as the page edits it (project.commands.<name>, ADR-066): the gate command.<name> runs it. */
export interface SettingsCheck {
  readonly name: string;
  readonly run: string;
  /** The per-test report its runner writes; without one a criterion's named test cannot be checked. */
  readonly report?: CheckReport;
  /** Services it needs running beside it; one that is down halts the unit for repair. */
  readonly needs?: readonly CheckNeed[];
  /** Its steps (ADR-066 D9), kept as they are while its script, shown as `run`, is not edited. */
  readonly steps?: readonly CheckStep[];
  readonly env?: Readonly<Record<string, string>>;
  /** While attempting, the command that runs only the tests covering the change; kept as it is while the page does not send one. */
  readonly narrow?: string;
}

// The names the config accepts (agentic.config.schema.yaml project.commands propertyNames).
const CHECK_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const COMMAND_GATE = "command.";
// A service a check needs, as agentic.config.schema.yaml project.commands.<name>.needs allows it.
const NEED_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/;
const NEED_HOST = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const MAX_PORT = 65_535;

interface SettingsFields {
  readonly harness: Harness;
  readonly candidates: readonly string[];
  readonly runner: RunnerKind;
  readonly inspector: { readonly enabled: boolean; readonly harness?: string; readonly test_command?: string };
  /** Strict verification: certify only a change an independent inspection passed, and prove a must criterion only by an independent proof or a required check (certify.require_independent_inspection and criteria_proof). */
  readonly require_independent_inspection: boolean;
  /** The project's checks in the order the config lists them. */
  readonly checks: readonly SettingsCheck[];
  readonly required_gates: readonly string[];
  readonly max_attempts: number;
  /** How long a pull request's started CI is waited on, in minutes (factory.ci_wait_minutes, ADR-095). */
  readonly ci_wait_minutes: number;
  /** How many tickets the line runs at once (factory.max_concurrent). */
  readonly max_concurrent: number;
  /** The most one ticket may spend on its agent, in dollars (factory.budget.usd_per_ticket). */
  readonly usd_per_ticket: number;
  /** Run-level guards, absent unless set: a run's working time in minutes, its tokens and its dollars. */
  readonly max_runtime_minutes?: number;
  readonly max_tokens_per_run?: number;
  readonly max_cost_usd_per_run?: number;
  readonly auto_merge: boolean;
  /** How a policy change reaches the default branch (factory.policy_changes). */
  readonly policy_changes: "pull_request" | "direct";
  /** The model and reasoning effort each agent builds with (factory.models); an agent absent runs on its own default. */
  readonly models: Readonly<Record<string, AgentModel>>;
  /** terafactory's own packs the project pins, each with what the project tells it (packs.<id>.settings). */
  readonly packs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The scanner each security gate runs, and the severity a required one fails at (ADR-117); whether a gate is required is in required_gates. */
  readonly security: SecurityChoice;
  /** Findings an Engineering Lead let stand, each by its fingerprint; granted from a ticket, removed here. */
  readonly security_exceptions: readonly SecurityException[];
}

/** The settings a page shows: the core's, and the fields a registered extension adds, by its own names (ADR-121 D5). */
export type SettingsValues = SettingsFields & Readonly<Record<string, unknown>>;

export type SecuritySeverity = "critical" | "high" | "medium" | "low";
export interface SecurityChoice {
  readonly sast: string;
  readonly secrets: string;
  readonly deps: string;
  readonly fail_at: SecuritySeverity;
  /** SPDX ids a dependency may be under; empty or absent: any. */
  readonly allowed_licences?: readonly string[];
}

/** The scanners Settings offers per security gate, as the schema allows them (factory/schema/agentic.config.schema.yaml security). */
export const SECURITY_SCANNERS = {
  sast: ["none", "terafactory", "semgrep", "snyk", "sonar"],
  secrets: ["none", "gitleaks", "trivy"],
  deps: ["none", "trivy", "snyk"],
} as const satisfies Readonly<Record<keyof Omit<SecurityChoice, "fail_at" | "allowed_licences">, readonly string[]>>;
const SECURITY_SEVERITIES: readonly SecuritySeverity[] = ["critical", "high", "medium", "low"];

/** A scanner on an account, as Settings shows it: whose account it would run on, and what the client adds to use their own. */
export interface SecurityAccount {
  readonly label: string;
  /** Every credential is in the project's secrets: it runs on the client's own account. */
  readonly yours: boolean;
  /** The platform offers its own account or server for it. */
  readonly platform: boolean;
  /** The secret names that make it the client's own. */
  readonly credentials: readonly string[];
}

/** A pack Settings offers to pin: one of terafactory's own, with what it checks, asks to be signed and keeps. */
export interface SettingsPackOption {
  readonly id: string;
  readonly version: string;
  /** The law or standard, its version and the date the pack reads it as of. */
  readonly framework: { readonly name: string; readonly version: string; readonly as_of: string } | null;
  readonly controls: readonly { readonly id: string; readonly title: string; readonly checks: readonly string[]; readonly sign_off: string | null }[];
  /** The longest the pack has evidence and the audit trail kept, in days. */
  readonly retention_days: number | null;
  /** What the project tells the pack, as JSON Schema; null when it takes nothing. */
  readonly settings_schema: Record<string, unknown> | null;
  /** What the project must have for every control to be provable, in words: a scanner it has not chosen. */
  readonly needs: readonly string[];  /** The sign-off roles its controls need that no one in the organization holds; empty where there is no organization to ask. */
  readonly unsigned_roles: readonly string[];
  /** Switched on through its own setup, which says what it needs (ADR-099): Settings shows the setup, not the settings form. */
  readonly setup: boolean;
  /** Where its setup is: off, setting up, or on and enforced. */
  readonly state: "off" | "setting_up" | "on";
}

export interface SettingsView {
  readonly values: SettingsValues;
  readonly options: { readonly harness: readonly string[]; readonly runner: readonly string[]; readonly gates: readonly string[] };
  readonly agents: readonly AgentReadiness[];
  /** The inspector to propose from the ready agents, and what the certificate would record with it. */
  readonly inspector_proposal: InspectorProposal | null;
  /** What the certificate records with the inspector chosen now, or null with none. */
  readonly inspector_independence: ProposedIndependence | null;
  /** True while the inspector is the one every project gets without declaring it (ADR-083). */
  readonly inspector_default: boolean;
  /** How each stack's holdout files run: detected from the repository, or as `test_commands` declares (ADR-083). */
  readonly inspector_runners: readonly { readonly stack: string; readonly dir: string; readonly runner: string | null; readonly run: string | null }[];
  readonly inspector_runners_source: "repository" | "declared";
  readonly runners: readonly { readonly runner: RunnerKind; readonly ready: boolean }[];
  /** Said when the project requires no check of its own: what a certificate then proves and how to change it; absent otherwise. */
  readonly no_project_checks?: { readonly line: string; readonly fix: string };
  /** Checks this repository's CI or package.json shows that the config has no check of that name for; the page offers to add each. */
  readonly suggested_checks: readonly SettingsCheck[];
  /** Suggested checks whose CI job is already a required gate, by check name with that gate: added as pre-checks, not required. */
  readonly suggested_covered_by?: Readonly<Record<string, string>>;
  /** Where the suggestions came from, in words, or null when there are none. */
  readonly suggested_from: string | null;
  /** The default branch's merge rules as the host states them, and what they mean for the merging switch; null when the host was not asked. */
  readonly merge_rules: MergeRules | null;
  /** The codebase narrative terafactory keeps (its own file, else one an earlier version wrote into AGENTS.md): when, which base and who wrote it; null when none. */
  readonly narrative: NarrativeMeta | null;
  /** What the repository's own files say about how it runs and what it talks to, one line each. */
  readonly repository_facts: readonly string[];
  readonly merge_rules_words: string | null;
  /** The branch a save reaches, through a policy branch cut from it. */
  readonly base: string;
  /** The default branch or an open policy branch is checked out, so a save can be committed. */
  readonly can_commit: boolean;
  /** The platform keeps these settings: a save is a new version, applied at once, with no pull request (ADR-085). */
  readonly managed?: boolean;
  /** The versions kept, newest first: when, who, what changed. */
  readonly history?: readonly SettingsVersion[];
  /** What the organization requires of every project, in words (FR-SAAS-11): a save below one is refused. */
  readonly organization_rules?: readonly string[];
  /** Tickets at once: what this machine suits on the local runner, and the most the factory is proven at. */
  readonly concurrency: { readonly recommended_local: number; readonly max: number };
  /** What each agent last ran on when no model was asked: its own default, as its records state. */
  readonly agent_defaults: Readonly<Record<string, { readonly name?: string; readonly reasoning_effort?: string }>>;
  /** On a server every agent in use needs a named model: its own default bills the company for whatever the vendor picks. */
  readonly model_required: boolean;
  /** The balanced model each agent is given when none is named (ADR-095): shown selected, to change. */
  readonly model_defaults?: Readonly<Record<string, AgentModel>>;
  /** terafactory's own packs, to pin from Settings. */
  readonly pack_options: readonly SettingsPackOption[];
  /** The scanners each security gate can run, and for those on an account whose it would be (ADR-117 D4). */
  readonly security_options: { readonly [K in keyof typeof SECURITY_SCANNERS]: readonly string[] } & { readonly fail_at: readonly SecuritySeverity[] };
  readonly security_accounts: Readonly<Record<string, SecurityAccount>>;
  /** Packs the project pins from elsewhere (its own folder): shown, changed in agentic.config.yaml. */
  readonly packs_elsewhere: readonly string[];
  /** Packs the organization requires of every project: on, and not to be turned off here. */
  readonly required_packs: readonly string[];
  /** What the project's sandbox was found to have, once checked. */
  readonly sandbox?: SandboxReadiness;
  /** The isolation level sessions run under now, and why, as a sentence (ADR-092). */
  readonly isolation: { readonly level: IsolationLevel; readonly why: string };
}

/** What a save sends: the values to change, and which agent drafted the checks when a draft is being approved. */
export type SettingsInput = Partial<SettingsValues> & { readonly drafted_by?: string };

// An agent id as the harness names it; anything else is not recorded as a drafter.
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export class SettingsError extends Error {
  constructor(message: string, readonly failure_mode: "settings.invalid" | "settings.not_ready" | "settings.not_committable" | "settings.write_failed") {
    super(message);
    this.name = "SettingsError";
  }
}

type Probe = (bin: string) => boolean;
const onPath: Probe = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`], { timeout: PROBE_TIMEOUT_MS }).status === 0;

// NFR-SCALE-01: scheduling and accounting are proven correct at 16 active units; higher is not claimed.
export const MAX_TICKETS_AT_ONCE = 16;
// The most a ticket's spend may be set to here: past it a ticket is one a person should look at, not one to fund.
export const MAX_USD_PER_TICKET = 1_000;
// Each local ticket runs an agent session and its checks: about two cores and four GB of memory each keeps a machine responsive.
const CORES_PER_TICKET = 2;
const GB_PER_TICKET = 4;
const GB = 1024 ** 3;

/** Refuses tickets at once outside 1 to 16, before the config is written, with the reason. */
function refuseConcurrency(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TICKETS_AT_ONCE) {
    throw new SettingsError(`tickets at once must be a whole number from 1 to ${MAX_TICKETS_AT_ONCE}, the most the factory is proven to schedule correctly`, "settings.invalid");
  }
}

/** How many tickets this machine suits at once on the local runner, from its cores and memory. */
export function recommendedLocal(cores: number, memoryBytes: number): number {
  return Math.max(1, Math.min(MAX_TICKETS_AT_ONCE, Math.floor(cores / CORES_PER_TICKET), Math.floor(memoryBytes / GB / GB_PER_TICKET)));
}

const thisMachine = (): { readonly recommended: number } => ({ recommended: recommendedLocal(cpus().length, totalmem()) });

export interface SettingsDeps {
  /** This machine's capacity for local tickets; the real machine's by default. */
  readonly machine?: () => { readonly recommended: number };
  readonly readiness?: (agent: string) => AgentReadiness;
  readonly runnerBin?: Probe;
  /** Each agent's last-read models; the project's cache when absent. */
  readonly catalogs?: () => Readonly<Record<string, AgentCatalog>>;
  /** Whether this runs on a server; the process's own context when absent. */
  readonly server?: boolean;
  /** The default branch's merge rules, read by the caller; null or absent when the host was not asked. */
  readonly mergeRules?: MergeRules | null;
  /** The sign-off roles someone in the organization holds; absent where there is no organization to ask. */
  readonly signOffRoles?: readonly string[];
}

/**
 * Whether `agent` can work for this project. On a person's machine,
 * its CLI installed and signed in. On a server (a Team Server, or the
 * platform's per-organization requests) a session runs on the credential the
 * company saved on Connections, never on a sign-in to the server's own CLI,
 * so it is ready when its CLI is in the server's image and that credential is
 * saved; the fix names Connections, never a terminal nobody can reach.
 */
export function agentReadinessHere(consumerRoot: string, agent: string, env: NodeJS.ProcessEnv = process.env, probes: { readonly installed?: typeof agentInstalled; readonly signedIn?: typeof agentReadiness } = {}): AgentReadiness {
  if (!onServer(env)) {
    const own = probes.signedIn ? probes.signedIn(agent) : agentReadiness(agent, undefined, undefined, env);
    if (own.ready || !own.installed || readCredentials(consumerRoot, env).credentials[agent] === undefined) return own;
    // A credential saved on Connections is what a session runs on, signed in or not.
    return { agent, installed: true, ...(own.version ? { version: own.version } : {}), signedIn: false, credential: "saved", ready: true, runs_on: "the credential saved on Connections" };
  }
  const found = (probes.installed ?? agentInstalled)(agent);
  if (!found?.installed) return { agent, installed: false, ready: false, fix: `${agent} is not in this server's image; whoever runs the server adds it` };
  const saved = readCredentials(consumerRoot, env).credentials[agent] !== undefined;
  const refusal = teamCredentialRefusal(agent, saved, { ...env, TERA_SERVER_DATA: env["TERA_SERVER_DATA"] ?? consumerRoot });
  const version = found.version ? { version: found.version } : {};
  if (refusal) return { agent, installed: true, ...version, credential: "missing", ready: false, fix: `Set ${agent} up on the Agents page with its API key or cloud account` };
  return { agent, installed: true, ...version, credential: saved ? "saved" : "missing", ready: true, ...(saved ? {} : { runs_on: keylessOf(agent) ?? "the credential set for this server" }) };
}

/** The runners the page shows: what the policy declares, else what the repository's base revision implies (ADR-083). */
function inspectorRunners(consumerRoot: string, config: LoadedConfig): Pick<SettingsView, "inspector_runners" | "inspector_runners_source"> {
  const station = config.factory.stations.find((s) => s.role === "inspector");
  if (station && holdoutCommandsDeclared(config)) {
    const declared = [...(station.test_commands ?? []).map((c) => ({ stack: c.files, dir: c.dir ?? ".", runner: null, run: c.run })), ...(station.test_command ? [{ stack: "any other file", dir: ".", runner: null, run: station.test_command }] : [])];
    return { inspector_runners: declared, inspector_runners_source: "declared" };
  }
  try {
    return { inspector_runners: detectHoldoutRunners(consumerRoot, config.project.default_base).map((r) => ({ stack: r.stack, dir: r.dir, runner: r.runner, run: r.command?.run ?? null })), inspector_runners_source: "repository" };
  } catch {
    // No base revision to read yet (a repository with no commit): nothing is detected until there is one.
    return { inspector_runners: [], inspector_runners_source: "repository" };
  }
}

/** The values from a loaded config, as the page shows them. */
export function settingsValues(config: LoadedConfig): SettingsValues {
  const inspector = config.factory.stations.find((s) => s.role === "inspector");
  return {
    harness: config.factory.harness as Harness,
    candidates: [...config.routing.candidates],
    runner: config.factory.runner,
    inspector: inspector ? { enabled: true, harness: inspector.harness, ...(inspector.test_command ? { test_command: inspector.test_command } : {}) } : { enabled: false },
    require_independent_inspection: config.certify.require_independent_inspection,
    checks: Object.entries(config.project.commands).map(([name, c]) => ({ name, run: c.run, ...(c.steps ? { steps: c.steps } : {}), ...(c.env ? { env: c.env } : {}), ...(c.report ? { report: c.report } : {}), ...(c.needs ? { needs: c.needs } : {}), ...(c.narrow ? { narrow: c.narrow } : {}) })),
    required_gates: [...config.certify.declared_required_gates],
    max_attempts: config.factory.max_attempts,
    ci_wait_minutes: config.factory.ci_wait_minutes,
    max_concurrent: config.factory.max_concurrent,
    usd_per_ticket: config.factory.budget.usd_per_ticket,
    ...(config.factory.budget.max_runtime_minutes !== undefined ? { max_runtime_minutes: config.factory.budget.max_runtime_minutes } : {}),
    ...(config.factory.budget.max_tokens_per_run !== undefined ? { max_tokens_per_run: config.factory.budget.max_tokens_per_run } : {}),
    ...(config.factory.budget.max_cost_usd_per_run !== undefined ? { max_cost_usd_per_run: config.factory.budget.max_cost_usd_per_run } : {}),
    auto_merge: config.factory.auto_merge,
    policy_changes: config.factory.policy_changes,
    models: Object.fromEntries(Object.entries(config.factory.models).map(([agent, m]) => [agent, { ...m }])),
    packs: Object.fromEntries([...(config.packs ?? []), ...(config.packs_setting_up ?? [])].filter((p) => isShippedPack(p.dir)).map((p) => [p.id, { ...p.settings }])),
    ...(extensions.setup()?.settings?.read(config) ?? {}),
    security: { sast: config.security.sast, secrets: config.security.secrets, deps: config.security.deps, fail_at: config.security.fail_at as SecuritySeverity, allowed_licences: [...config.security.allowed_licences] },
    security_exceptions: config.security.exceptions.map((e) => ({ ...e })),
  };
}

/** For each scanner on an account, whose it would run on now: the client's when the project holds every credential, else the platform's if it offers one. */
function securityAccounts(consumerRoot: string, env: NodeJS.ProcessEnv): Readonly<Record<string, SecurityAccount>> {
  const held = new Set(describeSecrets(consumerRoot, env).secrets.map((s) => s.name));
  return Object.fromEntries(Object.entries(TOOL_ACCOUNTS).map(([impl, a]) => {
    const credentials = a.credentials.filter((c) => !c.optional).map((c) => c.name);
    return [impl, { label: a.label, yours: credentials.every((n) => held.has(n)), platform: platformOffers(impl, env), credentials }];
  }));
}

// The scanner a security gate needs the project to have chosen, in words.
const SCANNER_WORDS: Readonly<Record<string, string>> = { deps: "dependency vulnerability scanner", secrets: "secret scanner", sast: "static analysis scanner" };
const SECURITY_GATE = /^security\.(deps|secrets|sast)$/;

/** terafactory's own packs as Settings offers them, with what each needs that this project has not chosen. */
export function packOptions(config: LoadedConfig, signOffRoles?: readonly string[]): SettingsPackOption[] {
  return shippedPacks().map((m) => {
    const controls = (m.controls ?? []).map((c) => ({ id: c.control_id, title: c.title, checks: [...(c.proven_by.checks ?? [])], sign_off: c.proven_by.attestations?.[0]?.role ?? null }));
    const scanners = [...new Set(controls.flatMap((c) => c.checks).flatMap((g) => SECURITY_GATE.exec(g)?.[1] ?? []))];
    const days = Math.max(m.retention?.evidence_days ?? 0, m.retention?.audit_days ?? 0);
    return {
      id: m.id, version: m.version, framework: m.framework ?? null, controls, retention_days: days > 0 ? days : null, settings_schema: shippedSettingsSchema(m),
      needs: scanners.filter((k) => (config.security as unknown as Record<string, string>)[k] === "none").map((k) => `${SCANNER_WORDS[k]} (security.${k})`),
      // A sign-off no one can give holds every change for ever (ACQA-81).
      unsigned_roles: signOffRoles ? [...new Set(controls.flatMap((c) => (c.sign_off ? [c.sign_off] : [])))].filter((r) => !signOffRoles.includes(r)).sort() : [],
      setup: m.setup !== undefined,
      state: [...(config.packs ?? []), ...(config.packs_setting_up ?? [])].find((p) => p.id === m.id)?.state ?? "off",
    };
  });
}

/** A security choice Settings can save: each scanner one the schema offers, and a severity it knows. */
function refuseSecurity(c: SecurityChoice): void {
  for (const key of ["sast", "secrets", "deps"] as const) {
    if (!(SECURITY_SCANNERS[key] as readonly string[]).includes(c[key])) throw new SettingsError(`${key} is one of ${SECURITY_SCANNERS[key].join(", ")}`, "settings.invalid");
  }
  if (!SECURITY_SEVERITIES.includes(c.fail_at)) throw new SettingsError(`fail_at is one of ${SECURITY_SEVERITIES.join(", ")}`, "settings.invalid");
  const odd = (c.allowed_licences ?? []).find((l) => !/^[A-Za-z0-9.+-]+$/.test(l));
  if (odd !== undefined) throw new SettingsError(`${odd} is not an SPDX licence id (MIT, Apache-2.0, BSD-3-Clause)`, "settings.invalid");
}

/** The per-test report formats a check can declare. */
export const REPORT_FORMATS: readonly CheckReport["format"][] = ["junit-xml", "tap", "json-test-reporter", "go-test"];

/** The checks this repository's CI or package.json shows (detect-checks.ts) that have no check of that name yet. */
export function suggestChecks(current: readonly SettingsCheck[], detected: DetectedChecks): SettingsCheck[] {
  const have = new Set(current.map((c) => c.name));
  return Object.entries(detected.checks).filter(([name]) => !have.has(name)).map(([name, c]) => ({ name, run: c!.run, ...(c!.report ? { report: c!.report } : {}), ...(c!.needs ? { needs: c!.needs } : {}), ...(c!.narrow ? { narrow: c!.narrow } : {}) }));
}

/** Gate ids the project can require: its checks, and anything it already requires (scanners, suites). */
function knownGates(config: LoadedConfig): string[] {
  const checks = Object.entries(config.project.commands).filter(([, c]) => c.run !== "").map(([name]) => `${COMMAND_GATE}${name}`);
  return [...new Set([...checks, ...config.certify.required_gates])].sort();
}

// The platform's worker refuses a runtime that shares the host's kernel (platform/sandbox.ts), so its level is fixed.
const PLATFORM_ISOLATION: SettingsView["isolation"] = { level: "gvisor", why: "The platform runs every organization's tickets in their own gVisor sandbox and refuses a weaker one." };

/** The isolation level the project's sessions run under: the platform's, or the configured runner's as a server's sandbox places it. */
export function isolationInForce(consumerRoot: string, config: LoadedConfig, env: NodeJS.ProcessEnv = process.env): SettingsView["isolation"] {
  if (settingsManaged(consumerRoot, env)) return PLATFORM_ISOLATION;
  const placed = serverSandbox(config.factory.runner, config.runner, env);
  const level = isolationOf(placed.kind, placed.kind === "docker" ? placed.runner.docker.runtime : undefined);
  return { level, why: `Sessions run ${isolationWords(level)}.` };
}

/** One agent's readiness now, for Settings' Check again after the person installs or signs it in. */
export function agentStatus(consumerRoot: string, agent: string, deps: SettingsDeps = {}): AgentReadiness {
  if (!(SETTINGS_AGENTS as readonly string[]).includes(agent)) throw new SettingsError(`${agent} is not an agent Settings offers: ${SETTINGS_AGENTS.join(", ")}`, "settings.invalid");
  return (deps.readiness ?? ((a: string) => agentReadinessHere(consumerRoot, a)))(agent);
}

export function describeSettings(consumerRoot: string, config: LoadedConfig, deps: SettingsDeps = {}): SettingsView {
  const probe = deps.readiness ?? ((a: string) => agentReadinessHere(consumerRoot, a));
  const bin = deps.runnerBin ?? onPath;
  const values = settingsValues(config);
  const detected = detectChecks(consumerRoot, config.project.default_base);
  const suggested = suggestChecks(values.checks, detected);
  const covered = Object.fromEntries(Object.entries(coveredByRequiredJob(detected, config.certify.declared_required_gates)).filter(([name]) => suggested.some((s) => s.name === name)));
  const agents = SETTINGS_AGENTS.map((a) => probe(a));
  const builders = buildersOf(values.harness, values.candidates);
  const inspectorStation = config.factory.stations.find((s) => s.role === "inspector");
  return {
    values,
    // none is a new project's default (the loop runs, nothing is built); on a server a ticket is always built by an agent, so it is not offered there.
    options: { harness: [...SETTINGS_AGENTS, "auto", ...((deps.server ?? onServer()) ? [] : ["none" as const])], runner: [...SETTINGS_RUNNERS], gates: knownGates(config) },
    agents,
    inspector_proposal: proposeInspector(builders, agents.filter((a) => a.ready).map((a) => a.agent)),
    inspector_independence: values.inspector.enabled && values.inspector.harness ? expectedIndependence(builders, values.inspector.harness) : null,
    inspector_default: inspectorStation?.implicit === true,
    ...inspectorRunners(consumerRoot, config),
    runners: SETTINGS_RUNNERS.map((r) => ({ runner: r, ready: bin(RUNNER_BIN[r]) })),
    ...(noProjectChecks(config) ? { no_project_checks: noProjectChecks(config)! } : {}),
    suggested_checks: suggested,
    ...(Object.keys(covered).length > 0 ? { suggested_covered_by: covered } : {}),
    suggested_from: suggested.length > 0 ? detected.source : null,
    merge_rules: deps.mergeRules ?? null,
    narrative: (readNarrative(readNarrativeFile(consumerRoot)) ?? readNarrative(existsSync(managedFilePath(consumerRoot, "AGENTS.md")) ? readFileSync(managedFilePath(consumerRoot, "AGENTS.md"), "utf8") : ""))?.meta ?? null,
    repository_facts: runtimeLines(runtimeOf(fsView(consumerRoot))),
    merge_rules_words: deps.mergeRules ? mergeAdvice(deps.mergeRules, config.factory.auto_merge) : null,
    base: defaultBase(consumerRoot),
    can_commit: canSavePolicy(consumerRoot),
    // On the platform a save is a new version of the settings it keeps, applied at once (ADR-085).
    managed: settingsManaged(consumerRoot),
    ...(settingsManaged(consumerRoot) ? { history: settingsHistory(consumerRoot) } : {}),
    ...(organizationRules(consumerRoot).length > 0 ? { organization_rules: organizationRules(consumerRoot) } : {}),
    concurrency: { recommended_local: (deps.machine ?? thisMachine)().recommended, max: MAX_TICKETS_AT_ONCE },
    agent_defaults: agentDefaults(join(runtimeDir(consumerRoot), "runs")),
    model_required: deps.server ?? onServer(),
    model_defaults: Object.fromEntries(SETTINGS_AGENTS.flatMap((a) => {
      const chosen = defaultModelFor(a, cachedCatalogs(consumerRoot)[a]?.catalog);
      return chosen ? [[a, chosen] as const] : [];
    })),
    pack_options: packOptions(config, deps.signOffRoles),
    security_options: { ...SECURITY_SCANNERS, fail_at: SECURITY_SEVERITIES },
    security_accounts: securityAccounts(consumerRoot, process.env),
    packs_elsewhere: (config.packs ?? []).filter((p) => !isShippedPack(p.dir)).map((p) => p.id),
    required_packs: requiredPacks(consumerRoot),
    ...(readReadiness(consumerRoot) ? { sandbox: readReadiness(consumerRoot)! } : {}),
    isolation: isolationInForce(consumerRoot, config),
  };
}

/**
 * The config text with factory.models made exactly `models`: a value set is
 * a line of its own under its agent, a value left empty is removed, and an
 * agent with neither goes, so it runs on its own default.
 */
function withModels(text: string, models: Readonly<Record<string, AgentModel>>): string {
  const now = (parseDocument(text).getIn(["factory", "models"]) as { toJSON?: () => unknown } | undefined)?.toJSON?.() as Record<string, AgentModel> | undefined;
  let out = text;
  for (const agent of new Set([...Object.keys(now ?? {}), ...Object.keys(models)])) {
    const set = (m: AgentModel | undefined) => Object.fromEntries((["model", "reasoning_effort"] as const).flatMap((key) => (m?.[key]?.trim() ? [[key, m[key]!.trim()]] : [])));
    const want = set(models[agent]);
    if (JSON.stringify(want) === JSON.stringify(set(now?.[agent]))) continue;
    // The agent's entry is rewritten whole (it may be a flow map); one with nothing set goes, so it runs on its own default.
    out = deleteYamlPath(out, ["factory", "models", agent]);
    for (const [key, value] of Object.entries(want)) out = setYamlPath(out, ["factory", "models", agent, key], value);
  }
  return out;
}

/** A check as the config writes it: its command, or { run | steps, env, report, narrow, needs } when it has more. */
const written = (c: SettingsCheck): string | { run?: string; steps?: CheckStep[]; env?: Record<string, string>; report?: CheckReport; narrow?: string; needs?: CheckNeed[] } =>
  c.steps || c.report || c.narrow || (c.needs && c.needs.length > 0)
    ? {
      ...(c.steps ? { steps: c.steps.map((s) => ({ ...s })) } : { run: c.run }),
      ...(c.env && Object.keys(c.env).length > 0 ? { env: { ...c.env } } : {}),
      ...(c.report ? { report: { format: c.report.format, path: c.report.path } } : {}),
      ...(c.narrow ? { narrow: c.narrow } : {}),
      ...(c.needs && c.needs.length > 0 ? { needs: c.needs.map((n) => ({ name: n.name, host: n.host, port: n.port, ...(n.image ? { image: n.image } : {}), ...(n.container_port ? { container_port: n.container_port } : {}), ...(n.env ? { env: { ...n.env } } : {}) })) } : {}),
    }
    : c.run;

/** A check saved from the page keeps its steps and environment while its script is the one they make (the page edits run only), and its narrow command. */
function keepingSteps(given: SettingsCheck, current: unknown): SettingsCheck {
  const was = current as { steps?: CheckStep[]; env?: Record<string, string>; narrow?: string } | undefined;
  const c = given.narrow === undefined && typeof was?.narrow === "string" ? { ...given, narrow: was.narrow } : given;
  if (c.steps || !was?.steps || c.run !== stepsScript(was.steps)) return c;
  return { ...c, steps: was.steps, ...(was.env ? { env: was.env } : {}) };
}

// The indent of project.commands' entries, as init and setup write them (two under project).
const ENTRY_INDENT = "    ";

/** The lines of the entry `name` inside the commands block [from, to): its key line and everything indented under it. */
function entrySpan(lines: readonly string[], from: number, to: number, name: string): [number, number] | null {
  const key = new RegExp(`^${ENTRY_INDENT}(["']?)${name.replace(/[-.]/g, "\\$&")}\\1:(\\s|$)`);
  const at = lines.findIndex((l, i) => i >= from && i < to && key.test(l));
  if (at < 0) return null;
  let end = at + 1;
  while (end < to && (lines[end]!.trim() === "" || /^ {5,}/.test(lines[end]!))) end++;
  // Blank lines after the entry belong to the block, not to it.
  while (end > at + 1 && lines[end - 1]!.trim() === "") end--;
  return [at, end];
}

/** The entry `name` as the config writes it, at the entries' indent. */
function entryText(c: SettingsCheck): string[] {
  return stringifyYaml({ [c.name]: written(c) }, { lineWidth: 0 }).trimEnd().split("\n").map((l) => `${ENTRY_INDENT}${l}`);
}

/**
 * The config text with `project.commands` made exactly `checks`, touching
 * only what changed: a one-line command is edited on its own line so the
 * line's comment stays; any other check's entry is replaced as a whole; a
 * check left out is removed; a new check goes at the end of the block. Every
 * other line of the file is left as it was.
 */
export function withChecks(text: string, edited: readonly SettingsCheck[]): string {
  const current = ((parseDocument(text).toJS() as { project?: { commands?: Record<string, unknown> | null } } | null)?.project?.commands ?? {}) as Record<string, unknown>;
  const checks = edited.map((c) => keepingSteps(c, current[c.name]));
  const same = (c: SettingsCheck): boolean => JSON.stringify(current[c.name]) === JSON.stringify(written(c));
  const oneLine = (v: unknown): boolean => typeof v === "string" && !v.includes("\n");
  // A one-line command replacing a one-line command in a block: the line edit keeps its comment.
  const block = /^ {2}commands:[ \t]*(#.*)?$/m.test(text);
  const byLine = (c: SettingsCheck): boolean => block && oneLine(written(c)) && (current[c.name] === undefined || oneLine(current[c.name]));
  let out = text;
  for (const c of checks) if (!same(c) && byLine(c)) out = setYamlPath(out, ["project", "commands", c.name], c.run);
  const names = new Set(checks.map((c) => c.name));
  const rest = checks.filter((c) => !same(c) && !byLine(c));
  const removed = Object.keys(current).filter((n) => !names.has(n));
  if (rest.length === 0 && removed.length === 0) return out;
  const lines = out.split("\n");
  let head = lines.findIndex((l) => /^ {2}commands:/.test(l));
  if (head < 0) throw new YamlEditError("agentic.config.yaml has no project.commands to edit");
  // An empty flow map (commands: {}) that gains a check becomes a block.
  if (/^ {2}commands:\s*\{\s*\}/.test(lines[head]!)) lines[head] = lines[head]!.replace(/\{\s*\}\s*/, "").trimEnd();
  const blockEnd = (): number => {
    let end = head + 1;
    while (end < lines.length && (lines[end]!.trim() === "" || /^ {3,}/.test(lines[end]!) || /^ {2,}#/.test(lines[end]!))) end++;
    while (end > head + 1 && lines[end - 1]!.trim() === "") end--;
    return end;
  };
  for (const n of removed) {
    const span = entrySpan(lines, head + 1, blockEnd(), n);
    if (span) lines.splice(span[0], span[1] - span[0]);
  }
  for (const c of rest) {
    const span = entrySpan(lines, head + 1, blockEnd(), c.name);
    if (span) lines.splice(span[0], span[1] - span[0], ...entryText(c));
    else lines.splice(blockEnd(), 0, ...entryText(c));
  }
  head = lines.findIndex((l) => /^ {2}commands:/.test(l));
  // A block left with no entry is an empty map again.
  if (blockEnd() === head + 1) lines[head] = `${lines[head]} {}`;
  return lines.join("\n");
}

/** The config text with `input` applied: flat keys line by line, the inspector block through the YAML document. */
function edited(text: string, input: SettingsInput): string {
  let out = text;
  if (input.harness !== undefined) out = setYamlValue(out, "factory", "harness", input.harness);
  if (input.candidates !== undefined) out = setYamlValue(out, "routing", "candidates", input.candidates);
  if (input.runner !== undefined) out = setYamlValue(out, "factory", "runner", input.runner);
  if (input.required_gates !== undefined) out = setYamlValue(out, "certify", "required_gates", input.required_gates);
  if (input.max_attempts !== undefined) out = setYamlValue(out, "factory", "max_attempts", input.max_attempts);
  if (input.ci_wait_minutes !== undefined) out = setYamlValue(out, "factory", "ci_wait_minutes", input.ci_wait_minutes);
  if (input.max_concurrent !== undefined) out = setYamlValue(out, "factory", "max_concurrent", input.max_concurrent);
  if (input.usd_per_ticket !== undefined) out = setYamlPath(out, ["factory", "budget", "usd_per_ticket"], input.usd_per_ticket);
  if (input.max_runtime_minutes !== undefined) out = setYamlPath(out, ["factory", "budget", "max_runtime_minutes"], input.max_runtime_minutes);
  if (input.max_tokens_per_run !== undefined) out = setYamlPath(out, ["factory", "budget", "max_tokens_per_run"], input.max_tokens_per_run);
  if (input.max_cost_usd_per_run !== undefined) out = setYamlPath(out, ["factory", "budget", "max_cost_usd_per_run"], input.max_cost_usd_per_run);
  if (input.auto_merge !== undefined) out = setYamlValue(out, "factory", "auto_merge", input.auto_merge);
  if (input.policy_changes !== undefined) out = setYamlValue(out, "factory", "policy_changes", input.policy_changes);
  if (input.require_independent_inspection !== undefined) {
    out = setYamlValue(out, "certify", "require_independent_inspection", input.require_independent_inspection);
    // One choice for a person, "strict verification": a must criterion is then proven only by an independent proof or a required check.
    out = setYamlValue(out, "certify", "criteria_proof", input.require_independent_inspection ? "independent" : "named_test");
  }
  if (input.models !== undefined) out = withModels(out, input.models);
  if (input.checks !== undefined) out = withChecks(out, input.checks);
  if (input.packs !== undefined) out = withPacks(out, input.packs);
  if (input.security !== undefined) {
    for (const key of ["sast", "secrets", "deps", "fail_at"] as const) out = setYamlPath(out, ["security", key], input.security[key]);
    // Line by line, as every other value is written: the rest of the file keeps its comments and quoting.
    const licences = input.security.allowed_licences ?? [];
    if (licences.length > 0) out = setYamlPath(out, ["security", "allowed_licences"], [...licences]);
    else if (parseDocument(out).hasIn(["security", "allowed_licences"])) out = deleteYamlPath(out, ["security", "allowed_licences"]);
  }
  if (input.security_exceptions !== undefined) {
    // As a block under security, every other line as the person wrote it; the last one removed takes the key with it.
    if (input.security_exceptions.length > 0) out = setYamlBlock(out, ["security", "exceptions"], input.security_exceptions.map((e) => ({ fingerprint: e.fingerprint, rule: e.rule, file: e.file, reason: e.reason, by: e.by, at: e.at })));
    else if (parseDocument(out).hasIn(["security", "exceptions"])) out = deleteYamlPath(out, ["security", "exceptions"]);
  }
  out = extensions.setup()?.settings?.write(out, input) ?? out;
  if (input.inspector !== undefined) {
    const doc = parseDocument(out);
    doc.setIn(["factory", "stations", "schema_version"], 1);
    if (input.inspector.enabled) {
      doc.setIn(["factory", "stations", "inspector", "harness"], input.inspector.harness ?? "");
      // The command is an override; absent, the runners are detected from the repository (ADR-083).
      if (input.inspector.test_command?.trim()) doc.setIn(["factory", "stations", "inspector", "test_command"], input.inspector.test_command.trim());
      else if (doc.hasIn(["factory", "stations", "inspector", "test_command"])) doc.deleteIn(["factory", "stations", "inspector", "test_command"]);
    } else {
      // Off is said, not left out: without a declaration every project is inspected (ADR-083).
      doc.setIn(["factory", "stations", "inspector"], { harness: "none" });
    }
    out = String(doc);
  }
  return out;
}

/**
 * The config text pinning exactly `packs` of terafactory's own:
 * each at its version from this install, with the project's settings when
 * the pack takes any. A pack pinned from elsewhere is left as it is.
 */
function withPacks(text: string, packs: Readonly<Record<string, Readonly<Record<string, unknown>>>>): string {
  const shipped = new Map(shippedPacks().map((m) => [m.id, m]));
  const unknown = Object.keys(packs).find((id) => !shipped.has(id));
  if (unknown) throw new SettingsError(`${unknown} is not a pack terafactory ships: ${[...shipped.keys()].join(", ")}`, "settings.invalid");
  const doc = parseDocument(text);
  const pinned = (doc.getIn(["packs"]) as { toJSON?: () => unknown } | undefined)?.toJSON?.() as Record<string, { source?: string }> | undefined;
  // A pack with a setup is pinned, changed and switched off only by its setup (ADR-099); this page leaves it as it is.
  const bySetup = (id: string): boolean => shipped.get(id)?.setup !== undefined;
  for (const [id, pin] of Object.entries(pinned ?? {})) {
    if (pin?.source?.startsWith("terafactory:") && !(id in packs) && !bySetup(id)) doc.deleteIn(["packs", id]);
  }
  for (const [id, settings] of Object.entries(packs)) {
    const m = shipped.get(id)!;
    if (bySetup(id)) continue;
    doc.setIn(["packs", id], doc.createNode({ version: m.version, source: `terafactory:${id}`, ...(m.settings_schema ? { settings } : {}) }));
  }
  const left = doc.getIn(["packs"]) as { items?: unknown[] } | undefined;
  if (left?.items?.length === 0) doc.deleteIn(["packs"]);
  raiseRetention(doc, Object.keys(packs).map((id) => shipped.get(id)!));
  return String(doc);
}

/**
 * A pack's retention is a minimum (FR-REG-04): a retention the project set
 * lower than any of `packs` requires is raised to it in `doc`, never left to
 * refuse the save or the pack's turning on.
 */
export function raiseRetention(doc: ReturnType<typeof parseDocument>, packs: readonly PackManifest[]): void {
  for (const kind of ["audit", "evidence"] as const) {
    const minimum = Math.max(0, ...packs.map((m) => m.retention?.[`${kind}_days`] ?? 0));
    const set = doc.getIn([kind, "retention_days"]);
    if (typeof set === "number" && set < minimum) doc.setIn([kind, "retention_days"], minimum);
  }
}

/** The ACP command WORKFLOW.md gives `agent`, or why it gives none. */
function workflowCommand(consumerRoot: string, agent: string): string | null {
  let workflow: WorkflowDefinition;
  try {
    workflow = loadWorkflow(managedFilePath(consumerRoot, "WORKFLOW.md"));
  } catch {
    // Missing or unreadable: the refusal below names the fix either way.
    return null;
  }
  const command = agentCommand(workflow, agent);
  return typeof command === "string" && command !== "" ? command : null;
}

/** Refusals the schema cannot express: an auto with nothing to choose, an inspector with no agent or test, an agent or runner that cannot work here. */
function refuseUnworkable(consumerRoot: string, values: SettingsValues, deps: SettingsDeps): void {
  const probe = deps.readiness ?? ((a: string) => agentReadinessHere(consumerRoot, a));
  const bin = deps.runnerBin ?? onPath;
  if (values.harness === "auto" && values.candidates.length === 0) throw new SettingsError("auto needs at least one candidate agent to choose from", "settings.invalid");
  const refused = extensions.setup()?.settings?.refuse(values);
  if (refused) throw new SettingsError(refused, "settings.invalid");
  refuseConcurrency(values.max_concurrent);
  if (values.inspector.enabled && (!values.inspector.harness || values.inspector.harness === "none")) throw new SettingsError("the inspector station needs an agent", "settings.invalid");
  const agents = new Set([...buildersOf(values.harness, values.candidates), ...(values.inspector.enabled && values.inspector.harness ? [values.inspector.harness] : [])]);
  for (const a of agents) {
    const r = probe(a);
    if (!r.ready) throw new SettingsError(`${a} cannot work on this machine yet: ${r.fix ?? "not ready"}`, "settings.not_ready");
    // An agent run over ACP is started by the command WORKFLOW.md names; without it every pass of the line fails.
    if (ACP_AGENTS.has(a) && workflowCommand(consumerRoot, a) === null) {
      throw new SettingsError(`WORKFLOW.md does not say how to start ${a}: add agent.commands.${a} to its front matter and commit it`, "settings.not_ready");
    }
  }
  if (deps.server ?? onServer()) {
    const unnamed = [...agents].find((a) => a !== "none" && !values.models[a]?.model?.trim());
    if (unnamed) throw new SettingsError(`choose a model for ${unnamed}: on a server every agent in use runs on a model named here, never the vendor's own default, which bills the company's key for whatever the vendor picks`, "settings.invalid");
  }
  // A model or effort the agent does not list would halt every unit; refused here while the person can still choose.
  const unoffered = notOffered(values.models, deps.catalogs?.() ?? cachedCatalogs(consumerRoot));
  if (unoffered) throw new SettingsError(unoffered, "settings.invalid");
  if (!bin(RUNNER_BIN[values.runner])) throw new SettingsError(`the ${values.runner} runner needs ${RUNNER_BIN[values.runner]} on this machine`, "settings.not_ready");
}

/** Refuses a check the page must not write: a bad or repeated name, a command that is empty or more than one line, a report outside the repository. */
function refuseBadChecks(checks: readonly SettingsCheck[]): void {
  const seen = new Set<string>();
  for (const c of checks) {
    if (typeof c.name !== "string" || !CHECK_NAME.test(c.name)) throw new SettingsError(`"${String(c.name)}" is not a check name: lowercase letters, digits, - and _`, "settings.invalid");
    if (seen.has(c.name)) throw new SettingsError(`there are two checks named ${c.name}`, "settings.invalid");
    seen.add(c.name);
    // A check is a script the page shows whole (a CI job's steps, one per line); NUL would hide the rest.
    if (typeof c.run !== "string" || c.run.trim() === "" || c.run.includes("\0")) throw new SettingsError(`the ${c.name} check needs its command`, "settings.invalid");
    // A narrow command names the changed files it runs on.
    if (c.narrow !== undefined && (typeof c.narrow !== "string" || !c.narrow.includes(NARROW_FILES) || c.narrow.includes("\0"))) throw new SettingsError(`the ${c.name} check's narrow command must name the changed files as ${NARROW_FILES}`, "settings.invalid");
    for (const n of c.needs ?? []) {
      // The probe runs where the check does: a host that could carry shell text is never written.
      if (typeof n.name !== "string" || !NEED_NAME.test(n.name)) throw new SettingsError(`the ${c.name} check's service needs a name, such as postgres`, "settings.invalid");
      if (typeof n.host !== "string" || !NEED_HOST.test(n.host)) throw new SettingsError(`${n.name}'s host must be a host name or address, such as localhost`, "settings.invalid");
      if (!Number.isInteger(n.port) || n.port < 1 || n.port > MAX_PORT) throw new SettingsError(`${n.name}'s port must be a number from 1 to ${MAX_PORT}`, "settings.invalid");
    }
    if (!c.report) continue;
    if (!REPORT_FORMATS.includes(c.report.format)) throw new SettingsError(`the ${c.name} report format must be one of ${REPORT_FORMATS.join(", ")}`, "settings.invalid");
    // The report is read from the checkout: a relative path inside it, on one line.
    const p = c.report.path;
    if (typeof p !== "string" || p.trim() === "" || /[\n\r\0]/.test(p) || p.startsWith("/") || p.split(/[\\/]/).includes("..")) {
      throw new SettingsError(`the ${c.name} report must be a file inside the repository, such as test-results.xml`, "settings.invalid");
    }
  }
}

/**
 * Saves `input`: refused unless the default branch or an open policy branch
 * is checked out, when the result fails the
 * loader's own validation, or when an agent or runner cannot work here;
 * otherwise written and committed naming `who`. Returns the keys changed.
 */
export async function saveSettings(consumerRoot: string, terafactoryRoot: string, input: SettingsInput, who: ConfigChangeActor, deps: SettingsDeps = {}): Promise<{ readonly changed: readonly string[]; readonly committed: boolean; readonly settings_version?: number }> {
  if (!canSavePolicy(consumerRoot)) throw new SettingsError(`settings are committed on a policy branch cut from ${defaultBase(consumerRoot)}; check out ${defaultBase(consumerRoot)} or the open tera/policy- branch first`, "settings.not_committable");
  const path = configPathFor(consumerRoot);
  const original = readFileSync(path, "utf8");
  const before = settingsValues(await loadConfigFromText(original, terafactoryRoot, consumerRoot));
  let next: string;
  let config: LoadedConfig;
  try {
    // Only values that differ from those in force are written: the page sends every value, and rewriting an unchanged one adds keys or reflows the file.
    const delta = Object.fromEntries(Object.entries(input).filter(([k, v]) => k !== "drafted_by" && JSON.stringify(v) !== JSON.stringify(before[k as keyof SettingsValues]))) as SettingsInput;
    if (delta.checks) refuseBadChecks(delta.checks);
    if (delta.harness === "none" && (deps.server ?? onServer())) throw new SettingsError("choose an agent: on a server every ticket is built by one, so none is not offered", "settings.invalid");
    if (delta.inspector?.enabled && (!delta.inspector.harness || delta.inspector.harness === "none")) throw new SettingsError("the inspector station needs an agent", "settings.invalid");
    if (delta.max_concurrent !== undefined) refuseConcurrency(delta.max_concurrent);
    if (delta.security !== undefined) refuseSecurity(delta.security);
 
    for (const k of ["max_runtime_minutes", "max_tokens_per_run", "max_cost_usd_per_run", "ci_wait_minutes"] as const) {
      const v = delta[k];
      if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 1)) throw new SettingsError(`${k.replace(/_/g, " ")} is a whole number above 0`, "settings.invalid");
    }
    if (delta.usd_per_ticket !== undefined && (typeof delta.usd_per_ticket !== "number" || !(delta.usd_per_ticket > 0) || delta.usd_per_ticket > MAX_USD_PER_TICKET)) throw new SettingsError(`spend per ticket is more than 0 and at most ${MAX_USD_PER_TICKET} dollars`, "settings.invalid");
    const required = delta.required_gates ?? before.required_gates;
    const names = new Set((delta.checks ?? before.checks).map((c) => c.name));
    const orphan = required.find((g) => g.startsWith(COMMAND_GATE) && !names.has(g.slice(COMMAND_GATE.length)));
    if (orphan) throw new SettingsError(`${orphan} is required but there is no check named ${orphan.slice(COMMAND_GATE.length)}; add the check or stop requiring it`, "settings.invalid");
    // A lead's first choice under the platform's default secret scanning is written out, so the default no longer decides for them.
    if (settingsManaged(consumerRoot) && !secretsChosen(original) && (delta.security !== undefined || delta.required_gates !== undefined)) {
      // The scanner as the project has it now, the default applied, never the raw file's none.
      const inForce = settingsValues(await loadConfigFromText(withPlatformDefaults(original), terafactoryRoot, consumerRoot)).security;
      next = edited(original, { ...delta, security: { ...inForce, ...(delta.security ?? {}) } });
    } else next = edited(original, delta);
    config = await loadConfigFromText(next, terafactoryRoot, consumerRoot);
  } catch (err) {
    // Refused with the loader's own message: a schema failure, a line that cannot be edited, a station it would reject (StationConfigError is a ConfigLoadError).
    if (err instanceof YamlEditError || err instanceof ConfigLoadError) throw new SettingsError(err.message, "settings.invalid");
    throw err;
  }
  // A save may not go below a minimum its organization sets (ADR-085, FR-SAAS-11); one it was already below is left for its own change.
  const already = new Set(belowMinimums(consumerRoot, original));
  const below = belowMinimums(consumerRoot, next).filter((m) => !already.has(m));
  if (below.length > 0) throw new SettingsError(`your organization's settings require that ${below.join(" and ")}; an organization Admin changes that`, "settings.invalid");
  const after = settingsValues(config);
  refuseUnworkable(consumerRoot, after, deps);
  // What the person changed: a value that moved with another (the implicit inspector following the builder's agent, ADR-083) is not a change of its own.
  // A value unset (a pairing removed) is in `before` only.
  const changed = ([...new Set([...Object.keys(after), ...Object.keys(before)])] as (keyof SettingsValues)[]).filter((k) => input[k] !== undefined && JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  if (changed.length === 0) return { changed: [], committed: false };
  writeFileSync(path, next);
  try {
    // Checks an agent drafted are recorded as its draft, approved by the person the commit names (ADR-060: the agent never decides).
    const drafted = input.drafted_by && AGENT_ID.test(input.drafted_by) && changed.includes("checks") ? `, checks drafted by ${input.drafted_by} and approved` : "";
    const committed = commitPolicy(consumerRoot, ["agentic.config.yaml"], `Change factory settings: ${changed.join(", ") || "none"} (terafactory floor${drafted})`, who);
    const kept = currentSettings(consumerRoot);
    return { changed, committed, ...(kept ? { settings_version: kept.version } : {}) };
  } catch (err) {
    writeFileSync(path, original);
    if (err instanceof ConfigCommitError) throw new SettingsError(err.message, "settings.write_failed");
    throw err;
  }
}
