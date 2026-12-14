// A Team Server's own settings (design.md §11.10): the projects it
// serves and who may sign in with which roles, set once for the whole
// server and shared by its projects. Kept at /data/server.yaml on the data
// volume; each project's policy stays in its own repository (agentic.config.yaml,
// WORKFLOW.md, the trusted ref unchanged).

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import { FloorAuthError, parseIdentityConfig, type IdentityConfig } from "../floor/auth.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { projectName } from "./project.ts";
import { DEFAULT_BACKUP, type BackupPolicy } from "./backup.ts";

export const SERVER_CONFIG_SCHEMA_VERSION = 1;
// A project name is a folder under repos/ and part of a cookie: letters, digits, . _ -.
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface ServerProject {
  readonly name: string;
  /** The clone URL (or path) the project's checkout was made from. */
  readonly repo: string;
  /** The team whose members may open it; open to everyone signed in when absent. */
  readonly team?: string;
}

export interface ServerConfig {
  readonly schema_version: number;
  /** Who signs in and with which roles, for every project (floor.identity's shape). */
  readonly identity?: IdentityConfig;
  readonly projects: readonly ServerProject[];
  /** Units building at once across every project's line; none when absent (AC4). */
  readonly max_concurrent?: number;
  /** Scheduled backups of the volume: every_hours, keep, dir; daily, keeping seven, on the volume when absent. */
  readonly backup?: BackupPolicy;
  /** Where sessions a project would run on the server run instead: the docker runner's image, egress and limits. */
  readonly sandbox?: Sandbox;
}

/** A host's sandbox: the session image, egress, limits, and the container runtime and private-address refusal it imposes. */
export interface Sandbox {
  readonly image: string; readonly proxy_image?: string; readonly egress?: readonly string[]; readonly env?: readonly string[];
  readonly cpus?: number; readonly memory?: string; readonly pids_limit?: number; readonly disk?: string; readonly cache?: boolean;
  /** Each project's dependencies installed once per lockfile and given to its units copy-on-write. */
  readonly deps?: boolean;
  /** The pinned image of each unit's own container engine, for a project whose tests start containers. */
  readonly engine_image?: string;
  readonly runtime?: string; readonly deny_private_networks?: boolean;
  /** Under contention a sandbox's CPU weight against the host's own services (docker's default is 1024), and its rank for the kernel's out-of-memory killer, which takes the highest first. */
  readonly cpu_shares?: number; readonly oom_score_adj?: number;
}

/** Checks a sandbox's settings; `where` names them in the refusal (server.yaml's `sandbox`, or TERA_PLATFORM_SANDBOX). */
export function checkSandbox(raw: unknown, where: string): Sandbox {
  const sb = (raw ?? {}) as Record<string, unknown>;
  if (typeof sb["image"] !== "string" || !/@sha256:[0-9a-f]{64}$/.test(sb["image"])) throw new ServerConfigError(`${where}.image must be the session image pinned by digest (name@sha256:<digest>)`);
  if (Array.isArray(sb["egress"]) && sb["egress"].length > 0 && (typeof sb["proxy_image"] !== "string" || !/@sha256:[0-9a-f]{64}$/.test(sb["proxy_image"]))) throw new ServerConfigError(`${where}.egress needs ${where}.proxy_image pinned by digest to enforce it`);
  if (sb["runtime"] !== undefined && (typeof sb["runtime"] !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(sb["runtime"]))) throw new ServerConfigError(`${where}.runtime names a container runtime the host's Docker has, e.g. sysbox-runc`);
  if (sb["deps"] !== undefined && typeof sb["deps"] !== "boolean") throw new ServerConfigError(`${where}.deps is true or false`);
  if (sb["engine_image"] !== undefined && (typeof sb["engine_image"] !== "string" || !/@sha256:[0-9a-f]{64}$/.test(sb["engine_image"]))) throw new ServerConfigError(`${where}.engine_image must be the container engine's image pinned by digest (name@sha256:<digest>)`);
  if (sb["deny_private_networks"] !== undefined && typeof sb["deny_private_networks"] !== "boolean") throw new ServerConfigError(`${where}.deny_private_networks is true or false`);
  const whole = (v: unknown, lo: number, hi: number): boolean => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
  if (sb["cpu_shares"] !== undefined && !whole(sb["cpu_shares"], 2, 262144)) throw new ServerConfigError(`${where}.cpu_shares is a whole number from 2 to 262144 (docker's default is 1024)`);
  if (sb["oom_score_adj"] !== undefined && !whole(sb["oom_score_adj"], -1000, 1000)) throw new ServerConfigError(`${where}.oom_score_adj is a whole number from -1000 to 1000`);
  return sb as unknown as Sandbox;
}

export class ServerConfigError extends Error {
  readonly failure_mode = "server.config_invalid";
  constructor(message: string) {
    super(message);
    this.name = "ServerConfigError";
  }
}

