// (ADR-067 D3): Add work on a networked tracker creates the issue in
// the tracker and takes it into the factory as a dropped backlog ticket is
// taken. The project's own `custom` tracker adapter stands in for Jira,
// Linear or GitHub and logs every call.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { BacklogError, createAndTake, type BacklogTracker } from "../../cli/src/services/backlog.ts";
import { ControlError } from "../../cli/src/services/control.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { AddWork, intakeRequest, newCriterion } from "../../floor-client/src/components/Controls.tsx";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const OPERATOR = { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true };

/** A project whose custom tracker logs each call; REFUSE names an operation it answers ok:false. */
function project(refuse = ""): { root: string; tracker: BacklogTracker; calls: () => string[][]; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-create-take-"));
  const log = join(root, "calls.jsonl");
  mkdirSync(join(root, "adapters", "tracker"), { recursive: true });
  const script = join(root, "adapters", "tracker", "custom.sh");
  writeFileSync(script, `#!/usr/bin/env bash
set -euo pipefail
_log() { python3 -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@" >> ${JSON.stringify(log)}; }
_answer() { if [ "$1" = "${refuse}" ]; then printf '{"ok":false,"reason":"refused","operation":"%s"}\\n' "$1"; else printf '%s\\n' "$2"; fi; }
tera_tracker_create_issue() { _log create_issue "$@"; _answer create_issue '{"ok":true,"operation":"create_issue","issue_key":"KT-77"}'; }
tera_tracker_assign() { _log assign "$@"; _answer assign '{"ok":true,"operation":"assign"}'; }
tera_tracker_transition() { _log transition "$@"; _answer transition '{"ok":true,"operation":"transition"}'; }
tera_tracker_unassign() { _log unassign "$@"; _answer unassign '{"ok":true,"operation":"unassign"}'; }
tera_tracker_add_comment() { _log add_comment "$@"; _answer add_comment '{"ok":true,"operation":"add_comment"}'; }
fn="$1"; shift; "$fn" "$@"
`);
  chmodSync(script, 0o755);
  const tracker: BacklogTracker = { kind: "custom", kanbanPath: "kanban.md", backlogStates: ["To Do"], activeState: "In Progress", assignee: "factory-bot", projectKey: "KAN", terafactoryRoot: REPO_ROOT };
  return {
    root, tracker,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const CRITERION = { given: "a red dev", when: "the fix merges", then: "the type check passes", check: "command.typecheck" };

describe("createAndTake (KT-201 D3)", () => {
  it("creates the issue, assigns it and moves it active, records the run and the person's criteria, and shows them on the ticket", async () => {
    const p = project();
    try {
      const key = await createAndTake(p.root, OP, { title: "Fix  the mypy errors on dev", description: "21 errors in 5 files.", criteria: [CRITERION], type: "bug" }, p.tracker);
      assert.equal(key, "KT-77");
      assert.deepEqual(p.calls().map((c) => c.slice(0, c[0] === "add_comment" ? 2 : 3)), [["create_issue", "KAN", "bug"], ["assign", "KT-77", "factory-bot"], ["transition", "KT-77", "In Progress"], ["add_comment", "KT-77"]]);
      assert.deepEqual(p.calls()[0]!.slice(3), ["Fix the mypy errors on dev", "21 errors in 5 files."]);
      assert.match(p.calls()[3]![2]!, /KT-77-AC1: given a red dev, when the fix merges, then the type check passes \(check: command\.typecheck\)\./);
      const events = loadFactoryEvents(p.root);
      assert.equal(events.find((e) => e.type === "run.created")?.payload["source_key" as never], "tracker:custom:KT-77");
      const approved = events.find((e) => e.type === "intake.criteria_approved")!.payload as { approved_by: string; approval: string; drafted_by: string | null };
      assert.deepEqual([approved.approved_by, approved.approval, approved.drafted_by], ["op", "person", null]);
    } finally {
      p.cleanup();
    }
  });

  it("creates no unit when the tracker refuses the take, naming the created issue and where it waits", async () => {
    const p = project("assign");
    try {
      await assert.rejects(createAndTake(p.root, OP, { title: "Something", criteria: [], type: "story" }, p.tracker), (e: unknown) =>
        e instanceof BacklogError && /^KT-77 was created in custom but not taken into the factory: custom refused to assign KT-77: refused\. It waits in the Backlog to be sent again\.$/.test(e.message));
      assert.equal(loadFactoryEvents(p.root).some((e) => e.type === "run.created"), false);
    } finally {
      p.cleanup();
    }
  });

  it("gives the ticket back to no one when it cannot be moved active, so it is offered again rather than left assigned (KT-262)", async () => {
    const p = project("transition");
    try {
      await assert.rejects(createAndTake(p.root, OP, { title: "Something", criteria: [], type: "story" }, p.tracker), (e: unknown) =>
        e instanceof BacklogError && /custom refused to move to In Progress KT-77: refused/.test(e.message));
      assert.deepEqual(p.calls().map((c) => c.slice(0, 3)).slice(1), [["assign", "KT-77", "factory-bot"], ["transition", "KT-77", "In Progress"], ["unassign", "KT-77", "factory-bot"]]);
    } finally {
      p.cleanup();
    }
  });

  it("creates nothing for a criterion the loop could not read back, or with no project or title", async () => {
    const p = project();
    try {
      await assert.rejects(createAndTake(p.root, OP, { title: "x", criteria: [{ ...CRITERION, when: "the fix merges, then deploys" }], type: "story" }, p.tracker), ControlError);
      await assert.rejects(createAndTake(p.root, OP, { title: "   ", criteria: [], type: "story" }, p.tracker), /needs a title/);
      await assert.rejects(createAndTake(p.root, OP, { title: "x", criteria: [], type: "story" }, { ...p.tracker, projectKey: "" }), /choose one in Connections/);
      assert.deepEqual(p.calls(), []);
    } finally {
      p.cleanup();
    }
  });
});

describe("Add work on the floor for a networked tracker (KT-201 D3)", () => {
  it("offers the form with Story or Bug in the header, and a sentence over the board", () => {
    const form = renderToString(<AddWork allowed={OPERATOR} entry="tracker" paused={false} initialOpen />);
    assert.match(form, /Create in your tracker as/);
    assert.match(form, /<option value="bug">Bug<\/option>/);
    assert.match(renderToString(<AddWork allowed={OPERATOR} entry="tracker" paused={false} hint />), /Add work here to create it in your tracker/);
    assert.equal(renderToString(<AddWork allowed={OPERATOR} entry="kanban" paused={false} hint />), "");
    assert.deepEqual(intakeRequest("Fix it", "", [newCriterion("command.test_unit")], "bug"), { kind: "intake", title: "Fix it", type: "bug" });
  });
});
