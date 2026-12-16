// Per ADR-032, skill frameworks (BMad, gstack, etc.) install into the
// consumer project at version-pinned paths. This module defines the
// installer contract every framework driver must satisfy.

export interface InstallInput {
  /** Pinned upstream version, e.g. "6.6.0" for BMad. Format is framework-specific. */
  readonly version: string;
  /** Absolute path where a file-based framework should be installed. Driver creates it. */
  readonly installPath: string;
  /** Consumer project root (where agentic.config.yaml lives). */
  readonly consumerRoot: string;
  /** Framework-specific tool integrations to wire up (e.g. ["claude-code", "codex"]). */
  readonly tools?: readonly string[];
  /**
   * For MCP-type installers: the shell command the harness uses to launch the
   * server (e.g. "npx codebase-memory-mcp"). The installer writes this into the
   * consumer project's AGENTS.md MCP Servers section so any harness can find it.
   */
  readonly mcpCommand?: string;
}

export interface InstallResult {
  readonly framework: string;
  readonly version: string;
  readonly installPath: string;
  /**
   * "unavailable": an optional framework could not be fetched or installed (the cause is in `detail`);
   * "skipped": the person asked not to install it. Neither fails an install.
   */
  readonly status: "installed" | "already-current" | "failed" | "unavailable" | "skipped";
  readonly detail?: string;
}

export interface SkillInstaller {
  /** Logical name of the framework, e.g. "bmad". */
  readonly framework: string;
  /** Idempotent install. Should be safe to re-run. */
  install(input: InstallInput): Promise<InstallResult>;
}
