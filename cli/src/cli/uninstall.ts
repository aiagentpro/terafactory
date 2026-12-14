// `terafactory uninstall` — removes everything installed by `terafactory install`.
//
// Destructive operations:
//   - Framework install dirs (e.g. _bmad/, from agentic.config.yaml.skills)
//   - BMad tool dirs (.claude/skills/, .agents/skills/, _bmad-output/)
//   - .terafactory/ (runtime state + factory copy)
//   - docs/decisions/ (only when it contains nothing but the .gitkeep terafactory wrote)
//   - AGENTS.memory.md (machine-generated)
//   - agentic.config.yaml
//
// Partial edits (pre-existing files that had a block appended):
//   - .gitignore — terafactory fence block stripped; file kept if other content exists
//   - AGENTS.md  — terafactory fence block stripped; file deleted if no other content

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Markdown files use HTML comment markers; .gitignore uses # comments.
const MD_FENCE_START = "<!-- terafactory:start -->";
const MD_FENCE_END = "<!-- terafactory:end -->";
const GI_FENCE_START = "# terafactory:start";
const GI_FENCE_END = "# terafactory:end";

const HELP = `terafactory uninstall — remove everything installed by terafactory install

Usage:
  terafactory uninstall [--dry-run]

Removes framework skill dirs, .terafactory/, tool dirs (.claude/skills/ etc.),
and terafactory-generated config files. Strips the terafactory block from
.gitignore and AGENTS.md rather than deleting them, since those files may have
pre-existing content.

Flags:
  --dry-run    Print what would be removed without removing anything.
  --help, -h   Print this help.
`;

function stripFenced(content: string, fenceStart: string, fenceEnd: string): string {
  const start = content.indexOf(fenceStart);
  const end = content.indexOf(fenceEnd);
  if (start < 0 || end < 0 || end <= start) return content;
  const before = content.slice(0, start);
  const after = content.slice(end + fenceEnd.length);
  // Collapse runs of blank lines left by the removal.
  return (before + after).replace(/\n{3,}/g, "\n\n").trimEnd() + (after.trimEnd() ? "\n" : "");
}

function dirIsOnlyGitkeep(dirPath: string): boolean {
  try {
    const entries = readdirSync(dirPath);
    return entries.length === 0 || (entries.length === 1 && entries[0] === ".gitkeep");
  } catch {
    return false;
  }
}

function dirIsEmpty(dirPath: string): boolean {
  try {
    return readdirSync(dirPath).length === 0;
  } catch {
    return false;
  }
}

interface Action {
  readonly label: string;
  execute(): void;
}

