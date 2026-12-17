// Per-attempt prompt assembly (W4-PLAN-001, FR-PLAN-01
// step 3, §11.1 step 1). The coding agent plans inside its own session;
// this module only gathers what it plans from — the rendered WORKFLOW.md,
// the ticket, a linked spec if the ticket names one, AGENTS.md and the
// latest lessons — into one redacted Markdown file. There is no separate
// planning phase and no planning framework here (ADR-053, FR-PLAN-04).
//
// Implementation-defined (docs/symphony-conformance.md): a ticket links a
// spec with a line `Spec: <repo-relative path>` in its description — the
// one convention every tracker body (Jira, Linear, GitHub, kanban.md) can
// carry without a tracker-specific field.

import { readAgentNotes } from "../services/agent-notes.ts";
import { DEFAULT_GUIDANCE_BUDGET, type GuidanceBudget } from "../config/config-loader.ts";
import { mergedSince, readNarrative, readNarrativeFile, withoutNarrative } from "../services/narrative.ts";
import { findGuidance } from "../services/repo-survey.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { redactText } from "../harness/redaction.ts";
import { parseMemoryFile, type MemoryEntry } from "../memory/memory-file.ts";
import { teachesNothingOf } from "../memory/consolidator.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { criteriaFromDescription, criteriaFromTicket, predictedFilesOf } from "./traceability.ts";
import { isHoldoutGate } from "./proof-methods.ts";
import { effectivePromptTemplate, renderPrompt, type Issue, type WorkflowDefinition } from "./workflow.ts";

// Enough recent history to steer the agent away from repeated mistakes
// without crowding the ticket out of the prompt (design §3.2 "the last N lessons").
export const DEFAULT_LESSON_COUNT = 5;

const SPEC_LINE = /^\s*spec:\s*(\S+)\s*$/im;
const LESSON_SECTIONS = ["Run outcomes", "Anti-patterns", "Patterns"] as const;

/** The ticket names a spec that cannot be read from inside the unit's worktree. */
export class LinkedSpecError extends Error {
  readonly failureMode = "linked_spec_unreadable";
  constructor(
    readonly specPath: string,
    reason: string,
  ) {
    super(`linked spec "${specPath}" ${reason}`);
    this.name = "LinkedSpecError";
  }
}

export interface PromptInput {
  readonly issue: Issue;
  readonly workflow: WorkflowDefinition;
  /** The unit's worktree — the only root a linked spec, AGENTS.md or AGENTS.memory.md is read from. */
  readonly worktree: string;
  readonly attempt: number | null;
  readonly lessonCount?: number;
  /**
   * Where the factory's own record of lessons is: the repository root's
   * AGENTS.memory.md, which the learn step writes. A ticket's
   * worktree is made from the default branch, where those lessons may not be
   * committed yet, so both are read.
   */
  readonly lessonsRoot?: string;
  /** How much of the repository's own guidance to include; the loader's default when absent. */
  readonly guidance?: GuidanceBudget;
  /** What the platform read for the ticket that this session cannot reach, as its prompt section. */
  readonly evidence?: string;
  /** Sections a registered extension adds after the linked spec, each already written (ADR-121 D5). */
  readonly extensionSections?: readonly string[];
  /** The standard work of the packs that are on that the ticket's labels ask for. */
  readonly standardWork?: readonly { readonly title: string; readonly text: string }[];
}

/** The repo-relative spec path a ticket links, or null when it links none. */
export function linkedSpecPath(issue: Issue): string | null {
  const match = issue.description?.match(SPEC_LINE);
  return match?.[1] ?? null;
}

function readLinkedSpec(worktree: string, specPath: string): string {
  if (isAbsolute(specPath)) throw new LinkedSpecError(specPath, "must be a repository-relative path");
  const root = realpathSync(worktree);
  const candidate = resolve(root, specPath);
  if (!existsSync(candidate)) throw new LinkedSpecError(specPath, "does not exist in the unit's worktree");
  // Resolve symlinks too: a linked spec must not reach outside the worktree.
  const rel = relative(root, realpathSync(candidate));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new LinkedSpecError(specPath, "resolves outside the unit's worktree");
  return readFileSync(candidate, "utf8");
}

/**
 * The ticket's linked spec as its prompt section. A `Spec:` line that is not
 * a file of the repository (a Confluence or Figma link, "TBD") never stops the
 * ticket: it stays in the ticket's text and the agent plans from that (ADR-095).
 * A path that resolves outside the worktree is still never read.
 */
