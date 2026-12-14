// The extensions a process runs with. The open edition registers none; Enterprise registers its own at start-up.

import type { TrustedPolicy } from "../certify/policy-ref.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { CommandGateOptions } from "../evidence/command-gate.ts";
import type { ContextProvider, UnavailableProvider } from "../harness/context-providers.ts";
import type { UnitReport } from "../certify/report.ts";
import type { LoadedConfig } from "../config/config-loader.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import type { SetupExtension } from "./setup.ts";
import type { CertificateSectionName, Extension, ExtensionCommand, ExtensionState, FloorRouteContext, ForwardedTake, GateScope, ReportSection, TicketInput, UnitContribution, UnitInput } from "./extension.ts";

export class ExtensionError extends Error {
  readonly failureMode = "extension_conflict";
}

/** Prompt fields merge, later extensions winning, except the sections each adds, which all stay. */
function mergePrompt(into: Record<string, unknown>, add: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  if (!add) return into;
  const sections = [...((into["extensionSections"] as readonly string[] | undefined) ?? []), ...((add["extensionSections"] as readonly string[] | undefined) ?? [])];
  return { ...into, ...add, ...(sections.length > 0 ? { extensionSections: sections } : {}) };
}

export class ExtensionRegistry {
  private readonly installed: Extension[] = [];

  /** Adds an extension; a second one with the same id is refused, since two would answer for the same gates. */
  register(extension: Extension): void {
    if (this.installed.some((e) => e.id === extension.id)) throw new ExtensionError(`extension ${extension.id} is already registered`);
    this.installed.push(extension);
  }

  get ids(): readonly string[] {
    return this.installed.map((e) => e.id);
  }

  /** What every extension adds to a unit's session, kept per extension id for its later hooks. */
  async unit(input: UnitInput): Promise<{ readonly contextProviders: readonly ContextProvider[]; readonly prompt: Readonly<Record<string, unknown>>; readonly state: Readonly<Record<string, ExtensionState>>; readonly unavailable?: readonly UnavailableProvider[] }> {
    const contextProviders: ContextProvider[] = [];
    let prompt: Record<string, unknown> = {};
    const state: Record<string, ExtensionState> = {};
    const unavailable: UnavailableProvider[] = [];
    for (const e of this.installed) {
      const got: UnitContribution | undefined = await e.unit?.(input);
      if (!got) continue;
      unavailable.push(...(got.unavailable ?? []));
      contextProviders.push(...(got.contextProviders ?? []));
      prompt = mergePrompt(prompt, got.prompt);
      if (got.state) state[e.id] = got.state;
    }
    return { contextProviders, prompt, state, ...(unavailable.length > 0 ? { unavailable } : {}) };
  }

  /** The extension that runs `gateId` under `policy`, if any. */
  gateOwner(policy: TrustedPolicy, gateId: string): Extension | undefined {
    return this.installed.find((e) => e.gates?.owns(policy, gateId));
  }

  gateIds(policy: TrustedPolicy): readonly string[] {
    return this.installed.flatMap((e) => e.gates?.ids(policy) ?? []);
  }

  async runGates(common: CommandGateOptions, state: Readonly<Record<string, ExtensionState>>, scope?: GateScope): Promise<readonly EvidenceRecord[]> {
    const out: EvidenceRecord[] = [];
    for (const e of this.installed) if (e.gates) out.push(...(await e.gates.run(common, state[e.id] ?? {}, scope)));
    return out;
  }

  /** Re-runs `gateId`'s stale record through the extension that owns it; nothing when none does. */
  async rerunGate(policy: TrustedPolicy, gateId: string, common: CommandGateOptions, state: Readonly<Record<string, ExtensionState>>, scope?: GateScope): Promise<readonly EvidenceRecord[]> {
    const owner = this.gateOwner(policy, gateId);
    if (!owner?.gates) return [];
    return (owner.gates.rerun ?? owner.gates.run).call(owner.gates, common, state[owner.id] ?? {}, scope);
  }

  report(runDir: string, unitId: string, state: Readonly<Record<string, ExtensionState>>): readonly ReportSection[] {
    return this.installed.flatMap((e) => e.report?.({ runDir, unitId, state: state[e.id] ?? {} }) ?? []);
  }

  /** True once an extension has answered the request. */
  async route(ctx: FloorRouteContext): Promise<boolean> {
    for (const e of this.installed) if (await e.route?.(ctx)) return true;
    return false;
  }

  appRoutes(): readonly RegExp[] {
    return this.installed.flatMap((e) => e.appRoutes ?? []);
  }

  backlogUntouched(): ReadonlySet<string> {
    return new Set(this.installed.flatMap((e) => e.backlogUntouched ?? []));
  }

  /** The gates the extensions name as measurements. */
  measuredGates(): ReadonlySet<string> {
    return new Set(this.installed.flatMap((e) => [...(e.measuredGates ?? [])]));
  }

