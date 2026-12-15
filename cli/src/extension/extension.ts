// The seam between the open core and what plugs into it (ADR-121 D5): legacy modernisation and Enterprise register here, and the core never imports them.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { TrustedPolicy } from "../certify/policy-ref.ts";
import type { LoadedConfig } from "../config/config-loader.ts";
import type { CommandGateOptions } from "../evidence/command-gate.ts";
import type { ContextProvider, UnavailableProvider } from "../harness/context-providers.ts";
import type { Identity } from "../floor/auth.ts";
import type { UnitReport } from "../certify/report.ts";
import type { Runner, WorkspaceRef } from "../runtime/runner/runner.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import type { FloorControls, FloorSettings } from "../floor/server.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import type { SetupExtension } from "./setup.ts";

/** What an extension keeps for one unit: set by `unit`, handed back to its other hooks, and never read by the core. */
export type ExtensionState = Readonly<Record<string, unknown>>;

/** What the core tells an extension about the unit a session is being prepared for. */
export interface UnitInput {
  readonly unitId: string;
  readonly repoRoot: string;
  readonly workspacePath: string;
  readonly issue: { readonly description: string; readonly labels: readonly string[] };
  readonly role?: "builder" | "inspector";
  readonly env: NodeJS.ProcessEnv;
  /** Loop members, appended: where the session runs, for an extension that serves it something from this host. */
  readonly config?: LoadedConfig;
  readonly runner?: Pick<Runner, "agentHome" | "exec">;
  readonly workspace?: WorkspaceRef;
  readonly traceId?: string;
}

/** What an extension adds to a unit's session. */
export interface UnitContribution {
  /** Context providers the session's agent is given (the legacy graph, for one). */
  readonly contextProviders?: readonly ContextProvider[];
  /** Fields written into the attempt prompt. */
  readonly prompt?: Readonly<Record<string, unknown>>;
  /** Kept for this unit and handed back to `gates`, `report` and `criteria`. */
  readonly state?: ExtensionState;
  /** Providers it could not give this session, noted on the unit and never fatal. */
  readonly unavailable?: readonly UnavailableProvider[];
}

/** A family of gates an extension runs for the loop. */
export interface GateExtension {
  /** Whether `gateId` is this extension's under `policy`. */
  owns(policy: TrustedPolicy, gateId: string): boolean;
  /** The ids of its gates that `policy` asks for. */
  ids(policy: TrustedPolicy): readonly string[];
  /** Runs them; evidence is written to the store the common options carry. */
  run(common: CommandGateOptions, unit: ExtensionState, scope?: GateScope): Promise<readonly EvidenceRecord[]>;
  /** Re-runs one stale record's gate on a rebased commit; `run` when absent. */
  rerun?(common: CommandGateOptions, unit: ExtensionState, scope?: GateScope): Promise<readonly EvidenceRecord[]>;
}

/** What the loop knows about the unit that a gate family reads beyond the common options. */
export interface GateScope {
  readonly consumerRoot: string;
  /** The checks the unit's criteria name. */
  readonly checks?: readonly string[];
}

/** A section an extension adds to the pull request report. */
export interface ReportSection {
  readonly title: string;
  readonly markdown: string;
}

/** One request on the floor's server, after sign-in and the host check, offered to each extension's routes. */
export interface FloorRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly who: Identity;
  readonly consumerRoot: string;
  readonly config: () => Promise<LoadedConfig>;
  readonly traceId: string;
  /** What the floor was built with; the extension's own controls travel in them, and the core never reads those. */
  readonly controls: FloorControls | undefined;
  readonly settings: FloorSettings | undefined;
  readonly now: () => Date;
}

/** A ticket an extension sends to another project's line instead of this one: refused with `failed`, or taken as `unit`. */
export type ForwardedTake = { readonly failed: string; readonly failure_mode: string } | { readonly unit: string; readonly detail: string };

