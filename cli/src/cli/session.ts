// `terafactory session` (FR-RUNNER-01, design.md §11.7): one agent
// session in the current checkout, for a runner whose job runs away from the
// loop (the GitHub Actions runner's workflow). It runs the named agent's
// client on the prompt exactly as the loop would, then writes what the loop
// needs to continue in `--out`: result.json (the harness result), transcript
// and change.patch (everything the agent changed, as a binary git diff). It
// commits and pushes nothing: the loop applies the patch and publishes.
//
//   terafactory session --unit <id> --agent <agent | agent@model:effort> --prompt <file> --out <dir> [--policy-digest <sha256:…>]
//
// Exit 0 when the session ran (its result says how it ended); 1 when it could
// not start; 64 on a usage error.

import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { AGENT_STDERR_FILE } from "../harness/agent-output.ts";

import { terafactoryRoot } from "../adapters/loader.ts";
import { loadConfig } from "../config/config-loader.ts";
import { builderStation, candidateStation, harnessFor, policyDigestOf } from "../loop/orchestrator.ts";
import { candidateAgent } from "../routing/candidate.ts";
import { loadWorkflow } from "../loop/workflow.ts";

const USAGE = "usage: terafactory session --unit <id> --agent <agent | agent@model:effort> --prompt <file> --out <dir> [--policy-digest <sha256:…>]\n";
const AGENTS: ReadonlySet<string> = new Set(["none", "codex", "claude-code", "cline", "opencode", "kimi-code", "dsh"]);
// A diff of everything one session changed; bounded like a gate's output so a runaway agent cannot exhaust the job.
const MAX_PATCH_BYTES = 64 * 1024 * 1024;

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function runSessionCommand(args: readonly string[], cwd: string = process.cwd()): Promise<number> {
  const unit = flag(args, "--unit");
  const agent = flag(args, "--agent");
  const prompt = flag(args, "--prompt");
  const out = flag(args, "--out");
  if (!unit || !agent || !AGENTS.has(candidateAgent(agent)) || !prompt || !out) {
    process.stderr.write(USAGE);
    return 64;
  }
  try {
    const config = await loadConfig(cwd, terafactoryRoot());
    const workflow = loadWorkflow(join(cwd, "WORKFLOW.md"));
    // A routed candidate brings its model and effort to the remote session too.
    const client = harnessFor(config, workflow, cwd, undefined, agent === "none" ? { ...builderStation(config), harness: "none" } : candidateStation(builderStation(config), agent));
    const result = await client.run(unit, cwd, resolve(prompt), flag(args, "--policy-digest") ?? policyDigestOf(config));
    mkdirSync(out, { recursive: true });
    if (result.transcript_path && existsSync(result.transcript_path)) copyFileSync(result.transcript_path, join(out, "transcript"));
    // The agent's own stderr travels back with the transcript.
    if (existsSync(join(dirname(resolve(prompt)), AGENT_STDERR_FILE))) copyFileSync(join(dirname(resolve(prompt)), AGENT_STDERR_FILE), join(out, AGENT_STDERR_FILE));
    writeFileSync(join(out, "result.json"), JSON.stringify({ ...result, transcript_path: undefined }, null, 2) + "\n");
    // Everything the agent changed, new files included, as the loop will commit it; the index is left as it was.
    spawnSync("git", ["add", "-A"], { cwd });
    const diff = spawnSync("git", ["diff", "--cached", "--binary", "HEAD"], { cwd, maxBuffer: MAX_PATCH_BYTES });
    spawnSync("git", ["reset", "-q"], { cwd });
    if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr.toString().trim()}`);
    writeFileSync(join(out, "change.patch"), diff.stdout);
    return 0;
  } catch (err) {
    process.stderr.write(`terafactory session: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
