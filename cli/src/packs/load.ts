// Factory packs (design §12, ADR-043, FR-PACK-01..02, FR-REG-01, FR-REG-04):
// each pack the policy pins is read from the default branch's checkout (a
// `path:` source) or its install path (`npm:` / `git:`, materialized by
// `terafactory install`), never from a unit's worktree, so a change cannot
// alter the oracles that judge it. A pack's manifest is validated, its id
// and version must match the pin, and the engine must be within its range.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { formatValidationErrors, SchemaValidator, sharedSchemaValidator, type ValidationFailure } from "../schema/validator.ts";
import type { Control, Oracle, PackManifest } from "../types/generated/pack.ts";

const PACK_SCHEMA = "contracts/pack.schema.yaml";
const MANIFEST = "pack.yaml";

/** A pack as the policy pins it (agentic.config.yaml `packs.<id>`). */
export interface PackPin {
  readonly version: string;
  readonly source: string;
  readonly install_path?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly state?: "setting_up" | "on";
}

/** A pack read and checked against its pin: its manifest, where it lives, and its controls and oracles. */
export interface LoadedPack {
  readonly id: string;
  readonly version: string;
  readonly dir: string;
  readonly manifest: PackManifest;
  readonly oracles: readonly Oracle[];
  /** Each control with its framework and, when it is scoped (ADR-075), the path globs its settings hold. */
  readonly controls: readonly (Control & { readonly framework: string; readonly scope?: readonly string[] })[];
  /** What the project told the pack (packs.<id>.settings), checked against its settings_schema; given to its oracles. */
  readonly settings: Readonly<Record<string, unknown>>;
  /** A pack with a setup is setting_up until it is turned on, and adds nothing to certification until then (ADR-099). */
  readonly state: "setting_up" | "on";
  /** The checkout whose project the pack's kept documents belong to (ADR-099). */
  readonly projectRoot: string;
}

/** A control with its framework and, when scoped, its path globs; a scope naming a setting the pack's schema does not declare is the pack's mistake. */
function controlOf(id: string, c: Control, framework: string, settings: Readonly<Record<string, unknown>>, declared: readonly string[], setup: boolean): LoadedPack["controls"][number] {
  const unknown = settingNames(c.applies_when?.changes_setting).find((n) => !declared.includes(n.split(".")[0]!));
  if (unknown !== undefined) throw new PackLoadError(`pack ${id}: control ${c.control_id} applies when ${unknown} changes, but the pack's settings schema declares no ${unknown.split(".")[0]}`, "pack.invalid");
  return { ...c, framework, ...scopeOf(id, c, settings, setup) };
}

const settingNames = (n: string | readonly string[] | undefined): readonly string[] => (n === undefined ? [] : typeof n === "string" ? [n] : n);

/** `settings` with each top-level setting it leaves out set to its schema default, where the schema gives one. */
function withDefaults(schema: { readonly properties?: Readonly<Record<string, { readonly default?: unknown }>> }, settings: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...settings };
  for (const [k, p] of Object.entries(schema.properties ?? {})) if (out[k] === undefined && p.default !== undefined) out[k] = structuredClone(p.default);
  return out;
}

/** The value at a dotted setting name (`system.model`), or undefined. */
export function settingAt(settings: Readonly<Record<string, unknown>>, name: string): unknown {
  return name.split(".").reduce<unknown>((v, k) => (v !== null && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), settings);
}

const isGlobs = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((g) => typeof g === "string" && g.length > 0);

/** The path globs a list of settings holds together; undefined when any of them holds none. */
export function globsOf(settings: Readonly<Record<string, unknown>>, names: readonly string[]): readonly string[] | undefined {
  const values = names.map((n) => settingAt(settings, n));
  return values.every(isGlobs) ? [...new Set(values.flat())] : undefined;
}