/** A command an extension adds to the CLI. */
export interface ExtensionCommand {
  readonly summary: string;
  run(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number>;
}

export interface Extension {
  /** A short stable name, used in events and errors. */
  readonly id: string;
  /** Prepares a unit's session; returns nothing when the extension is not in play for it. */
  unit?(input: UnitInput): Promise<UnitContribution | undefined>;
  readonly gates?: GateExtension;
  /** Sections for a unit's pull request report, from the evidence store and the unit's state. */
  report?(input: { readonly runDir: string; readonly unitId: string; readonly state: ExtensionState }): readonly ReportSection[];
  /** Answers a floor request and returns true, or returns false to leave it to the next route; its pages and actions sit behind the roles it names. */
  route?(ctx: FloorRouteContext): Promise<boolean>;
  /** Gates whose evidence is a measurement, which an extension's certificate section records. */
  readonly measuredGates?: ReadonlySet<string>;
  /** Client routes it adds, which a signed-out request is sent to sign in for. */
  readonly appRoutes?: readonly RegExp[];
  /** Names of its POST actions that change nothing the tracker lists. */
  readonly backlogUntouched?: readonly string[];
  /** The floor views this person is offered beyond the core's, by name, which the client reads from `/api/me`. */
  views?(input: { readonly roles: readonly Identity["roles"][number][]; readonly consumerRoot: string }): Promise<Readonly<Record<string, boolean>>>;
  /** Sends the backlog ticket `key` taken on the floor to another project's line, or returns null to leave it to this one. */
  forwardTake?(input: { readonly who: Identity; readonly key: string; readonly controls: FloorControls }): Promise<ForwardedTake | null>;
  /** Whether the extension keeps the factory from taking `issue` now (a story another still owns, for one). */
  holds?(issue: { readonly identifier: string; readonly description: string }, config?: LoadedConfig): boolean;
  /** CLI commands the extension adds, by name; the core's own commands win a clash. */
  readonly commands?: Readonly<Record<string, ExtensionCommand>>;

  /** What setup, the survey and the control plane ask of legacy modernisation (ADR-121 D5). */
  readonly setup?: SetupExtension;
  // Loop hooks, appended: each stands where the loop used to call legacy code directly.
  /** What the ticket alone gives the unit before it is built: prompt fields and the state its gates and report read. */
  ticket?(input: TicketInput): TicketContribution | undefined;
  /** Roots of other repositories whose tickets this project's blockers may name. */
  pairedRoots?(repoRoot: string, config: LoadedConfig): readonly string[];
  /** Marks the criteria this extension's project cannot assess; given and returned whole. */
  criteria?(config: LoadedConfig, criteria: readonly AcceptanceCriterion[] | null): AcceptanceCriterion[] | null;
  /** Files it derives from the agent's work into the checkout before each attempt is committed; their paths. */
  derive?(worktree: string, config: LoadedConfig): readonly string[];
  /** A section for the inspector's brief, from the ticket's own text. */
  scenarios?(input: { readonly repoRoot: string; readonly config: LoadedConfig; readonly description: string; readonly env?: NodeJS.ProcessEnv }): string | undefined;
  /** Fields it adds to a unit's report, from the unit's stored evidence. */
  reportFields?(records: readonly EvidenceRecord[]): Readonly<Record<string, unknown>>;
  /** Markdown lines for the fields it put in a report, where the report is rendered. */
  reportMarkdown?(report: UnitReport): readonly string[];
  /** The certificate sections it builds from evidence and recomputes when verifying; without one registered, a certificate carrying such a section is not verified. */
  readonly certificate?: CertificateExtension;
}

/** What an extension adds to a certificate: sections under `extensions`, by name. */
export type CertificateExtensionSections = NonNullable<Certificate["extensions"]>;

export interface CertificateExtension {
  /** The section names this extension recomputes, so a verifier knows which it can vouch for. */
  readonly sections: readonly string[];
  /** The sections the evidence a verdict rests on gives, by name. */
  build(records: readonly EvidenceRecord[]): CertificateExtensionSections;
  /** Why a certificate's sections do not follow from its evidence, in words; null when they do. */
  recompute(certificate: Pick<Certificate, "extensions" | "checks">, records: ReadonlyMap<string, EvidenceRecord>): string | null;
}

/** Runs a read-only agent session at the base revision and returns its answer, or why there is none. */
export type AskReadOnly = (prompt: string) => Promise<{ readonly ok: true; readonly answer: string; readonly usd?: number } | { readonly ok: false; readonly detail: string; readonly usd?: number }>;

export interface TicketInput {
  readonly unitId: string;
  readonly repoRoot: string;
  readonly workspacePath: string;
  readonly issue: { readonly description: string; readonly labels: readonly string[] };
  readonly config: LoadedConfig;
  /** The loop's own read-only session, for an extension that needs an independent reader. */
  readonly ask: AskReadOnly;
}

export interface TicketContribution {
  readonly prompt?: Readonly<Record<string, unknown>>;
  readonly state?: ExtensionState;
}
