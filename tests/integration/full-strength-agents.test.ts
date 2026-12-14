// AC7 (ADR-092): the builder at full strength inside the sandbox,
// proven on real agents. The reference unit runs through
// `terafactory run --once` on the docker runner, so the agent's own process
// runs inside the container from the server image (its agents pinned), on
// the unit's internal network behind the egress proxy; the loop must reach
// the same outcome as on the host (verifying, the repository's tests green,
// certified), and the session must have run in the agent's own autonomous
// mode with the repository's settings. Launches real agents and spends real
// credits: runs only with TERA_FULL_STRENGTH=1, TERA_FULL_STRENGTH_IMAGE (a
// local image id or a pinned name) and each agent's key in the environment.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { runOnce, unitBranch } from "../../cli/src/loop/orchestrator.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "../examples/fixture-repo.ts";
import { saveCredential } from "../../cli/src/secrets/credential-store.ts";

const ENABLED = process.env["TERA_FULL_STRENGTH"] === "1";
const IMAGE = process.env["TERA_FULL_STRENGTH_IMAGE"] ?? "";
// A real agent session on a one-file task, inside a container; generous so a slow model is not a false failure.
const AGENT_TIMEOUT_MS = 30 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 120_000;

interface Agent {
  readonly name: string;
  readonly harness: string;
  /** The agent's entry point as the server image installs it. */
  readonly command: string;
  /** The credential the session needs, saved for the agent as a team saves it (Settings → agents). */
  readonly key: string;
  readonly kind: string;
  /** What the transcript shows when the agent ran at full strength. */
  readonly fullStrength: RegExp;
  /** The model asked for (factory.models), for an agent with no default of its own. */
  readonly model?: string;
}

const AGENTS: readonly Agent[] = [
  { name: "claude-code (ACP)", harness: "claude-code", command: "claude-agent-acp", key: "ANTHROPIC_API_KEY", kind: "anthropic_api_key", fullStrength: /\[session\/set_mode\] \S+ -> bypassPermissions/ },
  { name: "codex (app-server)", harness: "codex", command: "codex app-server", key: "OPENAI_API_KEY", kind: "openai_api_key", fullStrength: /\S/ },
  // OpenCode offers no mode of its own for working without asking: every request it sends is allowed for the session.
  { name: "opencode (ACP)", harness: "opencode", command: "opencode acp", key: "OLLAMA_API_KEY", kind: "ollama_cloud_api_key", fullStrength: /\S/, model: "ollama-cloud/glm-5.3-flash" },
];

function skipReason(agent: Agent): string | false {
  if (!ENABLED) return "set TERA_FULL_STRENGTH=1: launches a real agent in a container and spends credits";
  if (!/^(sha256:[0-9a-f]{64}|\S+@sha256:[0-9a-f]{64})$/.test(IMAGE)) return "set TERA_FULL_STRENGTH_IMAGE to the server image's id or pinned name";
  if (spawnSync("docker", ["version"]).status !== 0) return "no Docker daemon";
  return process.env[agent.key] ? false : `${agent.key} is not set`;
}

// node:test marks its children with NODE_TEST_CONTEXT; inherited by a check, a nested `node --test` runs nothing.
const NESTED_TEST_MARKER = "NODE_TEST_CONTEXT";

/** Every file named `name` (or starting with it) in the unit's attempt folders. */
function attemptFiles(repoRoot: string, starts: string): string[] {
  const runs = join(runtimeDir(repoRoot), "runs");
  return readdirSync(runs).flatMap((r) => {
    const dir = join(runs, r, "attempts", "CONF-1");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((n) => readdirSync(join(dir, n)).filter((f) => f.startsWith(starts)).map((f) => readFileSync(join(dir, n, f), "utf8")));
  });
}

