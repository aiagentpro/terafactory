// What packs know of their domain, as data (ADR-043, design.md §12.4): a shipped pack's knowledge/<name>.yaml files and a switched-on
// pack's settings, read by the mechanism that needs them by name, so neither
// the knowledge nor a pack's id is in terafactory's source. Knowledge is read
// once per process; it changes only with a pack's version.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { SHIPPED_PACKS_DIR, type LoadedPack } from "./load.ts";

const read = new Map<string, unknown>();

/** The knowledge file `name` a shipped pack provides, parsed; undefined when none ships it. */
export function packKnowledge(name: string): unknown {
  if (!read.has(name)) {
    const dirs = existsSync(SHIPPED_PACKS_DIR) ? readdirSync(SHIPPED_PACKS_DIR).sort() : [];
    const path = dirs.map((d) => join(SHIPPED_PACKS_DIR, d, "knowledge", `${name}.yaml`)).find((p) => existsSync(p));
    read.set(name, path ? parseYaml(readFileSync(path, "utf8")) : undefined);
  }
  return read.get(name);
}

/** The value a switched-on pack's settings give `key`; undefined when no pack that is on gives it. */
export function packSetting(packs: readonly LoadedPack[], key: string): unknown {
  return packs.filter((p) => p.state === "on").map((p) => p.settings[key]).find((v) => v !== undefined);
}

/** The programs a job step runs that are never in a customer's sources: those a pack knows (IBM's), and the project's own. */
export function systemPrograms(own: readonly string[] = []): ReadonlySet<string> {
  const known = (packKnowledge("system-programs") as { programs?: unknown } | undefined)?.programs;
  return new Set([...(Array.isArray(known) ? known.map(String) : []), ...own].map((p) => p.toUpperCase()));
}

/** The project's own system programs, from the settings of the pack that is on (packs.<id>.settings.system_programs). */
export function ownSystemPrograms(packs: readonly LoadedPack[]): readonly string[] {
  const v = packSetting(packs, "system_programs");
  return Array.isArray(v) ? v.map(String) : [];
}
