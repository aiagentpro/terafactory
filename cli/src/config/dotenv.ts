// .env file parser — loads KEY=VALUE pairs without shelling out or eval.
//
// Design constraints:
//   - No dependencies beyond Node builtins.
//   - Never eval shell expressions (lines containing $( or `) are skipped).
//   - Shell env always wins over .env file values (caller responsibility).
//   - Missing files are silently ignored — not every consumer has a .env.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { registerSecretValues } from "../harness/redaction.ts";
import { readSealedEnv } from "../secrets/credential-store.ts";

/**
 * Parses a single .env file into a key-value record.
 *
 * Supported:
 *   KEY=value
 *   KEY="quoted value"
 *   KEY='single quoted'
 *   export KEY=value
 *   # full-line comments
 *   blank lines
 *
 * Skipped:
 *   Lines with shell expressions: $( or backtick
 *   Lines where key contains characters outside [A-Za-z0-9_]
 *   Lines with no = sign
 */
export function parseDotEnv(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};

  const content = readFileSync(filePath, "utf8");
  const result: Record<string, string> = {};

  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) continue;

    // Strip optional `export ` prefix (common in shell-sourced env files).
    const stripped = line.startsWith("export ") ? line.slice(7).trimStart() : line;

    const eqIdx = stripped.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = stripped.slice(0, eqIdx).trim();
    // Keys must be valid POSIX variable names.
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let rawValue = stripped.slice(eqIdx + 1);

    // Skip shell expressions — they cannot be safely evaluated statically.
    if (rawValue.includes("$(") || rawValue.includes("`")) continue;

    rawValue = unquote(rawValue);

    result[key] = rawValue;
  }

  return result;
}

function unquote(raw: string): string {
  if (raw.length < 2) return raw;
  const first = raw[0];
  const last = raw[raw.length - 1];

  if (first === '"' && last === '"') {
    // Double-quoted: unescape \" and \\
    return raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (first === "'" && last === "'") {
    // Single-quoted: no escape processing
    return raw.slice(1, -1);
  }
  return raw;
}

/**
 * Loads .env (base) and .env.<targetEnv> (override) from a consumer root.
 * The env-specific file wins on any conflicting key.
 * Missing files are silently skipped.
 */
export function loadDotEnv(consumerRoot: string, targetEnv?: string): Record<string, string> {
  // A unit's worktree has none of the repository's own connections: they are its main checkout's.
  const main = mainCheckoutOf(consumerRoot);
  const fromMain = main === null ? {} : { ...parseDotEnv(join(main, ".env")), ...readSealedEnv(main) };
  // Connections saved on the platform are sealed in place of .env.
  const base = { ...fromMain, ...parseDotEnv(join(consumerRoot, ".env")), ...readSealedEnv(consumerRoot) };
  if (!targetEnv) return base;
  return { ...base, ...parseDotEnv(join(consumerRoot, `.env.${targetEnv}`)) };
}

// A local git query; a second is generous.
const GIT_TIMEOUT_MS = 5_000;

/** The main checkout a linked worktree belongs to, or null when `root` is not one (a .git file, not a folder, marks it). */
export function mainCheckoutOf(root: string): string | null {
  const marker = join(root, ".git");
  if (!existsSync(marker) || statSync(marker).isDirectory()) return null;
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0 || r.error) return null;
  const main = dirname(r.stdout.trim());
  return resolve(main) === resolve(root) ? null : main;
}

/**
 * Merges .env vars into process.env without overwriting variables already
 * set in the shell. Call once at CLI startup before dispatching commands.
 * Shell env always wins — this is the expected precedence for 12-factor apps.
 */
export function applyDotEnvToProcess(consumerRoot: string): void {
  const vars = loadDotEnv(consumerRoot, process.env["TERA_TARGET_ENV"]);
  // The .env files are the configured secret store: their values are redacted everywhere.
  registerSecretValues(Object.values(vars));
  for (const [key, value] of Object.entries(vars)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
