// W3-RUNNER-001. Real subprocess + real stdio JSON-RPC against
// a fixture speaking the actual Codex app-server wire shape (fetched
// from the live protocol docs for this story) — not a mock of the
// client under test.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import { UnknownSessionError } from "../../cli/src/harness/harness-client.ts";
import { HarnessPolicyUnsupportedError, translateForCodex, type FactoryExecPolicy } from "../../cli/src/harness/permission-tier.ts";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";

const MEDIUM_TRUST_POLICY: FactoryExecPolicy = { autonomy: "medium", allowedCommands: [] };

function readHaltLogEntries(consumerRoot: string): string[] {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => readFileSync(join(dir, f), "utf8"));
}

const FIXTURE = resolve(import.meta.dirname, "fake-codex-app-server.mjs");
const COMMAND = `${process.execPath} ${FIXTURE}`;
const HIGH_TRUST_POLICY: FactoryExecPolicy = { autonomy: "high", allowedCommands: [] };

describe("CodexAppServerClient — real stdio JSON-RPC, no interactive TUI (AC)", () => {
  it("runs a session end to end: initialize -> thread/start -> turn/start -> turn/completed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "Fix the bug in the login flow.");

    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-104", cwd, promptPath, "sha256:deadbeef");

    assert.equal(result.exit_code, 0);
    assert.equal(result.terminal_state, "completed");
    assert.equal(result.session_id, "thr_test1-turn_test1");
    assert.equal(result.agent, "codex");
    assert.equal(result.protocol, "codex-app-server");
    assert.match(result.final_message ?? "", /^Done: Fix the bug/);
    assert.deepEqual(result.files_written, ["src/index.ts", "tests/index.test.ts"]);
    assert.equal(result.cost.tokens_in, 120);
    assert.equal(result.cost.tokens_out, 34);
    assert.ok(result.duration_ms >= 0);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("surfaces a failed turn as terminal_state=failed, exit_code=1", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "FAIL_ME please");

    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-105", cwd, promptPath, "sha256:deadbeef");

    assert.equal(result.exit_code, 1);
    assert.equal(result.terminal_state, "failed");
    assert.equal(result.final_message, "seeded failure", "the turn's own error reason is surfaced");
    assert.match(readFileSync(result.transcript_path!, "utf8"), /\[turn\/error\] seeded failure/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("writes the transcript while the turn is still running, redacted line by line (KT-152)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "SLOW_TURN please");
    const transcriptPath = join(cwd, "transcript");
    const running = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("KT-107", cwd, promptPath, "sha256:deadbeef");
    let midTurn = "";
    for (let i = 0; i < 100 && !midTurn.includes("npm run typecheck"); i++) {
      await new Promise((r) => setTimeout(r, 20));
      midTurn = existsSync(transcriptPath) ? readFileSync(transcriptPath, "utf8") : "";
    }
    assert.match(midTurn, /npm run typecheck/, "the command is on disk before the turn ends");
    assert.doesNotMatch(midTurn, /turn\/completed/);
    const result = await running;
    assert.equal(result.transcript_path, transcriptPath);
    assert.match(readFileSync(transcriptPath, "utf8"), /\[turn\/completed\] status=completed/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("reports an account at its usage limit as failure_kind usage_limit (KT-153)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "USAGE_LIMIT please");
    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-105", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.exit_code, 1);
    assert.equal(result.failure_kind, "usage_limit");
    assert.match(result.final_message ?? "", /usage limit/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("names the usage limit, not the agent's last words, when the limit ends a turn mid-way", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "USAGE_LIMIT AFTER_MESSAGE please");
    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-105", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.failure_kind, "usage_limit");
    assert.equal(result.final_message, "You've hit your usage limit. Try again at 1:44 PM.");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("does not call an ordinary failed turn an account failure", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "FAIL_ME please");
    const result = await new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("KT-105", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.failure_kind, undefined);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("auto-accepts an in-worktree command and file-change approval request (documented high-trust behavior)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REQUEST_APPROVAL then finish");
    const markerFile = join(cwd, "approval-replies.log");

    const client = new CodexAppServerClient({ command: `${COMMAND} ${markerFile}`, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-106", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.terminal_state, "completed");

    assert.ok(existsSync(markerFile), "the fixture must have received a reply to its approval request");
    const replies = readFileSync(markerFile, "utf8");
    assert.equal((replies.match(/result=\{"decision":"accept"\}/g) ?? []).length, 2, "the client must auto-accept both approval requests");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("never spawns an interactive TUI — stdio is always three plain pipes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "hello");
    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-107", cwd, promptPath, "sha256:deadbeef");
    // If a PTY had been allocated, the JSON-RPC framing would break
    // (PTYs interleave/echo); a clean parse to a completed result is
    // itself evidence stdio stayed plain pipes end to end.
    assert.equal(result.terminal_state, "completed");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses to resume a session it did not start instead of guessing a working directory", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    writeFileSync(join(cwd, "prompt.md"), "x");
    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    await assert.rejects(client.resume("thr_other-turn_1", join(cwd, "prompt.md")), (err: unknown) => err instanceof UnknownSessionError && err.failureMode === "harness_unavailable");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("HALTs with harness_policy_unsupported before spawning when factory.allowed_commands is set (W3-RUNNER-003)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "hello");
    const client = new CodexAppServerClient({ command: COMMAND, policy: { autonomy: "high", allowedCommands: ["npm"] }, consumerRoot: cwd });
    await assert.rejects(() => client.run("KT-108", cwd, promptPath, "sha256:deadbeef"), HarnessPolicyUnsupportedError);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("declines both a network-touching command and an outside-worktree file change, auditing each as forbidden_command (W3-RUNNER-004)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REQUEST_APPROVAL_BOTH_VIOLATIONS then finish");
    const markerFile = join(cwd, "approval-replies.log");

    // medium autonomy (networkAccess disabled) so the network violation
    // fires; the outside-worktree check applies at every tier.
    const client = new CodexAppServerClient({ command: `${COMMAND} ${markerFile}`, policy: MEDIUM_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-115", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.terminal_state, "completed");

    const replies = readFileSync(markerFile, "utf8");
    const declineCount = (replies.match(/result=\{"decision":"decline"\}/g) ?? []).length;
    assert.equal(declineCount, 2, "both violating requests must be declined");

    const entries = readHaltLogEntries(cwd);
    assert.equal(entries.length, 2);
    const kinds = entries.map((e) => /kind:\s*"([^"]+)"/.exec(e)?.[1]).sort();
    assert.deepEqual(kinds, ["network_command_while_disabled", "path_outside_worktree"]);
    for (const entry of entries) assert.match(entry, /failure_mode:\s*"forbidden_command"/);
    rmSync(cwd, { recursive: true, force: true });
  });
  it("declines a file change whose paths were never announced — nothing could be checked (fail closed)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REQUEST_UNANNOUNCED_FILE_CHANGE then finish");
    const markerFile = join(cwd, "approval-replies.log");
    const client = new CodexAppServerClient({ command: `${COMMAND} ${markerFile}`, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-115", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.terminal_state, "completed");
    assert.match(readFileSync(markerFile, "utf8"), /result=\{"decision":"decline"\}/);
    const entries = readHaltLogEntries(cwd);
    assert.equal(entries.length, 1);
    assert.match(entries[0]!, /kind:\s*"unannounced_file_change"/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("answers a server request it does not handle with method-not-found instead of leaving the agent waiting", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REQUEST_USER_INPUT then finish");
    const markerFile = join(cwd, "approval-replies.log");
    const client = new CodexAppServerClient({ command: `${COMMAND} ${markerFile}`, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-106", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.terminal_state, "completed");
    assert.match(readFileSync(markerFile, "utf8"), /error=-32601/);
    assert.match(readFileSync(result.transcript_path!, "utf8"), /\[request:unhandled\] item\/tool\/requestUserInput -> method not found/);
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("CodexAppServerClient sets the model and reasoning effort policy asks for (KT-229)", () => {
  it("lists Codex's own models, every page, with each model's efforts and the default, starting no thread", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-list-"));
    try {
      const catalog = await new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).listModels(cwd);
      assert.deepEqual(catalog.models.map((m) => [m.id, m.label, m.default_effort, m.efforts?.length]), [["gpt-6-astra", "GPT-6-Astra", "low", 6], ["gpt-5.5", "GPT-5.5", "medium", 4]]);
      assert.deepEqual([catalog.default_model, catalog.default_effort], [{ id: "gpt-6-astra", label: "GPT-6-Astra" }, "low"]);
      assert.deepEqual(catalog.efforts.map((e) => e.id), ["low", "medium", "high", "xhigh", "max", "ultra"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  const withEnv = async <T,>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  const requests = (log: string) => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown>; tmpdir?: string });
  const inDir = async (fn: (cwd: string, log: string) => Promise<void>): Promise<void> => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-codex-model-"));
    try {
      writeFileSync(join(cwd, "prompt.md"), "Fix it.");
      await fn(cwd, join(cwd, "requests.log"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  it("asks for the model on the thread and the model and effort on every turn, over the personal config's ultra", () => inDir(async (cwd, log) => {
    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd, model: { model: "gpt-6-astra", reasoning_effort: "medium" } });
    const result = await withEnv({ FAKE_CODEX_MODELS: "1", FAKE_CODEX_REQUEST_LOG: log }, () => client.run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    assert.equal(result.exit_code, 0);
    const sent = requests(log);
    assert.equal(sent.find((r) => r.method === "thread/start")?.params["model"], "gpt-6-astra");
    const turn = sent.find((r) => r.method === "turn/start")!.params;
    assert.deepEqual([turn["model"], turn["effort"]], ["gpt-6-astra", "medium"]);
    assert.deepEqual(result.model, { provider: "openai", name: "gpt-6-astra", reasoning_effort: "medium" }, "the thread started at ultra; every turn runs at the effort set on it");
    assert.deepEqual(result.model_asked, { name: "gpt-6-astra", reasoning_effort: "medium" });
  }));

  it("lets the session write only its worktree and its own TMPDIR, never the rest of $TMPDIR or /tmp, and removes that TMPDIR after (KT-272)", () => inDir(async (cwd, log) => {
    const client = new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    assert.equal((await withEnv({ FAKE_CODEX_REQUEST_LOG: log }, () => client.run("KT-272", cwd, join(cwd, "prompt.md"), "sha256:x"))).exit_code, 0);
    const turn = requests(log).find((r) => r.method === "turn/start")!;
    const sandbox = turn.params["sandboxPolicy"] as { writableRoots: string[]; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };
    assert.deepEqual([sandbox.writableRoots, sandbox.excludeTmpdirEnvVar, sandbox.excludeSlashTmp], [[cwd, turn.tmpdir], true, true]);
    assert.match(turn.tmpdir ?? "", /tera-agent-tmp-/, "the agent's TMPDIR is the session's own");
    assert.equal(existsSync(turn.tmpdir!), false, "and goes with the session");
  }));

  it("keeps Codex's own temporary-directory defaults in a container, which is the session's boundary (KT-272)", () => {
    const { sandboxPolicy } = translateForCodex(HIGH_TRUST_POLICY, "/work/u1");
    assert.deepEqual(sandboxPolicy, { type: "workspaceWrite", writableRoots: ["/work/u1"], networkAccess: true });
  });

  it("sends nothing about the model when policy asks for nothing", () => inDir(async (cwd, log) => {
    const result = await withEnv({ FAKE_CODEX_MODELS: "1", FAKE_CODEX_REQUEST_LOG: log }, () => new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    const turn = requests(log).find((r) => r.method === "turn/start")!.params;
    assert.deepEqual([turn["model"], turn["effort"], result.model_asked], [undefined, undefined, undefined]);
    assert.equal(result.model?.reasoning_effort, "ultra", "Codex's own default");
  }));

  it("refuses, typed, a model or effort Codex will not start with", () => inDir(async (cwd) => {
    for (const model of [{ model: "gpt-unknown" }, { reasoning_effort: "ludicrous" }]) {
      await assert.rejects(
        withEnv({ FAKE_CODEX_MODELS: "1" }, () => new CodexAppServerClient({ command: COMMAND, policy: HIGH_TRUST_POLICY, consumerRoot: cwd, model }).run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x")),
        (err: unknown) => err instanceof HarnessPolicyUnsupportedError && err.failure_mode === "harness_policy_unsupported" && /^Codex refused (model "gpt-unknown"|reasoning effort "ludicrous")/.test(err.message),
      );
    }
  }));
});
