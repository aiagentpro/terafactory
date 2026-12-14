// The services a check needs, started from the CI's own declaration (
// AC2, ADR-066 D7): a need that names its CI image is run with Docker for that
// check alone, fresh, with the service's plain
// environment, labelled with its unit, and removed after it. On this machine
// it is published on the need's own port on loopback, so the check's commands
// and files reach it as the CI declares; checks that need one port take turns
// (command-gate's lock). In a sandbox it joins the unit's own network by the
// need's host name. One that cannot start, or does not answer in time, stays
// unmet, so the check is INCONCLUSIVE environment_unavailable and
// the person is told which.

import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { runtimeArgs } from "./docker.ts";

import type { CheckNeed } from "../../config/config-loader.ts";

// Starting a container returns once it is created; a cold image pull can take a minute or two.
const DOCKER_RUN_TIMEOUT_MS = 300_000;
// Removing a container; a minute covers a cold daemon.
const DOCKER_RM_TIMEOUT_MS = 60_000;
// A database takes seconds to accept connections after its container starts; a minute is plenty.
export const SERVICE_READY_MS = 60_000;
// How often a started service is probed while it comes up.
const SERVICE_POLL_MS = 500;

/** Services started for one check; `stop` removes them whatever happened. */
export interface StartedServices {
  readonly started: readonly string[];
  readonly failed: readonly { readonly name: string; readonly detail: string }[];
  /** Each started need where it answers now: on loopback, at the port Docker chose for it. */
  readonly needs: readonly CheckNeed[];
  /** `env` with every address of a started need (host:port, localhost:port, 127.0.0.1:port) pointed at its own port. */
  env(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  stop(): void;
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `env` with each moved need's address rewritten to its new port, in every value that names it. */
export function pointedAt(env: NodeJS.ProcessEnv, moved: readonly { readonly from: CheckNeed; readonly port: number; readonly host?: string }[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const [k, v] of Object.entries(out)) {
    if (typeof v !== "string") continue;
    let next = v;
    for (const m of moved) {
      const hosts = [...new Set([m.from.host, "localhost", "127.0.0.1"])].map(escape).join("|");
      next = next.replace(new RegExp(`(?:${hosts}):${m.from.port}(?![0-9])`, "g"), `${m.host ?? "127.0.0.1"}:${m.port}`);
    }
    out[k] = next;
  }
  return out;
}

/** Starts what a check needs; `probe` answers which needs still do not answer. */
export interface ServiceProvider {
  start(needs: readonly CheckNeed[], probe: (needs: readonly CheckNeed[]) => Promise<CheckNeed[]>): Promise<StartedServices>;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

/** A service's name on a unit's network, for a need declared on loopback: the check reaches it as svc-<need>. */
const alias = (need: CheckNeed): string => `svc-${safe(need.name)}`;
/** The name of a service started for one role beside the checks' (the builder's, a holdout copy's): its own, so two never answer for one name. */
const roleAlias = (need: CheckNeed, role: string): string => `svc-${safe(need.name)}-${safe(role)}`;

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40) || "x";

// Asking the daemon its version; answers at once when it is up.
const DOCKER_PROBE_TIMEOUT_MS = 10_000;

/** Whether a Docker daemon answers here, so a need's CI image can be started for its check. */
export function dockerAvailable(docker = "docker", env: NodeJS.ProcessEnv = process.env): boolean {
  const r = spawnSync(docker, ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: DOCKER_PROBE_TIMEOUT_MS, env });
  return r.status === 0 && !r.error;
}

export interface DockerServicesOptions {
  readonly unitId: string;
  /** The unit's own Docker network, when its checks run in a sandbox: services join it by name instead of a loopback port. */
  readonly network?: string;
  /** The runtime the unit's containers run under; its services run under it too. */
  readonly runtime?: string;
  readonly docker?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly readyMs?: number;
  /**
   * Who the services are for, beside the checks' own on the same network (the builder's session, a holdout copy): each
   * of its services gets a name of its own and every address of it in the environment is pointed there.
   */
  readonly role?: string;
}

export function dockerServices(o: DockerServicesOptions): ServiceProvider {
  const docker = o.docker ?? "docker";
  const run = (args: readonly string[], timeout: number): { ok: boolean; out: string } => {
    const r = spawnSync(docker, args, { encoding: "utf8", timeout, env: o.env ?? process.env });
    return { ok: r.status === 0 && !r.error, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error?.message ?? ""}`.trim() };
  };
  let services = 0;
  return {
    async start(needs, probe) {
      const started: string[] = [];
      const failed: { name: string; detail: string }[] = [];
      const containers: string[] = [];
      const moved: { from: CheckNeed; port: number; host?: string }[] = [];
      for (const need of needs) {
        if (!need.image) continue;
        const inner = need.container_port ?? need.port;
        // The host name with the pid: two workers' containers both run as pid 7, and their tickets may share a key.
        const container = `tera-svc-${safe(o.unitId)}-${safe(need.name)}-${safe(hostname())}-${process.pid}-${++services}`;
        // In a sandbox the check reaches it by the need's own host name on the unit's network (a loopback name becomes svc-<need>).
        const name = o.network ? (o.role ? roleAlias(need, o.role) : LOOPBACK.has(need.host) ? alias(need) : need.host) : undefined;
        const r = run([
          "run", "-d", "--rm", "--name", container, "--label", `tera.unit=${o.unitId}`, "--label", "tera.service=1",
          "--label", `tera.pid=${process.pid}`, "--label", `tera.host=${hostname()}`,
          ...(o.network ? ["--network", o.network, "--network-alias", name!] : ["-p", `127.0.0.1:${need.port}:${inner}`]),
          ...runtimeArgs(o.runtime),
          ...Object.entries(need.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
          need.image,
        ], DOCKER_RUN_TIMEOUT_MS);
        if (!r.ok) {
          failed.push({ name: need.name, detail: `docker could not start ${need.image}: ${r.out.split("\n").at(-1) ?? "no answer"}` });
          continue;
        }
        containers.push(container);
        started.push(need.name);
        if (o.network) moved.push({ from: need, port: inner, host: name! });
      }
      const stop = (): void => {
        for (const c of containers) run(["rm", "-f", c], DOCKER_RM_TIMEOUT_MS);
      };
      const here = needs.filter((n) => started.includes(n.name)).map((n) => {
        const m = moved.find((x) => x.from.name === n.name);
        return m ? { ...n, host: m.host!, port: m.port } : n;
      });
      // Wait until what was started answers, or the time is up; the check's own probe then decides.
      const deadline = Date.now() + (o.readyMs ?? SERVICE_READY_MS);
      while (here.length > 0 && (await probe(here)).length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, SERVICE_POLL_MS));
      }
      // A role's services answer only to their own names, so every address of them is pointed there; the checks' keep a need's own host name.
      return { started, failed, needs: here, env: (env) => pointedAt(env, moved.filter((m) => o.role !== undefined || LOOPBACK.has(m.from.host))), stop };
    },
  };
}
