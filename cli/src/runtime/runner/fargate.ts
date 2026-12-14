// The Fargate runner (FR-RUNNER-01..02, ADR-057, design.md §11.7).
// Each session or gate is one ECS task on Fargate from a task definition
// pinned to a revision whose container image is pinned by digest (built from
// factory/runner/kubernetes/Dockerfile with AWS_CLI=true). Tasks run in the
// policy's private subnets with no public IP, behind security groups that may
// not allow unrestricted egress; they reach nothing on this machine, and their
// credentials are the task's own role and whatever secrets the task
// definition references — never values from the loop. The workspace goes to
// the task, and `terafactory session`'s result comes back, through the
// policy's S3 bucket. What the runner cannot honour (no credentials, an
// unpinned revision or image, open egress) is RunnerUnsupportedError: the
// unit HALTs runner_policy_unsupported.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type { RunnerConfig } from "../../config/config-loader.ts";
import type { ShellRun } from "../../evidence/command-gate.ts";
import { AttemptStoppedError, UnknownSessionError, type HarnessClient } from "../../harness/harness-client.ts";
import { redactText } from "../../harness/redaction.ts";
import type { HarnessClientResult } from "../../types/generated/harness-result.ts";
import { newUlid } from "../ulid.ts";
import { localRunner, RunnerUnsupportedError, type Runner, type WorkspaceRef } from "./runner.ts";
import { MAX_WORKSPACE_BYTES, sessionFailure, sessionResultFrom, tarOf, untar, workspaceFiles } from "./remote-session.ts";

// aws calls that read, start or stop something; a minute covers a slow API.
const AWS_TIMEOUT_MS = 60_000;
// How often a running task is checked; tasks take minutes to start and run.
const DEFAULT_POLL_MS = 10_000;
const PINNED = /^[^\s@]+@sha256:[0-9a-f]{64}$/;

/** Runs in the task: fetch the workspace, run the session (or the gate's command), put the result back. */
const TASK_SCRIPT = `set -eu
d=$(mktemp -d); mkdir -p "$d/repo" "$d/out"
aws s3 cp "$TERA_IN" - | tar -xf - -C "$d/repo"
cd "$d/repo"
if [ "$TERA_MODE" = session ]; then
  aws s3 cp "$TERA_PROMPT" "$d/prompt.md"
  git init -q; git add -A; git -c user.name=terafactory -c user.email=terafactory@localhost commit -qm workspace --allow-empty
  terafactory session --unit "$TERA_UNIT" --agent "$TERA_AGENT" --prompt "$d/prompt.md" --out "$d/out" --policy-digest "$TERA_POLICY_DIGEST" 1>&2
else
  set +e; sh -c "$TERA_COMMAND" > "$d/out/output" 2>&1; echo $? > "$d/out/exit_code"; set -e
fi
tar -cf - -C "$d/out" . | aws s3 cp - "$TERA_OUT"`;

