// The codebase narrative: what the repository is, its modules and
// boundaries, how it runs and is deployed, how its tests are written, and
// what the current base contains, kept in terafactory's own file between
// fences (never in the team's AGENTS.md; one an earlier version wrote there
// is still read). Setup writes a first one from the survey alone; the
// project's agent drafts a fuller one read-only, for a person to approve on
// Settings. The builder reads it with AGENTS.md; the inspector is given the survey and its test
// conventions; every prompt adds what merged since it was drafted.

import { recordManagedFile, type SettingsActor } from "./settings-history.ts";
import { extensions } from "../extension/registry.ts";
import { managedFilePath, settingsManaged } from "../config/managed-settings.ts";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { detectSecretKinds, redactText } from "../harness/redaction.ts";
import { loadStationSkill, renderStationSkill, StationSkillError } from "../stations/skill.ts";
import { askReadOnly, type ReadOnlyAgent } from "./agent-draft.ts";
import { extensionSummary, REPOSITORY_FENCE_END, REPOSITORY_FENCE_START, runtimeLines, type GuidanceFile, type RepoMap } from "./repo-survey.ts";

export const NARRATIVE_FENCE_START = "<!-- terafactive-placeholder -->".replace("terafactive-placeholder", "terafactory:narrative:start");
export const NARRATIVE_FENCE_END = "<!-- terafactory:narrative:end -->";
/** Where terafactory keeps an approved narrative in the repository: its own file, committed like the keyring, so a unit's worktree and the inspector's base both have it. */
export const NARRATIVE_FILE = ".terafactory-narrative.md";
/** The sections every narrative has, in this order; a draft without one is refused. */
export const NARRATIVE_HEADINGS = ["### What it is", "### Modules and boundaries", "### How it runs and is deployed", "### Test conventions", "### What the current base contains"] as const;
// A narrative is a few screens a person can read and approve; longer is a document, not a narrative.
export const NARRATIVE_MAX_CHARS = 8_000;
// Recent history shown to the drafting agent: enough to see what the project has been doing.
const HISTORY_COMMITS = 30;
// Commits listed in a prompt as merged since the narrative; older ones are in git log.
const MERGED_SINCE_MAX = 20;
// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// The init template's placeholder the narrative replaces.
const ARCHITECTURE_PLACEHOLDER = /\n## Architecture notes\n\n<!-- Fill in as the project grows\. Terafactory agents read this at every phase\. -->\n/;

export interface NarrativeMeta {
  /** YYYY-MM-DD it was written. */
  readonly date: string;
  /** The base revision it describes, abbreviated. */
  readonly base: string;
  /** Who wrote it: the agent's id, or "the survey". */
  readonly by: string;
}

export interface Narrative {
  readonly meta: NarrativeMeta;
  /** The sections, from the first heading on. */
  readonly body: string;
}

export type NarrativeDraft =
  | { readonly ok: true; readonly narrative: string; readonly drafted_by: string }
  | { readonly ok: false; readonly detail: string };

export interface NarrativeDraftDeps extends ReadOnlyAgent {
  /** The codebase-narrative skill folder: terafactory's, or the project's own (ADR-073). */
  readonly skill: string;
  readonly map: RepoMap;
  readonly guidance: readonly GuidanceFile[];
  /** What a registered extension indexed of the base revision, as lines. */
  readonly extension?: readonly string[];
}

const git = (cwd: string, args: readonly string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });

/** The base's abbreviated revision, or "unknown" outside a repository. */
export function baseRevision(repoRoot: string, ref = "HEAD"): string {
  const r = git(repoRoot, ["rev-parse", "--short=12", ref]);
  return r.status === 0 ? r.stdout.trim() : "unknown";
}

/** The last commits on `ref`, one line each, for the drafting agent; empty outside a repository. */
export function recentHistory(repoRoot: string, ref: string): string {
  const r = git(repoRoot, ["log", `-n${HISTORY_COMMITS}`, "--format=%h %ad %s", "--date=short", ref]);
  return r.status === 0 ? r.stdout.trim() : "";
}

