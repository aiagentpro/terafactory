// W3-RUNNER-002. Real subprocess + real stdio JSON-RPC against
// a fixture speaking the actual ACP wire shape (verification spike:
// docs/symphony-conformance.md §2a) — not a mock of the client.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { acpCatalog, AcpClient, AcpPermissionModeError, ASK_FIRST_MODE, permissionModeAction } from "../../cli/src/harness/acp-client.ts";
import { UnknownSessionError } from "../../cli/src/harness/harness-client.ts";
import { HarnessPolicyUnsupportedError, type FactoryExecPolicy } from "../../cli/src/harness/permission-tier.ts";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";

// Split so the CI secret-pattern grep never matches a fixture; this is AWS's documented example key.
const AWS_EXAMPLE_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

function readHaltLogEntries(consumerRoot: string): string[] {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => readFileSync(join(dir, f), "utf8"));
}

const FIXTURE = resolve(import.meta.dirname, "fake-acp-agent.mjs");
const COMMAND = `${process.execPath} ${FIXTURE}`;
const HIGH_TRUST_POLICY: FactoryExecPolicy = { autonomy: "high", allowedCommands: [] };

describe("AcpClient — one client for every ACP-speaking agent (ADR-054)", () => {
  it("runs a session end to end: initialize -> session/new -> session/prompt -> end_turn, redacting a secret-shaped value before persistence (W3-RUNNER-005)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    // The fixture's final_message is `Working... Done: ${text.slice(0,
    // 20)}` — an AWS-access-key-ID shape is exactly 20 chars, so the
    // whole matched secret survives that truncation into both
    // final_message and (via the transcript's [agent] line) the written
    // transcript.
    writeFileSync(promptPath, `${AWS_EXAMPLE_KEY} Fix the login bug please.`);

    const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-104", cwd, promptPath, "sha256:deadbeef");

    assert.equal(result.exit_code, 0);
    assert.equal(result.terminal_state, "end_turn");
    assert.match(result.session_id, /^sess_test\d+$/);
    assert.equal(result.agent, "claude-code");
    assert.equal(result.protocol, "acp");
    assert.match(result.final_message ?? "", /Working\.\.\. Done: \[REDACTED\]/);
    assert.ok(!(result.final_message ?? "").includes(AWS_EXAMPLE_KEY), "final_message must never contain the raw secret-shaped value");
    assert.ok(result.duration_ms >= 0);

    assert.ok(result.transcript_path, "transcript_path must be set");
    assert.ok(existsSync(result.transcript_path!));
    const transcript = readFileSync(result.transcript_path!, "utf8");
    assert.ok(!transcript.includes(AWS_EXAMPLE_KEY), "the transcript must never contain the raw secret-shaped value");
    assert.match(transcript, /\[REDACTED\]/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("records the tokens and dollars the agent reports, and marks a cost it never reported as not reported (docs/improvements-plan.md D6)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    writeFileSync(join(cwd, "reports.md"), "REPORT_USAGE fix it");
    const reported = await client.run("KT-105", cwd, join(cwd, "reports.md"), "sha256:deadbeef");
    assert.deepEqual(reported.cost, { tokens_in: 1200, tokens_out: 300, usd: 0.25, usd_reported: true });
    writeFileSync(join(cwd, "silent.md"), "fix it");
    const silent = await client.run("KT-106", cwd, join(cwd, "silent.md"), "sha256:deadbeef");
    assert.deepEqual(silent.cost, { tokens_in: 0, tokens_out: 0, usd: 0, usd_reported: false });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("keeps the agent's separate messages as separate paragraphs in its final message", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    writeFileSync(join(cwd, "p.md"), "TWO_MESSAGES fix it");
    const result = await new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("U1", cwd, join(cwd, "p.md"), "sha256:x");
    assert.match(result.final_message ?? "", /^Installing first\.\n\nWorking\.\.\. Done/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("the same client works unmodified for a different ACP agent (agent is just a label)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "hello");
    const client = new AcpClient({ command: COMMAND, agent: "cline", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-108", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.agent, "cline");
    assert.equal(result.protocol, "acp");
    assert.equal(result.terminal_state, "end_turn");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("surfaces a refusal stopReason as a non-zero exit", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REFUSE_ME please");
    const client = new AcpClient({ command: COMMAND, agent: "opencode", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-109", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.exit_code, 1);
    assert.equal(result.terminal_state, "refusal");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("auto-accepts a permission request with the first allow_once option", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REQUEST_PERMISSION then finish");
    const client = new AcpClient({ command: COMMAND, agent: "kimi-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-110", cwd, promptPath, "sha256:deadbeef");
    // The fixture doesn't gate turn completion on the reply (unlike the
    // Codex approval fixture) since ACP's session/request_permission
    // reply shape differs and this story's scope is proving the client
    // sends *a* well-formed reply, not full approval-blocking semantics
    // (that's W3-RUNNER-003/004) — reaching end_turn at all proves the
    // client didn't stall or throw handling the unexpected request.
    assert.equal(result.terminal_state, "end_turn");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("collects the files an edit tool call names in its locations, never a tool title such as Terminal", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "edit a file");
    const client = new AcpClient({ command: COMMAND, agent: "cline", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-111", cwd, promptPath, "sha256:deadbeef");
    assert.deepEqual(result.files_written, ["src/index.ts"]);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("low autonomy replies cancelled to a permission request rather than approving it (W3-RUNNER-003)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REQUEST_PERMISSION then finish");
    const lowTrust: FactoryExecPolicy = { autonomy: "low", allowedCommands: [] };
    const client = new AcpClient({ command: COMMAND, agent: "kimi-code", policy: lowTrust, consumerRoot: cwd });
    // The fixture doesn't gate completion on the reply, so this proves
    // the client answered without throwing/hanging; the reply content
    // itself (cancelled, never selected) is asserted directly against
    // translateForAcp in permission-tier.test.ts.
    const result = await client.run("KT-113", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.terminal_state, "end_turn");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("HALTs with harness_policy_unsupported before spawning when factory.allowed_commands is set", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "hello");
    const client = new AcpClient({ command: COMMAND, agent: "cline", policy: { autonomy: "high", allowedCommands: ["npm"] }, consumerRoot: cwd });
    await assert.rejects(() => client.run("KT-114", cwd, promptPath, "sha256:deadbeef"), HarnessPolicyUnsupportedError);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("declines a permission request whose correlated tool-call title is outside the worktree, and audits it as forbidden_command (W3-RUNNER-004)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "REQUEST_PERMISSION_OUTSIDE_WORKTREE then finish");
    const client = new AcpClient({ command: COMMAND, agent: "kimi-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-117", cwd, promptPath, "sha256:deadbeef");
    // The fixture doesn't gate completion on the reply; the halt-log
    // entry is the proof the request was declined+audited before the
    // tier-based auto-approve logic ever got a say.
    assert.equal(result.terminal_state, "end_turn");

    const entries = readHaltLogEntries(cwd);
    assert.equal(entries.length, 1);
    assert.match(entries[0]!, /failure_mode:\s*"forbidden_command"/);
    assert.match(entries[0]!, /kind:\s*"path_outside_worktree"/);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("declines an edit outside the worktree that only the request's locations and raw input name, as Claude Code asks it (KT-272)", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-acp-root-"));
    const cwd = join(root, ".terafactory", "runtime", "worktrees", "KT-272");
    mkdirSync(cwd, { recursive: true });
    const ask = async (target: string) => {
      const promptPath = join(cwd, "prompt.md");
      writeFileSync(promptPath, `PROSE_EDIT ${target} then finish`);
      const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
      assert.equal((await client.run("KT-272", cwd, promptPath, "sha256:deadbeef")).terminal_state, "end_turn");
      return readHaltLogEntries(cwd);
    };
    try {
      assert.deepEqual(await ask("src/index.js"), [], "an edit in the worktree is the agent's to make");
      const entries = await ask(join(root, "src", "index.js"));
      assert.equal(entries.length, 1, "the project's own checkout, reached by an absolute path, is refused");
      assert.match(entries[0]!, /kind:\s*"path_outside_worktree"/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never spawns an interactive TUI — stdio is always three plain pipes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, "hello");
    const client = new AcpClient({ command: COMMAND, agent: "dsh", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    const result = await client.run("KT-112", cwd, promptPath, "sha256:deadbeef");
    assert.equal(result.terminal_state, "end_turn");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses to resume a session it did not start instead of guessing a working directory", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    writeFileSync(join(cwd, "prompt.md"), "x");
    const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd });
    await assert.rejects(client.resume("sess-unknown", join(cwd, "prompt.md")), (err: unknown) => err instanceof UnknownSessionError && err.failureMode === "harness_unavailable");
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("AcpClient — an agent account that refuses work (KT-153)", () => {
  const turn = async (text: string) => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const promptPath = join(cwd, "prompt.md");
    writeFileSync(promptPath, text);
    try {
      return await new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("KT-1", cwd, promptPath, "sha256:deadbeef");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  it("ends the turn typed usage_limit, with the agent's own words", async () => {
    const r = await turn("ACP_USAGE_LIMIT");
    assert.deepEqual([r.exit_code, r.terminal_state, r.failure_kind], [1, "refused", "usage_limit"]);
    assert.match(r.final_message ?? "", /usage limit reached/);
  });

  it("ends the turn typed unauthorized on ACP auth_required", async () => {
    assert.equal((await turn("ACP_NOT_SIGNED_IN")).failure_kind, "unauthorized");
  });

  it("still throws any other agent error", async () => {
    await assert.rejects(turn("ACP_OTHER_ERROR"), /Internal error/);
  });
});

// Bounded wait for the fake agent to log the cancel it was sent; the poll is short so a passing run loses nothing.
const CANCEL_LOG_WAIT_MS = 3_000;
const CANCEL_LOG_POLL_MS = 25;

describe("AcpClient asks terafactory before every tool call (KT-173, FR-EXEC-02)", () => {
  const withEnv = async <T,>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };

  it("decides from the modes the agent reports: switch to ask-first, keep, or refuse", () => {
    const all = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].map((id) => ({ id, _meta: { kind: id === "auto" ? "auto_review" : id === "bypassPermissions" ? "full_access" : "standard" } }));
    assert.deepEqual(permissionModeAction({ currentModeId: "auto", availableModes: all }), { kind: "switch", modeId: "default" });
    assert.deepEqual(permissionModeAction({ currentModeId: "bypassPermissions", availableModes: all }), { kind: "switch", modeId: "default" });
    assert.deepEqual(permissionModeAction({ currentModeId: "default", availableModes: all }), { kind: "keep" });
    assert.deepEqual(permissionModeAction(undefined), { kind: "keep" }, "an agent with no modes asks per call");
    assert.equal(permissionModeAction({ currentModeId: "auto", availableModes: all.filter((m) => m.id !== "default") }).kind, "refuse");
  });

  it("ends a turn that outran its time as timed_out, cancelling it, instead of throwing (ADR-095)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-"));
    const log = join(cwd, "acp.log");
    writeFileSync(join(cwd, "stuck.md"), "NEVER_ANSWER fix it");
    const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd, turnTimeoutMs: 300 });
    const result = await withEnv({ FAKE_ACP_LOG: log }, () => client.run("KT-107", cwd, join(cwd, "stuck.md"), "sha256:deadbeef"));
    assert.equal(result.terminal_state, "timed_out");
    assert.equal(result.exit_code, 1);
    // The agent writes its log as it receives the cancel, which can be just after the client returns.
    for (let waited = 0; !existsSync(log) && waited < CANCEL_LOG_WAIT_MS; waited += CANCEL_LOG_POLL_MS) await new Promise((r) => setTimeout(r, CANCEL_LOG_POLL_MS));
    assert.match(readFileSync(log, "utf8"), /^cancel sess_test\d+$/m, "the agent is told to stop the turn");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("lets a low-autonomy session call a context provider's read-only tools, once, and nothing else (ADR-106)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-mcp-"));
    try {
      const low: FactoryExecPolicy = { autonomy: "low", allowedCommands: [] };
      const graph = { id: "graphsrv", command: "graphsrv", args: ["mcp", "serve"], readsOnly: { except: ["reindex"] } };
      let asked = 0;
      const answered = async (tool: string, providers: readonly (typeof graph | { id: string; command: string; args: string[] })[]) => {
        const log = join(cwd, `permission-${++asked}.log`);
        writeFileSync(join(cwd, "prompt.md"), `MCP_TOOL ${tool} then finish`);
        const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: low, consumerRoot: cwd, contextProviders: providers });
        const result = await withEnv({ FAKE_ACP_LOG: log }, () => client.run("draft-spec", cwd, join(cwd, "prompt.md"), "sha256:x"));
        assert.equal(result.terminal_state, "end_turn");
        // The fake agent logs the answer as it receives it, which can land just after the turn ends on a loaded machine.
        for (let i = 0; i < 100 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 20));
        return readFileSync(log, "utf8").trim();
      };
      assert.equal(await answered("mcp__graphsrv__get_source", [graph]), `permission {"outcome":{"outcome":"selected","optionId":"allow-once"}}`, "read once, never always");
      assert.equal(await answered("mcp__graphsrv__reindex", [graph]), `permission {"outcome":{"outcome":"cancelled"}}`, "the graph's one writing tool stays refused");
      assert.equal(await answered("mcp__other__get_source", [graph]), `permission {"outcome":{"outcome":"cancelled"}}`, "another server's tool is not the graph's");
      assert.equal(await answered("mcp__graphsrv__get_source", [{ id: "graphsrv", command: "graphsrv", args: [] }]), `permission {"outcome":{"outcome":"cancelled"}}`, "a provider not marked read-only gets nothing extra");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("switches a session that starts in auto to ask-first before the prompt, and says so in the transcript", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-mode-"));
    try {
      const log = join(cwd, "agent.log");
      writeFileSync(join(cwd, "prompt.md"), "Fix it.");
      const result = await withEnv({ FAKE_ACP_MODES: "auto", FAKE_ACP_LOG: log }, () =>
        new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x"));
      assert.equal(result.exit_code, 0);
      assert.match(readFileSync(log, "utf8"), new RegExp(`^set_mode ${result.session_id} ${ASK_FIRST_MODE}$`, "m"));
      assert.match(readFileSync(result.transcript_path!, "utf8"), /\[session\/set_mode\] auto -> default/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses an agent that offers only modes deciding permissions itself: typed, never run unchecked", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-mode-"));
    try {
      writeFileSync(join(cwd, "prompt.md"), "Fix it.");
      await assert.rejects(
        withEnv({ FAKE_ACP_MODES: "auto_only" }, () => new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x")),
        (err: unknown) => err instanceof AcpPermissionModeError && err.failure_mode === "harness_unavailable",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("AcpClient sets the model and reasoning effort policy asks for (KT-229)", () => {
  const withEnv = async <T,>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  const inDir = async (fn: (cwd: string, log: string) => Promise<void>): Promise<void> => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-acp-model-"));
    try {
      writeFileSync(join(cwd, "prompt.md"), "Fix it.");
      await fn(cwd, join(cwd, "agent.log"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  it("lists the models and efforts a new session offers, the agent's default named by what it stands for", () => inDir(async (cwd) => {
    const catalog = await withEnv({ FAKE_ACP_CONFIG: "claude" }, () => new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).listModels(cwd));
    assert.deepEqual(catalog.default_model, { id: "default", label: "Opus (1M context)" });
    assert.deepEqual(catalog.models.map((m) => m.id), ["opus[1m]", "claude-fable-5-1[1m]", "sonnet", "haiku", "opus"], "the default is not a model of its own");
    assert.equal(catalog.models.find((m) => m.id === "sonnet")?.label, "Sonnet 5");
    assert.deepEqual([catalog.efforts.map((e) => e.id), catalog.default_effort], [["low", "medium", "high", "xhigh", "max"], "high"]);
    assert.deepEqual(acpCatalog(undefined), { models: [], efforts: [] }, "an agent with no options offers nothing to choose");
    assert.deepEqual(acpCatalog({ configOptions: [{ id: "model", category: "model", currentValue: "b", options: [{ name: "Group", options: [{ value: "a" }, { value: "b", name: "B" }] }] }] }), { models: [{ id: "a", label: "a" }, { id: "b", label: "B" }], efforts: [], default_model: { id: "b", label: "B" } }, "grouped values are read, and the current model is the default when none is named");
  }));

  it("sets them on the session before the prompt, whatever the agent's own settings say, and reports and records them", () => inDir(async (cwd, log) => {
    const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd, model: { model: "sonnet", reasoning_effort: "medium" } });
    const result = await withEnv({ FAKE_ACP_CONFIG: "claude", FAKE_ACP_LOG: log }, () => client.run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    assert.equal(result.exit_code, 0);
    assert.deepEqual(result.model, { name: "sonnet", reasoning_effort: "medium" }, "what the agent reports after the change");
    assert.deepEqual(result.model_asked, { name: "sonnet", reasoning_effort: "medium" });
    assert.match(readFileSync(log, "utf8"), /set_config_option model=sonnet\nset_config_option effort=medium/);
    assert.match(readFileSync(result.transcript_path!, "utf8"), /\[session\/set_config_option\] model: opus -> sonnet/);
  }));

  it("refuses a model or effort the agent does not offer, typed, before any prompt", () => inDir(async (cwd) => {
    for (const model of [{ model: "gpt-9" }, { reasoning_effort: "ultra" }]) {
      await assert.rejects(
        withEnv({ FAKE_ACP_CONFIG: "claude" }, () => new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd, model }).run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x")),
        (err: unknown) => err instanceof HarnessPolicyUnsupportedError && err.failure_mode === "harness_policy_unsupported" && /does not offer (model "gpt-9"|reasoning effort "ultra") \(it offers default, /.test(err.message),
      );
    }
    await assert.rejects(
      new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd, model: { model: "sonnet" } }).run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x"),
      /the agent offers no model setting/, "an agent with no model option cannot honour the policy",
    );
  }));

  it("leaves the agent's own default alone when policy asks for nothing, and sets it again on a resumed session", () => inDir(async (cwd, log) => {
    const plain = await withEnv({ FAKE_ACP_CONFIG: "claude", FAKE_ACP_LOG: log }, () => new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    assert.deepEqual([plain.model, plain.model_asked], [{ name: "opus", reasoning_effort: "high" }, undefined]);
    assert.doesNotMatch(existsSync(log) ? readFileSync(log, "utf8") : "", /set_config_option/, "nothing asked, nothing set");
    const client = new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd, model: { model: "haiku" } });
    const first = await withEnv({ FAKE_ACP_CONFIG: "claude", FAKE_ACP_LOG: log }, () => client.run("KT-1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    const again = await withEnv({ FAKE_ACP_CONFIG: "claude", FAKE_ACP_LOG: log }, () => client.resume(first.session_id, join(cwd, "prompt.md")));
    assert.equal(again.model?.name, "haiku", "a new agent process for the retry runs on the same model");
    assert.equal((readFileSync(log, "utf8").match(/set_config_option model=haiku/g) ?? []).length, 2);
  }));
});
