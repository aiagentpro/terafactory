// transcript lines become typed, redacted, bounded activity; bursts
// are coalesced so the newest line always lands within the window.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { activityOf, activityRecorder, ACTIVITY_MAX_CHARS } from "../../cli/src/harness/activity.ts";
import type { PayloadHarnessActivity } from "../../cli/src/types/generated/events/harness-activity.ts";

const AWS_EXAMPLE_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

describe("activity lines (KT-127)", () => {
  it("types messages, commands, file changes and tool calls, and ignores the session's bookkeeping", () => {
    assert.deepEqual(activityOf("[agent] Reading the item schema"), { kind: "message", text: "Reading the item schema" });
    assert.deepEqual(activityOf("[command] npm test status=completed exit=0"), { kind: "command", text: "npm test status=completed exit=0" });
    assert.deepEqual(activityOf("[file-change] src/item.ts"), { kind: "file_change", text: "src/item.ts" });
    assert.deepEqual(activityOf("[tool-call] Terminal"), { kind: "tool_call", text: "Terminal" });
    for (const l of ["[thread/start] worktree=/x", "[turn/completed] status=completed", "[approval:command] ls -> accept", "[agent] ", "plain"]) assert.equal(activityOf(l), null, l);
  });

  it("redacts secrets and keeps one bounded line", () => {
    const a = activityOf(`[command] export KEY=${AWS_EXAMPLE_KEY} && npm test`)!;
    assert.doesNotMatch(a.text, new RegExp(AWS_EXAMPLE_KEY));
    const long = activityOf(`[agent] ${"word ".repeat(200)}\nsecond line`)!;
    assert.equal(long.text.length, ACTIVITY_MAX_CHARS);
    assert.doesNotMatch(long.text, /\n/);
  });

  it("writes the first line at once, holds a burst, and writes only its newest line when the window closes", () => {
    let clock = 0;
    const written: PayloadHarnessActivity[] = [];
    const r = activityRecorder((a) => written.push(a), { coalesceMs: 40, now: () => clock });
    r.push("[command] one");
    clock = 10;
    r.push("[command] two");
    r.push("[command] three");
    assert.deepEqual(written.map((a) => a.text), ["one"]);
    r.flush(); // what the window's timer does when it closes
    assert.deepEqual(written.map((a) => a.text), ["one", "three"], "the newest of the burst, never the stale middle");
    clock = 100;
    r.push("[agent] done");
    assert.deepEqual(written.map((a) => a.text), ["one", "three", "done"], "after a quiet window the next line goes at once");
    clock = 110;
    r.push("[agent] held");
    assert.equal(written.length, 3);
    r.flush();
    assert.deepEqual(written.at(-1)?.text, "held", "flush at the attempt's end writes what is held");
  });

  it("closes the window on its own, so a held line never waits for the next one", async () => {
    const written: PayloadHarnessActivity[] = [];
    const r = activityRecorder((a) => written.push(a), { coalesceMs: 20 });
    r.push("[command] first");
    r.push("[command] newest");
    for (let i = 0; i < 100 && written.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
    assert.deepEqual(written.map((a) => a.text), ["first", "newest"]);
  });
});
