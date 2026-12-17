// What this machine has installed, for a bootstrap that runs the project on it
// (no sandbox): the version of each runtime against the one the project
// states, and the programs its commands call that are not here at all. A
// project that passes in a sandbox can fail on a host with the wrong JDK or no
// Maven, and the failure then says nothing about the project.

import { runShell, type ShellRun } from "../evidence/command-gate.ts";
import { toolsOf } from "../config/checks.ts";
import type { Recipe, RecipeToolchain } from "./recipe.ts";

type Runtime = RecipeToolchain["name"];

/** The version each runtime reports on this machine, or null when it is not installed. */
export type HostRuntimes = Readonly<Partial<Record<Runtime, string | null>>>;

export interface HostToolchain {
  readonly runtimes: HostRuntimes;
  /** Programs the recipe's commands call that this machine does not have. */
  readonly missing: readonly string[];
}

// One bounded probe per tool: `--version` answers at once, and a hung one must not hold the proof.
const PROBE_TIMEOUT_MS = 10_000;

// stderr is merged by the shell, since a JDK prints its version there.
const VERSION_COMMANDS: Readonly<Record<Runtime, string>> = {
  node: "node --version 2>&1",
  python: "python3 --version 2>&1",
  go: "go version 2>&1",
  java: "java -version 2>&1",
  ruby: "ruby --version 2>&1",
  dotnet: "dotnet --version 2>&1",
  rust: "rustc --version 2>&1",
  php: "php --version 2>&1",
};

// The programs a command names that a host must have installed for the project to build; the project's own scripts and Python's venv tools are not among them.
const HOST_PROGRAMS: ReadonlySet<string> = new Set(["mvn", "gradle", "bundle", "gem", "ruby", "python", "python3", "go", "node", "npm", "npx", "pnpm", "yarn", "cargo", "rustc", "java", "dotnet", "composer", "php"]);

/** The first dotted number in a tool's own version line: `go version go1.22.1`, `openjdk version "17.0.9"`, `v22.1.0`, `Python 3.12.1`. */
export function versionIn(output: string): string | null {
  const m = /(?<![\d.])(\d+(?:\.\d+){0,2})/.exec(output.split("\n").find((l) => /\d/.test(l)) ?? "");
  return m ? m[1]! : null;
}

/** A version as comparable parts; Java's `1.8` is 8. */
function parts(version: string, runtime: Runtime): number[] {
  const p = version.split(".").map(Number);
  return runtime === "java" && p[0] === 1 && p.length > 1 ? p.slice(1) : p;
}

/** Files that pin one exact version rather than a minimum: a machine on a different one is not what the project was written on. */
const EXACT_PIN = /(^|\/)(\.nvmrc|\.node-version|\.ruby-version|\.python-version|\.tool-versions|\.sdkmanrc|mise\.toml)$/;

export type ToolchainVerdict = "ok" | "older" | "differs";

/** How the machine's version stands against the stated one, compared on as many parts as the project states (max two): older is a mismatch, a different exact pin is a lesser one, a newer minimum is fine. */
export function compareVersions(runtime: Runtime, host: string, stated: RecipeToolchain): ToolchainVerdict {
  const want = parts(stated.version, runtime).slice(0, 2);
  const have = parts(host, runtime);
  for (let i = 0; i < want.length; i += 1) {
    const h = have[i] ?? 0;
    if (h < want[i]!) return "older";
    if (h > want[i]!) return stated.source !== undefined && EXACT_PIN.test(stated.source) ? "differs" : "ok";
  }
  return "ok";
}

/** The programs the recipe's commands call, of the ones a host must have. */
export function programsOf(recipe: Recipe): string[] {
  const runs = recipe.workspaces.flatMap((w) => [w.install?.run, w.build?.run, w.test?.run].filter((r): r is string => r !== undefined));
  return [...new Set(runs.flatMap((r) => toolsOf(r)).filter((t) => HOST_PROGRAMS.has(t)))].sort();
}

/** Probes this machine for the runtimes the recipe states and the programs its commands call. */
export async function detectHostToolchain(recipe: Recipe, exec: (command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv) => Promise<ShellRun> = runShell, env: NodeJS.ProcessEnv = process.env): Promise<HostToolchain> {
  const cwd = process.cwd();
  const runtimes: Partial<Record<Runtime, string | null>> = {};
  for (const t of recipe.toolchains) {
    const r = await exec(VERSION_COMMANDS[t.name], cwd, PROBE_TIMEOUT_MS, env);
    runtimes[t.name] = r.exitCode === 0 ? versionIn(r.output) : null;
  }
  const missing: string[] = [];
  for (const program of programsOf(recipe)) {
    // `command -v` is a shell builtin: it names the program, not its version, so a tool that prints nothing is still found.
    const r = await exec(`command -v ${program} >/dev/null 2>&1`, cwd, PROBE_TIMEOUT_MS, env);
    if (r.exitCode !== 0) missing.push(program);
  }
  return { runtimes, missing };
}
