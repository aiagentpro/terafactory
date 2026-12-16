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

// The modules asked for; each must be on disk afterwards, since BMad has exited 0 over a module it could not fetch.
const BMAD_MODULES: readonly string[] = ["bmm", "tea"];

// How much of the installer's output is kept to name its failure.
const OUTPUT_TAIL_BYTES = 16_000;

/**
 * Why an install did not take, or null when it did: a non-zero exit, the
 * installer's own "Installation failed" line, or a requested module missing
 * from the install path. Skill frameworks are optional, so the text says the
 * loop does not need them.
 */
export function bmadInstallProblem(code: number, output: string, installPath: string, has: (path: string) => boolean = existsSync): string | null {
  const reported = /Installation failed:[ \t]*([^\n]+)/.exec(output)?.[1]?.trim();
  const missing = BMAD_MODULES.filter((m) => !has(join(installPath, m)));
  if (code === 0 && reported === undefined && missing.length === 0) return null;
  const why = reported ?? (code !== 0 ? `bmad-method install exited with code ${code}` : `module ${missing.join(", ")} was not installed`);
  const fix = /ENOENT|registry/i.test(output) ? " Check network access to the BMad registry and run install again." : "";
  return `${why}${missing.length > 0 && reported !== undefined ? ` (missing under ${installPath}: ${missing.join(", ")})` : ""}.${fix} Skill frameworks are optional; the factory loop does not need BMad.`;
}

/** The `npx` arguments for a non-interactive BMad install; a project that names no tools gets the staging default. */
export function bmadInstallArgs(version: string, consumerRoot: string, tools: readonly string[] | undefined): string[] {
  const chosen = tools && tools.length > 0 ? tools : DEFAULT_STAGING_TOOLS;
  return ["-y", `bmad-method@${version}`, "install", "--directory", consumerRoot, "--modules", BMAD_MODULES.join(","), "--tools", chosen.join(","), "--yes"];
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

    const { code, output } = await runProcess("npx", args, input.consumerRoot);
    const problem = bmadInstallProblem(code, output, installPath);
    if (problem !== null) {
      // BMad is optional and the loop never uses it: a registry that cannot be reached must not fail the project's setup.
      return { framework: this.framework, version, installPath, status: "unavailable", detail: problem };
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

function runProcess(cmd: string, args: readonly string[], cwd: string): Promise<{ readonly code: number; readonly output: string }> {
  return new Promise((resolveProcess) => {
    let output = "";
    const keep = (chunk: Buffer, to: NodeJS.WriteStream): void => {
      to.write(chunk);
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL_BYTES);
    };
    const proc = spawn(cmd, args, { cwd, stdio: ["inherit", "pipe", "pipe"] });
    proc.stdout.on("data", (c: Buffer) => keep(c, process.stdout));
    proc.stderr.on("data", (c: Buffer) => keep(c, process.stderr));
    proc.on("close", (code: number | null) => resolveProcess({ code: code ?? 1, output }));
    proc.on("error", (err) => resolveProcess({ code: 1, output: `${output}\n${err.message}` }));
  });
}

export const bmadInstaller: SkillInstaller = new BmadInstaller();
