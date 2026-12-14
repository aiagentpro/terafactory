// Saving an organization's settings on the platform (ADR-085,
// FR-SAAS-11): validated, written as the next version beside the earlier
// ones, and its defaults written into a project the platform sets up.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { organizationDir, readOrganizationSettings, type OrganizationDefaults, type OrganizationMinimums, type OrganizationSettings } from "../config/organization-rules.ts";
import { MAX_TICKETS_AT_ONCE, MAX_USD_PER_TICKET, SETTINGS_AGENTS } from "./settings.ts";
import { shippedPacks } from "../packs/load.ts";

const VERSIONS = "versions";
// The most attempts a default may set: a ticket that needs more is one a person should look at.
const MAX_ATTEMPTS_DEFAULT = 10;
// As agentic.config.schema.yaml allows a model's effort to be named.
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL_MAX = 200;

export class OrganizationSettingsError extends Error {
  readonly failure_mode = "org.invalid";
}

/** What an Admin sends: every default and minimum optional. */
export interface OrganizationSettingsInput {
  readonly defaults?: unknown;
  readonly minimums?: unknown;
}

const fail = (why: string): never => {
  throw new OrganizationSettingsError(why);
};

/** The defaults and minimums in `input`, or OrganizationSettingsError naming the first that cannot be. */
export function validOrganizationSettings(input: OrganizationSettingsInput): { readonly defaults: OrganizationDefaults; readonly minimums: OrganizationMinimums } {
  const d = (input.defaults ?? {}) as Record<string, unknown>;
  const m = (input.minimums ?? {}) as Record<string, unknown>;
  if (typeof d !== "object" || typeof m !== "object" || Array.isArray(d) || Array.isArray(m)) fail("defaults and minimums are each an object");
  const unknownDefault = Object.keys(d).find((k) => !["harness", "models", "auto_merge", "max_attempts", "max_concurrent", "usd_per_ticket"].includes(k));
  if (unknownDefault) fail(`${unknownDefault} is not a default an organization sets`);
  const unknownMinimum = Object.keys(m).find((k) => !["inspection", "all_checks_required", "merge_by_person", "packs"].includes(k));
  if (unknownMinimum) fail(`${unknownMinimum} is not a minimum an organization sets`);
  const agents = SETTINGS_AGENTS as readonly string[];
  const defaults: Record<string, unknown> = {};
  if (d["harness"] !== undefined) {
    if (typeof d["harness"] !== "string" || !agents.includes(d["harness"])) fail(`the default agent is one of ${agents.join(", ")}`);
    defaults["harness"] = d["harness"];
  }
  if (d["models"] !== undefined) {
    const models = d["models"] as Record<string, unknown>;
    if (typeof models !== "object" || models === null || Array.isArray(models)) fail("models are given by agent");
    const out: Record<string, { model: string; reasoning_effort?: string }> = {};
    for (const [agent, v] of Object.entries(models)) {
      const { model, reasoning_effort } = (v ?? {}) as Record<string, unknown>;
      if (!agents.includes(agent)) fail(`${agent} is not an agent: ${agents.join(", ")}`);
      if (typeof model !== "string" || model.trim() === "" || model.length > MODEL_MAX) fail(`name ${agent}'s model`);
      if (reasoning_effort !== undefined && (typeof reasoning_effort !== "string" || !EFFORT.test(reasoning_effort))) fail(`${agent}'s effort is a lowercase word`);
      out[agent] = { model: (model as string).trim(), ...(reasoning_effort ? { reasoning_effort: reasoning_effort as string } : {}) };
    }
    defaults["models"] = out;
  }
  const whole = (key: string, max: number): void => {
    if (d[key] === undefined) return;
    if (!Number.isInteger(d[key]) || (d[key] as number) < 1 || (d[key] as number) > max) fail(`${key} is a whole number from 1 to ${max}`);
    defaults[key] = d[key];
  };
  whole("max_attempts", MAX_ATTEMPTS_DEFAULT);
  whole("max_concurrent", MAX_TICKETS_AT_ONCE);
  if (d["usd_per_ticket"] !== undefined) {
    if (typeof d["usd_per_ticket"] !== "number" || !(d["usd_per_ticket"] > 0) || d["usd_per_ticket"] > MAX_USD_PER_TICKET) fail(`usd_per_ticket is more than 0 and at most ${MAX_USD_PER_TICKET}`);
    defaults["usd_per_ticket"] = d["usd_per_ticket"];
  }
  if (d["auto_merge"] !== undefined) {
    if (typeof d["auto_merge"] !== "boolean") fail("auto_merge is true or false");
    defaults["auto_merge"] = d["auto_merge"];
  }
  const minimums: Record<string, boolean | string[]> = {};
  for (const [k, v] of Object.entries(m)) {
    if (k === "packs") continue;
    if (typeof v !== "boolean") fail(`${k} is true or false`);
    if (v) minimums[k] = true;
  }
  if (m["packs"] !== undefined) {
    const shipped = shippedPacks().map((p) => p.id);
    if (!Array.isArray(m["packs"]) || m["packs"].some((p) => typeof p !== "string" || !shipped.includes(p))) fail(`required packs are some of ${shipped.join(", ")}`);
    const packs = [...new Set(m["packs"] as string[])].sort();
    if (packs.length > 0) minimums["packs"] = packs;
  }
  if (minimums["merge_by_person"] && defaults["auto_merge"] === true) fail("a person merging every change and the factory merging by default contradict each other");
  return { defaults: defaults as OrganizationDefaults, minimums: minimums as OrganizationMinimums };
}

