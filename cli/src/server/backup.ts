// Backups of a Team Server's data volume (AC3, design.md §11.10): an
// archive of everything the server keeps (server.yaml, the sealed stores,
// every project's checkout with its event logs, halt log, evidence and
// memory), made on a schedule and on demand. Each event log is copied under
// its writers' lock, so an archive never holds a chain cut mid-append; and a
// backup counts only once a restore of it into a scratch folder verifies
// every project's chains. Worktrees and caches are left out: git and the
// package managers make them again.

import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { assertAuditChainsIntact, AuditChainBrokenError } from "../audit/event-chain.ts";
import { eventLogLockPath, headPath } from "../loop/event-log.ts";
import { withFileLock } from "../runtime/file-lock.ts";
import { checkoutsOn } from "./project.ts";
import { volumePaths } from "./volume.ts";

// Folders made again from git or a package registry, never worth an archive's space.
const LEFT_OUT = new Set(["worktrees", "inspection-worktrees", "workspaces", "node_modules", ".cache", ".npm", "backups"]);
// The one file per run that writers append to under a lock.
const EVENT_LOG = "events.jsonl";
// tar over a whole volume: generous, but bounded.
const TAR_TIMEOUT_MS = 30 * 60_000;
// An archive's name, and how its time is written: sortable, no colons.
const ARCHIVE = /^terafactory-(\d{8}T\d{6}Z)\.tar\.gz$/;

export class BackupError extends Error {
  constructor(readonly failure_mode: "backup.failed" | "backup.unverified" | "restore.target_not_empty" | "restore.failed" | "restore.chain_broken", message: string) {
    super(message);
    this.name = "BackupError";
  }
}

export interface BackupPolicy {
  /** Hours between scheduled backups. */
  readonly every_hours: number;
  /** How many verified archives are kept; older ones are removed. */
  readonly keep: number;
  /** Where archives go: best another volume or a mounted bucket, so losing the data volume does not lose them. */
  readonly dir?: string;
}

export const DEFAULT_BACKUP: BackupPolicy = { every_hours: 24, keep: 7 };

export const backupDir = (dataDir: string, policy: BackupPolicy): string => policy.dir ?? join(dataDir, "backups");

/** server.yaml's backup policy, its folder defaulting to TERA_BACKUP_DIR (a host folder the compose file mounts) before the volume's own. */
export function backupPolicy(configured: BackupPolicy | undefined, env: NodeJS.ProcessEnv): BackupPolicy {
  const policy = configured ?? DEFAULT_BACKUP;
  const dir = policy.dir ?? env["TERA_BACKUP_DIR"];
  return { ...policy, ...(dir ? { dir } : {}) };
}
const logPath = (dir: string): string => join(dir, "backups.jsonl");

export interface BackupResult {
  readonly archive: string;
  readonly bytes: number;
  readonly projects: number;
}

/** Copies the volume into `into`, each event log and its head under the log's lock; the rest without blocking the floor. */
async function snapshot(from: string, into: string): Promise<void> {
  await mkdir(into, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (LEFT_OUT.has(entry.name)) continue;
    const src = join(from, entry.name);
    const dst = join(into, entry.name);
    if (entry.isDirectory()) await snapshot(src, dst);
    else if (entry.isFile() && entry.name === EVENT_LOG) {
      withFileLock(eventLogLockPath(src), () => {
        copyFileSync(src, dst);
        if (existsSync(headPath(src))) copyFileSync(headPath(src), headPath(dst));
      });
    } else if (entry.isFile() && !entry.name.endsWith(".lock") && entry.name !== basename(headPath(EVENT_LOG))) await copyFile(src, dst);
  }
}

/** Each project's chains in a restored volume; throws naming every broken one. */
function verifyRestored(dataDir: string): number {
  const repos = volumePaths(dataDir).repos;
  const projects = existsSync(repos) ? checkoutsOn(repos) : [];
  const broken: string[] = [];
  for (const name of projects) {
    try {
      assertAuditChainsIntact(join(repos, name));
    } catch (e) {
      if (!(e instanceof AuditChainBrokenError)) throw e;
      broken.push(`${name}: ${e.broken.join("; ")}`);
    }
  }
  if (broken.length > 0) throw new BackupError("restore.chain_broken", `the restored chains do not verify: ${broken.join(" | ")}`);
  return projects.length;
}

