// — the line and the floor write the same runtime, so each refuses
// to start beside the other running a different terafactory build. Found on
// the acme-web testbed: a loop from the global install (0.1.0-alpha.4) and a
// floor from the dev checkout (also 0.1.0-alpha.4) wrote the same event logs.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { assertSameBuild, BuildMismatchError, floorStatusPath, readFloorStatus, thisBuild, writeFloorStatus } from "../../cli/src/runtime/process-status.ts";
import { linePath, runContinuously } from "../../cli/src/loop/line.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import type { RunOnceSummary } from "../../cli/src/loop/orchestrator.ts";

const EMPTY = { dispatched: [], writebackErrors: [], learnFailures: [], notifyFailures: [] } as unknown as RunOnceSummary;
const SELF = { version: "0.1.0-alpha.4", root: "/work/terafactory" };
const live = { pid: process.pid, host: hostname() };

function project(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-build-"));
  mkdirSync(runtimeDir(root), { recursive: true });
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("assertSameBuild (KT-205)", () => {
  it("accepts no other process, or one running the same build", () => {
    assertSameBuild("line", null, SELF);
    assertSameBuild("line", { ...live, ...SELF }, SELF);
  });

  it("refuses the same version from another install, naming both and what to do", () => {
    assert.throws(() => assertSameBuild("line", { ...live, version: SELF.version, root: "/opt/homebrew/lib/node_modules/@terafactory/terafactory" }, SELF), (e: unknown) =>
      e instanceof BuildMismatchError && e.failure_mode === "runtime.build_mismatch"
      && /the line \(pid \d+ on .+\) runs terafactory 0\.1\.0-alpha\.4 from \/opt\/homebrew/.test(e.message)
      && /this is terafactory 0\.1\.0-alpha\.4 from \/work\/terafactory/.test(e.message) && /stop the line and start it again/.test(e.message));
  });

  it("refuses another version, and a status written before builds were recorded", () => {
    assert.throws(() => assertSameBuild("floor", { ...live, version: "0.1.0-alpha.5", root: SELF.root }, SELF), BuildMismatchError);
    assert.throws(() => assertSameBuild("line", { ...live }, SELF), /an older terafactory that does not record its build/);
  });
});

describe("the line and the floor record their build and refuse a mismatch (KT-205)", () => {
  it("line.json records the build the loop runs", async () => {
    const p = project();
    try {
      const stop = new AbortController();
      let written: Record<string, unknown> = {};
      await runContinuously({
        consumerRoot: p.root, intervalMs: 1000, signal: stop.signal,
        pass: async () => { stop.abort(); return EMPTY; },
        sleep: async () => { written = JSON.parse(readFileSync(linePath(p.root), "utf8")) as Record<string, unknown>; },
      });
      assert.equal(written["version"], thisBuild().version);
      assert.equal(written["root"], thisBuild().root);
    } finally {
      p.cleanup();
    }
  });

  it("a loop refuses to start beside a floor of another build, and writes no line.json", async () => {
    const p = project();
    try {
      writeFileSync(floorStatusPath(p.root), JSON.stringify({ schema_version: 1, ...live, started_at: "2026-09-29T16:00:00Z", version: thisBuild().version, root: "/elsewhere" }));
      let passes = 0;
      await assert.rejects(runContinuously({ consumerRoot: p.root, intervalMs: 1000, signal: new AbortController().signal, pass: async () => { passes++; return EMPTY; } }), BuildMismatchError);
      assert.equal(passes, 0);
      assert.equal(existsSync(linePath(p.root)), false);
    } finally {
      p.cleanup();
    }
  });

  it("floor.json records this floor and is removed only by the process that wrote it", () => {
    const p = project();
    try {
      const forget = writeFloorStatus(p.root, new Date("2026-09-29T16:00:00Z"));
      assert.deepEqual(readFloorStatus(p.root), { schema_version: 1, ...live, started_at: "2026-09-29T16:00:00.000Z", ...thisBuild() });
      writeFileSync(floorStatusPath(p.root), JSON.stringify({ schema_version: 1, pid: process.pid + 1, host: "another-host", started_at: "x", ...thisBuild() }));
      forget();
      assert.equal(existsSync(floorStatusPath(p.root)), true, "another floor's record is left alone");
      rmSync(floorStatusPath(p.root));
      writeFloorStatus(p.root, new Date())();
      assert.equal(existsSync(floorStatusPath(p.root)), false);
    } finally {
      p.cleanup();
    }
  });
});
