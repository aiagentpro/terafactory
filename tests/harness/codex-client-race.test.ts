// Regression for the turn-completion race in CodexAppServerClient: a
// turn/completed that arrives in the same stdout chunk as the turn/start
// response must not be lost, and a subprocess exiting mid-turn must settle
// the turn as failed — both instead of waiting out the turn timeout.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";

const FIXTURE = resolve(import.meta.dirname, "fake-codex-coalesced.mjs");
// Far above the fixture's round trip, far below the 1h default a lost notification used to wait out.
const TURN_TIMEOUT_MS = 20_000;

async function runWith(mode: string | undefined) {
  const cwd = mkdtempSync(join(tmpdir(), "tera-codex-race-"));
  try {
    writeFileSync(join(cwd, "prompt.md"), "go");
    const client = new CodexAppServerClient({
      command: `${process.execPath} ${FIXTURE}${mode ? ` ${mode}` : ""}`,
      policy: { autonomy: "high", allowedCommands: [] },
      consumerRoot: cwd,
      turnTimeoutMs: TURN_TIMEOUT_MS,
    });
    const started = Date.now();
    const result = await client.run("RACE-1", cwd, join(cwd, "prompt.md"), "sha256:deadbeef");
    return { result, elapsed: Date.now() - started };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("CodexAppServerClient turn completion", () => {
  it("sees turn/completed delivered in the same chunk as the turn/start response", async () => {
    for (let i = 0; i < 10; i += 1) {
      const { result, elapsed } = await runWith(undefined);
      assert.equal(result.terminal_state, "completed");
      assert.equal(result.final_message, "same chunk");
      assert.ok(elapsed < TURN_TIMEOUT_MS / 2, `took ${elapsed}ms — the notification was lost and the turn timed out`);
    }
  });

  it("settles the turn as failed when the subprocess exits mid-turn", async () => {
    const { result, elapsed } = await runWith("exit");
    assert.equal(result.terminal_state, "failed");
    assert.ok(elapsed < TURN_TIMEOUT_MS / 2, `took ${elapsed}ms — waited for the turn timeout instead of the exit`);
  });
});
