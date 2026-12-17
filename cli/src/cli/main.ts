// Terafactory CLI dispatcher.

import { basename } from "node:path";
import { extensions } from "../extension/registry.ts";
import { loadExtensions } from "../extension/load.ts";
import type { ExtensionCommand } from "../extension/extension.ts";
import { terafactoryVersion } from "../runtime/version.ts";

const HELP_TEXT = `terafactory — the engine of the terafactory service

terafactory implements the OpenAI Symphony orchestration contract for any
coding agent and any tracker. \`terafactory run --once\` runs one pass of the
factory loop; "terafactory run" opens the floor and keeps the line running (with
no terminal, only the line).

Usage:
  terafactory                 open the floor in the browser; a repository
                              not set up yet opens on its setup screen
  terafactory <subcommand> [flags]

Subcommands:
  run         the line: a pass every polling.interval_ms until Ctrl-C;
              --once: one pass of the loop over the tracker's ready tickets.
  install     One-command project setup + skill framework install.
              Auto-runs init if agentic.config.yaml is absent. Recommended first command.
  init        Low-level init only (no skill install).
              --name <name>       Project name (default: directory name).
              --force             Overwrite agentic.config.yaml if it exists.
  upgrade     Reinstall skill frameworks at their pinned versions.
  uninstall   Remove everything installed by terafactory install.
  doctor      Diagnose installation health.
  bootstrap   Prove the project builds and tests in the sandbox, repair its
              recipe until its own exit codes agree, record the baseline, and
              list what could not be fixed as findings to apply, raise as
              stories or dismiss: bootstrap [run|findings|raise|apply|dismiss].
  status      Print the floor's state and recent halts.
  floor       Serve the factory floor (default 127.0.0.1:7433, local sign-in).
              --bind host:port    Beyond loopback needs OIDC and --tls or --behind-proxy.
              --tls cert,key      Serve HTTPS with this certificate and key.
              --behind-proxy      A reverse proxy terminates TLS.
              --public-url url    The floor's public address, for OIDC redirects.
  server      Run the Team Server: the data volume, one project's floor behind
              its proxy and its line (the container image's command).
  stop        Stop one unit, or the whole line with --line.
  recover     Take the recovery a stop names: recover <unit> <action>, or --line.
  add         Add work to kanban.md: add "<what to build>".
  export      A verifiable report for an audience: export --run <id> --audience <role>; export verify <file>.
  adapter     Call any configured adapter: terafactory adapter <category> <fn> [args].
  skill       Resolve any installed skill (any framework) to its path — the escape hatch.
  run-command Run a named check from agentic.config.yaml project.commands
              and return structured JSON.
  hooks       ingest: record one of the agent's own hook events for a unit (stdin JSON).
  session     Run one agent session in this checkout and write its result and patch (remote runners).
  telemetry   Outcomes by ticket class and agent: pass rate, attempts, cost per certified change.
  record-outcome  Append a redacted run delta to AGENTS.memory.md (the learn step).
  audit       Verify the hash-chained audit trail, export a run for a SIEM,
              or rotate runs past audit.retention_days.
  certify     Recompute a revision's verdict from persisted evidence under the
              trusted policy and write its certificate (exit 0 only if CERTIFIED).
  index       One read-only index of certificates and audit chains across
              repositories: search, --verify, --export; index verify <file> offline.
  signing     init: turn certificate signing on in one step (key outside the
              repo, keyring, config, .env); status: will new certificates be signed.

Global flags:
  --version, -V       Print version.
  --help, -h          Print this help.

(what is built) (architecture).
`;

/** The help text with the commands registered extensions add. */
function helpText(added: ReadonlyMap<string, ExtensionCommand>): string {
  if (added.size === 0) return HELP_TEXT;
  const lines = [...added].map(([name, c]) => `  ${name.padEnd(11)} ${c.summary}\n`).join("");
  return HELP_TEXT.replace("\nGlobal flags:", `${lines}\nGlobal flags:`);
}

