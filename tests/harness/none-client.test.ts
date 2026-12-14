// W3-RUNNER-010. The account-free `none` agent client returns a
// schema-valid, deterministic result and performs no work.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

describe("NoneHarnessClient (W3-RUNNER-010)", () => {
  const validate = compileContract(buildAjv(), "harness-result.schema.yaml");

  it("run() returns a schema-valid completed result with zero defaults", async () => {
    const result = await new NoneHarnessClient().run("KT-1", "/nonexistent", "/nonexistent/prompt.md", "digest");
    assert.equal(validate(result), true, JSON.stringify(validate.errors));
    assert.deepEqual(result, {
      exit_code: 0,
      terminal_state: "completed",
      session_id: "none-KT-1",
      cost: { tokens_in: 0, tokens_out: 0, usd: 0 },
      duration_ms: 0,
      files_written: [],
    });
  });

  it("returns the configured cost, duration and files; session id is stable per unit", async () => {
    const client = new NoneHarnessClient({ cost: { tokens_in: 60, tokens_out: 40, usd: 0.01 }, durationMs: 1500, filesWritten: ["src/a.ts"] });
    const first = await client.run("KT-2", "/w", "/p", "d");
    const again = await client.run("KT-2", "/w", "/p", "d");
    assert.equal(validate(first), true, JSON.stringify(validate.errors));
    assert.deepEqual(first, again);
    assert.deepEqual(first.cost, { tokens_in: 60, tokens_out: 40, usd: 0.01 });
    assert.equal(first.duration_ms, 1500);
    assert.deepEqual(first.files_written, ["src/a.ts"]);
    const resumed = await client.resume(first.session_id, "/p");
    assert.equal(resumed.session_id, "none-KT-2");
  });

  it("writes no files, stop() resolves and events() yields nothing", async () => {
    const worktree = mkdtempSync(join(tmpdir(), "tera-none-client-"));
    try {
      const client = new NoneHarnessClient({ filesWritten: ["src/claimed.ts"] });
      const result = await client.run("KT-3", worktree, join(worktree, "prompt.md"), "d");
      assert.deepEqual(readdirSync(worktree), []);
      await client.stop(result.session_id);
      const seen: unknown[] = [];
      for await (const ev of client.events(result.session_id)) seen.push(ev);
      assert.deepEqual(seen, []);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });
});
