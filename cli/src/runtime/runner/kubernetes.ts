// The Kubernetes runner (FR-RUNNER-01..02, ADR-057, design.md §11.7).
// Each unit gets one pod from an image pinned by digest (built from
// factory/runner/kubernetes/Dockerfile: node, git and the pinned CLI), with no
// service-account token, no host volumes, no service links, a non-root user,
// a read-only root filesystem, no capabilities, and a NetworkPolicy that
// allows egress only to the CIDRs policy lists (none: no network at all).
// Agent credentials come only from the Secret policy names. The loop streams
// the unit's workspace into the pod for each session or gate
// (`kubectl exec -i`) and reads back `terafactory session`'s result and patch
// — the cluster needs no access to the repository. What the runner cannot
// honour (no cluster access, an unpinned image, a pod that will not start) is
// RunnerUnsupportedError: the unit HALTs runner_policy_unsupported.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";

import type { RunnerConfig } from "../../config/config-loader.ts";
import type { ShellRun } from "../../evidence/command-gate.ts";
import { AttemptStoppedError, UnknownSessionError, type HarnessClient } from "../../harness/harness-client.ts";
import type { HarnessClientResult } from "../../types/generated/harness-result.ts";
import { redactText } from "../../harness/redaction.ts";
import { localRunner, RunnerUnsupportedError, type Runner, type WorkspaceRef } from "./runner.ts";
import { MAX_WORKSPACE_BYTES, sessionFailure, sessionResultFrom, tarOf, untar, workspaceFiles } from "./remote-session.ts";

// kubectl calls that create, read or delete objects; a minute covers a slow API server.
const KUBECTL_TIMEOUT_MS = 60_000;
// How long a unit's pod may take to be scheduled, pull its image and start.
const POD_READY_TIMEOUT_S = 300;
// A pod lives at most a day: a session or gate never needs longer, and a pod the loop lost track of goes away by itself.
const POD_DEADLINE_S = 86_400;
// How long the network plugin may take to enforce a new pod's NetworkPolicy; it programs rules asynchronously.
const POLICY_ENFORCED_TIMEOUT_MS = 60_000;
const POLICY_PROBE_INTERVAL_MS = 2_000;
const PINNED = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
/** Tries the cluster's API server from inside the pod: a destination no runner policy allows, so reaching it means egress is not yet closed. */
const POLICY_PROBE = `node -e "const s=require('net').connect(+process.env.KUBERNETES_SERVICE_PORT,process.env.KUBERNETES_SERVICE_HOST);s.on('connect',()=>{console.log('open');process.exit(0)});s.on('error',()=>{console.log('closed');process.exit(0)});setTimeout(()=>{console.log('closed');process.exit(0)},1500)"`;
const BEGIN = "----TERA-RESULT----";
const END = "----TERA-END----";

/** Runs in the pod: unpack the workspace, run one agent session there, print its --out directory as a base64 tar. */
const SESSION_SCRIPT = `set -eu
d=$(mktemp -d); mkdir -p "$d/repo" "$d/out"
base64 -d | tar -xf - -C "$d/repo"
printf '%s' "$4" | base64 -d | gunzip > "$d/prompt.md"
cd "$d/repo"; git init -q; git add -A; git -c user.name=terafactory -c user.email=terafactory@localhost commit -qm workspace --allow-empty
terafactory session --unit "$1" --agent "$2" --prompt "$d/prompt.md" --out "$d/out" --policy-digest "$3" 1>&2
echo ${BEGIN}; tar -cf - -C "$d/out" . | base64; echo ${END}
rm -rf "$d"`;

/** Runs in the pod: unpack the gate's directory, run its command, print the exit code and output as a base64 tar. */
const EXEC_SCRIPT = `d=$(mktemp -d); mkdir -p "$d/repo"
base64 -d | tar -xf - -C "$d/repo"
cd "$d/repo"; sh -c "$1" > "$d/output" 2>&1; echo $? > "$d/exit_code"
echo ${BEGIN}; tar -cf - -C "$d" output exit_code | base64; echo ${END}
rm -rf "$d"`;

export interface KubernetesOptions {
  readonly kubectl?: string;
  /** A session's time limit (factory.timeout_minutes). */
  readonly turnTimeoutMs?: number;
  /** How long to wait for the NetworkPolicy to be enforced (tests shorten it). */
  readonly policyTimeoutMs?: number;
}

