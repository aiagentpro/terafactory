// An organization's settings on the platform (ADR-085, FR-SAAS-11):
// defaults a new project starts from, and minimums every project holds at
// once. The minimums are applied to a project's settings wherever they are
// read (the line, the floor, the certifier), so the policy in force, and the
// digest a certificate names, is the project's under its organization's
// rules; a save that would go below one is refused naming it.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMap, isSeq, parse as parseYaml, parseDocument } from "yaml";
import { isDeepStrictEqual } from "node:util";

import { COMMAND_GATE_PREFIX } from "./checks.ts";
import { settingsDirFor } from "./managed-settings.ts";
import { MINIMUM_WORDS, packMinimumWords, type OrganizationMinimums, type SwitchMinimum } from "./organization-words.ts";

export { MINIMUM_WORDS, type OrganizationMinimums } from "./organization-words.ts";

/** Where an organization's settings are, beside its projects' (a name no project's can take). */
export const ORGANIZATION_DIR = ".organization";
const CURRENT = "current.json";

export interface OrganizationDefaults {
  /** The agent a new project's builder is. */
  readonly harness?: string;
  /** The model each agent runs on, by agent. */
  readonly models?: Readonly<Record<string, { readonly model: string; readonly reasoning_effort?: string }>>;
  readonly auto_merge?: boolean;
  readonly max_attempts?: number;
  readonly max_concurrent?: number;
  readonly usd_per_ticket?: number;
}


export interface OrganizationSettings {
  readonly schema_version: 1;
  readonly version: number;
  readonly defaults: OrganizationDefaults;
  readonly minimums: OrganizationMinimums;
  readonly changed_at: string;
  readonly changed_by: string;
}

/** An organization's settings folder, from its folder on the volume. */
export const organizationDir = (orgDir: string): string => join(orgDir, "settings", ORGANIZATION_DIR);

/** The organization settings of the project whose checkout holds `path`, or null when it has none or is off the platform. */
export function organizationSettingsFor(path: string, env: NodeJS.ProcessEnv = process.env): OrganizationSettings | null {
  const projectDir = settingsDirFor(path, env);
  if (!projectDir) return null;
  return readOrganizationSettings(dirname(dirname(projectDir)));
}

/** The settings of the organization whose folder on the volume is `orgDir`, or null when it has set none. */
export function readOrganizationSettings(orgDir: string): OrganizationSettings | null {
  const file = join(organizationDir(orgDir), CURRENT);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as OrganizationSettings) : null;
}


/** The minimums in force for the project at `root`, in words; empty when none. */
export function organizationRules(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const m = organizationSettingsFor(root, env)?.minimums ?? {};
  return [...(Object.keys(MINIMUM_WORDS) as SwitchMinimum[]).filter((k) => m[k] === true).map((k) => MINIMUM_WORDS[k]), ...(m.packs ?? []).map(packMinimumWords)];
}

/**
 * `text` (a project's settings) with its organization's minimums applied:
 * the inspector cannot be off, every check is required, the factory does
 * not merge. Unchanged when the organization sets none.
 */
export function withOrganizationRules(root: string, text: string, env: NodeJS.ProcessEnv = process.env): string {
  const defaulted = settingsDirFor(root, env) ? withPlatformDefaults(text) : text;
  const m = organizationSettingsFor(root, env)?.minimums;
  if (!m || !(m.inspection || m.all_checks_required || m.merge_by_person)) return defaulted;
  return applyMinimums(defaulted, m);
}

// The secret scanner a hosted project has until its Engineering Lead chooses otherwise (ADR-117 D5).
export const DEFAULT_SECRETS_SCANNER = "gitleaks";
const SECRETS_GATE = "security.secrets";

/** Whether `text` (a project's settings) says which secret scanner it runs, so the platform's default no longer applies. */
export const secretsChosen = (text: string): boolean => parseDocument(text).hasIn(["security", "secrets"]);

/**
 * `text` with the platform's defaults for a project that has not chosen:
 * its changes scanned for secrets, the gate required. A project whose
 * settings name a secret scanner, none included, keeps its own.
 */
export function withPlatformDefaults(text: string): string {
  if (secretsChosen(text)) return text;
  const doc = parseDocument(text);
  doc.setIn(["security", "secrets"], DEFAULT_SECRETS_SCANNER);
  const node = doc.getIn(["certify", "required_gates"]);
  const required = isSeq(node) ? (node.toJSON() as unknown[]).map(String) : [];
  if (!required.includes(SECRETS_GATE)) doc.setIn(["certify", "required_gates"], doc.createNode([...required, SECRETS_GATE], { flow: true }));
  return doc.toString();
}

/** `text` under minimums `m`: what the organization requires replaces what the project set. */
export function applyMinimums(text: string, m: OrganizationMinimums): string {
  const doc = parseDocument(text);
  if (m.merge_by_person) doc.setIn(["factory", "auto_merge"], false);
  // ADR-083: an inspector of none turns inspection off; without it the implicit inspector applies.
  if (m.inspection && doc.getIn(["factory", "stations", "inspector", "harness"]) === "none") doc.deleteIn(["factory", "stations", "inspector"]);
  if (m.all_checks_required) {
    const names = isMap(doc.getIn(["project", "commands"])) ? (doc.getIn(["project", "commands"]) as { items: { key: unknown }[] }).items.map((p) => String((p.key as { value?: unknown })?.value ?? p.key)) : [];
    const node = doc.getIn(["certify", "required_gates"]);
    const required = isSeq(node) ? (node.toJSON() as unknown[]).map(String) : [];
    // A check is named as the project already names its checks: by the CI job (certified on CI) or as command.<name>.
    const plain = required.some((g) => names.includes(g));
    const missing = names.filter((n) => !required.includes(n) && !required.includes(`${COMMAND_GATE_PREFIX}${n}`)).map((n) => (plain ? n : `${COMMAND_GATE_PREFIX}${n}`));
    if (missing.length > 0) doc.setIn(["certify", "required_gates"], doc.createNode([...required, ...missing], { flow: true }));
  }
  return doc.toString();
}

/** The organization's minimums `text` goes below, in words; empty when it holds them all. */
export function belowMinimums(root: string, text: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const m = organizationSettingsFor(root, env)?.minimums;
  if (!m) return [];
  const pinned = Object.keys(((parseYaml(text) ?? {}) as { packs?: Record<string, unknown> }).packs ?? {});
  return [
    ...(Object.keys(MINIMUM_WORDS) as SwitchMinimum[])
      .filter((key) => m[key] === true && !isDeepStrictEqual(parseYaml(applyMinimums(text, { [key]: true })), parseYaml(text)))
      .map((key) => MINIMUM_WORDS[key]),
    // A required pack cannot be pinned for the project: it needs the project's own settings.
    ...(m.packs ?? []).filter((id) => !pinned.includes(id)).map(packMinimumWords),
  ];
}

/** The packs the organization requires of the project at `root`. */
export function requiredPacks(root: string, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return organizationSettingsFor(root, env)?.minimums.packs ?? [];
}
