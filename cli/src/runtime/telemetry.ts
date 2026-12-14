// Minimal OTel-compatible span tracking. No external SDK — keeps the
// package lean. Backends (Langfuse, stdout-json) are wired via the
// observability adapter at flush time.

import { randomBytes } from "node:crypto";

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTime: number; // Date.now()
  endTime?: number;
  status: "ok" | "error" | "unset";
  attributes: Record<string, string | number | boolean>;
  error?: string;
}

export interface SpanContext {
  traceId: string;
  spanId: string;
}

// Module-level buffer: spanId → Span. Holds in-flight and completed spans
// until flushSpans() drains it.
const _buffer = new Map<string, Span>();

function generateSpanId(): string {
  return randomBytes(4).toString("hex");
}

export const tracer = {
  startSpan(
    name: string,
    attributes?: Record<string, string | number | boolean>,
    parent?: SpanContext,
  ): Span {
    const span: Span = {
      traceId: parent?.traceId ?? (process.env["TERA_TRACE_ID"] ?? generateSpanId()),
      spanId: generateSpanId(),
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      name,
      startTime: Date.now(),
      status: "unset",
      attributes: attributes ?? {},
    };
    _buffer.set(span.spanId, span);
    return span;
  },

  endSpan(span: Span, status?: "ok" | "error", error?: string): void {
    const recorded = _buffer.get(span.spanId);
    if (!recorded) return;
    recorded.endTime = Date.now();
    recorded.status = status ?? "ok";
    if (error !== undefined) recorded.error = error;
  },

  flushSpans(): Span[] {
    const completed: Span[] = [];
    for (const [id, span] of _buffer) {
      if (span.endTime !== undefined) {
        completed.push(span);
        _buffer.delete(id);
      }
    }
    return completed;
  },

  getActiveTrace(): string | undefined {
    return process.env["TERA_TRACE_ID"];
  },

  makeSpanContext(traceId: string, spanId: string): SpanContext {
    return { traceId, spanId };
  },
};

// Convenience re-export so callers can import flushSpans directly without
// going through the tracer object (used by otel-exporter and tests).
export function flushSpans(): Span[] {
  return tracer.flushSpans();
}
