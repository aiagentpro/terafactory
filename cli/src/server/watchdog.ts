// The Team Server's watchdog (AC3–AC4, design.md §11.10): once a
// minute it starts again a project's line whose process has gone (unless a
// person stopped it), tells the leads when a line is not working (backing
// off, or no pass for far longer than its interval; ), tells Admins
// when a pass fails for a connection or credential, or when the server
// cannot restart a line or back itself up, and makes the scheduled backup.
// Each finding is one JSON line on stdout for the log shipper, and each
// person is told once per finding until it clears. It never stops the server.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { readLine, lineStopped, type LineStatus } from "../loop/line.ts";
import { notifyPeople, type DeliveryResult, type PersonalNotice } from "../audit/people-notify.ts";
import { backupDir, backupServer, BackupError, lastBackupAt, DEFAULT_BACKUP, type BackupPolicy } from "./backup.ts";

/** How often the watchdog looks. */
export const WATCHDOG_INTERVAL_MS = 60_000;
// A line with no pass for this many of its intervals is not working, though its process lives.
const OVERDUE_INTERVALS = 3;
// A pass failing for one of these is an account or a connection, for an Admin to fix on Connections.
const CONNECTION_FAILURE = /^(tracker|git_host|credentials|connections|adapter)\./;
// After a failed backup, the next try waits this long rather than a minute.
const BACKUP_RETRY_MS = 60 * 60_000;

export type Finding =
  | { readonly kind: "line_restarted"; readonly project: string }
  | { readonly kind: "line_restart_failed"; readonly project: string }
  | { readonly kind: "line_not_working"; readonly project: string; readonly detail: string }
  | { readonly kind: "connection_failed"; readonly project: string; readonly detail: string }
  | { readonly kind: "backup_made"; readonly detail: string }
  | { readonly kind: "backup_failed"; readonly detail: string };

export interface WatchdogDeps {
  readonly dataDir: string;
  readonly projects: () => readonly { readonly name: string; readonly root: string }[];
  readonly backup: () => BackupPolicy | undefined;
  readonly startLine: (root: string) => { readonly ok: boolean };
  readonly now: () => Date;
  /** Tells the people a notice concerns; notifyPeople by default. */
  readonly notify?: (root: string, notice: PersonalNotice) => Promise<readonly DeliveryResult[]>;
  readonly log: (line: string) => void;
  readonly floorUrl?: string;
}

/** What a line's status says is wrong with it, or null when it is working. */
export function lineTrouble(status: LineStatus, now: Date): { readonly kind: "line_not_working" | "connection_failed"; readonly detail: string } | null {
  const failed = status.last_pass?.error !== undefined;
  if (failed && CONNECTION_FAILURE.test(status.last_pass?.failure_mode ?? "")) return { kind: "connection_failed", detail: `${status.last_pass!.failure_mode}: ${status.last_pass!.error}` };
  if (status.state === "backing_off" && failed) return { kind: "line_not_working", detail: `backing off after a failed pass: ${status.last_pass!.error}` };
  const last = Date.parse(status.last_pass?.finished_at ?? status.started_at);
  if (status.state !== "paused" && Number.isFinite(last) && now.getTime() - last > OVERDUE_INTERVALS * status.interval_ms) return { kind: "line_not_working", detail: `no pass since ${new Date(last).toISOString()}` };
  return null;
}

/** A watchdog whose `tick` looks once; the server calls it every WATCHDOG_INTERVAL_MS. */
export function createWatchdog(deps: WatchdogDeps): { tick: () => Promise<readonly Finding[]> } {
  // Each open finding, so a person is told once and again only after it cleared.
  const open = new Set<string>();
  let backupFailedAt = Number.NEGATIVE_INFINITY;
  const notify = deps.notify ?? ((root, notice) => notifyPeople(root, notice));
  const link = (path: string): { link?: string } => (deps.floorUrl ? { link: `${deps.floorUrl.replace(/\/$/, "")}${path}` } : {});

  const report = async (f: Finding, root: string | undefined, notice: Omit<PersonalNotice, "link"> | null, path: string): Promise<void> => {
    deps.log(JSON.stringify({ event: `server.${f.kind}`, at: deps.now().toISOString(), ...f }));
    if (!notice || !root) return;
    for (const r of await notify(root, { ...notice, ...link(path) })) {
      if (!r.ok) deps.log(JSON.stringify({ event: "server.notify_failed", at: deps.now().toISOString(), to: r.to, reason: r.reason ?? "adapter_error" }));
    }
  };
  const once = (key: string, present: boolean): boolean => {
    if (!present) {
      open.delete(key);
      return false;
    }
    if (open.has(key)) return false;
    open.add(key);
    return true;
  };

  return {
    async tick() {
      const findings: Finding[] = [];
      const now = deps.now();
      const projects = deps.projects();
      for (const p of projects) {
        if (!existsSync(join(p.root, "agentic.config.yaml"))) continue;
        let status = readLine(p.root);
        if (status === null) {
          if (lineStopped(p.root)) continue;
          const restarted = deps.startLine(p.root).ok;
          const f: Finding = restarted ? { kind: "line_restarted", project: p.name } : { kind: "line_restart_failed", project: p.name };
          findings.push(f);
          const tell = once(`restart:${p.name}`, !restarted);
          await report(f, p.root, tell ? { event: "server_failing", subject: `${p.name}: the server cannot start the line`, lines: ["The line's process stopped and could not be started again; read the server's logs."] } : null, "/floor");
          status = readLine(p.root);
          if (status === null) continue;
        } else open.delete(`restart:${p.name}`);
        const trouble = lineTrouble(status, now);
        for (const kind of ["line_not_working", "connection_failed"] as const) {
          if (!once(`${kind}:${p.name}`, trouble?.kind === kind)) continue;
          const f: Finding = { kind, project: p.name, detail: trouble!.detail };
          findings.push(f);
          await report(f, p.root, kind === "line_not_working"
            ? { event: "line_stopped", subject: `${p.name}: the line is not working`, lines: [trouble!.detail.slice(0, 300), "Restart it from the floor once the cause is fixed."] }
            : { event: "connection_failed", subject: `${p.name}: an account or connection failed`, lines: [trouble!.detail.slice(0, 300), "Check Connections."] }, kind === "line_not_working" ? "/floor" : "/floor/connections");
        }
      }
      const policy = deps.backup() ?? DEFAULT_BACKUP;
      const last = lastBackupAt(backupDir(deps.dataDir, policy));
      const due = last === null || now.getTime() - last.getTime() >= policy.every_hours * 3_600_000;
      if (due && now.getTime() - backupFailedAt >= BACKUP_RETRY_MS) {
        // The first project's people hear about the server's own trouble: Admins are the same on every project of a server.
        const root = projects[0]?.root;
        try {
          const made = await backupServer(deps.dataDir, policy, now);
          const f: Finding = { kind: "backup_made", detail: `${made.archive} (${made.bytes} bytes, ${made.projects} projects verified)` };
          findings.push(f);
          once("backup", false);
          await report(f, root, null, "");
        } catch (e) {
          if (!(e instanceof BackupError)) throw e;
          backupFailedAt = now.getTime();
          const f: Finding = { kind: "backup_failed", detail: e.message };
          findings.push(f);
          await report(f, root, once("backup", true) ? { event: "server_failing", subject: "The server's backup failed", lines: [e.message.slice(0, 300)] } : null, "/floor");
        }
      }
      return findings;
    },
  };
}
