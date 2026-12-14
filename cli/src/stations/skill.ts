// Station skills (ADR-073, FR-STATION-01, design.md §9.12): a station's
// standard work in the Agent Skills format — `SKILL.md` with `name` and
// `description` front matter, and `references/*.md` — read by terafactory and
// inlined into the station's prompt, so every agent gets the same standard
// work under every permission tier. Never discovered by the agent; never a
// script for a read-only station to run.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";

import { factoryDir } from "../adapters/loader.ts";

const SKILL_FILE = "SKILL.md";
const REFERENCES_DIR = "references";
const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n/;

export class StationSkillError extends Error {
  readonly failure_mode = "station.skill_invalid";
  constructor(readonly skill: string, detail: string) {
    super(`station skill ${skill}: ${detail}`);
    this.name = "StationSkillError";
  }
}

export interface StationSkill {
  readonly name: string;
  readonly description: string;
  /** SKILL.md without its front matter: the station's instructions, with its `{{ }}` values still to fill. */
  readonly body: string;
  /** Each reference, by file name, sorted. */
  readonly references: readonly { readonly file: string; readonly text: string }[];
  /** sha256 over SKILL.md and every reference, so a prompt names exactly the standard work it came from. */
  readonly digest: string;
}

/** terafactory's own skill `name`, under factory/skills/. */
export function shippedSkillDir(name: string): string {
  return join(factoryDir(), "skills", name);
}

/** Reads and validates the skill in `dir`: SKILL.md with a `name` matching the folder and a `description`. Throws StationSkillError. */
export function loadStationSkill(dir: string): StationSkill {
  const label = basename(dir);
  const path = join(dir, SKILL_FILE);
  if (!existsSync(path)) throw new StationSkillError(label, `${path} does not exist`);
  const raw = readFileSync(path, "utf8");
  const front = FRONT_MATTER.exec(raw);
  if (!front) throw new StationSkillError(label, `${SKILL_FILE} has no front matter (--- name, description ---)`);
  const meta = (parseYaml(front[1]!) ?? {}) as { name?: unknown; description?: unknown };
  if (meta.name !== label) throw new StationSkillError(label, `${SKILL_FILE} names itself ${String(meta.name)}, not its folder ${label}`);
  if (typeof meta.description !== "string" || meta.description.trim() === "") throw new StationSkillError(label, `${SKILL_FILE} has no description`);
  const refsDir = join(dir, REFERENCES_DIR);
  const references = existsSync(refsDir) && statSync(refsDir).isDirectory()
    ? readdirSync(refsDir).filter((f) => f.endsWith(".md")).sort().map((file) => ({ file, text: readFileSync(join(refsDir, file), "utf8").trim() }))
    : [];
  const hash = createHash("sha256").update(raw);
  for (const r of references) hash.update(`\0${r.file}\0${r.text}`);
  return { name: label, description: meta.description.trim(), body: raw.slice(front[0].length).trim(), references, digest: `sha256:${hash.digest("hex")}` };
}

/**
 * The skill as a station's prompt: a first line naming the skill and its
 * digest (so the recorded prompt names its standard work), the body with
 * `fill` applied, then each reference under its own heading. Unknown `{{ }}`
 * names are left as written.
 */
export function renderStationSkill(skill: StationSkill, fill: Readonly<Record<string, string>>): string {
  const apply = (text: string) => text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, k: string) => (Object.hasOwn(fill, k) ? fill[k]! : m));
  const refs = skill.references.map((r) => `## Reference: ${r.file.replace(/\.md$/, "")}\n\n${apply(r.text)}`);
  return [`<!-- standard work: skill ${skill.name} ${skill.digest} -->`, apply(skill.body), ...refs].join("\n\n") + "\n";
}
