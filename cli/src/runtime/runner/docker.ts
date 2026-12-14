// The container runner (FR-RUNNER-01..02, ADR-057, design.md §11.7).
// The unit's worktree is prepared as for the local runner; the agent session
// and the unit's gates then run in a container from an image pinned by
// digest. The worktree (at its own absolute path) is the only host mount, so
// the container sees no host credentials, home or keys; only the env var
// names policy lists are passed in; capabilities are dropped and privileges
// cannot be raised. Egress is closed: with no allowlist the container has no
// network; with one, it sits on an internal network with no route out, and
// its only way out is an egress proxy that forwards to allowlisted hosts. A
// policy this machine cannot honour (Docker unreachable, an unpinned image)
// is RunnerUnsupportedError, and the unit HALTs runner_policy_unsupported.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hasPython, PYTHON_ENV_PRELUDE, toolchainImage } from "./toolchain.ts";
import { ENGINE_ARGS, ENGINE_HOST, ENGINE_POLL_MS, ENGINE_PORT, ENGINE_READY_MS, engineEnv, needsContainers } from "./engine.ts";
import { isolationOf } from "./isolation.ts";
import { depsLayerAt, dockerCli, installScript, layerReady, layerSpecs, lowerMounts, matchesLayer, noteReady, overlaysFor, pruneLayers, removeLayer, removeMounts, type DepsLayer, type OverlaySpec } from "./deps-layer.ts";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { processAlive } from "../process-status.ts";
import { fileURLToPath } from "node:url";

import type { RunnerConfig } from "../../config/config-loader.ts";
import { runShell, type ShellRun } from "../../evidence/command-gate.ts";
import { PACKS_IN_CONTAINER, SHIPPED_PACKS_DIR } from "../../packs/load.ts";
import { localRunner, RunnerUnsupportedError, unitWorktreePath, type Runner, type SessionSandbox, type WorkspaceRef } from "./runner.ts";

// Docker CLI calls that only create, inspect or remove objects; a minute covers a cold daemon.
const DOCKER_TIMEOUT_MS = 60_000;
// A project's first dependency install, cold, with native builds: as long as a CI job's install step may take.
const DEPS_BUILD_TIMEOUT_MS = 30 * 60_000;
const PROXY_PORT = 3128;

/** The JVM's own proxy settings for the egress proxy, with the hosts reached directly kept off it (Java's `|` list). */
export function javaProxyOptions(host: string, direct: string): string {
  const nonProxy = direct.split(",").map((h) => h.trim()).filter(Boolean).join("|");
  return [`-Dhttps.proxyHost=${host}`, `-Dhttps.proxyPort=${PROXY_PORT}`, `-Dhttp.proxyHost=${host}`, `-Dhttp.proxyPort=${PROXY_PORT}`, ...(nonProxy ? [`-Dhttp.nonProxyHosts=${nonProxy}`] : [])].join(" ");
}
// A registry digest, or a local image's own id (content addressed: a project's toolchain image).
const PINNED = /^([^\s@]+@sha256:[0-9a-f]{64}|sha256:[0-9a-f]{64})$/;
const PROXY_SCRIPT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../factory/runner/egress-proxy.mjs");

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** The digest an image reference is pinned to. */
export function imageDigest(image: string): string {
  return image.slice(image.indexOf("@") + 1);
}

/** What a container of a unit is run with: the pinned images, the env var names passed in, the hosts it may reach, and a cache volume. */
interface ContainerPolicy {
  /** The config keys a refusal names, so the person knows what to fix. */
  readonly keys: { readonly image: string; readonly proxyImage: string };
  readonly image: string;
  readonly proxyImage?: string;
  readonly env: readonly string[];
  readonly egress: readonly string[];
  readonly cacheVolume?: string;
  /** The checkout the cache belongs to, labelled on its volume so a worker removes it once the checkout is gone. */
  readonly cacheRoot?: string;
  /** Per-container limits. */
  readonly limits?: { readonly cpus?: number; readonly memory?: string; readonly pidsLimit?: number; readonly disk?: string; readonly cpuShares?: number; readonly oomScoreAdj?: number };
  /** The container runtime every container of the unit runs under, e.g. sysbox-runc on the hosted platform. */
  readonly runtime?: string;
  /** Whether the egress proxy refuses hosts that resolve to private addresses. */
  readonly denyPrivate?: boolean;
  /** The project whose dependencies are installed once per lockfile and given to each unit copy-on-write. */
  readonly depsRoot?: string;
  /** The pinned image of each unit's own container engine, for a project whose tests start containers; none when absent. */
  readonly engineImage?: string;
  /** Whether an agent session may run as root, which it does only in a sandbox with a kernel of its own; a check never does. */
  readonly rootSessions?: boolean;
  /** Whether each command first gets its checkout's Python environment: the image carries a Python toolchain. */
  readonly pythonEnv?: boolean;
}

/** `--runtime` for a container under `runtime`, or nothing for the daemon's default. */
export const runtimeArgs = (runtime: string | undefined): string[] => (runtime ? ["--runtime", runtime] : []);

/**
 * How a path on this machine is mounted into a container at the same path.
 * On a Team Server whose Docker is the host's (its socket mounted), the
 * server's own paths are not the host's: a path on the data volume is
 * mounted as that volume's subpath, so a session sees its own folder and
 * nothing else of the volume.
 */
export function mountOf(path: string, env: NodeJS.ProcessEnv, readOnly = false): string[] {
  const volume = env["TERA_DOCKER_VOLUME"];
  const data = env["TERA_SERVER_DATA"];
  if (volume && data) {
    const rel = relative(data, path);
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return ["--mount", `type=volume,src=${volume},dst=${path},volume-subpath=${rel}${readOnly ? ",readonly" : ""}`];
  }
  return ["-v", `${path}:${path}${readOnly ? ":ro" : ""}`];
}

/**
 * The checkout `dir` is in: its nearest folder holding `.git` (a unit's
 * worktree or a holdout copy), else `dir` itself. A command run in a
 * subfolder gets the whole checkout, so a test or check there still reads
 * the files above it (ACQA-119).
 */
/**
 * What git needs in a unit's sandbox: a worktree's `.git` is a
 * file naming its administrative folder in the main checkout, which the
 * sandbox would not otherwise have. The repository's git directory is
 * mounted read-only and the worktree's own folder in it read-write, so
 * status, diff and log work; nothing in the sandbox can move a branch or
 * push (pushing is terafactory's, tera_git_*).
 */
export function gitMountsOf(root: string, env: NodeJS.ProcessEnv): string[] {
  const dirs = gitDirsOf(root);
  return dirs ? [...mountOf(dirs.common, env, true), ...mountOf(dirs.gitdir, env)] : [];
}

/** A worktree's repository git directory and its own administrative folder in it; null for a checkout that is not a linked worktree. */
function gitDirsOf(root: string): { readonly common: string; readonly gitdir: string } | null {
  const marker = join(root, ".git");
  if (!existsSync(marker) || statSync(marker).isDirectory()) return null;
  const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, "utf8"))?.[1]?.trim();
  if (!gitdir || !isAbsolute(gitdir)) return null;
  const common = dirname(dirname(gitdir));
  if (basename(dirname(gitdir)) !== "worktrees" || !existsSync(common)) return null;
  return { common, gitdir };
}

export function checkoutRootOf(dir: string): string {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return resolve(dir);
  }
}

/**
 * The egress proxy's script, mounted read-only at /egress-proxy.mjs. Under
 * the host's Docker the install path is not the host's, so the script is
 * copied onto the data volume first and mounted from there.
 */
function proxyScriptMount(env: NodeJS.ProcessEnv): string[] {
  const volume = env["TERA_DOCKER_VOLUME"];
  const data = env["TERA_SERVER_DATA"];
  if (!volume || !data) return ["-v", `${PROXY_SCRIPT}:/egress-proxy.mjs:ro`];
  const copy = join(data, "runner", "egress-proxy.mjs");
  mkdirSync(join(data, "runner"), { recursive: true });
  copyFileSync(PROXY_SCRIPT, copy);
  return ["--mount", `type=volume,src=${volume},dst=/egress-proxy.mjs,volume-subpath=runner/egress-proxy.mjs,readonly`];
}