function tar(args: readonly string[], what: string, failure: "backup.failed" | "restore.failed"): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["ignore", "ignore", "pipe"], timeout: TAR_TIMEOUT_MS });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (e) => reject(new BackupError(failure, `${what} failed: ${e.message}`)));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new BackupError(failure, `${what} failed: ${stderr.trim() || `exit ${code}`}`))));
  });
}

const stamp = (now: Date): string => now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

/** Extracts `archive` into an empty folder; refused when it would overwrite a server. */
async function extract(archive: string, into: string): Promise<void> {
  if (existsSync(into) && readdirSync(into).length > 0) throw new BackupError("restore.target_not_empty", `${into} is not empty; restore into an empty volume, then point the server at it`);
  mkdirSync(into, { recursive: true });
  // No owners from the archive, and no member outside the folder (tar refuses `..` and strips a leading /).
  await tar(["-xzf", archive, "-C", into, "--no-same-owner"], `extracting ${basename(archive)}`, "restore.failed");
}

/**
 * Backs the volume up into the policy's folder, then restores the archive
 * into a scratch folder and verifies every project's chains there. Records
 * the outcome in backups.jsonl and keeps the newest `keep` verified archives.
 * Throws BackupError when the archive cannot be made or does not verify; an
 * unverified archive is removed, never kept as a backup.
 */
export async function backupServer(dataDir: string, policy: BackupPolicy, now: Date): Promise<BackupResult> {
  const dir = backupDir(dataDir, policy);
  mkdirSync(dir, { recursive: true });
  const archive = join(dir, `terafactory-${stamp(now)}.tar.gz`);
  const scratch = mkdtempSync(join(tmpdir(), "tera-backup-"));
  try {
    await snapshot(dataDir, join(scratch, "volume"));
    await tar(["-czf", archive, "-C", join(scratch, "volume"), "."], "archiving the volume", "backup.failed");
    let projects: number;
    try {
      await extract(archive, join(scratch, "restored"));
      projects = verifyRestored(join(scratch, "restored"));
    } catch (e) {
      rmSync(archive, { force: true });
      throw e instanceof BackupError ? new BackupError("backup.unverified", `the backup did not restore cleanly, so it was not kept: ${e.message}`) : e;
    }
    const result = { archive, bytes: statSync(archive).size, projects };
    appendFileSync(logPath(dir), `${JSON.stringify({ schema_version: 1, at: now.toISOString(), outcome: "verified", archive: basename(archive), bytes: result.bytes, projects })}\n`);
    prune(dir, policy.keep);
    return result;
  } catch (e) {
    if (e instanceof BackupError) appendFileSync(logPath(dir), `${JSON.stringify({ schema_version: 1, at: now.toISOString(), outcome: "failed", failure_mode: e.failure_mode, detail: e.message })}\n`);
    throw e;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function prune(dir: string, keep: number): void {
  const archives = readdirSync(dir).filter((n) => ARCHIVE.test(n)).sort();
  for (const old of archives.slice(0, Math.max(0, archives.length - keep))) unlinkSync(join(dir, old));
}

/** The newest verified backup's time, or null when there is none. */
export function lastBackupAt(dir: string): Date | null {
  if (!existsSync(dir)) return null;
  const newest = readdirSync(dir).map((n) => ARCHIVE.exec(n)?.[1]).filter((s): s is string => s !== undefined).sort().at(-1);
  if (!newest) return null;
  return new Date(`${newest.slice(0, 4)}-${newest.slice(4, 6)}-${newest.slice(6, 8)}T${newest.slice(9, 11)}:${newest.slice(11, 13)}:${newest.slice(13, 15)}Z`);
}

/**
 * Restores `archive` into the empty `dataDir` and verifies every project's
 * chains there; the server is then started on it. Returns the number of
 * projects restored. Throws BackupError: restore.target_not_empty,
 * restore.failed, restore.chain_broken.
 */
export async function restoreServer(archive: string, dataDir: string): Promise<number> {
  if (!existsSync(archive)) throw new BackupError("restore.failed", `${archive} does not exist`);
  await extract(archive, dataDir);
  return verifyRestored(dataDir);
}

