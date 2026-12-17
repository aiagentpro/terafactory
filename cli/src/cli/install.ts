// `terafactory install` — installs every skill framework declared in
// agentic.config.yaml.skills into the consumer project at the pinned
// version. Per ADR-032: install paths are gitignored by default; the
// version pin in config is the source of truth.
//
// Auto-init: if agentic.config.yaml is absent, init runs first so
// `terafactory install` is the single setup command from a blank project.
//
// Idempotent: drivers skip frameworks that are already installed at
// the requested version (via the per-driver version marker). Safe to
// re-run.

import { existsSync, cpSync } from "node:fs";
import { isAbsolute, resolve, basename } from "node:path";

import { loadConfig } from "../config/config-loader.ts";
import { terafactoryRoot, factoryDir } from "../adapters/loader.ts";
import { getInstaller, registeredFrameworks } from "../skills/index.ts";
import type { InstallResult } from "../skills/index.ts";

const HELP = `terafactory install — set up a project and install skill frameworks

Usage:
  terafactory install [--only <framework>] [--skip <framework>]...

If agentic.config.yaml does not exist, init runs automatically first —
creating config, AGENTS.md, .gitignore, and .terafactory/.
Then installs skill frameworks and copies workflow definitions for harness access.

This is the single setup command for a new project:
  cd my-repository
  terafactory install
  terafactory doctor
  terafactory floor

The agent signs in with its own tool (claude auth login, or codex login);
no API key is exported for a local run.

Idempotent — safe to re-run. Skips frameworks already at the pinned version.

BMad is optional and the loop never uses it. If it cannot be fetched (no
network, registry down), install warns, still writes the project files and
exits 0; re-run later with --only bmad, or leave it out with --skip bmad.

Flags:
  --only <framework>   Install only the named framework (e.g. bmad).
  --skip <framework>   Do not install the named framework (e.g. bmad); repeatable.
  --help, -h           Print this help.
`;

export interface RunInstallOptions {
  readonly consumerRoot: string;
  readonly only?: string;
  /** Frameworks the person asked not to install. */
  readonly skip?: readonly string[];
}

export interface RunInstallResult {
  readonly results: readonly InstallResult[];
  readonly allOk: boolean;
  /** Path where factory/ was copied for harness access, or undefined if it failed. */
  readonly factoryPath?: string;
}

export async function runInstall(opts: RunInstallOptions): Promise<RunInstallResult> {
  const config = await loadConfig(opts.consumerRoot, terafactoryRoot());
  const declared = Object.entries(config.skills);

  const filtered = opts.only
    ? declared.filter(([name]) => name === opts.only)
    : declared;

  const results: InstallResult[] = [];
  for (const [framework, fwConfig] of filtered) {
    if (opts.skip?.includes(framework)) {
      results.push({ framework, version: fwConfig.version, installPath: fwConfig.install_path, status: "skipped", detail: `skipped as asked (--skip ${framework}); run terafactory install --only ${framework} to install it later` });
      continue;
    }
    const installer = getInstaller(framework);
    if (!installer) {
      results.push({
        framework,
        version: fwConfig.version,
        installPath: fwConfig.install_path,
        status: "failed",
        detail: `no installer registered. Known frameworks: ${registeredFrameworks().join(", ")}`,
      });
      continue;
    }

    const installPath = isAbsolute(fwConfig.install_path)
      ? fwConfig.install_path
      : resolve(opts.consumerRoot, fwConfig.install_path);

    const result = await installer.install({
      version: fwConfig.version,
      installPath,
      consumerRoot: opts.consumerRoot,
      ...(fwConfig.tools ? { tools: fwConfig.tools } : {}),
    });
    results.push(result);
  }

  // Copy factory/ → .terafactory/factory/ so any harness (Claude Code,
  // Codex, Cursor, etc.) can read workflow definitions without needing
  // node_modules/terafactory to be installed locally.
  let factoryPath: string | undefined;
  try {
    const dest = resolve(opts.consumerRoot, ".terafactory", "factory");
    cpSync(factoryDir(terafactoryRoot()), dest, { recursive: true });
    factoryPath = dest;
  } catch {
    // Non-fatal: harness can still fall back to node_modules/terafactory/factory/
  }

  return {
    results,
    allOk: results.every((r) => r.status !== "failed"),
    ...(factoryPath !== undefined ? { factoryPath } : {}),
  };
}

export function summarizeInstall(result: RunInstallResult): string {
  const lines: string[] = [];
  if (result.results.length === 0) {
    lines.push("No skill frameworks declared in agentic.config.yaml.skills.");
  }
  for (const r of result.results) {
    if (r.status === "unavailable" || r.status === "skipped") {
      lines.push(r.status === "skipped" ? `- ${r.framework}@${r.version} skipped` : `! ${r.framework}@${r.version} NOT installed (optional; the project files above are written and the loop does not need it)`);
      if (r.detail) lines.push(`    ${r.detail}`);
      if (r.status === "unavailable") lines.push(`    Retry: terafactory install --only ${r.framework}    Skip it: terafactory install --skip ${r.framework}`);
      continue;
    }
    const mark = r.status === "failed" ? "✗" : "✓";
    const verb =
      r.status === "installed"
        ? "installed"
        : r.status === "already-current"
          ? "already current"
          : "failed";
    lines.push(`${mark} ${r.framework}@${r.version} ${verb} at ${r.installPath}`);
    if (r.detail) lines.push(`    ${r.detail}`);
  }
  lines.push(
    result.factoryPath
      ? `✓ terafactory workflows → ${result.factoryPath}`
      : `✗ terafactory workflows: failed to copy factory/`
  );
  return lines.join("\n") + "\n";
}

/** The frameworks named by `flag` (`--only`, `--skip`), in order. */
export function flagValues(args: readonly string[], flag: string): string[] {
  return args.flatMap((a, i) => (a === flag && i + 1 < args.length ? [args[i + 1]!] : []));
}

export async function runInstallCommand(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const only = flagValues(args, "--only")[0];
  const skip = flagValues(args, "--skip");
  const cwd = process.cwd();

  // Auto-init: if no config exists, run init first so this is a single
  // setup command rather than two separate steps.
  const configPath = resolve(cwd, "agentic.config.yaml");
  if (!existsSync(configPath)) {
    process.stdout.write("No agentic.config.yaml found — running init first...\n\n");
    const { runInit } = await import("./init.ts");
    const initResult = runInit({
      cwd,
      projectName: basename(cwd),
    });
    for (const f of initResult.created) process.stdout.write(`  created  ${f}\n`);
    for (const f of initResult.updated) process.stdout.write(`  updated  ${f}\n`);
    for (const g of initResult.guidance) process.stdout.write(`\n${g}\n`);
    process.stdout.write("\n");
  }

  try {
    const result = await runInstall({ consumerRoot: cwd, ...(only ? { only } : {}), ...(skip.length > 0 ? { skip } : {}) });
    process.stdout.write(summarizeInstall(result));
    for (const r of result.results) if (r.status === "unavailable") process.stderr.write(`terafactory install: warning: ${r.framework} was not installed: ${r.detail ?? "unknown cause"}\n`);
    const { configuredHarness, NO_AGENT_LINE, nextStepsAfterSetup } = await import("./next-steps.ts");
    if (configuredHarness(cwd) === "none") process.stdout.write(`\n${NO_AGENT_LINE}\n`);
    process.stdout.write(`\n${nextStepsAfterSetup(configuredHarness(cwd) !== "none")}`);
    return result.allOk ? 0 : 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`terafactory install: ${msg}\n`);
    return 1;
  }
}
