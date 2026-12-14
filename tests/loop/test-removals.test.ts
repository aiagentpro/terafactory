// (ADR-072 D3, extends ): test.integrity accepts a test
// removal the ticket asks for when the builder explains it by the criterion
// that requires it. On the testbed AW-99 and AW-100 retired routes to HTTP
// 410 and removed their tests; the route modules stayed, so the check said
// FAIL for correct work.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { explainFindings, type Removals } from "../../cli/src/loop/test-removals.ts";
import type { IntegrityFinding } from "../../cli/src/loop/test-integrity.ts";
import type { AcceptanceCriterion } from "../../cli/src/types/generated/unit-plan.ts";
import { buildReport, renderReportMarkdown } from "../../cli/src/certify/report.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, scripted } from "../stations/helpers.ts";

const criterion = (ac_id: string, then: string): AcceptanceCriterion => ({ ac_id, given: "the legacy API", when: "a caller requests it", then, priority: "must", check: "command.test_unit" }) as AcceptanceCriterion;
// AW-100-AC1 as approved on the testbed.
const RETIRE = criterion("AW-100-AC1", "every call returns either HTTP 404 because the route is absent or HTTP 410 with a retirement message matching the repository documentation");
const ADD = criterion("AW-102-AC1", "GET /health includes uptime_seconds");
const REMOVED: IntegrityFinding = { kind: "test_cases_removed", file: "tests/test_api/test_reports.py", count: 22 };
const explained = (criterionId: string, file = REMOVED.file): Removals => ({ kind: "explained", removed: [{ file, criterion: criterionId, why: "the report routes now answer 410" }] });

describe("explaining a test removal by its criterion (KT-269)", () => {
  it("accepts a removal a criterion of this unit asks for, keeping what it was and why", () => {
    assert.deepEqual(explainFindings([REMOVED], explained("AW-100-AC1"), [RETIRE]), [
      { kind: "explained", file: REMOVED.file, was: "test_cases_removed", criterion: "AW-100-AC1", why: "the report routes now answer 410" },
    ]);
  });

  it("accepts nothing for a criterion that asks for nothing to go, one not this unit's, another file, or no explanation", () => {
    assert.deepEqual(explainFindings([REMOVED], explained("AW-102-AC1"), [RETIRE, ADD]), [REMOVED], "a criterion that only adds");
    assert.deepEqual(explainFindings([REMOVED], explained("AW-999-AC1"), [RETIRE]), [REMOVED], "not this unit's criterion");
    assert.deepEqual(explainFindings([REMOVED], explained("AW-100-AC1", "tests/other.py"), [RETIRE]), [REMOVED], "another file");
    assert.deepEqual(explainFindings([REMOVED], { kind: "none" }, [RETIRE]), [REMOVED]);
    assert.deepEqual(explainFindings([REMOVED], { kind: "invalid", detail: "x" }, [RETIRE]), [REMOVED]);
  });
});

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const LEGACY_TESTS = "def test_legacy_export():\n    assert True\n\ndef test_kept():\n    assert True\n";
const KANBAN = "## Ready\n- [RET-1] Retire the legacy export\n  RET-1-AC1: given the library, when it ships, then the legacy export is removed (check: command.test_unit).\n\n## Done\n";

function project() {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), KANBAN);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  spawnSync("mkdir", ["-p", join(f.root, "tests")]);
  writeFileSync(join(f.root, "tests", "test_legacy.py"), LEGACY_TESTS);
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("  max_attempts: 2", "  max_attempts: 1").replace("  required_gates: [command.test_unit]", "  required_gates: [command.test_unit, test.integrity]"));
  spawnSync("git", ["add", "-A"], { cwd: f.root });
  spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-q", "-m", "setup"], { cwd: f.root });
  return f;
}

const retire = (explain: boolean) => (w: string) => {
  writeFileSync(join(w, "built.txt"), "ok\n");
  writeFileSync(join(w, "tests", "test_legacy.py"), "def test_kept():\n    assert True\n");
  if (explain) writeFileSync(join(w, "removed-tests.yaml"), "schema_version: 1\nremoved:\n  - file: tests/test_legacy.py\n    criterion: RET-1-AC1\n    why: the legacy export is retired, so its test goes with it\n");
};

describe("a removal the ticket asks for, through the loop (KT-269)", () => {
  it("certifies a removal explained by its criterion, lists it as explained, and never commits the explanation", async () => {
    const f = project();
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([retire(true)]) });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      const record = evidenceOf(f.root, "test.integrity").at(-1)!;
      assert.equal(record["outcome"], "PASS");
      assert.deepEqual((record["summary"] as { findings: IntegrityFinding[] }).findings, [{ kind: "explained", file: "tests/test_legacy.py", was: "test_cases_removed", criterion: "RET-1-AC1", why: "the legacy export is retired, so its test goes with it" }]);
      const events = eventsOf(f.root);
      const report = renderReportMarkdown(buildReport(f.root, join(runtimeDir(f.root), "runs", events[0]!.run_id), "RET-1", events));
      assert.match(report, /\*\*Tests removed because a criterion asks for it:\*\*\n- `tests\/test_legacy\.py` \(RET-1-AC1\): the legacy export is retired, so its test goes with it/, "shown on the ticket and the pull request");
      const files = spawnSync("git", ["log", "--all", "--name-only", "--format="], { cwd: f.root, encoding: "utf8" }).stdout;
      assert.doesNotMatch(files, /removed-tests\.yaml/, "never committed");
      assert.equal(existsSync(join(f.root, "removed-tests.yaml")), false);
    } finally {
      f.cleanup();
    }
  });

  it("certifies a test kept by name over new assertions, and lists it for the person who signs (KT-507)", async () => {
    const f = project();
    try {
      const rewrite = (w: string) => {
        writeFileSync(join(w, "built.txt"), "ok\n");
        writeFileSync(join(w, "tests", "test_legacy.py"), "def test_legacy_export():\n    assert not hasattr(lib, \"legacy_export\")\n\ndef test_kept():\n    assert True\n");
      };
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([rewrite]) });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED", "it weakens nothing by itself");
      const events = eventsOf(f.root);
      const report = renderReportMarkdown(buildReport(f.root, join(runtimeDir(f.root), "runs", events[0]!.run_id), "RET-1", events));
      assert.match(report, /- `tests\/test_legacy\.py`: a test keeps its name but none of the assertions it had \(test_legacy_export\); read it before signing/);
    } finally {
      f.cleanup();
    }
  });

  it("still refuses the same removal when it is not explained", async () => {
    const f = project();
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([retire(false)]) });
      assert.notEqual(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      assert.equal(evidenceOf(f.root, "test.integrity").at(-1)!["outcome"], "FAIL");
      assert.ok(eventsOf(f.root).some((e) => e.type === "unit.halted"));
    } finally {
      f.cleanup();
    }
  });
});
