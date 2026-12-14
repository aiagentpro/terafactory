// Shared by the context-provider tests, open and extension-supplied alike.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
export const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

export async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

/** A PATH holding one executable, `memory-mcp`. */
export function binWithServer(): string {
  const bin = mkdtempSync(join(tmpdir(), "tera-ctx-bin-"));
  writeFileSync(join(bin, "memory-mcp"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "memory-mcp"), 0o755);
  return bin;
}