// The agent API keys the egress proxy relays: the variable the agent reads its key from, the proxy's port for it
// (egress-proxy.mjs RELAYS), and the variable that points the agent there. Codex's key is not relayed yet: its provider names its own base URL.
const RELAYS: Readonly<Record<string, { readonly port: number; readonly baseUrl: string }>> = { ANTHROPIC_API_KEY: { port: 3129, baseUrl: "ANTHROPIC_BASE_URL" } };
// What the agent holds in place of a relayed key; the proxy sends the real one.
const RELAYED_PLACEHOLDER = "relayed-by-terafactory";

/**
 * Where a unit's relayed keys are written, mounted read-only into its egress
 * proxy alone. Under the host's Docker, on the data volume, as the proxy's script is.
 */
function relayFolder(id: string, env: NodeJS.ProcessEnv): { readonly dir: string; readonly mount: readonly string[] } {
  const volume = env["TERA_DOCKER_VOLUME"];
  const data = env["TERA_SERVER_DATA"];
  if (volume && data) return { dir: join(data, "runner", "relay", id), mount: ["--mount", `type=volume,src=${volume},dst=/relay,volume-subpath=runner/relay/${id},readonly`] };
  const dir = join(tmpdir(), "tera-relay", id);
  return { dir, mount: ["-v", `${dir}:/relay:ro`] };
}

// Where a unit's agent sessions find their home in the container.
const AGENT_HOME = "/tera-home";
// The folder of the agent's home that holds what a retry is told to read.
const FEEDBACK_FOLDER = "feedback";

// What a package manager needs as root in a session's sandbox (ADR-092 point 3): CHOWN, FOWNER and DAC_OVERRIDE to
// unpack files owned by anyone and hand files back; SETUID and SETGID for apt to drop to its _apt user to download; KILL for
// the session to end what it started; NET_BIND_SERVICE and AUDIT_WRITE for maintainer scripts (low ports, login records).
// No MKNOD, NET_RAW, SYS_* or SETFCAP: none is needed to install a package, so none is given.
export const ROOT_SESSION_CAPS: readonly string[] = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "KILL", "NET_BIND_SERVICE", "AUDIT_WRITE"];
// What the host-side hand-back needs: change owner and mode of files the loop's user does not own, in folders it cannot read.
const RECLAIM_CAPS: readonly string[] = ["CHOWN", "FOWNER", "DAC_OVERRIDE", "DAC_READ_SEARCH"];
// Handing back a large worktree walks every file once; minutes, not the daemon's minute.
const RECLAIM_TIMEOUT_MS = 5 * 60_000;
// Where in a unit's home a root session lists the system packages it installed, read when the unit is certified.
export const INSTALLED_PACKAGES_FILE = ".tera/packages-installed";
// A Debian package's name (Debian Policy 5.6.1); anything else in the sandbox's list is not one, and is dropped.
const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{1,99}$/;
// More than a toolchain would ever carry: a session that lists more is not believed past this.
const MAX_INSTALLED_PACKAGES = 200;

/**
 * The shell that hands every file in `paths` not owned by $TERA_OWNER_UID:$TERA_OWNER_GID back to them, and strips any
 * setuid or setgid bit (git never records one). It stays on each path's own file system, so the dependency overlays mounted
 * inside a checkout are never walked, and never follows a symbolic link.
 */
function handBackScript(paths: readonly string[]): string {
  const roots = paths.map(quote).join(" ");
  return `find ${roots} -xdev \\( ! -user "$TERA_OWNER_UID" -o ! -group "$TERA_OWNER_GID" \\) -exec chown -h "$TERA_OWNER_UID:$TERA_OWNER_GID" {} + ; find ${roots} -xdev ! -type l -perm /6000 -exec chmod ug-s {} +`;
}

/**
 * A root session's command: the agent's `command` runs as a child with the session's stdin, a TERM or INT is passed
 * on to it, and on any exit the system packages it installed are listed in the home and every file it made or changed in
 * `paths` is handed back to the loop's user.
 */
export function rootSessionScript(command: string, paths: readonly string[]): string {
  return [
    `pkgs() { command -v dpkg-query >/dev/null 2>&1 && dpkg-query -W -f='\${Package}\\n' 2>/dev/null | sort -u; }`,
    `mkdir -p "$HOME/.tera" && pkgs > "$HOME/.tera/packages-before"`,
    `hand_back() { pkgs | comm -13 "$HOME/.tera/packages-before" - > "$HOME/${INSTALLED_PACKAGES_FILE}"; ${handBackScript(paths)}; }`,
    // A background job's stdin would be /dev/null: the session's own is kept on fd 3 and given to it.
    `exec 3<&0`,
    `sh -c ${quote(command)} <&3 3<&- &`,
    `child=$!`,
    `exec 3<&-`,
    // A background job ignores INT in a shell without job control, so either signal reaches the session as TERM.
    `trap 'kill -TERM "$child" 2>/dev/null' TERM INT`,
    `wait "$child"; status=$?`,
    // A trapped signal ends the wait early: the child is waited for until it has gone.
    `while kill -0 "$child" 2>/dev/null; do wait "$child"; status=$?; done`,
    `hand_back`,
    `exit "$status"`,
  ].join("\n");
}

/** The system packages a unit's last root session installed, from its home; only names a Debian package can have. */
export function installedPackagesIn(home: string): string[] {
  const file = join(home, INSTALLED_PACKAGES_FILE);
  if (!existsSync(file)) return [];
  return [...new Set(readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => PACKAGE_NAME.test(l)))].sort().slice(0, MAX_INSTALLED_PACKAGES);
}

/**
 * A unit's agent home: its sessions' history, kept from one attempt to the
 * next so a retry resumes its session (ACQA-119), and removed with
 * the unit's workspace. Under the host's Docker, on the data volume.
 */
function homeFolder(id: string, env: NodeJS.ProcessEnv): { readonly dir: string; readonly mount: readonly string[] } {
  const volume = env["TERA_DOCKER_VOLUME"];
  const data = env["TERA_SERVER_DATA"];
  if (volume && data) return { dir: join(data, "runner", "home", id), mount: ["--mount", `type=volume,src=${volume},dst=${AGENT_HOME},volume-subpath=runner/home/${id}`] };
  const dir = join(tmpdir(), "tera-home", id);
  return { dir, mount: ["-v", `${dir}:${AGENT_HOME}`] };
}

// A digest of the packs' files names their copy on the data volume, so processes of two builds never share one.
const PACKS_DIGEST_HEX = 12;
// The copy made in each data folder by this process.
const packsCopied = new Map<string, string>();

/** Every file under `dir`, relative and sorted: what the packs' copy is named by. */
function filesUnder(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => (e.isDirectory() ? filesUnder(dir, join(rel, e.name)) : [join(rel, e.name)]));
}

/**
 * terafactory's own packs, mounted read-only at PACKS_IN_CONTAINER for a
 * check. Under the host's Docker the install path is not the
 * host's, so they are copied onto the data volume, once per build, and
 * mounted from there.
 */
function packsMount(env: NodeJS.ProcessEnv): string[] {
  if (!existsSync(SHIPPED_PACKS_DIR)) return [];
  const volume = env["TERA_DOCKER_VOLUME"];
  const data = env["TERA_SERVER_DATA"];
  if (!volume || !data) return ["-v", `${SHIPPED_PACKS_DIR}:${PACKS_IN_CONTAINER}:ro`];
  let name = packsCopied.get(data);
  if (!name) {
    const digest = createHash("sha256");
    for (const f of filesUnder(SHIPPED_PACKS_DIR)) digest.update(f).update("\0").update(readFileSync(join(SHIPPED_PACKS_DIR, f))).update("\0");
    name = `packs-${digest.digest("hex").slice(0, PACKS_DIGEST_HEX)}`;
    const target = join(data, "runner", name);
    if (!existsSync(target)) {
      // Copied beside it and renamed: a check in another process never sees a half-written copy.
      const partial = `${target}.${process.pid}.partial`;
      cpSync(SHIPPED_PACKS_DIR, partial, { recursive: true });
      try {
        renameSync(partial, target);
      } catch (err) {
        // Another process put the same copy there first: this one is not needed.
        rmSync(partial, { recursive: true, force: true });
        if (!existsSync(target)) throw err;
      }
    }
    packsCopied.set(data, name);
  }
  return ["--mount", `type=volume,src=${volume},dst=${PACKS_IN_CONTAINER},volume-subpath=runner/${name},readonly`];
}

