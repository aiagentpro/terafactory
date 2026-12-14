import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { parseMemoryFile, type MemoryFile } from "../../cli/src/memory/memory-file.ts";
import { consolidate, MACHINE_CAUSE } from "../../cli/src/memory/consolidator.ts";

function buildMemory(runOutcomes: readonly { heading: string; date: string; body: string }[]): MemoryFile {
  const lines = ["## Run outcomes"];
  for (const r of runOutcomes) {
    lines.push(`### ${r.heading}`);
    lines.push(r.body);
    lines.push("");
  }
  return parseMemoryFile(lines.join("\n"));
}

describe("consolidate", () => {
  it("dedupes near-identical entries within a section", () => {
    const file = buildMemory([
      { heading: "build — 2026-04-29 — t1", date: "2026-04-29", body: "Outcome: PASS\nDuration: 10 min\nNotes: implemented auth middleware that retries on 429." },
      { heading: "build — 2026-04-29 — t2", date: "2026-04-29", body: "Outcome: PASS\nDuration: 11 min\nNotes: implemented auth middleware that retries on 429." },
    ]);
    const result = consolidate(file, { now: new Date("2026-04-29T00:00:00Z") });
    assert.equal(result.deduplicatedPairs, 1);
    assert.equal(result.file.sections.get("Run outcomes")!.length, 1);
  });

  it("promotes a 3+ recurring run outcome into Patterns", () => {
    const file = buildMemory([
      { heading: "build — 2026-04-27 — t1", date: "2026-04-27", body: "Outcome: PASS\nNotes: pagination on list endpoints became part of every story." },
      { heading: "build — 2026-04-28 — t2", date: "2026-04-28", body: "Outcome: PASS\nNotes: pagination on list endpoints became part of every story." },
      { heading: "build — 2026-04-29 — t3", date: "2026-04-29", body: "Outcome: PASS\nNotes: pagination on list endpoints became part of every story." },
    ]);
    const result = consolidate(file, { now: new Date("2026-04-29T00:00:00Z") });
    assert.equal(result.promoted.length, 1);
    assert.equal(result.promoted[0]!.to, "Patterns");
    assert.equal(result.file.sections.get("Patterns")!.length, 1);
    // Promoted entries leave Run outcomes.
    assert.equal(result.file.sections.get("Run outcomes")!.length, 0);
  });

  it("promotes 2+ halt clusters into Anti-patterns", () => {
    const file = buildMemory([
      { heading: "build — 2026-04-28 — t1", date: "2026-04-28", body: "Outcome: HALT(failure_mode=auth_policy_missing). Migration touched users table without UPDATE policy." },
      { heading: "build — 2026-04-29 — t2", date: "2026-04-29", body: "Outcome: HALT(failure_mode=auth_policy_missing). Migration touched users table without UPDATE policy." },
    ]);
    const result = consolidate(file, { now: new Date("2026-04-29T00:00:00Z") });
    assert.equal(result.promoted.length, 1);
    assert.equal(result.promoted[0]!.to, "Anti-patterns");
  });

  it("never promotes stops that say nothing about the code, and still promotes those about the repository (ADR-082 D3)", () => {
    const env = buildMemory([
      { heading: "unit — 2026-10-09 — t1", date: "2026-10-09", body: "Outcome: HALT(git_error)\nStation: builder\n\nAWQA-119: halted — tera_git_pr_list_for_branch failed: gh_pr_list_failed" },
      { heading: "unit — 2026-10-09 — t2", date: "2026-10-09", body: "Outcome: HALT(git_error)\nStation: builder\n\nAWQA-81: halted — tera_git_pr_list_for_branch failed: gh_pr_list_failed" },
    ]);
    const kept = consolidate(env, { now: new Date("2026-10-09T00:00:00Z") });
    assert.equal(kept.promoted.length, 0, "terafactory's own failure is no anti-pattern for the code");
    assert.equal(kept.file.sections.get("Anti-patterns")!.length, 0);
    assert.ok(kept.file.sections.get("Run outcomes")!.length >= 1, "still recorded (FR-LEARN-01)");
    const base = buildMemory([
      { heading: "unit — 2026-10-08 — t3", date: "2026-10-08", body: "Outcome: HALT(baseline_failing)\nStation: builder\n\nlint fails on the default branch: unused import in api/app.py" },
      { heading: "unit — 2026-10-09 — t4", date: "2026-10-09", body: "Outcome: HALT(baseline_failing)\nStation: builder\n\nlint fails on the default branch: unused import in api/app.py" },
    ]);
    assert.equal(consolidate(base, { now: new Date("2026-10-09T00:00:00Z") }).promoted[0]?.to, "Anti-patterns", "about the repository: still a lesson");
  });

  it("never promotes a stop the machine caused, though its code could be the change's, nor a stalled pass (KT-727)", () => {
    const machine = buildMemory([
      { heading: "unit — 2026-10-29 — t5", date: "2026-10-29", body: `Outcome: HALT(not_certified)\nStation: builder\n${MACHINE_CAUSE}\n\nP-2: halted — gate_inconclusive (command.test_unit)` },
      { heading: "unit — 2026-10-29 — t6", date: "2026-10-29", body: `Outcome: HALT(not_certified)\nStation: builder\n${MACHINE_CAUSE}\n\nP-3: halted — gate_inconclusive (command.test_unit)` },
    ]);
    assert.equal(consolidate(machine, { now: new Date("2026-10-29T00:00:00Z") }).promoted.length, 0, "the sandbox's stop is no anti-pattern for the code");
    const stalled = buildMemory([
      { heading: "unit — 2026-10-29 — t7", date: "2026-10-29", body: "Outcome: HALT(stalled)\nStation: builder\n\nP-4: halted — P-4 was left building by a pass that ended without finishing it" },
      { heading: "unit — 2026-10-29 — t8", date: "2026-10-29", body: "Outcome: HALT(stalled)\nStation: builder\n\nP-5: halted — P-5 was left building by a pass that ended without finishing it" },
    ]);
    assert.equal(consolidate(stalled, { now: new Date("2026-10-29T00:00:00Z") }).promoted.length, 0, "a restarted worker teaches nothing");
    const real = buildMemory([
      { heading: "unit — 2026-10-29 — t9", date: "2026-10-29", body: "Outcome: HALT(not_certified)\nStation: builder\n\nP-6: halted — criterion_check_fail (holdout.acceptance)" },
      { heading: "unit — 2026-10-29 — t10", date: "2026-10-29", body: "Outcome: HALT(not_certified)\nStation: builder\n\nP-7: halted — criterion_check_fail (holdout.acceptance)" },
    ]);
    assert.equal(consolidate(real, { now: new Date("2026-10-29T00:00:00Z") }).promoted[0]?.to, "Anti-patterns", "a criterion the change failed is still a lesson");
  });

  it("does not promote singletons", () => {
    const file = buildMemory([
      { heading: "build — 2026-04-29 — t1", date: "2026-04-29", body: "Outcome: PASS — unique observation." },
    ]);
    const result = consolidate(file, { now: new Date("2026-04-29T00:00:00Z") });
    assert.equal(result.promoted.length, 0);
    assert.equal(result.file.sections.get("Run outcomes")!.length, 1);
  });

  it("archives entries older than archiveAfterDays", () => {
    const file = buildMemory([
      { heading: "build — 2026-01-01 — oldtrace01", date: "2026-01-01", body: "Outcome: PASS\nDuration: 1 min\nNotes: alpha-specific implementation." },
      { heading: "build — 2026-04-29 — newtrace02", date: "2026-04-29", body: "Outcome: PASS\nDuration: 2 min\nNotes: completely different beta refactor." },
    ]);
    const result = consolidate(file, {
      now: new Date("2026-04-29T00:00:00Z"),
      archiveAfterDays: 30,
    });
    assert.equal(result.archived.length, 1);
    assert.equal(result.archived[0]!.entry.date, "2026-01-01");
    assert.equal(result.archived[0]!.entry.traceId, "oldtrace01");
    assert.equal(result.file.sections.get("Run outcomes")!.length, 1);
  });

  it("preserves entries without dates (cannot age them)", () => {
    const content = `## Patterns
### Hand-curated pattern with no date
Body.
`;
    const file = parseMemoryFile(content);
    const result = consolidate(file, { now: new Date("2026-04-29T00:00:00Z") });
    assert.equal(result.file.sections.get("Patterns")!.length, 1);
    assert.equal(result.archived.length, 0);
  });
});
