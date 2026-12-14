// AC3: the Team Server reports its health. /healthz answers liveness
// to anyone (the container check, the proxy) and says nothing else;
// /api/health gives a signed-in person the floor, the line, the agent CLIs
// with their versions and the sandbox runtime, probing the CLIs at most once
// a minute.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { linePath } from "../../cli/src/loop/line.ts";
import { cachedProbes, serverHealth, type HealthProbes } from "../../cli/src/floor/health.ts";
import { startFloor } from "./helpers.ts";

function probes(calls: { agent: number; docker: number }): HealthProbes {
  return {
    agent: (a) => {
      calls.agent += 1;
      return a === "codex" ? { agent: a, installed: true, version: "codex-cli 0.154.0", signedIn: true, ready: true } : { agent: a, installed: false, ready: false, fix: `Install ${a}` };
    },
    docker: () => {
      calls.docker += 1;
      return { ok: false, detail: "no Docker daemon reachable: Cannot connect" };
    },
  };
}

describe("Team Server health", () => {
  it("answers liveness without sign-in and the detail only to a signed-in person", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-health-"));
    const calls = { agent: 0, docker: 0 };
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "eng", roles: ["engineer"] }] } }, { healthProbes: probes(calls) });
    try {
      const live = await floor.call("/healthz", { signedIn: false });
      assert.equal(live.status, 200);
      assert.deepEqual(JSON.parse(live.body), { ok: true });
      assert.equal(calls.agent + calls.docker, 0, "liveness starts no probe");
      assert.equal((await floor.call("/api/health", { signedIn: false })).status, 401);
      await floor.signIn("eng");
      const r = await floor.call("/api/health");
      assert.equal(r.status, 200);
      const h = JSON.parse(r.body);
      assert.equal(h.schema_version, 1);
      assert.equal(h.floor.ok, true);
      assert.deepEqual(h.line, { state: "not_running" });
      assert.equal(h.ok, false, "a server whose line is not running is not healthy");
      assert.deepEqual(h.agents.find((a: { agent: string }) => a.agent === "codex"), { agent: "codex", installed: true, version: "codex-cli 0.154.0", ready: true });
      assert.equal(h.agents.find((a: { agent: string }) => a.agent === "claude-code").fix, "Install claude-code");
      assert.deepEqual(h.sandbox, { runtime: "docker", ok: false, detail: "no Docker daemon reachable: Cannot connect" });
      const before = { ...calls };
      await floor.call("/api/health");
      assert.deepEqual(calls, before, "a second read within the minute reuses the probes");
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the line fresh: running, and healthy", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-health-line-"));
    try {
      mkdirSync(join(root, ".terafactory", "runtime"), { recursive: true });
      writeFileSync(linePath(root), JSON.stringify({ schema_version: 1, pid: process.pid, host: hostname(), version: "0.1.0", started_at: "2026-10-05T10:00:00Z", interval_ms: 30000, state: "waiting", next_pass_at: null }));
      const h = serverHealth(root, new Date("2026-10-05T10:00:00Z"), probes({ agent: 0, docker: 0 }));
      assert.deepEqual(h.line, { state: "running", pid: process.pid, version: "0.1.0" });
      assert.equal(h.ok, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-probes once the minute has passed", () => {
    const calls = { agent: 0, docker: 0 };
    let now = 0;
    const cached = cachedProbes(probes(calls), () => now);
    cached.docker();
    cached.docker();
    assert.equal(calls.docker, 1);
    now = 60_000;
    cached.docker();
    assert.equal(calls.docker, 2);
  });
});
