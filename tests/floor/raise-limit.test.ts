// AC2, AC3: a unit stopped on a limit says which limit and what it
// would be raised to; one action saves exactly that amount as a settings
// change, for an Engineering Lead or an Admin only, refused on the server
// before anything is saved. A stale or invented amount is refused.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FloorSettings } from "../../cli/src/floor/server.ts";
import { limitRaiseFor } from "../../cli/src/services/limit-raise.ts";
import type { SettingsValues } from "../../cli/src/services/settings.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { startFloor } from "./helpers.ts";

const VALUES = { max_attempts: 3, usd_per_ticket: 10, max_runtime_minutes: 240 } as unknown as SettingsValues;

describe("which limit a HALT names and what it would become (KT-513)", () => {
  it("raises attempts by two, spend by half (at least five dollars) and a run's time by half in half-hours", () => {
    assert.deepEqual(limitRaiseFor({ halt_code: "attempts_exhausted" }, VALUES), { key: "max_attempts", label: "Attempts per ticket", unit: "attempts", from: 3, to: 5 });
    assert.deepEqual(limitRaiseFor({ halt_code: "budget_exceeded" }, VALUES), { key: "usd_per_ticket", label: "Spend per ticket", unit: "dollars", from: 10, to: 15 });
    assert.deepEqual(limitRaiseFor({ halt_code: "budget_exceeded", limit: "Run time: 245 of 240 minutes" }, VALUES), { key: "max_runtime_minutes", label: "Run time limit", unit: "minutes", from: 240, to: 360 });
  });
  it("offers nothing once the limit is already above what the stop used, so Change policy is what is left", () => {
    assert.equal(limitRaiseFor({ halt_code: "attempts_exhausted", loop_count: 3 }, { ...VALUES, max_attempts: 5 }), null);
    assert.notEqual(limitRaiseFor({ halt_code: "attempts_exhausted", loop_count: 3 }, VALUES), null);
    assert.equal(limitRaiseFor({ halt_code: "budget_exceeded", limit: "Run time: 245 of 240 minutes" }, { ...VALUES, max_runtime_minutes: 360 }), null);
  });
  it("names nothing for a HALT that is no limit, a limit already at its ceiling, or a run limit nobody set", () => {
    assert.equal(limitRaiseFor({ halt_code: "git_error" }, VALUES), null);
    assert.equal(limitRaiseFor({ halt_code: "attempts_exhausted" }, { ...VALUES, max_attempts: 20 }), null);
    assert.equal(limitRaiseFor({ halt_code: "budget_exceeded", limit: "Run tokens: 5 of 4" }, VALUES), null);
    assert.equal(limitRaiseFor(null, VALUES), null);
  });
});

describe("the raise-limit action (KT-513)", () => {
  it("shows the card, lets an Engineering Lead or Admin save exactly the amount shown, and refuses any other role before saving", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-raise-limit-"));
    const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "RL-1"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
    run.registry.transitionUnit("RL-1", "planned", { kind: "system", component: "scheduler" });
    run.registry.recordHalt("RL-1", { code: "attempts_exhausted", loopCount: 3 }, { kind: "system", component: "loop" });
    const saved: unknown[] = [];
    const settings = {
      describe: async () => ({ values: VALUES }),
      save: async (input: unknown) => { saved.push(input); return { changed: ["max_attempts"], committed: true, settings_version: 7 }; },
    } as unknown as FloorSettings;
    const members = [{ id: "lead", roles: ["engineering_lead"] }, { id: "adm", roles: ["admin", "delivery_lead"] }, { id: "dl", roles: ["delivery_lead"] }, { id: "eng", roles: ["engineer"] }];
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: members } } as never, { settings });
    const post = (to: number) => floor.call("/api/actions/raise-limit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unit_id: "RL-1", to }) });
    try {
      await floor.signIn("lead");
      const page = JSON.parse((await floor.call("/api/units/RL-1")).body) as { limit_raise?: { key: string; from: number; to: number; may: boolean } };
      assert.deepEqual([page.limit_raise?.key, page.limit_raise?.from, page.limit_raise?.to, page.limit_raise?.may], ["max_attempts", 3, 5, true]);
      assert.equal((await post(6)).status, 409, "an amount other than the one shown is refused");
      assert.deepEqual(saved, []);
      const ok = await post(5);
      assert.equal(ok.status, 202);
      assert.deepEqual(saved, [{ max_attempts: 5 }]);
      await floor.signIn("adm");
      assert.equal((await post(5)).status, 202, "an Admin may too");
      await floor.signIn("dl");
      const seen = JSON.parse((await floor.call("/api/units/RL-1")).body) as { limit_raise?: { may: boolean } };
      assert.equal(seen.limit_raise?.may, false, "read-only for another role");
      assert.equal((await post(5)).status, 403);
      await floor.signIn("eng");
      assert.equal((await post(5)).status, 403);
      assert.equal(saved.length, 2, "the refused never reached settings");
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
