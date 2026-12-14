// ADR-071 (FR-INSPECT-01, FR-CERT-01, design.md §9.12): the
// inspector's proof runs once on the base revision and proves a criterion
// only if it fails there and passes on the change; `certify.criteria_proof:
// independent` keeps a test the builder named from proving a must criterion.
// Real git, the none adapters, scripted agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, scripted, stationProject, writeFiles } from "./helpers.ts";

type Criterion = { ac_id: string; outcome: string; base?: string; reason?: string };
const criteriaOf = (record: Record<string, unknown>) => (record.summary as { criteria: Criterion[] }).criteria;
const decided = (root: string) => eventsOf(root).filter((e) => e.type === "certify.decided").map((e) => e.payload as { verdict: string; reasons: { kind: string; ac_id?: string }[] });

describe("the inspector's proof must fail on the base (ADR-071 D1)", () => {
  it("proves a criterion whose test fails on the base and passes on the change, running the base once for every attempt", async () => {
    const f = stationProject("## Ready\n- [RG-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n");
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" }), writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
      const records = evidenceOf(f.root, "holdout.acceptance");
      assert.deepEqual(records.map((r) => criteriaOf(r).map((c) => [c.ac_id, c.outcome, c.base ?? null])), [[["AC-1", "FAIL", "FAIL"]], [["AC-1", "PASS", "FAIL"]]]);
      const runDir = join(runtimeDir(f.root), "runs", readdirSync(join(runtimeDir(f.root), "runs"))[0]!);
      const base = JSON.parse(readFileSync(join(runDir, "holdout", "RG-1", "base.json"), "utf8")) as Criterion[];
      assert.deepEqual(base.map((r) => [r.ac_id, r.outcome]), [["AC-1", "FAIL"]], "the base run is kept once, beside the inspection");
    } finally {
      f.cleanup();
    }
  });

  it("runs the base again when the machine kept its last run from deciding, so a repaired sandbox certifies (KT-724)", async () => {
    // The setup works on the base only once the machine is repaired (the flag), and on the change once the builder has built.
    const flag = join(mkdtempSync(join(tmpdir(), "tera-repaired-")), "repaired");
    const f = stationProject("## Ready\n- [RG-2] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n", { inspector: `      setup_command: test -f ${flag} || test -f built.txt\n` });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" }), (w) => {
        writeFileSync(flag, "");
        writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })(w);
      }]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
      assert.deepEqual(evidenceOf(f.root, "holdout.acceptance").map((r) => criteriaOf(r).map((c) => [c.outcome, c.base ?? null])), [[["FAIL", null]], [["PASS", "FAIL"]]], "the base, unrun the first time, ran the second");
    } finally {
      f.cleanup();
      rmSync(dirname(flag), { recursive: true, force: true });
    }
  });

  it("builds and verifies a unit whose test still passes on the base after the inspector's corrections, judges that criterion INCONCLUSIVE, and never blames the builder (KT-503, KT-511)", async () => {
    const f = stationProject("## Ready\n- [RG-2] Say yes\n  AC-1: given a build, when it finishes, then it still works (check: holdout.acceptance).\n\n## Done\n", { maxAttempts: 2 });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "true\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified", "it reaches certification, which refuses the unproven criterion");
      assert.equal(inspector.prompts.length, 3, "the inspector is shown the weak proof on each of its correction turns");
      assert.match(inspector.prompts[2]!, /holdout\/AC-1\.test\.sh already passes before any change/);
      assert.equal(builder.prompts.length, 1, "a weak proof is the inspector's, so the builder is not sent back");
      const [record] = evidenceOf(f.root, "holdout.acceptance");
      assert.equal(record!.outcome, "INCONCLUSIVE");
      assert.deepEqual((record!.summary as { criteria: { ac_id: string; reason?: string }[] }).criteria.map((c) => [c.ac_id, c.reason]), [["AC-1", "passes_on_base"]]);
    } finally {
      f.cleanup();
    }
  });

  it("builds a unit whose rule still holds on the code as it is and judges that criterion INCONCLUSIVE (KT-503, KT-511)", async () => {
    const f = stationProject("## Ready\n- [RG-3] Retire it\n  AC-1: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n\n## Done\n", { maxAttempts: 2, files: { "src/app.sh": "echo ok\n" } });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "legacy_call", paths: ["src/**"] }) })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified");
      assert.match(inspector.prompts[1]!, /holdout\/AC-1\.rule\.json already passes before any change, so it proves nothing about AC-1/);
      assert.equal(decided(f.root).length, 1, "it reaches certification, which does not certify it");
    } finally {
      f.cleanup();
    }
  });
});

