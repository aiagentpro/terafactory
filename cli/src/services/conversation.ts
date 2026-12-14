// Ask (ADR-111): a person's conversation with the project's agent, read-only,
// that plans new work into a requirements summary or explains what the floor
// records. Kept in the project's runtime directory, never its repository
// (ADR-090). Each turn is answered by a read-only session; the answer's
// `requirements` block is what "Plan this" plans, as a description is.

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { redactText } from "../harness/redaction.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { loadStationSkill, renderStationSkill, shippedSkillDir } from "../stations/skill.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import { ControlError } from "./control.ts";
import { DOCUMENT_FILE } from "./document-text.ts";

// A message is a request or an answer, not a document: a document is attached instead.
export const MAX_MESSAGE_CHARS = 8_000;
// An attached document is a brief, not a library: past this it is several documents.
export const MAX_DOCUMENT_CHARS = 200_000;
// The repository's documents offered to attach: enough to find one, never the whole tree.
const MAX_LISTED_DOCUMENTS = 200;
// Turns given back to the agent: the newest, so a long conversation still fits one prompt.
const TURNS_IN_PROMPT = 40;
// Stopped units named in the floor's summary; the rest are counted.
const STOPS_NAMED = 10;
// git ls-files on the project's checkout.
const GIT_TIMEOUT_MS = 15_000;
const CONVERSATION_SKILL = "conversation";
const REQUIREMENTS_BLOCK = /```requirements\s*\n([\s\S]*?)```/g;
// The repository's own documents offered to attach are its text files, read where they are.
const REPOSITORY_DOCUMENT = /\.(md|markdown|txt)$/i;

/** One turn's answer from the agent, or why there is none. */
export type AskAnswer = { readonly ok: true; readonly answer: string; readonly cost_usd: number } | { readonly ok: false; readonly detail: string };

export interface Turn {
  readonly role: "person" | "agent";
  readonly text: string;
  readonly at: string;
  /** An agent turn still being answered. */
  readonly pending?: boolean;
  /** Why an agent turn has no answer. */
  readonly failed?: string;
  readonly cost_usd?: number;
}

export interface Conversation {
  readonly schema_version: 1;
  readonly id: string;
  readonly by: string;
  readonly started_at: string;
  readonly turns: readonly Turn[];
  /** The requirements document given with it: uploaded (kept beside it) or a file of the repository. */
  readonly document?: { readonly kind: "upload" | "repository"; readonly name: string };
  /** The plan made from it, once planned. */
  readonly planned_unit?: string;
}

const dirOf = (root: string): string => join(runtimeDir(root), "conversations");
const pathOf = (root: string, id: string): string => {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new ControlError(`no conversation ${id}`, "control.unit_not_found");
  return join(dirOf(root), `${id}.json`);
};
const uploadPath = (root: string, id: string): string => join(dirOf(root), `${id}.document.md`);

function save(root: string, c: Conversation): Conversation {
  mkdirSync(dirOf(root), { recursive: true });
  atomicWriteFileSync(pathOf(root, c.id), `${JSON.stringify(c, null, 2)}\n`);
  return c;
}

/** The conversation `id`, its author's only; ControlError when there is none or it is another person's. */
export function conversationOf(root: string, id: string, who: string): Conversation {
  const path = pathOf(root, id);
  if (!existsSync(path)) throw new ControlError(`no conversation ${id}`, "control.unit_not_found");
  const c = JSON.parse(readFileSync(path, "utf8")) as Conversation;
  if (c.by !== who) throw new ControlError(`no conversation ${id}`, "control.unit_not_found");
  return c;
}

/** `who`'s conversations on this project, newest first, without their turns' text. */
export function conversationsOf(root: string, who: string): readonly { readonly id: string; readonly started_at: string; readonly first: string; readonly planned_unit?: string }[] {
  if (!existsSync(dirOf(root))) return [];
  return readdirSync(dirOf(root)).filter((f) => /^[0-9a-f-]{36}\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(join(dirOf(root), f), "utf8")) as Conversation)
    .filter((c) => c.by === who)
    .sort((a, b) => b.started_at.localeCompare(a.started_at))
    .map((c) => ({ id: c.id, started_at: c.started_at, first: (c.turns[0]?.text ?? "").slice(0, 120), ...(c.planned_unit ? { planned_unit: c.planned_unit } : {}) }));
}

function message(text: string): string {
  const t = text.trim();
  if (t === "") throw new ControlError("Say what you need: a message is required.", "control.reason_required");
  if (t.length > MAX_MESSAGE_CHARS) throw new ControlError(`a message is at most ${MAX_MESSAGE_CHARS} characters: attach a longer text as a document`, "control.bad_criterion");
  return redactText(t);
}

/**
 * Adds `who`'s message to conversation `id` (a new one when absent) with the
 * agent's turn pending, and the requirements document given with it, so the
 * agent reads it with this message. Refused while the agent is still
 * answering, and before anything is kept when the document is.
 */
export function askInConversation(root: string, who: string, id: string | null, text: string, now: Date = new Date(), doc?: DocumentGiven): Conversation {
  const said = message(text);
  if (doc) checkDocument(root, doc);
  const c: Conversation = id ? conversationOf(root, id, who) : { schema_version: 1, id: randomUUID(), by: who, started_at: now.toISOString(), turns: [] };
  if (c.turns.at(-1)?.pending) throw new ControlError("the agent is still answering your last message", "control.nothing_to_do");
  const asked = save(root, { ...c, turns: [...c.turns, { role: "person", text: said, at: now.toISOString() }, { role: "agent", text: "", at: now.toISOString(), pending: true }] });
  return doc ? attachDocument(root, who, asked.id, doc) : asked;
}

