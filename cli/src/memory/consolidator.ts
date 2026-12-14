// Memory consolidation pass.
//
// Implements steps 3.a (deduplicate), 3.b (promote), 3.c (archive),
// 3.d (anti-patterns) of agents/learn.md.
//
// Pure logic — takes a parsed MemoryFile and produces a new
// MemoryFile (and optionally an archive MemoryFile). I/O happens
// in learn.ts which calls into here.

import {
  type MemoryFile,
  type MemoryEntry,
  type SectionName,
  emptySections,
} from "./memory-file.ts";
import { similar } from "./similarity.ts";
import { teachesNothing } from "../routing/halt-class.ts";

export interface ConsolidationOptions {
  /** Run-outcome entries with 3+ near-duplicates promote to Patterns. */
  readonly promoteThreshold?: number;
  /** Run-outcome entries flagged "halt" with 2+ near-duplicates promote to Anti-patterns. */
  readonly antiPatternThreshold?: number;
  /** Entries older than this many days with no recurrence get archived. */
  readonly archiveAfterDays?: number;
  /** Reference "now" date for age + quarter computations. */
  readonly now?: Date;
  /** Trace ids that must not be archived by this pass — the delta being written. */
  readonly protectTraceIds?: readonly string[];
}

export interface ConsolidationResult {
  /** The consolidated, ready-to-write MemoryFile (replaces the input). */
  readonly file: MemoryFile;
  /** Entries to move into the quarterly archive. */
  readonly archived: readonly { readonly section: SectionName; readonly entry: MemoryEntry }[];
  /**
   * Entries promoted from Run-outcomes into Patterns or Anti-patterns
   * (informational; the result file already reflects the move).
   */
  readonly promoted: readonly { readonly to: SectionName; readonly heading: string }[];
  /** Pairs of duplicate entries merged. */
  readonly deduplicatedPairs: number;
}

const DEFAULT_PROMOTE_THRESHOLD = 3;
const DEFAULT_ANTI_PATTERN_THRESHOLD = 2;
const DEFAULT_ARCHIVE_DAYS = 30;
const HALT_MARKERS = /\bhalt\b|\bfailure_mode\b|halt-log/i;

