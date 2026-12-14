// `terafactory status` — report the factory's runtime state from
// .terafactory/runtime/ without any model involvement. The floor section
// is the read model's projection, the same fold the board,
// API and export use; the halt log section reads the chained halt entries.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { terafactoryRoot } from "../adapters/loader.ts";
import { noProjectChecks } from "../config/checks.ts";
import { loadConfig } from "../config/config-loader.ts";
import { haltLogDir } from "../runtime/runtime-state.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";

export interface HaltEntry {
  readonly haltId: string;
  readonly unitId: string;
  readonly failureMode: string;
  readonly timestamp: string;
}

export interface StatusResult {
  readonly floor: FactoryState;
  readonly recentHalts: readonly HaltEntry[];
}

const RECENT_HALTS = 10;

/** `now` is the projection clock; the CLI passes the wall clock, tests a fixed one. */
export function readStatus(consumerRoot: string, now: Date = new Date()): StatusResult {
  const floor = projectFactoryState(loadFactoryEvents(consumerRoot), { now });
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return { floor, recentHalts: [] };

  const halts: HaltEntry[] = [];
  const entries = readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .reverse()
    .slice(0, RECENT_HALTS);
  for (const f of entries) {
    try {
      const parsed = parseYaml(readFileSync(join(dir, f), "utf8")) as {
        halt_id?: string;
        failure_mode?: string;
        timestamp?: string;
        context?: { unit_id?: string };
      };
      halts.push({
        haltId: parsed.halt_id ?? f.replace(/\.yaml$/, ""),
        // The loop and the floor record the unit in the entry's context (audit/halt-log-writer.ts callers).
        unitId: parsed.context?.unit_id ?? "unknown",
        failureMode: parsed.failure_mode ?? "unknown",
        timestamp: parsed.timestamp ?? "",
      });
    } catch {
      // Corrupted halt entry — skipped here; `doctor` reports chain breaks.
    }
  }
  return { floor, recentHalts: halts };
}

function formatFloor(floor: FactoryState): string[] {
  const units = Object.values(floor.units);
  if (units.length === 0) return ["Floor: no units yet", ""];
  const lines = [`Floor: ${units.length} unit${units.length === 1 ? "" : "s"}, last event ${floor.projection.last_event_id}`];
  for (const [station, w] of Object.entries(floor.wip)) {
    const halted = units.filter((u) => u.state === "halted" && u.station === station).length;
    if (w.active === 0 && halted === 0) continue;
    const limit = w.limit === null ? "" : ` / ${w.limit}`;
    lines.push(`  ${station.padEnd(10)} ${w.active}${limit}${halted > 0 ? `  (${halted} stopped)` : ""}`);
  }
  const t = floor.throughput;
  lines.push(`  Certified in the last 24 h: ${t.certified_per_day}, cost per certified change: $${t.cost_per_certified_change_usd.toFixed(2)}`);
  lines.push("");
  return lines;
}

/** The notice `status` adds for a project that requires no check of its own; null when its config cannot be read, which doctor reports. */
export async function checksNotice(consumerRoot: string): Promise<string | null> {
  try {
    const notice = noProjectChecks(await loadConfig(consumerRoot, terafactoryRoot()));
    return notice ? `Checks: ${notice.line}\n  To fix: ${notice.fix}\n` : null;
  } catch {
    // An unreadable config is doctor's to report; status still shows the floor.
    return null;
  }
}

export function formatStatus(result: StatusResult, notice: string | null = null): string {
  const lines: string[] = [...formatFloor(result.floor)];
  if (notice) lines.push(notice);
  if (result.recentHalts.length === 0) {
    lines.push("Recent halts: (none)");
  } else {
    lines.push("Recent halts:");
    for (const h of result.recentHalts) {
      lines.push(`  ${h.timestamp || "?"}  ${h.unitId}  ${h.failureMode}  (${h.haltId})`);
    }
    lines.push("", "Take the recovery a stop names: terafactory recover <unit> <resume|repair_environment|correct_input|change_policy|supersede>", "or open the floor (terafactory floor), where each stopped unit shows its one recovery.");
  }
  lines.push("");
  return lines.join("\n");
}
