// The recovery each HALT names by default (ADR-042), read from the one
// place it is defined: the HALT tables in factory/guardrails.md §3. A code
// the tables do not list names no recovery, so nothing is offered that the
// guardrails do not allow.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { factoryDir } from "../adapters/loader.ts";
import type { RecoveryAction } from "../types/generated/vocabulary.ts";

const ACTIONS: ReadonlySet<string> = new Set(["resume", "repair_environment", "correct_input", "change_policy", "supersede_revision"]);

let table: ReadonlyMap<string, readonly RecoveryAction[]> | undefined;

/** Parses every `| \`code\` | raised when | \`action\` or \`action\` |` row of guardrails.md. */
export function recoveryTable(text: string = readFileSync(join(factoryDir(), "guardrails.md"), "utf8")): ReadonlyMap<string, readonly RecoveryAction[]> {
  const out = new Map<string, readonly RecoveryAction[]>();
  for (const line of text.split("\n")) {
    const m = /^\| `([a-z][a-z0-9_.]*)` \|.*\| ([^|]*) \|\s*$/.exec(line);
    if (!m) continue;
    const actions = [...m[2]!.matchAll(/`([a-z_]+)`/g)].map((a) => a[1]!).filter((a): a is RecoveryAction => ACTIONS.has(a));
    if (actions.length > 0) out.set(m[1]!, actions);
  }
  return out;
}

/** The recovery actions a HALT with `code` names; empty when the guardrails name none. */
export function defaultRecovery(code: string): readonly RecoveryAction[] {
  table ??= recoveryTable();
  return table.get(code) ?? [];
}

/**
 * The recoveries a recorded HALT offers: those it named when it was
 * recorded, and those factory/guardrails.md names for its code now, so a
 * halt recorded before a recovery was added to its row can take it.
 */
export function namedRecovery(code: string, recorded: readonly RecoveryAction[]): RecoveryAction[] {
  return [...new Set([...recorded, ...defaultRecovery(code)])];
}
