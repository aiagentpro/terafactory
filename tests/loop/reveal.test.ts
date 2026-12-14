// ADR-097: a hidden test the inspector kept after it failed the same way twice is shown to
// the builder, as a developer sees a failing test; and hidden tests that could not run go
// back to the inspector to make runnable, never to the builder.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { objectionSection, revealedProofs, type Inspection } from "../../cli/src/loop/inspection.ts";

function written(files: Record<string, string>): { inspection: Inspection; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "reveal-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  const tests = Object.fromEntries(Object.keys(files).map((p) => [p.split("/").pop()!.split(".")[0]!, p]));
  return { inspection: { kind: "written", filesDir: dir, tests, criteria: [], drafted: false }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("a hidden test shown to the builder on a deadlock (ADR-097)", () => {
  it("shows each asked criterion's file whole, redacted, and names the ones shown", () => {
    const token = "ghp_" + "N".repeat(36);
    const { inspection, cleanup } = written({ "holdout/2-AC6.test.js": `const token = '${token}';\nassert.ok(m);\n`, "holdout/2-AC1.test.js": "secret test\n" });
    try {
      const shown = revealedProofs(inspection, ["2-AC6", "2-AC9"]);
      assert.deepEqual(shown.revealed, ["2-AC6"], "a criterion with no file shows nothing");
      assert.match(shown.text, /#### 2-AC6 \(`holdout\/2-AC6\.test\.js`\)[\s\S]*assert\.ok\(m\)/);
      assert.ok(!shown.text.includes(token), "redacted");
      assert.doesNotMatch(shown.text, /secret test/, "only the criteria asked for");
      assert.match(shown.text, /never edit or copy these tests/);
    } finally {
      cleanup();
    }
  });

  it("shows nothing for an inspection that wrote nothing", () => {
    assert.deepEqual(revealedProofs({ kind: "failed", failure_mode: "inspection.agent_failed", detail: "x" } as Inspection, ["AC-1"]), { text: "", revealed: [] });
  });
});

describe("hidden tests that could not run go back to the inspector (ADR-097)", () => {
  it("asks it to make them runnable in a fresh copy, keeping what each checks", () => {
    const text = objectionSection({ from: "environment", text: "2-AC1 (installing the dependencies failed): npm ERR! code ENOENT" });
    assert.match(text, /## Your proofs could not run/);
    assert.match(text, /> 2-AC1 \(installing the dependencies failed\)/);
    assert.match(text, /install them itself before it checks anything/);
    assert.match(text, /Keep what each proof checks unchanged/);
  });
});

// ADR-097 (acme-site #3): an inspection kept before a rule could prove a criterion asked of a test is read with it now.
describe("a kept inspection (ADR-097)", () => {
  it("takes the rule the inspector wrote for a criterion kept with no proof", async () => {
    const { keptInspection } = await import("../../cli/src/loop/inspection.ts");
    const runDir = mkdtempSync(join(tmpdir(), "kept-"));
    try {
      const dir = join(runDir, "holdout", "U-1");
      mkdirSync(join(dir, "files", "holdout"), { recursive: true });
      writeFileSync(join(dir, "files", "holdout", "AC-2.rule.json"), "{}");
      const criteria = [{ ac_id: "AC-1", given: "g", when: "w", then: "t", priority: "must", check: "holdout.acceptance" }, { ac_id: "AC-2", given: "g", when: "w", then: "t", priority: "must", check: "holdout.acceptance" }];
      writeFileSync(join(dir, "inspection.json"), JSON.stringify({ kind: "written", filesDir: join(dir, "files"), tests: { "AC-1": "holdout/AC-1.test.sh" }, criteria, drafted: false }));
      const kept = keptInspection(runDir, "U-1");
      assert.deepEqual(kept?.kind === "written" ? kept.tests : null, { "AC-1": "holdout/AC-1.test.sh", "AC-2": "holdout/AC-2.rule.json" });
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
