// approving criteria the inspector drafted is approve_criteria's,
// checked on the server before any work: a Product Owner or an Engineering
// Lead approves; an Engineer, a Reviewer or an Auditor is refused.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FloorControls } from "../../cli/src/floor/server.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { startFloor } from "./helpers.ts";

describe("the approve-criteria route (KT-395)", () => {
  it("lets a Product Owner or an Engineering Lead approve, and refuses anyone else before the service", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-approve-route-"));
    const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "AC-9"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
    run.registry.transitionUnit("AC-9", "planned", { kind: "system", component: "scheduler" });
    const asked: string[] = [];
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "AC", backlogStates: [] },
      approveCriteria: async (w, unitId) => { asked.push(`${w.id}:${unitId}`); return { outcome: "approved; replanned" }; },
    };
    const members = [{ id: "po", roles: ["product_owner"] }, { id: "lead", roles: ["engineering_lead"] }, { id: "eng", roles: ["engineer"] }, { id: "rev", roles: ["reviewer"] }, { id: "aud", roles: ["auditor"] }];
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: members } } as never, { controls });
    const post = () => floor.call("/api/actions/approve-criteria", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unit_id: "AC-9" }) });
    try {
      for (const ok of ["po", "lead"]) {
        await floor.signIn(ok);
        const r = await post();
        assert.deepEqual([r.status, JSON.parse(r.body).detail], [202, "AC-9's drafted criteria approved; replanned"], ok);
      }
      for (const refused of ["eng", "rev", "aud"]) {
        await floor.signIn(refused);
        assert.equal((await post()).status, 403, refused);
      }
      assert.deepEqual(asked, ["po:AC-9", "lead:AC-9"], "the refused were stopped before the service");
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
