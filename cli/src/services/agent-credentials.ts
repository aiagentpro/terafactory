// Agent credentials on the floor's Connections page: each agent's
// own model-provider credential, tested with the provider before it is
// saved, shown back only as its kind, the names it sets, its last test and
// this month's spend against its limit. A credential at its limit sets the
// agent aside until the month ends, and the line hands its tickets to the
// next ready agent.

import { AGENT_CREDENTIAL_KINDS, kindOf, testCredential, validateCredentialValues, type CredentialProbe, type Fetch } from "../harness/agent-credentials.ts";
import { forgetCredential, readCredentials, saveCredential, type CredentialTest } from "../secrets/credential-store.ts";
import { limitedAgents, markLimited } from "../routing/agent-limits.ts";
import { agentSpend } from "../routing/telemetry.ts";
import { registerSecretValues } from "../harness/redaction.ts";

export interface AgentCredentialView {
  readonly agent: string;
  readonly kinds: readonly { readonly id: string; readonly label: string; readonly help?: { readonly url: string; readonly note: string }; readonly fields: readonly { readonly name: string; readonly label: string; readonly secret: boolean; readonly optional: boolean }[] }[];
  /** The saved credential, by kind and variable names only; absent when none is saved. */
  readonly saved?: {
    readonly kind: string;
    readonly label: string;
    readonly set: readonly string[];
    /** Values that are not secret (a region, a project id, an endpoint). */
    readonly settings: Readonly<Record<string, string>>;
    readonly saved_at: string;
    readonly saved_by: string;
    readonly test?: CredentialTest;
    readonly monthly_limit_usd?: number;
  };
  /** What this agent's sessions cost this calendar month, from the attempts' provenance records. */
  readonly spent_this_month_usd: number;
  readonly at_limit: boolean;
}

export interface AgentCredentialInput {
  readonly agent: string;
  readonly kind: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly monthly_limit_usd?: unknown;
}

export class AgentCredentialError extends Error {
  constructor(readonly failure_mode: "credentials.invalid" | "credentials.refused", message: string) {
    super(message);
    this.name = "AgentCredentialError";
  }
}

/** The first moment of `now`'s calendar month and of the next one, UTC. */
export function monthOf(now: Date): { readonly since: Date; readonly next: Date } {
  return { since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), next: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
}

/** `spent`: this month's spend per agent where the caller keeps it (the platform's event chains); else the runs under `consumerRoot`. */
export function describeAgentCredentials(consumerRoot: string, now: Date, env: NodeJS.ProcessEnv = process.env, spent?: ReadonlyMap<string, number>): readonly AgentCredentialView[] {
  const stored = readCredentials(consumerRoot, env).credentials;
  const { since } = monthOf(now);
  const spend = spent ?? agentSpend(consumerRoot, { since: since.toISOString(), until: now.toISOString() });
  return Object.entries(AGENT_CREDENTIAL_KINDS).map(([agent, kinds]) => {
    const s = stored[agent];
    const spent = Math.round((spend.get(agent) ?? 0) * 100) / 100;
    const saved = s ? (() => {
      const kind = kindOf(agent, s.kind);
      const settings = Object.fromEntries(kind.fields.filter((f) => !f.secret && s.values[f.name] !== undefined).map((f) => [f.name, s.values[f.name]!]));
      return {
        kind: s.kind, label: kind.label, set: Object.keys(s.values).sort(), settings, saved_at: s.saved_at, saved_by: s.saved_by,
        ...(s.test ? { test: s.test } : {}), ...(s.monthly_limit_usd !== undefined ? { monthly_limit_usd: s.monthly_limit_usd } : {}),
      };
    })() : undefined;
    return {
      agent,
      kinds: kinds.map((k) => ({ id: k.id, label: k.label, ...(k.help ? { help: k.help } : {}), fields: k.fields.map((f) => ({ name: f.name, label: f.label, secret: f.secret, optional: f.optional === true })) })),
      ...(saved ? { saved } : {}),
      spent_this_month_usd: spent,
      at_limit: s?.monthly_limit_usd !== undefined && spent >= s.monthly_limit_usd,
    };
  });
}

function limitOf(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new AgentCredentialError("credentials.invalid", "the monthly limit is a positive number of US dollars, or empty for none");
  return n;
}

/**
 * Tests the credential with its provider and saves it only if the provider
 * accepts it. Returns the test; a refused credential is not saved and the
 * one saved before stays.
 */
export async function saveAgentCredential(consumerRoot: string, input: AgentCredentialInput, who: { readonly id: string }, opts: { readonly now?: Date; readonly fetch?: Fetch; readonly env?: NodeJS.ProcessEnv } = {}): Promise<CredentialProbe> {
  const now = opts.now ?? new Date();
  let values: Readonly<Record<string, string>>;
  try {
    values = validateCredentialValues(input.agent, input.kind, input.values);
  } catch (e) {
    throw new AgentCredentialError("credentials.invalid", (e as Error).message);
  }
  const monthly = limitOf(input.monthly_limit_usd);
  // Before the provider sees them: an error that echoes the key back is redacted like everything else.
  registerSecretValues(Object.values(values));
  const probe = await testCredential(input.kind, values, { now, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  if (!probe.ok) throw new AgentCredentialError("credentials.refused", probe.detail);
  saveCredential(consumerRoot, input.agent, {
    kind: input.kind, values, saved_at: now.toISOString(), saved_by: who.id,
    test: { ok: true, at: now.toISOString(), detail: probe.detail }, ...(monthly !== undefined ? { monthly_limit_usd: monthly } : {}),
  }, opts.env);
  return probe;
}

export function forgetAgentCredential(consumerRoot: string, agent: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return forgetCredential(consumerRoot, agent, env);
}

/**
 * Sets aside, until the month ends, every agent whose saved credential has
 * spent its monthly limit; the loop then hands its tickets to the next ready
 * agent policy names. Returns the agents set aside now.
 */
export function enforceCredentialLimits(consumerRoot: string, now: Date, spendOf: typeof agentSpend = agentSpend): readonly string[] {
  const stored = readCredentials(consumerRoot).credentials;
  const limited = [...Object.entries(stored)].filter(([, c]) => c.monthly_limit_usd !== undefined);
  if (limited.length === 0) return [];
  const { since, next } = monthOf(now);
  const spend = spendOf(consumerRoot, { since: since.toISOString(), until: now.toISOString() });
  const already = limitedAgents(consumerRoot, now);
  const set: string[] = [];
  for (const [agent, c] of limited) {
    const spent = spend.get(agent) ?? 0;
    if (spent < c.monthly_limit_usd! || already.get(agent)?.until === next.toISOString()) continue;
    markLimited(consumerRoot, { agent, until: next.toISOString(), station: "any", reason: `the saved credential has spent its monthly limit ($${spent.toFixed(2)} of $${c.monthly_limit_usd!.toFixed(2)})` }, now);
    set.push(agent);
  }
  return set;
}