/** Writes `input` as the organization's next settings version and returns it; OrganizationSettingsError when invalid. */
export function saveOrganizationSettings(orgDir: string, input: OrganizationSettingsInput, by: string, now: () => Date = () => new Date()): OrganizationSettings {
  const { defaults, minimums } = validOrganizationSettings(input);
  const dir = organizationDir(orgDir);
  const version = (readOrganizationSettings(orgDir)?.version ?? 0) + 1;
  mkdirSync(join(dir, VERSIONS), { recursive: true, mode: 0o700 });
  const record: OrganizationSettings = { schema_version: 1, version, defaults, minimums, changed_at: now().toISOString(), changed_by: by };
  const text = `${JSON.stringify(record, null, 2)}\n`;
  // A version, once written, is never rewritten.
  writeFileSync(join(dir, VERSIONS, `${version}.json`), text, { flag: "wx", mode: 0o600 });
  atomicWriteFileSync(join(dir, "current.json"), text);
  return record;
}

/** The organization's settings now, as the page shows them; version 0 when it has set none. */
export function describeOrganizationSettings(orgDir: string): OrganizationSettings {
  return readOrganizationSettings(orgDir) ?? { schema_version: 1, version: 0, defaults: {}, minimums: {}, changed_at: "", changed_by: "" };
}

/** A new project's settings `text` starting from its organization's defaults; unchanged when it has none. */
export function withOrganizationDefaults(text: string, defaults: OrganizationDefaults): string {
  if (Object.keys(defaults).length === 0) return text;
  const doc = parseDocument(text);
  if (defaults.harness) doc.setIn(["factory", "harness"], defaults.harness);
  for (const [agent, m] of Object.entries(defaults.models ?? {})) doc.setIn(["factory", "models", agent], doc.createNode(m));
  if (defaults.auto_merge !== undefined) doc.setIn(["factory", "auto_merge"], defaults.auto_merge);
  if (defaults.max_attempts !== undefined) doc.setIn(["factory", "max_attempts"], defaults.max_attempts);
  if (defaults.max_concurrent !== undefined) doc.setIn(["factory", "max_concurrent"], defaults.max_concurrent);
  if (defaults.usd_per_ticket !== undefined) doc.setIn(["factory", "budget", "usd_per_ticket"], defaults.usd_per_ticket);
  return doc.toString();
}

/** Writes the organization's defaults into the settings file at `path`, a project being set up. */
export function applyOrganizationDefaults(path: string, orgDir: string): void {
  const org = readOrganizationSettings(orgDir);
  if (!org || !existsSync(path)) return;
  writeFileSync(path, withOrganizationDefaults(readFileSync(path, "utf8"), org.defaults));
}
