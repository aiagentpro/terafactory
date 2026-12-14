// The one HarnessClient interface both protocol implementations satisfy
// (CONTRACT.md, ADR-054). Extracted so orchestration code (W3-RUNNER-007
// run-until-merged) can depend on the interface, never a concrete
// protocol client — the whole point of "one client per protocol, same
// shape" is that the loop never branches on which one it's holding.

import type { HarnessClientResult } from "../types/generated/harness-result.ts";

export interface HarnessClient {
  /** `signal` stops the attempt: the client ends the agent's process group and the call rejects with AttemptStoppedError. */
  run(unitId: string, worktree: string, promptPath: string, policyDigest: string, signal?: AbortSignal): Promise<HarnessClientResult>;
  resume(sessionId: string, promptPath: string, signal?: AbortSignal): Promise<HarnessClientResult>;
  stop(sessionId: string): Promise<void>;
  events(sessionId: string): AsyncIterable<unknown>;
  /** True only for a client that never edits the worktree (the `none` client); its units are exempt from the no-change check. */
  readonly doesNoWork?: boolean;
  /** The models and reasoning efforts the agent offers, read from the agent itself with no prompt sent. */
  listModels?(cwd: string): Promise<ModelCatalog>;
}

/** One choice an agent offers: its value as policy writes it, and the agent's own words for it. */
export interface CatalogChoice {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
}

/**
 * What an agent offers to run on, as the installed agent lists it,
 * so the choices follow the agent as it updates. `default_*` is what it runs
 * on when policy names none; a model's own `efforts` narrow `efforts`.
 */
export interface ModelCatalog {
  readonly models: readonly (CatalogChoice & { readonly efforts?: readonly string[]; readonly default_effort?: string })[];
  readonly default_model?: CatalogChoice;
  readonly efforts: readonly CatalogChoice[];
  readonly default_effort?: string;
}

/** `resume`/`stop` for a session this client did not start: its worktree is unknown, so it is never guessed. */
export class UnknownSessionError extends Error {
  readonly failureMode = "harness_unavailable";
  constructor(readonly sessionId: string) {
    super(`session ${sessionId} was not started by this client; its worktree is unknown`);
    this.name = "UnknownSessionError";
  }
}

/** A run or resume ended because its AbortSignal fired (a person stopped the unit, FR-RUN-02). */
export class AttemptStoppedError extends Error {
  readonly failureMode = "operator_stop";
  constructor() {
    super("the attempt was stopped");
    this.name = "AttemptStoppedError";
  }
}

/**
 * Ends `session` when `signal` fires and reports a stop instead of the
 * transport error the closed session raises. Wraps one run or resume.
 */
export async function stoppable<T>(session: { close(): void }, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  if (signal?.aborted) {
    session.close();
    throw new AttemptStoppedError();
  }
  const onAbort = (): void => session.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await work();
  } catch (e) {
    if (signal?.aborted) throw new AttemptStoppedError();
    throw e;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
