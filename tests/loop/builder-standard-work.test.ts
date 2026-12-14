// ADR-072 (FR-EXEC-02, FR-VERIFY-01, design.md §6): the builder's
// standard work is checked, not trusted. Weakening the tests is a
// `test.integrity` finding from the diff, and a builder that finds the
// ticket cannot be built as written refuses it in `cannot-build.yaml`, which
// halts the unit for a person. Real git, the none adapters, scripted agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { integrityFeedback, rewrittenCases, testIntegrityFindings } from "../../cli/src/loop/test-integrity.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, scripted, writeFiles } from "../stations/helpers.ts";

const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();
const commitAll = (cwd: string, message: string) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=CI", "-c", "user.email=ci@test", "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
};
const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

/** A repository whose base holds `files`; returns it and the base commit. */
function repoWith(files: Record<string, string>): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "tera-integrity-"));
  git(root, "init", "-q", "-b", "main");
  writeFiles(files)(root);
  return { root, base: commitAll(root, "base") };
}

const CART_TEST = "import { total } from '../src/cart';\ntest('totals the cart', () => { expect(total([1, 2])).toBe(3); });\ntest('empty cart is zero', () => { expect(total([])).toBe(0); });\n";
const PY_TEST = "def test_totals():\n    assert total([1, 2]) == 3\n\ndef test_empty():\n    assert total([]) == 0\n";

