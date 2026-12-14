// Where a bootstrap runs the project's commands (NFR-BOOT-01, docs/
// bootstrap-loop.md §7). In a container from a pinned image, with only the
// worktree mounted, capabilities dropped and egress through the proxy to the
// package registries, when the project has a checks container (or the
// platform's sandbox); else on this machine exactly as the project's own
// checks run here, with a scrubbed environment, and said so as an event. On
// the hosted platform a sandbox is required and its absence is a typed
// failure: nothing is ever run on the platform's host.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import type { RunnerConfig } from "../config/config-loader.ts";
import { runShell, type GateExec } from "../evidence/command-gate.ts";
import { dockerChecks, pinImage, type CheckContainer, type CheckIsolation } from "../runtime/runner/docker.ts";
import type { Sandbox } from "../server/server-config.ts";
import { dockerServices, type ServiceProvider } from "../runtime/runner/services.ts";
import type { WorkspaceRef } from "../runtime/runner/runner.ts";
import type { RecipeWorkspace } from "./recipe.ts";
import { BootstrapError, type ExecutionKind } from "./types.ts";

// A derived image's build downloads packages; ten minutes covers a cold daemon on a slow link.
const IMAGE_BUILD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_INSPECT_TIMEOUT_MS = 30_000;
const DERIVED_IMAGE_NAME = "tera-bootstrap";

/** The executors for one worktree: a container per image, attached to it and detached on close. */
export interface SandboxSession {
  /** The executor for one workspace's commands (its own image, when it names one). */
  execFor(ws: RecipeWorkspace): GateExec;
  /** The hosts the session's egress proxies refused, read before it is closed. */
  refusedHosts?(): string[];
  close(): void;
}

export interface BootstrapSandbox {
  readonly execution: ExecutionKind;
  /** Starts the recipe's services, in Docker; absent on a host with none. */
  readonly services: ServiceProvider | undefined;
  /** A session for `worktree` with `systemPackages` on top of each image; each probe runs in its own worktree, so each has its own. */
  session(worktree: string, systemPackages: readonly string[]): SandboxSession;
}

export interface SandboxOptions {
  /** The repository the cache volume belongs to. */
  readonly repoRoot: string;
  readonly runner: RunnerConfig;
  /** The hosted platform, or any caller that must never run project code on this host. */
  readonly requireSandbox: boolean;
  /** The platform's sandbox (TERA_PLATFORM_SANDBOX): its image, egress, runtime and limits, in place of runner.checks_container (BOOT.12). */
  readonly platform?: Sandbox;
  readonly docker?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seams: how a container for `image` is made, how an image is pinned or derived, and the services provider. */
  readonly containerFor?: (image: string) => CheckContainer;
  readonly pin?: (image: string) => string | null;
  readonly derive?: (base: string, packages: readonly string[]) => string;
  readonly servicesFor?: () => ServiceProvider | undefined;
}

/** A shell line that installs Debian, Alpine or RPM packages, whichever the image has. */
export function installPackagesCommand(packages: readonly string[]): string {
  const list = packages.join(" ");
  return [
    `if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y --no-install-recommends ${list} && rm -rf /var/lib/apt/lists/*;`,
    `elif command -v apk >/dev/null 2>&1; then apk add --no-cache ${list};`,
    `elif command -v dnf >/dev/null 2>&1; then dnf install -y ${list} && dnf clean all;`,
    `elif command -v yum >/dev/null 2>&1; then yum install -y ${list} && yum clean all;`,
    `else echo "no package manager in this image to install: ${list}" >&2; exit 1; fi`,
  ].join(" ");
}

/** The Dockerfile that adds `packages` to `base` as root and returns to the base's own user. */
export function derivedDockerfile(base: string, packages: readonly string[], baseUser: string): string {
  return [`FROM ${base}`, "USER root", `RUN ${installPackagesCommand(packages)}`, ...(baseUser ? [`USER ${baseUser}`] : [])].join("\n") + "\n";
}

/** `base` with `packages` installed on top, built once and named by its recipe; returns the image's own id (content addressed, so pinned). */
export function deriveImage(base: string, packages: readonly string[], docker = "docker", env: NodeJS.ProcessEnv = process.env): string {
  const user = spawnSync(docker, ["image", "inspect", "--format", "{{.Config.User}}", base], { encoding: "utf8", timeout: IMAGE_INSPECT_TIMEOUT_MS, env }).stdout.trim();
  const dockerfile = derivedDockerfile(base, [...packages].sort(), user);
  const tag = `${DERIVED_IMAGE_NAME}:${createHash("sha256").update(dockerfile).digest("hex").slice(0, 24)}`;
  const idOf = (): string | null => {
    const r = spawnSync(docker, ["image", "inspect", "--format", "{{.Id}}", tag], { encoding: "utf8", timeout: IMAGE_INSPECT_TIMEOUT_MS, env });
    const out = (r.stdout ?? "").trim();
    return r.status === 0 && /^sha256:[0-9a-f]{64}$/.test(out) ? out : null;
  };
  const known = idOf();
  if (known) return known;
  const built = spawnSync(docker, ["build", "--label", "tera.bootstrap=1", "-t", tag, "-"], { input: dockerfile, encoding: "utf8", timeout: IMAGE_BUILD_TIMEOUT_MS, env, maxBuffer: 64 * 1024 * 1024 });
  const made = built.status === 0 ? idOf() : null;
  if (!made) throw new BootstrapError(`the sandbox image with ${packages.join(", ")} could not be built: ${`${built.stderr ?? ""}${built.error?.message ?? ""}`.trim().split("\n").slice(-3).join(" ")}`, "bootstrap.sandbox_unavailable");
  return made;
}