/** A narrative from the survey alone: true and plain, for a repository no agent has described yet. */
export function narrativeFromSurvey(map: RepoMap, guidance: readonly GuidanceFile[]): string {
  const stacks = map.stacks.length > 0 ? map.stacks.map((s) => `${s.language}${s.dir === "." ? "" : ` in \`${s.dir}/\``}${s.manager ? ` (${s.manager})` : ""}`).join(", ") : map.extension ? (extensions.setup()?.surveyName ?? "other code") : "no manifest the survey recognises";
  const tests = map.stacks.filter((s) => s.test.length > 0).map((s) => `${s.dir === "." ? "the root" : `\`${s.dir}/\``} tests with ${s.test.join(", ")}`);
  const runtime = runtimeLines(map.runtime);
  return [
    NARRATIVE_HEADINGS[0], "",
    `A repository of ${stacks}.${map.extension ? ` ${extensionSummary(map.extension)}.` : ""}${guidance.length > 0 ? ` Its own guidance for agents and contributors: ${guidance.map((g) => `\`${g.path}\``).join(", ")}; read them first.` : " It has no guidance file of its own yet; this section is where to say what it is for."}`, "",
    NARRATIVE_HEADINGS[1], "",
    map.folders.length > 0 ? `Top folders: ${map.folders.map((f) => `\`${f}/\``).join(", ")}.${map.stacks.some((s) => s.workspace) ? ` Workspaces: ${map.stacks.filter((s) => s.workspace).map((s) => s.workspace!.map((w) => `\`${w}\``).join(", ")).join("; ")}.` : ""}` : "No folders yet.", "",
    NARRATIVE_HEADINGS[2], "",
    runtime.length > 0 ? runtime.map((l) => `- ${l}`).join("\n") : "Nothing in the repository says how it runs or deploys: no container, deploy or example-environment file.", "",
    NARRATIVE_HEADINGS[3], "",
    tests.length > 0 ? `${tests.join("; ")}.${map.ci.length > 0 ? ` CI: ${map.ci.join("; ")}.` : ""}` : "No test runner found in the manifests.", "",
    NARRATIVE_HEADINGS[4], "",
    "Not described yet: this narrative is from the survey alone. Ask the agent to draft a fuller one in Settings, then approve it.",
  ].join("\n");
}

/** The narrative in the agent's answer: its last markdown block, with every section, within bounds, redacted; or why it is refused. */
export function narrativeFromAnswer(answer: string): { readonly narrative: string } | { readonly problem: string } {
  const blocks = [...answer.matchAll(/```(?:markdown|md)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());
  const text = blocks.length > 0 ? blocks[blocks.length - 1]! : answer.trim();
  if (text === "") return { problem: "an empty answer" };
  const missing = NARRATIVE_HEADINGS.filter((h) => !text.includes(h));
  if (missing.length > 0) return { problem: `a narrative without ${missing.map((h) => `"${h.slice(4)}"`).join(", ")}` };
  if (text.length > NARRATIVE_MAX_CHARS) return { problem: `a narrative of ${text.length} characters; at most ${NARRATIVE_MAX_CHARS}` };
  const kinds = detectSecretKinds(text);
  if (kinds.length > 0) return { problem: `a narrative carrying a secret (${kinds.join(", ")})` };
  return { narrative: redactText(text) };
}

/** Drafts the narrative with the project's agent, read-only, from the survey, the guidance and recent history; the person approves it on Settings. */
export async function draftNarrative(consumerRoot: string, deps: NarrativeDraftDeps): Promise<NarrativeDraft> {
  let prompt: string;
  try {
    prompt = renderStationSkill(loadStationSkill(deps.skill), {
      survey: surveyLines(deps.map).join("\n"),
      guidance: deps.guidance.length > 0 ? deps.guidance.map((g) => `- \`${g.path}\`: ${g.title}`).join("\n") : "- none: the repository has no guidance file of its own",
      history: recentHistory(consumerRoot, deps.base) || "(no history readable)",
      extension: deps.extension && deps.extension.length > 0 ? deps.extension.join("\n") : "- none",
    });
  } catch (err) {
    if (err instanceof StationSkillError) return { ok: false, detail: err.message };
    throw err;
  }
  const asked = await askReadOnly(consumerRoot, "narrative", "draft the codebase narrative", prompt, deps);
  if (!asked.ok) return asked;
  const read = narrativeFromAnswer(asked.answer);
  if ("problem" in read) return { ok: false, detail: `${deps.agent} answered with ${read.problem}; ask again, or write the narrative in ${NARRATIVE_FILE} by hand` };
  return { ok: true, narrative: read.narrative, drafted_by: deps.agent };
}

/** The survey as lines of words, for the drafting agent and the inspector. */
function surveyLines(map: RepoMap): string[] {
  const lines = map.stacks.map((s) => `- ${s.dir === "." ? "Root" : `\`${s.dir}/\``}: ${s.language}${s.manager ? `, ${s.manager}` : ""}${s.test.length > 0 ? `; tests with ${s.test.join(", ")}` : ""}`);
  if (map.extension) lines.push(`- ${extensionSummary(map.extension)}`);
  if (map.ci.length > 0) lines.push(`- CI: ${map.ci.join("; ")}`);
  if (map.folders.length > 0) lines.push(`- Top folders: ${map.folders.map((f) => `\`${f}/\``).join(", ")}`);
  lines.push(...runtimeLines(map.runtime).map((l) => `- ${l}`));
  return lines.length > 0 ? lines : ["- nothing the survey recognises"];
}

/** The fenced block for AGENTS.md. */
export function narrativeBlock(body: string, meta: NarrativeMeta): string {
  return `${NARRATIVE_FENCE_START}\n## About this codebase (written ${meta.date}, base ${meta.base}, by ${meta.by})\n\n${body.trim()}\n${NARRATIVE_FENCE_END}`;
}

/**
 * Keeps the narrative: on the platform a new version of terafactory's notes, recorded; elsewhere
 * terafactory's own file in the repository, for its caller to commit. The team's AGENTS.md is never written.
 */
