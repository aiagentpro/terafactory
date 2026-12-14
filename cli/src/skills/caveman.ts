// Caveman installer driver. Per ADR-032, caveman installs into the consumer
// project at the pinned version via `npx caveman-shrink`.
//
// caveman-shrink is a skill framework that compresses LLM output tokens
// (60–75% reduction). Skills land in harness-specific dirs; the installer
// consolidates them into _caveman/skills/ so terafactory's resolver picks
// them up regardless of which harness the developer uses.

import { spawn } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { InstallInput, InstallResult, SkillInstaller } from "./types.ts";

const VERSION_MARKER = ".terafactory-caveman-version";

class CavemanInstaller implements SkillInstaller {
  readonly framework = "caveman";

  async install(input: InstallInput): Promise<InstallResult> {
    const { version, installPath } = input;

    // Idempotency: skip when already installed at the requested version.
    const markerPath = join(installPath, VERSION_MARKER);
    if (existsSync(markerPath)) {
      try {
        const recorded = readFileSync(markerPath, "utf8").trim();
        if (recorded === version) {
          return { framework: this.framework, version, installPath, status: "already-current" };
        }
      } catch {
        // Fall through to reinstall.
      }
    }

    // caveman-shrink install accepts --directory to target a project root and
    // --yes to skip interactive prompts.
    const args = ["-y", `caveman-shrink@${version}`, "install", "--directory", input.consumerRoot, "--yes"];
    const code = await runProcess("npx", args, input.consumerRoot);
    if (code !== 0) {
      return {
        framework: this.framework,
        version,
        installPath,
        status: "failed",
        detail: `caveman-shrink install exited with code ${code}`,
      };
    }

    // Consolidate skill files from harness-specific dirs into installPath/skills/
    // so terafactory's resolver finds them regardless of active harness.
    consolidateSkills(input.consumerRoot, installPath);
    writeFileSync(markerPath, version + "\n");

    return { framework: this.framework, version, installPath, status: "installed" };
  }
}

function consolidateSkills(consumerRoot: string, installPath: string): void {
  const dest = join(installPath, "skills");
  const toolSkillDirs = [
    join(consumerRoot, ".claude", "skills"),
    join(consumerRoot, ".agents", "skills"),
  ];
  for (const src of toolSkillDirs) {
    if (!existsSync(src)) continue;
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
    const parent = dirname(src);
    try {
      if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

function runProcess(cmd: string, args: readonly string[], cwd: string): Promise<number> {
  return new Promise<number>((resolve) => {
    const proc = spawn(cmd, args, { cwd, stdio: "inherit" });
    proc.on("close", (code: number | null) => resolve(code ?? 1));
    proc.on("error", () => resolve(1));
  });
}

export const cavemanInstaller: SkillInstaller = new CavemanInstaller();