describe("agents at full strength inside the sandbox (KT-469 AC7, ADR-092)", () => {
  for (const agent of AGENTS) {
    it(`${agent.name} completes the reference unit in the container, in its own autonomous mode`, { skip: skipReason(agent), timeout: AGENT_TIMEOUT_MS }, async () => {
      const repo = fixtureRepo(join(REPO_ROOT, "examples/conformance/reference-unit"));
      const marker = process.env[NESTED_TEST_MARKER];
      delete process.env[NESTED_TEST_MARKER];
      try {
        const config = join(repo.root, "agentic.config.yaml");
        writeFileSync(config, readFileSync(config, "utf8")
          // The reference unit carries no criteria: an inspector would draft them and wait for a person to approve (ADR-083), which
          // is policy, not what this proves. The inspector's own session in the sandbox is proven by the floor's runs.
          .replace("harness: none", `harness: ${agent.harness}\n  runner: docker${agent.model ? `\n  models:\n    ${agent.harness}:\n      model: ${agent.model}` : ""}\n  stations:\n    schema_version: 1\n    inspector: { harness: none }`)
          .concat(`runner:\n  docker:\n    image: "${IMAGE}"\n    proxy_image: "${IMAGE}"\n    egress: ["*"]\n`));
        // The agent's key, saved as Settings saves it, sealed under a key of this run's own.
        process.env["TERA_CREDENTIALS_KEY"] = randomBytes(32).toString("base64");
        saveCredential(repo.root, agent.harness, { kind: agent.kind, values: { [agent.key]: process.env[agent.key]! }, saved_at: new Date().toISOString(), saved_by: "full-strength test" });
        const workflow = join(repo.root, "WORKFLOW.md");
        const block = `agent:\n  commands:\n    ${agent.harness}: ${agent.command}\n  read_timeout_ms: ${HANDSHAKE_TIMEOUT_MS}\n`;
        const text = readFileSync(workflow, "utf8");
        writeFileSync(workflow, /^agent:\n/m.test(text) ? text.replace(/^agent:\n(?: {2}.*\n)+/m, block) : text.replace(/^---\n/, `---\n${block}`));
        for (const args of [["add", "-A"], ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-q", "-m", `run with ${agent.harness} in a sandbox`]]) assert.equal(spawnSync("git", args, { cwd: repo.root }).status, 0);

        const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
        assert.equal(dispatched.length, 1, JSON.stringify(dispatched));
        assert.equal(dispatched[0]!.kind, "verifying", `${JSON.stringify(dispatched[0])}; halt log: ${haltLogCodes(repo.root).join(", ")}`);

        const branch = unitBranch("CONF-1");
        const judged = join(repo.root, "..", `${basename(repo.root)}-judged`);
        assert.equal(spawnSync("git", ["worktree", "add", "-q", "--detach", judged, branch], { cwd: repo.root }).status, 0);
        try {
          const tests = spawnSync("node", ["--test"], { cwd: judged, encoding: "utf8" });
          assert.ok(tests.status === 0 && /^# pass 3$/m.test(tests.stdout) && /^# fail 0$/m.test(tests.stdout), "the repository's own tests are green on the agent's branch");
        } finally {
          spawnSync("git", ["worktree", "remove", "--force", judged], { cwd: repo.root });
        }
        const runs = join(runtimeDir(repo.root), "runs");
        const events = readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")));
        assert.ok(events.some((e) => e.type === "certify.decided" && (e.payload as { verdict?: string }).verdict === "CERTIFIED"), "certified");
        const transcript = attemptFiles(repo.root, "transcript").join("\n");
        assert.match(transcript, agent.fullStrength, "the agent's own autonomous mode");
        assert.doesNotMatch(transcript, /-> (cancelled|decline)/, "nothing the agent asked was refused: the sandbox is the boundary");
        const provenance = attemptFiles(repo.root, "provenance").join("\n");
        assert.match(provenance, /agent_settings"?:\s*"?repository/, "the repository's own settings, in the sandbox");
        assert.match(provenance, /isolation"?:\s*"?container/, "recorded as run in a container");
      } finally {
        if (marker !== undefined) process.env[NESTED_TEST_MARKER] = marker;
        delete process.env["TERA_CREDENTIALS_KEY"];
        if (process.env["TERA_FULL_STRENGTH_KEEP"] === "1") process.stdout.write(`kept ${agent.name} run at ${repo.root}\n`);
        else repo.cleanup();
      }
    });
  }
});