function readPackageVersion(): string {
  try {
    return terafactoryVersion();
  } catch {
    return "0.0.0";
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const args = argv.slice(2);

  // Started by npx: its own call settings must not reach the agent's npx or a check's npm install.
  const { dropLauncherEnv } = await import("../runtime/launcher-env.ts");
  dropLauncherEnv();

  // Load .env from the consumer project root early — before any command
  // dispatches — so in-process code (LLM provider calls, config loading)
  // sees credentials without requiring the user to source .env in their
  // shell. Shell env always wins over file values (see dotenv.ts).
  const { applyDotEnvToProcess } = await import("../config/dotenv.ts");
  applyDotEnvToProcess(process.cwd());
  // Nothing a command prints — its own output or an adapter's — may display a secret (FR-AUDIT-02).
  const { installOutputRedaction } = await import("../harness/redaction.ts");
  installOutputRedaction();

  // Extensions named in TERA_EXTENSIONS add commands, so they load before any dispatch.
  await loadExtensions();
  const added = extensions.commands();

  if (args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(helpText(added));
    return 0;
  }

  // One command from a fresh repository to the floor: bare `terafactory` opens it, on the setup screen if need be.
  if (args.length === 0) {
    const { runFloorCommand } = await import("./floor.ts");
    return runFloorCommand([]);
  }

  if (args[0] === "--version" || args[0] === "-V") {
    process.stdout.write(`terafactory ${readPackageVersion()}\n`);
    return 0;
  }

  const { COMMAND_HELP } = await import("./command-help.ts");
  if (COMMAND_HELP[args[0]!] !== undefined && (args.includes("--help") || args.includes("-h"))) {
    process.stdout.write(COMMAND_HELP[args[0]!]!);
    return 0;
  }

  if (args[0] === "init") {
    return runInitCommand(args.slice(1));
  }
  if (args[0] === "run") {
    const { runRunCommand } = await import("./run.ts");
    return runRunCommand(args.slice(1));
  }
  if (args[0] === "install") {
    const { runInstallCommand } = await import("./install.ts");
    return runInstallCommand(args.slice(1));
  }
  if (args[0] === "status") {
    return runStatusCommand();
  }
  if (args[0] === "bootstrap") {
    const { runBootstrapCommand } = await import("./bootstrap.ts");
    return runBootstrapCommand(args.slice(1));
  }
  if (args[0] === "floor") {
    const { runFloorCommand } = await import("./floor.ts");
    return runFloorCommand(args.slice(1));
  }
  if (args[0] === "server") {
    const { runServerCommand } = await import("./server.ts");
    return runServerCommand(args.slice(1));
  }
  if (args[0] === "export") {
    const { runExportCommand } = await import("./export.ts");
    return runExportCommand(args.slice(1));
  }
  if (args[0] === "stop" || args[0] === "recover" || args[0] === "add") {
    const control = await import("./control.ts");
    if (args[0] === "stop") return control.runStopCommand(args.slice(1));
    if (args[0] === "recover") return control.runRecoverCommand(args.slice(1));
    return control.runAddCommand(args.slice(1));
  }
  if (args[0] === "doctor") {
    return runDoctorCommand();
  }
  if (args[0] === "adapter") {
    const { runAdapterCommand } = await import("./adapter.ts");
    return runAdapterCommand(args.slice(1));
  }
  if (args[0] === "skill" || args[0] === "resolve-skill") {
    // `terafactory skill <name>` is the v1 escape hatch (per ADR-032 + §4.4).
    // `resolve-skill` kept as a deprecated alias for harness adapters that
    // shell into it directly; both route to the same resolver.
    const { runResolveSkillCommand } = await import("./skill.ts");
    return runResolveSkillCommand(args.slice(1));
  }
  if (args[0] === "session") {
    const { runSessionCommand } = await import("./session.ts");
    return runSessionCommand(args.slice(1));
  }
  if (args[0] === "telemetry") {
    const { runTelemetryCommand } = await import("./telemetry.ts");
    return runTelemetryCommand(args.slice(1));
  }
  if (args[0] === "hooks") {
    const { runHooksCommand } = await import("./hooks.ts");
    return runHooksCommand(args.slice(1));
  }
  if (args[0] === "record-outcome") {
    const { runRecordOutcomeCommand } = await import("./record.ts");
    return runRecordOutcomeCommand(args.slice(1));
  }
  if (args[0] === "audit") {
    const { runAuditCommand } = await import("./audit.ts");
    return runAuditCommand(args.slice(1));
  }
  if (args[0] === "signing") {
    const { runSigningCommand } = await import("./signing.ts");
    return runSigningCommand(args.slice(1));
  }
  if (args[0] === "certify") {
    const { runCertifyCommand } = await import("./certify.ts");
    return runCertifyCommand(args.slice(1));
  }
  if (args[0] === "index") {
    const { runIndexCommand } = await import("./repo-index.ts");
    return runIndexCommand(args.slice(1));
  }
  if (args[0] === "run-command") {
    const { runRunCommandCommand } = await import("./run-command.ts");
    return runRunCommandCommand(args.slice(1));
  }
  if (args[0] === "uninstall") {
    const { runUninstallCommand } = await import("./uninstall.ts");
    return runUninstallCommand(args.slice(1));
  }
  if (args[0] === "upgrade") {
    // v1: reinstall all declared skill frameworks at their current pinned versions.
    // Bumping version pins is manual (edit agentic.config.yaml) then re-run upgrade.
    process.stdout.write("terafactory upgrade: reinstalling skill frameworks at pinned versions…\n");
    const { runInstallCommand } = await import("./install.ts");
    return runInstallCommand(args.slice(1));
  }
  const extensionCommand = added.get(args[0]!);
  if (extensionCommand) return extensionCommand.run(args.slice(1), process.env);
  const { nearestCommand } = await import("./next-steps.ts");
  const near = nearestCommand(args[0]!, [...KNOWN_COMMANDS, ...added.keys()]);
  process.stderr.write(
    `terafactory: unknown command ${JSON.stringify(args[0])}.${near ? ` Did you mean \`terafactory ${near}\`?` : ""}${/\.(md|txt)$/.test(args[0]!) ? " A document is not a command: to build from one, add it as a ticket with `terafactory add`, or from the floor." : ""} Run \`terafactory --help\` for the commands.\n`,
  );
  return 64;
}

