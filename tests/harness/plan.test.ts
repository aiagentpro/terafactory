// (FR-FLOOR-02, design.md §11.1): the builder's and inspector's own
// plan, and their reasoning, from both protocols into the redacted
// transcript; the builder's plan as agent.plan_updated for the card; shown,
// never approved.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { AcpClient } from "../../cli/src/harness/acp-client.ts";
import { CodexAppServerClient } from "../../cli/src/harness/codex-client.ts";
import { activityRecorder } from "../../cli/src/harness/activity.ts";
import { codexPlan, parsePlanLine, planLine, PLAN_MAX_ENTRIES, PLAN_STEP_MAX_CHARS, type PlanEntry } from "../../cli/src/harness/plan.ts";

const POLICY = { autonomy: "high" as const, allowedCommands: [] };
const node = process.execPath;

async function transcriptOf(client: { run: (u: string, w: string, p: string, d: string) => Promise<{ transcript_path?: string }> }): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "tera-plan-"));
  try {
    writeFileSync(join(dir, "prompt.md"), "SHOW_PLAN fix it");
    const result = await client.run("U1", dir, join(dir, "prompt.md"), "sha256:x");
    return readFileSync(result.transcript_path!, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the agent's plan and reasoning (KT-177)", () => {
  it("Codex: each turn/plan/updated is a [plan] line, a reasoning summary one redacted [reasoning] line", async () => {
    const text = await transcriptOf(new CodexAppServerClient({ command: `${node} ${resolve(import.meta.dirname, "fake-codex-app-server.mjs")}`, policy: POLICY, consumerRoot: tmpdir() }));
    const plans = text.split("\n").map(parsePlanLine).filter((p): p is PlanEntry[] => p !== null);
    assert.deepEqual(plans.map((p) => p.map((e) => e.status)), [["completed", "in_progress", "pending"], ["completed", "completed", "in_progress"]]);
    assert.match(text, /^\[reasoning\] The fix belongs in the parser, not the caller; key \[REDACTED[^\]]*\] is unrelated\.$/m);
    assert.doesNotMatch(text, /ghp_R{36}/);
  });

  it("ACP: a plan update is a [plan] line, streamed thought chunks one [reasoning] line", async () => {
    const text = await transcriptOf(new AcpClient({ command: `${node} ${resolve(import.meta.dirname, "fake-acp-agent.mjs")}`, agent: "claude-code", policy: POLICY, consumerRoot: tmpdir() }));
    assert.match(text, /^\[plan\] \[\{"step":"Read the ticket","status":"completed"\},\{"step":"Write the test","status":"in_progress"\}\]$/m);
    assert.match(text, /^\[reasoning\] The test should cover the empty case\.$/m);
  });

  it("bounds a plan and ignores what is not one", () => {
    const long = codexPlan({ plan: Array.from({ length: PLAN_MAX_ENTRIES + 5 }, (_, i) => ({ step: `${"x".repeat(PLAN_STEP_MAX_CHARS + 10)}${i}`, status: "pending" })) })!;
    assert.equal(long.length, PLAN_MAX_ENTRIES);
    assert.equal(long[0]!.step.length, PLAN_STEP_MAX_CHARS);
    assert.deepEqual(codexPlan({ plan: [{ step: "a", status: "weird" }, { step: "", status: "pending" }, { step: "b", status: "completed" }] }), [{ step: "b", status: "completed" }]);
    assert.equal(parsePlanLine("[plan] {not json"), null);
    assert.equal(parsePlanLine("[agent] hello"), null);
  });

  it("the live recorder turns plan lines into plans and never into activity lines", () => {
    const activity: string[] = [];
    const plans: PlanEntry[][] = [];
    const r = activityRecorder((a) => activity.push(a.text), { coalesceMs: 0, onPlan: (p) => plans.push(p) });
    r.push(planLine([{ step: "Read", status: "completed" }]));
    r.push("[agent] working");
    r.flush();
    assert.deepEqual(plans, [[{ step: "Read", status: "completed" }]]);
    assert.deepEqual(activity, ["working"]);
  });
});
