// AC4: units building at once across every project on a Team Server
// stay within server.yaml's max_concurrent; a unit waits for a free slot,
// and a slot held by a process that has gone is reclaimed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { acquireServerSlot, heldServerSlots, serverSlotsDir } from "../../cli/src/server/server-slots.ts";

describe("the server's slots across projects", () => {
  it("grants up to the limit, makes the next wait, and grants it once a slot is given back", async () => {
    const data = mkdtempSync(join(tmpdir(), "tera-slots-"));
    try {
      const a = await acquireServerSlot(data, 2, "app", "A-1");
      const b = await acquireServerSlot(data, 2, "web", "W-1");
      let waited = -1;
      let granted = false;
      const third = acquireServerSlot(data, 2, "app", "A-2", (held) => { waited = held; }, 10).then((release) => { granted = true; return release; });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(granted, false, "a third unit waits while two hold the server's slots");
      assert.equal(waited, 2);
      a();
      const c = await third;
      assert.equal(granted, true);
      assert.deepEqual(heldServerSlots(serverSlotsDir(data)).map((h) => h.unit).sort(), ["A-2", "W-1"]);
      b();
      c();
      assert.deepEqual(readdirSync(serverSlotsDir(data)).filter((f) => f.endsWith(".json")), []);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  it("reclaims a slot whose process has gone", async () => {
    const data = mkdtempSync(join(tmpdir(), "tera-slots-"));
    try {
      mkdirSync(serverSlotsDir(data), { recursive: true });
      // A pid far above any live process on this host.
      writeFileSync(join(serverSlotsDir(data), "app--A-9--99999999.json"), JSON.stringify({ pid: 99_999_999, host: hostname(), unit: "A-9", project: "app" }));
      const release = await acquireServerSlot(data, 1, "web", "W-1", () => assert.fail("a dead holder must not make anyone wait"), 10);
      assert.deepEqual(heldServerSlots(serverSlotsDir(data)).map((h) => h.unit), ["W-1"]);
      release();
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});
