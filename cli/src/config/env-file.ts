// Writes to the consumer's git-ignored .env — where secrets live (principle
// B), and which the adapter loader merges into every adapter call. Used by
// `signing init` and the floor's Connections page.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** Sets `key=value`, replacing an existing (optionally `export`-ed) line; the file is created owner-only. */
export function setEnvVar(envPath: string, key: string, value: string): void {
  if (/[\r\n]/.test(value)) throw new Error(`${key}: a value cannot span lines`);
  const lines = existsSync(envPath) ? readFileSync(envPath, "utf8").split("\n") : [];
  const line = `${key}=${value}`;
  const at = lines.findIndex((l) => l.replace(/^export\s+/, "").startsWith(`${key}=`));
  if (at >= 0) {
    if (lines[at] === line) return;
    lines[at] = line;
  } else {
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    lines.push(line, "");
  }
  writeFileSync(envPath, lines.join("\n"), { mode: 0o600 });
}

/** Removes `key` from the env file; true when it was there. Other lines are left as they are. */
export function removeEnvVar(envPath: string, key: string): boolean {
  if (!existsSync(envPath)) return false;
  const lines = readFileSync(envPath, "utf8").split("\n");
  const kept = lines.filter((l) => !l.replace(/^export\s+/, "").startsWith(`${key}=`));
  if (kept.length === lines.length) return false;
  writeFileSync(envPath, kept.join("\n"), { mode: 0o600 });
  return true;
}

/** Adds `.env` to the .gitignore unless a line already ignores it. */
export function ignoreEnvFile(gitignorePath: string): void {
  const text = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  if (text.split("\n").some((l) => [".env", ".env*", "/.env"].includes(l.trim()))) return;
  writeFileSync(gitignorePath, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}.env\n`);
}