describe("a rule over a place the change creates (KT-506, KT-511)", () => {
  it("leaves the proof to the gate: the rule is judged once the change has made the place, and passes", async () => {
    const f = stationProject("## Ready\n- [RG-4] Salvage into platforms\n  AC-1: given platforms/, when it is read, then it holds no HTTP call (check: holdout.rule).\n\n## Done\n", { maxAttempts: 1 });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "httpx\\.", paths: ["platforms/**"] }) })]);
      const builder = scripted([writeFiles({ "platforms/fresha.py": "URL = 'https://example.test/fresha'\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 1, "nothing about the new place is sent back to the inspector");
      const [record] = evidenceOf(f.root, "holdout.rule");
      assert.deepEqual((record!.summary as { criteria: { ac_id: string; outcome: string }[] }).criteria.map((c) => [c.ac_id, c.outcome]), [["AC-1", "PASS"]]);
    } finally {
      f.cleanup();
    }
  });
});

describe("a criterion the code must keep meeting (ADR-071)", () => {
  it("is drafted as proven by the project's check, so a correct change certifies though the criterion already held", async () => {
    const f = stationProject("## Ready\n- [KEEP-1] Say yes\n  Acceptance criteria\n  - extra.txt says yes\n  - the build still passes\n\n## Done\n");
    try {
      const criteria = [
        { ac_id: "AC-1", given: "a build", when: "it finishes", then: "extra.txt says yes", priority: "must", method: "behaviour", covers: [1] },
        // Names no check: the project's one command check proves it.
        { ac_id: "AC-2", given: "the project", when: "its checks run", then: "they still pass", priority: "must", method: "check", covers: [2] },
      ];
      const inspector = scripted([writeFiles({ "holdout/criteria.json": JSON.stringify(criteria), "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      assert.match(inspector.prompts[0]!, /The checks the project already runs on every change:\n\n- command\.test_unit/);
      assert.deepEqual(criteriaOf(evidenceOf(f.root, "holdout.acceptance")[0]!).map((c) => c.ac_id), ["AC-1"], "only the behaviour has a holdout proof");
    } finally {
      f.cleanup();
    }
  });

  it("refuses a check criterion naming a check the project does not run", async () => {
    const f = stationProject("## Ready\n- [KEEP-2] Say yes\n\n## Done\n", { maxAttempts: 1 });
    try {
      const inspector = scripted([writeFiles({ "holdout/criteria.json": JSON.stringify([{ ac_id: "AC-1", given: "a", when: "b", then: "c", priority: "must", method: "check", check: "command.e2e" }]) })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      const finished = eventsOf(f.root).find((e) => e.type === "inspection.finished")!.payload as { result: string; failure_mode: string };
      assert.deepEqual([finished.result, finished.failure_mode], ["failed", "inspection.criteria_invalid"]);
    } finally {
      f.cleanup();
    }
  });
});

describe("holdout proof on a rebased commit", () => {
  it("reruns the holdout gate when the base moves under a unit, so it still certifies and merges", async () => {
    const kanban = "## Ready\n- [MQ-1] First\n  AC-1: given a build, when it finishes, then one.txt exists (check: holdout.acceptance).\n- [MQ-2] Second\n  AC-1: given a build, when it finishes, then two.txt exists (check: holdout.acceptance).\n\n## Done\n";
    const f = stationProject(kanban, { autoMerge: true });
    try {
      // Each unit is inspected and built in turn; each proof needs only its own file.
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "test -e one.txt\n" }), writeFiles({ "holdout/AC-1.test.sh": "test -e two.txt\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "one.txt": "1\n" }), writeFiles({ "built.txt": "ok\n", "two.txt": "2\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.deepEqual(dispatched.map((d) => [d.identifier, d.kind === "verifying" && d.certification.kind === "decided" && d.certification.verdict]), [["MQ-1", "CERTIFIED"], ["MQ-2", "CERTIFIED"]]);
      const invalidated = eventsOf(f.root).filter((e) => e.type === "gate.invalidated" && e.unit_id === "MQ-2").map((e) => (e.payload as { gate_id: string }).gate_id);
      assert.ok(invalidated.includes("holdout.acceptance"), "the second unit's holdout evidence went stale when the first merged");
      const reran = evidenceOf(f.root, "holdout.acceptance").filter((r) => r.unit_id === "MQ-2");
      assert.deepEqual(reran.map((r) => r.outcome), ["PASS", "PASS"], "and was rerun, and held, on the rebased commit");
    } finally {
      f.cleanup();
    }
  });
});

describe("certify.criteria_proof: independent (ADR-071 D2)", () => {
  const kanban = "## Ready\n- [IND-1] Build it\n  AC-1: given a build, when it finishes, then built.txt says ok (check: command.test_unit::built says ok).\n\n## Done\n";

  it("holds a must criterion proven only by the builder's named test, where named_test would take it", async () => {
    const f = stationProject(kanban, { maxAttempts: 1, certify: "  criteria_proof: independent\n" });
    try {
      const builder = scripted([writeFiles({ "built.txt": "ok\n" })]);
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx ok built.txt\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified");
      assert.ok(decided(f.root).at(-1)!.reasons.some((r) => r.kind === "criterion_not_independent" && r.ac_id === "AC-1"));
    } finally {
      f.cleanup();
    }
  });
});
