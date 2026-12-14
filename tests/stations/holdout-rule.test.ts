// ADR-070 (FR-INSPECT-01, FR-PLAN-02, design.md §9.12): a criterion
// proven by `holdout.rule` is checked against the inspector's rule, an
// invariant terafactory evaluates itself over the revision's tracked files.
// Real git, the none adapters, scripted agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { evaluateRule, loadRule, type LoadedRule, type RuleResult } from "../../cli/src/loop/holdout-rule.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, git, repoWith, scripted, stationProject, writeFiles } from "./helpers.ts";

// What a rule decided, without how many files it read.
const judged = (r: RuleResult) => ({ holds: r.holds, matches: r.matches });

async function rule(root: string, body: unknown, acId = "AC-1"): Promise<LoadedRule> {
  const path = join(root, "..", `${acId}-${Math.random().toString(36).slice(2)}.rule.json`);
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  try {
    return await loadRule(path, acId);
  } finally {
    rmSync(path, { force: true });
  }
}

describe("a holdout rule (ADR-070 D2)", () => {
  it("holds absent when no line of a matching file matches, and says where it does not", async () => {
    const root = repoWith({ "src/a.py": "x = 1\nvalidate_selector(page)\n", "src/b.py": "print('ok')\n", "tests/test_a.py": "validate_selector(fake)\n", "docs/notes.md": "validate_selector(page)\n" });
    try {
      const absent = await rule(root, { schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "validate_selectors?\\(", paths: ["**/*.py"], exclude: ["tests/**"] });
      assert.ok(absent.ok);
      assert.deepEqual(absent.ok && judged(evaluateRule(root, absent)), { holds: false, matches: ["src/a.py:2"] }, "only the files the rule applies to, less those it excludes");
      assert.ok(absent.ok && evaluateRule(root, absent).scanned > 0, "it says how many files it applied to (KT-506)");
      writeFileSync(join(root, "src", "a.py"), "x = 1\n");
      git(root, "-c", "user.name=CI", "-c", "user.email=ci@test", "commit", "-qam", "remove");
      assert.deepEqual(absent.ok && judged(evaluateRule(root, absent)), { holds: true, matches: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds present when at least one line matches, case-insensitively when asked, over every tracked file by default", async () => {
    const root = repoWith({ "app/settings.ts": "export const MERCHANT_CREDENTIALS = 'per-merchant';\n", "bin.dat": "per-merchant\0binary" });
    try {
      const present = await rule(root, { schema_version: 1, ac_id: "AC-1", must_be: "present", pattern: "merchant_credentials", ignore_case: true });
      assert.deepEqual(present.ok && judged(evaluateRule(root, present)), { holds: true, matches: ["app/settings.ts:1"] }, "a binary file holds no line");
      const missing = await rule(root, { schema_version: 1, ac_id: "AC-1", must_be: "present", pattern: "business_integrations" });
      assert.deepEqual(missing.ok && judged(evaluateRule(root, missing)), { holds: false, matches: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not count an untracked file, so the inspector's own holdout files never satisfy or break a rule", async () => {
    const root = repoWith({ "src/a.py": "ok\n" });
    try {
      mkdirSync(join(root, "holdout"));
      writeFileSync(join(root, "holdout", "AC-1.rule.json"), '{"pattern": "legacy_call"}\n');
      const absent = await rule(root, { schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "legacy_call" });
      assert.deepEqual(absent.ok && judged(evaluateRule(root, absent)), { holds: true, matches: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a rule that is not JSON, breaks its schema, names another criterion or has a pattern that does not compile", async () => {
    const root = repoWith({ "a.txt": "a\n" });
    try {
      const notJson = await rule(root, "{ nope");
      assert.match(!notJson.ok ? notJson.detail : "", /^not JSON/);
      const schema = await rule(root, { schema_version: 1, ac_id: "AC-1", pattern: "x" });
      assert.match(!schema.ok ? schema.detail : "", /must_be/);
      const other = await rule(root, { schema_version: 1, ac_id: "AC-2", must_be: "absent", pattern: "x" });
      assert.deepEqual(!other.ok && other.detail, "written for AC-2, not AC-1");
      const regex = await rule(root, { schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "(" });
      assert.match(!regex.ok ? regex.detail : "", /^pattern does not compile/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the holdout.rule gate (ADR-070)", () => {
  it("proves a removal criterion by the inspector's rule: the builder is told where the call remains, and the unit certifies once it is gone", async () => {
    const f = stationProject("## Ready\n- [RULE-1] Retire the legacy call\n  AC-1: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n\n## Done\n", { files: { "src/app.sh": "legacy_call\necho ok\n" } });
    try {
      const RULE = JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "legacy_call", paths: ["src/**"] });
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": RULE })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" }), writeFiles({ "built.txt": "ok\n", "src/app.sh": "echo ok\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "verifying");
      if (unit.kind === "verifying") {
        assert.equal(unit.attempts, 2);
        assert.deepEqual(unit.certification, { kind: "decided", verdict: "CERTIFIED" });
      }
      assert.match(inspector.prompts[0]!, /AC-1 \(must; write a rule\): given the code/);
      assert.match(builder.prompts[1]!, /AC-1: given the code, when it ships, then nothing calls legacy_call\.[\s\S]*Still found at:\n\s*src\/app\.sh:1/);
      assert.ok(!builder.prompts.some((p) => p.includes('"pattern"')), "the builder never sees the rule");
      const rules = evidenceOf(f.root, "holdout.rule");
      assert.deepEqual(rules.map((r) => r.outcome), ["FAIL", "PASS"]);
      assert.deepEqual((rules[1]!.summary as { tests: unknown }).tests, { format: "none", status: "parsed", results: [{ name: "AC-1", outcome: "PASS" }] });
      assert.deepEqual(evidenceOf(f.root, "holdout.acceptance"), [], "a unit whose criteria are all rules records no test gate");
      const finished = eventsOf(f.root).filter((e) => e.type === "gate.finished").map((e) => (e.payload as { gate_id: string }).gate_id);
      assert.ok(finished.includes("holdout.rule"));
    } finally {
      f.cleanup();
    }
  });

  it("decides nothing on an invalid rule: the inspector is asked again, and a rule still invalid is judged on its own and never PASS, and does not stop the unit (AW-100, KT-511)", async () => {
    const f = stationProject("## Ready\n- [RULE-2] Retire it\n  AC-1: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n\n## Done\n", { maxAttempts: 2 });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "gone", pattern: "x" }) })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.notEqual(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      const i = eventsOf(f.root).find((e) => e.type === "inspection.finished")!.payload as { result: string; failure_mode?: string };
      assert.deepEqual([i.result, i.failure_mode], ["written", undefined]);
      assert.equal(inspector.prompts.length, 3, "asked again on each correction turn, naming the invalid rule");
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified", "it reaches certification, which refuses the criterion it could not judge");
    } finally {
      f.cleanup();
    }
  });
});