// When this process started, for telling its own sandboxes from a stopped process's that had the same pid.
const PROCESS_STARTED = Date.now() - process.uptime() * 1000;

/** A time as `docker ps` and `docker network ls` print it ("2026-11-02 13:43:57 +0000 UTC"); NaN when it is not one. */
export function dockerTime(text: string): number {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? ([+-]\d{2})(\d{2})/.exec(text.trim());
  return m ? Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`) : Number.NaN;
}

/** The labels every container and network terafactory starts carries, so one left by a process that has gone is found and removed. */
export const ownerLabels = (): string[] => ["--label", `tera.pid=${process.pid}`, "--label", `tera.host=${hostname()}`];

/**
 * Removes the containers and networks a terafactory process on this host
 * started and left when it ended without cleaning up (a crash, a killed
 * container): those whose owner process has gone; and the package caches
 * of checkouts that no longer exist. Returns how many.
 */
export function reapOrphans(docker = "docker", env: NodeJS.ProcessEnv = process.env): number {
  const run = (args: readonly string[]): string => {
    const r = spawnSync(docker, args, { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS, env });
    return r.status === 0 ? r.stdout : "";
  };
  // A worker restarted in its container gets the same pid as the one stopped (QA): one labelled with this process
  // but made before it started was the stopped one's, never this one's.
  const gone = (labels: string, created: string): boolean => {
    const pid = Number(/tera\.pid=(\d+)/.exec(labels)?.[1]);
    const host = /tera\.host=([^,]+)/.exec(labels)?.[1];
    if (host !== hostname() || !Number.isInteger(pid)) return false;
    return !processAlive(pid) || (pid === process.pid && dockerTime(created) < PROCESS_STARTED);
  };
  const owned = (kind: "ps" | "network"): string[] => run([...(kind === "ps" ? ["ps", "-a"] : ["network", "ls"]), "--filter", "label=tera.pid", "--format", "{{.ID}}\t{{.Labels}}\t{{.CreatedAt}}"]).split("\n").filter(Boolean).filter((l) => gone(l.split("\t")[1] ?? "", l.split("\t")[2] ?? "")).map((l) => l.split("\t")[0]!);
  const containers = owned("ps");
  // With their anonymous volumes: an engine's image store (/var/lib/docker) would otherwise stay on the host.
  if (containers.length > 0) run(["rm", "-f", "-v", ...containers]);
  const networks = owned("network");
  for (const n of networks) run(["network", "rm", n]);
  // A cache whose checkout is gone (its organization or project deleted) is removed with it.
  const caches = run(["volume", "ls", "--filter", "label=tera.root", "--format", "{{.Name}}\t{{.Labels}}"]).split("\n").filter(Boolean).filter((l) => {
    const labels = l.split("\t")[1] ?? "";
    const root = /tera\.root=([^,]+)/.exec(labels)?.[1];
    return /tera\.host=([^,]+)/.exec(labels)?.[1] === hostname() && root !== undefined && !existsSync(root);
  }).map((l) => l.split("\t")[0]!);
  for (const v of caches) run(["volume", "rm", v]);
  return containers.length + networks.length + caches.length;
}

// Where a deleted checkout is noted for the workers, on the volume the platform and its workers share.
const deletedCachesDir = (dataDir: string): string => join(dataDir, "runner", "deleted");

/**
 * Notes that the checkout or organization folder `root` was deleted at
 * `at`, so a worker removes the package caches made for it before then
 * (reapDeletedCaches). The process deleting it may have no Docker of its
 * own, and a project set up again under the same path has a checkout again,
 * which keeps reapOrphans from ever seeing it gone.
 */
export function markCachesDeleted(dataDir: string, root: string, at: Date = new Date()): void {
  mkdirSync(deletedCachesDir(dataDir), { recursive: true });
  const name = `${createHash("sha256").update(resolve(root)).digest("hex").slice(0, SANDBOX_ID_HEX)}-${at.getTime()}.json`;
  writeFileSync(join(deletedCachesDir(dataDir), name), JSON.stringify({ root: resolve(root), at: at.toISOString() }));
}

/**
 * Removes the package caches of every checkout noted deleted, made before
 * it was: under the noted folder, on any host. A note goes once none of its
 * caches is left; a cache still in use keeps it for the next pass. Returns
 * how many caches were removed.
 */
export function reapDeletedCaches(dataDir: string, docker = "docker", env: NodeJS.ProcessEnv = process.env): number {
  const dir = deletedCachesDir(dataDir);
  const notes = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  if (notes.length === 0) return 0;
  const run = (args: readonly string[]): { ok: boolean; out: string } => {
    const r = spawnSync(docker, args, { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS, env });
    return { ok: r.status === 0 && !r.error, out: r.stdout ?? "" };
  };
  const listed = run(["volume", "ls", "--filter", "label=tera.root", "--format", "{{.Name}}\t{{.Labels}}"]);
  if (!listed.ok) return 0;
  const volumes = listed.out.split("\n").filter(Boolean).map((l) => ({ name: l.split("\t")[0]!, root: /tera\.root=([^,]+)/.exec(l.split("\t")[1] ?? "")?.[1] }));
  let removed = 0;
  for (const file of notes) {
    let note: { root: string; at: string };
    try {
      note = JSON.parse(readFileSync(join(dir, file), "utf8")) as { root: string; at: string };
    } catch (e) {
      process.stderr.write(`${JSON.stringify({ event: "cache.note_unreadable", failure_mode: "cache.note_unreadable", note: file, detail: (e as Error).message })}\n`);
      rmSync(join(dir, file), { force: true });
      continue;
    }
    const before = Date.parse(note.at);
    let left = 0;
    for (const v of volumes.filter((x) => x.root === note.root || x.root?.startsWith(`${note.root}/`))) {
      const made = Date.parse(run(["volume", "inspect", "--format", "{{.CreatedAt}}", v.name]).out.trim());
      // A cache made after the deletion belongs to the project set up again; one whose age is unknown is kept too.
      if (!Number.isFinite(made) || made > before) continue;
      if (run(["volume", "rm", v.name]).ok) removed += 1;
      else left += 1;
    }
    if (left === 0) rmSync(join(dir, file), { force: true });
  }
  return removed;
}

// Where the project's cache is mounted in every container.
const CACHE_DIR = "/tera-cache";
// Each check's fresh overlays get a name of their own in this process.
let freshOverlays = 0;

// Where each package manager keeps its downloads, all in the cache volume.
const CACHE_ENV: readonly string[] = [
  "XDG_CACHE_HOME=/tera-cache/xdg", "PIP_CACHE_DIR=/tera-cache/pip", "POETRY_CACHE_DIR=/tera-cache/poetry", "UV_CACHE_DIR=/tera-cache/uv",
  "npm_config_cache=/tera-cache/npm", "npm_config_store_dir=/tera-cache/pnpm-store", "YARN_CACHE_FOLDER=/tera-cache/yarn",
  "GOMODCACHE=/tera-cache/go/mod", "GOCACHE=/tera-cache/go/build", "BUNDLE_PATH=/tera-cache/bundle",
  // Tools that cache their own results where told: warm across a ticket's own runs, never shared back by one.
  "MYPY_CACHE_DIR=/tera-cache/tools/mypy", "RUFF_CACHE_DIR=/tera-cache/tools/ruff", "TURBO_CACHE_DIR=/tera-cache/tools/turbo", "NX_CACHE_DIRECTORY=/tera-cache/tools/nx",
  // Playwright's browsers, downloaded once per project by the base's dependency build.
  "PLAYWRIGHT_BROWSERS_PATH=/tera-cache/ms-playwright",
  // What Dart, Flutter, Elixir, Haskell and Deno fetch, kept outside the checkout: an install reaches the tests after it only here.
  "PUB_CACHE=/tera-cache/pub", "MIX_HOME=/tera-cache/mix", "HEX_HOME=/tera-cache/hex", "CABAL_DIR=/tera-cache/cabal", "STACK_ROOT=/tera-cache/stack", "DENO_DIR=/tera-cache/deno",
];

// Files a project's dependency install reads: the cache is keyed by them, so it is shared exactly while they agree.
const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "poetry.lock", "uv.lock", "Pipfile.lock", "requirements.txt", "Cargo.lock", "go.sum", "Gemfile.lock", "composer.lock"] as const;

/**
 * The dependency cache's volume for `repoRoot` as its lockfiles are now
 *. Keyed by the checkout's full path too, so two organizations'
 * projects of the same name never share one.
 */
export function cacheVolumeFor(repoRoot: string): string {
  const h = createHash("sha256").update(resolve(repoRoot));
  for (const f of LOCKFILES) {
    const p = join(repoRoot, f);
    if (existsSync(p)) h.update(f).update(readFileSync(p));
  }
  return `tera-cache-${basename(repoRoot).toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}-${h.digest("hex").slice(0, 12)}`;
}

/**
 * The container machinery the docker runner and the checks container share:
 * a unit's processes run from the pinned image with the worktree the only
 * host mount, capabilities dropped and privileges fixed, and, with an
 * allowlist, on an internal network whose only way out is the egress proxy.
 */
function containerParts(kind: string, policy: ContainerPolicy, docker: string, env: NodeJS.ProcessEnv) {
  const { image } = policy;
  if (!PINNED.test(image)) throw new RunnerUnsupportedError(kind, `${policy.keys.image} must be pinned by digest (name@sha256:<digest>), not ${image}`);
  const egress = policy.egress.length > 0;
  if (egress && (!policy.proxyImage || !PINNED.test(policy.proxyImage))) throw new RunnerUnsupportedError(kind, `an egress allowlist needs ${policy.keys.proxyImage} pinned by digest to enforce it`);
  const run = (args: readonly string[], timeout = DOCKER_TIMEOUT_MS): { ok: boolean; out: string } => {
    const r = spawnSync(docker, args, { encoding: "utf8", timeout, env });
    return { ok: r.status === 0 && !r.error, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error?.message ?? ""}`.trim() };
  };
  const probe = run(["version", "--format", "{{.Server.Version}}"]);
  if (!probe.ok) throw new RunnerUnsupportedError(kind, `the Docker daemon is not reachable (${probe.out.split("\n")[0] || "no answer"})`);
  // A runtime the host lacks is refused, never replaced by the default one.
  if (policy.runtime && !Object.keys(JSON.parse(run(["info", "--format", "{{json .Runtimes}}"]).out || "{}") as Record<string, unknown>).includes(policy.runtime)) {
    throw new RunnerUnsupportedError(kind, `this host's Docker has no ${policy.runtime} runtime; the sandbox needs it (factory/server/host/install-sysbox.sh)`);
  }
  const must = (args: readonly string[]): string => {
    const r = run(args);
    if (!r.ok) throw new RunnerUnsupportedError(kind, `docker ${args[0]} failed: ${r.out.split("\n")[0]}`);
    return r.out;
  };
  const user = typeof process.getuid === "function" && typeof process.getgid === "function" ? `${process.getuid()}:${process.getgid()}` : undefined;
  let sessions = 0;
  // Every unit has an internal network of its own: its services join it, and with an allowlist the egress proxy is its only way out.
  // A second session of a unit (its inspector's) shares the unit's network, proxy and relay; its home and containers are its own.
  const unitOf = (ws: WorkspaceRef): string => ws.unit ?? ws.id;
  const seconds = new Map<string, Map<string, WorkspaceRef>>();
  const net = (ws: WorkspaceRef): string => `${unitOf(ws)}-net`;
  const proxy = (ws: WorkspaceRef): string => `${unitOf(ws)}-egress`;
  // The proxy's address on the unit's network, given to each container as a hosts entry: under gVisor Docker's embedded DNS does not answer.
  const proxyIps = new Map<string, string>();
  // The unit's relay folder, made before its proxy mounts it.
  const relayMount = (ws: WorkspaceRef): readonly string[] => {
    const relay = relayFolder(unitOf(ws), env);
    mkdirSync(relay.dir, { recursive: true, mode: 0o700 });
    return relay.mount;
  };
  const proxyIp = (ws: WorkspaceRef): string => {
    const known = proxyIps.get(unitOf(ws));
    if (known) return known;
    const ip = must(["inspect", "-f", `{{(index .NetworkSettings.Networks "${net(ws)}").IPAddress}}`, proxy(ws)]).trim();
    if (!ip) throw new RunnerUnsupportedError(kind, `the egress proxy ${proxy(ws)} has no address on ${net(ws)}`);
    proxyIps.set(unitOf(ws), ip);
    return ip;
  };
  // Each unit's own container engine: only in a sandbox that is not the host's kernel, never the host's Docker.
  const engineAllowed = policy.engineImage !== undefined && ["gvisor", "vm"].includes(isolationOf("docker", policy.runtime));
  if (policy.engineImage !== undefined && !PINNED.test(policy.engineImage)) throw new RunnerUnsupportedError(kind, `the container engine's image must be pinned by digest (name@sha256:<digest>), not ${policy.engineImage}`);
  const engineIps = new Map<string, string>();
  const engineName = (ws: WorkspaceRef): string => `${unitOf(ws)}-engine`;
  const startEngine = (ws: WorkspaceRef): void => {
    const name = engineName(ws);
    const viaProxy = egress ? ["--add-host", `${proxy(ws)}:${proxyIp(ws)}`, "-e", `HTTPS_PROXY=http://${proxy(ws)}:${PROXY_PORT}`, "-e", `HTTP_PROXY=http://${proxy(ws)}:${PROXY_PORT}`, "-e", `NO_PROXY=localhost,127.0.0.1,${ENGINE_HOST}`] : [];
    const memory = policy.limits?.memory ? ["--memory", policy.limits.memory, "--memory-swap", policy.limits.memory] : [];
    // Root with every capability inside its own gVisor sandbox, as dockerd needs; the worktree read-only, so nothing it runs writes the ticket's files.
    const started = run(["run", "-d", "--name", name, "--label", `tera.unit=${unitOf(ws)}`, ...ownerLabels(), "--network", net(ws), ...runtimeArgs(policy.runtime), "--cap-add", "ALL", ...memory,
      ...(policy.limits?.pidsLimit !== undefined ? ["--pids-limit", String(policy.limits.pidsLimit)] : []), ...mountOf(ws.path, env, true), ...viaProxy, "--entrypoint", "dockerd", policy.engineImage!, ...ENGINE_ARGS]);
    const fail = (why: string): void => {
      process.stderr.write(`${JSON.stringify({ event: "engine.unavailable", failure_mode: "engine.unavailable", unit: unitOf(ws), detail: why.split("\n")[0] })}\n`);
      run(["rm", "-f", "-v", name]);
    };
    if (!started.ok) return fail(started.out);
    for (const deadline = Date.now() + ENGINE_READY_MS; Date.now() < deadline; spawnSync("sleep", [String(ENGINE_POLL_MS / 1000)])) {
      if (!run(["exec", name, "docker", "-H", `tcp://127.0.0.1:${ENGINE_PORT}`, "version"]).ok) continue;
      const ip = run(["inspect", "-f", `{{(index .NetworkSettings.Networks "${net(ws)}").IPAddress}}`, name]).out.trim();
      if (ip) engineIps.set(unitOf(ws), ip);
      else fail("the engine has no address on the unit's network");
      return;
    }
    fail(`the engine did not answer within ${ENGINE_READY_MS / 1000} s`);
  };
  const engineArgs = (ws: WorkspaceRef): string[] => {
    const ip = engineIps.get(unitOf(ws));
    return ip ? ["--add-host", `${ENGINE_HOST}:${ip}`, ...engineEnv().flatMap((pair) => ["-e", pair])] : [];
  };
  // The services a check started on the unit's network, as hosts entries by the names they joined it with: under gVisor Docker's embedded DNS does not answer.
  const serviceHosts = (ws: WorkspaceRef): { readonly name: string; readonly ip: string }[] => {
    const ids = run(["ps", "-q", "--filter", `network=${net(ws)}`, "--filter", "label=tera.service=1"]).out.split("\n").map((l) => l.trim()).filter(Boolean);
    if (ids.length === 0) return [];
    const on = `(index .NetworkSettings.Networks "${net(ws)}")`;
    const listed = run(["inspect", "-f", `{{range ${on}.Aliases}}{{.}} {{end}}|{{${on}.IPAddress}}`, ...ids]);
    if (!listed.ok) return [];
    return listed.out.split("\n").flatMap((line) => {
      const [names = "", ip = ""] = line.split("|").map((x) => x.trim());
      // Docker lists a container's short id among its aliases; only the names a service joined by are given.
      return ip ? names.split(/\s+/).filter((n) => n !== "" && !ids.includes(n)).map((name) => ({ name, ip })) : [];
    });
  };
  const noProxy = (ws: WorkspaceRef, hosts: readonly string[]): string => [...hosts, ...(engineIps.has(unitOf(ws)) ? [ENGINE_HOST] : [])].join(",");

  // A cache the unit's user can write: the volume is made theirs once, else there is none. It holds package downloads only:
  // the agent's own settings and session history are in its home, which never outlives the unit's workspace.
  const cached = policy.cacheVolume !== undefined && run(["volume", "create", "--label", `tera.root=${policy.cacheRoot ?? ""}`, "--label", `tera.host=${hostname()}`, policy.cacheVolume]).ok
    && (!user || run(["run", "--rm", "--user", "0", "-v", `${policy.cacheVolume}:/tera-cache`, image, "chown", user, "/tera-cache"]).ok);

  // Each checkout reads the project's dependency layer and package cache through overlays of its own, so no agent changes
  // what another ticket reads; only the base's build writes them, and a check reads fresh ones over the base's.
  const layers = new Map<string, DepsLayer>();
  const sessionMounts = new Map<string, readonly string[]>();
  // A check pass's overlays, per unit and checkout: made fresh after each session, shared by the pass's commands.
  const passMounts = new Map<string, Map<string, readonly string[]>>();
  const endPass = (ws: WorkspaceRef, root?: string): void => {
    const own = passMounts.get(ws.id);
    for (const [r, m] of own ?? []) {
      if (root !== undefined && r !== root) continue;
      removeMounts(dockerCli(docker, env), m);
      own!.delete(r);
    }
  };
  const shared = new Map<string, readonly string[]>();
  const building = new Set<string>();
  const overlayId = (root: string): string => `tera-${createHash("sha256").update(root).digest("hex").slice(0, SANDBOX_ID_HEX)}`;
  const specsFor = (root: string): OverlaySpec[] => [
    ...(policy.depsRoot && layers.has(root) ? layerSpecs(policy.depsRoot, root, layers.get(root)!) : []),
    ...(cached ? [{ lower: policy.cacheVolume!, target: CACHE_DIR, id: "cache" }] : []),
  ];
  const overlays = (root: string, rootId: string): string[] => {
    const specs = specsFor(root);
    if (specs.length === 0) return [];
    const made = overlaysFor(dockerCli(docker, env), { root, rootId, specs, image, ...(user ? { user } : {}) });
    if (made) return made;
    process.stderr.write(`${JSON.stringify({ event: "deps.overlay_failed", failure_mode: "deps.overlay_failed", root })}\n`);
    return [];
  };
  /** What a container of `ws` in `root` reads dependencies and caches from: a layer build's shared volumes, the checkout's own overlays for a session, the pass's fresh ones for a check. */
  const layerMounts = (ws: WorkspaceRef, root: string, session: boolean): readonly string[] => {
    const own = shared.get(root);
    if (own) return own;
    if (session) {
      if (!sessionMounts.has(root)) sessionMounts.set(root, overlays(root, overlayId(root)));
      return sessionMounts.get(root)!;
    }
    const pass = passMounts.get(ws.id) ?? new Map<string, readonly string[]>();
    passMounts.set(ws.id, pass);
    if (!pass.has(root)) pass.set(root, overlays(root, `${overlayId(root)}-g${process.pid}-${++freshOverlays}`));
    return pass.get(root)!;
  };

  // An agent session (the one interactive process) gets the unit's home; a check's command gets a throwaway one.
  const homeOf = (ws: WorkspaceRef, session: boolean): string[] => {
    if (!session) return ["-e", "HOME=/tmp"];
    const home = homeFolder(ws.id, env);
    mkdirSync(home.dir, { recursive: true, mode: 0o700 });
    return [...home.mount, "-e", `HOME=${AGENT_HOME}`];
  };

  // An agent session runs as root to install what it needs only where a kernel of its own stands between it and the host (ADR-092 point 3).
  // A Python sandbox's commands each start in their checkout's Python environment.
  const withPython = (command: string): string => (policy.pythonEnv ? `${PYTHON_ENV_PRELUDE}${command}` : command);
  const rootSessions = policy.rootSessions === true && user !== undefined && ["gvisor", "vm"].includes(isolationOf("docker", policy.runtime));
  const [ownerUid, ownerGid] = (user ?? ":").split(":");
  const ownerEnv = [`TERA_OWNER_UID=${ownerUid}`, `TERA_OWNER_GID=${ownerGid}`];
  // The sessions (by workspace id) that ran as root since their files were last handed back.
  const rooted = new Set<string>();
  /** What a root session in `ref` can write on this host: its checkout, its own git folder, its home. */
  const writable = (ref: WorkspaceRef): { readonly root: string; readonly gitdir?: string; readonly home: ReturnType<typeof homeFolder> } => {
    const root = checkoutRootOf(ref.path);
    const dirs = gitDirsOf(root);
    return { root, ...(dirs ? { gitdir: dirs.gitdir } : {}), home: homeFolder(ref.id, env) };
  };
  /**
   * Hands every file a root session in `ref` made or changed back to the loop's user, in a container of its own with no
   * network and only the capabilities that takes, before the loop commits, reads or removes them. `left` does it for a
   * checkout an earlier process left, whose sessions this one never saw. A failure is logged; the loop's next git step
   * then fails typed on the files it cannot write.
   */
  const reclaim = (ref: WorkspaceRef, left = false): void => {
    if (!rootSessions || (!left && !rooted.has(ref.id))) return;
    const w = writable(ref);
    if (!existsSync(w.root)) return;
    const homeMount = existsSync(w.home.dir) ? w.home.mount : [];
    const paths = [w.root, ...(w.gitdir ? [w.gitdir] : []), ...(homeMount.length > 0 ? [AGENT_HOME] : [])];
    const r = run(["run", "--rm", "--name", `${ref.id}-reclaim-${++sessions}-${process.pid}`, "--label", `tera.unit=${unitOf(ref)}`, ...ownerLabels(),
      "--network", "none", ...runtimeArgs(policy.runtime), "--user", "0:0", "--cap-drop", "ALL", ...RECLAIM_CAPS.flatMap((c) => ["--cap-add", c]), "--security-opt", "no-new-privileges",
      ...mountOf(w.root, env), ...(w.gitdir ? mountOf(w.gitdir, env) : []), ...homeMount, ...ownerEnv.flatMap((pair) => ["-e", pair]),
      image, "sh", "-c", handBackScript(paths)], RECLAIM_TIMEOUT_MS);
    if (r.ok) rooted.delete(ref.id);
    else process.stderr.write(`${JSON.stringify({ event: "runner.reclaim_failed", failure_mode: "runner.reclaim_failed", unit: unitOf(ref), path: w.root, detail: r.out.split("\n")[0] })}\n`);
  };
  /** `docker run` for one process in `ws`, with `cwd` (the worktree or a copy under the runtime dir) mounted at its own path. */
  const dockerRun = (ws: WorkspaceRef, cwd: string, interactive: boolean, envNames: readonly string[] = [], literals: readonly string[] = [], layer: readonly string[] = []): string[] => {
    const services = serviceHosts(ws);
    // A service is reached directly, never through the proxy, which would refuse its private address.
    const direct = noProxy(ws, ["localhost", "127.0.0.1", "::1", proxy(ws), ...services.map((h) => h.name)]);
    return [
      // An image whose own entrypoint is tini runs it under docker's init: as a subreaper it reaps and stays quiet, not warning on every command.
      "run", "--rm", ...(interactive ? ["-i"] : []), "--init", "-e", "TINI_SUBREAPER=1",
      "--name", `${ws.id}-${++sessions}-${process.pid}`, "--label", `tera.unit=${unitOf(ws)}`,
      "--network", net(ws), ...runtimeArgs(policy.runtime), "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      // A root session keeps no-new-privileges: apt drops to its _apt user, it never gains privileges through a setuid program.
      ...(interactive && rootSessions ? ["--user", "0:0", ...ROOT_SESSION_CAPS.flatMap((c) => ["--cap-add", c]), ...ownerEnv.flatMap((pair) => ["-e", pair])] : user ? ["--user", user] : []),
      ...mountOf(checkoutRootOf(cwd), env), ...gitMountsOf(checkoutRootOf(cwd), env), ...layer, "-w", cwd, ...homeOf(ws, interactive), ...ownerLabels(),
      // A check's command may be a pack's oracle; an agent session has no use for the packs.
      ...(interactive ? [] : packsMount(env)),
      ...(policy.limits?.cpus !== undefined ? ["--cpus", String(policy.limits.cpus)] : []),
      ...(policy.limits?.memory ? ["--memory", policy.limits.memory, "--memory-swap", policy.limits.memory] : []),
      ...(policy.limits?.pidsLimit !== undefined ? ["--pids-limit", String(policy.limits.pidsLimit)] : []),
      ...(policy.limits?.disk ? ["--storage-opt", `size=${policy.limits.disk}`] : []),
      // A sandbox yields CPU to the host's own services under contention and is the first the kernel's out-of-memory killer takes.
      ...(policy.limits?.cpuShares !== undefined ? ["--cpu-shares", String(policy.limits.cpuShares)] : []),
      ...(policy.limits?.oomScoreAdj !== undefined ? ["--oom-score-adj", String(policy.limits.oomScoreAdj)] : []),
      // The package managers' caches point at the cache only where one is mounted.
      ...(layer.some((m) => m.endsWith(`:${CACHE_DIR}`)) ? CACHE_ENV.flatMap((pair) => ["-e", pair]) : []),
      ...[...new Set([...policy.env, ...envNames])].flatMap((name) => ["-e", name]),
      ...literals.flatMap((pair) => ["-e", pair]),
      ...(egress ? ["--add-host", `${proxy(ws)}:${proxyIp(ws)}`, "-e", `HTTPS_PROXY=http://${proxy(ws)}:${PROXY_PORT}`, "-e", `HTTP_PROXY=http://${proxy(ws)}:${PROXY_PORT}`, "-e", `https_proxy=http://${proxy(ws)}:${PROXY_PORT}`, "-e", `http_proxy=http://${proxy(ws)}:${PROXY_PORT}`,
        // Loopback and the proxy itself are never proxied: a test that starts a local server and curls it would otherwise be refused
        // by the allowlist ("egress to 127.0.0.1 is not on the allowlist"), as would the relay, which is reached directly.
        "-e", `NO_PROXY=${direct}`, "-e", `no_proxy=${direct}`,
        // Java reads no proxy variable: the JVM is told the proxy itself, so a Gradle or Maven wrapper can download its build tool (ADR-097).
        "-e", `JAVA_TOOL_OPTIONS=${javaProxyOptions(proxy(ws), direct)}`] : []),
      ...engineArgs(ws),
      ...services.flatMap((h) => ["--add-host", `${h.name}:${h.ip}`]),
      image,
    ];
  };
  return {
    image,
    /** The unit's own network, which its services join. */
    network: net,
    /** The unit's network and proxy, from a clean start (leftovers of an interrupted pass removed first). */
    attach(ws: WorkspaceRef): void {
      this.detach(ws);
      must(["network", "create", "--internal", "--label", `tera.unit=${ws.id}`, ...ownerLabels(), net(ws)]);
      if (egress) {
        // The proxy runs only terafactory's own script, under the default runtime: gVisor does not take a second network
        // into a running container, so under it the proxy would never see the unit's network. The unit's own containers keep the sandbox's runtime.
        must(["run", "-d", "--name", proxy(ws), "--label", `tera.unit=${ws.id}`, ...ownerLabels(), "--network", "bridge", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
          ...proxyScriptMount(env), ...relayMount(ws), policy.proxyImage!, "node", "/egress-proxy.mjs", String(PROXY_PORT), policy.egress.join(","), ...(policy.denyPrivate ? ["deny-private"] : []), "relay=/relay"]);
        must(["network", "connect", net(ws), proxy(ws)]);
      }
    },
    /** Starts the unit's own container engine when its project's tests start containers and its sandbox is not the host's kernel. */
    useEngine(ws: WorkspaceRef): void {
      if (engineAllowed) startEngine(ws);
    },
    detach(ws: WorkspaceRef): void {
      // What root sessions made is handed back first, so the homes below and the worktree after them can be removed.
      reclaim(ws);
      for (const second of seconds.get(ws.id)?.values() ?? []) reclaim(second);
      const ids = run(["ps", "-aq", "--filter", `label=tera.unit=${ws.id}`]).out.split("\n").filter(Boolean);
      // With their anonymous volumes: the unit's engine keeps the images its tests pulled in one.
      if (ids.length > 0) run(["rm", "-f", "-v", ...ids]);
      if (egress) {
        run(["rm", "-f", proxy(ws)]);
        rmSync(relayFolder(ws.id, env).dir, { recursive: true, force: true });
      }
      proxyIps.delete(ws.id);
      engineIps.delete(ws.id);
      removeMounts(dockerCli(docker, env), sessionMounts.get(ws.path) ?? []);
      sessionMounts.delete(ws.path);
      endPass(ws);
      passMounts.delete(ws.id);
      // The unit's second sessions (its inspector's) go with it: their homes and overlays.
      for (const second of seconds.get(ws.id)?.values() ?? []) {
        removeMounts(dockerCli(docker, env), sessionMounts.get(second.path) ?? []);
        sessionMounts.delete(second.path);
        endPass(second);
        passMounts.delete(second.id);
        rmSync(homeFolder(second.id, env).dir, { recursive: true, force: true });
      }
      seconds.delete(ws.id);
      layers.delete(ws.path);
      rmSync(homeFolder(ws.id, env).dir, { recursive: true, force: true });
      run(["network", "rm", net(ws)]);
    },
    /** The hosts the unit's egress proxy refused so far, from its own log: what a test reached for and the allowlist denied. */
    refusedHosts(ws: WorkspaceRef): string[] {
      if (!egress) return [];
      const hosts = new Set<string>();
      for (const line of run(["logs", proxy(ws)]).out.split("\n")) {
        try {
          const e = JSON.parse(line) as { event?: unknown; host?: unknown };
          if (e.event === "egress.refused" && typeof e.host === "string" && e.host !== "") hosts.add(e.host.toLowerCase());
        } catch {
          // A line of the proxy's log that is not an event says nothing here.
        }
      }
      return [...hosts].sort();
    },
    /**
     * Gives a unit its dependencies from the project's layer for `ws.base`: mounted copy-on-write when the
     * layer is built and the worktree's lockfiles are the base's, else nothing, and the layer is built in the background
     * for the units after it. Decided once per unit, so its dependencies never change under it mid-ticket.
     */
    useDeps(ws: WorkspaceRef): void {
      if (!policy.depsRoot) return;
      const d = dockerCli(docker, env);
      const layer = depsLayerAt(policy.depsRoot, ws.base, image);
      if (!layer) return;
      if (!layerReady(d, policy.depsRoot, layer)) {
        if (!building.has(layer.key)) void this.buildDeps(layer, ws.base);
        return;
      }
      if (matchesLayer(ws.path, policy.depsRoot, image, layer)) layers.set(ws.path, layer);
    },
    /** Installs `layer` from a checkout of `base` in a sandbox of its own, with the project's network and proxy, and notes it built (ISO1). */
    async buildDeps(layer: DepsLayer, base: string): Promise<void> {
      const repoRoot = policy.depsRoot!;
      const d = dockerCli(docker, env);
      building.add(layer.key);
      const checkout = join(repoRoot, ".terafactory", "runtime", "deps-build", layer.key);
      const ws: WorkspaceRef = { kind: "docker", id: `tera-deps-${layer.key}`, path: checkout, branch: "", base, resumed: false };
      try {
        rmSync(checkout, { recursive: true, force: true });
        spawnSync("git", ["-C", repoRoot, "worktree", "prune"], { timeout: DOCKER_TIMEOUT_MS });
        if (spawnSync("git", ["-C", repoRoot, "worktree", "add", "--detach", checkout, base], { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS }).status !== 0) return;
        this.attach(ws);
        const mounts = lowerMounts(d, { repoRoot, checkout, layer, image, ...(user ? { user } : {}) });
        if (!mounts) return;
        // The base's build alone writes the shared layer and cache (ISO2).
        shared.set(checkout, [...mounts, ...(cached ? ["-v", `${policy.cacheVolume}:${CACHE_DIR}`] : [])]);
        const done = await this.exec(ws, installScript(layer), checkout, DEPS_BUILD_TIMEOUT_MS, env);
        if (done.exitCode === 0 && !done.timedOut) {
          noteReady(repoRoot, layer);
          pruneLayers(d, repoRoot, layer);
        } else {
          removeLayer(d, repoRoot, layer);
          process.stderr.write(`${JSON.stringify({ event: "deps.build_failed", failure_mode: "deps.build_failed", layer: layer.key, timed_out: done.timedOut, tail: done.output.split("\n").slice(-5).join(" ") })}\n`);
        }
      } catch (err) {
        removeLayer(d, repoRoot, layer);
        process.stderr.write(`${JSON.stringify({ event: "deps.build_failed", failure_mode: "deps.build_failed", layer: layer.key, detail: (err as Error).message })}\n`);
      } finally {
        shared.delete(checkout);
        this.detach(ws);
        spawnSync("git", ["-C", repoRoot, "worktree", "remove", "--force", checkout], { timeout: DOCKER_TIMEOUT_MS });
        building.delete(layer.key);
      }
    },
    /** A second session of the unit in `ws` (its inspector's) in the checkout at `path`: the unit's sandbox, network and proxy, a home of its own. */
    second(ws: WorkspaceRef, path: string, role: string): WorkspaceRef {
      const ref: WorkspaceRef = { ...ws, id: `${ws.id}-${role}`, path, unit: ws.id };
      const own = seconds.get(ws.id) ?? new Map<string, WorkspaceRef>();
      own.set(ref.id, ref);
      seconds.set(ws.id, own);
      return ref;
    },
    launch(ws: WorkspaceRef, command: string, envNames: readonly string[] = [], secrets: Readonly<Record<string, string>> = {}, plain: Readonly<Record<string, string>> = {}): string {
      // A new session starts a new attempt: its checks get fresh overlays, never the last pass's.
      endPass(ws, checkoutRootOf(ws.path));
      // An API key the proxy can relay never enters the sandbox: written where only the proxy reads it, the agent pointed at the proxy with a placeholder.
      const relayed = egress ? envNames.filter((n) => RELAYS[n] !== undefined && secrets[n]) : [];
      for (const name of relayed) writeFileSync(join(relayFolder(unitOf(ws), env).dir, name), secrets[name]!, { mode: 0o600 });
      const literals = [...Object.entries(plain).map(([k, v]) => `${k}=${v}`), ...relayed.flatMap((n) => [`${n}=${RELAYED_PLACEHOLDER}`, `${RELAYS[n]!.baseUrl}=http://${proxy(ws)}:${RELAYS[n]!.port}`])];
      // The relay is reached directly, never as a proxied request the allowlist would refuse.
      if (relayed.length > 0) literals.push(`NO_PROXY=${noProxy(ws, [proxy(ws)])}`, `no_proxy=${noProxy(ws, [proxy(ws)])}`);
      const args = dockerRun(ws, ws.path, true, envNames.filter((n) => !relayed.includes(n)), literals, layerMounts(ws, checkoutRootOf(ws.path), true));
      if (!rootSessions) return `${quote(docker)} ${args.map(quote).join(" ")} sh -c ${quote(withPython(command))}`;
      rooted.add(ws.id);
      const w = writable(ws);
      return `${quote(docker)} ${args.map(quote).join(" ")} sh -c ${quote(rootSessionScript(withPython(command), [w.root, ...(w.gitdir ? [w.gitdir] : []), AGENT_HOME]))}`;
    },
    /** Hands back what the root session in `ws`, or the unit's second session in the checkout at `path`, made. */
    reclaim(ws: WorkspaceRef, path?: string): void {
      const ref = path === undefined || path === ws.path ? ws : [...(seconds.get(ws.id)?.values() ?? [])].find((s) => s.path === path);
      if (ref) reclaim(ref);
    },
    /** Hands back a checkout an earlier process's root sessions may have left at `path`, before it is removed. */
    reclaimLeft(path: string): void {
      reclaim({ kind: "docker", id: containerId({ path }), path, branch: "", base: "", resumed: false }, true);
    },
    /** The system packages the last root session in `ws` installed; none where sessions are not root. */
    installedPackages(ws: WorkspaceRef): string[] {
      return rootSessions ? installedPackagesIn(homeFolder(ws.id, env).dir) : [];
    },
    /** `names`: the variables of `execEnv` the command's container is given, by name only (a check's own). */
    async exec(ws: WorkspaceRef, command: string, cwd: string, timeoutMs: number, execEnv: NodeJS.ProcessEnv, onOutput?: (chunk: string) => void, signal?: AbortSignal, names: readonly string[] = []): Promise<ShellRun> {
      const args = dockerRun(ws, cwd, false, names.filter((n) => execEnv[n] !== undefined), [], layerMounts(ws, checkoutRootOf(cwd), false));
      const result = await runShell(`${quote(docker)} ${args.map(quote).join(" ")} sh -c ${quote(withPython(command))}`, cwd, timeoutMs, execEnv, onOutput, signal);
      // A timed-out docker CLI is killed; its container is not, so it is removed by name.
      if (result.timedOut) run(["rm", "-f", args[args.indexOf("--name") + 1]!]);
      return result;
    },
  };
}