export function writeNarrative(consumerRoot: string, body: string, meta: NarrativeMeta, who?: SettingsActor): void {
  const block = narrativeBlock(body, meta);
  if (!settingsManaged(consumerRoot)) {
    writeFileSync(join(consumerRoot, NARRATIVE_FILE), `${block}\n`);
    return;
  }
  const path = managedFilePath(consumerRoot, "AGENTS.md");
  const existing = (existsSync(path) ? readFileSync(path, "utf8") : "").replace(ARCHITECTURE_PLACEHOLDER, "\n");
  const start = existing.indexOf(NARRATIVE_FENCE_START);
  const end = existing.indexOf(NARRATIVE_FENCE_END);
  let next: string;
  if (start >= 0 && end > start) next = existing.slice(0, start) + block + existing.slice(end + NARRATIVE_FENCE_END.length);
  else {
    const survey = existing.indexOf(REPOSITORY_FENCE_END);
    next = survey >= 0
      ? `${existing.slice(0, survey + REPOSITORY_FENCE_END.length)}\n\n${block}${existing.slice(survey + REPOSITORY_FENCE_END.length)}`
      : `${existing}${existing.endsWith("\n") || existing === "" ? "" : "\n"}\n${block}\n`;
  }
  recordManagedFile(consumerRoot, "AGENTS.md", next, `the codebase narrative, by ${meta.by}`, who);
}

/** terafactory's own narrative file at `root`, or "" when it has none. */
export function readNarrativeFile(root: string): string {
  const path = join(root, NARRATIVE_FILE);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** `text` without its fenced narrative, so one the narrative file replaces is not given twice. */
export function withoutNarrative(text: string): string {
  const start = text.indexOf(NARRATIVE_FENCE_START);
  const end = text.indexOf(NARRATIVE_FENCE_END);
  return start >= 0 && end > start ? `${text.slice(0, start)}${text.slice(end + NARRATIVE_FENCE_END.length)}`.replace(/\n{3,}/g, "\n\n") : text;
}

/** The narrative `text` holds (terafactory's file, its notes, or an AGENTS.md an earlier version wrote into), or null when it has none. */
export function readNarrative(agentsMd: string): Narrative | null {
  const start = agentsMd.indexOf(NARRATIVE_FENCE_START);
  const end = agentsMd.indexOf(NARRATIVE_FENCE_END);
  if (start < 0 || end <= start) return null;
  const inner = agentsMd.slice(start + NARRATIVE_FENCE_START.length, end).trim();
  const head = /^## About this codebase \(written (\d{4}-\d{2}-\d{2}), base ([0-9a-f]+|unknown), by (.+?)\)\n/.exec(inner);
  if (!head) return null;
  return { meta: { date: head[1]!, base: head[2]!, by: head[3]! }, body: inner.slice(head[0].length).trim() };
}

/** One section of a narrative by its heading, without the heading; empty when absent. */
export function narrativeSection(body: string, heading: (typeof NARRATIVE_HEADINGS)[number]): string {
  const at = body.indexOf(heading);
  if (at < 0) return "";
  const rest = body.slice(at + heading.length);
  const next = rest.search(/\n### /);
  return (next < 0 ? rest : rest.slice(0, next)).trim();
}

/** What the inspector is told of the repository: the survey block and the narrative's test conventions, from AGENTS.md and the narrative file as the base holds them; the file wins. */
export function inspectorBrief(agentsMd: string, narrativeFile = ""): string {
  const start = agentsMd.indexOf(REPOSITORY_FENCE_START);
  const end = agentsMd.indexOf(REPOSITORY_FENCE_END);
  const survey = start >= 0 && end > start ? agentsMd.slice(start + REPOSITORY_FENCE_START.length, end).split("\n").filter((l) => l.startsWith("- ")).join("\n") : "";
  const narrative = readNarrative(narrativeFile) ?? readNarrative(agentsMd);
  const tests = narrative ? narrativeSection(narrative.body, "### Test conventions") : "";
  const parts = [survey ? `What the repository is, as setup found it:\n${survey}` : "", tests ? `How its tests are written:\n${tests}` : ""].filter((p) => p !== "");
  return parts.length > 0 ? parts.join("\n\n") : "Nothing is recorded of the repository yet: read AGENTS.md and its existing tests.";
}

/** The commits on HEAD since the narrative's base, newest first, for a prompt; empty outside a repository or with nothing since. */
export function mergedSince(worktree: string, base: string): string[] {
  if (base === "unknown") return [];
  const r = git(worktree, ["log", `-n${MERGED_SINCE_MAX + 1}`, "--format=%h %ad %s", "--date=short", `${base}..HEAD`]);
  if (r.status !== 0) return [];
  const lines = r.stdout.trim().split("\n").filter(Boolean);
  return lines.length > MERGED_SINCE_MAX ? [...lines.slice(0, MERGED_SINCE_MAX), `… and more: git log ${base}..HEAD`] : lines;
}
