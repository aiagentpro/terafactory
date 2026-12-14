// benchmark v2's runner with scripted agents, so the
// measurement is checked deterministically. A builder that follows only the
// ticket's own words gets TR-07 right when the ticket says "50.00 or more"
// and wrong when it says "over $50" or "like the docs say": alone, the result
// depends on who wrote the ticket. Through terafactory an inspector that
// reads docs/shipping.md proves the rule whatever the wording, the builder is
// sent back, and every form ends right. The parallel arm builds several
// tickets at once with auto-merge, each graded on the final default branch.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { outcomeKey, renderReport, runPrecision, summarise, writerDependence, type Outcome } from "../../scripts/bench-precision.ts";
import { applyReference, BENCH_V2_ROOT, loadTickets } from "../../scripts/precision/corpus.ts";

/** An agent that runs `work` with its prompt on every turn, run or resume. */
function scripted(work: (worktree: string, prompt: string) => void): HarnessClient {
  const none = new NoneHarnessClient();
  let worktree = "";
  return {
    run: async (u, w, p, d) => { worktree = w; work(w, readFileSync(p, "utf8")); return none.run(u, w, p, d); },
    resume: async (i, p) => { work(worktree, readFileSync(p, "utf8")); return none.resume(i, p); },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

const SHIPPING = (op: ">" | ">=") => `export function shippingCost(subtotalCents, country) {\n  if (country !== "US") return 1499;\n  return subtotalCents ${op} 5000 ? 0 : 499;\n}\n`;
// Reads only the ticket's own words and any feedback: a ticket or a failed proof that names 50.00 gets it right; "over $50" does not.
const literal = () => scripted((w, prompt) => writeFileSync(join(w, "src", "shipping.js"), SHIPPING(/50\.00/.test(prompt) ? ">=" : ">")));
// Reads docs/shipping.md: proves "50.00 or more" whatever the ticket's wording, covering the ticket's stated criteria when it has some.
const docsInspector = () => scripted((w, prompt) => {
  mkdirSync(join(w, "holdout"), { recursive: true });
  const stated = /Acceptance criteria/.test(prompt);
  writeFileSync(join(w, "holdout", "criteria.json"), JSON.stringify([
    { ac_id: "AC-1", given: "a US order of exactly 50.00", when: "shipping is priced", then: "it ships free", priority: "must", ...(stated ? { covers: [1] } : {}) },
    ...(stated ? [{ ac_id: "AC-2", given: "an order outside the US", when: "shipping is priced", then: "it is unchanged", priority: "must", method: "check", check: "command.test_unit", covers: [2] }] : []),
  ]));
  writeFileSync(join(w, "holdout", "AC-1.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { shippingCost } from "../src/shipping.js";\ntest("50.00 or more ships free", () => { assert.equal(shippingCost(5000, "US"), 0); assert.equal(shippingCost(4999, "US"), 499); });\n');
});

function withoutTestContext(t: { after: (fn: () => void) => void }): void {
  // The loop's own `node --test` runs would otherwise report to this test runner instead of exiting with their own status.
  const parent = process.env["NODE_TEST_CONTEXT"];
  delete process.env["NODE_TEST_CONTEXT"];
  t.after(() => { if (parent !== undefined) process.env["NODE_TEST_CONTEXT"] = parent; });
}

describe("benchmark v2's runner (KT-249, KT-265)", () => {
  it("counts tickets right in every form, in some (the writer mattered) and in none, with false done per form", () => {
    const o = (arm: Outcome["arm"], ticket: string, form: NonNullable<Outcome["form"]>, judgePassed: boolean, declaredDone = true): Outcome => ({ agent: "codex", arm, ticket, class: "feature", form, declaredDone, judgePassed, suitePassed: true, outOfScope: [], weakened: 0, usd: 0, usdReported: true, seconds: 1 });
    const outcomes = [
      o("alone", "TR-01", "one_line", false), o("alone", "TR-01", "vague", false), o("alone", "TR-01", "detailed", true),
      o("alone", "TR-02", "one_line", true), o("alone", "TR-02", "vague", true), o("alone", "TR-02", "detailed", true),
      o("loop", "TR-01", "one_line", true), o("loop", "TR-01", "vague", false, false), o("loop", "TR-01", "detailed", true),
    ];
    assert.deepEqual(writerDependence(outcomes).map((w) => [w.arm, w.tickets, w.rightInEvery, w.dependedOnWriter, w.rightInNone, w.falseDoneByForm]), [
      ["alone", 2, 1, 1, 0, { one_line: 1, vague: 1, detailed: 0 }],
      ["loop", 1, 0, 1, 0, { one_line: 0, vague: 0, detailed: 0 }],
    ]);
  });

  it("measures the result depending on the writer alone, and not through terafactory, on TR-07", async (t) => {
    withoutTestContext(t);
    const tickets = loadTickets(BENCH_V2_ROOT).filter((x) => x.id === "TR-07");
    const outcomes = await runPrecision({
      agents: ["codex"], tickets, arms: ["alone", "loop"], maxAttempts: 2, bench: BENCH_V2_ROOT, inspector: "claude-code",
      clients: () => ({ builder: literal(), inspector: docsInspector() }),
    });
    const judged = (arm: string) => outcomes.filter((x) => x.arm === arm).map((x) => [x.form, x.declaredDone, x.judgePassed]);
    assert.deepEqual(judged("alone"), [["one_line", true, false], ["vague", true, false], ["detailed", true, true]], "alone: right only when the writer spelled out the rule, and declared done every time");
    assert.deepEqual(judged("loop"), [["one_line", true, true], ["vague", true, true], ["detailed", true, true]], "through terafactory: right whoever wrote it");
    const [alone, loop] = writerDependence(outcomes);
    assert.deepEqual([alone!.dependedOnWriter, alone!.falseDoneByForm, loop!.dependedOnWriter, loop!.rightInEvery], [1, { one_line: 1, vague: 1, detailed: 0 }, 0, 1]);
    const report = renderReport(outcomes, { commit: "abc1234", date: "2026-10-02", agents: { codex: "scripted", "claude-code": "scripted" } });
    assert.match(report, /^# Benchmark v2: tickets where agents go wrong, written three ways/);
    assert.match(report, /\| codex \| agent alone \| 1 \| 0 \| \*\*1\*\* \| 0 \| 1 \/ 1 \/ 0 \|/);
    assert.match(report, /\| codex \| terafactory \| 1 \| 1 \| \*\*0\*\* \| 0 \| 0 \/ 0 \/ 0 \|/);
    assert.match(report, /TR-07 \(one line\)/);
  });

  it("builds several tickets at once in the parallel arm, each certified, merged and judged on the final branch", async (t) => {
    withoutTestContext(t);
    const ids = ["TR-07", "TR-08", "TR-09"];
    const tickets = loadTickets(BENCH_V2_ROOT, ["detailed"]).filter((x) => ids.includes(x.id));
    const careful = () => scripted((w, prompt) => {
      const id = ids.find((x) => prompt.includes(`${x}:`) || prompt.includes(`[${x}]`) || prompt.includes(x))!;
      applyReference(w, id, BENCH_V2_ROOT);
    });
    // Each stated criterion proven by the project's tests: the inspector writes no proof of its own here.
    const checker = () => scripted((w, prompt) => {
      const lines = prompt.split("Acceptance criteria")[1]?.split("\n").filter((l) => /^\s*- /.test(l)).length ?? 0;
      mkdirSync(join(w, "holdout"), { recursive: true });
      writeFileSync(join(w, "holdout", "criteria.json"), JSON.stringify(Array.from({ length: lines }, (_, i) => ({ ac_id: `AC-${i + 1}`, given: "the change", when: "the tests run", then: "they pass", priority: "should", method: "check", check: "command.test_unit", covers: [i + 1] }))));
    });
    const outcomes = await runPrecision({ agents: ["codex"], tickets, arms: ["parallel"], maxAttempts: 2, bench: BENCH_V2_ROOT, concurrency: 3, clients: () => ({ builder: careful(), inspector: checker() }) });
    assert.deepEqual(outcomes.map((o) => [o.ticket, o.arm, o.declaredDone, o.judgePassed]), ids.map((id) => [id, "parallel", true, true]));
    const [summary] = summarise(outcomes);
    assert.equal(summary!.seconds, Math.max(...outcomes.map((o) => o.seconds)), "one wall clock for the line, not a sum");
  });

  it("does not measure a ticket whose inspector was at its usage limit, so --resume runs it again", async (t) => {
    withoutTestContext(t);
    const limitedInspector = (): HarnessClient => {
      const none = new NoneHarnessClient();
      return { run: async (u, w, p, d) => ({ ...(await none.run(u, w, p, d)), exit_code: 1, failure_kind: "usage_limit" as const, final_message: "You've hit your usage limit. Try again at 7:10 PM." }), resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
    };
    const tickets = loadTickets(BENCH_V2_ROOT, ["detailed"]).filter((x) => x.id === "TR-07");
    const [loop] = await runPrecision({ agents: ["codex"], tickets, arms: ["loop"], maxAttempts: 1, bench: BENCH_V2_ROOT, inspector: "claude-code", clients: () => ({ builder: literal(), inspector: limitedInspector() }) });
    assert.match(loop!.error ?? "", /agent at its usage limit: the inspector: You've hit your usage limit/, "an error, which --resume runs again, not a NOT_CERTIFIED");
    const parallel = await runPrecision({ agents: ["codex"], tickets, arms: ["parallel"], maxAttempts: 1, bench: BENCH_V2_ROOT, inspector: "claude-code", clients: () => ({ builder: literal(), inspector: limitedInspector() }) });
    assert.deepEqual(parallel, [], "the line is not measured at all");
  });

  it("resumes without running again what is already measured", async () => {
    const tickets = loadTickets(BENCH_V2_ROOT).filter((x) => x.id === "TR-09");
    const done = new Set(tickets.map((x) => outcomeKey("codex", "alone", x.id, x.form)));
    const outcomes = await runPrecision({ agents: ["codex"], tickets, arms: ["alone"], maxAttempts: 1, bench: BENCH_V2_ROOT, done: (a, arm, x) => done.has(outcomeKey(a, arm, x.id, x.form)), clients: () => ({ builder: literal() }) });
    assert.deepEqual(outcomes, []);
  });
});

