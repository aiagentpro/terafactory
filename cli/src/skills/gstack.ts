// gstack installer driver. Per ADR-032, gstack installs into the consumer
// project at a pinned version. Unlike BMad (which ships on npm), gstack is
// distributed as a git repo and is typically already installed globally at
// ~/.claude/skills/gstack/ for Claude Code users.
//
// Install strategy (in order):
//   1. Global discovery — if gstack is at ~/.claude/skills/gstack/ and the
//      version matches the pin, create per-skill symlinks in installPath so
//      the resolver finds them. Zero-copy; the global binary is shared.
//   2. Git clone — if not globally installed, clone garrytan/gstack and run
//      the setup script (builds browse binary; requires bun + git).
//
// The resolver walks installPath normally; it is unaware of the symlink detail.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import type { InstallInput, InstallResult, SkillInstaller } from "./types.ts";

const VERSION_MARKER = ".terafactory-gstack-version";
const GSTACK_REPO = "https://github.com/garrytan/gstack.git";

// Standard global install location written by gstack's own setup script.
// Overridable via GSTACK_DIR env var (used in tests).
function globalGstackPath(): string {
  return process.env["GSTACK_DIR"] ?? join(homedir(), ".claude", "skills", "gstack");
}

function readVersionFile(dirPath: string): string | undefined {
  const versionFile = join(dirPath, "VERSION");
  if (!existsSync(versionFile)) return undefined;
  try {
    return readFileSync(versionFile, "utf8").trim();
  } catch {
    return undefined;
  }
}

// Version compatibility: exact match for pinned versions; accept any for
// "latest" or "*". gstack uses its own format (e.g. "0.11.1.0"), not semver.
function isVersionCompatible(installed: string, requested: string): boolean {
  if (requested === "latest" || requested === "*") return true;
  return installed === requested;
}

class GstackInstaller implements SkillInstaller {
  readonly framework = "gstack";

  async install(input: InstallInput): Promise<InstallResult> {
    const { version, installPath, consumerRoot } = input;
    const markerPath = join(installPath, VERSION_MARKER);

    // Idempotency: skip if already installed at the requested version.
    if (existsSync(markerPath)) {
      try {
        const recorded = readFileSync(markerPath, "utf8").trim();
        const alreadyCurrent =
          recorded === version || version === "latest" || version === "*";
        if (alreadyCurrent) {
          return { framework: this.framework, version: recorded, installPath, status: "already-current" };
        }
      } catch {
        // Fall through to reinstall.
      }
      // Version changed — remove the old install so we start clean.
      rmSync(installPath, { recursive: true, force: true });
    }

    // Phase 1: try global gstack install.
    const globalPath = globalGstackPath();
    const globalVersion = readVersionFile(globalPath);
    if (globalVersion && isVersionCompatible(globalVersion, version)) {
      return this.installViaSymlinks(globalPath, globalVersion, installPath, markerPath);
    }

    // Phase 2: git clone.
    return this.installViaClone(version, installPath, consumerRoot, markerPath);
  }

  // Creates per-skill symlinks in installPath pointing to the global install.
  // Only skill directories (those containing SKILL.md) are linked.
  private installViaSymlinks(
    globalPath: string,
    globalVersion: string,
    installPath: string,
    markerPath: string,
  ): InstallResult {
    mkdirSync(installPath, { recursive: true });

    let linked = 0;
    try {
      for (const entry of readdirSync(globalPath)) {
        if (entry.startsWith(".")) continue;
        const src = join(globalPath, entry);
        const skillMd = join(src, "SKILL.md");
        if (!existsSync(skillMd)) continue;
        const dest = join(installPath, entry);
        if (existsSync(dest)) continue;
        try {
          symlinkSync(src, dest);
          linked++;
        } catch {
          // Non-fatal: resolver still finds skills via dir name.
        }
      }
    } catch {
      // readdirSync failed — global path disappeared between check and read.
      return {
        framework: this.framework,
        version: globalVersion,
        installPath,
        status: "failed",
        detail: `Global gstack disappeared mid-install at ${globalPath}. Re-run terafactory install.`,
      };
    }

    // Record the source path so doctor and upgrade commands can reference it.
    writeFileSync(join(installPath, ".gstack-global-path"), globalPath + "\n");
    writeFileSync(markerPath, globalVersion + "\n");

    return {
      framework: this.framework,
      version: globalVersion,
      installPath,
      status: "installed",
      detail: `Linked ${linked} skill(s) from global gstack at ${globalPath}`,
    };
  }

  private async installViaClone(
    version: string,
    installPath: string,
    consumerRoot: string,
    markerPath: string,
  ): Promise<InstallResult> {
    const cloneCode = await runProcess(
      "git",
      ["clone", "--depth", "1", GSTACK_REPO, installPath],
      consumerRoot,
    );
    if (cloneCode !== 0) {
      return {
        framework: this.framework,
        version,
        installPath,
        status: "failed",
        detail: [
          "gstack not found globally (~/.claude/skills/gstack/) and git clone failed.",
          "Install gstack globally first: https://github.com/garrytan/gstack#installation",
          "Then re-run: terafactory install",
        ].join(" "),
      };
    }

    // Build the browse binary. --host none skips harness-specific registration
    // (Claude Code skill links are already in ~/.claude/skills/gstack/ globally).
    // Failure is non-fatal — text-only skills (investigate, review) still work.
    await runProcess("bash", ["setup", "--host", "none"], installPath);

    const installedVersion = readVersionFile(installPath) ?? version;
    writeFileSync(markerPath, installedVersion + "\n");

    return {
      framework: this.framework,
      version: installedVersion,
      installPath,
      status: "installed",
    };
  }
}

function runProcess(cmd: string, args: readonly string[], cwd: string): Promise<number> {
  return new Promise<number>((resolve) => {
    const proc = spawn(cmd, args, { cwd, stdio: "inherit" });
    proc.on("close", (code: number | null) => resolve(code ?? 1));
    proc.on("error", () => resolve(1));
  });
}

export const gstackInstaller: GstackInstaller = new GstackInstaller();
