// Whether an agent can work on this machine before a unit is given to it
//: its CLI is installed, and it is signed in, as the agent itself
// reports. Checked with the vendors' own read-only commands; terafactory
// never signs anyone in. An agent not ready is refused at Settings with what
// to do, instead of halting agent_limit on its first unit.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { credentialKindInEnv } from "./agent-credentials.ts";

export interface AgentReadiness {
  readonly agent: string;
  readonly installed: boolean;
  readonly version?: string;
  /** true or false as the agent reports it; undefined when it has no way to say. */
  readonly signedIn?: boolean;
  readonly ready: boolean;
  /** What to do when it is not ready, in the vendor's own commands. */
  readonly fix?: string;
  /** The one command `fix` names, alone, for a person to copy and run. */
  readonly fix_command?: string;
  /** On a server, whether the company saved this agent's credential: what its sessions run on there, not a sign-in. */
  readonly credential?: "saved" | "missing";
  /** Ready with no sign-in (and, on a server, no credential saved): what its sessions run on instead, by name, never a value. */
  readonly runs_on?: string;
}

// A version or status command answers in well under this; a hung CLI is not ready.
const PROBE_TIMEOUT_MS = 15_000;

/** A vendor command and how to say it: "<say>: <command><after>". */
interface Step {
  readonly say: string;
  readonly command: string;
  readonly after?: string;
}

interface Probe {
  readonly bin: string;
  readonly install: Step;
  readonly status?: readonly string[];
  readonly signedIn?: (stdout: string, exitCode: number) => boolean;
  readonly signIn?: Step;
  /** Where the vendor's installer puts the CLI when it is not on PATH: an env var naming the install dir, else this dir under home. */
  readonly installDir?: { readonly env: string; readonly home: string };
  /** What it runs on with no key of the company's, when it can. */
  readonly keyless?: string;
}

/** The vendors' own commands for the agents terafactory runs (their runner clients live beside this file). */
const PROBES: Readonly<Record<string, Probe>> = {
  "claude-code": {
    bin: "claude", install: { say: "Install Claude Code", command: "npm install -g @anthropic-ai/claude-code" },
    status: ["auth", "status"], signedIn: (out) => /"loggedIn"\s*:\s*true/.test(out), signIn: { say: "Sign in", command: "claude auth login" },
  },
  codex: {
    bin: "codex", install: { say: "Install Codex", command: "npm install -g @openai/codex" },
    status: ["login", "status"], signedIn: (out, code) => code === 0 && /logged in/i.test(out), signIn: { say: "Sign in", command: "codex login" },
  },
  // OpenCode needs no sign-in of its own: its free models run without one, and a provider key in the environment or `opencode auth login` adds others.
  opencode: {
    bin: "opencode", install: { say: "Install OpenCode", command: "npm install -g opencode-ai" }, signIn: { say: "Add a provider", command: "opencode auth login" },
    keyless: "its free models, with no key; save a provider's key under Connections for others",
  },
  // Kimi Code lists no provider until its account (or an API key) is signed in.
  "kimi-code": {
    bin: "kimi", install: { say: "Install Kimi Code", command: "curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash", after: ", then put ~/.kimi-code/bin on PATH" },
    status: ["provider", "list"], signedIn: (out, code) => code === 0 && !/no providers configured/i.test(out), signIn: { say: "Sign in", command: "kimi login" },
    installDir: { env: "KIMI_INSTALL_DIR", home: ".kimi-code" },
  },
};

/** Finds a program on PATH; the default for agentBinary. */
const onPath = (bin: string): boolean => spawnSync("sh", ["-c", `command -v ${bin}`], { timeout: PROBE_TIMEOUT_MS }).status === 0;

/**
 * The agent's CLI as a command can name it: its bare name when it is on
 * PATH, else where the vendor's installer put it (Kimi Code's installer
 * leaves ~/.kimi-code/bin off PATH until the shell reloads, and a floor
 * started from elsewhere never sees the profile), else its bare name.
 */
export function agentBinary(agent: string, env: NodeJS.ProcessEnv = process.env, found: (bin: string) => boolean = onPath, exists: (path: string) => boolean = existsSync): string | undefined {
  const probe = PROBES[agent];
  if (!probe) return undefined;
  if (found(probe.bin) || !probe.installDir) return probe.bin;
  const installed = join(env[probe.installDir.env] ?? join(env["HOME"] ?? homedir(), probe.installDir.home), "bin", probe.bin);
  return exists(installed) ? installed : probe.bin;
}

const said = (step: Step): string => `${step.say}: ${step.command}${step.after ?? ""}`;
const fixOf = (step: Step) => ({ fix: said(step), fix_command: step.command });

/** What the agent runs on with no key of the company's; undefined for one that needs a key. */
export const keylessOf = (agent: string): string | undefined => PROBES[agent]?.keyless;

/** How to sign an agent in, in its vendor's own command; undefined for an agent terafactory does not know. */
export const signInHint = (agent: string): string | undefined => {
  const step = PROBES[agent]?.signIn;
  return step ? said(step) : undefined;
};

/** The vendor's read-only sign-in check as a person would type it; undefined for an agent with none. */
export const agentSignInCheck = (agent: string): string | undefined => {
  const probe = PROBES[agent];
  return probe?.status ? `${probe.bin} ${probe.status.join(" ")}` : undefined;
};

export type Run = (bin: string, args: readonly string[]) => { readonly status: number | null; readonly stdout: string };
const run: Run = (bin, args) => {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
  return { status: r.error ? null : r.status, stdout: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};

/** Whether the agent's CLI is on this machine, and its version; undefined for an agent terafactory has no probe for. */
export function agentInstalled(agent: string, exec: Run = run, locate: (agent: string) => string | undefined = agentBinary): { readonly installed: boolean; readonly version?: string } | undefined {
  const probe = PROBES[agent];
  if (!probe) return undefined;
  const version = exec(locate(agent) ?? probe.bin, ["--version"]);
  return version.status !== 0 ? { installed: false } : { installed: true, version: version.stdout.trim().split("\n")[0]! };
}

/** One agent's readiness. An agent with no probe (an ACP agent configured by command) is reported, never guessed. */
export function agentReadiness(agent: string, exec: Run = run, locate: (agent: string) => string | undefined = agentBinary, env: NodeJS.ProcessEnv = process.env): AgentReadiness {
  if (agent === "none") return { agent, installed: true, signedIn: true, ready: true };
  const probe = PROBES[agent];
  if (!probe) return { agent, installed: false, ready: false, fix: `terafactory cannot check ${agent} here; it is checked when a unit starts` };
  const bin = locate(agent) ?? probe.bin;
  const version = exec(bin, ["--version"]);
  if (version.status !== 0) return { agent, installed: false, ready: false, ...fixOf(probe.install) };
  const installed = { agent, installed: true, version: version.stdout.trim().split("\n")[0]! };
  if (!probe.status || !probe.signedIn) return { ...installed, ready: true };
  const status = exec(bin, probe.status);
  const signedIn = status.status !== null && probe.signedIn(status.stdout, status.status);
  if (signedIn) return { ...installed, signedIn, ready: true };
  // An agent usable on a key or cloud account in the environment needs no sign-in; the vendor is not asked whether the key works.
  const kind = credentialKindInEnv(agent, env);
  if (kind) return { ...installed, signedIn, ready: true, runs_on: `${/^[AEIOU]/i.test(kind.label) ? "an" : "a"} ${kind.label} in the environment` };
  return { ...installed, signedIn, ready: false, ...fixOf(probe.signIn!) };
}
