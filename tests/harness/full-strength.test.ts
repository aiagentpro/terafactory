// (ADR-092, FR-EXEC-02): inside a sandbox the runner enforces, the
// builder and inspector run their agent at full strength — its own
// autonomous mode, the repository's settings, no per-call refusal — and on
// the host the per-call tiers stay exactly as they were. Real subprocesses
// over real stdio JSON-RPC against the fixture agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { AcpClient, SANDBOX_MODE, sandboxModeAction } from "../../cli/src/harness/acp-client.ts";
import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import { assertNeverBypassAll, translateForAcp, translateForCodex, type FactoryExecPolicy } from "../../cli/src/harness/permission-tier.ts";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";

const ACP = `${process.execPath} ${resolve(import.meta.dirname, "fake-acp-agent.mjs")}`;
const CODEX = `${process.execPath} ${resolve(import.meta.dirname, "fake-codex-app-server.mjs")}`;
const MEDIUM: FactoryExecPolicy = { autonomy: "medium", allowedCommands: [] };
// The runner's wrapper; the fixture runs here, as the sandbox's command would run there.
const launch = (_unit: string, command: string): string => command;

const withEnv = async <T,>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};

const lines = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : []);

describe("the permission translation by where the session runs (KT-469)", () => {
  it("tells Codex the environment is the sandbox, without approvals, only for a session in one", () => {
    assert.deepEqual(translateForCodex(MEDIUM, "/w", undefined, "sandbox"), { sandboxPolicy: { type: "externalSandbox", networkAccess: "enabled" }, approvalPolicy: "never" });
    assert.equal(translateForCodex(MEDIUM, "/w").sandboxPolicy.type, "workspaceWrite", "on the host the tier stands");
    assert.equal(translateForCodex(MEDIUM, "/w").approvalPolicy, "on-request");
  });

  it("never lets a host session, or any session, ask for the machine itself", () => {
    assert.throws(() => assertNeverBypassAll({ type: "externalSandbox", networkAccess: "enabled" }), /bypass-all/);
    assert.throws(() => assertNeverBypassAll({ type: "dangerFullAccess" } as never, "sandbox"), /bypass-all/, "full access to the machine is never asked, even in a sandbox");
    assert.doesNotThrow(() => assertNeverBypassAll({ type: "externalSandbox", networkAccess: "enabled" }, "sandbox"));
  });

  it("allows every ACP request inside a sandbox, for the session first; on the host the tier decides", () => {
    assert.deepEqual(translateForAcp(MEDIUM, "sandbox"), { autoApproveOptionKinds: ["allow_always", "allow_once"], failOnAnyRequest: false });
    assert.deepEqual(translateForAcp({ autonomy: "low", allowedCommands: [] }), { autoApproveOptionKinds: [], failOnAnyRequest: true });
    // In a sandbox the container is the boundary (ADR-092, ADR-097): a command list no protocol can express is noted, never a stop; on the host it is refused, typed.
    assert.deepEqual(translateForAcp({ autonomy: "high", allowedCommands: ["npm test"] }, "sandbox"), { autoApproveOptionKinds: ["allow_always", "allow_once"], failOnAnyRequest: false });
    assert.throws(() => translateForAcp({ autonomy: "high", allowedCommands: ["npm test"] }), /allowlist/);
  });

  it("chooses the agent's own mode for working without asking when it offers one", () => {
    const all = ["default", "acceptEdits", "plan", "auto", SANDBOX_MODE].map((id) => ({ id }));
    assert.deepEqual(sandboxModeAction({ currentModeId: "default", availableModes: all }), { kind: "switch", modeId: SANDBOX_MODE });
    assert.deepEqual(sandboxModeAction({ currentModeId: SANDBOX_MODE, availableModes: all }), { kind: "keep" });
    assert.deepEqual(sandboxModeAction({ currentModeId: "default", availableModes: [{ id: "default" }] }), { kind: "keep" }, "an agent with no such mode asks, and every request is allowed");
  });
});

