// The documents a regulatory pack needs, kept by terafactory per project
// (ADR-099, design.md §12.7): drafted from the pack's templates and
// the repository, confirmed by a person, and drafted again for a change that
// touches what they describe. On the platform they are kept beside the
// project's settings and never written to the repository (ADR-090);
// elsewhere under .terafactory/compliance/. Every version is kept as it was
// written; a person's confirmation is a record of its own beside it, so a
// confirmed text is never rewritten.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { settingsDirFor, settingsManaged } from "../config/managed-settings.ts";
import { readCertificates } from "../floor/records.ts";
import type { Document } from "../types/generated/pack.ts";
import { globsOf, type LoadedPack } from "./load.ts";

/** What a person must still say in a drafted document; a document holding one cannot be confirmed. */
export const TO_CONFIRM = "[to confirm";

/** One kept version of a document: who wrote it, why, and the commit it was drafted for. */
export interface DocumentVersion {
  readonly schema_version: 1;
  readonly pack: string;
  readonly document: string;
  readonly version: number;
  /** `sha256:` over the text. */
  readonly digest: string;
  readonly at: string;
  /** The person, the agent, or `terafactory`. */
  readonly by: string;
  readonly summary: string;
  /** The commit a change's update was drafted for (ADR-099 D5); absent for a document drafted at setup or edited by a person. */
  readonly for_commit?: string;
  readonly unit_id?: string;
}

/** A person's confirmation of one version. */
export interface DocumentConfirmation {
  readonly schema_version: 1;
  readonly version: number;
  readonly by: string;
  readonly at: string;
}

export interface KeptVersion extends DocumentVersion {
  readonly confirmed?: DocumentConfirmation;
}

export class DocumentError extends Error {
  constructor(message: string, readonly failure_mode: "document.unknown" | "document.unconfirmable" | "document.not_found") {
    super(message);
    this.name = "DocumentError";
  }
}

const ID = /^[a-z][a-z0-9_-]*$/;

/** Where the pack's documents are kept for the project at `root`. */
export function documentsDir(root: string, packId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!ID.test(packId)) throw new DocumentError(`no pack ${packId}`, "document.unknown");
  const managed = settingsManaged(root, env) ? settingsDirFor(root, env) : null;
  return managed ? join(managed, "compliance", packId) : join(root, ".terafactory", "compliance", packId);
}

const digestOf = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;

function docDir(root: string, packId: string, documentId: string, env: NodeJS.ProcessEnv): string {
  if (!ID.test(documentId)) throw new DocumentError(`no document ${documentId}`, "document.unknown");
  return join(documentsDir(root, packId, env), documentId);
}

/** Every kept version of a document, oldest first, each with its confirmation when a person gave one. */
export function documentVersions(root: string, packId: string, documentId: string, env: NodeJS.ProcessEnv = process.env): KeptVersion[] {
  const dir = docDir(root, packId, documentId, env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).map((f) => Number(f.slice(0, -5))).sort((a, b) => a - b).map((n) => {
    const record = JSON.parse(readFileSync(join(dir, `${n}.json`), "utf8")) as DocumentVersion;
    const confirmation = join(dir, `${n}.confirmed.json`);
    return existsSync(confirmation) ? { ...record, confirmed: JSON.parse(readFileSync(confirmation, "utf8")) as DocumentConfirmation } : record;
  });
}

/** The text of one kept version. */
export function documentText(root: string, packId: string, documentId: string, version: number, env: NodeJS.ProcessEnv = process.env): string {
  const path = join(docDir(root, packId, documentId, env), `${version}.md`);
  if (!existsSync(path)) throw new DocumentError(`${documentId} has no version ${version}`, "document.not_found");
  return readFileSync(path, "utf8");
}

