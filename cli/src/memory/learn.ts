// Learn-phase orchestrator. Implements the full agents/learn.md
// procedure: compose run delta, read recent memory, consolidate,
// re-render project-context, append delta, validate.
//
// Pure orchestration on top of memory-file.ts + consolidator.ts +
// project-context.ts.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";

import {
  appendEntry,
  archivePath,
  memoryPath,
  readMemoryFile,
  serializeMemoryFile,
  writeMemoryFile,
  parseMemoryFile,
  type MemoryEntry,
  type MemoryFile,
  type SectionName,
} from "./memory-file.ts";
import {
  buildArchive,
  consolidate,
  MACHINE_CAUSE,
  type ConsolidationOptions,
  type ConsolidationResult,
} from "./consolidator.ts";
import { renderProjectContext, projectContextPath } from "./project-context.ts";

/** Label of the process that produced the delta — e.g. "unit", "certify", "release". */
export type WorkflowName = string;
export type Outcome = "PASS" | "FAIL" | "HALT" | "NOT_RUN";

export interface RunDelta {
  readonly workflow: WorkflowName;
  readonly traceId: string;
  readonly date: string; // YYYY-MM-DD
  readonly outcome: Outcome;
  /** The station whose terminal outcome this is (ADR-065); absent before stations. */
  readonly station?: string;
  readonly failureMode?: string;
  /** The stop was the machine's where it ran, not the change's: recorded, never promoted (ADR-082 D3). */
  readonly machine?: boolean;
  readonly durationMinutes?: number;
  readonly tokensUsed?: number;
  readonly decisions?: readonly string[];
  readonly newPatterns?: readonly string[];
  readonly newAntiPatterns?: readonly string[];
  /** Free-form details — appended verbatim. */
  readonly notes?: string;
}

export interface LearnOptions extends ConsolidationOptions {
  /** Override consolidation step (e.g. to disable during testing). */
  readonly skipConsolidation?: boolean;
}

export interface LearnResult {
  readonly memoryWritten: boolean;
  readonly projectContextWritten: boolean;
  readonly consolidation?: ConsolidationResult;
  readonly archiveWritten?: string;
  readonly entryHeading: string;
}

const RUN_OUTCOME_SECTION: SectionName = "Run outcomes";

export function composeRunOutcomeBody(delta: RunDelta): string {
  const lines: string[] = [
    `Outcome: ${delta.outcome}${delta.failureMode ? `(${delta.failureMode})` : ""}`,
  ];
  if (delta.station) lines.push(`Station: ${delta.station}`);
  if (delta.machine) lines.push(MACHINE_CAUSE);
  if (delta.durationMinutes !== undefined) {
    lines.push(`Duration: ${delta.durationMinutes} min`);
  }
  if (delta.tokensUsed !== undefined) {
    lines.push(`Tokens: ${delta.tokensUsed.toLocaleString()}`);
  }
  if (delta.decisions && delta.decisions.length > 0) {
    lines.push("Decisions:");
    for (const d of delta.decisions) lines.push(`- ${d}`);
  }
  if (delta.newPatterns && delta.newPatterns.length > 0) {
    lines.push("New patterns:");
    for (const p of delta.newPatterns) lines.push(`- ${p}`);
  }
  if (delta.newAntiPatterns && delta.newAntiPatterns.length > 0) {
    lines.push("New anti-patterns:");
    for (const p of delta.newAntiPatterns) lines.push(`- ${p}`);
  }
  if (delta.notes) {
    lines.push("");
    lines.push(delta.notes);
  }
  return lines.join("\n");
}

export function deltaToEntry(delta: RunDelta): MemoryEntry {
  const heading = `${delta.workflow} — ${delta.date} — ${delta.traceId}`;
  return {
    heading,
    workflow: delta.workflow,
    date: delta.date,
    traceId: delta.traceId,
    body: composeRunOutcomeBody(delta),
  };
}

export interface RunLearnPhaseInput {
  readonly consumerRoot: string;
  readonly delta: RunDelta;
  /** Optional consolidation/archive customization. */
  readonly options?: LearnOptions;
}

/**
 * Run the embedded `learn` exit phase for a workflow. Idempotent — if
 * called twice with the same delta, the second call is a no-op
 * (deduplication catches the second entry).
 */
