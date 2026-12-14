// Whether an inspector's hidden proofs are fair (the validity half of the
// benchmark, ACQA-12): a proof is only a test of the change if a correct
// change passes it. Run against a known-good solution, every proof that
// fails there is the inspector's defect, never the builder's. The benchmark
// measures false "done" through the judge; this measures the false rejection
// the judge cannot see, which is what spends a unit's attempts.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Inspection } from "./inspection.ts";

const PROOF_TIMEOUT_MS = 120_000;
const OBSERVED_MAX = 400;

export interface ProofVerdict {
  readonly ac_id: string;
  readonly file: string;
  /** `valid`: passes on the known-good solution. `invalid`: fails there, so no correct change can satisfy it. */
  readonly outcome: "valid" | "invalid";
  /** What the proof said when it failed, bounded. */
  readonly observed?: string;
}

export interface ProofValidity {
  readonly verdicts: readonly ProofVerdict[];
  /** The criteria whose proof fails on the known-good solution. */
  readonly invalid: readonly string[];
}

/**
 * Runs each of `inspection`'s proofs in `checkout`, a tree holding a correct
 * solution, with `command` (its `{file}` replaced by the proof's path).
 * Leaves `checkout` as it found it.
 */
export function proofsAgainstSolution(inspection: Inspection, checkout: string, command: readonly string[]): ProofValidity {
  if (inspection.kind !== "written") return { verdicts: [], invalid: [] };
  const verdicts: ProofVerdict[] = [];
  const env = { ...process.env };
  // A run started from inside node's own test runner would otherwise report to it rather than exit with its own status.
  delete env["NODE_TEST_CONTEXT"];
  for (const [ac_id, file] of Object.entries(inspection.tests)) {
    const source = join(inspection.filesDir, file);
    if (!existsSync(source)) continue;
    const dest = join(checkout, file);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(source, dest);
    try {
      const [program, ...args] = command.map((c) => c.replaceAll("{file}", file));
      const run = spawnSync(program!, args, { cwd: checkout, encoding: "utf8", timeout: PROOF_TIMEOUT_MS, env });
      const passed = run.status === 0;
      const output = `${run.stdout}${run.stderr}`.trim();
      verdicts.push({ ac_id, file, outcome: passed ? "valid" : "invalid", ...(passed ? {} : { observed: output.slice(-OBSERVED_MAX) }) });
    } finally {
      rmSync(dest, { force: true });
    }
  }
  return { verdicts, invalid: verdicts.filter((v) => v.outcome === "invalid").map((v) => v.ac_id) };
}
