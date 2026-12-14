// A hosted project's settings, kept by the platform (ADR-085):
// `orgs/<org>/settings/<project>/` on the data volume holds the current
// agentic.config.yaml, every version unchanged under versions/, and which is
// current (current.json). The line, the floor and the certifier read it in
// place of the repository's file; a save writes a new version and applies
// at once. Off the platform (no TERA_PLATFORM_DATA) nothing here applies.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { canonicalDigest } from "../runtime/canonical-json.ts";
import { parse as parseYaml } from "yaml";

export const CONFIG_FILE = "agentic.config.yaml";
const CURRENT = "current.json";
const VERSIONS = "versions";
// Settings shows the latest changes; older ones stay in versions/.
const HISTORY_SHOWN = 20;
// Local git on the checkout; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;

/** Which version is in force, who made it and why. */
export interface SettingsVersion {
  readonly schema_version: 1;
  readonly version: number;
  /** `sha256:` over the document's canonical JSON, as a certificate's policy digest is. */
  readonly digest: string;
  readonly changed_at: string;
  readonly changed_by: string;
  readonly summary: string;
}

/**
 * The settings folder of the project whose checkout holds `path` (the
 * checkout, a unit's worktree or a holdout copy under it), or null off the
 * platform or for a path outside every organization's checkouts.
 */
