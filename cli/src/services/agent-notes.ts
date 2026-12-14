// terafactory's notes to the agent on a hosted project (ADR-090 D2, D3):
// the repository's description from the survey, the codebase narrative a
// person approved, and the lessons they promoted. On the platform they are
// kept beside the project's settings and given to each session in its
// prompt; the repository's own AGENTS.md stays the team's, read and never
// edited. Off the platform they live in AGENTS.md between fences, as before.

import { existsSync, readFileSync } from "node:fs";

import { managedFilePath, settingsManaged } from "../config/managed-settings.ts";
import { recordManagedFile } from "./settings-history.ts";
import { PROMOTED_HEADING } from "./lessons.ts";
import { NARRATIVE_FENCE_END, NARRATIVE_FENCE_START } from "./narrative.ts";
import { findGuidance, mapRepository, REPOSITORY_FENCE_END, REPOSITORY_FENCE_START, surveyMarkdown } from "./repo-survey.ts";

/** What heads the notes: what the agent is told about the factory around it. */
export const NOTES_PREAMBLE = [
  "## terafactory's notes on this repository",
  "",
  "Kept by terafactory, not in the repository. The instructions above win over them.",
  "",
  "- Never push, open pull requests or move tickets yourself; the factory does that after your session ends.",
  "- Leave lessons to the factory: it records them from each ticket's outcome.",
  "",
].join("\n");

/** A fenced block of `text`, with its fences, or null. */
function fenced(text: string, start: string, end: string): string | null {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  return a >= 0 && b > a ? text.slice(a, b + end.length) : null;
}

/** The section under `heading`, to the next heading of its level or the end; null when there is none. */
function section(text: string, heading: string): string | null {
  const a = text.indexOf(heading);
  if (a < 0) return null;
  const rest = text.slice(a + heading.length);
  const next = rest.search(/\n## /);
  return (heading + (next < 0 ? rest : rest.slice(0, next))).trimEnd();
}

/** The notes for a project from an AGENTS.md terafactory wrote into before: its fenced blocks and promoted lessons, under the preamble. */
export function notesFromAgentsMd(agentsMd: string): string {
  const parts = [fenced(agentsMd, REPOSITORY_FENCE_START, REPOSITORY_FENCE_END), fenced(agentsMd, NARRATIVE_FENCE_START, NARRATIVE_FENCE_END), section(agentsMd, PROMOTED_HEADING)].filter((p): p is string => p !== null);
  return `${NOTES_PREAMBLE}${parts.length > 0 ? `\n${parts.join("\n\n")}\n` : ""}`;
}

/** The notes kept for a hosted project, or null off the platform (where AGENTS.md holds them) or when none are kept yet. */
export function readAgentNotes(root: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!settingsManaged(root, env)) return null;
  const path = managedFilePath(root, "AGENTS.md", env);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * The repository's survey in the kept notes, read again from the checkout's
 * default branch: what the notes say of how to check a change was
 * written at setup, and a project set up before a line existed has none.
 * Only the survey's fenced block is replaced, as a new version; the
 * narrative and promoted lessons are left as they are. False when there is
 * nothing to refresh or nothing changed.
 */
export function refreshSurveyNotes(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const text = readAgentNotes(root, env);
  if (text === null) return false;
  const start = text.indexOf(REPOSITORY_FENCE_START);
  const end = text.indexOf(REPOSITORY_FENCE_END);
  if (start < 0 || end <= start) return false;
  const block = surveyMarkdown(mapRepository(root), findGuidance(root));
  const next = text.slice(0, start) + block + text.slice(end + REPOSITORY_FENCE_END.length);
  return next !== text && recordManagedFile(root, "AGENTS.md", next, "the repository's survey, read again", undefined, env) !== null;
}
