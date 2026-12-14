// `terafactory run-command <name>` — execute a named project command from
// agentic.config.yaml.project.commands.* and return structured JSON.
//
// Used by build, verify, and release workflows so they never embed
// project-specific command strings (npm test, cargo check, etc.) in playbooks.
// Output is always JSON on stdout; exit code is always 0 so callers inspect
// the JSON rather than the process exit code.
//
// Usage:
//   terafactory run-command <name>
//   terafactory run-command <name> --cwd <path>
//
// name: a check named in project.commands (ADR-066), e.g. install, lint, unit

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";

// A check name as the config schema allows it (project.commands propertyNames).
const CHECK_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

function flag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

export async function runRunCommandCommand(args: readonly string[]): Promise<number> {
  const name = args[0];
  const cwdOverride = flag(args, "--cwd");
  const consumerRoot = cwdOverride ?? process.cwd();

  if (!name || name.startsWith("-")) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        name: name ?? "",
        reason: "missing_name",
        detail: "Usage: terafactory run-command <name>  (a check named in agentic.config.yaml project.commands)",
        command: "",
        exit_code: 0,
        output: "",
      }) + "\n",
    );
    return 0;
  }

  if (!CHECK_NAME.test(name)) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        name,
        reason: "unknown_name",
        detail: `"${name}" is not a check name: lowercase letters, digits, - and _`,
        command: "",
        exit_code: 0,
        output: "",
      }) + "\n",
    );
    return 0;
  }

  const configPath = join(consumerRoot, "agentic.config.yaml");
  if (!existsSync(configPath)) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        name,
        reason: "config_not_found",
        detail: `agentic.config.yaml not found at ${configPath}`,
        command: "",
        exit_code: 0,
        output: "",
      }) + "\n",
    );
    return 0;
  }

  let config;
  try {
    config = await loadConfig(consumerRoot, terafactoryRoot());
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        name,
        reason: "config_load_failed",
        detail: err instanceof Error ? err.message : String(err),
        command: "",
        exit_code: 0,
        output: "",
      }) + "\n",
    );
    return 0;
  }

  if (!Object.hasOwn(config.project.commands, name)) {
    const names = Object.keys(config.project.commands);
    process.stdout.write(
      JSON.stringify({
        ok: false,
        name,
        reason: "unknown_name",
        detail: `there is no check named "${name}" in agentic.config.yaml project.commands${names.length > 0 ? ` (the checks are ${names.join(", ")})` : ""}`,
        command: "",
        exit_code: 0,
        output: "",
      }) + "\n",
    );
    return 0;
  }
  const cmd = config.project.commands[name]!.run;

  if (!cmd) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        name,
        reason: "not_configured",
        detail: `project.commands.${name} is not set in agentic.config.yaml`,
        command: "",
        exit_code: 0,
        output: "",
      }) + "\n",
    );
    return 0;
  }

  const result = spawnSync("sh", ["-c", cmd], {
    cwd: consumerRoot,
    encoding: "utf8",
    timeout: 300_000,
    maxBuffer: 8 * 1024 * 1024,
  });

  const rawOutput = [result.stdout ?? "", result.stderr ?? ""].join("").slice(0, 8192);
  const exitCode = result.status ?? 1;
  const ok = exitCode === 0 && result.error === undefined;

  process.stdout.write(
    JSON.stringify({
      ok,
      name,
      command: cmd,
      exit_code: exitCode,
      ...(ok ? {} : { reason: "command_failed" }),
      output: rawOutput,
    }) + "\n",
  );

  return 0;
}