/** A workspace's container name stem: its worktree folder and a digest of its full path. */
// 48 bits: two checkouts on one host never share a sandbox's name in practice, and the name stays readable.
const SANDBOX_ID_HEX = 12;
// The ticket's key alone repeats across organizations, projects and stacks sharing one Docker; its worktree's full path does not.
export const containerId = (w: Pick<WorkspaceRef, "path">): string => `tera-${basename(w.path).toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}-${createHash("sha256").update(w.path).digest("hex").slice(0, SANDBOX_ID_HEX)}`;

// Orphans are reaped once per process, before its first container.
let reaped = false;

/** The docker runner's containers for `repoRoot` under `policy`: its pinned (toolchain) image, limits, runtime, cache and egress. */
function runnerParts(repoRoot: string, policy: RunnerConfig, docker: string, env: NodeJS.ProcessEnv, toolchain = true) {
  const d = policy.docker;
  if (!d.image) throw new RunnerUnsupportedError("docker", "runner.docker.image must be pinned by digest (name@sha256:<digest>), not unset");
  // Containers a crashed loop on this host left are removed before this one starts any.
  if (!reaped) {
    reapOrphans(docker, env);
    reaped = true;
  }
  // On a server, each project's sandbox carries its stack's toolchain, built once from the sandbox's image.
  let image = d.image;
  let python = false;
  if (toolchain && env["TERA_SERVER_SANDBOX"]) {
    try {
      const built = toolchainImage(d.image, repoRoot, docker, env);
      image = built.image;
      python = hasPython(built.toolchain);
    } catch (err) {
      // The sandbox's own image still runs the ticket: the agent installs what it needs (standard work), and a check whose tool is missing is inconclusive, never a stop.
      process.stderr.write(`${JSON.stringify({ event: "toolchain.build_failed", failure_mode: "toolchain.build_failed", project: repoRoot, fallback_image: d.image, detail: (err as Error).message })}\n`);
    }
  }
  const limits = { ...(d.cpus !== undefined ? { cpus: d.cpus } : {}), ...(d.memory ? { memory: d.memory } : {}), ...(d.pids_limit !== undefined ? { pidsLimit: d.pids_limit } : {}), ...(d.disk ? { disk: d.disk } : {}), ...(d.cpu_shares !== undefined ? { cpuShares: d.cpu_shares } : {}), ...(d.oom_score_adj !== undefined ? { oomScoreAdj: d.oom_score_adj } : {}) };
  return containerParts("docker", {
    keys: { image: "runner.docker.image", proxyImage: "runner.docker.proxy_image" }, image, env: d.env, egress: d.egress, ...(d.proxy_image ? { proxyImage: d.proxy_image } : {}),
    ...(Object.keys(limits).length > 0 ? { limits } : {}), ...(d.cache ? { cacheVolume: cacheVolumeFor(repoRoot), cacheRoot: resolve(repoRoot) } : {}),
    ...(d.runtime ? { runtime: d.runtime } : {}), ...(d.deny_private_networks ? { denyPrivate: true } : {}), ...(d.deps ? { depsRoot: resolve(repoRoot) } : {}),
    // Only a project whose tests start containers gets an engine: it costs a sandbox's start and memory.
    ...(d.engine_image && needsContainers(repoRoot) ? { engineImage: d.engine_image } : {}),
    rootSessions: true, ...(python ? { pythonEnv: true } : {}),
  }, docker, env);
}