export interface FargateOptions {
  readonly aws?: string;
  readonly turnTimeoutMs?: number;
  readonly pollMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function fargateRunner(repoRoot: string, policy: RunnerConfig, env: NodeJS.ProcessEnv = process.env, o: FargateOptions = {}): Runner {
  const f = policy.fargate;
  const missing = (["cluster", "task_definition", "container", "bucket"] as const).filter((k) => !f[k]);
  if (missing.length > 0 || f.subnets.length === 0 || f.security_groups.length === 0) {
    throw new RunnerUnsupportedError("fargate", `runner.fargate needs ${[...missing, ...(f.subnets.length === 0 ? ["subnets"] : []), ...(f.security_groups.length === 0 ? ["security_groups"] : [])].join(", ")}`);
  }
  if (!/:[0-9]+$/.test(f.task_definition!)) throw new RunnerUnsupportedError("fargate", `runner.fargate.task_definition must name a revision (family:revision), not ${f.task_definition}`);
  const base = [...(f.region ? ["--region", f.region] : []), ...(f.profile ? ["--profile", f.profile] : []), "--output", "json"];
  const aws = (args: readonly string[], input?: Buffer): { ok: boolean; out: string; bytes: Buffer } => {
    const r = spawnSync(o.aws ?? "aws", [...base, ...args], { env, timeout: AWS_TIMEOUT_MS, maxBuffer: MAX_WORKSPACE_BYTES, ...(input !== undefined ? { input } : {}) });
    return { ok: r.status === 0 && !r.error, out: r.status === 0 ? r.stdout.toString("utf8") : `${r.stderr?.toString() ?? ""}${r.error?.message ?? ""}`.trim(), bytes: r.stdout ?? Buffer.alloc(0) };
  };
  const json = <T>(args: readonly string[], why: string): T => {
    const r = aws(args);
    if (!r.ok) throw new RunnerUnsupportedError("fargate", `${why}: ${redactText(r.out.split("\n")[0] ?? "")}`);
    return JSON.parse(r.out) as T;
  };
  json(["sts", "get-caller-identity"], "no AWS credentials this loop can use");
  const td = json<{ taskDefinition: { requiresCompatibilities?: string[]; networkMode?: string; taskRoleArn?: string; containerDefinitions: { name: string; image: string }[] } }>(
    ["ecs", "describe-task-definition", "--task-definition", f.task_definition!], `reading task definition ${f.task_definition}`).taskDefinition;
  const container = td.containerDefinitions.find((c) => c.name === f.container);
  if (!container) throw new RunnerUnsupportedError("fargate", `task definition ${f.task_definition} has no container ${f.container}`);
  if (!PINNED.test(container.image)) throw new RunnerUnsupportedError("fargate", `container ${f.container} must run an image pinned by digest, not ${container.image}`);
  if (!td.requiresCompatibilities?.includes("FARGATE") || td.networkMode !== "awsvpc") throw new RunnerUnsupportedError("fargate", `task definition ${f.task_definition} is not a Fargate (awsvpc) task`);
  if (!td.taskRoleArn) throw new RunnerUnsupportedError("fargate", `task definition ${f.task_definition} has no task role to read and write the bucket with`);
  const groups = json<{ SecurityGroups: { GroupId: string; IpPermissionsEgress: { IpProtocol: string; IpRanges?: { CidrIp: string }[]; Ipv6Ranges?: { CidrIpv6: string }[] }[] }[] }>(
    ["ec2", "describe-security-groups", "--group-ids", ...f.security_groups], "reading the security groups").SecurityGroups;
  const open = groups.filter((g) => g.IpPermissionsEgress.some((p) => p.IpProtocol === "-1" && ((p.IpRanges ?? []).some((r) => r.CidrIp === "0.0.0.0/0") || (p.Ipv6Ranges ?? []).some((r) => r.CidrIpv6 === "::/0"))));
  if (open.length > 0) throw new RunnerUnsupportedError("fargate", `security group ${open.map((g) => g.GroupId).join(", ")} allows all egress; list only what sessions may reach`);

  const local = localRunner(repoRoot);
  const pollMs = o.pollMs ?? DEFAULT_POLL_MS;
  const active = new Map<string, string>();
  const s3 = (ws: WorkspaceRef, key: string) => `s3://${f.bucket}/${f.prefix}/${ws.id}/${key}`;

  /** One task with the workspace put in the bucket; the result tar it wrote, unpacked. */
  const task = async (ws: WorkspaceRef, mode: "session" | "exec", workspace: Buffer, environment: Readonly<Record<string, string>>, limitMs: number, signal?: AbortSignal, prompt?: Buffer): Promise<{ readonly dir: string } | { readonly timedOut: true }> => {
    const request = newUlid();
    const put = (key: string, bytes: Buffer) => {
      const r = aws(["s3", "cp", "-", s3(ws, `${request}/${key}`)], bytes);
      if (!r.ok) throw sessionFailure(`putting the ${key} in s3://${f.bucket} failed: ${r.out.split("\n")[0]}`);
    };
    try {
      put("in.tar", workspace);
      if (prompt) put("prompt.md", prompt);
      const env2 = { TERA_MODE: mode, TERA_IN: s3(ws, `${request}/in.tar`), TERA_OUT: s3(ws, `${request}/out.tar`), ...(prompt ? { TERA_PROMPT: s3(ws, `${request}/prompt.md`) } : {}), ...environment };
      const started = aws(["ecs", "run-task", "--cluster", f.cluster!, "--task-definition", f.task_definition!, "--launch-type", "FARGATE", "--count", "1", "--started-by", "terafactory",
        "--network-configuration", JSON.stringify({ awsvpcConfiguration: { subnets: f.subnets, securityGroups: f.security_groups, assignPublicIp: "DISABLED" } }),
        "--overrides", JSON.stringify({ containerOverrides: [{ name: f.container, command: ["sh", "-c", TASK_SCRIPT], environment: Object.entries(env2).map(([name, value]) => ({ name, value })) }] }),
        "--tags", `key=tera.unit,value=${ws.id}`]);
      const arn = started.ok ? (JSON.parse(started.out) as { tasks?: { taskArn: string }[] }).tasks?.[0]?.taskArn : undefined;
      if (!arn) throw sessionFailure(`starting the Fargate task failed: ${redactText(started.out.split("\n")[0] ?? "")}`);
      active.set(ws.id, arn);
      let exitCode: number | null | undefined;
      for (const until = Date.now() + limitMs; ;) {
        if (signal?.aborted) {
          aws(["ecs", "stop-task", "--cluster", f.cluster!, "--task", arn, "--reason", "stopped by terafactory"]);
          throw new AttemptStoppedError();
        }
        const seen = aws(["ecs", "describe-tasks", "--cluster", f.cluster!, "--tasks", arn]);
        const t = seen.ok ? (JSON.parse(seen.out) as { tasks: { lastStatus: string; stoppedReason?: string; containers: { name: string; exitCode?: number }[] }[] }).tasks[0] : undefined;
        if (t?.lastStatus === "STOPPED") {
          exitCode = t.containers.find((c) => c.name === f.container)?.exitCode ?? null;
          if (exitCode !== 0) throw sessionFailure(`the Fargate task stopped ${exitCode ?? "without an exit code"}${t.stoppedReason ? `: ${t.stoppedReason}` : ""}`);
          break;
        }
        if (Date.now() >= until) {
          aws(["ecs", "stop-task", "--cluster", f.cluster!, "--task", arn, "--reason", "terafactory time limit"]);
          return { timedOut: true };
        }
        await sleep(pollMs);
      }
      const got = aws(["s3", "cp", s3(ws, `${request}/out.tar`), "-"]);
      if (!got.ok) throw sessionFailure(`reading the task's result failed: ${got.out.split("\n")[0]}`);
      const dir = mkdtempSync(join(tmpdir(), "tera-fargate-"));
      try {
        untar(got.bytes, dir);
      } catch (err) {
        rmSync(dir, { recursive: true, force: true });
        throw err;
      }
      return { dir };
    } finally {
      active.delete(ws.id);
      aws(["s3", "rm", "--recursive", s3(ws, `${request}/`)]);
    }
  };

  return {
    kind: "fargate",
    prepare(unitId, baseRef, branch, continuing) {
      const w = local.prepare(unitId, baseRef, branch, continuing);
      return { ...w, kind: "fargate", id: `tera-${basename(w.path).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`, image: container.image };
    },
    launch: (_ws, command) => command,
    client(ws, agent): HarnessClient {
      const sessions = new Map<string, { readonly unitId: string; readonly worktree: string; readonly digest: string }>();
      const session = async (unitId: string, worktree: string, promptPath: string, digest: string, signal?: AbortSignal): Promise<HarnessClientResult> => {
        const started = Date.now();
        const run = await task(ws, "session", tarOf(worktree, workspaceFiles(worktree, "all")), { TERA_UNIT: unitId, TERA_AGENT: agent, TERA_POLICY_DIGEST: digest }, o.turnTimeoutMs ?? Number.MAX_SAFE_INTEGER, signal, readFileSync(promptPath));
        if ("timedOut" in run) return { exit_code: null, terminal_state: "timed_out", session_id: `fargate-${unitId}`, cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, duration_ms: Date.now() - started, files_written: [] };
        try {
          const result = sessionResultFrom(run.dir, worktree, promptPath, "the Fargate task");
          sessions.set(result.session_id, { unitId, worktree, digest });
          return { ...result, duration_ms: Date.now() - started };
        } finally {
          rmSync(run.dir, { recursive: true, force: true });
        }
      };
      return {
        run: (unitId, worktree, promptPath, digest, signal) => session(unitId, worktree, promptPath, digest, signal),
        resume: async (sessionId, promptPath, signal) => {
          const s = sessions.get(sessionId);
          if (!s) throw new UnknownSessionError(sessionId);
          return session(s.unitId, s.worktree, promptPath, s.digest, signal);
        },
        stop: async () => {
          const arn = active.get(ws.id);
          if (arn) aws(["ecs", "stop-task", "--cluster", f.cluster!, "--task", arn, "--reason", "stopped by terafactory"]);
        },
        events: async function* () {},
      };
    },
    async exec(ws, command, cwd, timeoutMs) {
      const run = await task(ws, "exec", tarOf(cwd, workspaceFiles(cwd, "all")), { TERA_COMMAND: command }, timeoutMs);
      if ("timedOut" in run) return { exitCode: null, timedOut: true, output: "" } satisfies ShellRun;
      try {
        return { exitCode: Number(readFileSync(join(run.dir, "exit_code"), "utf8").trim()), timedOut: false, output: readFileSync(join(run.dir, "output"), "utf8") } satisfies ShellRun;
      } finally {
        rmSync(run.dir, { recursive: true, force: true });
      }
    },
    collect: (ws) => local.collect(ws),
    destroy(ws) {
      const arn = active.get(ws.id);
      if (arn) aws(["ecs", "stop-task", "--cluster", f.cluster!, "--task", arn, "--reason", "unit ended"]);
      aws(["s3", "rm", "--recursive", `s3://${f.bucket}/${f.prefix}/${ws.id}/`]);
      local.destroy(ws);
    },
  };
}
