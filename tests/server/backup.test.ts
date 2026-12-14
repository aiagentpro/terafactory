// AC3–AC4: a Team Server backs its volume up on a schedule and on
// demand; a backup is kept only once a restore of it verifies every
// project's chains; a restore refuses a volume in use and a tampered chain;
// and the watchdog restarts a dead line, tells the right people once about a
// line that is not working, a failed connection or a failed backup.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { backupServer, restoreServer, lastBackupAt, BackupError } from "../../cli/src/server/backup.ts";
import { createWatchdog, lineTrouble } from "../../cli/src/server/watchdog.ts";
import { checkServerConfig, ServerConfigError } from "../../cli/src/server/server-config.ts";
import { runBackupCommand } from "../../cli/src/cli/server.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { linePath, type LineStatus } from "../../cli/src/loop/line.ts";
import type { PersonalNotice } from "../../cli/src/audit/people-notify.ts";

const SCHEDULER = { kind: "system" as const, component: "scheduler" };
const NOW = new Date("2026-10-06T09:00:00Z");

/** A volume with one project whose run has a chained event log, a worktree and a cache. */
function volume(): { data: string; project: string; cleanup: () => void } {
  const data = mkdtempSync(join(tmpdir(), "tera-vol-"));
  const project = join(data, "repos", "demo");
  mkdirSync(join(project, ".git"), { recursive: true });
  writeFileSync(join(project, "agentic.config.yaml"), "project:\n  name: demo\n");
  writeFileSync(join(data, "server.yaml"), "projects:\n  - name: demo\n    repo: https://example.test/demo.git\n");
  writeFileSync(join(data, "server.json"), JSON.stringify({ schema_version: 1, created_at: NOW.toISOString(), starts: [] }));
  const registry = RunRegistry.create(join(runtimeDir(project), "runs", "RUN-1"), "unit/U1", SCHEDULER, "sha256:" + "1".repeat(64), { runId: "RUN-1" });
  registry.transitionUnit("U1", "planned", SCHEDULER);
  mkdirSync(join(runtimeDir(project), "worktrees", "U1"), { recursive: true });
  writeFileSync(join(runtimeDir(project), "worktrees", "U1", "big.bin"), "x".repeat(1024));
  mkdirSync(join(data, "home", ".cache"), { recursive: true });
  writeFileSync(join(data, "home", ".cache", "c"), "cache");
  return { data, project, cleanup: () => rmSync(data, { recursive: true, force: true }) };
}

const runEvents = (root: string): string => join(runtimeDir(root), "runs", "RUN-1", "events.jsonl");

