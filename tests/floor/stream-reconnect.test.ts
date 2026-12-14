// The floor's live stream outlives a server restart: the browser gives a
// stream up for good when a reply is refused (a 502 while the server comes
// back), so the client opens it again with backoff until a view arrives,
// and only then reads live again. A stream refused before any view is
// denied, not retried.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { RECONNECT_MAX_MS, RECONNECT_MIN_MS, subscribeFloor, type FloorFeed } from "../../floor-client/src/api.ts";

const CONNECTING = 0;
const CLOSED = 2;

class FakeSource {
  readyState = CONNECTING;
  closed = false;
  onerror: (() => void) | null = null;
  private onFloor: ((e: { data: string }) => void) | null = null;
  addEventListener(name: string, fn: (e: { data: string }) => void): void {
    if (name === "floor") this.onFloor = fn;
  }
  close(): void { this.closed = true; }
  view(id: string): void { this.onFloor?.({ data: JSON.stringify({ projection: { last_event_id: id } }) }); }
  fail(state: number): void { this.readyState = state; this.onerror?.(); }
}

function harness() {
  const sources: FakeSource[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const feeds: FloorFeed["kind"][] = [];
  const stop = subscribeFloor((f) => feeds.push(f.kind), {
    open: () => { const s = new FakeSource(); sources.push(s); return s as unknown as EventSource; },
    later: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return () => { t.cancelled = true; }; },
  });
  return { sources, timers, feeds, stop };
}

describe("the floor stream after the server restarts", () => {
  it("reopens a stream the browser closed, backing off until a view arrives, and reads live again", () => {
    const h = harness();
    h.sources[0]!.view("e1");
    assert.deepEqual(h.feeds, ["live"]);
    // The browser's own retry (still connecting): nothing to do but say so.
    h.sources[0]!.fail(CONNECTING);
    assert.deepEqual([h.feeds.at(-1), h.timers.length], ["reconnecting", 0]);
    // Refused outright: the browser is done with it, so the client reopens it.
    h.sources[0]!.fail(CLOSED);
    assert.ok(h.sources[0]!.closed);
    assert.deepEqual(h.timers.map((t) => t.ms), [RECONNECT_MIN_MS]);
    h.timers[0]!.fn();
    assert.equal(h.sources.length, 2);
    h.sources[1]!.fail(CLOSED);
    assert.deepEqual(h.timers.map((t) => t.ms), [RECONNECT_MIN_MS, RECONNECT_MIN_MS * 2], "doubled while no view came");
    h.timers[1]!.fn();
    h.sources[2]!.view("e2");
    assert.equal(h.feeds.at(-1), "live");
    h.sources[2]!.fail(CLOSED);
    assert.equal(h.timers.at(-1)!.ms, RECONNECT_MIN_MS, "a view resets the backoff");
    h.stop();
    assert.ok(h.timers.at(-1)!.cancelled, "unsubscribing cancels a pending reopen");
    assert.ok(h.sources[2]!.closed);
  });

  it("never waits longer than the ceiling", () => {
    const h = harness();
    h.sources[0]!.view("e1");
    for (let i = 0; i < 6; i++) {
      h.sources.at(-1)!.fail(CLOSED);
      h.timers.at(-1)!.fn();
    }
    assert.equal(h.timers.at(-1)!.ms, RECONNECT_MAX_MS);
    h.stop();
  });

  it("reads a stream refused before any view as denied, and does not retry it", () => {
    const h = harness();
    h.sources[0]!.fail(CLOSED);
    assert.deepEqual([h.feeds, h.timers.length, h.sources.length], [["denied"], 0, 1]);
    h.stop();
  });
});
