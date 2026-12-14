// A regulatory pack's setup on the floor (ADR-099, design.md §12.7):
// what the repository shows, proposed with where it was read; the documents
// terafactory keeps, drafted and confirmed; the checklist of controls; and
// turning the pack on once every control is ready. Every write is a settings
// change recorded naming the person (a new kept version on the platform, a
// commit elsewhere) or a kept document version naming them.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";

import { ConfigLoadError, loadConfig, loadConfigFromText, type LoadedConfig } from "../config/config-loader.ts";
import { configPathFor, settingsManaged } from "../config/managed-settings.ts";
import { raiseTicket, type TrackerTarget } from "../bootstrap/recommend.ts";
import { answerParts, composedDocument, confirmDocument, confirmedDocument, DocumentError, documentParts, documentText, documentVersions, repositoryDocument, writeDocument, type DocumentPart } from "../packs/documents.ts";
import { draftAtSetup } from "../packs/drafting.ts";
import { shippedPacks, type LoadedPack } from "../packs/load.ts";
import { CATEGORY_TITLES, readiness, readSystem, type Proposal, type Readiness, type SystemReading } from "../packs/setup.ts";
import type { PackManifest } from "../types/generated/pack.ts";
import type { ReadOnlyAgent } from "./agent-draft.ts";
import { commitPolicy, type ConfigChangeActor } from "./config-commit.ts";
import { gitTreeView } from "./repo-survey.ts";
import { raiseRetention, SettingsError } from "./settings.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// The scanner terafactory's image carries for the security gates a pack's cybersecurity control needs (ADR-099 D8).
const PACK_SCANNER = "trivy";
const SCANNED: Readonly<Record<string, "deps" | "secrets">> = { "security.deps": "deps", "security.secrets": "secrets" };

export type PackState = "off" | "setting_up" | "on";

/** One kept document as the setup page shows it. */
export interface ComplianceDocument {
  readonly id: string;
  readonly title: string;
  /** A repository file the settings name instead of a kept document. */
  readonly repository_path?: string;
  /** The latest version, with Annex IV's evidence composed in where the document declares it. */
  readonly latest?: { readonly version: number; readonly by: string; readonly at: string; readonly summary: string; readonly for_commit?: string; readonly confirmed?: { readonly by: string; readonly at: string }; readonly text: string; /** The parts left for the provider, each with the agent's proposal where it made one. */ readonly parts: readonly DocumentPart[] };
  /** The latest version a person confirmed. */
  readonly confirmed_version: number | null;
  readonly versions: number;
}

/** A missing piece of the system that setup offers to turn into a ticket. */
export interface MissingPiece {
  readonly need: "event_logging" | "human_oversight" | "evaluations";
  readonly title: string;
}

export interface ComplianceView {
  readonly pack: string;
  readonly framework: PackManifest["framework"] | null;
  readonly state: PackState;
  readonly settings: Readonly<Record<string, unknown>>;
  /** What the repository shows, each with the file it was read from; empty when the pack is off. */
  readonly proposals: readonly Proposal[];
  readonly categories: readonly { readonly id: string; readonly title: string }[];
  readonly readiness: Readiness;
  readonly documents: readonly ComplianceDocument[];
  /** The sign-off roles the pack needs and whether someone holds each; held is null where there is no organization to ask. */
  readonly roles: readonly { readonly role: string; readonly held: boolean | null }[];
  readonly missing: readonly MissingPiece[];
  /** The platform keeps the settings and documents (ADR-090). */
  readonly managed: boolean;
}

export interface ComplianceDeps {
  /** The sign-off roles someone in the organization holds; absent off the platform. */
  readonly signOffRoles?: () => Promise<readonly string[]>;
  /** The project's agent, read-only, to draft the documents; absent, they are drafted from the templates alone. */
  readonly agent?: () => Promise<ReadOnlyAgent | undefined>;
  /** Where a missing piece's ticket is raised. */
  readonly tracker?: () => Promise<TrackerTarget>;
  readonly now?: () => Date;
}

