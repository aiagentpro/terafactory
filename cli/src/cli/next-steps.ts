// What the CLI tells a person to do next: the real commands in the
// order they are used, and the one fact that makes a first run look broken, a
// project with no agent chosen.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/** `factory.harness` as the project's file says it; undefined when there is no readable file. */
export function configuredHarness(cwd: string): string | undefined {
  const path = join(cwd, "agentic.config.yaml");
  if (!existsSync(path)) return undefined;
  try {
    const factory = (parseYaml(readFileSync(path, "utf8")) as { factory?: { harness?: unknown } } | null)?.factory;
    return typeof factory?.harness === "string" ? factory.harness : "none";
  } catch {
    // A file that does not parse is doctor's to report, not this hint's.
    return undefined;
  }
}

export const NO_AGENT_LINE = "No agent is chosen (factory.harness is none), so tickets are read but nothing is built. Choose one in Settings on the floor, or set factory.harness to claude-code or codex.";

/** The steps after setup; choosing the agent is one only while none is chosen, so a project that has one is not told to again. */
export function nextStepsAfterSetup(agentChosen: boolean): string {
  const steps = [
    ...(agentChosen ? [] : ["Choose the agent: set factory.harness in agentic.config.yaml (claude-code or codex), or choose it in Settings on the floor. Until then nothing is built."]),
    "Sign the agent in with its own tool (claude auth login, or codex login).",
    "terafactory doctor        checks the setup and names what to fix",
    "terafactory floor         the floor, at http://127.0.0.1:7433; sign in as the person it lists",
    "terafactory run --once    one pass over the tracker's ready tickets",
  ];
  return ["Next:", ...steps.map((step, i) => `  ${i + 1}. ${step}`), ""].join("\n");
}

/** The command nearest `typed` among `known`, by edit distance, or undefined when none is near. */
export function nearestCommand(typed: string, known: readonly string[]): string | undefined {
  const distance = (a: string, b: string): number => {
    const row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0]!;
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const cur = row[j]!;
        row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
    }
    return row[b.length]!;
  };
  const scored = known.map((k) => [k, distance(typed.toLowerCase(), k)] as const).sort((x, y) => x[1] - y[1])[0];
  return scored && scored[1] <= 2 ? scored[0] : undefined;
}
