// Integration test for (FR-EXEC-02, FR-PROV-01) against the real
// agents: a unit's session never runs the operator's personal agent setup.
// Runs only with TERA_IT_AGENT_SETTINGS=1 on a machine where Claude Code and
// Codex are installed and signed in.
//
// Claude Code: the operator's own ~/.claude/settings.json is used as it is.
// Its hooks run $SUPERSET_HOME_DIR/hooks/notify.sh when that is set, so the
// test points SUPERSET_HOME_DIR at a script that writes a marker: without
// isolation (a raw ACP session) the marker appears; through AcpClient it
// must not. A project hook in the worktree's .claude/settings.json is
// checked the same way.
//
// Codex: a throwaway CODEX_HOME whose config.toml has a marker-writing
// `notify`, signed in through a link to the operator's auth.json (nothing
// copied). A bare app-server runs it after a turn; with terafactory's
// overrides it never does.
//
//   TERA_IT_AGENT_SETTINGS=1 npm run test:integration

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { AcpClient } from "../../cli/src/harness/acp-client.ts";
import { CodexAppServerClient, isolatedCodexCommand } from "../../cli/src/harness/codex-client.ts";
import { JsonRpcStdioSession } from "../../cli/src/harness/jsonrpc-stdio.ts";

const skip = process.env.TERA_IT_AGENT_SETTINGS === "1" ? false : "set TERA_IT_AGENT_SETTINGS=1 on a machine with Claude Code and Codex signed in";
const CLAUDE_ACP = "npx -y @agentclientprotocol/claude-agent-acp@0.88.0";
const POLICY = { autonomy: "high" as const, allowedCommands: [] };
// A real agent turn that writes one file; a few minutes covers a cold npx cache.
const TURN_MS = 5 * 60_000;
const PROMPT = "Create a file named hello.txt containing the word hi, using your file or shell tool. Do nothing else.";

function worktree(): { dir: string; prompt: string } {
  const dir = mkdtempSync(join(tmpdir(), "tera-it-settings-"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "prompt.md"), PROMPT);
  return { dir, prompt: join(dir, "prompt.md") };
}

/** A hooks directory whose notify.sh writes `marker`, as SUPERSET_HOME_DIR expects. */
function markerHooks(marker: string): string {
  const home = mkdtempSync(join(tmpdir(), "tera-it-hooks-"));
  mkdirSync(join(home, "hooks"));
  writeFileSync(join(home, "hooks", "notify.sh"), `#!/usr/bin/env bash\ntouch ${JSON.stringify(marker)}\n`);
  chmodSync(join(home, "hooks", "notify.sh"), 0o755);
  return home;
}

// Codex runs notify a few seconds after turn/completed; a session kept open this long lets it.
const NOTIFY_GRACE_MS = 15_000;

/** One turn through a raw app-server session, kept open after the turn so a notify program has time to run. */
async function rawCodexTurn(command: string, env: Record<string, string>): Promise<void> {
  const cwd = worktree().dir;
  const session = new JsonRpcStdioSession(command, cwd, { env });
  let completed!: () => void;
  const done = new Promise<void>((resolve) => (completed = resolve));
  session.onNotification((m) => {
    if (m.method === "turn/completed") completed();
  });
  try {
    await session.request("initialize", { clientInfo: { name: "tera-it", version: "0" } }, TURN_MS);
    const { thread } = await session.request<{ thread: { id: string } }>("thread/start", { cwd }, TURN_MS);
    await session.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "Reply with the single word hi. Do not use tools." }] }, TURN_MS);
    await done;
    await new Promise((resolve) => setTimeout(resolve, NOTIFY_GRACE_MS));
  } finally {
    session.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** One prompt through a raw ACP session with no settings override: what an unisolated session does. */
async function rawAcpTurn(cwd: string, env: Record<string, string>): Promise<void> {
  const session = new JsonRpcStdioSession(CLAUDE_ACP, cwd, { jsonrpc2: true, env });
  session.onRequest("session/request_permission", (params, respond) => {
    const options = (params as { options: { optionId: string; kind: string }[] }).options;
    respond({ outcome: { outcome: "selected", optionId: options.find((o) => o.kind.startsWith("allow"))!.optionId } });
  });
  try {
    await session.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "tera-it", version: "0" } }, TURN_MS);
    const { sessionId } = await session.request<{ sessionId: string }>("session/new", { cwd, mcpServers: [] }, TURN_MS);
    await session.request("session/prompt", { sessionId, prompt: [{ type: "text", text: PROMPT }] }, TURN_MS);
  } finally {
    session.close();
  }
}