export function settingsDirFor(path: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const data = env["TERA_PLATFORM_DATA"];
  if (!data) return null;
  const rel = relative(join(resolve(data), "orgs"), resolve(path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const [org, repos, project] = rel.split(sep);
  return org && repos === "repos" && project ? join(resolve(data), "orgs", org, "settings", project) : null;
}

/** The settings file in force for the project at `root`: the platform's when it keeps them, else the repository's own. */
export function configPathFor(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = settingsDirFor(root, env);
  return dir && existsSync(join(dir, CURRENT)) ? join(dir, CONFIG_FILE) : join(root, CONFIG_FILE);
}

/** Whether the platform keeps the settings of the project at `root`. */
export function settingsManaged(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = settingsDirFor(root, env);
  return dir !== null && existsSync(join(dir, CURRENT));
}

/** The version in force for the project at `root`, or null when the platform does not keep its settings. */
export function currentSettings(root: string, env: NodeJS.ProcessEnv = process.env): SettingsVersion | null {
  const dir = settingsDirFor(root, env);
  if (!dir || !existsSync(join(dir, CURRENT))) return null;
  return JSON.parse(readFileSync(join(dir, CURRENT), "utf8")) as SettingsVersion;
}

/** `sha256:` over a settings document's canonical JSON; the trusted policy's digest is the same. */
export const settingsDigest = (text: string): string => canonicalDigest(parseYaml(text) ?? null);

/**
 * Writes `text` as the next version for the project at `root` and makes it
 * current; returns it. The version file is written before current.json, so
 * a crash between leaves the previous version in force.
 */
export function writeSettingsVersion(root: string, text: string, changedBy: string, summary: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): SettingsVersion {
  const dir = settingsDirFor(root, env);
  if (!dir) throw new Error(`${root} is not a checkout the platform keeps settings for`);
  const version = (currentSettings(root, env)?.version ?? 0) + 1;
  mkdirSync(join(dir, VERSIONS), { recursive: true, mode: 0o700 });
  // A version, once written, is never rewritten.
  writeFileSync(join(dir, VERSIONS, `${version}.yaml`), text, { flag: "wx", mode: 0o600 });
  atomicWriteFileSync(join(dir, CONFIG_FILE), text);
  const record: SettingsVersion = { schema_version: 1, version, digest: settingsDigest(text), changed_at: now().toISOString(), changed_by: changedBy, summary };
  writeFileSync(join(dir, VERSIONS, `${version}.json`), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  atomicWriteFileSync(join(dir, CURRENT), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/**
 * The first time the platform reads a project whose settings it does not
 * keep yet, the repository's agentic.config.yaml becomes version 1. Null
 * off the platform, when already kept, or when the repository has none.
 */
export function importRepositorySettings(checkout: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date(), summary?: string): SettingsVersion | null {
  if (!settingsDirFor(checkout, env) || settingsManaged(checkout, env)) return null;
  const file = join(checkout, CONFIG_FILE);
  if (!existsSync(file)) return null;
  const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: checkout, encoding: "utf8", timeout: GIT_TIMEOUT_MS }).stdout?.trim();
  return writeSettingsVersion(checkout, readFileSync(file, "utf8"), "terafactory", summary ?? `imported from the repository's ${CONFIG_FILE}${head ? ` at ${head}` : ""}`, env, now);
}

/** The versions kept for the project at `root`, newest first, at most `limit`. */
export function settingsHistory(root: string, limit = HISTORY_SHOWN, env: NodeJS.ProcessEnv = process.env): SettingsVersion[] {
  const dir = settingsDirFor(root, env);
  if (!dir || !existsSync(join(dir, VERSIONS))) return [];
  return readdirSync(join(dir, VERSIONS)).filter((f) => /^\d+\.json$/.test(f)).map((f) => Number(f.slice(0, -5))).sort((a, b) => b - a).slice(0, limit)
    .map((n) => JSON.parse(readFileSync(join(dir, VERSIONS, `${n}.json`), "utf8")) as SettingsVersion);
}

/** Version `n` of the settings kept for the project at `root`, as written; null when it is not kept. */
export function settingsVersionText(root: string, n: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const dir = settingsDirFor(root, env);
  const file = dir ? join(dir, VERSIONS, `${n}.yaml`) : null;
  return file && existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** Removes the settings kept for the project at `root`: a setup that failed leaves nothing taken for set up. */
export function forgetSettings(root: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = settingsDirFor(root, env);
  if (dir) rmSync(dir, { recursive: true, force: true });
}

/**
 * terafactory's own files for a hosted project (ADR-090): its workflow, and
 * its notes to the agent (the repository's description, the codebase
 * narrative, lessons a person promoted). On the platform they are kept
 * beside the settings and never written into the repository; elsewhere they
 * are the repository's own files, as before. The signing keyring is kept the
 * same way, and published to the records branch for offline verification.
 */
export type ManagedFile = "WORKFLOW.md" | "AGENTS.md" | "keyring.json";
const FILE_VERSIONS = "file-versions";

/** Where `name` is for the project at `root`: the platform's copy when it keeps the settings, else the repository's file. */
export function managedFilePath(root: string, name: ManagedFile, env: NodeJS.ProcessEnv = process.env): string {
  const dir = settingsDirFor(root, env);
  return dir && existsSync(join(dir, CURRENT)) ? join(dir, name) : join(root, name);
}

/** One kept version of a managed file: which, who made it and why. */
export interface ManagedFileVersion {
  readonly schema_version: 1;
  readonly file: ManagedFile;
  readonly version: number;
  readonly digest: string;
  readonly changed_at: string;
  readonly changed_by: string;
  readonly summary: string;
}

/**
 * Writes `text` as the next version of `name` for a project whose settings
 * the platform keeps, and makes it current; null when nothing changed. As
 * with the settings, a version once written is never rewritten.
 */
export function writeManagedFile(root: string, name: ManagedFile, text: string, changedBy: string, summary: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): ManagedFileVersion | null {
  const dir = settingsDirFor(root, env);
  if (!dir || !existsSync(join(dir, CURRENT))) throw new Error(`${root} is not a checkout the platform keeps settings for`);
  const path = join(dir, name);
  if (existsSync(path) && readFileSync(path, "utf8") === text) return null;
  const history = join(dir, FILE_VERSIONS, name);
  mkdirSync(history, { recursive: true, mode: 0o700 });
  // Each version is its text (<n> with the file's extension) and its record (<n>.version.json), so a JSON file cannot collide with its record.
  const version = readdirSync(history).filter((f) => /^\d+\.version\.json$/.test(f)).length + 1;
  writeFileSync(join(history, `${version}${extname(name)}`), text, { flag: "wx", mode: 0o600 });
  atomicWriteFileSync(path, text);
  const record: ManagedFileVersion = { schema_version: 1, file: name, version, digest: `sha256:${createHash("sha256").update(text).digest("hex")}`, changed_at: now().toISOString(), changed_by: changedBy, summary };
  writeFileSync(join(history, `${version}.version.json`), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return record;
}
