// The builder's own lesson (FR-LEARN-01): at the end of a session
// the standard work asks the agent for at most two lines on what about this
// repository was not obvious and would help the next ticket, in `lesson.md`
// at the workspace root. The loop moves the file out before the attempt
// commit, so it is never committed, and the learn step records it with the
// unit's outcome. A lesson that is too long or carries a secret shape is
// refused with a typed event; nothing from it reaches memory.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { detectSecretKinds, redactText } from "../harness/redaction.ts";

export const LESSON_FILE = "lesson.md";
// Two lines: a lesson is a fact and where it bites, not an essay.
export const LESSON_MAX_LINES = 2;
// Two full lines of prose; more is a document, not a lesson.
export const LESSON_MAX_CHARS = 400;

export type LessonRead =
  | { readonly kind: "none" }
  | { readonly kind: "lesson"; readonly text: string }
  | { readonly kind: "rejected"; readonly detail: string };

/** `<runDir>/lessons/<unit>.md`: where an attempt's lesson is kept, out of the worktree. */
export function lessonPath(runDir: string, unitId: string): string {
  return join(runDir, "lessons", `${unitId.replace(/[^A-Za-z0-9._-]/g, "_")}.md`);
}

/** Moves `lesson.md` out of the worktree to `keepPath`, so it is never committed; a later attempt's lesson replaces an earlier one's. */
export function takeLesson(worktreeFile: string, keepPath: string): void {
  if (!existsSync(worktreeFile)) return;
  mkdirSync(dirname(keepPath), { recursive: true });
  rmSync(keepPath, { force: true });
  renameSync(worktreeFile, keepPath);
}

/** The lesson kept at `path`, trimmed and redacted; none when there is no file or it says nothing; refused, with why, when it is too long or carries a secret. */
export function readLesson(path: string): LessonRead {
  if (!existsSync(path)) return { kind: "none" };
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length === 0) return { kind: "none" };
  if (lines.length > LESSON_MAX_LINES) return { kind: "rejected", detail: `${LESSON_FILE} has ${lines.length} lines; a lesson is at most ${LESSON_MAX_LINES}` };
  const text = lines.join("\n");
  if (text.length > LESSON_MAX_CHARS) return { kind: "rejected", detail: `${LESSON_FILE} is ${text.length} characters; a lesson is at most ${LESSON_MAX_CHARS}` };
  const kinds = detectSecretKinds(text);
  if (kinds.length > 0) return { kind: "rejected", detail: `${LESSON_FILE} carries a secret (${kinds.join(", ")}); nothing from it is recorded` };
  return { kind: "lesson", text: redactText(text) };
}
