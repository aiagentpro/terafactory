// codebase-memory-mcp installer driver. Per ADR-032, MCP-type skill
// frameworks install via npm devDependency + AGENTS.md registration
// rather than a gitignored file-based install path.
//
// codebase-memory-mcp builds an incremental knowledge graph of the
// consumer project so AI harnesses answer structural queries without
// reading full files (6–49× input token reduction).
//
// Install steps:
//   1. npm install --save-dev codebase-memory-mcp@<version>
//   2. Upsert ## MCP Servers entry in consumer's AGENTS.md
//
// The harness reads AGENTS.md and the developer configures their harness
// once to launch the server; subsequent `terafactory install` calls are
// idempotent via the version fence in AGENTS.md.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { InstallInput, InstallResult, SkillInstaller } from "./types.ts";
import { upsertMcpServerEntry, mcpEntryIsCurrent } from "./agents-md.ts";

const NPM_PACKAGE = "codebase-memory-mcp";
const DEFAULT_MCP_COMMAND = "npx codebase-memory-mcp";

const MCP_DESCRIPTION =
  "Knowledge graph of this codebase for structural queries — " +
  "reduces input tokens 6–49× on navigation, review, and dependency tasks.";

class CodebaseMemoryInstaller implements SkillInstaller {
  readonly framework = "codebase-memory";

  async install(input: InstallInput): Promise<InstallResult> {
    const { version, consumerRoot } = input;
    const mcpCommand = input.mcpCommand ?? DEFAULT_MCP_COMMAND;

    // Idempotency: skip when AGENTS.md already has an up-to-date entry
    // AND the npm package is installed at the same version.
    if (mcpEntryIsCurrent(consumerRoot, this.framework, version) && npmInstalled(consumerRoot, version)) {
      return {
        framework: this.framework,
        version,
        installPath: input.installPath,
        status: "already-current",
      };
    }

    // Step 1 — install (or upgrade) the npm devDependency.
    const npmCode = await runProcess(
      "npm",
      ["install", "--save-dev", `${NPM_PACKAGE}@${version}`],
      consumerRoot,
    );
    if (npmCode !== 0) {
      return {
        framework: this.framework,
        version,
        installPath: input.installPath,
        status: "failed",
        detail: `npm install ${NPM_PACKAGE}@${version} exited with code ${npmCode}`,
      };
    }

    // Step 2 — register in AGENTS.md so every harness can discover it.
    upsertMcpServerEntry(consumerRoot, {
      name: this.framework,
      version,
      command: mcpCommand,
      description: MCP_DESCRIPTION,
    });

    return {
      framework: this.framework,
      version,
      installPath: input.installPath,
      status: "installed",
    };
  }
}

/** True when node_modules contains the package at (or at least) the pinned version. */
function npmInstalled(consumerRoot: string, version: string): boolean {
  const pkgPath = join(consumerRoot, "node_modules", NPM_PACKAGE, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version === version;
  } catch {
    return false;
  }
}

function runProcess(cmd: string, args: readonly string[], cwd: string): Promise<number> {
  return new Promise<number>((resolve) => {
    const proc = spawn(cmd, args, { cwd, stdio: "inherit" });
    proc.on("close", (code: number | null) => resolve(code ?? 1));
    proc.on("error", () => resolve(1));
  });
}

export const codebaseMemoryInstaller: SkillInstaller = new CodebaseMemoryInstaller();
