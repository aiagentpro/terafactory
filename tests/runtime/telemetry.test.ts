import { describe, it, beforeEach } from "node:test";
import { strict as assert } from "node:assert";

// Each test group gets a clean module state by re-importing via a cache-bust
// workaround. Since node:test runs all tests in the same process and the
// module-level buffer is shared, we call flushSpans() in beforeEach to drain
// any leftover state from prior tests.
import { tracer, flushSpans } from "../../cli/src/runtime/telemetry.ts";

describe("telemetry — startSpan", () => {
  beforeEach(() => { flushSpans(); });

  it("creates a span with the correct name", () => {
    const span = tracer.startSpan("test.span");
    assert.equal(span.name, "test.span");
  });

  it("creates a span with the provided attributes", () => {
    const span = tracer.startSpan("test.span", { workflow: "plan", phase_number: 1, needs_llm: true });
    assert.equal(span.attributes["workflow"], "plan");
    assert.equal(span.attributes["phase_number"], 1);
    assert.equal(span.attributes["needs_llm"], true);
  });

  it("sets startTime to approximately now", () => {
    const before = Date.now();
    const span = tracer.startSpan("timed.span");
    const after = Date.now();
    assert.ok(span.startTime >= before, "startTime must be >= before");
    assert.ok(span.startTime <= after, "startTime must be <= after");
  });

  it("initialises status to unset", () => {
    const span = tracer.startSpan("status.span");
    assert.equal(span.status, "unset");
  });

  it("assigns a spanId with 8 hex characters", () => {
    const span = tracer.startSpan("id.span");
    assert.match(span.spanId, /^[0-9a-f]{8}$/, "spanId must be 8 lowercase hex chars");
  });

  it("uses TERA_TRACE_ID env var as traceId when no parent is provided", () => {
    const old = process.env["TERA_TRACE_ID"];
    process.env["TERA_TRACE_ID"] = "env-trace-001";
    try {
      const span = tracer.startSpan("env.span");
      assert.equal(span.traceId, "env-trace-001");
    } finally {
      if (old === undefined) delete process.env["TERA_TRACE_ID"];
      else process.env["TERA_TRACE_ID"] = old;
    }
  });

  it("uses parent traceId when parent context is provided", () => {
    const parent = tracer.makeSpanContext("parent-trace", "parent-span");
    const span = tracer.startSpan("child.span", {}, parent);
    assert.equal(span.traceId, "parent-trace");
    assert.equal(span.parentSpanId, "parent-span");
  });
});

describe("telemetry — endSpan", () => {
  beforeEach(() => { flushSpans(); });

  it("sets endTime on the span", () => {
    const span = tracer.startSpan("end.span");
    const before = Date.now();
    tracer.endSpan(span, "ok");
    const after = Date.now();
    assert.ok(span.endTime !== undefined, "endTime must be set");
    assert.ok((span.endTime ?? 0) >= before);
    assert.ok((span.endTime ?? 0) <= after);
  });

  it("sets status to ok", () => {
    const span = tracer.startSpan("ok.span");
    tracer.endSpan(span, "ok");
    assert.equal(span.status, "ok");
  });

  it("sets status to error and records error message", () => {
    const span = tracer.startSpan("error.span");
    tracer.endSpan(span, "error", "something_went_wrong");
    assert.equal(span.status, "error");
    assert.equal(span.error, "something_went_wrong");
  });

  it("defaults status to ok when no status argument is passed", () => {
    const span = tracer.startSpan("default.span");
    tracer.endSpan(span);
    assert.equal(span.status, "ok");
  });
});

describe("telemetry — flushSpans", () => {
  beforeEach(() => { flushSpans(); });

  it("returns only completed spans (endTime set)", () => {
    const completed = tracer.startSpan("completed.span");
    const inflight = tracer.startSpan("inflight.span");
    tracer.endSpan(completed, "ok");
    void inflight; // intentionally not ended

    const flushed = flushSpans();
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]!.name, "completed.span");
  });

  it("clears completed spans from the buffer after flush", () => {
    const span = tracer.startSpan("clear.span");
    tracer.endSpan(span, "ok");

    const first = flushSpans();
    assert.equal(first.length, 1);

    // Second flush must return empty — spans were cleared.
    const second = flushSpans();
    assert.equal(second.length, 0);
  });

  it("leaves in-flight spans in the buffer", () => {
    const inflight = tracer.startSpan("still-running.span");
    void inflight;

    flushSpans();

    // End the span now — it should appear on the next flush.
    tracer.endSpan(inflight, "ok");
    const flushed = flushSpans();
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]!.name, "still-running.span");
  });
});

describe("telemetry — parent-child relationship", () => {
  beforeEach(() => { flushSpans(); });

  it("child span carries parentSpanId from parent context", () => {
    const parent = tracer.startSpan("parent.span");
    const parentCtx = tracer.makeSpanContext(parent.traceId, parent.spanId);
    const child = tracer.startSpan("child.span", {}, parentCtx);

    assert.equal(child.parentSpanId, parent.spanId);
    assert.equal(child.traceId, parent.traceId);
  });

  it("multiple children share the same traceId as the parent", () => {
    const parent = tracer.startSpan("root.span");
    const parentCtx = tracer.makeSpanContext(parent.traceId, parent.spanId);
    const childA = tracer.startSpan("child.a", {}, parentCtx);
    const childB = tracer.startSpan("child.b", {}, parentCtx);

    assert.equal(childA.traceId, parent.traceId);
    assert.equal(childB.traceId, parent.traceId);
    assert.equal(childA.parentSpanId, parent.spanId);
    assert.equal(childB.parentSpanId, parent.spanId);
  });

  it("all spans appear in flushSpans after being ended", () => {
    const parent = tracer.startSpan("flush-parent.span");
    const parentCtx = tracer.makeSpanContext(parent.traceId, parent.spanId);
    const child = tracer.startSpan("flush-child.span", {}, parentCtx);

    tracer.endSpan(parent, "ok");
    tracer.endSpan(child, "ok");

    const flushed = flushSpans();
    assert.equal(flushed.length, 2);
    const names = flushed.map((s) => s.name).sort();
    assert.deepEqual(names, ["flush-child.span", "flush-parent.span"]);
  });
});

describe("telemetry — getActiveTrace", () => {
  it("returns TERA_TRACE_ID env var when set", () => {
    const old = process.env["TERA_TRACE_ID"];
    process.env["TERA_TRACE_ID"] = "active-trace-42";
    try {
      assert.equal(tracer.getActiveTrace(), "active-trace-42");
    } finally {
      if (old === undefined) delete process.env["TERA_TRACE_ID"];
      else process.env["TERA_TRACE_ID"] = old;
    }
  });

  it("returns undefined when TERA_TRACE_ID is not set", () => {
    const old = process.env["TERA_TRACE_ID"];
    delete process.env["TERA_TRACE_ID"];
    try {
      assert.equal(tracer.getActiveTrace(), undefined);
    } finally {
      if (old !== undefined) process.env["TERA_TRACE_ID"] = old;
    }
  });
});

describe("telemetry — makeSpanContext", () => {
  it("creates a SpanContext with the given traceId and spanId", () => {
    const ctx = tracer.makeSpanContext("t-001", "s-abc");
    assert.equal(ctx.traceId, "t-001");
    assert.equal(ctx.spanId, "s-abc");
  });
});
