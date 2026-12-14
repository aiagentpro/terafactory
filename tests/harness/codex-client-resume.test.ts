// W3-RUNNER-001/005 + the resume-worktree fix found by the seeded
// attempts-exhausted fixture: a resumed session must run in the
// unit's worktree, never the caller's cwd. Its own file because this
// run-then-resume pair of real subprocesses is sensitive to sharing a
// node:test file with other subprocess-heavy tests (see the note in
// cli/src/harness/jsonrpc-stdio.ts); alone it is deterministic.

import { it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import type { FactoryExecPolicy } from "../../cli/src/harness/permission-tier.ts";

// Split so the CI secret-pattern grep never matches a fixture; this is AWS's documented example key.
const AWS_EXAMPLE_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

const FIXTURE = resolve(import.meta.dirname, "fake-codex-app-server.mjs");
const COMMAND = `${process.execPath} ${FIXTURE}`;
const POLICY_DIGEST = `sha256:${"0".repeat(64)}`;
const HIGH_TRUST_POLICY: FactoryExecPolicy = { autonomy: "high", allowedCommands: [] };

it("resume() continues the same thread in the unit's worktree — not the caller's cwd — and redacts a secret-shaped value before persistence (W3-RUNNER-005)", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tera-codex-")));
  const marker = join(cwd, "marker.log");
  const client = new CodexAppServerClient({ command: `${COMMAND} ${marker}`, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
  const firstPrompt = join(cwd, "p1.md");
  writeFileSync(firstPrompt, "start");
  const first = await client.run("U1", cwd, firstPrompt, POLICY_DIGEST);

  // The caller's process cwd is somewhere else entirely; the resumed agent must still start in the worktree.
  const promptPath = join(cwd, "prompt.md");
  // The fixture's final_message is `Done: ${promptText.slice(0, 20)}` —
  // an AWS-access-key-ID shape is exactly 20 chars, so the whole
  // matched secret survives that truncation into both final_message
  // and (via the transcript's [agent] line) the written transcript.
  writeFileSync(promptPath, `${AWS_EXAMPLE_KEY} continue please`);
  const result = await client.resume(first.session_id, promptPath);
  assert.equal(result.terminal_state, "completed");
  assert.equal(result.session_id, "thr_test1-turn_test1");
  assert.ok(readFileSync(marker, "utf8").includes(`resume-cwd=${cwd}\n`), "the resumed agent process started in the unit's worktree");

  assert.ok(result.transcript_path, "transcript_path must be set");
  assert.ok(existsSync(result.transcript_path!));
  const transcript = readFileSync(result.transcript_path!, "utf8");
  assert.ok(!transcript.includes(AWS_EXAMPLE_KEY), "the transcript must never contain the raw secret-shaped value");
  assert.match(transcript, /\[REDACTED\]/);
  assert.ok(!(result.final_message ?? "").includes(AWS_EXAMPLE_KEY), "final_message must never contain the raw secret-shaped value");
  rmSync(cwd, { recursive: true, force: true });
});