/** What is wrong with a project's settings for a pack, in the form's own words (`Risk management needs covers`), never the schema validator's. */
function settingsProblems(errors: ValidationFailure["errors"]): string {
  const words = (path: string): string => path.split("/").filter(Boolean).map((k) => k.replace(/_/g, " ")).join(", ");
  const said = errors.map((e) => {
    const where = words(e.instancePath);
    const at = where ? `${where[0]!.toUpperCase()}${where.slice(1)}` : "The settings";
    const params = e.params as Record<string, unknown>;
    if (e.keyword === "required") return `${at} needs ${String(params.missingProperty).replace(/_/g, " ")}`;
    if (e.keyword === "additionalProperties") return `${at} has no setting ${String(params.additionalProperty).replace(/_/g, " ")}`;
    if (e.keyword === "minItems" || e.keyword === "minLength") return `${at} is empty`;
    return `${at} ${e.message ?? "is not valid"}`;
  });
  return [...new Set(said)].join("; ");
}

/**
 * A scoped control's path globs, read from the pack settings it names
 * (ADR-075, ADR-099). A pack switched on through a setup never loads without
 * them; should one be missing the control applies to every change (fail
 * closed). Any other pack's setting that is not a list of globs is refused.
 */
function scopeOf(id: string, c: Control, settings: Readonly<Record<string, unknown>>, setup: boolean): { readonly scope?: readonly string[] } {
  const names = settingNames(c.applies_when?.changes_setting);
  if (names.length === 0) return {};
  const globs = globsOf(settings, names);
  if (globs) return { scope: globs };
  if (setup) return {};
  throw new PackLoadError(`pack ${id}: control ${c.control_id} applies when ${names.join(" or ")} changes, but packs.${id}.settings.${names.find((n) => !isGlobs(settingAt(settings, n)))} is not a list of path globs`, "pack.settings_invalid");
}

export class PackLoadError extends Error {
  constructor(message: string, readonly failure_mode: "pack.not_installed" | "pack.invalid" | "pack.pin_mismatch" | "pack.engine_incompatible" | "pack.duplicate_gate" | "pack.settings_invalid") {
    super(message);
    this.name = "PackLoadError";
  }
}

/** `0.1.0-alpha.4` → [0, 1, 0]; a pre-release reads as its release, since a pack names engine releases. */
function versionParts(v: string): number[] {
  return v.replace(/^[^\d]*/, "").split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
}

function compare(a: string, b: string): number {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! - y[i]!;
  return 0;
}

/** Whether `engine` is within a pack's `engine: { min, max }`; `max` may be `<x.y.z` (exclusive) or `x.y.z` (inclusive). */
export function engineWithin(engine: string, range: PackManifest["engine"]): boolean {
  if (compare(engine, range.min) < 0) return false;
  if (!range.max) return true;
  return range.max.startsWith("<") ? compare(engine, range.max.slice(1)) < 0 : compare(engine, range.max) <= 0;
}

// First-party packs ship in the terafactory package, beside cli/ and factory/, under this directory.
const SHIPPED_PACKS = "packs";
/** terafactory's own packs in this install, the folder `terafactory:` sources name. */
export const SHIPPED_PACKS_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..", SHIPPED_PACKS);
/** Where a check in a container finds terafactory's own packs: mounted read-only, so a change cannot alter the oracles that judge it. */
export const PACKS_IN_CONTAINER = "/tera-packs";

/** The manifests of terafactory's own packs, by id: what Settings offers to pin. */
export function shippedPacks(): readonly PackManifest[] {
  if (!existsSync(SHIPPED_PACKS_DIR)) return [];
  return readdirSync(SHIPPED_PACKS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(SHIPPED_PACKS_DIR, e.name, MANIFEST)))
    .map((e) => parseYaml(readFileSync(join(SHIPPED_PACKS_DIR, e.name, MANIFEST), "utf8")) as PackManifest)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Whether `dir` is one of terafactory's own packs, which Settings pins and edits. */