/**
 * A read-only session's sandbox: the docker runner's container for
 * a worktree the caller made, on its own internal network behind its own
 * egress proxy, under the runtime policy names (gVisor on the platform), on
 * the session image without the project's toolchain. No branch is made, and
 * the repository's git directory is mounted read-only.
 */
export function dockerSessionSandbox(repoRoot: string, policy: RunnerConfig, docker = "docker", env: NodeJS.ProcessEnv = process.env): SessionSandbox {
  // A read-only session runs no command, so it needs none of the project's toolchain: the session image starts at once, never after a toolchain build (ADR-111).
  const parts = runnerParts(repoRoot, policy, docker, env, false);
  return {
    attach(worktree, base) {
      const ws: WorkspaceRef = { kind: "docker", id: containerId({ path: worktree }), path: worktree, branch: "", base, resumed: false, image: parts.image };
      parts.attach(ws);
      return ws;
    },
    launch: (ws, command, envNames, secrets, plain) => parts.launch(ws, command, envNames, secrets, plain),
    detach: (ws) => parts.detach(ws),
  };
}

export function dockerRunner(repoRoot: string, policy: RunnerConfig, docker = "docker", env: NodeJS.ProcessEnv = process.env): Runner {
  const parts = runnerParts(repoRoot, policy, docker, env);
  const local = localRunner(repoRoot);
  return {
    kind: "docker",
    prepare(unitId, base, branch, continuing) {
      // A worktree a crashed process left is handed back before it is replaced: its root session may have ended without doing so.
      const left = unitWorktreePath(repoRoot, unitId);
      if (existsSync(left)) parts.reclaimLeft(left);
      const w = local.prepare(unitId, base, branch, continuing);
      const ws: WorkspaceRef = { ...w, kind: "docker", id: containerId(w), image: parts.image };
      parts.attach(ws);
      parts.useDeps(ws);
      parts.useEngine(ws);
      return ws;
    },
    launch: (ws, command, envNames, secrets, plain) => parts.launch(ws, command, envNames, secrets, plain),
    launchAt: (ws, path, role, command, envNames, secrets) => parts.launch(parts.second(ws, path, role), command, envNames, secrets),
    // The builder's own home, mounted at AGENT_HOME in its sessions alone and removed with the unit.
    feedbackHome: (ws) => ({ host: join(homeFolder(ws.id, env).dir, FEEDBACK_FOLDER), seen: posix.join(AGENT_HOME, FEEDBACK_FOLDER) }),
    // A second session's home is its own, named as second() names its workspace.
    agentHome: (ws, role) => {
      const home = homeFolder(role === undefined ? ws.id : `${ws.id}-${role}`, env);
      mkdirSync(home.dir, { recursive: true, mode: 0o700 });
      return { host: home.dir, seen: AGENT_HOME };
    },
    serviceNetwork: (ws) => parts.network(ws),
    ...(policy.docker.runtime ? { containerRuntime: policy.docker.runtime } : {}),
    exec: (ws, command, cwd, timeoutMs, execEnv, names) => parts.exec(ws, command, cwd, timeoutMs, execEnv, undefined, undefined, names),
    reclaim: (ws, path) => parts.reclaim(ws, path),
    installedPackages: (ws) => parts.installedPackages(ws),
    collect: (ws) => local.collect(ws),
    destroy(ws) {
      parts.detach(ws);
      local.destroy(ws);
    },
  };
}

