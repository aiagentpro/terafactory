// Flush completed spans to the configured observability adapter at workflow end.
// The adapter script is invoked once per span via tera_observability_flush_span.
// If the adapter is none or returns non-zero, a warning is emitted but no error
// is thrown — telemetry failure must never block workflow outcome.

import { spawnSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { flushSpans, type Span } from "./telemetry.ts";
import { redactDeep } from "../harness/redaction.ts";

/**
 * Export all completed spans to the configured observability adapter.
 *
 * @param adapterPath - Absolute path to the observability adapter shell script
 *                      (e.g. factory/adapters/observability/langfuse.sh).
 *                      Pass the none.sh path to make this a no-op.
 */
export async function exportSpans(adapterPath: string): Promise<void> {
  const spans = flushSpans();
  if (spans.length === 0) return;

  for (const span of spans) {
    const spanJson = JSON.stringify(redactDeep(buildSpanPayload(span)));
    const tmp = join(tmpdir(), `tera-span-${randomBytes(4).toString("hex")}.json`);
    try {
      writeFileSync(tmp, spanJson, "utf8");
      const result = spawnSync("bash", [adapterPath, "tera_observability_flush_span", spanJson], {
        encoding: "utf8",
        timeout: 10_000,
      });
      if (result.status !== 0) {
        process.stderr.write(
          `[telemetry] flush_span non-zero exit (${result.status ?? "unknown"}): ${result.stderr ?? ""}\n`,
        );
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[telemetry] exportSpans failed: ${msg}\n`);
    } finally {
      try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    }
  }
}

function buildSpanPayload(span: Span): Record<string, unknown> {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    startTime: new Date(span.startTime).toISOString(),
    ...(span.endTime !== undefined ? { endTime: new Date(span.endTime).toISOString() } : {}),
    durationMs: span.endTime !== undefined ? span.endTime - span.startTime : undefined,
    status: span.status,
    attributes: span.attributes,
    ...(span.error ? { error: span.error } : {}),
  };
}