  /** The extra floor views each extension offers a person with these roles. */
  async views(input: Parameters<NonNullable<Extension["views"]>>[0]): Promise<Readonly<Record<string, boolean>>> {
    const out: Record<string, boolean> = {};
    for (const e of this.installed) Object.assign(out, await e.views?.(input));
    return out;
  }

  holds(issue: { readonly identifier: string; readonly description: string }, config?: LoadedConfig): boolean {
    return this.installed.some((e) => e.holds?.(issue, config));
  }

  /** What the ticket gives the unit before it is built, kept per extension id for its later hooks. */
  ticket(input: TicketInput): { readonly prompt: Readonly<Record<string, unknown>>; readonly state: Readonly<Record<string, ExtensionState>> } {
    let prompt: Record<string, unknown> = {};
    const state: Record<string, ExtensionState> = {};
    for (const e of this.installed) {
      const got = e.ticket?.(input);
      if (!got) continue;
      prompt = mergePrompt(prompt, got.prompt);
      if (got.state) state[e.id] = got.state;
    }
    return { prompt, state };
  }

  pairedRoots(repoRoot: string, config: LoadedConfig): readonly string[] {
    return this.installed.flatMap((e) => e.pairedRoots?.(repoRoot, config) ?? []);
  }

  derive(worktree: string, config: LoadedConfig): readonly string[] {
    return this.installed.flatMap((e) => e.derive?.(worktree, config) ?? []);
  }

  /** The criteria after each extension has marked what its project cannot assess. */
  criteria(config: LoadedConfig, criteria: readonly AcceptanceCriterion[] | null): AcceptanceCriterion[] | null {
    let out: AcceptanceCriterion[] | null = criteria === null ? null : [...criteria];
    for (const e of this.installed) if (e.criteria) out = e.criteria(config, out);
    return out;
  }

  /** The extensions' sections for the inspector's brief, joined; undefined when none has one. */
  scenarios(input: { readonly repoRoot: string; readonly config: LoadedConfig; readonly description: string; readonly env?: NodeJS.ProcessEnv }): string | undefined {
    const parts = this.installed.flatMap((e) => e.scenarios?.(input) ?? []);
    return parts.length > 0 ? parts.join("\n\n") : undefined;
  }

  reportMarkdown(report: UnitReport): readonly string[] {
    return this.installed.flatMap((e) => e.reportMarkdown?.(report) ?? []);
  }

  reportFields(records: readonly EvidenceRecord[]): Readonly<Record<string, unknown>> {
    return Object.assign({}, ...this.installed.map((e) => e.reportFields?.(records) ?? {}));
  }

  /** The first extension's answer to a taken ticket it forwards, or null when none does. */
  async forwardTake(input: Parameters<NonNullable<Extension["forwardTake"]>>[0]): Promise<ForwardedTake | null> {
    for (const e of this.installed) {
      const got = await e.forwardTake?.(input);
      if (got) return got;
    }
    return null;
  }

  /** Every command the extensions add; the first extension to name one keeps it. */
  commands(): ReadonlyMap<string, ExtensionCommand> {
    const out = new Map<string, ExtensionCommand>();
    for (const e of this.installed) for (const [name, command] of Object.entries(e.commands ?? {})) if (!out.has(name)) out.set(name, command);
    return out;
  }

  /** The certificate sections the evidence gives, from every extension that builds any. */
  certificateSections(records: readonly EvidenceRecord[]): Partial<Pick<Certificate, CertificateSectionName>> {
    return Object.assign({}, ...this.installed.map((e) => e.certificate?.build(records) ?? {}));
  }

  /** The first reason a certificate's sections do not follow from its evidence; null when none does. */
  recomputeCertificate(certificate: Pick<Certificate, "equivalence" | "measurements" | "checks">, records: ReadonlyMap<string, EvidenceRecord>): string | null {
    for (const e of this.installed) {
      const why = e.certificate?.recompute(certificate, records);
      if (why) return why;
    }
    return null;
  }

  /** The sections of `certificate` that no registered extension recomputes: all it carries, in the open edition. */
  unverifiedSections(certificate: Pick<Certificate, CertificateSectionName>): readonly CertificateSectionName[] {
    const handled = new Set(this.installed.flatMap((e) => e.certificate?.sections ?? []));
    return (["equivalence", "measurements"] as const).filter((name) => certificate[name] !== undefined && !handled.has(name));
  }

  /** The setup capabilities of the first extension that has any; undefined in the open edition. */
  setup(): SetupExtension | undefined {
    return this.installed.find((e) => e.setup)?.setup;
  }
}

/** The process's registry; the loop, the verifier and the report read it, and only start-up code writes it. */
export const extensions = new ExtensionRegistry();
