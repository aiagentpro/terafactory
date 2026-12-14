// Config sections a closed extension owns (ADR-121 D5): factory/schema/sections/*.section.yaml files merge into the config schema, and a build without them rejects those sections.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/** One section file: the section's name, its schema, and values it adds to enums of the core schema. */
export interface SectionFile {
  readonly section: string;
  readonly schema: Record<string, unknown>;
  readonly enum_additions?: readonly { readonly path: readonly string[]; readonly values: readonly string[] }[];
}

const SECTIONS_DIR = join("factory", "schema", "sections");

/** Every section file present under `repoRoot`, by file name. */
export function sectionFiles(repoRoot: string): readonly SectionFile[] {
  const dir = join(repoRoot, SECTIONS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".section.yaml"))
    .sort()
    .map((name) => parseYaml(readFileSync(join(dir, name), "utf8")) as SectionFile);
}

/** The names of the sections present, which the config loader keeps raw for their owner to read. */
export function sectionNames(repoRoot: string): ReadonlySet<string> {
  return new Set(sectionFiles(repoRoot).map((s) => s.section));
}

/** The config schema with every present section added to its properties and its enum additions applied. */
export function withSections(schema: Record<string, unknown>, repoRoot: string): Record<string, unknown> {
  const files = sectionFiles(repoRoot);
  if (files.length === 0) return schema;
  const merged = structuredClone(schema) as { properties: Record<string, unknown> };
  for (const file of files) {
    merged.properties[file.section] = file.schema;
    for (const add of file.enum_additions ?? []) {
      let at: unknown = merged;
      for (const key of add.path) at = (at as Record<string, unknown>)[key];
      (at as string[]).push(...add.values.filter((v) => !(at as string[]).includes(v)));
    }
  }
  return merged;
}
