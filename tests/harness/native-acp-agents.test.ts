// OpenCode and Kimi Code over the ACP client. OpenCode
// allows most tool calls without asking by default, so every session is
// started with its inline config forcing ask-first; Kimi Code refuses the
// session itself until it is signed in, which is the same typed refusal as
// a refused prompt, naming `kimi login`, and the unit halts agent_limit
// without spending an attempt. The fake ACP agent plays both; the loop is real.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { AcpClient, nativeAcpCommand, opencodeConfig } from "../../cli/src/harness/acp-client.ts";
import { agentBinary, agentReadiness, signInHint } from "../../cli/src/harness/readiness.ts";
import type { FactoryExecPolicy } from "../../cli/src/harness/permission-tier.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const HIGH_TRUST_POLICY: FactoryExecPolicy = { autonomy: "high", allowedCommands: [] };
const FAKE = resolve(import.meta.dirname, "fake-acp-agent.mjs");
const COMMAND = `${process.execPath} ${FAKE}`;

const withEnv = async <T,>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
};

function inDir<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), "tera-native-acp-"));
  writeFileSync(join(cwd, "prompt.md"), "Fix it.");
  return fn(cwd).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

describe("OpenCode asks terafactory before every tool (KT-231)", () => {
  it("starts every OpenCode session with its inline config set to ask, which a repository's opencode.json cannot loosen", () => inDir(async (cwd) => {
    const log = join(cwd, "env.log");
    // The repository under work allows everything; OpenCode's inline config overrides it.
    writeFileSync(join(cwd, "opencode.json"), JSON.stringify({ permission: "allow" }));
    await withEnv({ FAKE_ACP_ENV_LOG: log }, () => new AcpClient({ command: COMMAND, agent: "opencode", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("U1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    const seen = JSON.parse(readFileSync(log, "utf8").trim().replace(/^env OPENCODE_CONFIG_CONTENT=/, "")) as { permission: Record<string, unknown> };
    assert.equal(seen.permission["*"], "ask", "every tool asks");
    assert.deepEqual(seen.permission["read"], { "*": "allow", "*.env": "deny", "*.env.*": "deny", "*.env.example": "allow" }, "reads in the worktree need no question; .env files stay unreadable");
    assert.deepEqual([seen.permission["glob"], seen.permission["grep"], seen.permission["list"]], ["allow", "allow", "allow"], "nor do searches of it");
    assert.equal(seen.permission["external_directory"], "ask");
    assert.equal(JSON.stringify(seen), opencodeConfig("high"));
  }));

  it("denies the rest in its own config at low autonomy, where a refused question would end the agent's turn with no answer", () => inDir(async (cwd) => {
    const log = join(cwd, "env.log");
    await withEnv({ FAKE_ACP_ENV_LOG: log }, () => new AcpClient({ command: COMMAND, agent: "opencode", policy: { autonomy: "low", allowedCommands: [] }, consumerRoot: cwd }).run("U1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    const seen = JSON.parse(readFileSync(log, "utf8").trim().replace(/^env OPENCODE_CONFIG_CONTENT=/, "")) as { permission: Record<string, unknown> };
    assert.deepEqual([seen.permission["*"], seen.permission["external_directory"]], ["deny", "deny"], "edits, commands and paths outside the worktree are denied, not asked");
    assert.deepEqual([seen.permission["glob"], seen.permission["grep"], seen.permission["list"]], ["allow", "allow", "allow"], "reading the repository still works");
    assert.equal(JSON.stringify(seen), opencodeConfig("low"));
  }));

  it("sets it for OpenCode only", () => inDir(async (cwd) => {
    const log = join(cwd, "env.log");
    await withEnv({ FAKE_ACP_ENV_LOG: log }, () => new AcpClient({ command: COMMAND, agent: "claude-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("U1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    assert.equal(readFileSync(log, "utf8").trim(), "env OPENCODE_CONFIG_CONTENT=");
  }));
});

describe("Kimi Code not signed in (KT-232)", () => {
  it("returns the session's refusal typed, naming kimi login, having spent nothing", () => inDir(async (cwd) => {
    const result = await withEnv({ FAKE_ACP_AUTH: "required" }, () => new AcpClient({ command: COMMAND, agent: "kimi-code", policy: HIGH_TRUST_POLICY, consumerRoot: cwd }).run("U1", cwd, join(cwd, "prompt.md"), "sha256:x"));
    assert.deepEqual([result.exit_code, result.terminal_state, result.failure_kind, result.final_message], [1, "refused", "unauthorized", "Authentication required (Sign in: kimi login)"]);
    assert.deepEqual([result.cost.usd, result.files_written], [0, []]);
    assert.match(readFileSync(result.transcript_path!, "utf8"), /\[session\/new\] refused: Authentication required/);
  }));

  it("halts the unit agent_signin on its first attempt, through the loop, naming the agent and its refusal: never a usage limit (KT-809)", async () => {
    const f = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: kimi-code"));
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n    kimi-code: ${COMMAND}\ntracker:\n`));
      spawnSync("git", ["add", "-A"], { cwd: f.root });
      spawnSync("git", ["commit", "-q", "-m", "setup"], { cwd: f.root });
      const pass = await withEnv({ FAKE_ACP_AUTH: "required" }, () => runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT }));
      const unit = pass.dispatched.find((r) => r.identifier === "CERT-1")!;
      assert.equal(unit.kind === "halted" ? unit.reason : unit.kind, "agent_signin");
      assert.match(unit.kind === "halted" ? unit.detail : "", /^kimi-code's credential was refused: Authentication required \(Sign in: kimi login\)\. Reconnect it/);
      const runs = join(runtimeDir(f.root), "runs");
      const halted = readdirSync(runs).flatMap((r) => (existsSync(eventsPath(join(runs, r))) ? readEventLog(eventsPath(join(runs, r))) : [])).filter((e) => e.type === "unit.halted");
      assert.deepEqual(halted.map((e) => (e.payload as { halt_code: string; loop_count: number }).halt_code), ["agent_signin"]);
      assert.equal(existsSync(join(runtimeDir(f.root), "agent-limits.json")), false, "nothing set aside as limited");
    } finally {
      f.cleanup();
    }
  });
});

describe("readiness for OpenCode and Kimi Code (KT-231, KT-232)", () => {
  const bare = (agent: string) => (agent === "kimi-code" ? "kimi" : agent);
  const exec = (answers: Record<string, { status: number | null; stdout: string }>) => (bin: string, args: readonly string[]) => answers[`${bin} ${args.join(" ")}`] ?? { status: null, stdout: "" };
  it("reads OpenCode as ready once installed, since its free models need no sign-in", () => {
    assert.deepEqual(agentReadiness("opencode", exec({ "opencode --version": { status: 0, stdout: "1.18.33\n" } }), bare), { agent: "opencode", installed: true, version: "1.18.33", ready: true });
    assert.deepEqual(agentReadiness("opencode", exec({}), bare), { agent: "opencode", installed: false, ready: false, fix: "Install OpenCode: npm install -g opencode-ai", fix_command: "npm install -g opencode-ai" });
  });
  it("reads Kimi Code as signed in only once it lists a provider", () => {
    const out = (providers: string) => exec({ "kimi --version": { status: 0, stdout: "2.1.1\n" }, "kimi provider list": { status: 0, stdout: providers } });
    assert.deepEqual(agentReadiness("kimi-code", out("No providers configured.\n"), bare), { agent: "kimi-code", installed: true, version: "2.1.1", signedIn: false, ready: false, fix: "Sign in: kimi login", fix_command: "kimi login" });
    assert.equal(agentReadiness("kimi-code", out("kimi-code  3 models\n"), bare).ready, true);
    assert.equal(signInHint("kimi-code"), "Sign in: kimi login");
    const missing = agentReadiness("kimi-code", exec({}), bare);
    assert.equal(missing.fix, "Install Kimi Code: curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash, then put ~/.kimi-code/bin on PATH");
    assert.equal(missing.fix_command, "curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash", "the command alone; the PATH step stays in the words (KT-287)");
    assert.equal(signInHint("dsh"), undefined);
  });
  it("finds Kimi Code where its installer put it when it is not on PATH, and starts it from there (a floor started without the shell profile)", () => {
    const home = "/Users/dev";
    const none = () => false;
    assert.equal(agentBinary("kimi-code", { HOME: home }, none, (p) => p === "/Users/dev/.kimi-code/bin/kimi"), "/Users/dev/.kimi-code/bin/kimi");
    assert.equal(agentBinary("kimi-code", { HOME: home, KIMI_INSTALL_DIR: "/opt/kimi" }, none, (p) => p === "/opt/kimi/bin/kimi"), "/opt/kimi/bin/kimi", "the installer's own KIMI_INSTALL_DIR");
    assert.equal(agentBinary("kimi-code", { HOME: home }, () => true, () => true), "kimi", "on PATH: its bare name");
    assert.equal(agentBinary("kimi-code", { HOME: home }, none, none), "kimi", "nowhere: its bare name, so readiness says to install it");
    assert.equal(agentBinary("opencode", { HOME: home }, none, () => true), "opencode", "npm puts OpenCode on PATH; no install dir is guessed");
    assert.equal(nativeAcpCommand("kimi-code", () => "/Users/dev/.kimi-code/bin/kimi"), "/Users/dev/.kimi-code/bin/kimi acp");
    assert.equal(nativeAcpCommand("kimi-code", () => "/Users/a dev/.kimi-code/bin/kimi"), "'/Users/a dev/.kimi-code/bin/kimi' acp", "a path with a space is quoted for the shell");
    assert.equal(nativeAcpCommand("opencode", () => "opencode"), "opencode acp");
    assert.equal(nativeAcpCommand("claude-code"), undefined, "Claude Code is started through its pinned adapter, named in WORKFLOW.md");
  });
});