/** Records the agent's answer, or why there is none, on the pending turn. */
export function answerInConversation(root: string, who: string, id: string, answer: { readonly text: string; readonly cost_usd?: number } | { readonly failed: string }, now: Date = new Date()): Conversation {
  const c = conversationOf(root, id, who);
  const last = c.turns.at(-1);
  if (!last?.pending) return c;
  const turn: Turn = "failed" in answer
    ? { role: "agent", text: "", at: now.toISOString(), failed: redactText(answer.failed) }
    : { role: "agent", text: redactText(answer.text.trim()), at: now.toISOString(), ...(answer.cost_usd !== undefined ? { cost_usd: answer.cost_usd } : {}) };
  return save(root, { ...c, turns: [...c.turns.slice(0, -1), turn] });
}

/** A requirements document as given: text uploaded, or a file of the repository by its path. */
export type DocumentGiven = { readonly kind: "upload"; readonly name: string; readonly text: string } | { readonly kind: "repository"; readonly path: string };

/** Throws ControlError unless `doc` can be attached: Markdown or text, within MAX_DOCUMENT_CHARS, or a document of the repository. */
function checkDocument(root: string, doc: DocumentGiven): void {
  if (doc.kind === "upload") {
    if (!DOCUMENT_FILE.test(doc.name)) throw new ControlError("attach a Word document (.docx), a PDF, Markdown or plain text", "control.bad_criterion");
    if (doc.text.length > MAX_DOCUMENT_CHARS) throw new ControlError(`a document is at most ${MAX_DOCUMENT_CHARS} characters`, "control.bad_criterion");
  } else if (!repositoryDocuments(root).includes(doc.path)) throw new ControlError(`${doc.path} is not a document of this repository`, "control.bad_criterion");
}

/** Attaches a requirements document: text uploaded (kept beside the conversation) or a file of the repository by its path. */
export function attachDocument(root: string, who: string, id: string, doc: DocumentGiven): Conversation {
  const c = conversationOf(root, id, who);
  checkDocument(root, doc);
  if (doc.kind === "upload") {
    atomicWriteFileSync(uploadPath(root, id), redactText(doc.text));
    return save(root, { ...c, document: { kind: "upload", name: doc.name.replace(/[^\w. -]/g, "_").slice(0, 120) } });
  }
  return save(root, { ...c, document: { kind: "repository", name: doc.path } });
}

/** The repository's Markdown and text files on its default branch, to attach one as requirements. */
export function repositoryDocuments(root: string): readonly string[] {
  const r = spawnSync("git", ["ls-files", "--", "*.md", "*.markdown", "*.txt"], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0) return [];
  return r.stdout.split("\n").filter((p) => p !== "" && REPOSITORY_DOCUMENT.test(p) && !p.startsWith(".terafactory/")).sort().slice(0, MAX_LISTED_DOCUMENTS);
}

/** The latest requirements block an agent turn wrote, or null before any. */
export function requirementsOf(c: Conversation): string | null {
  for (const t of [...c.turns].reverse()) {
    if (t.role !== "agent" || !t.text) continue;
    const blocks = [...t.text.matchAll(REQUIREMENTS_BLOCK)];
    if (blocks.length > 0) return blocks.at(-1)![1]!.trim() || null;
  }
  return null;
}

/** Records the plan made from the conversation. */
export function markPlanned(root: string, who: string, id: string, unit: string): Conversation {
  return save(root, { ...conversationOf(root, id, who), planned_unit: unit });
}

/** What the floor records, in a few lines the agent reads: its stations, what is stopped and why, the latest plan. */
export function floorSummary(state: FactoryState): string {
  const units = Object.entries(state.units);
  const title = (runId: string): string => state.runs[runId]?.title ?? "";
  const by = new Map<string, number>();
  for (const [, u] of units) by.set(u.station, (by.get(u.station) ?? 0) + 1);
  const stopped = units.filter(([, u]) => u.state === "halted");
  const lines = [
    units.length === 0 ? "Nothing is on the line yet." : `Units by station: ${[...by].map(([s, n]) => `${s} ${n}`).join(", ")}.`,
    ...(stopped.length > 0 ? [`Stopped, waiting for a person (${stopped.length}):`, ...stopped.slice(0, STOPS_NAMED).map(([id, u]) => `- ${id} "${title(u.run_id)}": ${u.halt?.halt_code ?? "cause not recorded"}${u.halt?.first_change ? " (the project's first change, to be merged by a person)" : ""}`)] : []),
    ...(state.line?.stopped ? ["The line is stopped by a person."] : []),
  ];
  return lines.join("\n");
}

/** The prompt for the conversation's pending turn: the conversation skill with the floor, the document and the turns filled in. */
export function conversationPrompt(root: string, c: Conversation, o: { readonly product: string; readonly floor: string }): string {
  const turns = c.turns.filter((t) => !t.pending && !t.failed).slice(-TURNS_IN_PROMPT);
  const document = !c.document ? ""
    : c.document.kind === "upload"
      ? `The requirements document the person attached, ${c.document.name}:\n\n${existsSync(uploadPath(root, c.id)) ? readFileSync(uploadPath(root, c.id), "utf8") : "(no longer kept)"}`
      : `The person attached the repository's ${c.document.name} as their requirements: read it first.`;
  return renderStationSkill(loadStationSkill(shippedSkillDir(CONVERSATION_SKILL)), {
    person: c.by, product: o.product, floor: o.floor, document,
    conversation: turns.map((t) => `${t.role === "person" ? c.by : "You"}: ${t.text}`).join("\n\n"),
  });
}