function buildActions(consumerRoot: string): Action[] {
  const actions: Action[] = [];

  // Read skills config to find framework install paths, then remove them.
  // Read raw YAML rather than going through the full loader so we still work
  // even if the config is partially broken.
  const configPath = join(consumerRoot, "agentic.config.yaml");
  const installPaths: string[] = [];
  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, "utf8");
      // Extract install_path values with a simple regex (no YAML parser dependency).
      for (const match of raw.matchAll(/install_path:\s*["']?([^\s"'\n]+)["']?/g)) {
        const p = match[1];
        if (p) installPaths.push(resolve(consumerRoot, p));
      }
    } catch {
      // Config unreadable — fall through, still remove known default paths.
    }
  }
  // Always include the default even if config was absent or unreadable.
  const defaultBmad = resolve(consumerRoot, "_bmad");
  if (!installPaths.includes(defaultBmad)) installPaths.push(defaultBmad);

  for (const p of installPaths) {
    if (existsSync(p)) {
      actions.push({ label: `remove  ${p}`, execute: () => rmSync(p, { recursive: true, force: true }) });
    }
  }

  // BMad always creates _bmad-output/ regardless of tools config.
  const bmadOutput = join(consumerRoot, "_bmad-output");
  if (existsSync(bmadOutput)) {
    actions.push({ label: `remove  ${bmadOutput}`, execute: () => rmSync(bmadOutput, { recursive: true, force: true }) });
  }

  // BMad tool dirs: remove skills/ subdir, then parent if it becomes empty.
  for (const toolDir of [".claude", ".agents"]) {
    const skillsDir = join(consumerRoot, toolDir, "skills");
    const parentDir = join(consumerRoot, toolDir);
    if (existsSync(skillsDir)) {
      actions.push({
        label: `remove  ${skillsDir}`,
        execute: () => {
          rmSync(skillsDir, { recursive: true, force: true });
          if (existsSync(parentDir) && dirIsEmpty(parentDir)) {
            rmSync(parentDir, { recursive: true, force: true });
          }
        },
      });
    }
  }

  // .terafactory/ — runtime state + factory copy.
  const teraDir = join(consumerRoot, ".terafactory");
  if (existsSync(teraDir)) {
    actions.push({ label: `remove  ${teraDir}`, execute: () => rmSync(teraDir, { recursive: true, force: true }) });
  }

  // docs/decisions/ — only if terafactory created it (contains only .gitkeep).
  // Also remove docs/ itself if it becomes empty after that.
  const decisionsDir = join(consumerRoot, "docs", "decisions");
  const docsDir = join(consumerRoot, "docs");
  if (existsSync(decisionsDir) && dirIsOnlyGitkeep(decisionsDir)) {
    actions.push({
      label: `remove  ${decisionsDir}`,
      execute: () => {
        rmSync(decisionsDir, { recursive: true, force: true });
        if (existsSync(docsDir) && dirIsEmpty(docsDir)) {
          rmSync(docsDir, { recursive: true, force: true });
        }
      },
    });
  }

  // AGENTS.memory.md — always machine-generated, safe to delete.
  const memoryPath = join(consumerRoot, "AGENTS.memory.md");
  if (existsSync(memoryPath)) {
    actions.push({ label: `remove  ${memoryPath}`, execute: () => rmSync(memoryPath, { force: true }) });
  }

  // agentic.config.yaml — terafactory-owned, delete.
  if (existsSync(configPath)) {
    actions.push({ label: `remove  ${configPath}`, execute: () => rmSync(configPath, { force: true }) });
  }

  // .gitignore — strip terafactory fence block; keep file if other content exists.
  // Detects both new (# comment) and legacy (HTML comment) markers for migration.
  const gitignorePath = join(consumerRoot, ".gitignore");
  if (existsSync(gitignorePath)) {
    const original = readFileSync(gitignorePath, "utf8");
    const [giFenceStart, giFenceEnd] = original.includes(GI_FENCE_START)
      ? [GI_FENCE_START, GI_FENCE_END]
      : original.includes(MD_FENCE_START)
      ? [MD_FENCE_START, MD_FENCE_END]
      : [null, null];
    if (giFenceStart && giFenceEnd) {
      const stripped = stripFenced(original, giFenceStart, giFenceEnd);
      if (stripped.trim().length === 0) {
        actions.push({ label: `remove  ${gitignorePath}`, execute: () => rmSync(gitignorePath, { force: true }) });
      } else {
        actions.push({ label: `strip   ${gitignorePath} (terafactory block)`, execute: () => writeFileSync(gitignorePath, stripped) });
      }
    }
  }

  // AGENTS.md — strip terafactory fence block; delete if nothing remains.
  const agentsPath = join(consumerRoot, "AGENTS.md");
  if (existsSync(agentsPath)) {
    const original = readFileSync(agentsPath, "utf8");
    if (original.includes(MD_FENCE_START)) {
      const stripped = stripFenced(original, MD_FENCE_START, MD_FENCE_END);
      if (stripped.trim().length === 0) {
        actions.push({ label: `remove  ${agentsPath}`, execute: () => rmSync(agentsPath, { force: true }) });
      } else {
        actions.push({ label: `strip   ${agentsPath} (terafactory block)`, execute: () => writeFileSync(agentsPath, stripped) });
      }
    }
  }

  return actions;
}

export async function runUninstallCommand(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }

  const dryRun = args.includes("--dry-run");
  const cwd = process.cwd();
  const actions = buildActions(cwd);

  if (actions.length === 0) {
    process.stdout.write("Nothing to uninstall.\n");
    return 0;
  }

  if (dryRun) {
    process.stdout.write("Dry run — nothing removed:\n");
  }

  for (const action of actions) {
    process.stdout.write(`${action.label}\n`);
    if (!dryRun) action.execute();
  }

  if (!dryRun) {
    process.stdout.write("\nDone. Run `terafactory install` to set up again.\n");
  }

  return 0;
}