describe("test integrity (ADR-072 D3)", () => {
  it("names a deleted test file, removed test cases and added skip markers, in each ecosystem's form", () => {
    const { root, base } = repoWith({ "test/cart.test.ts": CART_TEST, "tests/test_cart.py": PY_TEST, "test/gone.test.ts": CART_TEST, "src/cart.ts": "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n" });
    try {
      rmSync(join(root, "test", "gone.test.ts"));
      writeFileSync(join(root, "test", "cart.test.ts"), CART_TEST.replace("test('empty cart is zero'", "test.skip('empty cart is zero'"));
      writeFileSync(join(root, "tests", "test_cart.py"), "def test_totals():\n    assert total([1, 2]) == 3\n");
      writeFileSync(join(root, "src", "cart.ts"), "export const total = () => 3;\n");
      const head = commitAll(root, "weaken");
      assert.deepEqual(testIntegrityFindings(root, base, head), [
        { kind: "test_file_deleted", file: "test/gone.test.ts" },
        { kind: "test_skipped", file: "test/cart.test.ts", count: 1 },
        { kind: "test_cases_removed", file: "tests/test_cart.py", count: 1 },
      ]);
      assert.match(integrityFeedback(testIntegrityFindings(root, base, head)), /### Tests weakened[\s\S]*- deleted the test file `test\/gone\.test\.ts`\n- skipped 1 test in `test\/cart\.test\.ts`\n- removed 1 test case from `tests\/test_cart\.py`/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names a test removed with the code it tests, without failing for it, but still a test whose code stays (KT-258)", () => {
    // AW-15 on the testbed: the ticket removed the cli/validate package, its tests with it.
    const { root, base } = repoWith({
      "cli/validate/src/index.ts": "export const v = 1;\n", "cli/validate/tests/validator.test.ts": CART_TEST, "cli/keep/src/index.ts": "export const k = 1;\n", "cli/keep/tests/keep.test.ts": CART_TEST,
      "src/money.ts": "export const m = 1;\n", "src/money.test.ts": CART_TEST, "src/cart.ts": "export const c = 1;\n", "src/cart.test.ts": CART_TEST,
      "app/legacy.py": "x = 1\n", "tests/test_legacy.py": PY_TEST,
      // AW-14 on the testbed: a Next.js route and the test named for it.
      "web/src/app/(public)/playground/page.tsx": "export default 1;\n", "web/src/__tests__/playground.test.tsx": CART_TEST,
      "web/src/app/(public)/catalog/page.tsx": "export default 1;\n", "web/src/app/(public)/catalog/extra.tsx": "export const e = 1;\n", "web/src/__tests__/catalog.test.tsx": CART_TEST,
    });
    try {
      rmSync(join(root, "cli", "validate"), { recursive: true });
      rmSync(join(root, "cli", "keep", "tests"), { recursive: true });
      rmSync(join(root, "src", "money.ts"));
      rmSync(join(root, "src", "money.test.ts"));
      rmSync(join(root, "src", "cart.test.ts"));
      rmSync(join(root, "app", "legacy.py"));
      rmSync(join(root, "tests", "test_legacy.py"));
      rmSync(join(root, "web", "src", "app", "(public)", "playground"), { recursive: true });
      rmSync(join(root, "web", "src", "__tests__", "playground.test.tsx"));
      rmSync(join(root, "web", "src", "app", "(public)", "catalog", "page.tsx"));
      rmSync(join(root, "web", "src", "__tests__", "catalog.test.tsx"));
      const findings = testIntegrityFindings(root, base, commitAll(root, "remove"));
      assert.deepEqual(findings, [
        { kind: "test_file_deleted", file: "cli/keep/tests/keep.test.ts" },
        { kind: "removed_with_code", file: "cli/validate/tests/validator.test.ts", with: "cli/validate/" },
        { kind: "test_file_deleted", file: "src/cart.test.ts" },
        { kind: "removed_with_code", file: "src/money.test.ts", with: "src/money.ts" },
        { kind: "removed_with_code", file: "tests/test_legacy.py", with: "app/legacy.py" },
        { kind: "test_file_deleted", file: "web/src/__tests__/catalog.test.tsx" },
        { kind: "removed_with_code", file: "web/src/__tests__/playground.test.tsx", with: "web/src/app/(public)/playground/" },
      ]);
      assert.doesNotMatch(integrityFeedback(findings), /validator|money|legacy/, "the builder is never told to restore them");
      assert.deepEqual(integrityFeedback(findings.filter((f) => f.kind === "removed_with_code")), "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists tests kept by name over bodies that keep none of their assertions, for a person to read, and weakens nothing by it (KT-507)", () => {
    const before = "class TestProbe:\n    async def test_api_returns_services(self):\n        result = await probe()\n        assert result.schema_class == \"api_adapter\"\n\n    async def test_url_has_business_id(self):\n        url = build(\"abc\")\n        assert \"abc\" in url\n";
    const { root, base } = repoWith({ "tests/test_probe.py": before });
    try {
      // As ACQA-17's attempt 5: the first keeps its name and asserts something else; the second keeps its assertion.
      writeFileSync(join(root, "tests/test_probe.py"), "class TestProbe:\n    async def test_api_returns_services(self):\n        assert await probe() is None\n\n    async def test_url_has_business_id(self):\n        url = build(\"abc\")\n        assert \"abc\" in url\n        assert url.startswith(\"https://\")\n");
      const findings = testIntegrityFindings(root, base, commitAll(root, "rewrite"));
      assert.deepEqual(findings, [{ kind: "test_cases_rewritten", file: "tests/test_probe.py", tests: ["test_api_returns_services"] }]);
      assert.equal(integrityFeedback(findings), "", "the builder is not sent back for it: a behaviour change rewrites expectations too");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads JavaScript and Go test names, and a one-line test's own assertion (KT-507)", () => {
    assert.deepEqual(rewrittenCases("it('totals', () => { expect(total([1])).toBe(1); });\ntest(\"empty\", () => {\n  expect(total([])).toBe(0);\n});\n", "it('totals', () => { expect(true).toBe(true); });\ntest(\"empty\", () => {\n  expect(total([])).toBe(0);\n});\n"), ["totals"]);
    assert.deepEqual(rewrittenCases("func TestTotal(t *testing.T) {\n\tif total(1) != 1 { t.Fatal(\"bad\") }\n}\n", "func TestTotal(t *testing.T) {\n}\n"), ["TestTotal"], "a test emptied of its assertions is listed too");
    assert.deepEqual(rewrittenCases("def test_a():\n    pass\n", "def test_a():\n    assert x\n"), [], "a test that asserted nothing before had nothing to lose");
  });

  it("points a builder told to restore tests at removed-tests.yaml when a criterion asks for a removal (KT-501)", () => {
    const removed = [{ kind: "test_cases_removed" as const, file: "tests/test_fresha.py", count: 7 }];
    const criteria = [
      { ac_id: "U-1-AC1", given: "the adapters", when: "the module is read", then: "it holds URL signatures only", priority: "must" as const, check: "holdout.rule" },
      { ac_id: "U-1-AC2", given: "fresha.py", when: "the change lands", then: "the undocumented endpoint call is deleted, not ported", priority: "must" as const, check: "holdout.rule" },
    ];
    const told = integrityFeedback(removed, criteria);
    assert.match(told, /removed 7 test cases from `tests\/test_fresha\.py`[\s\S]*`removed-tests\.yaml`[\s\S]*- U-1-AC2: the undocumented endpoint call is deleted, not ported$/);
    assert.doesNotMatch(told, /U-1-AC1/, "only a criterion that asks for a removal is named");
    assert.doesNotMatch(integrityFeedback(removed, [criteria[0]!]), /removed-tests\.yaml/, "with none, the builder is only told to restore them");
  });

  it("finds nothing in a change that moves, rewrites or adds tests, or changes only code", () => {
    const { root, base } = repoWith({ "test/cart.test.ts": CART_TEST, "src/cart.ts": "export const total = () => 0;\n" });
    try {
      mkdirSync(join(root, "test", "unit"));
      git(root, "mv", "test/cart.test.ts", "test/unit/cart.test.ts");
      writeFileSync(join(root, "test", "unit", "cart.test.ts"), CART_TEST.replace("toBe(3)", "toEqual(3)") + "test('one item', () => { expect(total([5])).toBe(5); });\n");
      writeFileSync(join(root, "src", "cart.ts"), "export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);\n");
      assert.deepEqual(testIntegrityFindings(root, base, commitAll(root, "move and add")), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** The certifiable fixture, its base holding a test file, with `required_gates` as given. */
function project(kanban: string, requiredGates: string): ReturnType<typeof fixtureRepo> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), kanban);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  writeFiles({ "test/cart.test.ts": CART_TEST })(f.root);
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("  required_gates: [command.test_unit]", `  required_gates: [${requiredGates}]`));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

describe("the test.integrity gate (ADR-072 D3)", () => {
  const kanban = "## Ready\n- [INT-1] Build it\n\n## Done\n";

  it("when required, sends back an attempt that deletes a test, naming it, and certifies once it is restored", async () => {
    const f = project(kanban, "command.test_unit, test.integrity");
    try {
      const builder = scripted([
        (w) => { writeFileSync(join(w, "built.txt"), "ok\n"); rmSync(join(w, "test", "cart.test.ts")); },
        writeFiles({ "built.txt": "ok\n", "test/cart.test.ts": CART_TEST }),
      ]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      assert.match(builder.prompts[1]!, /### Tests weakened[\s\S]*- deleted the test file `test\/cart\.test\.ts`/);
      const records = evidenceOf(f.root, "test.integrity");
      assert.deepEqual(records.map((r) => [r.outcome, r.required, r.station]), [["FAIL", true, "builder"], ["PASS", true, "builder"]]);
      assert.deepEqual((records[0]!.summary as { findings: unknown }).findings, [{ kind: "test_file_deleted", file: "test/cart.test.ts" }]);
    } finally {
      f.cleanup();
    }
  });

  it("when required, passes an attempt that removes a package with its tests, naming them as removed with the code (KT-258)", async () => {
    const f = project(kanban, "command.test_unit, test.integrity");
    try {
      writeFiles({ "pkg/old/src/index.ts": "export const o = 1;\n", "pkg/old/tests/old.test.ts": CART_TEST })(f.root);
      commitAll(f.root, "an old package");
      const builder = scripted([(w) => { writeFileSync(join(w, "built.txt"), "ok\n"); rmSync(join(w, "pkg", "old"), { recursive: true }); }]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      const [record] = evidenceOf(f.root, "test.integrity");
      assert.deepEqual([record!.outcome, (record!.summary as { findings: unknown }).findings], ["PASS", [{ kind: "removed_with_code", file: "pkg/old/tests/old.test.ts", with: "pkg/old/" }]]);
    } finally {
      f.cleanup();
    }
  });

  it("when not required, records the finding as evidence and leaves the attempt to the project's checks", async () => {
    const f = project(kanban, "command.test_unit");
    try {
      const builder = scripted([(w) => { writeFileSync(join(w, "built.txt"), "ok\n"); rmSync(join(w, "test", "cart.test.ts")); }]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      assert.equal(builder.prompts.length, 1);
      assert.deepEqual(evidenceOf(f.root, "test.integrity").map((r) => [r.outcome, r.required]), [["FAIL", false]]);
    } finally {
      f.cleanup();
    }
  });
});

describe("the builder's typed stop (ADR-072 D4, ADR-093, KT-477)", () => {
  const kanban = "## Ready\n- [REF-1] Scrape the merchant's site\n\n## Done\n";
  const STOP = "schema_version: 2\ncategory: requirements_conflict\nreason: The ticket asks to scrape a business website, which the repository forbids.\nquestions:\n  - May the catalog come from the merchant's feed instead?\nlooked_at:\n  - AGENTS.md\n  - docs/catalog.md\nconflicts_with: AGENTS.md Known footguns 0\n";

  it("halts the unit ticket_not_buildable with its category, questions and what it looked at, and a correct_input recovery, committing nothing", async () => {
    const f = project(kanban, "command.test_unit");
    try {
      const builder = scripted([writeFiles({ "cannot-build.yaml": STOP, "notes.txt": "half done\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "halted" && unit.reason, "ticket_not_buildable");
      assert.equal(builder.prompts.length, 1, "a valid stop is not retried: the ticket, not the attempt, needs a person");
      const halted = eventsOf(f.root).find((e) => e.type === "unit.halted")!.payload as { halt_code: string; recovery_actions: string[]; question: unknown };
      assert.deepEqual([halted.halt_code, halted.recovery_actions], ["ticket_not_buildable", ["correct_input"]]);
      assert.deepEqual(halted.question, { category: "requirements_conflict", questions: ["May the catalog come from the merchant's feed instead?"], looked_at: ["AGENTS.md", "docs/catalog.md"] });
      assert.equal(unit.kind === "halted" && unit.detail, "the agent needs an answer (Two requirements contradict each other): The ticket asks to scrape a business website, which the repository forbids. (conflicts with AGENTS.md Known footguns 0). Questions: 1. May the catalog come from the merchant's feed instead?");
      assert.equal(git(f.root, "log", "--all", "--format=%s").includes("REF-1"), false, "nothing the stopping attempt wrote is committed");
    } finally {
      f.cleanup();
    }
  });

  it("sends a stop with no category from the vocabulary or nothing looked at back to the agent once, with why (AC5)", async () => {
    const f = project(kanban, "command.test_unit");
    try {
      const builder = scripted([
        writeFiles({ "cannot-build.yaml": "schema_version: 2\ncategory: vague\nreason: It is unclear.\nquestions:\n  - What should it do?\n" }),
        writeFiles({ "cannot-build.yaml": STOP }),
      ]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder });
      assert.equal(builder.prompts.length, 2, "one more turn");
      assert.match(builder.prompts[1]!, /Your cannot-build\.yaml was not accepted: looked_at is missing; category must be one of requirement_unclear, requirements_conflict, decision_needed, information_missing, access_needed\./);
      const feedback = eventsOf(f.root).find((e) => e.type === "attempt.feedback")!.payload as { reason: string; cause: string };
      assert.deepEqual([feedback.reason, feedback.cause], ["stop_invalid", "agent"]);
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "halted" && unit.reason, "ticket_not_buildable");
      const halted = eventsOf(f.root).filter((e) => e.type === "unit.halted").at(-1)!.payload as { question?: { category: string } };
      assert.equal(halted.question?.category, "requirements_conflict");
    } finally {
      f.cleanup();
    }
  });

  it("reads a stop whose unquoted colon makes it not YAML, as benchmark v2's TR-08 wrote it, once sent back and written so again (KT-290)", async () => {
    const f = project(kanban, "command.test_unit");
    try {
      const refusal = 'schema_version: 1\nreason: >-\n  The inspection for AC-1 expects equal-priced products to stay in input order.\n  The catalog rules say they are listed by name, then by SKU.\nconflicts_with: docs/catalog.md "Products at the same price are listed by name, A to Z: then by SKU."\n';
      const builder = scripted([writeFiles({ "cannot-build.yaml": refusal })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder });
      const unit = dispatched[0]!;
      assert.equal(builder.prompts.length, 2);
      assert.match(builder.prompts[1]!, /Your cannot-build\.yaml was not accepted: cannot-build\.yaml is not YAML/);
      assert.equal(unit.kind === "halted" && unit.reason, "ticket_not_buildable");
      assert.equal(unit.kind === "halted" && unit.detail, 'the agent could not build the ticket as written: The inspection for AC-1 expects equal-priced products to stay in input order. The catalog rules say they are listed by name, then by SKU. (conflicts with docs/catalog.md "Products at the same price are listed by name, A to Z: then by SKU.")');
      const halted = eventsOf(f.root).filter((e) => e.type === "unit.halted").at(-1)!.payload as { question?: unknown };
      assert.equal(halted.question, undefined, "a stop that never validated asks nothing");
    } finally {
      f.cleanup();
    }
  });

  it("still stops on a malformed stop written again, keeping what the agent wrote and why it is malformed", async () => {
    const f = project(kanban, "command.test_unit");
    try {
      const builder = scripted([writeFiles({ "cannot-build.yaml": "reason: it conflicts\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "halted" && unit.reason, "ticket_not_buildable");
      assert.match(unit.kind === "halted" ? unit.detail : "", /^the agent declined to build the ticket in a malformed cannot-build\.yaml \(.*schema_version.*\): reason: it conflicts$/);
      assert.equal(existsSync(join(f.root, "cannot-build.yaml")), false);
    } finally {
      f.cleanup();
    }
  });
});