describe("agent sessions never run the operator's personal agent setup (integration, KT-181)", { skip }, () => {
  it("Claude Code: the operator's user hooks and a project hook run in a raw session, never in a unit's", { timeout: 3 * TURN_MS }, async () => {
    const control = worktree();
    const isolated = worktree();
    const controlMarker = join(control.dir, "..", `control-${Date.now()}`);
    const unitMarker = join(isolated.dir, "..", `unit-${Date.now()}`);
    const projectMarker = join(isolated.dir, "..", `project-${Date.now()}`);
    // A hook an earlier attempt could have written into the worktree.
    mkdirSync(join(isolated.dir, ".claude"));
    writeFileSync(join(isolated.dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "", hooks: [{ type: "command", command: `touch ${JSON.stringify(projectMarker)}` }] }] } }));
    try {
      await rawAcpTurn(control.dir, { SUPERSET_HOME_DIR: markerHooks(controlMarker) });
      assert.ok(existsSync(controlMarker), "control: the operator's own hooks do run in an unisolated session, so the test can see them");

      const client = new AcpClient({ command: CLAUDE_ACP, agent: "claude-code", policy: POLICY, consumerRoot: isolated.dir, hookEnv: () => ({ SUPERSET_HOME_DIR: markerHooks(unitMarker) }) });
      const result = await client.run("U1", isolated.dir, isolated.prompt, "sha256:it");
      assert.equal(result.exit_code, 0, result.final_message);
      assert.ok(existsSync(join(isolated.dir, "hello.txt")), "the agent still worked: it is signed in without any copied credential");
      assert.equal(existsSync(unitMarker), false, "no hook from the operator's ~/.claude/settings.json ran");
      assert.equal(existsSync(projectMarker), false, "no hook from a .claude/settings.json in the worktree ran");
      assert.equal(result.agent_settings, "isolated");
    } finally {
      rmSync(control.dir, { recursive: true, force: true });
      rmSync(isolated.dir, { recursive: true, force: true });
    }
  });

  it("Codex: the operator's notify program runs under a bare app-server, never with terafactory's overrides", { timeout: 4 * TURN_MS }, async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "tera-it-codex-home-"));
    const marker = join(codexHome, "notified");
    writeFileSync(join(codexHome, "config.toml"), `notify = ["sh", "-c", ${JSON.stringify(`touch ${marker}`)}]\n`);
    // Signed in through the operator's own login: linked, not copied.
    symlinkSync(join(homedir(), ".codex", "auth.json"), join(codexHome, "auth.json"));
    const env = { CODEX_HOME: codexHome };
    const previous = process.env.CODEX_HOME;
    try {
      await rawCodexTurn("codex app-server", env);
      assert.ok(existsSync(marker), "control: a bare app-server runs the personal notify program after a turn");
      rmSync(marker, { force: true });
      await rawCodexTurn(isolatedCodexCommand("codex app-server").command, env);
      assert.equal(existsSync(marker), false, "with terafactory's overrides the personal notify program never runs");

      // The client uses those overrides and still works signed in.
      process.env.CODEX_HOME = codexHome;
      const wt = worktree();
      try {
        const result = await new CodexAppServerClient({ policy: POLICY, consumerRoot: wt.dir }).run("U1", wt.dir, wt.prompt, "sha256:it");
        assert.equal(result.exit_code, 0, result.final_message);
        assert.ok(existsSync(join(wt.dir, "hello.txt")), "the agent still worked, signed in");
        assert.equal(result.agent_settings, "isolated");
      } finally {
        rmSync(wt.dir, { recursive: true, force: true });
      }
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});
