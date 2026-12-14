// The isolation level a session runs under (ADR-092): what stands
// between the agent and the host, derived from the runner and, for a container
// runner, its runtime. Provenance records it; Settings says it in words.

import type { IsolationLevel } from "../../types/generated/vocabulary.ts";
import type { RunnerKind } from "./runner.ts";

// The session runs on this machine as the operator: nothing but the permission tiers stands in the way.
const NO_SANDBOX: ReadonlySet<RunnerKind> = new Set(["local"]);
// Each GitHub Actions job is an ephemeral VM, and Fargate tasks run in Firecracker micro-VMs.
const VM_RUNNERS: ReadonlySet<RunnerKind> = new Set(["github-actions", "fargate"]);
// gVisor's runtime puts a user-space kernel between the container and the host.
const GVISOR_RUNTIMES: ReadonlySet<string> = new Set(["runsc"]);
// Kata and Firecracker runtimes give each container its own guest kernel in a VM (io.containerd.kata.v2, kata-fc, ...).
const VM_RUNTIME_MARKERS: readonly string[] = ["kata", "firecracker"];

/** The isolation level of a session on runner `kind` whose containers run under `containerRuntime`; any other runtime (runc, crun, sysbox-runc, unset) shares the host's kernel. */
export function isolationOf(kind: RunnerKind, containerRuntime?: string): IsolationLevel {
  if (NO_SANDBOX.has(kind)) return "none";
  if (VM_RUNNERS.has(kind)) return "vm";
  const runtime = containerRuntime?.toLowerCase();
  if (runtime && GVISOR_RUNTIMES.has(runtime)) return "gvisor";
  if (runtime && VM_RUNTIME_MARKERS.some((m) => runtime.includes(m))) return "vm";
  return "container";
}

const ISOLATION_WORDS: Readonly<Record<IsolationLevel, string>> = {
  none: "on this machine, under the permission tiers, with no sandbox",
  container: "each in its own container, which shares the host's kernel",
  gvisor: "each in its own gVisor sandbox: a user-space kernel between the agent and the host",
  vm: "each in its own virtual machine, with a kernel of its own",
};

/** Where sessions at `level` run, in plain words that follow "Sessions run" on the floor. */
export function isolationWords(level: IsolationLevel): string {
  return ISOLATION_WORDS[level];
}
