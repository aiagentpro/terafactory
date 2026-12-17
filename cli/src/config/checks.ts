// Facts about a project's named checks (ADR-066) that more than one surface needs.

import type { LoadedConfig } from "./config-loader.ts";
import type { AgentModel, Station } from "./stations.ts";

export const COMMAND_GATE_PREFIX = "command.";

/** Said wherever a project requires no check of its own: what a certificate then proves, and the exact way to change it. */
export const NO_PROJECT_CHECKS = {
  line: "No project checks are required (certify.required_gates is empty): a certificate then proves only the inspector's tests for the ticket's criteria and the test-integrity check, not that the project builds, tests or lints.",
  fix: "Once the project has code, run `terafactory bootstrap run` (it proves what the project builds and tests and records a no_checks finding), then `terafactory bootstrap apply <finding id>`; or declare project.commands.<name> and add command.<name> to certify.required_gates in agentic.config.yaml.",
} as const;

/** The notice for a project that requires no check of its own, or null when it requires one. */
export function noProjectChecks(config: Pick<LoadedConfig, "certify">): typeof NO_PROJECT_CHECKS | null {
  return config.certify.required_gates.length === 0 ? NO_PROJECT_CHECKS : null;
}

/**
 * The gate a new acceptance criterion names by default: the first required
 * gate that reports each test, since only such a gate can prove a named test
 *: a check with a report, or a CI job whose report is uploaded
 * (certify.ci_reports, ADR-066 D7); else the first required check or CI
 * job; null with none.
 */
export function proofCheck(config: LoadedConfig): string | null {
  const required = config.certify.required_gates;
  const reports = (gate: string): boolean => {
    if (!gate.startsWith(COMMAND_GATE_PREFIX)) return Object.hasOwn(config.certify.ci_reports, gate);
    const name = gate.slice(COMMAND_GATE_PREFIX.length);
    return Object.hasOwn(config.project.commands, name) && config.project.commands[name]!.report !== undefined;
  };
  return required.find(reports) ?? required[0] ?? null;
}

// Words that start a shell line but are not a tool this machine must have installed.
const SHELL_WORDS: ReadonlySet<string> = new Set([
  "set", "export", "cd", "echo", "printf", "test", "[", "[[", "true", "false", "exit", "return", "if", "then", "else", "elif", "fi",
  "for", "while", "until", "do", "done", "case", "esac", "in", "source", ".", "eval", "exec", "local", "read", "shift", "trap",
  "unset", "wait", "command", "type", "builtin", "{", "}", "(", ")", "!", "time", "env", "sh", "bash",
]);

// Keywords a command can follow on the same line.
const CLAUSE_WORDS: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "time"]);

/**
 * The programs a check's shell script runs, in order of first use (
 * AC3): the first word of each command, after any leading VAR=value, not a
 * shell word, and not a path into the repository (`./scripts/x.sh` is the
 * project's own). Read from the script as written; nothing is guessed.
 */
export function toolsOf(run: string): string[] {
  const tools: string[] = [];
  for (const command of run.split(/\n|&&|\|\||;|\|/)) {
    const words = command.trim().split(/\s+/).filter((w) => w !== "");
    // A keyword that opens a clause (`then cargo test`) or an assignment (`FOO=1 npm ci`) comes before the program.
    while (words.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!) || CLAUSE_WORDS.has(words[0]!))) words.shift();
    const first = words[0];
    if (!first || first.startsWith("#") || SHELL_WORDS.has(first) || first.includes("/") || first.includes("$") || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(first)) continue;
    if (!tools.includes(first)) tools.push(first);
  }
  return tools;
}

/**
 * The model and reasoning effort `agent` is asked to run with for `station`
 *: the station's own, over factory.models for that agent; undefined
 * when policy names neither, so the agent's own default is used.
 */
export function modelFor(config: LoadedConfig, station: Station | undefined, agent: string): AgentModel | undefined {
  const policy = Object.hasOwn(config.factory.models, agent) ? config.factory.models[agent] : undefined;
  const asked: AgentModel = { ...policy, ...station?.model };
  return asked.model || asked.reasoning_effort ? asked : undefined;
}
