// `terafactory stop`, `terafactory recover` and `terafactory add`: the
// closed action set from a terminal (design.md §8.5, FR-FLOOR-04). The same
// services the floor's action routes call, so both surfaces refuse the same
// things for the same reasons. The person at the terminal acts as an
// operator: they already hold the repository the runtime state lives in.

import { userInfo } from "node:os";
import { loadConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { ControlError, addWorkNow, recoverNow, resumeLineNow, stopLineNow, stopUnitNow } from "../services/control.ts";
import { floorControls } from "../services/control-context.ts";
import type { Identity } from "../floor/auth.ts";
import type { RecoveryAction } from "../types/generated/vocabulary.ts";

export const RECOVERY_ACTIONS: readonly RecoveryAction[] = ["resume", "repair_environment", "correct_input", "change_policy", "supersede_revision"];

export const STOP_HELP = `terafactory stop — stop one unit, or the whole line

Usage:
  terafactory stop <unit> [--reason "<text>"]
  terafactory stop --line [--reason "<text>"]

A stopped unit halts with operator_stop; its agent is ended within a second.
Resume it with \`terafactory recover <unit> resume\`, or every unit a person
stopped with \`terafactory recover --line\`.
`;

export const RECOVER_HELP = `terafactory recover — take the recovery a stop names

Usage:
  terafactory recover <unit> <action> [--commit <sha>]
  terafactory recover --line

<action> is one the unit's HALT names: ${RECOVERY_ACTIONS.join(", ")}.
Each checks that the change it needs has happened first (a new policy, an
edited ticket, a passing doctor, a new revision's --commit) and refuses
with the reason otherwise. --line resumes every unit a person stopped.
`;

export const ADD_HELP = `terafactory add — add work to kanban.md

Usage:
  terafactory add "<what to build>"

Appends a card under the first active state, where the line picks it up.
With a networked tracker, assign the issue to terafactory there instead.
`;

/** The person at the terminal: an operator, since they hold the repository the runtime state lives in. */
export function cliIdentity(): Identity {
  return { id: `cli:${userInfo().username}`, roles: ["engineering_lead"], provider: "local" };
}

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function refused(e: unknown): number {
  if (!(e instanceof ControlError)) throw e;
  process.stderr.write(`${e.failure_mode}: ${e.message}\n`);
  return 1;
}

export function runStopCommand(args: readonly string[], root = process.cwd()): number {
  if (args.includes("--help") || args.includes("-h")) return process.stdout.write(STOP_HELP), 0;
  const reason = flag(args, "--reason") ?? `stopped from the terminal by ${cliIdentity().id}`;
  const unit = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--reason");
  if (!args.includes("--line") && !unit) return process.stderr.write(STOP_HELP), 2;
  try {
    const stopped = args.includes("--line") ? stopLineNow(root, cliIdentity(), reason) : (stopUnitNow(root, unit!, cliIdentity(), reason), [unit!]);
    process.stdout.write(`Stopped ${stopped.join(", ")}.\n`);
    return 0;
  } catch (e) {
    return refused(e);
  }
}

export async function runRecoverCommand(args: readonly string[], root = process.cwd()): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) return process.stdout.write(RECOVER_HELP), 0;
  try {
    if (args.includes("--line")) {
      process.stdout.write(`Resumed ${resumeLineNow(root, cliIdentity()).join(", ")}.\n`);
      return 0;
    }
    const [unit, action] = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--commit");
    if (!unit || !RECOVERY_ACTIONS.includes(action as RecoveryAction)) return process.stderr.write(RECOVER_HELP), 2;
    const controls = floorControls(root, await loadConfig(root, terafactoryRoot()));
    if (!controls) {
      process.stderr.write("recover needs WORKFLOW.md in this directory: the checks read the tracker it names.\n");
      return 2;
    }
    const effect = await recoverNow(root, unit, action as RecoveryAction, cliIdentity(), controls.deps, flag(args, "--commit"));
    process.stdout.write(`${unit}: ${effect}.\n`);
    return 0;
  } catch (e) {
    return refused(e);
  }
}

export async function runAddCommand(args: readonly string[], root = process.cwd()): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) return process.stdout.write(ADD_HELP), args.length === 0 ? 2 : 0;
  const controls = floorControls(root, await loadConfig(root, terafactoryRoot()));
  if (!controls) {
    process.stderr.write("add needs WORKFLOW.md in this directory: it names the kanban file and its active state.\n");
    return 2;
  }
  const t = controls.tracker;
  try {
    const key = addWorkNow(root, cliIdentity(), { title: args.join(" "), trackerKind: t.kind, kanbanPath: t.kanbanPath, activeState: t.activeState, keyPrefix: t.keyPrefix, ...(t.assignee ? { assignee: t.assignee } : {}), ...(controls.policyDigest ? { policyDigest: controls.policyDigest } : {}) });
    process.stdout.write(`Added ${key}. The line picks it up on its next poll.\n`);
    return 0;
  } catch (e) {
    return refused(e);
  }
}
