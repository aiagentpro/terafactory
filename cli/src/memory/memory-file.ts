// AGENTS.memory.md parser/writer.
//
// The memory file is sectioned by canonical headings. Each section
// holds entries appended by workflow exits. We parse it into typed
// entries, mutate the typed view, and write back atomically with the
// section ordering preserved.
//
// Per docs/design.md §19.2 + agents/learn.md.

import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";

export const SECTION_NAMES = [
  "Decisions",
  "Patterns",
  "Anti-patterns",
  "Profile drift",
  "Release outcomes",
  "Run outcomes",
] as const;

export type SectionName = (typeof SECTION_NAMES)[number];

export interface MemoryEntry {
  /** Heading text after `## ` — e.g. `build — 2026-04-29 — 01jq8...`. */
  readonly heading: string;
  /**
   * Workflow name parsed from the heading when it follows the standard
   * `<workflow> — <date> — <trace_id>` form; undefined for human-curated
   * entries with arbitrary headings.
   */
  readonly workflow?: string;
  readonly date?: string;
  readonly traceId?: string;
  /** Full body markdown (no trailing blank line). */
  readonly body: string;
}

export interface MemoryFile {
  /** Section order is canonical (SECTION_NAMES) regardless of input order. */
  readonly sections: ReadonlyMap<SectionName, readonly MemoryEntry[]>;
  /** Lines preceding the first canonical section heading (the file preamble). */
  readonly preamble: string;
  /** Sections found in the input that aren't in SECTION_NAMES; preserved for round-trip safety. */
  readonly unknownSections: readonly { readonly name: string; readonly body: string }[];
}

const ENTRY_PATTERN =
  /^([a-z][a-z0-9_-]*)\s+—\s+(\d{4}-\d{2}-\d{2})\s+—\s+([a-z0-9-]{6,})$/i;

export function parseMemoryFile(content: string): MemoryFile {
  const sections = new Map<SectionName, MemoryEntry[]>();
  for (const name of SECTION_NAMES) sections.set(name, []);

  const lines = content.split("\n");

  let preambleLines: string[] = [];
  let currentSection: SectionName | "unknown" | null = null;
  let currentSectionRaw: string | null = null;
  let currentEntry: { heading: string; bodyLines: string[] } | null = null;
  const unknown: { name: string; body: string }[] = [];

  const finalizeEntry = (): void => {
    if (!currentEntry) return;
    if (currentSection === "unknown" && currentSectionRaw) {
      unknown.push({
        name: currentSectionRaw,
        body: `## ${currentEntry.heading}\n${currentEntry.bodyLines.join("\n")}`.trimEnd(),
      });
    } else if (currentSection && currentSection !== "unknown") {
      const heading = currentEntry.heading;
      const body = currentEntry.bodyLines.join("\n").trimEnd();
      const match = ENTRY_PATTERN.exec(heading);
      const entry: MemoryEntry = match
        ? {
            heading,
            ...(match[1] !== undefined ? { workflow: match[1] } : {}),
            ...(match[2] !== undefined ? { date: match[2] } : {}),
            ...(match[3] !== undefined ? { traceId: match[3] } : {}),
            body,
          }
        : { heading, body };
      sections.get(currentSection)!.push(entry);
    }
    currentEntry = null;
  };

  for (const line of lines) {
    if (line.startsWith("## ")) {
      const sectionName = line.slice(3).trim() as SectionName;
      finalizeEntry();
      currentSectionRaw = sectionName;
      currentSection = (SECTION_NAMES as readonly string[]).includes(sectionName)
        ? (sectionName as SectionName)
        : "unknown";
      continue;
    }
    if (line.startsWith("### ") && currentSection !== null) {
      finalizeEntry();
      currentEntry = { heading: line.slice(4).trim(), bodyLines: [] };
      continue;
    }
    if (currentEntry) {
      currentEntry.bodyLines.push(line);
    } else if (currentSection === null) {
      preambleLines.push(line);
    }
    // Section-level prose between heading and first entry is dropped on
    // round-trip — by convention the file is just headings + entries.
  }
  finalizeEntry();

  return {
    sections,
    preamble: preambleLines.join("\n").trimEnd(),
    unknownSections: unknown,
  };
}

export function serializeMemoryFile(file: MemoryFile): string {
  const parts: string[] = [];
  if (file.preamble.length > 0) parts.push(file.preamble);

  for (const name of SECTION_NAMES) {
    const entries = file.sections.get(name) ?? [];
    parts.push(`## ${name}`);
    if (entries.length === 0) {
      // Keep section visible even when empty — the contract is that
      // canonical headings always exist.
      parts.push("");
    } else {
      for (const entry of entries) {
        parts.push(`### ${entry.heading}`);
        if (entry.body.length > 0) parts.push(entry.body);
        parts.push("");
      }
    }
  }

  for (const u of file.unknownSections) {
    parts.push(`<!-- preserved (unrecognized section: ${u.name}) -->`);
    parts.push(u.body);
    parts.push("");
  }

  return parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export function readMemoryFile(path: string): MemoryFile {
  if (!existsSync(path)) {
    return { sections: emptySections(), preamble: "", unknownSections: [] };
  }
  return parseMemoryFile(readFileSync(path, "utf8"));
}

/** Atomic write per ADR-010 — temp file then rename. */
export function writeMemoryFile(path: string, file: MemoryFile): void {
  atomicWriteFileSync(path, serializeMemoryFile(file));
}

export function emptySections(): Map<SectionName, MemoryEntry[]> {
  const m = new Map<SectionName, MemoryEntry[]>();
  for (const name of SECTION_NAMES) m.set(name, []);
  return m;
}

export function appendEntry(
  file: MemoryFile,
  section: SectionName,
  entry: MemoryEntry,
): MemoryFile {
  const sections = new Map<SectionName, MemoryEntry[]>();
  for (const [name, list] of file.sections) sections.set(name, [...list]);
  sections.get(section)!.push(entry);
  return { ...file, sections };
}

/** Resolve the path to AGENTS.memory.md given a consumer-project root. */
export function memoryPath(consumerRoot: string): string {
  return join(consumerRoot, "AGENTS.memory.md");
}

/** Resolve the quarterly archive path for the given date. */
export function archivePath(consumerRoot: string, date: Date): string {
  const year = date.getUTCFullYear();
  const quarter = Math.floor(date.getUTCMonth() / 3) + 1;
  return join(consumerRoot, `AGENTS.memory.${year}-Q${quarter}.md`);
}

// Side effect: ensure parent directory exists when callers use a path
// outside the consumer root. Most callers don't need this; exposed for
// tests.
export function ensureDir(path: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}
