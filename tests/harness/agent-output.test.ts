// (FR-EXEC-02, FR-PROV-01, design.md §11.1): an agent's own stderr is
// kept per attempt, redacted like the transcript, and an agent that fails
// to start explains itself in the halt and on the andon lane, for both
// agent protocols.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { AcpClient } from "../../cli/src/harness/acp-client.ts";
import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import { AGENT_STDERR_FILE, type WithAgentOutput } from "../../cli/src/harness/agent-output.ts";
import { JsonRpcStdioSession, STDERR_TAIL_LINES } from "../../cli/src/harness/jsonrpc-stdio.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { floorViewFor } from "../../cli/src/floor/view.ts";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const TOKEN = `ghp_${"Q".repeat(36)}`;
// An agent that is not signed in: it says why on stderr, with a secret-shaped value, and exits before speaking the protocol.
const CRASHING = `bash -c 'echo "starting agent" >&2; echo "Error: not logged in (token ${TOKEN})" >&2; echo "Run: agent login" >&2; exit 1'`;
const POLICY = { autonomy: "high" as const, allowedCommands: [] };

function attemptDir(): { dir: string; prompt: string } {
  const dir = mkdtempSync(join(tmpdir(), "tera-stderr-"));
  const prompt = join(dir, "prompt.md");
  writeFileSync(prompt, "Fix it.");
  return { dir, prompt };
}

describe("the agent's own output (KT-176)", () => {
  for (const [name, make] of [
    ["ACP", (cwd: string) => new AcpClient({ command: CRASHING, agent: "claude-code", policy: POLICY, consumerRoot: cwd })],
    ["Codex app-server", (cwd: string) => new CodexAppServerClient({ command: CRASHING, policy: POLICY, consumerRoot: cwd })],
  ] as const) {
    it(`${name}: keeps the redacted stderr next to the transcript and names it in the failure`, async () => {
      const { dir, prompt } = attemptDir();
      try {
        const err = await make(dir).run("U1", dir, prompt, "sha256:x").then(() => assert.fail("a crashed agent cannot succeed"), (e: unknown) => e as Error & WithAgentOutput);
        assert.match(err.message, /The agent's last output:\nstarting agent\nError: not logged in \(token \[REDACTED\]\)\nRun: agent login/);
        assert.deepEqual(err.agentOutput, ["starting agent", "Error: not logged in (token [REDACTED])", "Run: agent login"]);
        const kept = readFileSync(join(dir, AGENT_STDERR_FILE), "utf8");
        assert.match(kept, /not logged in/);
        assert.ok(!kept.includes(TOKEN) && !err.message.includes(TOKEN), "the secret-shaped value never reaches a file or a message");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("keeps only a bounded tail of a chatty agent's stderr", async () => {
    const session = new JsonRpcStdioSession(`bash -c 'for i in $(seq 1 ${STDERR_TAIL_LINES + 50}); do echo "line $i" >&2; done'`, tmpdir());
    await session.stderrSettled(5000);
    const tail = session.stderrTail();
    session.close();
    assert.equal(tail.length, STDERR_TAIL_LINES);
    assert.equal(tail.at(-1), `line ${STDERR_TAIL_LINES + 50}`);
  });

  it("a unit whose agent fails to start halts with the agent's words in its detail, and on the andon lane only for transcript readers", async () => {
    const f = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
      const harness: HarnessClient = new AcpClient({ command: CRASHING, agent: "claude-code", policy: POLICY, consumerRoot: f.root });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "halted");
      if (unit.kind === "halted") {
        // "not logged in" is a credential refused, said as one.
        assert.equal(unit.reason, "agent_signin");
        assert.match(unit.detail, /not logged in \(token \[REDACTED\]\)/);
      }
      const halts = readdirSync(haltLogDir(f.root)).map((n) => readFileSync(join(haltLogDir(f.root), n), "utf8")).join("\n");
      assert.match(halts, /Run: agent login/);
      assert.ok(!halts.includes(TOKEN));

      const state = projectFactoryState(loadFactoryEvents(f.root), { now: new Date() });
      assert.deepEqual(state.units["CERT-1"]!.agent_output, ["starting agent", "Error: not logged in (token [REDACTED])", "Run: agent login"]);
      assert.deepEqual(floorViewFor(state, ["engineering_lead"], () => ({})).units["CERT-1"]!.agent_output, state.units["CERT-1"]!.agent_output);
      assert.equal(floorViewFor(state, ["stakeholder"], () => ({ own: true })).units["CERT-1"]!.agent_output, undefined, "a role without the transcript never sees it");

      const runs = join(f.root, ".terafactory", "runtime", "runs");
      const attempt = join(runs, readdirSync(runs)[0]!, "attempts", "CERT-1", "1");
      assert.ok(existsSync(join(attempt, AGENT_STDERR_FILE)), "the attempt keeps the agent's stderr");
    } finally {
      f.cleanup();
    }
  });

  it("fails the waiting request, never the process, when the agent stops reading its input as a message is written (EPIPE)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-epipe-"));
    // The agent closes its input, then lingers: every write to it is a broken pipe.
    const session = new JsonRpcStdioSession("exec 0<&-; sleep 2", cwd);
    try {
      await new Promise((r) => setTimeout(r, 300));
      await assert.rejects(session.request("initialize", {}, 5_000), /stopped reading its input|exited before responding/);
    } finally {
      session.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