const git = (cwd: string, args: readonly string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });

/** The revision setup reads: the default branch as the host has it, else as it is here, else HEAD. */
function baseRef(root: string, base: string): string {
  for (const ref of [`origin/${base}`, base]) if (git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).status === 0) return ref;
  return "HEAD";
}

function setupPack(id: string): PackManifest {
  const m = shippedPacks().find((p) => p.id === id);
  if (!m || !m.setup) throw new SettingsError(`${id} is not a pack terafactory sets up`, "settings.invalid");
  return m;
}

/** The pack as the project pins it now, or undefined when it is off. */
function pinned(config: LoadedConfig, id: string): LoadedPack | undefined {
  return [...config.packs, ...config.packs_setting_up].find((p) => p.id === id);
}

/** What the repository shows of the AI system, at the default branch. */
export function readRepository(root: string, config: LoadedConfig): SystemReading {
  return readSystem(gitTreeView(root, baseRef(root, config.project.default_base)));
}

/** The setup page for `packId`: its state, what the repository shows, the checklist and the documents. */
export async function describeCompliance(root: string, terafactoryRoot: string, packId: string, deps: ComplianceDeps = {}): Promise<ComplianceView> {
  const manifest = setupPack(packId);
  const config = await loadConfig(root, terafactoryRoot);
  const pack = pinned(config, packId);
  const settings = pack?.settings ?? {};
  const held = deps.signOffRoles ? await deps.signOffRoles() : undefined;
  const ready = readiness(manifest, settings, {
    documentConfirmed: (d) => pack !== undefined && confirmedDocument(root, packId, d) !== undefined,
    signOffRoles: held,
    scanners: config.security as unknown as Record<string, string>,
  });
  const roles = [...new Set((manifest.controls ?? []).flatMap((c) => (c.proven_by.attestations ?? []).map((a) => a.role)))].map((role) => ({ role, held: held ? held.includes(role) : null }));
  const documents = (manifest.documents ?? []).map((d): ComplianceDocument => {
    const own = pack ? repositoryDocument(pack, d) : undefined;
    if (own) return { id: d.id, title: d.title, repository_path: own, confirmed_version: null, versions: 0 };
    const versions = pack ? documentVersions(root, packId, d.id) : [];
    const last = versions.at(-1);
    const text = last ? documentText(root, packId, d.id, last.version) : "";
    return {
      id: d.id, title: d.title, versions: versions.length,
      confirmed_version: versions.filter((v) => v.confirmed).at(-1)?.version ?? null,
      ...(last ? { latest: { version: last.version, by: last.by, at: last.at, summary: last.summary, ...(last.for_commit ? { for_commit: last.for_commit } : {}), ...(last.confirmed ? { confirmed: { by: last.confirmed.by, at: last.confirmed.at } } : {}), text: pack ? composedDocument(pack, d, text) : text, parts: documentParts(text) } } : {}),
    };
  });
  const need = new Set(ready.lines.flatMap((l) => l.needs));
  const missing: MissingPiece[] = [
    ...(need.has("the command that tests event logging") ? [{ need: "event_logging" as const, title: "The system logs every decision it makes, and a test proves it" }] : []),
    ...(need.has("the command that tests human oversight") ? [{ need: "human_oversight" as const, title: "A person can override or stop each decision, and a test proves it" }] : []),
    ...(need.has("an evaluation report and its thresholds") ? [{ need: "evaluations" as const, title: "The model's evaluation writes a report of its accuracy and robustness" }] : []),
  ];
  return {
    pack: packId, framework: manifest.framework ?? null, state: pack ? pack.state : "off", settings,
    proposals: pack ? readRepository(root, config).proposals : [],
    categories: Object.entries(CATEGORY_TITLES).map(([id, title]) => ({ id, title })),
    readiness: ready, documents, roles, missing, managed: settingsManaged(root),
  };
}

