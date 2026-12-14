// Unified skill resolver (per ADR-032). Searches across all skill
// frameworks installed in the consumer project plus the
// terafactory-native skills under factory/skills/.
//
// Resolution order for a logical name:
//   1. Explicit namespace prefix `framework:name` → look only in that framework's install_path.
//   2. Bare name → search each declared framework's install_path in
//      declaration order, then factory/skills/. First match wins.
//   3. Not found → return undefined (caller HALTs with skill_not_found).
//
// Within an install_path, lookup tries (in order):
//   a. The framework-specific alias table (e.g. for BMad, "analyst" →
//      "bmad-agent-analyst").
//   b. The literal name as a directory name.
//   c. Walking the install path up to MAX_DEPTH for a directory whose
//      SKILL.md has matching `name:` frontmatter (or whose dir name
//      contains the requested name).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { SkillsConfig } from "../config/config-loader.ts";

export interface ResolveSkillInput {
  /** Logical name, optionally `framework:name`. */
  readonly name: string;
  /** Consumer project root — install paths in `skills` are resolved against this. */
  readonly consumerRoot: string;
  /** Terafactory package root — used to locate `factory/skills/`. */
  readonly factoryRoot: string;
  /** The `skills` block from agentic.config.yaml (already version-pinned). */
  readonly skills: SkillsConfig;
}

const MAX_DEPTH = 4;

/**
 * Per-framework logical-name → physical-directory aliases. Captures
 * the convention each framework uses for naming its skill dirs. Empty
 * map for frameworks that don't need aliasing (terafactory-native).
 */
const ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  bmad: {
    // bmm module
    analyst: "bmad-agent-analyst",
    pm: "bmad-agent-pm",
    architect: "bmad-agent-architect",
    dev: "bmad-agent-dev",
    sm: "bmad-create-story",
    "create-epics-and-stories": "bmad-create-epics-and-stories",
    qa: "bmad-code-review",
    "readiness-check": "bmad-check-implementation-readiness",
    "e2e-generate": "bmad-qa-generate-e2e-tests",
    retrospective: "bmad-retrospective",
    // tea module
    tea: "bmad-tea",
    "test-design": "bmad-testarch-test-design",
    "test-review": "bmad-testarch-test-review",
    trace: "bmad-testarch-trace",
    nfr: "bmad-testarch-nfr",
    atdd: "bmad-testarch-atdd",
    framework: "bmad-testarch-framework",
    ci: "bmad-testarch-ci",
    automate: "bmad-testarch-automate",
  },
};

export function resolveSkillPath(input: ResolveSkillInput): string | undefined {
  const { name, consumerRoot, factoryRoot, skills } = input;
  const colon = name.indexOf(":");

  if (colon >= 0) {
    // Namespaced: framework:logicalName
    const framework = name.slice(0, colon);
    const logical = name.slice(colon + 1);
    const fwConfig = skills[framework];
    if (!fwConfig) return undefined;
    const installPath = absoluteInstallPath(fwConfig.install_path, consumerRoot);
    return findSkillDir(installPath, logical, framework);
  }

  // Bare name — search every declared framework in declaration order.
  for (const [framework, fwConfig] of Object.entries(skills)) {
    const installPath = absoluteInstallPath(fwConfig.install_path, consumerRoot);
    const found = findSkillDir(installPath, name, framework);
    if (found) return found;
  }

  // Final fallback: terafactory-native skills under factory/skills/.
  const native = join(factoryRoot, "factory", "skills");
  if (existsSync(native)) {
    const found = findSkillDir(native, name, "tera");
    if (found) return found;
  }

  return undefined;
}

function absoluteInstallPath(installPath: string, consumerRoot: string): string {
  // Treat anything not starting with "/" as relative to consumerRoot.
  return installPath.startsWith("/") ? installPath : join(consumerRoot, installPath);
}

function findSkillDir(
  installPath: string,
  logical: string,
  framework: string,
): string | undefined {
  if (!existsSync(installPath)) return undefined;

  // 1. Framework alias.
  const alias = ALIASES[framework]?.[logical];
  if (alias) {
    const found = walkForDirNamed(installPath, alias, MAX_DEPTH);
    if (found) return found;
  }

  // 2. Literal directory name.
  const literal = walkForDirNamed(installPath, logical, MAX_DEPTH);
  if (literal) return literal;

  // 3. SKILL.md frontmatter match.
  const byFrontmatter = walkForSkillByFrontmatter(installPath, logical, MAX_DEPTH);
  if (byFrontmatter) return byFrontmatter;

  return undefined;
}

function walkForDirNamed(root: string, target: string, depth: number): string | undefined {
  if (depth < 0) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.startsWith(".") && entry !== ".claude") continue;
    const full = join(root, entry);
    let s;
    try {
      s = statSync(full);
    } catch {
      continue;
    }
    if (!s.isDirectory()) continue;
    if (entry === target) {
      // Confirm it's a skill dir.
      if (existsSync(join(full, "SKILL.md"))) return full;
    }
    const recursed = walkForDirNamed(full, target, depth - 1);
    if (recursed) return recursed;
  }
  return undefined;
}

function walkForSkillByFrontmatter(
  root: string,
  target: string,
  depth: number,
): string | undefined {
  if (depth < 0) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (entry.startsWith(".") && entry !== ".claude") continue;
    const full = join(root, entry);
    let s;
    try {
      s = statSync(full);
    } catch {
      continue;
    }
    if (!s.isDirectory()) continue;
    const skillMd = join(full, "SKILL.md");
    if (existsSync(skillMd)) {
      try {
        const head = readFileSync(skillMd, "utf8").slice(0, 400);
        const match = head.match(/^name:\s*([^\n]+)$/m);
        if (match) {
          const value = (match[1] ?? "").trim();
          if (value === target || value.endsWith(`-${target}`)) {
            return full;
          }
        }
      } catch {
        // skip
      }
    }
    const recursed = walkForSkillByFrontmatter(full, target, depth - 1);
    if (recursed) return recursed;
  }
  return undefined;
}
