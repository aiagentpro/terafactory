// clarify the ticket from the floor. On a networked tracker the
// clarification is a comment plus intake.clarified, which the loop reads
// into the ticket's prompt; correct_input is refused while nothing changed
// and accepted once a clarification is added. On kanban.md it is a line
// under the card, read once. A tracker that refuses changes nothing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { clarifyNow } from "../../cli/src/services/clarify.ts";
import { BacklogError, type BacklogTracker } from "../../cli/src/services/backlog.ts";
import { ControlError, recoverNow } from "../../cli/src/services/control.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { ticketAsPrompted } from "../../cli/src/loop/ticket-as-prompted.ts";
import { attemptPromptPath, ticketSection } from "../../cli/src/loop/prompt.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import type { Issue } from "../../cli/src/loop/workflow.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { RecoveryControls, resultText } from "../../floor-client/src/components/Controls.tsx";
import { startFloor } from "../floor/helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const SCHED = { kind: "system" as const, component: "scheduler" };
const OPERATOR = { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true };

const ISSUE: Issue = { id: "KT-9", native_ref: null, identifier: "KT-9", title: "Export the report", description: "Add an export.", priority: null, state: "In Progress", branch_name: null, url: null, assignee_id: null, labels: [], blocked_by: [], dispatchable: true, created_at: null, updated_at: null } as unknown as Issue;

/** on a custom tracker that logs each call (REFUSE: answered ok:false), halted attempts_exhausted after one prompt. */
function networked(refuse = ""): { root: string; runDir: string; tracker: BacklogTracker; calls: () => string[][]; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-clarify-"));
  const log = join(root, "calls.jsonl");
  mkdirSync(join(root, "adapters", "tracker"), { recursive: true });
  const script = join(root, "adapters", "tracker", "custom.sh");
  writeFileSync(script, `#!/usr/bin/env bash\nset -euo pipefail\nfn="$1"; shift\npython3 -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$fn" "$@" >> ${JSON.stringify(log)}\nif [ "$fn" = "${refuse}" ]; then printf '{"ok":false,"reason":"refused"}\\n'; else printf '{"ok":true}\\n'; fi\n`);
  chmodSync(script, 0o755);
  const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("custom", "KT-9"), deliveryId: "d", title: ISSUE.title, relationship: { requester: "op", assignees: [] } });
  run.registry.transitionUnit("KT-9", "planned", SCHED);
  run.registry.transitionUnit("KT-9", "building", SCHED);
  run.registry.recordHalt("KT-9", { code: "attempts_exhausted" }, SCHED);
  // The prompt the agent was given, as the loop writes it.
  const prompt = attemptPromptPath(run.runDir, "KT-9", 1);
  mkdirSync(dirname(prompt), { recursive: true });
  writeFileSync(prompt, `Work on KT-9.\n\n${ticketSection(ticketAsPrompted(run.runDir, ISSUE, "custom"))}\n`);
  return {
    root, runDir: run.runDir, tracker: { kind: "custom", kanbanPath: "kanban.md", backlogStates: [], activeState: "In Progress", terafactoryRoot: REPO_ROOT },
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const deps = { currentPolicyDigest: async () => null, currentTicket: async () => ISSUE, environmentHealthy: async () => false };

describe("Clarify the ticket (KT-210)", () => {
  it("adds the clarification to the ticket and its prompt, so correct_input re-plans only once something changed", async () => {
    const p = networked();
    try {
      await assert.rejects(recoverNow(p.root, "KT-9", "correct_input", OP, deps), (e: unknown) => e instanceof ControlError && e.failure_mode === "recovery_no_relevant_change");
      await clarifyNow(p.root, OP, "KT-9", "  Export as CSV,\n not PDF ", p.tracker);
      assert.deepEqual(p.calls(), [["tera_tracker_add_comment", "KT-9", "Clarification by op on the terafactory floor: Export as CSV, not PDF"]]);
      assert.equal(ticketAsPrompted(p.runDir, ISSUE, "custom").description, "Add an export.\n\nClarifications (added on the floor):\n- op: Export as CSV, not PDF");
      assert.equal(await recoverNow(p.root, "KT-9", "correct_input", OP, deps), "replanned");
      const actions = loadFactoryEvents(p.root).filter((e) => e.type === "operator_action" && (e.payload as { action: string }).action === "clarify");
      assert.equal(actions.length, 1);
    } finally {
      p.cleanup();
    }
  });

  it("changes nothing when the tracker refuses the comment, and refuses an empty clarification", async () => {
    const p = networked("tera_tracker_add_comment");
    try {
      await assert.rejects(clarifyNow(p.root, OP, "KT-9", "CSV please", p.tracker), (e: unknown) => e instanceof BacklogError && /nothing was added/.test(e.message));
      assert.equal(loadFactoryEvents(p.root).some((e) => e.type === "intake.clarified"), false);
      await assert.rejects(clarifyNow(p.root, OP, "KT-9", "  ", p.tracker), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.reason_required");
    } finally {
      p.cleanup();
    }
  });

  it("on kanban.md writes the line under the card, which the loop reads from the card, not twice", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-clarify-kanban-"));
    try {
      writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] Build it\n");
      const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
      run.registry.transitionUnit("DEMO-1", "planned", SCHED);
      await clarifyNow(root, OP, "DEMO-1", "Use the existing logger", { kind: "kanban", kanbanPath: "kanban.md", backlogStates: [], activeState: "Ready" });
      assert.equal(readFileSync(join(root, "kanban.md"), "utf8"), "## Ready\n- [DEMO-1] Build it\n  Clarification by op on the terafactory floor: Use the existing logger\n");
      const card = { ...ISSUE, identifier: "DEMO-1", description: "Clarification by op on the terafactory floor: Use the existing logger" } as Issue;
      assert.equal(ticketAsPrompted(run.runDir, card, "kanban"), card, "nothing added twice");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is offered with Correct input, and authorized server-side", async () => {
    const html = renderToString(<RecoveryControls unitId="KT-9" actions={["correct_input"]} haltCode="attempts_exhausted" allowed={OPERATOR} paused={false} />);
    assert.match(html, /aria-label="Clarify KT-9"/);
    assert.match(html, />Clarify ticket</);
    assert.equal(resultText({ kind: "clarify", unit_id: "KT-9", text: "x" }, "clarified", ["KT-9"]), "Added to KT-9's ticket. Press Correct input to plan it again with the clarification.");

    const root = mkdtempSync(join(tmpdir(), "tera-clarify-route-"));
    const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
    run.registry.transitionUnit("DEMO-1", "planned", SCHED);
    const asked: string[] = [];
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
      clarify: async (who, unitId, text) => { asked.push(`${who.id}:${unitId}:${text}`); },
    };
    const f = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }] } }, { controls });
    const post = (body: unknown) => f.call("/api/actions/clarify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      await f.signIn("mgr");
      assert.equal((await post({ unit_id: "DEMO-1", text: "x" })).status, 403);
      await f.signIn("op");
      const r = await post({ unit_id: "DEMO-1", text: "CSV" });
      assert.deepEqual([r.status, JSON.parse(r.body).outcome], [202, "clarified"]);
      assert.deepEqual(asked, ["op:DEMO-1:CSV"]);
    } finally {
      await f.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