export function runLearnPhase(input: RunLearnPhaseInput): LearnResult {
  const memPath = memoryPath(input.consumerRoot);
  const file = readMemoryFile(memPath);

  // Step 1+5 — compose delta and append to Run outcomes.
  const entry = deltaToEntry(input.delta);
  const withDelta = appendEntry(file, RUN_OUTCOME_SECTION, entry);

  // Steps 3.a–3.d — consolidation. Skip on caller request (rare).
  let toWrite = withDelta;
  let consolidation: ConsolidationResult | undefined;
  let archiveWritten: string | undefined;
  if (!input.options?.skipConsolidation) {
    consolidation = consolidate(withDelta, {
      ...input.options,
      protectTraceIds: [...(input.options?.protectTraceIds ?? []), input.delta.traceId],
    });
    toWrite = consolidation.file;

    // Step 3.c — write archive entries to the quarterly file. Group by
    // each entry's own quarter so archived runs land in the file for
    // the quarter they occurred in (not the current quarter).
    if (consolidation.archived.length > 0) {
      type ArchiveItem = (typeof consolidation.archived)[number];
      const groupedByQuarter = new Map<string, ArchiveItem[]>();
      for (const item of consolidation.archived) {
        const date = item.entry.date
          ? new Date(`${item.entry.date}T00:00:00Z`)
          : (input.options?.now ?? new Date());
        const arcPath = archivePath(input.consumerRoot, date);
        const list = groupedByQuarter.get(arcPath) ?? [];
        list.push(item);
        groupedByQuarter.set(arcPath, list);
      }
      const writtenPaths: string[] = [];
      for (const [arcPath, items] of groupedByQuarter) {
        const archive = buildArchive(items);
        const existing = existsSync(arcPath) ? readMemoryFile(arcPath) : null;
        const merged = existing ? mergeForArchive(existing, archive) : archive;
        writeMemoryFile(arcPath, merged);
        writtenPaths.push(arcPath);
      }
      archiveWritten = writtenPaths.join(", ");
    }
  }

  // Step 6 — validate that the consolidated file still parses.
  const serialized = serializeMemoryFile(toWrite);
  const reparsed = parseMemoryFile(serialized);
  if (!validateRoundTrip(toWrite, reparsed)) {
    throw new Error(
      "Memory file failed round-trip validation after consolidation. " +
        "Refusing to write. Inspect AGENTS.memory.md and the consolidator output.",
    );
  }

  writeMemoryFile(memPath, toWrite);

  // Step 4 — re-render project-context.md from the now-consolidated
  // file. project-context.md uses its own format (not the AGENTS.memory.md
  // section schema), so we atomic-write the rendered content directly
  // rather than round-tripping through the memory-file serializer.
  const ctxPath = projectContextPath(input.consumerRoot);
  const ctxContent = renderProjectContext(input.consumerRoot, toWrite);
  atomicWriteFileSync(ctxPath, ctxContent);

  return {
    memoryWritten: true,
    projectContextWritten: true,
    ...(consolidation ? { consolidation } : {}),
    ...(archiveWritten ? { archiveWritten } : {}),
    entryHeading: entry.heading,
  };
}

function mergeForArchive(existing: MemoryFile, addition: MemoryFile): MemoryFile {
  const sections = new Map<SectionName, MemoryEntry[]>();
  for (const [name, list] of existing.sections) sections.set(name, [...list]);
  for (const [name, list] of addition.sections) {
    const merged = sections.get(name) ?? [];
    for (const entry of list) {
      if (!merged.some((e) => e.heading === entry.heading)) merged.push(entry);
    }
    sections.set(name, merged);
  }
  return { ...existing, sections };
}

function validateRoundTrip(original: MemoryFile, reparsed: MemoryFile): boolean {
  for (const [name, list] of original.sections) {
    const round = reparsed.sections.get(name) ?? [];
    if (round.length !== list.length) return false;
    for (let i = 0; i < list.length; i += 1) {
      if (round[i]!.heading !== list[i]!.heading) return false;
    }
  }
  return true;
}

/** For unit tests + scripts that want to peek at the path. */
export function memoryFileLocation(consumerRoot: string): string {
  return memoryPath(consumerRoot);
}

/** Convenience: pretty status line for CLI output. */
export function summarizeLearn(result: LearnResult): string {
  const parts: string[] = [`learn: appended "${result.entryHeading}" to AGENTS.memory.md`];
  if (result.consolidation) {
    const c = result.consolidation;
    if (c.deduplicatedPairs > 0) parts.push(`${c.deduplicatedPairs} dedupes`);
    if (c.promoted.length > 0) parts.push(`${c.promoted.length} promoted`);
    if (c.archived.length > 0) parts.push(`${c.archived.length} archived`);
  }
  if (result.archiveWritten) parts.push(`archive → ${result.archiveWritten}`);
  if (result.projectContextWritten) parts.push("project-context.md regenerated");
  // unused import prevention — keep join() reference
  void join;
  return parts.join("; ");
}
