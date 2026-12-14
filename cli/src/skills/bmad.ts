// BMad-Method installer driver. Per ADR-032, BMad is no longer
// vendored inside the terafactory package — it installs into the
// consumer project at the pinned version via `npx bmad-method`.
//
// The installer is idempotent: re-running with the same version is a
// no-op when the install_path already exists with a matching version
// marker.

import { spawn } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { InstallInput, InstallResult, SkillInstaller } from "./types.ts";

/**
 * Marker file written by this installer to record the version that
 * produced the install_path. Used for the idempotency check.
 */
const VERSION_MARKER = ".terafactory-bmad-version";

// BMad refuses a non-interactive install with no tool; the files it stages for that tool are moved into install_path and removed below.
const DEFAULT_STAGING_TOOLS: readonly string[] = ["claude-code"];

/** The `npx` arguments for a non-interactive BMad install; a project that names no tools gets the staging default. */
export function bmadInstallArgs(version: string, consumerRoot: string, tools: readonly string[] | undefined): string[] {
  const chosen = tools && tools.length > 0 ? tools : DEFAULT_STAGING_TOOLS;
  return ["-y", `bmad-method@${version}`, "install", "--directory", consumerRoot, "--modules", "bmm,tea", "--tools", chosen.join(","), "--yes"];
}

class BmadInstaller implements SkillInstaller {
  readonly framework = "bmad";

  async install(input: InstallInput): Promise<InstallResult> {
    const { version, installPath } = input;

    // Idempotency: skip if already installed at the requested version.
    const markerPath = join(installPath, VERSION_MARKER);
    if (existsSync(markerPath)) {
      try {
        const recorded = readFileSync(markerPath, "utf8").trim();
        if (recorded === version) {
          return {
            framework: this.framework,
            version,
            installPath,
            status: "already-current",
          };
        }
      } catch {
        // Fall through to reinstall.
      }
    }

    // --directory is BMad's project root (not a subdir): it creates _bmad/,
    // .claude/skills/, .agents/skills/ relative to it.
    const args = bmadInstallArgs(version, input.consumerRoot, input.tools);

    const code = await runProcess("npx", args, input.consumerRoot);
    if (code !== 0) {
      return {
        framework: this.framework,
        version,
        installPath,
        status: "failed",
        detail: `bmad-method install exited with code ${code}`,
      };
    }

    // BMad puts skill files in tool-specific dirs (.claude/skills/, .agents/skills/).
    // Move them into installPath/skills/ so terafactory's resolver finds them
    // regardless of which harness the developer uses.
    consolidateSkills(input.consumerRoot, installPath);

    writeFileSync(markerPath, version + "\n");

    return {
      framework: this.framework,
      version,
      installPath,
      status: "installed",
    };
  }
}

function consolidateSkills(consumerRoot: string, installPath: string): void {
  const dest = join(installPath, "skills");
  // Tool dirs BMad may have created — collect all, deduplicate by path.
  const toolSkillDirs = [
    join(consumerRoot, ".claude", "skills"),
    join(consumerRoot, ".agents", "skills"),
  ];
  for (const src of toolSkillDirs) {
    if (!existsSync(src)) continue;
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
    // Remove parent (.claude/ or .agents/) if now empty.
    const parent = dirname(src);
    try {
      if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

function runProcess(cmd: string, args: readonly string[], cwd: string): Promise<number> {
  return new Promise<number>((resolveProcess) => {
    const proc = spawn(cmd, args, { cwd, stdio: "inherit" });
    proc.on("close", (code: number | null) => resolveProcess(code ?? 1));
    proc.on("error", () => resolveProcess(1));
  });
}

export const bmadInstaller: SkillInstaller = new BmadInstaller();