const KNOWN_COMMANDS: readonly string[] = ["run", "install", "init", "upgrade", "uninstall", "doctor", "bootstrap", "status", "floor", "server", "stop", "recover", "add", "export", "adapter", "skill", "run-command", "hooks", "session", "telemetry", "record-outcome", "audit", "certify", "index", "signing"];

async function runStatusCommand(): Promise<number> {
  const { readStatus, formatStatus, checksNotice } = await import("./status.ts");
  const result = readStatus(process.cwd());
  process.stdout.write(formatStatus(result, await checksNotice(process.cwd())));
  return 0;
}

async function runDoctorCommand(): Promise<number> {
  const { runDoctor, formatDoctorReport } = await import("./doctor.ts");
  const report = await runDoctor(process.cwd(), { live: true });
  process.stdout.write(formatDoctorReport(report));
  return report.allOk ? 0 : 1;
}

async function runInitCommand(args: readonly string[]): Promise<number> {
  const forceOverwrite = args.includes("--force");
  const nameFlagIdx = args.indexOf("--name");
  const projectName =
    nameFlagIdx >= 0 && nameFlagIdx + 1 < args.length ? args[nameFlagIdx + 1] : undefined;

  const { runInit } = await import("./init.ts");
  const { mapRepository, projectLanguages } = await import("../services/repo-survey.ts");
  const result = runInit({
    cwd: process.cwd(),
    projectName: projectName ?? basename(process.cwd()),
    languages: projectLanguages(mapRepository(process.cwd())),
    ...(forceOverwrite ? { forceOverwrite: true } : {}),
  });
  for (const f of result.created) process.stdout.write(`created  ${f}\n`);
  for (const f of result.updated) process.stdout.write(`updated  ${f}\n`);
  for (const f of result.skipped) process.stdout.write(`skipped  ${f}\n`);
  for (const g of result.guidance) process.stdout.write(`\n${g}\n`);
  const { configuredHarness, NO_AGENT_LINE, nextStepsAfterSetup } = await import("./next-steps.ts");
  process.stdout.write(`\n${configuredHarness(process.cwd()) === "none" ? `${NO_AGENT_LINE}\n\n` : ""}${nextStepsAfterSetup(configuredHarness(process.cwd()) !== "none")}\`terafactory install\` does this and installs the skill frameworks too.\n`);
  return 0;
}

const exitCode = await main(process.argv);
process.exit(exitCode);
