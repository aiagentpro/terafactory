// Drafting a regulatory pack's kept documents (ADR-099 D3, D5): at
// setup from the pack's templates and what setup read of the repository, and
// for a change that touches what a document covers, from the confirmed text
// and terafactory's own change record of the diff (files changed, evaluation
// results before and after, data rows). Where the project's agent can be
// reached read-only it writes the parts the repository shows; a person
// confirms every version before it stands, and the risk owner's sign-off
// confirms a change's drafts. Nothing here commits or pushes.

import { spawnSync } from "node:child_process";

import { redactText } from "../harness/redaction.ts";
import { askReadOnly, type ReadOnlyAgent } from "../services/agent-draft.ts";
import { loadStationSkill, renderStationSkill, shippedSkillDir } from "../stations/skill.ts";
import type { Document } from "../types/generated/pack.ts";
import { confirmedDocument, documentCovers, documentParts, documentText, repositoryDocument, TO_CONFIRM, writeDocument, type KeptVersion } from "./documents.ts";
import { globToRegExp } from "../routing/ticket-class.ts";
import { settingAt, type LoadedPack } from "./load.ts";
import { CATEGORY_TITLES, documentTemplate, renderTemplate, templateValues, type SystemFacts } from "./setup.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// A change record names this many files and commit subjects; the rest are in the diff.
const RECORD_FILES_MAX = 20;
const RECORD_SUBJECTS_MAX = 5;
// The heading every template ends with, under which each change adds its entry.
const CHANGE_RECORD = "## Change record";

const git = (cwd: string, args: readonly string[]): { readonly ok: boolean; readonly out: string } => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim() };
};

/** What the agent is told of the system, as the provider confirmed it. */
function systemLines(pack: LoadedPack): string {
  const g = (name: string): string => {
    const v = settingAt(pack.settings, name);
    return Array.isArray(v) && v.length > 0 ? v.map((x) => `\`${String(x)}\``).join(", ") : "not named";
  };
  const purpose = settingAt(pack.settings, "classification.purpose");
  const category = settingAt(pack.settings, "classification.category");
  return [
    `- Intended purpose: ${typeof purpose === "string" ? purpose : "not given"}`,
    `- Where the Act places it: ${typeof category === "string" ? CATEGORY_TITLES[category] ?? category : "not given"}`,
    `- Model: ${g("system.model")}; data: ${g("system.data")}; code: ${g("system.code")}; evaluations: ${g("system.evaluations")}`,
  ].join("\n");
}

const block = (id: string, text: string): string => `~~~document ${id}\n${text.trimEnd()}\n~~~`;

