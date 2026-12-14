// Declared context providers (FR-CONTEXT-01, ADR-060, design.md
// §11.9). terafactory indexes nothing itself: each `context.providers[]`
// entry is an MCP server the agent reaches through its own mechanism —
// `mcpServers` on an ACP session, `mcp_servers` config on a Codex thread.
// A provider that cannot be started here is left out and reported as a
// non-fatal `context.unavailable`; the session proceeds without it.

import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export interface DeclaredProvider {
  readonly id: string;
  readonly kind: "mcp";
  readonly command?: string;
  readonly url?: string;
}

/** Tools that only read, which a session that may not write may still call: all of the provider's but these. */
export interface ReadsOnly {
  readonly except: readonly string[];
}

/** A provider the session is given: a local command (split into program and arguments) or a remote URL. */
export type ContextProvider =
  | { readonly id: string; readonly command: string; readonly args: readonly string[]; readonly readsOnly?: ReadsOnly }
  | { readonly id: string; readonly url: string; readonly readsOnly?: ReadsOnly };

/**
 * Whether a tool call, as an ACP agent titles it (`mcp__<provider>__<tool>`),
 * is a read-only tool of one of `providers`: a low-autonomy session may call
 * it without asking, since it reads context and changes nothing.
 */
export function readOnlyProviderTool(title: string | undefined, providers: readonly ContextProvider[]): boolean {
  if (!title) return false;
  return providers.some((p) => {
    const prefix = `mcp__${p.id}__`;
    return p.readsOnly !== undefined && title.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(title.slice(prefix.length)) && !p.readsOnly.except.includes(title.slice(prefix.length));
  });
}

export interface UnavailableProvider {
  readonly id: string;
  readonly reason: "no_command_or_url" | "command_not_found" | "command_unparseable" | "graph_missing";
}

/** Splits a command line on spaces, honouring single and double quotes; null when a quote is left open. */
export function splitCommand(line: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let quote: string | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

/** Whether `program` (a path, or a name looked up on PATH) can be run here. */
export function onPath(program: string, env: NodeJS.ProcessEnv): boolean {
  const candidates = isAbsolute(program) || program.includes("/") ? [program] : (env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, program));
  return candidates.some((c) => {
    try {
      accessSync(c, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * The declared providers this machine can give a session, and the ones it
 * cannot with why. A command is available when its program is on PATH; a
 * URL is given to the agent as declared, and the agent reports it if it
 * cannot connect. Never throws.
 */
export function resolveContextProviders(declared: readonly DeclaredProvider[], env: NodeJS.ProcessEnv = process.env): { readonly available: readonly ContextProvider[]; readonly unavailable: readonly UnavailableProvider[] } {
  const available: ContextProvider[] = [];
  const unavailable: UnavailableProvider[] = [];
  for (const p of declared) {
    if (p.command !== undefined) {
      const words = splitCommand(p.command);
      if (!words || words.length === 0) unavailable.push({ id: p.id, reason: "command_unparseable" });
      else if (!onPath(words[0]!, env)) unavailable.push({ id: p.id, reason: "command_not_found" });
      else available.push({ id: p.id, command: words[0]!, args: words.slice(1) });
    } else if (p.url !== undefined) {
      available.push({ id: p.id, url: p.url });
    } else {
      unavailable.push({ id: p.id, reason: "no_command_or_url" });
    }
  }
  return { available, unavailable };
}

/** ACP `session/new` / `session/load` mcpServers: stdio servers, and HTTP ones by URL. */
export function acpMcpServers(providers: readonly ContextProvider[]): unknown[] {
  return providers.map((p) => ("url" in p ? { type: "http", name: p.id, url: p.url, headers: [] } : { name: p.id, command: p.command, args: [...p.args], env: [] }));
}

/** Codex `thread/start` / `thread/resume` config overrides: the same shape as `[mcp_servers.<id>]` in config.toml. */
export function codexMcpConfig(providers: readonly ContextProvider[]): { readonly mcp_servers: Record<string, unknown> } | undefined {
  if (providers.length === 0) return undefined;
  return { mcp_servers: Object.fromEntries(providers.map((p) => [p.id, "url" in p ? { url: p.url } : { command: p.command, args: [...p.args] }])) };
}