/**
 * Writes the pack's pin through `change` (its settings and state) and, when
 * asked, the scanners the pack's controls need; validated by the loader,
 * then recorded naming `who`. Refused with the loader's own words.
 */
async function writePin(root: string, terafactoryRoot: string, packId: string, change: (pin: { settings: Record<string, unknown>; state: "setting_up" | "on" } | null) => { settings: Record<string, unknown>; state: "setting_up" | "on" } | null, who: ConfigChangeActor, message: string, scanners = false): Promise<LoadedConfig> {
  const m = setupPack(packId);
  const path = configPathFor(root);
  const original = readFileSync(path, "utf8");
  const doc = parseDocument(original);
  const now = (doc.getIn(["packs", packId]) as { toJSON?: () => unknown } | undefined)?.toJSON?.() as { version?: string; settings?: Record<string, unknown>; state?: "setting_up" | "on" } | undefined;
  // A pin from before the pack had a setup is setting up, as the loader reads it (migrations/agentic-config/pack-setup.ts).
  const next = change(now ? { settings: { ...(now.settings ?? {}) }, state: now.state ?? (now.version === m.version ? "on" : "setting_up") } : null);
  if (next === null) doc.deleteIn(["packs", packId]);
  else doc.setIn(["packs", packId], doc.createNode({ version: m.version, source: `terafactory:${packId}`, settings: next.settings, state: next.state }));
  // Turned on, the pack's retention minimum holds: a lower one the project set is raised, never left to refuse the turning on.
  if (next?.state === "on") raiseRetention(doc, [m]);
  if (scanners) {
    // The image's scanner for each security gate the pack's controls need, where the project has chosen none (ADR-099 D8).
    const gates = new Set((m.controls ?? []).flatMap((c) => c.proven_by.checks ?? []));
    for (const [gate, key] of Object.entries(SCANNED)) if (gates.has(gate) && (doc.getIn(["security", key]) ?? "none") === "none") doc.setIn(["security", key], PACK_SCANNER);
  }
  const text = String(doc);
  let config: LoadedConfig;
  try {
    config = await loadConfigFromText(text, terafactoryRoot, root);
  } catch (err) {
    if (err instanceof ConfigLoadError) throw new SettingsError(err.message, "settings.invalid");
    throw err;
  }
  if (text === original) return config;
  writeFileSync(path, text);
  try {
    commitPolicy(root, ["agentic.config.yaml"], `${message} (terafactory floor)`, who);
  } catch (err) {
    writeFileSync(path, original);
    throw new SettingsError((err as Error).message, "settings.write_failed");
  }
  return config;
}

/** Switches the pack on into setup (ADR-099 D1): pinned setting_up with what the project already gave, adding nothing to certification. */
export async function startSetup(root: string, terafactoryRoot: string, packId: string, who: ConfigChangeActor): Promise<void> {
  await writePin(root, terafactoryRoot, packId, (pin) => pin ?? { settings: {}, state: "setting_up" }, who, `Set up the ${packId} pack`);
}

/**
 * Saves what the person confirmed of the pack's settings, still setting up,
 * with the image's scanner for the security gates the pack needs. A pack
 * already on stays on only while every control is still ready.
 */
export async function saveSetup(root: string, terafactoryRoot: string, packId: string, settings: Record<string, unknown>, who: ConfigChangeActor, deps: ComplianceDeps = {}): Promise<void> {
  const config = await writePin(root, terafactoryRoot, packId, (pin) => ({ settings, state: pin?.state ?? "setting_up" }), who, `Confirm the ${packId} pack's settings`, true);
  const pack = pinned(config, packId);
  if (pack?.state === "on") {
    const ready = await readinessOf(root, config, packId, deps);
    if (!ready.ready) {
      await writePin(root, terafactoryRoot, packId, (pin) => (pin ? { ...pin, state: "setting_up" } : null), who, `Set the ${packId} pack back to setting up: ${needsOf(ready)}`);
    }
  }
}

