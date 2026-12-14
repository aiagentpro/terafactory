// W5-EVT-003 cursor replay and SSE resume. docs/design.md §8.2,
// §13.1; FR-EVENT-03.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get } from "node:http";

import { eventsAfter } from "../../cli/src/floor/server.ts";
import { startFloor, raw, type TestFloor } from "./helpers.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";

const W = { kind: "system" as const, component: "scheduler" };
const CERTIFIER = { kind: "system" as const, component: "certifier" };
const RELEASE = { kind: "system" as const, component: "release_service" };

/** Fails instead of hanging when a stream stops short. */
const STREAM_TEST_TIMEOUT_MS = 5000;

/** Reads SSE events until `count` have arrived, then drops the connection. */
function readStream(port: number, path: string, count: number, headers: Record<string, string>): Promise<{ id: string; type: string }[]> {
  return new Promise((resolve, reject) => {
    const got: { id: string; type: string }[] = [];
    let buf = "";
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`stream sent ${got.length} of ${count} events within ${STREAM_TEST_TIMEOUT_MS} ms`));
    }, STREAM_TEST_TIMEOUT_MS);
    const req = get({ host: "127.0.0.1", port, path, headers }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`stream status ${res.statusCode}`));
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let end;
        while ((end = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, end);
          buf = buf.slice(end + 2);
          if (block.startsWith(":")) continue;
          const id = /^id: (.*)$/m.exec(block)?.[1];
          const type = /^event: (.*)$/m.exec(block)?.[1];
          if (id && type) got.push({ id, type });
          if (got.length === count) {
            clearTimeout(timer);
            req.destroy();
            return resolve(got);
          }
        }
      });
    });
    req.on("error", (e) => (got.length === count ? undefined : reject(e)));
  });
}

describe("floor server: cursor replay and SSE resume (FR-EVENT-03)", () => {
  let root: string;
  let floor: TestFloor;
  let port: number;
  let call: (path: string, headers?: Record<string, string>, method?: string) => ReturnType<TestFloor["call"]>;
  let registry: RunRegistry;
  const runDir = (): string => join(root, ".terafactory", "runtime", "runs", "RUN-1");

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-floor-"));
    mkdirSync(runDir(), { recursive: true });
    registry = RunRegistry.create(runDir(), "none:t1", W, undefined, { runId: "RUN-1" });
    registry.transitionUnit("U1", "planned", W);
    registry.transitionUnit("U1", "building", W);
    floor = await startFloor(root, { provider: "local" }, { pollMs: 20, heartbeatMs: 1000, now: () => new Date("2026-09-26T12:00:00Z") });
    port = floor.port;
    await floor.signIn("local-admin");
    call = (path, headers = {}, method = "GET") => floor.call(path, { headers, method });
  });

  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("replays the whole run without a cursor and only later events after one", async () => {
    const all = JSON.parse((await call("/api/runs/RUN-1/events")).body) as { event_id: string }[];
    assert.equal(all.length, 3);
    const rest = JSON.parse((await call(`/api/runs/RUN-1/events?after=${all[0]!.event_id}`)).body) as { event_id: string }[];
    assert.deepEqual(rest.map((e) => e.event_id), all.slice(1).map((e) => e.event_id));
  });

  it("refuses a cursor that names no event instead of silently restarting", async () => {
    const r = await call("/api/runs/RUN-1/events?after=nope");
    assert.equal(r.status, 409);
    assert.equal(JSON.parse(r.body).failure_mode, "floor.unknown_cursor");
    assert.equal(eventsAfter([], "x"), undefined);
  });

  it("loses and duplicates nothing when a stream drops and resumes from Last-Event-ID while the run keeps writing", async () => {
    const firstTwo = await readStream(port, "/api/runs/RUN-1/stream", 2, { cookie: floor.cookie });
    registry.transitionUnit("U1", "verifying", W);
    registry.transitionUnit("U1", "certified", CERTIFIER);
    const rest = await readStream(port, "/api/runs/RUN-1/stream", 3, { cookie: floor.cookie, "last-event-id": firstTwo[1]!.id });
    const seen = [...firstTwo, ...rest].map((e) => e.id);
    const log = readEventLog(eventsPath(runDir())).map((e) => e.event_id);
    assert.deepEqual(seen, log, "the two connections together deliver the log exactly once, in order");
  });

  it("delivers events appended while a stream is open", async () => {
    const log = readEventLog(eventsPath(runDir()));
    const pending = readStream(port, `/api/runs/RUN-1/stream?after=${log.at(-1)!.event_id}`, 1, { cookie: floor.cookie });
    await new Promise((r) => setTimeout(r, 60));
    registry.transitionUnit("U1", "releasing", RELEASE);
    const [next] = await pending;
    assert.equal(next!.type, "unit.state_changed");
    assert.equal(next!.id, readEventLog(eventsPath(runDir())).at(-1)!.event_id);
  });

  it("never sends a half-written final line; it arrives once complete", async () => {
    const log = readEventLog(eventsPath(runDir()));
    appendFileSync(eventsPath(runDir()), '{"schema_version":1,"event_id":"PARTIAL"');
    const r = await call(`/api/runs/RUN-1/events?after=${log.at(-1)!.event_id}`);
    assert.deepEqual(JSON.parse(r.body), []);
  });

  it("lists runs in index order with the projection's freshness", async () => {
    const r = await call("/api/runs");
    assert.equal(r.status, 200);
    const runs = JSON.parse(r.body) as { run_id: string; run: { source: string } }[];
    assert.deepEqual(runs.map((x) => [x.run_id, x.run.source]), [["RUN-1", "none:t1"]]);
    assert.ok(r.headers["x-tera-projection-last-event-id"]);
    assert.match(String(r.headers["x-tera-projection-age-ms"]), /^\d+$/);
  });

  it("rejects a foreign Host or Origin, the DNS-rebinding and cross-site cases", async () => {
    const badHost = await call("/api/runs", { host: "attacker.example" });
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.body).failure_mode, "floor.forbidden_origin");
    const badOrigin = await call("/api/runs", { origin: "https://attacker.example" });
    assert.equal(badOrigin.status, 403);
    const sameOrigin = await call("/api/runs", { origin: `http://127.0.0.1:${port}` });
    assert.equal(sameOrigin.status, 200);
  });

  it("refuses every API route without a session", async () => {
    const r = await raw(port, "/api/runs");
    assert.equal(r.status, 401);
    assert.equal(JSON.parse(r.body).failure_mode, "floor.unauthenticated");
  });

  it("answers unknown runs and routes with a typed 404, and allows no writes", async () => {
    assert.equal(JSON.parse((await call("/api/runs/NOPE/events")).body).failure_mode, "floor.not_found");
    assert.equal((await call("/api/nothing")).status, 404);
    assert.equal((await call("/api/runs", {}, "POST")).status, 404);
  });
});
