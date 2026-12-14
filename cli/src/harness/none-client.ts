// The `none` agent client (W3-RUNNER-010, design.md §11.3, §5 row 1):
// an account-free, zero-work HarnessClient for fixtures and scale tests.
// Not a third protocol — it speaks nothing, spawns nothing and writes
// nothing; it returns a configured, deterministic result.

import { AttemptStoppedError, type HarnessClient } from "./harness-client.ts";
import type { HarnessClientResult } from "../types/generated/harness-result.ts";

export interface NoneHarnessClientOptions {
  readonly cost?: HarnessClientResult["cost"];
  readonly durationMs?: number;
  /** Reported only — the client never writes these files. */
  readonly filesWritten?: readonly string[];
}

const SESSION_PREFIX = "none-";

export class NoneHarnessClient implements HarnessClient {
  readonly doesNoWork = true;

  constructor(private readonly options: NoneHarnessClientOptions = {}) {}

  async run(unitId: string, _worktree: string, _promptPath: string, _policyDigest: string, signal?: AbortSignal): Promise<HarnessClientResult> {
    if (signal?.aborted) throw new AttemptStoppedError();
    return this.result(`${SESSION_PREFIX}${unitId}`);
  }

  async resume(sessionId: string, _promptPath: string, signal?: AbortSignal): Promise<HarnessClientResult> {
    if (signal?.aborted) throw new AttemptStoppedError();
    return this.result(sessionId);
  }

  async stop(_sessionId: string): Promise<void> {}

  async *events(_sessionId: string): AsyncIterable<never> {}

  private result(sessionId: string): HarnessClientResult {
    return {
      exit_code: 0,
      terminal_state: "completed",
      session_id: sessionId,
      cost: { ...(this.options.cost ?? { tokens_in: 0, tokens_out: 0, usd: 0 }) },
      duration_ms: this.options.durationMs ?? 0,
      files_written: [...(this.options.filesWritten ?? [])],
    };
  }
}