describe("an ACP agent at full strength in a sandbox (KT-469)", () => {
  const session = async (sandboxed: boolean, viaRunner: boolean, prompt: string) => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-full-"));
    const log = join(cwd, "agent.log");
    const meta = join(cwd, "meta.log");
    const sandboxLog = join(cwd, "sandbox.log");
    writeFileSync(join(cwd, "prompt.md"), prompt);
    const client = new AcpClient({ command: ACP, agent: "claude-code", policy: MEDIUM, consumerRoot: cwd, ...(viaRunner ? { launch } : {}), sandboxed: () => sandboxed });
    const result = await withEnv({ FAKE_ACP_MODES: "auto", FAKE_ACP_LOG: log, FAKE_ACP_META_LOG: meta, FAKE_ACP_SANDBOX_LOG: sandboxLog }, () => client.run("PAY-1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    const halts = existsSync(haltLogDir(cwd)) ? readdirSync(haltLogDir(cwd)).length : 0;
    const out = { result, agent: lines(log), meta: lines(meta), sandbox: lines(sandboxLog), halts, transcript: readFileSync(result.transcript_path!, "utf8") };
    rmSync(cwd, { recursive: true, force: true });
    return out;
  };

  it("runs in the agent's own autonomous mode with the repository's settings, told it is in a sandbox", async () => {
    const s = await session(true, true, "Fix it.");
    assert.equal(s.result.exit_code, 0);
    assert.ok(s.agent.some((l) => l.endsWith(` ${SANDBOX_MODE}`) && l.startsWith("set_mode ")), "switched to bypassPermissions, not ask-first");
    assert.match(s.meta[0]!, /"settingSources":\["user","project","local"\],"strictMcpConfig":false/, "the repository's own settings, skills and MCP servers load");
    assert.match(s.meta[0]!, /claudeai=false/, "the operator's account connectors stay off");
    assert.deepEqual(s.sandbox, ["IS_SANDBOX=1"]);
    assert.equal(s.result.agent_settings, "repository");
  });

  it("allows a request it is still asked, for the session, and refuses nothing: no halt-log entry", async () => {
    const s = await session(true, true, `PROSE_EDIT ${join(tmpdir(), "elsewhere", "file.txt")} then finish`);
    // The client's transcript, written as each request arrives, not the fixture's log of replies (it does not wait for them).
    assert.match(s.transcript, /\[permission\] \S+ -> selected/, "a write outside the worktree lands in the agent's own machine: the container is the boundary");
    assert.equal(s.halts, 0);
  });

  it("stays under the tiers when the agent's process is not launched by a runner, whatever it is told (ISO1)", async () => {
    const s = await session(true, false, `PROSE_EDIT ${join(tmpdir(), "elsewhere", "file.txt")} then finish`);
    assert.ok(s.agent.some((l) => l.startsWith("set_mode ") && l.endsWith(" default")), "ask-first on the host");
    assert.match(s.meta[0]!, /"settingSources":\[\],"strictMcpConfig":true/);
    assert.deepEqual(s.sandbox, ["IS_SANDBOX="]);
    assert.match(s.transcript, /\[permission\] \S+ -> cancelled \(path_outside_worktree\)/, "the write outside the worktree is refused on the host");
    assert.equal(s.halts, 1);
  });

  it("stays under the tiers on a host runner too", async () => {
    const s = await session(false, true, "Fix it.");
    assert.ok(s.agent.some((l) => l.startsWith("set_mode ") && l.endsWith(" default")));
    assert.equal(s.result.agent_settings, "isolated");
  });
});

describe("Codex at full strength in a sandbox (KT-469)", () => {
  const turn = async (sandboxed: boolean, viaRunner: boolean) => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-full-codex-"));
    const requests = join(cwd, "requests.jsonl");
    writeFileSync(join(cwd, "prompt.md"), "Fix it.");
    const client = new CodexAppServerClient({ command: CODEX, policy: MEDIUM, consumerRoot: cwd, ...(viaRunner ? { launch } : {}), sandboxed: () => sandboxed });
    const result = await withEnv({ FAKE_CODEX_REQUEST_LOG: requests }, () => client.run("PAY-2", cwd, join(cwd, "prompt.md"), "sha256:x"));
    const start = lines(requests).map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> }).find((m) => m.method === "turn/start")!;
    rmSync(cwd, { recursive: true, force: true });
    return { result, start };
  };

  it("starts the turn with the environment as its sandbox and no approvals", async () => {
    const t = await turn(true, true);
    assert.equal(t.result.exit_code, 0);
    assert.deepEqual([t.start.params.sandboxPolicy, t.start.params.approvalPolicy], [{ type: "externalSandbox", networkAccess: "enabled" }, "never"]);
    assert.equal(t.result.agent_settings, "repository");
  });

  it("keeps the tier's sandbox and approvals on the host, and when not launched by a runner", async () => {
    for (const t of [await turn(false, true), await turn(true, false)]) {
      assert.equal((t.start.params.sandboxPolicy as { type: string }).type, "workspaceWrite");
      assert.equal(t.start.params.approvalPolicy, "on-request");
    }
  });
});