function linkedSpecSection(worktree: string, specPath: string): string {
  try {
    return `## Linked spec (${specPath})\n\n${readLinkedSpec(worktree, specPath).trim()}`;
  } catch (e) {
    if (!(e instanceof LinkedSpecError)) throw e;
    return `## Linked spec (${specPath})\n\nThe ticket names this spec, but it is not a file of this repository (${e.message.replace(/^.*?: /, "")}). Plan from the ticket's own text; if it links a page you can read, read it.`;
  }
}

function readOptional(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : null;
}

function recentLessons(roots: readonly string[], count: number): MemoryEntry[] {
  if (count <= 0) return [];
  const seen = new Set<string>();
  const entries = roots.flatMap((root) => {
    const raw = readOptional(join(root, "AGENTS.memory.md"));
    if (raw === null) return [];
    const file = parseMemoryFile(raw);
    return LESSON_SECTIONS.flatMap((section) => [...(file.sections.get(section) ?? [])]);
    // A stop the machine or a person caused is kept on record, never taught to the next agent (ADR-082 D3).
  }).filter((e) => !teachesNothingOf(e) && !seen.has(e.heading) && seen.add(e.heading));
  // Newest first by entry date; undated (human-curated) entries sort last.
  return entries.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")).slice(0, count);
}

/** The headings of the lessons an attempt is given, newest first, for its provenance. */
export function promptLessons(input: Pick<PromptInput, "worktree" | "lessonCount" | "lessonsRoot">): string[] {
  return recentLessons(lessonRoots(input), input.lessonCount ?? DEFAULT_LESSON_COUNT).map((l) => l.heading);
}

const lessonRoots = (input: Pick<PromptInput, "worktree" | "lessonsRoot">): string[] => (input.lessonsRoot ? [input.lessonsRoot, input.worktree] : [input.worktree]);

/** The ticket as the prompt shows it; recovery compares it to judge whether the input changed (correct_input). */
export function ticketSection(issue: Issue): string {
  const lines = [`## Ticket ${issue.identifier}: ${issue.title}`, ""];
  if (issue.url) lines.push(`Source: ${issue.url}`, "");
  lines.push(issue.description?.trim() || "(The ticket has no description; plan from the title and the repository.)");
  if (issue.labels.length > 0) lines.push("", `Labels: ${issue.labels.join(", ")}`);
  return lines.join("\n");
}

/**
 * Assembles the prompt one attempt runs with: the rendered WORKFLOW.md
 * template (strict — unknown variables throw), the ticket, its scope (the
 * predicted files) when it has one, the linked spec
 * when the ticket names one, AGENTS.md and the latest lessons, redacted
 * before it is returned. A ticket with no linked spec plans from its body
 * and the repository alone; a named spec that is not a file of the worktree
 * is said to be so. Throws TemplateRenderError/TemplateParseError from the
 * WORKFLOW.md render.
 */
export function assemblePrompt(input: PromptInput): string {
  const { issue, worktree } = input;
  const sections = [renderPrompt(effectivePromptTemplate(input.workflow), { issue, attempt: input.attempt }).trim(), ticketSection(issue)];
  if (input.evidence) sections.push(input.evidence.trim());

  // The files the ticket is planned to change, as its standard work's scope (ADR-072 D2).
  const scope = predictedFilesOf(issue);
  if (scope.length > 0) sections.push(["## Scope", "", "The files this ticket is planned to change, where to start; change another file when the ticket needs it, and say which and why in your final message:", "", ...scope.map((f) => `- \`${f}\``)].join("\n"));

  const specPath = linkedSpecPath(issue);
  if (specPath !== null) sections.push(linkedSpecSection(worktree, specPath));
  sections.push(...(input.extensionSections ?? []));
  for (const w of input.standardWork ?? []) sections.push(`## Standard work: ${w.title}\n\n${w.text}`);

  // terafactory's own narrative file wins over one an earlier version wrote into AGENTS.md or the notes, which is then left out.
  const narrativeFile = readNarrativeFile(worktree).trim();
  const agentsRaw = readOptional(join(worktree, "AGENTS.md"));
  const agents = agentsRaw && narrativeFile ? withoutNarrative(agentsRaw) : agentsRaw;
  if (agents) sections.push(`## Repository guidance (AGENTS.md)\n\n${agents}`);
  // On the platform terafactory's notes are kept with the settings, never in the repository (ADR-090): given here instead.
  const keptNotes = readAgentNotes(worktree);
  const notes = keptNotes && narrativeFile ? withoutNarrative(keptNotes) : keptNotes;
  if (notes) sections.push(notes.trim());
  if (narrativeFile) sections.push(narrativeFile);
  // What merged since the narrative described the base, so a dated narrative is not read as the present.
  const described = narrativeFile || (notes ?? agents);
  const narrative = described ? readNarrative(described) : null;
  const since = narrative ? mergedSince(worktree, narrative.meta.base) : [];
  if (narrative && since.length > 0) sections.push([`## Merged since the narrative was written (${narrative.meta.date}, base ${narrative.meta.base})`, "", ...since.map((l) => `- ${l}`)].join("\n"));
  // The repository's own instructions for agents, whichever agent runs.
  const guidance = guidanceSection(worktree, input.guidance ?? DEFAULT_GUIDANCE_BUDGET);
  if (guidance) sections.push(guidance);

  const lessons = recentLessons(lessonRoots(input), input.lessonCount ?? DEFAULT_LESSON_COUNT);
  if (lessons.length > 0) sections.push(["## Recent lessons (AGENTS.memory.md)", "", ...lessons.map((l) => `### ${l.heading}\n\n${l.body.trim()}`)].join("\n"));

  // Last, where the builder acts on it: each criterion proven by a named test needs a test of exactly that name.
  const named = namedTests(issue);
  if (named.length > 0) sections.push(["## Name these tests exactly", "", "Each criterion below is proven only by a test with exactly this name, run by the check shown. A test named any other way does not count.", "", ...named.map((n) => `- \`${n.name}\` (${n.gate}, proves ${n.acId})`)].join("\n"));

  return redactText(`${sections.join("\n\n")}\n`);
}

