// Registry of skill-framework installers (ADR-032). Adding a new
// framework = one new file in this directory + one entry here + one
// entry in factory/schema/agentic.config.schema.yaml under skills.

import type { SkillInstaller } from "./types.ts";
import { bmadInstaller } from "./bmad.ts";
import { cavemanInstaller } from "./caveman.ts";
import { codebaseMemoryInstaller } from "./codebase-memory.ts";
import { gstackInstaller } from "./gstack.ts";

const REGISTRY: Readonly<Record<string, SkillInstaller>> = {
  bmad: bmadInstaller,
  caveman: cavemanInstaller,
  "codebase-memory": codebaseMemoryInstaller,
  gstack: gstackInstaller,
};

export function getInstaller(framework: string): SkillInstaller | undefined {
  return REGISTRY[framework];
}

export function registeredFrameworks(): readonly string[] {
  return Object.keys(REGISTRY);
}

export type { InstallInput, InstallResult, SkillInstaller } from "./types.ts";