/** Writes `text` as the document's next version; the latest is returned unchanged when it already holds the same text for the same commit. */
export function writeDocument(root: string, packId: string, documentId: string, text: string, meta: { readonly by: string; readonly summary: string; readonly for_commit?: string; readonly unit_id?: string }, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): KeptVersion {
  const dir = docDir(root, packId, documentId, env);
  const versions = documentVersions(root, packId, documentId, env);
  const latest = versions.at(-1);
  const digest = digestOf(text);
  if (latest && latest.digest === digest && latest.for_commit === meta.for_commit) return latest;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const version = (latest?.version ?? 0) + 1;
  const record: DocumentVersion = {
    schema_version: 1, pack: packId, document: documentId, version, digest, at: now().toISOString(), by: meta.by, summary: meta.summary,
    ...(meta.for_commit ? { for_commit: meta.for_commit } : {}), ...(meta.unit_id ? { unit_id: meta.unit_id } : {}),
  };
  // The text first and its record last, each written once: a crash between leaves no version, never a record without its text.
  writeFileSync(join(dir, `${version}.md`), text, { flag: "wx", mode: 0o600 });
  writeFileSync(join(dir, `${version}.json`), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return record;
}

// A part only the provider can state: `[to confirm: <question>]`, or with the agent's proposal `[to confirm: <question> | proposed: <answer>]`.
const PART = /\[to confirm(?::\s*([^\]]*?))?\]/g;
const PROPOSED = /\s*\|\s*proposed:\s*/;

/** One part a draft leaves for the provider: what it asks, and what the agent proposes when it did. */
export interface DocumentPart {
  readonly question: string;
  readonly proposed?: string;
}

/** The parts a text still leaves for the provider, in order. */
export function documentParts(text: string): DocumentPart[] {
  return [...text.matchAll(PART)].map((m) => {
    const [question, proposed] = (m[1] ?? "").split(PROPOSED, 2) as [string, string | undefined];
    return { question: question.trim() || "what this part should say", ...(proposed?.trim() ? { proposed: proposed.trim() } : {}) };
  });
}

/** `text` with each part, in order, replaced by the provider's answer; refused unless every part has one. */
export function answerParts(text: string, answers: readonly string[]): string {
  const parts = documentParts(text);
  if (answers.length !== parts.length) throw new DocumentError(`the document has ${parts.length} parts to answer; ${answers.length} answers were given`, "document.unconfirmable");
  const blank = answers.findIndex((a) => a.trim() === "" || a.includes(TO_CONFIRM));
  if (blank >= 0) throw new DocumentError(`part ${blank + 1} (${parts[blank]!.question}) has no answer`, "document.unconfirmable");
  let i = 0;
  return text.replace(PART, () => answers[i++]!.trim().replace(/\s*\n\s*/g, " "));
}

/** The `[to confirm …]` markers a text still holds, each as written, at most `max`. */
export function unconfirmedParts(text: string, max = 10): string[] {
  return [...text.matchAll(/\[to confirm[^\]]*\]/g)].map((m) => m[0]).slice(0, max);
}