/** A DNS-1123 label for a unit's objects. */
function objectName(ws: Pick<WorkspaceRef, "path">): string {
  return `tera-${basename(ws.path).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 63).replace(/-+$/, "");
}

export function kubernetesRunner(repoRoot: string, policy: RunnerConfig, env: NodeJS.ProcessEnv = process.env, o: KubernetesOptions = {}): Runner {
  const k = policy.kubernetes;
  const image = k.image;
  if (!image || !PINNED.test(image)) throw new RunnerUnsupportedError("kubernetes", `runner.kubernetes.image must be pinned by digest (name@sha256:<digest>), not ${image ?? "unset"}`);
  const base = [...(k.context ? ["--context", k.context] : []), "--namespace", k.namespace];
  const kubectl = (args: readonly string[], input?: string): { ok: boolean; out: string } => {
    const r = spawnSync(o.kubectl ?? "kubectl", [...base, ...args], { env, encoding: "utf8", timeout: KUBECTL_TIMEOUT_MS, ...(input !== undefined ? { input } : {}) });
    return { ok: r.status === 0 && !r.error, out: r.status === 0 ? r.stdout : `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim() };
  };
  for (const [verb, what] of [["create", "pods"], ["create", "pods/exec"], ["create", "networkpolicies"]] as const) {
    const can = kubectl(["auth", "can-i", verb, what]);
    if (!can.ok || can.out.trim() !== "yes") throw new RunnerUnsupportedError("kubernetes", `this loop may not ${verb} ${what} in namespace ${k.namespace} (${can.out.split("\n")[0] || "no answer"})`);
  }
  const local = localRunner(repoRoot);
  const labels = (name: string) => ({ "app.kubernetes.io/managed-by": "terafactory", "tera.unit": name });

  const podManifest = (name: string) => ({
    apiVersion: "v1", kind: "Pod", metadata: { name, labels: labels(name) },
    spec: {
      restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false, activeDeadlineSeconds: POD_DEADLINE_S,
      securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
      containers: [{
        name: "session", image, command: ["sh", "-c", "trap 'exit 0' TERM; sleep infinity & wait"],
        securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
        env: [{ name: "HOME", value: "/home/node" }, { name: "TMPDIR", value: "/tmp" }],
        ...(k.env_secret ? { envFrom: [{ secretRef: { name: k.env_secret } }] } : {}),
        volumeMounts: [{ name: "tmp", mountPath: "/tmp" }, { name: "home", mountPath: "/home/node" }],
        ...(k.cpu || k.memory ? { resources: { limits: { ...(k.cpu ? { cpu: k.cpu } : {}), ...(k.memory ? { memory: k.memory } : {}) } } } : {}),
      }],
      volumes: [{ name: "tmp", emptyDir: {} }, { name: "home", emptyDir: {} }],
    },
  });
  const policyManifest = (name: string) => ({
    apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, labels: labels(name) },
    spec: {
      podSelector: { matchLabels: { "tera.unit": name } }, policyTypes: ["Ingress", "Egress"], ingress: [],
      // No CIDRs: no egress at all. With CIDRs: those, and cluster DNS so hostnames resolve to them.
      egress: k.egress_cidrs.length === 0 ? [] : [
        { to: k.egress_cidrs.map((cidr) => ({ ipBlock: { cidr } })) },
        { to: [{ namespaceSelector: {}, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }], ports: [{ protocol: "UDP", port: 53 }, { protocol: "TCP", port: 53 }] },
      ],
    },
  });

  /** The unit's pod, started fresh when it is missing (a timed-out session's pod is removed). */
  const ensurePod = (name: string): void => {
    if (kubectl(["get", "pod", name, "-o", "name"]).ok) return;
    const applied = kubectl(["apply", "-f", "-"], JSON.stringify({ apiVersion: "v1", kind: "List", items: [policyManifest(name), podManifest(name)] }));
    if (!applied.ok) throw new RunnerUnsupportedError("kubernetes", `creating the unit's pod failed: ${applied.out.split("\n")[0]}`);
    const ready = kubectl(["wait", "--for=condition=Ready", `pod/${name}`, `--timeout=${POD_READY_TIMEOUT_S}s`]);
    if (!ready.ok) throw new RunnerUnsupportedError("kubernetes", `the unit's pod did not start: ${ready.out.split("\n")[0]}`);
    // The network plugin enforces a new pod's policy asynchronously: no session starts until egress is shut (contract rule 4).
    for (const until = Date.now() + (o.policyTimeoutMs ?? POLICY_ENFORCED_TIMEOUT_MS); ;) {
      if (kubectl(["exec", name, "--", "sh", "-c", POLICY_PROBE]).out.trim() === "closed") return;
      if (Date.now() >= until) {
        removeAll(name);
        throw new RunnerUnsupportedError("kubernetes", `the cluster does not enforce the unit's NetworkPolicy (its pod still reaches the API server after ${(o.policyTimeoutMs ?? POLICY_ENFORCED_TIMEOUT_MS) / 1000}s); use a network plugin that enforces NetworkPolicy`);
      }
      spawnSync("sleep", [String(POLICY_PROBE_INTERVAL_MS / 1000)]);
    }
  };
  const removeAll = (name: string): void => {
    // Waits until they are gone: a unit's pod never outlives its pass (contract rule 3).
    kubectl(["delete", "pod,networkpolicy", "-l", `tera.unit=${name}`, "--ignore-not-found", "--grace-period=0", "--wait=true", `--timeout=${POD_READY_TIMEOUT_S}s`]);
  };

  /** One script in the unit's pod with the workspace on stdin; the result tar it printed, unpacked into a new directory. */
  const inPod = (name: string, script: string, args: readonly string[], workspace: Buffer, limitMs: number, signal?: AbortSignal): Promise<{ readonly dir: string } | { readonly timedOut: true }> => {
    ensurePod(name);
    return new Promise((resolve, reject) => {
      const child = spawn(o.kubectl ?? "kubectl", [...base, "exec", "-i", name, "--", "sh", "-c", script, "sh", ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let size = 0;
      let stopped: "timeout" | "abort" | null = null;
      const end = (why: "timeout" | "abort") => {
        stopped = why;
        child.kill("SIGKILL");
        // What ran in the pod may still be running; the pod goes, and the next session starts a fresh one.
        kubectl(["delete", "pod", name, "--grace-period=0", "--wait=false", "--ignore-not-found"]);
      };
      const timer = setTimeout(() => end("timeout"), limitMs);
      const onAbort = () => end("abort");
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (c: Buffer) => {
        if (size < MAX_WORKSPACE_BYTES) chunks.push(c);
        size += c.length;
      });
      let stderr = "";
      child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString()).slice(-4000)));
      child.on("error", (err) => reject(sessionFailure(`kubectl exec failed: ${err.message}`)));
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (stopped === "abort") return reject(new AttemptStoppedError());
        if (stopped === "timeout") return resolve({ timedOut: true });
        const text = Buffer.concat(chunks).toString("utf8");
        const from = text.indexOf(BEGIN);
        const to = text.indexOf(END, from);
        if (code !== 0 || from < 0 || to < 0) return reject(sessionFailure(`the session in pod ${name} ended ${code ?? "without a code"}: ${redactText(stderr.trim().split("\n").filter((l) => l.trim() !== "").slice(-12).join(" | "))}`));
        const dir = mkdtempSync(join(tmpdir(), "tera-k8s-"));
        try {
          untar(Buffer.from(text.slice(from + BEGIN.length, to).replace(/\s+/g, ""), "base64"), dir);
          resolve({ dir });
        } catch (err) {
          rmSync(dir, { recursive: true, force: true });
          reject(err);
        }
      });
      // The script decodes it: base64 keeps the stream safe through any exec transport.
      child.stdin.end(workspace.toString("base64"));
    });
  };

  return {
    kind: "kubernetes",
    prepare(unitId, baseRef, branch, continuing) {
      const w = local.prepare(unitId, baseRef, branch, continuing);
      const ws: WorkspaceRef = { ...w, kind: "kubernetes", id: objectName(w), image };
      removeAll(ws.id);
      try {
        ensurePod(ws.id);
      } catch (err) {
        removeAll(ws.id);
        local.destroy(ws);
        throw err;
      }
      return ws;
    },
    launch: (_ws, command) => command,
    client(ws, agent): HarnessClient {
      const sessions = new Map<string, { readonly unitId: string; readonly worktree: string; readonly digest: string }>();
      const session = async (unitId: string, worktree: string, promptPath: string, digest: string, signal?: AbortSignal): Promise<HarnessClientResult> => {
        const started = Date.now();
        const prompt = gzipSync(readFileSync(promptPath)).toString("base64");
        const run = await inPod(ws.id, SESSION_SCRIPT, [unitId, agent, digest, prompt], tarOf(worktree, workspaceFiles(worktree, "all")), o.turnTimeoutMs ?? POD_DEADLINE_S * 1000, signal);
        if ("timedOut" in run) return { exit_code: null, terminal_state: "timed_out", session_id: `k8s-${unitId}`, cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, duration_ms: Date.now() - started, files_written: [] };
        try {
          const result = sessionResultFrom(run.dir, worktree, promptPath, `pod ${ws.id}`);
          sessions.set(result.session_id, { unitId, worktree, digest });
          return { ...result, duration_ms: Date.now() - started };
        } finally {
          rmSync(run.dir, { recursive: true, force: true });
        }
      };
      return {
        run: (unitId, worktree, promptPath, digest, signal) => session(unitId, worktree, promptPath, digest, signal),
        // Each session starts from the workspace as the loop left it, with the retry prompt.
        resume: async (sessionId, promptPath, signal) => {
          const s = sessions.get(sessionId);
          if (!s) throw new UnknownSessionError(sessionId);
          return session(s.unitId, s.worktree, promptPath, s.digest, signal);
        },
        stop: async () => {
          kubectl(["delete", "pod", ws.id, "--grace-period=0", "--wait=false", "--ignore-not-found"]);
        },
        events: async function* () {},
      };
    },
    async exec(ws, command, cwd, timeoutMs) {
      const run = await inPod(ws.id, EXEC_SCRIPT, [command], tarOf(cwd, workspaceFiles(cwd, "all")), timeoutMs);
      if ("timedOut" in run) return { exitCode: null, timedOut: true, output: "" } satisfies ShellRun;
      try {
        return { exitCode: Number(readFileSync(join(run.dir, "exit_code"), "utf8").trim()), timedOut: false, output: readFileSync(join(run.dir, "output"), "utf8") } satisfies ShellRun;
      } finally {
        rmSync(run.dir, { recursive: true, force: true });
      }
    },
    collect: (ws) => local.collect(ws),
    destroy(ws) {
      removeAll(ws.id);
      local.destroy(ws);
    },
  };
}