function entryDate(entry: MemoryEntry): Date | undefined {
  if (!entry.date) return undefined;
  const parsed = new Date(`${entry.date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function ageInDays(entry: MemoryEntry, now: Date): number | undefined {
  const d = entryDate(entry);
  if (!d) return undefined;
  return Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
}

function isHaltOutcome(entry: MemoryEntry): boolean {
  return HALT_MARKERS.test(entry.body);
}

/** The line a run outcome carries when the machine, not the change, stopped it: never promoted. */
export const MACHINE_CAUSE = "Cause: the machine where it ran, not the change";

/** A run outcome whose stop says nothing about the code (ADR-082 D3): recorded, never promoted, and never shown to an agent as a lesson. */
export function teachesNothingOf(entry: MemoryEntry): boolean {
  // A stop whose code could be the change's, recorded as the machine's this time.
  if (entry.body.split("\n").includes(MACHINE_CAUSE)) return true;
  const code = /^Outcome: HALT\(([a-z_]+)\)/m.exec(entry.body)?.[1];
  return code !== undefined && teachesNothing(code);
}

function deduplicateWithin(entries: readonly MemoryEntry[]): {
  readonly result: readonly MemoryEntry[];
  readonly merged: number;
} {
  const kept: MemoryEntry[] = [];
  let merged = 0;
  for (const entry of entries) {
    const existing = kept.findIndex((k) => similar(k.body, entry.body));
    if (existing === -1) {
      kept.push(entry);
    } else {
      // Keep the older (oldest-wins on facts per agents/learn.md), but
      // adopt the newer date and trace_id where available.
      const old = kept[existing]!;
      const oldD = entryDate(old);
      const newD = entryDate(entry);
      const newerEntry =
        oldD && newD && newD > oldD
          ? {
              ...old,
              date: entry.date ?? old.date,
              traceId: entry.traceId ?? old.traceId,
            }
          : old;
      kept[existing] = newerEntry as MemoryEntry;
      merged += 1;
    }
  }
  return { result: kept, merged };
}

export function consolidate(
  input: MemoryFile,
  options?: ConsolidationOptions,
): ConsolidationResult {
  const promoteThreshold = options?.promoteThreshold ?? DEFAULT_PROMOTE_THRESHOLD;
  const antiPatternThreshold =
    options?.antiPatternThreshold ?? DEFAULT_ANTI_PATTERN_THRESHOLD;
  const archiveAfterDays = options?.archiveAfterDays ?? DEFAULT_ARCHIVE_DAYS;
  const now = options?.now ?? new Date();

  // Start from a deep clone of input sections.
  const sections = new Map<SectionName, MemoryEntry[]>();
  for (const [name, list] of input.sections) sections.set(name, [...list]);

  // Order: promote first (uses pre-dedup recurrence counts), then dedupe
  // (across all sections, catches newly-promoted entries that may already
  // exist in Patterns/Anti-patterns), then archive aged entries.

  // Step 3.b + 3.d — scan Run outcomes for near-duplicate clusters and
  // promote when frequency thresholds are met. Recurrence count comes
  // from the original (pre-dedup) entries.
  const promoted: { to: SectionName; heading: string }[] = [];
  const runOutcomes = sections.get("Run outcomes") ?? [];
  const promoteCandidates = new Map<string, MemoryEntry[]>();
  for (const entry of runOutcomes) {
    let clusterKey: string | undefined;
    for (const [key, cluster] of promoteCandidates) {
      if (cluster.length > 0 && similar(cluster[0]!.body, entry.body)) {
        clusterKey = key;
        break;
      }
    }
    if (clusterKey === undefined) {
      clusterKey = `c${promoteCandidates.size}`;
      promoteCandidates.set(clusterKey, [entry]);
    } else {
      promoteCandidates.get(clusterKey)!.push(entry);
    }
  }

  const promotedRunHeadings = new Set<string>();
  for (const cluster of promoteCandidates.values()) {
    if (cluster.length === 0) continue;
    if (cluster.every(teachesNothingOf)) continue;
    const isHaltCluster = cluster.some(isHaltOutcome);
    const target: SectionName = isHaltCluster ? "Anti-patterns" : "Patterns";
    const requiredCount = isHaltCluster ? antiPatternThreshold : promoteThreshold;
    if (cluster.length < requiredCount) continue;

    const newest = cluster.reduce((acc, e) => {
      const ad = entryDate(acc);
      const bd = entryDate(e);
      return ad && bd && bd > ad ? e : acc;
    }, cluster[0]!);

    const promotedHeading = `${target.toLowerCase().replace(/\s+/g, "-")}-${newest.heading}`;
    const promotedEntry: MemoryEntry = {
      heading: promotedHeading,
      ...(newest.workflow !== undefined ? { workflow: newest.workflow } : {}),
      ...(newest.date !== undefined ? { date: newest.date } : {}),
      ...(newest.traceId !== undefined ? { traceId: newest.traceId } : {}),
      body:
        newest.body +
        `\n\n_Promoted from Run outcomes after ${cluster.length} occurrences ` +
        `(seen: ${cluster.map((c) => c.traceId ?? c.heading).join(", ")})._`,
    };
    sections.get(target)!.push(promotedEntry);
    promoted.push({ to: target, heading: promotedHeading });

    for (const c of cluster) promotedRunHeadings.add(c.heading);
  }

  // Remove the run-outcome entries that just got promoted.
  if (promotedRunHeadings.size > 0) {
    const filtered = runOutcomes.filter((e) => !promotedRunHeadings.has(e.heading));
    sections.set("Run outcomes", filtered);
  }

  // Step 3.a — deduplicate within every section (after promotion so
  // newly-promoted entries are deduped against any existing matching
  // Pattern/Anti-pattern, and the recurrence count above wasn't
  // pre-collapsed by dedup).
  let deduplicatedPairs = 0;
  for (const [name, list] of sections) {
    const { result, merged } = deduplicateWithin(list);
    sections.set(name, [...result]);
    deduplicatedPairs += merged;
  }

  // Step 3.c — archive entries older than archiveAfterDays.
  const archived: { section: SectionName; entry: MemoryEntry }[] = [];
  const protectedIds = new Set(options?.protectTraceIds ?? []);
  for (const [name, list] of sections) {
    const remaining: MemoryEntry[] = [];
    for (const entry of list) {
      const age = ageInDays(entry, now);
      const isProtected = entry.traceId !== undefined && protectedIds.has(entry.traceId);
      if (!isProtected && age !== undefined && age > archiveAfterDays) {
        archived.push({ section: name, entry });
      } else {
        remaining.push(entry);
      }
    }
    sections.set(name, remaining);
  }

  return {
    file: { sections, preamble: input.preamble, unknownSections: input.unknownSections },
    archived,
    promoted,
    deduplicatedPairs,
  };
}

/**
 * Build a MemoryFile from archived entries — used to write the
 * quarterly archive file.
 */
export function buildArchive(
  archived: readonly { readonly section: SectionName; readonly entry: MemoryEntry }[],
): MemoryFile {
  const sections = emptySections();
  for (const { section, entry } of archived) {
    sections.get(section)!.push(entry);
  }
  return { sections, preamble: "# Archive — entries older than 30 days", unknownSections: [] };
}
