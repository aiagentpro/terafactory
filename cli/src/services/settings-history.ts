// Each change to the settings the platform keeps (ADR-085): a new
// version, and an operator_action change_settings on the project's settings
// run, so who changed what is in the event log the platform ships and
// verifies with every other record.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { configPathFor, currentSettings, importRepositorySettings, managedFilePath, settingsDigest, settingsDirFor, settingsManaged, writeManagedFile, writeSettingsVersion, type ManagedFile, type ManagedFileVersion, type SettingsVersion } from "../config/managed-settings.ts";
import { WORKFLOW_MD } from "../config/default-workflow.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import type { Role } from "../floor/roles.ts";
import { RunRegistry } from "../loop/run-registry.ts";
import type { Writer } from "../loop/state-machine.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import { notesFromAgentsMd } from "./agent-notes.ts";
import { readNarrativeFile } from "./narrative.ts";

const SETTINGS_WRITER: Writer = { kind: "system", component: "settings" };
// Local git on the checkout; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// The settings run's id, kept beside the versions so every change lands on one run.
const RUN_FILE = "run-id";

/** Who made a change: a person on the floor, or terafactory itself (an import). */
export interface SettingsActor {
  readonly id: string;
  readonly roles: readonly Role[];
}

/**
 * Makes what was written to the settings file for `root` the next version,
 * recorded as who changed it and why. Null when the file is what the
 * current version already holds, or the platform does not keep the
 * project's settings.
 */
export function recordSettingsChange(root: string, summary: string, who?: SettingsActor, env: NodeJS.ProcessEnv = process.env): SettingsVersion | null {
  const current = currentSettings(root, env);
  if (!current) return null;
  const text = readFileSync(configPathFor(root, env), "utf8");
  if (settingsDigest(text) === current.digest) return null;
  const version = writeSettingsVersion(root, text, who?.id ?? "terafactory", summary, env);
  recordOperatorAction(root, { id: who?.id ?? "terafactory", roles: who?.roles ?? [], provider: "local" }, {
    runId: settingsRun(root, version.digest, env), action: "change_settings", target: `settings v${version.version}`, outcome: summary,
  });
  return version;
}

/** The first time the platform reads a project: the repository's settings become version 1, recorded as an import; then its workflow and notes (ADR-090). */
export function keepRepositorySettings(checkout: string, env: NodeJS.ProcessEnv = process.env, summary?: string): SettingsVersion | null {
  const version = importRepositorySettings(checkout, env, undefined, summary);
  if (version) recordOperatorAction(checkout, { id: "terafactory", roles: [], provider: "local" }, { runId: settingsRun(checkout, version.digest, env), action: "change_settings", target: `settings v${version.version}`, outcome: version.summary });
  keepRepositoryFiles(checkout, env);
  return version;
}

/**
 * A managed file of the project at `root` changed: on the platform, its next
 * version, recorded as who changed it and why (null when nothing changed);
 * off it, the repository's file is written for its caller to commit.
 */
export function recordManagedFile(root: string, name: ManagedFile, text: string, summary: string, who?: SettingsActor, env: NodeJS.ProcessEnv = process.env): ManagedFileVersion | null {
  if (!settingsManaged(root, env)) {
    writeFileSync(managedFilePath(root, name, env), text);
    return null;
  }
  const version = writeManagedFile(root, name, text, who?.id ?? "terafactory", summary, env);
  if (version) {
    recordOperatorAction(root, { id: who?.id ?? "terafactory", roles: who?.roles ?? [], provider: "local" }, {
      runId: settingsRun(root, currentSettings(root, env)!.digest, env), action: "change_settings", target: `${name} v${version.version}`, outcome: summary,
    });
  }
  return version;
}

/**
 * Once its settings are kept, a hosted project's workflow and terafactory's
 * notes are taken in, each once (ADR-090 D3): the repository's WORKFLOW.md
 * or terafactory's default, and from its AGENTS.md only what terafactory
 * wrote there before. The repository's files are read, never changed.
 */
export function keepRepositoryFiles(checkout: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!settingsManaged(checkout, env)) return;
  excludePlatformFiles(checkout);
  const at = shortHead(checkout);
  if (!existsSync(managedFilePath(checkout, "WORKFLOW.md", env))) {
    // The repository's own is the one it committed; a file setup has just written is terafactory's default.
    const own = spawnSync("git", ["show", "HEAD:WORKFLOW.md"], { cwd: checkout, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    const committed = own.status === 0;
    recordManagedFile(checkout, "WORKFLOW.md", committed ? own.stdout : WORKFLOW_MD, committed ? `imported from the repository's WORKFLOW.md${at}` : "terafactory's default workflow", undefined, env);
  }
  if (!existsSync(managedFilePath(checkout, "AGENTS.md", env))) {
    const own = join(checkout, "AGENTS.md");
    // The narrative setup wrote beside the repository's files is taken in with the survey and promoted lessons.
    recordManagedFile(checkout, "AGENTS.md", notesFromAgentsMd(`${existsSync(own) ? readFileSync(own, "utf8") : ""}\n${readNarrativeFile(checkout)}`), "terafactory's notes on the repository", undefined, env);
  }
}

// What a platform checkout keeps beside the repository's files and must never show as a change to them.
const LOCAL_EXCLUDES = [".terafactory/", ".env", "AGENTS.memory.md"] as const;

/** Adds the platform checkout's own files to .git/info/exclude, once: ignored here, with nothing written to the repository. */
export function excludePlatformFiles(cwd: string): void {
  const r = spawnSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0) return;
  const path = join(cwd, r.stdout.trim());
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const missing = LOCAL_EXCLUDES.filter((p) => !existing.split("\n").includes(p));
  if (missing.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${existing}${existing === "" || existing.endsWith("\n") ? "" : "\n"}# terafactory, this checkout only\n${missing.join("\n")}\n`);
}

/** " at <short commit>" for the checkout's HEAD, or nothing when it cannot be read. */
function shortHead(checkout: string): string {
  const r = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: checkout, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return r.status === 0 ? ` at ${r.stdout.trim()}` : "";
}

/** The project's settings run: made with the first change, then each change is recorded on it. */
function settingsRun(root: string, digest: string, env: NodeJS.ProcessEnv): string {
  const pointer = join(settingsDirFor(root, env)!, RUN_FILE);
  const known = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "";
  if (known && existsSync(join(runtimeDir(root), "runs", known))) return known;
  const runId = newTraceId();
  RunRegistry.create(join(runtimeDir(root), "runs", runId), "settings", SETTINGS_WRITER, digest, { runId });
  writeFileSync(pointer, `${runId}\n`, { mode: 0o600 });
  return runId;
}
