// `terafactory telemetry [--days N] [--until T] [--json]` (FR-ROUTE-01): outcome
// telemetry for this repository by ticket class and agent over the last N
// days (default: routing.window_days), from its own provenance records and
// certificates. `share` sends the opt-in aggregate. Exit 0; 1 when
// the configuration cannot be read or sharing is refused; 64 usage.

import { loadConfig } from "../config/config-loader.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { computeTelemetry, telemetryWindow, type Telemetry } from "../routing/telemetry.ts";
import { buildTelemetryExport, shareTelemetry, TelemetryShareError } from "../routing/share.ts";

const USAGE = "usage: terafactory telemetry [share [--dry-run]] [--days N] [--until <ISO time>] [--json]\n";

export async function runTelemetryCommand(args: readonly string[], cwd: string = process.cwd(), now: () => Date = () => new Date()): Promise<number> {
  const i = args.indexOf("--days");
  const days = i >= 0 ? Number(args[i + 1]) : undefined;
  if (days !== undefined && (!Number.isInteger(days) || days < 1)) {
    process.stderr.write(USAGE);
    return 64;
  }
  const u = args.indexOf("--until");
  const until = u >= 0 ? new Date(args[u + 1] ?? "") : now();
  if (Number.isNaN(until.getTime())) {
    process.stderr.write(USAGE);
    return 64;
  }
  let windowDays: number;
  try {
    windowDays = days ?? (await loadConfig(cwd, terafactoryRoot())).routing.window_days;
  } catch (err) {
    process.stderr.write(`terafactory telemetry: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  // --until fixes the window's end, so an export can be compared with what the floor served.
  if (args[0] === "share") return share(cwd, telemetryWindow(until, windowDays), args.includes("--dry-run"));
  const t = computeTelemetry(cwd, telemetryWindow(until, windowDays));
  process.stdout.write(args.includes("--json") ? `${JSON.stringify(t, null, 2)}\n` : format(t));
  return 0;
}

// Priced dollars never read as reported; unreported ones are not shown as free.
const costWords = (s: Telemetry["statistics"][number]): string =>
  s.cost_per_certified_usd === null ? "none certified" : s.usd_source === null ? "not reported" : `$${s.cost_per_certified_usd.toFixed(2)}${s.usd_source === "rate_card" ? " priced" : ""}`;

function format(t: Telemetry): string {
  const head = `Outcomes ${t.window.since.slice(0, 10)} to ${t.window.until.slice(0, 10)}, from this repository's provenance records and certificates.\n`;
  if (t.statistics.length === 0) return `${head}No agent worked a unit in this window.\n`;
  const pct = (x: number): string => `${Math.round(x * 100)}%`;
  const rows = t.statistics.map((s) => [s.ticket_class, s.agent, String(s.sample_size), pct(s.pass_rate), pct(s.first_pass_rate), s.mean_attempts.toFixed(1), costWords(s), String(s.platform_halts)]);
  // Units stopped by a HALT the agent did not cause are counted apart from its own.
  const cols = [["class", "agent", "units", "certified", "first pass", "attempts", "cost per certified", "platform halts"], ...rows];
  const widths = cols[0]!.map((_, c) => Math.max(...cols.map((r) => r[c]!.length)));
  return head + cols.map((r) => r.map((v, c) => v.padEnd(widths[c]!)).join("  ").trimEnd()).join("\n") + "\n";
}

/**
 * `telemetry share`: the aggregate export, sent to telemetry.endpoint when
 * policy allows it. `--dry-run` prints exactly what would leave and
 * sends nothing. Exit 0 sent (or printed); 1 refused or failed, with why.
 */
async function share(cwd: string, window: ReturnType<typeof telemetryWindow>, dryRun: boolean): Promise<number> {
  try {
    const policy = (await loadConfig(cwd, terafactoryRoot())).telemetry;
    if (dryRun) {
      process.stdout.write(`${JSON.stringify(buildTelemetryExport(cwd, policy, window), null, 2)}\n`);
      return 0;
    }
    const { sent, path } = await shareTelemetry(cwd, policy, window);
    process.stdout.write(`Shared ${sent.statistics.length} statistic(s) for ${window.since.slice(0, 10)} to ${window.until.slice(0, 10)} with ${new URL(policy.endpoint!).host}; the copy sent is ${path}.\n`);
    return 0;
  } catch (err) {
    const mode = err instanceof TelemetryShareError ? `${err.failure_mode}: ` : "";
    process.stderr.write(`terafactory telemetry share: ${mode}${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
