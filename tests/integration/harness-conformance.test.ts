// W3-RUNNER-011, PRD §10.6 exit evidence item 3: Codex and the
// ACP agents (Claude Code; OpenCode and Kimi Code/232) each complete the same reference unit
// (examples/conformance/reference-unit) through `terafactory run --once`
// and both reach the same correct terminal outcome — the unit at
// `verifying` and the repository's own tests green in its worktree, judged
// by running them. Launches real agents and spends real credits: runs only
// with TERA_CONFORMANCE=1 and each agent's command on PATH.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce, unitBranch, type UnitResult } from "../../cli/src/loop/orchestrator.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "../examples/fixture-repo.ts";

const ENABLED = process.env["TERA_CONFORMANCE"] === "1";
// A real agent session on a one-file task; generous so a slow model is not a false failure.
const AGENT_TIMEOUT_MS = 30 * 60_000;
// An agent launched through npx resolves its package before it can answer initialize.
const HANDSHAKE_TIMEOUT_MS = 120_000;

interface Agent {
  readonly name: string;
  readonly harness: string;
  readonly command: string;
  readonly binary: string;
}

const AGENTS: readonly Agent[] = [
  { name: "codex (app-server)", harness: "codex", command: process.env["TERA_CONFORMANCE_CODEX_COMMAND"] ?? "codex app-server", binary: "codex" },
  { name: "claude-code (ACP)", harness: "claude-code", command: process.env["TERA_CONFORMANCE_ACP_COMMAND"] ?? "npx -y @agentclientprotocol/claude-agent-acp@0.88.0", binary: "claude" },
  // open-source agents whose own CLIs serve ACP.
  { name: "opencode (ACP)", harness: "opencode", command: process.env["TERA_CONFORMANCE_OPENCODE_COMMAND"] ?? "opencode acp", binary: "opencode" },
  { name: "kimi-code (ACP)", harness: "kimi-code", command: process.env["TERA_CONFORMANCE_KIMI_COMMAND"] ?? "kimi acp", binary: "kimi" },
];

function onPath(binary: string): boolean {
  return spawnSync("bash", ["-lc", `command -v ${binary}`]).status === 0;
}

function skipReason(agent: Agent): string | false {
  if (!ENABLED) return "set TERA_CONFORMANCE=1 — launches a real agent and spends credits";
  return onPath(agent.binary) ? false : `${agent.binary} is not on PATH`;
}

interface Observed {
  readonly kind: UnitResult["kind"];
  readonly testsPass: boolean;
  readonly committed: boolean;
  /** Certified on the reference unit's own tests (its required check). */
  readonly certified: boolean;
}

const observed = new Map<string, Observed>();

// node:test marks its children with NODE_TEST_CONTEXT; inherited by the agent or the check below,
// a nested `node --test` skips every file and exits 0 — green without running a test (found in ).
const NESTED_TEST_MARKER = "NODE_TEST_CONTEXT";

async function runReferenceUnit(agent: Agent): Promise<Observed> {
  const repo = fixtureRepo(join(REPO_ROOT, "examples/conformance/reference-unit"));
  const marker = process.env[NESTED_TEST_MARKER];
  delete process.env[NESTED_TEST_MARKER];
  try {
    const config = join(repo.root, "agentic.config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("harness: none", `harness: ${agent.harness}`));
    const workflow = join(repo.root, "WORKFLOW.md");
    // The agent under test replaces the demo's own agent block (one command per harness).
    const block = `agent:\n  commands:\n    ${agent.harness}: ${agent.command}\n  read_timeout_ms: ${HANDSHAKE_TIMEOUT_MS}\n`;
    const text = readFileSync(workflow, "utf8");
    // Replace the front matter's agent block, or add one: the reference unit's WORKFLOW.md has none.
    writeFileSync(workflow, /^agent:\n/m.test(text) ? text.replace(/^agent:\n(?: {2}.*\n)+/m, block) : text.replace(/^---\n/, `---\n${block}`));
    for (const args of [["add", "-A"], ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-q", "-m", `run with ${agent.harness}`]]) {
      assert.equal(spawnSync("git", args, { cwd: repo.root }).status, 0);
    }

    const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
    assert.equal(dispatched.length, 1, JSON.stringify(dispatched));
    // A certified unit's worktree is gone; its work is on its branch, checked out fresh to be judged.
    const branch = unitBranch("CONF-1");
    const judged = join(repo.root, "..", `${basename(repo.root)}-judged`);
    assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", judged, branch], { cwd: repo.root }).status, 0, `${branch} exists`);
    let testsPass = false;
    try {
      const tests = spawnSync("node", ["--test"], { cwd: judged, encoding: "utf8" });
      // The reference unit ships three tests; exit 0 alone would also accept "ran none".
      testsPass = tests.status === 0 && /^# pass 3$/m.test(tests.stdout) && /^# fail 0$/m.test(tests.stdout);
    } finally {
      spawnSync("git", ["worktree", "remove", "--force", judged], { cwd: repo.root });
    }
    const log = spawnSync("git", ["log", "--format=%s", `main..${branch}`], { cwd: repo.root, encoding: "utf8" }).stdout;
    const certified = readdirSync(join(runtimeDir(repo.root), "runs")).flatMap((r) => readEventLog(join(runtimeDir(repo.root), "runs", r, "events.jsonl")))
      .some((e) => e.type === "certify.decided" && (e.payload as { verdict?: string }).verdict === "CERTIFIED");
    const result = { kind: dispatched[0]!.kind, testsPass, committed: /CONF-1/.test(log), certified };
    if (result.kind !== "verifying") assert.fail(`${agent.name}: ${JSON.stringify(dispatched[0])}; halt log: ${haltLogCodes(repo.root).join(", ")}`);
    return result;
  } finally {
    if (marker !== undefined) process.env[NESTED_TEST_MARKER] = marker;
    // TERA_CONFORMANCE_KEEP=1 keeps the run (worktree, transcripts, halt log) for diagnosis.
    if (process.env["TERA_CONFORMANCE_KEEP"] === "1") process.stdout.write(`kept ${agent.name} run at ${repo.root}\n`);
    else repo.cleanup();
  }
}

describe("harness conformance — the same reference unit through every agent (PRD §10.6 item 3)", () => {
  for (const agent of AGENTS) {
    it(`${agent.name} completes the reference unit`, { skip: skipReason(agent), timeout: AGENT_TIMEOUT_MS }, async () => {
      const result = await runReferenceUnit(agent);
      observed.set(agent.name, result);
      assert.deepEqual(result, { kind: "verifying", testsPass: true, committed: true, certified: true });
    });
  }

  it("every agent that ran reaches the same correct terminal outcome", { skip: AGENTS.filter((a) => skipReason(a) === false).length < 2 ? "needs at least two agents above to run" : false }, () => {
    const outcomes = AGENTS.filter((a) => skipReason(a) === false).map((a) => observed.get(a.name));
    assert.ok(outcomes.every((o) => o !== undefined), "every agent that could run ran");
    for (const o of outcomes.slice(1)) assert.deepEqual(o, outcomes[0]);
  });
});
