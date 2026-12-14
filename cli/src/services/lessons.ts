// The factory's lessons on the floor (ADR-082 D4): what the learn
// step recorded, newest first, for a person to promote into AGENTS.md (the
// human-curated file, as an ordinary policy change) or dismiss. A dismissed
// lesson leaves the lessons file, which is then pushed to the records branch
// as any other change to it; agents stop reading it.

import { managedFilePath, settingsManaged } from "../config/managed-settings.ts";
import { recordManagedFile } from "./settings-history.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { memoryPath, parseMemoryFile, readMemoryFile, writeMemoryFile, type SectionName } from "../memory/memory-file.ts";
import { commitPolicy, ConfigCommitError, type ConfigChangeActor } from "./config-commit.ts";

/** The sections a person acts on; archives and profile notes stay as the learn step keeps them. */
const SHOWN: readonly SectionName[] = ["Anti-patterns", "Patterns", "Decisions", "Run outcomes"];
// Lessons are short; a page of them is enough to act on.
const MAX_SHOWN = 100;
export const PROMOTED_HEADING = "## Lessons from the factory";

export class LessonsError extends Error {
  constructor(readonly failure_mode: "lessons.not_found" | "lessons.invalid" | "lessons.not_committable", message: string) {
    super(message);
    this.name = "LessonsError";
  }
}

export interface LessonView {
  readonly heading: string;
  readonly section: SectionName;
  readonly date: string | null;
  readonly body: string;
}

/** The lessons, promoted ones first, then newest first. */
export function listLessons(consumerRoot: string): LessonView[] {
  const path = memoryPath(consumerRoot);
  if (!existsSync(path)) return [];
  const file = parseMemoryFile(readFileSync(path, "utf8"));
  const rank = (s: SectionName): number => SHOWN.indexOf(s);
  return SHOWN.flatMap((section) => (file.sections.get(section) ?? []).map((e) => ({ heading: e.heading, section, date: e.date ?? null, body: e.body })))
    .sort((a, b) => rank(a.section) - rank(b.section) || (b.date ?? "").localeCompare(a.date ?? ""))
    .slice(0, MAX_SHOWN);
}

/** Takes a lesson out of the lessons file; agents stop reading it. */
export function dismissLesson(consumerRoot: string, heading: unknown): void {
  if (typeof heading !== "string" || heading.trim() === "") throw new LessonsError("lessons.invalid", "say which lesson");
  const path = memoryPath(consumerRoot);
  if (!existsSync(path)) throw new LessonsError("lessons.not_found", "there are no lessons");
  const file = readMemoryFile(path);
  let found = false;
  const sections = new Map(file.sections);
  for (const [name, list] of sections) {
    const kept = list.filter((e) => e.heading !== heading);
    if (kept.length !== list.length) found = true;
    sections.set(name, kept);
  }
  if (!found) throw new LessonsError("lessons.not_found", `no lesson ${heading}`);
  writeMemoryFile(path, { ...file, sections });
}

/**
 * Adds a lesson to AGENTS.md under "Lessons from the factory", in the
 * person's own words when they gave some, and commits it as a policy change
 * naming them; the lesson then leaves the lessons file. Returns whether it
 * was committed (the caller publishes it as any policy change).
 */
export function promoteLesson(consumerRoot: string, heading: unknown, words: unknown, who: ConfigChangeActor): boolean {
  const lesson = listLessons(consumerRoot).find((l) => l.heading === heading);
  if (!lesson) throw new LessonsError("lessons.not_found", `no lesson ${String(heading)}`);
  const text = typeof words === "string" && words.trim() !== "" ? words.trim() : lesson.body.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !/^(Outcome|Station|_Promoted)/.test(l)).join(" ");
  if (text === "") throw new LessonsError("lessons.invalid", "the lesson has no words to promote; write them");
  const path = managedFilePath(consumerRoot, "AGENTS.md");
  const agents = existsSync(path) ? readFileSync(path, "utf8") : "# AGENTS.md\n";
  const bullet = `- ${text.replace(/\s+/g, " ")}`;
  const at = agents.indexOf(PROMOTED_HEADING);
  const next = at < 0 ? `${agents.trimEnd()}\n\n${PROMOTED_HEADING}\n\n${bullet}\n` : `${agents.slice(0, at + PROMOTED_HEADING.length)}\n\n${bullet}${agents.slice(at + PROMOTED_HEADING.length).replace(/^\n+/, "\n")}`;
  // On the platform the lesson joins terafactory's notes, kept with the settings and recorded; nothing is committed (ADR-090).
  if (settingsManaged(consumerRoot)) {
    recordManagedFile(consumerRoot, "AGENTS.md", next, `promoted a lesson: ${lesson.heading}`, who);
    dismissLesson(consumerRoot, lesson.heading);
    return false;
  }
  writeFileSync(path, next);
  let committed: boolean;
  try {
    committed = commitPolicy(consumerRoot, ["AGENTS.md"], `Promote a lesson into AGENTS.md (terafactory floor)`, who);
  } catch (e) {
    writeFileSync(path, agents);
    if (e instanceof ConfigCommitError) throw new LessonsError("lessons.not_committable", e.message);
    throw e;
  }
  if (!committed) {
    writeFileSync(path, agents);
    throw new LessonsError("lessons.not_committable", "AGENTS.md could not be committed as a policy change here; check out the default branch or the open policy branch");
  }
  dismissLesson(consumerRoot, lesson.heading);
  return true;
}