/** The documents in the agent's answer, by id: each `~~~document <id>` block. */
export function documentsFromAnswer(answer: string): Map<string, string> {
  return new Map([...answer.matchAll(/~~~document ([a-z][a-z0-9_]*)\n([\s\S]*?)\n~~~/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

/**
 * The agent's text for a document when it may stand as a draft: it keeps
 * every heading the draft it was given has, carries no secret, and, for an
 * update (`noNewParts`), leaves nothing for the provider that the draft did
 * not already leave. Otherwise undefined, and the draft stays terafactory's.
 */
export function acceptedRevision(given: string, revised: string | undefined, noNewParts: boolean): string | undefined {
  if (!revised || !revised.startsWith("# ")) return undefined;
  const headings = given.split("\n").filter((l) => /^#{1,3} /.test(l));
  if (headings.some((h) => !revised.includes(h))) return undefined;
  if (noNewParts && revised.includes(TO_CONFIRM) && !given.includes(TO_CONFIRM)) return undefined;
  const clean = redactText(revised);
  return clean === revised ? `${revised}\n` : undefined;
}

/** Asks the agent to revise `drafts`; the revised texts it gives that may stand, by id. */
async function revise(pack: LoadedPack, drafts: ReadonlyMap<string, string>, agent: ReadOnlyAgent, task: string, changeHint: string, label: string, noNewParts: boolean): Promise<Map<string, string>> {
  const skill = loadStationSkill(shippedSkillDir("compliance-documents"));
  const prompt = renderStationSkill(skill, {
    framework: pack.manifest.framework ? `${pack.manifest.framework.name} (${pack.manifest.framework.version})` : pack.id,
    system: systemLines(pack),
    task,
    documents: [...drafts].map(([id, text]) => block(id, text)).join("\n\n"),
    change_hint: changeHint,
  });
  const accept = (answer: string): Map<string, string> => {
    const answered = documentsFromAnswer(answer);
    return new Map([...drafts].flatMap(([id, given]) => {
      const kept = acceptedRevision(given, answered.get(id), noNewParts);
      return kept ? [[id, kept] as const] : [];
    }));
  };
  const asked = await askReadOnly(pack.projectRoot, label, "draft the compliance documents", prompt, agent);
  if (!asked.ok) return new Map();
  const first = accept(asked.answer);
  // A person new to the Act cannot answer a bare question: a part left with no proposal is asked for once more (QA 2026-10-17).
  const bare = [...first].flatMap(([id, text]) => documentParts(text).filter((p) => !p.proposed).map((p) => `- ${id}: ${p.question}`));
  if (bare.length === 0) return first;
  const again = await askReadOnly(pack.projectRoot, `${label}-proposals`, "propose the missing answers", `${prompt}\n\nYour last answer left these parts with no proposal:\n${bare.join("\n")}\n\nAnswer again with every document, each of these written as \`[to confirm: <the question> | proposed: <your best draft answer>]\`: a proposal the provider can accept or correct, saying what it rests on.\n`, agent);
  if (!again.ok) return first;
  const second = accept(again.answer);
  // Each document is taken from whichever answer leaves the provider fewer bare questions.
  const fewer = (id: string, text: string): string => {
    const other = second.get(id);
    return other && documentParts(other).filter((p) => !p.proposed).length < documentParts(text).filter((p) => !p.proposed).length ? other : text;
  };
  return new Map([...first].map(([id, text]) => [id, fewer(id, text)] as const).concat([...second].filter(([id]) => !first.has(id))));
}

/** The pack's documents terafactory keeps for the project (not those the settings name in the repository). */
const keptDocuments = (pack: LoadedPack): Document[] => (pack.manifest.documents ?? []).filter((d) => !repositoryDocument(pack, d));

/**
 * Drafts every kept document at setup (ADR-099 D3): the template filled with
 * the settings and what setup read, then revised by the agent where one is
 * given. Each is kept as a new version for a person to confirm.
 */
export async function draftAtSetup(pack: LoadedPack, project: string, facts: SystemFacts, opts: { readonly agent?: ReadOnlyAgent; readonly by: string; readonly now?: () => Date } = { by: "terafactory" }): Promise<KeptVersion[]> {
  const today = (opts.now ?? (() => new Date()))().toISOString().slice(0, 10);
  const values = templateValues(project, pack.settings, facts, today);
  const drafts = new Map(keptDocuments(pack).map((d) => [d.id, renderTemplate(documentTemplate(pack.dir, pack.manifest, d.id), values)]));
  const revised = opts.agent ? await revise(pack, drafts, opts.agent, "Write each document for the first time, from the repository.", "", "compliance-setup", false) : new Map<string, string>();
  return [...drafts].map(([id, text]) => {
    const own = revised.get(id);
    return writeDocument(pack.projectRoot, pack.id, id, own ?? text, { by: own ? opts.agent!.agent : opts.by, summary: own ? "drafted at setup from the repository by the project's agent" : "drafted at setup from the pack's template and the repository" }, process.env, opts.now);
  });
}

/** The files a change touched, with git's status letter, between `base` and `commit`. */
function changedFiles(repoRoot: string, base: string, commit: string): { readonly status: string; readonly path: string }[] {
  const r = git(repoRoot, ["diff", "--name-status", "--no-renames", base, commit]);
  if (!r.ok) return [];
  return r.out.split("\n").filter(Boolean).map((l) => {
    const [status, ...path] = l.split("\t");
    return { status: status!, path: path.join("\t") };
  });
}

const STATUS_WORDS: Readonly<Record<string, string>> = { A: "added", M: "changed", D: "removed", T: "changed" };

/** A JSON report's numeric results at a revision, or null. */
function resultsAt(repoRoot: string, ref: string, path: string): Record<string, number> | null {
  const r = git(repoRoot, ["show", `${ref}:${path}`]);
  if (!r.ok) return null;
  try {
    const v = JSON.parse(r.out) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "number")) as Record<string, number>;
  } catch {
    return null;
  }
}

/** A table's data rows at a revision, or null when it is not there or not a table. */
function rowsAt(repoRoot: string, ref: string, path: string): number | null {
  if (!/\.(csv|tsv)$/i.test(path)) return null;
  const r = git(repoRoot, ["show", `${ref}:${path}`]);
  return r.ok ? Math.max(0, r.out.split("\n").filter((l) => l.trim() !== "").length - 1) : null;
}

/** terafactory's own record of a change to what a document covers: facts from the diff, never a judgement. */
export function changeRecord(pack: LoadedPack, repoRoot: string, change: { readonly base: string; readonly commit: string; readonly unitId: string; readonly date: string }, covers: readonly string[]): string {
  const inScope = changedFiles(repoRoot, change.base, change.commit).filter((f) => covers.some((g) => globToRegExp(g).test(f.path)));
  const report = (pack.settings.evaluations as { report?: string } | undefined)?.report;
  const before = report ? resultsAt(repoRoot, change.base, report) : null;
  const after = report ? resultsAt(repoRoot, change.commit, report) : null;
  const metrics = after ? Object.keys(after).filter((k) => before?.[k] !== after[k]).map((k) => `${k} ${before?.[k] ?? "none"} → ${after[k]}`) : [];
  const tables = inScope.flatMap((f) => {
    const b = rowsAt(repoRoot, change.base, f.path);
    const a = rowsAt(repoRoot, change.commit, f.path);
    return a !== null || b !== null ? [`\`${f.path}\` ${b ?? 0} → ${a ?? 0} rows`] : [];
  });
  const subjects = git(repoRoot, ["log", `-n${RECORD_SUBJECTS_MAX}`, "--format=%s", `${change.base}..${change.commit}`]).out.split("\n").filter(Boolean);
  return [
    `### ${change.date}: \`${change.commit.slice(0, 12)}\` (ticket ${change.unitId})`,
    "",
    `- Changed: ${inScope.length > 0 ? inScope.slice(0, RECORD_FILES_MAX).map((f) => `\`${f.path}\` (${STATUS_WORDS[f.status[0]!] ?? "changed"})`).join(", ") : "none of the files this document covers"}${inScope.length > RECORD_FILES_MAX ? `, and ${inScope.length - RECORD_FILES_MAX} more` : ""}`,
    ...(report ? [`- Evaluation (\`${report}\`): ${metrics.length > 0 ? metrics.join("; ") : after ? "no result changed" : "no report at this revision"}`] : []),
    ...(tables.length > 0 ? [`- Data: ${tables.join("; ")}`] : []),
    ...(subjects.length > 0 ? [`- As the change describes itself: ${subjects.map((s) => `"${redactText(s)}"`).join("; ")}`] : []),
    "- Confirmed by the risk owner's sign-off of this revision, which also accepts its residual risk.",
  ].join("\n");
}