async function readinessOf(root: string, config: LoadedConfig, packId: string, deps: ComplianceDeps): Promise<Readiness> {
  const pack = pinned(config, packId);
  return readiness(setupPack(packId), pack?.settings ?? {}, {
    documentConfirmed: (d) => confirmedDocument(root, packId, d) !== undefined,
    signOffRoles: deps.signOffRoles ? await deps.signOffRoles() : undefined,
    scanners: config.security as unknown as Record<string, string>,
  });
}

const needsOf = (r: Readiness): string => r.lines.filter((l) => !l.live).map((l) => `${l.title}: needs ${l.needs.join(", ")}`).join("; ");

/** Drafts every kept document from the template, the confirmed settings and the repository, with the project's agent where one is given. */
export async function draftDocuments(root: string, terafactoryRoot: string, packId: string, who: ConfigChangeActor, deps: ComplianceDeps = {}): Promise<{ readonly drafted: readonly string[]; readonly by: string }> {
  const config = await loadConfig(root, terafactoryRoot);
  const pack = pinned(config, packId);
  if (!pack) throw new SettingsError(`${packId} is not switched on; set it up first`, "settings.invalid");
  // Every document names the provider; drafted without it, each would ask the person again what only step 1 needs once.
  if ((pack.manifest.setup?.requires ?? [] as readonly string[]).includes("provider") && pack.settings["provider"] === undefined) throw new SettingsError("name the provider and how to reach it in step 1 first: every document is written for them", "settings.invalid");
  const reading = readRepository(root, config);
  const agent = deps.agent ? await deps.agent() : undefined;
  const written = await draftAtSetup(pack, config.project.name, reading.facts, { ...(agent ? { agent } : {}), by: who.id, ...(deps.now ? { now: deps.now } : {}) });
  return { drafted: written.map((v) => `${v.document} v${v.version}`), by: written.some((v) => v.by === agent?.agent) ? agent!.agent : "terafactory" };
}

/** A person's own text for a kept document, as its next version. */
export async function editDocument(root: string, terafactoryRoot: string, packId: string, documentId: string, text: string, who: ConfigChangeActor): Promise<number> {
  const config = await loadConfig(root, terafactoryRoot);
  const pack = pinned(config, packId);
  if (!pack || !(pack.manifest.documents ?? []).some((d) => d.id === documentId)) throw new SettingsError(`${packId} keeps no document ${documentId}`, "settings.invalid");
  if (text.trim() === "" || text.includes("\0")) throw new SettingsError("a document needs its text", "settings.invalid");
  return writeDocument(root, packId, documentId, text.endsWith("\n") ? text : `${text}\n`, { by: who.id, summary: `edited by ${who.id}` }).version;
}

/** A person's confirmation of a kept document's version; refused while it still has parts only the provider can state. */
export async function confirmKeptDocument(root: string, terafactoryRoot: string, packId: string, documentId: string, version: number, who: ConfigChangeActor): Promise<void> {
  const config = await loadConfig(root, terafactoryRoot);
  if (!pinned(config, packId)) throw new SettingsError(`${packId} is not switched on`, "settings.invalid");
  try {
    confirmDocument(root, packId, documentId, version, who.id);
  } catch (err) {
    if (err instanceof DocumentError) throw new SettingsError(err.message, "settings.invalid");
    throw err;
  }
}

/**
 * The person's answers to every part a kept document's version leaves for the
 * provider, in order: the text with them in place becomes the next version,
 * by the person, and is confirmed by them in the same step.
 */