// The package registries a check container reaches without being told (R2): installs need them, nothing else is open.
export const PACKAGE_REGISTRIES: readonly string[] = [
  "pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "registry.yarnpkg.com", "crates.io", "static.crates.io", "index.crates.io",
  "proxy.golang.org", "sum.golang.org", "repo.maven.apache.org", "repo1.maven.org", "rubygems.org", "index.rubygems.org",
];

/** What a host's sandbox imposes on a checks container too: its runtime, its refusal of private addresses, its limits (BOOT.12). */
export interface CheckIsolation {
  readonly runtime?: string;
  readonly denyPrivate?: boolean;
  readonly limits?: ContainerPolicy["limits"];
}

/** Checks in a container for a unit whose agent runs here (R2): attach before its gates, run them with exec, detach after. */
export interface CheckContainer {
  readonly image: string;
  attach(ws: WorkspaceRef): WorkspaceRef;
  /** The attached container's own network, where the services its checks need are started (ADR-095). */
  network(ws: WorkspaceRef): string;
  exec(ws: WorkspaceRef, command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv, onOutput?: (chunk: string) => void, signal?: AbortSignal, names?: readonly string[]): Promise<ShellRun>;
  /** The hosts its egress proxy refused so far. */
  refusedHosts?(ws: WorkspaceRef): string[];
  detach(ws: WorkspaceRef): void;
}