/** `text` with `entry` under its change record, newest first; a record heading is added when the text has none. */
export function withChangeEntry(text: string, entry: string): string {
  const at = text.indexOf(CHANGE_RECORD);
  if (at < 0) return `${text.trimEnd()}\n\n${CHANGE_RECORD}\n\n${entry}\n`;
  const lineEnd = text.indexOf("\n", at);
  const after = text.slice(lineEnd + 1);
  // The record's own explanation line stays first; entries follow it, newest on top.
  const intro = /^\n?[^#\n][^\n]*\n/.exec(after)?.[0] ?? "";
  return `${text.slice(0, lineEnd + 1)}${intro}\n${entry}\n${after.slice(intro.length)}`.replace(/\n{3,}/g, "\n\n");
}

/** The kept documents a change touches, each with the globs it covers. */
export function documentsTouched(pack: LoadedPack, repoRoot: string, base: string, commit: string): { readonly document: Document; readonly covers: readonly string[] }[] {
  const changed = changedFiles(repoRoot, base, commit).map((f) => f.path);
  return keptDocuments(pack).flatMap((d) => {
    const covers = documentCovers(pack, d);
    return changed.some((p) => covers.some((g) => globToRegExp(g).test(p))) ? [{ document: d, covers }] : [];
  });
}

/**
 * Drafts, for `change.commit`, the update of every kept document whose
 * covered paths the change touches (ADR-099 D5): the confirmed text with
 * terafactory's change record, revised by the agent where one is given and
 * its revision may stand. A document drafted for the commit already is left
 * as it is. Returns the drafts written.
 */
export async function draftChangeUpdates(pack: LoadedPack, repoRoot: string, change: { readonly base: string; readonly commit: string; readonly unitId: string }, opts: { readonly agent?: ReadOnlyAgent; readonly now?: () => Date } = {}): Promise<KeptVersion[]> {
  const date = (opts.now ?? (() => new Date()))().toISOString().slice(0, 10);
  const touched = documentsTouched(pack, repoRoot, change.base, change.commit).filter(({ document }) => confirmedDocument(pack.projectRoot, pack.id, document.id) !== undefined);
  if (touched.length === 0) return [];
  const drafts = new Map(touched.map(({ document, covers }) => {
    const confirmed = confirmedDocument(pack.projectRoot, pack.id, document.id)!;
    return [document.id, withChangeEntry(documentText(pack.projectRoot, pack.id, document.id, confirmed.version), changeRecord(pack, repoRoot, { ...change, date }, covers))];
  }));
  const revised = opts.agent
    ? await revise(pack, drafts, { ...opts.agent, base: change.commit }, `This change touches what the documents describe; its record is the newest entry under "Change record". Update every section the change affects (a new risk, a changed metric, new data) and keep the rest as it is.`, `, and the change itself: \`git diff ${change.base} ${change.commit}\``, `compliance-${change.unitId}`, true)
    : new Map<string, string>();
  return [...drafts].map(([id, text]) => {
    const own = revised.get(id);
    return writeDocument(pack.projectRoot, pack.id, id, own ?? text, {
      by: own ? opts.agent!.agent : "terafactory", summary: own ? `updated for ${change.commit.slice(0, 12)} by the project's agent, from the change` : `updated for ${change.commit.slice(0, 12)} with terafactory's change record`,
      for_commit: change.commit, unit_id: change.unitId,
    }, process.env, opts.now);
  });
}
