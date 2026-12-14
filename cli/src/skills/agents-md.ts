// Utilities for managing the ## MCP Servers section in a consumer project's
// AGENTS.md. Called by MCP-type skill installers to register/update their
// server entry without touching harness-specific config files.
//
// Entry format uses machine-parseable fence comments so upgrades can
// replace the block without clobbering the rest of the file.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SECTION_HEADING = "## MCP Servers";

/** One MCP server entry to write into AGENTS.md. */
export interface McpServerEntry {
  readonly name: string;
  readonly version: string;
  readonly command: string;
  readonly description: string;
}

function fenceOpen(name: string, version: string): string {
  return `<!-- terafactory-mcp:${name} v${version} -->`;
}

function fenceClose(name: string): string {
  return `<!-- /terafactory-mcp:${name} -->`;
}

function renderEntry(entry: McpServerEntry): string {
  return [
    fenceOpen(entry.name, entry.version),
    `**${entry.name}** — \`${entry.command}@${entry.version}\``,
    entry.description,
    "Configure in your harness MCP settings using the command above.",
    fenceClose(entry.name),
  ].join("\n");
}

/**
 * Upserts an MCP server entry in the consumer project's AGENTS.md.
 * Creates AGENTS.md and the ## MCP Servers section if neither exists.
 * Replaces the fenced block for this server if it already exists (upgrade path).
 * All other content in AGENTS.md is preserved verbatim.
 */
export function upsertMcpServerEntry(consumerRoot: string, entry: McpServerEntry): void {
  const agentsMdPath = join(consumerRoot, "AGENTS.md");
  const existing = existsSync(agentsMdPath) ? readFileSync(agentsMdPath, "utf8") : "";

  const rendered = renderEntry(entry);
  const openFencePattern = new RegExp(`<!-- terafactory-mcp:${entry.name} v[^>]+ -->`);
  const closeFence = fenceClose(entry.name);

  // Replace existing fenced block for this server.
  if (openFencePattern.test(existing)) {
    const start = existing.search(openFencePattern);
    const end = existing.indexOf(closeFence);
    if (end !== -1) {
      const updated =
        existing.slice(0, start) +
        rendered +
        existing.slice(end + closeFence.length);
      writeFileSync(agentsMdPath, updated, "utf8");
      return;
    }
  }

  // Append to existing ## MCP Servers section.
  if (existing.includes(SECTION_HEADING)) {
    const idx = existing.indexOf(SECTION_HEADING) + SECTION_HEADING.length;
    // Insert after the heading and any immediately following blank line.
    const afterHeading = existing.slice(idx);
    const insertOffset = afterHeading.match(/^\n+/) ? afterHeading.match(/^\n+/)![0].length : 0;
    const insertAt = idx + insertOffset;
    const updated =
      existing.slice(0, insertAt) +
      "\n" + rendered + "\n" +
      existing.slice(insertAt);
    writeFileSync(agentsMdPath, updated, "utf8");
    return;
  }

  // Create the section (and the file if absent).
  const base = existing.trimEnd();
  const content = (base ? base + "\n\n" : "") +
    SECTION_HEADING + "\n\n" +
    rendered + "\n";
  writeFileSync(agentsMdPath, content, "utf8");
}

/**
 * Returns true if AGENTS.md already contains an up-to-date entry for
 * this server at the specified version. Used for idempotency checks.
 */
export function mcpEntryIsCurrent(consumerRoot: string, name: string, version: string): boolean {
  const agentsMdPath = join(consumerRoot, "AGENTS.md");
  if (!existsSync(agentsMdPath)) return false;
  const content = readFileSync(agentsMdPath, "utf8");
  return content.includes(fenceOpen(name, version));
}