/**
 * The checks container for the project at `repoRoot`: the docker runner's
 * isolation around the configured image, reaching the package registries
 * and the listed hosts through the egress proxy, with the checkout's cache.
 */
export function dockerChecks(repoRoot: string, cfg: NonNullable<RunnerConfig["checks_container"]>, docker = "docker", env: NodeJS.ProcessEnv = process.env, isolation: CheckIsolation = {}): CheckContainer {
  const parts = containerParts("checks-container", {
    keys: { image: "runner.checks_container.image", proxyImage: "runner.checks_container.proxy_image" }, image: cfg.image, proxyImage: cfg.proxy_image, env: [], egress: [...new Set([...PACKAGE_REGISTRIES, ...cfg.egress])],
    ...(cfg.cache ? { cacheVolume: cacheVolumeFor(repoRoot), cacheRoot: resolve(repoRoot) } : {}),
    ...(isolation.runtime ? { runtime: isolation.runtime } : {}), ...(isolation.denyPrivate ? { denyPrivate: true } : {}), ...(isolation.limits && Object.keys(isolation.limits).length > 0 ? { limits: isolation.limits } : {}),
  }, docker, env);
  return {
    image: parts.image,
    attach(ws) {
      const checks: WorkspaceRef = { ...ws, id: `${containerId(ws)}-checks` };
      parts.attach(checks);
      return checks;
    },
    network: (ws) => parts.network(ws),
    exec: (ws, command, cwd, timeoutMs, execEnv, onOutput, signal, names) => parts.exec(ws, command, cwd, timeoutMs, execEnv, onOutput, signal, names),
    refusedHosts: (ws) => parts.refusedHosts(ws),
    detach: (ws) => parts.detach(ws),
  };
}