// A cut lands on a heading when one sits in the latter part of the budget, so the agent reads whole sections.
const HEADING_CUT_FLOOR = 0.5;

/**
 * A guidance file within its budget: whole when it fits; else cut
 * at the last heading in the latter half of the budget, or at the budget,
 * with a line saying how much was left out and where to read it.
 */
export function cutGuidance(path: string, text: string, cap: number): string {
  if (text.length <= cap) return text;
  const headingAt = text.lastIndexOf("\n#", cap);
  const at = headingAt >= Math.floor(cap * HEADING_CUT_FLOOR) ? headingAt + 1 : cap;
  const rest = text.slice(at);
  const heading = /^#+\s*(.+)$/m.exec(rest)?.[1]?.trim();
  return `${text.slice(0, at).trimEnd()}\n\n(${rest.length.toLocaleString("en-US")} more characters not included${heading ? `, from "${heading}" on` : ""}: read the rest in ${path} when the ticket touches what it covers.)`;
}

/** The repository's guidance files (CLAUDE.md, Cursor rules, Copilot instructions…), each within its budget, in a stable order; null when it has none. */
function guidanceSection(worktree: string, budget: GuidanceBudget): string | null {
  const files = findGuidance(worktree);
  if (files.length === 0) return null;
  const parts: string[] = ["## The repository's own guidance", "", "Instructions its people wrote for agents and contributors. Follow them where they do not conflict with the ticket or the instructions above."];
  let left = budget.total_chars;
  for (const f of files) {
    if (left <= 0) {
      parts.push("", `(${files.length - files.indexOf(f)} more guidance files not included: read them in the repository if the ticket touches what they cover.)`);
      break;
    }
    const text = (readOptional(join(worktree, f.path)) ?? "").trim();
    const cap = Math.min(budget.file_chars, left);
    parts.push("", `### ${f.path}`, "", cutGuidance(f.path, text, cap));
    left -= Math.min(text.length, cap);
  }
  return parts.join("\n");
}

/** The tests the ticket's criteria name (`check: <gate>::<test name>`), in the order it states them; none for holdout or bare-gate criteria. */
export function namedTests(issue: Issue): { readonly acId: string; readonly gate: string; readonly name: string }[] {
  const criteria = criteriaFromTicket(issue) ?? criteriaFromDescription(issue.description ?? null) ?? [];
  return criteria.filter((c) => !isHoldoutGate(c.check) && c.check_ref).map((c) => ({ acId: c.ac_id, gate: c.check, name: c.check_ref! }));
}

/** `<runDir>/attempts/<unit_id>/<attempt_no>/prompt.md` (design §7.5). */
export function attemptPromptPath(runDir: string, unitId: string, attempt: number): string {
  return join(runDir, "attempts", unitId, String(attempt), "prompt.md");
}

/** Assembles the prompt and writes it atomically to the attempt directory; returns its path for the harness client. */
export function writeAttemptPrompt(runDir: string, unitId: string, input: PromptInput & { readonly attempt: number }): string {
  const path = attemptPromptPath(runDir, unitId, input.attempt);
  mkdirSync(join(runDir, "attempts", unitId, String(input.attempt)), { recursive: true });
  atomicWriteFileSync(path, assemblePrompt(input));
  return path;
}