/** Records `by`'s confirmation of `version`; refused while the text still holds a part only the provider can state. */
export function confirmDocument(root: string, packId: string, documentId: string, version: number, by: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): KeptVersion {
  const kept = documentVersions(root, packId, documentId, env).find((v) => v.version === version);
  if (!kept) throw new DocumentError(`${documentId} has no version ${version}`, "document.not_found");
  if (kept.confirmed) return kept;
  const left = unconfirmedParts(documentText(root, packId, documentId, version, env));
  if (left.length > 0) throw new DocumentError(`${documentId} v${version} still has ${left.length === 10 ? "10 or more" : left.length} part${left.length === 1 ? "" : "s"} to confirm, such as ${left[0]}; write them in before confirming`, "document.unconfirmable");
  const confirmation: DocumentConfirmation = { schema_version: 1, version, by, at: now().toISOString() };
  writeFileSync(join(docDir(root, packId, documentId, env), `${version}.confirmed.json`), `${JSON.stringify(confirmation, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return { ...kept, confirmed: confirmation };
}

/** The latest version a person confirmed, or undefined. */
export function confirmedDocument(root: string, packId: string, documentId: string, env: NodeJS.ProcessEnv = process.env): KeptVersion | undefined {
  return documentVersions(root, packId, documentId, env).filter((v) => v.confirmed).at(-1);
}

/** The latest version drafted for `commit`, or undefined. */
export function draftedFor(root: string, packId: string, documentId: string, commit: string, env: NodeJS.ProcessEnv = process.env): KeptVersion | undefined {
  return documentVersions(root, packId, documentId, env).filter((v) => v.for_commit === commit).at(-1);
}

/**
 * Confirms, as `by`, every document drafted for `commit` that is not yet
 * confirmed (ADR-099 D5): the risk owner's sign-off for a revision is their
 * confirmation of its documents' updates. Returns what it confirmed.
 */
export function confirmDraftsFor(pack: LoadedPack, commit: string, by: string, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): KeptVersion[] {
  return (pack.manifest.documents ?? []).flatMap((d) => {
    const draft = draftedFor(pack.projectRoot, pack.id, d.id, commit, env);
    if (!draft || draft.confirmed) return [];
    return [confirmDocument(pack.projectRoot, pack.id, d.id, draft.version, by, env, now)];
  });
}

/** Where a document is for the project: a repository file the settings name, or terafactory's kept copy. */
export function repositoryDocument(pack: LoadedPack, d: Document): string | undefined {
  const own = (pack.settings[d.id] as { document?: unknown } | undefined)?.document;
  return typeof own === "string" && own !== "" ? own : undefined;
}

/** The path globs a document describes: the settings' own `covers`, else the system paths the pack names for it. */
export function documentCovers(pack: LoadedPack, d: Document): readonly string[] {
  const own = (pack.settings[d.id] as { covers?: unknown } | undefined)?.covers;
  if (Array.isArray(own) && own.length > 0) return own as string[];
  return globsOf(pack.settings, d.covers) ?? [];
}

/** What each of the pack's document oracles is told about its document for `commit` (TERA_PACK_DOCUMENTS). */
export function documentsForOracle(pack: LoadedPack, commit: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  return Object.fromEntries((pack.manifest.documents ?? []).map((d) => {
    const covers = documentCovers(pack, d);
    const path = repositoryDocument(pack, d);
    if (path) return [d.id, { source: "repository", path, covers }];
    const confirmed = confirmedDocument(pack.projectRoot, pack.id, d.id, env);
    const drafted = draftedFor(pack.projectRoot, pack.id, d.id, commit, env);
    return [d.id, {
      source: "kept", covers, status: confirmed ? "confirmed" : "missing",
      ...(confirmed ? { version: confirmed.version, digest: confirmed.digest } : {}),
      ...(drafted ? { for_commit: { version: drafted.version, digest: drafted.digest, confirmed: drafted.confirmed !== undefined } } : {}),
    }];
  }));
}

/**
 * Annex IV's evidence (ADR-099 D6): every certificate the project holds,
 * newest first, as terafactory sealed it. Composed whenever the document is
 * read or exported, so it is current on every certified change with no
 * person; never part of the text a person confirms.
 */
export function evidenceSection(root: string): string {
  const certs = readCertificates(root).valid.map((c) => c.certificate).sort((a, b) => b.timestamps.certified_at.localeCompare(a.timestamps.certified_at));
  const lines = certs.map((c) => {
    const passed = [...c.checks.required, ...c.checks.optional].filter((k) => k.outcome === "PASS").length;
    const total = c.checks.required.length + c.checks.optional.length;
    const proven = (c.controls ?? []).filter((k) => k.coverage === "PROVEN").length;
    const signedBy = [...new Set((c.controls ?? []).flatMap((k) => k.attestations.flatMap((a) => (a.by ? [`${a.by} as ${a.role.replace(/_/g, " ")}`] : []))))];
    return `| ${c.timestamps.certified_at.slice(0, 10)} | \`${c.subject.commit.slice(0, 12)}\` | ${c.verdict === "CERTIFIED" ? "Certified" : "Not certified"} | ${passed} of ${total} checks passed; ${proven} of ${(c.controls ?? []).length} controls proven | ${signedBy.length > 0 ? signedBy.join(", ") : "none"} | ${c.signature ? "signed" : "unsigned"} \`${c.certificate_id}\` |`;
  });
  return [
    "## Evidence kept by terafactory (Annex IV 2(g), 6)",
    "",
    "Composed from the project's certificates when this document is read or exported: each change verified, inspected and certified, its tests and sign-offs, newest first.",
    "",
    ...(lines.length > 0
      ? ["| Date | Commit | Verdict | Tests and controls | Signed off by | Certificate |", "|---|---|---|---|---|---|", ...lines]
      : ["No change has been certified yet."]),
  ].join("\n");
}

/** A document as it is read or exported: its text, with Annex IV's evidence composed in for a document that declares it. */
export function composedDocument(pack: LoadedPack, d: Document, text: string): string {
  return d.evidence ? `${text.trimEnd()}\n\n${evidenceSection(pack.projectRoot)}\n` : text;
}