// Pulling an image can take minutes on a cold machine.
const PULL_TIMEOUT_MS = 600_000;
// The image the egress proxy runs in: it needs node, and nothing else.
export const PROXY_IMAGE = "node:22-alpine";

/** `image` pulled and pinned by digest (name@sha256:...), as setup writes it; null when Docker cannot pull it. */
export function pinImage(image: string, docker = "docker", env: NodeJS.ProcessEnv = process.env): string | null {
  if (spawnSync(docker, ["pull", "-q", image], { encoding: "utf8", timeout: PULL_TIMEOUT_MS, env }).status !== 0) return null;
  const digest = spawnSync(docker, ["image", "inspect", "--format", "{{index .RepoDigests 0}}", image], { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS, env }).stdout.trim();
  return PINNED.test(digest) ? digest : null;
}

/** Where the egress proxy script is on disk (tests run it on the host). */
export const EGRESS_PROXY_SCRIPT = PROXY_SCRIPT;

// A daemon that answers at all answers its version at once; longer means it is not there.
const DOCKER_PROBE_TIMEOUT_MS = 10_000;

/** The Docker daemon's version as the client reaches it (DOCKER_HOST or the socket), or why it cannot (the Team Server's health). */
export function dockerDaemon(docker = "docker", env: NodeJS.ProcessEnv = process.env): { readonly ok: true; readonly version: string } | { readonly ok: false; readonly detail: string } {
  const r = spawnSync(docker, ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", env, timeout: DOCKER_PROBE_TIMEOUT_MS });
  if (r.status === 0 && r.stdout.trim() !== "") return { ok: true, version: r.stdout.trim() };
  const why = (r.stderr || r.error?.message || "no answer").trim().split("\n")[0]!;
  return { ok: false, detail: `no Docker daemon reachable: ${why}` };
}
