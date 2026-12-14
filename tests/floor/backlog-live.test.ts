// AC2: the floor reads WORKFLOW.md's tracker states as they
// are now, so a backlog state renamed there shows without a restart; and the
// tracker's backlog is asked for at most once in a few seconds however many
// people have the floor open, and again at once after any action.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { floorControls } from "../../cli/src/services/control-context.ts";
import { briefText, type FloorControls } from "../../cli/src/floor/server.ts";
import { startFloor } from "./helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const CONFIG = "project:\n  name: demo\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const workflow = (backlog: string) => `---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n  backlog_states: [${backlog}]\n---\nWork on {{ issue.identifier }}.\n`;

function repo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-backlog-live-"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  writeFileSync(join(root, "agentic.config.yaml"), CONFIG);
  writeFileSync(join(root, "WORKFLOW.md"), workflow("Backlog"));
  writeFileSync(join(root, "kanban.md"), "## Backlog\n- [DEMO-1] One\n\n## Ready\n");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("the floor's tracker states and backlog, live", () => {
  it("re-reads WORKFLOW.md's backlog states when the file changes, and keeps the last good read when it is broken", async () => {
    const r = repo();
    try {
      const controls = floorControls(r.root, await loadConfig(r.root, REPO_ROOT))!;
      assert.deepEqual(controls.tracker.backlogStates, ["Backlog"]);
      writeFileSync(join(r.root, "WORKFLOW.md"), workflow("To Do, Icebox"));
      assert.deepEqual(controls.tracker.backlogStates, ["To Do", "Icebox"], "no restart needed");
      writeFileSync(join(r.root, "WORKFLOW.md"), "---\ntracker: [unclosed\n---\n");
      assert.deepEqual(controls.tracker.backlogStates, ["To Do", "Icebox"], "a file mid-edit keeps what was last read");
    } finally {
      r.cleanup();
    }
  });

  it("asks the tracker once in a few seconds, answers from the last answer while it asks again, and asks first after an action (KT-415)", async () => {
    const r = repo();
    let clock = Date.parse("2026-10-06T09:00:00Z");
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: ["Backlog"] },
    };
    const floor = await startFloor(r.root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }] } }, { controls, now: () => new Date(clock) });
    const keys = async () => (JSON.parse((await floor.call("/api/tracker/backlog")).body) as { tickets: { key: string }[] }).tickets.map((t) => t.key);
    try {
      await floor.signIn("op");
      assert.deepEqual(await keys(), ["DEMO-1"]);
      writeFileSync(join(r.root, "kanban.md"), "## Backlog\n- [DEMO-1] One\n- [DEMO-2] Two\n\n## Ready\n");
      assert.deepEqual(await keys(), ["DEMO-1"], "within the cache, the tracker is not asked again");
      clock += 6_000;
      assert.deepEqual(await keys(), ["DEMO-1"], "past it, the last answer is given at once while the tracker is asked behind it");
      let later: string[] = [];
      for (let i = 0; i < 50 && later.length < 2; i++) {
        await new Promise((done) => setTimeout(done, 5));
        later = await keys();
      }
      assert.deepEqual(later, ["DEMO-1", "DEMO-2"], "the next read has the tracker's new answer");
      writeFileSync(join(r.root, "kanban.md"), "## Backlog\n- [DEMO-2] Two\n\n## Ready\n");
      await floor.call("/api/actions/intake", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.deepEqual(await keys(), ["DEMO-2"], "an action that may change the tracker makes the next read wait for it");
      const read = await floor.call("/api/tracker/backlog");
      assert.match(String(read.headers["server-timing"]), /tracker;dur=[0-9.]+/, "the response says where its time went");
      assert.match(String(read.headers["x-tera-backlog-age-ms"]), /^\d+$/);
      assert.equal(typeof (JSON.parse(read.body) as { age_ms?: unknown }).age_ms, "number", "the page reads the answer's age from the body (KT-495)");
      assert.equal(existsSync(join(r.root, ".terafactory", "runtime", "backlog.json")), true, "the last good answer is kept on disk");
    } finally {
      await floor.close();
      r.cleanup();
    }
  });
});

describe("a backlog card's text (KT-495)", () => {
  it("cuts a long description to what a card shows, and leaves a short one and none as they are", () => {
    assert.equal(briefText(null), null);
    assert.equal(briefText("short"), "short");
    const cut = briefText("x".repeat(5_000))!;
    assert.ok(cut.length < 700 && cut.endsWith("…"));
  });
});
