// What a Team Server reports about itself (design.md §11.10): the
// floor, the line, the agent CLIs and their versions, and the sandbox
// runtime. `/healthz` answers liveness to anyone who reaches the floor (the
// container's health check, the proxy); `/api/health` gives the detail to
// a signed-in person.

import { readLine, lineStopped } from "../loop/line.ts";
import { agentReadiness, type AgentReadiness } from "../harness/readiness.ts";
import { dockerDaemon } from "../runtime/runner/docker.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import { SETTINGS_AGENTS } from "../services/settings.ts";

export interface ServerHealth {
  readonly schema_version: 1;
  /** The floor answers and the line is running or deliberately stopped. */
  readonly ok: boolean;
  readonly checked_at: string;
  readonly floor: { readonly ok: true; readonly version: string };
  readonly line: { readonly state: "running" | "paused" | "stopped_by_person" | "not_running"; readonly pid?: number; readonly version?: string };
  readonly agents: readonly { readonly agent: string; readonly installed: boolean; readonly version?: string; readonly ready: boolean; readonly fix?: string }[];
  readonly sandbox: { readonly runtime: "docker"; readonly ok: boolean; readonly version?: string; readonly detail?: string };
}

export interface HealthProbes {
  readonly agent: (agent: string) => AgentReadiness;
  readonly docker: () => ReturnType<typeof dockerDaemon>;
}

const DEFAULT_PROBES: HealthProbes = { agent: (a) => agentReadiness(a), docker: () => dockerDaemon() };

export function serverHealth(consumerRoot: string, now: Date, probes: HealthProbes = DEFAULT_PROBES): ServerHealth {
  const running = readLine(consumerRoot);
  const line: ServerHealth["line"] = running
    ? { state: running.state === "paused" ? "paused" : "running", pid: running.pid, ...(running.version ? { version: running.version } : {}) }
    : { state: lineStopped(consumerRoot) ? "stopped_by_person" : "not_running" };
  const agents = SETTINGS_AGENTS.map((a) => {
    const r = probes.agent(a);
    return { agent: a, installed: r.installed, ...(r.version ? { version: r.version } : {}), ready: r.ready, ...(r.fix ? { fix: r.fix } : {}) };
  });
  const d = probes.docker();
  const sandbox: ServerHealth["sandbox"] = d.ok ? { runtime: "docker", ok: true, version: d.version } : { runtime: "docker", ok: false, detail: d.detail };
  return {
    schema_version: 1,
    ok: line.state !== "not_running",
    checked_at: now.toISOString(),
    floor: { ok: true, version: terafactoryVersion() },
    line,
    agents,
    sandbox,
  };
}

// The probes start the agents' and Docker's CLIs; a page polling health must not start them on every request.
const PROBE_CACHE_MS = 60_000;

/** The probes, each answer reused for a minute; the line is read fresh on every call. */
export function cachedProbes(probes: HealthProbes = DEFAULT_PROBES, clock: () => number = Date.now): HealthProbes {
  const agents = new Map<string, { readonly at: number; readonly value: AgentReadiness }>();
  let docker: { readonly at: number; readonly value: ReturnType<typeof dockerDaemon> } | undefined;
  return {
    agent: (a) => {
      const hit = agents.get(a);
      if (hit && clock() - hit.at < PROBE_CACHE_MS) return hit.value;
      const value = probes.agent(a);
      agents.set(a, { at: clock(), value });
      return value;
    },
    docker: () => {
      if (docker && clock() - docker.at < PROBE_CACHE_MS) return docker.value;
      docker = { at: clock(), value: probes.docker() };
      return docker.value;
    },
  };
}