export const serverConfigPath = (dataDir: string): string => join(dataDir, "server.yaml");

/** Checks a parsed server.yaml; throws ServerConfigError naming what is wrong. */
export function checkServerConfig(raw: unknown): ServerConfig {
  const doc = (raw ?? {}) as Record<string, unknown>;
  const projects = Array.isArray(doc["projects"]) ? doc["projects"] : [];
  const seen = new Set<string>();
  const checked = projects.map((p: unknown): ServerProject => {
    const r = (p ?? {}) as Record<string, unknown>;
    const repo = typeof r["repo"] === "string" ? r["repo"].trim() : "";
    if (!repo) throw new ServerConfigError("every project needs its repo (a clone URL)");
    const name = typeof r["name"] === "string" && r["name"].trim() !== "" ? r["name"].trim() : projectName(repo);
    if (!PROJECT_NAME.test(name)) throw new ServerConfigError(`${name} is not a project name: letters, digits and . _ -`);
    if (seen.has(name)) throw new ServerConfigError(`project ${name} is listed twice`);
    seen.add(name);
    const team = typeof r["team"] === "string" && r["team"].trim() !== "" ? r["team"].trim() : undefined;
    return { name, repo, ...(team ? { team } : {}) };
  });
  let identity: IdentityConfig | undefined;
  if (doc["identity"] !== undefined) {
    try {
      identity = parseIdentityConfig(doc["identity"]);
    } catch (e) {
      if (e instanceof FloorAuthError) throw new ServerConfigError(`identity: ${e.message}`);
      throw e;
    }
  }
  const sandbox = doc["sandbox"] === undefined ? undefined : checkSandbox(doc["sandbox"], "sandbox");
  const backup = doc["backup"] === undefined ? undefined : checkBackup(doc["backup"]);
  const max = doc["max_concurrent"];
  if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 1)) throw new ServerConfigError("max_concurrent is a whole number of units, at least 1");
  return {
    schema_version: SERVER_CONFIG_SCHEMA_VERSION, ...(identity ? { identity } : {}), projects: checked, ...(typeof max === "number" ? { max_concurrent: max } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}), ...(backup ? { backup } : {}),
  };
}

function checkBackup(raw: unknown): BackupPolicy {
  const b = (raw ?? {}) as Record<string, unknown>;
  const every = b["every_hours"] ?? DEFAULT_BACKUP.every_hours;
  const keep = b["keep"] ?? DEFAULT_BACKUP.keep;
  if (typeof every !== "number" || !(every > 0)) throw new ServerConfigError("backup.every_hours is a number of hours above 0");
  if (typeof keep !== "number" || !Number.isInteger(keep) || keep < 1) throw new ServerConfigError("backup.keep is a whole number of archives, at least 1");
  if (b["dir"] !== undefined && (typeof b["dir"] !== "string" || !b["dir"].startsWith("/"))) throw new ServerConfigError("backup.dir is an absolute path, best on another volume");
  return { every_hours: every, keep, ...(typeof b["dir"] === "string" ? { dir: b["dir"] } : {}) };
}

/** The server's config, or one with no projects when there is no file yet. */
export function readServerConfig(dataDir: string): ServerConfig {
  const path = serverConfigPath(dataDir);
  if (!existsSync(path)) return { schema_version: SERVER_CONFIG_SCHEMA_VERSION, projects: [] };
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ServerConfigError(`${path} is not valid YAML (${(e as Error).message})`);
  }
  return checkServerConfig(raw);
}

export function writeServerConfig(dataDir: string, config: ServerConfig): void {
  checkServerConfig(config);
  atomicWriteFileSync(serverConfigPath(dataDir), stringify(config));
}

/** The config with `project` added; refused when its name is taken. */
export function withProject(config: ServerConfig, project: ServerProject): ServerConfig {
  if (config.projects.some((p) => p.name === project.name)) throw new ServerConfigError(`project ${project.name} is already on this server`);
  return { ...config, projects: [...config.projects, project] };
}

/**
 * The server's membership as it is now, re-read when server.yaml changes, for
 * the shared sign-in: people changed on Access & roles take effect at their
 * next request in every project. Null keeps what was last read.
 */
export function liveServerMembership(dataDir: string): () => IdentityConfig["membership"] | null {
  let seen = -1;
  let cached: IdentityConfig["membership"] | null = null;
  return () => {
    const path = serverConfigPath(dataDir);
    if (!existsSync(path)) return cached;
    try {
      const mtime = statSync(path).mtimeMs;
      if (mtime !== seen) {
        cached = readServerConfig(dataDir).identity?.membership;
        seen = mtime;
      }
    } catch (err) {
      // A file mid-edit or invalid: sign-in keeps what it last read.
      process.stderr.write(`${JSON.stringify({ event: "server.membership_unreadable", failure_mode: "server.config_invalid", detail: err instanceof Error ? err.message : String(err) })}\n`);
    }
    return cached;
  };
}