/** The sandbox a bootstrap runs in; throws BootstrapError(sandbox_unavailable) when one is required and there is none. */
/** The platform's sandbox as a checks container and what it imposes on each container: the same isolation every ticket gets. */
export function platformChecks(sb: Sandbox): { readonly cfg: NonNullable<RunnerConfig["checks_container"]>; readonly isolation: CheckIsolation } {
  const limits = { ...(sb.cpus !== undefined ? { cpus: sb.cpus } : {}), ...(sb.memory ? { memory: sb.memory } : {}), ...(sb.pids_limit !== undefined ? { pidsLimit: sb.pids_limit } : {}), ...(sb.disk ? { disk: sb.disk } : {}), ...(sb.cpu_shares !== undefined ? { cpuShares: sb.cpu_shares } : {}), ...(sb.oom_score_adj !== undefined ? { oomScoreAdj: sb.oom_score_adj } : {}) };
  return {
    cfg: { image: sb.image, proxy_image: sb.proxy_image ?? "", egress: [...(sb.egress ?? [])], cache: sb.cache ?? true },
    isolation: { ...(sb.runtime ? { runtime: sb.runtime } : {}), denyPrivate: sb.deny_private_networks !== false, ...(Object.keys(limits).length > 0 ? { limits } : {}) },
  };
}

export function openSandbox(o: SandboxOptions): BootstrapSandbox {
  const fromPlatform = o.platform ? platformChecks(o.platform) : null;
  const cfg = fromPlatform?.cfg ?? o.runner.checks_container;
  const isolation = fromPlatform?.isolation ?? {};
  if (!cfg) {
    if (o.requireSandbox) throw new BootstrapError("no sandbox is configured (runner.checks_container) and this bootstrap must not run the project's code on this host", "bootstrap.sandbox_unavailable");
    return { execution: "host", services: undefined, session: () => ({ execFor: () => runShell, close: () => undefined }) };
  }
  const docker = o.docker ?? "docker";
  const env = o.env ?? process.env;
  const pin = o.pin ?? ((image: string) => pinImage(image, docker, env));
  const derive = o.derive ?? ((base: string, packages: readonly string[]) => deriveImage(base, packages, docker, env));
  // Resolved once for the whole bootstrap: pulling and deriving an image does not depend on the worktree.
  const resolved = new Map<string, string>();
  const imageFor = (ws: RecipeWorkspace, packages: readonly string[]): string => {
    const wanted = ws.image ?? cfg.image;
    const key = `${wanted}\0${[...packages].sort().join(",")}`;
    const done = resolved.get(key);
    if (done) return done;
    // An image already pinned by digest is used as written; a tag is pulled and pinned.
    const pinned = /@sha256:[0-9a-f]{64}$|^sha256:[0-9a-f]{64}$/.test(wanted) ? wanted : pin(wanted);
    if (!pinned) throw new BootstrapError(`the image ${wanted} could not be pulled and pinned`, "bootstrap.sandbox_unavailable");
    const image = packages.length > 0 ? derive(pinned, packages) : pinned;
    resolved.set(key, image);
    return image;
  };
  return {
    execution: "container",
    services: o.servicesFor ? o.servicesFor() : dockerServices({ unitId: "bootstrap", docker, env }),
    session(worktree, systemPackages) {
      const containers = new Map<string, { container: CheckContainer; ws: WorkspaceRef }>();
      const open = (image: string): { container: CheckContainer; ws: WorkspaceRef } => {
        const kept = containers.get(image);
        if (kept) return kept;
        const container = o.containerFor ? o.containerFor(image) : dockerChecks(o.repoRoot, { ...cfg, image }, docker, env, isolation);
        const ref: WorkspaceRef = { kind: "docker", id: `bootstrap-${createHash("sha256").update(`${image}\0${worktree}`).digest("hex").slice(0, 12)}`, path: worktree, branch: "bootstrap", base: "", resumed: false };
        const entry = { container, ws: container.attach(ref) };
        containers.set(image, entry);
        return entry;
      };
      return {
        execFor: (ws) => {
          const { container, ws: ref } = open(imageFor(ws, systemPackages));
          return (command, cwd, timeoutMs, execEnv, onOutput, signal) => container.exec(ref, command, cwd, timeoutMs, execEnv, onOutput, signal);
        },
        refusedHosts: () => [...new Set([...containers.values()].flatMap(({ container, ws }) => container.refusedHosts?.(ws) ?? []))].sort(),
        close: () => {
          for (const { container, ws } of containers.values()) container.detach(ws);
          containers.clear();
        },
      };
    },
  };
}
