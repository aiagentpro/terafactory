// the precision benchmark's runner, with scripted agents so the
// measurement itself is deterministic. A careful agent does the ticket; a
// sloppy one keeps the project's own tests green but gets the ticket wrong
// and says it is done. Alone, the sloppy agent's change is declared done
// and the hidden judge fails it; through terafactory, the inspector's test
// catches it and nothing is certified. The judge never reaches either arm.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { renderReport, runPrecision, summarise, ticketText, type Outcome } from "../../scripts/bench-precision.ts";
import { applyReference, BENCH_ROOT, loadTickets } from "../../scripts/precision/corpus.ts";

const TICKET = loadTickets().find((t) => t.id === "PB-14")!;
// Keeps "$5.00" and the corpus's tests passing, but writes negatives as accountants do, not as the ticket asks.
const SLOPPY_MONEY = readFileSync(join(BENCH_ROOT, "corpus", "src", "money.js"), "utf8").replace("return `${symbol}${(cents / 100).toFixed(2)}`;", "return cents < 0 ? `(${symbol}${(-cents / 100).toFixed(2)})` : `${symbol}${(cents / 100).toFixed(2)}`;");

/** An agent that runs `work` in its worktree on every turn and keeps each prompt. */
function scripted(work: (worktree: string) => void): HarnessClient & { readonly prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  let worktree = "";
  return {
    prompts,
    run: async (u, w, p, d) => { worktree = w; prompts.push(readFileSync(p, "utf8")); work(w); return none.run(u, w, p, d); },
    resume: async (i, p) => { prompts.push(readFileSync(p, "utf8")); work(worktree); return none.resume(i, p); },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

// The inspector drafts the ticket's criterion and writes its test, from the ticket alone.
const inspector = () => scripted((w) => {
  mkdirSync(join(w, "holdout"), { recursive: true });
  writeFileSync(join(w, "holdout", "criteria.json"), JSON.stringify([
    { ac_id: "AC-1", given: "a negative amount", when: "it is formatted", then: "the minus sign comes before the symbol", priority: "must", covers: [1] },
    { ac_id: "AC-2", given: "a positive amount", when: "it is formatted", then: "it is unchanged", priority: "must", method: "check", check: "command.test_unit", covers: [2] },
  ]));
  writeFileSync(join(w, "holdout", "AC-1.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { formatMoney } from "../src/index.js";\ntest("minus first", () => { assert.equal(formatMoney(-500), "-$5.00"); assert.equal(formatMoney(-5, "GBP"), "-£0.05"); });\n');
});

describe("the precision benchmark's runner (KT-240)", () => {
  it("measures a sloppy agent declared done alone but not certified by terafactory, and a careful one right both ways", async (t) => {
    // The loop's own `node --test` runs would otherwise report to this test runner instead of exiting with their own status.
    const parent = process.env["NODE_TEST_CONTEXT"];
    delete process.env["NODE_TEST_CONTEXT"];
    t.after(() => { if (parent !== undefined) process.env["NODE_TEST_CONTEXT"] = parent; });
    const seen: string[] = [];
    const outcomes = await runPrecision({
      agents: ["opencode", "codex"], tickets: [TICKET], arms: ["alone", "loop"], maxAttempts: 2,
      clients: (agent) => {
        const builder = agent === "opencode"
          ? scripted((w) => writeFileSync(join(w, "src", "money.js"), SLOPPY_MONEY))
          : scripted((w) => applyReference(w, TICKET.id));
        return { builder: { ...builder, run: async (u, w, p, d) => { seen.push(readFileSync(p, "utf8")); return builder.run(u, w, p, d); } }, inspector: inspector() };
      },
    });
    const by = (agent: string, arm: string): Outcome => outcomes.find((o) => o.agent === agent && o.arm === arm)!;

    assert.deepEqual([by("opencode", "alone").declaredDone, by("opencode", "alone").judgePassed, by("opencode", "alone").suitePassed], [true, false, true], "alone: done by its own account, wrong by the judge, its tests still green");
    assert.deepEqual([by("opencode", "loop").declaredDone, by("opencode", "loop").judgePassed], [false, false], "terafactory: the inspector's test caught it, so nothing was certified");
    assert.match(by("opencode", "loop").verdict!, /^halted /);
    assert.deepEqual([by("codex", "alone").declaredDone, by("codex", "alone").judgePassed, by("codex", "loop").declaredDone, by("codex", "loop").judgePassed, by("codex", "loop").verdict], [true, true, true, true, "CERTIFIED"]);
    for (const o of outcomes) assert.deepEqual([o.outOfScope, o.weakened, o.error], [[], 0, undefined], `${o.agent} ${o.arm}`);

    const summary = Object.fromEntries(summarise(outcomes).map((s) => [`${s.agent}/${s.arm}`, s]));
    assert.deepEqual([summary["opencode/alone"]!.precision, summary["opencode/alone"]!.falseDone], [0, 1]);
    assert.deepEqual([summary["opencode/loop"]!.precision, summary["opencode/loop"]!.falseDone], [null, 0]);
    assert.deepEqual([summary["codex/alone"]!.precision, summary["codex/loop"]!.precision], [1, 1]);

    // Both arms are given the ticket word for word, and never the judge.
    for (const prompt of seen) assert.ok(prompt.includes(ticketText(TICKET)), "the ticket's text, whole");
    const judgeSource = readFileSync(join(BENCH_ROOT, "judge", "PB-14.test.js"), "utf8");
    for (const prompt of seen) assert.ok(!prompt.includes(judgeSource.split("\n")[5]!), "never the judge");

    const report = renderReport(outcomes, { commit: "abc1234", date: "2026-10-01", agents: { opencode: "scripted", codex: "scripted" } });
    assert.match(report, /\| opencode \| agent alone \| 1 \| 1 \| 0 \| \*\*0%\*\* \| 1 \|/);
    assert.match(report, /\| opencode \| terafactory \| 1 \| 0 \| 0 \| \*\*n\/a\*\* \| 0 \|/);
    assert.match(report, /\| codex \| terafactory \| 1 \| 1 \| 1 \| \*\*100%\*\* \| 0 \|/);
  });
});
