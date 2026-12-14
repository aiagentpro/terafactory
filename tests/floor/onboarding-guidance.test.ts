// and a refusal names the fix, and a hosted page never
// speaks to a person at a terminal.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { startFloor } from "./helpers.ts";

function repo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-onboarding-"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  writeFileSync(join(root, "README.md"), "x\n");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("onboarding refusals name the fix", () => {
  it("tells an Admin who may not set a repository up that an Engineering Lead does, and where to take the role (KT-419)", async () => {
    const r = repo();
    const floor = await startFloor(r.root, { provider: "local", membership: { source: "static", static: [{ id: "ana", roles: ["admin"] }, { id: "lee", roles: ["engineer"] }] } }, { setup: { onDone: () => undefined } });
    try {
      await floor.signIn("ana");
      const adminReply = await floor.call("/api/setup");
      assert.equal(adminReply.status, 403);
      assert.match(adminReply.body, /an Engineering Lead sets a repository up; an Admin gives themselves that role under People/);
      await floor.signIn("lee");
      const engineerReply = await floor.call("/api/setup");
      assert.equal(engineerReply.status, 403);
      assert.doesNotMatch(engineerReply.body, /under People/, "only an Admin is pointed at giving themselves the role");
    } finally {
      await floor.close();
      r.cleanup();
    }
  });
});