export async function answerDocument(root: string, terafactoryRoot: string, packId: string, documentId: string, version: number, answers: readonly string[], who: ConfigChangeActor): Promise<number> {
  const config = await loadConfig(root, terafactoryRoot);
  if (!pinned(config, packId)) throw new SettingsError(`${packId} is not switched on`, "settings.invalid");
  try {
    const answered = answerParts(documentText(root, packId, documentId, version), answers);
    const kept = writeDocument(root, packId, documentId, answered, { by: who.id, summary: `answered and confirmed by ${who.id}` });
    confirmDocument(root, packId, documentId, kept.version, who.id);
    return kept.version;
  } catch (err) {
    if (err instanceof DocumentError) throw new SettingsError(err.message, "settings.invalid");
    throw err;
  }
}

/** Turns the pack on (ADR-099 D1): refused, with what each control still needs, unless every control is ready. */
export async function turnOn(root: string, terafactoryRoot: string, packId: string, who: ConfigChangeActor, deps: ComplianceDeps = {}): Promise<void> {
  const config = await loadConfig(root, terafactoryRoot);
  const pack = pinned(config, packId);
  if (!pack) throw new SettingsError(`${packId} is not set up yet`, "settings.invalid");
  const ready = await readinessOf(root, config, packId, deps);
  if (!ready.applies) throw new SettingsError(`the project says the system is not a high-risk AI system, so ${packId} does not apply; switch it off`, "settings.invalid");
  if (!ready.ready) throw new SettingsError(`${packId} cannot be turned on yet. ${needsOf(ready)}`, "settings.not_ready");
  await writePin(root, terafactoryRoot, packId, (pin) => (pin ? { ...pin, state: "on" } : null), who, `Turn the ${packId} pack on: every control is enforced`);
}

/** Switches the pack off; the documents it kept stay, with every version. */
export async function switchOff(root: string, terafactoryRoot: string, packId: string, who: ConfigChangeActor): Promise<void> {
  await writePin(root, terafactoryRoot, packId, () => null, who, `Switch the ${packId} pack off`);
}

const PIECES: Readonly<Record<MissingPiece["need"], { readonly title: string; readonly description: string }>> = {
  event_logging: {
    title: "Log every decision the system makes, with a test that proves it",
    description: "The EU AI Act (Art. 12) asks a high-risk AI system to record its decisions automatically, so they can be traced.\n\nAcceptance criteria\n1. Every decision the system makes is logged with its inputs, its output, the model version and the time.\n2. A test proves a decision is logged, run by a script named test:logging (or a test file whose name says logging).",
  },
  human_oversight: {
    title: "Let a person override or stop each decision, with a test that proves it",
    description: "The EU AI Act (Art. 14) asks that a person can oversee a high-risk AI system: understand a decision, override it, and stop the system.\n\nAcceptance criteria\n1. A person can override any decision the system made, and the override is recorded.\n2. A person can stop the system from making further decisions.\n3. A test proves both, run by a script named test:oversight (or a test file whose name says oversight).",
  },
  evaluations: {
    title: "Write the model's evaluation results to a report on every run",
    description: "The EU AI Act (Art. 15) asks that a high-risk AI system's accuracy and robustness are measured and declared.\n\nAcceptance criteria\n1. Running the evaluation writes eval/results.json with the model's accuracy and robustness as numbers between 0 and 1.\n2. The report is committed with the change that produced it.",
  },
};

/** Opens a ticket in the project's tracker for a piece the system lacks (ADR-099 D7); once it merges, the control's line is ready. */
export async function raiseMissing(root: string, need: string, deps: ComplianceDeps = {}): Promise<{ readonly ok: boolean; readonly ticket?: string; readonly detail?: string }> {
  const piece = PIECES[need as MissingPiece["need"]];
  if (!piece) throw new SettingsError(`no ticket for ${need}: ${Object.keys(PIECES).join(", ")}`, "settings.invalid");
  if (!deps.tracker) return { ok: false, detail: "this floor has no tracker to open the ticket in" };
  const r = await raiseTicket(root, piece, await deps.tracker());
  return r.ok ? { ok: true, ticket: r.ticket, ...(r.note ? { detail: r.note } : {}) } : { ok: false, detail: r.reason };
}