export function isShippedPack(dir: string): boolean {
  const rel = relative(SHIPPED_PACKS_DIR, dir);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** A shipped pack's settings schema, as JSON Schema, or null when it takes no settings. */
export function shippedSettingsSchema(manifest: PackManifest): Record<string, unknown> | null {
  return manifest.settings_schema ? (parseYaml(readFileSync(join(SHIPPED_PACKS_DIR, manifest.id, manifest.settings_schema), "utf8")) as Record<string, unknown>) : null;
}

/** terafactory's own packs that have a setup, each with its version and the settings it takes: what an older pin of one moves to (ADR-099). */
export function shippedSetupPacks(): { readonly id: string; readonly version: string; readonly settings: readonly string[] }[] {
  return shippedPacks().filter((m) => m.setup).map((m) => ({ id: m.id, version: m.version, settings: Object.keys((shippedSettingsSchema(m)?.["properties"] as Record<string, unknown> | undefined) ?? {}) }));
}

/** The roles terafactory's own packs ask to sign a control. */
export function shippedSignOffRoles(): string[] {
  return [...new Set(shippedPacks().flatMap((p) => (p.controls ?? []).flatMap((c) => (c.proven_by.attestations ?? []).map((a) => a.role))))].sort();
}

/** A pack folder as a check in a container sees it: one of terafactory's own under PACKS_IN_CONTAINER; one in the checkout, which is mounted at its own path, as it is. */
export function packDirInContainer(dir: string): string {
  const rel = relative(SHIPPED_PACKS_DIR, dir);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)) ? posix.join(PACKS_IN_CONTAINER, ...rel.split(/[\\/]/).filter(Boolean)) : dir;
}

/** Where a pinned pack lives: a `path:` source in the repository, a `terafactory:` one in this package, else its install path (default `_packs/<id>`). */
export function packDir(consumerRoot: string, id: string, pin: PackPin, terafactoryRoot: string): string {
  if (pin.source.startsWith("path:")) return resolve(consumerRoot, pin.source.slice("path:".length));
  if (pin.source.startsWith("terafactory:")) return join(terafactoryRoot, SHIPPED_PACKS, pin.source.slice("terafactory:".length));
  return resolve(consumerRoot, pin.install_path ?? join("_packs", id));
}

