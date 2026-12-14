// Opt-in telemetry sharing (FR-ROUTE-02, FR-REG-06, ADR-059,
// design.md §11.8). With `telemetry.share: true` the repository's outcome
// telemetry leaves only as the aggregate contract
// (factory/schema/contracts/telemetry.schema.yaml): per ticket class and
// agent, counts and rates — never code, prompts, transcripts, file names or
// identities. Class names leave only when policy lists them, statistics over
// too few units never leave, the endpoint must be HTTPS and in an allowed
// region, and every export is validated against the contract before it is
// sent and kept in the repository exactly as sent.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { TelemetryConfig } from "../config/config-loader.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { AggregateTelemetryExport } from "../types/generated/telemetry.ts";
import { DEFAULT_TICKET_CLASS } from "./ticket-class.ts";
import { computeTelemetry, type TelemetryWindow } from "./telemetry.ts";

/** The class every unlisted ticket class is shared as. */
export const OTHER_CLASS = "other";
// Sending one small JSON document; ten seconds covers a slow endpoint without holding a pass.
const SEND_TIMEOUT_MS = 10_000;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type ShareFailure = "telemetry.share_off" | "telemetry.no_endpoint" | "telemetry.endpoint_insecure" | "telemetry.region_not_allowed" | "telemetry.export_invalid" | "telemetry.send_failed";

export class TelemetryShareError extends Error {
  constructor(readonly failure_mode: ShareFailure, message: string) {
    super(message);
    this.name = "TelemetryShareError";
  }
}

/**
 * The aggregate export for `window`: class names outside `share_classes`
 * (and `default`) become `other`, statistics under `min_sample_size` are
 * dropped, and only the contract's fields are kept. Throws
 * TelemetryShareError(telemetry.export_invalid) if it would not validate.
 */
export function buildTelemetryExport(consumerRoot: string, policy: TelemetryConfig, window: TelemetryWindow): AggregateTelemetryExport {
  const shareable = new Set([DEFAULT_TICKET_CLASS, ...policy.share_classes]);
  const t = computeTelemetry(consumerRoot, window, { classOf: (c) => (shareable.has(c) ? c : OTHER_CLASS) });
  const doc: AggregateTelemetryExport = {
    schema_version: 1,
    window: { since: t.window.since, until: t.window.until },
    // A statistic with no unit of the agent's own (all platform halts) says nothing to share.
    statistics: t.statistics.filter((s) => s.sample_size >= Math.max(1, policy.min_sample_size)).map((s) => ({
      ticket_class: s.ticket_class, agent: s.agent, sample_size: s.sample_size, pass_rate: s.pass_rate, mean_attempts: s.mean_attempts, cost_per_certified_usd: s.cost_per_certified_usd,
    })),
  };
  const check = contractValidator().check("telemetry.schema.yaml", doc);
  if (!check.ok) throw new TelemetryShareError("telemetry.export_invalid", `the export does not match telemetry.schema.yaml: ${describeContractErrors(check.errors)}`);
  return doc;
}

/** Where the export may go, or why nothing may leave. */
export function shareDestination(policy: TelemetryConfig): URL {
  if (!policy.share) throw new TelemetryShareError("telemetry.share_off", "telemetry.share is false: outcome telemetry stays in this repository");
  if (!policy.endpoint) throw new TelemetryShareError("telemetry.no_endpoint", "telemetry.share is true but telemetry.endpoint is not set");
  const url = new URL(policy.endpoint);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) throw new TelemetryShareError("telemetry.endpoint_insecure", `telemetry.endpoint must be https, not ${url.protocol}`);
  if (policy.allowed_regions && (!policy.region || !policy.allowed_regions.includes(policy.region))) {
    throw new TelemetryShareError("telemetry.region_not_allowed", `telemetry.region ${policy.region ?? "(unset)"} is not one of telemetry.allowed_regions (${policy.allowed_regions.join(", ")})`);
  }
  return url;
}

/**
 * Sends the export for `window` and keeps a copy of exactly what was sent
 * under `.terafactory/telemetry/shared/`. Throws TelemetryShareError; nothing
 * is sent when the destination or the export is refused.
 */
export async function shareTelemetry(consumerRoot: string, policy: TelemetryConfig, window: TelemetryWindow, send: typeof fetch = fetch): Promise<{ readonly sent: AggregateTelemetryExport; readonly path: string }> {
  const url = shareDestination(policy);
  const sent = buildTelemetryExport(consumerRoot, policy, window);
  const body = JSON.stringify(sent);
  let response: Response;
  try {
    response = await send(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  } catch (err) {
    throw new TelemetryShareError("telemetry.send_failed", `sending to ${url.host} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) throw new TelemetryShareError("telemetry.send_failed", `${url.host} answered ${response.status}`);
  const dir = join(consumerRoot, ".terafactory", "telemetry", "shared");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sent.window.until.replace(/[:.]/g, "-")}.json`);
  atomicWriteFileSync(path, body + "\n");
  return { sent, path };
}
