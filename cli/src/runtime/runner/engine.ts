// A container engine for a ticket's tests (ADR-092 point 6): a
// project whose tests start containers (testcontainers, a compose file)
// gets a Docker engine of its own per ticket, in its own gVisor sandbox on
// the ticket's internal network, reached by the agent and the checks as
// DOCKER_HOST. Its pulls go through the ticket's egress proxy, it mounts the
// worktree read-only, and it is never the host's Docker. Proven on the
// platform's host: docs/benchmarks/docker-in-gvisor.md.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The name the ticket's containers reach the engine by (a hosts entry: under gVisor Docker's own DNS does not answer). */
export const ENGINE_HOST = "tera-engine";
// dockerd's plain API port; reachable only on the ticket's internal network, which only its own containers and its proxy join.
export const ENGINE_PORT = 2375;
// dockerd under gVisor answered in 1.6-2 s on the platform's host; this bounds a cold start.
export const ENGINE_READY_MS = 30_000;
// How often the engine is asked whether it is up while it starts.
export const ENGINE_POLL_MS = 500;

/** The engine's command: its API on the ticket's network, no iptables (gVisor has none without --net-raw), published ports through docker-proxy. */
export const ENGINE_ARGS: readonly string[] = [`--host=tcp://0.0.0.0:${ENGINE_PORT}`, "--tls=false", "--iptables=false", "--ip6tables=false"];

/** What a ticket's container is given to use the engine: where it is, and testcontainers told the same (its reaper needs the host's socket, which no sandbox has). */
export const engineEnv = (): string[] => [`DOCKER_HOST=tcp://${ENGINE_HOST}:${ENGINE_PORT}`, `TESTCONTAINERS_HOST_OVERRIDE=${ENGINE_HOST}`, "TESTCONTAINERS_RYUK_DISABLED=true"];

// Files whose presence says the project's tests start containers.
const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"] as const;
// Manifests a testcontainers dependency is declared in, by stack.
const MANIFESTS = ["package.json", "pyproject.toml", "requirements.txt", "requirements-dev.txt", "pom.xml", "build.gradle", "build.gradle.kts", "go.mod", "Gemfile", "composer.json", "Cargo.toml"] as const;
// Folders a project's manifests are looked for in, below its root.
const SCAN_DEPTH = 2;
const SKIP = new Set(["node_modules", ".git", ".venv", "vendor", "target", "dist", "build"]);

/** Whether the project at `root` runs containers in its tests: a compose file at its root, or a testcontainers dependency in a manifest near it. */
export function needsContainers(root: string): boolean {
  if (COMPOSE_FILES.some((f) => existsSync(join(root, f)))) return true;
  const scan = (dir: string, depth: number): boolean => {
    for (const m of MANIFESTS) {
      const p = join(dir, m);
      if (existsSync(p) && /testcontainers/i.test(readFileSync(p, "utf8"))) return true;
    }
    if (depth === 0) return false;
    let entries: string[];
    try {
      entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith(".")).map((e) => e.name);
    } catch {
      return false;
    }
    return entries.some((e) => scan(join(dir, e), depth - 1));
  };
  return scan(root, SCAN_DEPTH);
}