/** Reads and checks every pinned pack; throws a typed PackLoadError naming the pack and why. */
export async function loadPacks(consumerRoot: string, terafactoryRoot: string, engineVersion: string, pins: Readonly<Record<string, PackPin>>): Promise<LoadedPack[]> {
  const validator = sharedSchemaValidator(terafactoryRoot);
  const packs: LoadedPack[] = [];
  for (const [id, pin] of Object.entries(pins)) {
    const dir = packDir(consumerRoot, id, pin, terafactoryRoot);
    const path = join(dir, MANIFEST);
    if (!existsSync(path)) throw new PackLoadError(`pack ${id}: no ${MANIFEST} at ${relative(consumerRoot, dir) || "."}${pin.source.startsWith("path:") || pin.source.startsWith("terafactory:") ? "" : "; run terafactory install"}`, "pack.not_installed");
    let manifest: unknown;
    try {
      manifest = parseYaml(readFileSync(path, "utf8"));
    } catch (err) {
      throw new PackLoadError(`pack ${id}: ${MANIFEST} is not YAML: ${(err as Error).message}`, "pack.invalid");
    }
    const valid = await validator.validate(PACK_SCHEMA, manifest);
    if (!valid.ok) throw new PackLoadError(`pack ${id}: ${formatValidationErrors(valid.failure, manifest).split("\n").slice(1).join("; ").trim()}`, "pack.invalid");
    const m = manifest as PackManifest;
    if (m.id !== id || m.version !== pin.version) throw new PackLoadError(`pack ${id}: ${MANIFEST} is ${m.id} ${m.version}, but the policy pins ${id} ${pin.version}`, "pack.pin_mismatch");
    if (!engineWithin(engineVersion, m.engine)) throw new PackLoadError(`pack ${id} ${m.version} needs terafactory ${m.engine.min}${m.engine.max ? ` to ${m.engine.max}` : " or later"}; this is ${engineVersion}`, "pack.engine_incompatible");
    for (const o of m.oracles ?? []) {
      if (o.gate_id !== `pack.${id}.${o.id}`) throw new PackLoadError(`pack ${id}: oracle ${o.id} must have gate_id pack.${id}.${o.id}`, "pack.invalid");
      const entry = resolve(dir, o.entry);
      if (isAbsolute(relative(dir, entry)) || relative(dir, entry).startsWith("..")) throw new PackLoadError(`pack ${id}: oracle ${o.id}'s entry leaves the pack`, "pack.invalid");
    }
    const given = pin.settings ?? {};
    if (m.settings_schema) {
      const checked = await new SchemaValidator(dir).validateFile(join(dir, m.settings_schema), given);
      if (!checked.ok) throw new PackLoadError(`${m.framework?.name ?? `pack ${id}`}: ${settingsProblems(checked.failure.errors)}`, "pack.settings_invalid");
    } else if (Object.keys(given).length > 0) throw new PackLoadError(`pack ${id} takes no settings`, "pack.settings_invalid");
    // A setting the project leaves out takes the schema's default, so a pack works switched on as it is.
    const settings = m.settings_schema ? withDefaults(parseYaml(readFileSync(join(dir, m.settings_schema), "utf8")) as { properties?: Record<string, { default?: unknown }> }, given) : given;
    const framework = m.framework ? `${m.framework.name} (${m.framework.version})` : id;
    const declared = m.settings_schema ? Object.keys((parseYaml(readFileSync(join(dir, m.settings_schema), "utf8")) as { properties?: Record<string, unknown> }).properties ?? {}) : [];
    const undeclared = (m.oracles ?? []).find((o) => o.setting !== undefined && !declared.includes(o.setting));
    if (undeclared) throw new PackLoadError(`pack ${id}: oracle ${undeclared.id} reads setting ${undeclared.setting}, which the pack's settings schema does not declare`, "pack.invalid");
    const docs = new Set((m.documents ?? []).map((d) => d.id));
    const unkept = (m.oracles ?? []).find((o) => o.document !== undefined && !docs.has(o.document));
    if (unkept) throw new PackLoadError(`pack ${id}: oracle ${unkept.id} checks document ${unkept.document}, which the pack does not declare`, "pack.invalid");
    const unwritten = (m.standard_work ?? []).find((w) => !existsSync(join(dir, w.file)));
    if (unwritten) throw new PackLoadError(`pack ${id}: standard work ${unwritten.id} names ${unwritten.file}, which the pack does not ship`, "pack.invalid");
    const state = pin.state ?? "on";
    if (state === "setting_up" && !m.setup) throw new PackLoadError(`pack ${id} has no setup; pin it without state`, "pack.settings_invalid");
    packs.push({ id, version: m.version, dir, manifest: m, oracles: m.oracles ?? [], controls: (m.controls ?? []).map((c) => controlOf(id, c, framework, settings, declared, m.setup !== undefined)), settings, state, projectRoot: consumerRoot });
  }
  const gates = packs.flatMap((p) => p.oracles.map((o) => o.gate_id));
  const repeated = gates.find((g, i) => gates.indexOf(g) !== i);
  if (repeated) throw new PackLoadError(`two packs declare ${repeated}`, "pack.duplicate_gate");
  return packs;
}

/** The gates packs add to the policy's required gates: oracles required by default, and every check a control names. */
export function packRequiredGates(packs: readonly LoadedPack[]): string[] {
  return [...new Set(packs.flatMap((p) => [...p.oracles.filter((o) => o.required_by_default).map((o) => o.gate_id), ...p.controls.flatMap((c) => c.proven_by.checks ?? [])]))];
}

/** The highest retention minimum the packs set, per kind; undefined when none sets one. */
export function packRetention(packs: readonly LoadedPack[]): { readonly evidence_days?: number; readonly audit_days?: number } {
  const max = (k: "evidence_days" | "audit_days") => packs.reduce<number | undefined>((n, p) => (p.manifest.retention?.[k] !== undefined ? Math.max(n ?? 0, p.manifest.retention[k]!) : n), undefined);
  const evidence = max("evidence_days");
  const audit = max("audit_days");
  return { ...(evidence !== undefined ? { evidence_days: evidence } : {}), ...(audit !== undefined ? { audit_days: audit } : {}) };
}