describe("Team Server backups", () => {
  it("backs up, verifies by restoring, leaves worktrees and caches out, and restores into an empty volume", async () => {
    const v = volume();
    const target = mkdtempSync(join(tmpdir(), "tera-restore-"));
    try {
      const made = await backupServer(v.data, { every_hours: 24, keep: 7 }, NOW);
      assert.equal(made.projects, 1);
      assert.match(made.archive, /backups\/terafactory-20261006T090000Z\.tar\.gz$/);
      assert.deepEqual(lastBackupAt(join(v.data, "backups")), NOW);
      const log = readFileSync(join(v.data, "backups", "backups.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(log.at(-1).outcome, "verified");
      const members = spawnSync("tar", ["-tzf", made.archive], { encoding: "utf8" }).stdout;
      assert.match(members, /repos\/demo\/\.terafactory\/runtime\/runs\/RUN-1\/events\.jsonl/);
      assert.doesNotMatch(members, /worktrees|\.cache|backups\//, "made again from git and registries, never archived");

      assert.equal(await restoreServer(made.archive, target), 1);
      assert.equal(readFileSync(runEvents(join(target, "repos", "demo")), "utf8"), readFileSync(runEvents(v.project), "utf8"));
      await assert.rejects(restoreServer(made.archive, target), (e: unknown) => e instanceof BackupError && e.failure_mode === "restore.target_not_empty", "never over a volume in use");
    } finally {
      v.cleanup();
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("keeps no archive whose chains do not verify, and records the failure", async () => {
    const v = volume();
    try {
      const path = runEvents(v.project);
      writeFileSync(path, readFileSync(path, "utf8").replace("planned", "verifying"));
      await assert.rejects(backupServer(v.data, { every_hours: 24, keep: 7 }, NOW), (e: unknown) => e instanceof BackupError && e.failure_mode === "backup.unverified" && /demo/.test(e.message));
      assert.deepEqual(readdirSync(join(v.data, "backups")).filter((n) => n.endsWith(".tar.gz")), []);
      assert.equal(JSON.parse(readFileSync(join(v.data, "backups", "backups.jsonl"), "utf8").trim()).outcome, "failed");
    } finally {
      v.cleanup();
    }
  });

  it("refuses to restore an archive with a tampered chain", async () => {
    const v = volume();
    const target = mkdtempSync(join(tmpdir(), "tera-restore-"));
    const staged = mkdtempSync(join(tmpdir(), "tera-staged-"));
    try {
      const made = await backupServer(v.data, { every_hours: 24, keep: 7 }, NOW);
      spawnSync("tar", ["-xzf", made.archive, "-C", staged]);
      const path = runEvents(join(staged, "repos", "demo"));
      writeFileSync(path, readFileSync(path, "utf8").replace("planned", "verifying"));
      const tampered = join(staged, "..", `${staged.split("/").pop()}.tar.gz`);
      spawnSync("tar", ["-czf", tampered, "-C", staged, "."]);
      await assert.rejects(restoreServer(tampered, target), (e: unknown) => e instanceof BackupError && e.failure_mode === "restore.chain_broken");
      rmSync(tampered, { force: true });
    } finally {
      v.cleanup();
      rmSync(target, { recursive: true, force: true });
      rmSync(staged, { recursive: true, force: true });
    }
  });

  it("keeps the newest archives the policy names", async () => {
    const v = volume();
    try {
      for (let d = 1; d <= 4; d++) await backupServer(v.data, { every_hours: 24, keep: 2 }, new Date(NOW.getTime() + d * 86_400_000));
      assert.deepEqual(readdirSync(join(v.data, "backups")).filter((n) => n.endsWith(".tar.gz")), ["terafactory-20261009T090000Z.tar.gz", "terafactory-20261010T090000Z.tar.gz"]);
    } finally {
      v.cleanup();
    }
  });

  it("server.yaml's backup is checked, and the command backs up and restores", async () => {
    assert.throws(() => checkServerConfig({ projects: [], backup: { every_hours: 0 } }), ServerConfigError);
    assert.throws(() => checkServerConfig({ projects: [], backup: { keep: 0 } }), ServerConfigError);
    assert.throws(() => checkServerConfig({ projects: [], backup: { dir: "relative" } }), ServerConfigError);
    assert.deepEqual(checkServerConfig({ projects: [], backup: { dir: "/backups" } }).backup, { every_hours: 24, keep: 7, dir: "/backups" });
    const v = volume();
    const target = join(mkdtempSync(join(tmpdir(), "tera-restore-")), "data");
    const out: string[] = [];
    const err: string[] = [];
    try {
      assert.equal(await runBackupCommand(["backup", "--data", v.data], {}, NOW, (t) => out.push(t), (t) => err.push(t)), 0, err.join(""));
      const archive = join(v.data, "backups", "terafactory-20261006T090000Z.tar.gz");
      assert.equal(await runBackupCommand(["restore", "--data", target], {}, NOW, (t) => out.push(t), (t) => err.push(t)), 64);
      assert.equal(await runBackupCommand(["restore", archive, "--data", target], {}, NOW, (t) => out.push(t), (t) => err.push(t)), 0, err.join(""));
      assert.match(out.join(""), /Restored 1 project\(s\)/);
      assert.equal(await runBackupCommand(["restore", archive, "--data", target], {}, NOW, (t) => out.push(t), (t) => err.push(t)), 1);
      assert.match(err.join(""), /restore\.target_not_empty/);
    } finally {
      v.cleanup();
      rmSync(join(target, ".."), { recursive: true, force: true });
    }
  });
});

const status = (over: Partial<LineStatus>): LineStatus => ({
  schema_version: 1, pid: process.pid, host: hostname(), started_at: "2026-10-06T08:00:00Z", interval_ms: 30_000, state: "waiting", next_pass_at: null,
  last_pass: { started_at: "2026-10-06T08:59:00Z", finished_at: "2026-10-06T08:59:30Z", dispatched: 0, halted: 0 }, ...over,
});

describe("the Team Server's watchdog", () => {
  it("reads what is wrong with a line from its status", () => {
    assert.equal(lineTrouble(status({}), NOW), null);
    assert.equal(lineTrouble(status({ state: "backing_off", last_pass: { started_at: "a", finished_at: "2026-10-06T08:59:30Z", dispatched: 0, halted: 0, error: "boom" } }), NOW)?.kind, "line_not_working");
    assert.equal(lineTrouble(status({ last_pass: { started_at: "a", finished_at: "2026-10-06T08:59:30Z", dispatched: 0, halted: 0, error: "401", failure_mode: "tracker.auth_failed" } }), NOW)?.kind, "connection_failed");
    assert.equal(lineTrouble(status({ last_pass: { started_at: "a", finished_at: "2026-10-06T08:00:00Z", dispatched: 0, halted: 0 } }), NOW)?.kind, "line_not_working", "no pass for an hour on a 30 s interval");
    assert.equal(lineTrouble(status({ state: "paused", last_pass: { started_at: "a", finished_at: "2026-10-06T08:00:00Z", dispatched: 0, halted: 0 } }), NOW), null, "a paused line is not trouble");
  });

  it("restarts a dead line, tells the leads once about a line not working, and backs up when due", async () => {
    const v = volume();
    const told: PersonalNotice[] = [];
    const logged: string[] = [];
    const started: string[] = [];
    let clock = NOW;
    const dog = createWatchdog({
      dataDir: v.data, projects: () => [{ name: "demo", root: v.project }], backup: () => undefined, now: () => clock,
      startLine: (root) => {
        started.push(root);
        return { ok: true };
      },
      notify: async (_root, notice) => {
        told.push(notice);
        return [{ to: "lead", ok: true }];
      },
      log: (l) => logged.push(l), floorUrl: "https://tera.example.test/",
    });
    try {
      const first = await dog.tick();
      assert.deepEqual(started, [v.project], "no line process: started again");
      assert.deepEqual(first.map((f) => f.kind), ["line_restarted", "backup_made"]);
      assert.ok(existsSync(join(v.data, "backups")), "the first tick backs up at once");

      writeFileSync(linePath(v.project), JSON.stringify(status({ state: "backing_off", last_pass: { started_at: "a", finished_at: "2026-10-06T08:59:30Z", dispatched: 0, halted: 0, error: "tracker down" } })));
      clock = new Date(NOW.getTime() + 60_000);
      assert.deepEqual((await dog.tick()).map((f) => f.kind), ["line_not_working"], "the backup is not due again for a day");
      assert.deepEqual((await dog.tick()).map((f) => f.kind), [], "told once while it lasts");
      assert.equal(told.length, 1);
      assert.equal(told[0]!.event, "line_stopped");
      assert.equal(told[0]!.link, "https://tera.example.test/floor");
      assert.ok(logged.every((l) => typeof JSON.parse(l).event === "string"), "every finding is a JSON log line");

      writeFileSync(linePath(v.project), JSON.stringify(status({})));
      await dog.tick();
      writeFileSync(linePath(v.project), JSON.stringify(status({ state: "backing_off", last_pass: { started_at: "a", finished_at: "2026-10-06T08:59:30Z", dispatched: 0, halted: 0, error: "again" } })));
      clock = new Date(NOW.getTime() + 120_000);
      await dog.tick();
      assert.equal(told.length, 2, "told again once it had cleared and came back");
    } finally {
      v.cleanup();
    }
  });

  it("tells Admins once when a backup fails, and does not retry every minute", async () => {
    const v = volume();
    const told: PersonalNotice[] = [];
    let clock = NOW;
    const path = runEvents(v.project);
    writeFileSync(path, readFileSync(path, "utf8").replace("planned", "verifying"));
    // A line that passes rarely, so only the backup is in question here.
    writeFileSync(linePath(v.project), JSON.stringify(status({ interval_ms: 86_400_000 })));
    const dog = createWatchdog({
      dataDir: v.data, projects: () => [{ name: "demo", root: v.project }], backup: () => undefined, now: () => clock, startLine: () => ({ ok: true }),
      notify: async (_r, n) => {
        told.push(n);
        return [];
      },
      log: () => undefined,
    });
    try {
      assert.deepEqual((await dog.tick()).map((f) => f.kind), ["backup_failed"]);
      clock = new Date(NOW.getTime() + 60_000);
      assert.deepEqual((await dog.tick()).map((f) => f.kind), [], "waits before trying again");
      clock = new Date(NOW.getTime() + 61 * 60_000);
      assert.deepEqual((await dog.tick()).map((f) => f.kind), ["backup_failed"]);
      assert.deepEqual(told.map((n) => n.event), ["server_failing"], "told once");
    } finally {
      v.cleanup();
    }
  });
});
